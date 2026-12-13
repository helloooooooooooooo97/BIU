import {
  currentStorageWorkspaceId,
  flushDeferredStorageWrites,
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
  currentStorageWorkspaceId,
  flushDeferredStorageWrites,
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
  return currentStorageWorkspaceId()
}

/**
 * Returns the persisted account token from localStorage (`biu.account.token`) or empty string.
 */
export function readAccountToken(): string {
  return readStorageString('biu.account.token')?.trim() || ''
}
