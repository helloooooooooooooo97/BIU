import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  allocateRecordId,
  recordBuiltinValues,
  type CollectionListPageQuery,
  type CollectionListPageResult,
  type DbRecord,
} from '@biu/type-file-system'
import { WorkspaceShardLruCache, isWorkspaceShardingEnabled, openWorkspaceBiuForBase } from '@biu/host-storage/shards'
import { biuSqlitePath } from '@biu/host-storage/data-dir'
import { currentTenantScope } from '@biu/host-runtime/data-paths'
import { openAndMigrateBiu } from '@biu/host-storage/migrate'

type DatabaseSync = import('node:sqlite').DatabaseSync

export const NOTICE_KINDS = ['approval', 'task', 'session', 'channel', 'system'] as const
export type NoticeKind = (typeof NOTICE_KINDS)[number]

export type NoticeRow = {
  id: string
  title: string
  body: string
  kind: NoticeKind
  read: boolean
  href: string
  sourceKey: string
  accountId?: string
  workspaceId?: string
  /** 详情正文。资产通知是附件卡片数组，不放进摘要 body。 */
  content?: unknown
  createdAt: number
  updatedAt: number
}

export type NoticeInput = {
  title: string
  body?: string
  kind: NoticeKind
  href?: string
  sourceKey: string
  accountId?: string
  workspaceId?: string
  content?: unknown
  /** 已读同来源且标题/摘要/内容未变化时不重复新建未读通知（用于周期性状态提醒，如附件 GC 候选）。 */
  dedupeRead?: boolean
}

export type NoticesStoreOpenOptions = {
  legacyJsonPath?: string
}

export const MAX_NOTICES_PER_ACCOUNT = 80
const MAX_NOTICES = MAX_NOTICES_PER_ACCOUNT
const LEGACY_IMPORT_KEY = 'migration:notices_json_imported'

const ENSURE_NOTICES_SQL = `
CREATE TABLE IF NOT EXISTS notices (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL DEFAULT '',
  workspace_id TEXT NOT NULL DEFAULT '',
  source_key TEXT NOT NULL DEFAULT '',
  read INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notices_account_created ON notices(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notices_source ON notices(source_key);
CREATE INDEX IF NOT EXISTS idx_notices_workspace ON notices(workspace_id, created_at DESC);
`

type SqlNoticeRow = {
  id: string
  account_id: string
  workspace_id: string
  source_key: string
  read: number
  created_at: number
  updated_at: number
  payload_json: string
}

function asKind(value: unknown): NoticeKind {
  return NOTICE_KINDS.includes(value as NoticeKind) ? (value as NoticeKind) : 'session'
}

function isDatabaseSync(value: unknown): value is DatabaseSync {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof (value as DatabaseSync).prepare === 'function' &&
      typeof (value as DatabaseSync).exec === 'function',
  )
}

export function noticeToRecord(row: NoticeRow): DbRecord {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    kind: row.kind,
    read: row.read,
    href: row.href,
    sourceKey: row.sourceKey,
    content: row.content ?? '',
    ...recordBuiltinValues({ createdAt: row.createdAt, updatedAt: row.updatedAt }),
  }
}

function parseRow(raw: unknown): NoticeRow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const id = String(rec.id ?? '').trim()
  const title = String(rec.title ?? '').trim()
  const sourceKey = String(rec.sourceKey ?? '').trim()
  if (!id || !title || !sourceKey) return null
  const createdAt = Number(rec.createdAt) || Date.now()
  const accountId = typeof rec.accountId === 'string' ? rec.accountId.trim() : ''
  const workspaceId = typeof rec.workspaceId === 'string' ? rec.workspaceId.trim() : ''
  return {
    id,
    title,
    body: String(rec.body ?? ''),
    kind: asKind(rec.kind),
    read: rec.read === true,
    href: String(rec.href ?? ''),
    sourceKey,
    ...(accountId ? { accountId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(rec.content !== undefined ? { content: rec.content } : {}),
    createdAt,
    updatedAt: Number(rec.updatedAt) || createdAt,
  }
}

function serializePayload(row: Pick<NoticeRow, 'title' | 'body' | 'kind' | 'href' | 'content'>): string {
  return JSON.stringify({
    title: row.title,
    body: row.body,
    kind: row.kind,
    href: row.href,
    ...(row.content !== undefined ? { content: row.content } : {}),
  })
}

function deserializeSqlRow(raw: SqlNoticeRow): NoticeRow | null {
  let payload: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(raw.payload_json) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>
    }
  } catch {
    return null
  }
  const title = String(payload.title ?? '').trim()
  const sourceKey = String(raw.source_key ?? '').trim()
  if (!raw.id || !title || !sourceKey) return null
  const accountId = String(raw.account_id ?? '').trim()
  const workspaceId = String(raw.workspace_id ?? '').trim()
  return {
    id: raw.id,
    title,
    body: String(payload.body ?? ''),
    kind: asKind(payload.kind),
    read: raw.read === 1,
    href: String(payload.href ?? ''),
    sourceKey,
    ...(accountId ? { accountId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(payload.content !== undefined ? { content: payload.content } : {}),
    createdAt: Number(raw.created_at) || 0,
    updatedAt: Number(raw.updated_at) || Number(raw.created_at) || 0,
  }
}

function hasCollabStateTable(db: DatabaseSync): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'collab_state'`).get())
}

function runSavepoint<T>(db: DatabaseSync, name: string, fn: () => T): T {
  db.exec(`SAVEPOINT ${name}`)
  try {
    const result = fn()
    db.exec(`RELEASE SAVEPOINT ${name}`)
    return result
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${name}`)
      db.exec(`RELEASE SAVEPOINT ${name}`)
    } catch {
      /* ignore rollback error */
    }
    throw error
  }
}

export class NoticesStore {
  private db: DatabaseSync | null = null
  private ownsDb = false
  private baseSqlitePath = ''
  private shardDbs = new WorkspaceShardLruCache<DatabaseSync>((db) => {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  })

  private closeDb() {
    this.shardDbs.clear()
    this.baseSqlitePath = ''
    if (this.db && this.ownsDb) {
      try {
        this.db.close()
      } catch {
        /* ignore close error */
      }
    }
    this.db = null
    this.ownsDb = false
  }

  private ensureDb(): DatabaseSync {
    if (!this.db) {
      this.open(':memory:')
    }
    return this.db!
  }

  private dbFor(workspaceId?: string): DatabaseSync {
    const base = this.ensureDb()
    const ws = String(workspaceId ?? currentTenantScope().workspaceId ?? '').trim()
    if (this.baseSqlitePath && this.baseSqlitePath !== ':memory:' && ws && isWorkspaceShardingEnabled()) {
      return this.shardDbs.getOrCreate(ws, () => {
        const shardDb = openWorkspaceBiuForBase(this.baseSqlitePath, ws, { foreignKeys: false })
        shardDb.exec(ENSURE_NOTICES_SQL)
        return shardDb
      })
    }
    return base
  }

  private importLegacyNoticesJson(baseDb: DatabaseSync, legacyJsonPath: string) {
    if (!legacyJsonPath) return
    const collabStateReady = hasCollabStateTable(baseDb)
    if (collabStateReady) {
      const marker = baseDb.prepare(`SELECT value FROM collab_state WHERE key = ?`).get(LEGACY_IMPORT_KEY) as
        | { value?: string }
        | undefined
      if (marker?.value) return
    }
    const existing = baseDb.prepare(`SELECT 1 FROM notices LIMIT 1`).get()
    if (existing) {
      if (collabStateReady) {
        baseDb.prepare(`INSERT OR REPLACE INTO collab_state (key, value) VALUES (?, ?)`).run(
          LEGACY_IMPORT_KEY,
          JSON.stringify({ importedAt: Date.now(), skipped: 'table_not_empty' }),
        )
      }
      return
    }
    if (!existsSync(legacyJsonPath)) return

    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(legacyJsonPath, 'utf8')) as unknown
    } catch (error) {
      console.warn('[notices-store] failed to parse legacy notices.json', error)
      return
    }
    if (!Array.isArray(parsed)) return

    const seen = new Set<string>()
    const rows: NoticeRow[] = []
    for (const raw of parsed) {
      const row = parseRow(raw)
      if (!row || seen.has(row.id)) continue
      seen.add(row.id)
      rows.push(row)
    }

    try {
      const rowsByDb = new Map<DatabaseSync, NoticeRow[]>()
      for (const row of rows) {
        const targetDb = this.dbFor(row.workspaceId)
        let bucket = rowsByDb.get(targetDb)
        if (!bucket) {
          bucket = []
          rowsByDb.set(targetDb, bucket)
        }
        bucket.push(row)
      }

      for (const [targetDb, bucket] of rowsByDb) {
        runSavepoint(targetDb, 'biu_notices_import', () => {
          const insert = targetDb.prepare(
            `INSERT OR IGNORE INTO notices
              (id, account_id, workspace_id, source_key, read, created_at, updated_at, payload_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          for (const row of bucket) {
            insert.run(
              row.id,
              row.accountId ?? '',
              row.workspaceId ?? '',
              row.sourceKey,
              row.read ? 1 : 0,
              row.createdAt,
              row.updatedAt,
              serializePayload(row),
            )
          }
        })
      }

      if (collabStateReady) {
        baseDb.prepare(`INSERT OR REPLACE INTO collab_state (key, value) VALUES (?, ?)`).run(
          LEGACY_IMPORT_KEY,
          JSON.stringify({ importedAt: Date.now(), count: rows.length }),
        )
      }
    } catch (error) {
      console.warn('[notices-store] legacy notices.json import transaction failed', error)
    }
  }

  open(target?: string | DatabaseSync, options?: NoticesStoreOpenOptions) {
    this.closeDb()

    if (isDatabaseSync(target)) {
      this.db = target
      this.ownsDb = false
      target.exec(ENSURE_NOTICES_SQL)
      if (options?.legacyJsonPath) {
        this.importLegacyNoticesJson(target, options.legacyJsonPath)
      }
      return this
    }

    const path = target ?? biuSqlitePath()
    const sqliteTarget = path === 'sqlite::memory:' ? ':memory:' : path
    if (sqliteTarget !== ':memory:') {
      mkdirSync(dirname(sqliteTarget), { recursive: true })
    }
    const db = openAndMigrateBiu(sqliteTarget, { foreignKeys: false })
    db.exec(ENSURE_NOTICES_SQL)
    this.db = db
    this.baseSqlitePath = sqliteTarget
    this.ownsDb = true
    const legacyPath =
      options?.legacyJsonPath !== undefined
        ? options.legacyJsonPath
        : sqliteTarget !== ':memory:'
          ? join(dirname(sqliteTarget), 'notices.json')
          : ''
    if (legacyPath) {
      this.importLegacyNoticesJson(db, legacyPath)
    }
    return this
  }

  private sqlWorkspaceClause(workspaceId: string): { clause: string; params: string[] } {
    if (workspaceId) {
      return { clause: `(workspace_id = ? OR workspace_id = '')`, params: [workspaceId] }
    }
    return { clause: `workspace_id = ''`, params: [] }
  }

  list() {
    const scope = currentTenantScope()
    const db = this.dbFor(scope.workspaceId)
    const ws = this.sqlWorkspaceClause(scope.workspaceId)
    const rows = db
      .prepare(
        `SELECT id, account_id, workspace_id, source_key, read, created_at, updated_at, payload_json
         FROM notices
         WHERE account_id = ? AND ${ws.clause}
         ORDER BY updated_at DESC, created_at DESC, rowid DESC`,
      )
      .all(scope.accountId, ...ws.params) as SqlNoticeRow[]
    const out: NoticeRow[] = []
    for (const raw of rows) {
      const row = deserializeSqlRow(raw)
      if (row) out.push(row)
    }
    return out
  }

  /** `/notices` 集合的 SQL 下推分页查询：在 SQLite 索引层完成租户隔离、已读/来源筛选、排序与分页。 */
  listPage(query: CollectionListPageQuery): CollectionListPageResult | null {
    if (query.tagId) return null
    const scope = currentTenantScope()
    const db = this.dbFor(scope.workspaceId)

    const where: string[] = ['n.account_id = ?']
    const params: import('node:sqlite').SQLInputValue[] = [scope.accountId]
    const ws = this.sqlWorkspaceClause(scope.workspaceId)
    where.push(ws.clause.replace(/workspace_id/g, 'n.workspace_id'))
    params.push(...ws.params)

    const hasMeta = Boolean(
      db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'record_meta' LIMIT 1`).get(),
    )
    if (query.trash) {
      if (!hasMeta) return { rows: [], total: 0 }
      where.push(
        `EXISTS (SELECT 1 FROM record_meta rm WHERE rm.collection = '/notices' AND rm.record_id = n.id AND rm.deleted_at IS NOT NULL)`,
      )
    } else if (hasMeta) {
      const anyDeleted = db
        .prepare(`SELECT 1 FROM record_meta WHERE collection = '/notices' AND deleted_at IS NOT NULL LIMIT 1`)
        .get()
      if (anyDeleted) {
        where.push(
          `NOT EXISTS (SELECT 1 FROM record_meta rm WHERE rm.collection = '/notices' AND rm.record_id = n.id AND rm.deleted_at IS NOT NULL)`,
        )
      }
    }

    if (query.ids?.length) {
      if (query.ids.length <= 250) {
        where.push(`n.id IN (${query.ids.map(() => '?').join(', ')})`)
        params.push(...query.ids)
      } else {
        where.push(`n.id IN (SELECT value FROM json_each(?))`)
        params.push(JSON.stringify(query.ids))
      }
    }

    const q = String(query.q ?? '').trim().toLowerCase()
    if (q) {
      const pat = `%${q.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`
      where.push(
        `(lower(n.id) LIKE ? ESCAPE '\\' OR lower(n.source_key) LIKE ? ESCAPE '\\' OR lower(n.payload_json) LIKE ? ESCAPE '\\')`,
      )
      params.push(pat, pat, pat)
    }

    if (query.filter) {
      for (const [key, rawVal] of Object.entries(query.filter)) {
        if (rawVal === undefined || rawVal === '') continue
        if (key === 'tag') continue
        if (key === '$tree' || key === '$treeRoot' || key.startsWith('$')) return null
        if (key === 'id' && typeof rawVal === 'string') {
          where.push('n.id = ?')
          params.push(rawVal)
          continue
        }
        if (key === 'sourceKey' && typeof rawVal === 'string') {
          where.push('n.source_key = ?')
          params.push(rawVal)
          continue
        }
        if (key === 'read') {
          if (rawVal === true || rawVal === 'true' || rawVal === 1 || rawVal === '1') {
            where.push('n.read = 1')
          } else if (rawVal === false || rawVal === 'false' || rawVal === 0 || rawVal === '0') {
            where.push('n.read = 0')
          } else {
            return null
          }
          continue
        }
        if (key === 'kind' && typeof rawVal === 'string') {
          where.push(`json_extract(n.payload_json, '$.kind') = ?`)
          params.push(rawVal)
          continue
        }
        if (key === 'title' && typeof rawVal === 'string') {
          where.push(`json_extract(n.payload_json, '$.title') = ?`)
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
      const field = spec.field.trim() || 'updatedAt'
      if (field === 'updatedAt') orderTerms.push(`n.updated_at ${dir}`)
      else if (field === 'createdAt') orderTerms.push(`n.created_at ${dir}`)
      else if (field === 'read') orderTerms.push(`n.read ${dir}`)
      else if (field === 'sourceKey') orderTerms.push(`n.source_key COLLATE NOCASE ${dir}`)
      else if (field === 'id') orderTerms.push(`n.id ${dir}`)
      else if (field === 'title') orderTerms.push(`COALESCE(json_extract(n.payload_json, '$.title'), '') COLLATE NOCASE ${dir}`)
      else if (field === 'kind') orderTerms.push(`COALESCE(json_extract(n.payload_json, '$.kind'), '') COLLATE NOCASE ${dir}`)
      else return null
    }
    const tieDir = specs[0]?.dir === 'desc' ? 'DESC' : 'ASC'
    orderTerms.push(`n.id ${tieDir}`)

    const whereSql = `WHERE ${where.join(' AND ')}`
    const countRow = db
      .prepare(`SELECT COUNT(*) AS total FROM notices n ${whereSql}`)
      .get(...params) as { total?: number } | undefined
    const total = Number(countRow?.total ?? 0)
    if (total === 0 || query.offset >= total) return { rows: [], total }

    const sqlRows = db
      .prepare(
        `SELECT n.id, n.account_id, n.workspace_id, n.source_key, n.read, n.created_at, n.updated_at, n.payload_json
         FROM notices n
         ${whereSql}
         ORDER BY ${orderTerms.join(', ')}
         LIMIT ? OFFSET ?`,
      )
      .all(...params, query.limit, query.offset) as SqlNoticeRow[]

    const out: DbRecord[] = []
    for (const raw of sqlRows) {
      const row = deserializeSqlRow(raw)
      if (row) out.push(noticeToRecord(row))
    }
    return { rows: out, total }
  }

  get(id: string) {
    const scope = currentTenantScope()
    const db = this.dbFor(scope.workspaceId)
    const ws = this.sqlWorkspaceClause(scope.workspaceId)
    const raw = db
      .prepare(
        `SELECT id, account_id, workspace_id, source_key, read, created_at, updated_at, payload_json
         FROM notices
         WHERE id = ? AND account_id = ? AND ${ws.clause}`,
      )
      .get(id, scope.accountId, ...ws.params) as SqlNoticeRow | undefined
    return raw ? deserializeSqlRow(raw) : null
  }

  push(input: NoticeInput) {
    const title = input.title.trim()
    const sourceKey = input.sourceKey.trim()
    if (!title || !sourceKey) return null
    const scope = currentTenantScope()
    const accountId = (input.accountId ?? scope.accountId).trim()
    const workspaceId = (input.workspaceId ?? scope.workspaceId).trim()
    const db = this.dbFor(workspaceId)
    return this.pushSql(db, { ...input, title, sourceKey, accountId, workspaceId })
  }

  private pushSql(
    db: DatabaseSync,
    input: NoticeInput & { title: string; sourceKey: string; accountId: string; workspaceId: string },
  ): NoticeRow | null {
    const { title, sourceKey, accountId, workspaceId } = input
    const ws = this.sqlWorkspaceClause(workspaceId)
    const existingUnreadRaw = db
      .prepare(
        `SELECT id, account_id, workspace_id, source_key, read, created_at, updated_at, payload_json
         FROM notices
         WHERE account_id = ? AND source_key = ? AND read = 0 AND ${ws.clause}
         ORDER BY updated_at DESC, created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(accountId, sourceKey, ...ws.params) as SqlNoticeRow | undefined

    if (existingUnreadRaw) {
      const unread = deserializeSqlRow(existingUnreadRaw)
      if (unread) {
        unread.title = title
        unread.body = input.body?.trim() || unread.body
        unread.href = input.href?.trim() || unread.href
        if (input.content !== undefined) unread.content = input.content
        const maxRow = db
          .prepare(`SELECT MAX(updated_at) AS max_ts FROM notices WHERE account_id = ? AND ${ws.clause}`)
          .get(accountId, ...ws.params) as { max_ts?: number | null } | undefined
        unread.updatedAt = Math.max(Date.now(), Number(maxRow?.max_ts ?? 0) + 1)
        db.prepare(`UPDATE notices SET updated_at = ?, payload_json = ? WHERE id = ?`).run(
          unread.updatedAt,
          serializePayload(unread),
          unread.id,
        )
        return unread
      }
    }

    const body = input.body?.trim() || ''
    if (input.dedupeRead) {
      const latestRaw = db
        .prepare(
          `SELECT id, account_id, workspace_id, source_key, read, created_at, updated_at, payload_json
           FROM notices
           WHERE account_id = ? AND source_key = ? AND ${ws.clause}
           ORDER BY updated_at DESC, created_at DESC, rowid DESC
           LIMIT 1`,
        )
        .get(accountId, sourceKey, ...ws.params) as SqlNoticeRow | undefined
      const latest = latestRaw ? deserializeSqlRow(latestRaw) : null
      if (
        latest &&
        latest.read &&
        latest.title === title &&
        latest.body === body &&
        JSON.stringify(latest.content ?? null) === JSON.stringify(input.content ?? null)
      ) {
        return null
      }
    }

    const now = Date.now()
    const checkId = db.prepare(`SELECT 1 FROM notices WHERE id = ?`)
    let id = allocateRecordId()
    while (checkId.get(id)) id = allocateRecordId()

    const row: NoticeRow = {
      id,
      title,
      body,
      kind: input.kind,
      read: false,
      href: input.href?.trim() || '',
      sourceKey,
      ...(accountId ? { accountId } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(input.content !== undefined ? { content: input.content } : {}),
      createdAt: now,
      updatedAt: now,
    }

    runSavepoint(db, 'biu_notice_push', () => {
      db.prepare(
        `INSERT INTO notices (id, account_id, workspace_id, source_key, read, created_at, updated_at, payload_json)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
      ).run(id, accountId, workspaceId, sourceKey, now, now, serializePayload(row))

      db.prepare(
        `DELETE FROM notices
         WHERE account_id = ? AND workspace_id = ?
           AND id NOT IN (
             SELECT id FROM notices
             WHERE account_id = ? AND workspace_id = ?
             ORDER BY read ASC, updated_at DESC, created_at DESC, rowid DESC
             LIMIT ?
           )`,
      ).run(accountId, workspaceId, accountId, workspaceId, MAX_NOTICES)
    })

    return row
  }

  update(id: string, patch: { read?: boolean }) {
    const db = this.dbFor()
    const row = this.get(id)
    if (!row) throw new Error('unknown notice')
    if (patch.read !== undefined) row.read = Boolean(patch.read)
    row.updatedAt = Date.now()
    db.prepare(`UPDATE notices SET read = ?, updated_at = ? WHERE id = ?`).run(
      row.read ? 1 : 0,
      row.updatedAt,
      row.id,
    )
    return row
  }

  remove(id: string) {
    const db = this.dbFor()
    const target = this.get(id)
    if (!target) throw new Error('unknown notice')
    db.prepare(`DELETE FROM notices WHERE id = ?`).run(target.id)
  }

  markSourceRead(sourceKey: string) {
    const key = sourceKey.trim()
    if (!key) return 0
    const scope = currentTenantScope()
    const db = this.dbFor(scope.workspaceId)
    const ws = this.sqlWorkspaceClause(scope.workspaceId)
    const now = Date.now()
    const res = db
      .prepare(
        `UPDATE notices SET read = 1, updated_at = ?
         WHERE source_key = ? AND account_id = ? AND read = 0 AND ${ws.clause}`,
      )
      .run(now, key, scope.accountId, ...ws.params)
    return Number(res.changes) || 0
  }

  /** 按 sourceKey + workspaceId 同步更新全部相关接收人的通知（用于审批被处理/撤回后同步状态）。 */
  updateBySource(
    sourceKey: string,
    workspaceId: string,
    updater: (prev: NoticeRow) => Partial<Pick<NoticeRow, 'title' | 'body' | 'content' | 'read'>>,
  ): Array<{ accountId: string; workspaceId: string }> {
    const key = sourceKey.trim()
    const ws = workspaceId.trim()
    if (!key) return []
    const db = this.dbFor(ws)
    const rawRows = (
      ws
        ? db
            .prepare(
              `SELECT id, account_id, workspace_id, source_key, read, created_at, updated_at, payload_json
               FROM notices
               WHERE source_key = ? AND workspace_id = ?`,
            )
            .all(key, ws)
        : db
            .prepare(
              `SELECT id, account_id, workspace_id, source_key, read, created_at, updated_at, payload_json
               FROM notices
               WHERE source_key = ?`,
            )
            .all(key)
    ) as SqlNoticeRow[]
    if (rawRows.length === 0) return []
    const touched: Array<{ accountId: string; workspaceId: string }> = []
    const now = Date.now()
    runSavepoint(db, 'biu_notice_update_source', () => {
      const updateStmt = db.prepare(
        `UPDATE notices SET read = ?, updated_at = ?, payload_json = ? WHERE id = ?`,
      )
      for (const raw of rawRows) {
        const row = deserializeSqlRow(raw)
        if (!row) continue
        const patch = updater(row)
        if (patch.title !== undefined) row.title = patch.title
        if (patch.body !== undefined) row.body = patch.body
        if (patch.content !== undefined) row.content = patch.content
        if (patch.read !== undefined) row.read = patch.read
        row.updatedAt = now
        updateStmt.run(row.read ? 1 : 0, row.updatedAt, serializePayload(row), row.id)
        touched.push({ accountId: row.accountId ?? '', workspaceId: row.workspaceId ?? '' })
      }
    })
    return touched
  }

  markAllRead() {
    const scope = currentTenantScope()
    const db = this.dbFor(scope.workspaceId)
    const ws = this.sqlWorkspaceClause(scope.workspaceId)
    const now = Date.now()
    const res = db
      .prepare(
        `UPDATE notices SET read = 1, updated_at = ?
         WHERE account_id = ? AND read = 0 AND ${ws.clause}`,
      )
      .run(now, scope.accountId, ...ws.params)
    return Number(res.changes) || 0
  }

  clear() {
    const scope = currentTenantScope()
    const db = this.dbFor(scope.workspaceId)
    const ws = this.sqlWorkspaceClause(scope.workspaceId)
    const res = db
      .prepare(`DELETE FROM notices WHERE account_id = ? AND ${ws.clause}`)
      .run(scope.accountId, ...ws.params)
    return Number(res.changes) || 0
  }

  dispose() {
    this.closeDb()
  }
}
