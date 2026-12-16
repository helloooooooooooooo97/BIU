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

export const IDB_VERSION = 1
export const IDB_META_STORE = 'meta'
export const IDB_CHUNK_STORE = 'chunks'
export const IDB_CHUNK_SIZE = 500
export const PERSIST_DEBOUNCE_MS = 250
export const BROADCAST_BATCH_SIZE = 250
export const POSTING_SET_THRESHOLD = 64
export const MAX_ASCII_TRIGRAMS_PER_TOKEN = 24
export const MAX_QUERY_POSTING_LISTS = 8
export const DEFAULT_SEARCH_LIMIT = 20

export const VALID_KINDS = new Set<LocalIndexKind>(['page', 'channel', 'session', 'agent', 'record'])

export type PostingList = number | number[] | Set<number>

export interface IndexedDoc {
  docId: number
  key: string
  entry: LocalIndexEntry
  titleLower: string
  subtitleLower: string
  tagsLower: string[]
  idLower: string
  searchText: string
}

export interface WorkspaceIndexState {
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

export interface StoredWorkspaceMeta {
  workspaceId: string
  seq: number
  updatedAt: number
  chunkCount: number
  entryCount: number
}

export interface StoredWorkspaceChunk {
  key: string
  workspaceId: string
  chunkIndex: number
  entries: LocalIndexEntry[]
}

export type SyncDeltaMessage =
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
