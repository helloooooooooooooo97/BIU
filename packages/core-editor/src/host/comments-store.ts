import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { allocateRecordId, isAssignableRecordId, recordBuiltinValues, type DbRecord } from '@biu/type-file-system'
import { openAndMigrateBiu } from '@biu/host-storage/migrate'
import { WorkspaceShardLruCache, isWorkspaceShardingEnabled, openWorkspaceBiuForBase } from '@biu/host-storage/shards'
import { CREATE_EDITOR_V2_SQL } from '@biu/host-storage/sqlite'
import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import {
  createSqlParams,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'

type DatabaseSync = import('node:sqlite').DatabaseSync
type SQLInputValue = import('node:sqlite').SQLInputValue

export const DEFAULT_COMMENTS_LIMIT = 500
export const MAX_COMMENTS_LIMIT = 2000

export type CommentStatus = 'open' | 'resolved'

export type CommentListOptions = {
  workspaceId?: string
  limit?: number
  offset?: number
}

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
  workspaceId?: string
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
  workspaceId?: string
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
  workspace_id?: string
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
  const workspaceId = String(row.workspace_id ?? '').trim()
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
    ...(workspaceId ? { workspaceId } : {}),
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
  private rootDriver: SqlDriverPort | null = null
  private db: DatabaseSync | null = null
  private ownsDb = false
  private baseSqlitePath = ''
  private file = ''
  private rows: CommentRow[] = []
  private ensuredDbs = new WeakSet<DatabaseSync>()
  private migratedWorkspaces = new Set<string>()
  private shardDbs = new WorkspaceShardLruCache<DatabaseSync>((shard) => {
    try {
      shard.close()
    } catch {
      /* ignore already-closed shard handle */
    }
  })

  openSqlDriver(driver: SqlDriverPort | null) {
    this.closeOwnedDb()
    this.db = null
    this.ownsDb = false
    this.rootDriver = driver
    this.file = ''
    this.rows = []
    return this
  }

  hasSqlDriver(): boolean {
    return Boolean(this.rootDriver)
  }

  driverFor(explicitWorkspaceId?: string): SqlDriverPort | null {
    if (!this.rootDriver) return null
    const ws = this.resolveWorkspaceId(explicitWorkspaceId)
    return typeof this.rootDriver.forWorkspace === 'function' ? this.rootDriver.forWorkspace(ws) : this.rootDriver
  }

  private closeOwnedDb(except?: DatabaseSync | null) {
    this.shardDbs.clear()
    this.migratedWorkspaces.clear()
    this.baseSqlitePath = ''
    if (!this.db || this.db === except) return
    const prev = this.db
    const owned = this.ownsDb
    this.db = null
    this.ownsDb = false
    if (owned) {
      try {
        prev.close()
      } catch {
        /* ignore already-closed handle */
      }
    }
  }

  private ensureWorkspaceColumn(db: DatabaseSync, shardWorkspaceId?: string) {
    if (this.ensuredDbs.has(db)) return
    db.exec(CREATE_EDITOR_V2_SQL)
    const cols = db.prepare('PRAGMA table_info(editor_comments)').all() as Array<{ name: string }>
    if (cols.length > 0 && !cols.some((col) => col.name === 'workspace_id')) {
      db.exec(`ALTER TABLE editor_comments ADD COLUMN workspace_id TEXT NOT NULL DEFAULT ''`)
    }
    db.exec('CREATE INDEX IF NOT EXISTS editor_comments_ws_target ON editor_comments(workspace_id, target_path, created_at)')
    if (shardWorkspaceId) {
      db.prepare(`UPDATE editor_comments SET workspace_id = ? WHERE workspace_id = ''`).run(shardWorkspaceId)
    }
    this.ensuredDbs.add(db)
  }

  private migrateRootRowsToShard(workspaceId: string, shardDb: DatabaseSync) {
    if (this.migratedWorkspaces.has(workspaceId)) return
    this.migratedWorkspaces.add(workspaceId)
    const rootDb = this.db
    if (!rootDb || rootDb === shardDb) return
    let legacyRows: SqlCommentRow[]
    try {
      legacyRows = rootDb
        .prepare(
          `SELECT id, title, body, target_path, thread_id, parent_id, status, anchor_json, author, workspace_id, created_at, updated_at
           FROM editor_comments WHERE workspace_id = ?`,
        )
        .all(workspaceId) as SqlCommentRow[]
    } catch {
      return
    }
    if (!legacyRows.length) return
    const insert = shardDb.prepare(
      `INSERT INTO editor_comments (
         id, title, body, target_path, thread_id, parent_id, status, anchor_json, author, workspace_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET workspace_id = excluded.workspace_id WHERE editor_comments.workspace_id = ''`,
    )
    shardDb.exec('BEGIN IMMEDIATE')
    try {
      for (const row of legacyRows) {
        insert.run(
          row.id,
          row.title,
          row.body,
          row.target_path,
          row.thread_id,
          row.parent_id,
          row.status,
          row.anchor_json,
          row.author,
          row.workspace_id ?? workspaceId,
          row.created_at,
          row.updated_at,
        )
      }
      shardDb.exec('COMMIT')
    } catch {
      try {
        shardDb.exec('ROLLBACK')
      } catch {
        /* ignore rollback failure */
      }
      this.migratedWorkspaces.delete(workspaceId)
      return
    }
    try {
      rootDb.prepare('DELETE FROM editor_comments WHERE workspace_id = ?').run(workspaceId)
    } catch {
      /* best-effort cleanup of migrated root rows */
    }
  }

  /** 返回当前请求（或显式指定）工作区对应的 SQLite 句柄：开启按空间拆库时自动路由到空间分片，与 `record_meta` 同库。 */
  sqliteForWorkspace(explicit?: string): DatabaseSync | null {
    const ws = this.resolveWorkspaceId(explicit)
    if (this.baseSqlitePath && this.baseSqlitePath !== ':memory:' && ws && isWorkspaceShardingEnabled()) {
      const shardDb = this.shardDbs.getOrCreate(ws, () => {
        const opened = openWorkspaceBiuForBase(this.baseSqlitePath, ws, { foreignKeys: false })
        this.ensureWorkspaceColumn(opened, ws)
        return opened
      })
      this.migrateRootRowsToShard(ws, shardDb)
      return shardDb
    }
    return this.db
  }

  closeWorkspace(workspaceId: string) {
    const ws = String(workspaceId ?? '').trim()
    if (!ws) return
    this.shardDbs.delete(ws)
    this.migratedWorkspaces.delete(ws)
  }

  private resolveWorkspaceId(explicit?: string) {
    return (explicit !== undefined ? explicit : currentRequestWorkspaceId()).trim()
  }

  private clampListPage(opts?: CommentListOptions) {
    const limit =
      opts?.limit !== undefined && Number.isFinite(opts.limit)
        ? Math.min(MAX_COMMENTS_LIMIT, Math.max(1, Math.floor(opts.limit)))
        : MAX_COMMENTS_LIMIT
    const offset =
      opts?.offset !== undefined && Number.isFinite(opts.offset) ? Math.max(0, Math.floor(opts.offset)) : 0
    return { limit, offset }
  }

  /** Primary Route A storage: SQLite WAL transactional `editor_comments` table (auto-migrates legacy JSON). */
  openSqlite(
    db: DatabaseSync,
    legacyJsonPath?: string,
    opts?: { closeOnDispose?: boolean; baseSqlitePath?: string },
  ) {
    this.closeOwnedDb(db)
    this.db = db
    this.ownsDb = opts?.closeOnDispose ?? true
    this.baseSqlitePath = opts?.baseSqlitePath ?? ''
    this.file = ''
    this.rows = []
    this.ensureWorkspaceColumn(db)
    if (legacyJsonPath) {
      this.migrateLegacyJson(db, legacyJsonPath)
    }
    return this
  }

  /** Workspace-sharded SQLite entry point matching PageStore / TagStore / NoticesStore. */
  openShardedSqlite(baseSqlitePath: string, legacyJsonPath?: string) {
    const rootDb = openAndMigrateBiu(baseSqlitePath, { foreignKeys: false })
    try {
      return this.openSqlite(rootDb, legacyJsonPath, { closeOnDispose: true, baseSqlitePath })
    } catch (error) {
      try {
        rootDb.close()
      } catch {
        /* ignore close error */
      }
      throw error
    }
  }

  async openSqliteAsync(
    db: DatabaseSync,
    legacyJsonPath?: string,
    opts?: { closeOnDispose?: boolean; baseSqlitePath?: string },
  ) {
    this.closeOwnedDb(db)
    this.db = db
    this.ownsDb = opts?.closeOnDispose ?? true
    this.baseSqlitePath = opts?.baseSqlitePath ?? ''
    this.file = ''
    this.rows = []
    this.ensureWorkspaceColumn(db)
    if (legacyJsonPath) {
      await this.migrateLegacyJsonAsync(db, legacyJsonPath)
    }
    return this
  }

  private insertLegacyRows(db: DatabaseSync, parsed: unknown) {
    if (!Array.isArray(parsed) || !parsed.length) return
    const insert = db.prepare(
      `INSERT OR IGNORE INTO editor_comments (
         id, title, body, target_path, thread_id, parent_id, status, anchor_json, author, workspace_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          row.workspaceId ?? '',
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
    this.closeOwnedDb()
    this.db = null
    this.ownsDb = false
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
    this.closeOwnedDb()
    this.db = null
    this.ownsDb = false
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

  list(targetPath?: string, opts?: CommentListOptions): CommentRow[] {
    const norm = targetPath ? targetPath.trim() : ''
    const ws = this.resolveWorkspaceId(opts?.workspaceId)
    const { limit, offset } = this.clampListPage(opts)
    const db = this.sqliteForWorkspace(opts?.workspaceId)
    if (db) {
      const clauses: string[] = []
      const params: SQLInputValue[] = []
      if (norm) {
        clauses.push('target_path = ?')
        params.push(norm)
      }
      if (ws) {
        clauses.push('workspace_id = ?')
        params.push(ws)
      }
      const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
      const rows = db
        .prepare(
          `SELECT id, title, body, target_path, thread_id, parent_id, status, anchor_json, author, workspace_id, created_at, updated_at
           FROM editor_comments ${whereSql} ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset) as SqlCommentRow[]
      return rows.map(rowFromSql)
    }
    const filtered = this.rows.filter((row) => {
      if (norm && row.targetPath !== norm) return false
      if (ws && (row.workspaceId ?? '') !== ws) return false
      return true
    })
    return filtered.slice(offset, offset + limit)
  }

  get(id: string, opts?: { workspaceId?: string }): CommentRow | null {
    const ws = this.resolveWorkspaceId(opts?.workspaceId)
    const db = this.sqliteForWorkspace(opts?.workspaceId)
    if (db) {
      const row = db
        .prepare(
          `SELECT id, title, body, target_path, thread_id, parent_id, status, anchor_json, author, workspace_id, created_at, updated_at
           FROM editor_comments WHERE id = ?`,
        )
        .get(id) as SqlCommentRow | undefined
      if (!row) return null
      const parsed = rowFromSql(row)
      if (ws && (parsed.workspaceId ?? '') !== ws) return null
      return parsed
    }
    const hit = this.rows.find((row) => row.id === id) ?? null
    if (!hit) return null
    if (ws && (hit.workspaceId ?? '') !== ws) return null
    return hit
  }

  create(input: CommentInput): CommentRow {
    const now = Date.now()
    const body = String(input.body ?? '').trim()
    const targetPath = String(input.targetPath ?? '').trim()
    const parentId = String(input.parentId ?? '').trim()
    const anchor = normalizeCommentAnchor(input.anchor)
    const workspaceId = this.resolveWorkspaceId(input.workspaceId)

    const db = this.sqliteForWorkspace(input.workspaceId)
    if (db) {
      const hasStmt = db.prepare('SELECT 1 FROM editor_comments WHERE id = ? LIMIT 1')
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
        ...(workspaceId ? { workspaceId } : {}),
        createdAt: now,
        updatedAt: now,
      }
      db
        .prepare(
          `INSERT INTO editor_comments (
             id, title, body, target_path, thread_id, parent_id, status, anchor_json, author, workspace_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          workspaceId,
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
      ...(workspaceId ? { workspaceId } : {}),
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
    opts?: { workspaceId?: string },
  ): CommentRow {
    const ws = this.resolveWorkspaceId(opts?.workspaceId)
    const db = this.sqliteForWorkspace(opts?.workspaceId)
    if (db) {
      const cur = this.get(id, opts)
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
      db
        .prepare(
          `UPDATE editor_comments
           SET title = ?, body = ?, status = ?, anchor_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(next.title, next.body, next.status, next.anchor ? JSON.stringify(next.anchor) : '', next.updatedAt, id)
      return next
    }

    const idx = this.rows.findIndex((row) => row.id === id && (!ws || (row.workspaceId ?? '') === ws))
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

  remove(id: string, opts?: { workspaceId?: string }): boolean {
    const ws = this.resolveWorkspaceId(opts?.workspaceId)
    const db = this.sqliteForWorkspace(opts?.workspaceId)
    if (db) {
      const target = this.get(id, opts)
      if (!target) return false
      const isRoot = !target.parentId && target.threadId === target.id
      if (isRoot) {
        if (ws) {
          db.prepare('DELETE FROM editor_comments WHERE (id = ? OR thread_id = ?) AND workspace_id = ?').run(id, id, ws)
        } else {
          db.prepare('DELETE FROM editor_comments WHERE id = ? OR thread_id = ?').run(id, id)
        }
      } else {
        if (ws) {
          db.prepare('DELETE FROM editor_comments WHERE id = ? AND workspace_id = ?').run(id, ws)
        } else {
          db.prepare('DELETE FROM editor_comments WHERE id = ?').run(id)
        }
      }
      return true
    }

    const target = this.get(id, opts)
    if (!target) return false
    const isRoot = !target.parentId && target.threadId === target.id
    this.rows = this.rows.filter((row) => {
      if (ws && (row.workspaceId ?? '') !== ws) return true
      if (row.id === id) return false
      if (isRoot && row.threadId === id) return false
      return true
    })
    this.persist()
    return true
  }

  /** Remove all comments anchored to a deleted targetPath (e.g., `/pages/p1`). */
  removeByTarget(targetPath: string, opts?: { workspaceId?: string }): number {
    const norm = targetPath.trim()
    if (!norm) return 0
    const ws = this.resolveWorkspaceId(opts?.workspaceId)
    const db = this.sqliteForWorkspace(opts?.workspaceId)
    if (db) {
      const info = ws
        ? db.prepare('DELETE FROM editor_comments WHERE target_path = ? AND workspace_id = ?').run(norm, ws)
        : db.prepare('DELETE FROM editor_comments WHERE target_path = ?').run(norm)
      return Number(info.changes) || 0
    }
    const before = this.rows.length
    this.rows = this.rows.filter((row) => {
      if (row.targetPath !== norm) return true
      if (ws && (row.workspaceId ?? '') !== ws) return true
      return false
    })
    const removed = before - this.rows.length
    if (removed > 0) this.persist()
    return removed
  }

  private ensuredDrivers = new WeakSet<SqlDriverPort>()
  private ensuringDrivers = new WeakMap<SqlDriverPort, Promise<void>>()

  private async ensureDriverColumnAsync(driver: SqlDriverPort): Promise<void> {
    if (driver.dialect === 'postgres' || this.ensuredDrivers.has(driver)) return
    let pending = this.ensuringDrivers.get(driver)
    if (!pending) {
      pending = (async () => {
        const cols = await driver.query<{ name: string }>('PRAGMA table_info(editor_comments)')
        if (cols.length > 0 && !cols.some((col) => col.name === 'workspace_id')) {
          await driver.execRaw(`ALTER TABLE editor_comments ADD COLUMN workspace_id TEXT NOT NULL DEFAULT ''`)
        }
        await driver.execRaw(
          'CREATE INDEX IF NOT EXISTS editor_comments_ws_target ON editor_comments(workspace_id, target_path, created_at)',
        )
        this.ensuredDrivers.add(driver)
      })().finally(() => {
        this.ensuringDrivers.delete(driver)
      })
      this.ensuringDrivers.set(driver, pending)
    }
    await pending
  }

  // ---- Native Async SqlDriverPort APIs (zero Atomics.wait) ----

  async listAsync(targetPath?: string, opts?: CommentListOptions): Promise<CommentRow[]> {
    const driver = this.driverFor(opts?.workspaceId)
    if (!driver) return this.list(targetPath, opts)
    await this.ensureDriverColumnAsync(driver)
    const norm = targetPath ? targetPath.trim() : ''
    const ws = this.resolveWorkspaceId(opts?.workspaceId)
    const { limit, offset } = this.clampListPage(opts)
    const p = createSqlParams(driver.dialect)
    const clauses: string[] = []
    if (norm) clauses.push(`target_path = ${p.add(norm)}`)
    if (ws) clauses.push(`workspace_id = ${p.add(ws)}`)
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = await queryNativeOrFallback<SqlCommentRow>(
      driver,
      `SELECT id, title, body, target_path, thread_id, parent_id, status, anchor_json, author, workspace_id, created_at, updated_at
       FROM editor_comments ${whereSql} ORDER BY created_at ASC, id ASC LIMIT ${p.add(limit)} OFFSET ${p.add(offset)}`,
      p.params,
    )
    return rows.map(rowFromSql)
  }

  async getAsync(id: string, opts?: { workspaceId?: string }): Promise<CommentRow | null> {
    const driver = this.driverFor(opts?.workspaceId)
    if (!driver) return this.get(id, opts)
    await this.ensureDriverColumnAsync(driver)
    const ws = this.resolveWorkspaceId(opts?.workspaceId)
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<SqlCommentRow>(
      driver,
      `SELECT id, title, body, target_path, thread_id, parent_id, status, anchor_json, author, workspace_id, created_at, updated_at
       FROM editor_comments WHERE id = ${p.add(id)}`,
      p.params,
    )
    if (!row) return null
    const parsed = rowFromSql(row)
    if (ws && (parsed.workspaceId ?? '') !== ws) return null
    return parsed
  }

  async createAsync(input: CommentInput): Promise<CommentRow> {
    const driver = this.driverFor(input.workspaceId)
    if (!driver) return this.create(input)
    await this.ensureDriverColumnAsync(driver)
    const now = Date.now()
    const body = String(input.body ?? '').trim()
    const targetPath = String(input.targetPath ?? '').trim()
    const parentId = String(input.parentId ?? '').trim()
    const anchor = normalizeCommentAnchor(input.anchor)
    const workspaceId = this.resolveWorkspaceId(input.workspaceId)

    const existsId = async (candidate: string) => {
      const p = createSqlParams(driver.dialect)
      const hit = await queryOneNativeOrFallback(
        driver,
        `SELECT 1 FROM editor_comments WHERE id = ${p.add(candidate)} LIMIT 1`,
        p.params,
      )
      return Boolean(hit)
    }

    const requested = typeof input.id === 'string' ? input.id.trim() : ''
    let id = requested && isAssignableRecordId(requested) && !(await existsId(requested)) ? requested : allocateRecordId()
    while (await existsId(id)) id = allocateRecordId()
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
      ...(workspaceId ? { workspaceId } : {}),
      createdAt: now,
      updatedAt: now,
    }
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO editor_comments (
         id, title, body, target_path, thread_id, parent_id, status, anchor_json, author, workspace_id, created_at, updated_at
       ) VALUES (${p.addMany([
         row.id,
         row.title,
         row.body,
         row.targetPath,
         row.threadId,
         row.parentId,
         row.status,
         row.anchor ? JSON.stringify(row.anchor) : '',
         row.author,
         workspaceId,
         row.createdAt,
         row.updatedAt,
       ])})`,
      p.params,
    )
    return row
  }

  async updateAsync(
    id: string,
    patch: {
      body?: string
      status?: CommentStatus
      anchor?: CommentAnchor | string | null
    },
    opts?: { workspaceId?: string },
  ): Promise<CommentRow> {
    const driver = this.driverFor(opts?.workspaceId)
    if (!driver) return this.update(id, patch, opts)
    const cur = await this.getAsync(id, opts)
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
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE editor_comments
       SET title = ${p.add(next.title)}, body = ${p.add(next.body)}, status = ${p.add(next.status)},
           anchor_json = ${p.add(next.anchor ? JSON.stringify(next.anchor) : '')}, updated_at = ${p.add(next.updatedAt)}
       WHERE id = ${p.add(id)}`,
      p.params,
    )
    return next
  }

  async removeAsync(id: string, opts?: { workspaceId?: string }): Promise<boolean> {
    const driver = this.driverFor(opts?.workspaceId)
    if (!driver) return this.remove(id, opts)
    const ws = this.resolveWorkspaceId(opts?.workspaceId)
    const target = await this.getAsync(id, opts)
    if (!target) return false
    const isRoot = !target.parentId && target.threadId === target.id
    const p = createSqlParams(driver.dialect)
    if (isRoot) {
      if (ws) {
        await executeNativeOrFallback(
          driver,
          `DELETE FROM editor_comments WHERE (id = ${p.add(id)} OR thread_id = ${p.add(id)}) AND workspace_id = ${p.add(ws)}`,
          p.params,
        )
      } else {
        await executeNativeOrFallback(
          driver,
          `DELETE FROM editor_comments WHERE id = ${p.add(id)} OR thread_id = ${p.add(id)}`,
          p.params,
        )
      }
    } else if (ws) {
      await executeNativeOrFallback(
        driver,
        `DELETE FROM editor_comments WHERE id = ${p.add(id)} AND workspace_id = ${p.add(ws)}`,
        p.params,
      )
    } else {
      await executeNativeOrFallback(
        driver,
        `DELETE FROM editor_comments WHERE id = ${p.add(id)}`,
        p.params,
      )
    }
    return true
  }

  async removeByTargetAsync(targetPath: string, opts?: { workspaceId?: string }): Promise<number> {
    const driver = this.driverFor(opts?.workspaceId)
    if (!driver) return this.removeByTarget(targetPath, opts)
    const norm = targetPath.trim()
    if (!norm) return 0
    const ws = this.resolveWorkspaceId(opts?.workspaceId)
    const p = createSqlParams(driver.dialect)
    const info = ws
      ? await executeNativeOrFallback(
          driver,
          `DELETE FROM editor_comments WHERE target_path = ${p.add(norm)} AND workspace_id = ${p.add(ws)}`,
          p.params,
        )
      : await executeNativeOrFallback(
          driver,
          `DELETE FROM editor_comments WHERE target_path = ${p.add(norm)}`,
          p.params,
        )
    return Number(info.changes) || 0
  }

  private fromRaw(item: unknown): CommentRow | null {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const obj = item as Record<string, unknown>
    const id = String(obj.id ?? '').trim()
    if (!id) return null
    const body = String(obj.body ?? '')
    const parentId = String(obj.parentId ?? '').trim()
    const threadId = String(obj.threadId ?? '').trim() || parentId || id
    const workspaceId = String(obj.workspaceId ?? '').trim()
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
      ...(workspaceId ? { workspaceId } : {}),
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
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
      try {
        this.writeAtomicImmediate()
      } catch {
        /* ignore teardown persist error */
      }
    }
    this.closeOwnedDb()
  }
}
