type DatabaseSync = import('node:sqlite').DatabaseSync

import { assetNamesFromMarkdown, collectAssetNames } from '@biu/type-file-system/asset-ref'
import {
  applyEditorDocPatch,
  blockRowsToDoc,
  buildStructuredColumnsNode,
  buildStructuredTableNode,
  createEditorBlockId,
  deleteBlockInDoc,
  docToBlockRows,
  editorNodeBlockId,
  extractDocAssets,
  findBlockLocation,
  formatEditorBlockFence,
  insertBlockInDoc,
  isAddressableBlockType,
  isEditorDoc,
  isEditorDocPatch,
  mergeEditorDocs,
  moveBlockInDoc,
  normalizeEditorDoc,
  parseEditorBlockData,
  parseMarkdownBlocks,
  patchBlockInDoc,
  replaceBlockInDoc,
  sanitizeTextblockChildren,
  scanEditorBlockFences,
  serializeDocFallbackMarkdown,
  setEditorNodeBlockId,
  stableNodeJson,
  type EditorBlockRow,
  type EditorDoc,
  type EditorDocConflict,
  type EditorDocPatch,
  type EditorNode,
  type StructuredTableCellInput,
} from '@biu/type-file-system/editor-doc'
import * as Y from 'yjs'
import { replacePageBlockRefs } from './content-refs.ts'
import {
  backfillContentMentions,
  deleteContentMentionsForSource,
  extractContentMentions,
  listContentMentionsForTarget,
  replaceContentMentions,
  type ContentMentionRow,
  type ExtractedContentMention,
  type IndexedMentionKind,
} from './content-mentions.ts'
import { tableColumnNames, tableNames } from './biu-schema.ts'
import { unwrapSqliteHandle } from './sqlite-pool.ts'
import { reconcileEditorDocIntoYDoc, yDocToEditorDoc } from './yjs-doc-codec.ts'
import { getYjsRoomManagerHandle } from './yjs-room-registry.ts'
import {
  appendYjsUpdate,
  compactYjsDoc,
  deleteYjsDoc,
  ensureYjsGenesis,
  hasEditorYjsTables,
  hasYjsSnapshot,
  loadYjsDocState,
  markYjsProjected,
  readYjsWatermarks,
} from './yjs-storage.ts'

export {
  backfillContentMentions,
  extractContentMentions,
  listContentMentionsForTarget,
  replaceContentMentions,
  type ContentMentionRow,
  type ExtractedContentMention,
  type IndexedMentionKind,
}

let editorTxSavepointSeq = 0

type EditorTxFrame = {
  afterCommit: Array<() => void>
  onRollback: Array<() => void>
}

const editorTxStack: EditorTxFrame[] = []

function scheduleAfterEditorCommit(fn: () => void): void {
  const top = editorTxStack[editorTxStack.length - 1]
  if (top) {
    top.afterCommit.push(fn)
  } else {
    fn()
  }
}

function registerEditorTxRollback(fn: () => void): void {
  const top = editorTxStack[editorTxStack.length - 1]
  if (top) {
    top.onRollback.push(fn)
  }
}

function flushCallbacks(callbacks: Array<() => void>): void {
  for (const fn of callbacks) {
    try {
      fn()
    } catch {
      /* isolate post-commit/rollback hook errors */
    }
  }
}

function isRawDbInTransaction(db: DatabaseSync): boolean {
  const raw = unwrapSqliteHandle(db)
  try {
    return Boolean((raw as unknown as { isTransaction?: boolean }).isTransaction)
  } catch {
    return false
  }
}

function runEditorSyncTx<T>(db: DatabaseSync, transaction: boolean | undefined, run: () => T): T {
  if (transaction === false) return run()
  if (isRawDbInTransaction(db)) {
    const sp = `biu_ed_${++editorTxSavepointSeq}`
    const frame: EditorTxFrame = { afterCommit: [], onRollback: [] }
    editorTxStack.push(frame)
    db.exec(`SAVEPOINT ${sp}`)
    try {
      const res = run()
      db.exec(`RELEASE SAVEPOINT ${sp}`)
      editorTxStack.pop()
      const parent = editorTxStack[editorTxStack.length - 1]
      if (parent) {
        parent.afterCommit.push(...frame.afterCommit)
        parent.onRollback.push(...frame.onRollback)
      } else {
        flushCallbacks(frame.afterCommit)
      }
      return res
    } catch (error) {
      editorTxStack.pop()
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
        db.exec(`RELEASE SAVEPOINT ${sp}`)
      } catch {
        /* ignore */
      }
      flushCallbacks(frame.onRollback)
      throw error
    }
  }
  const frame: EditorTxFrame = { afterCommit: [], onRollback: [] }
  editorTxStack.push(frame)
  db.exec('BEGIN IMMEDIATE')
  try {
    const res = run()
    db.exec('COMMIT')
    editorTxStack.pop()
    flushCallbacks(frame.afterCommit)
    return res
  } catch (error) {
    editorTxStack.pop()
    try {
      db.exec('ROLLBACK')
    } catch {
      /* ignore */
    }
    flushCallbacks(frame.onRollback)
    throw error
  }
}

const LEGACY_BODY: Record<string, { table: string; id: string; column: string }> = {
  '/pages': { table: 'pages', id: 'id', column: 'notes' },
  '/tasks': { table: 'tasks', id: 'id', column: 'description' },
  '/tags': { table: 'tags', id: 'id', column: 'notes' },
}

const editorContentReady = new WeakSet<DatabaseSync>()
const editorDocColsReady = new WeakSet<DatabaseSync>()
const editorBlocksReady = new WeakSet<DatabaseSync>()
const recordBannersReady = new WeakSet<DatabaseSync>()
const contentRefsReady = new WeakSet<DatabaseSync>()
const blockRefsReady = new WeakSet<DatabaseSync>()
const legacyColumnCache = new WeakMap<DatabaseSync, Map<string, boolean>>()

function hasLegacyColumn(db: DatabaseSync, table: string, column: string): boolean {
  const raw = unwrapSqliteHandle(db)
  let map = legacyColumnCache.get(raw)
  const key = `${table}.${column}`
  const cached = map?.get(key)
  if (cached !== undefined) return cached
  const has = tableNames(db).includes(table) && tableColumnNames(db, table).includes(column)
  if (!map) {
    map = new Map()
    legacyColumnCache.set(raw, map)
  }
  map.set(key, has)
  return has
}

export function hasEditorContent(db: DatabaseSync) {
  const raw = unwrapSqliteHandle(db)
  if (editorContentReady.has(raw)) return true
  if (!tableNames(db).includes('editor_content')) return false
  editorContentReady.add(raw)
  return true
}

function hasEditorDocColumns(db: DatabaseSync) {
  const raw = unwrapSqliteHandle(db)
  if (editorDocColsReady.has(raw)) return true
  if (!hasEditorContent(db)) return false
  const cols = tableColumnNames(db, 'editor_content')
  if (!cols.includes('doc_json') || !cols.includes('format')) return false
  editorDocColsReady.add(raw)
  return true
}

export function hasEditorBlocksTable(db: DatabaseSync) {
  const raw = unwrapSqliteHandle(db)
  if (editorBlocksReady.has(raw)) return true
  if (!tableNames(db).includes('editor_blocks')) return false
  editorBlocksReady.add(raw)
  return true
}

function hasRecordBanners(db: DatabaseSync) {
  const raw = unwrapSqliteHandle(db)
  if (recordBannersReady.has(raw)) return true
  if (!tableNames(db).includes('record_banners')) return false
  recordBannersReady.add(raw)
  return true
}

function hasContentRefsTable(db: DatabaseSync) {
  const raw = unwrapSqliteHandle(db)
  if (contentRefsReady.has(raw)) return true
  if (!tableNames(db).includes('content_refs')) return false
  contentRefsReady.add(raw)
  return true
}

function hasBlockRefsTable(db: DatabaseSync) {
  const raw = unwrapSqliteHandle(db)
  if (blockRefsReady.has(raw)) return true
  if (!tableNames(db).includes('block_refs')) return false
  blockRefsReady.add(raw)
  return true
}

export type EditorContentRecord = {
  body: string
  version: number
}

export type EditorDocRecord = {
  body: string
  doc: EditorDoc | null
  format: 'doc-v1' | 'markdown'
  version: number
}

export type WriteEditorContentResult = EditorContentRecord & {
  doc?: EditorDoc | null
  format?: 'doc-v1' | 'markdown'
  merged?: boolean
}

export class EditorContentConflictError extends Error {
  code = 'EDITOR_CONTENT_CONFLICT' as const

  constructor(
    public expectedVersion: number,
    public actualVersion: number,
    public detail?: {
      serverBody?: string
      serverDoc?: EditorDoc | null
      conflicts?: EditorDocConflict[]
      mergedPreview?: EditorDoc | null
    },
  ) {
    super(`正文版本冲突：期望 v${expectedVersion}，当前为 v${actualVersion}`)
    this.name = 'EditorContentConflictError'
  }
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

function parseJsonObjectSafe(raw: string | null | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(raw ?? '')) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    /* ignore */
  }
  return {}
}

function parseJsonArraySafe(raw: string | null | undefined): EditorNode[] {
  try {
    const parsed = JSON.parse(String(raw ?? '')) as unknown
    if (Array.isArray(parsed)) return parsed as EditorNode[]
  } catch {
    /* ignore */
  }
  return []
}

export function listEditorBlocks(db: DatabaseSync, collection: string, recordId: string): EditorBlockRow[] {
  if (!hasEditorBlocksTable(db)) return []
  const rows = db
    .prepare(
      `SELECT block_id, parent_id, rank, type, kind, plugin, attrs_json, content_json, text_plain, markdown
       FROM editor_blocks
       WHERE collection = ? AND record_id = ?
       ORDER BY rank ASC, block_id ASC`,
    )
    .all(collection, recordId) as Array<{
    block_id: string
    parent_id: string
    rank: number
    type: string
    kind: string
    plugin: string
    attrs_json: string
    content_json: string
    text_plain: string
    markdown: string
  }>
  return rows.map((row) => ({
    blockId: row.block_id,
    parentId: row.parent_id,
    rank: Number(row.rank) || 0,
    type: row.type,
    kind: row.kind,
    plugin: row.plugin,
    attrs: parseJsonObjectSafe(row.attrs_json),
    content: parseJsonArraySafe(row.content_json),
    textPlain: row.text_plain,
    markdown: row.markdown,
  }))
}

export function getEditorBlock(
  db: DatabaseSync,
  collection: string,
  recordId: string,
  blockId: string,
): EditorBlockRow | null {
  if (!hasEditorBlocksTable(db)) return null
  const row = db
    .prepare(
      `SELECT block_id, parent_id, rank, type, kind, plugin, attrs_json, content_json, text_plain, markdown
       FROM editor_blocks
       WHERE collection = ? AND record_id = ? AND block_id = ?`,
    )
    .get(collection, recordId, blockId) as
    | {
        block_id: string
        parent_id: string
        rank: number
        type: string
        kind: string
        plugin: string
        attrs_json: string
        content_json: string
        text_plain: string
        markdown: string
      }
    | undefined
  if (!row) return null
  return {
    blockId: row.block_id,
    parentId: row.parent_id,
    rank: Number(row.rank) || 0,
    type: row.type,
    kind: row.kind,
    plugin: row.plugin,
    attrs: parseJsonObjectSafe(row.attrs_json),
    content: parseJsonArraySafe(row.content_json),
    textPlain: row.text_plain,
    markdown: row.markdown,
  }
}

function readStoredEditorDocRecord(
  db: DatabaseSync,
  collection: string,
  recordId: string,
): EditorDocRecord {
  if (hasEditorContent(db)) {
    if (hasEditorDocColumns(db)) {
      const row = db
        .prepare('SELECT body, version, format, doc_json FROM editor_content WHERE collection = ? AND record_id = ?')
        .get(collection, recordId) as
        | { body?: string; version?: number; format?: string; doc_json?: string }
        | undefined
      if (row) {
        const body = String(row.body ?? '')
        const version = Math.max(1, Number(row.version) || 1)
        const rawDoc = parseStoredDocJson(row.doc_json)
        if (rawDoc) {
          const repaired = sanitizeTextblockChildren(rawDoc)
          if (repaired !== rawDoc) {
            const normalized = normalizeEditorDoc(repaired).doc
            return { body: serializeDocFallbackMarkdown(normalized), doc: normalized, format: 'doc-v1', version }
          }
          return { body, doc: rawDoc, format: 'doc-v1', version }
        }
        const blocks = listEditorBlocks(db, collection, recordId)
        if (blocks.length > 0 && row.format === 'doc-v1') {
          const rawFromBlocks = blockRowsToDoc(blocks)
          const repaired = sanitizeTextblockChildren(rawFromBlocks)
          if (repaired !== rawFromBlocks) {
            const normalized = normalizeEditorDoc(repaired).doc
            return { body: serializeDocFallbackMarkdown(normalized), doc: normalized, format: 'doc-v1', version }
          }
          return { body, doc: rawFromBlocks, format: 'doc-v1', version }
        }
        return { body, doc: null, format: 'markdown', version }
      }
    } else {
      const row = db
        .prepare('SELECT body, version FROM editor_content WHERE collection = ? AND record_id = ?')
        .get(collection, recordId) as { body?: string; version?: number } | undefined
      if (row) {
        return { body: String(row.body ?? ''), doc: null, format: 'markdown', version: Math.max(1, Number(row.version) || 1) }
      }
    }
  }
  const legacy = LEGACY_BODY[collection]
  if (!legacy || !hasLegacyColumn(db, legacy.table, legacy.column)) {
    return { body: '', doc: null, format: 'markdown', version: 0 }
  }
  const row = db
    .prepare(`SELECT ${legacy.column} AS body FROM ${legacy.table} WHERE ${legacy.id} = ?`)
    .get(recordId) as { body?: string } | undefined
  return { body: String(row?.body ?? ''), doc: null, format: 'markdown', version: 0 }
}

function projectRecordBody(rec: EditorDocRecord): string {
  if (rec.body) return rec.body
  if (rec.doc && rec.doc.content.length > 0) return serializeDocFallbackMarkdown(rec.doc)
  return ''
}

export function readEditorDocRecord(
  db: DatabaseSync,
  collection: string,
  recordId: string,
): EditorDocRecord {
  const stored = readStoredEditorDocRecord(db, collection, recordId)
  if (!stored.body && stored.doc && stored.doc.content.length > 0) {
    return { ...stored, body: serializeDocFallbackMarkdown(stored.doc) }
  }
  return stored
}

export function readEditorContentRecord(
  db: DatabaseSync,
  collection: string,
  recordId: string,
): EditorContentRecord {
  const rec = readEditorDocRecord(db, collection, recordId)
  return { body: rec.body, version: rec.version }
}

export function readEditorContent(db: DatabaseSync, collection: string, recordId: string) {
  return readEditorContentRecord(db, collection, recordId).body
}

export type EditorYjsSnapshotResult = {
  state: Uint8Array
  stateVector: Uint8Array
  headSeq: number
}

/**
 * Prefetch the current Yjs binary state for `(collection, recordId)` (used by `GET /api/db/content`
 * for 0-RTT initial hydration). Uses the active in-memory `YjsRoomManager` when registered, or loads
 * from SQLite (performing single-genesis on demand unless `opts.autoGenesis === false`).
 */
export function readEditorYjsSnapshot(
  db: DatabaseSync,
  collection: string,
  recordId: string,
  opts?: { autoGenesis?: boolean },
): EditorYjsSnapshotResult | null {
  if (!hasEditorYjsTables(db)) return null
  const autoGenesis = opts?.autoGenesis !== false
  const manager = getYjsRoomManagerHandle(db)
  if (manager) {
    if (manager.hasRoom(db, collection, recordId)) {
      return manager.getEncodedState(db, collection, recordId)
    }
    if (autoGenesis) {
      return manager.getEncodedState(db, collection, recordId)
    }
    if (!hasYjsSnapshot(db, collection, recordId)) return null
    return manager.getEncodedState(db, collection, recordId)
  }
  if (!autoGenesis && !hasYjsSnapshot(db, collection, recordId)) {
    return null
  }
  const loaded = loadYjsDocState(db, collection, recordId, { autoGenesis })
  try {
    return {
      state: Y.encodeStateAsUpdate(loaded.ydoc),
      stateVector: Y.encodeStateVector(loaded.ydoc),
      headSeq: loaded.headSeq,
    }
  } finally {
    loaded.ydoc.destroy()
  }
}

function readLatestYjsEditorDoc(
  db: DatabaseSync,
  collection: string,
  recordId: string,
): EditorDoc | null {
  if (!hasEditorYjsTables(db)) return null
  const manager = getYjsRoomManagerHandle(db)
  const activeRoom = manager?.getRoom(db, collection, recordId) ?? null
  if (activeRoom) {
    return normalizeEditorDoc(yDocToEditorDoc(activeRoom.ydoc)).doc
  }
  if (!hasYjsSnapshot(db, collection, recordId)) return null
  const loaded = loadYjsDocState(db, collection, recordId, { autoGenesis: false })
  try {
    return normalizeEditorDoc(yDocToEditorDoc(loaded.ydoc)).doc
  } finally {
    loaded.ydoc.destroy()
  }
}

function readLatestYjsEditorDocIfAhead(
  db: DatabaseSync,
  collection: string,
  recordId: string,
): EditorDoc | null {
  if (!hasEditorYjsTables(db)) return null
  const manager = getYjsRoomManagerHandle(db)
  const activeRoom = manager?.getRoom(db, collection, recordId) ?? null
  if (activeRoom) {
    if (activeRoom.headSeq > activeRoom.projectedSeq) {
      return normalizeEditorDoc(yDocToEditorDoc(activeRoom.ydoc)).doc
    }
    return null
  }
  const wm = readYjsWatermarks(db, collection, recordId)
  if (!wm || wm.headSeq <= wm.projectedSeq) return null
  const loaded = loadYjsDocState(db, collection, recordId, { autoGenesis: false })
  try {
    return normalizeEditorDoc(yDocToEditorDoc(loaded.ydoc)).doc
  } finally {
    loaded.ydoc.destroy()
  }
}

function bannerHtml(db: DatabaseSync, collection: string, recordId: string) {
  if (!hasRecordBanners(db)) return ''
  const row = db
    .prepare('SELECT html FROM record_banners WHERE collection = ? AND record_id = ?')
    .get(collection, recordId) as { html?: string } | undefined
  return String(row?.html ?? '')
}

/** Per-source replace. Never deletes a source that is not being rewritten. */
export function replaceContentRefs(
  db: DatabaseSync,
  collection: string,
  recordId: string,
  content: Iterable<string>,
  banner: Iterable<string> = [],
) {
  if (!hasContentRefsTable(db)) return
  db.prepare('DELETE FROM content_refs WHERE collection = ? AND record_id = ? AND source = ?').run(
    collection,
    recordId,
    'content',
  )
  db.prepare('DELETE FROM content_refs WHERE collection = ? AND record_id = ? AND source = ?').run(
    collection,
    recordId,
    'banner',
  )
  const insert = db.prepare(
    'INSERT OR IGNORE INTO content_refs (collection, record_id, name, source) VALUES (?, ?, ?, ?)',
  )
  for (const name of content) insert.run(collection, recordId, name, 'content')
  for (const name of banner) insert.run(collection, recordId, name, 'banner')
}

function hasAddressableBlockChildren(node: EditorNode): boolean {
  if (!Array.isArray(node.content) || node.content.length === 0) return false
  return node.content.some((child) => isAddressableBlockType(child.type))
}

function syncEditorBlocksRowsPatch(
  db: DatabaseSync,
  collection: string,
  recordId: string,
  doc: EditorDoc,
  now: number,
  touchedIds: Set<string>,
  deletedIds: Set<string>,
  existingMeta: Map<string, { rank: number; version: number }>,
  existingHasNested: boolean,
  rawByBlockId?: Map<string, string>,
) {
  if (!hasEditorBlocksTable(db)) return
  // If any existing rows or touched top-level blocks contain recursive child rows (columns/table/slide/list/blockquote),
  // delegate to diff-based syncEditorBlocksRows which handles arbitrary nesting and skips unchanged rows by fullSig.
  const touchedHasNested =
    existingHasNested ||
    doc.content.some((node) => touchedIds.has(editorNodeBlockId(node)) && hasAddressableBlockChildren(node))
  if (touchedHasNested) {
    syncEditorBlocksRows(db, collection, recordId, doc, now, rawByBlockId)
    return
  }

  if (deletedIds.size > 0) {
    const delStmt = db.prepare('DELETE FROM editor_blocks WHERE collection = ? AND record_id = ? AND block_id = ?')
    for (const id of deletedIds) {
      delStmt.run(collection, recordId, id)
    }
  }
  const updateRankStmt = db.prepare(
    'UPDATE editor_blocks SET rank = ? WHERE collection = ? AND record_id = ? AND block_id = ?',
  )
  const upsert = db.prepare(
    `INSERT OR REPLACE INTO editor_blocks (
       collection, record_id, block_id, parent_id, rank, type, kind, plugin,
       attrs_json, content_json, text_plain, markdown, version, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const blockMd = rawByBlockId ? (n: EditorNode) => rawByBlockId.get(editorNodeBlockId(n)) ?? '' : undefined
  const content = doc.content
  for (let i = 0; i < content.length; i += 1) {
    const node = content[i]!
    const blockId = editorNodeBlockId(node)
    const prev = existingMeta.get(blockId)
    if (prev && !touchedIds.has(blockId)) {
      if (prev.rank !== i) {
        updateRankStmt.run(i, collection, recordId, blockId)
      }
      continue
    }
    const [row] = docToBlockRows({ type: 'doc', content: [node] }, blockMd)
    if (!row) continue
    upsert.run(
      collection,
      recordId,
      row.blockId,
      row.parentId,
      i,
      row.type,
      row.kind,
      row.plugin,
      JSON.stringify(row.attrs),
      JSON.stringify(row.content),
      row.textPlain,
      row.markdown,
      prev ? prev.version + 1 : 1,
      now,
    )
  }
}

function syncEditorBlocksRows(
  db: DatabaseSync,
  collection: string,
  recordId: string,
  doc: EditorDoc,
  now: number,
  rawByBlockId?: Map<string, string>,
) {
  if (!hasEditorBlocksTable(db)) return
  const existingRows = db
    .prepare(
      'SELECT block_id, parent_id, rank, attrs_json, content_json, markdown, version FROM editor_blocks WHERE collection = ? AND record_id = ?',
    )
    .all(collection, recordId) as Array<{
    block_id: string
    parent_id: string
    rank: number
    attrs_json: string
    content_json: string
    markdown: string
    version: number
  }>
  const prevById = new Map(
    existingRows.map((row) => [
      row.block_id,
      {
        sig: `${row.attrs_json}\0${row.content_json}`,
        fullSig: `${row.parent_id}\0${row.rank}\0${row.attrs_json}\0${row.content_json}\0${row.markdown}`,
        version: Number(row.version) || 1,
      },
    ]),
  )
  const nextRows = docToBlockRows(
    doc,
    rawByBlockId ? (node) => rawByBlockId.get(editorNodeBlockId(node)) ?? '' : undefined,
  )
  const nextIds = new Set(nextRows.map((row) => row.blockId))

  const delStmt = db.prepare('DELETE FROM editor_blocks WHERE collection = ? AND record_id = ? AND block_id = ?')
  for (const row of existingRows) {
    if (!nextIds.has(row.block_id)) {
      delStmt.run(collection, recordId, row.block_id)
    }
  }

  const upsert = db.prepare(
    `INSERT OR REPLACE INTO editor_blocks (
       collection, record_id, block_id, parent_id, rank, type, kind, plugin,
       attrs_json, content_json, text_plain, markdown, version, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  for (const row of nextRows) {
    const attrsJson = JSON.stringify(row.attrs)
    const contentJson = JSON.stringify(row.content)
    const prev = prevById.get(row.blockId)
    const fullSig = `${row.parentId}\0${row.rank}\0${attrsJson}\0${contentJson}\0${row.markdown}`
    if (prev && prev.fullSig === fullSig) continue
    const sig = `${attrsJson}\0${contentJson}`
    const version = prev ? (prev.sig === sig ? prev.version : prev.version + 1) : 1
    upsert.run(
      collection,
      recordId,
      row.blockId,
      row.parentId,
      row.rank,
      row.type,
      row.kind,
      row.plugin,
      attrsJson,
      contentJson,
      row.textPlain,
      row.markdown,
      version,
      now,
    )
  }
}

export function writeEditorContent(
  db: DatabaseSync,
  collection: string,
  recordId: string,
  body: string,
  opts?: {
    transaction?: boolean
    expectedVersion?: number
    doc?: EditorDoc | null
    baseDoc?: EditorDoc | null
    patch?: EditorDocPatch | null
    skipMerge?: boolean
    skipYjsSync?: boolean
    yjsOrigin?: string
    ensureYjs?: boolean
  },
): WriteEditorContentResult {
  const initialText = String(body ?? '')
  const run = (): WriteEditorContentResult => {
    if (!hasEditorContent(db)) throw new Error('editor_content missing')
    const current = readStoredEditorDocRecord(db, collection, recordId)
    const explicitDoc = opts?.doc && isEditorDoc(opts.doc) ? normalizeEditorDoc(opts.doc).doc : null
    const patch = opts?.patch && isEditorDocPatch(opts.patch) ? opts.patch : null

    let finalText = initialText
    let finalDoc: EditorDoc | null = explicitDoc
    let merged = false
    let preservedMdByBlockId: Map<string, string> | undefined
    let patchBlockMeta: {
      touched: Set<string>
      deleted: Set<string>
      existing: Map<string, { rank: number; version: number }>
      existingHasNested: boolean
    } | null = null

    if (patch) {
      const aheadYjsDoc = !opts?.skipYjsSync ? readLatestYjsEditorDocIfAhead(db, collection, recordId) : null
      const remoteDoc =
        aheadYjsDoc ??
        current.doc ??
        (current.body ? parseMarkdownBlocks(current.body).doc : { type: 'doc' as const, content: [] })
      const versionMismatch = opts?.expectedVersion != null && current.version !== opts.expectedVersion
      if (versionMismatch && opts?.skipMerge) {
        throw new EditorContentConflictError(opts.expectedVersion!, current.version, {
          serverBody: projectRecordBody(current),
          serverDoc: current.doc,
        })
      }
      const patched = applyEditorDocPatch(remoteDoc, patch, { strictMerge: versionMismatch })
      if (!patched.ok) {
        throw new EditorContentConflictError(opts?.expectedVersion ?? current.version, current.version, {
          serverBody: projectRecordBody(current),
          serverDoc: current.doc,
          conflicts: patched.conflicts,
          mergedPreview: patched.mergedPreview,
        })
      }
      finalDoc = normalizeEditorDoc(patched.doc).doc
      merged = versionMismatch
      const touched = new Set<string>([
        ...Object.keys(patch.update ?? {}),
        ...(patch.insert ?? []).map((item) => editorNodeBlockId(item.node)),
      ])
      const deleted = new Set<string>(patch.remove ?? [])
      const existingMeta = new Map<string, { rank: number; version: number }>()
      let existingHasNested = false
      if (hasEditorBlocksTable(db)) {
        const rows = db
          .prepare('SELECT block_id, parent_id, rank, version FROM editor_blocks WHERE collection = ? AND record_id = ?')
          .all(collection, recordId) as Array<{ block_id: string; parent_id: string; rank: number; version: number }>
        for (const r of rows) {
          if (r.parent_id) existingHasNested = true
          else existingMeta.set(r.block_id, { rank: Number(r.rank) || 0, version: Number(r.version) || 1 })
        }
        if (!merged && !aheadYjsDoc && existingMeta.size > 0) {
          patchBlockMeta = { touched, deleted, existing: existingMeta, existingHasNested }
        }
      }
      // Keep body = '' on empty-body doc-v1 patch saves; readers lazily project Markdown from doc_json.
      finalText = merged && initialText ? serializeDocFallbackMarkdown(finalDoc) : initialText
    } else if (opts?.expectedVersion != null && current.version !== opts.expectedVersion) {
      const base = opts.baseDoc && isEditorDoc(opts.baseDoc) ? normalizeEditorDoc(opts.baseDoc).doc : null
      const aheadYjsDoc = !opts?.skipYjsSync ? readLatestYjsEditorDocIfAhead(db, collection, recordId) : null
      const remoteDoc =
        aheadYjsDoc ??
        current.doc ??
        (current.body ? parseMarkdownBlocks(current.body).doc : null)
      const localDoc = explicitDoc ?? (initialText ? parseMarkdownBlocks(initialText).doc : { type: 'doc' as const, content: [] })
      if (!opts.skipMerge && base && remoteDoc) {
        const res = mergeEditorDocs(base, localDoc, remoteDoc)
        if (res.ok) {
          finalDoc = res.doc
          finalText = initialText ? serializeDocFallbackMarkdown(res.doc) : ''
          merged = true
        } else {
          throw new EditorContentConflictError(opts.expectedVersion, current.version, {
            serverBody: projectRecordBody(current),
            serverDoc: current.doc,
            conflicts: res.conflicts,
            mergedPreview: res.mergedPreview,
          })
        }
      } else {
        throw new EditorContentConflictError(opts.expectedVersion, current.version, {
          serverBody: projectRecordBody(current),
          serverDoc: current.doc,
        })
      }
    }

    // Parse blocks for block table + transactional asset extraction even on Markdown-only writes
    const parsedFromMd = !finalDoc ? parseMarkdownBlocks(finalText) : null
    const blocksDoc = finalDoc ?? parsedFromMd?.doc ?? { type: 'doc' as const, content: [] }
    const nextFormat: 'doc-v1' | 'markdown' = finalDoc ? 'doc-v1' : 'markdown'
    const nextDocJson = finalDoc ? JSON.stringify(finalDoc) : ''

    let unchanged = false
    if (current.version > 0 && current.format === nextFormat) {
      if (nextFormat === 'doc-v1') {
        const currentDocSig = current.doc ? stableNodeJson(current.doc) : ''
        const nextDocSig = finalDoc ? stableNodeJson(finalDoc) : ''
        unchanged = currentDocSig === nextDocSig && (current.body === finalText || finalText === '')
      } else {
        unchanged = current.body === finalText
      }
    }

    const now = Date.now()
    if (hasEditorDocColumns(db)) {
      if (current.version === 0) {
        db.prepare(
          `INSERT INTO editor_content (collection, record_id, body, updated_at, version, format, doc_json)
           VALUES (?, ?, ?, ?, 1, ?, ?)`,
        ).run(collection, recordId, finalText, now, nextFormat, nextDocJson)
      } else if (unchanged) {
        db.prepare(
          'UPDATE editor_content SET updated_at = ? WHERE collection = ? AND record_id = ?',
        ).run(now, collection, recordId)
      } else {
        db.prepare(
          `UPDATE editor_content
           SET body = ?, updated_at = ?, version = version + 1, format = ?, doc_json = ?
           WHERE collection = ? AND record_id = ?`,
        ).run(finalText, now, nextFormat, nextDocJson, collection, recordId)
      }
    } else if (current.version === 0) {
      db.prepare(
        `INSERT INTO editor_content (collection, record_id, body, updated_at, version)
         VALUES (?, ?, ?, ?, 1)`,
      ).run(collection, recordId, finalText, now)
    } else if (current.body === finalText) {
      db.prepare(
        'UPDATE editor_content SET updated_at = ? WHERE collection = ? AND record_id = ?',
      ).run(now, collection, recordId)
    } else {
      db.prepare(
        `UPDATE editor_content
         SET body = ?, updated_at = ?, version = version + 1
         WHERE collection = ? AND record_id = ?`,
      ).run(finalText, now, collection, recordId)
    }

    if (patchBlockMeta && !unchanged) {
      syncEditorBlocksRowsPatch(
        db,
        collection,
        recordId,
        blocksDoc,
        now,
        patchBlockMeta.touched,
        patchBlockMeta.deleted,
        patchBlockMeta.existing,
        patchBlockMeta.existingHasNested,
        preservedMdByBlockId,
      )
    } else if (!unchanged) {
      syncEditorBlocksRows(db, collection, recordId, blocksDoc, now, preservedMdByBlockId ?? parsedFromMd?.rawBlocks)
    }

    // Transactional extraction of content_refs AND block_refs directly from AST + Markdown
    const mdAssetNames = finalText ? assetNamesFromMarkdown(finalText) : []
    const { contentAssets, blockAssets } = extractDocAssets(blocksDoc)
    const allContentAssets = new Set<string>([...mdAssetNames, ...contentAssets])
    replaceContentRefs(
      db,
      collection,
      recordId,
      allContentAssets,
      collectAssetNames(bannerHtml(db, collection, recordId)),
    )
    if (hasBlockRefsTable(db)) {
      replacePageBlockRefs(db, collection, recordId, blockAssets)
    }
    replaceContentMentions(db, collection, recordId, extractContentMentions(finalText, blocksDoc), now)

    // Unify all external write paths into Yjs truth source inside the same SQLite transaction.
    if (!opts?.skipYjsSync && hasEditorYjsTables(db)) {
      const manager = getYjsRoomManagerHandle(db)
      const hasActiveRoom = Boolean(manager?.hasRoom(db, collection, recordId))
      const hasSnap = hasActiveRoom ? true : hasYjsSnapshot(db, collection, recordId)
      if (hasActiveRoom || hasSnap || opts?.ensureYjs === true) {
        const origin = opts?.yjsOrigin ?? 'server'
        if (hasActiveRoom && manager) {
          const reconciled = manager.reconcileActiveRoomFromExternalWriteInTx(
            db,
            collection,
            recordId,
            blocksDoc,
            origin,
          )
          if (reconciled) {
            if (reconciled.mutatedRoom) {
              registerEditorTxRollback(() => {
                manager.evictRoom(db, collection, recordId, { skipFlush: true })
              })
            }
            if (reconciled.changed) {
              scheduleAfterEditorCommit(() => reconciled.notify())
            }
          }
        } else if (!hasSnap) {
          ensureYjsGenesis(db, collection, recordId, {
            transaction: false,
            initialDoc: blocksDoc,
          })
        } else {
          const loaded = loadYjsDocState(db, collection, recordId, { autoGenesis: false })
          try {
            const mut = reconcileEditorDocIntoYDoc(loaded.ydoc, blocksDoc, origin)
            if (mut.changed && mut.update && mut.update.byteLength > 0) {
              const persisted = appendYjsUpdate(db, collection, recordId, mut.update, origin, {
                transaction: false,
              })
              markYjsProjected(db, collection, recordId, persisted.headSeq)
              if (
                manager &&
                persisted.headSeq - persisted.compactedSeq >= manager.compactionThreshold
              ) {
                compactYjsDoc(db, collection, recordId, { minUpdates: 1, transaction: false })
              }
            } else if (loaded.headSeq > loaded.projectedSeq) {
              markYjsProjected(db, collection, recordId, loaded.headSeq)
            }
          } finally {
            loaded.ydoc.destroy()
          }
        }
      }
    }

    const nextVersion =
      current.version === 0
        ? 1
        : hasEditorDocColumns(db)
          ? unchanged
            ? current.version
            : current.version + 1
          : current.body === finalText
            ? current.version
            : current.version + 1
    return {
      body: finalText,
      version: nextVersion,
      ...(finalDoc ? { doc: finalDoc } : {}),
      format: hasEditorDocColumns(db) ? nextFormat : 'markdown',
      ...(merged ? { merged: true } : {}),
    }
  }

  return runEditorSyncTx(db, opts?.transaction, run)
}

/**
 * Atomically delete all editor storage, block rows, refs, and block indexes for a deleted record.
 * Prevents orphaned `editor_content` rows and zombie asset retention in GC.
 */
export function deleteEditorContent(
  db: DatabaseSync,
  collection: string,
  recordId: string,
  opts?: { transaction?: boolean },
) {
  const run = () => {
    const tables = new Set(tableNames(db))
    if (tables.has('editor_content')) {
      db.prepare('DELETE FROM editor_content WHERE collection = ? AND record_id = ?').run(collection, recordId)
    }
    if (tables.has('editor_blocks')) {
      db.prepare('DELETE FROM editor_blocks WHERE collection = ? AND record_id = ?').run(collection, recordId)
    }
    if (tables.has('content_refs')) {
      db.prepare('DELETE FROM content_refs WHERE collection = ? AND record_id = ?').run(collection, recordId)
    }
    if (tables.has('block_refs')) {
      db.prepare('DELETE FROM block_refs WHERE collection = ? AND record_id = ?').run(collection, recordId)
    }
    deleteContentMentionsForSource(db, collection, recordId)
    if (tables.has('page_block_index')) {
      const cols = tableColumnNames(db, 'page_block_index')
      if (cols.includes('collection')) {
        db.prepare('DELETE FROM page_block_index WHERE collection = ? AND page_id = ?').run(collection, recordId)
      } else if (collection === '/pages') {
        db.prepare('DELETE FROM page_block_index WHERE page_id = ?').run(recordId)
      }
    }
    if (tables.has('page_block_cover')) {
      const cols = tableColumnNames(db, 'page_block_cover')
      if (cols.includes('collection')) {
        db.prepare('DELETE FROM page_block_cover WHERE collection = ? AND page_id = ?').run(collection, recordId)
      } else if (collection === '/pages') {
        db.prepare('DELETE FROM page_block_cover WHERE page_id = ?').run(recordId)
      }
    }
    deleteYjsDoc(db, collection, recordId, { transaction: false })
    const manager = getYjsRoomManagerHandle(db)
    if (manager) {
      scheduleAfterEditorCommit(() => {
        manager.evictRoom(db, collection, recordId, { skipFlush: true })
      })
    }
  }
  runEditorSyncTx(db, opts?.transaction, run)
}

/**
 * Atomic single-block patch inside `BEGIN IMMEDIATE` transaction.
 * Patches BOTH the structured `doc_json`/`editor_blocks` AST AND (for legacy markdown pages) the Markdown projection cleanly.
 */
export function patchEditorBlock(
  db: DatabaseSync,
  collection: string,
  recordId: string,
  blockId: string,
  patch: { attrs?: Record<string, unknown>; plugin?: string; data?: Record<string, unknown>; replace?: boolean },
  opts?: { expectedVersion?: number; transaction?: boolean; yjsOrigin?: string },
): WriteEditorContentResult {
  const needle = String(blockId ?? '').trim()
  if (!needle) throw new Error('editorBlock id is required')

  const run = () => {
    const current = readStoredEditorDocRecord(db, collection, recordId)
    if (opts?.expectedVersion != null && current.version !== opts.expectedVersion) {
      throw new EditorContentConflictError(opts.expectedVersion, current.version, {
        serverBody: projectRecordBody(current),
        serverDoc: current.doc,
      })
    }

    const latestYjsDoc = readLatestYjsEditorDoc(db, collection, recordId)
    if (latestYjsDoc) {
      const patched = patchBlockInDoc(latestYjsDoc, needle, patch)
      if (!patched.found) throw new Error(`unknown editorBlock: ${needle}`)
      return writeEditorContent(db, collection, recordId, '', {
        transaction: false,
        doc: patched.doc,
        skipMerge: true,
        yjsOrigin: opts?.yjsOrigin ?? 'server',
      })
    }

    let nextDoc: EditorDoc | null = null
    if (current.doc) {
      const patched = patchBlockInDoc(current.doc, needle, patch)
      if (!patched.found) throw new Error(`unknown editorBlock: ${needle}`)
      nextDoc = patched.doc
    } else if (patch.attrs !== undefined) {
      const parsed = parseMarkdownBlocks(current.body).doc
      const patched = patchBlockInDoc(parsed, needle, patch)
      if (!patched.found) throw new Error(`unknown block: ${needle}`)
      nextDoc = patched.doc
      return writeEditorContent(db, collection, recordId, '', {
        transaction: false,
        doc: nextDoc,
        skipMerge: true,
      })
    }

    if (nextDoc && !current.body) {
      return writeEditorContent(db, collection, recordId, '', {
        transaction: false,
        doc: nextDoc,
        skipMerge: true,
      })
    }

    // Update the matching fence in the Markdown projection using the block-aware scanner
    const fences = scanEditorBlockFences(current.body).filter((item) => item.id === needle)
    let nextBody = current.body
    if (fences.length > 1) throw new Error(`editorBlock id is not unique: ${needle}`)
    if (fences.length === 1 && !patch.attrs) {
      const fence = fences[0]!
      const existingData = parseEditorBlockData(fence.kind, fence.body, fence.extras)
      const mergedData = patch.replace
        ? { ...(patch.data ?? {}) }
        : { ...existingData, ...(patch.data ?? {}) }
      const plugin = patch.plugin !== undefined ? String(patch.plugin) : fence.plugin
      const formatted = formatEditorBlockFence(fence.kind, plugin, mergedData, fence.id)
      nextBody = current.body.slice(0, fence.start) + formatted + current.body.slice(fence.end)
    } else if (nextDoc) {
      nextBody = ''
    } else {
      throw new Error(`unknown editorBlock: ${needle}`)
    }

    return writeEditorContent(db, collection, recordId, nextBody, {
      transaction: false,
      doc: nextDoc,
      skipMerge: true,
    })
  }

  return runEditorSyncTx(db, opts?.transaction, run)
}

export type StructuredColumnsInput = {
  ratios?: number[]
  columns: Array<string | EditorNode[]>
}

export type StructuredTableInput = {
  rows: Array<Array<StructuredTableCellInput>>
}

export type EditorBlockMutation =
  | {
      op: 'replace_block'
      blockId: string
      markdown?: string
      node?: EditorNode
      columns?: StructuredColumnsInput
      table?: StructuredTableInput
    }
  | {
      op: 'insert_block'
      parentId?: string
      afterBlockId?: string
      markdown?: string
      node?: EditorNode
      columns?: StructuredColumnsInput
      table?: StructuredTableInput
    }
  | { op: 'delete_block'; blockId: string }
  | {
      op: 'move_block'
      blockId: string
      targetParentId?: string
      afterBlockId?: string
    }
  | {
      op: 'patch_block'
      blockId: string
      attrs?: Record<string, unknown>
      data?: Record<string, unknown>
      plugin?: string
      replace?: boolean
    }

/**
 * Atomic recursive block-level structural mutation (`replace_block`, `insert_block`, `delete_block`,
 * `move_block`, `patch_block`) at ANY depth in the document tree inside a single SQLite `BEGIN IMMEDIATE` transaction.
 * Always persists canonical `doc_json` (`format: 'doc-v1'`) so nested columns/tables/slides remain lossless.
 */
export function mutateEditorBlock(
  db: DatabaseSync,
  collection: string,
  recordId: string,
  mutation: EditorBlockMutation,
  opts?: { expectedVersion?: number; transaction?: boolean; yjsOrigin?: string; ensureYjs?: boolean },
): WriteEditorContentResult & { blockId: string; rank: number; parentId: string } {
  const run = () => {
    const current = readStoredEditorDocRecord(db, collection, recordId)
    if (opts?.expectedVersion != null && current.version !== opts.expectedVersion) {
      throw new EditorContentConflictError(opts.expectedVersion, current.version, {
        serverBody: projectRecordBody(current),
        serverDoc: current.doc,
      })
    }

    const baseDoc =
      readLatestYjsEditorDoc(db, collection, recordId) ??
      (current.doc
        ? normalizeEditorDoc(current.doc).doc
        : parseMarkdownBlocks(current.body).doc)

    const makeIncomingNodes = (
      raw: {
        markdown?: string
        node?: EditorNode
        columns?: StructuredColumnsInput
        table?: StructuredTableInput
      },
      preserveId?: string,
    ): EditorNode[] => {
      if (raw.columns && typeof raw.columns === 'object') {
        const node = buildStructuredColumnsNode(raw.columns)
        return [preserveId ? setEditorNodeBlockId(node, preserveId) : node]
      }
      if (raw.table && typeof raw.table === 'object') {
        const node = buildStructuredTableNode(raw.table)
        return [preserveId ? setEditorNodeBlockId(node, preserveId) : node]
      }
      if (raw.node && typeof raw.node === 'object' && typeof raw.node.type === 'string') {
        const id = preserveId || editorNodeBlockId(raw.node) || createEditorBlockId()
        return [setEditorNodeBlockId(raw.node, id)]
      }
      const md = String(raw.markdown ?? '')
      const parsed = parseMarkdownBlocks(md).doc.content
      if (!parsed.length) return []
      if (preserveId && parsed.length === 1) {
        return [setEditorNodeBlockId(parsed[0]!, preserveId)]
      }
      return parsed
    }

    let nextDoc: EditorDoc
    let affectedId = ''
    let affectedRank = 0
    let affectedParentId = ''

    if (mutation.op === 'delete_block') {
      const res = deleteBlockInDoc(baseDoc, mutation.blockId)
      nextDoc = res.doc
      affectedId = res.blockId
      affectedRank = res.rank
      affectedParentId = res.parentId
    } else if (mutation.op === 'replace_block') {
      const incoming = makeIncomingNodes(mutation, mutation.blockId)
      const res = replaceBlockInDoc(baseDoc, mutation.blockId, incoming)
      nextDoc = res.doc
      affectedId = res.blockId
      affectedRank = res.rank
      affectedParentId = res.parentId
    } else if (mutation.op === 'move_block') {
      const res = moveBlockInDoc(baseDoc, mutation.blockId, {
        targetParentId: mutation.targetParentId,
        afterBlockId: mutation.afterBlockId,
      })
      nextDoc = res.doc
      affectedId = res.blockId
      affectedRank = res.rank
      affectedParentId = res.parentId
    } else if (mutation.op === 'patch_block') {
      const patched = patchBlockInDoc(baseDoc, mutation.blockId, {
        attrs: mutation.attrs,
        data: mutation.data,
        plugin: mutation.plugin,
        replace: mutation.replace,
      })
      if (!patched.found) throw new Error(`unknown block: ${mutation.blockId}`)
      nextDoc = patched.doc
      const loc = findBlockLocation(nextDoc, mutation.blockId)
      affectedId = mutation.blockId
      affectedRank = loc?.index ?? 0
      affectedParentId = loc?.parentId ?? ''
    } else {
      const incoming = makeIncomingNodes(mutation)
      if (!incoming.length) throw new Error('insert_block requires non-empty markdown, node, columns, or table')
      const res = insertBlockInDoc(baseDoc, incoming, {
        parentId: mutation.parentId,
        afterBlockId: mutation.afterBlockId,
      })
      nextDoc = res.doc
      affectedId = res.blockId
      affectedRank = res.rank
      affectedParentId = res.parentId
    }

    const written = writeEditorContent(db, collection, recordId, '', {
      transaction: false,
      doc: nextDoc,
      skipMerge: true,
      yjsOrigin: opts?.yjsOrigin ?? 'agent',
      ...(opts?.ensureYjs !== undefined ? { ensureYjs: opts.ensureYjs } : {}),
    })
    return { ...written, blockId: affectedId, rank: affectedRank, parentId: affectedParentId }
  }

  return runEditorSyncTx(db, opts?.transaction, run)
}

export function copyLegacyBodies(db: DatabaseSync, collection: string) {
  const legacy = LEGACY_BODY[collection]
  if (!legacy || !tableNames(db).includes(legacy.table) || !hasEditorContent(db)) return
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

export function rebuildContentRefs(db: DatabaseSync) {
  if (!tableNames(db).includes('content_refs')) return
  db.prepare('DELETE FROM content_refs').run()
  const insert = db.prepare(
    'INSERT OR IGNORE INTO content_refs (collection, record_id, name, source) VALUES (?, ?, ?, ?)',
  )
  if (hasEditorContent(db)) {
    const selectSql = hasEditorDocColumns(db)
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
  if (tableNames(db).includes('record_banners')) {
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
  if (tableNames(db).includes('tag_record_values')) {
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
