import type { AccountStorePort, AuthorizationPort, PermissionAction } from '@biu/host-runtime/ports'
import type { Context } from 'cordis'
import type {
  CollectionListQuery,
  CollectionSpec,
  DbRecord,
  FsdbRecordDelta,
  ListPage,
} from '@biu/type-file-system'
import type { DatabaseAccessPolicy } from '../access-policy.ts'
import type { DatabaseContentRevisions } from '../db-content-revisions.ts'
import type { DatabaseQueryEngine } from '../db-query-engine.ts'
import type { PageRevisionStore } from '../page-revisions-store.ts'
import type { SharesStore } from '../shares-store.ts'
import type { TagStore } from '../tags-store.ts'
import type { DatabaseMutationEventBus } from '../service/mutation-events.ts'

export type DatabaseMutationHost = {
  ctx: Context
  tags: TagStore
  shares: SharesStore
  revisions: PageRevisionStore
  access: DatabaseAccessPolicy
  query: DatabaseQueryEngine
  contentService: DatabaseContentRevisions
  getViewCatalog: () =>
    | {
        remove?(id: string, accountId?: string): unknown
        runWithWarmedPolicyAsync?<T>(accountId: string, fn: () => Promise<T> | T, explicitWorkspaceId?: string): Promise<T>
        flushAsync?(): Promise<void>
      }
    | undefined
  getRecycleAssets: () => (() => void) | undefined
  collection: (pathOrId: string) => CollectionSpec | undefined
  collections: () => Iterable<CollectionSpec>
  collabStore: () => AccountStorePort | undefined
  authorization: () => AuthorizationPort | undefined
  deviceWorkspace: () => boolean
  markDeviceRecord: (collection: string, id: string) => void
  rememberScopeAsync: (collection: string, recordId: string, scope: 'personal' | 'workspace' | 'shared') => Promise<void>
  markPublicViewAsync: (collection: string, recordId: string) => Promise<void>
  attachWorkspaceRecord: (
    collection: string,
    recordId: string,
    policy?: {
      accessMode?: 'inherit' | 'private' | 'members'
      memberDefaultRole?: 'viewer' | 'editor'
      parentCollection?: string
      parentRecordId?: string
    },
  ) => void
  attachWorkspaceRecordAsync?: (
    collection: string,
    recordId: string,
    policy?: {
      accessMode?: 'inherit' | 'private' | 'members'
      memberDefaultRole?: 'viewer' | 'editor'
      parentCollection?: string
      parentRecordId?: string
    },
  ) => Promise<void>
  stampPluginCreateScope: (recordId: string, args?: Record<string, unknown>) => void
  stampPluginCreateScopeAsync?: (recordId: string, args?: Record<string, unknown>) => Promise<void>
  rewriteOverviewRecordPath: (path: string) => string
  requirePath: (path: string, action: PermissionAction) => Promise<void>
  visibleRecordsAsync: <T extends { id?: unknown; pageId?: unknown; collection?: unknown; agentId?: unknown; sourceId?: unknown; tablePath?: unknown }>(
    collection: string,
    rows: T[],
    action?: PermissionAction,
  ) => Promise<T[]>
  assertLiveRecordAsync: (spec: CollectionSpec, id: string, action?: PermissionAction, record?: { id?: unknown }) => Promise<void>
  collectionCanUpdate: (spec: CollectionSpec) => boolean
  decorateRecordAsync: (spec: CollectionSpec, row: DbRecord) => Promise<DbRecord>
  withBanner: (spec: CollectionSpec, row: DbRecord) => DbRecord
  stampActor: (collection: string, recordId: string) => Promise<void>
  persistRecordTagAsync: (spec: CollectionSpec, recordId: string, tag: unknown, record: DbRecord) => Promise<unknown>
  indexTagRecordAsync: (spec: CollectionSpec, record: DbRecord) => Promise<void>
  refreshContentRefsAsync: (spec: CollectionSpec, record: DbRecord, refreshBody?: boolean, knownBody?: string, decorated?: DbRecord) => Promise<void>
  disposeSessionAgents: (ids: string[]) => void
  notifyContentAsync: (path: string) => Promise<void>
  notifyViewCatalog: (path?: string) => void
  deltaBroadcastVisibilityAsync: (collectionPath: string, recordId: string, row?: DbRecord) => Promise<'workspace' | 'private' | 'fallback'>
  bump: (path?: string, delta?: FsdbRecordDelta, opts?: { privateDelta?: boolean; workspaceId?: string }) => void
  withBatchBump: <T>(run: () => Promise<T>) => Promise<T>
  list: (path: string, filter?: Record<string, unknown>, page?: ListPage) => ReturnType<DatabaseQueryEngine['list']>
  logMemberActivity: (input: {
    action: string
    collection: string
    recordId?: string
    recordTitle?: string
    detail?: string
  }) => void
  emitMutation?: (input: Parameters<DatabaseMutationEventBus['emit']>[0]) => void
  hasMutationListeners?: (workspaceId?: string, collection?: string) => boolean
}

export type BatchUpdateOptions = {
  ids?: string[]
  viewId?: string
  filter?: Record<string, unknown>
  q?: string
  fields?: Record<string, unknown>
  updates?: Array<{ id: string; fields: Record<string, unknown> }>
  dryRun?: boolean
  maxRecords?: number
}

export type UpdateRecordResult = { kind: 'record'; path: string; value: DbRecord; warnings?: string[] }

export type CreateRecordResult = {
  kind: 'created'
  path: string
  items: Array<{ kind: 'record'; path: string; value: DbRecord }>
  warnings?: string[]
}

export type DeleteRecordsResult = {
  kind: 'deleted'
  path: string
  ids: string[]
  trash?: boolean
}

export type RemoveRecordsFn = (path: string, query?: CollectionListQuery) => Promise<DeleteRecordsResult>
