import { useSyncExternalStore } from 'react'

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

/**
 * 统一的不可变外部状态原语（React 19 / React Compiler 原生友好）：
 * - 每次变更生成新的不可变 snapshot 引用，直接由 `useSyncExternalStore` 返回，
 *   消除「忽略返回值 + 外部 getter」模式在 React Compiler 下被缓存为旧快照的隐患；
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
  let snapshot = (isFactory ? undefined : initial) as T
  let version = 0
  const listeners = new Set<() => void>()

  const getSnapshot = (): T => {
    if (!initialized) {
      snapshot = initFn!()
      initialized = true
    }
    return snapshot
  }

  const notify = () => {
    version += 1
    for (const listener of listeners) {
      try {
        listener()
      } catch {
        /* isolate subscriber errors */
      }
    }
  }

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener)
    options.onSubscribe?.()
    return () => {
      listeners.delete(listener)
    }
  }

  const set = (nextOrUpdater: T | ((prev: T) => T)): T => {
    const prev = getSnapshot()
    const next =
      typeof nextOrUpdater === 'function'
        ? (nextOrUpdater as (prev: T) => T)(prev)
        : nextOrUpdater
    if (equals(prev, next)) return prev
    snapshot = next
    initialized = true
    notify()
    return snapshot
  }

  const reset = (next?: T): void => {
    if (next !== undefined) {
      snapshot = next
      initialized = true
    } else if (initFn) {
      initialized = false
      snapshot = undefined as T
    } else {
      snapshot = initial as T
      initialized = true
    }
    notify()
  }

  function useSnapshot(): T
  function useSnapshot<S>(selector: (state: T) => S): S
  function useSnapshot<S>(selector?: (state: T) => S): T | S {
    if (selector) {
      return useSyncExternalStore(
        subscribe,
        () => selector(getSnapshot()),
        () => selector(getSnapshot()),
      )
    }
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  }

  return {
    subscribe,
    getSnapshot,
    getVersion: () => version,
    set,
    reset,
    useSnapshot,
  }
}
