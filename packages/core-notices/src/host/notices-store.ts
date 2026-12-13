import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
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
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { openAndMigrateBiu } from '@biu/host-storage/migrate'
import {
  caseInsensitiveOrderSql,
  createSqlParams,
  executeNativeOrFallback,
  jsonFieldTextSql,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'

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

function isStandaloneJsonPath(path: string) {
  return path.toLowerCase().endsWith('.json')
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
    ...(rec.content && typeof rec.content === 'object' ? { content: rec.content } : {}),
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

function importLegacyNoticesJson(db: DatabaseSync, legacyJsonPath: string) {
  if (!legacyJsonPath) return
  const collabStateReady = hasCollabStateTable(db)
  if (collabStateReady) {
    const marker = db.prepare(`SELECT value FROM collab_state WHERE key = ?`).get(LEGACY_IMPORT_KEY) as
      | { value?: string }
      | undefined
    if (marker?.value) return
  }
  const existing = db.prepare(`SELECT 1 FROM notices LIMIT 1`).get()
  if (existing) {
    if (collabStateReady) {
      db.prepare(
        `INSERT INTO collab_state (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      ).run(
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
    runSavepoint(db, 'biu_notices_import', () => {
      const insert = db.prepare(
        `INSERT INTO notices
          (id, account_id, workspace_id, source_key, read, created_at, updated_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      )
      for (const row of rows) {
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
      if (collabStateReady) {
        db.prepare(
          `INSERT INTO collab_state (key, value) VALUES (?, ?)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        ).run(
          LEGACY_IMPORT_KEY,
          JSON.stringify({ importedAt: Date.now(), count: rows.length }),
        )
      }
    })
  } catch (error) {
    console.warn('[notices-store] legacy notices.json import transaction failed', error)
  }
}

export class NoticesStore {
  private byAccount = new Map<string, NoticeRow[]>()
  private byId = new Map<string, NoticeRow>()
  private bySource = new Map<string, Set<NoticeRow>>()
  private db: DatabaseSync | null = null
  private sqlDriver: SqlDriverPort | null = null
  private ownsDb = false
  private file = ''
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private flushInFlight: Promise<void> | null = null
  private flushDirty = false
  private flushSeq = 0

  private resetIndexes() {
    this.byAccount.clear()
    this.byId.clear()
    this.bySource.clear()
  }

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

  attachSqlDriver(driver: SqlDriverPort | null) {
    this.sqlDriver = driver
    if (driver) {
      this.closeDb()
    }
    return this
  }

  hasSqlDriver(): boolean {
    return this.sqlDriver !== null
  }

  private driverFor(workspaceId?: string): SqlDriverPort | null {
    if (!this.sqlDriver) return null
    const ws = String(workspaceId ?? currentTenantScope().workspaceId ?? '').trim()
    if (ws && typeof this.sqlDriver.forWorkspace === 'function') {
      return this.sqlDriver.forWorkspace(ws)
    }
    return this.sqlDriver
  }

  private dbFor(workspaceId?: string): DatabaseSync | null {
    if (!this.db) return null
    const ws = String(workspaceId ?? currentTenantScope().workspaceId ?? '').trim()
    if (this.baseSqlitePath && this.baseSqlitePath !== ':memory:' && ws && isWorkspaceShardingEnabled()) {
      return this.shardDbs.getOrCreate(ws, () => {
        const shardDb = openWorkspaceBiuForBase(this.baseSqlitePath, ws, { foreignKeys: false })
        shardDb.exec(ENSURE_NOTICES_SQL)
        return shardDb
      })
    }
    return this.db
  }

  private indexRow(row: NoticeRow, prepend = false) {
    const acct = row.accountId ?? ''
    let bucket = this.byAccount.get(acct)
    if (!bucket) {
      bucket = []
      this.byAccount.set(acct, bucket)
    }
    if (prepend) bucket.unshift(row)
    else bucket.push(row)
    this.byId.set(row.id, row)
    let srcSet = this.bySource.get(row.sourceKey)
    if (!srcSet) {
      srcSet = new Set<NoticeRow>()
      this.bySource.set(row.sourceKey, srcSet)
    }
    srcSet.add(row)
  }

  private unindexMetadata(row: NoticeRow) {
    this.byId.delete(row.id)
    const srcSet = this.bySource.get(row.sourceKey)
    if (srcSet) {
      srcSet.delete(row)
      if (srcSet.size === 0) this.bySource.delete(row.sourceKey)
    }
  }

  private allRows(): NoticeRow[] {
    const out: NoticeRow[] = []
    for (const bucket of this.byAccount.values()) {
      for (const row of bucket) out.push(row)
    }
    return out
  }

  open(target?: string | DatabaseSync, options?: NoticesStoreOpenOptions) {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    this.flushDirty = false
    this.closeDb()
    this.resetIndexes()

    if (isDatabaseSync(target)) {
      this.db = target
      this.ownsDb = false
      this.file = ''
      target.exec(ENSURE_NOTICES_SQL)
      if (options?.legacyJsonPath) {
        importLegacyNoticesJson(target, options.legacyJsonPath)
      }
      return this
    }

    const path = target ?? biuSqlitePath()
    if (path === ':memory:') {
      this.file = ':memory:'
      return this
    }

    if (isStandaloneJsonPath(path)) {
      this.file = path
      mkdirSync(dirname(path), { recursive: true })
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
        if (Array.isArray(parsed)) {
          for (const raw of parsed) {
            const row = parseRow(raw)
            if (row && !this.byId.has(row.id)) this.indexRow(row, false)
          }
        }
      } catch {
        this.resetIndexes()
      }
      return this
    }

    const sqliteTarget = path === 'sqlite::memory:' ? ':memory:' : path
    if (sqliteTarget !== ':memory:') {
      mkdirSync(dirname(sqliteTarget), { recursive: true })
    }
    const db = openAndMigrateBiu(sqliteTarget, { foreignKeys: false })
    db.exec(ENSURE_NOTICES_SQL)
    this.db = db
    this.baseSqlitePath = sqliteTarget
    this.ownsDb = true
    this.file = ''
    const legacyPath =
      options?.legacyJsonPath !== undefined
        ? options.legacyJsonPath
        : sqliteTarget !== ':memory:'
          ? join(dirname(sqliteTarget), 'notices.json')
          : ''
    if (legacyPath) {
      importLegacyNoticesJson(db, legacyPath)
    }
    return this
  }

  private matchesWorkspace(row: NoticeRow, scope = currentTenantScope()) {
    const rowWs = row.workspaceId ?? ''
    if (scope.workspaceId && rowWs && rowWs !== scope.workspaceId) return false
    if (!scope.workspaceId && rowWs) return false
    return true
  }

  private matchesTenant(row: NoticeRow, scope = currentTenantScope()) {
    const rowAcct = row.accountId ?? ''
    if (rowAcct !== scope.accountId) return false
    return this.matchesWorkspace(row, scope)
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
    if (db) {
      const ws = this.sqlWorkspaceClause(scope.workspaceId)
      const rows = db
        .prepare(
          `SELECT id, account_id, workspace_id, source_key, read, created_at, updated_at, payload_json
           FROM notices
           WHERE account_id = ? AND ${ws.clause}
           ORDER BY updated_at DESC, created_at DESC, id DESC`,
        )
        .all(scope.accountId, ...ws.params) as SqlNoticeRow[]
      const out: NoticeRow[] = []
      for (const raw of rows) {
        const row = deserializeSqlRow(raw)
        if (row) out.push(row)
      }
      return out
    }
    const bucket = this.byAccount.get(scope.accountId)
    if (!bucket || bucket.length === 0) return []
    return bucket
      .filter((row) => this.matchesWorkspace(row, scope))
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
  }

  /** `/notices` 集合的 SQL 下推分页查询：在 SQLite 索引层完成租户隔离、已读/来源筛选、排序与分页。 */
  listPage(query: CollectionListPageQuery): CollectionListPageResult | null {
    if (query.tagId) return null
    const scope = currentTenantScope()
    const db = this.dbFor(scope.workspaceId)
    if (!db) return null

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
    if (db) {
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
    const row = this.byId.get(id)
    return row && this.matchesTenant(row, scope) ? row : null
  }

  push(input: NoticeInput) {
    const title = input.title.trim()
    const sourceKey = input.sourceKey.trim()
    if (!title || !sourceKey) return null
    const scope = currentTenantScope()
    const accountId = (input.accountId ?? scope.accountId).trim()
    const workspaceId = (input.workspaceId ?? scope.workspaceId).trim()

    const db = this.dbFor(workspaceId)
    if (db) {
      return this.pushSql(db, { ...input, title, sourceKey, accountId, workspaceId })
    }

    const targetScope = { accountId, workspaceId, key: `${accountId}\0${workspaceId}` }
    const acctBucket = this.byAccount.get(accountId) ?? []
    const unread = acctBucket.find(
      (row) => row.sourceKey === sourceKey && !row.read && this.matchesWorkspace(row, targetScope),
    )
    if (unread) {
      unread.title = title
      unread.body = input.body?.trim() || unread.body
      unread.href = input.href?.trim() || unread.href
      if (input.content !== undefined) unread.content = input.content
      unread.updatedAt = Date.now()
      this.flush()
      return unread
    }
    const body = input.body?.trim() || ''
    if (input.dedupeRead) {
      let latest: NoticeRow | null = null
      for (const item of acctBucket) {
        if (item.sourceKey !== sourceKey || !this.matchesWorkspace(item, targetScope)) continue
        if (!latest || item.updatedAt > latest.updatedAt) latest = item
      }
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
    let id = allocateRecordId()
    while (this.byId.has(id)) id = allocateRecordId()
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
    this.indexRow(row, true)
    const bucket = this.byAccount.get(accountId)!
    const tenantRows = bucket.filter((item) => this.matchesWorkspace(item, targetScope))
    if (tenantRows.length > MAX_NOTICES) {
      const extra = tenantRows.length - MAX_NOTICES
      const dropIds = new Set(
        tenantRows
          .filter((item) => item.read)
          .slice(-extra)
          .map((item) => item.id),
      )
      if (dropIds.size < extra) {
        for (const item of tenantRows.slice(-(extra - dropIds.size))) dropIds.add(item.id)
      }
      const kept: NoticeRow[] = []
      for (const item of bucket) {
        if (dropIds.has(item.id)) {
          this.unindexMetadata(item)
        } else {
          kept.push(item)
        }
      }
      if (kept.length > 0) this.byAccount.set(accountId, kept)
      else this.byAccount.delete(accountId)
    }
    this.flush()
    return row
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
         ORDER BY updated_at DESC, created_at DESC, id DESC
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
        unread.updatedAt = Date.now()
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
           ORDER BY updated_at DESC, created_at DESC, id DESC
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
             ORDER BY read ASC, updated_at DESC, created_at DESC, id DESC
             LIMIT ?
           )`,
      ).run(accountId, workspaceId, accountId, workspaceId, MAX_NOTICES)
    })

    return row
  }

  update(id: string, patch: { read?: boolean }) {
    const db = this.dbFor()
    if (db) {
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
    const row = this.get(id)
    if (!row) throw new Error('unknown notice')
    if (patch.read !== undefined) row.read = Boolean(patch.read)
    row.updatedAt = Date.now()
    this.flush()
    return row
  }

  remove(id: string) {
    const db = this.dbFor()
    if (db) {
      const target = this.get(id)
      if (!target) throw new Error('unknown notice')
      db.prepare(`DELETE FROM notices WHERE id = ?`).run(target.id)
      return
    }
    const scope = currentTenantScope()
    const target = this.get(id)
    if (!target) throw new Error('unknown notice')
    this.unindexMetadata(target)
    const bucket = this.byAccount.get(scope.accountId)
    if (bucket) {
      const idx = bucket.indexOf(target)
      if (idx >= 0) bucket.splice(idx, 1)
      if (bucket.length === 0) this.byAccount.delete(scope.accountId)
    }
    this.flush()
  }

  markSourceRead(sourceKey: string) {
    const key = sourceKey.trim()
    if (!key) return 0
    const scope = currentTenantScope()
    const db = this.dbFor(scope.workspaceId)
    if (db) {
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
    const candidates = this.bySource.get(key)
    if (!candidates || candidates.size === 0) return 0
    let n = 0
    const now = Date.now()
    for (const row of candidates) {
      if (row.read || !this.matchesTenant(row, scope)) continue
      row.read = true
      row.updatedAt = now
      n += 1
    }
    if (n) this.flush()
    return n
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
    if (db) {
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
    const candidates = this.bySource.get(key)
    if (!candidates || candidates.size === 0) return []
    const touched: Array<{ accountId: string; workspaceId: string }> = []
    const now = Date.now()
    for (const row of candidates) {
      if (ws && (row.workspaceId ?? '') !== ws) continue
      const patch = updater(row)
      if (patch.title !== undefined) row.title = patch.title
      if (patch.body !== undefined) row.body = patch.body
      if (patch.content !== undefined) row.content = patch.content
      if (patch.read !== undefined) row.read = patch.read
      row.updatedAt = now
      touched.push({ accountId: row.accountId ?? '', workspaceId: row.workspaceId ?? '' })
    }
    if (touched.length) this.flush()
    return touched
  }

  markAllRead() {
    const scope = currentTenantScope()
    const db = this.dbFor(scope.workspaceId)
    if (db) {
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
    const bucket = this.byAccount.get(scope.accountId)
    if (!bucket || bucket.length === 0) return 0
    let n = 0
    const now = Date.now()
    for (const row of bucket) {
      if (row.read || !this.matchesWorkspace(row, scope)) continue
      row.read = true
      row.updatedAt = now
      n += 1
    }
    if (n) this.flush()
    return n
  }

  clear() {
    const scope = currentTenantScope()
    const db = this.dbFor(scope.workspaceId)
    if (db) {
      const ws = this.sqlWorkspaceClause(scope.workspaceId)
      const res = db
        .prepare(`DELETE FROM notices WHERE account_id = ? AND ${ws.clause}`)
        .run(scope.accountId, ...ws.params)
      return Number(res.changes) || 0
    }
    const bucket = this.byAccount.get(scope.accountId)
    if (!bucket || bucket.length === 0) return 0
    let removed = 0
    const kept: NoticeRow[] = []
    for (const row of bucket) {
      if (this.matchesWorkspace(row, scope)) {
        this.unindexMetadata(row)
        removed += 1
      } else {
        kept.push(row)
      }
    }
    if (!removed) return 0
    if (kept.length > 0) this.byAccount.set(scope.accountId, kept)
    else this.byAccount.delete(scope.accountId)
    this.flush()
    return removed
  }

  async listAsync(): Promise<NoticeRow[]> {
    const scope = currentTenantScope()
    const driver = this.driverFor(scope.workspaceId)
    if (!driver) return this.list()
    const p = createSqlParams(driver.dialect)
    const acctPh = p.add(scope.accountId)
    const wsClause = scope.workspaceId
      ? `(workspace_id = ${p.add(scope.workspaceId)} OR workspace_id = '')`
      : `workspace_id = ''`
    const rows = await queryNativeOrFallback<SqlNoticeRow>(
      driver,
      `SELECT id, account_id, workspace_id, source_key, read, created_at, updated_at, payload_json
       FROM notices
       WHERE account_id = ${acctPh} AND ${wsClause}
       ORDER BY updated_at DESC, created_at DESC, id DESC`,
      p.params,
    )
    const out: NoticeRow[] = []
    for (const raw of rows) {
      const row = deserializeSqlRow(raw)
      if (row) out.push(row)
    }
    return out
  }

  async listPageAsync(query: CollectionListPageQuery): Promise<CollectionListPageResult | null> {
    if (query.tagId) return null
    const scope = currentTenantScope()
    const driver = this.driverFor(scope.workspaceId)
    if (!driver) return this.listPage(query)

    const dialect = driver.dialect
    const p = createSqlParams(dialect)
    const where: string[] = [`n.account_id = ${p.add(scope.accountId)}`]
    if (scope.workspaceId) {
      where.push(`(n.workspace_id = ${p.add(scope.workspaceId)} OR n.workspace_id = '')`)
    } else {
      where.push(`n.workspace_id = ''`)
    }

    let hasMeta = true
    let anyDeleted = false
    try {
      const deletedRow = await queryOneNativeOrFallback<{ ok?: number }>(
        driver,
        `SELECT 1 AS ok FROM record_meta WHERE collection = '/notices' AND deleted_at IS NOT NULL LIMIT 1`,
      )
      anyDeleted = Boolean(deletedRow)
    } catch {
      hasMeta = false
    }

    if (query.trash) {
      if (!hasMeta) return { rows: [], total: 0 }
      where.push(
        `EXISTS (SELECT 1 FROM record_meta rm WHERE rm.collection = '/notices' AND rm.record_id = n.id AND rm.deleted_at IS NOT NULL)`,
      )
    } else if (hasMeta && anyDeleted) {
      where.push(
        `NOT EXISTS (SELECT 1 FROM record_meta rm WHERE rm.collection = '/notices' AND rm.record_id = n.id AND rm.deleted_at IS NOT NULL)`,
      )
    }

    if (query.ids?.length) {
      where.push(`n.id ${p.inList(query.ids, 'text')}`)
    }

    const q = String(query.q ?? '').trim().toLowerCase()
    if (q) {
      const pat = `%${q.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`
      const p1 = p.add(pat)
      const p2 = p.add(pat)
      const p3 = p.add(pat)
      where.push(
        `(lower(n.id) LIKE ${p1} ESCAPE '\\' OR lower(n.source_key) LIKE ${p2} ESCAPE '\\' OR lower(n.payload_json) LIKE ${p3} ESCAPE '\\')`,
      )
    }

    if (query.filter) {
      for (const [key, rawVal] of Object.entries(query.filter)) {
        if (rawVal === undefined || rawVal === '') continue
        if (key === 'tag') continue
        if (key === '$tree' || key === '$treeRoot' || key.startsWith('$')) return null
        if (key === 'id' && typeof rawVal === 'string') {
          where.push(`n.id = ${p.add(rawVal)}`)
          continue
        }
        if (key === 'sourceKey' && typeof rawVal === 'string') {
          where.push(`n.source_key = ${p.add(rawVal)}`)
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
          where.push(`${jsonFieldTextSql(dialect, 'n.payload_json', 'kind')} = ${p.add(rawVal)}`)
          continue
        }
        if (key === 'title' && typeof rawVal === 'string') {
          where.push(`${jsonFieldTextSql(dialect, 'n.payload_json', 'title')} = ${p.add(rawVal)}`)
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
      else if (field === 'sourceKey') orderTerms.push(caseInsensitiveOrderSql(dialect, 'n.source_key', dir))
      else if (field === 'id') orderTerms.push(`n.id ${dir}`)
      else if (field === 'title') {
        orderTerms.push(
          caseInsensitiveOrderSql(dialect, `COALESCE(${jsonFieldTextSql(dialect, 'n.payload_json', 'title')}, '')`, dir),
        )
      } else if (field === 'kind') {
        orderTerms.push(
          caseInsensitiveOrderSql(dialect, `COALESCE(${jsonFieldTextSql(dialect, 'n.payload_json', 'kind')}, '')`, dir),
        )
      } else return null
    }
    const tieDir = specs[0]?.dir === 'desc' ? 'DESC' : 'ASC'
    orderTerms.push(`n.id ${tieDir}`)

    const whereSql = `WHERE ${where.join(' AND ')}`
    const countRow = await queryOneNativeOrFallback<{ total?: number }>(
      driver,
      `SELECT COUNT(*) AS total FROM notices n ${whereSql}`,
      p.params,
    )
    const total = Number(countRow?.total ?? 0)
    if (total === 0 || query.offset >= total) return { rows: [], total }

    const limPh = p.add(query.limit)
    const offPh = p.add(query.offset)
    const sqlRows = await queryNativeOrFallback<SqlNoticeRow>(
      driver,
      `SELECT n.id, n.account_id, n.workspace_id, n.source_key, n.read, n.created_at, n.updated_at, n.payload_json
       FROM notices n
       ${whereSql}
       ORDER BY ${orderTerms.join(', ')}
       LIMIT ${limPh} OFFSET ${offPh}`,
      p.params,
    )

    const out: DbRecord[] = []
    for (const raw of sqlRows) {
      const row = deserializeSqlRow(raw)
      if (row) out.push(noticeToRecord(row))
    }
    return { rows: out, total }
  }

  async getAsync(id: string): Promise<NoticeRow | null> {
    const scope = currentTenantScope()
    const driver = this.driverFor(scope.workspaceId)
    if (!driver) return this.get(id)
    const p = createSqlParams(driver.dialect)
    const idPh = p.add(id)
    const acctPh = p.add(scope.accountId)
    const wsClause = scope.workspaceId
      ? `(workspace_id = ${p.add(scope.workspaceId)} OR workspace_id = '')`
      : `workspace_id = ''`
    const raw = await queryOneNativeOrFallback<SqlNoticeRow>(
      driver,
      `SELECT id, account_id, workspace_id, source_key, read, created_at, updated_at, payload_json
       FROM notices
       WHERE id = ${idPh} AND account_id = ${acctPh} AND ${wsClause}`,
      p.params,
    )
    return raw ? deserializeSqlRow(raw) : null
  }

  async pushAsync(input: NoticeInput): Promise<NoticeRow | null> {
    const title = input.title.trim()
    const sourceKey = input.sourceKey.trim()
    if (!title || !sourceKey) return null
    const scope = currentTenantScope()
    const accountId = (input.accountId ?? scope.accountId).trim()
    const workspaceId = (input.workspaceId ?? scope.workspaceId).trim()
    const driver = this.driverFor(workspaceId)
    if (!driver) return this.push(input)

    const dialect = driver.dialect
    const pUnread = createSqlParams(dialect)
    const uAcctPh = pUnread.add(accountId)
    const uSrcPh = pUnread.add(sourceKey)
    const uWsClause = workspaceId
      ? `(workspace_id = ${pUnread.add(workspaceId)} OR workspace_id = '')`
      : `workspace_id = ''`

    const existingUnreadRaw = await queryOneNativeOrFallback<SqlNoticeRow>(
      driver,
      `SELECT id, account_id, workspace_id, source_key, read, created_at, updated_at, payload_json
       FROM notices
       WHERE account_id = ${uAcctPh} AND source_key = ${uSrcPh} AND read = 0 AND ${uWsClause}
       ORDER BY updated_at DESC, created_at DESC, id DESC
       LIMIT 1`,
      pUnread.params,
    )

    if (existingUnreadRaw) {
      const unread = deserializeSqlRow(existingUnreadRaw)
      if (unread) {
        unread.title = title
        unread.body = input.body?.trim() || unread.body
        unread.href = input.href?.trim() || unread.href
        if (input.content !== undefined) unread.content = input.content
        unread.updatedAt = Date.now()
        const pUpd = createSqlParams(dialect)
        await executeNativeOrFallback(
          driver,
          `UPDATE notices SET updated_at = ${pUpd.add(unread.updatedAt)}, payload_json = ${pUpd.add(serializePayload(unread))} WHERE id = ${pUpd.add(unread.id)}`,
          pUpd.params,
        )
        return unread
      }
    }

    const body = input.body?.trim() || ''
    if (input.dedupeRead) {
      const pLat = createSqlParams(dialect)
      const lAcctPh = pLat.add(accountId)
      const lSrcPh = pLat.add(sourceKey)
      const lWsClause = workspaceId
        ? `(workspace_id = ${pLat.add(workspaceId)} OR workspace_id = '')`
        : `workspace_id = ''`
      const latestRaw = await queryOneNativeOrFallback<SqlNoticeRow>(
        driver,
        `SELECT id, account_id, workspace_id, source_key, read, created_at, updated_at, payload_json
         FROM notices
         WHERE account_id = ${lAcctPh} AND source_key = ${lSrcPh} AND ${lWsClause}
         ORDER BY updated_at DESC, created_at DESC, id DESC
         LIMIT 1`,
        pLat.params,
      )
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
    let id = allocateRecordId()
    for (let tries = 0; tries < 8; tries++) {
      const pChk = createSqlParams(dialect)
      const exists = await queryOneNativeOrFallback<{ ok?: number }>(
        driver,
        `SELECT 1 AS ok FROM notices WHERE id = ${pChk.add(id)}`,
        pChk.params,
      )
      if (!exists) break
      id = allocateRecordId()
    }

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

    await driver.transaction(async (tx) => {
      const pIns = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `INSERT INTO notices (id, account_id, workspace_id, source_key, read, created_at, updated_at, payload_json)
         VALUES (${pIns.add(id)}, ${pIns.add(accountId)}, ${pIns.add(workspaceId)}, ${pIns.add(sourceKey)}, 0, ${pIns.add(now)}, ${pIns.add(now)}, ${pIns.add(serializePayload(row))})`,
        pIns.params,
      )
      const pDel = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `DELETE FROM notices
         WHERE account_id = ${pDel.add(accountId)} AND workspace_id = ${pDel.add(workspaceId)}
           AND id NOT IN (
             SELECT id FROM notices
             WHERE account_id = ${pDel.add(accountId)} AND workspace_id = ${pDel.add(workspaceId)}
             ORDER BY read ASC, updated_at DESC, created_at DESC, id DESC
             LIMIT ${pDel.add(MAX_NOTICES)}
           )`,
        pDel.params,
      )
    })

    return row
  }

  async updateAsync(id: string, patch: { read?: boolean }): Promise<NoticeRow> {
    const scope = currentTenantScope()
    const driver = this.driverFor(scope.workspaceId)
    if (!driver) return this.update(id, patch)
    const row = await this.getAsync(id)
    if (!row) throw new Error('unknown notice')
    if (patch.read !== undefined) row.read = Boolean(patch.read)
    row.updatedAt = Date.now()
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE notices SET read = ${p.add(row.read ? 1 : 0)}, updated_at = ${p.add(row.updatedAt)} WHERE id = ${p.add(row.id)}`,
      p.params,
    )
    return row
  }

  async removeAsync(id: string): Promise<void> {
    const scope = currentTenantScope()
    const driver = this.driverFor(scope.workspaceId)
    if (!driver) {
      this.remove(id)
      return
    }
    const target = await this.getAsync(id)
    if (!target) throw new Error('unknown notice')
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(driver, `DELETE FROM notices WHERE id = ${p.add(target.id)}`, p.params)
  }

  async markSourceReadAsync(sourceKey: string): Promise<number> {
    const key = sourceKey.trim()
    if (!key) return 0
    const scope = currentTenantScope()
    const driver = this.driverFor(scope.workspaceId)
    if (!driver) return this.markSourceRead(sourceKey)
    const p = createSqlParams(driver.dialect)
    const nowPh = p.add(Date.now())
    const keyPh = p.add(key)
    const acctPh = p.add(scope.accountId)
    const wsClause = scope.workspaceId
      ? `(workspace_id = ${p.add(scope.workspaceId)} OR workspace_id = '')`
      : `workspace_id = ''`
    const res = await executeNativeOrFallback(
      driver,
      `UPDATE notices SET read = 1, updated_at = ${nowPh}
       WHERE source_key = ${keyPh} AND account_id = ${acctPh} AND read = 0 AND ${wsClause}`,
      p.params,
    )
    return Number(res.changes) || 0
  }

  async updateBySourceAsync(
    sourceKey: string,
    workspaceId: string,
    updater: (prev: NoticeRow) => Partial<Pick<NoticeRow, 'title' | 'body' | 'content' | 'read'>>,
  ): Promise<Array<{ accountId: string; workspaceId: string }>> {
    const key = sourceKey.trim()
    const ws = workspaceId.trim()
    if (!key) return []
    const driver = this.driverFor(ws)
    if (!driver) return this.updateBySource(sourceKey, workspaceId, updater)
    const pSel = createSqlParams(driver.dialect)
    const rawRows = ws
      ? await queryNativeOrFallback<SqlNoticeRow>(
          driver,
          `SELECT id, account_id, workspace_id, source_key, read, created_at, updated_at, payload_json
           FROM notices
           WHERE source_key = ${pSel.add(key)} AND workspace_id = ${pSel.add(ws)}`,
          pSel.params,
        )
      : await queryNativeOrFallback<SqlNoticeRow>(
          driver,
          `SELECT id, account_id, workspace_id, source_key, read, created_at, updated_at, payload_json
           FROM notices
           WHERE source_key = ${pSel.add(key)}`,
          pSel.params,
        )
    if (rawRows.length === 0) return []
    const touched: Array<{ accountId: string; workspaceId: string }> = []
    const now = Date.now()
    await driver.transaction(async (tx) => {
      for (const raw of rawRows) {
        const row = deserializeSqlRow(raw)
        if (!row) continue
        const patch = updater(row)
        if (patch.title !== undefined) row.title = patch.title
        if (patch.body !== undefined) row.body = patch.body
        if (patch.content !== undefined) row.content = patch.content
        if (patch.read !== undefined) row.read = patch.read
        row.updatedAt = now
        const pUpd = createSqlParams(tx.dialect)
        await executeNativeOrFallback(
          tx,
          `UPDATE notices SET read = ${pUpd.add(row.read ? 1 : 0)}, updated_at = ${pUpd.add(row.updatedAt)}, payload_json = ${pUpd.add(serializePayload(row))} WHERE id = ${pUpd.add(row.id)}`,
          pUpd.params,
        )
        touched.push({ accountId: row.accountId ?? '', workspaceId: row.workspaceId ?? '' })
      }
    })
    return touched
  }

  async markAllReadAsync(): Promise<number> {
    const scope = currentTenantScope()
    const driver = this.driverFor(scope.workspaceId)
    if (!driver) return this.markAllRead()
    const p = createSqlParams(driver.dialect)
    const nowPh = p.add(Date.now())
    const acctPh = p.add(scope.accountId)
    const wsClause = scope.workspaceId
      ? `(workspace_id = ${p.add(scope.workspaceId)} OR workspace_id = '')`
      : `workspace_id = ''`
    const res = await executeNativeOrFallback(
      driver,
      `UPDATE notices SET read = 1, updated_at = ${nowPh}
       WHERE account_id = ${acctPh} AND read = 0 AND ${wsClause}`,
      p.params,
    )
    return Number(res.changes) || 0
  }

  async clearAsync(): Promise<number> {
    const scope = currentTenantScope()
    const driver = this.driverFor(scope.workspaceId)
    if (!driver) return this.clear()
    const p = createSqlParams(driver.dialect)
    const acctPh = p.add(scope.accountId)
    const wsClause = scope.workspaceId
      ? `(workspace_id = ${p.add(scope.workspaceId)} OR workspace_id = '')`
      : `workspace_id = ''`
    const res = await executeNativeOrFallback(
      driver,
      `DELETE FROM notices WHERE account_id = ${acctPh} AND ${wsClause}`,
      p.params,
    )
    return Number(res.changes) || 0
  }

  private writeAtomicSync(target: string) {
    mkdirSync(dirname(target), { recursive: true })
    const tmp = `${target}.${process.pid}.${++this.flushSeq}.tmp`
    try {
      writeFileSync(tmp, `${JSON.stringify(this.allRows())}\n`, 'utf8')
      renameSync(tmp, target)
    } catch (error) {
      try {
        unlinkSync(tmp)
      } catch {
        /* ignore cleanup error */
      }
      throw error
    }
  }

  private async drainFlush(): Promise<void> {
    if (this.flushInFlight) return this.flushInFlight
    const target = this.file
    if (!target || target === ':memory:') return
    this.flushInFlight = (async () => {
      while (this.flushDirty) {
        this.flushDirty = false
        const tmp = `${target}.${process.pid}.${++this.flushSeq}.tmp`
        try {
          const payload = `${JSON.stringify(this.allRows())}\n`
          await mkdir(dirname(target), { recursive: true })
          await writeFile(tmp, payload, 'utf8')
          await rename(tmp, target)
        } catch (error) {
          await unlink(tmp).catch(() => {})
          console.warn('[notices-store] async flush failed', error)
        }
      }
    })().finally(() => {
      this.flushInFlight = null
      if (this.flushDirty) void this.drainFlush()
    })
    await this.flushInFlight
  }

  /** Serialized atomic flush to disk (useful for tests & explicit durability checkpoints). */
  async flushNow(): Promise<void> {
    if (this.db) return
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (!this.file || this.file === ':memory:') return
    this.flushDirty = true
    if (this.flushInFlight) await this.flushInFlight
    if (this.flushDirty) await this.drainFlush()
  }

  private flush() {
    if (this.db || !this.file || this.file === ':memory:') return
    if (process.env.VITEST) {
      this.writeAtomicSync(this.file)
      return
    }
    this.flushDirty = true
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      void this.drainFlush()
    }, 50)
    this.flushTimer.unref?.()
  }

  dispose() {
    if (this.db) {
      this.closeDb()
      return
    }
    const hadPending = Boolean(this.flushTimer) || this.flushDirty
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (!hadPending) return
    this.flushDirty = false
    if (!this.file || this.file === ':memory:') return
    try {
      this.writeAtomicSync(this.file)
    } catch {
      /* ignore teardown flush error */
    }
  }
}
