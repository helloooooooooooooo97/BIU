import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import type { Action as PermissionAction, AuthorizationService } from '@biu/host-account/authorization'
import type { AccountService } from '@biu/host-account'
import { BoundedMap } from '@biu/web-client/cache'
import type { Context } from 'cordis'
import {
  normalizeSchemaValue,
  type CollectionActionInfo,
  type CollectionInfo,
  type CollectionListQuery,
  type CollectionSchema,
  type CollectionSchemaPack,
  type CollectionSpec,
  type DbRecord,
  type ListPage,
} from '@biu/type-file-system'
import {
  CHANNELS_COLLECTION_PATH,
  COMMENTS_COLLECTION_PATH,
  DATA_COLLECTION_PATH,
  EDITOR_BLOCKS_COLLECTION_PATH,
  MCP_COLLECTION_PATH,
  NOTICES_COLLECTION_PATH,
  PAGES_COLLECTION_PATH,
  PLUGINS_COLLECTION_PATH,
  SKILLS_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
  TRASH_COLLECTION_PATH,
  VIEWS_COLLECTION_PATH,
  WORKSPACE_MEMBERS_COLLECTION_PATH,
  normalizeCollectionPath,
} from '../paths.ts'
import { normalizeSorts, parseTagFlatColumnKey } from '../query-logic.ts'
import { parseGroupByKey, strategyForField } from '../shared/group-strategies.ts'
import type { SharedViewDef } from '../share-view-match.ts'
import {
  actorCacheKey,
  type DatabaseAccessPolicy,
  isBuiltinPluginRow,
  isRecordInWorkspace,
  resolveScopeTarget,
  shouldBypassActorReadCache,
} from './access-policy.ts'
import { applyRecordPersonOverlay, createWarmedActorHostAsync, type ActorOverlayHost } from './actor-overlay.ts'
import { queryRecordBacklinks, type RecordBacklinksResult } from './backlinks.ts'
import { isDataOverviewSource, overviewRecord } from './data-collection.ts'
import type { SavedViewsStore } from './saved-views.ts'
import type { SharesStore } from './shares-store.ts'
import { asIds } from './schema-coerce.ts'
import { parseStampRecordId, stampRecordId } from './tags-collection.ts'
import type { TagStore } from './tags-store.ts'
import {
  STAMP_FIELD_BLOCKLIST,
  clampPage,
  collectionCaps,
  listDecorateNeed,
  listNeedsMatchOverlay,
  listedColumnKeys,
  matchListFilter,
  matchQuery,
  partitionCollectionRowsByTrashAsync,
  pickListedFields,
  schemaFor,
  schemaWithTagPack,
  selectTreeRootRows,
  shareInflight,
  sortRecords,
  specListQuery,
  splitPath,
  withoutContent,
  type ListDecorateNeed,
  type VisibleSortedPack,
} from './db-query-helpers.ts'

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
  collabStore: () => AccountService['store'] | undefined
  authorization: () => AuthorizationService | undefined
  deviceWorkspace: () => boolean
  overviewRowActions: () => CollectionActionInfo[]
  schemaForCurrent: (spec: CollectionSpec, schema?: CollectionSchema) => CollectionSchema
  schemaForCurrentAsync?: (spec: CollectionSpec, schema?: CollectionSchema) => Promise<CollectionSchema>
  visibleRecords: <T extends { id?: unknown; pageId?: unknown; collection?: unknown; sessionId?: unknown; sourceId?: unknown; tablePath?: unknown }>(
    collection: string,
    rows: T[],
    action?: PermissionAction,
  ) => T[]
  visibleRecordsAsync?: <T extends { id?: unknown; pageId?: unknown; collection?: unknown; sessionId?: unknown; sourceId?: unknown; tablePath?: unknown }>(
    collection: string,
    rows: T[],
    action?: PermissionAction,
  ) => Promise<T[]>
  assertLiveRecord: (spec: CollectionSpec, id: string, action?: PermissionAction, record?: { id?: unknown }) => void
  assertLiveRecordAsync?: (spec: CollectionSpec, id: string, action?: PermissionAction, record?: { id?: unknown }) => Promise<void>
  decorateRecord: (
    spec: CollectionSpec,
    row: DbRecord,
    need?: ListDecorateNeed | null,
    packs?: ReturnType<TagStore['list']>,
    actorHost?: ActorOverlayHost,
  ) => DbRecord
  decorateRecordAsync?: (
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

type PreviewStatusHost = {
  collection: (pathOrId: string) => CollectionSpec | undefined
  tags: Pick<TagStore, 'isDeleted'> & Partial<Pick<TagStore, 'isDeletedAsync' | 'hasSqlDriver'>>
  access: Pick<DatabaseAccessPolicy, 'workspaceMembership'> &
    Partial<Pick<DatabaseAccessPolicy, 'isRecordInWorkspaceAsync'>>
  authorization: () => AuthorizationService | undefined
}

async function computePreviewStatus(
  host: PreviewStatusHost,
  path: string,
): Promise<{
  status: 'accessible' | 'forbidden' | 'deleted'
  canRequest?: boolean
  sourcePageStatus?: 'accessible' | 'forbidden' | 'deleted'
}> {
  const parts = splitPath(path)
  if (parts.length !== 2) return { status: 'deleted' }
  const collection = `/${parts[0]}`
  const recordId = parts[1]!
  if (collection !== PAGES_COLLECTION_PATH && collection !== EDITOR_BLOCKS_COLLECTION_PATH) {
    return { status: 'deleted' }
  }
  const authorization = host.authorization()
  const actor = authorization
    ? typeof authorization.currentActorAsync === 'function'
      ? await authorization.currentActorAsync()
      : authorization.currentActor()
    : null
  if (authorization && !actor) {
    throw new Error('permission denied: UNAUTHENTICATED')
  }
  const membership =
    typeof host.access.isRecordInWorkspaceAsync === 'function' ? null : host.access.workspaceMembership()

  const checkRecord = async (
    col: string,
    id: string,
  ): Promise<'accessible' | 'forbidden' | 'deleted'> => {
    const spec = host.collection(col)
    if (!spec) return 'deleted'
    const rec = await spec.get(id)
    const deleted =
      typeof host.tags.isDeletedAsync === 'function'
        ? await host.tags.isDeletedAsync(col, id)
        : host.tags.isDeleted(col, id)
    if (!rec || deleted) return 'deleted'
    if (typeof host.access.isRecordInWorkspaceAsync === 'function') {
      if (!(await host.access.isRecordInWorkspaceAsync(col, id))) return 'deleted'
    } else if (membership && !isRecordInWorkspace(membership, col, id)) {
      return 'deleted'
    }
    if (authorization && actor) {
      const resource = {
        type: 'record' as const,
        workspaceId: actor.workspaceId,
        collection: col,
        recordId: id,
        record: rec as Record<string, unknown>,
      }
      const decision =
        typeof authorization.authorizeAsync === 'function'
          ? await authorization.authorizeAsync(actor, 'resource:read', resource)
          : authorization.authorize(actor, 'resource:read', resource)
      if (!decision.allowed) return 'forbidden'
    }
    return 'accessible'
  }

  if (collection === PAGES_COLLECTION_PATH) {
    const status = await checkRecord(PAGES_COLLECTION_PATH, recordId)
    return { status, ...(status === 'forbidden' ? { canRequest: true } : {}) }
  }

  const parent = resolveScopeTarget(EDITOR_BLOCKS_COLLECTION_PATH, recordId)
  if (parent.collection === EDITOR_BLOCKS_COLLECTION_PATH || !parent.id) {
    return { status: 'deleted', sourcePageStatus: 'deleted' }
  }
  const parentStatus = await checkRecord(parent.collection, parent.id)
  if (parentStatus === 'deleted') {
    return { status: 'deleted', sourcePageStatus: 'deleted' }
  }
  if (parentStatus === 'forbidden') {
    return {
      status: 'forbidden',
      canRequest: parent.collection === PAGES_COLLECTION_PATH,
      sourcePageStatus: 'forbidden',
    }
  }

  const blockSpec = host.collection(EDITOR_BLOCKS_COLLECTION_PATH)
  const block = blockSpec ? await blockSpec.get(recordId) : null
  const hasPayload = Boolean(
    block &&
      (String(block.blockKind ?? block.kind ?? '').trim() ||
        String(block.plugin ?? '').trim() ||
        (block.data != null &&
          (typeof block.data === 'string'
            ? block.data.trim().length > 0
            : Object.keys(block.data as Record<string, unknown>).length > 0))),
  )
  return {
    status: hasPayload ? 'accessible' : 'deleted',
    sourcePageStatus: 'accessible',
  }
}

const VISIBLE_CACHE_CAPACITY = 4096
const VISIBLE_CACHE_MAX_TOTAL_ROWS = 200_000

export class DatabaseQueryEngine {
  private inflightMatches = new Map<string, Promise<DbRecord[]>>()
  private inflightScans = new Map<string, Promise<DbRecord[]>>()
  private inflightVisible = new Map<string, Promise<VisibleSortedPack>>()
  private inflightOverview = new Map<string, Promise<Awaited<ReturnType<DatabaseQueryEngine['listDataOverviewNow']>>>>()
  private visibleCache = new BoundedMap<string, VisibleSortedPack>(VISIBLE_CACHE_CAPACITY)
  private visibleCacheTotalRows = 0
  private visibleCacheHits = 0
  private visibleCacheMisses = 0
  private visibleGen = 0
  private visibleGlobalGen = 0
  private visibleGenByWorkspace = new BoundedMap<string, number>(4096)

  constructor(private readonly host: DatabaseQueryHost) {}

  cacheGeneration() {
    return this.visibleGen
  }

  getVisibleCacheStats(): { size: number; maxSize: number; hits: number; misses: number; totalRows: number } {
    return {
      size: this.visibleCache.size,
      maxSize: this.visibleCache.maxSize,
      hits: this.visibleCacheHits,
      misses: this.visibleCacheMisses,
      totalRows: this.visibleCacheTotalRows,
    }
  }

  private putVisibleCache(key: string, pack: VisibleSortedPack): void {
    const entryRows = pack.rows.length
    if (entryRows > VISIBLE_CACHE_MAX_TOTAL_ROWS / 2) return
    const prev = this.visibleCache.get(key)
    if (prev) {
      this.visibleCacheTotalRows = Math.max(0, this.visibleCacheTotalRows - prev.rows.length)
      this.visibleCache.delete(key)
    }
    while (this.visibleCache.size > 0 && this.visibleCacheTotalRows + entryRows > VISIBLE_CACHE_MAX_TOTAL_ROWS) {
      const first = this.visibleCache.entries().next()
      if (first.done) break
      const [oldestKey, oldest] = first.value
      this.visibleCache.delete(oldestKey)
      this.visibleCacheTotalRows = Math.max(0, this.visibleCacheTotalRows - oldest.rows.length)
    }
    if (this.visibleCache.size >= this.visibleCache.maxSize) {
      const first = this.visibleCache.entries().next()
      if (!first.done) {
        const [oldestKey, oldest] = first.value
        this.visibleCache.delete(oldestKey)
        this.visibleCacheTotalRows = Math.max(0, this.visibleCacheTotalRows - oldest.rows.length)
      }
    }
    this.visibleCache.set(key, pack)
    this.visibleCacheTotalRows += entryRows
  }

  private workspaceGen(workspaceId: string) {
    return workspaceId ? (this.visibleGenByWorkspace.get(workspaceId) ?? 0) : 0
  }

  private bumpWorkspaceGen(workspaceId: string) {
    if (!workspaceId) {
      this.visibleGlobalGen += 1
      return
    }
    this.visibleGenByWorkspace.set(workspaceId, (this.visibleGenByWorkspace.get(workspaceId) ?? 0) + 1)
  }

  clearVisibleCaches(targetPath?: string, workspaceId?: string) {
    this.visibleGen += 1
    const clean = String(targetPath ?? '').trim()
    const collection = clean ? normalizeCollectionPath(clean) : ''
    const rawWs = String(workspaceId ?? '').trim()
    // Public/builtin plugins can affect multiple workspaces; all other mutations stay scoped to workspaceId.
    const effectiveWs = rawWs && collection !== PLUGINS_COLLECTION_PATH ? rawWs : ''
    this.bumpWorkspaceGen(effectiveWs)
    const scopedCol = collection && collection !== TAGS_COLLECTION_PATH ? collection : undefined
    this.host.access.clearCaches(effectiveWs || undefined, scopedCol)

    if (!clean && !effectiveWs) {
      this.inflightMatches.clear()
      this.inflightScans.clear()
      this.inflightVisible.clear()
      this.inflightOverview.clear()
      this.visibleCache.clear()
      this.visibleCacheTotalRows = 0
      return
    }

    const clearAllCollections = !collection || collection === TAGS_COLLECTION_PATH
    const matchVisibleKey = (key: string) => {
      const firstTab = key.indexOf('\t')
      const secondTab = firstTab >= 0 ? key.indexOf('\t', firstTab + 1) : -1
      const keyCol = firstTab >= 0 ? key.slice(0, firstTab) : key
      const keyWs = firstTab >= 0 && secondTab >= 0 ? key.slice(firstTab + 1, secondTab) : ''
      if (effectiveWs && keyWs && keyWs !== effectiveWs) return false
      if (clearAllCollections) return true
      return keyCol === collection || keyCol === DATA_COLLECTION_PATH || keyCol === TAGS_COLLECTION_PATH
    }

    for (const key of [...this.inflightMatches.keys()]) {
      if (matchVisibleKey(key)) this.inflightMatches.delete(key)
    }
    for (const key of [...this.inflightScans.keys()]) {
      if (matchVisibleKey(key)) this.inflightScans.delete(key)
    }
    for (const key of [...this.inflightVisible.keys()]) {
      if (matchVisibleKey(key)) this.inflightVisible.delete(key)
    }
    for (const key of [...this.inflightOverview.keys()]) {
      if (matchVisibleKey(key)) this.inflightOverview.delete(key)
    }
    for (const key of [...this.visibleCache.keys()]) {
      if (matchVisibleKey(key)) {
        const evicted = this.visibleCache.get(key)
        this.visibleCache.delete(key)
        if (evicted) {
          this.visibleCacheTotalRows = Math.max(0, this.visibleCacheTotalRows - evicted.rows.length)
        }
      }
    }
  }

  private useAsyncAuthz(): boolean {
    return this.host.tags.hasSqlDriver() || this.host.collabStore()?.sql?.dialect === 'postgres'
  }

  async loadCollectionRows(spec: CollectionSpec, query: CollectionListQuery) {
    const rows = await spec.list(query)
    const idSet = query.ids?.length ? new Set(query.ids) : null
    const listed = idSet ? rows.filter((row) => idSet.has(row.id)) : rows
    const deleted = await this.host.tags.deletedIdsAsync(spec.path)
    const { live, trash } = await partitionCollectionRowsByTrashAsync(
      spec.path,
      listed,
      deleted,
      this.host.collabStore(),
    )
    return query.trash ? trash : live
  }

  private overlayPairsFor(spec: CollectionSpec, rows: DbRecord[]): Array<{ collection: string; recordId: string }> {
    const pairs: Array<{ collection: string; recordId: string }> = []
    const isTags = spec.path === TAGS_COLLECTION_PATH
    for (const row of rows) {
      const id = String(row.id ?? '')
      if (!id) continue
      const stamp = isTags ? parseStampRecordId(id) : null
      if (stamp) {
        pairs.push({ collection: stamp.collection, recordId: stamp.recordId })
      }
      pairs.push({ collection: spec.path, recordId: id })
    }
    return pairs
  }

  private async decorateSliceAsync(spec: CollectionSpec, rows: DbRecord[], wanted?: string[] | null) {
    if (!rows.length) return []
    const need = listDecorateNeed(wanted)
    const schema = schemaFor(spec)
    const wantTag = Boolean(schema.fields.tag) && (!need || need.tag || need.shareScope)
    const wantMeta = !need || need.meta || need.people
    // decorateRecord only reads record_banners when the caller explicitly asked for the `banner` column;
    // in that case batch-prefetch the whole slice in one IN query instead of one point query per row.
    const wantBanner = Boolean(need?.banner)
    const packs = !need || need.tag || need.shareScope ? await this.host.tags.listAsync() : undefined
    if (this.host.shares?.hasSqlDriver()) {
      await this.host.shares.listRecordsAsync(spec.path)
    }
    if (!need || need.shareScope || need.shareRole) {
      await this.host.access.warmCollectionOverlayAsync(spec.path)
    }
    const cachedActorHost = !need || need.people ? await createWarmedActorHostAsync(this.host.actorHost(), spec, rows) : undefined
    const auth = !need || need.shareRole ? this.host.authorization() : undefined
    const actor = auth
      ? typeof auth.currentActorAsync === 'function'
        ? await auth.currentActorAsync()
        : auth.currentActor()
      : null
    if (auth && actor) {
      if (this.useAsyncAuthz() && typeof auth.preloadCollectionAsync === 'function') {
        await auth.preloadCollectionAsync(actor.workspaceId, spec.path, actor.accountId)
      } else {
        auth.preloadCollection(actor.workspaceId, spec.path, actor.accountId)
      }
    }
    try {
      const runMapAsync = async () => {
        if (this.host.decorateRecordAsync) {
          return Promise.all(
            rows.map((row) => this.host.decorateRecordAsync!(spec, row, need, packs, cachedActorHost)),
          )
        }
        return this.host.access.withReadScope(() =>
          rows.map((row) => this.host.decorateRecord(spec, row, need, packs, cachedActorHost)),
        )
      }
      if (wantTag || wantMeta || wantBanner) {
        const pairs = this.overlayPairsFor(spec, rows)
        if (!wantBanner) {
          return await this.host.tags.withPrefetchedOverlaysAsync(pairs, { tags: wantTag, meta: wantMeta }, runMapAsync)
        }
        // Banners are always keyed by (spec.path, row.id) — see withBanner — so prefetch only those pairs.
        const bannerPairs = rows
          .map((row) => ({ collection: spec.path, recordId: String(row.id ?? '') }))
          .filter((pair) => pair.recordId)
        return await this.host.tags.withPrefetchedOverlaysAsync(bannerPairs, { banners: true }, () =>
          wantTag || wantMeta
            ? this.host.tags.withPrefetchedOverlaysAsync(pairs, { tags: wantTag, meta: wantMeta }, runMapAsync)
            : runMapAsync(),
        )
      }
      return await runMapAsync()
    } finally {
      if (auth && actor) {
        auth.releaseCollection(actor.workspaceId, spec.path, actor.accountId)
      }
    }
  }

  async matchCollectionRows(
    spec: CollectionSpec,
    query: CollectionListQuery,
    filter: Record<string, unknown> | undefined,
    q: string,
    overlay = true,
  ) {
    const auth = this.host.authorization()
    const actor = auth
      ? this.useAsyncAuthz() && typeof auth.currentActorAsync === 'function'
        ? await auth.currentActorAsync()
        : auth.currentActor()
      : null
    const workspaceId = resolveScopedWorkspaceId(this.host.ctx) || String(actor?.workspaceId ?? '').trim()
    const actorSuffix =
      spec.path === SKILLS_COLLECTION_PATH ||
      spec.path === MCP_COLLECTION_PATH ||
      spec.path === WORKSPACE_MEMBERS_COLLECTION_PATH ||
      spec.path === CHANNELS_COLLECTION_PATH ||
      spec.path === PLUGINS_COLLECTION_PATH
        ? `\t${actor ? actorCacheKey(actor) : currentAccountId()}`
        : ''
    const key = `${spec.path}\t${workspaceId}\t${query.trash ? 1 : 0}\t${q}\t${overlay ? 1 : 0}\t${JSON.stringify(query.filter ?? {})}\t${(query.ids ?? []).join(',')}${actorSuffix}`
    return shareInflight(this.inflightMatches, key, () => this.matchCollectionRowsNow(spec, query, filter, q, overlay))
  }

  private async scanCollectionRows(spec: CollectionSpec, query: CollectionListQuery, overlay: boolean) {
    const load = specListQuery(query)
    const auth = this.host.authorization()
    const actor = auth
      ? this.useAsyncAuthz() && typeof auth.currentActorAsync === 'function'
        ? await auth.currentActorAsync()
        : auth.currentActor()
      : null
    const workspaceId = resolveScopedWorkspaceId(this.host.ctx) || String(actor?.workspaceId ?? '').trim()
    const actorSuffix =
      spec.path === SKILLS_COLLECTION_PATH ||
      spec.path === MCP_COLLECTION_PATH ||
      spec.path === WORKSPACE_MEMBERS_COLLECTION_PATH ||
      spec.path === CHANNELS_COLLECTION_PATH ||
      spec.path === PLUGINS_COLLECTION_PATH
        ? `\t${actor ? actorCacheKey(actor) : currentAccountId()}`
        : ''
    const key = `${spec.path}\t${workspaceId}\t${load.trash ? 1 : 0}\t${load.q ?? ''}\t${overlay ? 1 : 0}\t${JSON.stringify(load.filter ?? {})}\t${(load.ids ?? []).join(',')}${actorSuffix}`
    return shareInflight(this.inflightScans, key, () => this.scanCollectionRowsNow(spec, load, overlay))
  }

  private listRemapsRecords(path: string) {
    return (
      path === TRASH_COLLECTION_PATH ||
      path === TAGS_COLLECTION_PATH ||
      path === EDITOR_BLOCKS_COLLECTION_PATH ||
      path === COMMENTS_COLLECTION_PATH
    )
  }

  private async preloadRelatedCollectionsAsync(
    specPath: string,
    rows: DbRecord[],
    auth: AuthorizationService,
    actor: { workspaceId?: string; accountId?: string },
  ) {
    const extraScans: string[] = []
    const workspaceId = String(actor.workspaceId ?? '')
    const accountId = String(actor.accountId ?? '')
    if (!workspaceId || !this.listRemapsRecords(specPath)) return extraScans
    const seen = new Set([specPath])
    let hasTagDefinitions = false
    for (const row of rows) {
      const rawId = String(row.id ?? '')
      const target = resolveScopeTarget(specPath, rawId, row)
      if (specPath === TAGS_COLLECTION_PATH && target.collection === TAGS_COLLECTION_PATH) {
        hasTagDefinitions = true
        continue
      }
      if (!target.collection || seen.has(target.collection)) continue
      seen.add(target.collection)
      extraScans.push(target.collection)
      if (typeof auth.preloadCollectionAsync === 'function') {
        await auth.preloadCollectionAsync(workspaceId, target.collection, accountId)
      } else {
        auth.preloadCollection(workspaceId, target.collection, accountId)
      }
    }
    if (hasTagDefinitions && typeof this.host.tags.stampedCollectionsAsync === 'function') {
      for (const col of await this.host.tags.stampedCollectionsAsync()) {
        if (!col || seen.has(col)) continue
        seen.add(col)
        extraScans.push(col)
        if (typeof auth.preloadCollectionAsync === 'function') {
          await auth.preloadCollectionAsync(workspaceId, col, accountId)
        } else {
          auth.preloadCollection(workspaceId, col, accountId)
        }
      }
    }
    return extraScans
  }

  /** 并发的分组页共用一次授权和排序。组筛选、$scope 在内存里切。 */
  private async visibleSortedCollectionRows(
    spec: CollectionSpec,
    query: CollectionListQuery,
    sortField: string,
    sortDir: 'asc' | 'desc',
    sorts: Array<{ field: string; dir: 'asc' | 'desc' }> | undefined,
    overlay: boolean,
  ) {
    const load = specListQuery(query)
    // /views、/channels、/notices 均在各自实时存储内变动，不走 visibleCache 避免脏读
    if (
      spec.path === VIEWS_COLLECTION_PATH ||
      spec.path === CHANNELS_COLLECTION_PATH ||
      spec.path === NOTICES_COLLECTION_PATH
    ) {
      return this.visibleSortedCollectionRowsNow(spec, query, sortField, sortDir, sorts, overlay)
    }
    const auth = this.host.authorization()
    const actor = auth
      ? this.useAsyncAuthz() && typeof auth.currentActorAsync === 'function'
        ? await auth.currentActorAsync()
        : auth.currentActor()
      : null
    const actorWorkspaceId = actor
      ? String(actor.workspaceId ?? '').trim()
      : resolveScopedWorkspaceId(this.host.ctx)
    const actorKey = actor ? actorCacheKey(actor) : `anon:${currentAccountId()}`
    const bypassCache = shouldBypassActorReadCache(actor)
    const rules = normalizeSorts(sorts, sortField, sortDir)
    const key = `${spec.path}\t${actorWorkspaceId}\t${actorKey}\t${load.trash ? 1 : 0}\t${load.q ?? ''}\t${overlay ? 1 : 0}\t${JSON.stringify(load.filter ?? {})}\t${(load.ids ?? []).join(',')}\t${JSON.stringify(rules)}`
    if (!bypassCache) {
      const cached = this.visibleCache.get(key)
      if (cached) {
        this.visibleCacheHits += 1
        return cached
      }
      this.visibleCacheMisses += 1
    }
    return shareInflight(this.inflightVisible, key, async () => {
      const globalGen = this.visibleGlobalGen
      const wsGen = this.workspaceGen(actorWorkspaceId)
      const pack = await this.visibleSortedCollectionRowsNow(spec, query, sortField, sortDir, sorts, overlay)
      if (!bypassCache && globalGen === this.visibleGlobalGen && wsGen === this.workspaceGen(actorWorkspaceId)) {
        this.putVisibleCache(key, pack)
      }
      return pack
    })
  }

  private async visibleSortedCollectionRowsNow(
    spec: CollectionSpec,
    query: CollectionListQuery,
    sortField: string,
    sortDir: 'asc' | 'desc',
    sorts: Array<{ field: string; dir: 'asc' | 'desc' }> | undefined,
    overlay: boolean,
  ) {
    const tagFilter = spec.path === TAGS_COLLECTION_PATH ? String(query.filter?.tagId ?? '').trim() : ''
    const auth = this.host.authorization()
    const actor = auth
      ? typeof auth.currentActorAsync === 'function'
        ? await auth.currentActorAsync()
        : auth.currentActor()
      : null
    if (auth && actor) {
      if (this.useAsyncAuthz() && typeof auth.preloadCollectionAsync === 'function') {
        await auth.preloadCollectionAsync(actor.workspaceId, spec.path, actor.accountId)
      } else {
        auth.preloadCollection(actor.workspaceId, spec.path, actor.accountId)
      }
    }
    let extraScans: string[] = []
    try {
      const rows = await this.scanCollectionRows(spec, query, Boolean(tagFilter || overlay))
      if (tagFilter) await this.hydrateTagStamps(rows, await this.host.tags.getAsync(tagFilter))
      if (auth && actor) extraScans = await this.preloadRelatedCollectionsAsync(spec.path, rows, auth, actor)
      if (this.host.tags.hasSqlDriver()) {
        await this.host.tags.deletedIdsAsync(spec.path)
        await this.host.tags.ensureListCachedAsync()
      }
      if (this.host.shares?.hasSqlDriver()) {
        await this.host.shares.listRecordsAsync(spec.path)
      }
      const visibleRaw = this.host.visibleRecordsAsync
        ? await this.host.visibleRecordsAsync(spec.path, rows)
        : this.host.visibleRecords(spec.path, rows)
      const visible = sortRecords(visibleRaw, sortField, sortDir, sorts)
      return await this.partitionVisibleRowsAsync(spec.path, visible)
    } finally {
      if (auth && actor) {
        for (const collection of extraScans) {
          auth.releaseCollection(actor.workspaceId, collection, actor.accountId)
        }
        auth.releaseCollection(actor.workspaceId, spec.path, actor.accountId)
      }
    }
  }

  private async partitionVisibleRowsAsync(collection: string, rows: DbRecord[]): Promise<VisibleSortedPack> {
    const authorization = this.host.authorization()
    const actor = authorization
      ? typeof authorization.currentActorAsync === 'function'
        ? await authorization.currentActorAsync()
        : authorization.currentActor()
      : null
    if (!authorization || !actor) {
      return { rows, personal: rows, workspace: rows, shared: rows }
    }
    await this.host.access.warmCollectionOverlayAsync(collection, actor.workspaceId)
    if (this.listRemapsRecords(collection)) {
      const extraCols = new Set<string>()
      for (const row of rows) {
        const target = resolveScopeTarget(collection, String(row.id ?? ''), row)
        if (target.collection && target.collection !== collection) extraCols.add(target.collection)
      }
      if (extraCols.size > 0) {
        await Promise.all(
          [...extraCols].map((col) => this.host.access.warmCollectionOverlayAsync(col, actor.workspaceId)),
        )
      }
    }
    const isExternal = await this.host.access.isCurrentActorExternalAsync()
    return this.host.access.withReadScope(() => {
      const personal: DbRecord[] = []
      const workspace: DbRecord[] = []
      const shared: DbRecord[] = []
      for (const row of rows) {
        const bucket = this.host.access.scopeBucketFor(collection, row, isExternal, actor)
        if (bucket.workspace) workspace.push(row)
        if (bucket.personal) personal.push(row)
        if (bucket.shared) shared.push(row)
      }
      return { rows, personal, workspace, shared }
    })
  }

  private async scanCollectionRowsNow(spec: CollectionSpec, query: CollectionListQuery, overlay: boolean) {
    const rows = await this.loadCollectionRows(spec, query)
    if (!overlay || !rows.length) return rows
    const schema = schemaFor(spec)
    const wantTag = Boolean(schema.fields.tag)
    const packs = wantTag ? await this.host.tags.listAsync() : undefined
    const cachedActorHost = await createWarmedActorHostAsync(this.host.actorHost(), spec, rows)
    const runMap = () =>
      rows.map((row) =>
        this.host.applyMetaOverlay(
          spec,
          applyRecordPersonOverlay(cachedActorHost, spec, this.host.applyTagOverlay(spec, row, packs)),
        ),
      )
    return this.host.tags.withPrefetchedOverlaysAsync(
      this.overlayPairsFor(spec, rows),
      { tags: wantTag, meta: true },
      runMap,
    )
  }

  private async matchCollectionRowsNow(
    spec: CollectionSpec,
    query: CollectionListQuery,
    filter: Record<string, unknown> | undefined,
    q: string,
    overlay = true,
  ) {
    let schema = schemaFor(spec)
    const packs = await this.host.tags.listAsync()
    const tagFilter = spec.path === TAGS_COLLECTION_PATH ? String(filter?.tagId ?? '').trim() : ''
    const tagPack = tagFilter ? await this.host.tags.getAsync(tagFilter) : null
    const auth = this.host.authorization()
    const actor = auth
      ? typeof auth.currentActorAsync === 'function'
        ? await auth.currentActorAsync()
        : auth.currentActor()
      : null
    if (auth && actor) {
      if (this.useAsyncAuthz() && typeof auth.preloadCollectionAsync === 'function') {
        await auth.preloadCollectionAsync(actor.workspaceId, spec.path, actor.accountId)
      } else {
        auth.preloadCollection(actor.workspaceId, spec.path, actor.accountId)
      }
    }
    try {
      const rows = await this.scanCollectionRows(spec, query, Boolean(tagFilter || overlay))
      if (tagFilter) {
        schema = schemaWithTagPack(schema, tagPack)
        await this.hydrateTagStamps(rows, tagPack)
      }
      return rows.filter((row) => matchListFilter(row, filter, schema, packs) && matchQuery(row, q, packs))
    } finally {
      if (auth && actor) auth.releaseCollection(actor.workspaceId, spec.path, actor.accountId)
    }
  }

  private async hydrateTagStamps(rows: DbRecord[], pack: CollectionSchemaPack | null) {
    if (!pack?.fields.length) return
    const wanted = pack.fields.filter((field) => !field.deleted && !STAMP_FIELD_BLOCKLIST.has(field.key))
    if (!wanted.length) return
    for (const row of rows) {
      // stampRows already reads canonical tag values from the source index.
      // Re-reading every source record here turns each detail refresh into N reads.
      const bag = normalizeSchemaValue(row.tag).values[pack.id] ?? {}
      for (const field of wanted) {
        if (bag[field.key] !== undefined) row[field.key] = bag[field.key]
      }
    }
  }

  private effectiveScopeFilter(filter?: Record<string, unknown>): 'personal' | 'workspace' | 'shared' | '' {
    const raw =
      filter?.$scope === 'workspace' || filter?.$scope === 'personal' || filter?.$scope === 'shared'
        ? filter.$scope
        : ''
    if (raw === 'workspace' && this.host.deviceWorkspace()) return ''
    return raw
  }

  private async listDataOverview(spec: CollectionSpec, filter?: Record<string, unknown>, page?: ListPage) {
    const auth = this.host.authorization()
    const actor = auth
      ? this.useAsyncAuthz() && typeof auth.currentActorAsync === 'function'
        ? await auth.currentActorAsync()
        : auth.currentActor()
      : null
    if (shouldBypassActorReadCache(actor)) return this.listDataOverviewNow(spec, filter, page)
    const workspaceId = actor
      ? String(actor.workspaceId ?? '').trim()
      : resolveScopedWorkspaceId(this.host.ctx)
    const actorKey = actor ? actorCacheKey(actor) : `anon:${currentAccountId()}`
    const pageKey = JSON.stringify({
      l: page?.limit ?? null,
      o: page?.offset ?? null,
      q: page?.q ?? '',
      sf: page?.sortField ?? '',
      sd: page?.sortDir ?? '',
      s: page?.sorts ?? null,
      c: page?.columns ?? null,
    })
    // Key layout `${collection}\t${workspaceId}\t...` so clearVisibleCaches() drops in-flight overviews on any write.
    const key = `${DATA_COLLECTION_PATH}\t${workspaceId}\t${actorKey}\t${this.host.deviceWorkspace() ? 1 : 0}\t${JSON.stringify(filter ?? {})}\t${pageKey}`
    const shared = await shareInflight(this.inflightOverview, key, () => this.listDataOverviewNow(spec, filter, page))
    // Concurrent callers share one execution; hand each its own top-level envelope + items array.
    return { ...shared, items: shared.items.slice() }
  }

  private async listDataOverviewNow(spec: CollectionSpec, filter?: Record<string, unknown>, page?: ListPage) {
    const schema = { ...schemaFor(spec), actions: this.host.overviewRowActions() }
    const { limit, offset } = clampPage(page?.limit, page?.offset)
    const q = page?.q ?? ''
    const sortField = page?.sortField?.trim() || 'title'
    const sortDir = page?.sortDir === 'desc' ? 'desc' : 'asc'
    const scopeFilter = this.effectiveScopeFilter(filter)
    const columnKeys = listedColumnKeys(page?.columns, schema.labelField ?? 'title', schema)
    const liveFilter = filter ? { ...filter } : undefined
    if (liveFilter) {
      delete liveFilter.deleted
      delete liveFilter.trash
      delete liveFilter.$scope
      delete liveFilter.$treeRoot
    }
    const tableFilter = normalizeCollectionPath(String(liveFilter?.tablePath ?? ''))
    const tableNameFilter = String(liveFilter?.table ?? '').trim()
    if (liveFilter) {
      delete liveFilter.tablePath
      delete liveFilter.table
      if (liveFilter.$tree && typeof liveFilter.$tree === 'object') {
        const hasRules = (node: unknown): boolean => {
          if (!node || typeof node !== 'object' || Array.isArray(node)) return false
          const rec = node as { field?: unknown; children?: unknown }
          if (typeof rec.field === 'string' && rec.field.trim()) return true
          return Array.isArray(rec.children) && rec.children.some(hasRules)
        }
        if (!hasRules(liveFilter.$tree)) delete liveFilter.$tree
      }
    }
    const overlay = listNeedsMatchOverlay(liveFilter, q, sortField, page?.sorts)
    const decorateFields = new Set(['createdBy', 'updatedBy', 'shareScope', 'shareRole', 'hasExternal', 'actionIds'])
    const treeBlocksOverviewPushdown = (() => {
      if (!liveFilter?.$tree || typeof liveFilter.$tree !== 'object') return false
      const walk = (node: unknown): boolean => {
        if (!node || typeof node !== 'object' || Array.isArray(node)) return false
        const rec = node as { field?: unknown; children?: unknown }
        if (typeof rec.field === 'string') {
          const f = rec.field.trim()
          if (decorateFields.has(f) || f === 'table' || f === 'tablePath' || f === 'title') return true
        }
        return Array.isArray(rec.children) && rec.children.some(walk)
      }
      return walk(liveFilter.$tree)
    })()
    const needsPreDecorate = (() => {
      if (q.trim()) return true
      if (decorateFields.has(sortField)) return true
      for (const rule of page?.sorts ?? []) {
        if (decorateFields.has(rule.field)) return true
      }
      if (!liveFilter) return false
      if (treeBlocksOverviewPushdown) return true
      for (const [key, expected] of Object.entries(liveFilter)) {
        if (key.startsWith('$') || expected == null || expected === '') continue
        if (decorateFields.has(key)) return true
      }
      return false
    })()
    const query: CollectionListQuery = { q: '', trash: false }
    const auth = this.host.authorization()
    const actor = auth
      ? this.useAsyncAuthz() && typeof auth.currentActorAsync === 'function'
        ? await auth.currentActorAsync()
        : auth.currentActor()
      : null
    const overviewTagFilter = typeof liveFilter?.tag === 'string' && liveFilter.tag !== '' ? liveFilter.tag : ''
    const overviewTagId = overviewTagFilter ? ((await this.host.tags.getAsync(overviewTagFilter))?.id ?? overviewTagFilter) : undefined
    const candidateSources = this.host.collectionsList().filter((source) => {
      if (!isDataOverviewSource(source.path)) return false
      if (tableFilter && tableFilter !== '/' && source.path !== tableFilter) return false
      if (tableNameFilter) {
        const title = String(source.view?.title ?? source.label ?? source.id).trim() || source.path
        if (title !== tableNameFilter) return false
      }
      if (overviewTagId && !schemaFor(source).fields.tag) return false
      return true
    })
    const stampedTagCollections =
      overviewTagId &&
      candidateSources.some((source) => Boolean(source.listPage)) &&
      typeof this.host.tags.collectAsync === 'function'
        ? new Set((await this.host.tags.collectAsync(overviewTagId)).items.map((item) => item.collection))
        : null
    const sources = stampedTagCollections
      ? candidateSources.filter((source) => !source.listPage || stampedTagCollections.has(source.path))
      : candidateSources

    const overviewSortPushable =
      !needsPreDecorate &&
      (!page?.sorts || page.sorts.length <= 1) &&
      (sortField === 'title' || sortField === 'updatedAt' || sortField === 'createdAt')
    // No effective row predicate (mirrors matchListFilterRecord's skip rules) and no keyword:
    // every visible row matches, so skip per-row matchListFilter / matchQuery across all sources.
    const noRowFilter =
      !q.trim() &&
      !Object.entries(liveFilter ?? {}).some(([key, expected]) => {
        if (key === '$tree') return Boolean(expected && typeof expected === 'object' && !Array.isArray(expected))
        if (key.startsWith('$') || key === 'shareScope') return false
        return expected != null && expected !== ''
      })
    const rowMatches = noRowFilter
      ? () => true
      : (candidate: DbRecord) => matchListFilter(candidate, liveFilter, schema, packs) && matchQuery(candidate, q, packs)
    // When sorting only by fields overviewRecord derives cheaply (title / createdAt / updatedAt), rank sources
    // on a tiny projection and build full overview records only for the top `offset + limit` rows.
    const liteSortable =
      noRowFilter &&
      overviewSortPushable &&
      normalizeSorts(page?.sorts, sortField, sortDir).every(
        (rule) => rule.field === 'title' || rule.field === 'updatedAt' || rule.field === 'createdAt',
      )
    const pushdownFilter = liveFilter ? { ...liveFilter } : undefined
    if (pushdownFilter && overviewTagFilter) delete pushdownFilter.tag

    const packs = await this.host.tags.listAsync()
    const gathered: DbRecord[] = []
    const rawByOverviewId = new Map<string, { source: CollectionSpec; row: DbRecord }>()
    let pushedTotal = 0
    let usedAnyPushdown = false
    const singleSourceDirect = sources.length === 1 && overviewSortPushable
    const preloadedSources: string[] = []
    const preloadedSet = new Set<string>()
    const ensurePreloaded = async (colPath: string) => {
      if (auth && actor && !preloadedSet.has(colPath)) {
        preloadedSet.add(colPath)
        preloadedSources.push(colPath)
        if (this.useAsyncAuthz() && typeof auth.preloadCollectionAsync === 'function') {
          await auth.preloadCollectionAsync(actor.workspaceId, colPath, actor.accountId)
        } else {
          auth.preloadCollection(actor.workspaceId, colPath, actor.accountId)
        }
      }
    }

    try {
      for (const source of sources) {
        if (overviewSortPushable && source.listPage) {
          let pushdownIds: string[] | undefined
          let canPushdown = !auth || !actor
          if (!canPushdown) {
            if (this.host.shares?.hasSqlDriver()) await this.host.shares.listRecordsAsync(source.path)
            const rbacIds = await this.host.access.resolvePushdownAllowedIdsAsync(source.path, scopeFilter, false)
            if (rbacIds !== null) {
              canPushdown = true
              pushdownIds = rbacIds
            }
          }
          if (canPushdown) {
            if (pushdownIds && pushdownIds.length === 0) {
              usedAnyPushdown = true
              continue
            }
            const sourceSortField = sortField === 'title' ? source.schema?.labelField?.trim() || 'title' : sortField
            const sourceSorts = page?.sorts?.map((rule) =>
              rule.field === 'title' ? { ...rule, field: source.schema?.labelField?.trim() || 'title' } : rule,
            )
            await this.ensureFilterGroupIndexesAsync(source.path, pushdownFilter)
            const pushed = await source.listPage({
              ids: pushdownIds,
              q: '',
              filter: pushdownFilter,
              trash: false,
              tagId: overviewTagId,
              sortField: sourceSortField,
              sortDir,
              sorts: sourceSorts,
              limit: singleSourceDirect ? limit : offset + limit,
              offset: singleSourceDirect ? offset : 0,
            })
            if (pushed) {
              usedAnyPushdown = true
              pushedTotal += pushed.total
              for (const row of pushed.rows) {
                const candidate = overviewRecord(source, row)
                rawByOverviewId.set(String(candidate.id), { source, row })
                gathered.push(candidate)
              }
              continue
            }
          }
        }

        await ensurePreloaded(source.path)
        const pack = await this.visibleSortedCollectionRows(source, query, sortField, sortDir, page?.sorts, overlay)
        let visible = scopeFilter ? pack[scopeFilter] : pack.rows
        if (overviewTagId && visible.length > 0) {
          visible = visible.filter((row) => normalizeSchemaValue(row.tag).tags.includes(overviewTagId))
        }
        if (!visible.length) continue
        if (needsPreDecorate) {
          const decorated = await this.decorateSliceAsync(source, visible, null)
          for (const row of decorated) {
            const candidate = overviewRecord(source, row)
            if (rowMatches(candidate)) {
              pushedTotal += 1
              gathered.push(candidate)
            }
          }
        } else if (liteSortable) {
          pushedTotal += visible.length
          const lite = visible.map((row) => {
            const sourceId = String(row.id ?? '')
            const createdRaw = Number(row.createdAt)
            const updatedRaw = Number(row.updatedAt)
            const createdAt = Number.isFinite(createdRaw) && createdRaw > 0 ? createdRaw : 0
            const updatedAt = Number.isFinite(updatedRaw) && updatedRaw > 0 ? updatedRaw : createdAt
            return {
              id: stampRecordId(source.path, sourceId),
              title: String(row.title ?? sourceId),
              createdAt,
              updatedAt,
              row,
            } as DbRecord & { row: DbRecord }
          })
          const topK = (sortRecords(lite, sortField, sortDir, page?.sorts) as Array<DbRecord & { row: DbRecord }>).slice(
            0,
            offset + limit,
          )
          for (const item of topK) {
            const candidate = overviewRecord(source, item.row)
            rawByOverviewId.set(String(candidate.id), { source, row: item.row })
            gathered.push(candidate)
          }
        } else {
          const matchedSource: DbRecord[] = []
          for (const row of visible) {
            const candidate = overviewRecord(source, row)
            if (rowMatches(candidate)) {
              rawByOverviewId.set(String(candidate.id), { source, row })
              matchedSource.push(candidate)
            }
          }
          pushedTotal += matchedSource.length
          if (overviewSortPushable) {
            const topK = sortRecords(matchedSource, sortField, sortDir, page?.sorts).slice(0, offset + limit)
            for (const item of topK) gathered.push(item)
          } else {
            for (const item of matchedSource) gathered.push(item)
          }
        }
      }

      const sorted = singleSourceDirect && usedAnyPushdown
        ? gathered
        : sortRecords(gathered, sortField, sortDir, page?.sorts)
      const total = pushedTotal
      const sliced = singleSourceDirect && usedAnyPushdown ? sorted : sorted.slice(offset, offset + limit)
      let slice = sliced
      if (!needsPreDecorate && sliced.length > 0) {
        const grouped = new Map<string, { source: CollectionSpec; entries: Array<{ idx: number; row: DbRecord }> }>()
        for (let idx = 0; idx < sliced.length; idx += 1) {
          const ref = rawByOverviewId.get(String(sliced[idx]!.id))
          if (!ref) continue
          let bucket = grouped.get(ref.source.path)
          if (!bucket) {
            bucket = { source: ref.source, entries: [] }
            grouped.set(ref.source.path, bucket)
          }
          bucket.entries.push({ idx, row: ref.row })
        }
        const decoratedSlice = [...sliced]
        for (const { source, entries } of grouped.values()) {
          await ensurePreloaded(source.path)
          const decoratedRows = await this.decorateSliceAsync(
            source,
            entries.map((entry) => entry.row),
            columnKeys,
          )
          for (let i = 0; i < entries.length; i += 1) {
            decoratedSlice[entries[i]!.idx] = overviewRecord(source, decoratedRows[i]!)
          }
        }
        slice = decoratedSlice
      }
      return {
        kind: 'collection' as const,
        path: spec.path,
        id: spec.id,
        label: spec.label ?? spec.id,
        view: spec.view ?? null,
        schema: this.host.schemaForCurrentAsync
          ? await this.host.schemaForCurrentAsync(spec, schema)
          : this.host.schemaForCurrent(spec, schema),
        total,
        offset,
        limit,
        items: slice.map((row): DbRecord & { path: string; kind: 'record' } => {
          const value = withoutContent(spec, row)
          const picked = columnKeys ? pickListedFields(value, columnKeys) : value
          return {
            ...picked,
            path: `${spec.path}/${row.id}`,
            kind: 'record',
          }
        }),
      }
    } finally {
      if (auth && actor) {
        for (const colPath of preloadedSources) {
          auth.releaseCollection(actor.workspaceId, colPath, actor.accountId)
        }
      }
    }
  }

  /** 为筛选条件中涉及的多值/人员标签属性按需预热持久化倒排表 `tag_group_values`，支撑全 SQL 下推过滤。 */
  private async ensureFilterGroupIndexesAsync(collectionPath: string, filter?: Record<string, unknown>) {
    if (!filter) return
    await this.host.tags.ensureListCachedAsync()
    const candidates = new Set<string>()
    const collectField = (field: string) => {
      const parsed = parseTagFlatColumnKey(field)
      if (!parsed) return
      const spec = this.host.tags
        .get(parsed.packId)
        ?.fields.find((item) => item.key === parsed.fieldKey && !item.deleted)
      const strategy = spec ? strategyForField(spec) : null
      if (
        strategy &&
        ['multi-select', 'multi-ref', 'person', 'tag'].includes(strategy.kind)
      ) {
        candidates.add(field)
      }
    }
    const walkTree = (node: unknown) => {
      if (!node || typeof node !== 'object' || Array.isArray(node)) return
      const rec = node as { kind?: unknown; field?: unknown; children?: unknown }
      if (typeof rec.field === 'string') collectField(rec.field)
      if (Array.isArray(rec.children)) {
        for (const child of rec.children) walkTree(child)
      }
    }
    for (const key of Object.keys(filter)) {
      if (key === '$tree') walkTree(filter.$tree)
      else if (!key.startsWith('$')) collectField(key)
    }
    for (const field of candidates) {
      await this.host.tags.ensureGroupIndexAsync(collectionPath, field)
    }
  }

  async attributeGroups(path: string, field: string, filter?: Record<string, unknown>, q = '') {
    // 含时间粒度后缀（如 ::day / ::month）或非离散属性（datetime / number / boolean 等）
    // 由前端分组策略生成时间/数值桶，绝不走按原始值聚合的 attributeGroups，避免把全部记录折叠进「未填」。
    if (parseGroupByKey(field).grain) return { groups: null }
    const parsed = parseTagFlatColumnKey(field)
    const spec = this.host.collection(normalizeCollectionPath(path))
    if (!spec || spec.path === DATA_COLLECTION_PATH || !parsed) return { groups: null }
    const tagPack = await this.host.tags.getAsync(parsed.packId)
    const tagFieldSpec = tagPack?.fields.find((item) => item.key === parsed.fieldKey && !item.deleted)
    const tagStrategy = tagFieldSpec ? strategyForField(tagFieldSpec) : null
    if (
      !tagFieldSpec ||
      !tagStrategy ||
      !['select', 'multi-select', 'tag', 'person', 'ref', 'multi-ref'].includes(tagStrategy.kind)
    ) {
      return { groups: null }
    }
    const liveFilter = { ...filter }
    const scope = this.effectiveScopeFilter(liveFilter)
    const ids = asIds(liveFilter.$ids)
    const trash = liveFilter.deleted === true || liveFilter.trash === true
    delete liveFilter.$scope
    delete liveFilter.$ids
    delete liveFilter.$treeRoot
    delete liveFilter.deleted
    delete liveFilter.trash
    const query: CollectionListQuery = { q, filter: liveFilter, trash }
    if (ids?.length) query.ids = ids
    const auth = this.host.authorization()
    const actor = auth
      ? this.useAsyncAuthz() && typeof auth.currentActorAsync === 'function'
        ? await auth.currentActorAsync()
        : auth.currentActor()
      : null
    const tagId = typeof liveFilter.tag === 'string' && liveFilter.tag !== '' ? liveFilter.tag : undefined
    const isMultiGroupKind = ['multi-select', 'multi-ref', 'person', 'tag'].includes(tagStrategy.kind)
    if (spec.groupPage) {
      let groupIds: string[] | undefined = ids?.length ? ids : undefined
      let canPushdown = !auth || !actor
      if (!canPushdown) {
        if (this.host.shares?.hasSqlDriver()) await this.host.shares.listRecordsAsync(spec.path)
        const rbacIds = await this.host.access.resolvePushdownAllowedIdsAsync(spec.path, scope, trash)
        if (rbacIds !== null) {
          canPushdown = true
          if (groupIds) {
            const allowSet = new Set(rbacIds)
            groupIds = groupIds.filter((id) => allowSet.has(id))
          } else {
            groupIds = rbacIds
          }
          if (groupIds.length === 0) {
            return { groups: [] }
          }
        }
      }
      if (canPushdown) {
        if (isMultiGroupKind) {
          await this.host.tags.ensureGroupIndexAsync(spec.path, field)
        }
        await this.ensureFilterGroupIndexesAsync(spec.path, liveFilter)
        const pushed = await spec.groupPage({
          field,
          ids: groupIds,
          q,
          filter: liveFilter,
          trash,
          tagId,
        })
        if (pushed) {
          return {
            groups: pushed.map((item) => ({ key: item.key, total: Number(item.count) })),
          }
        }
      }
    }
    if (auth && actor) {
      if (this.useAsyncAuthz() && typeof auth.preloadCollectionAsync === 'function') {
        await auth.preloadCollectionAsync(actor.workspaceId, spec.path, actor.accountId)
      } else {
        auth.preloadCollection(actor.workspaceId, spec.path, actor.accountId)
      }
    }
    try {
      const pack = await this.visibleSortedCollectionRows(spec, query, 'id', 'asc', undefined, true)
      const visible = scope === 'personal' || scope === 'workspace' || scope === 'shared' ? pack[scope] : pack.rows
      const schema = schemaFor(spec)
      const packs = await this.host.tags.listAsync()
      const matching = visible.filter((row) => matchListFilter(row, liveFilter, schema, packs) && matchQuery(row, q, packs))
      return { groups: await this.host.tags.attributeGroupsAsync(spec.path, field, matching.map((row) => row.id)) }
    } finally {
      if (auth && actor) auth.releaseCollection(actor.workspaceId, spec.path, actor.accountId)
    }
  }

  async list(path: string, filter?: Record<string, unknown>, page?: ListPage) {
    const parts = splitPath(path)
    if (parts.length === 0) {
      return {
        kind: 'root' as const,
        path: '/',
        items: this.host.collectionsList().map((item) => this.host.publishCollection(item)),
      }
    }
    if (parts.length !== 1) throw new Error(`cannot list: ${normalizeCollectionPath(path)}`)
    const spec = this.host.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    if (spec.path === DATA_COLLECTION_PATH) return this.listDataOverview(spec, filter, page)
    let schema = schemaFor(spec)
    const { limit, offset } = clampPage(page?.limit, page?.offset)
    const q = page?.q ?? ''
    const sortField = page?.sortField?.trim() || 'title'
    const sortDir = page?.sortDir === 'desc' ? 'desc' : 'asc'
    const schemaFilter = typeof filter?.tag === 'string' && filter.tag !== '' ? filter.tag : ''
    const scopeFilter = this.effectiveScopeFilter(filter)
    const columnKeys = listedColumnKeys(page?.columns, schema.labelField ?? 'title', schema)
    const trash = filter?.deleted === true || filter?.trash === true
    const liveFilter = filter ? { ...filter } : undefined
    const treeRootField = typeof liveFilter?.$treeRoot === 'string' ? liveFilter.$treeRoot.trim() : ''
    const idFilter = asIds(liveFilter?.$ids)
    if (liveFilter) {
      delete liveFilter.deleted
      delete liveFilter.trash
      delete liveFilter.$scope
      delete liveFilter.$ids
      delete liveFilter.$treeRoot
    }
    const query: CollectionListQuery = { q, filter: liveFilter, trash }
    if (idFilter?.length) query.ids = idFilter
    const currentSchemaAsync = () =>
      this.host.schemaForCurrentAsync
        ? this.host.schemaForCurrentAsync(spec, schema)
        : Promise.resolve(this.host.schemaForCurrent(spec, schema))
    if (schemaFilter && schema.fields.tag && spec.path !== TAGS_COLLECTION_PATH) {
      const stamped = await this.host.tags.stampedIdsAsync(spec.path, schemaFilter)
      if (!stamped.size) {
        return {
          kind: 'collection' as const,
          path: spec.path,
          id: spec.id,
          label: spec.label ?? spec.id,
          view: spec.view ?? null,
          schema: await currentSchemaAsync(),
          total: 0,
          offset,
          limit,
          items: [],
        }
      }
      query.ids = [...stamped]
    }
    const auth = this.host.authorization()
    const actor = auth
      ? typeof auth.currentActorAsync === 'function'
        ? await auth.currentActorAsync()
        : auth.currentActor()
      : null
    if (spec.listPage && spec.path !== TAGS_COLLECTION_PATH) {
      let pushdownIds: string[] | undefined = idFilter?.length ? idFilter : undefined
      let canPushdown = !auth || !actor
      if (!canPushdown && auth && actor) {
        if (spec.path === NOTICES_COLLECTION_PATH && !scopeFilter) {
          const dec =
            typeof auth.authorizeAsync === 'function'
              ? await auth.authorizeAsync(actor, 'resource:read', {
                  type: 'collection',
                  workspaceId: actor.workspaceId,
                  collection: NOTICES_COLLECTION_PATH,
                })
              : auth.authorize(actor, 'resource:read', {
                  type: 'collection',
                  workspaceId: actor.workspaceId,
                  collection: NOTICES_COLLECTION_PATH,
                })
          if (!dec.allowed) {
            return {
              kind: 'collection' as const,
              path: spec.path,
              id: spec.id,
              label: spec.label ?? spec.id,
              view: spec.view ?? null,
              schema: await currentSchemaAsync(),
              total: 0,
              offset,
              limit,
              items: [],
            }
          }
          canPushdown = true
        } else if (
          spec.path === COMMENTS_COLLECTION_PATH &&
          !scopeFilter &&
          typeof liveFilter?.targetPath === 'string' &&
          liveFilter.targetPath.trim()
        ) {
          const target = resolveScopeTarget(COMMENTS_COLLECTION_PATH, '', { targetPath: liveFilter.targetPath })
          if (target.collection !== COMMENTS_COLLECTION_PATH && target.id) {
            const dec =
              typeof auth.authorizeAsync === 'function'
                ? await auth.authorizeAsync(actor, 'resource:read', {
                    type: 'record',
                    workspaceId: actor.workspaceId,
                    collection: target.collection,
                    recordId: target.id,
                  })
                : auth.authorize(actor, 'resource:read', {
                    type: 'record',
                    workspaceId: actor.workspaceId,
                    collection: target.collection,
                    recordId: target.id,
                  })
            if (!dec.allowed) {
              return {
                kind: 'collection' as const,
                path: spec.path,
                id: spec.id,
                label: spec.label ?? spec.id,
                view: spec.view ?? null,
                schema: await currentSchemaAsync(),
                total: 0,
                offset,
                limit,
                items: [],
              }
            }
            canPushdown = true
          }
        } else if (
          spec.path === EDITOR_BLOCKS_COLLECTION_PATH &&
          !scopeFilter &&
          typeof liveFilter?.pageId === 'string' &&
          liveFilter.pageId.trim()
        ) {
          const parentCol =
            typeof liveFilter.collection === 'string' && liveFilter.collection.trim()
              ? liveFilter.collection.trim()
              : PAGES_COLLECTION_PATH
          const dec =
            typeof auth.authorizeAsync === 'function'
              ? await auth.authorizeAsync(actor, 'resource:read', {
                  type: 'record',
                  workspaceId: actor.workspaceId,
                  collection: parentCol,
                  recordId: liveFilter.pageId.trim(),
                })
              : auth.authorize(actor, 'resource:read', {
                  type: 'record',
                  workspaceId: actor.workspaceId,
                  collection: parentCol,
                  recordId: liveFilter.pageId.trim(),
                })
          if (!dec.allowed) {
            return {
              kind: 'collection' as const,
              path: spec.path,
              id: spec.id,
              label: spec.label ?? spec.id,
              view: spec.view ?? null,
              schema: await currentSchemaAsync(),
              total: 0,
              offset,
              limit,
              items: [],
            }
          }
          canPushdown = true
        } else {
          if (this.host.shares?.hasSqlDriver()) await this.host.shares.listRecordsAsync(spec.path)
          const rbacIds = await this.host.access.resolvePushdownAllowedIdsAsync(spec.path, scopeFilter, trash)
          if (rbacIds !== null) {
            canPushdown = true
            if (pushdownIds) {
              const allowSet = new Set(rbacIds)
              pushdownIds = pushdownIds.filter((id) => allowSet.has(id))
            } else {
              pushdownIds = rbacIds
            }
            if (pushdownIds.length === 0) {
              return {
                kind: 'collection' as const,
                path: spec.path,
                id: spec.id,
                label: spec.label ?? spec.id,
                view: spec.view ?? null,
                schema: await currentSchemaAsync(),
                total: 0,
                offset,
                limit,
                items: [],
              }
            }
          }
        }
      }
      if (canPushdown) {
        const pageFilter = treeRootField
          ? { ...(liveFilter ?? {}), $treeRoot: treeRootField }
          : liveFilter
        await this.ensureFilterGroupIndexesAsync(spec.path, pageFilter)
        const pushed = await spec.listPage({
          ids: pushdownIds,
          q,
          filter: pageFilter,
          trash,
          tagId: schemaFilter || undefined,
          sortField,
          sortDir,
          sorts: page?.sorts,
          limit,
          offset,
        })
        if (pushed) {
          const slice = await this.decorateSliceAsync(spec, pushed.rows, columnKeys)
          return {
            kind: 'collection' as const,
            path: spec.path,
            id: spec.id,
            label: spec.label ?? spec.id,
            view: spec.view ?? null,
            schema: await currentSchemaAsync(),
            total: pushed.total,
            offset,
            limit,
            items: slice.map((row): DbRecord & { path: string; kind: unknown } => {
              const value = withoutContent(spec, row)
              const picked = columnKeys ? pickListedFields(value, columnKeys, schema) : value
              return {
                kind: 'record',
                ...picked,
                path: `${spec.path}/${row.id}`,
              }
            }),
          }
        }
      }
    }
    if (auth && actor) {
      if (this.useAsyncAuthz() && typeof auth.preloadCollectionAsync === 'function') {
        await auth.preloadCollectionAsync(actor.workspaceId, spec.path, actor.accountId)
      } else {
        auth.preloadCollection(actor.workspaceId, spec.path, actor.accountId)
      }
    }
    try {
      const overlay = listNeedsMatchOverlay(liveFilter, q, sortField, page?.sorts)
      const pack = await this.visibleSortedCollectionRows(spec, query, sortField, sortDir, page?.sorts, overlay)
      const visible = scopeFilter ? pack[scopeFilter] : pack.rows
      const tagFilter = spec.path === TAGS_COLLECTION_PATH ? String(filter?.tagId ?? '').trim() : ''
      if (tagFilter) schema = schemaWithTagPack(schema, await this.host.tags.getAsync(tagFilter))
      const packs = await this.host.tags.listAsync()
      const matched = visible.filter((row) => matchListFilter(row, liveFilter, schema, packs) && matchQuery(row, q, packs))
      const sorted = treeRootField ? selectTreeRootRows(matched, treeRootField) : matched
      const total = sorted.length
      const slice = await this.decorateSliceAsync(spec, sorted.slice(offset, offset + limit), columnKeys)
      return {
        kind: 'collection' as const,
        path: spec.path,
        id: spec.id,
        label: spec.label ?? spec.id,
        view: spec.view ?? null,
        schema: await currentSchemaAsync(),
        total,
        offset,
        limit,
        items: slice.map((row): DbRecord & { path: string; kind: unknown } => {
          const value = withoutContent(spec, row)
          const picked = columnKeys ? pickListedFields(value, columnKeys, schema) : value
          return {
            kind: 'record',
            ...picked,
            path: `${spec.path}/${row.id}`,
          }
        }),
      }
    } finally {
      if (auth && actor) {
        auth.releaseCollection(actor.workspaceId, spec.path, actor.accountId)
      }
    }
  }

  async stat(path: string) {
    const parts = splitPath(path)
    if (parts.length === 0) {
      return {
        kind: 'root' as const,
        path: '/',
        collections: this.host.collectionsList().map((item) => this.host.publishCollection(item)),
      }
    }
    const spec = this.host.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    const caps = collectionCaps(spec)
    if (parts.length === 1) {
      return {
        kind: 'collection' as const,
        path: spec.path,
        id: spec.id,
        label: spec.label ?? spec.id,
        view: spec.view ?? null,
        schema: this.host.schemaForCurrentAsync
          ? await this.host.schemaForCurrentAsync(spec)
          : this.host.schemaForCurrent(spec),
        caps,
      }
    }
    if (parts.length === 2) {
      const record = await spec.get(parts[1]!)
      if (!record) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
      if (this.host.tags.hasSqlDriver()) {
        await this.host.tags.deletedIdsAsync(spec.path)
      }
      if (this.host.shares?.hasSqlDriver()) {
        await this.host.shares.listRecordsAsync(spec.path)
      }
      if (this.host.assertLiveRecordAsync) {
        await this.host.assertLiveRecordAsync(spec, record.id, 'resource:read', record)
      } else {
        this.host.assertLiveRecord(spec, record.id, 'resource:read', record)
      }
      const value = await this.host.tags.withPrefetchedOverlaysAsync(
        [{ collection: spec.path, recordId: record.id }],
        { tags: true, meta: true, banners: true, warmList: true },
        async () => {
          const dec = this.host.decorateRecordAsync
            ? await this.host.decorateRecordAsync(spec, record)
            : this.host.decorateRecord(spec, record)
          return withoutContent(spec, this.host.withBanner(spec, dec))
        },
      )
      return {
        kind: 'record' as const,
        path: `${spec.path}/${record.id}`,
        id: spec.id,
        label: spec.label ?? spec.id,
        schema: this.host.schemaForCurrentAsync
          ? await this.host.schemaForCurrentAsync(spec)
          : this.host.schemaForCurrent(spec),
        caps,
        value,
      }
    }
    throw new Error(`path too deep: ${normalizeCollectionPath(path)}`)
  }

  async read(path: string) {
    const parts = splitPath(path)
    if (parts.length === 0) return this.stat('/')
    if (parts.length === 1) return this.list(`/${parts[0]}`)
    if (parts.length !== 2) throw new Error(`cannot read: ${normalizeCollectionPath(path)}`)
    const spec = this.host.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    const record = await spec.get(parts[1]!)
    if (!record) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    if (this.host.tags.hasSqlDriver()) {
      await this.host.tags.deletedIdsAsync(spec.path)
    }
    if (this.host.shares?.hasSqlDriver()) {
      await this.host.shares.listRecordsAsync(spec.path)
    }
    if (this.host.assertLiveRecordAsync) {
      await this.host.assertLiveRecordAsync(spec, record.id, 'resource:read', record)
    } else {
      this.host.assertLiveRecord(spec, record.id, 'resource:read', record)
    }
    const decorated = await this.host.tags.withPrefetchedOverlaysAsync(
      [{ collection: spec.path, recordId: record.id }],
      { tags: true, meta: true, banners: true, warmList: true },
      async () => {
        const dec = this.host.decorateRecordAsync
          ? await this.host.decorateRecordAsync(spec, record)
          : this.host.decorateRecord(spec, record)
        return withoutContent(spec, this.host.withBanner(spec, dec))
      },
    )
    return {
      kind: 'record' as const,
      path: `${spec.path}/${record.id}`,
      schema: this.host.schemaForCurrentAsync
        ? await this.host.schemaForCurrentAsync(spec)
        : this.host.schemaForCurrent(spec),
      value: decorated,
    }
  }

  async collectTag(id: string) {
    const found = await this.host.tags.collectAsync(id)
    const labels = new Map(this.host.collectionsList().map((spec) => [spec.path, spec.label ?? spec.id]))
    if (!found.items.length) return { tag: found.tag, items: [] }
    const byCol = new Map<string, string[]>()
    for (const item of found.items) {
      const list = byCol.get(item.collection) ?? []
      list.push(item.id)
      byCol.set(item.collection, list)
    }
    const allowedKeys = new Set<string>()
    const auth = this.host.authorization()
    const actor = auth
      ? this.useAsyncAuthz() && typeof auth.currentActorAsync === 'function'
        ? await auth.currentActorAsync()
        : auth.currentActor()
      : null
    for (const [col, ids] of byCol) {
      const deleted = await this.host.tags.deletedIdsAsync(col)
      const liveIds = deleted.size ? ids.filter((recId) => !deleted.has(recId)) : ids
      if (!liveIds.length) continue
      if (auth && actor) {
        if (this.useAsyncAuthz() && typeof auth.preloadCollectionAsync === 'function') {
          await auth.preloadCollectionAsync(actor.workspaceId, col, actor.accountId)
        } else {
          auth.preloadCollection(actor.workspaceId, col, actor.accountId)
        }
      }
      try {
        const visible = this.host.visibleRecordsAsync
          ? await this.host.visibleRecordsAsync(col, liveIds.map((recId) => ({ id: recId })))
          : this.host.visibleRecords(col, liveIds.map((recId) => ({ id: recId })))
        for (const row of visible) {
          allowedKeys.add(`${col}\0${String(row.id ?? '')}`)
        }
      } finally {
        if (auth && actor) auth.releaseCollection(actor.workspaceId, col, actor.accountId)
      }
    }
    return {
      tag: found.tag,
      items: found.items
        .filter((item) => allowedKeys.has(`${item.collection}\0${item.id}`))
        .map((item) => ({
          ...item,
          collectionLabel: labels.get(item.collection) ?? item.collection,
        })),
    }
  }

  /**
   * 为聊天室预览卡片精准区分「有权限」「无权限」与「已删除/已移除」，不返回标题、正文或拥有者等任何私密信息。
   * 仅作用于当前登录账号所在工作区内的 `/pages/<id>` 与 `/editor-blocks/<id>`。
   */
  previewStatus(path: string) {
    return computePreviewStatus(this.host, path)
  }

  backlinks(path: string): Promise<RecordBacklinksResult> {
    return queryRecordBacklinks(this.host, path)
  }

  resolveViewFilter(collectionPath: string, viewId: string): {
    viewId: string
    viewName: string
    filter: Record<string, unknown>
    q?: string
    sortField?: string
    sortDir?: 'asc' | 'desc'
  } {
    const colPath = normalizeCollectionPath(collectionPath)
    const rawId = viewId.trim()
    if (!rawId) throw new Error('view_id must be a non-empty string')
    const spec = this.host.collection(colPath)
    this.host.getSavedViews()?.ensureSeedViews(
      colPath,
      spec ? { path: colPath, label: spec.label, view: spec.view } : { path: colPath },
    )
    const saved = (this.host.getViewCatalog()?.viewsFor(colPath, currentAccountId()) ?? []) as Array<
      SharedViewDef & { query?: string; sortField?: string; sortDir?: 'asc' | 'desc' }
    >
    const hit = saved.find((item) => item.id === rawId || (item.name && item.name === rawId))
    if (!hit) {
      const choices = saved.map((item) => `${item.id}${item.name ? `(${item.name})` : ''}`).join(', ')
      throw new Error(`unknown view: ${rawId} in ${colPath}${choices ? ` (available: ${choices})` : ''}`)
    }
    const filter: Record<string, unknown> = {
      ...(hit.filters && typeof hit.filters === 'object' ? hit.filters : {}),
      ...(hit.filterTree ? { $tree: hit.filterTree } : {}),
    }
    return {
      viewId: hit.id,
      viewName: hit.name ?? hit.id,
      filter,
      ...(typeof hit.query === 'string' && hit.query ? { q: hit.query } : {}),
      ...(typeof hit.sortField === 'string' && hit.sortField ? { sortField: hit.sortField } : {}),
      ...(hit.sortDir === 'desc' || hit.sortDir === 'asc' ? { sortDir: hit.sortDir } : {}),
    }
  }

  async resolveViewFilterAsync(collectionPath: string, viewId: string): Promise<{
    viewId: string
    viewName: string
    filter: Record<string, unknown>
    q?: string
    sortField?: string
    sortDir?: 'asc' | 'desc'
  }> {
    const savedViews = this.host.getSavedViews()
    if (!savedViews || typeof savedViews.runWithWarmedPolicyAsync !== 'function') {
      return this.resolveViewFilter(collectionPath, viewId)
    }
    return savedViews.runWithWarmedPolicyAsync(currentAccountId(), async () => {
      const resolved = this.resolveViewFilter(collectionPath, viewId)
      if (typeof savedViews.flushAsync === 'function') {
        await savedViews.flushAsync()
      }
      return resolved
    })
  }
}
