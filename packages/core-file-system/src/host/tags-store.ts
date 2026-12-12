import { BoundedMap } from '@biu/web-client/cache'
import { WorkspaceShardLruCache, isWorkspaceShardingEnabled, openWorkspaceBiuForBase } from '@biu/host-storage/shards'
import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { openAndMigrateBiu } from '@biu/host-storage/migrate'
import { unwrapSqliteHandle } from '@biu/host-storage/sqlite'
import { writeEditorContent, readEditorContent } from '@biu/host-storage/editor-content'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  asPerson,
  asPersonList,
  isEmptySchemaValue,
  normalizeSchemaPack,
  normalizeSchemaValue,
  type CollectionSchemaPack,
  type PersonValue,
  type SchemaFieldValue,
} from '@biu/type-file-system'
import { retainArchivedSchemaValue } from '../shared/tag-value-compat.ts'
import { parseTagFlatColumnKey } from '../query-logic.ts'
import { TAGS_COLLECTION_PATH } from '../paths.ts'
import { strategyForField } from '../shared/group-strategies.ts'
import type { BannerGalleryItem, PageBanner } from '../page-banner.ts'
import { RecordMetaStore, type RecordMetaSnapshot } from './record-meta-store.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

export type TagStamp = {
  collection: string
  id: string
  path: string
  title: string
}

type TagRow = {
  id: string
  label: string
  fields_json: string
  notes?: string
  created_at?: number
  updated_at?: number
}

export type TagEntry = {
  pack: CollectionSchemaPack
  notes: string
  createdAt: number
  updatedAt: number
}
type StampRow = { tag_id: string; collection: string; record_id: string; title: string }

export function slugTagId(label: string, used: Set<string>) {
  const base =
    label
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || 'tag'
  let id = /^[a-z]/.test(base) ? base : `t-${base}`
  let n = 2
  while (used.has(id) || !/^[a-z][a-z0-9-]{0,31}$/.test(id)) {
    id = `${base.slice(0, 20)}-${n}`
    if (!/^[a-z]/.test(id)) id = `t-${id}`
    n += 1
  }
  return id
}

function packFromRow(row: TagRow): CollectionSchemaPack | null {
  let fields: unknown = []
  try {
    fields = JSON.parse(row.fields_json || '[]')
  } catch {
    fields = []
  }
  return normalizeSchemaPack({ id: row.id, label: row.label, fields })
}

function entryFromRow(db: DatabaseSync, row: TagRow, preloadedNotes?: string): TagEntry | null {
  const pack = packFromRow(row)
  if (!pack) return null
  const updated = Number(row.updated_at) || 0
  const created = Number(row.created_at) || 0
  const createdAt = created > 0 ? created : updated
  const updatedAt = updated > 0 ? updated : createdAt
  return {
    pack,
    notes: preloadedNotes !== undefined ? preloadedNotes : readEditorContent(db, TAGS_COLLECTION_PATH, row.id),
    createdAt,
    updatedAt,
  }
}

function readTagNotesBatch(db: DatabaseSync, ids: readonly string[]): Map<string, string> {
  const out = new Map<string, string>()
  const unique = [...new Set(ids.filter(Boolean))]
  if (!unique.length) return out
  for (const id of unique) out.set(id, '')
  try {
    for (let i = 0; i < unique.length; i += BATCH_IN_CHUNK) {
      const slice = unique.slice(i, i + BATCH_IN_CHUNK)
      const ph = slice.map(() => '?').join(', ')
      const rows = db
        .prepare(
          `SELECT record_id, body, format, doc_json
           FROM editor_content
           WHERE collection = ? AND record_id IN (${ph})`,
        )
        .all(TAGS_COLLECTION_PATH, ...slice) as Array<{
        record_id: string
        body?: string | null
        format?: string | null
        doc_json?: string | null
      }>
      for (const row of rows) {
        const body = String(row.body ?? '')
        if (body) {
          out.set(row.record_id, body)
        } else if ((row.doc_json && String(row.doc_json).trim()) || row.format === 'doc-v1') {
          out.set(row.record_id, readEditorContent(db, TAGS_COLLECTION_PATH, row.record_id))
        } else {
          out.set(row.record_id, '')
        }
      }
    }
    return out
  } catch {
    for (const id of unique) {
      out.set(id, readEditorContent(db, TAGS_COLLECTION_PATH, id))
    }
    return out
  }
}

const TAG_ROW_SQL = 'id, label, fields_json, created_at, updated_at'
const BATCH_IN_CHUNK = 500

type OverlayPrefetchFrame = {
  tags?: Map<string, SchemaFieldValue | null>
  meta?: Map<string, RecordMetaSnapshot | null>
}

function parseMetaRow(row: {
  emoji: string | null
  sort_order?: string | null
  tags_json: string | null
  created_by_json?: string | null
  updated_by_json?: string | null
  deleted_at?: number | null
}): RecordMetaSnapshot {
  let tags: string[] | null = null
  if (row.tags_json != null) {
    try {
      const parsed = JSON.parse(row.tags_json) as unknown
      tags = Array.isArray(parsed)
        ? [...new Set(parsed.map((item) => String(item).trim()).filter(Boolean))]
        : []
    } catch {
      tags = []
    }
  }
  const parsePerson = (raw: string | null | undefined) => {
    if (raw == null || raw === '') return null
    try {
      return asPerson(JSON.parse(raw))
    } catch {
      return asPerson(raw)
    }
  }
  const parsePeople = (raw: string | null | undefined) => {
    if (raw == null || raw === '') return []
    try {
      return asPersonList(JSON.parse(raw))
    } catch {
      return asPersonList(raw)
    }
  }
  return {
    emoji: row.emoji != null ? String(row.emoji) : null,
    sortOrder: row.sort_order != null ? String(row.sort_order) : null,
    tags,
    createdBy: parsePerson(row.created_by_json),
    updatedBy: parsePeople(row.updated_by_json),
    deletedAt: Number(row.deleted_at) > 0 ? Number(row.deleted_at) : null,
  }
}

/** 分面目录由 File System 用 SQLite 管：目录 + 跨表倒排，查询不扫全表。 */
export class TagStore {
  private db: DatabaseSync | null = null
  private basePath = ':memory:'
  private shardDbs = new WorkspaceShardLruCache<DatabaseSync>((db) => {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  })
  private initializedDbs = new WeakSet<DatabaseSync>()
  readonly metaStore = new RecordMetaStore(() => this.ensure())
  private statsVersion = 0
  private deletedRev = 0
  private prefetchStack: OverlayPrefetchFrame[] = []
  private filledCountsCache = new BoundedMap<string, { version: number; data: Record<string, Record<string, number>> }>(64)
  private observedOptionsCache = new BoundedMap<string, { version: number; data: Record<string, string[]> }>(256)
  private listCache = new WeakMap<
    DatabaseSync,
    {
      version: number
      packs: CollectionSchemaPack[]
      byId: Map<string, CollectionSchemaPack>
      byLabel: Map<string, CollectionSchemaPack>
    }
  >()

  getCacheStats() {
    return {
      filledCounts: { size: this.filledCountsCache.size, maxSize: this.filledCountsCache.maxSize },
      observedOptions: { size: this.observedOptionsCache.size, maxSize: this.observedOptionsCache.maxSize },
      shards: this.shardDbs.size,
    }
  }

  deletedRevision(): number {
    return this.deletedRev
  }

  private invalidateStatsCache() {
    this.statsVersion += 1
    this.filledCountsCache.clear()
    this.observedOptionsCache.clear()
  }

  private invalidatePrefetchKey(collection: string, recordId: string, kind: 'tags' | 'meta' | 'both') {
    if (!this.prefetchStack.length) return
    const key = `${collection}\0${recordId}`
    for (const frame of this.prefetchStack) {
      if (kind !== 'meta') frame.tags?.delete(key)
      if (kind !== 'tags') frame.meta?.delete(key)
    }
  }

  private initTagDb(db: DatabaseSync): DatabaseSync {
    if (this.initializedDbs.has(db)) return db
    this.ensureCreatedAtColumn(db)
    this.ensureGroupIndexTables(db)
    this.metaStore.ensureTables(db)
    this.removeCollectedRowIndexes(db)
    this.initializedDbs.add(db)
    return db
  }

  open(path = ':memory:') {
    this.shardDbs.clear()
    if (this.db) {
      try {
        this.db.close()
      } catch {
        /* ignore */
      }
      this.db = null
    }
    this.basePath = path
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = openAndMigrateBiu(path)
    this.deletedRev += 1
    this.invalidateStatsCache()
    this.initTagDb(this.db)
    return this
  }

  close() {
    this.shardDbs.clear()
    const handle = this.db
    this.db = null
    if (handle) {
      try {
        handle.close()
      } catch {
        /* ignore */
      }
    }
  }

  closeWorkspace(workspaceId: string) {
    const ws = workspaceId.trim()
    if (ws) {
      this.shardDbs.delete(ws)
      this.deletedRev += 1
      this.invalidateStatsCache()
    }
  }

  /** Repair old read-side indexing of synthetic /tags/<collection>::<id> rows. */
  private removeCollectedRowIndexes(db: DatabaseSync) {
    // These rows are derived projections; real tag definitions and all source
    // records are retained, including any legacy tag definition with this ID.
    db.exec('SAVEPOINT repair_collected_tag_indexes')
    try {
      for (const table of ['tag_stamps', 'tag_record_values', 'tag_group_values']) {
        db.exec(`DELETE FROM ${table} WHERE collection = '/tags' AND instr(record_id, '::') > 0
          AND NOT EXISTS (SELECT 1 FROM tags WHERE tags.id = ${table}.record_id)`)
      }
      db.exec('RELEASE repair_collected_tag_indexes')
    } catch (error) {
      db.exec('ROLLBACK TO repair_collected_tag_indexes')
      db.exec('RELEASE repair_collected_tag_indexes')
      throw error
    }
  }

  private ensureGroupIndexTables(db: DatabaseSync) {
    db.exec(`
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
    const hasAttr = db.prepare('SELECT 1 FROM tag_attr_index LIMIT 1').get()
    if (!hasAttr) {
      const hasValues = db.prepare('SELECT 1 FROM tag_record_values LIMIT 1').get()
      if (hasValues) {
        this.backfillAttrIndex(db)
      }
    }
  }

  private backfillAttrIndex(db: DatabaseSync) {
    const rows = db.prepare('SELECT collection, record_id, tag_json FROM tag_record_values').all() as Array<{
      collection: string
      record_id: string
      tag_json: string
    }>
    if (!rows.length) return
    db.exec('SAVEPOINT backfill_tag_attr_index')
    try {
      for (const row of rows) {
        this.syncAttrIndexRecord(row.collection, row.record_id, normalizeSchemaValue(row.tag_json), db)
      }
      db.exec('RELEASE backfill_tag_attr_index')
    } catch (error) {
      db.exec('ROLLBACK TO backfill_tag_attr_index')
      db.exec('RELEASE backfill_tag_attr_index')
      throw error
    }
  }

  private indexGroupRecord(collection: string, field: string, recordId: string, tag: unknown) {
    const parsed = parseTagFlatColumnKey(field)!
    const spec = this.get(parsed.packId)?.fields.find(item => item.key === parsed.fieldKey && !item.deleted)
    const strategy = spec && strategyForField(spec)
    const db = this.ensure()
    db.prepare('DELETE FROM tag_group_values WHERE collection = ? AND field = ? AND record_id = ?').run(collection, field, recordId)
    if (!spec || !strategy) return
    const row = { id: recordId, tag: normalizeSchemaValue(tag) }
    // A detached tag must not keep contributing stale attribute values.
    if (!row.tag.tags.includes(parsed.packId)) return
    const values = strategy.bucketOf(row, { fieldKey: field, groupBy: field, field: spec })
    const insert = db.prepare('INSERT OR IGNORE INTO tag_group_values VALUES (?, ?, ?, ?)')
    for (const value of values) if (value !== '') insert.run(collection, field, recordId, value)
  }

  /** Ensure the persistent per-value inverted index `tag_group_values` is built & up to date for (collection, field). */
  ensureGroupIndex(collection: string, field: string): boolean {
    const parsed = parseTagFlatColumnKey(field)
    const spec = parsed && this.get(parsed.packId)?.fields.find(item => item.key === parsed.fieldKey && !item.deleted)
    const strategy = spec && strategyForField(spec)
    if (!spec || !strategy || !['select', 'multi-select', 'tag', 'person', 'ref', 'multi-ref'].includes(strategy.kind)) return false
    const db = this.ensure()
    const signature = JSON.stringify(spec)
    const indexed = db.prepare('SELECT signature FROM tag_group_fields WHERE collection = ? AND field = ?').get(collection, field) as { signature: string } | undefined
    if (indexed?.signature !== signature) {
      db.exec('SAVEPOINT tag_group_rebuild')
      try {
        db.prepare('DELETE FROM tag_group_values WHERE collection = ? AND field = ?').run(collection, field)
        const rows = db.prepare(
          `SELECT v.record_id, v.tag_json FROM tag_stamps s
           INNER JOIN tag_record_values v ON v.collection = s.collection AND v.record_id = s.record_id
           WHERE s.collection = ? AND s.tag_id = ?`,
        ).all(collection, parsed.packId) as Array<{ record_id: string; tag_json: string }>
        // Hoist spec/strategy and batch-insert values (skipping redundant per-row tag SELECTs and DELETEs)
        const pendingValues: Array<[string, string]> = []
        const ctxOpts = { fieldKey: field, groupBy: field, field: spec }
        for (const row of rows) {
          const normalized = normalizeSchemaValue(row.tag_json)
          if (!normalized.tags.includes(parsed.packId)) continue
          const values = strategy.bucketOf({ id: row.record_id, tag: normalized }, ctxOpts)
          for (const value of values) {
            if (value !== '') pendingValues.push([row.record_id, value])
          }
        }
        const GROUP_INSERT_CHUNK = 200
        for (let i = 0; i < pendingValues.length; i += GROUP_INSERT_CHUNK) {
          const slice = pendingValues.slice(i, i + GROUP_INSERT_CHUNK)
          const placeholders = slice.map(() => '(?, ?, ?, ?)').join(', ')
          const params: string[] = []
          for (const [recId, val] of slice) {
            params.push(collection, field, recId, val)
          }
          db.prepare(`INSERT OR IGNORE INTO tag_group_values VALUES ${placeholders}`).run(...params)
        }
        db.prepare('INSERT OR REPLACE INTO tag_group_fields VALUES (?, ?, ?)').run(collection, field, signature)
        db.exec('RELEASE SAVEPOINT tag_group_rebuild')
      } catch (error) {
        try {
          db.exec('ROLLBACK TO SAVEPOINT tag_group_rebuild')
          db.exec('RELEASE SAVEPOINT tag_group_rebuild')
        } catch {
          /* ignore */
        }
        throw error
      }
    }
    return true
  }

  /** On-demand, persistent attribute index. Only indexed fields incur write work. */
  attributeGroups(collection: string, field: string, visibleIds: string[]) {
    if (!this.ensureGroupIndex(collection, field)) return null
    const db = this.ensure()
    const ids = JSON.stringify([...new Set(visibleIds)])
    const groups = db.prepare(`SELECT v.value AS key, COUNT(*) AS total FROM json_each(?) a
      CROSS JOIN tag_group_values v ON a.value = v.record_id
      WHERE v.collection = ? AND v.field = ? GROUP BY v.value ORDER BY v.value`).all(ids, collection, field) as Array<{ key: string; total: number }>
    const filled = db.prepare(`SELECT COUNT(DISTINCT v.record_id) AS n FROM json_each(?) a
      CROSS JOIN tag_group_values v ON a.value = v.record_id WHERE v.collection = ? AND v.field = ?`).get(ids, collection, field) as { n: number }
    return [...groups.map(row => ({ key: row.key, total: Number(row.total) })), { key: '', total: new Set(visibleIds).size - filled.n }]
  }

  private ensureCreatedAtColumn(db: DatabaseSync) {
    const cols = db.prepare('PRAGMA table_info(tags)').all() as Array<{ name: string }>
    if (!cols.some((col) => col.name === 'created_at')) {
      db.exec(`ALTER TABLE tags ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0`)
    }
    db.exec(`UPDATE tags SET created_at = updated_at WHERE created_at = 0 AND updated_at > 0`)
  }

  notes(id: string) {
    const want = String(id ?? '').trim()
    if (!want) return ''
    return readEditorContent(this.ensure(), TAGS_COLLECTION_PATH, want)
  }

  private dropTagGroupIndexes(tagId: string, fieldKey?: string) {
    const db = this.ensure()
    const fields = db.prepare('SELECT collection, field FROM tag_group_fields').all() as Array<{ collection: string; field: string }>
    for (const item of fields) {
      const parsed = parseTagFlatColumnKey(item.field)
      if (parsed?.packId !== tagId) continue
      if (fieldKey && parsed.fieldKey !== fieldKey) continue
      db.prepare('DELETE FROM tag_group_values WHERE collection = ? AND field = ?').run(item.collection, item.field)
      db.prepare('DELETE FROM tag_group_fields WHERE collection = ? AND field = ?').run(item.collection, item.field)
    }
  }

  private savePack(pack: CollectionSchemaPack, notes?: string) {
    const now = Date.now()
    const db = this.ensure()
    const prev = this.get(pack.id)
    const prevNotes = notes !== undefined && prev ? this.notes(pack.id) : ''
    db.prepare(
        `INSERT INTO tags (id, label, fields_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           label = excluded.label,
           fields_json = excluded.fields_json,
           updated_at = excluded.updated_at`,
      )
      .run(pack.id, pack.label, JSON.stringify(pack.fields), now, now)
    if (!prev || (notes !== undefined && notes !== prevNotes)) {
      writeEditorContent(db, TAGS_COLLECTION_PATH, pack.id, notes ?? '', { transaction: false })
    }
    if (!prev) return
    const renames = this.detectFieldKeyRenames(prev.fields, pack.fields)
    if (renames.size > 0) this.migrateRecordBagKeys(pack.id, renames)
    const liveNext = new Map(pack.fields.filter((field) => !field.deleted).map((field) => [field.key, field]))
    for (const field of prev.fields.filter((item) => !item.deleted)) {
      const next = liveNext.get(field.key)
      if (!next || JSON.stringify(next) !== JSON.stringify(field)) this.dropTagGroupIndexes(pack.id, field.key)
    }
  }

  private detectFieldKeyRenames(
    prevFields: CollectionSchemaPack['fields'],
    nextFields: CollectionSchemaPack['fields'],
  ): Map<string, string> {
    const prevLive = prevFields.filter((f) => !f.deleted)
    const nextLive = nextFields.filter((f) => !f.deleted)
    const prevKeys = new Set(prevLive.map((f) => f.key))
    const nextKeys = new Set(nextLive.map((f) => f.key))
    const removed = prevLive.filter((f) => !nextKeys.has(f.key))
    const added = nextLive.filter((f) => !prevKeys.has(f.key))
    const renames = new Map<string, string>()
    if (!removed.length || !added.length) return renames

    const usedNew = new Set<string>()
    // 1. 优先按相同 label 迁移（例如把旧的中文 key 迁到稳定数字 key）
    for (const oldF of removed) {
      const oldLabel = String(oldF.label ?? oldF.key).trim().toLowerCase()
      const hit = added.find(
        (newF) =>
          !usedNew.has(newF.key) &&
          newF.type === oldF.type &&
          String(newF.label ?? newF.key).trim().toLowerCase() === oldLabel,
      )
      if (hit) {
        renames.set(oldF.key, hit.key)
        usedNew.add(hit.key)
      }
    }
    // 2. 同长度、同位置、同类型的 1-to-1 改名迁移（例如通过 MCP/JSON 直接把旧 key 改成新名字）
    if (prevLive.length === nextLive.length) {
      for (let i = 0; i < prevLive.length; i += 1) {
        const oldF = prevLive[i]!
        const newF = nextLive[i]!
        if (oldF.key === newF.key) continue
        if (nextKeys.has(oldF.key) || prevKeys.has(newF.key)) continue
        if (renames.has(oldF.key) || usedNew.has(newF.key)) continue
        if (oldF.type !== newF.type) continue
        renames.set(oldF.key, newF.key)
        usedNew.add(newF.key)
      }
    }
    return renames
  }

  private migrateRecordBagKeys(tagId: string, renames: Map<string, string>) {
    const want = String(tagId ?? '').trim()
    if (!want || renames.size === 0) return
    const db = this.ensure()
    const rows = db
      .prepare('SELECT collection, record_id, tag_json FROM tag_record_values WHERE instr(tag_json, ?) > 0')
      .all(want) as Array<{
      collection: string
      record_id: string
      tag_json: string
    }>
    if (!rows.length) return
    const packs = this.list()
    let anyChanged = false
    db.exec('SAVEPOINT tag_migrate_bag_keys')
    try {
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
        this.writeRecordTagInternal(row.collection, row.record_id, { tags: parsed.tags, values }, row.record_id, packs, true)
      }
      db.exec('RELEASE SAVEPOINT tag_migrate_bag_keys')
      if (anyChanged) this.invalidateStatsCache()
    } catch (error) {
      try {
        db.exec('ROLLBACK TO SAVEPOINT tag_migrate_bag_keys')
        db.exec('RELEASE SAVEPOINT tag_migrate_bag_keys')
      } catch {
        /* ignore */
      }
      throw error
    }
  }

  private bagValueFilled(value: unknown) {
    if (value == null) return false
    if (typeof value === 'string' && !value.trim()) return false
    if (Array.isArray(value) && value.length === 0) return false
    return true
  }

  pruneRecordBags(tagId: string, keep: Set<string>) {
    const want = String(tagId ?? '').trim()
    if (!want) return
    const db = this.ensure()
    const rows = db
      .prepare('SELECT collection, record_id, tag_json FROM tag_record_values WHERE instr(tag_json, ?) > 0')
      .all(want) as Array<{
      collection: string
      record_id: string
      tag_json: string
    }>
    if (!rows.length) return
    const packs = this.list()
    let anyChanged = false
    db.exec('SAVEPOINT tag_prune_bags')
    try {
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
        const nextBag: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(bag)) {
          if (!keep.has(key)) {
            changed = true
            continue
          }
          nextBag[key] = value
        }
        if (!changed) continue
        anyChanged = true
        const values = { ...parsed.values, [want]: nextBag }
        this.writeRecordTagInternal(row.collection, row.record_id, { tags: parsed.tags, values }, row.record_id, packs, true)
      }
      db.exec('RELEASE SAVEPOINT tag_prune_bags')
      if (anyChanged) this.invalidateStatsCache()
    } catch (error) {
      try {
        db.exec('ROLLBACK TO SAVEPOINT tag_prune_bags')
        db.exec('RELEASE SAVEPOINT tag_prune_bags')
      } catch {
        /* ignore */
      }
      throw error
    }
  }

  purgePackField(tagId: string, fieldKey: string) {
    const want = String(tagId ?? '').trim()
    const key = String(fieldKey ?? '').trim()
    if (!want || !key) return
    const db = this.ensure()
    const rows = db
      .prepare('SELECT collection, record_id, tag_json FROM tag_record_values WHERE instr(tag_json, ?) > 0')
      .all(want) as Array<{
      collection: string
      record_id: string
      tag_json: string
    }>
    if (!rows.length) return
    const packs = this.list()
    let anyChanged = false
    db.exec('SAVEPOINT tag_purge_field')
    try {
      for (const row of rows) {
        let parsed: ReturnType<typeof normalizeSchemaValue>
        try {
          parsed = normalizeSchemaValue(JSON.parse(row.tag_json || '{}'))
        } catch {
          continue
        }
        const bag = parsed.values[want]
        if (!bag || !Object.prototype.hasOwnProperty.call(bag, key)) continue
        anyChanged = true
        const nextBag = { ...bag }
        delete nextBag[key]
        const values = { ...parsed.values, [want]: nextBag }
        this.writeRecordTagInternal(row.collection, row.record_id, { tags: parsed.tags, values }, row.record_id, packs, true)
      }
      db.exec('RELEASE SAVEPOINT tag_purge_field')
      if (anyChanged) this.invalidateStatsCache()
    } catch (error) {
      try {
        db.exec('ROLLBACK TO SAVEPOINT tag_purge_field')
        db.exec('RELEASE SAVEPOINT tag_purge_field')
      } catch {
        /* ignore */
      }
      throw error
    }
  }

  /** 统计某个标签下各 select / multi-select 字段在历史记录中出现过的值，直接走 tag_attr_index 覆盖索引，零全表扫/JSON.parse。 */
  observedFieldOptions(tagId: string, limit = 20): Record<string, string[]> {
    const want = String(tagId ?? '').trim()
    if (!want) return {}
    const wsScope = currentRequestWorkspaceId().trim()
    const cacheKey = `${wsScope}\0${want}\0${limit}`
    const cached = this.observedOptionsCache.get(cacheKey)
    if (cached && cached.version === this.statsVersion) return cached.data
    const pack = this.get(want)
    if (!pack) return {}
    const selectFields = pack.fields.filter(
      (f) => !f.deleted && (f.type === 'select' || f.type === 'multi-select') && !f.enum?.length,
    )
    if (!selectFields.length) return {}
    const multiKeys = new Set(selectFields.filter((f) => f.type === 'multi-select').map((f) => f.key))
    const keys = selectFields.map((f) => f.key)
    const placeholders = keys.map(() => '?').join(', ')
    const rows = this.ensure()
      .prepare(
        `SELECT field_key, val_text, COUNT(*) AS cnt
         FROM tag_attr_index
         WHERE pack_id = ? AND field_key IN (${placeholders}) AND trim(val_text) != ''
         GROUP BY field_key, val_text`,
      )
      .all(want, ...keys) as Array<{ field_key: string; val_text: string; cnt: number | bigint }>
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
    this.observedOptionsCache.set(cacheKey, { version: this.statsVersion, data: out })
    return out
  }

  filledFieldCounts(): Record<string, Record<string, number>> {
    const wsScope = currentRequestWorkspaceId().trim()
    const cached = this.filledCountsCache.get(wsScope)
    if (cached && cached.version === this.statsVersion) {
      return cached.data
    }
    const live = new Map(
      this.list().map((pack) => [
        pack.id,
        new Set(pack.fields.filter((field) => !field.deleted).map((field) => field.key)),
      ]),
    )
    const rows = this.ensure()
      .prepare(
        `SELECT a.pack_id, a.field_key, COUNT(*) AS cnt
         FROM tag_attr_index a
         WHERE trim(a.val_text) != ''
           AND NOT EXISTS (
             SELECT 1 FROM record_meta m
             WHERE m.collection = a.collection AND m.record_id = a.record_id AND m.deleted_at > 0
           )
         GROUP BY a.pack_id, a.field_key`,
      )
      .all() as Array<{ pack_id: string; field_key: string; cnt: number | bigint }>
    const out: Record<string, Record<string, number>> = {}
    for (const row of rows) {
      const keep = live.get(row.pack_id)
      if (keep && !keep.has(row.field_key)) continue
      const n = Number(row.cnt) || 0
      if (n <= 0) continue
      const counts = (out[row.pack_id] ??= {})
      counts[row.field_key] = n
    }
    this.filledCountsCache.set(wsScope, { version: this.statsVersion, data: out })
    return out
  }

  ensure() {
    const wsId = currentRequestWorkspaceId().trim()
    if (this.basePath !== ':memory:' && wsId && isWorkspaceShardingEnabled()) {
      return this.shardDbs.getOrCreate(wsId, () => {
        const shardDb = openWorkspaceBiuForBase(this.basePath, wsId)
        if (!this.initializedDbs.has(shardDb)) {
          this.ensureCreatedAtColumn(shardDb)
          this.ensureGroupIndexTables(shardDb)
          this.metaStore.ensureTables(shardDb)
          this.removeCollectedRowIndexes(shardDb)
          this.initializedDbs.add(shardDb)
        }
        return shardDb
      })
    }
    if (!this.db) this.open(':memory:')
    return this.db!
  }

  private getListCacheEntry(db: DatabaseSync) {
    const raw = unwrapSqliteHandle(db)
    let cached = this.listCache.get(raw)
    if (!cached || cached.version !== this.statsVersion) {
      const rows = db.prepare(`
        SELECT t.id, t.label, t.fields_json FROM tags t
        WHERE NOT EXISTS (
          SELECT 1 FROM record_meta m
          WHERE m.collection = '/tags' AND m.record_id = t.id AND m.deleted_at > 0
        )
        ORDER BY t.label
      `).all() as TagRow[]
      const packs = rows.map(packFromRow).filter((pack): pack is CollectionSchemaPack => Boolean(pack))
      const byId = new Map<string, CollectionSchemaPack>()
      const byLabel = new Map<string, CollectionSchemaPack>()
      for (const pack of packs) {
        byId.set(pack.id, pack)
        if (pack.label && !byLabel.has(pack.label)) byLabel.set(pack.label, pack)
      }
      cached = { version: this.statsVersion, packs, byId, byLabel }
      this.listCache.set(raw, cached)
    }
    return cached
  }

  list(query = ''): CollectionSchemaPack[] {
    const db = this.ensure()
    const q = query.trim().toLowerCase()
    const cached = this.getListCacheEntry(db)
    if (!q) return cached.packs.slice()
    return cached.packs.filter(
      (pack) => pack.id.toLowerCase().includes(q) || pack.label.toLowerCase().includes(q),
    )
  }

  entries(query = '', opts?: { ids?: readonly string[]; includeNotes?: boolean }): TagEntry[] {
    const db = this.ensure()
    const q = query.trim().toLowerCase()
    const notDeletedClause = `NOT EXISTS (
      SELECT 1 FROM record_meta m
      WHERE m.collection = '/tags' AND m.record_id = t.id AND m.deleted_at > 0
    )`
    let rows: TagRow[] = []
    if (opts?.ids !== undefined) {
      const unique = [...new Set(opts.ids.map((id) => String(id ?? '').trim()).filter(Boolean))]
      if (!unique.length) return []
      for (let i = 0; i < unique.length; i += BATCH_IN_CHUNK) {
        const slice = unique.slice(i, i + BATCH_IN_CHUNK)
        const ph = slice.map(() => '?').join(', ')
        const chunkRows = (
          q
            ? db
                .prepare(
                  `SELECT t.id, t.label, t.fields_json, t.created_at, t.updated_at
                   FROM tags t
                   WHERE t.id IN (${ph})
                     AND (instr(lower(t.id), ?) > 0 OR instr(lower(t.label), ?) > 0)
                     AND ${notDeletedClause}
                   ORDER BY t.label`,
                )
                .all(...slice, q, q)
            : db
                .prepare(
                  `SELECT t.id, t.label, t.fields_json, t.created_at, t.updated_at
                   FROM tags t
                   WHERE t.id IN (${ph})
                     AND ${notDeletedClause}
                   ORDER BY t.label`,
                )
                .all(...slice)
        ) as TagRow[]
        for (const r of chunkRows) rows.push(r)
      }
      if (unique.length > BATCH_IN_CHUNK) {
        rows.sort((a, b) => a.label.localeCompare(b.label))
      }
    } else {
      rows = (
        q
          ? db
              .prepare(
                `SELECT t.id, t.label, t.fields_json, t.created_at, t.updated_at
                 FROM tags t
                 WHERE (instr(lower(t.id), ?) > 0 OR instr(lower(t.label), ?) > 0)
                   AND ${notDeletedClause}
                 ORDER BY t.label`,
              )
              .all(q, q)
          : db
              .prepare(
                `SELECT t.id, t.label, t.fields_json, t.created_at, t.updated_at
                 FROM tags t
                 WHERE ${notDeletedClause}
                 ORDER BY t.label`,
              )
              .all()
      ) as TagRow[]
    }
    if (!rows.length) return []
    const notesMap = opts?.includeNotes === false ? null : readTagNotesBatch(db, rows.map((r) => r.id))
    return rows
      .map((row) => entryFromRow(db, row, notesMap ? (notesMap.get(row.id) ?? '') : ''))
      .filter((item): item is TagEntry => item !== null)
  }

  get(idOrLabel: string): CollectionSchemaPack | null {
    const want = String(idOrLabel ?? '').trim()
    if (!want) return null
    const db = this.ensure()
    const cached = this.getListCacheEntry(db)
    const hit = cached.byId.get(want) ?? cached.byLabel.get(want)
    if (hit) return hit
    // Fallback to direct SQL for soft-deleted tags not present in live listCache
    const row = db
      .prepare('SELECT id, label, fields_json FROM tags WHERE id = ? OR label = ? LIMIT 1')
      .get(want, want) as TagRow | undefined
    return row ? packFromRow(row) : null
  }

  entry(idOrLabel: string): TagEntry | null {
    const want = String(idOrLabel ?? '').trim()
    if (!want) return null
    const row = this.ensure()
      .prepare(`SELECT ${TAG_ROW_SQL} FROM tags WHERE id = ? OR label = ? LIMIT 1`)
      .get(want, want) as TagRow | undefined
    return row ? entryFromRow(this.ensure(), row) : null
  }

  replace(tags: unknown[]): CollectionSchemaPack[] {
    const db = this.ensure()
    const next = tags.map((item) => normalizeSchemaPack(item)).filter((item): item is CollectionSchemaPack => Boolean(item))
    const keep = new Set(next.map((tag) => tag.id))
    db.exec('SAVEPOINT tag_replace')
    try {
      for (const tag of next) {
        this.savePack(tag)
      }
      const existing = db.prepare('SELECT id FROM tags').all() as Array<{ id: string }>
      for (const row of existing) {
        if (keep.has(row.id)) continue
        db.prepare('DELETE FROM tag_stamps WHERE tag_id = ?').run(row.id)
        db.prepare('DELETE FROM tags WHERE id = ?').run(row.id)
        this.dropTagGroupIndexes(row.id)
      }
      db.exec('RELEASE SAVEPOINT tag_replace')
      this.invalidateStatsCache()
    } catch (error) {
      db.exec('ROLLBACK TO SAVEPOINT tag_replace')
      db.exec('RELEASE SAVEPOINT tag_replace')
      throw error
    }
    return this.list()
  }

  upsert(raw: unknown, notes?: string): CollectionSchemaPack {
    const pack = normalizeSchemaPack(raw)
    if (!pack) throw new Error('invalid 标签')
    const nextNotes = notes !== undefined ? String(notes) : undefined
    if (this.isDeleted(TAGS_COLLECTION_PATH, pack.id)) this.restoreDeleted(TAGS_COLLECTION_PATH, pack.id)
    this.savePack(pack, nextNotes)
    this.invalidateStatsCache()
    return pack
  }

  removeTag(id: string): boolean {
    const db = this.ensure()
    const want = String(id ?? '').trim()
    if (!want) return false
    db.exec('SAVEPOINT tag_remove')
    try {
      db.prepare('DELETE FROM tag_stamps WHERE tag_id = ?').run(want)
      const result = db.prepare('DELETE FROM tags WHERE id = ?').run(want)
      this.dropTagGroupIndexes(want)
      db.exec('RELEASE SAVEPOINT tag_remove')
      this.invalidateStatsCache()
      return Number(result.changes) > 0
    } catch (error) {
      db.exec('ROLLBACK TO SAVEPOINT tag_remove')
      db.exec('RELEASE SAVEPOINT tag_remove')
      throw error
    }
  }

  stampCounts(): Record<string, number> {
    const rows = this.ensure()
      .prepare(
        `SELECT s.tag_id, COUNT(*) AS n
         FROM tag_stamps s
         WHERE NOT EXISTS (
           SELECT 1 FROM record_meta m
           WHERE m.collection = s.collection AND m.record_id = s.record_id AND m.deleted_at > 0
         )
         GROUP BY s.tag_id`,
      )
      .all() as Array<{ tag_id: string; n: number | bigint }>
    const out: Record<string, number> = {}
    for (const row of rows) out[row.tag_id] = Number(row.n)
    return out
  }

  indexRecord(collection: string, recordId: string, title: string, tagIds: string[]) {
    const db = this.ensure()
    const ids = [...new Set(tagIds.map((id) => String(id).trim()).filter(Boolean))]
    db.exec('SAVEPOINT tag_stamp_write')
    try {
      db.prepare('DELETE FROM tag_stamps WHERE collection = ? AND record_id = ?').run(collection, recordId)
      const insert = db.prepare(
        'INSERT INTO tag_stamps (tag_id, collection, record_id, title) VALUES (?, ?, ?, ?)',
      )
      for (const tagId of ids) insert.run(tagId, collection, recordId, title)
      db.exec('RELEASE tag_stamp_write')
    } catch (error) {
      db.exec('ROLLBACK TO tag_stamp_write')
      db.exec('RELEASE tag_stamp_write')
      throw error
    }
  }

  recordTagsBatch(collection: string, recordIds: readonly string[]): Map<string, SchemaFieldValue | null> {
    const out = new Map<string, SchemaFieldValue | null>()
    const unique = [...new Set(recordIds.filter(Boolean))]
    if (!unique.length) return out
    for (const id of unique) out.set(id, null)
    const db = this.ensure()
    for (let i = 0; i < unique.length; i += BATCH_IN_CHUNK) {
      const slice = unique.slice(i, i + BATCH_IN_CHUNK)
      const ph = slice.map(() => '?').join(', ')
      const rows = db
        .prepare(`SELECT record_id, tag_json FROM tag_record_values WHERE collection = ? AND record_id IN (${ph})`)
        .all(collection, ...slice) as Array<{ record_id: string; tag_json: string }>
      for (const row of rows) {
        out.set(row.record_id, normalizeSchemaValue(row.tag_json))
      }
    }
    return out
  }

  recordMetasBatch(collection: string, recordIds: readonly string[]): Map<string, RecordMetaSnapshot | null> {
    const out = new Map<string, RecordMetaSnapshot | null>()
    const unique = [...new Set(recordIds.filter(Boolean))]
    if (!unique.length) return out
    for (const id of unique) out.set(id, null)
    const db = this.ensure()
    for (let i = 0; i < unique.length; i += BATCH_IN_CHUNK) {
      const slice = unique.slice(i, i + BATCH_IN_CHUNK)
      const ph = slice.map(() => '?').join(', ')
      const rows = db
        .prepare(
          `SELECT record_id, emoji, sort_order, tags_json, created_by_json, updated_by_json, deleted_at
           FROM record_meta WHERE collection = ? AND record_id IN (${ph})`,
        )
        .all(collection, ...slice) as Array<{
        record_id: string
        emoji: string | null
        sort_order?: string | null
        tags_json: string | null
        created_by_json?: string | null
        updated_by_json?: string | null
        deleted_at?: number | null
      }>
      for (const row of rows) {
        out.set(row.record_id, parseMetaRow(row))
      }
    }
    return out
  }

  /**
   * 批量预取分页切片的 tag_record_values 与 record_meta，在同步装饰/扫描回调期间将 3N 次点查收敛为 2 次批量 IN 查询。
   */
  withPrefetchedOverlays<T>(
    pairs: ReadonlyArray<{ collection: string; recordId: string }>,
    opts: { tags?: boolean; meta?: boolean },
    fn: () => T,
  ): T {
    if (!pairs.length || (!opts.tags && !opts.meta)) return fn()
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
    const frame: OverlayPrefetchFrame = {}
    if (opts.tags) {
      const map = new Map<string, SchemaFieldValue | null>()
      for (const [col, ids] of byCol) {
        const batch = this.recordTagsBatch(col, ids)
        for (const [id, val] of batch) map.set(`${col}\0${id}`, val)
      }
      frame.tags = map
    }
    if (opts.meta) {
      const map = new Map<string, RecordMetaSnapshot | null>()
      for (const [col, ids] of byCol) {
        const batch = this.recordMetasBatch(col, ids)
        for (const [id, val] of batch) map.set(`${col}\0${id}`, val)
      }
      frame.meta = map
    }
    this.prefetchStack.push(frame)
    try {
      return fn()
    } finally {
      this.prefetchStack.pop()
    }
  }

  recordTag(collection: string, recordId: string): SchemaFieldValue | null {
    if (this.prefetchStack.length) {
      const key = `${collection}\0${recordId}`
      for (let i = this.prefetchStack.length - 1; i >= 0; i -= 1) {
        const map = this.prefetchStack[i]!.tags
        if (map && map.has(key)) return map.get(key) ?? null
      }
    }
    const row = this.ensure()
      .prepare('SELECT tag_json FROM tag_record_values WHERE collection = ? AND record_id = ?')
      .get(collection, recordId) as { tag_json: string } | undefined
    if (!row) return null
    return normalizeSchemaValue(row.tag_json)
  }

  writeRecordTag(collection: string, recordId: string, tag: unknown, title: string) {
    return this.writeRecordTagInternal(collection, recordId, tag, title, this.list(), false)
  }

  private writeRecordTagInternal(
    collection: string,
    recordId: string,
    tag: unknown,
    title: string,
    packs: CollectionSchemaPack[],
    skipStatsInvalidate: boolean,
  ) {
    const value = retainArchivedSchemaValue(tag, packs)
    const db = this.ensure()
    db.exec('SAVEPOINT tag_value_write')
    let committed = false
    try {
      if (isEmptySchemaValue(value)) {
        db.prepare('DELETE FROM tag_record_values WHERE collection = ? AND record_id = ?').run(collection, recordId)
        this.indexRecord(collection, recordId, title, [])
        this.syncAttrIndexRecord(collection, recordId, value)
        this.updateGroupRecord(collection, recordId, value)
        db.exec('RELEASE SAVEPOINT tag_value_write')
        committed = true
        if (!skipStatsInvalidate) this.invalidateStatsCache()
        this.invalidatePrefetchKey(collection, recordId, 'tags')
        return value
      }
      db.prepare(
        `INSERT INTO tag_record_values (collection, record_id, tag_json)
         VALUES (?, ?, ?)
         ON CONFLICT(collection, record_id) DO UPDATE SET tag_json = excluded.tag_json`,
      ).run(collection, recordId, JSON.stringify(value))
      this.indexRecord(collection, recordId, title, value.tags)
      this.syncAttrIndexRecord(collection, recordId, value)
      this.updateGroupRecord(collection, recordId, value)
      db.exec('RELEASE SAVEPOINT tag_value_write')
      committed = true
      if (!skipStatsInvalidate) this.invalidateStatsCache()
      this.invalidatePrefetchKey(collection, recordId, 'tags')
      return value
    } catch (error) {
      if (!committed) {
        try {
          db.exec('ROLLBACK TO SAVEPOINT tag_value_write')
          db.exec('RELEASE SAVEPOINT tag_value_write')
        } catch {
          /* ignore rollback failure */
        }
      }
      throw error
    }
  }

  private syncAttrIndexRecord(collection: string, recordId: string, value: SchemaFieldValue, targetDb?: DatabaseSync) {
    const db = targetDb ?? this.ensure()
    db.prepare('DELETE FROM tag_attr_index WHERE collection = ? AND record_id = ?').run(collection, recordId)
    if (!value.tags.length) return
    const insert = db.prepare(
      `INSERT OR REPLACE INTO tag_attr_index (collection, pack_id, field_key, record_id, val_text, val_num)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    for (const packId of value.tags) {
      const bag = value.values[packId]
      if (!bag || typeof bag !== 'object') continue
      for (const [fieldKey, raw] of Object.entries(bag)) {
        if (!this.bagValueFilled(raw)) continue
        let valText = ''
        let valNum: number | null = null
        if (typeof raw === 'number' && Number.isFinite(raw)) {
          valText = String(raw)
          valNum = raw
        } else if (typeof raw === 'boolean') {
          valText = raw ? 'true' : 'false'
          valNum = raw ? 1 : 0
        } else if (typeof raw === 'string') {
          valText = raw
          const trimmed = raw.trim()
          if (trimmed && /^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
            const n = Number(trimmed)
            if (Number.isFinite(n)) valNum = n
          }
        } else if (Array.isArray(raw)) {
          valText = raw.map((item) => String(item ?? '').trim()).filter(Boolean).join(', ')
          if (!valText) continue
        } else if (typeof raw === 'object') {
          try {
            valText = JSON.stringify(raw)
          } catch {
            valText = ''
          }
        }
        if (!valText.trim() && valNum === null) continue
        insert.run(collection, packId, fieldKey, recordId, valText, valNum)
      }
    }
  }

  private updateGroupRecord(collection: string, recordId: string, tag: unknown) {
    const fields = this.ensure().prepare('SELECT field FROM tag_group_fields WHERE collection = ?').all(collection) as Array<{ field: string }>
    for (const { field } of fields) this.indexGroupRecord(collection, field, recordId, tag)
  }

  recordMeta(collection: string, recordId: string) {
    if (this.prefetchStack.length) {
      const key = `${collection}\0${recordId}`
      for (let i = this.prefetchStack.length - 1; i >= 0; i -= 1) {
        const map = this.prefetchStack[i]!.meta
        if (map && map.has(key)) return map.get(key) ?? null
      }
    }
    return this.metaStore.recordMeta(collection, recordId)
  }

  recordBanner(collection: string, recordId: string): PageBanner | null {
    return this.metaStore.recordBanner(collection, recordId)
  }

  writeRecordBanner(collection: string, recordId: string, banner: PageBanner | null) {
    return this.metaStore.writeRecordBanner(collection, recordId, banner)
  }

  rememberBannerGallery(banner: PageBanner, title = '自定义') {
    this.metaStore.rememberBannerGallery(banner, title)
  }

  listBannerGallery(): BannerGalleryItem[] {
    return this.metaStore.listBannerGallery()
  }

  forgetBannerGallery(id: string) {
    return this.metaStore.forgetBannerGallery(id)
  }

  writeRecordMeta(
    collection: string,
    recordId: string,
    patch: {
      emoji?: string
      sortOrder?: string
      tags?: string[]
      createdBy?: PersonValue | null
      updatedBy?: PersonValue[] | PersonValue | null
    },
  ) {
    const res = this.metaStore.writeRecordMeta(collection, recordId, patch)
    this.invalidatePrefetchKey(collection, recordId, 'meta')
    return res
  }

  deletedIds(collection: string) {
    return this.metaStore.deletedIds(collection)
  }

  isDeleted(collection: string, recordId: string) {
    return this.metaStore.isDeleted(collection, recordId)
  }

  markDeleted(collection: string, recordId: string, at = Date.now()) {
    this.metaStore.markDeleted(collection, recordId, at)
    this.deletedRev += 1
    this.invalidateStatsCache()
    this.invalidatePrefetchKey(collection, recordId, 'meta')
  }

  restoreDeleted(collection: string, recordId: string) {
    this.metaStore.restoreDeleted(collection, recordId)
    this.deletedRev += 1
    this.invalidateStatsCache()
    this.invalidatePrefetchKey(collection, recordId, 'meta')
  }

  listDeleted() {
    return this.metaStore.listDeleted()
  }

  removeRecord(collection: string, recordId: string) {
    const db = this.ensure()
    db.prepare('DELETE FROM tag_stamps WHERE collection = ? AND record_id = ?').run(collection, recordId)
    db.prepare('DELETE FROM tag_record_values WHERE collection = ? AND record_id = ?').run(collection, recordId)
    db.prepare('DELETE FROM tag_attr_index WHERE collection = ? AND record_id = ?').run(collection, recordId)
    db.prepare('DELETE FROM tag_group_values WHERE collection = ? AND record_id = ?').run(collection, recordId)
    this.metaStore.removeRecordMetaRows(collection, recordId)
    this.deletedRev += 1
    this.invalidateStatsCache()
    this.invalidatePrefetchKey(collection, recordId, 'both')
  }

  putAttachment(row: { name: string; etag: string; mime: string; bytes: number; kind?: string; storage?: string }) {
    this.metaStore.putAttachment(row)
  }

  linkContentRef(collection: string, recordId: string, name: string, source = 'content') {
    this.metaStore.linkContentRef(collection, recordId, name, source)
  }

  replaceContentRefs(collection: string, recordId: string, content: Iterable<string>, banner: Iterable<string> = []) {
    this.metaStore.replaceContentRefs(collection, recordId, content, banner)
  }

  replaceAssetRefs(collection: string, recordId: string, names: Iterable<string>) {
    this.metaStore.replaceAssetRefs(collection, recordId, names)
  }

  upsertBlockRef(collection: string, recordId: string, blockId: string, name: string, source: string) {
    this.metaStore.upsertBlockRef(collection, recordId, blockId, name, source)
  }

  replaceBlockRefs(
    collection: string,
    recordId: string,
    blockId: string,
    refs: Array<{ name: string; source: string }>,
  ) {
    this.metaStore.replaceBlockRefs(collection, recordId, blockId, refs)
  }

  dropBlockRefs(collection: string, recordId: string, blockId?: string) {
    this.metaStore.dropBlockRefs(collection, recordId, blockId)
  }

  listedAttachmentNames(collection: string, recordId: string): string[] {
    return this.metaStore.listedAttachmentNames(collection, recordId)
  }

  recordsReferencingAsset(name: string) {
    return this.metaStore.recordsReferencingAsset(name)
  }

  stampedIds(collection: string, tagIdOrLabel: string): Set<string> {
    const tag = this.get(tagIdOrLabel)
    const tagId = tag?.id ?? tagIdOrLabel
    const rows = this.ensure()
      .prepare('SELECT record_id FROM tag_stamps WHERE collection = ? AND tag_id = ?')
      .all(collection, tagId) as Array<{ record_id: string }>
    return new Set(rows.map((row) => row.record_id))
  }

  stampedCollections(): string[] {
    const rows = this.ensure()
      .prepare('SELECT DISTINCT collection FROM tag_stamps')
      .all() as Array<{ collection: string }>
    return rows.map((row) => row.collection).filter(Boolean)
  }

  collect(idOrLabel: string): { tag: CollectionSchemaPack | null; items: TagStamp[] } {
    const tag = this.get(idOrLabel)
    const tagId = tag?.id ?? String(idOrLabel ?? '').trim()
    if (!tagId) return { tag: null, items: [] }
    const rows = this.ensure()
      .prepare(
        'SELECT tag_id, collection, record_id, title FROM tag_stamps WHERE tag_id = ? ORDER BY collection, record_id',
      )
      .all(tagId) as StampRow[]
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
}
