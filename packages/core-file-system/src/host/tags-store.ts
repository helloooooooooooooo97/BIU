import { AsyncLocalStorage } from 'node:async_hooks'
import { BoundedMap } from '@biu/web-client/cache'
import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import {
  writeEditorContentAsync,
  readEditorContentAsync,
} from '@biu/host-storage/editor-content'
import {
  createSqlParams,
  executeBatchInsert,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
  strposSql,
} from '@biu/host-storage/sql-portable'
import {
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
import { parseStoredBanner, type BannerGalleryItem, type PageBanner } from '../page-banner.ts'
import { RecordMetaStore, parseMetaRow, type RawRecordMetaRow, type RecordMetaSnapshot } from './record-meta-store.ts'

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

const TAG_ROW_SQL = 'id, label, fields_json, created_at, updated_at'
const BATCH_IN_CHUNK = 500

type OverlayPrefetchFrame = {
  tags?: Map<string, SchemaFieldValue | null>
  meta?: Map<string, RecordMetaSnapshot | null>
  banners?: Map<string, PageBanner | null>
}

type TagListCacheEntry = {
  version: number
  packs: CollectionSchemaPack[]
  byId: Map<string, CollectionSchemaPack>
  byLabel: Map<string, CollectionSchemaPack>
}

function buildTagListCacheEntry(version: number, rows: TagRow[]): TagListCacheEntry {
  const packs = rows.map(packFromRow).filter((pack): pack is CollectionSchemaPack => Boolean(pack))
  const byId = new Map<string, CollectionSchemaPack>()
  const byLabel = new Map<string, CollectionSchemaPack>()
  for (const pack of packs) {
    byId.set(pack.id, pack)
    if (pack.label && !byLabel.has(pack.label)) byLabel.set(pack.label, pack)
  }
  return { version, packs, byId, byLabel }
}

function buildAttrIndexRows(
  collection: string,
  recordId: string,
  value: SchemaFieldValue,
  bagValueFilled: (v: unknown) => boolean,
): Array<[string, string, string, string, string, number | null]> {
  if (!value.tags.length) return []
  const rows: Array<[string, string, string, string, string, number | null]> = []
  for (const packId of value.tags) {
    const bag = value.values[packId]
    if (!bag || typeof bag !== 'object') continue
    for (const [fieldKey, raw] of Object.entries(bag)) {
      if (!bagValueFilled(raw)) continue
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
      rows.push([collection, packId, fieldKey, recordId, valText, valNum])
    }
  }
  return rows
}

/** 分面目录由 File System 管：目录 + 跨表倒排，查询不扫全表。 */
export class TagStore {
  private rootDriver: SqlDriverPort | null = null
  private ownsDriver = false
  private ensuredGroupDrivers = new WeakSet<SqlDriverPort>()
  private ensuringGroupDrivers = new WeakMap<SqlDriverPort, Promise<void>>()
  readonly metaStore = new RecordMetaStore(() => this.ensureDriver())
  private statsVersion = 0
  private deletedRev = 0
  private onDeletedChange: ((event: { workspaceId: string; collection: string }) => void) | null = null
  private asyncPrefetchAls = new AsyncLocalStorage<OverlayPrefetchFrame>()
  private filledCountsCache = new BoundedMap<string, { version: number; data: Record<string, Record<string, number>> }>(64)
  private observedOptionsCache = new BoundedMap<string, { version: number; data: Record<string, string[]> }>(256)
  private driverListCache = new BoundedMap<string, TagListCacheEntry>(64)
  private deletedIdsCache = new BoundedMap<string, { rev: number; ids: Set<string> }>(256)

  constructor(driver?: SqlDriverPort, opts?: { ownsDriver?: boolean }) {
    if (driver) this.setSqlDriver(driver, opts)
  }

  setSqlDriver(driver: SqlDriverPort | null, opts?: { ownsDriver?: boolean }) {
    this.closeOwnedDriver(driver)
    this.rootDriver = driver
    this.ownsDriver = Boolean(driver && opts?.ownsDriver)
    this.driverListCache.clear()
    this.deletedIdsCache.clear()
    this.invalidateStatsCache()
    return this
  }

  private closeOwnedDriver(except?: SqlDriverPort | null) {
    if (!this.rootDriver || this.rootDriver === except) return
    const prev = this.rootDriver
    const owned = this.ownsDriver
    this.rootDriver = null
    this.ownsDriver = false
    if (owned) {
      void prev.close().catch(() => undefined)
    }
  }

  /** Register a hook notified whenever soft-delete/restore mutates `record_meta.deleted_at` (used for cross-pod cache invalidation). */
  setDeletedChangeHook(hook: ((event: { workspaceId: string; collection: string }) => void) | null) {
    this.onDeletedChange = hook
  }

  /** Invalidate cached deleted IDs (all workspaces, or a single workspace/collection scope). */
  invalidateDeletedCache(workspaceId?: string, collection?: string) {
    const ws = workspaceId?.trim() ?? ''
    if (!ws) {
      this.deletedRev += 1
      this.deletedIdsCache.clear()
      return
    }
    const prefix = collection ? `${ws}\0${collection}` : `${ws}\0`
    for (const key of this.deletedIdsCache.keys()) {
      if (collection ? key === prefix : key.startsWith(prefix)) {
        this.deletedIdsCache.delete(key)
      }
    }
  }

  hasSqlDriver(): boolean {
    return Boolean(this.rootDriver)
  }

  driverFor(workspaceId?: string): SqlDriverPort | null {
    if (!this.rootDriver) return null
    const ws = String(workspaceId !== undefined ? workspaceId : currentRequestWorkspaceId()).trim()
    return typeof this.rootDriver.forWorkspace === 'function' ? this.rootDriver.forWorkspace(ws) : this.rootDriver
  }

  /** Always returns the injected `SqlDriverPort` (scoped to the active request workspace). */
  ensureDriver(workspaceId?: string): SqlDriverPort {
    const existing = this.driverFor(workspaceId)
    if (!existing) {
      throw new Error('TagStore requires an injected SqlDriverPort via constructor or setSqlDriver()')
    }
    return existing
  }

  getCacheStats() {
    return {
      filledCounts: { size: this.filledCountsCache.size, maxSize: this.filledCountsCache.maxSize },
      observedOptions: { size: this.observedOptionsCache.size, maxSize: this.observedOptionsCache.maxSize },
      shards: 0,
    }
  }

  deletedRevision(): number {
    return this.deletedRev
  }

  private invalidateStatsCache() {
    this.statsVersion += 1
    this.filledCountsCache.clear()
    this.observedOptionsCache.clear()
    this.driverListCache.clear()
  }

  private invalidatePrefetchKey(collection: string, recordId: string, kind: 'tags' | 'meta' | 'banner' | 'both') {
    const key = `${collection}\0${recordId}`
    const asyncFrame = this.asyncPrefetchAls.getStore()
    if (asyncFrame) {
      if (kind === 'tags' || kind === 'both') asyncFrame.tags?.delete(key)
      if (kind === 'meta' || kind === 'both') asyncFrame.meta?.delete(key)
      if (kind === 'banner' || kind === 'both') asyncFrame.banners?.delete(key)
    }
  }

  close() {
    this.closeOwnedDriver()
    this.driverListCache.clear()
    this.deletedIdsCache.clear()
    this.invalidateStatsCache()
  }

  dispose() {
    this.close()
  }

  closeWorkspace(workspaceId: string) {
    const ws = workspaceId.trim()
    if (ws) {
      this.driverListCache.delete(ws)
      this.deletedIdsCache.clear()
      this.deletedRev += 1
      this.invalidateStatsCache()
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

  private bagValueFilled(value: unknown) {
    if (value == null) return false
    if (typeof value === 'string' && !value.trim()) return false
    if (Array.isArray(value) && value.length === 0) return false
    return true
  }

  // ---- Pure in-memory cache readers (populated by async prefetch / listAsync / deletedIdsAsync) ----

  list(query = ''): CollectionSchemaPack[] {
    const q = query.trim().toLowerCase()
    const wsScope = currentRequestWorkspaceId().trim()
    const cached = this.driverListCache.get(wsScope)
    if (!cached || cached.version !== this.statsVersion) return []
    if (!q) return cached.packs.slice()
    return cached.packs.filter(
      (pack) => pack.id.toLowerCase().includes(q) || pack.label.toLowerCase().includes(q),
    )
  }

  get(idOrLabel: string): CollectionSchemaPack | null {
    const want = String(idOrLabel ?? '').trim()
    if (!want) return null
    const wsScope = currentRequestWorkspaceId().trim()
    const cached = this.driverListCache.get(wsScope)
    if (cached && cached.version === this.statsVersion) {
      return cached.byId.get(want) ?? cached.byLabel.get(want) ?? null
    }
    return null
  }

  recordTag(collection: string, recordId: string): SchemaFieldValue | null {
    const key = `${collection}\0${recordId}`
    const asyncFrame = this.asyncPrefetchAls.getStore()
    if (asyncFrame?.tags && asyncFrame.tags.has(key)) {
      return asyncFrame.tags.get(key) ?? null
    }
    return null
  }

  recordMeta(collection: string, recordId: string): RecordMetaSnapshot | null {
    const key = `${collection}\0${recordId}`
    const asyncFrame = this.asyncPrefetchAls.getStore()
    if (asyncFrame?.meta && asyncFrame.meta.has(key)) {
      return asyncFrame.meta.get(key) ?? null
    }
    return null
  }

  recordBanner(collection: string, recordId: string): PageBanner | null {
    const key = `${collection}\0${recordId}`
    const asyncFrame = this.asyncPrefetchAls.getStore()
    if (asyncFrame?.banners && asyncFrame.banners.has(key)) {
      return asyncFrame.banners.get(key) ?? null
    }
    return null
  }

  deletedIds(collection: string): Set<string> {
    const cacheKey = `${currentRequestWorkspaceId().trim()}\0${collection}`
    const hit = this.deletedIdsCache.get(cacheKey)
    if (hit && hit.rev === this.deletedRev) return hit.ids
    return new Set()
  }

  isDeleted(collection: string, recordId: string): boolean {
    const key = `${collection}\0${recordId}`
    const asyncFrame = this.asyncPrefetchAls.getStore()
    if (asyncFrame?.meta && asyncFrame.meta.has(key)) {
      const meta = asyncFrame.meta.get(key)
      return Boolean(meta?.deletedAt && meta.deletedAt > 0)
    }
    const cacheKey = `${currentRequestWorkspaceId().trim()}\0${collection}`
    const hit = this.deletedIdsCache.get(cacheKey)
    if (hit && hit.rev === this.deletedRev) return hit.ids.has(recordId)
    return false
  }

  // ---- Native Async SqlDriverPort APIs (unified SQLite & PostgreSQL) ----

  private async readTagNotesBatchAsync(driver: SqlDriverPort, ids: readonly string[]): Promise<Map<string, string>> {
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

  private async getDriverListCacheEntryAsync(driver: SqlDriverPort): Promise<TagListCacheEntry> {
    await this.ensureGroupIndexTablesAsync(driver)
    const wsScope = currentRequestWorkspaceId().trim()
    let cached = this.driverListCache.get(wsScope)
    if (!cached || cached.version !== this.statsVersion) {
      const rows = await queryNativeOrFallback<TagRow>(
        driver,
        `SELECT t.id, t.label, t.fields_json FROM tags t
         WHERE NOT EXISTS (
           SELECT 1 FROM record_meta m
           WHERE m.collection = '/tags' AND m.record_id = t.id AND m.deleted_at > 0
         )
         ORDER BY t.label`,
      )
      cached = buildTagListCacheEntry(this.statsVersion, rows)
      this.driverListCache.set(wsScope, cached)
    }
    return cached
  }

  async ensureListCachedAsync(): Promise<CollectionSchemaPack[]> {
    const driver = this.ensureDriver()
    const cached = await this.getDriverListCacheEntryAsync(driver)
    return cached.packs.slice()
  }

  async listAsync(query = ''): Promise<CollectionSchemaPack[]> {
    const driver = this.ensureDriver()
    const q = query.trim().toLowerCase()
    const cached = await this.getDriverListCacheEntryAsync(driver)
    if (!q) return cached.packs.slice()
    return cached.packs.filter(
      (pack) => pack.id.toLowerCase().includes(q) || pack.label.toLowerCase().includes(q),
    )
  }

  async getAsync(idOrLabel: string): Promise<CollectionSchemaPack | null> {
    const driver = this.ensureDriver()
    const want = String(idOrLabel ?? '').trim()
    if (!want) return null
    const cached = await this.getDriverListCacheEntryAsync(driver)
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

  async notesAsync(id: string): Promise<string> {
    const driver = this.ensureDriver()
    const want = String(id ?? '').trim()
    if (!want) return ''
    return readEditorContentAsync(driver, TAGS_COLLECTION_PATH, want)
  }

  async entryAsync(idOrLabel: string): Promise<TagEntry | null> {
    const driver = this.ensureDriver()
    await this.ensureGroupIndexTablesAsync(driver)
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

  async entriesAsync(query = '', opts?: { ids?: readonly string[]; includeNotes?: boolean }): Promise<TagEntry[]> {
    const driver = this.ensureDriver()
    await this.ensureGroupIndexTablesAsync(driver)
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
    const notesMap = opts?.includeNotes === false ? null : await this.readTagNotesBatchAsync(driver, rows.map((r) => r.id))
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

  private async ensureGroupIndexTablesAsync(driver: SqlDriverPort): Promise<void> {
    if (driver.dialect === 'postgres' || this.ensuredGroupDrivers.has(driver)) return
    let pending = this.ensuringGroupDrivers.get(driver)
    if (!pending) {
      pending = (async () => {
        await this.metaStore.ensureTablesAsync(driver)
        const tagCols = await driver.query<{ name: string }>('PRAGMA table_info(tags)')
        if (tagCols.length > 0 && !tagCols.some((c) => c.name === 'created_at')) {
          await driver.execRaw('ALTER TABLE tags ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0')
        }
        await driver.execRaw('UPDATE tags SET created_at = updated_at WHERE created_at = 0 AND updated_at > 0')
        const valTextIdxExpr = driver.dialect === 'postgres' ? 'left(val_text, 256)' : 'val_text'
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
          CREATE INDEX IF NOT EXISTS tag_attr_text ON tag_attr_index(collection, pack_id, field_key, ${valTextIdxExpr}, record_id);
          CREATE INDEX IF NOT EXISTS tag_attr_num ON tag_attr_index(collection, pack_id, field_key, val_num, record_id);
          CREATE INDEX IF NOT EXISTS tag_attr_pack_field_val ON tag_attr_index(pack_id, field_key, ${valTextIdxExpr});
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
              attrRows.push(
                ...buildAttrIndexRows(row.collection, row.record_id, normalizeSchemaValue(row.tag_json), (v) =>
                  this.bagValueFilled(v),
                ),
              )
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
        this.ensuredGroupDrivers.add(driver)
      })().finally(() => {
        this.ensuringGroupDrivers.delete(driver)
      })
      this.ensuringGroupDrivers.set(driver, pending)
    }
    await pending
  }

  private async dropTagGroupIndexesAsync(tx: SqlDriverPort | SqlTx, tagId: string, fieldKey?: string): Promise<void> {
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

  private async savePackAsync(driver: SqlDriverPort, pack: CollectionSchemaPack, notes?: string): Promise<void> {
    await this.ensureGroupIndexTablesAsync(driver)
    const now = Date.now()
    const prev = await this.getAsync(pack.id)
    const prevNotes = notes !== undefined && prev ? await this.notesAsync(pack.id) : ''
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
    const renames = this.detectFieldKeyRenames(prev.fields, pack.fields)
    if (renames.size > 0) await this.migrateRecordBagKeysAsync(driver, pack.id, renames)
    const liveNext = new Map(pack.fields.filter((field) => !field.deleted).map((field) => [field.key, field]))
    await this.ensureGroupIndexTablesAsync(driver)
    for (const field of prev.fields.filter((item) => !item.deleted)) {
      const next = liveNext.get(field.key)
      if (!next || JSON.stringify(next) !== JSON.stringify(field)) {
        await this.dropTagGroupIndexesAsync(driver, pack.id, field.key)
      }
    }
  }

  private async migrateRecordBagKeysAsync(driver: SqlDriverPort, tagId: string, renames: Map<string, string>): Promise<void> {
    const want = String(tagId ?? '').trim()
    if (!want || renames.size === 0) return
    const p = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<{ collection: string; record_id: string; tag_json: string }>(
      driver,
      `SELECT collection, record_id, tag_json FROM tag_record_values WHERE ${strposSql(driver.dialect, 'tag_json', p.add(want))} > 0`,
      p.params,
    )
    if (!rows.length) return
    const packs = await this.listAsync()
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
      await this.writeRecordTagInternalAsync(driver, row.collection, row.record_id, { tags: parsed.tags, values }, row.record_id, packs, true)
    }
    if (anyChanged) this.invalidateStatsCache()
  }

  async upsertAsync(raw: unknown, notes?: string): Promise<CollectionSchemaPack> {
    const driver = this.ensureDriver()
    const pack = normalizeSchemaPack(raw)
    if (!pack) throw new Error('invalid 标签')
    const nextNotes = notes !== undefined ? String(notes) : undefined
    if (await this.isDeletedAsync(TAGS_COLLECTION_PATH, pack.id)) {
      await this.restoreDeletedAsync(TAGS_COLLECTION_PATH, pack.id)
    }
    await this.savePackAsync(driver, pack, nextNotes)
    this.invalidateStatsCache()
    return pack
  }

  async replaceAsync(tags: unknown[]): Promise<CollectionSchemaPack[]> {
    const driver = this.ensureDriver()
    const next = tags.map((item) => normalizeSchemaPack(item)).filter((item): item is CollectionSchemaPack => Boolean(item))
    const keep = new Set(next.map((tag) => tag.id))
    for (const tag of next) {
      await this.savePackAsync(driver, tag)
    }
    const existing = await queryNativeOrFallback<{ id: string }>(driver, 'SELECT id FROM tags')
    await this.ensureGroupIndexTablesAsync(driver)
    for (const row of existing) {
      if (keep.has(row.id)) continue
      const p1 = createSqlParams(driver.dialect)
      await executeNativeOrFallback(driver, `DELETE FROM tag_stamps WHERE tag_id = ${p1.add(row.id)}`, p1.params)
      const p2 = createSqlParams(driver.dialect)
      await executeNativeOrFallback(driver, `DELETE FROM tags WHERE id = ${p2.add(row.id)}`, p2.params)
      await this.dropTagGroupIndexesAsync(driver, row.id)
    }
    this.invalidateStatsCache()
    return this.listAsync()
  }

  async removeTagAsync(id: string): Promise<boolean> {
    const driver = this.ensureDriver()
    const want = String(id ?? '').trim()
    if (!want) return false
    await this.ensureGroupIndexTablesAsync(driver)
    const removed = await driver.transaction(async (tx) => {
      const p1 = createSqlParams(tx.dialect)
      await executeNativeOrFallback(tx, `DELETE FROM tag_stamps WHERE tag_id = ${p1.add(want)}`, p1.params)
      const p2 = createSqlParams(tx.dialect)
      const result = await executeNativeOrFallback(tx, `DELETE FROM tags WHERE id = ${p2.add(want)}`, p2.params)
      await this.dropTagGroupIndexesAsync(tx, want)
      return Number(result.changes) > 0
    })
    this.invalidateStatsCache()
    return removed
  }

  async stampCountsAsync(): Promise<Record<string, number>> {
    const driver = this.ensureDriver()
    await this.ensureGroupIndexTablesAsync(driver)
    const rows = await queryNativeOrFallback<{ tag_id: string; n: number | bigint }>(
      driver,
      `SELECT s.tag_id, COUNT(*) AS n
       FROM tag_stamps s
       WHERE NOT EXISTS (
         SELECT 1 FROM record_meta m
         WHERE m.collection = s.collection AND m.record_id = s.record_id AND m.deleted_at > 0
       )
       GROUP BY s.tag_id`,
    )
    const out: Record<string, number> = {}
    for (const row of rows) out[row.tag_id] = Number(row.n)
    return out
  }

  async observedFieldOptionsAsync(tagId: string, limit = 20): Promise<Record<string, string[]>> {
    const driver = this.ensureDriver()
    const want = String(tagId ?? '').trim()
    if (!want) return {}
    const wsScope = currentRequestWorkspaceId().trim()
    const cacheKey = `${wsScope}\0${want}\0${limit}`
    const cached = this.observedOptionsCache.get(cacheKey)
    if (cached && cached.version === this.statsVersion) return cached.data
    const pack = await this.getAsync(want)
    if (!pack) return {}
    const selectFields = pack.fields.filter(
      (f) => !f.deleted && (f.type === 'select' || f.type === 'multi-select') && !f.enum?.length,
    )
    if (!selectFields.length) return {}
    await this.ensureGroupIndexTablesAsync(driver)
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
    this.observedOptionsCache.set(cacheKey, { version: this.statsVersion, data: out })
    return out
  }

  async filledFieldCountsAsync(): Promise<Record<string, Record<string, number>>> {
    const driver = this.ensureDriver()
    const wsScope = currentRequestWorkspaceId().trim()
    const cached = this.filledCountsCache.get(wsScope)
    if (cached && cached.version === this.statsVersion) return cached.data
    const packs = await this.listAsync()
    await this.ensureGroupIndexTablesAsync(driver)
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
    this.filledCountsCache.set(wsScope, { version: this.statsVersion, data: out })
    return out
  }

  async indexRecordAsync(collection: string, recordId: string, title: string, tagIds: string[]): Promise<void> {
    const driver = this.ensureDriver()
    const ids = [...new Set(tagIds.map((id) => String(id).trim()).filter(Boolean))]
    await driver.transaction((tx) => this.indexRecordInTxAsync(tx, collection, recordId, title, ids))
  }

  private async indexRecordInTxAsync(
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

  async recordTagsBatchAsync(collection: string, recordIds: readonly string[]): Promise<Map<string, SchemaFieldValue | null>> {
    const driver = this.ensureDriver()
    const out = new Map<string, SchemaFieldValue | null>()
    const unique = [...new Set(recordIds.filter(Boolean))]
    if (!unique.length) return out
    for (const id of unique) out.set(id, null)
    const chunkSize = driver.dialect === 'postgres' ? unique.length : BATCH_IN_CHUNK
    for (let i = 0; i < unique.length; i += chunkSize) {
      const slice = unique.slice(i, i + chunkSize)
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
    return out
  }

  async recordMetasBatchAsync(collection: string, recordIds: readonly string[]): Promise<Map<string, RecordMetaSnapshot | null>> {
    const driver = this.ensureDriver()
    await this.metaStore.ensureTablesAsync(driver)
    const out = new Map<string, RecordMetaSnapshot | null>()
    const unique = [...new Set(recordIds.filter(Boolean))]
    if (!unique.length) return out
    for (const id of unique) out.set(id, null)
    const chunkSize = driver.dialect === 'postgres' ? unique.length : BATCH_IN_CHUNK
    for (let i = 0; i < unique.length; i += chunkSize) {
      const slice = unique.slice(i, i + chunkSize)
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
    return out
  }

  async recordBannersBatchAsync(collection: string, recordIds: readonly string[]): Promise<Map<string, PageBanner | null>> {
    const driver = this.ensureDriver()
    const out = new Map<string, PageBanner | null>()
    const unique = [...new Set(recordIds.filter(Boolean))]
    if (!unique.length) return out
    for (const id of unique) out.set(id, null)
    const chunkSize = driver.dialect === 'postgres' ? unique.length : BATCH_IN_CHUNK
    for (let i = 0; i < unique.length; i += chunkSize) {
      const slice = unique.slice(i, i + chunkSize)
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
    return out
  }

  /**
   * Async request-isolated prefetch of `tag_record_values`, `record_meta`, `record_banners`,
   * plus optional warming of `tags` list cache & `deletedIds` cache so synchronous overlay /
   * decoration passes run with zero N+1 queries on SQLite.
   */
  async withPrefetchedOverlaysAsync<T>(
    pairs: ReadonlyArray<{ collection: string; recordId: string }>,
    opts: {
      tags?: boolean
      meta?: boolean
      banners?: boolean
      warmList?: boolean
      warmDeletedCollections?: readonly string[]
    },
    fn: () => T | Promise<T>,
  ): Promise<T> {
    if (opts.warmList && this.rootDriver) {
      await this.ensureListCachedAsync()
    }
    if (opts.warmDeletedCollections?.length && this.rootDriver) {
      const cols = [...new Set(opts.warmDeletedCollections.filter(Boolean))]
      await Promise.all(cols.map((col) => this.deletedIdsAsync(col)))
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
    const parent = this.asyncPrefetchAls.getStore()
    const frame: OverlayPrefetchFrame = {
      tags: parent?.tags ? new Map(parent.tags) : undefined,
      meta: parent?.meta ? new Map(parent.meta) : undefined,
      banners: parent?.banners ? new Map(parent.banners) : undefined,
    }
    if (opts.tags) {
      const map = frame.tags ?? new Map<string, SchemaFieldValue | null>()
      for (const [col, ids] of byCol) {
        const batch = await this.recordTagsBatchAsync(col, ids)
        for (const [id, val] of batch) map.set(`${col}\0${id}`, val)
      }
      frame.tags = map
    }
    if (opts.meta) {
      const map = frame.meta ?? new Map<string, RecordMetaSnapshot | null>()
      for (const [col, ids] of byCol) {
        const batch = await this.recordMetasBatchAsync(col, ids)
        for (const [id, val] of batch) map.set(`${col}\0${id}`, val)
      }
      frame.meta = map
    }
    if (opts.banners) {
      const map = frame.banners ?? new Map<string, PageBanner | null>()
      for (const [col, ids] of byCol) {
        const batch = await this.recordBannersBatchAsync(col, ids)
        for (const [id, val] of batch) map.set(`${col}\0${id}`, val)
      }
      frame.banners = map
    }
    return this.asyncPrefetchAls.run(frame, fn)
  }

  async recordTagAsync(collection: string, recordId: string): Promise<SchemaFieldValue | null> {
    const key = `${collection}\0${recordId}`
    const asyncFrame = this.asyncPrefetchAls.getStore()
    if (asyncFrame?.tags && asyncFrame.tags.has(key)) {
      return asyncFrame.tags.get(key) ?? null
    }
    const driver = this.ensureDriver()
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<{ tag_json: string }>(
      driver,
      `SELECT tag_json FROM tag_record_values WHERE collection = ${p.add(collection)} AND record_id = ${p.add(recordId)}`,
      p.params,
    )
    if (!row) return null
    return normalizeSchemaValue(row.tag_json)
  }

  async writeRecordTagAsync(
    collection: string,
    recordId: string,
    tag: unknown,
    title: string,
  ): Promise<SchemaFieldValue> {
    const driver = this.ensureDriver()
    const packs = await this.listAsync()
    return this.writeRecordTagInternalAsync(driver, collection, recordId, tag, title, packs, false)
  }

  private async writeRecordTagInternalAsync(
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
    const attrRows = buildAttrIndexRows(collection, recordId, value, (v) => this.bagValueFilled(v))
    const empty = isEmptySchemaValue(value)
    await this.ensureGroupIndexTablesAsync(driver)

    await driver.transaction(async (tx) => {
      if (empty) {
        const pDel = createSqlParams(tx.dialect)
        await executeNativeOrFallback(
          tx,
          `DELETE FROM tag_record_values WHERE collection = ${pDel.add(collection)} AND record_id = ${pDel.add(recordId)}`,
          pDel.params,
        )
        await this.indexRecordInTxAsync(tx, collection, recordId, title, [])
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
        await this.indexRecordInTxAsync(tx, collection, recordId, title, stampIds)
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

    if (!skipStatsInvalidate) this.invalidateStatsCache()
    this.invalidatePrefetchKey(collection, recordId, 'tags')
    return value
  }

  async ensureGroupIndexAsync(collection: string, field: string): Promise<boolean> {
    const driver = this.ensureDriver()
    const parsed = parseTagFlatColumnKey(field)
    const pack = parsed ? await this.getAsync(parsed.packId) : null
    const spec = parsed && pack?.fields.find((item) => item.key === parsed.fieldKey && !item.deleted)
    const strategy = spec && strategyForField(spec)
    if (!spec || !strategy || !['select', 'multi-select', 'tag', 'person', 'ref', 'multi-ref'].includes(strategy.kind)) {
      return false
    }
    const signature = JSON.stringify(spec)
    await this.ensureGroupIndexTablesAsync(driver)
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

  async attributeGroupsAsync(
    collection: string,
    field: string,
    visibleIds: string[],
  ): Promise<Array<{ key: string; total: number }> | null> {
    const driver = this.ensureDriver()
    if (!(await this.ensureGroupIndexAsync(collection, field))) return null
    const uniqueIds = [...new Set(visibleIds)]
    if (uniqueIds.length === 0) return [{ key: '', total: 0 }]

    const groupTotals = new Map<string, number>()
    let filledCount = 0
    const chunkSize = driver.dialect === 'postgres' ? uniqueIds.length : BATCH_IN_CHUNK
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

  async removeRecordAsync(collection: string, recordId: string): Promise<void> {
    const driver = this.ensureDriver()
    await this.ensureGroupIndexTablesAsync(driver)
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
    this.deletedRev += 1
    this.deletedIdsCache.clear()
    this.invalidateStatsCache()
    this.invalidatePrefetchKey(collection, recordId, 'both')
  }

  async stampedIdsAsync(collection: string, tagIdOrLabel: string): Promise<Set<string>> {
    const driver = this.ensureDriver()
    const tag = await this.getAsync(tagIdOrLabel)
    const tagId = tag?.id ?? tagIdOrLabel
    const p = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<{ record_id: string }>(
      driver,
      `SELECT record_id FROM tag_stamps WHERE collection = ${p.add(collection)} AND tag_id = ${p.add(tagId)}`,
      p.params,
    )
    return new Set(rows.map((row) => row.record_id))
  }

  async stampedCollectionsAsync(): Promise<string[]> {
    const driver = this.ensureDriver()
    const rows = await queryNativeOrFallback<{ collection: string }>(
      driver,
      'SELECT DISTINCT collection FROM tag_stamps',
    )
    return rows.map((row) => row.collection).filter(Boolean)
  }

  async collectAsync(idOrLabel: string): Promise<{ tag: CollectionSchemaPack | null; items: TagStamp[] }> {
    const driver = this.ensureDriver()
    const tag = await this.getAsync(idOrLabel)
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

  // ---- Async MetaStore Delegates ----

  async recordMetaAsync(collection: string, recordId: string): Promise<RecordMetaSnapshot | null> {
    const key = `${collection}\0${recordId}`
    const asyncFrame = this.asyncPrefetchAls.getStore()
    if (asyncFrame?.meta && asyncFrame.meta.has(key)) {
      return asyncFrame.meta.get(key) ?? null
    }
    return this.metaStore.recordMetaAsync(collection, recordId)
  }

  async writeRecordMetaAsync(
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
    const res = await this.metaStore.writeRecordMetaAsync(collection, recordId, patch)
    this.invalidatePrefetchKey(collection, recordId, 'meta')
    return res
  }

  async recordBannerAsync(collection: string, recordId: string): Promise<PageBanner | null> {
    const key = `${collection}\0${recordId}`
    const asyncFrame = this.asyncPrefetchAls.getStore()
    if (asyncFrame?.banners && asyncFrame.banners.has(key)) {
      return asyncFrame.banners.get(key) ?? null
    }
    return this.metaStore.recordBannerAsync(collection, recordId)
  }

  async writeRecordBannerAsync(collection: string, recordId: string, banner: PageBanner | null): Promise<PageBanner | null> {
    const res = await this.metaStore.writeRecordBannerAsync(collection, recordId, banner)
    this.invalidatePrefetchKey(collection, recordId, 'banner')
    return res
  }

  async rememberBannerGalleryAsync(banner: PageBanner, title = '自定义'): Promise<void> {
    await this.metaStore.rememberBannerGalleryAsync(banner, title)
  }

  async listBannerGalleryAsync(): Promise<BannerGalleryItem[]> {
    return this.metaStore.listBannerGalleryAsync()
  }

  async forgetBannerGalleryAsync(id: string): Promise<boolean> {
    return this.metaStore.forgetBannerGalleryAsync(id)
  }

  async deletedIdsAsync(collection: string): Promise<Set<string>> {
    const wsScope = currentRequestWorkspaceId().trim()
    const cacheKey = `${wsScope}\0${collection}`
    const hit = this.deletedIdsCache.get(cacheKey)
    if (hit && hit.rev === this.deletedRev) return hit.ids

    const curDriver = this.ensureDriver()
    let ids: Set<string>
    if (curDriver.dialect === 'sqlite' && wsScope) {
      // Desktop sharded SQLite: workspace shard overrides legacy base SQLite.
      // Any record explicitly live in the shard (`deleted_at IS NULL`) overrides a stale
      // soft-delete marker in the base file so restored records never stay hidden.
      const { deleted, explicitlyLive } = await this.metaStore.deletedStateAsync(collection, curDriver)
      ids = deleted
      const baseDriver = this.driverFor('')
      if (baseDriver && baseDriver !== curDriver) {
        try {
          const baseDeleted = await this.metaStore.deletedIdsAsync(collection, baseDriver)
          for (const id of baseDeleted) {
            if (!explicitlyLive.has(id)) ids.add(id)
          }
        } catch {
          /* ignore unreadable legacy base SQLite file */
        }
      }
    } else {
      // Cloud PostgreSQL 16 (and unsharded desktop SQLite): strictly query the active
      // workspace driver only — never touch `public` schema in PostgreSQL multi-tenant mode.
      ids = await this.metaStore.deletedIdsAsync(collection, curDriver)
    }

    this.deletedIdsCache.set(cacheKey, { rev: this.deletedRev, ids })
    return ids
  }

  async isDeletedAsync(collection: string, recordId: string): Promise<boolean> {
    const key = `${collection}\0${recordId}`
    const asyncFrame = this.asyncPrefetchAls.getStore()
    if (asyncFrame?.meta && asyncFrame.meta.has(key)) {
      const meta = asyncFrame.meta.get(key)
      return Boolean(meta?.deletedAt && meta.deletedAt > 0)
    }
    const deleted = await this.deletedIdsAsync(collection)
    return deleted.has(recordId)
  }

  async markDeletedAsync(collection: string, recordId: string, at = Date.now()): Promise<void> {
    await this.metaStore.markDeletedAsync(collection, recordId, at)
    this.deletedRev += 1
    this.deletedIdsCache.clear()
    this.invalidateStatsCache()
    this.invalidatePrefetchKey(collection, recordId, 'meta')
    this.onDeletedChange?.({ workspaceId: currentRequestWorkspaceId().trim(), collection })
  }

  async restoreDeletedAsync(collection: string, recordId: string): Promise<void> {
    const curDriver = this.ensureDriver()
    await this.metaStore.restoreDeletedAsync(collection, recordId, curDriver)
    const wsScope = currentRequestWorkspaceId().trim()
    if (curDriver.dialect === 'sqlite' && wsScope) {
      const baseDriver = this.driverFor('')
      if (baseDriver && baseDriver !== curDriver) {
        try {
          await this.metaStore.restoreDeletedAsync(collection, recordId, baseDriver)
        } catch {
          /* ignore unreadable/absent legacy base SQLite file */
        }
      }
    }
    this.deletedRev += 1
    this.deletedIdsCache.clear()
    this.invalidateStatsCache()
    this.invalidatePrefetchKey(collection, recordId, 'meta')
    this.onDeletedChange?.({ workspaceId: wsScope, collection })
  }

  async listDeletedAsync() {
    return this.metaStore.listDeletedAsync()
  }

  async putAttachmentAsync(row: { name: string; etag: string; mime: string; bytes: number; kind?: string; storage?: string }) {
    await this.metaStore.putAttachmentAsync(row)
  }

  async linkContentRefAsync(collection: string, recordId: string, name: string, source = 'content') {
    await this.metaStore.linkContentRefAsync(collection, recordId, name, source)
  }

  async replaceContentRefsAsync(collection: string, recordId: string, content: Iterable<string>, banner: Iterable<string> = []) {
    await this.metaStore.replaceContentRefsAsync(collection, recordId, content, banner)
  }

  async replaceAssetRefsAsync(collection: string, recordId: string, names: Iterable<string>) {
    await this.metaStore.replaceAssetRefsAsync(collection, recordId, names)
  }

  async upsertBlockRefAsync(collection: string, recordId: string, blockId: string, name: string, source: string) {
    await this.metaStore.upsertBlockRefAsync(collection, recordId, blockId, name, source)
  }

  async replaceBlockRefsAsync(
    collection: string,
    recordId: string,
    blockId: string,
    refs: Array<{ name: string; source: string }>,
  ) {
    await this.metaStore.replaceBlockRefsAsync(collection, recordId, blockId, refs)
  }

  async dropBlockRefsAsync(collection: string, recordId: string, blockId?: string) {
    await this.metaStore.dropBlockRefsAsync(collection, recordId, blockId)
  }

  async listedAttachmentNamesAsync(collection: string, recordId: string): Promise<string[]> {
    return this.metaStore.listedAttachmentNamesAsync(collection, recordId)
  }

  async recordsReferencingAssetAsync(name: string) {
    return this.metaStore.recordsReferencingAssetAsync(name)
  }
}
