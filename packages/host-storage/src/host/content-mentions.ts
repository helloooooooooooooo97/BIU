import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import { editorNodeBlockId, type EditorDoc, type EditorNode } from '@biu/type-file-system/editor-doc'
import type { SqliteDbHandle } from '@biu/host-runtime/sqlite-bridge'
import { unwrapHandle as unwrapSqliteHandle } from './bridge-helpers.ts'
import {
  executeBatchInsert,
  executeNativeOrFallback,
  queryNativeOrFallback,
} from './sql-portable.ts'

type DatabaseSync = SqliteDbHandle
type SqlConn = SqlDriverPort | SqlTx

export type IndexedMentionKind = 'page' | 'block' | 'tag' | 'session'

export type ExtractedContentMention = {
  targetKind: IndexedMentionKind
  targetId: string
  occurrence: number
  blockId: string
  snippet: string
}

export type ContentMentionRow = {
  sourceCollection: string
  sourceId: string
  targetKind: IndexedMentionKind
  targetId: string
  occurrence: number
  blockId: string
  snippet: string
  updatedAt: number
}

const VALID_KINDS = new Set<string>(['page', 'block', 'tag', 'session'])
const ATTR_RE = /(\w+)=(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')/g
const TOKEN_RE = /\[@((?:\s+\w+=(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))*)\s*\]/g
const MAX_SNIPPETS_PER_TARGET = 5
const SNIPPET_RADIUS = 85

function unescapeAttr(value: string) {
  return value.replace(/\\(["'\\])/g, '$1')
}

function escapeAttr(value: string) {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function parseMentionId(raw: string): { kind: IndexedMentionKind; recordId: string } | null {
  const text = String(raw ?? '').trim()
  const slash = text.indexOf('/')
  if (slash <= 0) return null
  const kind = text.slice(0, slash)
  const recordId = text.slice(slash + 1).trim()
  if (!VALID_KINDS.has(kind) || !recordId) return null
  return { kind: kind as IndexedMentionKind, recordId }
}

function canonicalMentionToken(kind: IndexedMentionKind, recordId: string) {
  return `[@ id="${escapeAttr(`${kind}/${recordId}`)}"]`
}

function parseMentionAttrs(inner: string) {
  const out: Record<string, string> = {}
  ATTR_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = ATTR_RE.exec(inner))) {
    out[match[1]!] = unescapeAttr(match[2] ?? match[3] ?? '')
  }
  return out
}

function normalizeCanonicalMentions(text: string): string {
  return text.replace(TOKEN_RE, (raw, inner: string) => {
    const attrs = parseMentionAttrs(inner)
    const parsed = parseMentionId(attrs.id ?? '')
    return parsed ? canonicalMentionToken(parsed.kind, parsed.recordId) : raw
  })
}

function cleanLinePrefix(text: string): string {
  return text
    .replace(/^\s*(?:#{1,6}\s+|>\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Trim a normalized line around the mention span [matchStart, matchEnd) without
 * slicing inside any `[@ id="..."]` token.
 */
function buildSnippetWindow(
  line: string,
  matchStart: number,
  matchEnd: number,
  tokenSpans: ReadonlyArray<{ start: number; end: number }>,
): string {
  if (line.length <= SNIPPET_RADIUS * 2 + 24) return line
  let start = Math.max(0, matchStart - SNIPPET_RADIUS)
  let end = Math.min(line.length, matchEnd + SNIPPET_RADIUS)

  // Avoid cutting inside any mention token without mutating shared global regex state
  for (const span of tokenSpans) {
    if (start > span.start && start < span.end) start = span.start
    if (end > span.start && end < span.end) end = span.end
  }

  let out = line.slice(start, end).trim()
  if (start > 0) out = `…${out}`
  if (end < line.length) out = `${out}…`
  return out
}

function collectMentionsFromLines(
  entries: Array<{ blockId: string; text: string }>,
): ExtractedContentMention[] {
  const out: ExtractedContentMention[] = []
  const countByTarget = new Map<string, number>()

  for (const entry of entries) {
    const normalized = cleanLinePrefix(normalizeCanonicalMentions(entry.text))
    if (!normalized) continue
    // Single pass to collect all mention token spans so snippet windowing never re-scans or resets TOKEN_RE.lastIndex
    const spans: Array<{ start: number; end: number; inner: string }> = []
    TOKEN_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = TOKEN_RE.exec(normalized))) {
      spans.push({ start: match.index, end: match.index + match[0].length, inner: match[1] ?? '' })
    }
    if (!spans.length) continue
    const seenInLine = new Set<string>()
    for (const span of spans) {
      const attrs = parseMentionAttrs(span.inner)
      const parsed = parseMentionId(attrs.id ?? '')
      if (!parsed) continue
      const targetKey = `${parsed.kind}/${parsed.recordId}`
      if (seenInLine.has(targetKey)) continue
      seenInLine.add(targetKey)
      const prev = countByTarget.get(targetKey) ?? 0
      if (prev >= MAX_SNIPPETS_PER_TARGET) continue
      countByTarget.set(targetKey, prev + 1)
      out.push({
        targetKind: parsed.kind,
        targetId: parsed.recordId,
        occurrence: prev,
        blockId: entry.blockId,
        snippet: buildSnippetWindow(normalized, span.start, span.end, spans),
      })
    }
  }
  return out
}

function flattenInlineNode(node: EditorNode): string {
  if (!node || typeof node !== 'object') return ''
  if (node.type === 'codeBlock' || node.type === 'editorBlock') return ''
  if (node.type === 'mention') {
    const parsed = parseMentionId(String(node.attrs?.id ?? ''))
    return parsed ? canonicalMentionToken(parsed.kind, parsed.recordId) : ''
  }
  if (node.type === 'hardBreak') return ' '
  if (node.type === 'text') return typeof node.text === 'string' ? node.text : ''
  if (!Array.isArray(node.content)) return ''
  return node.content.map((child) => flattenInlineNode(child)).join('')
}

function collectLeafBlockTexts(node: EditorNode, fallbackBlockId: string, out: Array<{ blockId: string; text: string }>) {
  if (!node || typeof node !== 'object') return
  if (node.type === 'codeBlock' || node.type === 'editorBlock') return
  const ownId = editorNodeBlockId(node) || fallbackBlockId
  if (node.type === 'paragraph' || node.type === 'heading') {
    const text = flattenInlineNode(node)
    if (text.trim()) out.push({ blockId: ownId, text })
    return
  }
  if (
    (node.type === 'tableCell' || node.type === 'tableHeader') &&
    Array.isArray(node.content) &&
    node.content.some((child) => child?.type === 'text' || child?.type === 'mention')
  ) {
    const text = flattenInlineNode(node)
    if (text.trim()) out.push({ blockId: ownId, text })
    return
  }
  if (Array.isArray(node.content)) {
    for (const child of node.content) {
      collectLeafBlockTexts(child, ownId, out)
    }
  }
}

function extractLinesFromMarkdown(markdown: string): Array<{ blockId: string; text: string }> {
  const lines = String(markdown ?? '').split('\n')
  let fence: { char: '`' | '~' | ':'; len: number } | null = null
  const out: Array<{ blockId: string; text: string }> = []
  for (const line of lines) {
    const trimmed = line.trimStart()
    if (fence) {
      if (fence.char === ':') {
        const cm = /^(:{3,})\s*(?:<!--.*?-->\s*)?$/.exec(line)
        if (cm && cm[1]!.length >= fence.len) fence = null
      } else {
        const re = fence.char === '`' ? /^(`{3,})\s*$/ : /^(~{3,})\s*$/
        const cm = re.exec(trimmed)
        if (cm && cm[1]!.length >= fence.len) fence = null
      }
      continue
    }
    const tick = /^(`{3,}|~{3,})/.exec(trimmed)
    if (tick) {
      fence = { char: tick[1]![0] as '`' | '~', len: tick[1]!.length }
      continue
    }
    const codeFence = /^(:{3,})code\b/.exec(line)
    if (codeFence) {
      fence = { char: ':', len: codeFence[1]!.length }
      continue
    }
    if (line.includes('[@')) {
      out.push({ blockId: '', text: line })
    }
  }
  return out
}

export function extractContentMentions(
  markdown: string,
  doc?: EditorDoc | null,
): ExtractedContentMention[] {
  if (doc && doc.type === 'doc' && Array.isArray(doc.content) && doc.content.length > 0) {
    const entries: Array<{ blockId: string; text: string }> = []
    for (const top of doc.content) {
      collectLeafBlockTexts(top, editorNodeBlockId(top), entries)
    }
    const fromDoc = collectMentionsFromLines(entries)
    if (fromDoc.length > 0 || !String(markdown ?? '').includes('[@')) {
      return fromDoc
    }
  }
  return collectMentionsFromLines(extractLinesFromMarkdown(markdown))
}

const contentMentionsReady = new WeakSet<DatabaseSync>()

function hasContentMentionsTable(db: DatabaseSync): boolean {
  const raw = unwrapSqliteHandle(db)
  if (contentMentionsReady.has(raw)) return true
  try {
    const exists = Boolean(
      db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'content_mentions'`).get(),
    )
    if (exists) contentMentionsReady.add(raw)
    return exists
  } catch {
    return false
  }
}

export function replaceContentMentions(
  db: DatabaseSync,
  sourceCollection: string,
  sourceId: string,
  mentions: readonly ExtractedContentMention[],
  updatedAt = Date.now(),
) {
  if (!hasContentMentionsTable(db)) return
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

export function deleteContentMentionsForSource(
  db: DatabaseSync,
  sourceCollection: string,
  sourceId: string,
) {
  if (!hasContentMentionsTable(db)) return
  db.prepare('DELETE FROM content_mentions WHERE source_collection = ? AND source_id = ?').run(
    sourceCollection,
    sourceId,
  )
}

export function backfillContentMentions(db: DatabaseSync) {
  if (!hasContentMentionsTable(db)) return
  const hasEditor = db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'editor_content'`)
    .get()
  if (!hasEditor) return
  const cols = (db.prepare(`PRAGMA table_info(editor_content)`).all() as Array<{ name: string }>).map((c) => c.name)
  const hasDocJson = cols.includes('doc_json')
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
        replaceContentMentions(db, row.collection, row.record_id, mentions, Number(row.updated_at) || Date.now())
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

export function listContentMentionsForTarget(
  db: DatabaseSync,
  targetKind: IndexedMentionKind,
  targetId: string,
): ContentMentionRow[] {
  if (!hasContentMentionsTable(db)) return []
  const rows = db
    .prepare(
      `SELECT m.source_collection, m.source_id, m.target_kind, m.target_id, m.occurrence, m.block_id, m.snippet, m.updated_at
       FROM content_mentions m
       WHERE m.target_kind = ? AND m.target_id = ?
         AND NOT EXISTS (
           SELECT 1 FROM record_meta rm
           WHERE rm.collection = m.source_collection AND rm.record_id = m.source_id AND rm.deleted_at > 0
         )
       ORDER BY m.updated_at DESC, m.source_collection ASC, m.source_id ASC, m.occurrence ASC`,
    )
    .all(targetKind, targetId) as Array<{
    source_collection: string
    source_id: string
    target_kind: string
    target_id: string
    occurrence: number
    block_id: string
    snippet: string
    updated_at: number
  }>
  return rows.map((r) => ({
    sourceCollection: r.source_collection,
    sourceId: r.source_id,
    targetKind: r.target_kind as IndexedMentionKind,
    targetId: r.target_id,
    occurrence: Number(r.occurrence) || 0,
    blockId: String(r.block_id ?? ''),
    snippet: String(r.snippet ?? ''),
    updatedAt: Number(r.updated_at) || 0,
  }))
}

export async function replaceContentMentionsAsync(
  conn: SqlConn,
  sourceCollection: string,
  sourceId: string,
  mentions: readonly ExtractedContentMention[],
  updatedAt = Date.now(),
  opts?: { skipDelete?: boolean },
): Promise<void> {
  const d = conn.dialect
  if (!opts?.skipDelete) {
    const delSql =
      d === 'postgres'
        ? 'DELETE FROM content_mentions WHERE source_collection = $1 AND source_id = $2'
        : 'DELETE FROM content_mentions WHERE source_collection = ? AND source_id = ?'
    await executeNativeOrFallback(conn, delSql, [sourceCollection, sourceId])
  }
  if (!mentions.length) return
  await executeBatchInsert(conn, {
    table: 'content_mentions',
    columns: [
      'source_collection',
      'source_id',
      'target_kind',
      'target_id',
      'occurrence',
      'block_id',
      'snippet',
      'updated_at',
    ],
    rows: mentions,
    mapRow: (item) => [
      sourceCollection,
      sourceId,
      item.targetKind,
      item.targetId,
      item.occurrence,
      item.blockId,
      item.snippet,
      updatedAt,
    ],
    conflictColumns: ['source_collection', 'source_id', 'target_kind', 'target_id', 'occurrence'],
    updateColumns: ['block_id', 'snippet', 'updated_at'],
  })
}

export async function deleteContentMentionsForSourceAsync(
  conn: SqlConn,
  sourceCollection: string,
  sourceId: string,
): Promise<void> {
  const delSql =
    conn.dialect === 'postgres'
      ? 'DELETE FROM content_mentions WHERE source_collection = $1 AND source_id = $2'
      : 'DELETE FROM content_mentions WHERE source_collection = ? AND source_id = ?'
  await executeNativeOrFallback(conn, delSql, [sourceCollection, sourceId])
}

export async function listContentMentionsForTargetAsync(
  conn: SqlConn,
  targetKind: IndexedMentionKind,
  targetId: string,
): Promise<ContentMentionRow[]> {
  const sql =
    conn.dialect === 'postgres'
      ? `SELECT m.source_collection, m.source_id, m.target_kind, m.target_id, m.occurrence, m.block_id, m.snippet, m.updated_at
         FROM content_mentions m
         WHERE m.target_kind = $1 AND m.target_id = $2
           AND NOT EXISTS (
             SELECT 1 FROM record_meta rm
             WHERE rm.collection = m.source_collection AND rm.record_id = m.source_id AND rm.deleted_at > 0
           )
         ORDER BY m.updated_at DESC, m.source_collection ASC, m.source_id ASC, m.occurrence ASC`
      : `SELECT m.source_collection, m.source_id, m.target_kind, m.target_id, m.occurrence, m.block_id, m.snippet, m.updated_at
         FROM content_mentions m
         WHERE m.target_kind = ? AND m.target_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM record_meta rm
             WHERE rm.collection = m.source_collection AND rm.record_id = m.source_id AND rm.deleted_at > 0
           )
         ORDER BY m.updated_at DESC, m.source_collection ASC, m.source_id ASC, m.occurrence ASC`
  const rows = await queryNativeOrFallback<{
    source_collection: string
    source_id: string
    target_kind: string
    target_id: string
    occurrence: number
    block_id: string
    snippet: string
    updated_at: number
  }>(conn, sql, [targetKind, targetId])
  return rows.map((r) => ({
    sourceCollection: r.source_collection,
    sourceId: r.source_id,
    targetKind: r.target_kind as IndexedMentionKind,
    targetId: r.target_id,
    occurrence: Number(r.occurrence) || 0,
    blockId: String(r.block_id ?? ''),
    snippet: String(r.snippet ?? ''),
    updatedAt: Number(r.updated_at) || 0,
  }))
}
