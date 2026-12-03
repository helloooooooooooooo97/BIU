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
  prune?: (opts: { now: number; maxAgeMs: number; maxEntries: number }) => Promise<number>
}

const DB_NAME = 'biu-fsdb-mirror-v1'
const DB_VERSION = 1
const STORE_NAME = 'kv'
export const DEFAULT_IDB_TTL_MS = 24 * 60 * 60 * 1000
export const MAX_IDB_ENTRIES = 500
export const IDB_SWEEP_WRITE_INTERVAL = 25
const DEFAULT_TTL_MS = DEFAULT_IDB_TTL_MS
const WRITE_COALESCE_MS = 180

let dbPromise: Promise<IDBDatabase | null> | null = null
let testAdapter: IdbMirrorAdapter | null = null
let lastWorkspaceId = ''

const pendingOps = new Map<string, { op: 'put'; row: IdbMirrorRow } | { op: 'delete'; fullKey: string }>()
let flushTimer: ReturnType<typeof setTimeout> | null = null
let unloadBound = false
let writesSinceLastSweep = 0
let sweepScheduled = false
let sweepTimeoutId: ReturnType<typeof setTimeout> | null = null
let sweepIdleId: number | null = null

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
  async prune({ now, maxAgeMs, maxEntries }) {
    const db = await openNativeDb()
    if (!db) return 0
    return new Promise<number>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        const store = tx.objectStore(STORE_NAME)
        const expiredKeys: string[] = []
        const liveEntries: Array<{ fullKey: string; savedAt: number }> = []
        let deleted = 0
        tx.oncomplete = () => resolve(deleted)
        tx.onerror = () => resolve(0)
        tx.onabort = () => resolve(0)
        const cursorReq = store.openCursor()
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result
          if (cursor) {
            const row = cursor.value as IdbMirrorRow | undefined
            const fullKey = String(cursor.primaryKey)
            const savedAt = typeof row?.savedAt === 'number' ? row.savedAt : 0
            if (now - savedAt > maxAgeMs) {
              expiredKeys.push(fullKey)
            } else {
              liveEntries.push({ fullKey, savedAt })
            }
            cursor.continue()
            return
          }
          for (const key of expiredKeys) {
            store.delete(key)
            deleted += 1
          }
          if (liveEntries.length > maxEntries) {
            liveEntries.sort((a, b) => a.savedAt - b.savedAt)
            const excess = liveEntries.length - maxEntries
            for (let i = 0; i < excess; i += 1) {
              store.delete(liveEntries[i]!.fullKey)
              deleted += 1
            }
          }
        }
      } catch {
        resolve(0)
      }
    })
  },
}

function adapter(): IdbMirrorAdapter {
  return testAdapter ?? nativeAdapter
}

function cancelScheduledSweep() {
  sweepScheduled = false
  if (sweepTimeoutId != null) {
    clearTimeout(sweepTimeoutId)
    sweepTimeoutId = null
  }
  if (sweepIdleId != null && typeof cancelIdleCallback === 'function') {
    cancelIdleCallback(sweepIdleId)
    sweepIdleId = null
  }
}

export function setIdbMirrorAdapterForTest(next: IdbMirrorAdapter | null) {
  testAdapter = next
  pendingOps.clear()
  writesSinceLastSweep = 0
  cancelScheduledSweep()
  if (flushTimer != null) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
}

export async function sweepIdbMirrorCache(opts?: {
  maxAgeMs?: number
  maxEntries?: number
}): Promise<number> {
  const pruneFn = adapter().prune
  if (!pruneFn) return 0
  try {
    return await pruneFn({
      now: Date.now(),
      maxAgeMs: opts?.maxAgeMs ?? DEFAULT_TTL_MS,
      maxEntries: opts?.maxEntries ?? MAX_IDB_ENTRIES,
    })
  } catch {
    return 0
  }
}

function scheduleOpportunisticSweep() {
  if (sweepScheduled) return
  sweepScheduled = true
  const run = () => {
    sweepScheduled = false
    sweepTimeoutId = null
    sweepIdleId = null
    void sweepIdbMirrorCache()
  }
  if (typeof requestIdleCallback === 'function') {
    sweepIdleId = requestIdleCallback(run, { timeout: 5000 })
  } else {
    sweepTimeoutId = setTimeout(run, 0)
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
  let putCount = 0
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i]!.op === 'put') putCount += 1
  }
  try {
    await adapter().applyBatch(ops)
  } catch {
    /* ignore quota / private browsing errors */
  }
  if (putCount > 0) {
    writesSinceLastSweep += putCount
    if (writesSinceLastSweep >= IDB_SWEEP_WRITE_INTERVAL) {
      writesSinceLastSweep = 0
      scheduleOpportunisticSweep()
    }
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
    if (Date.now() - pending.row.savedAt > maxAgeMs) {
      pendingOps.set(fullKey, { op: 'delete', fullKey })
      scheduleFlush()
      return null
    }
    return pending.row.payload as T
  }
  try {
    const row = await adapter().get(fullKey)
    if (!row) return null
    if (row.workspaceId !== workspaceId) return null
    if (Date.now() - row.savedAt > maxAgeMs) {
      // Fire-and-forget delete of expired record instead of leaving dead rows forever.
      if (!pendingOps.has(fullKey)) {
        pendingOps.set(fullKey, { op: 'delete', fullKey })
        scheduleFlush()
      }
      return null
    }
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
