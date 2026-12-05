import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { createStore, type StoreApi } from 'zustand/vanilla'

export interface ExternalStoreOptions<T> {
  equals?: (prev: T, next: T) => boolean
  onSubscribe?: () => void
}

export interface ExternalStore<T> {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => T
  getVersion: () => number
  set: (next: T | ((prev: T) => T)) => T
  reset: (next?: T) => void
  useSnapshot: { (): T; <S>(selector: (snapshot: T) => S): S }
}

type StoreBox<T> = { value: T; version: number }

/** Immutable external store primitive built on `zustand/vanilla` + `useStore` + `useShallow`. */
export function createExternalStore<T>(
  initial: T | (() => T),
  options: ExternalStoreOptions<T> = {},
): ExternalStore<T> {
  const equals = options.equals ?? Object.is
  const initFn = typeof initial === 'function' ? (initial as () => T) : null
  let initialized = !initFn

  const baseStore = createStore<StoreBox<T>>(() => ({
    value: (initFn ? undefined : initial) as T,
    version: 0,
  }))

  const resolveBox = (box: StoreBox<T>): T => {
    if (!initialized) {
      box.value = initFn!()
      initialized = true
    }
    return box.value
  }

  const readBox = (): StoreBox<T> => {
    const box = baseStore.getState()
    resolveBox(box)
    return box
  }

  const safeSubscribe: StoreApi<StoreBox<T>>['subscribe'] = (listener) => {
    const unsub = baseStore.subscribe((state, prev) => {
      try {
        listener(state, prev)
      } catch {
        /* isolate subscriber errors */
      }
    })
    options.onSubscribe?.()
    return unsub
  }

  const storeApi: StoreApi<StoreBox<T>> = {
    ...baseStore,
    subscribe: safeSubscribe,
    getState: readBox,
    getInitialState: readBox,
  }

  const getSnapshot = (): T => resolveBox(baseStore.getState())

  const set = (nextOrUpdater: T | ((prev: T) => T)): T => {
    const prev = getSnapshot()
    const next = typeof nextOrUpdater === 'function' ? (nextOrUpdater as (prev: T) => T)(prev) : nextOrUpdater
    if (equals(prev, next)) return prev
    initialized = true
    baseStore.setState({ value: next, version: baseStore.getState().version + 1 }, true)
    return next
  }

  const reset = (next?: T): void => {
    initialized = next !== undefined || !initFn
    baseStore.setState(
      { value: (next !== undefined ? next : initFn ? undefined : initial) as T, version: baseStore.getState().version + 1 },
      true,
    )
  }

  function useSnapshot(): T
  function useSnapshot<S>(selector: (state: T) => S): S
  function useSnapshot<S>(selector?: (state: T) => S): T | S {
    const shallow = useShallow((box: StoreBox<T>) => {
      const current = resolveBox(box)
      return selector ? selector(current) : current
    })
    return useStore(storeApi, shallow)
  }

  return {
    subscribe: (listener) => safeSubscribe(() => listener()),
    getSnapshot,
    getVersion: () => baseStore.getState().version,
    set,
    reset,
    useSnapshot,
  }
}
