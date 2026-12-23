import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import { deleteEditorContentAsync } from '@biu/host-storage/editor-content'
import {
  hasCollectionDeleteQuery,
  type CollectionListQuery,
  type DbRecord,
} from '@biu/type-file-system'
import {
  AGENTS_COLLECTION_PATH,
  DATA_COLLECTION_PATH,
  PAGES_COLLECTION_PATH,
  PLUGINS_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
  VIEWS_COLLECTION_PATH,
  normalizeCollectionPath,
  splitResourcePath,
} from '../../paths.ts'
import { isBuiltinSkillOrTemplateRow } from '../access-policy.ts'
import {
  HARD_DELETE_PATHS,
  collectCascadeDescendants,
  isEditorContentSpec,
  rowIdOfView,
  schemaFor,
  viewRowKeys,
  withoutContent,
} from '../db-query-helpers.ts'
import { parseStampRecordId } from '../tags-collection.ts'
import {
  fetchRowsByIds,
  isSqlBackedPagesAsync,
  partitionRowsByTrashAsync,
  querySqlPageDescendantsAsync,
  querySqlPageDirectChildrenIdsAsync,
} from './helpers.ts'
import type { DatabaseMutationHost, DeleteRecordsResult } from './types.ts'

export async function removeRecords(
  host: DatabaseMutationHost,
  path: string,
  query: CollectionListQuery = {},
): Promise<DeleteRecordsResult> {
  const split = splitResourcePath(path)
  if (!split) throw new Error(`cannot delete: ${normalizeCollectionPath(path)}`)
  const { collection, recordId } = split
  let effectiveQuery: CollectionListQuery = query
  if (recordId !== undefined) {
    const hasQ = typeof query.q === 'string' && query.q.trim().length > 0
    const hasFilter = Boolean(query.filter && Object.keys(query.filter).length > 0)
    const rawIds = Array.isArray(query.ids) ? query.ids.map(String).filter(Boolean) : []
    const conflictingIds = rawIds.length > 0 && (rawIds.length !== 1 || rawIds[0] !== recordId)
    if (hasQ || hasFilter || conflictingIds) {
      const err = new Error(
        `conflicting delete query for record path ${normalizeCollectionPath(path)}: do not combine single-record path with q, filter, or non-matching ids`,
      ) as Error & { status?: number }
      err.status = 400
      throw err
    }
    effectiveQuery = {
      ...query,
      ids: [recordId],
      q: undefined,
      filter: undefined,
    }
  }
  const spec = host.collection(collection)
  if (!spec) throw new Error(`unknown collection: ${collection}`)
  if (spec.path === DATA_COLLECTION_PATH) {
    const ids = (effectiveQuery.ids ?? []).map(String).filter(Boolean)
    const deleted: string[] = []
    for (const id of ids) {
      const stamp = parseStampRecordId(id)
      if (!stamp || stamp.collection === DATA_COLLECTION_PATH) continue
      await removeRecords(host, stamp.collection, { ids: [stamp.recordId], purge: effectiveQuery.purge })
      deleted.push(id)
    }
    return { kind: 'deleted' as const, path: spec.path, ids: deleted }
  }
  if (!spec.records?.delete || !spec.remove) throw new Error(`collection cannot delete: ${spec.path}`)
  if (!hasCollectionDeleteQuery(effectiveQuery)) throw new Error('delete requires ids, q, or filter')
  const schema = schemaFor(spec)
  const q = effectiveQuery.q ?? ''
  const filter = effectiveQuery.filter
  const listQuery: CollectionListQuery = { q, filter, ids: effectiveQuery.ids }
  const schemaFilter = typeof filter?.tag === 'string' && filter.tag !== '' ? filter.tag : ''
  if (schemaFilter && schema.fields.tag && spec.path !== TAGS_COLLECTION_PATH) {
    const stamped = await host.tags.stampedIdsAsync(spec.path, schemaFilter)
    if (!stamped.size) return { kind: 'deleted' as const, path: spec.path, ids: [] as string[] }
    listQuery.ids = effectiveQuery.ids?.length ? effectiveQuery.ids.filter((id) => stamped.has(id)) : [...stamped]
  }
  const directIdsOnly = Boolean(
    listQuery.ids?.length && !q && (!filter || Object.keys(filter).length === 0),
  )
  let targetRows: DbRecord[]
  let purgingTrash = false
  if (directIdsOnly) {
    const fetched = await fetchRowsByIds(spec, listQuery.ids!)
    const { live, trash } = await partitionRowsByTrashAsync(host, spec, fetched)
    purgingTrash = Boolean(effectiveQuery.purge && trash.length > 0)
    targetRows = effectiveQuery.purge ? (trash.length ? trash : live) : live
  } else if (effectiveQuery.purge) {
    const matchedTrash = await host.query.matchCollectionRows(spec, { ...listQuery, trash: true }, filter, q)
    purgingTrash = matchedTrash.length > 0
    targetRows = matchedTrash.length
      ? matchedTrash
      : await host.query.matchCollectionRows(spec, { ...listQuery, trash: false }, filter, q)
  } else {
    targetRows = await host.query.matchCollectionRows(spec, { ...listQuery, trash: false }, filter, q)
  }
  await host.tags.deletedIdsAsync(spec.path)
  await host.tags.ensureListCachedAsync()
  if (host.shares.hasSqlDriver()) await host.shares.listRecordsAsync(spec.path)
  const builtinTargetRows = targetRows.filter((row) => isBuiltinSkillOrTemplateRow(spec.path, row))
  if (builtinTargetRows.length > 0) {
    const builtinIds = builtinTargetRows.map((row) => String(row.id))
    const err = new Error(`cannot delete built-in read-only record: ${builtinIds.join(', ')}`) as Error & {
      status?: number
      code?: string
    }
    err.status = 403
    err.code = 'BUILTIN_READONLY'
    throw err
  }
  const direct = await host.visibleRecordsAsync(spec.path, targetRows, 'resource:delete')
  let matched = direct
  const parentKey = spec.schema.parentField || (schema.fields.parentId ? 'parentId' : '')
  const sqlBackedPages = Boolean(
    parentKey === 'parentId' &&
      spec.path === PAGES_COLLECTION_PATH &&
      direct.length > 0 &&
      (await isSqlBackedPagesAsync(host, String(direct[0]!.id))),
  )
  if (parentKey && direct.length) {
    if (sqlBackedPages) {
      const sqlDesc = await querySqlPageDescendantsAsync(host, direct.map((row) => String(row.id)))
      if (sqlDesc.length > 0) {
        const { live, trash } = await partitionRowsByTrashAsync(host, spec, sqlDesc)
        const pool = effectiveQuery.purge
          ? purgingTrash
            ? trash
            : (() => {
                const seen = new Set(trash.map((row) => String(row.id)))
                return [...trash, ...live.filter((row) => !seen.has(String(row.id)))]
              })()
          : live
        const allowedRows = await host.visibleRecordsAsync(spec.path, pool, 'resource:delete')
        const allowedIds = new Set(allowedRows.map((row) => String(row.id)))
        const descendants = collectCascadeDescendants(
          pool,
          direct.map((row) => String(row.id)),
          parentKey,
          (row) => allowedIds.has(String(row.id)),
        )
        if (descendants.length) matched = [...direct, ...descendants]
      }
    } else {
      let pool: DbRecord[]
      if (effectiveQuery.purge && purgingTrash) {
        pool = await host.query.loadCollectionRows(spec, { trash: true })
      } else {
        const livePool = await host.query.loadCollectionRows(spec, { trash: false })
        pool = livePool
        if (effectiveQuery.purge) {
          const trashPool = await host.query.loadCollectionRows(spec, { trash: true })
          const seenPool = new Set(trashPool.map((row) => String(row.id)))
          pool = [...trashPool, ...livePool.filter((row) => !seenPool.has(String(row.id)))]
        }
      }
      const allowedPoolRows = await host.visibleRecordsAsync(spec.path, pool, 'resource:delete')
      const allowedIds = new Set(allowedPoolRows.map((row) => String(row.id)))
      const descendants = collectCascadeDescendants(
        pool,
        direct.map((row) => String(row.id)),
        parentKey,
        (row) => allowedIds.has(String(row.id)),
      )
      if (descendants.length) matched = [...direct, ...descendants]
    }
  }
  const ids = [...new Set(matched.map((row) => row.id))]
  if (!ids.length) return { kind: 'deleted' as const, path: spec.path, ids }
  const hard = Boolean(effectiveQuery.purge) || HARD_DELETE_PATHS.has(spec.path)
  if (spec.path === AGENTS_COLLECTION_PATH) host.disposeSessionAgents(ids)
  await host.tags.withPrefetchedOverlaysAsync(
    matched.map((row) => ({ collection: spec.path, recordId: String(row.id ?? '') })),
    { tags: true, meta: true, banners: true, warmList: true },
    async () => {
      for (const row of matched) {
        const decorated = await host.decorateRecordAsync(spec, row)
        const rec = withoutContent(spec, host.withBanner(spec, decorated))
        const title = String(rec.title ?? rec.name ?? row.id).trim() || row.id
        await host.ctx.get('contentTurns')?.recordDelete(`${spec.path}/${row.id}`, title, rec)
      }
    },
  )
  if (!hard) {
    const detachedRows =
      spec.path === PLUGINS_COLLECTION_PATH ? matched.filter((row) => row.detached === true) : []
    const detachedIdSet = new Set(detachedRows.map((row) => String(row.id)))
    const normalIds = ids.filter((id) => !detachedIdSet.has(id))
    if (detachedRows.length) {
      await spec.remove({ ids: detachedRows.map((row) => String(row.id)) })
    }
    const at = Date.now()
    const collab = spec.path === PLUGINS_COLLECTION_PATH ? host.collabStore() : undefined
    const authForPlugin = spec.path === PLUGINS_COLLECTION_PATH ? host.authorization() : undefined
    const actor = authForPlugin ? await authForPlugin.currentActorAsync() : null
    const actorAccountId = actor?.accountId || currentAccountId()
    const actorWorkspaceId =
      actor?.workspaceId ||
      currentRequestWorkspaceId() ||
      String((await collab?.activeWorkspaceIdAsync?.()) ?? '').trim()
    if (normalIds.length > 0) {
      const isMember =
        spec.path === PLUGINS_COLLECTION_PATH && actorAccountId && actorWorkspaceId
          ? Boolean(await collab?.isMemberAsync?.(actorAccountId, actorWorkspaceId))
          : false
      for (const id of normalIds) {
        await host.tags.markDeletedAsync(spec.path, id, at)
        if (host.shares.hasSqlDriver()) await host.shares.revokeRecordAsync(spec.path, id)
        if (spec.path === PLUGINS_COLLECTION_PATH && isMember) {
          const installed = Boolean(await collab?.hasUserPluginInstallAsync?.(actorAccountId, actorWorkspaceId, id))
          if (installed) {
            await collab?.removeUserPluginInstallAsync?.(actorAccountId, actorWorkspaceId, id)
          }
        }
      }
    }
    if (ids.length >= 1 && ids.length <= 4 && !detachedRows.length) {
      const rev = Date.now()
      for (const row of matched) {
        const id = String(row.id ?? '')
        if (!id) continue
        const vis = await host.deltaBroadcastVisibilityAsync(spec.path, id, row)
        if (vis !== 'fallback') {
          host.bump(
            spec.path,
            { op: 'delete', collection: spec.path, recordId: id, rev },
            { privateDelta: vis === 'private' },
          )
        } else {
          host.bump(spec.path)
        }
      }
    } else {
      host.bump(spec.path)
    }
    const softWorkspaceId = resolveScopedWorkspaceId(host.ctx)
    for (const row of matched) {
      const title = String(row.title ?? row.name ?? row.id ?? '').trim()
      host.logMemberActivity({
        action: 'record.delete',
        collection: spec.path,
        recordId: String(row.id ?? ''),
        recordTitle: title,
        detail: detachedIdSet.has(String(row.id ?? '')) ? '移除独立快照副本' : '移入回收站',
      })
      host.emitMutation?.({
        op: 'delete',
        collection: spec.path,
        recordId: String(row.id ?? ''),
        workspaceId: softWorkspaceId,
        before: withoutContent(spec, row),
        hard: false,
      })
    }
    return { kind: 'deleted' as const, path: spec.path, ids, ...(normalIds.length ? { trash: true } : {}) }
  }
  await spec.remove({ ids })
  const driver = host.tags.ensureDriver()
  if (isEditorContentSpec(spec)) {
    for (const id of ids) {
      await deleteEditorContentAsync(driver, spec.path, String(id))
    }
  }
  // 彻底删除父记录后，系统级解绑所有因权限不足等原因幸存的子记录（清空 parentId 与 parent_record_id），杜绝死链接。
  if (parentKey && ids.length) {
    const authorization = host.authorization()
    const actor = authorization ? await authorization.currentActorAsync() : null
    const workspaceId = actor?.workspaceId || resolveScopedWorkspaceId(host.ctx)
    if (authorization && workspaceId) {
      await authorization.detachPurgedParentsAsync(workspaceId, spec.path, ids)
    }
    if (spec.update) {
      const purgedSet = new Set(ids.map(String))
      try {
        if (sqlBackedPages) {
          const orphanIds = await querySqlPageDirectChildrenIdsAsync(host, ids)
          for (const rowId of orphanIds) {
            await spec.update(rowId, { [parentKey]: '' })
          }
        } else {
          const remaining = await spec.list({})
          for (const row of remaining) {
            const rowId = String(row.id ?? '')
            if (!rowId || purgedSet.has(rowId)) continue
            const rowParent = String(row[parentKey] ?? '').trim()
            if (!rowParent || !purgedSet.has(rowParent)) continue
            await spec.update(rowId, { [parentKey]: '' })
          }
        }
      } catch {
        /* 部分只读/特殊集合不支持 update 时跳过 */
      }
    }
  }
  // 视图是硬删除：/views 只是 savedViews 现生成的一层行，删行必须连视图本体一起删，
  // 否则下一次列表/侧边栏拉取会把它原样吐回来（表现为「删掉的视图自己弹出来」）。
  if (spec.path === VIEWS_COLLECTION_PATH) {
    const viewCatalog = host.getViewCatalog()
    const keys = viewRowKeys(matched)
    if (viewCatalog?.remove && keys.length > 0) {
      const accountId = currentAccountId()
      const removeViews = async () => {
        for (const key of keys) {
          try {
            viewCatalog.remove?.(rowIdOfView(key.collection, key.viewId), accountId)
          } catch {
            /* 视图本体已不在（前端删视图时先走 /api/db/saved-views 整份覆盖） */
          }
        }
        await viewCatalog.flushAsync?.()
      }
      if (viewCatalog.runWithWarmedPolicyAsync) {
        await viewCatalog.runWithWarmedPolicyAsync(accountId, removeViews)
      } else {
        await removeViews()
      }
    }
  }
  for (const id of ids) {
    await host.tags.removeRecordAsync(spec.path, id)
    if (host.shares.hasSqlDriver()) await host.shares.revokeRecordAsync(spec.path, id)
    if (spec.path === PAGES_COLLECTION_PATH) {
      try {
        await host.revisions.deleteForRecordAsync(driver, id)
      } catch {
        /* ignore */
      }
    }
  }
  if (ids.length >= 1 && ids.length <= 4 && !parentKey && spec.path !== VIEWS_COLLECTION_PATH) {
    const rev = Date.now()
    for (const row of matched) {
      const id = String(row.id ?? '')
      if (!id) continue
      const vis = await host.deltaBroadcastVisibilityAsync(spec.path, id, row)
      if (vis !== 'fallback') {
        host.bump(
          spec.path,
          { op: 'delete', collection: spec.path, recordId: id, rev },
          { privateDelta: vis === 'private' },
        )
      } else {
        host.bump(spec.path)
      }
    }
  } else {
    host.bump(spec.path)
  }
  host.getRecycleAssets()?.()
  const hardWorkspaceId = resolveScopedWorkspaceId(host.ctx)
  for (const row of matched) {
    host.emitMutation?.({
      op: 'delete',
      collection: spec.path,
      recordId: String(row.id ?? ''),
      workspaceId: hardWorkspaceId,
      before: withoutContent(spec, row),
      hard: true,
    })
  }
  return { kind: 'deleted' as const, path: spec.path, ids }
}
