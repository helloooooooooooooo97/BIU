import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { readEditorContentAsync, writeEditorContentAsync } from '@biu/host-storage/editor-content'
import {
  createSqlParams,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
  strposSql,
} from '@biu/host-storage/sql-portable'
import {
  normalizeSchemaPack,
  normalizeSchemaValue,
  type CollectionSchemaPack,
} from '@biu/type-file-system'
import { TAGS_COLLECTION_PATH } from '../../paths.ts'
import { isDeletedAsync, restoreDeletedAsync } from './deleted-state.ts'
import { writeRecordTagInternalAsync } from './record-values.ts'
import { dropTagGroupIndexesAsync, ensureGroupIndexTablesAsync } from './schema-ensure.ts'
import {
  TAG_ROW_SQL,
  buildTagListCacheEntry,
  detectFieldKeyRenames,
  packFromRow,
  type TagEntry,
  type TagListCacheEntry,
  type TagRow,
  type TagStoreState,
} from './types.ts'

async function readTagNotesBatchAsync(driver: SqlDriverPort, ids: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const unique = [...new Set(ids.filter(Boolean))]
  if (!unique.length) return out
  for (const id of unique) out.set(id, '')
  try {
    const p = createSqlParams(driver.dialect)
    const colPh = p.add(TAGS_COLLECTION_PATH)
    const inClause = p.inList(unique)
    const rows = await queryNativeOrFallback<{
      record_id: string
      body?: string | null
      format?: string | null
      doc_json?: string | null
    }>(
      driver,
      `SELECT record_id, body, format, doc_json
       FROM editor_content
       WHERE collection = ${colPh} AND record_id ${inClause}`,
      p.params,
    )
    for (const row of rows) {
      const body = String(row.body ?? '')
      if (body) {
        out.set(row.record_id, body)
      } else if ((row.doc_json && String(row.doc_json).trim()) || row.format === 'doc-v1') {
        out.set(row.record_id, await readEditorContentAsync(driver, TAGS_COLLECTION_PATH, row.record_id))
      } else {
        out.set(row.record_id, '')
      }
    }
    return out
  } catch {
    for (const id of unique) {
      out.set(id, await readEditorContentAsync(driver, TAGS_COLLECTION_PATH, id))
    }
    return out
  }
}

export async function getDriverListCacheEntryAsync(
  state: TagStoreState,
  driver: SqlDriverPort,
): Promise<TagListCacheEntry> {
  await ensureGroupIndexTablesAsync(state, driver)
  const wsScope = currentRequestWorkspaceId().trim()
  let cached = state.driverListCache.get(wsScope)
  if (!cached || cached.version !== state.statsVersion) {
    const rows = await queryNativeOrFallback<TagRow>(
      driver,
      `SELECT t.id, t.label, t.fields_json FROM tags t
       WHERE NOT EXISTS (
         SELECT 1 FROM record_meta m
         WHERE m.collection = '/tags' AND m.record_id = t.id AND m.deleted_at > 0
       )
       ORDER BY t.label`,
    )
    cached = buildTagListCacheEntry(state.statsVersion, rows)
    state.driverListCache.set(wsScope, cached)
  }
  return cached
}

export async function ensureListCachedAsync(state: TagStoreState): Promise<CollectionSchemaPack[]> {
  const driver = state.ensureDriver()
  const cached = await getDriverListCacheEntryAsync(state, driver)
  return cached.packs.slice()
}

export async function listAsync(state: TagStoreState, query = ''): Promise<CollectionSchemaPack[]> {
  const driver = state.ensureDriver()
  const q = query.trim().toLowerCase()
  const cached = await getDriverListCacheEntryAsync(state, driver)
  if (!q) return cached.packs.slice()
  return cached.packs.filter(
    (pack) => pack.id.toLowerCase().includes(q) || pack.label.toLowerCase().includes(q),
  )
}

export async function getAsync(state: TagStoreState, idOrLabel: string): Promise<CollectionSchemaPack | null> {
  const driver = state.ensureDriver()
  const want = String(idOrLabel ?? '').trim()
  if (!want) return null
  const cached = await getDriverListCacheEntryAsync(state, driver)
  const hit = cached.byId.get(want) ?? cached.byLabel.get(want)
  if (hit) return hit
  const p = createSqlParams(driver.dialect)
  const row = await queryOneNativeOrFallback<TagRow>(
    driver,
    `SELECT id, label, fields_json FROM tags WHERE id = ${p.add(want)} OR label = ${p.add(want)} LIMIT 1`,
    p.params,
  )
  return row ? packFromRow(row) : null
}

export async function notesAsync(state: TagStoreState, id: string): Promise<string> {
  const driver = state.ensureDriver()
  const want = String(id ?? '').trim()
  if (!want) return ''
  return readEditorContentAsync(driver, TAGS_COLLECTION_PATH, want)
}

export async function entryAsync(state: TagStoreState, idOrLabel: string): Promise<TagEntry | null> {
  const driver = state.ensureDriver()
  await ensureGroupIndexTablesAsync(state, driver)
  const want = String(idOrLabel ?? '').trim()
  if (!want) return null
  const p = createSqlParams(driver.dialect)
  const row = await queryOneNativeOrFallback<TagRow>(
    driver,
    `SELECT ${TAG_ROW_SQL} FROM tags WHERE id = ${p.add(want)} OR label = ${p.add(want)} LIMIT 1`,
    p.params,
  )
  if (!row) return null
  const pack = packFromRow(row)
  if (!pack) return null
  const updated = Number(row.updated_at) || 0
  const created = Number(row.created_at) || 0
  const createdAt = created > 0 ? created : updated
  const updatedAt = updated > 0 ? updated : createdAt
  const notes = await readEditorContentAsync(driver, TAGS_COLLECTION_PATH, row.id)
  return { pack, notes, createdAt, updatedAt }
}

export async function entriesAsync(
  state: TagStoreState,
  query = '',
  opts?: { ids?: readonly string[]; includeNotes?: boolean },
): Promise<TagEntry[]> {
  const driver = state.ensureDriver()
  await ensureGroupIndexTablesAsync(state, driver)
  const q = query.trim().toLowerCase()
  const notDeletedClause = `NOT EXISTS (
    SELECT 1 FROM record_meta m
    WHERE m.collection = '/tags' AND m.record_id = t.id AND m.deleted_at > 0
  )`
  let rows: TagRow[] = []
  if (opts?.ids !== undefined) {
    const unique = [...new Set(opts.ids.map((id) => String(id ?? '').trim()).filter(Boolean))]
    if (!unique.length) return []
    const p = createSqlParams(driver.dialect)
    const inClause = p.inList(unique)
    if (q) {
      const q1 = p.add(q)
      const q2 = p.add(q)
      rows = await queryNativeOrFallback<TagRow>(
        driver,
        `SELECT t.id, t.label, t.fields_json, t.created_at, t.updated_at
         FROM tags t
         WHERE t.id ${inClause}
           AND (${strposSql(driver.dialect, 'lower(t.id)', q1)} > 0 OR ${strposSql(driver.dialect, 'lower(t.label)', q2)} > 0)
           AND ${notDeletedClause}
         ORDER BY t.label`,
        p.params,
      )
    } else {
      rows = await queryNativeOrFallback<TagRow>(
        driver,
        `SELECT t.id, t.label, t.fields_json, t.created_at, t.updated_at
         FROM tags t
         WHERE t.id ${inClause}
           AND ${notDeletedClause}
         ORDER BY t.label`,
        p.params,
      )
    }
  } else if (q) {
    const p = createSqlParams(driver.dialect)
    const q1 = p.add(q)
    const q2 = p.add(q)
    rows = await queryNativeOrFallback<TagRow>(
      driver,
      `SELECT t.id, t.label, t.fields_json, t.created_at, t.updated_at
       FROM tags t
       WHERE (${strposSql(driver.dialect, 'lower(t.id)', q1)} > 0 OR ${strposSql(driver.dialect, 'lower(t.label)', q2)} > 0)
         AND ${notDeletedClause}
       ORDER BY t.label`,
      p.params,
    )
  } else {
    rows = await queryNativeOrFallback<TagRow>(
      driver,
      `SELECT t.id, t.label, t.fields_json, t.created_at, t.updated_at
       FROM tags t
       WHERE ${notDeletedClause}
       ORDER BY t.label`,
    )
  }
  if (!rows.length) return []
  const notesMap = opts?.includeNotes === false ? null : await readTagNotesBatchAsync(driver, rows.map((r) => r.id))
  const out: TagEntry[] = []
  for (const row of rows) {
    const pack = packFromRow(row)
    if (!pack) continue
    const updated = Number(row.updated_at) || 0
    const created = Number(row.created_at) || 0
    const createdAt = created > 0 ? created : updated
    const updatedAt = updated > 0 ? updated : createdAt
    out.push({
      pack,
      notes: notesMap ? (notesMap.get(row.id) ?? '') : '',
      createdAt,
      updatedAt,
    })
  }
  return out
}

async function migrateRecordBagKeysAsync(
  state: TagStoreState,
  driver: SqlDriverPort,
  tagId: string,
  renames: Map<string, string>,
): Promise<void> {
  const want = String(tagId ?? '').trim()
  if (!want || renames.size === 0) return
  const p = createSqlParams(driver.dialect)
  const rows = await queryNativeOrFallback<{ collection: string; record_id: string; tag_json: string }>(
    driver,
    `SELECT collection, record_id, tag_json FROM tag_record_values WHERE ${strposSql(driver.dialect, 'tag_json', p.add(want))} > 0`,
    p.params,
  )
  if (!rows.length) return
  const packs = await listAsync(state)
  let anyChanged = false
  for (const row of rows) {
    let parsed: ReturnType<typeof normalizeSchemaValue>
    try {
      parsed = normalizeSchemaValue(JSON.parse(row.tag_json || '{}'))
    } catch {
      continue
    }
    const bag = parsed.values[want]
    if (!bag) continue
    let changed = false
    const nextBag: Record<string, unknown> = { ...bag }
    for (const [oldKey, newKey] of renames) {
      if (!Object.prototype.hasOwnProperty.call(nextBag, oldKey)) continue
      if (!Object.prototype.hasOwnProperty.call(nextBag, newKey) || nextBag[newKey] == null || nextBag[newKey] === '') {
        nextBag[newKey] = nextBag[oldKey]
      }
      delete nextBag[oldKey]
      changed = true
    }
    if (!changed) continue
    anyChanged = true
    const values = { ...parsed.values, [want]: nextBag }
    await writeRecordTagInternalAsync(
      state,
      driver,
      row.collection,
      row.record_id,
      { tags: parsed.tags, values },
      row.record_id,
      packs,
      true,
    )
  }
  if (anyChanged) state.invalidateStatsCache()
}

async function savePackAsync(
  state: TagStoreState,
  driver: SqlDriverPort,
  pack: CollectionSchemaPack,
  notes?: string,
): Promise<void> {
  await ensureGroupIndexTablesAsync(state, driver)
  const now = Date.now()
  const prev = await getAsync(state, pack.id)
  const prevNotes = notes !== undefined && prev ? await notesAsync(state, pack.id) : ''
  const p = createSqlParams(driver.dialect)
  await executeNativeOrFallback(
    driver,
    `INSERT INTO tags (id, label, fields_json, created_at, updated_at)
     VALUES (${p.add(pack.id)}, ${p.add(pack.label)}, ${p.add(JSON.stringify(pack.fields))}, ${p.add(now)}, ${p.add(now)})
     ON CONFLICT(id) DO UPDATE SET
       label = EXCLUDED.label,
       fields_json = EXCLUDED.fields_json,
       updated_at = EXCLUDED.updated_at`,
    p.params,
  )
  if (!prev || (notes !== undefined && notes !== prevNotes)) {
    await writeEditorContentAsync(driver, TAGS_COLLECTION_PATH, pack.id, notes ?? '')
  }
  if (!prev) return
  const renames = detectFieldKeyRenames(prev.fields, pack.fields)
  if (renames.size > 0) await migrateRecordBagKeysAsync(state, driver, pack.id, renames)
  const liveNext = new Map(pack.fields.filter((field) => !field.deleted).map((field) => [field.key, field]))
  await ensureGroupIndexTablesAsync(state, driver)
  for (const field of prev.fields.filter((item) => !item.deleted)) {
    const next = liveNext.get(field.key)
    if (!next || JSON.stringify(next) !== JSON.stringify(field)) {
      await dropTagGroupIndexesAsync(driver, pack.id, field.key)
    }
  }
}

export async function upsertAsync(
  state: TagStoreState,
  raw: unknown,
  notes?: string,
): Promise<CollectionSchemaPack> {
  const driver = state.ensureDriver()
  const pack = normalizeSchemaPack(raw)
  if (!pack) throw new Error('invalid 标签')
  const nextNotes = notes !== undefined ? String(notes) : undefined
  if (await isDeletedAsync(state, TAGS_COLLECTION_PATH, pack.id)) {
    await restoreDeletedAsync(state, TAGS_COLLECTION_PATH, pack.id)
  }
  await savePackAsync(state, driver, pack, nextNotes)
  state.invalidateStatsCache()
  return pack
}

export async function replaceAsync(state: TagStoreState, tags: unknown[]): Promise<CollectionSchemaPack[]> {
  const driver = state.ensureDriver()
  const next = tags.map((item) => normalizeSchemaPack(item)).filter((item): item is CollectionSchemaPack => Boolean(item))
  const keep = new Set(next.map((tag) => tag.id))
  for (const tag of next) {
    await savePackAsync(state, driver, tag)
  }
  const existing = await queryNativeOrFallback<{ id: string }>(driver, 'SELECT id FROM tags')
  await ensureGroupIndexTablesAsync(state, driver)
  for (const row of existing) {
    if (keep.has(row.id)) continue
    const p1 = createSqlParams(driver.dialect)
    await executeNativeOrFallback(driver, `DELETE FROM tag_stamps WHERE tag_id = ${p1.add(row.id)}`, p1.params)
    const p2 = createSqlParams(driver.dialect)
    await executeNativeOrFallback(driver, `DELETE FROM tags WHERE id = ${p2.add(row.id)}`, p2.params)
    await dropTagGroupIndexesAsync(driver, row.id)
  }
  state.invalidateStatsCache()
  return listAsync(state)
}

export async function removeTagAsync(state: TagStoreState, id: string): Promise<boolean> {
  const driver = state.ensureDriver()
  const want = String(id ?? '').trim()
  if (!want) return false
  await ensureGroupIndexTablesAsync(state, driver)
  const removed = await driver.transaction(async (tx) => {
    const p1 = createSqlParams(tx.dialect)
    await executeNativeOrFallback(tx, `DELETE FROM tag_stamps WHERE tag_id = ${p1.add(want)}`, p1.params)
    const p2 = createSqlParams(tx.dialect)
    const result = await executeNativeOrFallback(tx, `DELETE FROM tags WHERE id = ${p2.add(want)}`, p2.params)
    await dropTagGroupIndexesAsync(tx, want)
    return Number(result.changes) > 0
  })
  state.invalidateStatsCache()
  return removed
}
