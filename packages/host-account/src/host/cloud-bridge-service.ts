import { Service, type Context } from 'cordis'
import { hostRemoteOrigin } from '@biu/host-runtime/env'
import { currentAccountId } from '@biu/host-runtime/data-paths'
import { getRuntimeCapabilities, getRuntimePolicy } from '@biu/host-runtime/runtime'
import {
  getObservabilityPort,
  type CloudBridgePort,
  type CloudConnectionPort,
  type ObservabilityPort,
  type RemoteCloudTargetPort,
  type SqlDriverPort,
  type SqlTx,
} from '@biu/host-runtime/ports'
import '@biu/host-runtime/tenant-state'
import type { RouteContext } from '@biu/types/http'
import { CollabError, type CollabStore } from './store.ts'
import { setBounded, type CacheStatsSnapshot } from './store-core.ts'
import type { AccountService } from './index.ts'

export const WORKSPACE_PLACE_CACHE_MAX_ENTRIES = 4096
export const CLOUD_CONNECTION_CACHE_MAX_ENTRIES = 512
const CLOUD_AVATAR_CACHE_MAX_ENTRIES = 256
const CLOUD_PROXY_TIMEOUT_MS = 15_000

declare module 'cordis' {
  interface Context {
    cloudBridge: DesktopCloudBridgeService
  }
}

export type CloudConnection = CloudConnectionPort

export function normalizeCloudOrigin(raw: string): string {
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

/**
 * 桌面端专属云端桥接服务（service name: `'cloudBridge'`），实现 `CloudBridgePort`。
 * 仅由 `@biu/host-account/desktop-cloud-link`（`profiles: ["desktop"]`）注册；
 * `cloud-api` 与 `cloud-worker` 打包与运行时物理不包含本模块。
 */
export class DesktopCloudBridgeService extends Service implements CloudBridgePort {
  private cloudAvatars = new Map<string, string>()
  private readonly workspacePlaceCache = new Map<string, 'device' | 'cloud'>()
  private readonly persistedCloudWorkspaces = new Set<string>()
  private workspacePlaceCacheHits = 0
  private workspacePlaceCacheMisses = 0
  private readonly cloudConnectionCache = new Map<string, CloudConnection | null>()
  private readonly connectionsByAccount = new Map<string, Array<CloudConnection & { active: boolean }>>()
  private cloudConnectionCacheHits = 0
  private cloudConnectionCacheMisses = 0
  private configuredOriginDbValue: string | undefined = undefined
  private originDirty = false
  private readonly dirtyConnectionAccounts = new Set<string>()
  private readonly dirtyWorkspacePlaces = new Set<string>()
  private readonly sql: SqlDriverPort
  private readonly store: CollabStore
  private readyPromise: Promise<void>
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(ctx: Context, account: Pick<AccountService, 'store'>) {
    super(ctx, 'cloudBridge')
    this.store = account.store
    this.sql = account.store.sql
    this.readyPromise = this.hydrateFromSqlAsync().catch(() => undefined)

    ctx.effect(() => {
      return ctx.on('workspace/deleted', ({ workspaceId }) => {
        if (workspaceId) {
          this.workspacePlaceCache.delete(workspaceId)
          this.persistedCloudWorkspaces.delete(workspaceId)
        }
      })
    }, 'cloud-bridge.workspace-place-cache')

    ctx.effect(
      () => () => {
        void this.flushWritesAsync().catch(() => undefined)
      },
      'cloud-bridge.write-queue',
    )

    let attachedObs: ObservabilityPort | undefined
    let detachObs: (() => void) | undefined
    const bindObs = (obs: ObservabilityPort | undefined) => {
      if (!obs || obs === attachedObs) return
      detachObs?.()
      attachedObs = obs
      const disposers = [
        obs.registerCacheStat('cloudBridge.workspacePlaceCache', () => this.getWorkspacePlaceCacheStats()),
        obs.registerCacheStat('cloudBridge.cloudConnectionCache', () => this.getCloudConnectionCacheStats()),
        obs.registerCacheStat('cloudBridge.cloudAvatars', () => ({
          size: this.cloudAvatars.size,
          maxSize: CLOUD_AVATAR_CACHE_MAX_ENTRIES,
        })),
      ]
      detachObs = () => {
        for (const dispose of disposers) dispose()
      }
    }
    ctx.effect(() => {
      bindObs(getObservabilityPort(ctx))
      return () => {
        detachObs?.()
        detachObs = undefined
        attachedObs = undefined
      }
    }, 'cloud-bridge.observability')
    ctx.inject(['observability'], (obsCtx) => {
      const obs = getObservabilityPort(obsCtx)
      bindObs(obs)
      return () => {
        if (attachedObs === obs) {
          detachObs?.()
          detachObs = undefined
          attachedObs = undefined
        }
      }
    })
  }

  ready(): Promise<void> {
    return this.readyPromise
  }

  flushWritesAsync(): Promise<void> {
    return this.writeQueue
  }

  private enqueueWrite(fn: () => Promise<void>): void {
    this.writeQueue = this.writeQueue
      .then(() => fn())
      .catch(() => undefined)
  }

  private async hydrateFromSqlAsync(): Promise<void> {
    const [originRow, connRows, placeRows] = await Promise.all([
      this.sql
        .queryOne<{ value?: string }>(`SELECT value FROM collab_state WHERE key = 'cloud_remote_origin'`)
        .catch(() => null),
      this.sql
        .query<{
          local_account_id: string
          origin: string
          remote_account_id: string
          remote_name: string
          remote_email: string
          token: string
          connected_at: number
          active: number
        }>(
          `SELECT local_account_id, origin, remote_account_id, remote_name, remote_email, token, connected_at, active
           FROM cloud_connections
           ORDER BY active DESC, connected_at DESC`,
        )
        .catch(() => []),
      this.sql
        .query<{ workspace_id: string; place: string }>('SELECT workspace_id, place FROM workspace_place')
        .catch(() => []),
    ])

    if (!this.originDirty && this.configuredOriginDbValue === undefined) {
      this.configuredOriginDbValue = String(originRow?.value ?? '').trim().replace(/\/+$/, '')
    }

    const grouped = new Map<string, Array<CloudConnection & { active: boolean }>>()
    for (const row of connRows) {
      const accId = row.local_account_id
      if (this.dirtyConnectionAccounts.has(accId)) continue
      const list = grouped.get(accId) ?? []
      list.push({ ...this.cloudRow(row), active: Number(row.active) === 1 })
      grouped.set(accId, list)
    }
    for (const [accId, list] of grouped) {
      this.connectionsByAccount.set(accId, list)
      const activeConn = list.find((item) => item.active)
      setBounded(
        this.cloudConnectionCache,
        accId,
        activeConn ? this.stripActive(activeConn) : null,
        CLOUD_CONNECTION_CACHE_MAX_ENTRIES,
      )
    }

    for (const row of placeRows) {
      const wsId = String(row.workspace_id ?? '').trim()
      if (!wsId || this.dirtyWorkspacePlaces.has(wsId)) continue
      if (row.place === 'cloud') {
        this.persistedCloudWorkspaces.add(wsId)
        setBounded(this.workspacePlaceCache, wsId, 'cloud', WORKSPACE_PLACE_CACHE_MAX_ENTRIES)
      }
    }
  }

  private stripActive(entry: CloudConnection & { active: boolean }): CloudConnection {
    return {
      localAccountId: entry.localAccountId,
      origin: entry.origin,
      remoteAccountId: entry.remoteAccountId,
      remoteName: entry.remoteName,
      remoteEmail: entry.remoteEmail,
      token: entry.token,
      connectedAt: entry.connectedAt,
    }
  }

  getWorkspacePlaceCacheStats(): CacheStatsSnapshot {
    return {
      size: this.workspacePlaceCache.size,
      maxSize: WORKSPACE_PLACE_CACHE_MAX_ENTRIES,
      hits: this.workspacePlaceCacheHits,
      misses: this.workspacePlaceCacheMisses,
    }
  }

  getCloudConnectionCacheStats(): CacheStatsSnapshot {
    return {
      size: this.cloudConnectionCache.size,
      maxSize: CLOUD_CONNECTION_CACHE_MAX_ENTRIES,
      hits: this.cloudConnectionCacheHits,
      misses: this.cloudConnectionCacheMisses,
    }
  }

  invalidateWorkspacePlaceCache(workspaceId?: string): void {
    if (workspaceId) this.workspacePlaceCache.delete(workspaceId)
    else this.workspacePlaceCache.clear()
  }

  configuredCloudOrigin(): string {
    if (!getRuntimePolicy().allowCloudLinking) return ''
    return (this.configuredOriginDbValue ?? '') || hostRemoteOrigin()
  }

  setConfiguredCloudOrigin(raw: string): string {
    if (!getRuntimePolicy().allowCloudLinking) throw new CollabError('服务端不能配置远程云端地址', 400)
    const normalized = normalizeCloudOrigin(raw)
    this.originDirty = true
    this.configuredOriginDbValue = normalized
    this.enqueueWrite(async () => {
      if (normalized) {
        await this.sql.execute(
          `INSERT INTO collab_state (key, value) VALUES ('cloud_remote_origin', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          [normalized],
        )
      } else {
        await this.sql.execute(`DELETE FROM collab_state WHERE key = 'cloud_remote_origin'`)
      }
    })
    return this.configuredCloudOrigin()
  }

  cloudConnection(localAccountId: string): CloudConnection | null {
    const cleanId = String(localAccountId ?? '').trim()
    if (!cleanId) return null
    if (this.cloudConnectionCache.has(cleanId)) {
      this.cloudConnectionCacheHits += 1
      return this.cloudConnectionCache.get(cleanId) ?? null
    }
    this.cloudConnectionCacheMisses += 1
    const list = this.connectionsByAccount.get(cleanId) ?? []
    const active = list.find((item) => item.active)
    const conn = active ? this.stripActive(active) : null
    setBounded(this.cloudConnectionCache, cleanId, conn, CLOUD_CONNECTION_CACHE_MAX_ENTRIES)
    return conn
  }

  listCloudConnections(localAccountId: string): Array<CloudConnection & { active: boolean }> {
    const list = this.connectionsByAccount.get(localAccountId) ?? []
    return list
      .slice()
      .sort((a, b) => Number(b.active) - Number(a.active) || b.connectedAt - a.connectedAt)
      .map((item) => ({ ...item }))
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
      connectedAt: Number(row.connected_at) || 0,
    }
  }

  private cloudAvatarKey(origin: string, remoteAccountId: string) {
    return `${origin}\t${remoteAccountId}`
  }

  cloudAvatar(origin: string, remoteAccountId: string): string {
    const key = this.cloudAvatarKey(origin, remoteAccountId)
    const value = this.cloudAvatars.get(key)
    if (value === undefined) return ''
    this.cloudAvatars.delete(key)
    this.cloudAvatars.set(key, value)
    return value
  }

  setCloudAvatar(origin: string, remoteAccountId: string, avatar: string): void {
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
  ): void {
    if (typeof patch.avatar === 'string') {
      this.setCloudAvatar(origin, remoteAccountId, patch.avatar)
    }
    const nextName = typeof patch.name === 'string' ? patch.name.trim() : ''
    const nextEmail = typeof patch.email === 'string' ? patch.email.trim().toLowerCase() : ''
    const cached = this.cloudConnectionCache.get(localAccountId)
    const matchesCached =
      cached && cached.origin === origin && cached.remoteAccountId === remoteAccountId
    if (nextName && nextEmail) {
      if (matchesCached && cached.remoteName === nextName && cached.remoteEmail === nextEmail) return
      this.dirtyConnectionAccounts.add(localAccountId)
      const list = this.connectionsByAccount.get(localAccountId)
      if (list) {
        for (const item of list) {
          if (item.origin === origin && item.remoteAccountId === remoteAccountId) {
            item.remoteName = nextName
            item.remoteEmail = nextEmail
          }
        }
      }
      if (matchesCached) {
        setBounded(
          this.cloudConnectionCache,
          localAccountId,
          { ...cached, remoteName: nextName, remoteEmail: nextEmail },
          CLOUD_CONNECTION_CACHE_MAX_ENTRIES,
        )
      } else {
        this.cloudConnectionCache.delete(localAccountId)
      }
      this.enqueueWrite(async () => {
        await this.sql.execute(
          `UPDATE cloud_connections SET remote_name = ?, remote_email = ?
           WHERE local_account_id = ? AND origin = ? AND remote_account_id = ?`,
          [nextName, nextEmail, localAccountId, origin, remoteAccountId],
        )
      })
    } else if (nextName) {
      if (matchesCached && cached.remoteName === nextName) return
      this.dirtyConnectionAccounts.add(localAccountId)
      const list = this.connectionsByAccount.get(localAccountId)
      if (list) {
        for (const item of list) {
          if (item.origin === origin && item.remoteAccountId === remoteAccountId) {
            item.remoteName = nextName
          }
        }
      }
      if (matchesCached) {
        setBounded(
          this.cloudConnectionCache,
          localAccountId,
          { ...cached, remoteName: nextName },
          CLOUD_CONNECTION_CACHE_MAX_ENTRIES,
        )
      } else {
        this.cloudConnectionCache.delete(localAccountId)
      }
      this.enqueueWrite(async () => {
        await this.sql.execute(
          `UPDATE cloud_connections SET remote_name = ?
           WHERE local_account_id = ? AND origin = ? AND remote_account_id = ?`,
          [nextName, localAccountId, origin, remoteAccountId],
        )
      })
    }
  }

  saveCloudConnection(input: Omit<CloudConnection, 'connectedAt'> & { connectedAt?: number }): CloudConnection {
    const connectedAt = input.connectedAt ?? Date.now()
    const conn: CloudConnection = {
      localAccountId: input.localAccountId,
      origin: input.origin,
      remoteAccountId: input.remoteAccountId,
      remoteName: input.remoteName,
      remoteEmail: input.remoteEmail,
      token: input.token,
      connectedAt,
    }
    this.dirtyConnectionAccounts.add(input.localAccountId)
    const prev = this.connectionsByAccount.get(input.localAccountId) ?? []
    const next = prev
      .filter((item) => item.origin !== input.origin)
      .map((item) => ({ ...item, active: false }))
    next.unshift({ ...conn, active: true })
    this.connectionsByAccount.set(input.localAccountId, next)
    setBounded(this.cloudConnectionCache, input.localAccountId, conn, CLOUD_CONNECTION_CACHE_MAX_ENTRIES)

    this.enqueueWrite(async () => {
      await this.sql.transaction(async (tx) => {
        await tx.execute('UPDATE cloud_connections SET active = 0 WHERE local_account_id = ?', [input.localAccountId])
        await tx.execute('DELETE FROM cloud_connections WHERE local_account_id = ? AND origin = ?', [
          input.localAccountId,
          input.origin,
        ])
        await tx.execute(
          `INSERT INTO cloud_connections
            (local_account_id, origin, remote_account_id, remote_name, remote_email, token, connected_at, active)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
          [
            input.localAccountId,
            input.origin,
            input.remoteAccountId,
            input.remoteName,
            input.remoteEmail,
            input.token,
            connectedAt,
          ],
        )
      })
    })
    return conn
  }

  /** 已关联的云端身份。当前请求没有账号时，一台设备只有一条关联也可以取到。 */
  linkedCloud(localAccountId = currentAccountId()): CloudConnection | null {
    if (localAccountId) return this.cloudConnection(localAccountId)
    const activeAccounts: string[] = []
    for (const [accId, list] of this.connectionsByAccount) {
      if (list.some((item) => item.active)) activeAccounts.push(accId)
    }
    if (activeAccounts.length !== 1) return null
    return this.cloudConnection(activeAccounts[0] ?? '')
  }

  /** 统一的桌面端云端空间目标解析，收敛各模块重复判断。 */
  resolveCloudTarget(workspaceId = '', localAccountId = currentAccountId()): RemoteCloudTargetPort | null {
    if (!getRuntimePolicy().allowCloudLinking) return null
    const targetWorkspace = workspaceId || this.store.peekActiveWorkspaceId() || ''
    if (!targetWorkspace || this.workspaceLocation(targetWorkspace) !== 'cloud') return null
    const connection = (localAccountId ? this.cloudConnection(localAccountId) : null) ?? this.linkedCloud(localAccountId)
    if (!connection?.origin || !connection.token) return null
    return { origin: connection.origin.replace(/\/+$/, ''), token: connection.token, workspaceId: targetWorkspace }
  }

  /** 当断开或切换云端账号时，若当前仍停留在云端空间，自动回落到本机空间，避免持续 401 或跨服务器串空间。 */
  async fallbackToDeviceWorkspaceAsync(localAccountId: string): Promise<string> {
    if (!getRuntimePolicy().allowCloudLinking) return ''
    const active = await this.store.activeWorkspaceIdAsync()
    if (!active || this.workspaceLocation(active) !== 'cloud') return active ?? ''
    const workspaces = await this.store.listWorkspacesAsync(localAccountId)
    const device = workspaces.find((ws) => this.workspaceLocation(ws.id) === 'device')
    if (device) {
      await this.store.setActiveAsync(localAccountId, device.id)
      return device.id
    }
    return ''
  }

  /** 远端已删除空间但本地名称不匹配时，兜底清理本地缓存记录与 workspace_place，避免留下僵尸空间。 */
  purgeWorkspaceCache(workspaceId: string): void {
    this.clearWorkspacePlace(workspaceId)
    this.store.invalidateWorkspaceCaches?.(workspaceId)
    this.enqueueWrite(async () => {
      await this.sql.transaction(async (tx) => {
        await tx.execute('DELETE FROM workspace_members WHERE workspace_id = ?', [workspaceId])
        await tx.execute('DELETE FROM workspaces WHERE id = ?', [workspaceId])
      })
    })
  }

  /** 断开当前连接，保留已配置的远程连接记录。 */
  disconnectCloud(localAccountId: string): void {
    this.dirtyConnectionAccounts.add(localAccountId)
    const list = this.connectionsByAccount.get(localAccountId)
    if (list) {
      for (const item of list) item.active = false
    }
    setBounded(this.cloudConnectionCache, localAccountId, null, CLOUD_CONNECTION_CACHE_MAX_ENTRIES)
    this.enqueueWrite(async () => {
      await this.sql.execute('UPDATE cloud_connections SET active = 0 WHERE local_account_id = ?', [localAccountId])
    })
    void this.fallbackToDeviceWorkspaceAsync(localAccountId).catch(() => undefined)
  }

  activateCloud(localAccountId: string, origin: string, remoteAccountId: string): CloudConnection {
    const list = this.connectionsByAccount.get(localAccountId) ?? []
    const target = list.find((item) => item.origin === origin && item.remoteAccountId === remoteAccountId)
    if (!target?.token) throw new CollabError('还没有关联这个云端账号', 404)
    const previous = this.cloudConnection(localAccountId)
    const now = Date.now()
    this.dirtyConnectionAccounts.add(localAccountId)
    for (const item of list) {
      if (item === target) {
        item.active = true
        item.connectedAt = now
      } else {
        item.active = false
      }
    }
    this.cloudConnectionCache.delete(localAccountId)
    this.enqueueWrite(async () => {
      await this.sql.transaction(async (tx) => {
        await tx.execute('UPDATE cloud_connections SET active = 0 WHERE local_account_id = ?', [localAccountId])
        await tx.execute(
          `UPDATE cloud_connections SET active = 1, connected_at = ?
           WHERE local_account_id = ? AND origin = ? AND remote_account_id = ?`,
          [now, localAccountId, origin, remoteAccountId],
        )
      })
    })
    if (previous && (previous.origin !== origin || previous.remoteAccountId !== remoteAccountId)) {
      void this.fallbackToDeviceWorkspaceAsync(localAccountId).catch(() => undefined)
    }
    return this.cloudConnection(localAccountId)!
  }

  removeCloudConnection(localAccountId: string, origin?: string): void {
    const normalized = origin ? normalizeCloudOrigin(origin) : ''
    if (!normalized) {
      this.disconnectCloud(localAccountId)
      return
    }
    const active = this.cloudConnection(localAccountId)
    this.dirtyConnectionAccounts.add(localAccountId)
    const list = this.connectionsByAccount.get(localAccountId)
    if (list) {
      this.connectionsByAccount.set(
        localAccountId,
        list.filter((item) => item.origin !== normalized),
      )
    }
    this.cloudConnectionCache.delete(localAccountId)
    this.enqueueWrite(async () => {
      await this.sql.execute('DELETE FROM cloud_connections WHERE local_account_id = ? AND origin = ?', [
        localAccountId,
        normalized,
      ])
    })
    if (active && active.origin === normalized) {
      void this.fallbackToDeviceWorkspaceAsync(localAccountId).catch(() => undefined)
    }
  }

  workspaceLocation(workspaceId: string): 'device' | 'cloud' {
    if (getRuntimeCapabilities().isCloudMode) return 'cloud'
    const wsId = String(workspaceId ?? '').trim()
    if (!wsId) return 'device'
    const cached = this.workspacePlaceCache.get(wsId)
    if (cached !== undefined) {
      this.workspacePlaceCacheHits += 1
      return cached
    }
    this.workspacePlaceCacheMisses += 1
    const place: 'device' | 'cloud' = this.persistedCloudWorkspaces.has(wsId) ? 'cloud' : 'device'
    setBounded(this.workspacePlaceCache, wsId, place, WORKSPACE_PLACE_CACHE_MAX_ENTRIES)
    return place
  }

  markCloudWorkspace(workspaceId: string): void {
    const wsId = String(workspaceId ?? '').trim()
    if (!wsId) return
    if (this.workspacePlaceCache.get(wsId) === 'cloud') return
    this.dirtyWorkspacePlaces.add(wsId)
    if (this.persistedCloudWorkspaces.has(wsId)) {
      setBounded(this.workspacePlaceCache, wsId, 'cloud', WORKSPACE_PLACE_CACHE_MAX_ENTRIES)
      return
    }
    this.persistedCloudWorkspaces.add(wsId)
    setBounded(this.workspacePlaceCache, wsId, 'cloud', WORKSPACE_PLACE_CACHE_MAX_ENTRIES)
    this.enqueueWrite(async () => {
      await this.sql.execute(
        `INSERT INTO workspace_place (workspace_id, place) VALUES (?, 'cloud')
         ON CONFLICT(workspace_id) DO UPDATE SET place = 'cloud'`,
        [wsId],
      )
    })
  }

  async markCloudWorkspaceInTxAsync(workspaceId: string, tx: SqlTx): Promise<void> {
    const wsId = String(workspaceId ?? '').trim()
    if (!wsId) return
    if (this.workspacePlaceCache.get(wsId) === 'cloud') return
    this.dirtyWorkspacePlaces.add(wsId)
    if (!this.persistedCloudWorkspaces.has(wsId)) {
      await tx.execute(
        `INSERT INTO workspace_place (workspace_id, place) VALUES (?, 'cloud')
         ON CONFLICT(workspace_id) DO UPDATE SET place = 'cloud'`,
        [wsId],
      )
      this.persistedCloudWorkspaces.add(wsId)
    }
    setBounded(this.workspacePlaceCache, wsId, 'cloud', WORKSPACE_PLACE_CACHE_MAX_ENTRIES)
  }

  clearWorkspacePlace(workspaceId: string): void {
    const wsId = String(workspaceId ?? '').trim()
    if (!wsId) return
    this.dirtyWorkspacePlaces.add(wsId)
    this.persistedCloudWorkspaces.delete(wsId)
    this.workspacePlaceCache.delete(wsId)
    this.enqueueWrite(async () => {
      await this.sql.execute('DELETE FROM workspace_place WHERE workspace_id = ?', [wsId])
    })
  }

  async proxyWorkspaceJson(
    localAccountId: string,
    path: string,
    opts?: { method?: string; body?: unknown },
  ): Promise<{ status: number; ok: boolean; payload: Record<string, unknown> }> {
    const connection = this.cloudConnection(localAccountId)
    if (!connection) throw new CollabError('请先登录云端账号', 401)
    const method = (opts?.method ?? 'GET').toUpperCase()
    const hasBody = method !== 'GET' && method !== 'HEAD' && opts !== undefined && 'body' in opts
    let response: Response
    try {
      response = await fetch(`${connection.origin.replace(/\/+$/, '')}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${connection.token}`,
          ...(hasBody ? { 'content-type': 'application/json' } : {}),
        },
        ...(hasBody ? { body: JSON.stringify(opts.body ?? {}) } : {}),
        signal: AbortSignal.timeout(CLOUD_PROXY_TIMEOUT_MS),
      })
    } catch {
      throw new CollabError('云端暂时连不上', 503)
    }
    const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>
    return { status: response.status, ok: response.ok, payload }
  }

  async relayAccount(
    route: unknown,
    localAccountId: string,
    path: string,
    opts?: { body?: unknown; workspaceId?: string },
  ): Promise<{ status: number; payload: Record<string, unknown> } | null> {
    const reqRoute = route as RouteContext
    const connection = this.linkedCloud(localAccountId)
    if (!connection) return null
    const activeWorkspaceId = opts?.workspaceId ?? (await this.store.activeWorkspaceIdAsync())
    const cloudWorkspaceId =
      activeWorkspaceId && this.workspaceLocation(activeWorkspaceId) === 'cloud' ? activeWorkspaceId : ''
    const method = reqRoute.req.method ?? 'GET'
    const hasBody = method !== 'GET' && method !== 'HEAD'
    const raw = hasBody ? (opts && 'body' in opts ? opts.body : await reqRoute.json().catch(() => ({}))) : undefined
    let res: Response
    try {
      res = await fetch(`${connection.origin}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${connection.token}`,
          ...(cloudWorkspaceId ? { 'x-biu-workspace-id': cloudWorkspaceId } : {}),
          ...(hasBody ? { 'content-type': 'application/json' } : {}),
        },
        body: hasBody ? JSON.stringify(raw ?? {}) : undefined,
        signal: AbortSignal.timeout(CLOUD_PROXY_TIMEOUT_MS),
      })
    } catch {
      throw new CollabError('云端暂时连不上', 503)
    }
    const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>
    return { status: res.status, payload }
  }
}
