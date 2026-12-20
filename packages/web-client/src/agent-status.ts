/**
 * Unified 5-state Agent Activity store: bridges `@biu/web-session-view` state derivation
 * to `@biu/web-app-shell` and `@biu/core-terminal/web` without circular imports.
 * Zero React dependency; consumers use `useSyncExternalStore` with the exports below.
 */
import { createExternalStore } from './external-store.ts'

export type AgentActivityState = 'idle' | 'working' | 'waiting' | 'review' | 'error'

/** Minimum dwell time (ms) a focused, visible pane stays open before auto-clearing `'review'`. */
export const REVIEW_DWELL_MS = 500

export interface AgentStatusMascot {
  shape: string
  color: string
  eye?: number
}

export interface AgentStatusSnapshot {
  state: AgentActivityState
  waitingCount?: number
  summary?: string
  updatedAt?: number
  title?: string
  mascot?: AgentStatusMascot
}

const EMPTY_MAP: ReadonlyMap<string, AgentStatusSnapshot> = new Map()

const statusStore = createExternalStore<ReadonlyMap<string, AgentStatusSnapshot>>(EMPTY_MAP)
let currentOwner: object | undefined

function sameMascot(a?: AgentStatusMascot, b?: AgentStatusMascot): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.shape === b.shape && a.color === b.color && a.eye === b.eye
}

function sameSnapshot(a: AgentStatusSnapshot, b: AgentStatusSnapshot): boolean {
  return (
    a.state === b.state &&
    (a.waitingCount ?? 0) === (b.waitingCount ?? 0) &&
    (a.summary ?? '') === (b.summary ?? '') &&
    (a.title ?? '') === (b.title ?? '') &&
    sameMascot(a.mascot, b.mascot)
  )
}

function sameStatusMap(
  prev: ReadonlyMap<string, AgentStatusSnapshot>,
  next: ReadonlyMap<string, AgentStatusSnapshot>,
): boolean {
  if (prev === next) return true
  if (prev.size !== next.size) return false
  for (const [key, value] of next) {
    const existing = prev.get(key)
    if (!existing || !sameSnapshot(existing, value)) return false
  }
  return true
}

function normalizeInput(
  input: ReadonlyMap<string, AgentStatusSnapshot> | Record<string, AgentStatusSnapshot>,
  prev: ReadonlyMap<string, AgentStatusSnapshot>,
): Map<string, AgentStatusSnapshot> {
  const next = new Map<string, AgentStatusSnapshot>()
  const entries: Iterable<[string, AgentStatusSnapshot]> =
    input instanceof Map ? input.entries() : Object.entries(input)
  for (const [rawId, snapshot] of entries) {
    const id = typeof rawId === 'string' ? rawId.trim() : ''
    if (!id || !snapshot) continue
    const existing = prev.get(id)
    if (existing && sameSnapshot(existing, snapshot)) {
      // Preserve existing reference & updatedAt when semantic status is unchanged.
      next.set(id, snapshot.updatedAt !== undefined && snapshot.updatedAt !== existing.updatedAt ? { ...existing, updatedAt: snapshot.updatedAt } : existing)
    } else {
      next.set(id, {
        state: snapshot.state,
        ...(typeof snapshot.waitingCount === 'number' && snapshot.waitingCount > 0
          ? { waitingCount: snapshot.waitingCount }
          : {}),
        ...(snapshot.summary ? { summary: snapshot.summary } : {}),
        ...(typeof snapshot.updatedAt === 'number' ? { updatedAt: snapshot.updatedAt } : {}),
        ...(snapshot.title ? { title: snapshot.title } : {}),
        ...(snapshot.mascot ? { mascot: snapshot.mascot } : {}),
      })
    }
  }
  return next
}

export function subscribeAgentStatuses(fn: () => void): () => void {
  return statusStore.subscribe(fn)
}

export function getAgentStatusesSnapshot(): ReadonlyMap<string, AgentStatusSnapshot> {
  return statusStore.getSnapshot()
}

export function getAgentStatus(agentId?: string | null): AgentStatusSnapshot | null {
  const id = typeof agentId === 'string' ? agentId.trim() : ''
  if (!id) return null
  return statusStore.getSnapshot().get(id) ?? null
}

export function setAgentStatuses(
  map: ReadonlyMap<string, AgentStatusSnapshot> | Record<string, AgentStatusSnapshot>,
  owner?: object,
): void {
  if (owner !== undefined) currentOwner = owner
  const prev = statusStore.getSnapshot()
  const next = normalizeInput(map, prev)
  if (sameStatusMap(prev, next)) return
  statusStore.set(next)
}

/** Reset the status map when the owning view service disposes or switches workspace. */
export function resetAgentStatuses(owner?: object): void {
  if (owner !== undefined && currentOwner !== undefined && currentOwner !== owner) return
  if (statusStore.getSnapshot().size > 0) {
    statusStore.set(EMPTY_MAP)
  }
  if (owner === undefined || currentOwner === owner) currentOwner = undefined
}

/** For tests. */
export function clearAgentStatusesForTests(): void {
  currentOwner = undefined
  statusStore.reset(EMPTY_MAP)
}
