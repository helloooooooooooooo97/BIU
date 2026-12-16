import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import {
  createSqlParams,
  executeBatchInsert,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
  strposSql,
} from '@biu/host-storage/sql-portable'
import { normalizeSchemaValue } from '@biu/type-file-system'
import { parseTagFlatColumnKey } from '../../query-logic.ts'
import { buildAttrIndexRows, type TagStoreState } from './types.ts'

export async function ensureGroupIndexTablesAsync(state: TagStoreState, driver: SqlDriverPort): Promise<void> {
  if (driver.dialect === 'postgres' || state.ensuredGroupDrivers.has(driver)) return
  let pending = state.ensuringGroupDrivers.get(driver)
  if (!pending) {
    pending = (async () => {
      await state.metaStore.ensureTablesAsync(driver)
      const tagCols = await driver.query<{ name: string }>('PRAGMA table_info(tags)')
      if (tagCols.length > 0 && !tagCols.some((c) => c.name === 'created_at')) {
        await driver.execRaw('ALTER TABLE tags ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0')
      }
      await driver.execRaw('UPDATE tags SET created_at = updated_at WHERE created_at = 0 AND updated_at > 0')
      await driver.execRaw(`
        CREATE TABLE IF NOT EXISTS tag_group_fields (
          collection TEXT NOT NULL, field TEXT NOT NULL, signature TEXT NOT NULL,
          PRIMARY KEY (collection, field)
        );
        CREATE TABLE IF NOT EXISTS tag_group_values (
          collection TEXT NOT NULL, field TEXT NOT NULL, record_id TEXT NOT NULL, value TEXT NOT NULL,
          PRIMARY KEY (collection, field, record_id, value)
        );
        CREATE INDEX IF NOT EXISTS tag_group_lookup ON tag_group_values(collection, field, value, record_id);
        CREATE TABLE IF NOT EXISTS tag_attr_index (
          collection TEXT NOT NULL,
          pack_id TEXT NOT NULL,
          field_key TEXT NOT NULL,
          record_id TEXT NOT NULL,
          val_text TEXT NOT NULL DEFAULT '',
          val_num REAL,
          PRIMARY KEY (collection, pack_id, field_key, record_id)
        );
        CREATE INDEX IF NOT EXISTS tag_attr_text ON tag_attr_index(collection, pack_id, field_key, val_text, record_id);
        CREATE INDEX IF NOT EXISTS tag_attr_num ON tag_attr_index(collection, pack_id, field_key, val_num, record_id);
        CREATE INDEX IF NOT EXISTS tag_attr_pack_field_val ON tag_attr_index(pack_id, field_key, val_text);
      `)
      const badCheck = await queryOneNativeOrFallback<{ ok: number }>(
        driver,
        `SELECT 1 AS ok FROM tag_stamps WHERE collection = '/tags' AND ${strposSql(driver.dialect, 'record_id', "'::'")} > 0
         UNION ALL
         SELECT 1 AS ok FROM tag_record_values WHERE collection = '/tags' AND ${strposSql(driver.dialect, 'record_id', "'::'")} > 0
         UNION ALL
         SELECT 1 AS ok FROM tag_group_values WHERE collection = '/tags' AND ${strposSql(driver.dialect, 'record_id', "'::'")} > 0
         LIMIT 1`,
      )
      if (badCheck) {
        await driver.transaction(async (tx) => {
          for (const table of ['tag_stamps', 'tag_record_values', 'tag_group_values']) {
            await executeNativeOrFallback(
              tx,
              `DELETE FROM ${table} WHERE collection = '/tags' AND ${strposSql(tx.dialect, 'record_id', "'::'")} > 0
               AND NOT EXISTS (SELECT 1 FROM tags WHERE tags.id = ${table}.record_id)`,
            )
          }
        })
      }
      const hasAttr = await queryOneNativeOrFallback<{ ok: number }>(driver, 'SELECT 1 AS ok FROM tag_attr_index LIMIT 1')
      if (!hasAttr) {
        const rows = await queryNativeOrFallback<{ collection: string; record_id: string; tag_json: string }>(
          driver,
          'SELECT collection, record_id, tag_json FROM tag_record_values',
        )
        if (rows.length > 0) {
          const attrRows: Array<[string, string, string, string, string, number | null]> = []
          for (const row of rows) {
            attrRows.push(...buildAttrIndexRows(row.collection, row.record_id, normalizeSchemaValue(row.tag_json)))
          }
          if (attrRows.length > 0) {
            await executeBatchInsert(driver, {
              table: 'tag_attr_index',
              columns: ['collection', 'pack_id', 'field_key', 'record_id', 'val_text', 'val_num'],
              rows: attrRows,
              conflictColumns: ['collection', 'pack_id', 'field_key', 'record_id'],
              updateColumns: ['val_text', 'val_num'],
            })
          }
        }
      }
      state.ensuredGroupDrivers.add(driver)
    })().finally(() => {
      state.ensuringGroupDrivers.delete(driver)
    })
    state.ensuringGroupDrivers.set(driver, pending)
  }
  await pending
}

export async function dropTagGroupIndexesAsync(
  tx: SqlDriverPort | SqlTx,
  tagId: string,
  fieldKey?: string,
): Promise<void> {
  const fields = await queryNativeOrFallback<{ collection: string; field: string }>(
    tx,
    'SELECT collection, field FROM tag_group_fields',
  )
  for (const item of fields) {
    const parsed = parseTagFlatColumnKey(item.field)
    if (parsed?.packId !== tagId) continue
    if (fieldKey && parsed.fieldKey !== fieldKey) continue
    const p1 = createSqlParams(tx.dialect)
    await executeNativeOrFallback(
      tx,
      `DELETE FROM tag_group_values WHERE collection = ${p1.add(item.collection)} AND field = ${p1.add(item.field)}`,
      p1.params,
    )
    const p2 = createSqlParams(tx.dialect)
    await executeNativeOrFallback(
      tx,
      `DELETE FROM tag_group_fields WHERE collection = ${p2.add(item.collection)} AND field = ${p2.add(item.field)}`,
      p2.params,
    )
  }
}

export async function indexRecordInTxAsync(
  tx: SqlTx,
  collection: string,
  recordId: string,
  title: string,
  ids: string[],
): Promise<void> {
  const p = createSqlParams(tx.dialect)
  await executeNativeOrFallback(
    tx,
    `DELETE FROM tag_stamps WHERE collection = ${p.add(collection)} AND record_id = ${p.add(recordId)}`,
    p.params,
  )
  if (ids.length > 0) {
    await executeBatchInsert(tx, {
      table: 'tag_stamps',
      columns: ['tag_id', 'collection', 'record_id', 'title'],
      rows: ids,
      mapRow: (tagId) => [tagId, collection, recordId, title],
      conflictColumns: ['tag_id', 'collection', 'record_id'],
      updateColumns: ['title'],
    })
  }
}

export async function indexRecordAsync(
  state: TagStoreState,
  collection: string,
  recordId: string,
  title: string,
  tagIds: string[],
): Promise<void> {
  const driver = state.ensureDriver()
  const ids = [...new Set(tagIds.map((id) => String(id).trim()).filter(Boolean))]
  await driver.transaction((tx) => indexRecordInTxAsync(tx, collection, recordId, title, ids))
}
