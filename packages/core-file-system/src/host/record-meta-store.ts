import { replaceContentRefs as replaceContentRefsRows, replaceContentRefsAsync as replaceContentRefsRowsAsync } from '@biu/host-storage/editor-content'
import { upsertAttachmentRow } from '@biu/host-storage/cas'
import { upsertAttachmentRowAsync } from '@biu/host-storage'
import {
  createSqlParams,
  executeBatchInsert,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
  strposSql,
} from '@biu/host-storage/sql-portable'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import {
  asPerson,
  asPersonList,
  collectAssetNames,
  type PersonValue,
} from '@biu/type-file-system'
import { bannerGalleryId, isBannerPreset } from '../banner-presets.ts'
import {
  bannerToGalleryItem,
  parsePageBanner,
  parseStoredBanner,
  serializeBannerStorage,
  type BannerGalleryItem,
  type PageBanner,
} from '../page-banner.ts'
import { runInSqliteSyncTx } from './sqlite-tx.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

export type RecordMetaSnapshot = {
  emoji: string | null
  sortOrder: string | null
  tags: string[] | null
  createdBy: PersonValue | null
  updatedBy: PersonValue[]
  deletedAt: number | null
}

export type RawRecordMetaRow = {
  emoji: string | null
  sort_order?: string | null
  tags_json: string | null
  created_by_json?: string | null
  updated_by_json?: string | null
  deleted_at?: number | null
}

export function parseMetaRow(row: RawRecordMetaRow): RecordMetaSnapshot {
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

/**
 * 负责记录通用元数据（emoji / createdBy / updatedBy / deletedAt）、
 * 页面横幅（record_banners / banner_gallery）以及附件引用（content_refs / block_refs）的持久化与生命周期。
 */
export class RecordMetaStore {
  private ensuredDrivers = new WeakSet<SqlDriverPort>()
  private ensuringDrivers = new WeakMap<SqlDriverPort, Promise<void>>()

  constructor(
    private readonly ensureDb: () => DatabaseSync,
    private readonly resolveDriver?: () => SqlDriverPort | null,
  ) {}

  private driver(): SqlDriverPort | null {
    return this.resolveDriver?.() ?? null
  }

  async ensureTablesAsync(driver: SqlDriverPort): Promise<void> {
    if (this.ensuredDrivers.has(driver)) return
    let pending = this.ensuringDrivers.get(driver)
    if (!pending) {
      pending = (async () => {
        if (driver.dialect === 'postgres') {
          await driver.execRaw('ALTER TABLE record_meta ADD COLUMN IF NOT EXISTS sort_order TEXT')
        } else {
          const cols = await driver.query<{ name: string }>('PRAGMA table_info(record_meta)')
          const names = new Set(cols.map((col) => col.name))
          if (!names.has('created_by_json')) await driver.execRaw('ALTER TABLE record_meta ADD COLUMN created_by_json TEXT')
          if (!names.has('updated_by_json')) await driver.execRaw('ALTER TABLE record_meta ADD COLUMN updated_by_json TEXT')
          if (!names.has('deleted_at')) await driver.execRaw('ALTER TABLE record_meta ADD COLUMN deleted_at INTEGER')
          if (!names.has('sort_order')) await driver.execRaw('ALTER TABLE record_meta ADD COLUMN sort_order TEXT')
          await driver.execRaw('CREATE INDEX IF NOT EXISTS record_meta_deleted ON record_meta(collection, deleted_at)')
        }
        this.ensuredDrivers.add(driver)
      })().finally(() => {
        this.ensuringDrivers.delete(driver)
      })
      this.ensuringDrivers.set(driver, pending)
    }
    await pending
  }

  ensureTables(dbOverride?: DatabaseSync) {
    const db = dbOverride ?? this.ensureDb()
    const cols = db.prepare('PRAGMA table_info(record_meta)').all() as Array<{ name: string }>
    const names = new Set(cols.map((col) => col.name))
    if (!names.has('created_by_json')) db.exec(`ALTER TABLE record_meta ADD COLUMN created_by_json TEXT`)
    if (!names.has('updated_by_json')) db.exec(`ALTER TABLE record_meta ADD COLUMN updated_by_json TEXT`)
    if (!names.has('deleted_at')) db.exec(`ALTER TABLE record_meta ADD COLUMN deleted_at INTEGER`)
    if (!names.has('sort_order')) db.exec(`ALTER TABLE record_meta ADD COLUMN sort_order TEXT`)
    db.exec('CREATE INDEX IF NOT EXISTS record_meta_deleted ON record_meta(collection, deleted_at)')
    if (!names.has('banner_json')) return
    const rows = db
      .prepare('SELECT collection, record_id, banner_json FROM record_meta WHERE banner_json IS NOT NULL AND banner_json != \'\'')
      .all() as Array<{ collection: string; record_id: string; banner_json: string }>
    const put = db.prepare(
      `INSERT INTO record_banners (collection, record_id, kind, html)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(collection, record_id) DO UPDATE SET kind = excluded.kind, html = excluded.html`,
    )
    for (const row of rows) {
      let parsed: PageBanner | null = null
      try {
        parsed = parsePageBanner(JSON.parse(row.banner_json))
      } catch {
        parsed = parsePageBanner(row.banner_json)
      }
      if (!parsed) continue
      const serialized = serializeBannerStorage(parsed)
      put.run(row.collection, row.record_id, serialized.kind, serialized.raw)
    }
  }

  recordMeta(collection: string, recordId: string): RecordMetaSnapshot | null {
    const row = this.ensureDb()
      .prepare('SELECT emoji, sort_order, tags_json, created_by_json, updated_by_json, deleted_at FROM record_meta WHERE collection = ? AND record_id = ?')
      .get(collection, recordId) as RawRecordMetaRow | undefined
    if (!row) return null
    return parseMetaRow(row)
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
  ): { emoji: string | null; sortOrder: string | null; tags: string[] | null; createdBy: PersonValue | null; updatedBy: PersonValue[] } {
    this.ensureDb()
      .prepare(
        `INSERT INTO record_meta (collection, record_id, emoji, sort_order, tags_json, created_by_json, updated_by_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(collection, record_id) DO UPDATE SET
           emoji = COALESCE(excluded.emoji, record_meta.emoji),
           sort_order = COALESCE(excluded.sort_order, record_meta.sort_order),
           tags_json = COALESCE(excluded.tags_json, record_meta.tags_json),
           created_by_json = COALESCE(excluded.created_by_json, record_meta.created_by_json),
           updated_by_json = COALESCE(excluded.updated_by_json, record_meta.updated_by_json)`,
      )
      .run(
        collection,
        recordId,
        patch.emoji !== undefined ? String(patch.emoji ?? '') : null,
        patch.sortOrder !== undefined ? String(patch.sortOrder ?? '') : null,
        patch.tags !== undefined
          ? JSON.stringify([...new Set(patch.tags.map((item) => String(item).trim()).filter(Boolean))])
          : null,
        patch.createdBy !== undefined ? JSON.stringify(patch.createdBy) : null,
        patch.updatedBy !== undefined ? JSON.stringify(asPersonList(patch.updatedBy)) : null,
      )
    return this.recordMeta(collection, recordId) ?? { emoji: null, sortOrder: null, tags: null, createdBy: null, updatedBy: [], deletedAt: null }
  }

  recordBanner(collection: string, recordId: string): PageBanner | null {
    const row = this.ensureDb()
      .prepare('SELECT kind, html FROM record_banners WHERE collection = ? AND record_id = ?')
      .get(collection, recordId) as { kind?: string; html?: string } | undefined
    if (!row || typeof row.html !== 'string' || !row.html.trim()) return null
    return parseStoredBanner(row.kind, row.html)
  }

  /** 批量读取一页记录的横幅：N 次 `record_banners` 点查收敛为每 500 条 1 次 IN 查询。 */
  recordBannersBatch(collection: string, recordIds: readonly string[]): Map<string, PageBanner | null> {
    const out = new Map<string, PageBanner | null>()
    const unique = [...new Set(recordIds.filter(Boolean))]
    if (!collection || !unique.length) return out
    for (const id of unique) out.set(id, null)
    const db = this.ensureDb()
    const CHUNK = 500
    for (let i = 0; i < unique.length; i += CHUNK) {
      const slice = unique.slice(i, i + CHUNK)
      const ph = slice.map(() => '?').join(', ')
      const rows = db
        .prepare(`SELECT record_id, kind, html FROM record_banners WHERE collection = ? AND record_id IN (${ph})`)
        .all(collection, ...slice) as Array<{ record_id: string; kind?: string; html?: string }>
      for (const row of rows) {
        if (typeof row.html !== 'string' || !row.html.trim()) continue
        out.set(row.record_id, parseStoredBanner(row.kind, row.html))
      }
    }
    return out
  }

  writeRecordBanner(collection: string, recordId: string, banner: PageBanner | null) {
    const db = this.ensureDb()
    if (!banner) {
      db.prepare('DELETE FROM record_banners WHERE collection = ? AND record_id = ?').run(collection, recordId)
      return null
    }
    const serialized = serializeBannerStorage(banner)
    db.prepare(
      `INSERT INTO record_banners (collection, record_id, kind, html)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(collection, record_id) DO UPDATE SET kind = excluded.kind, html = excluded.html`,
    ).run(collection, recordId, serialized.kind, serialized.raw)
    if (!isBannerPreset(banner)) this.rememberBannerGallery(banner)
    return this.recordBanner(collection, recordId)
  }

  rememberBannerGallery(banner: PageBanner, title = '自定义') {
    if (isBannerPreset(banner)) return
    const serialized = serializeBannerStorage(banner)
    const raw = serialized.raw.trim()
    if (!raw) return
    const keySource = banner.kind === 'image' ? banner.url.trim() : raw
    const id = bannerGalleryId(serialized.kind, keySource)
    const resolvedTitle =
      title === '自定义' && banner.kind === 'image' && banner.credit?.trim() ? banner.credit.trim() : title
    this.ensureDb()
      .prepare(
        `INSERT INTO banner_gallery (id, kind, style, title, html, created_at)
         VALUES (?, ?, 'mine', ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, html = excluded.html, title = excluded.title`,
      )
      .run(id, serialized.kind, resolvedTitle, raw, Date.now())
  }

  listBannerGallery(): BannerGalleryItem[] {
    const rows = this.ensureDb()
      .prepare('SELECT id, kind, style, title, html FROM banner_gallery ORDER BY created_at DESC')
      .all() as Array<{ id: string; kind: string; style: string; title: string; html: string }>
    return rows.flatMap((row) => {
      const parsed = parseStoredBanner(row.kind, row.html)
      if (!parsed || isBannerPreset(parsed)) return []
      return [bannerToGalleryItem(row.id, row.style || 'mine', row.title || '自定义', parsed)]
    })
  }

  forgetBannerGallery(id: string) {
    const key = id.trim()
    if (!key) return false
    const result = this.ensureDb().prepare('DELETE FROM banner_gallery WHERE id = ?').run(key)
    return Number(result.changes) > 0
  }

  deletedIds(collection: string) {
    const rows = this.ensureDb()
      .prepare('SELECT record_id FROM record_meta WHERE collection = ? AND deleted_at IS NOT NULL AND deleted_at > 0')
      .all(collection) as Array<{ record_id: string }>
    return new Set(rows.map((row) => row.record_id))
  }

  isDeleted(collection: string, recordId: string) {
    const row = this.ensureDb()
      .prepare('SELECT deleted_at FROM record_meta WHERE collection = ? AND record_id = ?')
      .get(collection, recordId) as { deleted_at?: number | null } | undefined
    return Number(row?.deleted_at) > 0
  }

  markDeleted(collection: string, recordId: string, at = Date.now()) {
    this.ensureDb()
      .prepare(
        `INSERT INTO record_meta (collection, record_id, deleted_at)
         VALUES (?, ?, ?)
         ON CONFLICT(collection, record_id) DO UPDATE SET deleted_at = excluded.deleted_at`,
      )
      .run(collection, recordId, at)
  }

  restoreDeleted(collection: string, recordId: string) {
    this.ensureDb()
      .prepare('UPDATE record_meta SET deleted_at = NULL WHERE collection = ? AND record_id = ?')
      .run(collection, recordId)
  }

  listDeleted() {
    return this.ensureDb()
      .prepare(
        `SELECT collection, record_id, deleted_at FROM record_meta
         WHERE deleted_at IS NOT NULL AND deleted_at > 0
         ORDER BY deleted_at DESC`,
      )
      .all() as Array<{ collection: string; record_id: string; deleted_at: number }>
  }

  removeRecordMetaRows(collection: string, recordId: string) {
    const db = this.ensureDb()
    db.prepare('DELETE FROM record_meta WHERE collection = ? AND record_id = ?').run(collection, recordId)
    db.prepare('DELETE FROM record_banners WHERE collection = ? AND record_id = ?').run(collection, recordId)
    db.prepare('DELETE FROM content_refs WHERE collection = ? AND record_id = ?').run(collection, recordId)
    db.prepare('DELETE FROM block_refs WHERE collection = ? AND record_id = ?').run(collection, recordId)
  }

  putAttachment(row: { name: string; etag: string; mime: string; bytes: number; kind?: string; storage?: string }) {
    upsertAttachmentRow(this.ensureDb(), row)
  }

  linkContentRef(collection: string, recordId: string, name: string, source = 'content') {
    const file = String(name ?? '').trim()
    if (!file || !collection || !recordId) return
    this.ensureDb()
      .prepare('INSERT OR IGNORE INTO content_refs (collection, record_id, name, source) VALUES (?, ?, ?, ?)')
      .run(collection, recordId, file, source)
  }

  replaceContentRefs(collection: string, recordId: string, content: Iterable<string>, banner: Iterable<string> = []) {
    const db = this.ensureDb()
    runInSqliteSyncTx(db, () => {
      replaceContentRefsRows(db, collection, recordId, content, banner)
    })
  }

  replaceAssetRefs(collection: string, recordId: string, names: Iterable<string>) {
    const db = this.ensureDb()
    runInSqliteSyncTx(db, () => {
      db.prepare('DELETE FROM content_refs WHERE collection = ? AND record_id = ? AND source = ?').run(
        collection,
        recordId,
        'asset',
      )
      const insert = db.prepare(
        'INSERT OR IGNORE INTO content_refs (collection, record_id, name, source) VALUES (?, ?, ?, ?)',
      )
      for (const name of names) {
        const file = String(name ?? '').trim()
        if (file) insert.run(collection, recordId, file, 'asset')
      }
    })
  }

  upsertBlockRef(collection: string, recordId: string, blockId: string, name: string, source: string) {
    this.ensureDb()
      .prepare(
        `INSERT INTO block_refs (collection, record_id, block_id, name, source)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(collection, record_id, block_id, name, source) DO NOTHING`,
      )
      .run(collection, recordId, blockId, name, source)
  }

  replaceBlockRefs(
    collection: string,
    recordId: string,
    blockId: string,
    refs: Array<{ name: string; source: string }>,
  ) {
    const db = this.ensureDb()
    runInSqliteSyncTx(db, () => {
      db.prepare('DELETE FROM block_refs WHERE collection = ? AND record_id = ? AND block_id = ?').run(
        collection,
        recordId,
        blockId,
      )
      const insert = db.prepare(
        'INSERT INTO block_refs (collection, record_id, block_id, name, source) VALUES (?, ?, ?, ?, ?)',
      )
      for (const ref of refs) insert.run(collection, recordId, blockId, ref.name, ref.source)
    })
  }

  dropBlockRefs(collection: string, recordId: string, blockId?: string) {
    if (blockId) {
      this.ensureDb()
        .prepare('DELETE FROM block_refs WHERE collection = ? AND record_id = ? AND block_id = ?')
        .run(collection, recordId, blockId)
      return
    }
    this.ensureDb().prepare('DELETE FROM block_refs WHERE collection = ? AND record_id = ?').run(collection, recordId)
  }

  listedAttachmentNames(collection: string, recordId: string): string[] {
    const db = this.ensureDb()
    const names = new Set<string>()
    for (const row of db
      .prepare('SELECT name FROM content_refs WHERE collection = ? AND record_id = ?')
      .all(collection, recordId) as Array<{ name: string }>) {
      names.add(row.name)
    }
    for (const row of db
      .prepare('SELECT name FROM block_refs WHERE collection = ? AND record_id = ?')
      .all(collection, recordId) as Array<{ name: string }>) {
      names.add(row.name)
    }
    return [...names].sort()
  }

  recordsReferencingAsset(name: string) {
    const file = String(name ?? '').trim()
    const linked = this.ensureDb()
      .prepare(
        `SELECT collection, record_id FROM content_refs WHERE name = ?
         UNION
         SELECT collection, record_id FROM block_refs WHERE name = ?`,
      )
      .all(file, file) as Array<{ collection: string; record_id: string }>
    if (linked.length || !file) return linked
    const rows = this.ensureDb()
      .prepare('SELECT collection, record_id, tag_json FROM tag_record_values WHERE instr(tag_json, ?) > 0')
      .all(file) as Array<{ collection: string; record_id: string; tag_json?: string }>
    return rows.filter((row) => collectAssetNames(row.tag_json).has(file))
  }

  // ---- Native Async SqlDriverPort APIs (zero Atomics.wait) ----

  async recordMetaAsync(collection: string, recordId: string): Promise<RecordMetaSnapshot | null> {
    const driver = this.driver()
    if (!driver) return this.recordMeta(collection, recordId)
    await this.ensureTablesAsync(driver)
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<RawRecordMetaRow>(
      driver,
      `SELECT emoji, sort_order, tags_json, created_by_json, updated_by_json, deleted_at
       FROM record_meta WHERE collection = ${p.add(collection)} AND record_id = ${p.add(recordId)}`,
      p.params,
    )
    return row ? parseMetaRow(row) : null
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
  ): Promise<{ emoji: string | null; sortOrder: string | null; tags: string[] | null; createdBy: PersonValue | null; updatedBy: PersonValue[] }> {
    const driver = this.driver()
    if (!driver) return this.writeRecordMeta(collection, recordId, patch)
    await this.ensureTablesAsync(driver)
    const p = createSqlParams(driver.dialect)
    const sql = `INSERT INTO record_meta (collection, record_id, emoji, sort_order, tags_json, created_by_json, updated_by_json)
      VALUES (${p.add(collection)}, ${p.add(recordId)}, ${p.add(patch.emoji !== undefined ? String(patch.emoji ?? '') : null)}, ${p.add(patch.sortOrder !== undefined ? String(patch.sortOrder ?? '') : null)}, ${p.add(
        patch.tags !== undefined
          ? JSON.stringify([...new Set(patch.tags.map((item) => String(item).trim()).filter(Boolean))])
          : null,
      )}, ${p.add(patch.createdBy !== undefined ? JSON.stringify(patch.createdBy) : null)}, ${p.add(
        patch.updatedBy !== undefined ? JSON.stringify(asPersonList(patch.updatedBy)) : null,
      )})
      ON CONFLICT(collection, record_id) DO UPDATE SET
        emoji = COALESCE(EXCLUDED.emoji, record_meta.emoji),
        sort_order = COALESCE(EXCLUDED.sort_order, record_meta.sort_order),
        tags_json = COALESCE(EXCLUDED.tags_json, record_meta.tags_json),
        created_by_json = COALESCE(EXCLUDED.created_by_json, record_meta.created_by_json),
        updated_by_json = COALESCE(EXCLUDED.updated_by_json, record_meta.updated_by_json)`
    await executeNativeOrFallback(driver, sql, p.params)
    return (
      (await this.recordMetaAsync(collection, recordId)) ?? {
        emoji: null,
        sortOrder: null,
        tags: null,
        createdBy: null,
        updatedBy: [],
      }
    )
  }

  async recordBannerAsync(collection: string, recordId: string): Promise<PageBanner | null> {
    const driver = this.driver()
    if (!driver) return this.recordBanner(collection, recordId)
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<{ kind?: string; html?: string }>(
      driver,
      `SELECT kind, html FROM record_banners WHERE collection = ${p.add(collection)} AND record_id = ${p.add(recordId)}`,
      p.params,
    )
    if (!row || typeof row.html !== 'string' || !row.html.trim()) return null
    return parseStoredBanner(row.kind, row.html)
  }

  async writeRecordBannerAsync(collection: string, recordId: string, banner: PageBanner | null): Promise<PageBanner | null> {
    const driver = this.driver()
    if (!driver) return this.writeRecordBanner(collection, recordId, banner)
    if (!banner) {
      const p = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `DELETE FROM record_banners WHERE collection = ${p.add(collection)} AND record_id = ${p.add(recordId)}`,
        p.params,
      )
      return null
    }
    const serialized = serializeBannerStorage(banner)
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO record_banners (collection, record_id, kind, html)
       VALUES (${p.add(collection)}, ${p.add(recordId)}, ${p.add(serialized.kind)}, ${p.add(serialized.raw)})
       ON CONFLICT(collection, record_id) DO UPDATE SET kind = EXCLUDED.kind, html = EXCLUDED.html`,
      p.params,
    )
    if (!isBannerPreset(banner)) await this.rememberBannerGalleryAsync(banner)
    return this.recordBannerAsync(collection, recordId)
  }

  async rememberBannerGalleryAsync(banner: PageBanner, title = '自定义'): Promise<void> {
    const driver = this.driver()
    if (!driver) {
      this.rememberBannerGallery(banner, title)
      return
    }
    if (isBannerPreset(banner)) return
    const serialized = serializeBannerStorage(banner)
    const raw = serialized.raw.trim()
    if (!raw) return
    const keySource = banner.kind === 'image' ? banner.url.trim() : raw
    const id = bannerGalleryId(serialized.kind, keySource)
    const resolvedTitle =
      title === '自定义' && banner.kind === 'image' && banner.credit?.trim() ? banner.credit.trim() : title
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO banner_gallery (id, kind, style, title, html, created_at)
       VALUES (${p.add(id)}, ${p.add(serialized.kind)}, 'mine', ${p.add(resolvedTitle)}, ${p.add(raw)}, ${p.add(Date.now())})
       ON CONFLICT(id) DO UPDATE SET kind = EXCLUDED.kind, html = EXCLUDED.html, title = EXCLUDED.title`,
      p.params,
    )
  }

  async listBannerGalleryAsync(): Promise<BannerGalleryItem[]> {
    const driver = this.driver()
    if (!driver) return this.listBannerGallery()
    const rows = await queryNativeOrFallback<{ id: string; kind: string; style: string; title: string; html: string }>(
      driver,
      'SELECT id, kind, style, title, html FROM banner_gallery ORDER BY created_at DESC',
    )
    return rows.flatMap((row) => {
      const parsed = parseStoredBanner(row.kind, row.html)
      if (!parsed || isBannerPreset(parsed)) return []
      return [bannerToGalleryItem(row.id, row.style || 'mine', row.title || '自定义', parsed)]
    })
  }

  async forgetBannerGalleryAsync(id: string): Promise<boolean> {
    const driver = this.driver()
    if (!driver) return this.forgetBannerGallery(id)
    const key = id.trim()
    if (!key) return false
    const p = createSqlParams(driver.dialect)
    const result = await executeNativeOrFallback(
      driver,
      `DELETE FROM banner_gallery WHERE id = ${p.add(key)}`,
      p.params,
    )
    return Number(result.changes) > 0
  }

  async deletedIdsAsync(collection: string): Promise<Set<string>> {
    const driver = this.driver()
    if (!driver) return this.deletedIds(collection)
    await this.ensureTablesAsync(driver)
    const p = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<{ record_id: string }>(
      driver,
      `SELECT record_id FROM record_meta WHERE collection = ${p.add(collection)} AND deleted_at IS NOT NULL AND deleted_at > 0`,
      p.params,
    )
    return new Set(rows.map((row) => row.record_id))
  }

  async isDeletedAsync(collection: string, recordId: string): Promise<boolean> {
    const driver = this.driver()
    if (!driver) return this.isDeleted(collection, recordId)
    await this.ensureTablesAsync(driver)
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<{ deleted_at?: number | null }>(
      driver,
      `SELECT deleted_at FROM record_meta WHERE collection = ${p.add(collection)} AND record_id = ${p.add(recordId)}`,
      p.params,
    )
    return Number(row?.deleted_at) > 0
  }

  async markDeletedAsync(collection: string, recordId: string, at = Date.now()): Promise<void> {
    const driver = this.driver()
    if (!driver) {
      this.markDeleted(collection, recordId, at)
      return
    }
    await this.ensureTablesAsync(driver)
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO record_meta (collection, record_id, deleted_at)
       VALUES (${p.add(collection)}, ${p.add(recordId)}, ${p.add(at)})
       ON CONFLICT(collection, record_id) DO UPDATE SET deleted_at = EXCLUDED.deleted_at`,
      p.params,
    )
  }

  async restoreDeletedAsync(collection: string, recordId: string): Promise<void> {
    const driver = this.driver()
    if (!driver) {
      this.restoreDeleted(collection, recordId)
      return
    }
    await this.ensureTablesAsync(driver)
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE record_meta SET deleted_at = NULL WHERE collection = ${p.add(collection)} AND record_id = ${p.add(recordId)}`,
      p.params,
    )
  }

  async listDeletedAsync(): Promise<Array<{ collection: string; record_id: string; deleted_at: number }>> {
    const driver = this.driver()
    if (!driver) return this.listDeleted()
    await this.ensureTablesAsync(driver)
    return queryNativeOrFallback<{ collection: string; record_id: string; deleted_at: number }>(
      driver,
      `SELECT collection, record_id, deleted_at FROM record_meta
       WHERE deleted_at IS NOT NULL AND deleted_at > 0
       ORDER BY deleted_at DESC`,
    )
  }

  async removeRecordMetaRowsAsync(collection: string, recordId: string): Promise<void> {
    const driver = this.driver()
    if (!driver) {
      this.removeRecordMetaRows(collection, recordId)
      return
    }
    await driver.transaction(async (tx) => {
      for (const table of ['record_meta', 'record_banners', 'content_refs', 'block_refs']) {
        const p = createSqlParams(tx.dialect)
        await executeNativeOrFallback(
          tx,
          `DELETE FROM ${table} WHERE collection = ${p.add(collection)} AND record_id = ${p.add(recordId)}`,
          p.params,
        )
      }
    })
  }

  async putAttachmentAsync(row: { name: string; etag: string; mime: string; bytes: number; kind?: string; storage?: string }): Promise<void> {
    const driver = this.driver()
    if (!driver) {
      this.putAttachment(row)
      return
    }
    await upsertAttachmentRowAsync(driver, row)
  }

  async linkContentRefAsync(collection: string, recordId: string, name: string, source = 'content'): Promise<void> {
    const driver = this.driver()
    if (!driver) {
      this.linkContentRef(collection, recordId, name, source)
      return
    }
    const file = String(name ?? '').trim()
    if (!file || !collection || !recordId) return
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO content_refs (collection, record_id, name, source)
       VALUES (${p.add(collection)}, ${p.add(recordId)}, ${p.add(file)}, ${p.add(source)})
       ON CONFLICT (collection, record_id, name, source) DO NOTHING`,
      p.params,
    )
  }

  async replaceContentRefsAsync(
    collection: string,
    recordId: string,
    content: Iterable<string>,
    banner: Iterable<string> = [],
  ): Promise<void> {
    const driver = this.driver()
    if (!driver) {
      this.replaceContentRefs(collection, recordId, content, banner)
      return
    }
    await replaceContentRefsRowsAsync(driver, collection, recordId, content, banner)
  }

  async replaceAssetRefsAsync(collection: string, recordId: string, names: Iterable<string>): Promise<void> {
    const driver = this.driver()
    if (!driver) {
      this.replaceAssetRefs(collection, recordId, names)
      return
    }
    const clean = [...new Set([...names].map((n) => String(n ?? '').trim()).filter(Boolean))]
    await driver.transaction(async (tx) => {
      const p = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `DELETE FROM content_refs WHERE collection = ${p.add(collection)} AND record_id = ${p.add(recordId)} AND source = ${p.add('asset')}`,
        p.params,
      )
      if (clean.length > 0) {
        await executeBatchInsert(tx, {
          table: 'content_refs',
          columns: ['collection', 'record_id', 'name', 'source'],
          rows: clean,
          mapRow: (file) => [collection, recordId, file, 'asset'],
          conflictColumns: ['collection', 'record_id', 'name', 'source'],
          onConflict: 'nothing',
        })
      }
    })
  }

  async upsertBlockRefAsync(collection: string, recordId: string, blockId: string, name: string, source: string): Promise<void> {
    const driver = this.driver()
    if (!driver) {
      this.upsertBlockRef(collection, recordId, blockId, name, source)
      return
    }
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO block_refs (collection, record_id, block_id, name, source)
       VALUES (${p.add(collection)}, ${p.add(recordId)}, ${p.add(blockId)}, ${p.add(name)}, ${p.add(source)})
       ON CONFLICT(collection, record_id, block_id, name, source) DO NOTHING`,
      p.params,
    )
  }

  async replaceBlockRefsAsync(
    collection: string,
    recordId: string,
    blockId: string,
    refs: Array<{ name: string; source: string }>,
  ): Promise<void> {
    const driver = this.driver()
    if (!driver) {
      this.replaceBlockRefs(collection, recordId, blockId, refs)
      return
    }
    await driver.transaction(async (tx) => {
      const p = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `DELETE FROM block_refs WHERE collection = ${p.add(collection)} AND record_id = ${p.add(recordId)} AND block_id = ${p.add(blockId)}`,
        p.params,
      )
      if (refs.length > 0) {
        await executeBatchInsert(tx, {
          table: 'block_refs',
          columns: ['collection', 'record_id', 'block_id', 'name', 'source'],
          rows: refs,
          mapRow: (ref) => [collection, recordId, blockId, ref.name, ref.source],
          conflictColumns: ['collection', 'record_id', 'block_id', 'name', 'source'],
          onConflict: 'nothing',
        })
      }
    })
  }

  async dropBlockRefsAsync(collection: string, recordId: string, blockId?: string): Promise<void> {
    const driver = this.driver()
    if (!driver) {
      this.dropBlockRefs(collection, recordId, blockId)
      return
    }
    const p = createSqlParams(driver.dialect)
    if (blockId) {
      await executeNativeOrFallback(
        driver,
        `DELETE FROM block_refs WHERE collection = ${p.add(collection)} AND record_id = ${p.add(recordId)} AND block_id = ${p.add(blockId)}`,
        p.params,
      )
      return
    }
    await executeNativeOrFallback(
      driver,
      `DELETE FROM block_refs WHERE collection = ${p.add(collection)} AND record_id = ${p.add(recordId)}`,
      p.params,
    )
  }

  async listedAttachmentNamesAsync(collection: string, recordId: string): Promise<string[]> {
    const driver = this.driver()
    if (!driver) return this.listedAttachmentNames(collection, recordId)
    const names = new Set<string>()
    const p1 = createSqlParams(driver.dialect)
    const contentRows = await queryNativeOrFallback<{ name: string }>(
      driver,
      `SELECT name FROM content_refs WHERE collection = ${p1.add(collection)} AND record_id = ${p1.add(recordId)}`,
      p1.params,
    )
    for (const row of contentRows) names.add(row.name)
    const p2 = createSqlParams(driver.dialect)
    const blockRows = await queryNativeOrFallback<{ name: string }>(
      driver,
      `SELECT name FROM block_refs WHERE collection = ${p2.add(collection)} AND record_id = ${p2.add(recordId)}`,
      p2.params,
    )
    for (const row of blockRows) names.add(row.name)
    return [...names].sort()
  }

  async recordsReferencingAssetAsync(name: string): Promise<Array<{ collection: string; record_id: string }>> {
    const driver = this.driver()
    if (!driver) return this.recordsReferencingAsset(name)
    const file = String(name ?? '').trim()
    const p1 = createSqlParams(driver.dialect)
    const linked = await queryNativeOrFallback<{ collection: string; record_id: string }>(
      driver,
      `SELECT collection, record_id FROM content_refs WHERE name = ${p1.add(file)}
       UNION
       SELECT collection, record_id FROM block_refs WHERE name = ${p1.add(file)}`,
      p1.params,
    )
    if (linked.length || !file) return linked
    const p2 = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<{ collection: string; record_id: string; tag_json?: string }>(
      driver,
      `SELECT collection, record_id, tag_json FROM tag_record_values WHERE ${strposSql(driver.dialect, 'tag_json', p2.add(file))} > 0`,
      p2.params,
    )
    return rows.filter((row) => collectAssetNames(row.tag_json).has(file))
  }
}
