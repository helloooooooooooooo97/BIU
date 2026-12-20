import {
  normalizeSchemaValue,
  type CollectionListQuery,
  type CollectionSpec,
  type DbRecord,
  type ListPage,
} from '@biu/type-file-system'
import { normalizeCollectionPath } from '../../paths.ts'
import { normalizeSorts } from '../../query-logic.ts'
import { isDataOverviewSource, overviewRecord } from '../data-collection.ts'
import {
  clampPage,
  listNeedsMatchOverlay,
  listedColumnKeys,
  matchListFilter,
  matchQuery,
  pickListedFields,
  schemaFor,
  sortRecords,
  withoutContent,
} from '../db-query-helpers.ts'
import { stampRecordId } from '../tags-collection.ts'
import {
  decorateSliceAsync,
  effectiveScopeFilter,
  ensureFilterGroupIndexesAsync,
} from './row-scan-and-overlay.ts'
import type { DatabaseQueryHost, VisibleRowsCoordinator } from './types.ts'

export async function listDataOverviewNow(
  host: DatabaseQueryHost,
  coordinator: VisibleRowsCoordinator,
  spec: CollectionSpec,
  filter?: Record<string, unknown>,
  page?: ListPage,
) {
  const schema = { ...schemaFor(spec), actions: host.overviewRowActions() }
  const { limit, offset } = clampPage(page?.limit, page?.offset)
  const q = page?.q ?? ''
  const sortField = page?.sortField?.trim() || 'title'
  const sortDir = page?.sortDir === 'desc' ? 'desc' : 'asc'
  const scopeFilter = effectiveScopeFilter(host, filter)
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
  const excludedTables = new Set(
    (Array.isArray(liveFilter?.$excludeTables) ? liveFilter.$excludeTables : [])
      .map((item) => normalizeCollectionPath(String(item ?? '')))
      .filter((item) => Boolean(item && item !== '/')),
  )
  if (liveFilter) {
    delete liveFilter.tablePath
    delete liveFilter.table
    delete liveFilter.$excludeTables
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
  const auth = host.authorization()
  const actor = auth ? await auth.currentActorAsync() : null
  const overviewTagFilter = typeof liveFilter?.tag === 'string' && liveFilter.tag !== '' ? liveFilter.tag : ''
  const overviewTagId = overviewTagFilter ? ((await host.tags.getAsync(overviewTagFilter))?.id ?? overviewTagFilter) : undefined
  const candidateSources = host.collectionsList().filter((source) => {
    if (!isDataOverviewSource(source.path)) return false
    if (excludedTables.size > 0 && excludedTables.has(normalizeCollectionPath(source.path))) return false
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
    typeof host.tags.collectAsync === 'function'
      ? new Set((await host.tags.collectAsync(overviewTagId)).items.map((item) => item.collection))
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

  const packs = await host.tags.listAsync()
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
      await auth.preloadCollectionAsync(actor.workspaceId, colPath, actor.accountId)
    }
  }

  try {
    for (const source of sources) {
      if (overviewSortPushable && source.listPage) {
        let pushdownIds: string[] | undefined
        let canPushdown = !auth || !actor
        if (!canPushdown) {
          if (host.shares?.hasSqlDriver()) await host.shares.listRecordsAsync(source.path)
          const rbacIds = await host.access.resolvePushdownAllowedIdsAsync(source.path, scopeFilter, false)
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
          await ensureFilterGroupIndexesAsync(host, source.path, pushdownFilter)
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
      const pack = await coordinator.visibleSortedCollectionRows(source, query, sortField, sortDir, page?.sorts, overlay)
      let visible = scopeFilter ? pack[scopeFilter] : pack.rows
      if (overviewTagId && visible.length > 0) {
        visible = visible.filter((row) => normalizeSchemaValue(row.tag).tags.includes(overviewTagId))
      }
      if (!visible.length) continue
      if (needsPreDecorate) {
        const decorated = await decorateSliceAsync(host, source, visible, null)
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
        const decoratedRows = await decorateSliceAsync(
          host,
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
      schema: host.schemaForCurrentAsync
        ? await host.schemaForCurrentAsync(spec, schema)
        : host.schemaForCurrent(spec, schema),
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
