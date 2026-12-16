import type { SqlDriverPort } from '@biu/host-runtime/ports'
import {
  createSqlParams,
  executeBatchInsert,
  executeNativeOrFallback,
  queryNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import { recordSandboxFileNames } from '@biu/type-file-system/record-views'
import { VIEWS_COLLECTION_PATH, normalizeCollectionPath } from '../../paths.ts'
import { stripTransientFields } from './patch.ts'
import { bucketKey, viewRecordId, type StoredView, type ViewRow } from './types.ts'

export async function queryWorkspaceViewRows(driver: SqlDriverPort, workspaceId: string): Promise<ViewRow[]> {
  const p = createSqlParams(driver.dialect)
  const whereSql = workspaceId ? ` WHERE workspace_id = ${p.add(workspaceId)}` : ''
  return queryNativeOrFallback<ViewRow>(
    driver,
    `SELECT workspace_id, collection, view_id, payload_json, revision FROM saved_views${whereSql}`,
    p.params,
  )
}

export function applyHydratedRowsToMap(
  byPath: Map<string, StoredView[]>,
  rows: ViewRow[],
  onlyWorkspaceId?: string,
) {
  if (onlyWorkspaceId) {
    const prefix = `${onlyWorkspaceId}\t`
    for (const key of [...byPath.keys()]) {
      if (key.startsWith(prefix)) byPath.delete(key)
    }
  }
  for (const row of rows) {
    const workspaceId = onlyWorkspaceId ?? String(row.workspace_id ?? '')
    const collection = normalizeCollectionPath(row.collection)
    if (!collection || collection === '/' || collection === VIEWS_COLLECTION_PATH) continue
    let parsed: StoredView | null = null
    try {
      parsed = JSON.parse(row.payload_json) as StoredView
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const id = String(parsed.id ?? row.view_id ?? '').trim()
    const name = String(parsed.name ?? id).trim()
    if (!id) continue
    const cleaned: StoredView = {
      ...parsed,
      id,
      name,
      locked: Boolean(parsed.locked || (parsed as { protection?: unknown }).protection === 'locked'),
      revision: Math.max(1, Number(row.revision ?? parsed.revision) || 1),
    }
    delete (cleaned as Record<string, unknown>).protection
    delete (cleaned as Record<string, unknown>).scope
    delete (cleaned as Record<string, unknown>).builtin
    const key = bucketKey(workspaceId, collection)
    const list = byPath.get(key) ?? []
    list.push(cleaned)
    byPath.set(key, list)
  }
}

export async function persistDeltaWithDriverAsync(
  driver: SqlDriverPort,
  collectionPath: string,
  upserted: StoredView[],
  removedKeys: string[],
  workspaceId: string,
): Promise<void> {
  const path = normalizeCollectionPath(collectionPath)
  const now = Date.now()
  await driver.transaction(async (tx) => {
    for (const view of upserted) {
      const id = String(view.id ?? '').trim()
      if (!id) continue
      const rev = Math.max(1, Number(view.revision) || 1)
      const storedPayload = stripTransientFields({ ...view, revision: rev })
      const pUp = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `INSERT INTO saved_views (workspace_id, collection, view_id, payload_json, updated_at, revision)
         VALUES (${pUp.add(workspaceId)}, ${pUp.add(path)}, ${pUp.add(id)}, ${pUp.add(JSON.stringify(storedPayload))}, ${pUp.add(now)}, ${pUp.add(rev)})
         ON CONFLICT(workspace_id, collection, view_id) DO UPDATE SET
           payload_json = EXCLUDED.payload_json,
           updated_at = EXCLUDED.updated_at,
           revision = EXCLUDED.revision`,
        pUp.params,
      )
      const recId = viewRecordId(path, id)
      if (recId) {
        const pDel = createSqlParams(tx.dialect)
        await executeNativeOrFallback(
          tx,
          `DELETE FROM content_refs WHERE collection = ${pDel.add(VIEWS_COLLECTION_PATH)} AND record_id = ${pDel.add(recId)} AND source = 'view-detail'`,
          pDel.params,
        )
        const refNames = [...new Set(recordSandboxFileNames({ views: view.detailViews, propViews: view.detailPropViews }))]
        if (refNames.length > 0) {
          await executeBatchInsert(tx, {
            table: 'content_refs',
            columns: ['collection', 'record_id', 'name', 'source'],
            rows: refNames,
            mapRow: (name) => [VIEWS_COLLECTION_PATH, recId, name, 'view-detail'],
            conflictColumns: ['collection', 'record_id', 'name', 'source'],
            onConflict: 'nothing',
          })
        }
      }
    }
    for (const rawId of removedKeys) {
      const viewId = String(rawId ?? '').trim()
      if (!viewId) continue
      const pDel = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `DELETE FROM saved_views WHERE workspace_id = ${pDel.add(workspaceId)} AND collection = ${pDel.add(path)} AND view_id = ${pDel.add(viewId)}`,
        pDel.params,
      )
      const recId = viewRecordId(path, viewId)
      if (recId) {
        const pDelRef = createSqlParams(tx.dialect)
        await executeNativeOrFallback(
          tx,
          `DELETE FROM content_refs WHERE collection = ${pDelRef.add(VIEWS_COLLECTION_PATH)} AND record_id = ${pDelRef.add(recId)} AND source = 'view-detail'`,
          pDelRef.params,
        )
      }
    }
  })
}
