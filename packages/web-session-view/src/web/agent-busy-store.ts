import { useCallback, useSyncExternalStore } from 'react'

export type AgentRingStatus = 'idle' | 'working' | 'waiting' | 'unread' | 'error'

const EMPTY_BUSY_MAP: Record<string, true> = {}
const EMPTY_STATUS_MAP: Record<string, AgentRingStatus> = {}
const NOOP_UNSUB = () => {}

let currentBusy: Record<string, true> = EMPTY_BUSY_MAP
let currentOwner: object | undefined
const listenersByAgentId = new Map<string, Set<() => void>>()

let currentStatus: Record<string, AgentRingStatus> = EMPTY_STATUS_MAP
let currentStatusOwner: object | undefined
const statusListenersByAgentId = new Map<string, Set<() => void>>()

function notifySet(map: Map<string, Set<() => void>>, agentId: string) {
  const listeners = map.get(agentId)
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
 * Resolve a single agent's outer ring status by attention priority:
 * waiting > error > working > unread > idle.
 */
export function resolveAgentStatus(flags: {
  waiting?: boolean
  error?: boolean
  working?: boolean
  unread?: boolean
}): AgentRingStatus {
  if (flags.waiting) return 'waiting'
  if (flags.error) return 'error'
  if (flags.working) return 'working'
  if (flags.unread) return 'unread'
  return 'idle'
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
    notifySet(listenersByAgentId, agentId)
  }
}

/**
 * Sync the active agent ring-status map and notify ONLY agent IDs whose resolved status flipped.
 */
export function syncAgentStatusMap(next: Record<string, AgentRingStatus>, owner?: object): void {
  if (owner !== undefined) currentStatusOwner = owner
  if (next === currentStatus) return
  const prev = currentStatus
  currentStatus = next
  const changed: string[] = []
  for (const agentId in prev) {
    if (Object.prototype.hasOwnProperty.call(prev, agentId)) {
      const prevVal = prev[agentId] ?? 'idle'
      const nextVal = next[agentId] ?? 'idle'
      if (prevVal !== nextVal) changed.push(agentId)
    }
  }
  for (const agentId in next) {
    if (Object.prototype.hasOwnProperty.call(next, agentId) && !Object.prototype.hasOwnProperty.call(prev, agentId)) {
      if ((next[agentId] ?? 'idle') !== 'idle') changed.push(agentId)
    }
  }
  for (const agentId of changed) {
    notifySet(statusListenersByAgentId, agentId)
  }
}

/** Reset the busy map when the owning view service disposes or switches workspace. */
export function resetAgentBusyMap(owner?: object): void {
  if (owner !== undefined && currentOwner !== undefined && currentOwner !== owner) return
  syncAgentBusyMap(EMPTY_BUSY_MAP)
  if (owner === undefined || currentOwner === owner) currentOwner = undefined
}

/** Reset the ring-status map when the owning view service disposes or switches workspace. */
export function resetAgentStatusMap(owner?: object): void {
  if (owner !== undefined && currentStatusOwner !== undefined && currentStatusOwner !== owner) return
  syncAgentStatusMap(EMPTY_STATUS_MAP)
  if (owner === undefined || currentStatusOwner === owner) currentStatusOwner = undefined
}

export function isAgentBusy(agentId: string): boolean {
  return Boolean(agentId && currentBusy[agentId])
}

export function getAgentStatus(agentId: string): AgentRingStatus {
  if (!agentId) return 'idle'
  return currentStatus[agentId] ?? (currentBusy[agentId] ? 'working' : 'idle')
}

function subscribeInMap(
  map: Map<string, Set<() => void>>,
  agentId: string,
  listener: () => void,
): () => void {
  if (!agentId) return NOOP_UNSUB
  let set = map.get(agentId)
  if (!set) {
    set = new Set()
    map.set(agentId, set)
  }
  set.add(listener)
  return () => {
    const current = map.get(agentId)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) map.delete(agentId)
  }
}

export function subscribeAgentBusy(agentId: string, listener: () => void): () => void {
  return subscribeInMap(listenersByAgentId, agentId, listener)
}

export function subscribeAgentStatus(agentId: string, listener: () => void): () => void {
  return subscribeInMap(statusListenersByAgentId, agentId, listener)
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

/**
 * Subscribe to a single agent's ring status ('idle' | 'working' | 'waiting' | 'unread' | 'error')
 * with per-agentId granularity.
 */
export function useAgentStatus(agentId: string | null | undefined): AgentRingStatus {
  const id = agentId ?? ''
  const subscribe = useCallback(
    (onStoreChange: () => void) => (id ? subscribeAgentStatus(id, onStoreChange) : NOOP_UNSUB),
    [id],
  )
  const getSnapshot = useCallback((): AgentRingStatus => (id ? getAgentStatus(id) : 'idle'), [id])
  return useSyncExternalStore(subscribe, getSnapshot, () => 'idle')
}
