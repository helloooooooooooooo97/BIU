import { useCallback, useSyncExternalStore } from 'react'

const EMPTY_BUSY_MAP: Record<string, true> = {}
const NOOP_UNSUB = () => {}

let currentBusy: Record<string, true> = EMPTY_BUSY_MAP
let currentOwner: object | undefined
const listenersByAgentId = new Map<string, Set<() => void>>()

function notifyAgent(agentId: string) {
  const listeners = listenersByAgentId.get(agentId)
  if (!listeners || listeners.size === 0) return
  for (const fn of [...listeners]) {
    try {
      fn()
    } catch {
      /* isolate subscriber errors */
    }
  }
}

/**
 * Sync the active busy-agent map and notify ONLY agent IDs whose busy boolean actually flipped.
 * Pointer-equal maps return immediately in O(1), so streaming chunks never trigger table/cell subscribers.
 */
export function syncAgentBusyMap(next: Record<string, true>, owner?: object): void {
  if (owner !== undefined) currentOwner = owner
  if (next === currentBusy) return
  const prev = currentBusy
  currentBusy = next
  const changed: string[] = []
  for (const agentId in prev) {
    if (Object.prototype.hasOwnProperty.call(prev, agentId) && !next[agentId]) {
      changed.push(agentId)
    }
  }
  for (const agentId in next) {
    if (Object.prototype.hasOwnProperty.call(next, agentId) && !prev[agentId]) {
      changed.push(agentId)
    }
  }
  for (const agentId of changed) {
    notifyAgent(agentId)
  }
}

/** Reset the busy map when the owning view service disposes or switches workspace. */
export function resetAgentBusyMap(owner?: object): void {
  if (owner !== undefined && currentOwner !== undefined && currentOwner !== owner) return
  syncAgentBusyMap(EMPTY_BUSY_MAP)
  if (owner === undefined || currentOwner === owner) currentOwner = undefined
}

export function isAgentBusy(agentId: string): boolean {
  return Boolean(agentId && currentBusy[agentId])
}

export function subscribeAgentBusy(agentId: string, listener: () => void): () => void {
  if (!agentId) return NOOP_UNSUB
  let set = listenersByAgentId.get(agentId)
  if (!set) {
    set = new Set()
    listenersByAgentId.set(agentId, set)
  }
  set.add(listener)
  return () => {
    const current = listenersByAgentId.get(agentId)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) listenersByAgentId.delete(agentId)
  }
}

/**
 * Subscribe to a single agent's busy boolean with per-agentId granularity.
 * Re-renders ONLY when this exact agent flips between idle and running.
 */
export function useAgentBusy(agentId: string | null | undefined): boolean {
  const id = agentId ?? ''
  const subscribe = useCallback(
    (onStoreChange: () => void) => (id ? subscribeAgentBusy(id, onStoreChange) : NOOP_UNSUB),
    [id],
  )
  const getSnapshot = useCallback(() => (id ? isAgentBusy(id) : false), [id])
  return useSyncExternalStore(subscribe, getSnapshot, () => false)
}
