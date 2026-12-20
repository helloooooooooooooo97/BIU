import {
  REVIEW_DWELL_MS,
  type AgentActivityState,
  type AgentStatusSnapshot,
} from '@biu/web-client/agent-status'

export { REVIEW_DWELL_MS, type AgentActivityState, type AgentStatusSnapshot }

export const AGENT_REVIEWED_AT_STORAGE_KEY = 'biu:agent-reviewed-at:v1'
const MAX_REVIEWED_ENTRIES = 200

const NON_ERROR_END_REASONS = new Set(['complete', 'end_turn', 'done', 'empty', 'stop'])
const ERROR_END_REASONS = new Set([
  'error',
  'llm-error',
  'failed',
  'cancelled',
  'canceled',
  'aborted',
  'rate_limit',
  'rate-limit',
  'interrupted',
  'timeout',
  'max-steps',
  'max_steps',
  'tool-loop-detected',
  'host-restart',
])

/**
 * Classifies whether a `turn/end` reason represents an abnormal/error termination.
 * Normal endings (`complete`, `end_turn`, `done`, `empty`, `undefined`) return `false`.
 */
export function isErrorEndReason(reason?: string | null): boolean {
  if (typeof reason !== 'string') return false
  const normalized = reason.trim().toLowerCase()
  if (!normalized) return false
  if (NON_ERROR_END_REASONS.has(normalized)) return false
  if (ERROR_END_REASONS.has(normalized)) return true
  return (
    normalized.includes('error') ||
    normalized.includes('fail') ||
    normalized.includes('cancel') ||
    normalized.includes('abort') ||
    normalized.includes('rate_limit') ||
    normalized.includes('rate-limit') ||
    normalized.includes('interrupt')
  )
}

export interface DeriveAgentActivityStateInput {
  busy?: boolean
  waitingCount?: number
  errorReason?: string | null
  hasUnreadReview?: boolean
}

/**
 * Pure 5-state priority reducer:
 * `waiting` > `error` > `working` > `review` > `idle`
 */
export function deriveAgentActivityState(input: DeriveAgentActivityStateInput): AgentActivityState {
  if (typeof input.waitingCount === 'number' && input.waitingCount > 0) return 'waiting'
  if (typeof input.errorReason === 'string' && input.errorReason.trim().length > 0) return 'error'
  if (input.busy) return 'working'
  if (input.hasUnreadReview) return 'review'
  return 'idle'
}

export function formatAgentActivitySummary(input: {
  state: AgentActivityState
  waitingCount?: number
  errorReason?: string | null
}): string | undefined {
  switch (input.state) {
    case 'waiting': {
      const count = typeof input.waitingCount === 'number' && input.waitingCount > 0 ? input.waitingCount : 1
      return count > 1 ? `Waiting for ${count} approvals` : 'Waiting for approval'
    }
    case 'error': {
      const reason = typeof input.errorReason === 'string' ? input.errorReason.trim() : ''
      return reason ? `Stopped (${reason})` : 'Error'
    }
    case 'working':
      return 'Working'
    case 'review':
      return 'Ready for review'
    case 'idle':
    default:
      return undefined
  }
}

export interface AgentActivityMapsInput {
  busyAgents: Record<string, true>
  waitingAgents: Record<string, number>
  errorAgents: Record<string, string>
  reviewAgents: Record<string, number>
  agentIds?: Iterable<string>
}

function collectAgentIds(input: AgentActivityMapsInput): Set<string> {
  const ids = new Set<string>()
  for (const id of Object.keys(input.busyAgents)) ids.add(id)
  for (const id of Object.keys(input.waitingAgents)) ids.add(id)
  for (const id of Object.keys(input.errorAgents)) ids.add(id)
  for (const id of Object.keys(input.reviewAgents)) ids.add(id)
  if (input.agentIds) {
    for (const id of input.agentIds) {
      if (id) ids.add(id)
    }
  }
  return ids
}

/**
 * Derives a sparse `Record<agentId, AgentActivityState>` containing only non-idle agents.
 * Missing keys are implicitly `'idle'`.
 */
export function deriveAgentStatesRecord(
  input: AgentActivityMapsInput,
): Record<string, AgentActivityState> {
  const out: Record<string, AgentActivityState> = {}
  for (const agentId of collectAgentIds(input)) {
    const state = deriveAgentActivityState({
      busy: Boolean(input.busyAgents[agentId]),
      waitingCount: input.waitingAgents[agentId] ?? 0,
      errorReason: input.errorAgents[agentId],
      hasUnreadReview: Boolean(input.reviewAgents[agentId]),
    })
    if (state !== 'idle') {
      out[agentId] = state
    }
  }
  return out
}

export function agentStatesEqual(
  a: Record<string, AgentActivityState>,
  b: Record<string, AgentActivityState>,
): boolean {
  if (a === b) return true
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (a[key] !== b[key]) return false
  }
  return true
}

export interface AgentSessionIdentity {
  id: string
  title?: string
  mascot?: { shape: string; color: string; eye?: number }
}

export interface BuildAgentStatusMapInput extends AgentActivityMapsInput {
  sessions?: ReadonlyArray<AgentSessionIdentity>
  now?: number
}

/**
 * Builds the `Map<agentId, AgentStatusSnapshot>` published to `@biu/web-client/agent-status`.
 * When `sessions` is supplied, every known session is published with its live `title` and `mascot`
 * (even when `'idle'`) so bound terminal tabs stay in sync with their agent; agents without
 * session metadata are included only when non-idle.
 */
export function buildAgentStatusMap(
  input: BuildAgentStatusMapInput,
): Map<string, AgentStatusSnapshot> {
  const map = new Map<string, AgentStatusSnapshot>()
  const now = input.now ?? Date.now()
  const sessionById = new Map<string, AgentSessionIdentity>()
  if (input.sessions) {
    for (const item of input.sessions) {
      if (item?.id) sessionById.set(item.id, item)
    }
  }
  const ids = collectAgentIds(input)
  for (const id of sessionById.keys()) ids.add(id)

  for (const agentId of ids) {
    const session = sessionById.get(agentId)
    const waitingCount = input.waitingAgents[agentId] ?? 0
    const errorReason = input.errorAgents[agentId]
    const busy = Boolean(input.busyAgents[agentId])
    const reviewTs = input.reviewAgents[agentId]
    const state = deriveAgentActivityState({
      busy,
      waitingCount,
      errorReason,
      hasUnreadReview: Boolean(reviewTs),
    })
    if (state === 'idle' && !session) continue
    const summary = formatAgentActivitySummary({ state, waitingCount, errorReason })
    const updatedAt = state === 'review' && typeof reviewTs === 'number' ? reviewTs : now
    map.set(agentId, {
      state,
      ...(waitingCount > 0 ? { waitingCount } : {}),
      ...(summary ? { summary } : {}),
      updatedAt,
      ...(session?.title ? { title: session.title } : {}),
      ...(session?.mascot ? { mascot: session.mascot } : {}),
    })
  }
  return map
}

function readReviewedMap(): Record<string, number> {
  if (typeof localStorage === 'undefined') return {}
  try {
    const raw = localStorage.getItem(AGENT_REVIEWED_AT_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        out[k] = v
      }
    }
    return out
  } catch {
    return {}
  }
}

/**
 * Reads the persisted timestamp (Unix ms) when `agentId` was last reviewed by the user.
 *
 * Hydration / suppression contract:
 * - `SessionViewService.markAgentReviewed` persists `Math.max(Date.now(), reviewTs)` via
 *   `writeAgentReviewedAt`.
 * - Whenever `SessionViewService` records or reconciles a background `'review'` entry
 *   (e.g. a replayed `turn/end` after WS reconnect / reload, an idle transition, or a cross-tab
 *   `storage` update), it consults `readAgentReviewedAt(agentId)` via `filterUnreviewedAgents`.
 * - Any completion timestamp `<= reviewedAt` is suppressed so already-reviewed agents never
 *   flash `'review'` again; any newer completion (`> reviewedAt`) transitions to `'review'`.
 */
export function readAgentReviewedAt(agentId: string): number | undefined {
  if (!agentId) return undefined
  return readReviewedMap()[agentId]
}

export function isAgentReviewSuppressed(
  agentId: string,
  reviewTs: number,
  reviewedAt: number | undefined = readAgentReviewedAt(agentId),
): boolean {
  if (!agentId || !Number.isFinite(reviewTs)) return false
  return typeof reviewedAt === 'number' && Number.isFinite(reviewedAt) && reviewedAt >= reviewTs
}

export function filterUnreviewedAgents(
  reviewAgents: Record<string, number>,
  getReviewedAt: (agentId: string) => number | undefined = readAgentReviewedAt,
): Record<string, number> {
  let changed = false
  const out: Record<string, number> = {}
  for (const [agentId, reviewTs] of Object.entries(reviewAgents)) {
    if (isAgentReviewSuppressed(agentId, reviewTs, getReviewedAt(agentId))) {
      changed = true
      continue
    }
    out[agentId] = reviewTs
  }
  return changed ? out : reviewAgents
}

export interface HydrateSessionActivityItem {
  id: string
  busy?: boolean
  lastTurnEndedAt?: number
  lastTurnEndReason?: string
}

export interface HydrateActivityFromSessionsInput {
  sessions: ReadonlyArray<HydrateSessionActivityItem>
  activeAgentId: string | null
  busyAgents: Record<string, true>
  errorAgents: Record<string, string>
  reviewAgents: Record<string, number>
  getReviewedAt?: (agentId: string) => number | undefined
}

/**
 * Hydrates `reviewAgents` and `errorAgents` from Host `GET /api/agents` list metadata
 * (`lastTurnEndedAt` / `lastTurnEndReason`), respecting `readAgentReviewedAt` suppression
 * so unread `'review'` and `'error'` rings survive page reload and new tabs without
 * resurrecting already-reviewed turns.
 */
export function hydrateActivityFromSessions(input: HydrateActivityFromSessionsInput): {
  errorAgents?: Record<string, string>
  reviewAgents?: Record<string, number>
} {
  const getReviewedAt = input.getReviewedAt ?? readAgentReviewedAt
  let nextErrorAgents = input.errorAgents
  let nextReviewAgents = input.reviewAgents
  let errorCloned = false
  let reviewCloned = false

  const ensureErrorClone = () => {
    if (!errorCloned) {
      nextErrorAgents = { ...nextErrorAgents }
      errorCloned = true
    }
  }
  const ensureReviewClone = () => {
    if (!reviewCloned) {
      nextReviewAgents = { ...nextReviewAgents }
      reviewCloned = true
    }
  }

  for (const item of input.sessions) {
    const id = typeof item?.id === 'string' ? item.id.trim() : ''
    if (!id) continue
    if (item.busy || input.busyAgents[id]) continue

    const endedAt =
      typeof item.lastTurnEndedAt === 'number' && Number.isFinite(item.lastTurnEndedAt) && item.lastTurnEndedAt > 0
        ? item.lastTurnEndedAt
        : 0
    const reason =
      typeof item.lastTurnEndReason === 'string' && item.lastTurnEndReason.trim()
        ? item.lastTurnEndReason.trim()
        : undefined
    if (!endedAt && !reason) continue

    const reviewedAt = getReviewedAt(id)
    if (endedAt > 0 && isAgentReviewSuppressed(id, endedAt, reviewedAt)) continue

    if (isErrorEndReason(reason)) {
      if (endedAt === 0 && reviewedAt !== undefined) continue
      if (nextErrorAgents[id] !== reason) {
        ensureErrorClone()
        nextErrorAgents[id] = reason!
      }
      if (nextReviewAgents[id] !== undefined) {
        ensureReviewClone()
        delete nextReviewAgents[id]
      }
    } else if (endedAt > 0) {
      if (id === input.activeAgentId) continue
      const existingReview = nextReviewAgents[id] ?? 0
      if (endedAt > existingReview) {
        ensureReviewClone()
        nextReviewAgents[id] = endedAt
      }
    }
  }

  const filteredReviews = filterUnreviewedAgents(nextReviewAgents, getReviewedAt)
  const reviewChanged = filteredReviews !== input.reviewAgents
  const errorChanged = nextErrorAgents !== input.errorAgents

  return {
    ...(errorChanged ? { errorAgents: nextErrorAgents } : {}),
    ...(reviewChanged ? { reviewAgents: filteredReviews } : {}),
  }
}

export function writeAgentReviewedAt(agentId: string, ts = Date.now()): void {
  if (!agentId || typeof localStorage === 'undefined') return
  try {
    const current = readReviewedMap()
    current[agentId] = ts
    const entries = Object.entries(current)
    const trimmed =
      entries.length > MAX_REVIEWED_ENTRIES
        ? Object.fromEntries(entries.sort((a, b) => b[1] - a[1]).slice(0, MAX_REVIEWED_ENTRIES))
        : current
    localStorage.setItem(AGENT_REVIEWED_AT_STORAGE_KEY, JSON.stringify(trimmed))
  } catch {
    /* ignore storage quota / privacy mode errors */
  }
}

export function clearAgentReviewedAtForTests(): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.removeItem(AGENT_REVIEWED_AT_STORAGE_KEY)
  } catch {
    /* ignore */
  }
}
