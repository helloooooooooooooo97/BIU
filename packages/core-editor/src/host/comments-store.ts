import { allocateRecordId, isAssignableRecordId, recordBuiltinValues, type DbRecord } from '@biu/type-file-system'
import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import {
  createSqlParams,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'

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
  private ownsDriver = false
  private ensuredDrivers = new WeakSet<SqlDriverPort>()
  private ensuringDrivers = new WeakMap<SqlDriverPort, Promise<void>>()
  private migratedWorkspaces = new Set<string>()
  private migratingWorkspaces = new Map<string, Promise<void>>()

  constructor(driver?: SqlDriverPort | null, opts?: { ownsDriver?: boolean }) {
    if (driver) {
      this.openSqlDriver(driver, opts)
    }
  }

  openSqlDriver(driver: SqlDriverPort | null, opts?: { ownsDriver?: boolean }) {
    this.closeOwnedDriver(driver)
    this.rootDriver = driver
    this.ownsDriver = Boolean(driver && opts?.ownsDriver)
    this.migratedWorkspaces.clear()
    this.migratingWorkspaces.clear()
    return this
  }

  setSqlDriver(driver: SqlDriverPort | null, opts?: { ownsDriver?: boolean }) {
    return this.openSqlDriver(driver, opts)
  }

  sqlDriverPort(): SqlDriverPort | null {
    return this.rootDriver
  }

  hasSqlDriver(): boolean {
    return Boolean(this.rootDriver)
  }

  private ensureRootDriver(): SqlDriverPort {
    if (!this.rootDriver) {
      throw new Error('CommentsStore requires an injected SqlDriverPort')
    }
    return this.rootDriver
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

  driverFor(explicitWorkspaceId?: string): SqlDriverPort {
    const root = this.ensureRootDriver()
    const ws = this.resolveWorkspaceId(explicitWorkspaceId)
    return ws && typeof root.forWorkspace === 'function' ? root.forWorkspace(ws) : root
  }

  closeWorkspace(workspaceId: string) {
    const ws = String(workspaceId ?? '').trim()
    if (!ws) return
    this.migratedWorkspaces.delete(ws)
    this.migratingWorkspaces.delete(ws)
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

  private async ensureDriverReadyAsync(driver: SqlDriverPort, workspaceId?: string): Promise<void> {
    if (driver.dialect === 'postgres') return
    if (!this.ensuredDrivers.has(driver)) {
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
          if (workspaceId) {
            await driver.execute(`UPDATE editor_comments SET workspace_id = ? WHERE workspace_id = ''`, [workspaceId])
          }
          this.ensuredDrivers.add(driver)
        })().finally(() => {
          this.ensuringDrivers.delete(driver)
        })
        this.ensuringDrivers.set(driver, pending)
      }
      await pending
    }

    const root = this.rootDriver
    if (workspaceId && root && root !== driver && !this.migratedWorkspaces.has(workspaceId)) {
      let mig = this.migratingWorkspaces.get(workspaceId)
      if (!mig) {
        mig = this.migrateRootRowsToShardAsync(root, driver, workspaceId).finally(() => {
          this.migratingWorkspaces.delete(workspaceId)
        })
        this.migratingWorkspaces.set(workspaceId, mig)
      }
      await mig
    }
  }

  /** Catch-up migrate legacy root `biu.sqlite` rows into an existing workspace shard on desktop SQLite (#2823). */
  private async migrateRootRowsToShardAsync(
    rootDriver: SqlDriverPort,
    shardDriver: SqlDriverPort,
    workspaceId: string,
  ): Promise<void> {
    if (this.migratedWorkspaces.has(workspaceId)) return
    this.migratedWorkspaces.add(workspaceId)
    let legacyRows: SqlCommentRow[]
    try {
      legacyRows = await rootDriver.query<SqlCommentRow>(
        `SELECT id, title, body, target_path, thread_id, parent_id, status, anchor_json, author, workspace_id, created_at, updated_at
         FROM editor_comments WHERE workspace_id = ?`,
        [workspaceId],
      )
    } catch {
      return
    }
    if (!legacyRows.length) return
    try {
      await shardDriver.transaction(async (tx) => {
        for (const row of legacyRows) {
          await tx.execute(
            `INSERT INTO editor_comments (
               id, title, body, target_path, thread_id, parent_id, status, anchor_json, author, workspace_id, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET workspace_id = excluded.workspace_id WHERE editor_comments.workspace_id = ''`,
            [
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
            ],
          )
        }
      })
    } catch {
      this.migratedWorkspaces.delete(workspaceId)
      return
    }
    try {
      await rootDriver.execute('DELETE FROM editor_comments WHERE workspace_id = ?', [workspaceId])
    } catch {
      /* best-effort cleanup of migrated root rows */
    }
  }

  /** Ensures workspace shard readiness before pushdown queries (`listPage`). */
  async prepareDriverAsync(explicitWorkspaceId?: string): Promise<SqlDriverPort> {
    const ws = this.resolveWorkspaceId(explicitWorkspaceId)
    const driver = this.driverFor(explicitWorkspaceId)
    await this.ensureDriverReadyAsync(driver, ws)
    return driver
  }

  async listAsync(targetPath?: string, opts?: CommentListOptions): Promise<CommentRow[]> {
    const ws = this.resolveWorkspaceId(opts?.workspaceId)
    const driver = this.driverFor(opts?.workspaceId)
    await this.ensureDriverReadyAsync(driver, ws)
    const norm = targetPath ? targetPath.trim() : ''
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
    const ws = this.resolveWorkspaceId(opts?.workspaceId)
    const driver = this.driverFor(opts?.workspaceId)
    await this.ensureDriverReadyAsync(driver, ws)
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
    const workspaceId = this.resolveWorkspaceId(input.workspaceId)
    const driver = this.driverFor(input.workspaceId)
    await this.ensureDriverReadyAsync(driver, workspaceId)
    const now = Date.now()
    const body = String(input.body ?? '').trim()
    const targetPath = String(input.targetPath ?? '').trim()
    const parentId = String(input.parentId ?? '').trim()
    const anchor = normalizeCommentAnchor(input.anchor)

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
    const ws = this.resolveWorkspaceId(opts?.workspaceId)
    const driver = this.driverFor(opts?.workspaceId)
    await this.ensureDriverReadyAsync(driver, ws)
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
    const ws = this.resolveWorkspaceId(opts?.workspaceId)
    const driver = this.driverFor(opts?.workspaceId)
    await this.ensureDriverReadyAsync(driver, ws)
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
    const norm = targetPath.trim()
    if (!norm) return 0
    const ws = this.resolveWorkspaceId(opts?.workspaceId)
    const driver = this.driverFor(opts?.workspaceId)
    await this.ensureDriverReadyAsync(driver, ws)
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

  dispose() {
    this.migratedWorkspaces.clear()
    this.migratingWorkspaces.clear()
    this.closeOwnedDriver()
  }
}
