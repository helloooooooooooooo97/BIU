import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import { currentStorageWorkspaceId } from '@biu/web-client/client-storage'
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

interface IdbMirrorSchema extends DBSchema {
  kv: {
    key: string
    value: IdbMirrorRow
  }
}

let dbPromise: Promise<IDBPDatabase<IdbMirrorSchema> | null> | null = null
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

function openNativeDb(): Promise<IDBPDatabase<IdbMirrorSchema> | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  if (!dbPromise) {
    dbPromise = new Promise<IDBPDatabase<IdbMirrorSchema> | null>((resolve) => {
      let settled = false
      const settle = (db: IDBPDatabase<IdbMirrorSchema> | null) => {
        if (settled) return
        settled = true
        resolve(db)
      }
      try {
        openDB<IdbMirrorSchema>(DB_NAME, DB_VERSION, {
          upgrade(db) {
            if (!db.objectStoreNames.contains(STORE_NAME)) {
              db.createObjectStore(STORE_NAME, { keyPath: 'fullKey' })
            }
          },
          blocked() {
            settle(null)
          },
        }).then(settle, () => settle(null))
      } catch {
        settle(null)
      }
    })
  }
  return dbPromise
}

async function deleteRangeByPrefix(prefix: string): Promise<void> {
  const db = await openNativeDb()
  if (!db) return
  try {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`)
    let cursor = await tx.store.openKeyCursor(range)
    const deletes: Array<Promise<void>> = []
    while (cursor) {
      deletes.push(tx.store.delete(cursor.primaryKey))
      cursor = await cursor.continue()
    }
    await Promise.all([...deletes, tx.done])
  } catch {
    /* ignore quota / private browsing errors */
  }
}

const nativeAdapter: IdbMirrorAdapter = {
  async get(fullKey) {
    const db = await openNativeDb()
    if (!db) return null
    try {
      return (await db.get(STORE_NAME, fullKey)) ?? null
    } catch {
      return null
    }
  },
  async applyBatch(ops) {
    if (!ops.length) return
    const db = await openNativeDb()
    if (!db) return
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      await Promise.all([
        ...ops.map((item) => (item.op === 'put' ? tx.store.put(item.row) : tx.store.delete(item.fullKey))),
        tx.done,
      ])
    } catch {
      /* ignore quota / private browsing errors */
    }
  },
  async deleteByPrefix(workspaceId, kind, logicalPrefix) {
    await deleteRangeByPrefix(makeFullKey(workspaceId, kind, logicalPrefix))
  },
  async clearWorkspace(workspaceId) {
    await deleteRangeByPrefix(`${workspaceId}::`)
  },
  async prune({ now, maxAgeMs, maxEntries }) {
    const db = await openNativeDb()
    if (!db) return 0
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const expiredKeys: string[] = []
      const liveEntries: Array<{ fullKey: string; savedAt: number }> = []
      let cursor = await tx.store.openCursor()
      while (cursor) {
        const row = cursor.value
        const fullKey = String(cursor.primaryKey)
        const savedAt = typeof row?.savedAt === 'number' ? row.savedAt : 0
        if (now - savedAt > maxAgeMs) {
          expiredKeys.push(fullKey)
        } else {
          liveEntries.push({ fullKey, savedAt })
        }
        cursor = await cursor.continue()
      }
      const deletes: Array<Promise<void>> = []
      for (const key of expiredKeys) {
        deletes.push(tx.store.delete(key))
      }
      if (liveEntries.length > maxEntries) {
        liveEntries.sort((a, b) => a.savedAt - b.savedAt)
        const excess = liveEntries.length - maxEntries
        for (let i = 0; i < excess; i += 1) {
          deletes.push(tx.store.delete(liveEntries[i]!.fullKey))
        }
      }
      await Promise.all([...deletes, tx.done])
      return deletes.length
    } catch {
      return 0
    }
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
