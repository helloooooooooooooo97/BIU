import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { createStore, type StoreApi } from 'zustand/vanilla'

export interface ExternalStoreOptions<T> {
  /** Custom equality comparator; defaults to `Object.is`. */
  equals?: (prev: T, next: T) => boolean
  /** Optional callback invoked whenever a listener subscribes (e.g. lazy server hydration). */
  onSubscribe?: () => void
}

export interface ExternalStore<T> {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => T
  getVersion: () => number
  set: (next: T | ((prev: T) => T)) => T
  /** Reset cached snapshot to re-evaluate lazily on next read (if lazy) or back to a value, then notify. */
  reset: (next?: T) => void
  /** React 19 Compiler-safe hook reading the immutable snapshot or a selector slice. */
  useSnapshot: {
    (): T
    <S>(selector: (snapshot: T) => S): S
  }
}

type StoreBox<T> = {
  value: T
  version: number
}

/**
 * 统一的不可变外部状态原语（底层基于 `zustand/vanilla` + `useStore` + `useShallow`）：
 * - 每次变更生成新的不可变 snapshot 引用，经 Zustand + `useShallow` 驱动 React 19 订阅，
 *   消除未 memoize 的派生 selector 在 React 19 下触发无限重渲染的隐患；
 * - 内置 `Object.is` / 自定义相等判定跳过冗余通知，并隔离订阅者异常；
 * - 支持惰性初始化工厂（`() => T`），便于工作区切换时通过 `reset()` 清空并按需重建。
 */
export function createExternalStore<T>(
  initial: T | (() => T),
  options: ExternalStoreOptions<T> = {},
): ExternalStore<T> {
  const equals = options.equals ?? Object.is
  const isFactory = typeof initial === 'function'
  const initFn = isFactory ? (initial as () => T) : null

  let initialized = !isFactory

  const baseStore = createStore<StoreBox<T>>(() => ({
    value: (isFactory ? undefined : initial) as T,
    version: 0,
  }))

  const resolveBox = (box: StoreBox<T>): T => {
    if (!initialized) {
      const computed = initFn!()
      box.value = computed
      initialized = true
    }
    return box.value
  }

  const getSnapshot = (): T => resolveBox(baseStore.getState())

  const subscribe = (listener: () => void): (() => void) => {
    const unsub = baseStore.subscribe(() => {
      try {
        listener()
      } catch {
        /* isolate subscriber errors */
      }
    })
    options.onSubscribe?.()
    return unsub
  }

  const storeApi: StoreApi<StoreBox<T>> = {
    ...baseStore,
    subscribe: (listener) => {
      const unsub = baseStore.subscribe((state, prevState) => {
        try {
          listener(state, prevState)
        } catch {
          /* isolate subscriber errors */
        }
      })
      options.onSubscribe?.()
      return unsub
    },
    getState: () => {
      const box = baseStore.getState()
      resolveBox(box)
      return box
    },
    getInitialState: () => {
      const box = baseStore.getState()
      resolveBox(box)
      return box
    },
  }

  const set = (nextOrUpdater: T | ((prev: T) => T)): T => {
    const prev = getSnapshot()
    const next =
      typeof nextOrUpdater === 'function'
        ? (nextOrUpdater as (prev: T) => T)(prev)
        : nextOrUpdater
    if (equals(prev, next)) return prev
    initialized = true
    const nextVersion = baseStore.getState().version + 1
    baseStore.setState({ value: next, version: nextVersion }, true)
    return next
  }

  const reset = (next?: T): void => {
    const nextVersion = baseStore.getState().version + 1
    if (next !== undefined) {
      initialized = true
      baseStore.setState({ value: next, version: nextVersion }, true)
    } else if (initFn) {
      initialized = false
      baseStore.setState({ value: undefined as T, version: nextVersion }, true)
    } else {
      initialized = true
      baseStore.setState({ value: initial as T, version: nextVersion }, true)
    }
  }

  function useSnapshot(): T
  function useSnapshot<S>(selector: (state: T) => S): S
  function useSnapshot<S>(selector?: (state: T) => S): T | S {
    const shallowSelector = useShallow((box: StoreBox<T>) => {
      const current = resolveBox(box)
      return selector ? selector(current) : current
    })
    return useStore(storeApi, shallowSelector)
  }

  return {
    subscribe,
    getSnapshot,
    getVersion: () => baseStore.getState().version,
    set,
    reset,
    useSnapshot,
  }
}
