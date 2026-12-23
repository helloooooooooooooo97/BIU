import {
  AGENT_STATE_BATCH_MS,
  AGENT_STATE_FAST_FLUSH_MS,
  type CoarseAgentStateItem,
} from './types.ts'

const MAX_TRACKED_COARSE_AGENTS = 16_384

interface PendingWorkspaceBatch {
  workspaceId: string
  accountId: string
  items: Map<string, CoarseAgentStateItem>
  timer: ReturnType<typeof setTimeout>
  fastScheduled: boolean
}

export interface AgentStateSummaryBatch {
  workspaceId: string
  accountId: string
  items: CoarseAgentStateItem[]
}

function stableEngineSignature(engine: unknown): string {
  if (!engine || typeof engine !== 'object') return ''
  try {
    return JSON.stringify(engine)
  } catch {
    return ''
  }
}

function extractCoarseItem(payload: unknown): { item: CoarseAgentStateItem; signature: string } | null {
  if (!payload || typeof payload !== 'object') return null
  const rec = payload as Record<string, unknown>
  const agentId = typeof rec.agentId === 'string' ? rec.agentId.trim() : ''
  const state = typeof rec.state === 'string' ? rec.state.trim() : ''
  if (!agentId || !state) return null

  const revision = typeof rec.revision === 'number' && Number.isFinite(rec.revision) ? rec.revision : 0
  const waitingCount =
    typeof rec.waitingCount === 'number' && Number.isFinite(rec.waitingCount) ? rec.waitingCount : undefined
  const waitingSource = typeof rec.waitingSource === 'string' ? rec.waitingSource : undefined
  const errorReason = typeof rec.errorReason === 'string' ? rec.errorReason : undefined
  const lastTurnEndedAt =
    typeof rec.lastTurnEndedAt === 'number' && Number.isFinite(rec.lastTurnEndedAt) ? rec.lastTurnEndedAt : undefined
  const lastTurnEndReason = typeof rec.lastTurnEndReason === 'string' ? rec.lastTurnEndReason : undefined
  const lastCompletedRevision =
    typeof rec.lastCompletedRevision === 'number' && Number.isFinite(rec.lastCompletedRevision)
      ? rec.lastCompletedRevision
      : undefined
  const engine = rec.engine !== undefined ? rec.engine : undefined
  const updatedAt = typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : undefined

  const item: CoarseAgentStateItem = {
    agentId,
    state,
    revision,
    ...(waitingCount !== undefined ? { waitingCount } : {}),
    ...(waitingSource !== undefined ? { waitingSource } : {}),
    ...(errorReason !== undefined ? { errorReason } : {}),
    ...(lastTurnEndedAt !== undefined ? { lastTurnEndedAt } : {}),
    ...(lastTurnEndReason !== undefined ? { lastTurnEndReason } : {}),
    ...(lastCompletedRevision !== undefined ? { lastCompletedRevision } : {}),
    ...(engine !== undefined ? { engine } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  }

  // Only coarse fields contribute to change detection; noisy same-state step / progressText ticks are ignored.
  const signature = [
    state,
    waitingCount ?? '',
    waitingSource ?? '',
    errorReason ?? '',
    lastTurnEndedAt ?? '',
    lastTurnEndReason ?? '',
    stableEngineSignature(engine),
  ].join('\0')

  return { item, signature }
}

/**
 * Tier B coalescer for `agent/state` -> `agent/state-batch`.
 * - Tracks only coarse fields (`state`, `revision`, `waitingCount`, `errorReason`, `lastTurnEndedAt`, `engine`)
 *   and drops noisy same-state step/progressText ticks.
 * - Batches per `(workspaceId, accountId)` with a 250ms window.
 * - Fast-flushes in 50ms whenever any agent transitions to `waiting` or `error`.
 */
export class AgentStateSummaryCoalescer {
  private readonly lastSignatureByAgent = new Map<string, string>()
  private readonly pendingByScope = new Map<string, PendingWorkspaceBatch>()
  private readonly batchMs: number
  private readonly fastFlushMs: number

  constructor(
    private readonly onFlush: (batch: AgentStateSummaryBatch) => void,
    opts?: { batchMs?: number; fastFlushMs?: number },
  ) {
    this.batchMs = Math.max(1, opts?.batchMs ?? AGENT_STATE_BATCH_MS)
    this.fastFlushMs = Math.max(1, opts?.fastFlushMs ?? AGENT_STATE_FAST_FLUSH_MS)
  }

  get pendingScopeCount(): number {
    return this.pendingByScope.size
  }

  ingest(payload: unknown, workspaceId: string, accountId: string): boolean {
    const extracted = extractCoarseItem(payload)
    if (!extracted) return false
    const { item, signature } = extracted
    const sigKey = `${workspaceId}\0${item.agentId}`
    const prevSig = this.lastSignatureByAgent.get(sigKey)
    if (prevSig === signature) {
      return false
    }
    this.lastSignatureByAgent.delete(sigKey)
    if (this.lastSignatureByAgent.size >= MAX_TRACKED_COARSE_AGENTS) {
      const oldest = this.lastSignatureByAgent.keys().next().value
      if (oldest !== undefined) this.lastSignatureByAgent.delete(oldest)
    }
    this.lastSignatureByAgent.set(sigKey, signature)

    const isUrgent = item.state === 'waiting' || item.state === 'error'
    const scopeKey = `${workspaceId}\0${accountId}`
    const existing = this.pendingByScope.get(scopeKey)
    if (existing) {
      existing.items.set(item.agentId, item)
      if (isUrgent && !existing.fastScheduled && this.fastFlushMs < this.batchMs) {
        clearTimeout(existing.timer)
        existing.fastScheduled = true
        existing.timer = setTimeout(() => {
          this.flushScope(scopeKey)
        }, this.fastFlushMs)
        existing.timer.unref?.()
      }
      return true
    }

    const delay = isUrgent ? this.fastFlushMs : this.batchMs
    const items = new Map<string, CoarseAgentStateItem>([[item.agentId, item]])
    const timer = setTimeout(() => {
      this.flushScope(scopeKey)
    }, delay)
    timer.unref?.()

    this.pendingByScope.set(scopeKey, {
      workspaceId,
      accountId,
      items,
      timer,
      fastScheduled: isUrgent,
    })
    return true
  }

  flushScope(scopeKey: string): void {
    const batch = this.pendingByScope.get(scopeKey)
    if (!batch) return
    clearTimeout(batch.timer)
    this.pendingByScope.delete(scopeKey)
    if (batch.items.size === 0) return
    this.onFlush({
      workspaceId: batch.workspaceId,
      accountId: batch.accountId,
      items: [...batch.items.values()],
    })
  }

  flushAll(): void {
    for (const key of [...this.pendingByScope.keys()]) {
      this.flushScope(key)
    }
  }

  clear(): void {
    for (const batch of this.pendingByScope.values()) {
      clearTimeout(batch.timer)
    }
    this.pendingByScope.clear()
    this.lastSignatureByAgent.clear()
  }
}
