import type { CollectionListQuery } from '@biu/type-file-system'
import { DATA_COLLECTION_PATH, normalizeCollectionPath } from '../../paths.ts'
import { parseTagFlatColumnKey } from '../../query-logic.ts'
import { parseGroupByKey, strategyForField } from '../../shared/group-strategies.ts'
import { matchListFilter, matchQuery, schemaFor } from '../db-query-helpers.ts'
import { asIds } from '../schema-coerce.ts'
import { effectiveScopeFilter, ensureFilterGroupIndexesAsync } from './row-scan-and-overlay.ts'
import type { DatabaseQueryHost, VisibleRowsCoordinator } from './types.ts'

export async function queryAttributeGroupsAsync(
  host: DatabaseQueryHost,
  coordinator: VisibleRowsCoordinator,
  path: string,
  field: string,
  filter?: Record<string, unknown>,
  q = '',
) {
  // 含时间粒度后缀（如 ::day / ::month）或非离散属性（datetime / number / boolean 等）
  // 由前端分组策略生成时间/数值桶，绝不走按原始值聚合的 attributeGroups，避免把全部记录折叠进「未填」。
  if (parseGroupByKey(field).grain) return { groups: null }
  const parsed = parseTagFlatColumnKey(field)
  const spec = host.collection(normalizeCollectionPath(path))
  if (!spec || spec.path === DATA_COLLECTION_PATH || !parsed) return { groups: null }
  const tagPack = await host.tags.getAsync(parsed.packId)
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
  const scope = effectiveScopeFilter(host, liveFilter)
  const ids = asIds(liveFilter.$ids)
  const trash = liveFilter.deleted === true || liveFilter.trash === true
  delete liveFilter.$scope
  delete liveFilter.$ids
  delete liveFilter.$treeRoot
  delete liveFilter.deleted
  delete liveFilter.trash
  const query: CollectionListQuery = { q, filter: liveFilter, trash }
  if (ids?.length) query.ids = ids
  const auth = host.authorization()
  const actor = auth ? await auth.currentActorAsync() : null
  const tagId = typeof liveFilter.tag === 'string' && liveFilter.tag !== '' ? liveFilter.tag : undefined
  const isMultiGroupKind = ['multi-select', 'multi-ref', 'person', 'tag'].includes(tagStrategy.kind)
  if (spec.groupPage) {
    let groupIds: string[] | undefined = ids?.length ? ids : undefined
    let canPushdown = !auth || !actor
    if (!canPushdown) {
      if (host.shares?.hasSqlDriver()) await host.shares.listRecordsAsync(spec.path)
      const rbacIds = await host.access.resolvePushdownAllowedIdsAsync(spec.path, scope, trash)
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
        await host.tags.ensureGroupIndexAsync(spec.path, field)
      }
      await ensureFilterGroupIndexesAsync(host, spec.path, liveFilter)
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
    await auth.preloadCollectionAsync(actor.workspaceId, spec.path, actor.accountId)
  }
  try {
    const pack = await coordinator.visibleSortedCollectionRows(spec, query, 'id', 'asc', undefined, true)
    const visible = scope === 'personal' || scope === 'workspace' || scope === 'shared' ? pack[scope] : pack.rows
    const schema = schemaFor(spec)
    const packs = await host.tags.listAsync()
    const matching = visible.filter((row) => matchListFilter(row, liveFilter, schema, packs) && matchQuery(row, q, packs))
    return { groups: await host.tags.attributeGroupsAsync(spec.path, field, matching.map((row) => row.id)) }
  } finally {
    if (auth && actor) auth.releaseCollection(actor.workspaceId, spec.path, actor.accountId)
  }
}
