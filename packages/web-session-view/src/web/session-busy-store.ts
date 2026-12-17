import { useCallback, useSyncExternalStore } from 'react'

const EMPTY_BUSY_MAP: Record<string, true> = {}
const NOOP_UNSUB = () => {}

let currentBusy: Record<string, true> = EMPTY_BUSY_MAP
let currentOwner: object | undefined
const listenersById = new Map<string, Set<() => void>>()

function notifyId(id: string) {
  const listeners = listenersById.get(id)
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
 * Sync the active `busySessions` map and notify ONLY session IDs whose busy boolean actually flipped.
 * Pointer-equal maps return immediately in O(1), so streaming chunks never trigger table/cell subscribers.
 */
export function syncSessionBusyMap(next: Record<string, true>, owner?: object): void {
  if (owner !== undefined) currentOwner = owner
  if (next === currentBusy) return
  const prev = currentBusy
  currentBusy = next
  const changed: string[] = []
  for (const id in prev) {
    if (Object.prototype.hasOwnProperty.call(prev, id) && !next[id]) {
      changed.push(id)
    }
  }
  for (const id in next) {
    if (Object.prototype.hasOwnProperty.call(next, id) && !prev[id]) {
      changed.push(id)
    }
  }
  for (const id of changed) {
    notifyId(id)
  }
}

/** Reset the busy map when the owning SessionViewService disposes or switches workspace. */
export function resetSessionBusyMap(owner?: object): void {
  if (owner !== undefined && currentOwner !== undefined && currentOwner !== owner) return
  syncSessionBusyMap(EMPTY_BUSY_MAP)
  if (owner === undefined || currentOwner === owner) currentOwner = undefined
}

export function isSessionBusy(sessionId: string): boolean {
  return Boolean(sessionId && currentBusy[sessionId])
}

export function subscribeSessionBusy(sessionId: string, listener: () => void): () => void {
  if (!sessionId) return NOOP_UNSUB
  let set = listenersById.get(sessionId)
  if (!set) {
    set = new Set()
    listenersById.set(sessionId, set)
  }
  set.add(listener)
  return () => {
    const current = listenersById.get(sessionId)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) listenersById.delete(sessionId)
  }
}

/**
 * Subscribe to a single session's busy boolean with per-sessionId granularity.
 * Re-renders ONLY when this exact session flips between idle and running.
 */
export function useSessionBusy(sessionId: string | null | undefined): boolean {
  const id = sessionId ?? ''
  const subscribe = useCallback(
    (onStoreChange: () => void) => (id ? subscribeSessionBusy(id, onStoreChange) : NOOP_UNSUB),
    [id],
  )
  const getSnapshot = useCallback(() => (id ? isSessionBusy(id) : false), [id])
  return useSyncExternalStore(subscribe, getSnapshot, () => false)
}
