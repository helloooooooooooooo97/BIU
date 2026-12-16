import type { AccountStorePort, AuthorizationPort, PermissionAction } from '@biu/host-runtime/ports'
import type { Context } from 'cordis'
import type {
  CollectionActionInfo,
  CollectionInfo,
  CollectionListQuery,
  CollectionSchema,
  CollectionSpec,
  DbRecord,
} from '@biu/type-file-system'
import type { SharedViewDef } from '../../share-view-match.ts'
import type { DatabaseAccessPolicy } from '../access-policy.ts'
import type { ActorOverlayHost } from '../actor-overlay.ts'
import type { ListDecorateNeed, VisibleSortedPack } from '../db-query-helpers.ts'
import type { SavedViewsStore } from '../saved-views.ts'
import type { SharesStore } from '../shares-store.ts'
import type { TagStore } from '../tags-store.ts'

export type DatabaseQueryHost = {
  ctx: Context
  tags: TagStore
  shares?: SharesStore
  access: DatabaseAccessPolicy
  getSavedViews: () => SavedViewsStore | undefined
  getViewCatalog: () =>
    | { viewsFor(collectionPath: string, accountId?: string): SharedViewDef[]; remove?(id: string, accountId?: string): unknown }
    | undefined
  collection: (pathOrId: string) => CollectionSpec | undefined
  collectionsList: () => CollectionSpec[]
  publishCollection: (item: CollectionSpec) => CollectionInfo
  collabStore: () => AccountStorePort | undefined
  authorization: () => AuthorizationPort | undefined
  deviceWorkspace: () => boolean
  overviewRowActions: () => CollectionActionInfo[]
  schemaForCurrent: (spec: CollectionSpec, schema?: CollectionSchema) => CollectionSchema
  schemaForCurrentAsync?: (spec: CollectionSpec, schema?: CollectionSchema) => Promise<CollectionSchema>
  visibleRecordsAsync: <T extends { id?: unknown; pageId?: unknown; collection?: unknown; sessionId?: unknown; sourceId?: unknown; tablePath?: unknown }>(
    collection: string,
    rows: T[],
    action?: PermissionAction,
  ) => Promise<T[]>
  assertLiveRecordAsync: (spec: CollectionSpec, id: string, action?: PermissionAction, record?: { id?: unknown }) => Promise<void>
  decorateRecordAsync: (
    spec: CollectionSpec,
    row: DbRecord,
    need?: ListDecorateNeed | null,
    packs?: ReturnType<TagStore['list']>,
    actorHost?: ActorOverlayHost,
  ) => Promise<DbRecord>
  withBanner: (spec: CollectionSpec, row: DbRecord) => DbRecord
  applyTagOverlay: (spec: CollectionSpec, row: DbRecord, packs?: ReturnType<TagStore['list']>) => DbRecord
  applyMetaOverlay: (spec: CollectionSpec, row: DbRecord) => DbRecord
  actorHost: () => ActorOverlayHost
}

export type VisibleRowsCoordinator = {
  visibleSortedCollectionRows: (
    spec: CollectionSpec,
    query: CollectionListQuery,
    sortField: string,
    sortDir: 'asc' | 'desc',
    sorts: Array<{ field: string; dir: 'asc' | 'desc' }> | undefined,
    overlay: boolean,
  ) => Promise<VisibleSortedPack>
}

export type ViewFilterResult = {
  viewId: string
  viewName: string
  filter: Record<string, unknown>
  q?: string
  sortField?: string
  sortDir?: 'asc' | 'desc'
}
