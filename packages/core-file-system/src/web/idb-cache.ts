import { currentStorageWorkspaceId } from '@biu/biu-ui/client-storage'
import { registerWorkspaceCache } from './workspace-client-store.ts'

export type IdbMirrorKind = 'list' | 'record' | 'content'

export type IdbMirrorRow = {
  fullKey: string
  workspaceId: string
  kind: IdbMirrorKind
  logicalKey: string
  payload: unknown
  savedAt: number
}

export type IdbMirrorAdapter = {
  get: (fullKey: string) => Promise<IdbMirrorRow | null>
  applyBatch: (ops: Array<{ op: 'put'; row: IdbMirrorRow } | { op: 'delete'; fullKey: string }>) => Promise<void>
  deleteByPrefix: (workspaceId: string, kind: IdbMirrorKind, logicalPrefix: string) => Promise<void>
  clearWorkspace: (workspaceId: string) => Promise<void>
}

const DB_NAME = 'biu-fsdb-mirror-v1'
const DB_VERSION = 1
const STORE_NAME = 'kv'
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000
const WRITE_COALESCE_MS = 180

let dbPromise: Promise<IDBDatabase | null> | null = null
let testAdapter: IdbMirrorAdapter | null = null
let lastWorkspaceId = ''

const pendingOps = new Map<string, { op: 'put'; row: IdbMirrorRow } | { op: 'delete'; fullKey: string }>()
let flushTimer: ReturnType<typeof setTimeout> | null = null
let unloadBound = false

function activeWorkspace(): string {
  const ws = currentStorageWorkspaceId().trim()
  lastWorkspaceId = ws || 'default'
  return lastWorkspaceId
}

function makeFullKey(workspaceId: string, kind: IdbMirrorKind, logicalKey: string): string {
  return `${workspaceId}::${kind}::${logicalKey}`
}

function openNativeDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION)
        req.onupgradeneeded = () => {
          const db = req.result
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: 'fullKey' })
          }
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => resolve(null)
        req.onblocked = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
  }
  return dbPromise
}

const nativeAdapter: IdbMirrorAdapter = {
  async get(fullKey) {
    const db = await openNativeDb()
    if (!db) return null
    return new Promise<IdbMirrorRow | null>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly')
        const req = tx.objectStore(STORE_NAME).get(fullKey)
        req.onsuccess = () => resolve((req.result as IdbMirrorRow | undefined) ?? null)
        req.onerror = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
  },
  async applyBatch(ops) {
    if (!ops.length) return
    const db = await openNativeDb()
    if (!db) return
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        const store = tx.objectStore(STORE_NAME)
        for (const item of ops) {
          if (item.op === 'put') store.put(item.row)
          else store.delete(item.fullKey)
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
        tx.onabort = () => resolve()
      } catch {
        resolve()
      }
    })
  },
  async deleteByPrefix(workspaceId, kind, logicalPrefix) {
    const db = await openNativeDb()
    if (!db) return
    const prefix = makeFullKey(workspaceId, kind, logicalPrefix)
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        const store = tx.objectStore(STORE_NAME)
        const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`)
        const cursorReq = store.openKeyCursor(range)
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result
          if (!cursor) return
          store.delete(cursor.primaryKey)
          cursor.continue()
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
        tx.onabort = () => resolve()
      } catch {
        resolve()
      }
    })
  },
  async clearWorkspace(workspaceId) {
    const db = await openNativeDb()
    if (!db) return
    const prefix = `${workspaceId}::`
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        const store = tx.objectStore(STORE_NAME)
        const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`)
        const cursorReq = store.openKeyCursor(range)
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result
          if (!cursor) return
          store.delete(cursor.primaryKey)
          cursor.continue()
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
        tx.onabort = () => resolve()
      } catch {
        resolve()
      }
    })
  },
}

function adapter(): IdbMirrorAdapter {
  return testAdapter ?? nativeAdapter
}

export function setIdbMirrorAdapterForTest(next: IdbMirrorAdapter | null) {
  testAdapter = next
  pendingOps.clear()
  if (flushTimer != null) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
}

export async function flushIdbMirrorWrites(): Promise<void> {
  if (flushTimer != null) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  if (!pendingOps.size) return
  const ops = [...pendingOps.values()]
  pendingOps.clear()
  try {
    await adapter().applyBatch(ops)
  } catch {
    /* ignore quota / private browsing errors */
  }
}

function scheduleFlush() {
  if (typeof window !== 'undefined' && !unloadBound) {
    unloadBound = true
    window.addEventListener('pagehide', () => {
      void flushIdbMirrorWrites()
    })
  }
  if (flushTimer != null) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    void flushIdbMirrorWrites()
  }, WRITE_COALESCE_MS)
}

export function idbPut(kind: IdbMirrorKind, logicalKey: string, payload: unknown) {
  if (!logicalKey) return
  const workspaceId = activeWorkspace()
  const fullKey = makeFullKey(workspaceId, kind, logicalKey)
  pendingOps.set(fullKey, {
    op: 'put',
    row: {
      fullKey,
      workspaceId,
      kind,
      logicalKey,
      payload,
      savedAt: Date.now(),
    },
  })
  scheduleFlush()
}

export async function idbGet<T>(
  kind: IdbMirrorKind,
  logicalKey: string,
  maxAgeMs = DEFAULT_TTL_MS,
): Promise<T | null> {
  if (!logicalKey) return null
  const workspaceId = activeWorkspace()
  const fullKey = makeFullKey(workspaceId, kind, logicalKey)
  const pending = pendingOps.get(fullKey)
  if (pending) {
    if (pending.op === 'delete') return null
    if (Date.now() - pending.row.savedAt > maxAgeMs) return null
    return pending.row.payload as T
  }
  try {
    const row = await adapter().get(fullKey)
    if (!row) return null
    if (row.workspaceId !== workspaceId) return null
    if (Date.now() - row.savedAt > maxAgeMs) return null
    return row.payload as T
  } catch {
    return null
  }
}

export function idbDelete(kind: IdbMirrorKind, logicalKey: string) {
  if (!logicalKey) return
  const workspaceId = activeWorkspace()
  const fullKey = makeFullKey(workspaceId, kind, logicalKey)
  pendingOps.set(fullKey, { op: 'delete', fullKey })
  scheduleFlush()
}

export function idbDeletePrefix(kind: IdbMirrorKind, logicalPrefix: string) {
  const workspaceId = activeWorkspace()
  const fullPrefix = makeFullKey(workspaceId, kind, logicalPrefix)
  for (const key of [...pendingOps.keys()]) {
    if (key.startsWith(fullPrefix)) pendingOps.delete(key)
  }
  void adapter().deleteByPrefix(workspaceId, kind, logicalPrefix).catch(() => {})
}

export function idbClearWorkspace(workspaceId?: string) {
  const ws = (workspaceId ?? lastWorkspaceId) || activeWorkspace()
  const prefix = `${ws}::`
  for (const key of [...pendingOps.keys()]) {
    if (key.startsWith(prefix)) pendingOps.delete(key)
  }
  void adapter().clearWorkspace(ws).catch(() => {})
}

registerWorkspaceCache('fsdb-idb-mirror', () => {
  // 切换工作空间时仅清理未落盘队列，避免误删旧工作空间的离线镜像（每个 workspace 已按 key 前缀隔离）
  pendingOps.clear()
  if (flushTimer != null) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
})
