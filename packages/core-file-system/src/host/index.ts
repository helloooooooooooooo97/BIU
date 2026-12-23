import { Service, type Context } from 'cordis'
import { currentAccountId } from '@biu/host-runtime/data-paths'
import { getSqlDriverPort, type PermissionAction, type SqlDriverPort } from '@biu/host-runtime/ports'
import { resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import {
  DATABASE_CHANNEL,
  databaseChannelPayload,
  type CollectionInfo,
  type CollectionListQuery,
  type CollectionSpec,
  type Database,
  type DbRecord,
  type FsdbRecordDelta,
  type ListPage,
} from '@biu/type-file-system'
import {
  TAGS_COLLECTION_PATH,
  VIEWS_COLLECTION_PATH,
  WORKSPACE_MEMBERS_COLLECTION_PATH,
  isIndexCollection,
  isPersonalOnlyCollection,
  isSystemCollection,
  normalizeCollectionPath,
} from '../paths.ts'
import { matchActionWhen } from '../shared/fields.ts'
import { type SharedViewDef } from '../share-view-match.ts'
import { type DatabaseAccessPolicy } from './access-policy.ts'
import { touchRecordActor } from './actor-overlay.ts'
import { registerDatabaseTools } from './agent-tools.ts'
import { FileSystemAssets } from './assets-store.ts'
import { ContentTurnService } from './content-turn-service.ts'
import { dataCollection } from './data-collection.ts'
import { type DatabaseContentRevisions, type MutateContentBlockInput } from './db-content-revisions.ts'
import { type DatabaseMutationEngine } from './db-mutation-engine.ts'
import { type DatabaseQueryEngine } from './db-query-engine.ts'
import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  assertRecordCaps,
  assertViewAvailable,
  clampPage,
  collectCascadeDescendants,
  collectionBatchPermissionsCap,
  collectionShareCap,
  listNeedsMatchOverlay,
  navPath,
  publicCollection,
  selectTreeRootRows,
  specListQuery,
  splitPath,
} from './db-query-helpers.ts'
import { executeEditAsset, executeEditContent, executeEditDoc } from './doc-asset-edit.ts'
import { databaseHttpFailure, registerDatabaseHttpRoutes } from './http-routes.ts'
import { currentOriginClientId } from './http-routes-shared.ts'
import { PageRevisionStore } from './page-revisions-store.ts'
import { RecordViewsStore, wrapCollectionRecordViews } from './record-views.ts'
import { SavedViewsStore, viewsCollection, type StoredView } from './saved-views.ts'
import { SharesStore } from './shares-store.ts'
import { AutomationsStore } from './automations/store.ts'
import { automationsCollection } from './automations/collection.ts'
import { AutomationEngine } from './automations/engine.ts'
import { AutomationScheduler } from './automations/scheduler.ts'
import { tagsCollection } from './tags-collection.ts'
import { TagStore } from './tags-store.ts'
import { trashCollection } from './trash-collection.ts'
import { type DatabaseAccessGuards } from './service/access-guards.ts'
import { type DatabaseBroadcastHub, broadcastDatabaseEvent } from './service/broadcast.ts'
import { createDatabaseEngines, type DatabaseEngines } from './service/engine-wiring.ts'
import {
  applySyncedViewsData,
  exportSyncedViews,
  registerContentTurnsHttpRoute,
  setupAssetGc,
  wireRecordMetaDeletedBus,
  wireWorkspaceDeletedCleanup,
} from './service/plugin-lifecycle.ts'
import { resolveActiveDataLocation } from './service/runtime-mode.ts'
import { bindSavedViewsPolicyGuard } from './service/saved-views-policy.ts'
import { applyRecordTagOverlay } from './service/schema-overlay.ts'

export {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  clampPage,
  collectCascadeDescendants,
  databaseHttpFailure,
  listNeedsMatchOverlay,
  matchActionWhen,
  selectTreeRootRows,
  specListQuery,
  splitPath,
}

export class DatabaseService extends Service implements Database {
  private collections = new Map<string, CollectionSpec>()
  tags = new TagStore()
  shares = new SharesStore()
  revisions = new PageRevisionStore()
  assets = new FileSystemAssets()
  automations = new AutomationsStore()
  automationEngine: AutomationEngine
  automationScheduler: AutomationScheduler
  viewCatalog?: {
    viewsFor(collectionPath: string, accountId?: string): SharedViewDef[]
    remove?(id: string, accountId?: string): unknown
  }
  recordViews = new RecordViewsStore()
  savedViews?: SavedViewsStore
  recycleAssets?: () => void

  private readonly access: DatabaseAccessPolicy
  private readonly queryEngine: DatabaseQueryEngine
  private readonly contentService: DatabaseContentRevisions
  private readonly mutationEngine: DatabaseMutationEngine
  private readonly broadcastHub: DatabaseBroadcastHub
  private readonly accessGuards: DatabaseAccessGuards
  private readonly engines: DatabaseEngines

  constructor(ctx: Context) {
    super(ctx, 'database')
    this.engines = createDatabaseEngines({
      ctx: this.ctx,
      tags: this.tags,
      shares: this.shares,
      revisions: this.revisions,
      recordViews: this.recordViews,
      getAssets: () => this.assets,
      getSavedViews: () => this.savedViews,
      getViewCatalog: () => this.viewCatalog,
      getRecycleAssets: () => this.recycleAssets,
      collection: (pathOrId) => this.collection(pathOrId),
      collectionsValues: () => this.collections.values(),
      collectionsList: () => this.collectionsList(),
      publishCollection: (item) => this.publishCollection(item),
      list: (path, filter, page) => this.list(path, filter, page),
      bump: (path, delta, opts) => this.bump(path, delta, opts),
      subscribeAuthInvalidate: (auth) =>
        auth.onInvalidate((scope) => this.bump(scope?.collection, undefined, { workspaceId: scope?.workspaceId })),
      buildRecordsAllPayload: () => databaseChannelPayload('records'),
      buildContentPayload: (path, privateOnly) =>
        databaseChannelPayload('content', { path, ...(privateOnly ? { private: true } : {}) }),
      onCollapsedTagsTarget: (targetPath, emit) => {
        if (targetPath === TAGS_COLLECTION_PATH || targetPath.startsWith(`${TAGS_COLLECTION_PATH}/`)) {
          emit(databaseChannelPayload('tags'))
          return true
        }
        return false
      },
      requirePath: (path, action) => this.requirePath(path, action),
      rememberScopeAsync: (collection, recordId, scope) => this.rememberScopeAsync(collection, recordId, scope),
      markPublicViewAsync: (collection, recordId) => this.markPublicViewAsync(collection, recordId),
      notifyContentAsync: (path, version) => this.notifyContentAsync(path, version),
      notifyViewCatalog: (path) => this.notifyViewCatalog(path),
      content: (path) => this.content(path),
      writeContent: (path, value, expectedVersion, opts) => this.writeContent(path, value, expectedVersion, opts),
      listContentBlocks: (path) => this.listContentBlocks(path),
      mutateContentBlock: (path, input, expectedVersion) => this.mutateContentBlock(path, input, expectedVersion),
      contentTitle: (path) => this.contentTitle(path),
      hasAutomationCandidates: (workspaceId, collection) =>
        this.automations.mightHaveEnabledRules(workspaceId, collection),
    })
    this.access = this.engines.access
    this.queryEngine = this.engines.queryEngine
    this.contentService = this.engines.contentService
    this.mutationEngine = this.engines.mutationEngine
    this.broadcastHub = this.engines.broadcastHub
    this.accessGuards = this.engines.accessGuards
    this.automationEngine = new AutomationEngine({
      ctx: this.ctx,
      store: this.automations,
      tags: this.tags,
      access: this.access,
      getSavedViews: () => this.savedViews,
      collection: (pathOrId) => this.collection(pathOrId),
      authorization: () => this.engines.authController.current(),
      deviceWorkspace: () => resolveActiveDataLocation(this.ctx) !== 'cloud',
      read: (path) => this.read(path),
      list: (path, filter, page) => this.list(path, filter, page),
      create: (path, content, options) => this.create(path, content, options),
      update: (path, content) => this.update(path, content),
      action: (path, actionId, args) => this.action(path, actionId, args),
    })
    this.automationScheduler = new AutomationScheduler(
      this.automations,
      this.automationEngine,
      async (collectionPath, limit) => {
        const listed = (await this.list(collectionPath, undefined, { limit, offset: 0 })) as { items?: DbRecord[] }
        return listed?.items ?? []
      },
    )
    const offMutation = this.engines.mutationBus.on((event) => {
      this.automationEngine.handleMutationEvent(event)
    })
    this.ctx.effect(() => offMutation, 'database.automation-mutation-bus')
    this.ctx.effect(() => this.automationScheduler.start(), 'database.automation-scheduler')
  }

  cacheGeneration() { return this.queryEngine.cacheGeneration() }

  setSqlDriver(driver: SqlDriverPort | null, opts?: { ownsDriver?: boolean }) {
    this.tags.setSqlDriver(driver, opts)
    this.shares.setSqlDriver(driver)
    this.recordViews.setSqlDriver(driver)
    this.savedViews?.setSqlDriver(driver)
    this.automations.setSqlDriver(driver)
    return this
  }

  register(spec: CollectionSpec) {
    const path = normalizeCollectionPath(spec.path || `/${spec.id}`)
    if (path === '/') throw new Error('collection path cannot be /')
    if (splitPath(path).length !== 1) throw new Error(`collection path must be one segment: ${path}`)
    let entry = { ...spec, path }
    return this.ctx.effect(() => {
      if (this.collections.has(entry.id)) throw new Error(`collection already registered: ${entry.id}`)
      if ([...this.collections.values()].some((item) => item.path === path && item.id !== entry.id)) {
        throw new Error(`collection path already registered: ${path}`)
      }
      assertViewAvailable(entry, [...this.collections.values()])
      assertRecordCaps(entry)
      entry = wrapCollectionRecordViews(entry, this.recordViews)
      const view = entry.view
      if (view) entry = { ...entry, view: { ...view, route: navPath(view.route) } }
      this.collections.set(entry.id, entry)
      this.bump()
      return () => {
        this.collections.delete(entry.id)
        this.bump()
      }
    }, `database.register ${entry.id}`)
  }

  collection(pathOrId: string) {
    const path = normalizeCollectionPath(pathOrId)
    return (
      this.collections.get(pathOrId) ??
      [...this.collections.values()].find((item) => item.path === path || item.id === pathOrId)
    )
  }

  collectionsList() {
    return [...this.collections.values()].sort((a, b) => a.path.localeCompare(b.path))
  }

  publishCollection(item: CollectionSpec): CollectionInfo { return publicCollection(item) }

  collectionShareAllowed(path: string): boolean {
    const normalized = normalizeCollectionPath(path)
    const spec = this.collection(normalized)
    if (spec) return collectionShareCap(spec)
    return !isSystemCollection(normalized) && !isIndexCollection(normalized) && !isPersonalOnlyCollection(normalized)
  }

  collectionBatchPermissionsAllowed(path: string): boolean {
    const normalized = normalizeCollectionPath(path)
    const spec = this.collection(normalized)
    if (spec) return collectionBatchPermissionsCap(spec)
    if (normalized === WORKSPACE_MEMBERS_COLLECTION_PATH) return false
    return this.collectionShareAllowed(normalized)
  }

  async visibleTagIdsAsync(ids: string[], action: PermissionAction = 'resource:read'): Promise<Set<string>> {
    if (!ids.length) return new Set()
    const visible = await this.access.visibleRecordsAsync(TAGS_COLLECTION_PATH, ids.map((id) => ({ id })), action)
    return new Set(visible.map((row) => String(row.id ?? '')))
  }

  visibleTagIds(ids: string[], action: PermissionAction = 'resource:read'): Set<string> {
    if (!ids.length) return new Set()
    const visible = this.access.visibleRecords(TAGS_COLLECTION_PATH, ids.map((id) => ({ id })), action)
    return new Set(visible.map((row) => String(row.id ?? '')))
  }

  recordTagOwnershipAsync(id: string) { return this.accessGuards.recordTagOwnershipAsync(id) }
  rememberScope(collection: string, recordId: string, scope: 'personal' | 'workspace' | 'shared') { this.access.rememberScope(collection, recordId, scope) }
  rememberScopeAsync(collection: string, recordId: string, scope: 'personal' | 'workspace' | 'shared'): Promise<void> { return this.access.rememberScopeAsync(collection, recordId, scope) }
  markPublicViewAsync(collection: string, recordId: string): Promise<void> { return this.access.markPublicViewAsync(collection, recordId) }
  requirePath(path: string, action: PermissionAction) { return this.accessGuards.requirePath(path, action) }
  rememberAssetUploader(name: string) { this.accessGuards.rememberAssetUploader(name) }
  requireAsset(name: string, action: 'resource:read' | 'resource:update'): Promise<void> { return this.accessGuards.requireAssetAsync(name, action) }
  requireAssetAsync(name: string, action: 'resource:read' | 'resource:update') { return this.accessGuards.requireAssetAsync(name, action) }
  requireAssetForPath(name: string, path: string, action: 'resource:read' | 'resource:update') { return this.accessGuards.requireAssetForPath(name, path, action) }

  notifyShareChange() { this.broadcastHub.notifyShareChange() }
  notifyTagCatalog() { this.broadcastHub.notifyTagCatalog() }
  purgeWorkspaceCaches(path?: string) {
    const workspaceId = resolveScopedWorkspaceId(this.ctx)
    this.queryEngine.clearVisibleCaches(path, workspaceId || undefined)
  }
  notifyViewCatalog(path?: string) {
    const workspaceId = resolveScopedWorkspaceId(this.ctx)
    this.queryEngine.clearVisibleCaches(VIEWS_COLLECTION_PATH, workspaceId || undefined)
    this.ctx.emit('database/change', VIEWS_COLLECTION_PATH)
    const recPath = String(path ?? '').trim()
    const accountId = currentAccountId()
    const originClientId = currentOriginClientId()
    const base = databaseChannelPayload('views', recPath ? { path: recPath } : {})
    broadcastDatabaseEvent(
      this.ctx,
      DATABASE_CHANNEL,
      originClientId ? { ...base, originClientId } : base,
      workspaceId || undefined,
      accountId || undefined,
    )
  }
  resolveBroadcastPrivacy(path?: string) { return this.broadcastHub.resolveBroadcastPrivacy(path) }
  resolveBroadcastPrivacyAsync(path?: string) { return this.broadcastHub.resolveBroadcastPrivacyAsync(path) }
  resolveAssetBroadcastPrivacyAsync(name: string, path?: string) { return this.broadcastHub.resolveAssetBroadcastPrivacyAsync(name, path) }
  notifyContentAsync(path: string, version?: number) { return this.broadcastHub.notifyContentAsync(path, version) }
  notifyContent(path: string, version?: number) { this.broadcastHub.notifyContent(path, version) }
  bump(path?: string, delta?: FsdbRecordDelta, opts?: { privateDelta?: boolean; workspaceId?: string }) { this.broadcastHub.bump(path, delta, opts) }

  async touchActor(collection: string, recordId: string) { await touchRecordActor(this.engines.actorHost(), collection, recordId) }
  applyTagOverlay(spec: CollectionSpec, row: DbRecord, packs?: ReturnType<TagStore['list']>): DbRecord { return applyRecordTagOverlay(this.tags, spec, row, packs) }

  // ---- Query / Read Engine Delegates ----
  stat(path: string) { return this.queryEngine.stat(path) }
  attributeGroups(path: string, field: string, filter?: Record<string, unknown>, q = '') { return this.queryEngine.attributeGroups(path, field, filter, q) }
  list(path: string, filter?: Record<string, unknown>, page?: ListPage) { return this.queryEngine.list(path, filter, page) }
  groupedList(
    path: string,
    groups: Parameters<DatabaseQueryEngine['groupedList']>[1],
    opts?: Parameters<DatabaseQueryEngine['groupedList']>[2],
  ) {
    return this.queryEngine.groupedList(path, groups, opts)
  }
  collectTag(id: string) { return this.queryEngine.collectTag(id) }
  read(path: string) { return this.queryEngine.read(path) }
  previewStatus(path: string) { return this.queryEngine.previewStatus(path) }
  backlinks(path: string) { return this.queryEngine.backlinks(path) }
  resolveViewFilter(collectionPath: string, viewId: string) { return this.queryEngine.resolveViewFilter(collectionPath, viewId) }
  resolveViewFilterAsync(collectionPath: string, viewId: string) { return this.queryEngine.resolveViewFilterAsync(collectionPath, viewId) }

  // ---- Sync / Mutation Engine Delegates ----
  syncedRecords() { return this.mutationEngine.syncedRecords() }
  syncedViews(): Record<string, StoredView[]> { return exportSyncedViews(this.savedViews) }
  applySyncedViews(viewsByPath: Record<string, StoredView[]>): boolean { return applySyncedViewsData(this.savedViews, viewsByPath) }
  applySynced(path: string, records: DbRecord[], options?: { force?: boolean }): Promise<boolean> { return this.mutationEngine.applySynced(path, records, options) }
  batchUpdate(collectionPath: string, options: Parameters<DatabaseMutationEngine['batchUpdate']>[1]) { return this.mutationEngine.batchUpdate(collectionPath, options) }
  update(path: string, content: unknown) { return this.mutationEngine.update(path, content) }
  patchTagSandbox(path: string, tagId: string, values: unknown) { return this.mutationEngine.patchTagSandbox(path, tagId, values) }
  create(path: string, content?: unknown, options: { scope?: 'personal' | 'workspace' | 'shared' | 'local' } = {}) { return this.mutationEngine.create(path, content, options) }
  duplicate(path: string, options: { scope?: 'personal' | 'workspace' | 'local'; title?: string } = {}) { return this.mutationEngine.duplicate(path, options) }
  remove(path: string, query: CollectionListQuery = {}) { return this.mutationEngine.remove(path, query) }
  restore(path: string, query: CollectionListQuery = {}) { return this.mutationEngine.restore(path, query) }
  listTrash() { return this.mutationEngine.listTrash() }
  action(path: string, actionId: string, args?: Record<string, unknown>) { return this.mutationEngine.action(path, actionId, args) }

  // ---- Editor Content & Page Revision Delegates ----
  content(path: string) { return this.contentService.content(path) }
  writeContent(path: string, value: unknown, expectedVersion?: number, opts?: { skipRevision?: boolean; doc?: unknown; baseDoc?: unknown; patch?: unknown; force?: boolean; compact?: boolean }) { return this.contentService.writeContent(path, value, expectedVersion, opts) }
  listContentBlocks(path: string) { return this.contentService.listContentBlocks(path) }
  mutateContentBlock(path: string, input: MutateContentBlockInput, expectedVersion?: number) { return this.contentService.mutateContentBlock(path, input, expectedVersion) }
  listPageRevisions(recordId: string, opts?: { limit?: number; offset?: number }) { return this.contentService.listPageRevisions(recordId, opts) }
  getPageRevision(recordId: string, revisionId: number) { return this.contentService.getPageRevision(recordId, revisionId) }
  restorePageRevision(recordId: string, revisionId: number) { return this.contentService.restorePageRevision(recordId, revisionId) }
  contentTitle(path: string) { return this.contentService.contentTitle(path) }

  // ---- Doc / Asset Edit Delegates ----
  editContent(path: string, args: Record<string, unknown> = {}) { return executeEditContent(this.engines.docAssetHost(), path, args) }
  editAsset(path: string, args: Record<string, unknown> = {}) { return executeEditAsset(this.engines.docAssetHost(), path, args) }
  editDoc(path: string, args: Record<string, unknown> = {}) { return executeEditDoc(this.engines.docAssetHost(), path, args) }
}

export const name = 'core-file-system'
export const inject = ['tools']

export function apply(ctx: Context) {
  const db = new DatabaseService(ctx)
  const sqlDriver = getSqlDriverPort(ctx)
  if (sqlDriver) {
    db.tags.setSqlDriver(sqlDriver)
    db.automations.setSqlDriver(sqlDriver)
  }
  ctx.inject(['sqlDriver'], (inner) => {
    const drv = getSqlDriverPort(inner)
    if (drv) db.automations.setSqlDriver(drv)
  })
  ctx.on('workspace/deleted', ({ workspaceId }) => {
    if (workspaceId) void db.automations.deleteWorkspaceDataAsync(workspaceId).catch(() => undefined)
  })
  wireRecordMetaDeletedBus(ctx, db.tags)

  const savedViews = new SavedViewsStore()
  if (sqlDriver) savedViews.setSqlDriver(sqlDriver)
  db.savedViews = savedViews
  wireWorkspaceDeletedCleanup(ctx, savedViews, db.tags, db.recordViews, () => db.purgeWorkspaceCaches())
  if (sqlDriver) db.recordViews.setSqlDriver(sqlDriver)
  savedViews.setWorkspaceResolver(() => resolveScopedWorkspaceId(ctx))
  bindSavedViewsPolicyGuard(ctx, savedViews, db)
  db.viewCatalog = savedViews

  if (sqlDriver) db.shares.setSqlDriver(sqlDriver)
  db.register(dataCollection(() => db.collectionsList()))
  db.register(
    viewsCollection(
      savedViews,
      () => db.collectionsList().map((item) => db.publishCollection(item)),
      () => currentAccountId(),
    ),
  )
  db.register(
    tagsCollection(db.tags, () =>
      db.collectionsList().map((item) => ({ id: item.id, path: item.path, label: item.label ?? item.id })),
    ),
  )

  const activeDataLocation = () => resolveActiveDataLocation(ctx)
  db.register(
    automationsCollection(ctx, db.automations, db.automationEngine, {
      getSavedViews: () => db.savedViews,
      activeDataLocation,
    }),
  )

  const { gcHooks, recycleAssets } = setupAssetGc(ctx, db.tags, db.assets)
  db.register(trashCollection(db, gcHooks))
  db.recycleAssets = recycleAssets

  const contentTurns = new ContentTurnService(ctx)
  registerDatabaseTools(ctx, db)

  ctx.inject(['http'], (httpCtx) => {
    registerContentTurnsHttpRoute(httpCtx, contentTurns, (path, action) => db.requirePath(path, action))
    registerDatabaseHttpRoutes(httpCtx, db, {
      savedViews,
      shares: db.shares,
      tags: db.tags,
      assets: db.assets,
      activeDataLocation,
    })
  })
}
