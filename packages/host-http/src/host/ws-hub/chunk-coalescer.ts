import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import type { SessionChunkBufferEntry } from './types.ts'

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

  /** Flush any buffered assistant/chunk for `sessionId` immediately before non-chunk events. */
  flush(sessionId: string): void {
    const entry = this.sessionChunkBuffers.get(sessionId)
    if (!entry) return
    clearTimeout(entry.timer)
    this.sessionChunkBuffers.delete(sessionId)
    this.dispatchBroadcast(
      'session',
      { ...entry.payload, event: entry.event },
      entry.workspaceId || undefined,
      entry.accountId || undefined,
    )
  }

  /** Coalesce rapid `assistant/chunk` tokens into 25ms WS frames while strictly preserving event order. */
  enqueue(payload: unknown, coalesceMs = 25): void {
    if (!payload || typeof payload !== 'object') {
      this.dispatchBroadcast('session', payload)
      return
    }
    const rec = payload as Record<string, unknown>
    const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : ''
    const ev = rec.event && typeof rec.event === 'object' ? (rec.event as Record<string, unknown>) : null
    if (!sessionId || !ev || ev.type !== 'assistant/chunk' || typeof ev.text !== 'string' || coalesceMs <= 0) {
      if (sessionId) this.flush(sessionId)
      this.dispatchBroadcast('session', payload)
      return
    }
    const wsId = (typeof rec.workspaceId === 'string' ? rec.workspaceId : '') || currentRequestWorkspaceId()
    const acctId = (typeof rec.accountId === 'string' ? rec.accountId : '') || currentAccountId()
    const channel = typeof ev.channel === 'string' ? ev.channel : undefined
    const existing = this.sessionChunkBuffers.get(sessionId)
    if (existing) {
      if (existing.event.channel === channel && existing.workspaceId === wsId && existing.accountId === acctId) {
        existing.event.text += ev.text
        if (typeof ev.seq === 'number') existing.event.seq = ev.seq
        if (typeof ev.ts === 'number') existing.event.ts = ev.ts
        return
      }
      this.flush(sessionId)
    }
    const timer = setTimeout(() => {
      this.flush(sessionId)
    }, coalesceMs)
    timer.unref?.()
    this.sessionChunkBuffers.set(sessionId, {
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
