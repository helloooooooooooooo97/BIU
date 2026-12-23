import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import {
  CHUNK_COALESCER_BASE_MS,
  CHUNK_COALESCER_BUSY_MS,
  CHUNK_COALESCER_BUSY_THRESHOLD,
  type SessionChunkBufferEntry,
} from './types.ts'

export class SessionChunkCoalescer {
  private readonly sessionChunkBuffers = new Map<string, SessionChunkBufferEntry>()

  constructor(
    private readonly dispatchBroadcast: (
      type: string,
      payload: unknown,
      workspaceId?: string,
      accountId?: string,
    ) => void,
  ) {}

  get size(): number {
    return this.sessionChunkBuffers.size
  }

  /** Flush any buffered assistant/chunk for `agentId` immediately before non-chunk events. */
  flush(agentId: string): void {
    const entry = this.sessionChunkBuffers.get(agentId)
    if (!entry) return
    clearTimeout(entry.timer)
    this.sessionChunkBuffers.delete(agentId)
    this.dispatchBroadcast(
      'session',
      { ...entry.payload, event: entry.event },
      entry.workspaceId || undefined,
      entry.accountId || undefined,
    )
  }

  /**
   * Coalesce rapid `assistant/chunk` tokens into 25ms WS frames (adaptive 50ms when >5 active buffers)
   * while strictly preserving event order.
   */
  enqueue(payload: unknown, coalesceMs = CHUNK_COALESCER_BASE_MS): void {
    if (!payload || typeof payload !== 'object') {
      this.dispatchBroadcast('session', payload)
      return
    }
    const rec = payload as Record<string, unknown>
    const agentId = typeof rec.agentId === 'string' ? rec.agentId : ''
    const ev = rec.event && typeof rec.event === 'object' ? (rec.event as Record<string, unknown>) : null
    if (!agentId || !ev || ev.type !== 'assistant/chunk' || typeof ev.text !== 'string' || coalesceMs <= 0) {
      if (agentId) this.flush(agentId)
      this.dispatchBroadcast('session', rec)
      return
    }
    const wsId = (typeof rec.workspaceId === 'string' ? rec.workspaceId : '') || currentRequestWorkspaceId()
    const acctId = (typeof rec.accountId === 'string' ? rec.accountId : '') || currentAccountId()
    const channel = typeof ev.channel === 'string' ? ev.channel : undefined
    const evSeq = typeof ev.seq === 'number' ? ev.seq : undefined
    const existing = this.sessionChunkBuffers.get(agentId)
    if (existing) {
      const incomingIsNewPersisted =
        evSeq !== undefined && evSeq >= 0 && evSeq !== existing.event.seq
      if (
        !incomingIsNewPersisted &&
        existing.event.channel === channel &&
        existing.workspaceId === wsId &&
        existing.accountId === acctId
      ) {
        existing.event.text += ev.text
        if (evSeq !== undefined) {
          // Never overwrite a persisted non-negative seq with a transient negative delta seq.
          if (typeof existing.event.seq !== 'number' || existing.event.seq < 0 || evSeq >= 0) {
            existing.event.seq = evSeq
          }
        }
        if (typeof ev.ts === 'number') existing.event.ts = ev.ts
        return
      }
      this.flush(agentId)
    }
    const effectiveWindowMs =
      this.sessionChunkBuffers.size > CHUNK_COALESCER_BUSY_THRESHOLD
        ? Math.max(coalesceMs, CHUNK_COALESCER_BUSY_MS)
        : coalesceMs
    const timer = setTimeout(() => {
      this.flush(agentId)
    }, effectiveWindowMs)
    timer.unref?.()
    this.sessionChunkBuffers.set(agentId, {
      payload: rec,
      event: {
        type: 'assistant/chunk',
        text: ev.text,
        ...(channel ? { channel } : {}),
        ...(typeof ev.seq === 'number' ? { seq: ev.seq } : {}),
        ...(typeof ev.ts === 'number' ? { ts: ev.ts } : {}),
      },
      workspaceId: wsId,
      accountId: acctId,
      timer,
    })
  }

  clear(): void {
    for (const entry of this.sessionChunkBuffers.values()) {
      clearTimeout(entry.timer)
    }
    this.sessionChunkBuffers.clear()
  }
}
