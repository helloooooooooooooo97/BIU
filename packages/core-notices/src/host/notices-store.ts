import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  allocateRecordId,
  recordBuiltinValues,
  type CollectionListPageQuery,
  type CollectionListPageResult,
  type DbRecord,
} from '@biu/type-file-system'
import { biuSqlitePath } from '@biu/host-storage/data-dir'
import { currentTenantScope } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { requireLocalSqliteBridge, type SqliteDbHandle } from '@biu/host-runtime/sqlite-bridge'
import {
  caseInsensitiveOrderSql,
  createSqlParams,
  executeNativeOrFallback,
  jsonFieldTextSql,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'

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

function isSqliteDbHandle(value: unknown): value is SqliteDbHandle {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof (value as SqliteDbHandle).prepare === 'function' &&
      typeof (value as SqliteDbHandle).exec === 'function',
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

export class NoticesStore {
  private sqlDriver: SqlDriverPort | null = null
  private ownsDriver = false
  private pendingLegacyJsonPath = ''
  private legacyImportDone = false
  private sqliteSchemaReady = new WeakSet<SqlDriverPort>()
  private lastTimestamp = 0

  private nextTimestamp(): number {
    const now = Date.now()
    this.lastTimestamp = now > this.lastTimestamp ? now : this.lastTimestamp + 1
    return this.lastTimestamp
  }

  private closeDriver() {
    const prev = this.sqlDriver
    const owned = this.ownsDriver
    this.sqlDriver = null
    this.ownsDriver = false
    this.pendingLegacyJsonPath = ''
    this.legacyImportDone = false
    if (prev && owned) {
      void prev.close().catch(() => undefined)
    }
  }

  attachSqlDriver(driver: SqlDriverPort | null) {
    if (this.sqlDriver === driver) return this
    this.closeDriver()
    this.sqlDriver = driver
    this.ownsDriver = false
    return this
  }

  hasSqlDriver(): boolean {
    return this.sqlDriver !== null
  }

  open(target?: string | SqliteDbHandle, options?: NoticesStoreOpenOptions) {
    this.closeDriver()

    if (isSqliteDbHandle(target)) {
      this.sqlDriver = requireLocalSqliteBridge('core-notices').createDriver({
        path: ':memory:',
        db: target,
        ownsDb: false,
      })
      this.ownsDriver = false
      this.pendingLegacyJsonPath = options?.legacyJsonPath ?? ''
      return this
    }

    const path = target ?? biuSqlitePath()
    const sqliteTarget = path === 'sqlite::memory:' ? ':memory:' : path
    this.sqlDriver = requireLocalSqliteBridge('core-notices').createDriver({ path: sqliteTarget })
    this.ownsDriver = true
    this.pendingLegacyJsonPath =
      options?.legacyJsonPath !== undefined
        ? options.legacyJsonPath
        : sqliteTarget !== ':memory:'
          ? join(dirname(sqliteTarget), 'notices.json')
          : ''
    return this
  }

  private async ensureSchemaFor(driver: SqlDriverPort): Promise<void> {
    if (driver.dialect === 'sqlite' && !this.sqliteSchemaReady.has(driver)) {
      await driver.execRaw(ENSURE_NOTICES_SQL)
      this.sqliteSchemaReady.add(driver)
    }
  }

  private async importLegacyNoticesJsonIfNeeded(): Promise<void> {
    if (this.legacyImportDone || !this.pendingLegacyJsonPath || !this.sqlDriver) return
    this.legacyImportDone = true
    const legacyJsonPath = this.pendingLegacyJsonPath
    const baseDriver = this.sqlDriver
    await this.ensureSchemaFor(baseDriver)

    let collabStateReady = false
    try {
      await queryOneNativeOrFallback<{ ok?: number }>(baseDriver, `SELECT 1 AS ok FROM collab_state LIMIT 1`)
      collabStateReady = true
    } catch {
      collabStateReady = false
    }

    if (collabStateReady) {
      const pMark = createSqlParams(baseDriver.dialect)
      const marker = await queryOneNativeOrFallback<{ value?: string }>(
        baseDriver,
        `SELECT value FROM collab_state WHERE key = ${pMark.add(LEGACY_IMPORT_KEY)}`,
        pMark.params,
      )
      if (marker?.value) return
    }

    const existing = await queryOneNativeOrFallback<{ ok?: number }>(baseDriver, `SELECT 1 AS ok FROM notices LIMIT 1`)
    if (existing) {
      if (collabStateReady) {
        const pSkip = createSqlParams(baseDriver.dialect)
        await executeNativeOrFallback(
          baseDriver,
          `INSERT INTO collab_state (key, value) VALUES (${pSkip.add(LEGACY_IMPORT_KEY)}, ${pSkip.add(JSON.stringify({ importedAt: Date.now(), skipped: 'table_not_empty' }))})
           ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value`,
          pSkip.params,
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
      const rowsByDriver = new Map<SqlDriverPort, NoticeRow[]>()
      for (const row of rows) {
        const ws = (row.workspaceId ?? '').trim()
        const targetDriver =
          ws && typeof baseDriver.forWorkspace === 'function' ? baseDriver.forWorkspace(ws) : baseDriver
        let bucket = rowsByDriver.get(targetDriver)
        if (!bucket) {
          bucket = []
          rowsByDriver.set(targetDriver, bucket)
        }
        bucket.push(row)
      }

      for (const [targetDriver, bucket] of rowsByDriver) {
        await this.ensureSchemaFor(targetDriver)
        await targetDriver.transaction(async (tx) => {
          for (const row of bucket) {
            const pIns = createSqlParams(tx.dialect)
            await executeNativeOrFallback(
              tx,
              `INSERT INTO notices (id, account_id, workspace_id, source_key, read, created_at, updated_at, payload_json)
               VALUES (${pIns.add(row.id)}, ${pIns.add(row.accountId ?? '')}, ${pIns.add(row.workspaceId ?? '')}, ${pIns.add(row.sourceKey)}, ${pIns.add(row.read ? 1 : 0)}, ${pIns.add(row.createdAt)}, ${pIns.add(row.updatedAt)}, ${pIns.add(serializePayload(row))})
               ON CONFLICT(id) DO NOTHING`,
              pIns.params,
            )
          }
        })
      }

      if (collabStateReady) {
        const pDone = createSqlParams(baseDriver.dialect)
        await executeNativeOrFallback(
          baseDriver,
          `INSERT INTO collab_state (key, value) VALUES (${pDone.add(LEGACY_IMPORT_KEY)}, ${pDone.add(JSON.stringify({ importedAt: Date.now(), count: rows.length }))})
           ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value`,
          pDone.params,
        )
      }
    } catch (error) {
      console.warn('[notices-store] legacy notices.json import transaction failed', error)
    }
  }

  private async driverFor(workspaceId?: string): Promise<SqlDriverPort> {
    if (!this.sqlDriver) {
      this.open(':memory:')
    }
    await this.importLegacyNoticesJsonIfNeeded()
    const base = this.sqlDriver!
    const ws = String(workspaceId ?? currentTenantScope().workspaceId ?? '').trim()
    const driver = ws && typeof base.forWorkspace === 'function' ? base.forWorkspace(ws) : base
    await this.ensureSchemaFor(driver)
    return driver
  }

  async listAsync(): Promise<NoticeRow[]> {
    const scope = currentTenantScope()
    const driver = await this.driverFor(scope.workspaceId)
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
    const driver = await this.driverFor(scope.workspaceId)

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
    const driver = await this.driverFor(scope.workspaceId)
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
    const driver = await this.driverFor(workspaceId)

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
        const pMax = createSqlParams(dialect)
        const mAcctPh = pMax.add(accountId)
        const mWsClause = workspaceId
          ? `(workspace_id = ${pMax.add(workspaceId)} OR workspace_id = '')`
          : `workspace_id = ''`
        const maxRow = await queryOneNativeOrFallback<{ max_ts?: number | null }>(
          driver,
          `SELECT MAX(updated_at) AS max_ts FROM notices WHERE account_id = ${mAcctPh} AND ${mWsClause}`,
          pMax.params,
        )
        unread.updatedAt = Math.max(this.nextTimestamp(), Number(maxRow?.max_ts ?? 0) + 1)
        this.lastTimestamp = Math.max(this.lastTimestamp, unread.updatedAt)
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

    const now = this.nextTimestamp()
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
    const driver = await this.driverFor(scope.workspaceId)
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
    const driver = await this.driverFor(scope.workspaceId)
    const target = await this.getAsync(id)
    if (!target) throw new Error('unknown notice')
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(driver, `DELETE FROM notices WHERE id = ${p.add(target.id)}`, p.params)
  }

  async markSourceReadAsync(sourceKey: string): Promise<number> {
    const key = sourceKey.trim()
    if (!key) return 0
    const scope = currentTenantScope()
    const driver = await this.driverFor(scope.workspaceId)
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
    const driver = await this.driverFor(ws)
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
    const driver = await this.driverFor(scope.workspaceId)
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
    const driver = await this.driverFor(scope.workspaceId)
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

  dispose() {
    this.closeDriver()
  }
}
