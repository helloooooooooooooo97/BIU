import { currentAccountId } from '@biu/host-runtime/data-paths'
import { resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import { BoundedMap } from '@biu/web-client/cache'
import type { CollectionListQuery, CollectionSchema, CollectionSchemaPack, CollectionSpec, DbRecord, ListPage } from '@biu/type-file-system'
import {
  AGENTS_COLLECTION_PATH,
  CHANNELS_COLLECTION_PATH,
  DATA_COLLECTION_PATH,
  MCP_COLLECTION_PATH,
  NOTICES_COLLECTION_PATH,
  PLUGINS_COLLECTION_PATH,
  SKILLS_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
  VIEWS_COLLECTION_PATH,
  normalizeCollectionPath,
} from '../paths.ts'
import { TAG_FLAT_PREFIX, normalizeSorts, parseTagFlatColumnKey } from '../query-logic.ts'
import { actorCacheKey, shouldBypassActorReadCache } from './access-policy.ts'
import { queryRecordBacklinks, type RecordBacklinksResult } from './backlinks.ts'
import {
  listNeedsMatchOverlay,
  matchListFilter,
  matchQuery,
  schemaWithTagPack,
  selectTreeRootRows,
  shareInflight,
  specListQuery,
  splitPath,
  type VisibleSortedPack,
} from './db-query-helpers.ts'
import { queryAttributeGroupsAsync } from './db-query/attribute-groups.ts'
import { listDataOverviewNow } from './db-query/data-overview.ts'
import {
  buildEmptyCollectionPage,
  formatCollectionListPage,
  parseCollectionListArgs,
  tryListPagePushdownAsync,
} from './db-query/list-pushdown.ts'
import { computePreviewStatus } from './db-query/preview-status.ts'
import {
  collectTagRecordsAsync,
  readRecordPathAsync,
  resolveViewFilter as resolveViewFilterSync,
  resolveViewFilterAsync as resolveViewFilterWarmedAsync,
  statPathAsync,
} from './db-query/record-reads.ts'
import {
  decorateSliceAsync as decorateSliceWithHostAsync,
  loadCollectionRows as loadCollectionRowsWithHost,
  partitionVisibleRowsAsync,
  scanCollectionRowsNow,
} from './db-query/row-scan-and-overlay.ts'
import type { DatabaseQueryHost, ViewFilterResult, VisibleRowsCoordinator } from './db-query/types.ts'
import {
  VISIBLE_CACHE_CAPACITY,
  buildCollectionQueryKeyAsync,
  buildOverviewInflightKey,
  evictScopedVisibleEntries,
  loadVisibleSortedPackNow,
  matchCollectionRowsNow,
  putVisibleCacheEntry,
} from './db-query/visible-cache.ts'

export type { DatabaseQueryHost } from './db-query/types.ts'

const BUILTIN_FILTER_KEYS = new Set([
  'id',
  'tag',
  'parentId',
  'dependsOn',
  'emoji',
  'sortOrder',
  'createdAt',
  'updatedAt',
  'createdBy',
  'updatedBy',
  'shareScope',
  'shareRole',
  'label',
])

export class DatabaseQueryEngine {
  private inflightMatches = new Map<string, Promise<DbRecord[]>>()
  private inflightScans = new Map<string, Promise<DbRecord[]>>()
  private inflightVisible = new Map<string, Promise<VisibleSortedPack>>()
  private inflightOverview = new Map<string, Promise<Awaited<ReturnType<typeof listDataOverviewNow>>>>()
  private visibleCache = new BoundedMap<string, VisibleSortedPack>(VISIBLE_CACHE_CAPACITY)
  private visibleCacheTotalRows = 0
  private visibleCacheHits = 0
  private visibleCacheMisses = 0
  private visibleGen = 0
  private visibleGlobalGen = 0
  private visibleGenByWorkspace = new BoundedMap<string, number>(4096)

  private readonly coordinator: VisibleRowsCoordinator = {
    visibleSortedCollectionRows: (spec, query, sortField, sortDir, sorts, overlay) =>
      this.visibleSortedCollectionRows(spec, query, sortField, sortDir, sorts, overlay),
  }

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

    this.visibleCacheTotalRows = evictScopedVisibleEntries(
      [this.inflightMatches, this.inflightScans, this.inflightVisible, this.inflightOverview],
      this.visibleCache,
      this.visibleCacheTotalRows,
      collection,
      effectiveWs,
    )
  }

  loadCollectionRows(spec: CollectionSpec, query: CollectionListQuery) {
    return loadCollectionRowsWithHost(this.host, spec, query)
  }

  private decorateSliceAsync(spec: CollectionSpec, rows: DbRecord[], wanted?: string[] | null) {
    return decorateSliceWithHostAsync(this.host, spec, rows, wanted)
  }

  async matchCollectionRows(
    spec: CollectionSpec,
    query: CollectionListQuery,
    filter: Record<string, unknown> | undefined,
    q: string,
    overlay = true,
  ) {
    const key = await buildCollectionQueryKeyAsync(this.host, spec.path, Boolean(query.trash), q, overlay, query.filter, query.ids)
    return shareInflight(this.inflightMatches, key, () =>
      matchCollectionRowsNow(this.host, (s, qy, ov) => this.scanCollectionRows(s, qy, ov), spec, query, filter, q, overlay),
    )
  }

  private async scanCollectionRows(spec: CollectionSpec, query: CollectionListQuery, overlay: boolean) {
    const load = specListQuery(query)
    const key = await buildCollectionQueryKeyAsync(
      this.host,
      spec.path,
      Boolean(load.trash),
      load.q ?? '',
      overlay,
      load.filter,
      load.ids,
    )
    return shareInflight(this.inflightScans, key, () => scanCollectionRowsNow(this.host, spec, load, overlay))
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
    const runNow = () =>
      loadVisibleSortedPackNow(
        this.host,
        (s, qy, ov) => this.scanCollectionRows(s, qy, ov),
        (col, rows) => partitionVisibleRowsAsync(this.host, col, rows),
        spec,
        query,
        sortField,
        sortDir,
        sorts,
        overlay,
      )
    // /views、/channels、/notices、/agents、/mcp、/skills、/plugins 均在各自实时存储、内存态或启用规则内变动，不走 visibleCache 避免脏读
    if (
      spec.path === VIEWS_COLLECTION_PATH ||
      spec.path === CHANNELS_COLLECTION_PATH ||
      spec.path === NOTICES_COLLECTION_PATH ||
      spec.path === AGENTS_COLLECTION_PATH ||
      spec.path === MCP_COLLECTION_PATH ||
      spec.path === SKILLS_COLLECTION_PATH ||
      spec.path === PLUGINS_COLLECTION_PATH
    ) {
      return runNow()
    }
    const auth = this.host.authorization()
    const actor = auth ? await auth.currentActorAsync() : null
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
      const pack = await runNow()
      if (!bypassCache && globalGen === this.visibleGlobalGen && wsGen === this.workspaceGen(actorWorkspaceId)) {
        this.visibleCacheTotalRows = putVisibleCacheEntry(this.visibleCache, this.visibleCacheTotalRows, key, pack)
      }
      return pack
    })
  }

  private async listDataOverview(spec: CollectionSpec, filter?: Record<string, unknown>, page?: ListPage) {
    const auth = this.host.authorization()
    const actor = auth ? await auth.currentActorAsync() : null
    if (shouldBypassActorReadCache(actor)) {
      return listDataOverviewNow(this.host, this.coordinator, spec, filter, page)
    }
    const key = buildOverviewInflightKey(this.host, actor, filter, page)
    const shared = await shareInflight(this.inflightOverview, key, () =>
      listDataOverviewNow(this.host, this.coordinator, spec, filter, page),
    )
    // Concurrent callers share one execution; hand each its own top-level envelope + items array.
    return { ...shared, items: shared.items.slice() }
  }

  attributeGroups(path: string, field: string, filter?: Record<string, unknown>, q = '') {
    return queryAttributeGroupsAsync(this.host, this.coordinator, path, field, filter, q)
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
    if (parts.length !== 1) {
      const normalized = normalizeCollectionPath(path)
      const tagFieldsMatch = normalized.match(/^\/tags\/([^/]+)\/fields$/)
      if (tagFieldsMatch) {
        throw new Error(
          `cannot list: ${normalized} is a virtual view; use db_read /tags/${tagFieldsMatch[1]} to inspect fields`,
        )
      }
      throw new Error(`cannot list: ${normalized}`)
    }
    const spec = this.host.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    if (spec.path === DATA_COLLECTION_PATH) {
      const overview = await this.listDataOverview(spec, filter, page)
      return {
        kind: 'collection' as const,
        path: overview.path,
        id: overview.id,
        label: overview.label,
        view: overview.view,
        schema: overview.schema,
        total: overview.total,
        offset: overview.offset,
        limit: overview.limit,
        items: overview.items,
      }
    }
    const parsed = parseCollectionListArgs(this.host, spec, filter, page)
    let { schema } = parsed
    if (
      spec.path !== TAGS_COLLECTION_PATH &&
      !schema.fields.tagId &&
      filter &&
      Object.prototype.hasOwnProperty.call(filter, 'tagId') &&
      filter.tagId != null &&
      String(filter.tagId).trim() !== ''
    ) {
      const tagId = String(filter.tagId).trim()
      throw new Error(
        `filter.tagId is only supported on ${TAGS_COLLECTION_PATH}; on ${spec.path} use filter={tag:"${tagId}"} (or db_list ${TAGS_COLLECTION_PATH} filter={tagId:"${tagId}"} to list tagged records across all tables)`,
      )
    }
    const { limit, offset, q, sortField, sortDir, schemaFilter, scopeFilter, columnKeys, trash, liveFilter, treeRootField, idFilter, query } = parsed
    if (liveFilter && Object.keys(liveFilter).length > 0) {
      let validationSchema = schema
      if (spec.path === TAGS_COLLECTION_PATH) {
        const tagFilter = String(liveFilter.tagId ?? '').trim()
        if (tagFilter) {
          validationSchema = schemaWithTagPack(schema, await this.host.tags.getAsync(tagFilter))
        }
      }
      await this.validateFilterKeysAsync(spec.path, liveFilter, validationSchema)
    }
    const currentSchemaAsync = () =>
      this.host.schemaForCurrentAsync
        ? this.host.schemaForCurrentAsync(spec, schema)
        : Promise.resolve(this.host.schemaForCurrent(spec, schema))
    let pageResult: ReturnType<typeof formatCollectionListPage> | null = null
    if (schemaFilter && schema.fields.tag && spec.path !== TAGS_COLLECTION_PATH) {
      const stamped = await this.host.tags.stampedIdsAsync(spec.path, schemaFilter)
      if (!stamped.size) {
        pageResult = buildEmptyCollectionPage(spec, await currentSchemaAsync(), offset, limit)
      } else {
        query.ids = [...stamped]
      }
    }
    if (!pageResult) {
      const auth = this.host.authorization()
      const actor = auth ? await auth.currentActorAsync() : null
      if (spec.listPage && spec.path !== TAGS_COLLECTION_PATH) {
        const pushed = await tryListPagePushdownAsync(this.host, {
          spec,
          schema,
          currentSchemaAsync,
          auth,
          actor,
          idFilter,
          scopeFilter,
          trash,
          liveFilter,
          treeRootField,
          schemaFilter,
          q,
          sortField,
          sortDir,
          sorts: page?.sorts,
          limit,
          offset,
          columnKeys,
        })
        if (pushed.handled) pageResult = pushed.result
      }
      if (!pageResult) {
        if (auth && actor) {
          await auth.preloadCollectionAsync(actor.workspaceId, spec.path, actor.accountId)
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
          pageResult = formatCollectionListPage(spec, await currentSchemaAsync(), total, offset, limit, slice, columnKeys)
        } finally {
          if (auth && actor) {
            auth.releaseCollection(actor.workspaceId, spec.path, actor.accountId)
          }
        }
      }
    }
    return {
      kind: 'collection' as const,
      path: pageResult.path,
      id: pageResult.id,
      label: pageResult.label,
      view: pageResult.view,
      schema: pageResult.schema,
      total: pageResult.total,
      offset: pageResult.offset,
      limit: pageResult.limit,
      items: pageResult.items,
    }
  }

  private async validateFilterKeysAsync(
    collectionPath: string,
    filter: Record<string, unknown>,
    schema: CollectionSchema,
  ) {
    const schemaFields = schema?.fields
    if (!schemaFields || typeof schemaFields !== 'object') return
    let packs: CollectionSchemaPack[] | null = null
    for (const [key, value] of Object.entries(filter)) {
      if (!key || key.startsWith('$') || value == null || value === '') continue
      if (BUILTIN_FILTER_KEYS.has(key)) continue
      if (collectionPath === TAGS_COLLECTION_PATH && key === 'tagId') continue
      if (Object.prototype.hasOwnProperty.call(schemaFields, key)) continue
      if (key.startsWith(TAG_FLAT_PREFIX)) {
        const parsed = parseTagFlatColumnKey(key)
        if (!parsed) {
          throw new Error(
            `invalid tag filter key "${key}" on ${collectionPath}; expected "tag::<tagId>::<fieldKey>"`,
          )
        }
        if (!packs) packs = await this.host.tags.listAsync()
        const pack = packs.find((item) => item.id === parsed.packId)
        if (!pack) {
          throw new Error(`unknown tag in filter: ${parsed.packId}`)
        }
        const activeFields = pack.fields.filter((f) => !f.deleted)
        if (!activeFields.some((f) => f.key === parsed.fieldKey)) {
          const available = activeFields.map((f) => f.key)
          throw new Error(
            `unknown field "${parsed.fieldKey}" for tag "${parsed.packId}" in filter on ${collectionPath}. Available fields: ${available.length ? available.join(', ') : '(none)'}`,
          )
        }
        continue
      }
      const available = Object.keys(schemaFields).sort()
      throw new Error(
        `unknown filter key "${key}" on ${collectionPath}. Available fields: ${available.join(', ')}`,
      )
    }
  }

  stat(path: string) {
    return statPathAsync(this.host, path)
  }

  read(path: string) {
    return readRecordPathAsync(this.host, path, () => this.stat('/'), (colPath) => this.list(colPath))
  }

  collectTag(id: string) {
    return collectTagRecordsAsync(this.host, id)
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

  resolveViewFilter(collectionPath: string, viewId: string): ViewFilterResult {
    return resolveViewFilterSync(this.host, collectionPath, viewId)
  }

  resolveViewFilterAsync(collectionPath: string, viewId: string): Promise<ViewFilterResult> {
    return resolveViewFilterWarmedAsync(this.host, collectionPath, viewId)
  }
}
