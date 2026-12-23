import type { Context } from 'cordis'
import { currentAccountId } from '@biu/host-runtime/data-paths'
import { getAccountPort, getSessionsPort, type AuthorizationPort, type PermissionAction } from '@biu/host-runtime/ports'
import { resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import type { CollectionSpec, DbRecord, FsdbRecordDelta, ListPage } from '@biu/type-file-system'
import type { SharedViewDef } from '../../share-view-match.ts'
import { DatabaseAccessPolicy } from '../access-policy.ts'
import { stampRecordActor, type ActorOverlayHost } from '../actor-overlay.ts'
import type { FileSystemAssets } from '../assets-store.ts'
import { DatabaseContentRevisions } from '../db-content-revisions.ts'
import { DatabaseMutationEngine } from '../db-mutation-engine.ts'
import { DatabaseQueryEngine } from '../db-query-engine.ts'
import { schemaFor, type ListDecorateNeed } from '../db-query-helpers.ts'
import type { DocAssetEditHost } from '../doc-asset-edit.ts'
import type { PageRevisionStore } from '../page-revisions-store.ts'
import type { RecordViewsStore } from '../record-views.ts'
import type { SavedViewsStore } from '../saved-views.ts'
import type { SharesStore } from '../shares-store.ts'
import type { TagStore } from '../tags-store.ts'
import { DatabaseAccessGuards } from './access-guards.ts'
import { DatabaseBroadcastHub, broadcastDatabaseEvent } from './broadcast.ts'
import { DatabaseMutationEventBus } from './mutation-events.ts'
import { bindDatabaseRuntimePorts, type BoundAuthorizationController } from './plugin-lifecycle.ts'
import {
  disposeSessionAgents,
  isDeviceWorkspace,
  logMemberActivity,
  markDeviceRecord,
} from './runtime-mode.ts'
import {
  applyRecordMetaOverlay,
  applyRecordTagOverlay,
  decorateRecordAsync,
  indexTagRecordAsync,
  overviewRowActions,
  persistRecordTagAsync,
  refreshContentRefsAsync,
  rewriteOverviewRecordPath,
  schemaForCurrent,
  schemaForCurrentAsync,
  withRecordBanner,
  type RecordOverlayHost,
} from './schema-overlay.ts'

export interface DatabaseEngineWiringDeps {
  readonly ctx: Context
  readonly tags: TagStore
  readonly shares: SharesStore
  readonly revisions: PageRevisionStore
  readonly recordViews: RecordViewsStore
  getAssets(): FileSystemAssets
  getSavedViews(): SavedViewsStore | undefined
  getViewCatalog():
    | { viewsFor(collectionPath: string, accountId?: string): SharedViewDef[]; remove?(id: string, accountId?: string): unknown }
    | undefined
  getRecycleAssets(): (() => void) | undefined
  collection(pathOrId: string): CollectionSpec | undefined
  collectionsValues(): IterableIterator<CollectionSpec>
  collectionsList(): CollectionSpec[]
  publishCollection(item: CollectionSpec): ReturnType<typeof import('../db-query-helpers.ts').publicCollection>
  list(path: string, filter?: Record<string, unknown>, page?: ListPage): ReturnType<DatabaseQueryEngine['list']>
  bump(path?: string, delta?: FsdbRecordDelta, opts?: { privateDelta?: boolean; workspaceId?: string }): void
  subscribeAuthInvalidate(auth: AuthorizationPort): () => void
  buildRecordsAllPayload?: () => Record<string, unknown>
  buildContentPayload?: (path: string, privateOnly: boolean) => Record<string, unknown>
  onCollapsedTagsTarget?: (targetPath: string, emit: (payload: Record<string, unknown>) => void) => boolean
  requirePath(path: string, action: PermissionAction): Promise<void>
  rememberScopeAsync(collection: string, recordId: string, scope: 'personal' | 'workspace' | 'shared'): Promise<void>
  markPublicViewAsync(collection: string, recordId: string): Promise<void>
  notifyContentAsync(path: string, version?: number): Promise<void>
  notifyViewCatalog(path?: string): void
  content: DatabaseContentRevisions['content']
  writeContent: DatabaseContentRevisions['writeContent']
  listContentBlocks: DatabaseContentRevisions['listContentBlocks']
  mutateContentBlock: DatabaseContentRevisions['mutateContentBlock']
  contentTitle: DatabaseContentRevisions['contentTitle']
  hasAutomationCandidates?: (workspaceId: string, collection: string) => boolean
}

export interface DatabaseEngines {
  readonly access: DatabaseAccessPolicy
  readonly broadcastHub: DatabaseBroadcastHub
  readonly accessGuards: DatabaseAccessGuards
  readonly queryEngine: DatabaseQueryEngine
  readonly contentService: DatabaseContentRevisions
  readonly mutationEngine: DatabaseMutationEngine
  readonly mutationBus: DatabaseMutationEventBus
  readonly authController: BoundAuthorizationController
  actorHost(): ActorOverlayHost
  docAssetHost(): DocAssetEditHost
}

export function createDatabaseEngines(deps: DatabaseEngineWiringDeps): DatabaseEngines {
  const { ctx, tags, shares, revisions, recordViews } = deps
  const collabStore = () => getAccountPort(ctx)?.store
  const deviceWorkspace = () => isDeviceWorkspace(ctx)

  const actorHost = (): ActorOverlayHost => ({
    tags,
    collection: (pathOrId) => deps.collection(pathOrId),
    workspacePerson: () => null,
    workspacePersonAsync: (accountId) => {
      const store = collabStore()
      return store?.workspacePersonAsync ? store.workspacePersonAsync(accountId) : Promise.resolve(null)
    },
    sessionsService: () => getSessionsPort(ctx),
    accountService: () => getAccountPort(ctx),
  })

  let authController: BoundAuthorizationController | undefined
  const authorization = () => authController?.current()

  const access = new DatabaseAccessPolicy({
    tags,
    shares,
    collabStore,
    authorization,
    deviceWorkspace,
  })

  const overlayHost: RecordOverlayHost = { tags, access, actorHost }

  const decorate = (
    spec: CollectionSpec,
    row: DbRecord,
    need: ListDecorateNeed | null = null,
    packs?: ReturnType<TagStore['list']>,
    ah?: ActorOverlayHost,
  ) => decorateRecordAsync(overlayHost, spec, row, need, packs, ah)

  const refreshRefs = (
    spec: CollectionSpec,
    record: DbRecord,
    refreshBody = true,
    knownBody?: string,
    decorated?: DbRecord,
  ) => refreshContentRefsAsync(overlayHost, spec, record, refreshBody, knownBody, decorated)

  const queryEngine = new DatabaseQueryEngine({
    ctx,
    tags,
    shares,
    access,
    getSavedViews: deps.getSavedViews,
    getViewCatalog: deps.getViewCatalog,
    collection: deps.collection,
    collectionsList: deps.collectionsList,
    publishCollection: deps.publishCollection,
    collabStore,
    authorization,
    deviceWorkspace,
    overviewRowActions: () => overviewRowActions(deps.collectionsList()),
    schemaForCurrent: (spec, schema) =>
      schemaForCurrent(spec, schema ?? schemaFor(spec), deps.collectionsList(), deviceWorkspace()),
    schemaForCurrentAsync: (spec, schema) =>
      schemaForCurrentAsync(spec, schema ?? schemaFor(spec), deps.collectionsList(), deviceWorkspace(), authorization()),
    visibleRecordsAsync: (collection, rows, action) => access.visibleRecordsAsync(collection, rows, action),
    assertLiveRecordAsync: (spec, id, action, record) => access.assertLiveRecordAsync(spec, id, action, record),
    decorateRecordAsync: decorate,
    withBanner: (spec, row) => withRecordBanner(tags, spec, row),
    applyTagOverlay: (spec, row, packs) => applyRecordTagOverlay(tags, spec, row, packs),
    applyMetaOverlay: (spec, row) => applyRecordMetaOverlay(tags, spec, row),
    actorHost,
  })

  const broadcastHub = new DatabaseBroadcastHub({
    ctx,
    tags,
    access,
    authorization,
    deviceWorkspace,
    clearVisibleCaches: (path, workspaceId) => queryEngine.clearVisibleCaches(path, workspaceId),
    buildRecordsAllPayload: deps.buildRecordsAllPayload,
    buildContentPayload: deps.buildContentPayload,
    onCollapsedTagsTarget: deps.onCollapsedTagsTarget,
  })

  const accessGuards = new DatabaseAccessGuards({
    ctx,
    tags,
    access,
    collection: deps.collection,
    collabStore,
    authorization,
    deviceWorkspace,
    markDeviceRecord: (collection, id) => markDeviceRecord(ctx, collection, id),
  })

  const contentService = new DatabaseContentRevisions({
    tags,
    revisions,
    collection: deps.collection,
    rewriteOverviewRecordPath: (path) => rewriteOverviewRecordPath(path, (col) => Boolean(deps.collection(col))),
    assertLiveRecordAsync: (spec, id, action, record) => access.assertLiveRecordAsync(spec, id, action, record),
    collectionCanUpdate: (spec) => Boolean(spec.records?.update && spec.update),
    decorateRecordAsync: decorate,
    withBanner: (spec, row) => withRecordBanner(tags, spec, row),
    stampActor: (collection, recordId) => stampRecordActor(actorHost(), collection, recordId),
    persistRecordTagAsync: (spec, recordId, tag, record) => persistRecordTagAsync(tags, spec, recordId, tag, record),
    indexTagRecordAsync: (spec, record) => indexTagRecordAsync(tags, spec, record),
    refreshContentRefsAsync: refreshRefs,
    notifyContentAsync: deps.notifyContentAsync,
    bump: (path) => deps.bump(path),
    actorHost,
    logMemberActivity: (input) => logMemberActivity(ctx, input),
  })

  const mutationBus = new DatabaseMutationEventBus()

  const mutationEngine = new DatabaseMutationEngine({
    ctx,
    tags,
    shares,
    revisions,
    access,
    query: queryEngine,
    contentService,
    getViewCatalog: deps.getViewCatalog,
    getRecycleAssets: deps.getRecycleAssets,
    collection: deps.collection,
    collections: deps.collectionsValues,
    collabStore,
    authorization,
    deviceWorkspace,
    markDeviceRecord: (collection, id) => markDeviceRecord(ctx, collection, id),
    rememberScopeAsync: deps.rememberScopeAsync,
    markPublicViewAsync: deps.markPublicViewAsync,
    attachWorkspaceRecord: (collection, recordId, policy) => access.attachWorkspaceRecord(collection, recordId, policy),
    attachWorkspaceRecordAsync: (collection, recordId, policy) =>
      access.attachWorkspaceRecordAsync(collection, recordId, policy),
    stampPluginCreateScope: (recordId, args) => accessGuards.stampPluginCreateScope(recordId, args),
    stampPluginCreateScopeAsync: (recordId, args) => accessGuards.stampPluginCreateScopeAsync(recordId, args),
    rewriteOverviewRecordPath: (path) => rewriteOverviewRecordPath(path, (col) => Boolean(deps.collection(col))),
    requirePath: deps.requirePath,
    visibleRecordsAsync: (collection, rows, action) => access.visibleRecordsAsync(collection, rows, action),
    assertLiveRecordAsync: (spec, id, action, record) => access.assertLiveRecordAsync(spec, id, action, record),
    collectionCanUpdate: (spec) => Boolean(spec.records?.update && spec.update),
    decorateRecordAsync: decorate,
    withBanner: (spec, row) => withRecordBanner(tags, spec, row),
    stampActor: (collection, recordId) => stampRecordActor(actorHost(), collection, recordId),
    persistRecordTagAsync: (spec, recordId, tag, record) => persistRecordTagAsync(tags, spec, recordId, tag, record),
    indexTagRecordAsync: (spec, record) => indexTagRecordAsync(tags, spec, record),
    refreshContentRefsAsync: refreshRefs,
    disposeSessionAgents: (ids) => disposeSessionAgents(ctx, ids),
    notifyContentAsync: (path) => deps.notifyContentAsync(path),
    notifyViewCatalog: deps.notifyViewCatalog,
    deltaBroadcastVisibilityAsync: (collectionPath, recordId, row) =>
      broadcastHub.deltaBroadcastVisibilityAsync(collectionPath, recordId, row),
    bump: deps.bump,
    withBatchBump: (run) => broadcastHub.withBatchBump(run),
    list: deps.list,
    logMemberActivity: (input) => logMemberActivity(ctx, input),
    emitMutation: (input) => {
      mutationBus.emit(input)
    },
    hasMutationListeners: (workspaceId, collection) => {
      if (!mutationBus.hasListeners()) return false
      if (deps.hasAutomationCandidates && workspaceId !== undefined && collection) {
        return deps.hasAutomationCandidates(workspaceId, collection)
      }
      return true
    },
  })

  authController = bindDatabaseRuntimePorts(ctx, {
    tags,
    shares,
    recordViews,
    access,
    queryEngine,
    getAssets: deps.getAssets,
    getSavedViews: deps.getSavedViews,
    subscribeAuthInvalidate: deps.subscribeAuthInvalidate,
  })

  const docAssetHost = (): DocAssetEditHost => ({
    collection: deps.collection,
    content: deps.content,
    writeContent: deps.writeContent,
    listContentBlocks: deps.listContentBlocks,
    mutateContentBlock: deps.mutateContentBlock,
    contentTitle: deps.contentTitle,
    assertLiveRecordAsync: (spec, id, action, record) => access.assertLiveRecordAsync(spec, id, action, record),
    tags,
    assets: deps.getAssets(),
    recordContentEdit: async (path, before, after, title) => {
      await ctx.get('contentTurns')?.recordEdit(path, before, after, title)
    },
    broadcast: (type, payload) => {
      const workspaceId = resolveScopedWorkspaceId(ctx)
      const accountId = currentAccountId()
      broadcastDatabaseEvent(ctx, type, payload, workspaceId || undefined, accountId || undefined)
    },
  })

  return {
    access,
    broadcastHub,
    accessGuards,
    queryEngine,
    contentService,
    mutationEngine,
    mutationBus,
    authController,
    actorHost,
    docAssetHost,
  }
}
