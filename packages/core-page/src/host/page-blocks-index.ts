import type {
  CollectionListPageQuery,
  CollectionListPageResult,
  DbRecord,
} from '@biu/type-file-system'
import { recordBuiltinValues } from '@biu/type-file-system'
import { listPageBlockFences, pageBlockData, pageBlockRecordId, parsePageBlockRecordId, uniquifyPageBlockMarkdown, defaultPageBlockTitle } from '@biu/core-editor/host'
import { assetNamesFromBlock, assetNamesFromHtml } from '@biu/type-file-system'
import { collectBlockDataAssetNames, extractDocEditorBlocks, isEditorDoc } from '@biu/type-file-system/editor-doc'
import {
  EditorContentConflictError,
  readEditorDocRecord,
  readEditorDocRecordAsync,
  writeEditorContent,
  writeEditorContentAsync,
} from '@biu/host-storage/editor-content'
import { replacePageBlockRefs } from '@biu/host-storage/cas'
import { replacePageBlockRefsAsync } from '@biu/host-storage'
import { unwrapSqliteHandle } from '@biu/host-storage/sqlite'
import {
  caseInsensitiveOrderSql,
  createSqlParams,
  executeBatchInsert,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import type { ObservabilityPort, SqlDriverPort } from '@biu/host-runtime/ports'
import type { PagesStore, PageRow } from './store.ts'

export const PAGE_BLOCK_HOT_WINDOW_MS = 5 * 60 * 1000
export const PAGE_BLOCK_HOT_LIMIT = 24
export const PAGE_BLOCK_WARM_LIMIT = 8
export const PAGE_BLOCK_TICK_MS = 15_000
export const PAGE_BLOCK_MAX_IDLE_TICK_MS = 120_000
export const PAGE_BLOCK_SYNC_FRESH_MS = 3_000
export const PAGE_BLOCK_YIELD_BUDGET_MS = 8
export const EDITOR_BLOCK_COLLECTIONS = ['/pages', '/tags', '/skills', '/plugins'] as const
const EDITOR_BLOCK_COLLECTION_PLACEHOLDERS = EDITOR_BLOCK_COLLECTIONS.map(() => '?').join(',')

const snapshotIndexesEnsured = new WeakSet<import('node:sqlite').DatabaseSync>()
const recordMetaTableCache = new WeakMap<import('node:sqlite').DatabaseSync, boolean>()

function ensureSnapshotIndexesOnce(db: import('node:sqlite').DatabaseSync): void {
  const raw = unwrapSqliteHandle(db)
  if (snapshotIndexesEnsured.has(raw)) return
  snapshotIndexesEnsured.add(raw)
  try {
    db.exec(`
      CREATE INDEX IF NOT EXISTS editor_content_col_updated ON editor_content(collection, updated_at);
      CREATE INDEX IF NOT EXISTS page_block_cover_updated ON page_block_cover(page_updated_at);
    `)
  } catch {
    /* read-only or test mock db */
  }
}

function hasRecordMetaTable(db: import('node:sqlite').DatabaseSync): boolean {
  const raw = unwrapSqliteHandle(db)
  const cached = recordMetaTableCache.get(raw)
  if (cached !== undefined) return cached
  const exists = Boolean(
    db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'record_meta' LIMIT 1`).get(),
  )
  recordMetaTableCache.set(raw, exists)
  return exists
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof setImmediate === 'function') setImmediate(resolve)
    else setTimeout(resolve, 0)
  })
}

type Cover = { collection: string; page_id: string; page_updated_at: number }
type SyncSnapshot = {
  liveCount: number
  liveMaxUpdatedAt: number
  liveMinUpdatedAt: number
  liveSumUpdatedAtMod: number
  liveMaxId: string
  liveMinId: string
  liveSumIdLen: number
  coverCount: number
  coverMaxUpdatedAt: number
  coverMinUpdatedAt: number
  coverSumUpdatedAtMod: number
  coverMaxId: string
  coverMinId: string
  coverSumIdLen: number
}

function readSyncSnapshot(db: import('node:sqlite').DatabaseSync): SyncSnapshot {
  const live = db
    .prepare(
      `SELECT COUNT(*) AS cnt,
              COALESCE(MAX(updated_at), 0) AS max_at,
              COALESCE(MIN(updated_at), 0) AS min_at,
              COALESCE(SUM(updated_at % 1000000000), 0) AS sum_at_mod,
              COALESCE(MAX(record_id), '') AS max_id,
              COALESCE(MIN(record_id), '') AS min_id,
              COALESCE(SUM(length(record_id)), 0) AS sum_id_len
       FROM editor_content
       WHERE collection IN (${EDITOR_BLOCK_COLLECTION_PLACEHOLDERS})`,
    )
    .get(...EDITOR_BLOCK_COLLECTIONS) as
    | {
        cnt?: number
        max_at?: number
        min_at?: number
        sum_at_mod?: number
        max_id?: string
        min_id?: string
        sum_id_len?: number
      }
    | undefined
  const cover = db
    .prepare(
      `SELECT COUNT(*) AS cnt,
              COALESCE(MAX(page_updated_at), 0) AS max_at,
              COALESCE(MIN(page_updated_at), 0) AS min_at,
              COALESCE(SUM(page_updated_at % 1000000000), 0) AS sum_at_mod,
              COALESCE(MAX(page_id), '') AS max_id,
              COALESCE(MIN(page_id), '') AS min_id,
              COALESCE(SUM(length(page_id)), 0) AS sum_id_len
       FROM page_block_cover`,
    )
    .get() as
    | {
        cnt?: number
        max_at?: number
        min_at?: number
        sum_at_mod?: number
        max_id?: string
        min_id?: string
        sum_id_len?: number
      }
    | undefined
  return {
    liveCount: Number(live?.cnt ?? 0),
    liveMaxUpdatedAt: Number(live?.max_at ?? 0),
    liveMinUpdatedAt: Number(live?.min_at ?? 0),
    liveSumUpdatedAtMod: Number(live?.sum_at_mod ?? 0),
    liveMaxId: String(live?.max_id ?? ''),
    liveMinId: String(live?.min_id ?? ''),
    liveSumIdLen: Number(live?.sum_id_len ?? 0),
    coverCount: Number(cover?.cnt ?? 0),
    coverMaxUpdatedAt: Number(cover?.max_at ?? 0),
    coverMinUpdatedAt: Number(cover?.min_at ?? 0),
    coverSumUpdatedAtMod: Number(cover?.sum_at_mod ?? 0),
    coverMaxId: String(cover?.max_id ?? ''),
    coverMinId: String(cover?.min_id ?? ''),
    coverSumIdLen: Number(cover?.sum_id_len ?? 0),
  }
}

async function readSyncSnapshotAsync(driver: SqlDriverPort): Promise<SyncSnapshot> {
  const p = createSqlParams(driver.dialect)
  const live = await queryOneNativeOrFallback<{
    cnt?: number
    max_at?: number
    min_at?: number
    sum_at_mod?: number
    max_id?: string
    min_id?: string
    sum_id_len?: number
  }>(
    driver,
    `SELECT COUNT(*) AS cnt,
            COALESCE(MAX(updated_at), 0) AS max_at,
            COALESCE(MIN(updated_at), 0) AS min_at,
            COALESCE(SUM(updated_at % 1000000000), 0) AS sum_at_mod,
            COALESCE(MAX(record_id), '') AS max_id,
            COALESCE(MIN(record_id), '') AS min_id,
            COALESCE(SUM(length(record_id)), 0) AS sum_id_len
     FROM editor_content
     WHERE collection ${p.inList(EDITOR_BLOCK_COLLECTIONS, 'text')}`,
    p.params,
  )
  const cover = await queryOneNativeOrFallback<{
    cnt?: number
    max_at?: number
    min_at?: number
    sum_at_mod?: number
    max_id?: string
    min_id?: string
    sum_id_len?: number
  }>(
    driver,
    `SELECT COUNT(*) AS cnt,
            COALESCE(MAX(page_updated_at), 0) AS max_at,
            COALESCE(MIN(page_updated_at), 0) AS min_at,
            COALESCE(SUM(page_updated_at % 1000000000), 0) AS sum_at_mod,
            COALESCE(MAX(page_id), '') AS max_id,
            COALESCE(MIN(page_id), '') AS min_id,
            COALESCE(SUM(length(page_id)), 0) AS sum_id_len
     FROM page_block_cover`,
  )
  return {
    liveCount: Number(live?.cnt ?? 0),
    liveMaxUpdatedAt: Number(live?.max_at ?? 0),
    liveMinUpdatedAt: Number(live?.min_at ?? 0),
    liveSumUpdatedAtMod: Number(live?.sum_at_mod ?? 0),
    liveMaxId: String(live?.max_id ?? ''),
    liveMinId: String(live?.min_id ?? ''),
    liveSumIdLen: Number(live?.sum_id_len ?? 0),
    coverCount: Number(cover?.cnt ?? 0),
    coverMaxUpdatedAt: Number(cover?.max_at ?? 0),
    coverMinUpdatedAt: Number(cover?.min_at ?? 0),
    coverSumUpdatedAtMod: Number(cover?.sum_at_mod ?? 0),
    coverMaxId: String(cover?.max_id ?? ''),
    coverMinId: String(cover?.min_id ?? ''),
    coverSumIdLen: Number(cover?.sum_id_len ?? 0),
  }
}

function sameSyncSnapshot(a: SyncSnapshot, b: SyncSnapshot): boolean {
  return (
    a.liveCount === b.liveCount &&
    a.liveMaxUpdatedAt === b.liveMaxUpdatedAt &&
    a.liveMinUpdatedAt === b.liveMinUpdatedAt &&
    a.liveSumUpdatedAtMod === b.liveSumUpdatedAtMod &&
    a.liveMaxId === b.liveMaxId &&
    a.liveMinId === b.liveMinId &&
    a.liveSumIdLen === b.liveSumIdLen &&
    a.coverCount === b.coverCount &&
    a.coverMaxUpdatedAt === b.coverMaxUpdatedAt &&
    a.coverMinUpdatedAt === b.coverMinUpdatedAt &&
    a.coverSumUpdatedAtMod === b.coverSumUpdatedAtMod &&
    a.coverMaxId === b.coverMaxId &&
    a.coverMinId === b.coverMinId &&
    a.coverSumIdLen === b.coverSumIdLen
  )
}
const PAGE_BLOCK_INDEX_COLUMNS =
  'collection, page_id, block_id, kind, plugin, title, page_title, data_json, page_created_at, page_updated_at'

type IndexRow = {
  collection: string
  page_id: string
  block_id: string
  kind: string
  plugin: string
  title: string
  page_title: string
  data_json: string
  page_created_at: number
  page_updated_at: number
}

function blockTitle(pageName: string, kindName: string, data: Record<string, unknown>) {
  if (typeof data.title === 'string' && data.title.trim()) return data.title.trim()
  return defaultPageBlockTitle(pageName, kindName)
}

function assetNamesFromFence(kind: string, plugin: string, data: Record<string, unknown>, body: string) {
  const names = new Set(assetNamesFromBlock(kind, plugin, data))
  if (kind === 'html' || kind === 'htmlframe') {
    for (const name of assetNamesFromHtml(body)) names.add(name)
  }
  return names
}

function slimBlockIndexData(kind: string, plugin: string, data: Record<string, unknown>, blockId: string) {
  const bodyKeys = new Set(['html', 'script', 'code', 'source', 'body'])
  const attrs: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(data)) {
    if (bodyKeys.has(key)) continue
    attrs[key] = value
  }
  return {
    blockId,
    kind,
    plugin,
    attrs,
    assets: [...assetNamesFromBlock(kind, plugin, data)].sort(),
  }
}

function toRecord(row: IndexRow): DbRecord {
  const collection = row.collection || '/pages'
  return {
    id: pageBlockRecordId(collection, row.page_id, row.block_id),
    title: row.title,
    collection,
    pageId: row.page_id,
    pageTitle: row.page_title || undefined,
    blockId: row.block_id,
    blockKind: row.kind,
    plugin: row.plugin,
    data: row.data_json,
    ...recordBuiltinValues({ createdAt: row.page_created_at, updatedAt: row.page_updated_at }),
  }
}

function coverKey(collection: string, pageId: string) {
  return `${collection}\0${pageId}`
}

async function recordMetaAsync(
  driver: SqlDriverPort,
  collection: string,
  recordId: string,
): Promise<{ title: string; createdAt: number }> {
  try {
    if (collection === '/pages') {
      const p = createSqlParams(driver.dialect)
      const row = await queryOneNativeOrFallback<{ title?: string; created_at?: number }>(
        driver,
        `SELECT title, created_at FROM pages WHERE id = ${p.add(recordId)}`,
        p.params,
      )
      return { title: String(row?.title ?? '').trim(), createdAt: Number(row?.created_at) || 0 }
    }
    if (collection === '/tags') {
      const p = createSqlParams(driver.dialect)
      const row = await queryOneNativeOrFallback<{ label?: string; created_at?: number }>(
        driver,
        `SELECT label, created_at FROM tags WHERE id = ${p.add(recordId)}`,
        p.params,
      )
      return { title: String(row?.label ?? '').trim(), createdAt: Number(row?.created_at) || 0 }
    }
  } catch {
    /* table missing in tests */
  }
  return { title: '', createdAt: 0 }
}

function recordMeta(
  db: import('node:sqlite').DatabaseSync,
  collection: string,
  recordId: string,
): { title: string; createdAt: number } {
  try {
    if (collection === '/pages') {
      const row = db.prepare('SELECT title, created_at FROM pages WHERE id = ?').get(recordId) as
        | { title?: string; created_at?: number }
        | undefined
      return { title: String(row?.title ?? '').trim(), createdAt: Number(row?.created_at) || 0 }
    }
    if (collection === '/tags') {
      const row = db.prepare('SELECT label, created_at FROM tags WHERE id = ?').get(recordId) as
        | { label?: string; created_at?: number }
        | undefined
      return { title: String(row?.label ?? '').trim(), createdAt: Number(row?.created_at) || 0 }
    }
  } catch {
    /* table missing in tests */
  }
  return { title: '', createdAt: 0 }
}

export type PageBlocksIndexOptions = {
  hotWindowMs?: number
  hotLimit?: number
  warmLimit?: number
  syncFreshMs?: number
  yieldBudgetMs?: number
  getObservability?: () => Pick<ObservabilityPort, 'runWithObsContext' | 'currentObsContext'> | undefined
}

export type PageBlockSyncResult = { scanned: number; dirty: number; lastRunAt: number }

type DbSyncState = {
  syncInFlight: Promise<PageBlockSyncResult> | null
  lastSyncedAt: number
  lastCheckedAt: number
  lastRemainingDirty: number
  cleanSnapshot?: SyncSnapshot
}

/** 倒排只扫脏记录：先最近窗口，再少量补旧的；每拍有上限。按底层 SQLite 句柄隔离状态，避免多空间串扰。 */
export class PageBlocksIndex {
  private states = new WeakMap<object, DbSyncState>()

  constructor(
    private store: PagesStore,
    private opts: PageBlocksIndexOptions = {},
  ) {}

  private driver(): SqlDriverPort | null {
    return this.store.sqlDriverForWorkspace?.() ?? null
  }

  private stateFor(handle: import('node:sqlite').DatabaseSync | SqlDriverPort): DbSyncState {
    const key = typeof (handle as import('node:sqlite').DatabaseSync).prepare === 'function'
      ? unwrapSqliteHandle(handle as import('node:sqlite').DatabaseSync)
      : handle
    let st = this.states.get(key)
    if (!st) {
      st = {
        syncInFlight: null,
        lastSyncedAt: 0,
        lastCheckedAt: 0,
        lastRemainingDirty: 0,
      }
      this.states.set(key, st)
    }
    return st
  }

  private syncFreshMs() {
    return this.opts.syncFreshMs ?? PAGE_BLOCK_SYNC_FRESH_MS
  }

  private hotWindowMs() {
    return this.opts.hotWindowMs ?? PAGE_BLOCK_HOT_WINDOW_MS
  }

  private hotLimit() {
    return this.opts.hotLimit ?? PAGE_BLOCK_HOT_LIMIT
  }

  private warmLimit() {
    return this.opts.warmLimit ?? PAGE_BLOCK_WARM_LIMIT
  }

  private yieldBudgetMs() {
    return this.opts.yieldBudgetMs ?? PAGE_BLOCK_YIELD_BUDGET_MS
  }

  private async db() {
    return this.store.sqlite()
  }

  lastRunAt() {
    return this.readMeta('last_run_at').then((raw) => Number(raw) || 0)
  }

  private async readMeta(key: string) {
    const driver = this.driver()
    if (driver) {
      const p = createSqlParams(driver.dialect)
      const row = await queryOneNativeOrFallback<{ value: string }>(
        driver,
        `SELECT value FROM page_block_index_meta WHERE key = ${p.add(key)}`,
        p.params,
      )
      return row?.value ?? ''
    }
    const db = await this.db()
    const row = db.prepare('SELECT value FROM page_block_index_meta WHERE key = ?').get(key) as { value: string } | undefined
    return row?.value ?? ''
  }

  private async writeMeta(key: string, value: string) {
    const driver = this.driver()
    if (driver) {
      const p = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `INSERT INTO page_block_index_meta(key, value) VALUES(${p.add(key)}, ${p.add(value)}) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        p.params,
      )
      return
    }
    const db = await this.db()
    db.prepare('INSERT INTO page_block_index_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value)
  }

  async reindexPage(page: PageRow) {
    await this.reindexRecord('/pages', page.id, {
      title: page.title,
      createdAt: page.createdAt,
      updatedAt: page.updatedAt,
    })
  }

  async reindexRecord(
    collection: string,
    recordId: string,
    meta?: { body?: string; title?: string; createdAt?: number; updatedAt?: number },
  ) {
    const driver = this.driver()
    if (driver) {
      await this.reindexRecordAsync(driver, collection, recordId, meta)
      return
    }
    const db = await this.db()
    const stored = readEditorDocRecord(db, collection, recordId)
    let body = meta?.body ?? stored.body
    const useStructuredDoc = meta?.body === undefined && stored.doc != null
    if (!useStructuredDoc) {
      const unique = uniquifyPageBlockMarkdown(body)
      if (unique.changed) {
        body = unique.markdown
        try {
          writeEditorContent(db, collection, recordId, body, {
            expectedVersion: stored.version > 0 ? stored.version : undefined,
            skipMerge: true,
            transaction: !db.isTransaction,
          })
        } catch (error) {
          if (error instanceof EditorContentConflictError) {
            // Concurrent writer won — let the next tick reindex the fresh version cleanly
            return
          }
          throw error
        }
      }
    }
    const stamp = db
      .prepare('SELECT updated_at FROM editor_content WHERE collection = ? AND record_id = ?')
      .get(collection, recordId) as { updated_at?: number } | undefined
    const names = recordMeta(db, collection, recordId)
    const pageTitle = String(meta?.title ?? names.title ?? '').trim()
    const createdAt = meta?.createdAt ?? names.createdAt
    const updatedAt = Number(stamp?.updated_at) || meta?.updatedAt || Date.now()
    const entries: Array<{ id: string; kind: string; plugin: string; data: Record<string, unknown>; assets: Iterable<string> }> =
      useStructuredDoc && stored.doc
        ? extractDocEditorBlocks(stored.doc).map((item) => ({
            id: item.blockId,
            kind: item.kind,
            plugin: item.plugin,
            data: item.data,
            assets: item.assets,
          }))
        : listPageBlockFences(body)
            .filter((item) => item.id)
            .map((fence) => {
              const data = pageBlockData(fence)
              const combined = new Set<string>([
                ...assetNamesFromFence(fence.kind, fence.plugin, data, fence.body),
                ...collectBlockDataAssetNames(fence.kind, fence.plugin, data),
              ])
              return { id: fence.id, kind: fence.kind, plugin: fence.plugin, data, assets: combined }
            })
    db.exec('SAVEPOINT page_block_reindex')
    try {
      db.prepare('DELETE FROM page_block_index WHERE collection = ? AND page_id = ?').run(collection, recordId)
      const insert = db.prepare(`
        INSERT INTO page_block_index(
          collection, page_id, block_id, kind, plugin, title, page_title, data_json, page_created_at, page_updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const seen = new Set<string>()
      const blockRefs: Array<{ blockId: string; names: Iterable<string> }> = []
      for (const entry of entries) {
        if (seen.has(entry.id)) continue
        seen.add(entry.id)
        insert.run(
          collection,
          recordId,
          entry.id,
          entry.kind,
          entry.plugin,
          blockTitle(pageTitle, entry.kind, entry.data),
          pageTitle,
          JSON.stringify(slimBlockIndexData(entry.kind, entry.plugin, entry.data, entry.id)),
          createdAt,
          updatedAt,
        )
        blockRefs.push({
          blockId: entry.id,
          names: entry.assets,
        })
      }
      db.prepare(
        `INSERT INTO page_block_cover(collection, page_id, page_updated_at) VALUES(?, ?, ?)
         ON CONFLICT(collection, page_id) DO UPDATE SET page_updated_at=excluded.page_updated_at`,
      ).run(collection, recordId, updatedAt)
      replacePageBlockRefs(db, collection, recordId, blockRefs)
      db.exec('RELEASE SAVEPOINT page_block_reindex')
    } catch (error) {
      try {
        db.exec('ROLLBACK TO SAVEPOINT page_block_reindex')
        db.exec('RELEASE SAVEPOINT page_block_reindex')
      } catch {
        /* ignore rollback failure */
      }
      throw error
    }
  }

  private async reindexRecordAsync(
    driver: SqlDriverPort,
    collection: string,
    recordId: string,
    meta?: { body?: string; title?: string; createdAt?: number; updatedAt?: number },
  ) {
    const stored = await readEditorDocRecordAsync(driver, collection, recordId)
    let body = meta?.body ?? stored.body
    const useStructuredDoc = meta?.body === undefined && stored.doc != null
    if (!useStructuredDoc) {
      const unique = uniquifyPageBlockMarkdown(body)
      if (unique.changed) {
        body = unique.markdown
        try {
          await writeEditorContentAsync(driver, collection, recordId, body, {
            expectedVersion: stored.version > 0 ? stored.version : undefined,
            skipMerge: true,
          })
        } catch (error) {
          if (error instanceof EditorContentConflictError) return
          throw error
        }
      }
    }
    const pStamp = createSqlParams(driver.dialect)
    const stamp = await queryOneNativeOrFallback<{ updated_at?: number }>(
      driver,
      `SELECT updated_at FROM editor_content WHERE collection = ${pStamp.add(collection)} AND record_id = ${pStamp.add(recordId)}`,
      pStamp.params,
    )
    const names = await recordMetaAsync(driver, collection, recordId)
    const pageTitle = String(meta?.title ?? names.title ?? '').trim()
    const createdAt = meta?.createdAt ?? names.createdAt
    const updatedAt = Number(stamp?.updated_at) || meta?.updatedAt || Date.now()
    const entries: Array<{ id: string; kind: string; plugin: string; data: Record<string, unknown>; assets: Iterable<string> }> =
      useStructuredDoc && stored.doc
        ? extractDocEditorBlocks(stored.doc).map((item) => ({
            id: item.blockId,
            kind: item.kind,
            plugin: item.plugin,
            data: item.data,
            assets: item.assets,
          }))
        : listPageBlockFences(body)
            .filter((item) => item.id)
            .map((fence) => {
              const data = pageBlockData(fence)
              const combined = new Set<string>([
                ...assetNamesFromFence(fence.kind, fence.plugin, data, fence.body),
                ...collectBlockDataAssetNames(fence.kind, fence.plugin, data),
              ])
              return { id: fence.id, kind: fence.kind, plugin: fence.plugin, data, assets: combined }
            })

    const seen = new Set<string>()
    const dedupRows: Array<readonly unknown[]> = []
    const blockRefs: Array<{ blockId: string; names: Iterable<string> }> = []
    for (const entry of entries) {
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      dedupRows.push([
        collection,
        recordId,
        entry.id,
        entry.kind,
        entry.plugin,
        blockTitle(pageTitle, entry.kind, entry.data),
        pageTitle,
        JSON.stringify(slimBlockIndexData(entry.kind, entry.plugin, entry.data, entry.id)),
        createdAt,
        updatedAt,
      ])
      blockRefs.push({ blockId: entry.id, names: entry.assets })
    }

    await driver.transaction(async (tx) => {
      const pDel = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `DELETE FROM page_block_index WHERE collection = ${pDel.add(collection)} AND page_id = ${pDel.add(recordId)}`,
        pDel.params,
      )
      if (dedupRows.length > 0) {
        await executeBatchInsert(tx, {
          table: 'page_block_index',
          columns: [
            'collection',
            'page_id',
            'block_id',
            'kind',
            'plugin',
            'title',
            'page_title',
            'data_json',
            'page_created_at',
            'page_updated_at',
          ],
          rows: dedupRows,
        })
      }
      const pCov = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `INSERT INTO page_block_cover(collection, page_id, page_updated_at) VALUES(${pCov.add(collection)}, ${pCov.add(recordId)}, ${pCov.add(updatedAt)})
         ON CONFLICT(collection, page_id) DO UPDATE SET page_updated_at=EXCLUDED.page_updated_at`,
        pCov.params,
      )
      await replacePageBlockRefsAsync(tx, collection, recordId, blockRefs)
    })
  }

  async dropPage(pageId: string) {
    await this.dropRecord('/pages', pageId)
  }

  async dropRecord(collection: string, recordId: string) {
    const driver = this.driver()
    if (driver) {
      const p1 = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `DELETE FROM page_block_index WHERE collection = ${p1.add(collection)} AND page_id = ${p1.add(recordId)}`,
        p1.params,
      )
      const p2 = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `DELETE FROM page_block_cover WHERE collection = ${p2.add(collection)} AND page_id = ${p2.add(recordId)}`,
        p2.params,
      )
      try {
        const p3 = createSqlParams(driver.dialect)
        await executeNativeOrFallback(
          driver,
          `DELETE FROM block_refs WHERE collection = ${p3.add(collection)} AND record_id = ${p3.add(recordId)}`,
          p3.params,
        )
      } catch {
        /* table may not exist yet */
      }
      return
    }
    const db = await this.db()
    db.prepare('DELETE FROM page_block_index WHERE collection = ? AND page_id = ?').run(collection, recordId)
    db.prepare('DELETE FROM page_block_cover WHERE collection = ? AND page_id = ?').run(collection, recordId)
    try {
      db.prepare(`DELETE FROM block_refs WHERE collection = ? AND record_id = ?`).run(collection, recordId)
    } catch {
      /* table may not exist yet */
    }
  }

  async syncIfStale(now = Date.now(), maxAgeMs = this.syncFreshMs()): Promise<PageBlockSyncResult> {
    const driver = this.driver()
    if (driver) {
      const st = this.stateFor(driver)
      if (st.syncInFlight) return st.syncInFlight
      if (st.lastCheckedAt > 0 && st.lastRemainingDirty === 0 && now - st.lastCheckedAt < maxAgeMs) {
        return { scanned: 0, dirty: 0, lastRunAt: st.lastSyncedAt }
      }
      return this.syncWithDriver(driver, st, now)
    }
    const db = await this.db()
    const st = this.stateFor(db)
    if (st.syncInFlight) return st.syncInFlight
    if (st.lastCheckedAt > 0 && st.lastRemainingDirty === 0 && now - st.lastCheckedAt < maxAgeMs) {
      return { scanned: 0, dirty: 0, lastRunAt: st.lastSyncedAt }
    }
    return this.syncWithDb(db, st, now)
  }

  async sync(now = Date.now()): Promise<PageBlockSyncResult> {
    const driver = this.driver()
    if (driver) {
      const st = this.stateFor(driver)
      return this.syncWithDriver(driver, st, now)
    }
    const db = await this.db()
    const st = this.stateFor(db)
    return this.syncWithDb(db, st, now)
  }

  private syncWithDriver(
    driver: SqlDriverPort,
    st: DbSyncState,
    now: number,
  ): Promise<PageBlockSyncResult> {
    if (st.syncInFlight) return st.syncInFlight
    const task = this.syncNowDriver(driver, st, now).finally(() => {
      if (st.syncInFlight === task) st.syncInFlight = null
    })
    st.syncInFlight = task
    return task
  }

  private async syncNowDriver(
    driver: SqlDriverPort,
    st: DbSyncState,
    now: number,
  ): Promise<PageBlockSyncResult> {
    const obs = this.opts.getObservability?.()
    if (obs?.runWithObsContext && obs.currentObsContext?.() !== 'page-blocks-index.sync') {
      return obs.runWithObsContext('page-blocks-index.sync', () => this.syncNowDriverInner(driver, st, now))
    }
    return this.syncNowDriverInner(driver, st, now)
  }

  private async syncNowDriverInner(
    driver: SqlDriverPort,
    st: DbSyncState,
    now: number,
  ): Promise<PageBlockSyncResult> {
    const cachedClean = st.cleanSnapshot
    const canFastPath = st.lastSyncedAt > 0 && st.lastRemainingDirty === 0 && cachedClean !== undefined
    const beforeSnap = canFastPath ? await readSyncSnapshotAsync(driver) : null
    if (canFastPath && beforeSnap && sameSyncSnapshot(cachedClean, beforeSnap)) {
      st.lastCheckedAt = now
      return { scanned: 0, dirty: 0, lastRunAt: st.lastSyncedAt }
    }

    const yieldBudget = this.yieldBudgetMs()
    let sliceStart = performance.now()
    const maybeYield = async () => {
      if (yieldBudget <= 0 || performance.now() - sliceStart >= yieldBudget) {
        await yieldToEventLoop()
        sliceStart = performance.now()
      }
    }

    const pLive = createSqlParams(driver.dialect)
    const liveRows = await queryNativeOrFallback<Cover>(
      driver,
      `SELECT collection, record_id AS page_id, updated_at AS page_updated_at FROM editor_content
       WHERE collection ${pLive.inList(EDITOR_BLOCK_COLLECTIONS, 'text')}`,
      pLive.params,
    )
    const live = new Set(liveRows.map((item) => coverKey(item.collection, item.page_id)))
    const covers = await queryNativeOrFallback<Cover>(
      driver,
      'SELECT collection, page_id, page_updated_at FROM page_block_cover',
    )
    const coverAt = new Map(covers.map((item) => [coverKey(item.collection, item.page_id), item.page_updated_at]))
    let droppedCount = 0
    for (const item of covers) {
      if (!live.has(coverKey(item.collection, item.page_id))) {
        await this.dropRecord(item.collection, item.page_id)
        droppedCount += 1
        await maybeYield()
      }
    }
    const dirty = liveRows.filter((row) => (coverAt.get(coverKey(row.collection, row.page_id)) ?? -1) < row.page_updated_at)
    const hotCut = now - this.hotWindowMs()
    const hot = dirty
      .filter((row) => row.page_updated_at >= hotCut)
      .sort((a, b) => b.page_updated_at - a.page_updated_at || coverKey(a.collection, a.page_id).localeCompare(coverKey(b.collection, b.page_id)))
    const takeHot = hot.slice(0, this.hotLimit())
    const taken = new Set(takeHot.map((item) => coverKey(item.collection, item.page_id)))
    const warm = dirty
      .filter((row) => !taken.has(coverKey(row.collection, row.page_id)))
      .sort((a, b) => b.page_updated_at - a.page_updated_at || coverKey(a.collection, a.page_id).localeCompare(coverKey(b.collection, b.page_id)))
      .slice(0, this.warmLimit())
    const batch = [...takeHot, ...warm]
    let failedCount = 0
    for (let i = 0; i < batch.length; i += 1) {
      const slim = batch[i]!
      try {
        await this.reindexRecordAsync(driver, slim.collection, slim.page_id, { updatedAt: slim.page_updated_at })
      } catch {
        failedCount += 1
      }
      if (i + 1 < batch.length) await maybeYield()
    }
    const shouldWriteMeta = batch.length > 0 || droppedCount > 0 || st.lastSyncedAt === 0
    if (shouldWriteMeta) {
      await this.writeMeta('last_run_at', String(now))
      await this.writeMeta('last_batch', String(batch.length))
      st.lastSyncedAt = now
    }
    st.lastCheckedAt = now
    st.lastRemainingDirty = Math.max(0, dirty.length - batch.length) + failedCount
    if (st.lastRemainingDirty === 0) {
      st.cleanSnapshot = batch.length === 0 && droppedCount === 0 && beforeSnap ? beforeSnap : await readSyncSnapshotAsync(driver)
    } else {
      st.cleanSnapshot = undefined
    }
    return { scanned: batch.length, dirty: dirty.length, lastRunAt: st.lastSyncedAt }
  }

  private syncWithDb(
    db: import('node:sqlite').DatabaseSync,
    st: DbSyncState,
    now: number,
  ): Promise<PageBlockSyncResult> {
    if (st.syncInFlight) return st.syncInFlight
    const task = this.syncNow(db, st, now).finally(() => {
      if (st.syncInFlight === task) st.syncInFlight = null
    })
    st.syncInFlight = task
    return task
  }

  private async syncNow(
    db: import('node:sqlite').DatabaseSync,
    st: DbSyncState,
    now: number,
  ): Promise<PageBlockSyncResult> {
    const obs = this.opts.getObservability?.()
    if (obs?.runWithObsContext && obs.currentObsContext?.() !== 'page-blocks-index.sync') {
      return obs.runWithObsContext('page-blocks-index.sync', () => this.syncNowInner(db, st, now))
    }
    return this.syncNowInner(db, st, now)
  }

  private async syncNowInner(
    db: import('node:sqlite').DatabaseSync,
    st: DbSyncState,
    now: number,
  ): Promise<PageBlockSyncResult> {
    ensureSnapshotIndexesOnce(db)
    const cachedClean = st.cleanSnapshot
    const canFastPath = st.lastSyncedAt > 0 && st.lastRemainingDirty === 0 && cachedClean !== undefined
    const beforeSnap = canFastPath ? readSyncSnapshot(db) : null
    if (canFastPath && beforeSnap && sameSyncSnapshot(cachedClean, beforeSnap)) {
      st.lastCheckedAt = now
      return { scanned: 0, dirty: 0, lastRunAt: st.lastSyncedAt }
    }

    const yieldBudget = this.yieldBudgetMs()
    let sliceStart = performance.now()
    const maybeYield = async () => {
      if (yieldBudget <= 0) {
        await yieldToEventLoop()
        sliceStart = performance.now()
        return
      }
      if (performance.now() - sliceStart >= yieldBudget) {
        await yieldToEventLoop()
        sliceStart = performance.now()
      }
    }

    const liveRows = db
      .prepare(
        `SELECT collection, record_id AS page_id, updated_at AS page_updated_at FROM editor_content
         WHERE collection IN (${EDITOR_BLOCK_COLLECTION_PLACEHOLDERS})`,
      )
      .all(...EDITOR_BLOCK_COLLECTIONS) as Cover[]
    const live = new Set(liveRows.map((item) => coverKey(item.collection, item.page_id)))
    const covers = (db.prepare('SELECT collection, page_id, page_updated_at FROM page_block_cover').all() as Cover[])
    const coverAt = new Map(covers.map((item) => [coverKey(item.collection, item.page_id), item.page_updated_at]))
    let droppedCount = 0
    for (const item of covers) {
      if (!live.has(coverKey(item.collection, item.page_id))) {
        await this.dropRecord(item.collection, item.page_id)
        droppedCount += 1
        await maybeYield()
      }
    }
    const dirty = liveRows.filter((row) => (coverAt.get(coverKey(row.collection, row.page_id)) ?? -1) < row.page_updated_at)
    const hotCut = now - this.hotWindowMs()
    const hot = dirty
      .filter((row) => row.page_updated_at >= hotCut)
      .sort((a, b) => b.page_updated_at - a.page_updated_at || coverKey(a.collection, a.page_id).localeCompare(coverKey(b.collection, b.page_id)))
    const takeHot = hot.slice(0, this.hotLimit())
    const taken = new Set(takeHot.map((item) => coverKey(item.collection, item.page_id)))
    const warm = dirty
      .filter((row) => !taken.has(coverKey(row.collection, row.page_id)))
      .sort((a, b) => b.page_updated_at - a.page_updated_at || coverKey(a.collection, a.page_id).localeCompare(coverKey(b.collection, b.page_id)))
      .slice(0, this.warmLimit())
    const batch = [...takeHot, ...warm]
    let failedCount = 0
    for (let i = 0; i < batch.length; i += 1) {
      const slim = batch[i]!
      try {
        await this.reindexRecord(slim.collection, slim.page_id, { updatedAt: slim.page_updated_at })
      } catch {
        failedCount += 1
        /* 单条索引失败不拖垮 host */
      }
      if (i + 1 < batch.length) {
        await maybeYield()
      }
    }
    const shouldWriteMeta = batch.length > 0 || droppedCount > 0 || st.lastSyncedAt === 0
    if (shouldWriteMeta) {
      await this.writeMeta('last_run_at', String(now))
      await this.writeMeta('last_batch', String(batch.length))
      st.lastSyncedAt = now
    }
    st.lastCheckedAt = now
    st.lastRemainingDirty = Math.max(0, dirty.length - batch.length) + failedCount
    if (st.lastRemainingDirty === 0) {
      st.cleanSnapshot = batch.length === 0 && droppedCount === 0 && beforeSnap ? beforeSnap : readSyncSnapshot(db)
    } else {
      st.cleanSnapshot = undefined
    }
    return { scanned: batch.length, dirty: dirty.length, lastRunAt: st.lastSyncedAt }
  }

  async list() {
    const driver = this.driver()
    if (driver) {
      const rows = await queryNativeOrFallback<IndexRow>(
        driver,
        `SELECT ${PAGE_BLOCK_INDEX_COLUMNS} FROM page_block_index ORDER BY collection, page_id, block_id`,
      )
      return rows.map(toRecord)
    }
    const db = await this.db()
    const rows = db.prepare(`SELECT ${PAGE_BLOCK_INDEX_COLUMNS} FROM page_block_index ORDER BY collection, page_id, block_id`).all() as IndexRow[]
    return rows.map(toRecord)
  }

  /** SQL 下推分页：在 page_block_index 索引层完成过滤/排序/分页，仅对命中的 limit 行做正文水合。 */
  async listPage(query: CollectionListPageQuery): Promise<CollectionListPageResult | null> {
    if (query.tagId) return null
    const driver = this.driver()
    if (driver) {
      return this.listPageAsync(driver, query)
    }
    const db = await this.db()
    const where: string[] = []
    const params: import('node:sqlite').SQLInputValue[] = []

    const hasMeta = hasRecordMetaTable(db)
    const idExpr = `((CASE WHEN substr(b.collection, 1, 1) = '/' THEN substr(b.collection, 2) ELSE b.collection END) || '::' || b.page_id || '::' || b.block_id)`
    if (query.trash) {
      if (!hasMeta) return { rows: [], total: 0 }
      where.push(
        `${idExpr} IN (SELECT rm.record_id FROM record_meta rm WHERE rm.collection = '/editor-blocks' AND rm.deleted_at IS NOT NULL)`,
      )
    } else if (hasMeta) {
      const anyDeleted = db
        .prepare(`SELECT 1 FROM record_meta WHERE collection = '/editor-blocks' AND deleted_at IS NOT NULL LIMIT 1`)
        .get()
      if (anyDeleted) {
        where.push(
          `${idExpr} NOT IN (SELECT rm.record_id FROM record_meta rm WHERE rm.collection = '/editor-blocks' AND rm.deleted_at IS NOT NULL)`,
        )
      }
    }

    if (query.ids?.length) {
      if (query.ids.length <= 250) {
        where.push(`${idExpr} IN (${query.ids.map(() => '?').join(', ')})`)
        params.push(...query.ids)
      } else {
        where.push(`${idExpr} IN (SELECT value FROM json_each(?))`)
        params.push(JSON.stringify(query.ids))
      }
    }

    const q = String(query.q ?? '').trim().toLowerCase()
    if (q) {
      const pat = `%${q.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`
      where.push(
        `(lower(b.title) LIKE ? ESCAPE '\\' OR lower(b.page_title) LIKE ? ESCAPE '\\' OR lower(b.kind) LIKE ? ESCAPE '\\' OR lower(b.plugin) LIKE ? ESCAPE '\\' OR lower(b.page_id) LIKE ? ESCAPE '\\' OR lower(b.block_id) LIKE ? ESCAPE '\\')`,
      )
      params.push(pat, pat, pat, pat, pat, pat)
    }

    if (query.filter) {
      for (const [key, rawVal] of Object.entries(query.filter)) {
        if (rawVal === undefined || rawVal === '') continue
        if (key === 'tag') continue
        if (key === '$tree' || key === '$treeRoot' || key.startsWith('$')) return null
        if (typeof rawVal !== 'string') return null
        if (key === 'id') {
          const parsed = parsePageBlockRecordId(rawVal)
          if (!parsed) return { rows: [], total: 0 }
          where.push('b.collection = ? AND b.page_id = ? AND b.block_id = ?')
          params.push(parsed.collection, parsed.pageId, parsed.blockId)
          continue
        }
        if (key === 'collection') {
          where.push('b.collection = ?')
          params.push(rawVal)
          continue
        }
        if (key === 'pageId') {
          where.push('b.page_id = ?')
          params.push(rawVal)
          continue
        }
        if (key === 'blockId') {
          where.push('b.block_id = ?')
          params.push(rawVal)
          continue
        }
        if (key === 'blockKind') {
          where.push('b.kind = ?')
          params.push(rawVal)
          continue
        }
        if (key === 'plugin') {
          where.push('b.plugin = ?')
          params.push(rawVal)
          continue
        }
        if (key === 'title') {
          where.push('b.title = ?')
          params.push(rawVal)
          continue
        }
        return null
      }
    }

    const specs = query.sorts?.length ? query.sorts : [{ field: query.sortField, dir: query.sortDir }]
    const orderTerms: string[] = []
    for (const spec of specs) {
      const dir = spec.dir === 'desc' ? 'DESC' : 'ASC'
      const field = spec.field.trim() || 'title'
      if (field === 'updatedAt') orderTerms.push(`b.page_updated_at ${dir}`)
      else if (field === 'createdAt') orderTerms.push(`b.page_created_at ${dir}`)
      else if (field === 'title') orderTerms.push(`b.title COLLATE NOCASE ${dir}`)
      else if (field === 'blockKind') orderTerms.push(`b.kind COLLATE NOCASE ${dir}`)
      else if (field === 'plugin') orderTerms.push(`b.plugin COLLATE NOCASE ${dir}`)
      else if (field === 'pageId') orderTerms.push(`b.page_id ${dir}`)
      else if (field === 'collection') orderTerms.push(`b.collection ${dir}`)
      else if (field === 'blockId') orderTerms.push(`b.block_id ${dir}`)
      else if (field === 'id') orderTerms.push(`${idExpr} ${dir}`)
      else return null
    }
    const tieDir = specs[0]?.dir === 'desc' ? 'DESC' : 'ASC'
    orderTerms.push(`b.collection ${tieDir}`, `b.page_id ${tieDir}`, `b.block_id ${tieDir}`)

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const countRow = db
      .prepare(`SELECT COUNT(*) AS total FROM page_block_index b ${whereSql}`)
      .get(...params) as { total?: number } | undefined
    const total = Number(countRow?.total ?? 0)
    if (total === 0 || query.offset >= total) return { rows: [], total }

    const sqlRows = db
      .prepare(
        `SELECT ${PAGE_BLOCK_INDEX_COLUMNS}
         FROM page_block_index b
         ${whereSql}
         ORDER BY ${orderTerms.join(', ')}
         LIMIT ? OFFSET ?`,
      )
      .all(...params, query.limit, query.offset) as IndexRow[]

    const hydrated = await this.hydrateRecords(sqlRows.map(toRecord))
    return { rows: hydrated, total }
  }

  private async listPageAsync(
    driver: SqlDriverPort,
    query: CollectionListPageQuery,
  ): Promise<CollectionListPageResult | null> {
    const dialect = driver.dialect
    const p = createSqlParams(dialect)
    const where: string[] = []
    const idExpr = `((CASE WHEN substr(b.collection, 1, 1) = '/' THEN substr(b.collection, 2) ELSE b.collection END) || '::' || b.page_id || '::' || b.block_id)`

    let hasMeta = true
    let anyDeleted = false
    try {
      const hit = await queryOneNativeOrFallback<{ ok?: number }>(
        driver,
        `SELECT 1 AS ok FROM record_meta WHERE collection = '/editor-blocks' AND deleted_at IS NOT NULL LIMIT 1`,
      )
      anyDeleted = Boolean(hit)
    } catch {
      hasMeta = false
    }

    if (query.trash) {
      if (!hasMeta) return { rows: [], total: 0 }
      where.push(
        `${idExpr} IN (SELECT rm.record_id FROM record_meta rm WHERE rm.collection = '/editor-blocks' AND rm.deleted_at IS NOT NULL)`,
      )
    } else if (hasMeta && anyDeleted) {
      where.push(
        `${idExpr} NOT IN (SELECT rm.record_id FROM record_meta rm WHERE rm.collection = '/editor-blocks' AND rm.deleted_at IS NOT NULL)`,
      )
    }

    if (query.ids?.length) {
      where.push(`${idExpr} ${p.inList(query.ids, 'text')}`)
    }

    const q = String(query.q ?? '').trim().toLowerCase()
    if (q) {
      const pat = `%${q.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`
      where.push(
        `(lower(b.title) LIKE ${p.add(pat)} ESCAPE '\\' OR lower(b.page_title) LIKE ${p.add(pat)} ESCAPE '\\' OR lower(b.kind) LIKE ${p.add(pat)} ESCAPE '\\' OR lower(b.plugin) LIKE ${p.add(pat)} ESCAPE '\\' OR lower(b.page_id) LIKE ${p.add(pat)} ESCAPE '\\' OR lower(b.block_id) LIKE ${p.add(pat)} ESCAPE '\\')`,
      )
    }

    if (query.filter) {
      for (const [key, rawVal] of Object.entries(query.filter)) {
        if (rawVal === undefined || rawVal === '') continue
        if (key === 'tag') continue
        if (key === '$tree' || key === '$treeRoot' || key.startsWith('$')) return null
        if (typeof rawVal !== 'string') return null
        if (key === 'id') {
          const parsed = parsePageBlockRecordId(rawVal)
          if (!parsed) return { rows: [], total: 0 }
          where.push(`b.collection = ${p.add(parsed.collection)} AND b.page_id = ${p.add(parsed.pageId)} AND b.block_id = ${p.add(parsed.blockId)}`)
          continue
        }
        if (key === 'collection') {
          where.push(`b.collection = ${p.add(rawVal)}`)
          continue
        }
        if (key === 'pageId') {
          where.push(`b.page_id = ${p.add(rawVal)}`)
          continue
        }
        if (key === 'blockId') {
          where.push(`b.block_id = ${p.add(rawVal)}`)
          continue
        }
        if (key === 'blockKind') {
          where.push(`b.kind = ${p.add(rawVal)}`)
          continue
        }
        if (key === 'plugin') {
          where.push(`b.plugin = ${p.add(rawVal)}`)
          continue
        }
        if (key === 'title') {
          where.push(`b.title = ${p.add(rawVal)}`)
          continue
        }
        return null
      }
    }

    const specs = query.sorts?.length ? query.sorts : [{ field: query.sortField, dir: query.sortDir }]
    const orderTerms: string[] = []
    for (const spec of specs) {
      const dir = spec.dir === 'desc' ? 'DESC' : 'ASC'
      const field = spec.field.trim() || 'title'
      if (field === 'updatedAt') orderTerms.push(`b.page_updated_at ${dir}`)
      else if (field === 'createdAt') orderTerms.push(`b.page_created_at ${dir}`)
      else if (field === 'title') orderTerms.push(caseInsensitiveOrderSql(dialect, 'b.title', dir))
      else if (field === 'blockKind') orderTerms.push(caseInsensitiveOrderSql(dialect, 'b.kind', dir))
      else if (field === 'plugin') orderTerms.push(caseInsensitiveOrderSql(dialect, 'b.plugin', dir))
      else if (field === 'pageId') orderTerms.push(`b.page_id ${dir}`)
      else if (field === 'collection') orderTerms.push(`b.collection ${dir}`)
      else if (field === 'blockId') orderTerms.push(`b.block_id ${dir}`)
      else if (field === 'id') orderTerms.push(`${idExpr} ${dir}`)
      else return null
    }
    const tieDir = specs[0]?.dir === 'desc' ? 'DESC' : 'ASC'
    orderTerms.push(`b.collection ${tieDir}`, `b.page_id ${tieDir}`, `b.block_id ${tieDir}`)

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const countRow = await queryOneNativeOrFallback<{ total?: number }>(
      driver,
      `SELECT COUNT(*) AS total FROM page_block_index b ${whereSql}`,
      p.params,
    )
    const total = Number(countRow?.total ?? 0)
    if (total === 0 || query.offset >= total) return { rows: [], total }

    const limPh = p.add(query.limit)
    const offPh = p.add(query.offset)
    const sqlRows = await queryNativeOrFallback<IndexRow>(
      driver,
      `SELECT ${PAGE_BLOCK_INDEX_COLUMNS}
       FROM page_block_index b
       ${whereSql}
       ORDER BY ${orderTerms.join(', ')}
       LIMIT ${limPh} OFFSET ${offPh}`,
      p.params,
    )

    const hydrated = await this.hydrateRecords(sqlRows.map(toRecord))
    return { rows: hydrated, total }
  }

  async get(id: string) {
    const parsed = parsePageBlockRecordId(id)
    if (!parsed) return null
    const driver = this.driver()
    if (driver) {
      const p = createSqlParams(driver.dialect)
      const row = await queryOneNativeOrFallback<IndexRow>(
        driver,
        `SELECT ${PAGE_BLOCK_INDEX_COLUMNS} FROM page_block_index WHERE collection = ${p.add(parsed.collection)} AND page_id = ${p.add(parsed.pageId)} AND block_id = ${p.add(parsed.blockId)}`,
        p.params,
      )
      return row ? toRecord(row) : null
    }
    const db = await this.db()
    const row = db
      .prepare(`SELECT ${PAGE_BLOCK_INDEX_COLUMNS} FROM page_block_index WHERE collection = ? AND page_id = ? AND block_id = ?`)
      .get(parsed.collection, parsed.pageId, parsed.blockId) as IndexRow | undefined
    return row ? toRecord(row) : null
  }

  /** Index `data_json` is slim (no html/script body). Gallery/get need the fence payload. */
  async hydrateRecords(rows: DbRecord[]): Promise<DbRecord[]> {
    if (!rows.length) return rows
    const driver = this.driver()
    if (driver) {
      return this.hydrateRecordsAsync(driver, rows)
    }
    const db = await this.db()
    const byCol = new Map<string, Set<string>>()
    for (const row of rows) {
      const parsed = parsePageBlockRecordId(String(row.id ?? ''))
      if (!parsed) continue
      let ids = byCol.get(parsed.collection)
      if (!ids) {
        ids = new Set()
        byCol.set(parsed.collection, ids)
      }
      ids.add(parsed.pageId)
    }
    const dataById = new Map<string, string>()
    const CHUNK = 400
    for (const [collection, idSet] of byCol) {
      const pageIds = [...idSet]
      const fetchedIds = new Set<string>()
      try {
        for (let i = 0; i < pageIds.length; i += CHUNK) {
          const slice = pageIds.slice(i, i + CHUNK)
          const ph = slice.map(() => '?').join(', ')
          const contentRows = db
            .prepare(
              `SELECT record_id, body, format, doc_json FROM editor_content
               WHERE collection = ? AND record_id IN (${ph})`,
            )
            .all(collection, ...slice) as Array<{
            record_id: string
            body?: string | null
            format?: string | null
            doc_json?: string | null
          }>
          for (const cr of contentRows) {
            const pageId = cr.record_id
            const rawDoc = String(cr.doc_json ?? '').trim()
            if (rawDoc) {
              try {
                const parsedDoc = JSON.parse(rawDoc) as unknown
                if (isEditorDoc(parsedDoc)) {
                  fetchedIds.add(pageId)
                  for (const item of extractDocEditorBlocks(parsedDoc)) {
                    dataById.set(pageBlockRecordId(collection, pageId, item.blockId), JSON.stringify(item.data))
                  }
                  continue
                }
              } catch {
                /* fall through */
              }
            }
            const body = String(cr.body ?? '')
            if (body) {
              fetchedIds.add(pageId)
              for (const fence of listPageBlockFences(body)) {
                if (!fence.id) continue
                dataById.set(pageBlockRecordId(collection, pageId, fence.id), JSON.stringify(pageBlockData(fence)))
              }
            }
          }
        }
      } catch {
        /* fallback to per-record readEditorDocRecord below */
      }
      for (const pageId of pageIds) {
        if (fetchedIds.has(pageId)) continue
        const stored = readEditorDocRecord(db, collection, pageId)
        if (stored.doc) {
          for (const item of extractDocEditorBlocks(stored.doc)) {
            dataById.set(pageBlockRecordId(collection, pageId, item.blockId), JSON.stringify(item.data))
          }
          continue
        }
        const body = stored.body
        for (const fence of listPageBlockFences(body)) {
          if (!fence.id) continue
          dataById.set(pageBlockRecordId(collection, pageId, fence.id), JSON.stringify(pageBlockData(fence)))
        }
      }
    }
    return rows.map((row) => {
      const data = dataById.get(String(row.id ?? ''))
      return data ? { ...row, data } : row
    })
  }

  private async hydrateRecordsAsync(driver: SqlDriverPort, rows: DbRecord[]): Promise<DbRecord[]> {
    const byCol = new Map<string, Set<string>>()
    for (const row of rows) {
      const parsed = parsePageBlockRecordId(String(row.id ?? ''))
      if (!parsed) continue
      let ids = byCol.get(parsed.collection)
      if (!ids) {
        ids = new Set()
        byCol.set(parsed.collection, ids)
      }
      ids.add(parsed.pageId)
    }
    const dataById = new Map<string, string>()
    const CHUNK = driver.dialect === 'postgres' ? 5000 : 400
    for (const [collection, idSet] of byCol) {
      const pageIds = [...idSet]
      const fetchedIds = new Set<string>()
      try {
        for (let i = 0; i < pageIds.length; i += CHUNK) {
          const slice = pageIds.slice(i, i + CHUNK)
          const p = createSqlParams(driver.dialect)
          const contentRows = await queryNativeOrFallback<{
            record_id: string
            body?: string | null
            format?: string | null
            doc_json?: string | null
          }>(
            driver,
            `SELECT record_id, body, format, doc_json FROM editor_content
             WHERE collection = ${p.add(collection)} AND record_id ${p.inList(slice, 'text')}`,
            p.params,
          )
          for (const cr of contentRows) {
            const pageId = cr.record_id
            const rawDoc = String(cr.doc_json ?? '').trim()
            if (rawDoc) {
              try {
                const parsedDoc = JSON.parse(rawDoc) as unknown
                if (isEditorDoc(parsedDoc)) {
                  fetchedIds.add(pageId)
                  for (const item of extractDocEditorBlocks(parsedDoc)) {
                    dataById.set(pageBlockRecordId(collection, pageId, item.blockId), JSON.stringify(item.data))
                  }
                  continue
                }
              } catch {
                /* fall through */
              }
            }
            const body = String(cr.body ?? '')
            if (body) {
              fetchedIds.add(pageId)
              for (const fence of listPageBlockFences(body)) {
                if (!fence.id) continue
                dataById.set(pageBlockRecordId(collection, pageId, fence.id), JSON.stringify(pageBlockData(fence)))
              }
            }
          }
        }
      } catch {
        /* fallback below */
      }
      for (const pageId of pageIds) {
        if (fetchedIds.has(pageId)) continue
        const stored = await readEditorDocRecordAsync(driver, collection, pageId)
        if (stored.doc) {
          for (const item of extractDocEditorBlocks(stored.doc)) {
            dataById.set(pageBlockRecordId(collection, pageId, item.blockId), JSON.stringify(item.data))
          }
          continue
        }
        const body = stored.body
        for (const fence of listPageBlockFences(body)) {
          if (!fence.id) continue
          dataById.set(pageBlockRecordId(collection, pageId, fence.id), JSON.stringify(pageBlockData(fence)))
        }
      }
    }
    return rows.map((row) => {
      const data = dataById.get(String(row.id ?? ''))
      return data ? { ...row, data } : row
    })
  }
}
