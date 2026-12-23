import type { SqlDriverPort } from '@biu/host-runtime/ports'
import {
  createSqlParams,
  executeBatchInsert,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
  sqlBatchChunkSize,
} from '@biu/host-storage/sql-portable'
import {
  isEmptySchemaValue,
  normalizeSchemaValue,
  type CollectionSchemaPack,
  type SchemaFieldValue,
} from '@biu/type-file-system'
import { parseStoredBanner, type PageBanner } from '../../page-banner.ts'
import { parseTagFlatColumnKey } from '../../query-logic.ts'
import { strategyForField } from '../../shared/group-strategies.ts'
import { retainArchivedSchemaValue } from '../../shared/tag-value-compat.ts'
import { parseMetaRow, type RawRecordMetaRow, type RecordMetaSnapshot } from '../record-meta-store.ts'
import { deletedIdsAsync } from './deleted-state.ts'
import { ensureGroupIndexTablesAsync, indexRecordInTxAsync } from './schema-ensure.ts'
import {
  BATCH_IN_CHUNK,
  buildAttrIndexRows,
  type OverlayPrefetchFrame,
  type TagStoreState,
} from './types.ts'

export async function recordTagsBatchAsync(
  state: TagStoreState,
  collection: string,
  recordIds: readonly string[],
): Promise<Map<string, SchemaFieldValue | null>> {
  const out = new Map<string, SchemaFieldValue | null>()
  const unique = [...new Set(recordIds.filter(Boolean))]
  if (!unique.length) return out
  const asyncFrame = state.asyncPrefetchAls.getStore()
  const missing: string[] = []
  for (const id of unique) {
    const key = `${collection}\0${id}`
    if (asyncFrame?.tags && asyncFrame.tags.has(key)) {
      out.set(id, asyncFrame.tags.get(key) ?? null)
    } else {
      out.set(id, null)
      missing.push(id)
    }
  }
  if (!missing.length) return out
  const driver = state.ensureDriver()
  const chunkSize = sqlBatchChunkSize(driver, 'unbounded-pg', BATCH_IN_CHUNK)
  for (let i = 0; i < missing.length; i += chunkSize) {
    const slice = missing.slice(i, i + chunkSize)
    const p = createSqlParams(driver.dialect)
    const colPh = p.add(collection)
    const inClause = p.inList(slice)
    const rows = await queryNativeOrFallback<{ record_id: string; tag_json: string }>(
      driver,
      `SELECT record_id, tag_json FROM tag_record_values WHERE collection = ${colPh} AND record_id ${inClause}`,
      p.params,
    )
    for (const row of rows) {
      out.set(row.record_id, normalizeSchemaValue(row.tag_json))
    }
  }
  if (asyncFrame?.shared && asyncFrame.tags) {
    for (const id of missing) {
      asyncFrame.tags.set(`${collection}\0${id}`, out.get(id) ?? null)
    }
  }
  return out
}

export async function recordMetasBatchAsync(
  state: TagStoreState,
  collection: string,
  recordIds: readonly string[],
): Promise<Map<string, RecordMetaSnapshot | null>> {
  const out = new Map<string, RecordMetaSnapshot | null>()
  const unique = [...new Set(recordIds.filter(Boolean))]
  if (!unique.length) return out
  const asyncFrame = state.asyncPrefetchAls.getStore()
  const missing: string[] = []
  for (const id of unique) {
    const key = `${collection}\0${id}`
    if (asyncFrame?.meta && asyncFrame.meta.has(key)) {
      out.set(id, asyncFrame.meta.get(key) ?? null)
    } else {
      out.set(id, null)
      missing.push(id)
    }
  }
  if (!missing.length) return out
  const driver = state.ensureDriver()
  await state.metaStore.ensureTablesAsync(driver)
  const chunkSize = sqlBatchChunkSize(driver, 'unbounded-pg', BATCH_IN_CHUNK)
  for (let i = 0; i < missing.length; i += chunkSize) {
    const slice = missing.slice(i, i + chunkSize)
    const p = createSqlParams(driver.dialect)
    const colPh = p.add(collection)
    const inClause = p.inList(slice)
    const rows = await queryNativeOrFallback<RawRecordMetaRow & { record_id: string }>(
      driver,
      `SELECT record_id, emoji, sort_order, tags_json, created_by_json, updated_by_json, deleted_at
       FROM record_meta WHERE collection = ${colPh} AND record_id ${inClause}`,
      p.params,
    )
    for (const row of rows) {
      out.set(row.record_id, parseMetaRow(row))
    }
  }
  if (asyncFrame?.shared && asyncFrame.meta) {
    for (const id of missing) {
      asyncFrame.meta.set(`${collection}\0${id}`, out.get(id) ?? null)
    }
  }
  return out
}

export async function recordBannersBatchAsync(
  state: TagStoreState,
  collection: string,
  recordIds: readonly string[],
): Promise<Map<string, PageBanner | null>> {
  const out = new Map<string, PageBanner | null>()
  const unique = [...new Set(recordIds.filter(Boolean))]
  if (!unique.length) return out
  const asyncFrame = state.asyncPrefetchAls.getStore()
  const missing: string[] = []
  for (const id of unique) {
    const key = `${collection}\0${id}`
    if (asyncFrame?.banners && asyncFrame.banners.has(key)) {
      out.set(id, asyncFrame.banners.get(key) ?? null)
    } else {
      out.set(id, null)
      missing.push(id)
    }
  }
  if (!missing.length) return out
  const driver = state.ensureDriver()
  const chunkSize = sqlBatchChunkSize(driver, 'unbounded-pg', BATCH_IN_CHUNK)
  for (let i = 0; i < missing.length; i += chunkSize) {
    const slice = missing.slice(i, i + chunkSize)
    const p = createSqlParams(driver.dialect)
    const colPh = p.add(collection)
    const inClause = p.inList(slice)
    const rows = await queryNativeOrFallback<{ record_id: string; kind?: string; html?: string }>(
      driver,
      `SELECT record_id, kind, html FROM record_banners WHERE collection = ${colPh} AND record_id ${inClause}`,
      p.params,
    )
    for (const row of rows) {
      if (typeof row.html === 'string' && row.html.trim()) {
        out.set(row.record_id, parseStoredBanner(row.kind, row.html))
      }
    }
  }
  if (asyncFrame?.shared && asyncFrame.banners) {
    for (const id of missing) {
      asyncFrame.banners.set(`${collection}\0${id}`, out.get(id) ?? null)
    }
  }
  return out
}

/**
 * Async request-isolated prefetch of `tag_record_values`, `record_meta`, `record_banners`,
 * plus optional warming of `tags` list cache & `deletedIds` cache so synchronous overlay /
 * decoration passes run with zero N+1 queries on SQLite.
 */
export async function withPrefetchedOverlaysAsync<T>(
  state: TagStoreState,
  ensureListCached: () => Promise<CollectionSchemaPack[]>,
  pairs: ReadonlyArray<{ collection: string; recordId: string }>,
  opts: {
    tags?: boolean
    meta?: boolean
    banners?: boolean
    warmList?: boolean
    warmDeletedCollections?: readonly string[]
    sharedScope?: boolean
  },
  fn: () => T | Promise<T>,
): Promise<T> {
  if (opts.warmList && state.hasSqlDriver()) {
    await ensureListCached()
  }
  if (opts.warmDeletedCollections?.length && state.hasSqlDriver()) {
    const cols = [...new Set(opts.warmDeletedCollections.filter(Boolean))]
    await Promise.all(cols.map((col) => deletedIdsAsync(state, col)))
  }
  const parent = state.asyncPrefetchAls.getStore()
  if (opts.sharedScope && (!pairs.length || (!opts.tags && !opts.meta && !opts.banners))) {
    if (parent?.shared) return fn()
    const sharedFrame: OverlayPrefetchFrame = {
      tags: parent?.tags ? new Map(parent.tags) : new Map(),
      meta: parent?.meta ? new Map(parent.meta) : new Map(),
      banners: parent?.banners ? new Map(parent.banners) : new Map(),
      shared: true,
    }
    return state.asyncPrefetchAls.run(sharedFrame, fn)
  }
  if (!pairs.length || (!opts.tags && !opts.meta && !opts.banners)) {
    return fn()
  }
  const byCol = new Map<string, string[]>()
  for (const pair of pairs) {
    if (!pair.collection || !pair.recordId) continue
    let list = byCol.get(pair.collection)
    if (!list) {
      list = []
      byCol.set(pair.collection, list)
    }
    list.push(pair.recordId)
  }
  if (!byCol.size) return fn()
  const reuseParent = Boolean(parent?.shared)
  const frame: OverlayPrefetchFrame = reuseParent
    ? parent!
    : {
        tags: parent?.tags ? new Map(parent.tags) : undefined,
        meta: parent?.meta ? new Map(parent.meta) : undefined,
        banners: parent?.banners ? new Map(parent.banners) : undefined,
        ...(opts.sharedScope ? { shared: true } : {}),
      }
  if (opts.tags) {
    const map = frame.tags ?? new Map<string, SchemaFieldValue | null>()
    for (const [col, ids] of byCol) {
      const missingIds = ids.filter((id) => !map.has(`${col}\0${id}`))
      if (!missingIds.length) continue
      const batch = await recordTagsBatchAsync(state, col, missingIds)
      for (const [id, val] of batch) map.set(`${col}\0${id}`, val)
    }
    frame.tags = map
  }
  if (opts.meta) {
    const map = frame.meta ?? new Map<string, RecordMetaSnapshot | null>()
    for (const [col, ids] of byCol) {
      const missingIds = ids.filter((id) => !map.has(`${col}\0${id}`))
      if (!missingIds.length) continue
      const batch = await recordMetasBatchAsync(state, col, missingIds)
      for (const [id, val] of batch) map.set(`${col}\0${id}`, val)
    }
    frame.meta = map
  }
  if (opts.banners) {
    const map = frame.banners ?? new Map<string, PageBanner | null>()
    for (const [col, ids] of byCol) {
      const missingIds = ids.filter((id) => !map.has(`${col}\0${id}`))
      if (!missingIds.length) continue
      const batch = await recordBannersBatchAsync(state, col, missingIds)
      for (const [id, val] of batch) map.set(`${col}\0${id}`, val)
    }
    frame.banners = map
  }
  if (reuseParent) return fn()
  return state.asyncPrefetchAls.run(frame, fn)
}

export async function recordTagAsync(
  state: TagStoreState,
  collection: string,
  recordId: string,
): Promise<SchemaFieldValue | null> {
  const key = `${collection}\0${recordId}`
  const asyncFrame = state.asyncPrefetchAls.getStore()
  if (asyncFrame?.tags && asyncFrame.tags.has(key)) {
    return asyncFrame.tags.get(key) ?? null
  }
  const driver = state.ensureDriver()
  const p = createSqlParams(driver.dialect)
  const row = await queryOneNativeOrFallback<{ tag_json: string }>(
    driver,
    `SELECT tag_json FROM tag_record_values WHERE collection = ${p.add(collection)} AND record_id = ${p.add(recordId)}`,
    p.params,
  )
  if (!row) return null
  return normalizeSchemaValue(row.tag_json)
}

export async function writeRecordTagInternalAsync(
  state: TagStoreState,
  driver: SqlDriverPort,
  collection: string,
  recordId: string,
  tag: unknown,
  title: string,
  packs: CollectionSchemaPack[],
  skipStatsInvalidate: boolean,
): Promise<SchemaFieldValue> {
  const value = retainArchivedSchemaValue(tag, packs)
  const packsById = new Map(packs.map((pack) => [pack.id, pack]))
  const attrRows = buildAttrIndexRows(collection, recordId, value)
  const empty = isEmptySchemaValue(value)
  await ensureGroupIndexTablesAsync(state, driver)

  await driver.transaction(async (tx) => {
    if (empty) {
      const pDel = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `DELETE FROM tag_record_values WHERE collection = ${pDel.add(collection)} AND record_id = ${pDel.add(recordId)}`,
        pDel.params,
      )
      await indexRecordInTxAsync(tx, collection, recordId, title, [])
    } else {
      const pUp = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `INSERT INTO tag_record_values (collection, record_id, tag_json)
         VALUES (${pUp.add(collection)}, ${pUp.add(recordId)}, ${pUp.add(JSON.stringify(value))})
         ON CONFLICT(collection, record_id) DO UPDATE SET tag_json = EXCLUDED.tag_json`,
        pUp.params,
      )
      const stampIds = [...new Set(value.tags.map((id) => String(id).trim()).filter(Boolean))]
      await indexRecordInTxAsync(tx, collection, recordId, title, stampIds)
    }

    const pAttrDel = createSqlParams(tx.dialect)
    await executeNativeOrFallback(
      tx,
      `DELETE FROM tag_attr_index WHERE collection = ${pAttrDel.add(collection)} AND record_id = ${pAttrDel.add(recordId)}`,
      pAttrDel.params,
    )
    if (attrRows.length > 0) {
      await executeBatchInsert(tx, {
        table: 'tag_attr_index',
        columns: ['collection', 'pack_id', 'field_key', 'record_id', 'val_text', 'val_num'],
        rows: attrRows,
        conflictColumns: ['collection', 'pack_id', 'field_key', 'record_id'],
        updateColumns: ['val_text', 'val_num'],
      })
    }

    const pFields = createSqlParams(tx.dialect)
    const indexedFields = await queryNativeOrFallback<{ field: string }>(
      tx,
      `SELECT field FROM tag_group_fields WHERE collection = ${pFields.add(collection)}`,
      pFields.params,
    )
    if (indexedFields.length > 0) {
      const pGrpDel = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `DELETE FROM tag_group_values WHERE collection = ${pGrpDel.add(collection)} AND record_id = ${pGrpDel.add(recordId)}`,
        pGrpDel.params,
      )
      const groupRows: Array<[string, string, string, string]> = []
      for (const { field } of indexedFields) {
        const parsed = parseTagFlatColumnKey(field)
        if (!parsed) continue
        if (!value.tags.includes(parsed.packId)) continue
        const spec = packsById.get(parsed.packId)?.fields.find((item) => item.key === parsed.fieldKey && !item.deleted)
        const strategy = spec && strategyForField(spec)
        if (!spec || !strategy) continue
        const values = strategy.bucketOf({ id: recordId, tag: value }, { fieldKey: field, groupBy: field, field: spec })
        for (const val of values) {
          if (val !== '') groupRows.push([collection, field, recordId, val])
        }
      }
      if (groupRows.length > 0) {
        await executeBatchInsert(tx, {
          table: 'tag_group_values',
          columns: ['collection', 'field', 'record_id', 'value'],
          rows: groupRows,
          conflictColumns: ['collection', 'field', 'record_id', 'value'],
          onConflict: 'nothing',
        })
      }
    }
  })

  if (!skipStatsInvalidate) state.invalidateStatsCache()
  state.invalidatePrefetchKey(collection, recordId, 'tags')
  return value
}

export async function removeRecordAsync(
  state: TagStoreState,
  collection: string,
  recordId: string,
): Promise<void> {
  const driver = state.ensureDriver()
  await ensureGroupIndexTablesAsync(state, driver)
  await driver.transaction(async (tx) => {
    for (const table of [
      'tag_stamps',
      'tag_record_values',
      'tag_attr_index',
      'tag_group_values',
      'record_meta',
      'record_banners',
      'content_refs',
      'block_refs',
    ]) {
      const p = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `DELETE FROM ${table} WHERE collection = ${p.add(collection)} AND record_id = ${p.add(recordId)}`,
        p.params,
      )
    }
  })
  state.deletedRev += 1
  state.deletedIdsCache.clear()
  state.invalidateStatsCache()
  state.invalidatePrefetchKey(collection, recordId, 'both')
}
