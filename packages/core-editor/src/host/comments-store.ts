import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { allocateRecordId, isAssignableRecordId, recordBuiltinValues, type DbRecord } from '@biu/type-file-system'
import { CREATE_EDITOR_V2_SQL } from '@biu/host-plugin-loader/data-dir'

type DatabaseSync = import('node:sqlite').DatabaseSync

export type CommentStatus = 'open' | 'resolved'

export type CommentAnchorEndpoint = {
  blockId: string
  quote: string
  prefix: string
  suffix: string
  offset: number
}

export type CommentAnchor = {
  blockId: string
  quote: string
  startQuote?: string
  originalQuote?: string
  prefix: string
  suffix: string
  offset: number
  end?: CommentAnchorEndpoint
}

export type CommentRow = {
  id: string
  title: string
  body: string
  targetPath: string
  threadId: string
  parentId: string
  status: CommentStatus
  anchor: CommentAnchor | null
  author: string
  createdAt: number
  updatedAt: number
}

export type CommentInput = {
  id?: string
  body: string
  targetPath: string
  threadId?: string
  parentId?: string
  status?: CommentStatus
  anchor?: CommentAnchor | string | null
  author?: string
}

type SqlCommentRow = {
  id: string
  title: string
  body: string
  target_path: string
  thread_id: string
  parent_id: string
  status: string
  anchor_json: string
  author: string
  created_at: number
  updated_at: number
}

function normalizeEndpoint(raw: unknown): CommentAnchorEndpoint | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const quote = String(obj.quote ?? '')
  const blockId = String(obj.blockId ?? '').trim()
  if (!quote && !blockId) return undefined
  return {
    blockId,
    quote,
    prefix: String(obj.prefix ?? ''),
    suffix: String(obj.suffix ?? ''),
    offset: Number.isFinite(Number(obj.offset)) ? Math.max(0, Math.round(Number(obj.offset))) : 0,
  }
}

export function normalizeCommentAnchor(value: unknown): CommentAnchor | null {
  let raw = value
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    try {
      raw = JSON.parse(trimmed) as unknown
    } catch {
      return null
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const quote = String(obj.quote ?? '')
  const startQuote = typeof obj.startQuote === 'string' && obj.startQuote ? obj.startQuote : undefined
  const originalQuote = typeof obj.originalQuote === 'string' && obj.originalQuote ? obj.originalQuote : undefined
  const blockId = String(obj.blockId ?? '').trim()
  const prefix = String(obj.prefix ?? '')
  const suffix = String(obj.suffix ?? '')
  const offset = Number.isFinite(Number(obj.offset)) ? Math.max(0, Math.round(Number(obj.offset))) : 0
  const end = normalizeEndpoint(obj.end)
  if (!quote && !blockId) return null
  return {
    blockId,
    quote,
    ...(startQuote ? { startQuote } : {}),
    ...(originalQuote ? { originalQuote } : {}),
    prefix,
    suffix,
    offset,
    ...(end ? { end } : {}),
  }
}

export function normalizeCommentStatus(value: unknown): CommentStatus {
  return value === 'resolved' ? 'resolved' : 'open'
}

function summarizeBody(body: string) {
  const line = body.replace(/\s+/g, ' ').trim()
  return line.length > 60 ? `${line.slice(0, 60)}…` : line || '批注'
}

function nextCommentId(existing: Set<string>, requested?: string) {
  const trimmed = typeof requested === 'string' ? requested.trim() : ''
  if (trimmed && isAssignableRecordId(trimmed) && !existing.has(trimmed)) return trimmed
  let id = allocateRecordId()
  while (existing.has(id)) id = allocateRecordId()
  return id
}

function rowFromSql(row: SqlCommentRow): CommentRow {
  return {
    id: row.id,
    title: row.title || summarizeBody(row.body),
    body: row.body,
    targetPath: row.target_path,
    threadId: row.thread_id || row.parent_id || row.id,
    parentId: row.parent_id,
    status: normalizeCommentStatus(row.status),
    anchor: normalizeCommentAnchor(row.anchor_json),
    author: row.author || '用户',
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  }
}

export function commentToRecord(row: CommentRow): DbRecord {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    targetPath: row.targetPath,
    threadId: row.threadId,
    status: row.status,
    anchor: row.anchor ? JSON.stringify(row.anchor) : '',
    author: row.author,
    ...recordBuiltinValues(row),
  }
}

export class CommentsStore {
  private db: DatabaseSync | null = null
  private file = ''
  private rows: CommentRow[] = []

  /** Primary Route A storage: SQLite WAL transactional `editor_comments` table (auto-migrates legacy JSON). */
  openSqlite(db: DatabaseSync, legacyJsonPath?: string) {
    this.db = db
    this.file = ''
    this.rows = []
    db.exec(CREATE_EDITOR_V2_SQL)
    if (legacyJsonPath) {
      this.migrateLegacyJson(db, legacyJsonPath)
    }
    return this
  }

  async openSqliteAsync(db: DatabaseSync, legacyJsonPath?: string) {
    this.db = db
    this.file = ''
    this.rows = []
    db.exec(CREATE_EDITOR_V2_SQL)
    if (legacyJsonPath) {
      await this.migrateLegacyJsonAsync(db, legacyJsonPath)
    }
    return this
  }

  private insertLegacyRows(db: DatabaseSync, parsed: unknown) {
    if (!Array.isArray(parsed) || !parsed.length) return
    const insert = db.prepare(
      `INSERT OR IGNORE INTO editor_comments (
         id, title, body, target_path, thread_id, parent_id, status, anchor_json, author, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const item of parsed) {
        const row = this.fromRaw(item)
        if (!row) continue
        insert.run(
          row.id,
          row.title,
          row.body,
          row.targetPath,
          row.threadId,
          row.parentId,
          row.status,
          row.anchor ? JSON.stringify(row.anchor) : '',
          row.author,
          row.createdAt,
          row.updatedAt,
        )
      }
      db.exec('COMMIT')
    } catch {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
    }
  }

  private migrateLegacyJson(db: DatabaseSync, path: string) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      return
    }
    this.insertLegacyRows(db, parsed)
  }

  private async migrateLegacyJsonAsync(db: DatabaseSync, path: string) {
    let parsed: unknown
    try {
      parsed = JSON.parse(await readFile(path, 'utf8'))
    } catch {
      return
    }
    this.insertLegacyRows(db, parsed)
  }

  /** Legacy file-backed mode (kept for standalone unit tests; uses atomic tmp+rename writes). */
  open(path: string) {
    this.db = null
    this.file = path
    this.rows = []
    try {
      const raw = readFileSync(path, 'utf8')
      this.hydrateFromRawJson(raw)
    } catch {
      /* file may not exist yet */
    }
    return this
  }

  async openAsync(path: string) {
    this.db = null
    this.file = path
    this.rows = []
    try {
      const raw = await readFile(path, 'utf8')
      this.hydrateFromRawJson(raw)
    } catch {
      /* file may not exist yet */
    }
    return this
  }

  private hydrateFromRawJson(raw: string) {
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const row = this.fromRaw(item)
        if (row) this.rows.push(row)
      }
    }
  }

  list(targetPath?: string): CommentRow[] {
    if (this.db) {
      if (!targetPath) {
        const rows = this.db
          .prepare(
            `SELECT id, title, body, target_path, thread_id, parent_id, status, anchor_json, author, created_at, updated_at
             FROM editor_comments ORDER BY created_at ASC, id ASC`,
          )
          .all() as SqlCommentRow[]
        return rows.map(rowFromSql)
      }
      const norm = targetPath.trim()
      const rows = this.db
        .prepare(
          `SELECT id, title, body, target_path, thread_id, parent_id, status, anchor_json, author, created_at, updated_at
           FROM editor_comments WHERE target_path = ? ORDER BY created_at ASC, id ASC`,
        )
        .all(norm) as SqlCommentRow[]
      return rows.map(rowFromSql)
    }
    if (!targetPath) return [...this.rows]
    const norm = targetPath.trim()
    return this.rows.filter((row) => row.targetPath === norm)
  }

  get(id: string): CommentRow | null {
    if (this.db) {
      const row = this.db
        .prepare(
          `SELECT id, title, body, target_path, thread_id, parent_id, status, anchor_json, author, created_at, updated_at
           FROM editor_comments WHERE id = ?`,
        )
        .get(id) as SqlCommentRow | undefined
      return row ? rowFromSql(row) : null
    }
    return this.rows.find((row) => row.id === id) ?? null
  }

  create(input: CommentInput): CommentRow {
    const now = Date.now()
    const body = String(input.body ?? '').trim()
    const targetPath = String(input.targetPath ?? '').trim()
    const parentId = String(input.parentId ?? '').trim()
    const anchor = normalizeCommentAnchor(input.anchor)

    if (this.db) {
      const hasStmt = this.db.prepare('SELECT 1 FROM editor_comments WHERE id = ? LIMIT 1')
      const requested = typeof input.id === 'string' ? input.id.trim() : ''
      let id = requested && isAssignableRecordId(requested) && !hasStmt.get(requested) ? requested : allocateRecordId()
      while (hasStmt.get(id)) id = allocateRecordId()
      const threadId = String(input.threadId ?? '').trim() || parentId || id
      const row: CommentRow = {
        id,
        title: summarizeBody(body),
        body,
        targetPath,
        threadId,
        parentId,
        status: normalizeCommentStatus(input.status),
        anchor,
        author: String(input.author ?? '').trim() || '用户',
        createdAt: now,
        updatedAt: now,
      }
      this.db
        .prepare(
          `INSERT INTO editor_comments (
             id, title, body, target_path, thread_id, parent_id, status, anchor_json, author, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          row.id,
          row.title,
          row.body,
          row.targetPath,
          row.threadId,
          row.parentId,
          row.status,
          row.anchor ? JSON.stringify(row.anchor) : '',
          row.author,
          row.createdAt,
          row.updatedAt,
        )
      return row
    }

    const existing = new Set(this.rows.map((row) => row.id))
    const id = nextCommentId(existing, input.id)
    const threadId = String(input.threadId ?? '').trim() || parentId || id
    const row: CommentRow = {
      id,
      title: summarizeBody(body),
      body,
      targetPath,
      threadId,
      parentId,
      status: normalizeCommentStatus(input.status),
      anchor,
      author: String(input.author ?? '').trim() || '用户',
      createdAt: now,
      updatedAt: now,
    }
    this.rows.push(row)
    this.persist()
    return row
  }

  update(
    id: string,
    patch: {
      body?: string
      status?: CommentStatus
      anchor?: CommentAnchor | string | null
    },
  ): CommentRow {
    if (this.db) {
      const cur = this.get(id)
      if (!cur) throw new Error(`unknown comment: ${id}`)
      const body = patch.body !== undefined ? String(patch.body).trim() : cur.body
      const status = patch.status !== undefined ? normalizeCommentStatus(patch.status) : cur.status
      const anchor = patch.anchor !== undefined ? normalizeCommentAnchor(patch.anchor) : cur.anchor
      const next: CommentRow = {
        ...cur,
        title: summarizeBody(body),
        body,
        status,
        anchor,
        updatedAt: Date.now(),
      }
      this.db
        .prepare(
          `UPDATE editor_comments
           SET title = ?, body = ?, status = ?, anchor_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(next.title, next.body, next.status, next.anchor ? JSON.stringify(next.anchor) : '', next.updatedAt, id)
      return next
    }

    const idx = this.rows.findIndex((row) => row.id === id)
    if (idx < 0) throw new Error(`unknown comment: ${id}`)
    const cur = this.rows[idx]!
    const body = patch.body !== undefined ? String(patch.body).trim() : cur.body
    const status = patch.status !== undefined ? normalizeCommentStatus(patch.status) : cur.status
    const anchor = patch.anchor !== undefined ? normalizeCommentAnchor(patch.anchor) : cur.anchor
    const next: CommentRow = {
      ...cur,
      title: summarizeBody(body),
      body,
      status,
      anchor,
      updatedAt: Date.now(),
    }
    this.rows[idx] = next
    this.persist()
    return next
  }

  remove(id: string): boolean {
    if (this.db) {
      const target = this.get(id)
      if (!target) return false
      const isRoot = !target.parentId && target.threadId === target.id
      if (isRoot) {
        this.db.prepare('DELETE FROM editor_comments WHERE id = ? OR thread_id = ?').run(id, id)
      } else {
        this.db.prepare('DELETE FROM editor_comments WHERE id = ?').run(id)
      }
      return true
    }

    const target = this.rows.find((row) => row.id === id)
    if (!target) return false
    const isRoot = !target.parentId && target.threadId === target.id
    this.rows = this.rows.filter((row) => {
      if (row.id === id) return false
      if (isRoot && row.threadId === id) return false
      return true
    })
    this.persist()
    return true
  }

  /** Remove all comments anchored to a deleted targetPath (e.g., `/pages/p1`). */
  removeByTarget(targetPath: string): number {
    const norm = targetPath.trim()
    if (!norm) return 0
    if (this.db) {
      const info = this.db.prepare('DELETE FROM editor_comments WHERE target_path = ?').run(norm)
      return Number(info.changes) || 0
    }
    const before = this.rows.length
    this.rows = this.rows.filter((row) => row.targetPath !== norm)
    const removed = before - this.rows.length
    if (removed > 0) this.persist()
    return removed
  }

  private fromRaw(item: unknown): CommentRow | null {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const obj = item as Record<string, unknown>
    const id = String(obj.id ?? '').trim()
    if (!id) return null
    const body = String(obj.body ?? '')
    const parentId = String(obj.parentId ?? '').trim()
    const threadId = String(obj.threadId ?? '').trim() || parentId || id
    return {
      id,
      title: String(obj.title ?? '').trim() || summarizeBody(body),
      body,
      targetPath: String(obj.targetPath ?? '').trim(),
      threadId,
      parentId,
      status: normalizeCommentStatus(obj.status),
      anchor: normalizeCommentAnchor(obj.anchor),
      author: String(obj.author ?? '').trim() || '用户',
      createdAt: Number(obj.createdAt) || 0,
      updatedAt: Number(obj.updatedAt) || 0,
    }
  }

  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private dirEnsured = false

  private writeAtomicImmediate() {
    if (!this.file || this.db) return
    if (!this.dirEnsured) {
      mkdirSync(dirname(this.file), { recursive: true })
      this.dirEnsured = true
    }
    const tmp = `${this.file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(this.rows), 'utf8')
    renameSync(tmp, this.file)
  }

  async flushAsync() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (!this.file || this.db) return
    const target = this.file
    if (!this.dirEnsured) {
      await mkdir(dirname(target), { recursive: true })
      this.dirEnsured = true
    }
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, JSON.stringify(this.rows), 'utf8')
    await rename(tmp, target)
  }

  private persist() {
    if (!this.file || this.db) return
    if (process.env.VITEST) {
      this.writeAtomicImmediate()
      return
    }
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      void this.flushAsync().catch((error) => console.warn('[comments-store] async persist failed', error))
    }, 50)
    this.flushTimer.unref?.()
  }

  dispose() {
    if (!this.flushTimer) return
    clearTimeout(this.flushTimer)
    this.flushTimer = null
    try {
      this.writeAtomicImmediate()
    } catch {
      /* ignore teardown persist error */
    }
  }
}
