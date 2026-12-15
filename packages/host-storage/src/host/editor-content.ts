import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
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
import { replacePageBlockRefsAsync } from './content-refs.ts'
import {
  deleteContentMentionsForSourceAsync,
  extractContentMentions,
  listContentMentionsForTargetAsync,
  replaceContentMentionsAsync,
  type ContentMentionRow,
  type ExtractedContentMention,
  type IndexedMentionKind,
} from './content-mentions.ts'
import {
  executeBatchInsert,
  executeNativeOrFallback,
  inListSql,
  placeholders,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from './sql-portable.ts'
import { reconcileEditorDocIntoYDoc, yDocToEditorDoc } from './yjs-doc-codec.ts'
import {
  getYjsRoomManagerForDriverHandle,
} from './yjs-room-registry.ts'
import {
  appendYjsUpdateAsync,
  compactYjsDocAsync,
  deleteYjsDocAsync,
  ensureYjsGenesisAsync,
  hasYjsSnapshotAsync,
  loadYjsDocStateAsync,
  markYjsProjectedAsync,
  readYjsWatermarksAsync,
} from './yjs-storage.ts'

export {
  deleteContentMentionsForSourceAsync,
  extractContentMentions,
  listContentMentionsForTargetAsync,
  replaceContentMentionsAsync,
  type ContentMentionRow,
  type ExtractedContentMention,
  type IndexedMentionKind,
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

function projectRecordBody(rec: EditorDocRecord): string {
  if (rec.body) return rec.body
  if (rec.doc && rec.doc.content.length > 0) return serializeDocFallbackMarkdown(rec.doc)
  return ''
}

export type EditorYjsSnapshotResult = {
  state: Uint8Array
  stateVector: Uint8Array
  headSeq: number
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

// ============================================================================
// Native Async Batched `SqlDriverPort` / `SqlTx` Editor Content APIs
// ============================================================================

export type EditorSqlConn = SqlDriverPort | SqlTx

export type WriteEditorContentOptions = {
  transaction?: boolean
  expectedVersion?: number
  doc?: EditorDoc | null
  baseDoc?: EditorDoc | null
  patch?: EditorDocPatch | null
  skipMerge?: boolean
  skipYjsSync?: boolean
  yjsOrigin?: string
  ensureYjs?: boolean
  /** Optional root `SqlDriverPort` for active Yjs room lookup when `driver` is already a `SqlTx`. */
  roomDriver?: SqlDriverPort | null
}

function isSqlDriverPort(conn: EditorSqlConn): conn is SqlDriverPort {
  return 'transaction' in conn && typeof (conn as SqlDriverPort).transaction === 'function'
}

async function runEditorAsyncTx<T>(
  conn: EditorSqlConn,
  useTx: boolean,
  fn: (tx: SqlTx) => Promise<T>,
): Promise<T> {
  if (useTx && isSqlDriverPort(conn)) {
    return conn.transaction(fn)
  }
  return fn(conn as SqlTx)
}

export async function listEditorBlocksAsync(
  conn: EditorSqlConn,
  collection: string,
  recordId: string,
): Promise<EditorBlockRow[]> {
  const sql =
    conn.dialect === 'postgres'
      ? `SELECT block_id, parent_id, rank, type, kind, plugin, attrs_json, content_json, text_plain, markdown
         FROM editor_blocks
         WHERE collection = $1 AND record_id = $2
         ORDER BY rank ASC, block_id ASC`
      : `SELECT block_id, parent_id, rank, type, kind, plugin, attrs_json, content_json, text_plain, markdown
         FROM editor_blocks
         WHERE collection = ? AND record_id = ?
         ORDER BY rank ASC, block_id ASC`
  const rows = await queryNativeOrFallback<{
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
  }>(conn, sql, [collection, recordId])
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

interface CombinedEditorMetaRow {
  body: string | null
  version: number | null
  format: string | null
  doc_json: string | null
  banner_html: string | null
  yjs_head_seq: number | null
  yjs_compacted_seq: number | null
  yjs_projected_seq: number | null
}

async function readCombinedEditorMetaAsync(
  conn: EditorSqlConn,
  collection: string,
  recordId: string,
): Promise<CombinedEditorMetaRow | null> {
  const sql =
    conn.dialect === 'postgres'
      ? `SELECT
           ec.body, ec.version, ec.format, ec.doc_json,
           rb.html AS banner_html,
           ys.head_seq AS yjs_head_seq,
           ys.compacted_seq AS yjs_compacted_seq,
           ys.projected_seq AS yjs_projected_seq
         FROM (SELECT $1::text AS collection, $2::text AS record_id) k
         LEFT JOIN editor_content ec ON ec.collection = k.collection AND ec.record_id = k.record_id
         LEFT JOIN record_banners rb ON rb.collection = k.collection AND rb.record_id = k.record_id
         LEFT JOIN editor_yjs_snapshots ys ON ys.collection = k.collection AND ys.record_id = k.record_id`
      : `SELECT
           ec.body, ec.version, ec.format, ec.doc_json,
           rb.html AS banner_html,
           ys.head_seq AS yjs_head_seq,
           ys.compacted_seq AS yjs_compacted_seq,
           ys.projected_seq AS yjs_projected_seq
         FROM (SELECT ? AS collection, ? AS record_id) k
         LEFT JOIN editor_content ec ON ec.collection = k.collection AND ec.record_id = k.record_id
         LEFT JOIN record_banners rb ON rb.collection = k.collection AND rb.record_id = k.record_id
         LEFT JOIN editor_yjs_snapshots ys ON ys.collection = k.collection AND ys.record_id = k.record_id`
  return queryOneNativeOrFallback<CombinedEditorMetaRow>(conn, sql, [collection, recordId])
}

async function materializeStoredRecordAsync(
  conn: EditorSqlConn,
  collection: string,
  recordId: string,
  row: { body: string | null; version: number | null; format: string | null; doc_json: string | null } | null,
): Promise<EditorDocRecord> {
  if (!row || row.version == null) {
    return { body: '', doc: null, format: 'markdown', version: 0 }
  }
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
  if (row.format === 'doc-v1') {
    const blocks = await listEditorBlocksAsync(conn, collection, recordId)
    if (blocks.length > 0) {
      const rawFromBlocks = blockRowsToDoc(blocks)
      const repaired = sanitizeTextblockChildren(rawFromBlocks)
      if (repaired !== rawFromBlocks) {
        const normalized = normalizeEditorDoc(repaired).doc
        return { body: serializeDocFallbackMarkdown(normalized), doc: normalized, format: 'doc-v1', version }
      }
      return { body, doc: rawFromBlocks, format: 'doc-v1', version }
    }
  }
  return { body, doc: null, format: 'markdown', version }
}

async function readLatestYjsEditorDocIfAheadAsync(
  conn: EditorSqlConn,
  rootDriver: SqlDriverPort | null,
  collection: string,
  recordId: string,
  knownWatermarks?: { headSeq: number; projectedSeq: number } | null,
): Promise<EditorDoc | null> {
  const manager = rootDriver ? getYjsRoomManagerForDriverHandle(rootDriver) : null
  const activeRoom =
    manager && rootDriver && manager.getRoomAsync
      ? manager.getRoomAsync(rootDriver, collection, recordId)
      : null
  if (activeRoom) {
    if (activeRoom.headSeq > activeRoom.projectedSeq) {
      return normalizeEditorDoc(yDocToEditorDoc(activeRoom.ydoc)).doc
    }
    return null
  }
  const wm =
    knownWatermarks !== undefined
      ? knownWatermarks
      : await readYjsWatermarksAsync(conn, collection, recordId)
  if (!wm || wm.headSeq <= wm.projectedSeq) return null
  const loaded = await loadYjsDocStateAsync(conn, collection, recordId, { autoGenesis: false })
  try {
    return normalizeEditorDoc(yDocToEditorDoc(loaded.ydoc)).doc
  } finally {
    loaded.ydoc.destroy()
  }
}

async function readLatestYjsEditorDocAsync(
  conn: EditorSqlConn,
  rootDriver: SqlDriverPort | null,
  collection: string,
  recordId: string,
): Promise<EditorDoc | null> {
  const manager = rootDriver ? getYjsRoomManagerForDriverHandle(rootDriver) : null
  const activeRoom =
    manager && rootDriver && manager.getRoomAsync
      ? manager.getRoomAsync(rootDriver, collection, recordId)
      : null
  if (activeRoom) {
    return normalizeEditorDoc(yDocToEditorDoc(activeRoom.ydoc)).doc
  }
  if (!(await hasYjsSnapshotAsync(conn, collection, recordId))) return null
  const loaded = await loadYjsDocStateAsync(conn, collection, recordId, { autoGenesis: false })
  try {
    return normalizeEditorDoc(yDocToEditorDoc(loaded.ydoc)).doc
  } finally {
    loaded.ydoc.destroy()
  }
}

export async function readEditorDocRecordAsync(
  driver: EditorSqlConn,
  collection: string,
  recordId: string,
): Promise<EditorDocRecord> {
  const rootDriver = isSqlDriverPort(driver) ? driver : null
  const meta = await readCombinedEditorMetaAsync(driver, collection, recordId)
  const stored = await materializeStoredRecordAsync(driver, collection, recordId, meta)
  const knownWm =
    meta && meta.yjs_head_seq != null
      ? {
          headSeq: Number(meta.yjs_head_seq) || 0,
          projectedSeq: Number(meta.yjs_projected_seq) || 0,
        }
      : null
  const aheadYjsDoc = await readLatestYjsEditorDocIfAheadAsync(
    driver,
    rootDriver,
    collection,
    recordId,
    knownWm,
  )
  if (aheadYjsDoc) {
    return {
      body: aheadYjsDoc.content.length > 0 ? serializeDocFallbackMarkdown(aheadYjsDoc) : '',
      doc: aheadYjsDoc,
      format: 'doc-v1',
      version: stored.version || 1,
    }
  }
  if (!stored.body && stored.doc && stored.doc.content.length > 0) {
    return { ...stored, body: serializeDocFallbackMarkdown(stored.doc) }
  }
  return stored
}

export async function readEditorContentRecordAsync(
  driver: EditorSqlConn,
  collection: string,
  recordId: string,
): Promise<EditorContentRecord> {
  const rec = await readEditorDocRecordAsync(driver, collection, recordId)
  return { body: rec.body, version: rec.version }
}

export async function readEditorContentAsync(
  driver: EditorSqlConn,
  collection: string,
  recordId: string,
): Promise<string> {
  return (await readEditorContentRecordAsync(driver, collection, recordId)).body
}

export async function readEditorYjsSnapshotAsync(
  driver: SqlDriverPort,
  collection: string,
  recordId: string,
  opts?: { autoGenesis?: boolean },
): Promise<EditorYjsSnapshotResult | null> {
  const autoGenesis = opts?.autoGenesis !== false
  const manager = getYjsRoomManagerForDriverHandle(driver)
  if (manager && manager.getEncodedStateAsync) {
    if (
      !autoGenesis &&
      !(manager.hasRoomAsync?.(driver, collection, recordId) ?? false) &&
      !(await hasYjsSnapshotAsync(driver, collection, recordId))
    ) {
      return null
    }
    return manager.getEncodedStateAsync(driver, collection, recordId)
  }
  if (!autoGenesis && !(await hasYjsSnapshotAsync(driver, collection, recordId))) {
    return null
  }
  const loaded = await loadYjsDocStateAsync(driver, collection, recordId, { autoGenesis })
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

export async function replaceContentRefsAsync(
  conn: EditorSqlConn,
  collection: string,
  recordId: string,
  content: Iterable<string>,
  banner: Iterable<string> = [],
  opts?: { skipDelete?: boolean },
): Promise<void> {
  const d = conn.dialect
  if (!opts?.skipDelete) {
    const delSql =
      d === 'postgres'
        ? `DELETE FROM content_refs WHERE collection = $1 AND record_id = $2 AND source IN ('content', 'banner')`
        : `DELETE FROM content_refs WHERE collection = ? AND record_id = ? AND source IN ('content', 'banner')`
    await executeNativeOrFallback(conn, delSql, [collection, recordId])
  }

  const rows: Array<readonly [string, string, string, string]> = []
  const seen = new Set<string>()
  for (const name of content) {
    if (!name) continue
    const key = `content\0${name}`
    if (seen.has(key)) continue
    seen.add(key)
    rows.push([collection, recordId, name, 'content'])
  }
  for (const name of banner) {
    if (!name) continue
    const key = `banner\0${name}`
    if (seen.has(key)) continue
    seen.add(key)
    rows.push([collection, recordId, name, 'banner'])
  }

  if (rows.length > 0) {
    await executeBatchInsert(conn, {
      table: 'content_refs',
      columns: ['collection', 'record_id', 'name', 'source'],
      rows,
      conflictColumns: ['collection', 'record_id', 'name', 'source'],
      onConflict: 'nothing',
    })
  }
}

const EDITOR_BLOCKS_COLUMNS = [
  'collection',
  'record_id',
  'block_id',
  'parent_id',
  'rank',
  'type',
  'kind',
  'plugin',
  'attrs_json',
  'content_json',
  'text_plain',
  'markdown',
  'version',
  'updated_at',
] as const

const EDITOR_BLOCKS_CONFLICT_COLUMNS = ['collection', 'record_id', 'block_id'] as const

async function syncEditorBlocksRowsAsync(
  tx: SqlTx,
  collection: string,
  recordId: string,
  doc: EditorDoc,
  now: number,
  isNewRecord: boolean,
  rawByBlockId?: Map<string, string>,
): Promise<void> {
  const nextRows = docToBlockRows(
    doc,
    rawByBlockId ? (node) => rawByBlockId.get(editorNodeBlockId(node)) ?? '' : undefined,
  )

  if (isNewRecord) {
    if (nextRows.length === 0) return
    await executeBatchInsert(tx, {
      table: 'editor_blocks',
      columns: EDITOR_BLOCKS_COLUMNS,
      rows: nextRows,
      mapRow: (row) => [
        collection,
        recordId,
        row.blockId,
        row.parentId,
        row.rank,
        row.type,
        row.kind,
        row.plugin,
        JSON.stringify(row.attrs),
        JSON.stringify(row.content),
        row.textPlain,
        row.markdown,
        1,
        now,
      ],
      conflictColumns: EDITOR_BLOCKS_CONFLICT_COLUMNS,
    })
    return
  }

  const d = tx.dialect
  const selectSql =
    d === 'postgres'
      ? 'SELECT block_id, parent_id, rank, attrs_json, content_json, markdown, version FROM editor_blocks WHERE collection = $1 AND record_id = $2'
      : 'SELECT block_id, parent_id, rank, attrs_json, content_json, markdown, version FROM editor_blocks WHERE collection = ? AND record_id = ?'
  const existingRows = await queryNativeOrFallback<{
    block_id: string
    parent_id: string
    rank: number
    attrs_json: string
    content_json: string
    markdown: string
    version: number
  }>(tx, selectSql, [collection, recordId])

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

  const nextIds = new Set(nextRows.map((row) => row.blockId))
  const deletedIds: string[] = []
  for (const row of existingRows) {
    if (!nextIds.has(row.block_id)) {
      deletedIds.push(row.block_id)
    }
  }

  if (deletedIds.length > 0) {
    const inClause = inListSql(d, deletedIds, 3, 'text')
    const delSql =
      d === 'postgres'
        ? `DELETE FROM editor_blocks WHERE collection = $1 AND record_id = $2 AND block_id ${inClause.sql}`
        : `DELETE FROM editor_blocks WHERE collection = ? AND record_id = ? AND block_id ${inClause.sql}`
    await executeNativeOrFallback(tx, delSql, [collection, recordId, ...inClause.params])
  }

  const toUpsert: Array<readonly unknown[]> = []
  for (const row of nextRows) {
    const attrsJson = JSON.stringify(row.attrs)
    const contentJson = JSON.stringify(row.content)
    const prev = prevById.get(row.blockId)
    const fullSig = `${row.parentId}\0${row.rank}\0${attrsJson}\0${contentJson}\0${row.markdown}`
    if (prev && prev.fullSig === fullSig) continue
    const sig = `${attrsJson}\0${contentJson}`
    const version = prev ? (prev.sig === sig ? prev.version : prev.version + 1) : 1
    toUpsert.push([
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
    ])
  }

  if (toUpsert.length > 0) {
    await executeBatchInsert(tx, {
      table: 'editor_blocks',
      columns: EDITOR_BLOCKS_COLUMNS,
      rows: toUpsert,
      conflictColumns: EDITOR_BLOCKS_CONFLICT_COLUMNS,
    })
  }
}

/**
 * High-throughput native async `writeEditorContent` executing inside a single `SqlDriverPort`
 * transaction using multi-row batched `INSERT ... ON CONFLICT DO UPDATE` for `editor_blocks`,
 * `content_refs`, `block_refs`, and `content_mentions` (zero `Atomics.wait`, zero SQLite regex translation).
 */
export async function writeEditorContentAsync(
  driver: EditorSqlConn,
  collection: string,
  recordId: string,
  body: string,
  opts?: WriteEditorContentOptions,
): Promise<WriteEditorContentResult> {
  const initialText = String(body ?? '')
  const rootDriver = opts?.roomDriver ?? (isSqlDriverPort(driver) ? driver : null)
  const postCommitCallbacks: Array<() => void> = []
  const rollbackCallbacks: Array<() => void> = []

  try {
    const result = await runEditorAsyncTx(driver, opts?.transaction !== false, async (tx) => {
      const meta = await readCombinedEditorMetaAsync(tx, collection, recordId)
      const current = await materializeStoredRecordAsync(tx, collection, recordId, meta)
      const isNewRecord = current.version === 0
      const bannerHtmlStr = String(meta?.banner_html ?? '')
      const knownYjsWm =
        meta && meta.yjs_head_seq != null
          ? {
              headSeq: Number(meta.yjs_head_seq) || 0,
              projectedSeq: Number(meta.yjs_projected_seq) || 0,
            }
          : null

      const explicitDoc = opts?.doc && isEditorDoc(opts.doc) ? normalizeEditorDoc(opts.doc).doc : null
      const patch = opts?.patch && isEditorDocPatch(opts.patch) ? opts.patch : null

      let finalText = initialText
      let finalDoc: EditorDoc | null = explicitDoc
      let merged = false

      if (patch) {
        const aheadYjsDoc = !opts?.skipYjsSync
          ? await readLatestYjsEditorDocIfAheadAsync(tx, rootDriver, collection, recordId, knownYjsWm)
          : null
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
        finalText = merged && initialText ? serializeDocFallbackMarkdown(finalDoc) : initialText
      } else if (opts?.expectedVersion != null && current.version !== opts.expectedVersion) {
        const base = opts.baseDoc && isEditorDoc(opts.baseDoc) ? normalizeEditorDoc(opts.baseDoc).doc : null
        const aheadYjsDoc = !opts?.skipYjsSync
          ? await readLatestYjsEditorDocIfAheadAsync(tx, rootDriver, collection, recordId, knownYjsWm)
          : null
        const remoteDoc =
          aheadYjsDoc ??
          current.doc ??
          (current.body ? parseMarkdownBlocks(current.body).doc : null)
        const localDoc =
          explicitDoc ?? (initialText ? parseMarkdownBlocks(initialText).doc : { type: 'doc' as const, content: [] })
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
      const d = tx.dialect
      if (isNewRecord) {
        const insertSql = `INSERT INTO editor_content (collection, record_id, body, updated_at, version, format, doc_json)
           VALUES (${placeholders(d, 7)})`
        await executeNativeOrFallback(tx, insertSql, [
          collection,
          recordId,
          finalText,
          now,
          1,
          nextFormat,
          nextDocJson,
        ])
      } else if (unchanged) {
        const touchSql =
          d === 'postgres'
            ? 'UPDATE editor_content SET updated_at = $1 WHERE collection = $2 AND record_id = $3'
            : 'UPDATE editor_content SET updated_at = ? WHERE collection = ? AND record_id = ?'
        await executeNativeOrFallback(tx, touchSql, [now, collection, recordId])
      } else {
        const updSql =
          d === 'postgres'
            ? `UPDATE editor_content
               SET body = $1, updated_at = $2, version = version + 1, format = $3, doc_json = $4
               WHERE collection = $5 AND record_id = $6`
            : `UPDATE editor_content
               SET body = ?, updated_at = ?, version = version + 1, format = ?, doc_json = ?
               WHERE collection = ? AND record_id = ?`
        await executeNativeOrFallback(tx, updSql, [
          finalText,
          now,
          nextFormat,
          nextDocJson,
          collection,
          recordId,
        ])
      }

      if (!unchanged) {
        await syncEditorBlocksRowsAsync(
          tx,
          collection,
          recordId,
          blocksDoc,
          now,
          isNewRecord,
          parsedFromMd?.rawBlocks,
        )
      }

      // Batched transactional extraction of content_refs, block_refs, and content_mentions
      const mdAssetNames = finalText ? assetNamesFromMarkdown(finalText) : []
      const { contentAssets, blockAssets } = extractDocAssets(blocksDoc)
      const allContentAssets = new Set<string>([...mdAssetNames, ...contentAssets])
      const bannerAssets = bannerHtmlStr ? collectAssetNames(bannerHtmlStr) : []
      await replaceContentRefsAsync(tx, collection, recordId, allContentAssets, bannerAssets, {
        skipDelete: isNewRecord,
      })
      await replacePageBlockRefsAsync(tx, collection, recordId, blockAssets, {
        skipDelete: isNewRecord,
      })
      await replaceContentMentionsAsync(
        tx,
        collection,
        recordId,
        extractContentMentions(finalText, blocksDoc),
        now,
        { skipDelete: isNewRecord },
      )

      // Unify external writes into Yjs truth source inside the same async transaction
      if (!opts?.skipYjsSync) {
        const manager = rootDriver ? getYjsRoomManagerForDriverHandle(rootDriver) : null
        const hasActiveRoom = Boolean(
          manager && rootDriver && manager.hasRoomAsync?.(rootDriver, collection, recordId),
        )
        const hasSnap = hasActiveRoom ? true : knownYjsWm !== null
        if (hasActiveRoom || hasSnap || opts?.ensureYjs === true) {
          const origin = opts?.yjsOrigin ?? 'server'
          if (
            hasActiveRoom &&
            manager &&
            rootDriver &&
            manager.reconcileActiveRoomFromExternalWriteInTxAsync
          ) {
            const reconciled = await manager.reconcileActiveRoomFromExternalWriteInTxAsync(
              rootDriver,
              tx,
              collection,
              recordId,
              blocksDoc,
              origin,
            )
            if (reconciled) {
              if (reconciled.mutatedRoom) {
                rollbackCallbacks.push(() => {
                  void manager.evictRoomAsync?.(rootDriver, collection, recordId, { skipFlush: true })
                })
              }
              if (reconciled.changed) {
                postCommitCallbacks.push(() => reconciled.notify())
              }
            }
          } else if (!hasSnap) {
            await ensureYjsGenesisAsync(tx, collection, recordId, {
              transaction: false,
              initialDoc: blocksDoc,
            })
          } else {
            const loaded = await loadYjsDocStateAsync(tx, collection, recordId, { autoGenesis: false })
            try {
              const mut = reconcileEditorDocIntoYDoc(loaded.ydoc, blocksDoc, origin)
              if (mut.changed && mut.update && mut.update.byteLength > 0) {
                const persisted = await appendYjsUpdateAsync(tx, collection, recordId, mut.update, origin, {
                  transaction: false,
                })
                await markYjsProjectedAsync(tx, collection, recordId, persisted.headSeq)
                if (
                  manager &&
                  persisted.headSeq - persisted.compactedSeq >= manager.compactionThreshold
                ) {
                  await compactYjsDocAsync(tx, collection, recordId, { minUpdates: 1, transaction: false })
                }
              } else if (loaded.headSeq > loaded.projectedSeq) {
                await markYjsProjectedAsync(tx, collection, recordId, loaded.headSeq)
              }
            } finally {
              loaded.ydoc.destroy()
            }
          }
        }
      }

      const nextVersion = isNewRecord ? 1 : unchanged ? current.version : current.version + 1
      return {
        body: finalText,
        version: nextVersion,
        ...(finalDoc ? { doc: finalDoc } : {}),
        format: nextFormat,
        ...(merged ? { merged: true } : {}),
      }
    })

    for (const cb of postCommitCallbacks) {
      try {
        cb()
      } catch {
        /* isolate post-commit notification failures */
      }
    }
    return result
  } catch (err) {
    for (const cb of rollbackCallbacks) {
      try {
        cb()
      } catch {
        /* ignore rollback hook error */
      }
    }
    throw err
  }
}

export async function deleteEditorContentAsync(
  driver: EditorSqlConn,
  collection: string,
  recordId: string,
  opts?: { transaction?: boolean },
): Promise<void> {
  const rootDriver = isSqlDriverPort(driver) ? driver : null
  await runEditorAsyncTx(driver, opts?.transaction !== false, async (tx) => {
    const d = tx.dialect
    const byColRec = (table: string) =>
      d === 'postgres'
        ? `DELETE FROM ${table} WHERE collection = $1 AND record_id = $2`
        : `DELETE FROM ${table} WHERE collection = ? AND record_id = ?`
    const byColPage = (table: string) =>
      d === 'postgres'
        ? `DELETE FROM ${table} WHERE collection = $1 AND page_id = $2`
        : `DELETE FROM ${table} WHERE collection = ? AND page_id = ?`

    await executeNativeOrFallback(tx, byColRec('editor_content'), [collection, recordId])
    await executeNativeOrFallback(tx, byColRec('editor_blocks'), [collection, recordId])
    await executeNativeOrFallback(tx, byColRec('content_refs'), [collection, recordId])
    await executeNativeOrFallback(tx, byColRec('block_refs'), [collection, recordId])
    await deleteContentMentionsForSourceAsync(tx, collection, recordId)
    await executeNativeOrFallback(tx, byColPage('page_block_index'), [collection, recordId])
    await executeNativeOrFallback(tx, byColPage('page_block_cover'), [collection, recordId])
    await deleteYjsDocAsync(tx, collection, recordId, { transaction: false })
  })
  const manager = rootDriver ? getYjsRoomManagerForDriverHandle(rootDriver) : null
  if (manager && rootDriver && manager.evictRoomAsync) {
    await manager.evictRoomAsync(rootDriver, collection, recordId, { skipFlush: true })
  }
}

export async function patchEditorBlockAsync(
  driver: EditorSqlConn,
  collection: string,
  recordId: string,
  blockId: string,
  patch: { attrs?: Record<string, unknown>; plugin?: string; data?: Record<string, unknown>; replace?: boolean },
  opts?: { expectedVersion?: number; transaction?: boolean; yjsOrigin?: string },
): Promise<WriteEditorContentResult> {
  const needle = String(blockId ?? '').trim()
  if (!needle) throw new Error('editorBlock id is required')
  const rootDriver = isSqlDriverPort(driver) ? driver : null

  return runEditorAsyncTx(driver, opts?.transaction !== false, async (tx) => {
    const meta = await readCombinedEditorMetaAsync(tx, collection, recordId)
    const current = await materializeStoredRecordAsync(tx, collection, recordId, meta)
    if (opts?.expectedVersion != null && current.version !== opts.expectedVersion) {
      throw new EditorContentConflictError(opts.expectedVersion, current.version, {
        serverBody: projectRecordBody(current),
        serverDoc: current.doc,
      })
    }

    const latestYjsDoc = await readLatestYjsEditorDocAsync(tx, rootDriver, collection, recordId)
    if (latestYjsDoc) {
      const patched = patchBlockInDoc(latestYjsDoc, needle, patch)
      if (!patched.found) throw new Error(`unknown editorBlock: ${needle}`)
      return writeEditorContentAsync(tx, collection, recordId, '', {
        transaction: false,
        doc: patched.doc,
        skipMerge: true,
        yjsOrigin: opts?.yjsOrigin ?? 'server',
        roomDriver: rootDriver,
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
      return writeEditorContentAsync(tx, collection, recordId, '', {
        transaction: false,
        doc: nextDoc,
        skipMerge: true,
        roomDriver: rootDriver,
      })
    }

    if (nextDoc && !current.body) {
      return writeEditorContentAsync(tx, collection, recordId, '', {
        transaction: false,
        doc: nextDoc,
        skipMerge: true,
        roomDriver: rootDriver,
      })
    }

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

    return writeEditorContentAsync(tx, collection, recordId, nextBody, {
      transaction: false,
      doc: nextDoc,
      skipMerge: true,
      roomDriver: rootDriver,
    })
  })
}

export async function mutateEditorBlockAsync(
  driver: EditorSqlConn,
  collection: string,
  recordId: string,
  mutation: EditorBlockMutation,
  opts?: { expectedVersion?: number; transaction?: boolean; yjsOrigin?: string; ensureYjs?: boolean },
): Promise<WriteEditorContentResult & { blockId: string; rank: number; parentId: string }> {
  const rootDriver = isSqlDriverPort(driver) ? driver : null
  return runEditorAsyncTx(driver, opts?.transaction !== false, async (tx) => {
    const meta = await readCombinedEditorMetaAsync(tx, collection, recordId)
    const current = await materializeStoredRecordAsync(tx, collection, recordId, meta)
    if (opts?.expectedVersion != null && current.version !== opts.expectedVersion) {
      throw new EditorContentConflictError(opts.expectedVersion, current.version, {
        serverBody: projectRecordBody(current),
        serverDoc: current.doc,
      })
    }

    const baseDoc =
      (await readLatestYjsEditorDocAsync(tx, rootDriver, collection, recordId)) ??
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

    const written = await writeEditorContentAsync(tx, collection, recordId, '', {
      transaction: false,
      doc: nextDoc,
      skipMerge: true,
      yjsOrigin: opts?.yjsOrigin ?? 'agent',
      roomDriver: rootDriver,
      ...(opts?.ensureYjs !== undefined ? { ensureYjs: opts.ensureYjs } : {}),
    })
    return { ...written, blockId: affectedId, rank: affectedRank, parentId: affectedParentId }
  })
}
