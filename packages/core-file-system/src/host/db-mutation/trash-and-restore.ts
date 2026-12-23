import { resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import {
  hasCollectionDeleteQuery,
  type CollectionListQuery,
  type CollectionSpec,
  type DbRecord,
} from '@biu/type-file-system'
import { PLUGINS_COLLECTION_PATH, normalizeCollectionPath } from '../../paths.ts'
import { isBuiltinReadOnlyRow } from '../access-policy.ts'
import { collectCascadeDescendants, schemaFor, splitPath } from '../db-query-helpers.ts'
import { fetchRowsByIds, partitionRowsByTrashAsync } from './helpers.ts'
import type { DatabaseMutationHost } from './types.ts'

export async function restoreRecords(
  host: DatabaseMutationHost,
  path: string,
  query: CollectionListQuery = {},
) {
  const parts = splitPath(path)
  if (parts.length !== 1) throw new Error(`cannot restore: ${normalizeCollectionPath(path)}`)
  const spec = host.collection(`/${parts[0]}`)
  if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
  if (!hasCollectionDeleteQuery(query)) throw new Error('restore requires ids, q, or filter')
  const directIdsOnly = Boolean(
    query.ids?.length && !(query.q ?? '') && (!query.filter || Object.keys(query.filter).length === 0),
  )
  const trashMatches = directIdsOnly
    ? (await partitionRowsByTrashAsync(host, spec, await fetchRowsByIds(spec, query.ids!))).trash
    : await host.query.matchCollectionRows(
        spec,
        { q: query.q ?? '', filter: query.filter, ids: query.ids, trash: true },
        query.filter,
        query.q ?? '',
      )
  const direct = await host.visibleRecordsAsync(spec.path, trashMatches, 'resource:restore')
  let matched = direct
  const schema = schemaFor(spec)
  const parentKey = spec.schema.parentField || (schema.fields.parentId ? 'parentId' : '')
  if (parentKey && direct.length) {
    const hidden = await host.tags.deletedIdsAsync(spec.path)
    if (hidden.size > direct.length) {
      const trashPool = (await partitionRowsByTrashAsync(host, spec, await fetchRowsByIds(spec, [...hidden]))).trash
      const allowedRestore = await host.visibleRecordsAsync(spec.path, trashPool, 'resource:restore')
      const allowedIds = new Set(allowedRestore.map((row) => String(row.id)))
      const metaBatch = await host.tags.recordMetasBatchAsync(
        spec.path,
        [...direct.map((row) => String(row.id)), ...trashPool.map((row) => String(row.id))],
      )
      const deletedAtOf = (id: string) => metaBatch.get(id)?.deletedAt ?? null
      const batchDeletedAt = new Map<string, number>()
      for (const row of direct) {
        const at = deletedAtOf(String(row.id))
        if (at != null) batchDeletedAt.set(String(row.id), at)
      }
      const descendants = collectCascadeDescendants(
        trashPool,
        direct.map((row) => String(row.id)),
        parentKey,
        (row, parentId) => {
          const childId = String(row.id)
          if (!allowedIds.has(childId)) return false
          const parentAt = batchDeletedAt.get(parentId)
          const childAt = deletedAtOf(childId)
          if (parentAt == null || childAt == null || childAt !== parentAt) return false
          batchDeletedAt.set(childId, childAt)
          return true
        },
      )
      if (descendants.length) matched = [...direct, ...descendants]
    }
  }
  const ids = [...new Set(matched.map((row) => row.id))]
  if (ids.length > 0) {
    for (const id of ids) await host.tags.restoreDeletedAsync(spec.path, id)
  }
  host.bump(spec.path)
  if (ids.length > 0 && host.emitMutation) {
    const workspaceId = resolveScopedWorkspaceId(host.ctx)
    for (const row of matched) {
      host.emitMutation({
        op: 'restore',
        collection: spec.path,
        recordId: String(row.id ?? ''),
        workspaceId,
        after: row,
      })
    }
  }
  return { kind: 'restored' as const, path: spec.path, ids }
}

export async function listTrashRecords(host: DatabaseMutationHost) {
  const deletedRows = await host.tags.listDeletedAsync()
  if (!deletedRows.length) return { kind: 'trash' as const, items: [] }

  // Batch-load records per collection (using shallow list for /pages so we never hydrate full editor_content bodies)
  const idsByCol = new Map<string, string[]>()
  for (const row of deletedRows) {
    let list = idsByCol.get(row.collection)
    if (!list) {
      list = []
      idsByCol.set(row.collection, list)
    }
    list.push(row.record_id)
  }

  const authorization = host.authorization()
  const actor = authorization ? await authorization.currentActorAsync() : null
  const recordMapByCol = new Map<string, Map<string, DbRecord>>()
  const preloadedCols: string[] = []

  try {
    for (const [col, ids] of idsByCol) {
      const spec = host.collection(col)
      if (!spec) continue
      if (authorization && actor) {
        await authorization.preloadCollectionAsync(actor.workspaceId, col, actor.accountId)
        preloadedCols.push(col)
      }
      const fetched = await fetchRowsByIds(spec, ids)
      const byId = new Map<string, DbRecord>()
      for (const rec of fetched) byId.set(String(rec.id), rec)
      recordMapByCol.set(col, byId)
    }

    const candidates: Array<{
      row: { collection: string; record_id: string; deleted_at: number }
      spec: CollectionSpec
      record: DbRecord
    }> = []

    for (const row of deletedRows) {
      const spec = host.collection(row.collection)
      if (!spec) continue
      const record = recordMapByCol.get(row.collection)?.get(row.record_id)
      if (!record) continue
      if (isBuiltinReadOnlyRow(row.collection, record)) continue
      if (authorization && actor) {
        const store = host.collabStore()
        const pluginTrash =
          row.collection === PLUGINS_COLLECTION_PATH &&
          Boolean(await store?.isMemberAsync?.(actor.accountId, actor.workspaceId))
        const dec = pluginTrash
          ? { allowed: true }
          : await authorization.authorizeAsync(actor, 'resource:read', {
              type: 'record',
              workspaceId: actor.workspaceId,
              collection: row.collection,
              recordId: row.record_id,
            })
        if (!dec.allowed) {
          continue
        }
      } else if (!(await host.access.isRecordInWorkspaceAsync(row.collection, row.record_id))) {
        continue
      }
      candidates.push({ row, spec, record })
    }

    const buildItemsAsync = async () =>
      Promise.all(
        candidates.map(async ({ row, spec, record }) => {
          const decorated = await host.decorateRecordAsync(spec, record)
          const title = String(decorated.title ?? decorated.name ?? record.id).trim() || record.id
          return {
            id: record.id,
            path: `${spec.path}/${record.id}`,
            collection: spec.path,
            collectionLabel: spec.label ?? spec.id,
            title,
            deletedAt: row.deleted_at,
          }
        }),
      )

    const items =
      candidates.length > 0
        ? await host.tags.withPrefetchedOverlaysAsync(
            candidates.map(({ row }) => ({ collection: row.collection, recordId: row.record_id })),
            { tags: true, meta: true, warmList: true },
            buildItemsAsync,
          )
        : await buildItemsAsync()
    return { kind: 'trash' as const, items }
  } finally {
    if (authorization && actor) {
      for (const col of preloadedCols) {
        authorization.releaseCollection(actor.workspaceId, col, actor.accountId)
      }
    }
  }
}
