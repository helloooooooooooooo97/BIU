import {
  BROADCAST_BATCH_SIZE,
  MAX_COLLECTION_CHARS,
  MAX_ID_CHARS,
  type IndexedDoc,
  type LocalIndexEntry,
  type LocalIndexEntryInput,
  type LocalIndexKind,
  type LocalIndexRemoveKey,
  type SyncDeltaMessage,
  type WorkspaceIndexState,
} from './types.ts'
import {
  buildIndexedDoc,
  evictExcessEntries,
  indexDoc,
  makeCompositeKey,
  sameStringArray,
  sanitizeEntry,
  truncateString,
  unindexDoc,
} from './posting-index.ts'
import { schedulePersist } from './persistence-idb.ts'
import { getTabSourceId, postBroadcastDelta } from './broadcast-sync.ts'

export interface MutationHooks {
  notifyListeners: (workspaceId: string) => void
  onBroadcastMessage: (msg: SyncDeltaMessage | null) => void
}

export function createWorkspaceState(workspaceId: string): WorkspaceIndexState {
  return {
    workspaceId,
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
}

export function applyUpsertInternal(
  ws: WorkspaceIndexState,
  entries: readonly LocalIndexEntryInput[],
  opts: { broadcast: boolean; persist: boolean; incomingSeq?: number; preserveExistingNewer?: boolean },
  hooks: MutationHooks,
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
    const sourceId = getTabSourceId()
    for (let i = 0; i < applied.length; i += BROADCAST_BATCH_SIZE) {
      postBroadcastDelta(
        {
          type: 'upsert',
          sourceId,
          workspaceId: ws.workspaceId,
          seq: ws.seq,
          entries: applied.slice(i, i + BROADCAST_BATCH_SIZE),
        },
        hooks.onBroadcastMessage,
      )
    }
  }
  hooks.notifyListeners(ws.workspaceId)
  return applied.length
}

export function applyRemoveInternal(
  ws: WorkspaceIndexState,
  keys: readonly LocalIndexRemoveKey[],
  opts: { broadcast: boolean; persist: boolean; incomingSeq?: number },
  hooks: MutationHooks,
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
    postBroadcastDelta(
      {
        type: 'remove',
        sourceId: getTabSourceId(),
        workspaceId: ws.workspaceId,
        seq: ws.seq,
        keys: [...keys],
      },
      hooks.onBroadcastMessage,
    )
  }
  hooks.notifyListeners(ws.workspaceId)
  return removed
}

export function applyClearInternal(
  ws: WorkspaceIndexState,
  opts: { broadcast: boolean; persist: boolean; incomingSeq?: number },
  hooks: MutationHooks,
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
    postBroadcastDelta(
      {
        type: 'clear',
        sourceId: getTabSourceId(),
        workspaceId: ws.workspaceId,
        seq: ws.seq,
      },
      hooks.onBroadcastMessage,
    )
  }
  if (hadData) {
    hooks.notifyListeners(ws.workspaceId)
  }
}
