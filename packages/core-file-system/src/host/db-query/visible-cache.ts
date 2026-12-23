import { currentAccountId } from '@biu/host-runtime/data-paths'
import { resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import type { BoundedMap } from '@biu/web-client/cache'
import type { CollectionListQuery, CollectionSpec, DbRecord, ListPage } from '@biu/type-file-system'
import {
  DATA_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
} from '../../paths.ts'
import { actorCacheKey } from '../access-policy.ts'
import {
  matchListFilter,
  matchQuery,
  schemaFor,
  schemaWithTagPack,
  sortRecords,
  type VisibleSortedPack,
} from '../db-query-helpers.ts'
import {
  actorSuffixForCollection,
  hydrateTagStamps,
  preloadRelatedCollectionsAsync,
} from './row-scan-and-overlay.ts'
import type { DatabaseQueryHost } from './types.ts'

export const VISIBLE_CACHE_CAPACITY = 4096
export const VISIBLE_CACHE_MAX_TOTAL_ROWS = 200_000

export function putVisibleCacheEntry(
  cache: BoundedMap<string, VisibleSortedPack>,
  currentTotalRows: number,
  key: string,
  pack: VisibleSortedPack,
): number {
  let totalRows = currentTotalRows
  const entryRows = pack.rows.length
  if (entryRows > VISIBLE_CACHE_MAX_TOTAL_ROWS / 2) return totalRows
  const prev = cache.get(key)
  if (prev) {
    totalRows = Math.max(0, totalRows - prev.rows.length)
    cache.delete(key)
  }
  while (cache.size > 0 && totalRows + entryRows > VISIBLE_CACHE_MAX_TOTAL_ROWS) {
    const first = cache.entries().next()
    if (first.done) break
    const [oldestKey, oldest] = first.value
    cache.delete(oldestKey)
    totalRows = Math.max(0, totalRows - oldest.rows.length)
  }
  if (cache.size >= cache.maxSize) {
    const first = cache.entries().next()
    if (!first.done) {
      const [oldestKey, oldest] = first.value
      cache.delete(oldestKey)
      totalRows = Math.max(0, totalRows - oldest.rows.length)
    }
  }
  cache.set(key, pack)
  return totalRows + entryRows
}

export function evictScopedVisibleEntries(
  inflightMaps: Array<Map<string, unknown>>,
  visibleCache: BoundedMap<string, VisibleSortedPack>,
  currentTotalRows: number,
  collection: string,
  effectiveWs: string,
): number {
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
  for (const map of inflightMaps) {
    for (const key of [...map.keys()]) {
      if (matchVisibleKey(key)) map.delete(key)
    }
  }
  let totalRows = currentTotalRows
  for (const key of [...visibleCache.keys()]) {
    if (matchVisibleKey(key)) {
      const evicted = visibleCache.get(key)
      visibleCache.delete(key)
      if (evicted) {
        totalRows = Math.max(0, totalRows - evicted.rows.length)
      }
    }
  }
  return totalRows
}

export async function buildCollectionQueryKeyAsync(
  host: DatabaseQueryHost,
  specPath: string,
  trash: boolean,
  q: string,
  overlay: boolean,
  filter: Record<string, unknown> | undefined,
  ids: string[] | undefined,
): Promise<string> {
  const auth = host.authorization()
  const actor = auth ? await auth.currentActorAsync() : null
  const workspaceId = resolveScopedWorkspaceId(host.ctx) || String(actor?.workspaceId ?? '').trim()
  const actorSuffix = actorSuffixForCollection(specPath, actor)
  return `${specPath}\t${workspaceId}\t${trash ? 1 : 0}\t${q}\t${overlay ? 1 : 0}\t${JSON.stringify(filter ?? {})}\t${(ids ?? []).join(',')}${actorSuffix}`
}

export function buildOverviewInflightKey(
  host: DatabaseQueryHost,
  actor: Parameters<typeof actorCacheKey>[0] | null,
  filter: Record<string, unknown> | undefined,
  page: ListPage | undefined,
): string {
  const workspaceId = actor
    ? String(actor.workspaceId ?? '').trim()
    : resolveScopedWorkspaceId(host.ctx)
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
  return `${DATA_COLLECTION_PATH}\t${workspaceId}\t${actorKey}\t${host.deviceWorkspace() ? 1 : 0}\t${JSON.stringify(filter ?? {})}\t${pageKey}`
}

export async function matchCollectionRowsNow(
  host: DatabaseQueryHost,
  scanRows: (spec: CollectionSpec, query: CollectionListQuery, overlay: boolean) => Promise<DbRecord[]>,
  spec: CollectionSpec,
  query: CollectionListQuery,
  filter: Record<string, unknown> | undefined,
  q: string,
  overlay = true,
): Promise<DbRecord[]> {
  let schema = schemaFor(spec)
  const packs = await host.tags.listAsync()
  const tagFilter = spec.path === TAGS_COLLECTION_PATH ? String(filter?.tagId ?? '').trim() : ''
  const tagPack = tagFilter ? await host.tags.getAsync(tagFilter) : null
  const auth = host.authorization()
  const actor = auth ? await auth.currentActorAsync() : null
  if (auth && actor) {
    await auth.preloadCollectionAsync(actor.workspaceId, spec.path, actor.accountId)
  }
  try {
    const rows = await scanRows(spec, query, Boolean(tagFilter || overlay))
    if (tagFilter) {
      schema = schemaWithTagPack(schema, tagPack)
      await hydrateTagStamps(rows, tagPack)
    }
    return rows.filter((row) => matchListFilter(row, filter, schema, packs) && matchQuery(row, q, packs))
  } finally {
    if (auth && actor) auth.releaseCollection(actor.workspaceId, spec.path, actor.accountId)
  }
}

export async function loadVisibleSortedPackNow(
  host: DatabaseQueryHost,
  scanRows: (spec: CollectionSpec, query: CollectionListQuery, overlay: boolean) => Promise<DbRecord[]>,
  partitionVisibleRows: (collection: string, rows: DbRecord[]) => Promise<VisibleSortedPack>,
  spec: CollectionSpec,
  query: CollectionListQuery,
  sortField: string,
  sortDir: 'asc' | 'desc',
  sorts: Array<{ field: string; dir: 'asc' | 'desc' }> | undefined,
  overlay: boolean,
): Promise<VisibleSortedPack> {
  const tagFilter = spec.path === TAGS_COLLECTION_PATH ? String(query.filter?.tagId ?? '').trim() : ''
  const auth = host.authorization()
  const actor = auth ? await auth.currentActorAsync() : null
  if (auth && actor) {
    await auth.preloadCollectionAsync(actor.workspaceId, spec.path, actor.accountId)
  }
  let extraScans: string[] = []
  try {
    const rows = await scanRows(spec, query, Boolean(tagFilter || overlay))
    if (tagFilter) await hydrateTagStamps(rows, await host.tags.getAsync(tagFilter))
    if (auth && actor) extraScans = await preloadRelatedCollectionsAsync(host, spec.path, rows, auth, actor)
    if (host.tags.hasSqlDriver()) {
      await host.tags.deletedIdsAsync(spec.path)
      await host.tags.ensureListCachedAsync()
    }
    if (auth && actor && host.shares?.hasSqlDriver()) {
      await host.shares.listRecordsAsync(spec.path)
    }
    const visibleRaw = await host.visibleRecordsAsync(spec.path, rows)
    const visible = sortRecords(visibleRaw, sortField, sortDir, sorts)
    return await partitionVisibleRows(spec.path, visible)
  } finally {
    if (auth && actor) {
      for (const collection of extraScans) {
        auth.releaseCollection(actor.workspaceId, collection, actor.accountId)
      }
      auth.releaseCollection(actor.workspaceId, spec.path, actor.accountId)
    }
  }
}
