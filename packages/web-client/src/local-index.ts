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

import type {
  LocalIndexEntry,
  LocalIndexEntryInput,
  LocalIndexRemoveKey,
  LocalIndexSearchOptions,
  LocalIndexStats,
  SyncDeltaMessage,
  WorkspaceIndexState,
} from './local-index/types.ts'
import { computeWorkspaceStats, normalizeWorkspaceId } from './local-index/posting-index.ts'
import { searchWorkspaceIndex } from './local-index/search-engine.ts'
import {
  flushWorkspacePersist,
  loadWorkspaceSnapshotFromIdb,
  resetIdbStateForTest,
} from './local-index/persistence-idb.ts'
import {
  ensureBroadcastChannel,
  getTabSourceId,
  resetBroadcastSyncForTest,
} from './local-index/broadcast-sync.ts'
import {
  applyClearInternal,
  applyRemoveInternal,
  applyUpsertInternal,
  createWorkspaceState,
  type MutationHooks,
} from './local-index/mutations.ts'

export {
  LOCAL_INDEX_BROADCAST_CHANNEL,
  LOCAL_INDEX_DB_NAME,
  MAX_COLLECTION_CHARS,
  MAX_ENTRIES_PER_WORKSPACE,
  MAX_ICON_CHARS,
  MAX_ID_CHARS,
  MAX_SUBTITLE_CHARS,
  MAX_TAGS,
  MAX_TAG_CHARS,
  MAX_TITLE_CHARS,
  type LocalIndexEntry,
  type LocalIndexEntryInput,
  type LocalIndexKind,
  type LocalIndexRemoveKey,
  type LocalIndexSearchOptions,
  type LocalIndexStats,
} from './local-index/types.ts'

const workspaces = new Map<string, WorkspaceIndexState>()
const listeners = new Set<(workspaceId: string) => void>()

function getOrCreateWorkspace(workspaceId: string): WorkspaceIndexState {
  const wsId = normalizeWorkspaceId(workspaceId)
  let ws = workspaces.get(wsId)
  if (!ws) {
    ws = createWorkspaceState(wsId)
    workspaces.set(wsId, ws)
  }
  return ws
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

function handleBroadcastMessage(msg: SyncDeltaMessage | null): void {
  if (!msg || typeof msg !== 'object' || msg.sourceId === getTabSourceId()) return
  const wsId = normalizeWorkspaceId(msg.workspaceId)
  if (msg.type === 'upsert' && Array.isArray(msg.entries)) {
    const ws = getOrCreateWorkspace(wsId)
    applyUpsertInternal(ws, msg.entries, { broadcast: false, persist: false, incomingSeq: msg.seq }, mutationHooks)
  } else if (msg.type === 'remove' && Array.isArray(msg.keys)) {
    const ws = workspaces.get(wsId)
    if (!ws) return
    applyRemoveInternal(ws, msg.keys, { broadcast: false, persist: false, incomingSeq: msg.seq }, mutationHooks)
  } else if (msg.type === 'clear') {
    const ws = workspaces.get(wsId)
    if (!ws) return
    applyClearInternal(ws, { broadcast: false, persist: false, incomingSeq: msg.seq }, mutationHooks)
  }
}

const mutationHooks: MutationHooks = {
  notifyListeners,
  onBroadcastMessage: handleBroadcastMessage,
}

export function subscribeLocalIndex(listener: (workspaceId: string) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export async function flushLocalIndexPersistence(workspaceId?: string): Promise<void> {
  if (workspaceId !== undefined) {
    const ws = workspaces.get(normalizeWorkspaceId(workspaceId))
    if (!ws) return
    await flushWorkspacePersist(ws)
    return
  }
  const tasks: Promise<void>[] = []
  for (const ws of workspaces.values()) {
    tasks.push(flushWorkspacePersist(ws))
  }
  await Promise.all(tasks)
}

export function upsertLocalIndexEntries(
  workspaceId: string,
  entries: readonly LocalIndexEntryInput[],
  opts?: { broadcast?: boolean; persist?: boolean },
): number {
  ensureBroadcastChannel(handleBroadcastMessage)
  const ws = getOrCreateWorkspace(workspaceId)
  return applyUpsertInternal(
    ws,
    entries,
    {
      broadcast: opts?.broadcast ?? true,
      persist: opts?.persist ?? true,
    },
    mutationHooks,
  )
}

export function removeLocalIndexEntries(
  workspaceId: string,
  keys: readonly LocalIndexRemoveKey[],
  opts?: { broadcast?: boolean; persist?: boolean },
): number {
  ensureBroadcastChannel(handleBroadcastMessage)
  const ws = workspaces.get(normalizeWorkspaceId(workspaceId))
  if (!ws) return 0
  return applyRemoveInternal(
    ws,
    keys,
    {
      broadcast: opts?.broadcast ?? true,
      persist: opts?.persist ?? true,
    },
    mutationHooks,
  )
}

export function clearWorkspaceLocalIndex(
  workspaceId: string,
  opts?: { broadcast?: boolean; persist?: boolean },
): void {
  ensureBroadcastChannel(handleBroadcastMessage)
  const ws = getOrCreateWorkspace(workspaceId)
  applyClearInternal(
    ws,
    {
      broadcast: opts?.broadcast ?? true,
      persist: opts?.persist ?? true,
    },
    mutationHooks,
  )
}

export async function hydrateWorkspaceLocalIndex(
  workspaceId: string,
  opts?: { force?: boolean },
): Promise<boolean> {
  ensureBroadcastChannel(handleBroadcastMessage)
  const ws = getOrCreateWorkspace(workspaceId)
  if (ws.hydrated && !opts?.force) return true
  if (ws.hydrating && !opts?.force) return ws.hydrating

  let run!: Promise<boolean>
  run = (async (): Promise<boolean> => {
    try {
      const result = await loadWorkspaceSnapshotFromIdb(ws.workspaceId, (entries, metaSeq) => {
        applyUpsertInternal(
          ws,
          entries,
          {
            broadcast: false,
            persist: false,
            incomingSeq: metaSeq,
            preserveExistingNewer: true,
          },
          mutationHooks,
        )
      })
      if (result.ok) {
        ws.seq = Math.max(ws.seq, result.seq)
      }
      ws.hydrated = true
      return result.ok
    } finally {
      if (ws.hydrating === run) ws.hydrating = null
    }
  })()

  ws.hydrating = run
  return run
}

export function searchLocalIndex(
  workspaceId: string,
  query: string,
  opts?: LocalIndexSearchOptions,
): LocalIndexEntry[] {
  const ws = workspaces.get(normalizeWorkspaceId(workspaceId))
  if (!ws || ws.byKey.size === 0) return []
  return searchWorkspaceIndex(ws, query, opts)
}

export function getLocalIndexStats(workspaceId: string): LocalIndexStats {
  const wsId = normalizeWorkspaceId(workspaceId)
  return computeWorkspaceStats(wsId, workspaces.get(wsId))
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
  resetBroadcastSyncForTest()
  resetIdbStateForTest()
}
