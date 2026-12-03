import { Service, type Context } from 'cordis'
import { hostRemoteOrigin } from '@biu/host-plugin-loader/env'
import { biuSqlitePath, currentAccountId, openAndMigrateBiu } from '@biu/host-plugin-loader/data-dir'
import { getRuntimePolicy } from '@biu/host-plugin-loader/runtime'
import type { AccountServicePort } from '@biu/host-plugin-loader/ports'
import { emitTenantRevoked } from '@biu/host-plugin-loader/tenant-state'
import { CollabError, CollabStore } from './store.ts'
import type { AuthorizationService } from './authorization.ts'
import { workspaceMembersCollection } from './workspace-members-collection.ts'

export type AccountConfig = { sqlitePath?: string }

export type CloudConnection = {
  localAccountId: string
  origin: string
  remoteAccountId: string
  remoteName: string
  remoteEmail: string
  token: string
  connectedAt: number
}

export function normalizeCloudOrigin(raw: string) {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new CollabError('远程服务地址格式不对，请输入 http:// 或 https:// 开头的地址', 400)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CollabError('远程服务地址只支持 http:// 或 https://', 400)
  }
  return parsed.origin
}

export class AccountService extends Service implements AccountServicePort {
  store: CollabStore
  authorization: AuthorizationService
  private cloudAvatars = new Map<string, string>()
  private db: {
    close(): void
    exec(sql: string): void
    prepare(sql: string): { get(...args: unknown[]): unknown; all(...args: unknown[]): unknown[]; run(...args: unknown[]): unknown }
  }

  constructor(ctx: Context, config: AccountConfig = {}) {
    super(ctx, 'account')
    const db = openAndMigrateBiu(config.sqlitePath ?? biuSqlitePath())
    this.db = db
    this.store = new CollabStore(db)
    this.authorization = this.store.authorization
    db.exec(`CREATE TABLE IF NOT EXISTS record_place (
      collection TEXT NOT NULL,
      record_id TEXT NOT NULL,
      place TEXT NOT NULL,
      PRIMARY KEY (collection, record_id)
    )`)
    ctx.on('account/request', (event) => {
      const localAccountId = String((event as { accountId?: string }).accountId ?? '')
      if (!localAccountId) return
      this.store.noteActiveAccount(localAccountId)
    })
    ctx.inject(['database'], (inner) =>
      inner.database.register(
        workspaceMembersCollection(
          this.store,
          (workspaceId) => this.workspaceLocation(workspaceId) === 'cloud',
          true,
          ({ accountId, workspaceId, removedChannelIds }) => {
            ctx.http?.disconnectTenant?.(accountId, workspaceId)
            emitTenantRevoked(ctx, {
              accountId,
              workspaceId,
              ...(removedChannelIds.length > 0 ? { affectedChannelIds: removedChannelIds } : {}),
            })
          },
        ),
      ),
    )
    ctx.effect(() => () => db.close(), 'host-account.db')
  }

  configuredCloudOrigin(): string {
    if (!getRuntimePolicy().allowCloudLinking) return ''
    const row = this.db
      .prepare(`SELECT value FROM collab_state WHERE key = 'cloud_remote_origin'`)
      .get() as { value?: string } | undefined
    const saved = String(row?.value ?? '').trim().replace(/\/+$/, '')
    return saved || hostRemoteOrigin()
  }

  setConfiguredCloudOrigin(raw: string): string {
    if (!getRuntimePolicy().allowCloudLinking) throw new CollabError('服务端不能配置远程云端地址', 400)
    const normalized = normalizeCloudOrigin(raw)
    if (normalized) {
      this.db
        .prepare(
          `INSERT INTO collab_state (key, value) VALUES ('cloud_remote_origin', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(normalized)
    } else {
      this.db.prepare(`DELETE FROM collab_state WHERE key = 'cloud_remote_origin'`).run()
    }
    return this.configuredCloudOrigin()
  }

  isLocal(collection: string, id: string) {
    const row = this.db.prepare('SELECT place FROM record_place WHERE collection = ? AND record_id = ?').get(collection, id) as
      | { place?: string }
      | undefined
    return row?.place === 'local'
  }

  markLocal(collection: string, id: string) {
    this.db
      .prepare(
        `INSERT INTO record_place (collection, record_id, place) VALUES (?, ?, 'local')
         ON CONFLICT(collection, record_id) DO UPDATE SET place = 'local'`,
      )
      .run(collection, id)
  }

  cloudConnection(localAccountId: string): CloudConnection | null {
    const row = this.db
      .prepare(
        `SELECT local_account_id, origin, remote_account_id, remote_name, remote_email, token, connected_at
         FROM cloud_connections WHERE local_account_id = ? AND active = 1
         ORDER BY connected_at DESC LIMIT 1`,
      )
      .get(localAccountId) as
      | {
          local_account_id: string
          origin: string
          remote_account_id: string
          remote_name: string
          remote_email: string
          token: string
          connected_at: number
        }
      | undefined
    return row ? this.cloudRow(row) : null
  }

  listCloudConnections(localAccountId: string): Array<CloudConnection & { active: boolean }> {
    const rows = this.db
      .prepare(
        `SELECT local_account_id, origin, remote_account_id, remote_name, remote_email, token, connected_at, active
         FROM cloud_connections WHERE local_account_id = ?
         ORDER BY active DESC, connected_at DESC`,
      )
      .all(localAccountId) as Array<{
        local_account_id: string
        origin: string
        remote_account_id: string
        remote_name: string
        remote_email: string
        token: string
        connected_at: number
        active: number
      }>
    return rows.map((row) => ({ ...this.cloudRow(row), active: row.active === 1 }))
  }

  private cloudRow(row: {
    local_account_id: string
    origin: string
    remote_account_id: string
    remote_name: string
    remote_email: string
    token: string
    connected_at: number
  }): CloudConnection {
    return {
      localAccountId: row.local_account_id,
      origin: row.origin,
      remoteAccountId: row.remote_account_id,
      remoteName: row.remote_name,
      remoteEmail: row.remote_email,
      token: row.token,
      connectedAt: row.connected_at,
    }
  }

  private cloudAvatarKey(origin: string, remoteAccountId: string) {
    return `${origin}\t${remoteAccountId}`
  }

  cloudAvatar(origin: string, remoteAccountId: string) {
    const key = this.cloudAvatarKey(origin, remoteAccountId)
    const value = this.cloudAvatars.get(key)
    if (value === undefined) return ''
    this.cloudAvatars.delete(key)
    this.cloudAvatars.set(key, value)
    return value
  }

  setCloudAvatar(origin: string, remoteAccountId: string, avatar: string) {
    const key = this.cloudAvatarKey(origin, remoteAccountId)
    const trimmed = avatar.trim()
    if (trimmed) {
      if (this.cloudAvatars.has(key)) this.cloudAvatars.delete(key)
      else if (this.cloudAvatars.size >= 256) {
        const oldest = this.cloudAvatars.keys().next().value
        if (oldest !== undefined) this.cloudAvatars.delete(oldest)
      }
      this.cloudAvatars.set(key, trimmed)
    } else {
      this.cloudAvatars.delete(key)
    }
  }

  updateCloudIdentity(
    localAccountId: string,
    origin: string,
    remoteAccountId: string,
    patch: { name?: string; email?: string; avatar?: string },
  ) {
    if (typeof patch.avatar === 'string') {
      this.setCloudAvatar(origin, remoteAccountId, patch.avatar)
    }
    const nextName = typeof patch.name === 'string' ? patch.name.trim() : ''
    const nextEmail = typeof patch.email === 'string' ? patch.email.trim().toLowerCase() : ''
    if (nextName && nextEmail) {
      this.db
        .prepare(
          `UPDATE cloud_connections SET remote_name = ?, remote_email = ?
           WHERE local_account_id = ? AND origin = ? AND remote_account_id = ?`,
        )
        .run(nextName, nextEmail, localAccountId, origin, remoteAccountId)
    } else if (nextName) {
      this.db
        .prepare(
          `UPDATE cloud_connections SET remote_name = ?
           WHERE local_account_id = ? AND origin = ? AND remote_account_id = ?`,
        )
        .run(nextName, localAccountId, origin, remoteAccountId)
    }
  }

  saveCloudConnection(input: Omit<CloudConnection, 'connectedAt'> & { connectedAt?: number }) {
    const connectedAt = input.connectedAt ?? Date.now()
    // 每个本地主机可配置多个远程连接，同一时间仅激活一个；同一个远程服务器地址只绑定一个云端账号。
    this.db.prepare('UPDATE cloud_connections SET active = 0 WHERE local_account_id = ?').run(input.localAccountId)
    this.db
      .prepare('DELETE FROM cloud_connections WHERE local_account_id = ? AND origin = ?')
      .run(input.localAccountId, input.origin)
    this.db
      .prepare(
        `INSERT INTO cloud_connections
          (local_account_id, origin, remote_account_id, remote_name, remote_email, token, connected_at, active)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(
        input.localAccountId,
        input.origin,
        input.remoteAccountId,
        input.remoteName,
        input.remoteEmail,
        input.token,
        connectedAt,
      )
    return this.cloudConnection(input.localAccountId)!
  }

  /** 已关联的云端身份。当前请求没有账号时，一台设备只有一条关联也可以取到。 */
  linkedCloud(localAccountId = currentAccountId()) {
    if (localAccountId) return this.cloudConnection(localAccountId)
    const rows = this.db
      .prepare('SELECT local_account_id FROM cloud_connections WHERE active = 1')
      .all() as Array<{ local_account_id: string }>
    if (rows.length !== 1) return null
    return this.cloudConnection(rows[0]?.local_account_id ?? '')
  }

  /** 统一的桌面端云端空间目标解析，收敛各模块重复判断。 */
  resolveCloudTarget(
    workspaceId = '',
    localAccountId = currentAccountId(),
  ): { origin: string; token: string; workspaceId: string } | null {
    if (!getRuntimePolicy().allowCloudLinking) return null
    const targetWorkspace = workspaceId || this.store.activeWorkspaceId() || ''
    if (!targetWorkspace || this.workspaceLocation(targetWorkspace) !== 'cloud') return null
    const connection = (localAccountId ? this.cloudConnection(localAccountId) : null) ?? this.linkedCloud(localAccountId)
    if (!connection?.origin || !connection.token) return null
    return { origin: connection.origin.replace(/\/+$/, ''), token: connection.token, workspaceId: targetWorkspace }
  }

  /** 当断开或切换云端账号时，若当前仍停留在云端空间，自动回落到本机空间，避免持续 401 或跨服务器串空间。 */
  fallbackToDeviceWorkspace(localAccountId: string): string {
    if (!getRuntimePolicy().allowCloudLinking) return ''
    const active = this.store.activeWorkspaceId()
    if (!active || this.workspaceLocation(active) !== 'cloud') return active ?? ''
    const device = this.store.listWorkspaces(localAccountId).find((ws) => this.workspaceLocation(ws.id) === 'device')
    if (device) {
      this.store.setActive(localAccountId, device.id)
      return device.id
    }
    return ''
  }

  /** 远端已删除空间但本地名称不匹配时，兜底清理本地缓存记录与 workspace_place，避免留下僵尸空间。 */
  purgeWorkspaceCache(workspaceId: string) {
    this.db.prepare('DELETE FROM workspace_place WHERE workspace_id = ?').run(workspaceId)
    this.db.prepare('DELETE FROM memberships WHERE workspace_id = ?').run(workspaceId)
    this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(workspaceId)
  }

  /** 断开当前连接，保留已配置的远程连接记录。 */
  disconnectCloud(localAccountId: string) {
    this.db.prepare('UPDATE cloud_connections SET active = 0 WHERE local_account_id = ?').run(localAccountId)
    this.fallbackToDeviceWorkspace(localAccountId)
  }

  activateCloud(localAccountId: string, origin: string, remoteAccountId: string) {
    const row = this.db
      .prepare(
        `SELECT token FROM cloud_connections
         WHERE local_account_id = ? AND origin = ? AND remote_account_id = ?`,
      )
      .get(localAccountId, origin, remoteAccountId) as { token?: string } | undefined
    if (!row?.token) throw new CollabError('还没有关联这个云端账号', 404)
    const previous = this.cloudConnection(localAccountId)
    this.db.prepare('UPDATE cloud_connections SET active = 0 WHERE local_account_id = ?').run(localAccountId)
    this.db
      .prepare(
        `UPDATE cloud_connections SET active = 1, connected_at = ?
         WHERE local_account_id = ? AND origin = ? AND remote_account_id = ?`,
      )
      .run(Date.now(), localAccountId, origin, remoteAccountId)
    if (previous && (previous.origin !== origin || previous.remoteAccountId !== remoteAccountId)) {
      this.fallbackToDeviceWorkspace(localAccountId)
    }
    return this.cloudConnection(localAccountId)!
  }

  removeCloudConnection(localAccountId: string, origin?: string) {
    const normalized = origin ? normalizeCloudOrigin(origin) : ''
    if (!normalized) {
      this.disconnectCloud(localAccountId)
      return
    }
    const active = this.cloudConnection(localAccountId)
    this.db
      .prepare('DELETE FROM cloud_connections WHERE local_account_id = ? AND origin = ?')
      .run(localAccountId, normalized)
    if (active && active.origin === normalized) {
      this.fallbackToDeviceWorkspace(localAccountId)
    }
  }

  workspaceLocation(workspaceId: string): 'device' | 'cloud' {
    if (getRuntimePolicy().hostMode === 'cloud') return 'cloud'
    const row = this.db.prepare('SELECT place FROM workspace_place WHERE workspace_id = ?').get(workspaceId) as
      | { place?: string }
      | undefined
    return row?.place === 'cloud' ? 'cloud' : 'device'
  }

  markCloudWorkspace(workspaceId: string) {
    this.db
      .prepare(
        `INSERT INTO workspace_place (workspace_id, place) VALUES (?, 'cloud')
         ON CONFLICT(workspace_id) DO UPDATE SET place = 'cloud'`,
      )
      .run(workspaceId)
  }
}
