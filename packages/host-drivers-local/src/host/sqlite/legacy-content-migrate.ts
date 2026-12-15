import type { DatabaseSync } from 'node:sqlite'
import { ASSET_NAME_RE, UPSERT_ATTACHMENT_SQL } from '@biu/host-storage/cas'
import { extractContentMentions, type ExtractedContentMention } from '@biu/host-storage/editor-content'
import { assetNamesFromMarkdown, collectAssetNames } from '@biu/type-file-system/asset-ref'
import { extractDocAssets, isEditorDoc, type EditorDoc } from '@biu/type-file-system/editor-doc'
import { ensureBiuAssetSchema, tableColumnNames, tableNames } from './biu-schema.ts'

const LEGACY_BODY: Record<string, { table: string; id: string; column: string }> = {
  '/pages': { table: 'pages', id: 'id', column: 'notes' },
  '/tasks': { table: 'tasks', id: 'id', column: 'description' },
  '/tags': { table: 'tags', id: 'id', column: 'notes' },
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return tableNames(db).includes(name)
}

function parseStoredDocJson(raw: string | null | undefined): EditorDoc | null {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (isEditorDoc(parsed)) return parsed
  } catch {
    /* invalid JSON */
  }
  return null
}

/** Ensure BIU attachment/reference/banner tables exist on a local desktop SQLite handle. */
export function ensureRefTables(db: DatabaseSync): void {
  ensureBiuAssetSchema(db)
}

/** Synchronously upsert an attachment ledger row on a local desktop SQLite handle. */
export function upsertAttachmentRow(
  db: DatabaseSync,
  row: { name: string; etag: string; mime: string; bytes: number; kind?: string; storage?: string },
  opts?: { skipEnsureSchema?: boolean },
): void {
  if (!opts?.skipEnsureSchema) ensureRefTables(db)
  const kind = row.kind === 'core' ? 'core' : 'asset'
  const storage = row.storage === 'name' || row.storage === 'doc' ? 'name' : 'hash'
  db.prepare(UPSERT_ATTACHMENT_SQL).run(row.name, row.etag, row.mime, row.bytes, kind, storage, Date.now())
}

/** Synchronously replace `block_refs` for a record on a local desktop SQLite handle. */
export function replacePageBlockRefs(
  db: DatabaseSync,
  collection: string,
  pageId: string,
  blocks: Array<{ blockId: string; names: Iterable<string> }>,
  opts?: { skipEnsureSchema?: boolean },
): void {
  if (!opts?.skipEnsureSchema) ensureRefTables(db)
  db.prepare(`DELETE FROM block_refs WHERE collection = ? AND record_id = ?`).run(collection, pageId)
  const insert = db.prepare(
    'INSERT INTO block_refs (collection, record_id, block_id, name, source) VALUES (?, ?, ?, ?, ?)',
  )
  const core = new Set<string>()
  for (const block of blocks) {
    for (const raw of block.names) {
      const name = String(raw).replace(/^assets\//, '')
      if (!ASSET_NAME_RE.test(name)) continue
      insert.run(collection, pageId, block.blockId, name, `block:${block.blockId}:core`)
      core.add(name)
    }
  }
  if (core.size > 0) {
    const markCore = db.prepare(`UPDATE attachments SET kind = 'core' WHERE name = ?`)
    for (const name of core) markCore.run(name)
  }
}

/** Copy legacy inline body columns (`pages.notes`, `tasks.description`, `tags.notes`) into `editor_content`. */
export function copyLegacyBodies(db: DatabaseSync, collection: string): void {
  const legacy = LEGACY_BODY[collection]
  if (!legacy || !hasTable(db, legacy.table) || !hasTable(db, 'editor_content')) return
  if (!tableColumnNames(db, legacy.table).includes(legacy.column)) return
  const rows = db
    .prepare(`SELECT ${legacy.id} AS id, ${legacy.column} AS body FROM ${legacy.table}`)
    .all() as Array<{ id: string; body?: string }>
  const upsert = db.prepare(
    `INSERT INTO editor_content (collection, record_id, body, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(collection, record_id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
  )
  const now = Date.now()
  for (const row of rows) upsert.run(collection, row.id, String(row.body ?? ''), now)
}

/** Rebuild `content_refs` from `editor_content`, `record_banners`, and `tag_record_values` during SQLite migrations. */
export function rebuildContentRefs(db: DatabaseSync): void {
  if (!hasTable(db, 'content_refs')) return
  db.prepare('DELETE FROM content_refs').run()
  const insert = db.prepare(
    'INSERT OR IGNORE INTO content_refs (collection, record_id, name, source) VALUES (?, ?, ?, ?)',
  )
  if (hasTable(db, 'editor_content')) {
    const cols = tableColumnNames(db, 'editor_content')
    const hasDocCols = cols.includes('doc_json') && cols.includes('format')
    const selectSql = hasDocCols
      ? 'SELECT collection, record_id, body, doc_json FROM editor_content'
      : 'SELECT collection, record_id, body FROM editor_content'
    const rows = db.prepare(selectSql).all() as Array<{
      collection: string
      record_id: string
      body?: string
      doc_json?: string
    }>
    for (const row of rows) {
      for (const name of assetNamesFromMarkdown(row.body ?? '')) {
        insert.run(row.collection, row.record_id, name, 'content')
      }
      const doc = parseStoredDocJson(row.doc_json)
      if (doc) {
        const { contentAssets } = extractDocAssets(doc)
        for (const name of contentAssets) {
          insert.run(row.collection, row.record_id, name, 'content')
        }
      }
    }
  }
  if (hasTable(db, 'record_banners')) {
    const rows = db.prepare('SELECT collection, record_id, html FROM record_banners').all() as Array<{
      collection: string
      record_id: string
      html?: string
    }>
    for (const row of rows) {
      for (const name of collectAssetNames(row.html ?? '')) {
        insert.run(row.collection, row.record_id, name, 'banner')
      }
    }
  }
  if (hasTable(db, 'tag_record_values')) {
    const rows = db.prepare('SELECT collection, record_id, tag_json FROM tag_record_values').all() as Array<{
      collection: string
      record_id: string
      tag_json?: string
    }>
    for (const row of rows) {
      for (const name of collectAssetNames(row.tag_json)) {
        insert.run(row.collection, row.record_id, name, 'asset')
      }
    }
  }
}

function replaceContentMentionsSync(
  db: DatabaseSync,
  sourceCollection: string,
  sourceId: string,
  mentions: readonly ExtractedContentMention[],
  updatedAt: number,
): void {
  db.prepare('DELETE FROM content_mentions WHERE source_collection = ? AND source_id = ?').run(
    sourceCollection,
    sourceId,
  )
  if (!mentions.length) return
  const insert = db.prepare(
    `INSERT OR REPLACE INTO content_mentions
      (source_collection, source_id, target_kind, target_id, occurrence, block_id, snippet, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  for (const item of mentions) {
    insert.run(
      sourceCollection,
      sourceId,
      item.targetKind,
      item.targetId,
      item.occurrence,
      item.blockId,
      item.snippet,
      updatedAt,
    )
  }
}

/** Backfill `content_mentions` from existing `editor_content` rows during SQLite migration v75. */
export function backfillContentMentions(db: DatabaseSync): void {
  if (!hasTable(db, 'content_mentions') || !hasTable(db, 'editor_content')) return
  const hasDocJson = tableColumnNames(db, 'editor_content').includes('doc_json')
  const rows = db
    .prepare(
      hasDocJson
        ? `SELECT collection, record_id, body, doc_json, updated_at FROM editor_content`
        : `SELECT collection, record_id, body, '' AS doc_json, updated_at FROM editor_content`,
    )
    .all() as Array<{
    collection: string
    record_id: string
    body: string
    doc_json: string
    updated_at: number
  }>
  db.exec('SAVEPOINT biu_backfill_mentions')
  try {
    for (const row of rows) {
      const body = String(row.body ?? '')
      const docJson = String(row.doc_json ?? '')
      if (!body.includes('[@') && !docJson.includes('"mention"')) continue
      let doc: EditorDoc | null = null
      if (docJson) {
        try {
          const parsed = JSON.parse(docJson) as EditorDoc
          if (parsed && parsed.type === 'doc' && Array.isArray(parsed.content)) doc = parsed
        } catch {
          doc = null
        }
      }
      const mentions = extractContentMentions(body, doc)
      if (mentions.length > 0) {
        replaceContentMentionsSync(db, row.collection, row.record_id, mentions, Number(row.updated_at) || Date.now())
      }
    }
    db.exec('RELEASE SAVEPOINT biu_backfill_mentions')
  } catch (err) {
    try {
      db.exec('ROLLBACK TO SAVEPOINT biu_backfill_mentions')
      db.exec('RELEASE SAVEPOINT biu_backfill_mentions')
    } catch {
      /* ignore */
    }
    throw err
  }
}
