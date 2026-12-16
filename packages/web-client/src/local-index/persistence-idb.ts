import {
  IDB_CHUNK_SIZE,
  IDB_CHUNK_STORE,
  IDB_META_STORE,
  IDB_VERSION,
  LOCAL_INDEX_DB_NAME,
  PERSIST_DEBOUNCE_MS,
  type LocalIndexEntry,
  type StoredWorkspaceChunk,
  type StoredWorkspaceMeta,
  type WorkspaceIndexState,
} from './types.ts'

let idbPromise: Promise<IDBDatabase | null> | null = null
let idbDisabled = false

export function isIndexedDbAvailable(): boolean {
  if (idbDisabled) return false
  try {
    return typeof globalThis.indexedDB !== 'undefined' && typeof globalThis.indexedDB.open === 'function'
  } catch {
    return false
  }
}

export function openLocalIndexDb(): Promise<IDBDatabase | null> {
  if (!isIndexedDbAvailable()) return Promise.resolve(null)
  if (idbPromise) return idbPromise
  idbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = globalThis.indexedDB.open(LOCAL_INDEX_DB_NAME, IDB_VERSION)
      req.onupgradeneeded = () => {
        try {
          const db = req.result
          if (!db.objectStoreNames.contains(IDB_META_STORE)) {
            db.createObjectStore(IDB_META_STORE, { keyPath: 'workspaceId' })
          }
          if (!db.objectStoreNames.contains(IDB_CHUNK_STORE)) {
            db.createObjectStore(IDB_CHUNK_STORE, { keyPath: 'key' })
          }
        } catch {
          /* ignore upgrade error */
        }
      }
      req.onsuccess = () => {
        const db = req.result
        db.onversionchange = () => {
          try {
            db.close()
          } catch {
            /* ignore */
          }
          idbPromise = null
        }
        resolve(db)
      }
      req.onerror = () => {
        idbDisabled = true
        idbPromise = null
        resolve(null)
      }
      req.onblocked = () => {
        idbPromise = null
        resolve(null)
      }
    } catch {
      idbDisabled = true
      idbPromise = null
      resolve(null)
    }
  })
  return idbPromise
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    try {
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

function idbTransactionDone(tx: IDBTransaction): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    try {
      tx.oncomplete = () => resolve(true)
      tx.onerror = () => resolve(false)
      tx.onabort = () => resolve(false)
    } catch {
      resolve(false)
    }
  })
}

export function yieldTick(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0)
  })
}

async function persistWorkspaceSnapshot(ws: WorkspaceIndexState): Promise<void> {
  const db = await openLocalIndexDb()
  if (!db) return
  try {
    // Snapshot metadata entries in compact form
    const entries: LocalIndexEntry[] = []
    for (const doc of ws.byKey.values()) {
      entries.push(doc.entry)
    }
    const seq = ws.seq
    const chunkCount = Math.ceil(entries.length / IDB_CHUNK_SIZE)

    // Read previous meta to clean up stale trailing chunks
    let prevChunkCount = 0
    try {
      const readTx = db.transaction(IDB_META_STORE, 'readonly')
      const prevMeta = await idbRequest<StoredWorkspaceMeta | undefined>(
        readTx.objectStore(IDB_META_STORE).get(ws.workspaceId),
      )
      if (prevMeta && typeof prevMeta.chunkCount === 'number') {
        prevChunkCount = prevMeta.chunkCount
      }
    } catch {
      /* ignore read error */
    }

    // Write chunks in non-blocking batches of 4 chunks per transaction
    const CHUNKS_PER_TX = 4
    for (let base = 0; base < chunkCount; base += CHUNKS_PER_TX) {
      const tx = db.transaction(IDB_CHUNK_STORE, 'readwrite')
      const store = tx.objectStore(IDB_CHUNK_STORE)
      const end = Math.min(chunkCount, base + CHUNKS_PER_TX)
      for (let c = base; c < end; c++) {
        const slice = entries.slice(c * IDB_CHUNK_SIZE, (c + 1) * IDB_CHUNK_SIZE)
        const payload: StoredWorkspaceChunk = {
          key: `${ws.workspaceId}#${c}`,
          workspaceId: ws.workspaceId,
          chunkIndex: c,
          entries: slice,
        }
        store.put(payload)
      }
      await idbTransactionDone(tx)
      if (end < chunkCount) {
        await yieldTick()
      }
    }

    // Remove stale trailing chunks & commit meta atomically
    const metaTx = db.transaction([IDB_META_STORE, IDB_CHUNK_STORE], 'readwrite')
    const metaStore = metaTx.objectStore(IDB_META_STORE)
    const chunkStore = metaTx.objectStore(IDB_CHUNK_STORE)
    for (let c = chunkCount; c < prevChunkCount; c++) {
      chunkStore.delete(`${ws.workspaceId}#${c}`)
    }
    const meta: StoredWorkspaceMeta = {
      workspaceId: ws.workspaceId,
      seq,
      updatedAt: Date.now(),
      chunkCount,
      entryCount: entries.length,
    }
    metaStore.put(meta)
    await idbTransactionDone(metaTx)
  } catch {
    /* degrade gracefully to memory-only */
  }
}

export function runPersistLoop(ws: WorkspaceIndexState): Promise<void> {
  if (ws.persistInflight) {
    ws.persistQueued = true
    return ws.persistInflight
  }
  const run = (async () => {
    try {
      await persistWorkspaceSnapshot(ws)
    } finally {
      ws.persistInflight = null
      if (ws.persistQueued) {
        ws.persistQueued = false
        void runPersistLoop(ws)
      }
    }
  })()
  ws.persistInflight = run
  return run
}

export function schedulePersist(ws: WorkspaceIndexState): void {
  if (!isIndexedDbAvailable()) return
  if (ws.dirtyPersistTimer !== null) {
    clearTimeout(ws.dirtyPersistTimer)
  }
  ws.dirtyPersistTimer = setTimeout(() => {
    ws.dirtyPersistTimer = null
    void runPersistLoop(ws)
  }, PERSIST_DEBOUNCE_MS)
}

export async function flushWorkspacePersist(ws: WorkspaceIndexState): Promise<void> {
  if (ws.dirtyPersistTimer !== null) {
    clearTimeout(ws.dirtyPersistTimer)
    ws.dirtyPersistTimer = null
    await runPersistLoop(ws)
  } else if (ws.persistInflight) {
    await ws.persistInflight
  }
}

export async function loadWorkspaceSnapshotFromIdb(
  workspaceId: string,
  onChunk: (entries: LocalIndexEntry[], metaSeq: number) => void,
): Promise<{ ok: boolean; seq: number }> {
  const db = await openLocalIndexDb()
  if (!db) return { ok: false, seq: 0 }
  try {
    const metaTx = db.transaction(IDB_META_STORE, 'readonly')
    const meta = await idbRequest<StoredWorkspaceMeta | undefined>(
      metaTx.objectStore(IDB_META_STORE).get(workspaceId),
    )
    if (!meta || !meta.chunkCount) {
      return { ok: true, seq: 0 }
    }

    for (let c = 0; c < meta.chunkCount; c++) {
      const chunkTx = db.transaction(IDB_CHUNK_STORE, 'readonly')
      const chunk = await idbRequest<StoredWorkspaceChunk | undefined>(
        chunkTx.objectStore(IDB_CHUNK_STORE).get(`${workspaceId}#${c}`),
      )
      if (chunk && Array.isArray(chunk.entries) && chunk.entries.length > 0) {
        onChunk(chunk.entries, meta.seq)
      }
      if (c + 1 < meta.chunkCount) {
        await yieldTick()
      }
    }
    return { ok: true, seq: meta.seq }
  } catch {
    return { ok: false, seq: 0 }
  }
}

export function resetIdbStateForTest(): void {
  if (idbPromise) {
    void idbPromise.then((db) => {
      try {
        db?.close()
      } catch {
        /* ignore */
      }
    })
    idbPromise = null
  }
  idbDisabled = false
}
