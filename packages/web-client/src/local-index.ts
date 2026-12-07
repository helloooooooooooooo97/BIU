/**
 * Memory-capped, local-first workspace metadata index (`@biu/web-client/local-index`).
 *
 * Design invariants:
 * - Metadata-only: strictly truncates fields and NEVER stores heavy document bodies or full logs.
 * - Hard memory cap: `MAX_ENTRIES_PER_WORKSPACE = 20_000` with LRU eviction by `updatedAt`.
 * - Sub-millisecond lookup: adaptive inverted index (ASCII 2-char prefixes + trigrams, CJK 1/2/3-grams)
 *   using integer docIds and compact posting lists (`number | number[] | Set<number>`) so 10,000
 *   mixed English + Chinese entries stay < 6 MB RAM and query in < 1–2ms.
 * - Non-blocking IndexedDB persistence (`biu-local-index-v1`) with chunked writes and graceful
 *   degradation to memory-only mode when `indexedDB` is unavailable.
 * - Cross-tab delta sync via `BroadcastChannel` (`biu-local-index-sync-v1`).
 */

export type LocalIndexKind = 'page' | 'channel' | 'session' | 'agent' | 'record'

export interface LocalIndexEntry {
  id: string
  kind: LocalIndexKind
  collection: string
  title: string
  subtitle?: string
  tags?: string[]
  icon?: string
  updatedAt: number
  workspaceId: string
}

export type LocalIndexEntryInput = Omit<LocalIndexEntry, 'workspaceId' | 'updatedAt'> & {
  workspaceId?: string
  updatedAt?: number
}

export type LocalIndexRemoveKey =
  | string
  | {
      id: string
      collection?: string
      kind?: LocalIndexKind
    }

export interface LocalIndexSearchOptions {
  kind?: LocalIndexKind | readonly LocalIndexKind[]
  collection?: string | readonly string[]
  limit?: number
}

export interface LocalIndexStats {
  workspaceId: string
  entryCount: number
  maxEntries: number
  tokenCount: number
  trigramCount: number
  estimatedBytes: number
  seq: number
  hydrated: boolean
}

export const MAX_ENTRIES_PER_WORKSPACE = 20_000
export const LOCAL_INDEX_DB_NAME = 'biu-local-index-v1'
export const LOCAL_INDEX_BROADCAST_CHANNEL = 'biu-local-index-sync-v1'

export const MAX_TITLE_CHARS = 240
export const MAX_SUBTITLE_CHARS = 200
export const MAX_TAGS = 16
export const MAX_TAG_CHARS = 48
export const MAX_ICON_CHARS = 128
export const MAX_COLLECTION_CHARS = 128
export const MAX_ID_CHARS = 128

const IDB_VERSION = 1
const IDB_META_STORE = 'meta'
const IDB_CHUNK_STORE = 'chunks'
const IDB_CHUNK_SIZE = 500
const PERSIST_DEBOUNCE_MS = 250
const BROADCAST_BATCH_SIZE = 250
const POSTING_SET_THRESHOLD = 64
const MAX_ASCII_TRIGRAMS_PER_TOKEN = 24
const MAX_QUERY_POSTING_LISTS = 8
const DEFAULT_SEARCH_LIMIT = 20

const VALID_KINDS = new Set<LocalIndexKind>(['page', 'channel', 'session', 'agent', 'record'])

type PostingList = number | number[] | Set<number>

interface IndexedDoc {
  docId: number
  key: string
  entry: LocalIndexEntry
  titleLower: string
  subtitleLower: string
  tagsLower: string[]
  idLower: string
  searchText: string
}

interface WorkspaceIndexState {
  workspaceId: string
  nextDocId: number
  byKey: Map<string, IndexedDoc>
  byDocId: Map<number, IndexedDoc>
  /** 2-char ASCII word prefixes + 1-char CJK unigrams. */
  tokenIndex: Map<string, PostingList>
  /** 3-char ASCII trigrams + 2-char and 3-char CJK n-grams. */
  trigramIndex: Map<string, PostingList>
  recentDocIds: number[] | null
  seq: number
  hydrated: boolean
  hydrating: Promise<boolean> | null
  dirtyPersistTimer: ReturnType<typeof setTimeout> | null
  persistInflight: Promise<void> | null
  persistQueued: boolean
}

interface StoredWorkspaceMeta {
  workspaceId: string
  seq: number
  updatedAt: number
  chunkCount: number
  entryCount: number
}

interface StoredWorkspaceChunk {
  key: string
  workspaceId: string
  chunkIndex: number
  entries: LocalIndexEntry[]
}

type SyncDeltaMessage =
  | {
      type: 'upsert'
      sourceId: string
      workspaceId: string
      seq: number
      entries: LocalIndexEntry[]
    }
  | {
      type: 'remove'
      sourceId: string
      workspaceId: string
      seq: number
      keys: LocalIndexRemoveKey[]
    }
  | {
      type: 'clear'
      sourceId: string
      workspaceId: string
      seq: number
    }

const workspaces = new Map<string, WorkspaceIndexState>()
const listeners = new Set<(workspaceId: string) => void>()

let tabSourceId = createTabSourceId()
let broadcastChannel: BroadcastChannel | null = null
let broadcastInitAttempted = false
let idbPromise: Promise<IDBDatabase | null> | null = null
let idbDisabled = false

function createTabSourceId(): string {
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function normalizeWorkspaceId(workspaceId: string): string {
  const clean = String(workspaceId ?? '').trim()
  return clean || 'default'
}

function truncateString(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') {
    if (value == null) return ''
    const coerced = String(value).trim()
    return coerced.length > maxLen ? coerced.slice(0, maxLen) : coerced
  }
  const trimmed = value.trim()
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed
}

function sanitizeTags(tags: unknown): string[] | undefined {
  if (!Array.isArray(tags) || tags.length === 0) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (let i = 0; i < tags.length && out.length < MAX_TAGS; i++) {
    const clean = truncateString(tags[i], MAX_TAG_CHARS)
    if (!clean) continue
    const lower = clean.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push(clean)
  }
  return out.length > 0 ? out : undefined
}

function sanitizeEntry(workspaceId: string, raw: LocalIndexEntryInput): LocalIndexEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const id = truncateString(raw.id, MAX_ID_CHARS)
  if (!id) return null
  const kind: LocalIndexKind = VALID_KINDS.has(raw.kind) ? raw.kind : 'record'
  const collection = truncateString(raw.collection, MAX_COLLECTION_CHARS) || `/${kind}s`
  const title = truncateString(raw.title, MAX_TITLE_CHARS) || id
  const subtitle = truncateString(raw.subtitle, MAX_SUBTITLE_CHARS)
  const tags = sanitizeTags(raw.tags)
  const icon = truncateString(raw.icon, MAX_ICON_CHARS)
  const updatedNum = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
  const wsId = normalizeWorkspaceId(raw.workspaceId || workspaceId)

  const entry: LocalIndexEntry = {
    id,
    kind,
    collection,
    title,
    updatedAt: updatedNum,
    workspaceId: wsId,
  }
  if (subtitle) entry.subtitle = subtitle
  if (tags) entry.tags = tags
  if (icon) entry.icon = icon
  return entry
}

function makeCompositeKey(collection: string, id: string): string {
  return `${collection}\0${id}`
}

function getOrCreateWorkspace(workspaceId: string): WorkspaceIndexState {
  const wsId = normalizeWorkspaceId(workspaceId)
  let ws = workspaces.get(wsId)
  if (!ws) {
    ws = {
      workspaceId: wsId,
      nextDocId: 1,
      byKey: new Map(),
      byDocId: new Map(),
      tokenIndex: new Map(),
      trigramIndex: new Map(),
      recentDocIds: null,
      seq: 0,
      hydrated: false,
      hydrating: null,
      dirtyPersistTimer: null,
      persistInflight: null,
      persistQueued: false,
    }
    workspaces.set(wsId, ws)
  }
  return ws
}

function isAsciiAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122)
}

function isCjkCode(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0xac00 && code <= 0xd7af)
  )
}

function addPosting(index: Map<string, PostingList>, key: string, docId: number): void {
  const existing = index.get(key)
  if (existing === undefined) {
    index.set(key, docId)
    return
  }
  if (typeof existing === 'number') {
    if (existing === docId) return
    index.set(key, [existing, docId])
    return
  }
  if (Array.isArray(existing)) {
    if (existing.includes(docId)) return
    if (existing.length + 1 > POSTING_SET_THRESHOLD) {
      const set = new Set<number>(existing)
      set.add(docId)
      index.set(key, set)
    } else {
      existing.push(docId)
    }
    return
  }
  existing.add(docId)
}

function removePosting(index: Map<string, PostingList>, key: string, docId: number): void {
  const existing = index.get(key)
  if (existing === undefined) return
  if (typeof existing === 'number') {
    if (existing === docId) index.delete(key)
    return
  }
  if (Array.isArray(existing)) {
    const idx = existing.indexOf(docId)
    if (idx === -1) return
    const last = existing.pop()!
    if (idx < existing.length) existing[idx] = last
    if (existing.length === 0) index.delete(key)
    else if (existing.length === 1) index.set(key, existing[0]!)
    return
  }
  existing.delete(docId)
  if (existing.size === 0) {
    index.delete(key)
  }
}

function postingSize(list: PostingList): number {
  if (typeof list === 'number') return 1
  return Array.isArray(list) ? list.length : list.size
}

function postingHas(list: PostingList, docId: number): boolean {
  if (typeof list === 'number') return list === docId
  if (Array.isArray(list)) return list.includes(docId)
  return list.has(docId)
}

function collectTextKeys(text: string, tokenKeys: Set<string>, trigramKeys: Set<string>): void {
  const len = text.length
  let i = 0
  while (i < len) {
    const code = text.charCodeAt(i)
    if (isAsciiAlnum(code)) {
      const start = i
      i += 1
      while (i < len && isAsciiAlnum(text.charCodeAt(i))) i += 1
      const runLen = i - start
      if (runLen >= 2) {
        tokenKeys.add(text.slice(start, start + 2))
        if (runLen >= 3) {
          const maxTri = Math.min(runLen - 2, MAX_ASCII_TRIGRAMS_PER_TOKEN)
          for (let j = 0; j < maxTri; j++) {
            trigramKeys.add(text.slice(start + j, start + j + 3))
          }
        }
      }
      continue
    }
    if (isCjkCode(code)) {
      const start = i
      i += 1
      while (i < len && isCjkCode(text.charCodeAt(i))) i += 1
      const end = i
      for (let pos = start; pos < end; pos++) {
        tokenKeys.add(text.charAt(pos))
        if (pos + 2 <= end) {
          trigramKeys.add(text.slice(pos, pos + 2))
        }
        if (pos + 3 <= end) {
          trigramKeys.add(text.slice(pos, pos + 3))
        }
      }
      continue
    }
    i += 1
  }
}

function buildIndexedDoc(docId: number, key: string, entry: LocalIndexEntry): IndexedDoc {
  const titleLower = entry.title.toLowerCase()
  const subtitleLower = entry.subtitle ? entry.subtitle.toLowerCase() : ''
  const tagsLower = entry.tags ? entry.tags.map((t) => t.toLowerCase()) : []
  const idLower = entry.id.toLowerCase()
  let searchText = titleLower
  if (subtitleLower) searchText += `\n${subtitleLower}`
  if (tagsLower.length > 0) searchText += `\n${tagsLower.join(' ')}`
  if (idLower !== titleLower) searchText += `\n${idLower}`
  return {
    docId,
    key,
    entry,
    titleLower,
    subtitleLower,
    tagsLower,
    idLower,
    searchText,
  }
}

function indexDoc(ws: WorkspaceIndexState, doc: IndexedDoc): void {
  const tokenKeys = new Set<string>()
  const trigramKeys = new Set<string>()
  collectTextKeys(doc.titleLower, tokenKeys, trigramKeys)
  if (doc.subtitleLower) collectTextKeys(doc.subtitleLower, tokenKeys, trigramKeys)
  for (let i = 0; i < doc.tagsLower.length; i++) {
    collectTextKeys(doc.tagsLower[i]!, tokenKeys, trigramKeys)
  }
  if (doc.idLower !== doc.titleLower) {
    collectTextKeys(doc.idLower, tokenKeys, trigramKeys)
  }
  for (const k of tokenKeys) addPosting(ws.tokenIndex, k, doc.docId)
  for (const k of trigramKeys) addPosting(ws.trigramIndex, k, doc.docId)
}

function unindexDoc(ws: WorkspaceIndexState, doc: IndexedDoc): void {
  const tokenKeys = new Set<string>()
  const trigramKeys = new Set<string>()
  collectTextKeys(doc.titleLower, tokenKeys, trigramKeys)
  if (doc.subtitleLower) collectTextKeys(doc.subtitleLower, tokenKeys, trigramKeys)
  for (let i = 0; i < doc.tagsLower.length; i++) {
    collectTextKeys(doc.tagsLower[i]!, tokenKeys, trigramKeys)
  }
  if (doc.idLower !== doc.titleLower) {
    collectTextKeys(doc.idLower, tokenKeys, trigramKeys)
  }
  for (const k of tokenKeys) removePosting(ws.tokenIndex, k, doc.docId)
  for (const k of trigramKeys) removePosting(ws.trigramIndex, k, doc.docId)
}

function evictExcessEntries(ws: WorkspaceIndexState): number {
  const overflow = ws.byKey.size - MAX_ENTRIES_PER_WORKSPACE
  if (overflow <= 0) return 0
  const all = Array.from(ws.byKey.values())
  all.sort((a, b) => a.entry.updatedAt - b.entry.updatedAt || a.docId - b.docId)
  for (let i = 0; i < overflow; i++) {
    const victim = all[i]!
    unindexDoc(ws, victim)
    ws.byKey.delete(victim.key)
    ws.byDocId.delete(victim.docId)
  }
  ws.recentDocIds = null
  return overflow
}

function ensureRecentDocIds(ws: WorkspaceIndexState): number[] {
  if (ws.recentDocIds) return ws.recentDocIds
  const docs = Array.from(ws.byKey.values())
  docs.sort((a, b) => b.entry.updatedAt - a.entry.updatedAt || a.entry.id.localeCompare(b.entry.id))
  const ids = new Array<number>(docs.length)
  for (let i = 0; i < docs.length; i++) {
    ids[i] = docs[i]!.docId
  }
  ws.recentDocIds = ids
  return ids
}

function notifyListeners(workspaceId: string): void {
  if (listeners.size === 0) return
  for (const listener of listeners) {
    try {
      listener(workspaceId)
    } catch {
      /* isolate subscriber errors */
    }
  }
}

export function subscribeLocalIndex(listener: (workspaceId: string) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

// ---------------------------------------------------------------------------
// Cross-Tab Delta Sync (BroadcastChannel)
// ---------------------------------------------------------------------------

function ensureBroadcastChannel(): BroadcastChannel | null {
  if (broadcastChannel) return broadcastChannel
  if (broadcastInitAttempted) return null
  broadcastInitAttempted = true
  try {
    const BC = globalThis.BroadcastChannel
    if (typeof BC !== 'function') return null
    const ch = new BC(LOCAL_INDEX_BROADCAST_CHANNEL)
    ch.onmessage = (event: MessageEvent) => {
      handleBroadcastMessage(event.data as SyncDeltaMessage | null)
    }
    broadcastChannel = ch
    return ch
  } catch {
    return null
  }
}

function handleBroadcastMessage(msg: SyncDeltaMessage | null): void {
  if (!msg || typeof msg !== 'object' || msg.sourceId === tabSourceId) return
  const wsId = normalizeWorkspaceId(msg.workspaceId)
  if (msg.type === 'upsert' && Array.isArray(msg.entries)) {
    const ws = getOrCreateWorkspace(wsId)
    applyUpsertInternal(ws, msg.entries, { broadcast: false, persist: false, incomingSeq: msg.seq })
  } else if (msg.type === 'remove' && Array.isArray(msg.keys)) {
    const ws = workspaces.get(wsId)
    if (!ws) return
    applyRemoveInternal(ws, msg.keys, { broadcast: false, persist: false, incomingSeq: msg.seq })
  } else if (msg.type === 'clear') {
    const ws = workspaces.get(wsId)
    if (!ws) return
    applyClearInternal(ws, { broadcast: false, persist: false, incomingSeq: msg.seq })
  }
}

function postBroadcastDelta(msg: SyncDeltaMessage): void {
  const ch = ensureBroadcastChannel()
  if (!ch) return
  try {
    ch.postMessage(msg)
  } catch {
    /* ignore closed/restricted channel */
  }
}

// ---------------------------------------------------------------------------
// IndexedDB Persistence (`biu-local-index-v1`)
// ---------------------------------------------------------------------------

function isIndexedDbAvailable(): boolean {
  if (idbDisabled) return false
  try {
    return typeof globalThis.indexedDB !== 'undefined' && typeof globalThis.indexedDB.open === 'function'
  } catch {
    return false
  }
}

function openLocalIndexDb(): Promise<IDBDatabase | null> {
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

function yieldTick(): Promise<void> {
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

function runPersistLoop(ws: WorkspaceIndexState): Promise<void> {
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

function schedulePersist(ws: WorkspaceIndexState): void {
  if (!isIndexedDbAvailable()) return
  if (ws.dirtyPersistTimer !== null) {
    clearTimeout(ws.dirtyPersistTimer)
  }
  ws.dirtyPersistTimer = setTimeout(() => {
    ws.dirtyPersistTimer = null
    void runPersistLoop(ws)
  }, PERSIST_DEBOUNCE_MS)
}

export async function flushLocalIndexPersistence(workspaceId?: string): Promise<void> {
  if (workspaceId !== undefined) {
    const ws = workspaces.get(normalizeWorkspaceId(workspaceId))
    if (!ws) return
    if (ws.dirtyPersistTimer !== null) {
      clearTimeout(ws.dirtyPersistTimer)
      ws.dirtyPersistTimer = null
      await runPersistLoop(ws)
    } else if (ws.persistInflight) {
      await ws.persistInflight
    }
    return
  }
  const tasks: Promise<void>[] = []
  for (const ws of workspaces.values()) {
    if (ws.dirtyPersistTimer !== null) {
      clearTimeout(ws.dirtyPersistTimer)
      ws.dirtyPersistTimer = null
      tasks.push(runPersistLoop(ws))
    } else if (ws.persistInflight) {
      tasks.push(ws.persistInflight)
    }
  }
  await Promise.all(tasks)
}

// ---------------------------------------------------------------------------
// Mutations (Upsert / Remove / Clear / Hydrate)
// ---------------------------------------------------------------------------

function applyUpsertInternal(
  ws: WorkspaceIndexState,
  entries: readonly LocalIndexEntryInput[],
  opts: { broadcast: boolean; persist: boolean; incomingSeq?: number; preserveExistingNewer?: boolean },
): number {
  if (!entries.length) return 0
  const applied: LocalIndexEntry[] = []
  for (let i = 0; i < entries.length; i++) {
    const clean = sanitizeEntry(ws.workspaceId, entries[i]!)
    if (!clean) continue
    const key = makeCompositeKey(clean.collection, clean.id)
    const existing = ws.byKey.get(key)
    if (existing) {
      if (opts.preserveExistingNewer && existing.entry.updatedAt >= clean.updatedAt) {
        continue
      }
      // Fast-path skip if identical metadata
      const prev = existing.entry
      if (
        prev.title === clean.title &&
        prev.subtitle === clean.subtitle &&
        prev.icon === clean.icon &&
        prev.kind === clean.kind &&
        prev.updatedAt === clean.updatedAt &&
        sameStringArray(prev.tags, clean.tags)
      ) {
        continue
      }
      unindexDoc(ws, existing)
      const updated = buildIndexedDoc(existing.docId, key, clean)
      ws.byKey.set(key, updated)
      ws.byDocId.set(existing.docId, updated)
      indexDoc(ws, updated)
      applied.push(clean)
    } else {
      const docId = ws.nextDocId++
      const doc = buildIndexedDoc(docId, key, clean)
      ws.byKey.set(key, doc)
      ws.byDocId.set(docId, doc)
      indexDoc(ws, doc)
      applied.push(clean)
    }
  }

  if (applied.length === 0) return 0
  ws.recentDocIds = null
  evictExcessEntries(ws)
  ws.seq = opts.incomingSeq !== undefined ? Math.max(ws.seq, opts.incomingSeq) : ws.seq + 1

  if (opts.persist) {
    schedulePersist(ws)
  }
  if (opts.broadcast) {
    for (let i = 0; i < applied.length; i += BROADCAST_BATCH_SIZE) {
      postBroadcastDelta({
        type: 'upsert',
        sourceId: tabSourceId,
        workspaceId: ws.workspaceId,
        seq: ws.seq,
        entries: applied.slice(i, i + BROADCAST_BATCH_SIZE),
      })
    }
  }
  notifyListeners(ws.workspaceId)
  return applied.length
}

function sameStringArray(a?: string[], b?: string[]): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function applyRemoveInternal(
  ws: WorkspaceIndexState,
  keys: readonly LocalIndexRemoveKey[],
  opts: { broadcast: boolean; persist: boolean; incomingSeq?: number },
): number {
  if (!keys.length || ws.byKey.size === 0) return 0
  let removed = 0
  const bareIds: Array<{ id: string; kind?: LocalIndexKind }> = []

  for (let i = 0; i < keys.length; i++) {
    const raw = keys[i]
    if (typeof raw === 'string') {
      const clean = raw.trim()
      if (!clean) continue
      if (clean.includes('\0')) {
        const doc = ws.byKey.get(clean)
        if (doc) {
          unindexDoc(ws, doc)
          ws.byKey.delete(doc.key)
          ws.byDocId.delete(doc.docId)
          removed += 1
        }
      } else {
        bareIds.push({ id: clean })
      }
    } else if (raw && typeof raw === 'object' && raw.id) {
      const id = truncateString(raw.id, MAX_ID_CHARS)
      if (!id) continue
      if (raw.collection) {
        const col = truncateString(raw.collection, MAX_COLLECTION_CHARS)
        const doc = ws.byKey.get(makeCompositeKey(col, id))
        if (doc) {
          unindexDoc(ws, doc)
          ws.byKey.delete(doc.key)
          ws.byDocId.delete(doc.docId)
          removed += 1
        }
      } else {
        bareIds.push({ id, kind: raw.kind })
      }
    }
  }

  if (bareIds.length > 0) {
    const idSet = new Set(bareIds.map((item) => item.id))
    const kindById = new Map<string, Set<LocalIndexKind>>()
    for (const item of bareIds) {
      if (item.kind) {
        let set = kindById.get(item.id)
        if (!set) {
          set = new Set()
          kindById.set(item.id, set)
        }
        set.add(item.kind)
      }
    }
    const toDelete: IndexedDoc[] = []
    for (const doc of ws.byKey.values()) {
      if (!idSet.has(doc.entry.id)) continue
      const allowedKinds = kindById.get(doc.entry.id)
      if (allowedKinds && !allowedKinds.has(doc.entry.kind)) continue
      toDelete.push(doc)
    }
    for (const doc of toDelete) {
      unindexDoc(ws, doc)
      ws.byKey.delete(doc.key)
      ws.byDocId.delete(doc.docId)
      removed += 1
    }
  }

  if (removed === 0) return 0
  ws.recentDocIds = null
  ws.seq = opts.incomingSeq !== undefined ? Math.max(ws.seq, opts.incomingSeq) : ws.seq + 1
  if (opts.persist) {
    schedulePersist(ws)
  }
  if (opts.broadcast) {
    postBroadcastDelta({
      type: 'remove',
      sourceId: tabSourceId,
      workspaceId: ws.workspaceId,
      seq: ws.seq,
      keys: [...keys],
    })
  }
  notifyListeners(ws.workspaceId)
  return removed
}

function applyClearInternal(
  ws: WorkspaceIndexState,
  opts: { broadcast: boolean; persist: boolean; incomingSeq?: number },
): void {
  const hadData = ws.byKey.size > 0
  ws.byKey.clear()
  ws.byDocId.clear()
  ws.tokenIndex.clear()
  ws.trigramIndex.clear()
  ws.recentDocIds = null
  ws.seq = opts.incomingSeq !== undefined ? Math.max(ws.seq, opts.incomingSeq) : ws.seq + 1

  if (opts.persist) {
    schedulePersist(ws)
  }
  if (opts.broadcast) {
    postBroadcastDelta({
      type: 'clear',
      sourceId: tabSourceId,
      workspaceId: ws.workspaceId,
      seq: ws.seq,
    })
  }
  if (hadData) {
    notifyListeners(ws.workspaceId)
  }
}

export function upsertLocalIndexEntries(
  workspaceId: string,
  entries: readonly LocalIndexEntryInput[],
  opts?: { broadcast?: boolean; persist?: boolean },
): number {
  ensureBroadcastChannel()
  const ws = getOrCreateWorkspace(workspaceId)
  return applyUpsertInternal(ws, entries, {
    broadcast: opts?.broadcast ?? true,
    persist: opts?.persist ?? true,
  })
}

export function removeLocalIndexEntries(
  workspaceId: string,
  keys: readonly LocalIndexRemoveKey[],
  opts?: { broadcast?: boolean; persist?: boolean },
): number {
  ensureBroadcastChannel()
  const ws = workspaces.get(normalizeWorkspaceId(workspaceId))
  if (!ws) return 0
  return applyRemoveInternal(ws, keys, {
    broadcast: opts?.broadcast ?? true,
    persist: opts?.persist ?? true,
  })
}

export function clearWorkspaceLocalIndex(
  workspaceId: string,
  opts?: { broadcast?: boolean; persist?: boolean },
): void {
  ensureBroadcastChannel()
  const ws = getOrCreateWorkspace(workspaceId)
  applyClearInternal(ws, {
    broadcast: opts?.broadcast ?? true,
    persist: opts?.persist ?? true,
  })
}

export async function hydrateWorkspaceLocalIndex(
  workspaceId: string,
  opts?: { force?: boolean },
): Promise<boolean> {
  ensureBroadcastChannel()
  const ws = getOrCreateWorkspace(workspaceId)
  if (ws.hydrated && !opts?.force) return true
  if (ws.hydrating && !opts?.force) return ws.hydrating

  let run!: Promise<boolean>
  run = (async (): Promise<boolean> => {
    const db = await openLocalIndexDb()
    if (!db) {
      ws.hydrated = true
      return false
    }
    try {
      const metaTx = db.transaction(IDB_META_STORE, 'readonly')
      const meta = await idbRequest<StoredWorkspaceMeta | undefined>(
        metaTx.objectStore(IDB_META_STORE).get(ws.workspaceId),
      )
      if (!meta || !meta.chunkCount) {
        ws.hydrated = true
        return true
      }

      for (let c = 0; c < meta.chunkCount; c++) {
        const chunkTx = db.transaction(IDB_CHUNK_STORE, 'readonly')
        const chunk = await idbRequest<StoredWorkspaceChunk | undefined>(
          chunkTx.objectStore(IDB_CHUNK_STORE).get(`${ws.workspaceId}#${c}`),
        )
        if (chunk && Array.isArray(chunk.entries) && chunk.entries.length > 0) {
          applyUpsertInternal(ws, chunk.entries, {
            broadcast: false,
            persist: false,
            incomingSeq: meta.seq,
            preserveExistingNewer: true,
          })
        }
        if (c + 1 < meta.chunkCount) {
          await yieldTick()
        }
      }
      ws.seq = Math.max(ws.seq, meta.seq)
      ws.hydrated = true
      return true
    } catch {
      ws.hydrated = true
      return false
    } finally {
      if (ws.hydrating === run) ws.hydrating = null
    }
  })()

  ws.hydrating = run
  return run
}

// ---------------------------------------------------------------------------
// Sub-Millisecond Search Engine (ASCII + CJK Inverted Index + Top-K Ranking)
// ---------------------------------------------------------------------------

function extractQueryLookup(
  ws: WorkspaceIndexState,
  terms: string[],
): {
  lists: PostingList[]
  guaranteedEmpty: boolean
  needsFallbackScan: boolean
} {
  const lists: PostingList[] = []
  let needsFallbackScan = false

  for (let t = 0; t < terms.length; t++) {
    const term = terms[t]!
    const len = term.length
    let i = 0
    let termHadStrictList = false
    let termHadShortAscii = false

    while (i < len) {
      const code = term.charCodeAt(i)
      if (isAsciiAlnum(code)) {
        const start = i
        i += 1
        while (i < len && isAsciiAlnum(term.charCodeAt(i))) i += 1
        const runLen = i - start
        if (runLen >= 3) {
          termHadStrictList = true
          // Sample up to 6 trigrams spanning start, middle, end of the token
          const totalTri = runLen - 2
          const step = totalTri <= 6 ? 1 : Math.max(1, Math.floor((totalTri - 1) / 5))
          let lastSampled = -1
          for (let j = 0; j < totalTri; j += step) {
            const tri = term.slice(start + j, start + j + 3)
            const posting = ws.trigramIndex.get(tri)
            if (posting === undefined) {
              return { lists: [], guaranteedEmpty: true, needsFallbackScan: false }
            }
            lists.push(posting)
            lastSampled = j
          }
          // Always include last trigram for suffix selectivity if not already sampled
          if (lastSampled !== totalTri - 1) {
            const lastTri = term.slice(start + totalTri - 1, start + totalTri + 2)
            const posting = ws.trigramIndex.get(lastTri)
            if (posting === undefined) {
              return { lists: [], guaranteedEmpty: true, needsFallbackScan: false }
            }
            lists.push(posting)
          }
        } else if (runLen === 2) {
          termHadShortAscii = true
          const prefix2 = term.slice(start, start + 2)
          const posting = ws.tokenIndex.get(prefix2)
          if (posting !== undefined) {
            lists.push(posting)
          }
        } else {
          // Single-char ASCII: scan fallback if no stricter term narrows candidates
          termHadShortAscii = true
        }
        continue
      }
      if (isCjkCode(code)) {
        const start = i
        i += 1
        while (i < len && isCjkCode(term.charCodeAt(i))) i += 1
        const runLen = i - start
        termHadStrictList = true
        if (runLen >= 3) {
          const totalTri = runLen - 2
          const step = totalTri <= 6 ? 1 : Math.max(1, Math.floor((totalTri - 1) / 5))
          let lastSampled = -1
          for (let j = 0; j < totalTri; j += step) {
            const tri = term.slice(start + j, start + j + 3)
            const posting = ws.trigramIndex.get(tri)
            if (posting === undefined) {
              return { lists: [], guaranteedEmpty: true, needsFallbackScan: false }
            }
            lists.push(posting)
            lastSampled = j
          }
          if (lastSampled !== totalTri - 1) {
            const lastTri = term.slice(start + totalTri - 1, start + totalTri + 2)
            const posting = ws.trigramIndex.get(lastTri)
            if (posting === undefined) {
              return { lists: [], guaranteedEmpty: true, needsFallbackScan: false }
            }
            lists.push(posting)
          }
        } else if (runLen === 2) {
          const bi = term.slice(start, start + 2)
          const posting = ws.trigramIndex.get(bi)
          if (posting === undefined) {
            return { lists: [], guaranteedEmpty: true, needsFallbackScan: false }
          }
          lists.push(posting)
        } else {
          const uni = term.charAt(start)
          const posting = ws.tokenIndex.get(uni)
          if (posting === undefined) {
            return { lists: [], guaranteedEmpty: true, needsFallbackScan: false }
          }
          lists.push(posting)
        }
        continue
      }
      i += 1
    }

    if (!termHadStrictList && termHadShortAscii) {
      needsFallbackScan = true
    } else if (!termHadStrictList && !termHadShortAscii) {
      // Pure punctuation term
      needsFallbackScan = true
    }
  }

  return { lists, guaranteedEmpty: false, needsFallbackScan }
}

function intersectPostings(rawLists: PostingList[]): number[] {
  if (rawLists.length === 0) return []
  if (rawLists.length === 1) {
    const only = rawLists[0]!
    if (typeof only === 'number') return [only]
    return Array.isArray(only) ? only : Array.from(only)
  }

  // Sort smallest first and cap to most selective lists
  const lists = rawLists.slice().sort((a, b) => postingSize(a) - postingSize(b))
  const count = Math.min(lists.length, MAX_QUERY_POSTING_LISTS)
  const smallest = lists[0]!

  if (typeof smallest === 'number') {
    for (let i = 1; i < count; i++) {
      if (!postingHas(lists[i]!, smallest)) return []
    }
    return [smallest]
  }

  const out: number[] = []
  if (Array.isArray(smallest)) {
    for (let j = 0; j < smallest.length; j++) {
      const docId = smallest[j]!
      let ok = true
      for (let i = 1; i < count; i++) {
        if (!postingHas(lists[i]!, docId)) {
          ok = false
          break
        }
      }
      if (ok) out.push(docId)
    }
  } else {
    for (const docId of smallest) {
      let ok = true
      for (let i = 1; i < count; i++) {
        if (!postingHas(lists[i]!, docId)) {
          ok = false
          break
        }
      }
      if (ok) out.push(docId)
    }
  }
  return out
}

function isWordBoundaryMatch(text: string, needle: string): boolean {
  let idx = text.indexOf(needle)
  while (idx !== -1) {
    if (idx === 0) return true
    const prev = text.charCodeAt(idx - 1)
    if (!isAsciiAlnum(prev)) return true
    idx = text.indexOf(needle, idx + 1)
  }
  return false
}

function scoreDoc(doc: IndexedDoc, normalizedQuery: string, terms: string[]): number {
  const title = doc.titleLower

  // Fast verification: single-term vs multi-term
  if (terms.length === 1) {
    if (!doc.searchText.includes(normalizedQuery)) return 0
  } else {
    for (let i = 0; i < terms.length; i++) {
      if (!doc.searchText.includes(terms[i]!)) return 0
    }
  }

  let score = 0
  if (title === normalizedQuery) {
    score = 1000
  } else if (title.startsWith(normalizedQuery)) {
    score = 700
  } else if (isWordBoundaryMatch(title, normalizedQuery)) {
    score = 500
  } else if (title.includes(normalizedQuery)) {
    score = 350
  } else if (terms.length > 1) {
    let allInTitle = true
    let allWordBoundary = true
    for (let i = 0; i < terms.length; i++) {
      const term = terms[i]!
      if (!title.includes(term)) {
        allInTitle = false
        break
      }
      if (allWordBoundary && !isWordBoundaryMatch(title, term)) {
        allWordBoundary = false
      }
    }
    if (allInTitle) {
      score = allWordBoundary ? 420 : 280
    }
  }

  if (score === 0) {
    // Check tags, id, subtitle
    for (let i = 0; i < doc.tagsLower.length; i++) {
      const tag = doc.tagsLower[i]!
      if (tag === normalizedQuery) {
        score = Math.max(score, 240)
        break
      }
      if (tag.startsWith(normalizedQuery)) {
        score = Math.max(score, 180)
      } else if (tag.includes(normalizedQuery)) {
        score = Math.max(score, 130)
      }
    }
    if (doc.idLower === normalizedQuery) {
      score = Math.max(score, 220)
    } else if (doc.idLower.startsWith(normalizedQuery)) {
      score = Math.max(score, 150)
    }
    if (doc.subtitleLower && doc.subtitleLower.includes(normalizedQuery)) {
      score = Math.max(score, 120)
    }
    if (score === 0) {
      score = 60
    }
  }

  // Slight compactness tie-break (strictly bounded < 25 so tiers never invert)
  const compactness = Math.max(0, 24 - Math.min(24, Math.floor(title.length / 8)))
  return score + compactness
}

interface ScoredCandidate {
  doc: IndexedDoc
  score: number
}

function isBetterCandidate(a: ScoredCandidate, b: ScoredCandidate): boolean {
  if (a.score !== b.score) return a.score > b.score
  const ua = a.doc.entry.updatedAt
  const ub = b.doc.entry.updatedAt
  if (ua !== ub) return ua > ub
  return a.doc.entry.id < b.doc.entry.id
}

function insertTopK(top: ScoredCandidate[], item: ScoredCandidate, limit: number): void {
  const len = top.length
  if (len === limit && !isBetterCandidate(item, top[len - 1]!)) {
    return
  }
  let pos = len < limit ? len : len - 1
  if (len < limit) {
    top.push(item)
  } else {
    top[pos] = item
  }
  while (pos > 0 && isBetterCandidate(top[pos]!, top[pos - 1]!)) {
    const tmp = top[pos - 1]!
    top[pos - 1] = top[pos]!
    top[pos] = tmp
    pos -= 1
  }
}

function buildFilterSets(opts?: LocalIndexSearchOptions): {
  kindSet: Set<LocalIndexKind> | null
  singleKind: LocalIndexKind | null
  collectionSet: Set<string> | null
  singleCollection: string | null
} {
  let kindSet: Set<LocalIndexKind> | null = null
  let singleKind: LocalIndexKind | null = null
  if (opts?.kind !== undefined) {
    if (Array.isArray(opts.kind)) {
      if (opts.kind.length === 1) singleKind = opts.kind[0]!
      else if (opts.kind.length > 1) kindSet = new Set(opts.kind)
    } else {
      singleKind = opts.kind as LocalIndexKind
    }
  }
  let collectionSet: Set<string> | null = null
  let singleCollection: string | null = null
  if (opts?.collection !== undefined) {
    if (Array.isArray(opts.collection)) {
      if (opts.collection.length === 1) singleCollection = opts.collection[0]!
      else if (opts.collection.length > 1) collectionSet = new Set(opts.collection)
    } else {
      singleCollection = opts.collection as string
    }
  }
  return { kindSet, singleKind, collectionSet, singleCollection }
}

function matchesFilter(
  entry: LocalIndexEntry,
  singleKind: LocalIndexKind | null,
  kindSet: Set<LocalIndexKind> | null,
  singleCollection: string | null,
  collectionSet: Set<string> | null,
): boolean {
  if (singleKind !== null && entry.kind !== singleKind) return false
  if (kindSet !== null && !kindSet.has(entry.kind)) return false
  if (singleCollection !== null && entry.collection !== singleCollection) return false
  if (collectionSet !== null && !collectionSet.has(entry.collection)) return false
  return true
}

export function searchLocalIndex(
  workspaceId: string,
  query: string,
  opts?: LocalIndexSearchOptions,
): LocalIndexEntry[] {
  const ws = workspaces.get(normalizeWorkspaceId(workspaceId))
  if (!ws || ws.byKey.size === 0) return []

  const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? DEFAULT_SEARCH_LIMIT)))
  const { kindSet, singleKind, collectionSet, singleCollection } = buildFilterSets(opts)
  const normalizedQuery = String(query ?? '').trim().toLowerCase()

  // Empty query: return most recently updated matching entries in O(limit)
  if (!normalizedQuery) {
    const recent = ensureRecentDocIds(ws)
    const out: LocalIndexEntry[] = []
    for (let i = 0; i < recent.length && out.length < limit; i++) {
      const doc = ws.byDocId.get(recent[i]!)
      if (!doc) continue
      if (!matchesFilter(doc.entry, singleKind, kindSet, singleCollection, collectionSet)) continue
      out.push(doc.entry)
    }
    return out
  }

  const terms = normalizedQuery.split(/\s+/).filter(Boolean)
  const lookup = extractQueryLookup(ws, terms)
  if (lookup.guaranteedEmpty) return []

  const top: ScoredCandidate[] = []
  const seenDocIds = lookup.needsFallbackScan ? new Set<number>() : null

  const visitCandidate = (docId: number) => {
    const doc = ws.byDocId.get(docId)
    if (!doc) return
    if (!matchesFilter(doc.entry, singleKind, kindSet, singleCollection, collectionSet)) return
    const score = scoreDoc(doc, normalizedQuery, terms)
    if (score <= 0) return
    if (seenDocIds) seenDocIds.add(docId)
    insertTopK(top, { doc, score }, limit)
  }

  if (lookup.lists.length === 1) {
    const only = lookup.lists[0]!
    if (typeof only === 'number') {
      visitCandidate(only)
    } else if (Array.isArray(only)) {
      for (let i = 0; i < only.length; i++) visitCandidate(only[i]!)
    } else {
      for (const docId of only) visitCandidate(docId)
    }
  } else if (lookup.lists.length > 1) {
    const candidates = intersectPostings(lookup.lists)
    for (let i = 0; i < candidates.length; i++) {
      visitCandidate(candidates[i]!)
    }
  }

  // Fallback scan only for 1-2 char ASCII or pure-punctuation queries when index didn't fill top-K
  if (lookup.needsFallbackScan && top.length < limit) {
    const recent = ensureRecentDocIds(ws)
    for (let i = 0; i < recent.length; i++) {
      const docId = recent[i]!
      if (seenDocIds!.has(docId)) continue
      const doc = ws.byDocId.get(docId)
      if (!doc) continue
      if (!matchesFilter(doc.entry, singleKind, kindSet, singleCollection, collectionSet)) continue
      const score = scoreDoc(doc, normalizedQuery, terms)
      if (score <= 0) continue
      insertTopK(top, { doc, score }, limit)
    }
  }

  const results = new Array<LocalIndexEntry>(top.length)
  for (let i = 0; i < top.length; i++) {
    results[i] = top[i]!.doc.entry
  }
  return results
}

export function getLocalIndexStats(workspaceId: string): LocalIndexStats {
  const wsId = normalizeWorkspaceId(workspaceId)
  const ws = workspaces.get(wsId)
  if (!ws) {
    return {
      workspaceId: wsId,
      entryCount: 0,
      maxEntries: MAX_ENTRIES_PER_WORKSPACE,
      tokenCount: 0,
      trigramCount: 0,
      estimatedBytes: 0,
      seq: 0,
      hydrated: false,
    }
  }

  let estimatedBytes = 0
  for (const doc of ws.byKey.values()) {
    // Object overhead + strings (UTF-16 2 bytes/char)
    estimatedBytes += 128 + doc.searchText.length * 2 + doc.entry.collection.length * 2
    if (doc.entry.icon) estimatedBytes += doc.entry.icon.length * 2
  }
  for (const [k, list] of ws.tokenIndex) {
    estimatedBytes += 32 + k.length * 2 + postingSize(list) * 8
  }
  for (const [k, list] of ws.trigramIndex) {
    estimatedBytes += 32 + k.length * 2 + postingSize(list) * 8
  }

  return {
    workspaceId: wsId,
    entryCount: ws.byKey.size,
    maxEntries: MAX_ENTRIES_PER_WORKSPACE,
    tokenCount: ws.tokenIndex.size,
    trigramCount: ws.trigramIndex.size,
    estimatedBytes,
    seq: ws.seq,
    hydrated: ws.hydrated,
  }
}

/**
 * Reset all in-memory state, timers, broadcast channels, and cached IDB handles (tests only).
 */
export function resetLocalIndexForTest(): void {
  for (const ws of workspaces.values()) {
    if (ws.dirtyPersistTimer !== null) {
      clearTimeout(ws.dirtyPersistTimer)
      ws.dirtyPersistTimer = null
    }
  }
  workspaces.clear()
  listeners.clear()
  if (broadcastChannel) {
    try {
      broadcastChannel.close()
    } catch {
      /* ignore */
    }
    broadcastChannel = null
  }
  broadcastInitAttempted = false
  tabSourceId = createTabSourceId()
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
