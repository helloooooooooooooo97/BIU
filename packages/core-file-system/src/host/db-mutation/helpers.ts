import {
  createSqlParams,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
  sqlBatchChunkSize,
} from '@biu/host-storage/sql-portable'
import {
  isAssignableRecordId,
  type CollectionSpec,
  type DbRecord,
} from '@biu/type-file-system'
import { PAGES_COLLECTION_PATH } from '../../paths.ts'
import {
  isEditorContentSpec,
  partitionCollectionRowsByTrashAsync,
  splitPath,
} from '../db-query-helpers.ts'
import { unusedRecordId } from '../schema-coerce.ts'
import type { DatabaseMutationHost } from './types.ts'

export async function getRecordShallow(spec: CollectionSpec, id: string): Promise<DbRecord | null> {
  if (isEditorContentSpec(spec) && spec.path === PAGES_COLLECTION_PATH && spec.listPage) {
    const rows = await spec.list({ ids: [id] })
    const hit = rows.find((row) => row.id === id)
    if (hit) return hit
  }
  return (await spec.get(id)) ?? null
}

export async function fetchRowsByIds(spec: CollectionSpec, rawIds: string[]): Promise<DbRecord[]> {
  const uniqueIds = [...new Set(rawIds.map(String).filter(Boolean))]
  if (!uniqueIds.length) return []
  if (spec.path === PAGES_COLLECTION_PATH && spec.listPage) {
    const rows = await spec.list({ ids: uniqueIds })
    const idSet = new Set(uniqueIds)
    return rows.filter((row) => idSet.has(String(row.id)))
  }
  if (typeof spec.get === 'function') {
    const fetched = await Promise.all(uniqueIds.map((id) => spec.get(id)))
    return fetched.filter((row): row is DbRecord => Boolean(row))
  }
  const idSet = new Set(uniqueIds)
  const rows = await spec.list({ ids: uniqueIds })
  return rows.filter((row) => idSet.has(String(row.id)))
}

export async function partitionRowsByTrashAsync(
  host: DatabaseMutationHost,
  spec: CollectionSpec,
  rows: DbRecord[],
): Promise<{ live: DbRecord[]; trash: DbRecord[] }> {
  const deleted = await host.tags.deletedIdsAsync(spec.path)
  return partitionCollectionRowsByTrashAsync(spec.path, rows, deleted, host.collabStore())
}

export async function isSqlBackedPagesAsync(host: DatabaseMutationHost, sampleId: string): Promise<boolean> {
  if (!sampleId) return false
  const driver = host.tags.ensureDriver()
  try {
    const p = createSqlParams(driver.dialect)
    const hit = await queryOneNativeOrFallback(driver, `SELECT 1 FROM pages WHERE id = ${p.add(sampleId)} LIMIT 1`, p.params)
    return Boolean(hit)
  } catch {
    return false
  }
}

export async function querySqlPageDescendantsAsync(host: DatabaseMutationHost, rootIds: string[]): Promise<DbRecord[]> {
  if (!rootIds.length) return []
  const driver = host.tags.ensureDriver()
  const visited = new Set<string>(rootIds.map(String))
  let frontier = [...visited]
  const found: DbRecord[] = []
  const chunkSize = sqlBatchChunkSize(driver, { pg: 2000, sqlite: 200 })
  while (frontier.length > 0) {
    const nextFrontier: string[] = []
    for (let i = 0; i < frontier.length; i += chunkSize) {
      const chunk = frontier.slice(i, i + chunkSize)
      const p = createSqlParams(driver.dialect)
      const inClause = p.inList(chunk)
      const rows = await queryNativeOrFallback<{
        id: string
        title: string
        parent_id: string | null
        depends_on_json: string
        emoji: string
        created_at: number
        updated_at: number
      }>(
        driver,
        `SELECT id, title, parent_id, depends_on_json, emoji, created_at, updated_at
         FROM pages WHERE parent_id ${inClause}`,
        p.params,
      )
      for (const r of rows) {
        if (visited.has(r.id)) continue
        visited.add(r.id)
        nextFrontier.push(r.id)
        let dependsOn: string[] = []
        try {
          const parsed = JSON.parse(r.depends_on_json || '[]')
          if (Array.isArray(parsed)) dependsOn = parsed.map(String)
        } catch {
          dependsOn = []
        }
        found.push({
          id: r.id,
          title: r.title,
          parentId: r.parent_id ?? null,
          dependsOn,
          emoji: r.emoji ?? '',
          createdAt: Number(r.created_at) || 0,
          updatedAt: Number(r.updated_at) || 0,
        })
      }
    }
    frontier = nextFrontier
  }
  return found
}

export async function querySqlPageDirectChildrenIdsAsync(
  host: DatabaseMutationHost,
  parentIds: string[],
): Promise<string[]> {
  if (!parentIds.length) return []
  const driver = host.tags.ensureDriver()
  const out: string[] = []
  const purgedSet = new Set(parentIds.map(String))
  const chunkSize = sqlBatchChunkSize(driver, { pg: 2000, sqlite: 200 })
  for (let i = 0; i < parentIds.length; i += chunkSize) {
    const chunk = parentIds.slice(i, i + chunkSize)
    const p = createSqlParams(driver.dialect)
    const inClause = p.inList(chunk)
    const rows = await queryNativeOrFallback<{ id: string }>(
      driver,
      `SELECT id FROM pages WHERE parent_id ${inClause}`,
      p.params,
    )
    for (const r of rows) {
      if (r.id && !purgedSet.has(r.id)) out.push(r.id)
    }
  }
  return out
}

/**
 * Keep the actor's RBAC collection scan alive for the whole mutation lifecycle (assert → write → decorate →
 * refreshContentRefs) so `resource_policies` is read once instead of after every refCount drop to zero.
 * Authorization writes (attach / move) still drop the scan themselves, so this never serves stale grants.
 */
export async function withCollectionPreload<T>(
  host: DatabaseMutationHost,
  collection: string,
  run: () => Promise<T>,
): Promise<T> {
  const authorization = host.authorization()
  if (!authorization || typeof authorization.releaseCollection !== 'function') {
    return run()
  }
  const actor = await authorization.currentActorAsync()
  if (!actor) return run()
  await authorization.preloadCollectionAsync(actor.workspaceId, collection, actor.accountId)
  try {
    return await run()
  } finally {
    authorization.releaseCollection(actor.workspaceId, collection, actor.accountId)
  }
}

export async function runInLocalWriteTx<T>(host: DatabaseMutationHost, fn: () => Promise<T>): Promise<T> {
  const driver = host.tags.ensureDriver()
  if (driver.dialect === 'sqlite') {
    return driver.transaction(async () => fn())
  }
  return fn()
}

export function mutationCollection(host: DatabaseMutationHost, path: string): CollectionSpec | undefined {
  const parts = splitPath(path)
  if (!parts.length || parts[0] === 'data') return undefined
  return host.collection(`/${parts[0]}`)
}

export async function withCreateRecordId(
  spec: CollectionSpec,
  patch: Record<string, unknown>,
  requested: string,
): Promise<Record<string, unknown>> {
  if (spec.records?.allocateId === false) {
    return isAssignableRecordId(requested) ? { ...patch, id: requested } : patch
  }
  return { ...patch, id: await unusedRecordId(spec, requested) }
}
