import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import {
  createSqlParams,
  executeBatchInsert,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
  sqlBatchChunkSize,
} from '@biu/host-storage/sql-portable'
import { normalizeSchemaValue, type CollectionSchemaPack } from '@biu/type-file-system'
import { parseTagFlatColumnKey } from '../../query-logic.ts'
import { strategyForField } from '../../shared/group-strategies.ts'
import { getAsync, listAsync } from './catalog.ts'
import { ensureGroupIndexTablesAsync } from './schema-ensure.ts'
import {
  BATCH_IN_CHUNK,
  type StampRow,
  type TagStamp,
  type TagStoreState,
} from './types.ts'

export async function observedFieldOptionsAsync(
  state: TagStoreState,
  tagId: string,
  limit = 20,
): Promise<Record<string, string[]>> {
  const driver = state.ensureDriver()
  const want = String(tagId ?? '').trim()
  if (!want) return {}
  const wsScope = currentRequestWorkspaceId().trim()
  const cacheKey = `${wsScope}\0${want}\0${limit}`
  const cached = state.observedOptionsCache.get(cacheKey)
  if (cached && cached.version === state.statsVersion) return cached.data
  const pack = await getAsync(state, want)
  if (!pack) return {}
  const selectFields = pack.fields.filter(
    (f) => !f.deleted && (f.type === 'select' || f.type === 'multi-select') && !f.enum?.length,
  )
  if (!selectFields.length) return {}
  await ensureGroupIndexTablesAsync(state, driver)
  const multiKeys = new Set(selectFields.filter((f) => f.type === 'multi-select').map((f) => f.key))
  const keys = selectFields.map((f) => f.key)
  const p = createSqlParams(driver.dialect)
  const packPh = p.add(want)
  const keyIn = p.inList(keys)
  const rows = await queryNativeOrFallback<{ field_key: string; val_text: string; cnt: number | bigint }>(
    driver,
    `SELECT field_key, val_text, COUNT(*) AS cnt
     FROM tag_attr_index
     WHERE pack_id = ${packPh} AND field_key ${keyIn} AND trim(val_text) != ''
     GROUP BY field_key, val_text`,
    p.params,
  )
  const counts = new Map<string, Map<string, number>>()
  for (const row of rows) {
    const n = Number(row.cnt) || 0
    if (n <= 0) continue
    const vals = multiKeys.has(row.field_key) ? row.val_text.split(', ') : [row.val_text]
    for (const rawItem of vals) {
      const text = rawItem.trim()
      if (!text) continue
      let map = counts.get(row.field_key)
      if (!map) {
        map = new Map()
        counts.set(row.field_key, map)
      }
      map.set(text, (map.get(text) ?? 0) + n)
    }
  }
  const out: Record<string, string[]> = {}
  for (const [key, map] of counts) {
    const sorted = [...map.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, limit)
      .map(([val]) => val)
    if (sorted.length) out[key] = sorted
  }
  state.observedOptionsCache.set(cacheKey, { version: state.statsVersion, data: out })
  return out
}

export async function filledFieldCountsAsync(state: TagStoreState): Promise<Record<string, Record<string, number>>> {
  const driver = state.ensureDriver()
  const wsScope = currentRequestWorkspaceId().trim()
  const cached = state.filledCountsCache.get(wsScope)
  if (cached && cached.version === state.statsVersion) return cached.data
  const packs = await listAsync(state)
  await ensureGroupIndexTablesAsync(state, driver)
  const live = new Map(
    packs.map((pack) => [
      pack.id,
      new Set(pack.fields.filter((field) => !field.deleted).map((field) => field.key)),
    ]),
  )
  const rows = await queryNativeOrFallback<{ pack_id: string; field_key: string; cnt: number | bigint }>(
    driver,
    `SELECT a.pack_id, a.field_key, COUNT(*) AS cnt
     FROM tag_attr_index a
     WHERE trim(a.val_text) != ''
       AND NOT EXISTS (
         SELECT 1 FROM record_meta m
         WHERE m.collection = a.collection AND m.record_id = a.record_id AND m.deleted_at > 0
       )
     GROUP BY a.pack_id, a.field_key`,
  )
  const out: Record<string, Record<string, number>> = {}
  for (const row of rows) {
    const keep = live.get(row.pack_id)
    if (keep && !keep.has(row.field_key)) continue
    const n = Number(row.cnt) || 0
    if (n <= 0) continue
    const counts = (out[row.pack_id] ??= {})
    counts[row.field_key] = n
  }
  state.filledCountsCache.set(wsScope, { version: state.statsVersion, data: out })
  return out
}

export async function ensureGroupIndexAsync(
  state: TagStoreState,
  collection: string,
  field: string,
): Promise<boolean> {
  const driver = state.ensureDriver()
  const parsed = parseTagFlatColumnKey(field)
  const pack = parsed ? await getAsync(state, parsed.packId) : null
  const spec = parsed && pack?.fields.find((item) => item.key === parsed.fieldKey && !item.deleted)
  const strategy = spec && strategyForField(spec)
  if (!spec || !strategy || !['select', 'multi-select', 'tag', 'person', 'ref', 'multi-ref'].includes(strategy.kind)) {
    return false
  }
  const signature = JSON.stringify(spec)
  await ensureGroupIndexTablesAsync(state, driver)
  const pCheck = createSqlParams(driver.dialect)
  const indexed = await queryOneNativeOrFallback<{ signature: string }>(
    driver,
    `SELECT signature FROM tag_group_fields WHERE collection = ${pCheck.add(collection)} AND field = ${pCheck.add(field)}`,
    pCheck.params,
  )
  if (indexed?.signature !== signature) {
    await driver.transaction(async (tx) => {
      const pDel = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `DELETE FROM tag_group_values WHERE collection = ${pDel.add(collection)} AND field = ${pDel.add(field)}`,
        pDel.params,
      )
      const pSrc = createSqlParams(tx.dialect)
      const rows = await queryNativeOrFallback<{ record_id: string; tag_json: string }>(
        tx,
        `SELECT v.record_id, v.tag_json FROM tag_stamps s
         INNER JOIN tag_record_values v ON v.collection = s.collection AND v.record_id = s.record_id
         WHERE s.collection = ${pSrc.add(collection)} AND s.tag_id = ${pSrc.add(parsed!.packId)}`,
        pSrc.params,
      )
      const pendingValues: Array<[string, string, string, string]> = []
      const ctxOpts = { fieldKey: field, groupBy: field, field: spec }
      for (const row of rows) {
        const normalized = normalizeSchemaValue(row.tag_json)
        if (!normalized.tags.includes(parsed!.packId)) continue
        const values = strategy.bucketOf({ id: row.record_id, tag: normalized }, ctxOpts)
        for (const value of values) {
          if (value !== '') pendingValues.push([collection, field, row.record_id, value])
        }
      }
      if (pendingValues.length > 0) {
        await executeBatchInsert(tx, {
          table: 'tag_group_values',
          columns: ['collection', 'field', 'record_id', 'value'],
          rows: pendingValues,
          conflictColumns: ['collection', 'field', 'record_id', 'value'],
          onConflict: 'nothing',
        })
      }
      const pField = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `INSERT INTO tag_group_fields (collection, field, signature)
         VALUES (${pField.add(collection)}, ${pField.add(field)}, ${pField.add(signature)})
         ON CONFLICT (collection, field) DO UPDATE SET signature = EXCLUDED.signature`,
        pField.params,
      )
    })
  }
  return true
}

export async function attributeGroupsAsync(
  state: TagStoreState,
  collection: string,
  field: string,
  visibleIds: string[],
): Promise<Array<{ key: string; total: number }> | null> {
  const driver = state.ensureDriver()
  if (!(await ensureGroupIndexAsync(state, collection, field))) return null
  const uniqueIds = [...new Set(visibleIds)]
  if (uniqueIds.length === 0) return [{ key: '', total: 0 }]

  const groupTotals = new Map<string, number>()
  let filledCount = 0
  const chunkSize = sqlBatchChunkSize(driver, 'unbounded-pg', BATCH_IN_CHUNK)
  for (let i = 0; i < uniqueIds.length; i += chunkSize) {
    const slice = uniqueIds.slice(i, i + chunkSize)
    const p1 = createSqlParams(driver.dialect)
    const colPh1 = p1.add(collection)
    const fieldPh1 = p1.add(field)
    const inClause1 = p1.inList(slice)
    const groups = await queryNativeOrFallback<{ key: string; total: number | bigint }>(
      driver,
      `SELECT v.value AS key, COUNT(*) AS total
       FROM tag_group_values v
       WHERE v.collection = ${colPh1} AND v.field = ${fieldPh1} AND v.record_id ${inClause1}
       GROUP BY v.value ORDER BY v.value`,
      p1.params,
    )
    for (const row of groups) {
      groupTotals.set(row.key, (groupTotals.get(row.key) ?? 0) + Number(row.total))
    }

    const p2 = createSqlParams(driver.dialect)
    const colPh2 = p2.add(collection)
    const fieldPh2 = p2.add(field)
    const inClause2 = p2.inList(slice)
    const filled = await queryOneNativeOrFallback<{ n: number | bigint }>(
      driver,
      `SELECT COUNT(DISTINCT v.record_id) AS n
       FROM tag_group_values v
       WHERE v.collection = ${colPh2} AND v.field = ${fieldPh2} AND v.record_id ${inClause2}`,
      p2.params,
    )
    filledCount += Number(filled?.n ?? 0)
  }

  const sortedGroups = [...groupTotals.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([key, total]) => ({ key, total }))
  return [...sortedGroups, { key: '', total: uniqueIds.length - filledCount }]
}

export async function stampedIdsAsync(
  state: TagStoreState,
  collection: string,
  tagIdOrLabel: string,
): Promise<Set<string>> {
  const driver = state.ensureDriver()
  const tag = await getAsync(state, tagIdOrLabel)
  const tagId = tag?.id ?? tagIdOrLabel
  const p = createSqlParams(driver.dialect)
  const rows = await queryNativeOrFallback<{ record_id: string }>(
    driver,
    `SELECT record_id FROM tag_stamps WHERE collection = ${p.add(collection)} AND tag_id = ${p.add(tagId)}`,
    p.params,
  )
  return new Set(rows.map((row) => row.record_id))
}

export async function stampedCollectionsAsync(state: TagStoreState): Promise<string[]> {
  const driver = state.ensureDriver()
  const rows = await queryNativeOrFallback<{ collection: string }>(
    driver,
    'SELECT DISTINCT collection FROM tag_stamps',
  )
  return rows.map((row) => row.collection).filter(Boolean)
}

export async function collectAsync(
  state: TagStoreState,
  idOrLabel: string,
): Promise<{ tag: CollectionSchemaPack | null; items: TagStamp[] }> {
  const driver = state.ensureDriver()
  const tag = await getAsync(state, idOrLabel)
  const tagId = tag?.id ?? String(idOrLabel ?? '').trim()
  if (!tagId) return { tag: null, items: [] }
  const p = createSqlParams(driver.dialect)
  const rows = await queryNativeOrFallback<StampRow>(
    driver,
    `SELECT tag_id, collection, record_id, title FROM tag_stamps WHERE tag_id = ${p.add(tagId)} ORDER BY collection, record_id`,
    p.params,
  )
  return {
    tag,
    items: rows.map((row) => ({
      collection: row.collection,
      id: row.record_id,
      path: `${row.collection}/${row.record_id}`,
      title: row.title,
    })),
  }
}
