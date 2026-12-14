import { promisify } from 'node:util'
import { BoundedMap } from '@biu/web-client/cache'
import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import {
  createSqlParams,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import { requireLocalSqliteBridge } from '@biu/host-runtime/sqlite-bridge'
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { normalizeCollectionPath } from '../paths.ts'
import type { ShareKind, ShareRecord } from '../share-snapshot.ts'

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>
const VERIFIED_PASSWORD_CACHE_TTL_MS = 5 * 60_000
const VERIFIED_PASSWORD_CACHE_MAX = 2048

export type { ShareKind, ShareRecord } from '../share-snapshot.ts'

export type ShareUpsertInput = {
  kind: ShareKind
  collection: string
  viewId?: string
  recordId?: string
  password?: string | null
  sharePlugins?: boolean
  allowCopy?: boolean
  workspaceId?: string
  createdBy?: string
}

const SHARE_PUBLIC_COLUMNS =
  'token, kind, collection, view_id, record_id, password_hash, share_plugins, allow_copy, workspace_id, created_by, created_at, updated_at'

type ShareRow = {
  token: string
  kind: string
  collection: string
  view_id: string
  record_id: string
  password_salt: string
  password_hash: string
  share_plugins: number
  allow_copy: number
  workspace_id?: string
  created_by?: string
  created_at: number
  updated_at: number
}

function mintToken() {
  return randomBytes(18).toString('base64url')
}

async function hashPasswordAsync(password: string, salt = randomBytes(16)) {
  const derived = await scryptAsync(password, salt, 32)
  return { salt: salt.toString('hex'), hash: derived.toString('hex') }
}

function passwordCacheKey(token: string, saltHex: string, hashHex: string, password: string) {
  return createHash('sha256').update(`${token}\0${saltHex}\0${hashHex}\0${password}`).digest('hex')
}

function asKind(value: unknown): ShareKind | '' {
  return value === 'record' ? 'record' : ''
}

function publicShare(row: ShareRow): ShareRecord {
  return {
    token: row.token,
    kind: asKind(row.kind) || 'record',
    collection: row.collection,
    viewId: row.view_id,
    recordId: row.record_id,
    hasPassword: Boolean(row.password_hash),
    sharePlugins: Boolean(row.share_plugins),
    allowCopy: row.allow_copy !== 0,
    ...(row.workspace_id ? { workspaceId: row.workspace_id } : {}),
    ...(row.created_by ? { createdBy: row.created_by } : {}),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  }
}

export class SharesStore {
  private sqlDriver: SqlDriverPort | null = null
  private ownsDriver = false
  private verifiedPasswordCache = new BoundedMap<string, number>(VERIFIED_PASSWORD_CACHE_MAX)
  private inflightPasswordVerifies = new Map<string, Promise<boolean>>()
  private collectionRecordsCache = new BoundedMap<string, { rev: number; items: ShareRecord[] }>(256)
  private cacheRev = 0
  private ensuredDrivers = new WeakSet<SqlDriverPort>()
  private ensuringDrivers = new WeakMap<SqlDriverPort, Promise<void>>()

  setSqlDriver(driver: SqlDriverPort | null, opts?: { ownsDriver?: boolean }) {
    this.closeOwnedDriver(driver)
    this.sqlDriver = driver
    this.ownsDriver = Boolean(driver && opts?.ownsDriver)
    this.collectionRecordsCache.clear()
    this.cacheRev += 1
  }

  hasSqlDriver(): boolean {
    return Boolean(this.sqlDriver)
  }

  private closeOwnedDriver(except?: SqlDriverPort | null) {
    if (!this.sqlDriver || this.sqlDriver === except) return
    const prev = this.sqlDriver
    const owned = this.ownsDriver
    this.sqlDriver = null
    this.ownsDriver = false
    if (owned) {
      void prev.close().catch(() => undefined)
    }
  }

  private ensureDriver(): SqlDriverPort {
    if (!this.sqlDriver) {
      this.sqlDriver = requireLocalSqliteBridge('core-file-system:shares-store').createDriver({ path: ':memory:' })
      this.ownsDriver = true
    }
    return this.sqlDriver
  }

  mutationVersion() {
    return this.cacheRev
  }

  getCacheStats() {
    return {
      size: this.verifiedPasswordCache.size,
      maxSize: this.verifiedPasswordCache.maxSize,
    }
  }

  open(path = ':memory:') {
    this.setSqlDriver(
      requireLocalSqliteBridge('core-file-system:shares-store').createDriver({ path }),
      { ownsDriver: true },
    )
    return this
  }

  dispose() {
    this.closeOwnedDriver()
  }

  private resolveWorkspaceFilter(workspaceId?: string): string | null {
    if (workspaceId !== undefined) return String(workspaceId).trim()
    const active = currentRequestWorkspaceId().trim()
    return active || null
  }

  /** Sync cache reader for hot-path decoration after `listRecordsAsync()` has warmed the collection. */
  listRecordsCached(collection: string, workspaceId?: string): ShareRecord[] {
    const normalizedCollection = normalizeCollectionPath(collection)
    const wsFilter = this.resolveWorkspaceFilter(workspaceId)
    const cacheKey = `${wsFilter ?? '*'}\0${normalizedCollection}`
    const hit = this.collectionRecordsCache.get(cacheKey)
    if (hit && hit.rev === this.cacheRev) return hit.items
    return []
  }

  private rememberVerifiedPassword(key: string, now: number) {
    this.verifiedPasswordCache.set(key, now + VERIFIED_PASSWORD_CACHE_TTL_MS)
  }

  /** 非阻塞密码校验（别名，统一走异步 scrypt 避免阻塞事件循环）。 */
  verifyPassword(token: string, password: string): Promise<boolean> {
    return this.verifyPasswordAsync(token, password)
  }

  /** 非阻塞密码校验：走 libuv 线程池异步 scrypt，合并并发同口令校验并缓存已通过的口令摘要。 */
  async verifyPasswordAsync(token: string, password: string): Promise<boolean> {
    const driver = this.ensureDriver()
    await this.ensureDriverColumnsAsync(driver)
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<{ password_salt: string; password_hash: string }>(
      driver,
      `SELECT password_salt, password_hash FROM shares WHERE token = ${p.add(token)}`,
      p.params,
    )
    if (!row) return false
    if (!row.password_hash) return true
    const rawPassword = String(password ?? '')
    if (!rawPassword) return false
    const cacheKey = passwordCacheKey(token, row.password_salt, row.password_hash, rawPassword)
    const now = Date.now()
    const cachedUntil = this.verifiedPasswordCache.get(cacheKey)
    if (cachedUntil && cachedUntil > now) return true
    const pending = this.inflightPasswordVerifies.get(cacheKey)
    if (pending) return pending
    const revAtStart = this.cacheRev
    const salt = Buffer.from(row.password_salt, 'hex')
    const expected = Buffer.from(row.password_hash, 'hex')
    const task = (async () => {
      const actual = await scryptAsync(rawPassword, salt, expected.length)
      const ok = expected.length === actual.length && timingSafeEqual(expected, actual)
      if (ok && revAtStart === this.cacheRev) {
        this.rememberVerifiedPassword(cacheKey, Date.now())
      }
      return ok
    })().finally(() => {
      if (this.inflightPasswordVerifies.get(cacheKey) === task) {
        this.inflightPasswordVerifies.delete(cacheKey)
      }
    })
    this.inflightPasswordVerifies.set(cacheKey, task)
    return task
  }

  private async ensureDriverColumnsAsync(driver: SqlDriverPort): Promise<void> {
    if (driver.dialect === 'postgres' || this.ensuredDrivers.has(driver)) return
    let pending = this.ensuringDrivers.get(driver)
    if (!pending) {
      pending = (async () => {
        const cols = await driver.query<{ name: string }>('PRAGMA table_info(shares)')
        const names = new Set(cols.map((col) => col.name))
        if (names.size > 0) {
          if (!names.has('share_plugins')) await driver.execRaw('ALTER TABLE shares ADD COLUMN share_plugins INTEGER NOT NULL DEFAULT 0')
          if (!names.has('allow_copy')) await driver.execRaw('ALTER TABLE shares ADD COLUMN allow_copy INTEGER NOT NULL DEFAULT 1')
          if (!names.has('workspace_id')) await driver.execRaw(`ALTER TABLE shares ADD COLUMN workspace_id TEXT NOT NULL DEFAULT ''`)
          if (!names.has('created_by')) await driver.execRaw(`ALTER TABLE shares ADD COLUMN created_by TEXT NOT NULL DEFAULT ''`)
          if (!names.has('rule_id')) await driver.execRaw(`ALTER TABLE shares ADD COLUMN rule_id TEXT NOT NULL DEFAULT ''`)
          const idxCols = await driver.query<{ name: string }>(`PRAGMA index_info('shares_target')`)
          const idxNames = new Set(idxCols.map((col) => col.name))
          if (idxNames.size === 0 || !idxNames.has('workspace_id') || !idxNames.has('rule_id')) {
            await driver.execRaw('DROP INDEX IF EXISTS shares_target')
            await driver.execRaw(
              'CREATE UNIQUE INDEX IF NOT EXISTS shares_target ON shares(workspace_id, kind, collection, view_id, record_id, rule_id)',
            )
          }
        }
        this.ensuredDrivers.add(driver)
      })().finally(() => {
        this.ensuringDrivers.delete(driver)
      })
      this.ensuringDrivers.set(driver, pending)
    }
    await pending
  }

  // ---- Native Async SqlDriverPort APIs (unified SQLite & PostgreSQL) ----

  async getAsync(token: string): Promise<ShareRecord | null> {
    const driver = this.ensureDriver()
    await this.ensureDriverColumnsAsync(driver)
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<ShareRow>(
      driver,
      `SELECT ${SHARE_PUBLIC_COLUMNS} FROM shares WHERE token = ${p.add(token)}`,
      p.params,
    )
    return row ? publicShare(row) : null
  }

  async findAsync(kind: ShareKind, collection: string, viewId = '', recordId = '', workspaceId?: string): Promise<ShareRecord | null> {
    const driver = this.ensureDriver()
    await this.ensureDriverColumnsAsync(driver)
    const normalizedCollection = normalizeCollectionPath(collection)
    const wsFilter = this.resolveWorkspaceFilter(workspaceId)
    const p = createSqlParams(driver.dialect)
    const row =
      wsFilter !== null
        ? await queryOneNativeOrFallback<ShareRow>(
            driver,
            `SELECT ${SHARE_PUBLIC_COLUMNS} FROM shares
             WHERE workspace_id = ${p.add(wsFilter)} AND kind = ${p.add(kind)} AND collection = ${p.add(normalizedCollection)}
               AND view_id = ${p.add(viewId)} AND record_id = ${p.add(recordId)}`,
            p.params,
          )
        : await queryOneNativeOrFallback<ShareRow>(
            driver,
            `SELECT ${SHARE_PUBLIC_COLUMNS} FROM shares
             WHERE kind = ${p.add(kind)} AND collection = ${p.add(normalizedCollection)}
               AND view_id = ${p.add(viewId)} AND record_id = ${p.add(recordId)}
             ORDER BY CASE WHEN workspace_id = '' THEN 0 ELSE 1 END ASC, updated_at DESC LIMIT 1`,
            p.params,
          )
    return row ? publicShare(row) : null
  }

  async findRecordAsync(collection: string, recordId: string, workspaceId?: string): Promise<ShareRecord | null> {
    const driver = this.ensureDriver()
    await this.ensureDriverColumnsAsync(driver)
    const id = String(recordId ?? '').trim()
    if (!id) return null
    const normalizedCollection = normalizeCollectionPath(collection)
    const wsFilter = this.resolveWorkspaceFilter(workspaceId)
    const p = createSqlParams(driver.dialect)
    const row =
      wsFilter !== null
        ? await queryOneNativeOrFallback<ShareRow>(
            driver,
            `SELECT ${SHARE_PUBLIC_COLUMNS} FROM shares
             WHERE workspace_id = ${p.add(wsFilter)} AND kind = ${p.add('record')}
               AND collection = ${p.add(normalizedCollection)} AND record_id = ${p.add(id)}
             ORDER BY updated_at DESC LIMIT 1`,
            p.params,
          )
        : await queryOneNativeOrFallback<ShareRow>(
            driver,
            `SELECT ${SHARE_PUBLIC_COLUMNS} FROM shares
             WHERE kind = ${p.add('record')} AND collection = ${p.add(normalizedCollection)} AND record_id = ${p.add(id)}
             ORDER BY CASE WHEN workspace_id = '' THEN 0 ELSE 1 END ASC, updated_at DESC LIMIT 1`,
            p.params,
          )
    return row ? publicShare(row) : null
  }

  async upsertAsync(input: ShareUpsertInput): Promise<ShareRecord> {
    const prehashed = input.password ? await hashPasswordAsync(input.password) : undefined
    const driver = this.ensureDriver()
    await this.ensureDriverColumnsAsync(driver)
    const kind = asKind(input.kind)
    if (!kind) throw new Error('invalid share kind')
    const collection = normalizeCollectionPath(input.collection)
    if (!collection || collection === '/') throw new Error('invalid collection')
    const requestedViewId = String(input.viewId ?? '').trim()
    const recordId = String(input.recordId ?? '').trim()
    if (!recordId) throw new Error('record share needs recordId')
    const now = Date.now()
    const workspaceId = String(input.workspaceId !== undefined ? input.workspaceId : currentRequestWorkspaceId()).trim()
    const existing = await this.findRecordAsync(collection, recordId, workspaceId)
    const viewId = existing?.kind === 'record' ? existing.viewId : requestedViewId
    let salt = ''
    let hash = ''
    if (input.password === undefined) {
      if (existing) {
        const pPw = createSqlParams(driver.dialect)
        const row = await queryOneNativeOrFallback<{ password_salt: string; password_hash: string }>(
          driver,
          `SELECT password_salt, password_hash FROM shares WHERE token = ${pPw.add(existing.token)}`,
          pPw.params,
        )
        salt = row?.password_salt ?? ''
        hash = row?.password_hash ?? ''
      }
    } else if (input.password && prehashed) {
      salt = prehashed.salt
      hash = prehashed.hash
    }
    const sharePlugins = input.sharePlugins ?? existing?.sharePlugins ?? false
    const allowCopy = input.allowCopy ?? existing?.allowCopy ?? true
    const createdBy = String(existing?.createdBy || input.createdBy || '').trim()
    const token = existing?.token ?? mintToken()
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO shares (token, kind, collection, view_id, record_id, rule_id, password_salt, password_hash, share_plugins, allow_copy, workspace_id, created_by, created_at, updated_at)
       VALUES (${p.add(token)}, ${p.add(kind)}, ${p.add(collection)}, ${p.add(viewId)}, ${p.add(recordId)}, '', ${p.add(salt)}, ${p.add(hash)}, ${p.add(sharePlugins ? 1 : 0)}, ${p.add(allowCopy ? 1 : 0)}, ${p.add(workspaceId)}, ${p.add(createdBy)}, ${p.add(existing?.createdAt ?? now)}, ${p.add(now)})
       ON CONFLICT(workspace_id, kind, collection, view_id, record_id, rule_id) DO UPDATE SET
         password_salt = EXCLUDED.password_salt,
         password_hash = EXCLUDED.password_hash,
         share_plugins = EXCLUDED.share_plugins,
         allow_copy = EXCLUDED.allow_copy,
         created_by = CASE WHEN shares.created_by = '' THEN EXCLUDED.created_by ELSE shares.created_by END,
         updated_at = EXCLUDED.updated_at`,
      p.params,
    )
    this.cacheRev += 1
    this.collectionRecordsCache.clear()
    return (await this.getAsync(token))!
  }

  async revokeByCreatorAsync(workspaceId: string, createdBy: string): Promise<void> {
    if (!createdBy) return
    const driver = this.ensureDriver()
    await this.ensureDriverColumnsAsync(driver)
    this.cacheRev += 1
    this.verifiedPasswordCache.clear()
    this.collectionRecordsCache.clear()
    const p = createSqlParams(driver.dialect)
    if (workspaceId) {
      await executeNativeOrFallback(
        driver,
        `DELETE FROM shares WHERE workspace_id = ${p.add(workspaceId)} AND created_by = ${p.add(createdBy)}`,
        p.params,
      )
    } else {
      await executeNativeOrFallback(
        driver,
        `DELETE FROM shares WHERE created_by = ${p.add(createdBy)}`,
        p.params,
      )
    }
  }

  async revokeAsync(token: string): Promise<void> {
    const driver = this.ensureDriver()
    await this.ensureDriverColumnsAsync(driver)
    this.cacheRev += 1
    this.verifiedPasswordCache.clear()
    this.collectionRecordsCache.clear()
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `DELETE FROM shares WHERE token = ${p.add(token)}`,
      p.params,
    )
  }

  async revokeTargetAsync(kind: ShareKind, collection: string, viewId = '', recordId = '', workspaceId?: string): Promise<void> {
    const driver = this.ensureDriver()
    await this.ensureDriverColumnsAsync(driver)
    this.cacheRev += 1
    this.verifiedPasswordCache.clear()
    this.collectionRecordsCache.clear()
    const normalizedCollection = normalizeCollectionPath(collection)
    const wsFilter = this.resolveWorkspaceFilter(workspaceId)
    const p = createSqlParams(driver.dialect)
    if (wsFilter !== null) {
      await executeNativeOrFallback(
        driver,
        `DELETE FROM shares WHERE workspace_id = ${p.add(wsFilter)} AND kind = ${p.add(kind)}
         AND collection = ${p.add(normalizedCollection)} AND view_id = ${p.add(viewId)} AND record_id = ${p.add(recordId)}`,
        p.params,
      )
    } else {
      await executeNativeOrFallback(
        driver,
        `DELETE FROM shares WHERE kind = ${p.add(kind)}
         AND collection = ${p.add(normalizedCollection)} AND view_id = ${p.add(viewId)} AND record_id = ${p.add(recordId)}`,
        p.params,
      )
    }
  }

  async revokeRecordAsync(collection: string, recordId: string, workspaceId?: string): Promise<void> {
    const id = String(recordId ?? '').trim()
    if (!id) return
    const driver = this.ensureDriver()
    await this.ensureDriverColumnsAsync(driver)
    this.cacheRev += 1
    this.verifiedPasswordCache.clear()
    this.collectionRecordsCache.clear()
    const normalizedCollection = normalizeCollectionPath(collection)
    const wsFilter = this.resolveWorkspaceFilter(workspaceId)
    const p = createSqlParams(driver.dialect)
    if (wsFilter !== null) {
      await executeNativeOrFallback(
        driver,
        `DELETE FROM shares WHERE workspace_id = ${p.add(wsFilter)} AND kind = ${p.add('record')}
         AND collection = ${p.add(normalizedCollection)} AND record_id = ${p.add(id)}`,
        p.params,
      )
    } else {
      await executeNativeOrFallback(
        driver,
        `DELETE FROM shares WHERE kind = ${p.add('record')}
         AND collection = ${p.add(normalizedCollection)} AND record_id = ${p.add(id)}`,
        p.params,
      )
    }
  }

  async listAsync(workspaceId?: string): Promise<ShareRecord[]> {
    const driver = this.ensureDriver()
    await this.ensureDriverColumnsAsync(driver)
    const wsFilter = this.resolveWorkspaceFilter(workspaceId)
    const p = createSqlParams(driver.dialect)
    const rows =
      wsFilter !== null
        ? await queryNativeOrFallback<ShareRow>(
            driver,
            `SELECT ${SHARE_PUBLIC_COLUMNS} FROM shares WHERE kind = 'record' AND workspace_id = ${p.add(wsFilter)} ORDER BY updated_at DESC, token DESC`,
            p.params,
          )
        : await queryNativeOrFallback<ShareRow>(
            driver,
            `SELECT ${SHARE_PUBLIC_COLUMNS} FROM shares WHERE kind = 'record' ORDER BY updated_at DESC, token DESC`,
          )
    return rows.map(publicShare)
  }

  async listRecordsAsync(collection: string, workspaceId?: string): Promise<ShareRecord[]> {
    const normalizedCollection = normalizeCollectionPath(collection)
    const wsFilter = this.resolveWorkspaceFilter(workspaceId)
    const cacheKey = `${wsFilter ?? '*'}\0${normalizedCollection}`
    const hit = this.collectionRecordsCache.get(cacheKey)
    if (hit && hit.rev === this.cacheRev) return hit.items
    const driver = this.ensureDriver()
    await this.ensureDriverColumnsAsync(driver)
    const p = createSqlParams(driver.dialect)
    const rows =
      wsFilter !== null
        ? await queryNativeOrFallback<ShareRow>(
            driver,
            `SELECT ${SHARE_PUBLIC_COLUMNS} FROM shares
             WHERE kind = ${p.add('record')} AND collection = ${p.add(normalizedCollection)} AND workspace_id = ${p.add(wsFilter)}
             ORDER BY updated_at DESC, token DESC`,
            p.params,
          )
        : await queryNativeOrFallback<ShareRow>(
            driver,
            `SELECT ${SHARE_PUBLIC_COLUMNS} FROM shares
             WHERE kind = ${p.add('record')} AND collection = ${p.add(normalizedCollection)}
             ORDER BY updated_at DESC, token DESC`,
            p.params,
          )
    const items = rows.map(publicShare)
    this.collectionRecordsCache.set(cacheKey, { rev: this.cacheRev, items })
    return items
  }
}
