import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { promisify } from 'node:util'
import { BoundedMap } from '@biu/web-client/cache'
import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { openAndMigrateBiu } from '@biu/host-storage/migrate'
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { normalizeCollectionPath } from '../paths.ts'
import type { ShareKind, ShareRecord } from '../share-snapshot.ts'

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>
const VERIFIED_PASSWORD_CACHE_TTL_MS = 5 * 60_000
const VERIFIED_PASSWORD_CACHE_MAX = 2048

export type { ShareKind, ShareRecord } from '../share-snapshot.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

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
  private db: DatabaseSync | null = null
  private verifiedPasswordCache = new BoundedMap<string, number>(VERIFIED_PASSWORD_CACHE_MAX)
  private inflightPasswordVerifies = new Map<string, Promise<boolean>>()
  private cacheRev = 0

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
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = openAndMigrateBiu(path, { foreignKeys: false })
    this.ensureFlagColumns()
    return this
  }

  private ensureFlagColumns() {
    const db = this.db
    if (!db) return
    const cols = db.prepare('PRAGMA table_info(shares)').all() as Array<{ name: string }>
    const names = new Set(cols.map((col) => col.name))
    if (!names.has('share_plugins')) db.exec('ALTER TABLE shares ADD COLUMN share_plugins INTEGER NOT NULL DEFAULT 0')
    if (!names.has('allow_copy')) db.exec('ALTER TABLE shares ADD COLUMN allow_copy INTEGER NOT NULL DEFAULT 1')
    if (!names.has('workspace_id')) db.exec(`ALTER TABLE shares ADD COLUMN workspace_id TEXT NOT NULL DEFAULT ''`)
    if (!names.has('created_by')) db.exec(`ALTER TABLE shares ADD COLUMN created_by TEXT NOT NULL DEFAULT ''`)
    if (!names.has('rule_id')) {
      db.exec(`ALTER TABLE shares ADD COLUMN rule_id TEXT NOT NULL DEFAULT ''`)
    }
    const idxCols = db.prepare(`PRAGMA index_info('shares_target')`).all() as Array<{ name: string }>
    const idxNames = new Set(idxCols.map((col) => col.name))
    if (idxNames.size === 0 || !idxNames.has('workspace_id') || !idxNames.has('rule_id')) {
      db.exec('DROP INDEX IF EXISTS shares_target')
      db.exec(
        'CREATE UNIQUE INDEX IF NOT EXISTS shares_target ON shares(workspace_id, kind, collection, view_id, record_id, rule_id)',
      )
    }
  }

  private resolveWorkspaceFilter(workspaceId?: string): string | null {
    if (workspaceId !== undefined) return String(workspaceId).trim()
    const active = currentRequestWorkspaceId().trim()
    return active || null
  }

  private conn() {
    if (!this.db) this.open(':memory:')
    return this.db!
  }

  get(token: string): ShareRecord | null {
    const row = this.conn().prepare(`SELECT ${SHARE_PUBLIC_COLUMNS} FROM shares WHERE token = ?`).get(token) as ShareRow | undefined
    return row ? publicShare(row) : null
  }

  find(kind: ShareKind, collection: string, viewId = '', recordId = '', workspaceId?: string): ShareRecord | null {
    const normalizedCollection = normalizeCollectionPath(collection)
    const wsFilter = this.resolveWorkspaceFilter(workspaceId)
    const row = (
      wsFilter !== null
        ? this.conn()
            .prepare(
              `SELECT ${SHARE_PUBLIC_COLUMNS} FROM shares
               WHERE workspace_id = ? AND kind = ? AND collection = ? AND view_id = ? AND record_id = ?`,
            )
            .get(wsFilter, kind, normalizedCollection, viewId, recordId)
        : this.conn()
            .prepare(
              `SELECT ${SHARE_PUBLIC_COLUMNS} FROM shares
               WHERE kind = ? AND collection = ? AND view_id = ? AND record_id = ?
               ORDER BY (workspace_id = '') DESC, updated_at DESC LIMIT 1`,
            )
            .get(kind, normalizedCollection, viewId, recordId)
    ) as ShareRow | undefined
    return row ? publicShare(row) : null
  }

  /** 记录分享会带上当时的视图 id，归属判断不能只查空 view_id。 */
  findRecord(collection: string, recordId: string, workspaceId?: string): ShareRecord | null {
    const id = String(recordId ?? '').trim()
    if (!id) return null
    const normalizedCollection = normalizeCollectionPath(collection)
    const wsFilter = this.resolveWorkspaceFilter(workspaceId)
    const row = (
      wsFilter !== null
        ? this.conn()
            .prepare(
              `SELECT ${SHARE_PUBLIC_COLUMNS} FROM shares
               WHERE workspace_id = ? AND kind = ? AND collection = ? AND record_id = ?
               ORDER BY updated_at DESC LIMIT 1`,
            )
            .get(wsFilter, 'record', normalizedCollection, id)
        : this.conn()
            .prepare(
              `SELECT ${SHARE_PUBLIC_COLUMNS} FROM shares
               WHERE kind = ? AND collection = ? AND record_id = ?
               ORDER BY (workspace_id = '') DESC, updated_at DESC LIMIT 1`,
            )
            .get('record', normalizedCollection, id)
    ) as ShareRow | undefined
    return row ? publicShare(row) : null
  }

  private rememberVerifiedPassword(key: string, now: number) {
    this.verifiedPasswordCache.set(key, now + VERIFIED_PASSWORD_CACHE_TTL_MS)
  }

  /** 非阻塞密码校验（别名，统一走异步 scrypt 避免阻塞事件循环）。 */
  verifyPassword(token: string, password: string): Promise<boolean> {
    return this.verifyPasswordAsync(token, password)
  }

  /** 非阻塞密码校验：走 libuv 线程池异步 scrypt，合并并发同口令校验并缓存已通过的口令摘要，避免 200 并发冷启动阻塞主线程与线程池。 */
  async verifyPasswordAsync(token: string, password: string): Promise<boolean> {
    const row = this.conn().prepare('SELECT password_salt, password_hash FROM shares WHERE token = ?').get(token) as
      | { password_salt: string; password_hash: string }
      | undefined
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

  async upsertAsync(input: Parameters<SharesStore['upsert']>[0]): Promise<ShareRecord> {
    const prehashed = input.password ? await hashPasswordAsync(input.password) : undefined
    return this.upsertWithPrehashed(input, prehashed)
  }

  upsert(input: {
    kind: ShareKind
    collection: string
    viewId?: string
    recordId?: string
    password?: string | null
    sharePlugins?: boolean
    allowCopy?: boolean
    workspaceId?: string
    createdBy?: string
  }): ShareRecord {
    return this.upsertWithPrehashed(input)
  }

  private upsertWithPrehashed(
    input: {
      kind: ShareKind
      collection: string
      viewId?: string
      recordId?: string
      password?: string | null
      sharePlugins?: boolean
      allowCopy?: boolean
      workspaceId?: string
      createdBy?: string
    },
    prehashed?: { salt: string; hash: string },
  ): ShareRecord {
    const kind = asKind(input.kind)
    if (!kind) throw new Error('invalid share kind')
    const collection = normalizeCollectionPath(input.collection)
    if (!collection || collection === '/') throw new Error('invalid collection')
    const requestedViewId = String(input.viewId ?? '').trim()
    const recordId = String(input.recordId ?? '').trim()
    if (!recordId) throw new Error('record share needs recordId')
    const now = Date.now()
    const workspaceId = String(input.workspaceId !== undefined ? input.workspaceId : currentRequestWorkspaceId()).trim()
    const existing = this.findRecord(collection, recordId, workspaceId)
    const viewId = existing?.kind === 'record' ? existing.viewId : requestedViewId
    let salt = ''
    let hash = ''
    if (input.password === undefined) {
      if (existing) {
        const row = this.conn().prepare('SELECT password_salt, password_hash FROM shares WHERE token = ?').get(existing.token) as ShareRow
        salt = row.password_salt
        hash = row.password_hash
      }
    } else if (input.password) {
      if (!prehashed) {
        throw new Error('password-protected shares must be created via upsertAsync() to avoid blocking scrypt')
      }
      salt = prehashed.salt
      hash = prehashed.hash
    }
    const sharePlugins = input.sharePlugins ?? existing?.sharePlugins ?? false
    const allowCopy = input.allowCopy ?? existing?.allowCopy ?? true
    const createdBy = String(existing?.createdBy || input.createdBy || '').trim()
    const token = existing?.token ?? mintToken()
    this.conn().prepare(`
      INSERT INTO shares (token, kind, collection, view_id, record_id, rule_id, password_salt, password_hash, share_plugins, allow_copy, workspace_id, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, kind, collection, view_id, record_id, rule_id) DO UPDATE SET
        password_salt=excluded.password_salt,
        password_hash=excluded.password_hash,
        share_plugins=excluded.share_plugins,
        allow_copy=excluded.allow_copy,
        created_by=CASE WHEN shares.created_by = '' THEN excluded.created_by ELSE shares.created_by END,
        updated_at=excluded.updated_at
    `).run(
      token,
      kind,
      collection,
      viewId,
      recordId,
      salt,
      hash,
      sharePlugins ? 1 : 0,
      allowCopy ? 1 : 0,
      workspaceId,
      createdBy,
      existing?.createdAt ?? now,
      now,
    )
    this.cacheRev += 1
    return this.get(token)!
  }

  revokeByCreator(workspaceId: string, createdBy: string) {
    if (!createdBy) return
    this.cacheRev += 1
    this.verifiedPasswordCache.clear()
    if (workspaceId) {
      this.conn().prepare('DELETE FROM shares WHERE workspace_id = ? AND created_by = ?').run(workspaceId, createdBy)
    } else {
      this.conn().prepare('DELETE FROM shares WHERE created_by = ?').run(createdBy)
    }
  }

  revoke(token: string) {
    this.cacheRev += 1
    this.verifiedPasswordCache.clear()
    this.conn().prepare('DELETE FROM shares WHERE token = ?').run(token)
  }

  revokeTarget(kind: ShareKind, collection: string, viewId = '', recordId = '', workspaceId?: string) {
    this.cacheRev += 1
    this.verifiedPasswordCache.clear()
    const normalizedCollection = normalizeCollectionPath(collection)
    const wsFilter = this.resolveWorkspaceFilter(workspaceId)
    if (wsFilter !== null) {
      this.conn()
        .prepare('DELETE FROM shares WHERE workspace_id = ? AND kind = ? AND collection = ? AND view_id = ? AND record_id = ?')
        .run(wsFilter, kind, normalizedCollection, viewId, recordId)
    } else {
      this.conn()
        .prepare('DELETE FROM shares WHERE kind = ? AND collection = ? AND view_id = ? AND record_id = ?')
        .run(kind, normalizedCollection, viewId, recordId)
    }
  }

  revokeRecord(collection: string, recordId: string, workspaceId?: string) {
    const id = String(recordId ?? '').trim()
    if (!id) return
    this.cacheRev += 1
    this.verifiedPasswordCache.clear()
    const normalizedCollection = normalizeCollectionPath(collection)
    const wsFilter = this.resolveWorkspaceFilter(workspaceId)
    if (wsFilter !== null) {
      this.conn()
        .prepare('DELETE FROM shares WHERE workspace_id = ? AND kind = ? AND collection = ? AND record_id = ?')
        .run(wsFilter, 'record', normalizedCollection, id)
    } else {
      this.conn()
        .prepare('DELETE FROM shares WHERE kind = ? AND collection = ? AND record_id = ?')
        .run('record', normalizedCollection, id)
    }
  }

  list(workspaceId?: string): ShareRecord[] {
    const wsFilter = this.resolveWorkspaceFilter(workspaceId)
    const rows = (
      wsFilter !== null
        ? this.conn()
            .prepare(
              `SELECT ${SHARE_PUBLIC_COLUMNS} FROM shares WHERE kind = 'record' AND workspace_id = ? ORDER BY updated_at DESC, token DESC`,
            )
            .all(wsFilter)
        : this.conn()
            .prepare(
              `SELECT ${SHARE_PUBLIC_COLUMNS} FROM shares WHERE kind = 'record' ORDER BY updated_at DESC, token DESC`,
            )
            .all()
    ) as ShareRow[]
    return rows.map(publicShare)
  }

  listRecords(collection: string, workspaceId?: string): ShareRecord[] {
    const normalizedCollection = normalizeCollectionPath(collection)
    const wsFilter = this.resolveWorkspaceFilter(workspaceId)
    const rows = (
      wsFilter !== null
        ? this.conn()
            .prepare(
              `SELECT ${SHARE_PUBLIC_COLUMNS} FROM shares WHERE kind = ? AND collection = ? AND workspace_id = ? ORDER BY updated_at DESC, token DESC`,
            )
            .all('record', normalizedCollection, wsFilter)
        : this.conn()
            .prepare(
              `SELECT ${SHARE_PUBLIC_COLUMNS} FROM shares WHERE kind = ? AND collection = ? ORDER BY updated_at DESC, token DESC`,
            )
            .all('record', normalizedCollection)
    ) as ShareRow[]
    return rows.map(publicShare)
  }
}
