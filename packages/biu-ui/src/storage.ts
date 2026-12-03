import {
  clearScopedStorage,
  currentStorageWorkspaceId,
  flushDeferredStorageWrites,
  getTrackedScopedStorageKeys,
  readStorageJson,
  readStorageString,
  removeStorageKey,
  writeStorageJson,
  writeStorageString,
  writeStorageStringDeferred,
  type StorageArea,
  type StorageReadOptions,
  type StorageScope,
} from './client-storage.ts'

export {
  clearScopedStorage,
  currentStorageWorkspaceId,
  flushDeferredStorageWrites,
  getTrackedScopedStorageKeys,
  readStorageJson,
  readStorageString,
  removeStorageKey,
  writeStorageJson,
  writeStorageString,
  writeStorageStringDeferred,
  type StorageArea,
  type StorageReadOptions,
  type StorageScope,
}

/**
 * Safely checks whether Web Storage (`localStorage` / `sessionStorage`) is accessible
 * in the current runtime (SSR, jsdom, private browsing, or restricted sandbox).
 */
export function isStorageAvailable(area: StorageArea = 'local'): boolean {
  try {
    if (typeof window === 'undefined') return false
    const storage = area === 'session' ? window.sessionStorage : window.localStorage
    return Boolean(storage && typeof storage.getItem === 'function')
  } catch {
    return false
  }
}

/**
 * Returns the active workspace ID from per-tab sessionStorage with localStorage fallback.
 * Preserves existing `biu.workspaceId` persisted keys without migration breakage.
 */
export function readActiveWorkspaceId(): string {
  return readStorageString('biu.workspaceId', 'session')?.trim() || readStorageString('biu.workspaceId')?.trim() || ''
}

/**
 * Returns the persisted account token from localStorage (`biu.account.token`) or empty string.
 */
export function readAccountToken(): string {
  return readStorageString('biu.account.token')?.trim() || ''
}

export interface TypedStorageSpec<T> {
  key: string
  fallback: T
  area?: StorageArea
  scope?: StorageScope
  validate?: (value: unknown) => value is T
}

export interface TypedStorageHandle<T> {
  readonly key: string
  get(): T
  set(value: T): boolean
  setDeferred(value: T, delayMs?: number): void
  remove(): boolean
}

/**
 * Creates a typed, try-catch safe storage handle backed by `client-storage`.
 * Supports optional `scope: 'workspace'` namespacing so switching workspaces or
 * logging out can clear workspace-scoped keys via `clearScopedStorage()`.
 */
export function createTypedStorage<T>(spec: TypedStorageSpec<T>): TypedStorageHandle<T> {
  const area: StorageArea = spec.area ?? 'local'
  const scope: StorageScope = spec.scope ?? 'global'
  const readOpts: StorageReadOptions = { area, scope }

  return {
    key: spec.key,
    get(): T {
      const value = readStorageJson<unknown>(spec.key, spec.fallback, readOpts)
      if (spec.validate && !spec.validate(value)) return spec.fallback
      return value as T
    },
    set(value: T): boolean {
      return writeStorageJson(spec.key, value, { area, scope })
    },
    setDeferred(value: T, delayMs?: number): void {
      try {
        writeStorageStringDeferred(spec.key, JSON.stringify(value), { area, scope, delayMs })
      } catch {
        /* ignore non-serializable values */
      }
    },
    remove(): boolean {
      return removeStorageKey(spec.key, readOpts)
    },
  }
}
