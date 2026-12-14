import { AsyncLocalStorage } from 'node:async_hooks'
import { BoundedMap } from '@biu/web-client/cache'
import { biuSqlitePath } from '@biu/host-storage/data-dir'
import { currentAccountId } from '@biu/host-runtime/data-paths'
import {
  readEditorContent,
  readEditorContentAsync,
  replaceContentRefs as replaceContentRefsInDb,
  replaceContentRefsAsync as replaceContentRefsInDbAsync,
} from '@biu/host-storage/editor-content'
import { ASSET_GC_INTERVAL_MS } from '@biu/host-storage/gc'
import {
  getAccountPort,
  getAgentsPort,
  getBlobPort,
  getHttpPort,
  getObservabilityPort,
  getRealtimePort,
  getSessionsPort,
  getSqlDriverPort,
  type ObservabilityPort,
  type SqlDriverPort,
} from '@biu/host-runtime/ports'
import { getRuntimePolicy, resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import { getAccountService } from '@biu/host-account'
import { type Action as PermissionAction, type AuthorizationService } from '@biu/host-account/authorization'
import { retainArchivedSchemaValue } from '../shared/tag-value-compat.ts'
import { Service, type Context } from 'cordis'
import {
  DATABASE_CHANNEL,
  compactRecordDelta,
  databaseChannelPayload,
  type FsdbRecordDelta,
  isEmptySchemaValue,
  normalizeSchemaValue,
  actionVisibleToUser,
  type CollectionAction,
  type CollectionActionInfo,
  type CollectionInfo,
  type CollectionListQuery,
  type CollectionSchema,
  type CollectionSpec,
  type Database,
  type DbRecord,
  type ListPage,
} from '@biu/type-file-system'
import { registerDatabaseTools } from './agent-tools.ts'
import { databaseHttpFailure, registerDatabaseHttpRoutes } from './http-routes.ts'
import { currentOriginClientId } from './http-routes-shared.ts'
export { databaseHttpFailure }
import { SavedViewsStore, viewRecordId, viewsCollection, type StoredView } from './saved-views.ts'
import { RecordViewsStore, wrapCollectionRecordViews } from './record-views.ts'
import { TagStore } from './tags-store.ts'
import { SharesStore } from './shares-store.ts'
import { isIndexCollection, isPersonalOnlyCollection, isSystemCollection } from '../paths.ts'
import { matchActionWhen } from '../shared/fields.ts'
export { matchActionWhen }
import { dataCollection, isDataOverviewSource } from './data-collection.ts'
import { type SharedViewDef } from '../share-view-match.ts'
import { FileSystemAssets, collectAssetNames, assetNamesFromMarkdown, isHashedAssetName } from './assets-store.ts'
import { tagsCollection, parseStampRecordId } from './tags-collection.ts'
import { trashCollection } from './trash-collection.ts'
import { runWorkspaceAssetGc } from './asset-gc-run.ts'
import { ContentTurnService } from './content-turn-service.ts'
import {
  DatabaseAccessPolicy,
  isBuiltinPluginRow,
  resolveScopeTarget,
} from './access-policy.ts'
import {
  applyRecordPersonOverlay,
  createWarmedActorHostAsync,
  stampRecordActor,
  touchRecordActor,
  type ActorOverlayHost,
} from './actor-overlay.ts'
import { PageRevisionStore } from './page-revisions-store.ts'
import {
  executeEditAsset,
  executeEditContent,
  executeEditDoc,
  type DocAssetEditHost,
} from './doc-asset-edit.ts'
import {
  DATA_COLLECTION_PATH,
  NOTICES_COLLECTION_PATH,
  PAGES_COLLECTION_PATH,
  PLUGINS_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
  VIEWS_COLLECTION_PATH,
  WORKSPACE_MEMBERS_COLLECTION_PATH,
  normalizeCollectionPath,
} from '../paths.ts'
import { matchListFilterRecord } from '../query-logic.ts'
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
  schemaFor,
  selectTreeRootRows,
  specListQuery,
  splitPath,
  type ListDecorateNeed,
} from './db-query-helpers.ts'
import { DatabaseQueryEngine } from './db-query-engine.ts'
import { DatabaseContentRevisions, type MutateContentBlockInput } from './db-content-revisions.ts'
import { DatabaseMutationEngine, isSqliteTxActive } from './db-mutation-engine.ts'

export {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  clampPage,
  collectCascadeDescendants,
  listNeedsMatchOverlay,
  selectTreeRootRows,
  specListQuery,
  splitPath,
}

function broadcastDatabaseEvent(
  ctx: Context,
  type: string,
  payload: unknown,
  workspaceId?: string,
  accountId?: string,
) {
  const http = getHttpPort(ctx)
  if (http?.broadcast) {
    http.broadcast(type, payload, workspaceId, accountId)
    return
  }
  const realtime = getRealtimePort(ctx)
  if (!realtime?.publish) return
  try {
    const pending = realtime.publish('biu:ws:broadcast', {
      type,
      payload,
      workspaceId: workspaceId ?? '',
      accountId: accountId ?? '',
      sessionId: '',
    })
    if (pending && typeof (pending as Promise<void>).catch === 'function') {
      ;(pending as Promise<void>).catch((err) => {
        ctx.logger?.('database')?.warn(`realtime publish failed (biu:ws:broadcast): ${String(err)}`)
      })
    }
  } catch (err) {
    ctx.logger?.('database')?.warn(`realtime publish failed (biu:ws:broadcast): ${String(err)}`)
  }
}

export class DatabaseService extends Service implements Database {
  private collections = new Map<string, CollectionSpec>()
  tags = new TagStore()
  shares = new SharesStore()
  revisions = new PageRevisionStore()
  assets = new FileSystemAssets()
  viewCatalog?: { viewsFor(collectionPath: string, accountId?: string): SharedViewDef[]; remove?(id: string, accountId?: string): unknown }
  recordViews = new RecordViewsStore()
  savedViews?: SavedViewsStore
  private readonly access: DatabaseAccessPolicy
  private readonly queryEngine: DatabaseQueryEngine
  private readonly contentService: DatabaseContentRevisions
  private readonly mutationEngine: DatabaseMutationEngine
  private readonly recentAssetUploaders = new BoundedMap<string, { accountId: string; workspaceId: string }>(2048)
  private batchBumpDepth = 0
  private boundAuth?: AuthorizationService
  private unbindAuth?: () => void
  recycleAssets?: () => void

  private bumpQueued = false
  private pendingBumpTenants = new Map<
    string,
    {
      workspaceId: string
      accountId: string
      originClientId: string
      paths: Set<string>
      all: boolean
      deltas: Map<string, Array<{ delta: FsdbRecordDelta; privateOnly: boolean }>>
      deltaOverflow: Set<string>
    }
  >()

  cacheGeneration() {
    return this.queryEngine.cacheGeneration()
  }

  constructor(ctx: Context) {
    super(ctx, 'database')
    const bindSqlDriver = (driver: SqlDriverPort | null) => {
      this.tags.setSqlDriver(driver)
      this.shares.setSqlDriver(driver)
      this.recordViews.setSqlDriver(driver)
      this.savedViews?.setSqlDriver(driver)
    }
    const initialDriver = getSqlDriverPort(ctx)
    if (initialDriver) bindSqlDriver(initialDriver)
    ctx.inject(['sqlDriver'], (inner) => {
      const next = getSqlDriverPort(inner)
      if (!next) return
      bindSqlDriver(next)
      return () => {
        bindSqlDriver(null)
      }
    })
    const initialBlob = getBlobPort(ctx)
    if (initialBlob) this.assets.setBlobStore(initialBlob)
    ctx.inject(['blob'], (inner) => {
      const next = getBlobPort(inner)
      if (!next) return
      this.assets.setBlobStore(next)
      return () => {
        if (this.assets.blobStore() === next) this.assets.setBlobStore(undefined)
      }
    })
    ctx.inject(['account'], (inner) => {
      const auth = getAccountService(inner)?.authorization
      if (!auth) return
      this.unbindAuth?.()
      this.boundAuth = auth
      const off = auth.onInvalidate((scope) => this.bump(scope?.collection, undefined, { workspaceId: scope?.workspaceId }))
      this.unbindAuth = off
      return () => {
        off()
        if (this.unbindAuth === off) {
          this.unbindAuth = undefined
          this.boundAuth = undefined
        }
      }
    })
    ctx.effect(() => () => {
      this.unbindAuth?.()
      this.unbindAuth = undefined
      this.boundAuth = undefined
    }, 'database.auth-cleanup')
    this.access = new DatabaseAccessPolicy({
      tags: this.tags,
      shares: this.shares,
      collabStore: () => this.collabStore(),
      authorization: () => this.authorization(),
      deviceWorkspace: () => this.deviceWorkspace(),
    })
    this.queryEngine = new DatabaseQueryEngine({
      ctx: this.ctx,
      tags: this.tags,
      shares: this.shares,
      access: this.access,
      getSavedViews: () => this.savedViews,
      getViewCatalog: () => this.viewCatalog,
      collection: (pathOrId) => this.collection(pathOrId),
      collectionsList: () => this.collectionsList(),
      publishCollection: (item) => this.publishCollection(item),
      collabStore: () => this.collabStore(),
      authorization: () => this.authorization(),
      deviceWorkspace: () => this.deviceWorkspace(),
      overviewRowActions: () => this.overviewRowActions(),
      schemaForCurrent: (spec, schema) => this.schemaForCurrent(spec, schema),
      schemaForCurrentAsync: (spec, schema) => this.schemaForCurrentAsync(spec, schema),
      visibleRecords: (collection, rows, action) => this.visibleRecords(collection, rows, action),
      visibleRecordsAsync: (collection, rows, action) => this.visibleRecordsAsync(collection, rows, action),
      assertLiveRecord: (spec, id, action, record) => this.assertLiveRecord(spec, id, action, record),
      assertLiveRecordAsync: (spec, id, action, record) => this.assertLiveRecordAsync(spec, id, action, record),
      decorateRecord: (spec, row, need, packs, actorHost) => this.decorateRecord(spec, row, need, packs, actorHost),
      decorateRecordAsync: (spec, row, need, packs, actorHost) =>
        this.decorateRecordAsync(spec, row, need, packs, actorHost),
      withBanner: (spec, row) => this.withBanner(spec, row),
      applyTagOverlay: (spec, row, packs) => this.applyTagOverlay(spec, row, packs),
      applyMetaOverlay: (spec, row) => this.applyMetaOverlay(spec, row),
      actorHost: () => this.actorHost(),
    })
    this.contentService = new DatabaseContentRevisions({
      tags: this.tags,
      revisions: this.revisions,
      collection: (pathOrId) => this.collection(pathOrId),
      rewriteOverviewRecordPath: (path) => this.rewriteOverviewRecordPath(path),
      assertLiveRecord: (spec, id, action, record) => this.assertLiveRecord(spec, id, action, record),
      assertLiveRecordAsync: (spec, id, action, record) => this.assertLiveRecordAsync(spec, id, action, record),
      collectionCanUpdate: (spec) => this.collectionCanUpdate(spec),
      decorateRecord: (spec, row) => this.decorateRecord(spec, row),
      decorateRecordAsync: (spec, row) => this.decorateRecordAsync(spec, row),
      withBanner: (spec, row) => this.withBanner(spec, row),
      stampActor: (collection, recordId) => this.stampActor(collection, recordId),
      persistRecordTag: (spec, recordId, tag, record) => this.persistRecordTag(spec, recordId, tag, record),
      persistRecordTagAsync: (spec, recordId, tag, record) => this.persistRecordTagAsync(spec, recordId, tag, record),
      indexTagRecord: (spec, record) => this.indexTagRecord(spec, record),
      indexTagRecordAsync: (spec, record) => this.indexTagRecordAsync(spec, record),
      refreshContentRefs: (spec, record, refreshBody, knownBody, decorated) =>
        this.refreshContentRefs(spec, record, refreshBody, knownBody, decorated),
      refreshContentRefsAsync: (spec, record, refreshBody, knownBody, decorated) =>
        this.refreshContentRefsAsync(spec, record, refreshBody, knownBody, decorated),
      notifyContent: (path, version) => this.notifyContent(path, version),
      notifyContentAsync: (path, version) => this.notifyContentAsync(path, version),
      bump: (path) => this.bump(path),
      actorHost: () => this.actorHost(),
      logMemberActivity: (input) => this.logMemberActivity(input),
    })
    this.mutationEngine = new DatabaseMutationEngine({
      ctx: this.ctx,
      tags: this.tags,
      shares: this.shares,
      revisions: this.revisions,
      access: this.access,
      query: this.queryEngine,
      contentService: this.contentService,
      getViewCatalog: () => this.viewCatalog,
      getRecycleAssets: () => this.recycleAssets,
      collection: (pathOrId) => this.collection(pathOrId),
      collections: () => this.collections.values(),
      collabStore: () => this.collabStore(),
      authorization: () => this.authorization(),
      deviceWorkspace: () => this.deviceWorkspace(),
      markDeviceRecord: (collection, id) => this.markDeviceRecord(collection, id),
      rememberScopeAsync: (collection, recordId, scope) => this.rememberScopeAsync(collection, recordId, scope),
      markPublicViewAsync: (collection, recordId) => this.markPublicViewAsync(collection, recordId),
      attachWorkspaceRecord: (collection, recordId, policy) => this.attachWorkspaceRecord(collection, recordId, policy),
      attachWorkspaceRecordAsync: (collection, recordId, policy) =>
        this.attachWorkspaceRecordAsync(collection, recordId, policy),
      stampPluginCreateScope: (recordId, args) => this.stampPluginCreateScope(recordId, args),
      stampPluginCreateScopeAsync: (recordId, args) => this.stampPluginCreateScopeAsync(recordId, args),
      rewriteOverviewRecordPath: (path) => this.rewriteOverviewRecordPath(path),
      requirePath: (path, action) => this.requirePath(path, action),
      visibleRecords: (collection, rows, action) => this.visibleRecords(collection, rows, action),
      visibleRecordsAsync: (collection, rows, action) => this.visibleRecordsAsync(collection, rows, action),
      assertLiveRecord: (spec, id, action, record) => this.assertLiveRecord(spec, id, action, record),
      assertLiveRecordAsync: (spec, id, action, record) => this.assertLiveRecordAsync(spec, id, action, record),
      collectionCanUpdate: (spec) => this.collectionCanUpdate(spec),
      decorateRecord: (spec, row) => this.decorateRecord(spec, row),
      decorateRecordAsync: (spec, row) => this.decorateRecordAsync(spec, row),
      withBanner: (spec, row) => this.withBanner(spec, row),
      stampActor: (collection, recordId) => this.stampActor(collection, recordId),
      persistRecordTag: (spec, recordId, tag, record) => this.persistRecordTag(spec, recordId, tag, record),
      persistRecordTagAsync: (spec, recordId, tag, record) => this.persistRecordTagAsync(spec, recordId, tag, record),
      indexTagRecord: (spec, record) => this.indexTagRecord(spec, record),
      indexTagRecordAsync: (spec, record) => this.indexTagRecordAsync(spec, record),
      refreshContentRefs: (spec, record, refreshBody, knownBody, decorated) =>
        this.refreshContentRefs(spec, record, refreshBody, knownBody, decorated),
      refreshContentRefsAsync: (spec, record, refreshBody, knownBody, decorated) =>
        this.refreshContentRefsAsync(spec, record, refreshBody, knownBody, decorated),
      disposeSessionAgents: (ids) => this.disposeSessionAgents(ids),
      notifyContent: (path) => this.notifyContent(path),
      notifyContentAsync: (path) => this.notifyContentAsync(path),
      notifyViewCatalog: (path) => this.notifyViewCatalog(path),
      deltaBroadcastVisibility: (collectionPath, recordId, row) =>
        this.deltaBroadcastVisibility(collectionPath, recordId, row),
      deltaBroadcastVisibilityAsync: (collectionPath, recordId, row) =>
        this.deltaBroadcastVisibilityAsync(collectionPath, recordId, row),
      bump: (path, delta, opts) => this.bump(path, delta, opts),
      withBatchBump: async (run) => {
        this.batchBumpDepth += 1
        try {
          return await run()
        } finally {
          this.batchBumpDepth = Math.max(0, this.batchBumpDepth - 1)
        }
      },
      list: (path, filter, page) => this.list(path, filter, page),
      logMemberActivity: (input) => this.logMemberActivity(input),
    })

    let attachedObs: ObservabilityPort | undefined
    let detachObsList: Array<() => void> = []
    const detachAllObs = () => {
      for (const fn of detachObsList) {
        try {
          fn()
        } catch {
          /* ignore */
        }
      }
      detachObsList = []
    }
    const bindObs = (obs: ObservabilityPort | undefined) => {
      if (!obs || obs === attachedObs) return
      detachAllObs()
      attachedObs = obs
      detachObsList = [
        obs.registerCacheStat('fsdb.visibleCache', () => this.queryEngine.getVisibleCacheStats()),
        obs.registerCacheStat('fsdb.accessOwnership', () => this.access.getCacheStats().ownership),
        obs.registerCacheStat('fsdb.accessPushdownAuthz', () => this.access.getCacheStats().pushdownAuthz),
        obs.registerCacheStat('fsdb.tagFilledCounts', () => this.tags.getCacheStats().filledCounts),
        obs.registerCacheStat('fsdb.tagObservedOptions', () => this.tags.getCacheStats().observedOptions),
        obs.registerCacheStat('fsdb.sharesPassword', () => this.shares.getCacheStats()),
        obs.registerCacheStat('fsdb.savedViews', () => {
          const s = this.savedViews?.getCacheStats()
          return { size: s?.size ?? 0, maxSize: s?.maxSize ?? 0 }
        }),
      ]
    }
    ctx.effect(() => {
      bindObs(getObservabilityPort(ctx))
      return () => {
        detachAllObs()
        attachedObs = undefined
      }
    }, 'fsdb.observability')
    ctx.inject(['observability'], (obsCtx) => {
      const obs = getObservabilityPort(obsCtx)
      bindObs(obs)
      return () => {
        if (attachedObs === obs) {
          detachAllObs()
          attachedObs = undefined
        }
      }
    })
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

  publishCollection(item: CollectionSpec): CollectionInfo {
    return publicCollection(item)
  }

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

  private collabStore() {
    return getAccountService(this.ctx)?.store
  }

  private logMemberActivity(input: {
    action: string
    collection: string
    recordId?: string
    recordTitle?: string
    detail?: string
  }) {
    if (isSystemCollection(input.collection) || isIndexCollection(input.collection)) return
    try {
      this.collabStore()?.recordActivity?.({
        category: 'data',
        action: input.action,
        collection: input.collection,
        recordId: input.recordId,
        recordTitle: input.recordTitle,
        detail: input.detail,
      })
    } catch {
      /* 活动日志失败不影响主写入流程 */
    }
  }

  private authorization() {
    const auth = getAccountService(this.ctx)?.authorization
    if (auth && auth !== this.boundAuth) {
      this.unbindAuth?.()
      this.boundAuth = auth
      this.unbindAuth = auth.onInvalidate((scope) =>
        this.bump(scope?.collection, undefined, { workspaceId: scope?.workspaceId }),
      )
    }
    return auth
  }

  private withLocationShareScope(schema: CollectionSchema) {
    if (!schema.fields.shareScope || !this.deviceWorkspace()) return schema
    return {
      ...schema,
      fields: {
        ...schema.fields,
        shareScope: {
          ...schema.fields.shareScope,
          enum: ['私人', '共享'],
          description: '计算属性。本机空间只有私人（仅自己）和共享（局域网链接）。数据都在这台设备上。',
        },
      },
    }
  }

  private rewriteOverviewRecordPath(path: string) {
    const parts = splitPath(path)
    if (parts.length !== 2 || parts[0] !== 'data') return ''
    const stamp = parseStampRecordId(parts[1]!)
    if (!stamp || stamp.collection === DATA_COLLECTION_PATH) return ''
    if (!this.collection(stamp.collection)) return ''
    return `${stamp.collection}/${stamp.recordId}`
  }

  private overviewRowActions(): CollectionActionInfo[] {
    const out: CollectionActionInfo[] = []
    for (const source of this.collectionsList()) {
      if (!isDataOverviewSource(source.path)) continue
      const seen = new Set<string>()
      for (const action of schemaFor(source).actions ?? []) {
        const places = action.placement ?? ['row', 'detail']
        if (!places.includes('row') || !actionVisibleToUser(action)) continue
        if (seen.has(action.id)) continue
        seen.add(action.id)
        const { run: _run, ...info } = action as CollectionAction
        out.push({ ...info, collection: source.path })
      }
    }
    return out
  }

  private overviewTableEnum() {
    const listed: string[] = []
    for (const source of this.collectionsList()) {
      if (!isDataOverviewSource(source.path)) continue
      const title = String(source.view?.title ?? source.label ?? source.id).trim() || source.path
      if (!listed.includes(title)) listed.push(title)
    }
    return listed
  }

  private withOverviewTableSelect(spec: CollectionSpec, schema: CollectionSchema) {
    if (spec.path !== DATA_COLLECTION_PATH || !schema.fields.table) return schema
    const listed = this.overviewTableEnum()
    return {
      ...schema,
      fields: {
        ...schema.fields,
        table: {
          ...schema.fields.table,
          type: 'select' as const,
          enum: listed,
          enumLabels: Object.fromEntries(listed.map((title) => [title, title])),
        },
      },
    }
  }

  private schemaForCurrent(spec: CollectionSpec, schema = schemaFor(spec)): CollectionSchema {
    if (spec.path === DATA_COLLECTION_PATH) schema = { ...schema, actions: this.overviewRowActions() }
    schema = this.withOverviewTableSelect(spec, schema)
    schema = this.withLocationShareScope(schema)
    const authorization = this.authorization()
    const actor = authorization?.currentActor()
    if (!authorization || !actor) return schema
    const resource = { type: 'collection' as const, workspaceId: actor.workspaceId, collection: spec.path }
    const canUpdate = authorization.authorize(actor, 'resource:update', resource).allowed
    const canCreate = authorization.authorize(actor, 'resource:create', resource).allowed
    const canDelete = authorization.authorize(actor, 'resource:delete', resource).allowed
    if (canUpdate && canCreate && canDelete) return schema
    return {
      ...schema,
      fields: canUpdate
        ? schema.fields
        : (Object.fromEntries(
            Object.entries(schema.fields).map(([key, field]) => [key, { ...field, writable: false }]),
          ) as CollectionSchema['fields']),
      records: {
        ...schema.records,
        update: Boolean(schema.records?.update && canUpdate),
        create: Boolean(schema.records?.create && canCreate),
        delete: Boolean(schema.records?.delete && canDelete),
      },
    }
  }

  private async schemaForCurrentAsync(spec: CollectionSpec, schema = schemaFor(spec)): Promise<CollectionSchema> {
    if (spec.path === DATA_COLLECTION_PATH) schema = { ...schema, actions: this.overviewRowActions() }
    schema = this.withOverviewTableSelect(spec, schema)
    schema = this.withLocationShareScope(schema)
    const authorization = this.authorization()
    const actor = authorization
      ? typeof authorization.currentActorAsync === 'function'
        ? await authorization.currentActorAsync()
        : authorization.currentActor()
      : null
    if (!authorization || !actor) return schema
    const resource = { type: 'collection' as const, workspaceId: actor.workspaceId, collection: spec.path }
    const useAsyncAuth = typeof authorization.authorizeAsync === 'function'
    const [upd, crt, del] = useAsyncAuth
      ? await Promise.all([
          authorization.authorizeAsync(actor, 'resource:update', resource),
          authorization.authorizeAsync(actor, 'resource:create', resource),
          authorization.authorizeAsync(actor, 'resource:delete', resource),
        ])
      : [
          authorization.authorize(actor, 'resource:update', resource),
          authorization.authorize(actor, 'resource:create', resource),
          authorization.authorize(actor, 'resource:delete', resource),
        ]
    const canUpdate = upd.allowed
    const canCreate = crt.allowed
    const canDelete = del.allowed
    if (canUpdate && canCreate && canDelete) return schema
    return {
      ...schema,
      fields: canUpdate
        ? schema.fields
        : (Object.fromEntries(
            Object.entries(schema.fields).map(([key, field]) => [key, { ...field, writable: false }]),
          ) as CollectionSchema['fields']),
      records: {
        ...schema.records,
        update: Boolean(schema.records?.update && canUpdate),
        create: Boolean(schema.records?.create && canCreate),
        delete: Boolean(schema.records?.delete && canDelete),
      },
    }
  }

  private visibleRecords<T extends { id?: unknown; pageId?: unknown; collection?: unknown; sessionId?: unknown; sourceId?: unknown; tablePath?: unknown }>(
    collection: string,
    rows: T[],
    action: PermissionAction = 'resource:read',
  ) {
    return this.access.visibleRecords(collection, rows, action)
  }

  private visibleRecordsAsync<T extends { id?: unknown; pageId?: unknown; collection?: unknown; sessionId?: unknown; sourceId?: unknown; tablePath?: unknown }>(
    collection: string,
    rows: T[],
    action: PermissionAction = 'resource:read',
  ): Promise<T[]> {
    return this.access.visibleRecordsAsync(collection, rows, action)
  }

  async visibleTagIdsAsync(ids: string[], action: PermissionAction = 'resource:read'): Promise<Set<string>> {
    if (!ids.length) return new Set()
    const visible = await this.visibleRecordsAsync(
      TAGS_COLLECTION_PATH,
      ids.map((id) => ({ id })),
      action,
    )
    return new Set(visible.map((row) => String(row.id ?? '')))
  }

  visibleTagIds(ids: string[], action: PermissionAction = 'resource:read'): Set<string> {
    if (!ids.length) return new Set()
    const visible = this.visibleRecords(
      TAGS_COLLECTION_PATH,
      ids.map((id) => ({ id })),
      action,
    )
    return new Set(visible.map((row) => String(row.id ?? '')))
  }

  recordTagOwnership(id: string) {
    const accountId = currentAccountId().trim()
    if (!accountId) return
    const existing = this.tags.recordMeta(TAGS_COLLECTION_PATH, id)
    if (!existing?.createdBy?.accountId) {
      this.tags.writeRecordMeta(TAGS_COLLECTION_PATH, id, {
        createdBy: { kind: 'user', accountId, name: accountId },
      })
    }
    if (!this.access.recordOwner(TAGS_COLLECTION_PATH, id)) {
      this.attachWorkspaceRecord(TAGS_COLLECTION_PATH, id, { accessMode: 'private' })
    }
  }

  async recordTagOwnershipAsync(id: string) {
    const accountId = currentAccountId().trim()
    if (!accountId) return
    const existing = await this.tags.recordMetaAsync(TAGS_COLLECTION_PATH, id)
    if (!existing?.createdBy?.accountId) {
      await this.tags.writeRecordMetaAsync(TAGS_COLLECTION_PATH, id, {
        createdBy: { kind: 'user', accountId, name: accountId },
      })
    }
    if (!(await this.access.recordOwnerAsync(TAGS_COLLECTION_PATH, id))) {
      await this.attachWorkspaceRecordAsync(TAGS_COLLECTION_PATH, id, { accessMode: 'private' })
    }
  }

  private attachWorkspaceRecord(
    collection: string,
    recordId: string,
    policy?: {
      accessMode?: 'inherit' | 'private' | 'members'
      memberDefaultRole?: 'viewer' | 'editor'
      parentCollection?: string
      parentRecordId?: string
    },
  ) {
    this.access.attachWorkspaceRecord(collection, recordId, policy)
  }

  private attachWorkspaceRecordAsync(
    collection: string,
    recordId: string,
    policy?: {
      accessMode?: 'inherit' | 'private' | 'members'
      memberDefaultRole?: 'viewer' | 'editor'
      parentCollection?: string
      parentRecordId?: string
    },
  ): Promise<void> {
    return this.access.attachWorkspaceRecordAsync(collection, recordId, policy)
  }

  private pluginCreateScope(args?: Record<string, unknown>): 'personal' | 'workspace' | 'shared' {
    const raw = String(args?.scope ?? '').trim()
    const device = this.deviceWorkspace()
    if (raw === 'shared') return 'shared'
    if (raw === 'workspace' && !device) return 'workspace'
    return 'personal'
  }

  private stampPluginCreateScope(recordId: string, args?: Record<string, unknown>) {
    const scope = this.pluginCreateScope(args)
    this.rememberScope(PLUGINS_COLLECTION_PATH, recordId, scope)
    const raw = String(args?.scope ?? '').trim()
    if ((raw === 'local' || this.deviceWorkspace()) && scope !== 'shared') this.markDeviceRecord(PLUGINS_COLLECTION_PATH, recordId)
  }

  private async stampPluginCreateScopeAsync(recordId: string, args?: Record<string, unknown>): Promise<void> {
    const scope = this.pluginCreateScope(args)
    await this.rememberScopeAsync(PLUGINS_COLLECTION_PATH, recordId, scope)
    const raw = String(args?.scope ?? '').trim()
    if ((raw === 'local' || this.deviceWorkspace()) && scope !== 'shared') this.markDeviceRecord(PLUGINS_COLLECTION_PATH, recordId)
  }

  rememberScope(collection: string, recordId: string, scope: 'personal' | 'workspace' | 'shared') {
    this.access.rememberScope(collection, recordId, scope)
  }

  rememberScopeAsync(collection: string, recordId: string, scope: 'personal' | 'workspace' | 'shared'): Promise<void> {
    return this.access.rememberScopeAsync(collection, recordId, scope)
  }

  markPublicView(collection: string, recordId: string) {
    this.access.markPublicView(collection, recordId)
  }

  markPublicViewAsync(collection: string, recordId: string): Promise<void> {
    return this.access.markPublicViewAsync(collection, recordId)
  }

  private assertLiveRecord(
    spec: CollectionSpec,
    id: string,
    action: PermissionAction = 'resource:read',
    record?: { id?: unknown },
  ) {
    this.access.assertLiveRecord(spec, id, action, record)
  }

  private assertLiveRecordAsync(
    spec: CollectionSpec,
    id: string,
    action: PermissionAction = 'resource:read',
    record?: { id?: unknown },
  ): Promise<void> {
    return this.access.assertLiveRecordAsync(spec, id, action, record)
  }

  async requirePath(path: string, action: PermissionAction) {
    const parts = splitPath(path)
    if (parts.length === 1) {
      const spec = this.collection(`/${parts[0]}`)
      if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
      const authorization = this.authorization()
      const actor = authorization
        ? typeof authorization.currentActorAsync === 'function'
          ? await authorization.currentActorAsync()
          : authorization.currentActor()
        : null
      if (authorization && !actor) throw new Error('permission denied: UNAUTHENTICATED')
      if (authorization) {
        if (typeof authorization.requireCurrentAsync === 'function') {
          await authorization.requireCurrentAsync(action, {
            type: 'collection',
            workspaceId: actor!.workspaceId,
            collection: spec.path,
          })
        } else {
          authorization.requireCurrent(action, {
            type: 'collection',
            workspaceId: actor!.workspaceId,
            collection: spec.path,
          })
        }
      }
      return
    }
    if (parts.length !== 2) throw new Error(`invalid resource path: ${normalizeCollectionPath(path)}`)
    const spec = this.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    const record = await spec.get(parts[1]!)
    if (!record) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    if (this.tags.hasSqlDriver()) {
      await this.tags.deletedIdsAsync(spec.path)
    }
    await this.assertLiveRecordAsync(spec, record.id, action, record)
  }

  rememberAssetUploader(name: string) {
    const file = String(name ?? '').trim()
    if (!file) return
    const accountId = currentAccountId()
    const workspaceId = resolveScopedWorkspaceId(this.ctx)
    if (accountId && workspaceId) {
      this.recentAssetUploaders.set(file, { accountId, workspaceId })
      return
    }
    if (this.tags.driverFor()?.dialect === 'postgres' || this.collabStore()?.sql?.dialect === 'postgres') {
      return
    }
    const authorization = this.authorization()
    const actor = authorization?.currentActor()
    const fallbackAccountId = actor?.accountId || accountId
    const fallbackWorkspaceId = actor?.workspaceId || workspaceId
    if (fallbackAccountId && fallbackWorkspaceId) {
      this.recentAssetUploaders.set(file, { accountId: fallbackAccountId, workspaceId: fallbackWorkspaceId })
    }
  }

  requireAsset(name: string, action: 'resource:read' | 'resource:update'): void | Promise<void> {
    if (this.tags.driverFor()?.dialect === 'postgres' || this.collabStore()?.sql?.dialect === 'postgres') {
      return this.requireAssetAsync(name, action)
    }
    const authorization = this.authorization()
    if (!authorization) return
    const actor = authorization.currentActor()
    if (!actor) throw new Error('permission denied: UNAUTHENTICATED')
    const refs = this.tags.recordsReferencingAsset(name)
    const allowed = refs.some((ref) => {
      const resource = {
        type: 'record' as const,
        workspaceId: actor.workspaceId,
        collection: ref.collection,
        recordId: ref.record_id,
      }
      return authorization.authorize(actor, action, resource).allowed
    })
    if (allowed) return
    if (refs.length === 0) {
      const uploader = this.recentAssetUploaders.get(name)
      if (action === 'resource:read') {
        if (uploader && uploader.workspaceId === actor.workspaceId && uploader.accountId === actor.accountId) {
          return
        }
        throw new Error('permission denied: INSUFFICIENT_PERMISSION')
      }
      if (action === 'resource:update') {
        if (
          !isHashedAssetName(name) &&
          uploader &&
          uploader.workspaceId === actor.workspaceId &&
          uploader.accountId !== actor.accountId
        ) {
          throw new Error('permission denied: INSUFFICIENT_PERMISSION')
        }
        authorization.requireCurrent('resource:create', {
          type: 'collection',
          workspaceId: actor.workspaceId,
          collection: PAGES_COLLECTION_PATH,
        })
        return
      }
    }
    throw new Error('permission denied: INSUFFICIENT_PERMISSION')
  }

  async requireAssetAsync(name: string, action: 'resource:read' | 'resource:update') {
    const authorization = this.authorization()
    if (!authorization) return
    const actor =
      typeof authorization.currentActorAsync === 'function'
        ? await authorization.currentActorAsync()
        : authorization.currentActor()
    if (!actor) throw new Error('permission denied: UNAUTHENTICATED')
    const refs = await this.tags.recordsReferencingAssetAsync(name)
    const useAsyncAuth = typeof authorization.authorizeAsync === 'function'
    let allowed = false
    for (const ref of refs) {
      const resource = {
        type: 'record' as const,
        workspaceId: actor.workspaceId,
        collection: ref.collection,
        recordId: ref.record_id,
      }
      const dec = useAsyncAuth
        ? await authorization.authorizeAsync(actor, action, resource)
        : authorization.authorize(actor, action, resource)
      if (dec.allowed) {
        allowed = true
        break
      }
    }
    if (allowed) return
    if (refs.length === 0) {
      const uploader = this.recentAssetUploaders.get(name)
      if (action === 'resource:read') {
        if (uploader && uploader.workspaceId === actor.workspaceId && uploader.accountId === actor.accountId) {
          return
        }
        throw new Error('permission denied: INSUFFICIENT_PERMISSION')
      }
      if (action === 'resource:update') {
        if (
          !isHashedAssetName(name) &&
          uploader &&
          uploader.workspaceId === actor.workspaceId &&
          uploader.accountId !== actor.accountId
        ) {
          throw new Error('permission denied: INSUFFICIENT_PERMISSION')
        }
        if (typeof authorization.requireCurrentAsync === 'function') {
          await authorization.requireCurrentAsync('resource:create', {
            type: 'collection',
            workspaceId: actor.workspaceId,
            collection: PAGES_COLLECTION_PATH,
          })
        } else {
          authorization.requireCurrent('resource:create', {
            type: 'collection',
            workspaceId: actor.workspaceId,
            collection: PAGES_COLLECTION_PATH,
          })
        }
        return
      }
    }
    throw new Error('permission denied: INSUFFICIENT_PERMISSION')
  }

  /** 校验目标 path 的读写权，并防止用自己有权限的 path 跨页读取或覆写归属于其他记录的文件。 */
  async requireAssetForPath(name: string, path: string, action: 'resource:read' | 'resource:update') {
    await this.requirePath(path, action)
    const authorization = this.authorization()
    if (!authorization) return
    const actor =
      typeof authorization.currentActorAsync === 'function'
        ? await authorization.currentActorAsync()
        : authorization.currentActor()
    if (!actor) throw new Error('permission denied: UNAUTHENTICATED')
    const refs = await this.tags.recordsReferencingAssetAsync(name)
    if (refs.length === 0) {
      const uploader = this.recentAssetUploaders.get(name)
      if (action === 'resource:update') {
        if (
          !isHashedAssetName(name) &&
          uploader &&
          uploader.workspaceId === actor.workspaceId &&
          uploader.accountId !== actor.accountId
        ) {
          throw new Error('permission denied: INSUFFICIENT_PERMISSION')
        }
        return
      }
      // 严禁凭任意自有页面的 resource:read 越权读取未关联（孤儿/已移除）附件；仅允许同空间上传者读取刚上传的未落库附件
      if (uploader && uploader.workspaceId === actor.workspaceId && uploader.accountId === actor.accountId) {
        return
      }
      throw new Error('permission denied: INSUFFICIENT_PERMISSION')
    }
    const parts = splitPath(path)
    if (parts.length === 2) {
      const collection = normalizeCollectionPath(`/${parts[0]}`)
      const recordId = parts[1]!
      if (refs.some((ref) => normalizeCollectionPath(ref.collection) === collection && ref.record_id === recordId)) {
        return
      }
    }
    await this.requireAssetAsync(name, action)
  }

  private disposeSessionAgents(ids: string[]) {
    const agents = getAgentsPort(this.ctx)
    for (const id of ids) agents?.get?.(id)?.dispose?.()
  }

  notifyShareChange() {
    const workspaceId = resolveScopedWorkspaceId(this.ctx)
    this.access.clearCaches(workspaceId || undefined)
    this.bump()
  }

  notifyTagCatalog() {
    const workspaceId = resolveScopedWorkspaceId(this.ctx)
    this.queryEngine.clearVisibleCaches(TAGS_COLLECTION_PATH, workspaceId || undefined)
    this.ctx.emit('database/change', TAGS_COLLECTION_PATH)
    const accountId = currentAccountId()
    const originClientId = currentOriginClientId()
    const base = databaseChannelPayload('tags')
    broadcastDatabaseEvent(
      this.ctx,
      DATABASE_CHANNEL,
      originClientId ? { ...base, originClientId } : base,
      workspaceId || undefined,
      accountId || undefined,
    )
  }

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

  resolveBroadcastPrivacy(path?: string): { privateOnly: boolean; accountId: string } {
    const accountId = currentAccountId()
    if (this.deviceWorkspace() || !this.authorization()) {
      return { privateOnly: false, accountId }
    }
    const clean = String(path ?? '').trim()
    if (!clean) return { privateOnly: false, accountId }
    const parts = splitPath(clean)
    if (parts.length < 2) return { privateOnly: false, accountId }
    const collection = normalizeCollectionPath(`/${parts[0]}`)
    const recordId = parts.slice(1).join('/')
    const vis = this.deltaBroadcastVisibility(collection, recordId)
    if (vis === 'private' || (vis === 'fallback' && this.access.ownershipOf(collection, recordId) === 'personal')) {
      const ownerId = accountId || this.access.recordOwner(collection, recordId)
      return { privateOnly: true, accountId: ownerId }
    }
    return { privateOnly: false, accountId }
  }

  resolveAssetBroadcastPrivacy(name: string, path?: string): { privateOnly: boolean; accountId: string } {
    if (path) return this.resolveBroadcastPrivacy(path)
    const accountId = currentAccountId()
    if (this.deviceWorkspace() || !this.authorization()) {
      return { privateOnly: false, accountId }
    }
    const refs = this.tags.recordsReferencingAsset(name)
    if (refs.length === 0) {
      return { privateOnly: true, accountId }
    }
    const allPrivate = refs.every((ref) => this.resolveBroadcastPrivacy(`${ref.collection}/${ref.record_id}`).privateOnly)
    return { privateOnly: allPrivate, accountId }
  }

  async resolveBroadcastPrivacyAsync(path?: string): Promise<{ privateOnly: boolean; accountId: string }> {
    const accountId = currentAccountId()
    if (this.deviceWorkspace() || !this.authorization()) {
      return { privateOnly: false, accountId }
    }
    const clean = String(path ?? '').trim()
    if (!clean) return { privateOnly: false, accountId }
    const parts = splitPath(clean)
    if (parts.length < 2) return { privateOnly: false, accountId }
    const collection = normalizeCollectionPath(`/${parts[0]}`)
    const recordId = parts.slice(1).join('/')
    const vis = await this.deltaBroadcastVisibilityAsync(collection, recordId)
    if (vis === 'private' || (vis === 'fallback' && (await this.access.ownershipOfAsync(collection, recordId)) === 'personal')) {
      const ownerId = accountId || (await this.access.recordOwnerAsync(collection, recordId))
      return { privateOnly: true, accountId: ownerId }
    }
    return { privateOnly: false, accountId }
  }

  async resolveAssetBroadcastPrivacyAsync(name: string, path?: string): Promise<{ privateOnly: boolean; accountId: string }> {
    if (path) return this.resolveBroadcastPrivacyAsync(path)
    const accountId = currentAccountId()
    if (this.deviceWorkspace() || !this.authorization()) {
      return { privateOnly: false, accountId }
    }
    const refs = await this.tags.recordsReferencingAssetAsync(name)
    if (refs.length === 0) {
      return { privateOnly: true, accountId }
    }
    const results = await Promise.all(
      refs.map((ref) => this.resolveBroadcastPrivacyAsync(`${ref.collection}/${ref.record_id}`)),
    )
    const allPrivate = results.every((r) => r.privateOnly)
    return { privateOnly: allPrivate, accountId }
  }

  async notifyContentAsync(path: string, version?: number): Promise<void> {
    const workspaceId = resolveScopedWorkspaceId(this.ctx)
    const originClientId = currentOriginClientId()
    const { privateOnly, accountId } = await this.resolveBroadcastPrivacyAsync(path)
    const base = databaseChannelPayload('content', {
      path,
      ...(privateOnly ? { private: true } : {}),
    })
    const payload =
      originClientId || (typeof version === 'number' && Number.isInteger(version) && version > 0)
        ? {
            ...base,
            ...(originClientId ? { originClientId } : {}),
            ...(typeof version === 'number' && Number.isInteger(version) && version > 0 ? { version } : {}),
          }
        : base
    broadcastDatabaseEvent(this.ctx, DATABASE_CHANNEL, payload, workspaceId || undefined, accountId || undefined)
  }

  notifyContent(path: string, version?: number) {
    if (this.tags.hasSqlDriver()) {
      void this.notifyContentAsync(path, version)
      return
    }
    // visibleCache 不保存 Markdown 正文，自动保存正文无需清空全空间列表缓存
    const workspaceId = resolveScopedWorkspaceId(this.ctx)
    const originClientId = currentOriginClientId()
    const { privateOnly, accountId } = this.resolveBroadcastPrivacy(path)
    const base = databaseChannelPayload('content', {
      path,
      ...(privateOnly ? { private: true } : {}),
    })
    const payload =
      originClientId || (typeof version === 'number' && Number.isInteger(version) && version > 0)
        ? {
            ...base,
            ...(originClientId ? { originClientId } : {}),
            ...(typeof version === 'number' && Number.isInteger(version) && version > 0 ? { version } : {}),
          }
        : base
    broadcastDatabaseEvent(this.ctx, DATABASE_CHANNEL, payload, workspaceId || undefined, accountId || undefined)
  }

  private collapseBumpPaths(paths: Set<string>): string[] {
    if (paths.size <= 1) return [...paths]
    const byCollection = new Map<string, { hasCollection: boolean; records: string[] }>()
    for (const p of paths) {
      const col = normalizeCollectionPath(p)
      if (!col) continue
      let bucket = byCollection.get(col)
      if (!bucket) {
        bucket = { hasCollection: false, records: [] }
        byCollection.set(col, bucket)
      }
      if (p === col) bucket.hasCollection = true
      else bucket.records.push(p)
    }
    const out: string[] = []
    for (const [col, bucket] of byCollection) {
      if (bucket.hasCollection || bucket.records.length > 4) {
        out.push(col)
      } else {
        out.push(...bucket.records)
      }
    }
    return out
  }

  /**
   * 计算记录在 SSE 增量补丁中的广播权限边界：
   * - 'workspace'：单机工作区或空间可见记录，直接随空间广播携带 delta
   * - 'private'：仅本人可见的私人记录，仅携带 private:true 发往当前账号自己的终端
   * - 'fallback'：显式共享给特定协作者的记录，回退无字段的集合路径广播避免跨人泄漏
   */
  private deltaBroadcastVisibility(collectionPath: string, recordId: string, row?: DbRecord): 'workspace' | 'private' | 'fallback' {
    if (this.deviceWorkspace() || !this.authorization()) return 'workspace'
    try {
      if (this.access.hasExternalAccess(collectionPath, recordId)) return 'fallback'
      const stored = this.access.ownershipOf(collectionPath, recordId)
      const label = this.access.shareScopeLabel(collectionPath, recordId, row ?? ({ id: recordId } as DbRecord), stored)
      if (label === '空间') return 'workspace'
      if (label === '私人') return 'private'
      return 'fallback'
    } catch {
      return 'fallback'
    }
  }

  private async deltaBroadcastVisibilityAsync(
    collectionPath: string,
    recordId: string,
    row?: DbRecord,
  ): Promise<'workspace' | 'private' | 'fallback'> {
    if (this.deviceWorkspace() || !this.authorization()) return 'workspace'
    try {
      await this.access.warmCollectionOverlayAsync(collectionPath)
      if (await this.access.hasExternalAccessAsync(collectionPath, recordId)) return 'fallback'
      const stored = await this.access.ownershipOfAsync(collectionPath, recordId)
      const label = this.access.shareScopeLabel(collectionPath, recordId, row ?? ({ id: recordId } as DbRecord), stored)
      if (label === '空间') return 'workspace'
      if (label === '私人') return 'private'
      return 'fallback'
    } catch {
      return 'fallback'
    }
  }

  bump(path?: string, delta?: FsdbRecordDelta, opts?: { privateDelta?: boolean; workspaceId?: string }) {
    if (this.batchBumpDepth > 0) return
    const workspaceId = String(opts?.workspaceId ?? '').trim() || resolveScopedWorkspaceId(this.ctx)
    this.queryEngine.clearVisibleCaches(path, workspaceId || undefined)
    this.ctx.emit('database/change', path)
    const accountId = currentAccountId()
    const originClientId = currentOriginClientId()
    const key = `${workspaceId}\0${accountId}\0${originClientId}`
    let entry = this.pendingBumpTenants.get(key)
    if (!entry) {
      entry = {
        workspaceId,
        accountId,
        originClientId,
        paths: new Set(),
        all: false,
        deltas: new Map(),
        deltaOverflow: new Set(),
      }
      this.pendingBumpTenants.set(key, entry)
    }
    const cleanPath = String(path ?? '').trim()
    if (cleanPath) {
      entry.paths.add(cleanPath)
      const col = normalizeCollectionPath(cleanPath) || cleanPath
      const safeDelta = delta ? compactRecordDelta(delta) : undefined
      if (safeDelta && !entry.deltaOverflow.has(col)) {
        let list = entry.deltas.get(col)
        if (!list) {
          list = []
          entry.deltas.set(col, list)
        }
        if (list.length >= 4) {
          entry.deltaOverflow.add(col)
          entry.deltas.delete(col)
        } else {
          list.push({ delta: safeDelta, privateOnly: Boolean(opts?.privateDelta) })
        }
      } else if (!safeDelta) {
        entry.deltaOverflow.add(col)
        entry.deltas.delete(col)
      }
    } else {
      entry.all = true
    }
    if (this.bumpQueued) return
    this.bumpQueued = true
    queueMicrotask(() => {
      this.bumpQueued = false
      const tenants = [...this.pendingBumpTenants.values()]
      this.pendingBumpTenants.clear()
      for (const tenant of tenants) {
        const withOrigin = <T extends Record<string, unknown>>(payload: T): T =>
          tenant.originClientId ? ({ ...payload, originClientId: tenant.originClientId } as T) : payload
        if (tenant.all || tenant.paths.size === 0) {
          broadcastDatabaseEvent(
            this.ctx,
            DATABASE_CHANNEL,
            withOrigin(databaseChannelPayload('records')),
            tenant.workspaceId || undefined,
            tenant.accountId || undefined,
          )
        } else {
          const collapsed = this.collapseBumpPaths(tenant.paths)
          let sentTags = false
          let sentNotices = false
          for (const targetPath of collapsed) {
            const col = normalizeCollectionPath(targetPath) || targetPath
            const queuedDeltas = !tenant.deltaOverflow.has(col) ? tenant.deltas.get(col) : undefined
            if (queuedDeltas && queuedDeltas.length > 0 && targetPath === col) {
              for (const item of queuedDeltas) {
                broadcastDatabaseEvent(
                  this.ctx,
                  DATABASE_CHANNEL,
                  withOrigin(
                    databaseChannelPayload('records', {
                      path: targetPath,
                      delta: item.delta,
                      ...(item.privateOnly ? { private: true } : {}),
                    }),
                  ),
                  tenant.workspaceId || undefined,
                  tenant.accountId || undefined,
                )
              }
            } else if (targetPath !== col && this.tags.hasSqlDriver()) {
              void this.resolveBroadcastPrivacyAsync(targetPath).then((targetPrivacy) => {
                broadcastDatabaseEvent(
                  this.ctx,
                  DATABASE_CHANNEL,
                  withOrigin(
                    databaseChannelPayload('records', {
                      path: targetPath,
                      ...(targetPrivacy?.privateOnly ? { private: true } : {}),
                    }),
                  ),
                  tenant.workspaceId || undefined,
                  (targetPrivacy?.privateOnly ? targetPrivacy.accountId || tenant.accountId : tenant.accountId) || undefined,
                )
              })
            } else {
              const targetPrivacy = targetPath !== col ? this.resolveBroadcastPrivacy(targetPath) : null
              broadcastDatabaseEvent(
                this.ctx,
                DATABASE_CHANNEL,
                withOrigin(
                  databaseChannelPayload('records', {
                    path: targetPath,
                    ...(targetPrivacy?.privateOnly ? { private: true } : {}),
                  }),
                ),
                tenant.workspaceId || undefined,
                (targetPrivacy?.privateOnly ? targetPrivacy.accountId || tenant.accountId : tenant.accountId) || undefined,
              )
            }
            if (
              !sentTags &&
              (targetPath === TAGS_COLLECTION_PATH || targetPath.startsWith(`${TAGS_COLLECTION_PATH}/`))
            ) {
              sentTags = true
              broadcastDatabaseEvent(
                this.ctx,
                DATABASE_CHANNEL,
                withOrigin(databaseChannelPayload('tags')),
                tenant.workspaceId || undefined,
                tenant.accountId || undefined,
              )
            }
            if (
              !sentNotices &&
              (targetPath === NOTICES_COLLECTION_PATH || targetPath.startsWith(`${NOTICES_COLLECTION_PATH}/`))
            ) {
              sentNotices = true
              broadcastDatabaseEvent(
                this.ctx,
                'notices/change',
                { ts: Date.now(), ...(tenant.workspaceId ? { workspaceId: tenant.workspaceId } : {}) },
                tenant.workspaceId || undefined,
                tenant.accountId || undefined,
              )
            }
          }
        }
      }
    })
  }

  private decorateRecord(
    spec: CollectionSpec,
    row: DbRecord,
    need: ListDecorateNeed | null = null,
    packs?: ReturnType<TagStore['list']>,
    actorHost?: ActorOverlayHost,
  ): DbRecord {
    const withTag = !need || need.tag || need.shareScope ? this.applyTagOverlay(spec, row, packs) : row
    const withPeople = !need || need.people ? this.applyPersonOverlay(spec, withTag, actorHost) : withTag
    const withMeta = !need || need.meta ? this.applyMetaOverlay(spec, withPeople) : withPeople
    const maybeBanner = (target: DbRecord) => (need?.banner ? this.withBanner(spec, target) : target)
    if (isSystemCollection(spec.path) || isIndexCollection(spec.path) || isPersonalOnlyCollection(spec.path)) {
      return maybeBanner(withMeta)
    }
    if (isBuiltinPluginRow(spec.path, row)) {
      return maybeBanner({
        ...withMeta,
        ...(!need || need.shareScope ? { shareScope: '共享' } : {}),
        ...(!need || need.shareRole ? { shareRole: '查看' } : {}),
      })
    }
    const wantScope = !need || need.shareScope
    const wantRole = !need || need.shareRole
    const recordId = String(row.id ?? '')
    const scopeTarget = wantScope ? resolveScopeTarget(spec.path, recordId, withMeta) : null
    const stored = scopeTarget ? this.access.ownershipOf(scopeTarget.collection, scopeTarget.id) : 'personal'
    const hasExternal = scopeTarget ? this.access.hasExternalAccess(scopeTarget.collection, scopeTarget.id) : false
    return maybeBanner({
      ...withMeta,
      ...(scopeTarget
        ? {
            shareScope: this.access.shareScopeLabel(scopeTarget.collection, scopeTarget.id, withMeta, stored),
            ...(hasExternal ? { hasExternal: true } : {}),
          }
        : {}),
      ...(wantRole ? { shareRole: this.access.shareRoleLabel(spec, withMeta) } : {}),
    })
  }

  private async decorateRecordAsync(
    spec: CollectionSpec,
    row: DbRecord,
    need: ListDecorateNeed | null = null,
    packs?: ReturnType<TagStore['list']>,
    actorHost?: ActorOverlayHost,
  ): Promise<DbRecord> {
    const resolvedPacks =
      packs ?? (!need || need.tag || need.shareScope ? await this.tags.listAsync() : undefined)
    const resolvedActorHost =
      actorHost ?? (!need || need.people ? await createWarmedActorHostAsync(this.actorHost(), spec, [row]) : undefined)
    const withTag = !need || need.tag || need.shareScope ? this.applyTagOverlay(spec, row, resolvedPacks) : row
    const withPeople = !need || need.people ? this.applyPersonOverlay(spec, withTag, resolvedActorHost) : withTag
    const withMeta = !need || need.meta ? this.applyMetaOverlay(spec, withPeople) : withPeople
    const maybeBanner = (target: DbRecord) => (need?.banner ? this.withBanner(spec, target) : target)
    if (isSystemCollection(spec.path) || isIndexCollection(spec.path) || isPersonalOnlyCollection(spec.path)) {
      return maybeBanner(withMeta)
    }
    if (isBuiltinPluginRow(spec.path, row)) {
      return maybeBanner({
        ...withMeta,
        ...(!need || need.shareScope ? { shareScope: '共享' } : {}),
        ...(!need || need.shareRole ? { shareRole: '查看' } : {}),
      })
    }
    const wantScope = !need || need.shareScope
    const wantRole = !need || need.shareRole
    const recordId = String(row.id ?? '')
    const scopeTarget = wantScope ? resolveScopeTarget(spec.path, recordId, withMeta) : null
    const stored = scopeTarget ? await this.access.ownershipOfAsync(scopeTarget.collection, scopeTarget.id) : 'personal'
    const hasExternal = scopeTarget ? await this.access.hasExternalAccessAsync(scopeTarget.collection, scopeTarget.id) : false
    const shareRole = wantRole ? await this.access.shareRoleLabelAsync(spec, withMeta) : undefined
    return maybeBanner({
      ...withMeta,
      ...(scopeTarget
        ? {
            shareScope: this.access.shareScopeLabel(scopeTarget.collection, scopeTarget.id, withMeta, stored),
            ...(hasExternal ? { hasExternal: true } : {}),
          }
        : {}),
      ...(wantRole ? { shareRole } : {}),
    })
  }

  private withBanner(spec: CollectionSpec, row: DbRecord): DbRecord {
    const banner = this.tags.recordBanner(spec.path, row.id)
    const next = { ...row }
    delete next.banner
    if (banner) next.banner = banner
    return next
  }

  private refreshContentRefs(
    spec: CollectionSpec,
    record: DbRecord,
    refreshBody = true,
    knownBody?: string,
    decorated?: DbRecord,
  ) {
    const db = this.tags.ensure()
    const banner = this.tags.recordBanner(spec.path, record.id)
    const properties = decorated ?? this.decorateRecord(spec, record)
    const tag = this.tags.recordTag(spec.path, record.id) ?? properties.tag
    const inTx = isSqliteTxActive(db)
    if (refreshBody) {
      const body = knownBody !== undefined ? knownBody : readEditorContent(db, spec.path, record.id)
      const contentAssets = assetNamesFromMarkdown(body)
      const bannerAssets = collectAssetNames(banner)
      if (inTx) {
        replaceContentRefsInDb(db, spec.path, record.id, contentAssets, bannerAssets)
      } else {
        this.tags.replaceContentRefs(spec.path, record.id, contentAssets, bannerAssets)
      }
    }
    const assetNames = collectAssetNames(properties, tag)
    if (inTx) {
      db.prepare('DELETE FROM content_refs WHERE collection = ? AND record_id = ? AND source = ?').run(
        spec.path,
        record.id,
        'asset',
      )
      const insert = db.prepare(
        'INSERT INTO content_refs (collection, record_id, name, source) VALUES (?, ?, ?, ?) ON CONFLICT (collection, record_id, name, source) DO NOTHING',
      )
      for (const name of assetNames) {
        const file = String(name ?? '').trim()
        if (file) insert.run(spec.path, record.id, file, 'asset')
      }
    } else {
      this.tags.replaceAssetRefs(spec.path, record.id, assetNames)
    }
  }

  private async refreshContentRefsAsync(
    spec: CollectionSpec,
    record: DbRecord,
    refreshBody = true,
    knownBody?: string,
    decorated?: DbRecord,
  ) {
    const driver = this.tags.driverFor()
    if (!driver) {
      this.refreshContentRefs(spec, record, refreshBody, knownBody, decorated)
      return
    }
    const banner = await this.tags.recordBannerAsync(spec.path, record.id)
    const properties =
      decorated ??
      (await this.tags.withPrefetchedOverlaysAsync(
        [{ collection: spec.path, recordId: record.id }],
        { tags: true, meta: true, banners: true, warmList: true },
        () => this.decorateRecordAsync(spec, record),
      ))
    const tag = (await this.tags.recordTagAsync(spec.path, record.id)) ?? properties.tag
    if (refreshBody) {
      const body = knownBody !== undefined ? knownBody : await readEditorContentAsync(driver, spec.path, record.id)
      const contentAssets = assetNamesFromMarkdown(body)
      const bannerAssets = collectAssetNames(banner)
      await replaceContentRefsInDbAsync(driver, spec.path, record.id, contentAssets, bannerAssets)
    }
    const assetNames = collectAssetNames(properties, tag)
    await this.tags.replaceAssetRefsAsync(spec.path, record.id, assetNames)
  }

  private actorHost(): ActorOverlayHost {
    return {
      tags: this.tags,
      collection: (pathOrId) => this.collection(pathOrId),
      workspacePerson: (accountId) => this.collabStore()?.workspacePerson?.(accountId),
      workspacePersonAsync: (accountId) => {
        const store = this.collabStore()
        if (store?.workspacePersonAsync) return store.workspacePersonAsync(accountId)
        return Promise.resolve(store?.workspacePerson?.(accountId))
      },
      sessionsService: () => getSessionsPort(this.ctx),
      accountService: () => getAccountService(this.ctx),
    }
  }

  private applyPersonOverlay(spec: CollectionSpec, row: DbRecord, actorHost?: ActorOverlayHost): DbRecord {
    return applyRecordPersonOverlay(actorHost ?? this.actorHost(), spec, row)
  }

  /** 本机空间：私人与共享都留在这台设备。 */
  private deviceWorkspace() {
    if (getRuntimePolicy().hostMode === 'cloud') return false
    const account = getAccountService(this.ctx)
    if (account?.store?.sql?.dialect === 'postgres') return false
    const workspaceId = account?.store?.activeWorkspaceId?.() ?? ''
    if (workspaceId && account?.workspaceLocation) return account.workspaceLocation(workspaceId) === 'device'
    return true
  }

  private markDeviceRecord(collection: string, id: string) {
    getAccountService(this.ctx)?.markLocal?.(collection, id)
  }

  /** 侧栏「添加聊天」走 sessions.create，不经过表格的 create，这里补创建人和本地归属。 */
  async touchActor(collection: string, recordId: string) {
    await touchRecordActor(this.actorHost(), collection, recordId)
  }

  private async stampActor(collection: string, recordId: string) {
    await stampRecordActor(this.actorHost(), collection, recordId)
  }

  applyTagOverlay(spec: CollectionSpec, row: DbRecord, packs?: ReturnType<TagStore['list']>): DbRecord {
    if (!schemaFor(spec).fields.tag) return row
    // Collected rows are projections, not records owned by /tags. Never write
    // them back to /tags: that would collect the projection again on each read.
    const stamp = spec.path === TAGS_COLLECTION_PATH ? parseStampRecordId(row.id) : null
    let overlay = this.tags.recordTag(stamp?.collection ?? spec.path, stamp?.recordId ?? row.id)
    if (!overlay && row.tag != null) {
      const value = normalizeSchemaValue(row.tag)
      if (!isEmptySchemaValue(value)) overlay = stamp ? value : this.persistRecordTag(spec, row.id, value, row)
    }
    if (!overlay) return row
    return { ...row, tag: retainArchivedSchemaValue(overlay, packs ?? this.tags.list()) }
  }

  private applyMetaOverlay(spec: CollectionSpec, row: DbRecord): DbRecord {
    const schema = schemaFor(spec)
    const wantEmoji = Boolean(schema.fields.emoji)
    const wantSortOrder = Boolean(schema.fields.sortOrder)
    if (!wantEmoji && !wantSortOrder) return row
    const stamp = spec.path === TAGS_COLLECTION_PATH ? parseStampRecordId(row.id) : null
    const meta = this.tags.recordMeta(stamp?.collection ?? spec.path, stamp?.recordId ?? row.id)
    if (!meta) return row
    return {
      ...row,
      ...(wantEmoji && meta.emoji !== null ? { emoji: meta.emoji } : {}),
      ...(wantSortOrder && meta.sortOrder !== null ? { sortOrder: meta.sortOrder } : {}),
    }
  }

  private collectionCanUpdate(spec: CollectionSpec) {
    return Boolean(spec.records?.update && spec.update)
  }

  private persistRecordTag(spec: CollectionSpec, recordId: string, tag: unknown, record: DbRecord) {
    const next = normalizeSchemaValue(tag)
    const labelKey = schemaFor(spec).labelField ?? 'title'
    this.tags.writeRecordTag(spec.path, recordId, next, String(record[labelKey] ?? record.id))
    return next
  }

  private async persistRecordTagAsync(spec: CollectionSpec, recordId: string, tag: unknown, record: DbRecord) {
    const next = normalizeSchemaValue(tag)
    const labelKey = schemaFor(spec).labelField ?? 'title'
    await this.tags.writeRecordTagAsync(spec.path, recordId, next, String(record[labelKey] ?? record.id))
    return next
  }

  private indexTagRecord(spec: CollectionSpec, record: DbRecord) {
    if (!schemaFor(spec).fields.tag) return
    const labelKey = schemaFor(spec).labelField ?? 'title'
    this.tags.indexRecord(
      spec.path,
      record.id,
      String(record[labelKey] ?? record.id),
      normalizeSchemaValue(record.tag).tags,
    )
  }

  private async indexTagRecordAsync(spec: CollectionSpec, record: DbRecord) {
    if (!schemaFor(spec).fields.tag) return
    const labelKey = schemaFor(spec).labelField ?? 'title'
    await this.tags.indexRecordAsync(
      spec.path,
      record.id,
      String(record[labelKey] ?? record.id),
      normalizeSchemaValue(record.tag).tags,
    )
  }

  // ---- Query / Read Engine Delegates ----

  stat(path: string) {
    return this.queryEngine.stat(path)
  }

  attributeGroups(path: string, field: string, filter?: Record<string, unknown>, q = '') {
    return this.queryEngine.attributeGroups(path, field, filter, q)
  }

  list(path: string, filter?: Record<string, unknown>, page?: ListPage) {
    return this.queryEngine.list(path, filter, page)
  }

  collectTag(id: string) {
    return this.queryEngine.collectTag(id)
  }

  read(path: string) {
    return this.queryEngine.read(path)
  }

  previewStatus(path: string) {
    return this.queryEngine.previewStatus(path)
  }

  backlinks(path: string) {
    return this.queryEngine.backlinks(path)
  }

  resolveViewFilter(collectionPath: string, viewId: string) {
    return this.queryEngine.resolveViewFilter(collectionPath, viewId)
  }

  resolveViewFilterAsync(collectionPath: string, viewId: string) {
    return this.queryEngine.resolveViewFilterAsync(collectionPath, viewId)
  }

  // ---- Sync / Mutation Engine Delegates ----

  syncedRecords() {
    return this.mutationEngine.syncedRecords()
  }

  syncedViews(): Record<string, StoredView[]> {
    if (!this.savedViews) return {}
    return this.savedViews.exportAll(currentAccountId())
  }

  applySyncedViews(viewsByPath: Record<string, StoredView[]>): boolean {
    if (!this.savedViews || !viewsByPath || typeof viewsByPath !== 'object') return false
    const accountId = currentAccountId()
    let changed = false
    for (const [path, incoming] of Object.entries(viewsByPath)) {
      if (!Array.isArray(incoming)) continue
      const prev = this.savedViews.viewsFor(path, accountId)
      if (JSON.stringify(prev) === JSON.stringify(incoming)) continue
      this.savedViews.replace(path, incoming, accountId)
      changed = true
    }
    return changed
  }

  applySynced(path: string, records: DbRecord[], options?: { force?: boolean }): Promise<boolean> {
    return this.mutationEngine.applySynced(path, records, options)
  }

  batchUpdate(
    collectionPath: string,
    options: {
      ids?: string[]
      viewId?: string
      filter?: Record<string, unknown>
      q?: string
      fields?: Record<string, unknown>
      updates?: Array<{ id: string; fields: Record<string, unknown> }>
      dryRun?: boolean
      maxRecords?: number
    },
  ) {
    return this.mutationEngine.batchUpdate(collectionPath, options)
  }

  update(path: string, content: unknown) {
    return this.mutationEngine.update(path, content)
  }

  patchTagSandbox(path: string, tagId: string, values: unknown) {
    return this.mutationEngine.patchTagSandbox(path, tagId, values)
  }

  create(path: string, content?: unknown, options: { scope?: 'personal' | 'workspace' | 'shared' | 'local' } = {}) {
    return this.mutationEngine.create(path, content, options)
  }

  duplicate(path: string, options: { scope?: 'personal' | 'workspace' | 'local'; title?: string } = {}) {
    return this.mutationEngine.duplicate(path, options)
  }

  remove(path: string, query: CollectionListQuery = {}) {
    return this.mutationEngine.remove(path, query)
  }

  restore(path: string, query: CollectionListQuery = {}) {
    return this.mutationEngine.restore(path, query)
  }

  listTrash() {
    return this.mutationEngine.listTrash()
  }

  action(path: string, actionId: string, args?: Record<string, unknown>) {
    return this.mutationEngine.action(path, actionId, args)
  }

  // ---- Editor Content & Page Revision Delegates ----

  content(path: string) {
    return this.contentService.content(path)
  }

  writeContent(
    path: string,
    value: unknown,
    expectedVersion?: number,
    opts?: { skipRevision?: boolean; doc?: unknown; baseDoc?: unknown; patch?: unknown; force?: boolean; compact?: boolean },
  ) {
    return this.contentService.writeContent(path, value, expectedVersion, opts)
  }

  listContentBlocks(path: string) {
    return this.contentService.listContentBlocks(path)
  }

  mutateContentBlock(
    path: string,
    input: MutateContentBlockInput,
    expectedVersion?: number,
  ) {
    return this.contentService.mutateContentBlock(path, input, expectedVersion)
  }

  listPageRevisions(recordId: string, opts?: { limit?: number; offset?: number }) {
    return this.contentService.listPageRevisions(recordId, opts)
  }

  getPageRevision(recordId: string, revisionId: number) {
    return this.contentService.getPageRevision(recordId, revisionId)
  }

  restorePageRevision(recordId: string, revisionId: number) {
    return this.contentService.restorePageRevision(recordId, revisionId)
  }

  contentTitle(path: string) {
    return this.contentService.contentTitle(path)
  }

  // ---- Doc / Asset Edit Delegates ----

  private docAssetHost(): DocAssetEditHost {
    return {
      collection: (pathOrId) => this.collection(pathOrId),
      content: (path) => this.content(path),
      writeContent: (path, value, expectedVersion, opts) => this.writeContent(path, value, expectedVersion, opts),
      listContentBlocks: (path) => this.listContentBlocks(path),
      mutateContentBlock: (path, input, expectedVersion) => this.mutateContentBlock(path, input, expectedVersion),
      contentTitle: (path) => this.contentTitle(path),
      assertLiveRecord: (spec, id, action, record) => this.assertLiveRecord(spec, id, action, record),
      assertLiveRecordAsync: (spec, id, action, record) => this.assertLiveRecordAsync(spec, id, action, record),
      tags: this.tags,
      assets: this.assets,
      recordContentEdit: async (path, before, after, title) => {
        await this.ctx.get('contentTurns')?.recordEdit(path, before, after, title)
      },
      broadcast: (type, payload) => {
        const workspaceId = resolveScopedWorkspaceId(this.ctx)
        const accountId = currentAccountId()
        broadcastDatabaseEvent(this.ctx, type, payload, workspaceId || undefined, accountId || undefined)
      },
    }
  }

  async editContent(path: string, args: Record<string, unknown> = {}) {
    return executeEditContent(this.docAssetHost(), path, args)
  }

  async editAsset(path: string, args: Record<string, unknown> = {}) {
    return executeEditAsset(this.docAssetHost(), path, args)
  }

  async editDoc(path: string, args: Record<string, unknown> = {}) {
    return executeEditDoc(this.docAssetHost(), path, args)
  }
}

export const name = 'core-file-system'
export const inject = ['tools']

export function apply(ctx: Context) {
  const db = new DatabaseService(ctx)
  const sqlDriver = getSqlDriverPort(ctx)
  if (sqlDriver) {
    db.tags.setSqlDriver(sqlDriver)
  } else {
    db.tags.open(biuSqlitePath())
  }
  const assets = db.assets
  const savedViews = new SavedViewsStore()
  if (sqlDriver && !process.env.VITEST) {
    savedViews.setSqlDriver(sqlDriver)
  } else if (sqlDriver && process.env.VITEST) {
    savedViews.setSqlDriver(sqlDriver)
  } else {
    savedViews.open(process.env.VITEST ? ':memory:' : biuSqlitePath())
  }
  db.savedViews = savedViews
  ctx.on('workspace/deleted', ({ workspaceId }) => {
    if (workspaceId) {
      savedViews.clearWorkspace(workspaceId)
      db.tags.closeWorkspace(workspaceId)
      db.recordViews.closeWorkspace(workspaceId)
    }
    db.purgeWorkspaceCaches()
  })
  if (sqlDriver) {
    db.recordViews.setSqlDriver(sqlDriver)
  } else {
    db.recordViews.open(biuSqlitePath())
  }
  const account = getAccountService(ctx)
  savedViews.setWorkspaceResolver(() => resolveScopedWorkspaceId(ctx))
  type WarmedViewPolicyFrame = {
    workspaceId: string
    accountId: string
    workspaceOwner: string | null
    isWorkspaceAdmin: boolean
    isInternalMember: boolean
    shareScopes: Map<string, 'personal' | 'workspace' | 'shared'>
    externalSharedIds: Set<string>
    memberViewGrantCounts: Map<string, number>
    decisions: Map<string, { allowed: boolean; effectiveRole?: 'owner' | 'manager' | 'editor' | 'commenter' | 'viewer' }>
    pendingEffects: Array<Promise<unknown>>
  }
  const viewPolicyAls = new AsyncLocalStorage<WarmedViewPolicyFrame>()
  const authorizeViewRecord = (
    workspaceId: string,
    collection: string,
    view: { id: string },
    accountId: string,
    action: 'resource:read' | 'resource:update' | 'resource:manage-permissions' | 'resource:delete',
  ) => {
    if (!account?.authorization || !workspaceId || !accountId) {
      return { allowed: true as const, effectiveRole: 'owner' as const }
    }
    const recId = viewRecordId(collection, view.id)
    if (!recId) return { allowed: false as const, effectiveRole: 'viewer' as const }
    const frame = viewPolicyAls.getStore()
    if (frame && frame.workspaceId === workspaceId && frame.accountId === accountId) {
      const hit = frame.decisions.get(`${action}\0${recId}`)
      if (hit) return hit
    }
    return account.authorization.authorize(
      { type: 'account', accountId, workspaceId },
      action,
      { type: 'record', workspaceId, collection: VIEWS_COLLECTION_PATH, recordId: recId },
    )
  }
  savedViews.setPolicyGuard({
    withWarmedPolicy: async (workspaceId, accountId, viewIds, fn) => {
      if (!account?.store || !workspaceId) return await fn()
      const store = account.store
      const auth = account.authorization
      const [ownerId, role, member, shareScopes, externalSet, shareRows, memberViewGrantCounts] = await Promise.all([
        store.workspaceOwnerIdAsync ? store.workspaceOwnerIdAsync(workspaceId) : Promise.resolve(store.workspaceOwnerId?.(workspaceId) ?? null),
        accountId
          ? store.memberRoleAsync
            ? store.memberRoleAsync(accountId, workspaceId)
            : Promise.resolve(store.memberRole?.(accountId, workspaceId) ?? null)
          : Promise.resolve(null),
        accountId
          ? store.memberByIdAsync
            ? store.memberByIdAsync(workspaceId, accountId)
            : Promise.resolve(store.memberById?.(workspaceId, accountId) ?? null)
          : Promise.resolve(null),
        store.collectionOwnershipAsync
          ? store.collectionOwnershipAsync(workspaceId, VIEWS_COLLECTION_PATH)
          : Promise.resolve(store.collectionOwnership?.(workspaceId, VIEWS_COLLECTION_PATH) ?? new Map()),
        store.collectionExternalSharedIdsAsync
          ? store.collectionExternalSharedIdsAsync(workspaceId, VIEWS_COLLECTION_PATH)
          : Promise.resolve(store.collectionExternalSharedIds?.(workspaceId, VIEWS_COLLECTION_PATH) ?? new Set<string>()),
        db.shares.listRecordsAsync(VIEWS_COLLECTION_PATH, workspaceId),
        store.memberViewGrantCountsAsync
          ? store.memberViewGrantCountsAsync(workspaceId)
          : Promise.resolve(new Map<string, number>()),
      ])
      const externalSharedIds = new Set<string>(externalSet)
      for (const share of shareRows) {
        if (!share.workspaceId || share.workspaceId === workspaceId) {
          if (share.recordId) externalSharedIds.add(share.recordId)
        }
      }
      const decisions = new Map<
        string,
        { allowed: boolean; effectiveRole?: 'owner' | 'manager' | 'editor' | 'commenter' | 'viewer' }
      >()
      if (auth && accountId && viewIds.length > 0) {
        const uniqueIds = [...new Set(viewIds)]
        if (typeof auth.preloadCollectionAsync === 'function') {
          await auth.preloadCollectionAsync(workspaceId, VIEWS_COLLECTION_PATH, accountId)
        }
        try {
          const actor = { type: 'account' as const, accountId, workspaceId }
          const actions = [
            'resource:read',
            'resource:update',
            'resource:manage-permissions',
            'resource:delete',
          ] as const
          await Promise.all(
            uniqueIds.flatMap((recId) =>
              actions.map(async (act) => {
                const res = {
                  type: 'record' as const,
                  workspaceId,
                  collection: VIEWS_COLLECTION_PATH,
                  recordId: recId,
                }
                const dec =
                  typeof auth.authorizeAsync === 'function'
                    ? await auth.authorizeAsync(actor, act, res)
                    : auth.authorize(actor, act, res)
                decisions.set(`${act}\0${recId}`, dec.allowed ? { allowed: true, effectiveRole: dec.effectiveRole } : { allowed: false })
              }),
            ),
          )
        } finally {
          auth.releaseCollection(workspaceId, VIEWS_COLLECTION_PATH, accountId)
        }
      }
      const frame: WarmedViewPolicyFrame = {
        workspaceId,
        accountId,
        workspaceOwner: ownerId,
        isWorkspaceAdmin: !accountId || ownerId === accountId || role === 'owner' || role === 'admin',
        isInternalMember: !accountId || !member || member.member_kind === 'member',
        shareScopes,
        externalSharedIds,
        memberViewGrantCounts,
        decisions,
        pendingEffects: [],
      }
      const result = await viewPolicyAls.run(frame, fn)
      if (frame.pendingEffects.length > 0) {
        await Promise.all(frame.pendingEffects)
      }
      return result
    },
    workspaceOwner: (workspaceId) => {
      const frame = viewPolicyAls.getStore()
      if (frame && frame.workspaceId === workspaceId) return frame.workspaceOwner
      return account?.store?.workspaceOwnerId?.(workspaceId) ?? null
    },
    isWorkspaceAdmin: (workspaceId, accountId) => {
      if (!account?.store || !workspaceId || !accountId) return true
      const frame = viewPolicyAls.getStore()
      if (frame && frame.workspaceId === workspaceId && frame.accountId === accountId) return frame.isWorkspaceAdmin
      if (account.store.workspaceOwnerId?.(workspaceId) === accountId) return true
      const role = account.store.memberRole?.(accountId, workspaceId)
      return role === 'owner' || role === 'admin'
    },
    isInternalMember: (workspaceId, accountId) => {
      if (!account?.store || !workspaceId || !accountId) return true
      const frame = viewPolicyAls.getStore()
      if (frame && frame.workspaceId === workspaceId && frame.accountId === accountId) return frame.isInternalMember
      const member = account.store.memberById?.(workspaceId, accountId)
      return !member || member.member_kind === 'member'
    },
    memberViewGrantCount: (workspaceId, viewId) => {
      const frame = viewPolicyAls.getStore()
      if (frame && frame.workspaceId === workspaceId) {
        return frame.memberViewGrantCounts.get(viewId) ?? 0
      }
      return account?.store?.memberViewGrantCount?.(workspaceId, viewId) ?? 0
    },
    onMemberViewChanged: (workspaceId) => {
      if (workspaceId) account?.authorization?.invalidateWorkspace(workspaceId)
      else account?.authorization?.invalidateAll()
    },
    canSeeView: (workspaceId, collection, view, accountId) =>
      authorizeViewRecord(workspaceId, collection, view, accountId, 'resource:read').allowed,
    canModifyView: (workspaceId, collection, view, accountId) =>
      authorizeViewRecord(workspaceId, collection, view, accountId, 'resource:update').allowed,
    canManageView: (workspaceId, collection, view, accountId) =>
      authorizeViewRecord(workspaceId, collection, view, accountId, 'resource:manage-permissions').allowed,
    canRemoveView: (workspaceId, collection, view, accountId) =>
      authorizeViewRecord(workspaceId, collection, view, accountId, 'resource:delete').allowed,
    viewRoleFor: (workspaceId, collection, view, accountId) => {
      const decision = authorizeViewRecord(workspaceId, collection, view, accountId, 'resource:read')
      return decision.allowed ? (decision.effectiveRole ?? null) : null
    },
    shareScopesFor: (workspaceId) => {
      const frame = viewPolicyAls.getStore()
      if (frame && frame.workspaceId === workspaceId) return frame.shareScopes
      return account?.store?.collectionOwnership?.(workspaceId, VIEWS_COLLECTION_PATH) ?? new Map()
    },
    externalSharedIdsFor: (workspaceId) => {
      const frame = viewPolicyAls.getStore()
      if (frame && frame.workspaceId === workspaceId) return frame.externalSharedIds
      const set = new Set<string>(
        account?.store?.collectionExternalSharedIds?.(workspaceId, VIEWS_COLLECTION_PATH) ?? [],
      )
      for (const share of db.shares.listRecordsCached(VIEWS_COLLECTION_PATH)) {
        if (!share.workspaceId || share.workspaceId === workspaceId) {
          if (share.recordId) set.add(share.recordId)
        }
      }
      return set
    },
    onCreated: (workspaceId, collection, view, ownerAccountId, initialPolicy) => {
      if (!workspaceId || !account?.store) return
      const recId = viewRecordId(collection, view.id)
      if (!recId) return
      const frame = viewPolicyAls.getStore()
      const ownerId = ownerAccountId || (frame && frame.workspaceId === workspaceId ? frame.workspaceOwner : account.store.workspaceOwnerId?.(workspaceId)) || ''
      if (!ownerId) return
      const policy = {
        accessMode: initialPolicy?.accessMode ?? ('private' as const),
        memberDefaultRole: initialPolicy?.memberDefaultRole ?? ('viewer' as const),
      }
      if (frame && frame.workspaceId === workspaceId) {
        if (!frame.shareScopes.has(recId)) {
          frame.shareScopes.set(recId, policy.accessMode === 'members' ? 'workspace' : 'personal')
        }
        if (frame.accountId && !frame.decisions.has(`resource:read\0${recId}`)) {
          const isOwner = ownerId === frame.accountId
          if (isOwner || frame.isWorkspaceAdmin) {
            const topRole = isOwner ? ('owner' as const) : ('manager' as const)
            frame.decisions.set(`resource:read\0${recId}`, { allowed: true, effectiveRole: topRole })
            frame.decisions.set(`resource:update\0${recId}`, { allowed: true, effectiveRole: topRole })
            frame.decisions.set(`resource:manage-permissions\0${recId}`, { allowed: true, effectiveRole: topRole })
            frame.decisions.set(`resource:delete\0${recId}`, { allowed: true, effectiveRole: topRole })
          } else if (policy.accessMode === 'members' && frame.isInternalMember) {
            const defRole = policy.memberDefaultRole === 'editor' ? ('editor' as const) : ('viewer' as const)
            frame.decisions.set(`resource:read\0${recId}`, { allowed: true, effectiveRole: defRole })
            frame.decisions.set(
              `resource:update\0${recId}`,
              defRole === 'editor' ? { allowed: true, effectiveRole: 'editor' } : { allowed: false },
            )
            frame.decisions.set(`resource:manage-permissions\0${recId}`, { allowed: false })
            frame.decisions.set(`resource:delete\0${recId}`, { allowed: false })
          } else {
            frame.decisions.set(`resource:read\0${recId}`, { allowed: false })
            frame.decisions.set(`resource:update\0${recId}`, { allowed: false })
            frame.decisions.set(`resource:manage-permissions\0${recId}`, { allowed: false })
            frame.decisions.set(`resource:delete\0${recId}`, { allowed: false })
          }
        }
        if (account.store.attachAsAsync) {
          frame.pendingEffects.push(account.store.attachAsAsync(workspaceId, VIEWS_COLLECTION_PATH, recId, ownerId, policy))
          return
        }
      }
      account.store.attachAs?.(workspaceId, VIEWS_COLLECTION_PATH, recId, ownerId, policy)
    },
    onRemoved: (workspaceId, collection, viewId) => {
      const recId = viewRecordId(collection, viewId)
      if (!recId) return
      const frame = viewPolicyAls.getStore()
      if (frame && frame.workspaceId === workspaceId) {
        if (workspaceId && account?.store?.detachRecordAsync) {
          frame.pendingEffects.push(account.store.detachRecordAsync(workspaceId, VIEWS_COLLECTION_PATH, recId))
        }
        frame.pendingEffects.push(db.shares.revokeRecordAsync(VIEWS_COLLECTION_PATH, recId, workspaceId || undefined))
        return
      }
      if (workspaceId) {
        account?.store?.detachRecord?.(workspaceId, VIEWS_COLLECTION_PATH, recId)
      }
      void db.shares.revokeRecordAsync(VIEWS_COLLECTION_PATH, recId)
    },
  })
  const activeDataLocation = (): 'device' | 'cloud' => {
    if (getRuntimePolicy().hostMode === 'cloud' || account?.store?.sql?.dialect === 'postgres') return 'cloud'
    const workspaceId = account?.store?.activeWorkspaceId?.()
    return workspaceId && account?.workspaceLocation?.(workspaceId) === 'cloud' ? 'cloud' : 'device'
  }
  db.viewCatalog = savedViews
  account?.authorization?.setMemberViewLockChecker((workspaceId, viewId) =>
    savedViews.isLockedMemberView(workspaceId, viewId),
  )
  account?.authorization?.setMemberViewLockCheckerAsync(async (workspaceId, viewId) => {
    await savedViews.ensureWorkspaceHydratedAsync(workspaceId)
    return savedViews.isLockedMemberView(workspaceId, viewId)
  })
  account?.authorization?.setMemberViewMatcher((workspaceId, viewId, accountId) => {
    if (!account.store) return false
    const view = savedViews.getMemberView(workspaceId, viewId)
    if (!view || !view.locked) return false
    const member = account.store.memberById?.(workspaceId, accountId)
    if (!member) return false
    const memberSpec = db.collection(WORKSPACE_MEMBERS_COLLECTION_PATH)
    const baseRow: DbRecord = {
      id: member.id,
      title: member.name || member.email,
      name: member.name,
      email: member.email,
      role: member.role,
      membershipKind: member.member_kind,
      joinedAt: member.created_at,
    }
    const taggedRow = memberSpec ? db.applyTagOverlay(memberSpec, baseRow) : baseRow
    const filter: Record<string, unknown> = { ...(view.filters ?? {}) }
    if (view.filterTree) filter.$tree = view.filterTree
    return matchListFilterRecord(taggedRow, filter, memberSpec?.schema as never, db.tags.list())
  })
  account?.authorization?.setMemberViewMatcherAsync(async (workspaceId, viewId, accountId) => {
    if (!account.store) return false
    await savedViews.ensureWorkspaceHydratedAsync(workspaceId)
    const view = savedViews.getMemberView(workspaceId, viewId)
    if (!view || !view.locked) return false
    const member = account.store.memberByIdAsync
      ? await account.store.memberByIdAsync(workspaceId, accountId)
      : account.store.memberById?.(workspaceId, accountId)
    if (!member) return false
    const memberSpec = db.collection(WORKSPACE_MEMBERS_COLLECTION_PATH)
    const baseRow: DbRecord = {
      id: member.id,
      title: member.name || member.email,
      name: member.name,
      email: member.email,
      role: member.role,
      membershipKind: member.member_kind,
      joinedAt: member.created_at,
    }
    const allTags = await db.tags.listAsync()
    const taggedRow = memberSpec
      ? await db.tags.withPrefetchedOverlaysAsync(
          [{ collection: WORKSPACE_MEMBERS_COLLECTION_PATH, recordId: member.id }],
          { tags: true },
          () => db.applyTagOverlay(memberSpec, baseRow, allTags),
        )
      : baseRow
    const filter: Record<string, unknown> = { ...(view.filters ?? {}) }
    if (view.filterTree) filter.$tree = view.filterTree
    return matchListFilterRecord(taggedRow, filter, memberSpec?.schema as never, allTags)
  })
  const shares = db.shares
  if (sqlDriver) {
    shares.setSqlDriver(sqlDriver)
  } else {
    shares.open(process.env.VITEST ? ':memory:' : biuSqlitePath())
  }
  const tags = db.tags
  db.register(dataCollection(() => db.collectionsList()))
  db.register(viewsCollection(savedViews, () => db.collectionsList().map((item) => db.publishCollection(item)), () => currentAccountId()))
  db.register(tagsCollection(tags, () => db.collectionsList().map((item) => ({
    id: item.id,
    path: item.path,
    label: item.label ?? item.id,
  }))))
  const sqlitePath = biuSqlitePath()
  const gcHooks = () => {
    const sql = getSqlDriverPort(ctx)
    return {
      db: sql?.dialect === 'postgres' ? (undefined as unknown as ReturnType<TagStore['ensure']>) : db.tags.ensure(),
      sql: sql ?? db.tags.ensureDriver(),
      assetsDir: db.assets.root(),
      sqlitePath,
      blob: getBlobPort(ctx) ?? db.assets.blobStore(),
    }
  }
  const runAssetGcSafely = () => {
    const obs = getObservabilityPort(ctx)
    const run = () => runWorkspaceAssetGc(gcHooks())
    const promise = obs?.runWithObsContext ? obs.runWithObsContext('asset-gc', run) : run()
    void promise.catch((err) => {
      ctx.logger?.('database')?.warn(`asset gc failed: ${String(err)}`)
    })
  }
  db.register(trashCollection(db, gcHooks))
  db.recycleAssets = () => {
    if (process.env.VITEST) return
    runAssetGcSafely()
  }
  ctx.effect(() => {
    if (!process.env.VITEST) runAssetGcSafely()
    const tick = setInterval(() => {
      if (process.env.VITEST) return
      runAssetGcSafely()
    }, ASSET_GC_INTERVAL_MS)
    tick.unref()
    return () => clearInterval(tick)
  }, 'core-file-system.asset-gc')
  const contentTurns = new ContentTurnService(ctx).open(
    process.env.VITEST ? ':memory:' : biuSqlitePath(),
  )
  registerDatabaseTools(ctx, db)

  ctx.inject(['http'], (httpCtx) => {
    httpCtx.http.route('GET', '/api/content-turns/file', async (route) => {
      const session = String(route.query.get('session') ?? '').trim()
      const turn = Number(route.query.get('turn'))
      const path = String(route.query.get('path') ?? '').trim()
      if (getRuntimePolicy().authzMode === 'rbac') {
        const accountId = currentAccountId().trim()
        const accStore = getAccountPort(httpCtx)?.store as
          | (NonNullable<ReturnType<typeof getAccountPort>>['store'] & {
              canReadRecordAsync?: (collection: string, recordId: string) => Promise<boolean>
            })
          | undefined
        const canReadSession = Boolean(
          accountId &&
            session &&
            (accStore?.canReadRecordAsync
              ? await accStore.canReadRecordAsync('/agents', session)
              : accStore?.canReadRecord?.('/agents', session)),
        )
        if (!canReadSession) {
          route.send(403, { error: '无权访问该会话的内容变更快照' })
          return
        }
        if (path.startsWith('/')) {
          try {
            await db.requirePath(path, 'resource:read')
          } catch {
            route.send(403, { error: '无权访问目标文档的内容变更快照' })
            return
          }
        }
      }
      const file = await contentTurns.snapshotAsync(session, turn, path)
      if (!file) {
        route.send(404, { error: 'missing' })
        return
      }
      route.send(200, { before: file.before, after: file.after })
    })

    registerDatabaseHttpRoutes(httpCtx, db, { savedViews, shares, tags, assets, activeDataLocation })
  })
}
