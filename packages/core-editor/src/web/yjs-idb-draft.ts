import * as Y from 'yjs'
import { BoundedMap, registerWorkspaceCache } from '@biu/web-client/cache'

export const YJS_DRAFT_DB_NAME = 'biu-yjs-drafts-v1'
export const YJS_DRAFT_STORE_NAME = 'drafts'
const YJS_DRAFT_DB_VERSION = 1

export type YjsDraftRecord = {
  updates: Uint8Array[]
  updatedAt: number
}

export type ApplyDraftSafelyResult = {
  applied: number
  quarantined: boolean
}

/** 无 IndexedDB 环境下的兜底草稿缓存：LRU 上界，避免长期会话累积无界内存。 */
const MEMORY_DRAFT_LIMIT = 64
const memoryStore = new BoundedMap<string, YjsDraftRecord>(MEMORY_DRAFT_LIMIT)

// 内存兜底草稿属"本工作区临时状态"，切工作区时必须清空，避免上一工作区的未保存草稿泄漏到新工作区。
registerWorkspaceCache('core-editor:yjs-idb-draft:memoryStore', () => {
  memoryStore.clear()
})

let cachedFactory: IDBFactory | null = null
let cachedDbPromise: Promise<IDBDatabase | null> | null = null

function getIndexedDbFactory(): IDBFactory | null {
  try {
    if (typeof globalThis === 'undefined') return null
    const idb = (globalThis as { indexedDB?: IDBFactory | null }).indexedDB
    return idb && typeof idb.open === 'function' ? idb : null
  } catch {
    return null
  }
}

function openDraftDb(): Promise<IDBDatabase | null> {
  const factory = getIndexedDbFactory()
  if (!factory) return Promise.resolve(null)

  if (cachedDbPromise && cachedFactory === factory) {
    return cachedDbPromise
  }

  cachedFactory = factory
  cachedDbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = factory.open(YJS_DRAFT_DB_NAME, YJS_DRAFT_DB_VERSION)
      req.onupgradeneeded = () => {
        try {
          const db = req.result
          if (!db.objectStoreNames.contains(YJS_DRAFT_STORE_NAME)) {
            db.createObjectStore(YJS_DRAFT_STORE_NAME)
          }
        } catch {
          /* ignore upgrade error; onerror will fall back */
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
          if (cachedFactory === factory) {
            cachedDbPromise = null
          }
        }
        db.onclose = () => {
          if (cachedFactory === factory) {
            cachedDbPromise = null
          }
        }
        resolve(db)
      }
      req.onerror = () => {
        if (cachedFactory === factory) cachedDbPromise = null
        resolve(null)
      }
      req.onblocked = () => {
        if (cachedFactory === factory) cachedDbPromise = null
        resolve(null)
      }
    } catch {
      if (cachedFactory === factory) cachedDbPromise = null
      resolve(null)
    }
  })

  return cachedDbPromise
}

function toUint8Array(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength))
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value.slice(0))
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength))
  }
  return null
}

type RawDraftReadResult =
  | { kind: 'empty' }
  | { kind: 'ok'; updates: Uint8Array[] }
  | { kind: 'corrupt' }

function parseStoredRecord(raw: unknown): RawDraftReadResult {
  if (raw == null) return { kind: 'empty' }
  if (typeof raw !== 'object' || !('updates' in raw)) return { kind: 'corrupt' }
  const updatesRaw = (raw as { updates?: unknown }).updates
  if (!Array.isArray(updatesRaw)) return { kind: 'corrupt' }
  const updates: Uint8Array[] = []
  for (const entry of updatesRaw) {
    const bytes = toUint8Array(entry)
    if (!bytes) return { kind: 'corrupt' }
    updates.push(bytes)
  }
  return { kind: 'ok', updates }
}

async function readRawDraft(docPath: string): Promise<RawDraftReadResult> {
  if (!docPath) return { kind: 'empty' }
  const db = await openDraftDb()
  if (!db) {
    const mem = memoryStore.get(docPath)
    return parseStoredRecord(mem ?? null)
  }

  return new Promise<RawDraftReadResult>((resolve) => {
    try {
      const tx = db.transaction(YJS_DRAFT_STORE_NAME, 'readonly')
      const store = tx.objectStore(YJS_DRAFT_STORE_NAME)
      const req = store.get(docPath)
      req.onsuccess = () => resolve(parseStoredRecord(req.result))
      req.onerror = () => {
        const mem = memoryStore.get(docPath)
        resolve(parseStoredRecord(mem ?? null))
      }
    } catch {
      const mem = memoryStore.get(docPath)
      resolve(parseStoredRecord(mem ?? null))
    }
  })
}

export async function appendYjsDraftUpdate(docPath: string, update: Uint8Array): Promise<void> {
  if (!docPath) return
  const copy = new Uint8Array(update.buffer.slice(update.byteOffset, update.byteOffset + update.byteLength))
  const db = await openDraftDb()
  if (!db) {
    const existing = memoryStore.get(docPath)
    const updates = existing ? [...existing.updates, copy] : [copy]
    memoryStore.set(docPath, { updates, updatedAt: Date.now() })
    return
  }

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(YJS_DRAFT_STORE_NAME, 'readwrite')
      const store = tx.objectStore(YJS_DRAFT_STORE_NAME)
      const getReq = store.get(docPath)
      getReq.onsuccess = () => {
        try {
          const parsed = parseStoredRecord(getReq.result)
          const prevUpdates = parsed.kind === 'ok' ? parsed.updates : []
          const next: YjsDraftRecord = {
            updates: [...prevUpdates, copy],
            updatedAt: Date.now(),
          }
          store.put(next, docPath)
        } catch {
          const existing = memoryStore.get(docPath)
          memoryStore.set(docPath, {
            updates: existing ? [...existing.updates, copy] : [copy],
            updatedAt: Date.now(),
          })
        }
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => {
        const existing = memoryStore.get(docPath)
        memoryStore.set(docPath, {
          updates: existing ? [...existing.updates, copy] : [copy],
          updatedAt: Date.now(),
        })
        resolve()
      }
      tx.onabort = () => resolve()
    } catch {
      const existing = memoryStore.get(docPath)
      memoryStore.set(docPath, {
        updates: existing ? [...existing.updates, copy] : [copy],
        updatedAt: Date.now(),
      })
      resolve()
    }
  })
}

export async function clearYjsDraft(docPath: string): Promise<void> {
  if (!docPath) return
  memoryStore.delete(docPath)
  const db = await openDraftDb()
  if (!db) return

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(YJS_DRAFT_STORE_NAME, 'readwrite')
      const store = tx.objectStore(YJS_DRAFT_STORE_NAME)
      store.delete(docPath)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}

/**
 * Safely replays stored IndexedDB draft updates into `ydoc` (Invariant I10).
 *
 * Each update is validated against an isolated sandbox `Y.Doc` cloned from
 * `ydoc`'s current state before being applied to `ydoc` with origin `'idb-draft'`.
 * If any stored update is truncated or corrupted, the draft for `docPath` is
 * immediately quarantined (cleared) without throwing or polluting `ydoc`.
 */
export async function applyDraftSafely(
  ydoc: Y.Doc,
  docPath: string,
): Promise<ApplyDraftSafelyResult> {
  const raw = await readRawDraft(docPath)
  if (raw.kind === 'corrupt') {
    await clearYjsDraft(docPath)
    return { applied: 0, quarantined: true }
  }
  if (raw.kind === 'empty' || raw.updates.length === 0) {
    return { applied: 0, quarantined: false }
  }

  let applied = 0
  const probeDoc = new Y.Doc({ gc: true })
  try {
    const baseState = Y.encodeStateAsUpdate(ydoc)
    if (baseState.byteLength > 0) {
      Y.applyUpdate(probeDoc, baseState, 'idb-draft-probe-init')
    }

    for (const update of raw.updates) {
      if (!(update instanceof Uint8Array) || update.byteLength === 0) {
        await clearYjsDraft(docPath)
        return { applied, quarantined: true }
      }
      try {
        // Validate wire structure and merge cleanly in isolated probe before mutating target ydoc
        Y.decodeUpdate(update)
        Y.applyUpdate(probeDoc, update, 'idb-draft-probe')
        Y.applyUpdate(ydoc, update, 'idb-draft')
        applied += 1
      } catch {
        await clearYjsDraft(docPath)
        return { applied, quarantined: true }
      }
    }

    return { applied, quarantined: false }
  } finally {
    probeDoc.destroy()
  }
}

/** Test-only helper to reset the in-memory fallback store and cached DB handle. */
export function resetYjsDraftStoreForTest(): void {
  memoryStore.clear()
  if (cachedDbPromise) {
    const prev = cachedDbPromise
    cachedDbPromise = null
    cachedFactory = null
    void prev.then((db) => {
      try {
        db?.close()
      } catch {
        /* ignore */
      }
    })
  } else {
    cachedFactory = null
  }
}
