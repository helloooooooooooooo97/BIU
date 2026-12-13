import { Service, type Context } from 'cordis'
import { biuSqlitePath } from '@biu/host-storage/data-dir'
import { openAndMigrateBiu } from '@biu/host-storage/migrate'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import {
  getCloudBridgePort,
  getObservabilityPort,
  getSqlDriverPort,
  type AccountServicePort,
  type CloudConnectionPort,
  type ObservabilityPort,
  type SqlDriverPort,
} from '@biu/host-runtime/ports'
import { emitTenantRevoked } from '@biu/host-runtime/tenant-state'
import { CollabError, CollabStore } from './store.ts'
import { setBounded, type CacheStatsSnapshot } from './store-core.ts'
import type { AuthorizationService } from './authorization.ts'
import { workspaceMembersCollection } from './workspace-members-collection.ts'

export const CLOUD_WORKSPACES_SWR_TTL_MS = 30_000
export const CLOUD_WORKSPACES_UNAVAILABLE_RETRY_MS = 5_000
export const CLOUD_WORKSPACES_CACHE_MAX_ENTRIES = 512

export type CloudWorkspacesCacheEntry = {
  workspaces: Array<Record<string, unknown>>
  fetchedAt: number
  unavailable: boolean
}

export type AccountConfig = { sqlitePath?: string; sqlDriver?: SqlDriverPort }

export type AccountSqliteDb = {
  close(): void
  exec(sql: string): void
  prepare(sql: string): {
    get(...args: unknown[]): unknown
    all(...args: unknown[]): unknown[]
    run(...args: unknown[]): unknown
  }
}

export class AccountService extends Service implements AccountServicePort {
  store: CollabStore
  authorization: AuthorizationService
  private db: AccountSqliteDb
  private readonly cloudWorkspacesCache = new Map<string, CloudWorkspacesCacheEntry>()
  private cloudWorkspacesCacheHits = 0
  private cloudWorkspacesCacheMisses = 0
  private readonly cloudWorkspacesGen = new Map<string, number>()
  private readonly cloudWorkspacesInFlight = new Map<string, Promise<CloudWorkspacesCacheEntry | null>>()
  private globalCloudWorkspacesGen = 0
  private authRateLimiterStatsProvider: (() => { size: number; maxSize: number }) | null = null

  constructor(ctx: Context, config: AccountConfig = {}) {
    super(ctx, 'account')
    const registeredDriver = getSqlDriverPort(ctx)
    const sqlDriver =
      config.sqlDriver ??
      (!config.sqlitePath || registeredDriver?.dialect === 'postgres' ? registeredDriver : undefined)
    const db = openAndMigrateBiu(config.sqlitePath ?? biuSqlitePath())
    this.db = db
    this.store = new CollabStore(db, sqlDriver)
    this.authorization = this.store.authorization
    if (sqlDriver?.dialect !== 'postgres') {
      db.exec(`CREATE TABLE IF NOT EXISTS record_place (
        collection TEXT NOT NULL,
        record_id TEXT NOT NULL,
        place TEXT NOT NULL,
        PRIMARY KEY (collection, record_id)
      )`)
    }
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
            try {
              const http = ctx.get('http' as never) as { disconnectTenant?: (a: string, w: string) => void } | undefined
              http?.disconnectTenant?.(accountId, workspaceId)
            } catch {
              /* headless cloud-worker has no http service */
            }
            emitTenantRevoked(ctx, {
              accountId,
              workspaceId,
              ...(removedChannelIds.length > 0 ? { affectedChannelIds: removedChannelIds } : {}),
            })
          },
        ),
      ),
    )
    ctx.effect(
      () => () => {
        if (this.store.sql.dialect === 'postgres') {
          void this.store.flushLastSeenUpdatesAsync().catch(() => undefined)
        } else {
          this.store.flushLastSeenUpdates()
          this.store.closeWorkspaceShards?.()
        }
        db.close()
      },
      'host-account.db',
    )

    let attachedObs: ObservabilityPort | undefined
    let detachObs: (() => void) | undefined
    const bindObs = (obs: ObservabilityPort | undefined) => {
      if (!obs || obs === attachedObs) return
      detachObs?.()
      attachedObs = obs
      const disposers = [
        obs.registerCacheStat('account.tokenAuthCache', () => this.store.getTokenAuthCacheStats()),
        obs.registerCacheStat('account.memberRoleCache', () => this.store.getMemberRoleCacheStats()),
        obs.registerCacheStat('account.memberDisplayCache', () => this.store.getMemberDisplayCacheStats()),
        obs.registerCacheStat('account.accountBasicCache', () => this.store.getAccountBasicCacheStats()),
        obs.registerCacheStat('account.stateValueCache', () => this.store.getStateValueCacheStats()),
        obs.registerCacheStat('account.activeWorkspaceCache', () => this.store.getActiveWorkspaceCacheStats()),
        obs.registerCacheStat('account.cloudWorkspacesCache', () => this.getCloudWorkspacesCacheStats()),
        obs.registerCacheStat('account.pluginTakedownCache', () => this.store.getPluginTakedownCacheStats()),
        obs.registerCacheStat('account.workspaceOwnerCache', () => this.store.getWorkspaceOwnerCacheStats()),
        obs.registerCacheStat('account.recordPolicyCache', () => this.store.getRecordPolicyCacheStats()),
        obs.registerCacheStat('account.authzMembershipCache', () => this.authorization.getMembershipCacheStats()),
        obs.registerCacheStat('account.authzPolicyCache', () => this.authorization.getPolicyCacheStats()),
        obs.registerCacheStat('account.permissionPolicyCache', () => this.store.getPermissionPolicyCacheStats()),
        obs.registerCacheStat('account.presenceMap', () => this.store.getPresenceCacheStats()),
        obs.registerCacheStat('account.authRateLimiter', () =>
          this.authRateLimiterStatsProvider?.() ?? { size: 0, maxSize: 16_384 },
        ),
      ]
      if (obs.runWithObsContext) {
        this.store.setBackgroundContextRunner((label, fn) => obs.runWithObsContext!(label, fn))
      }
      detachObs = () => {
        this.store.setBackgroundContextRunner(null)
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
    }, 'host-account.observability')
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

  /** Exposed for desktop-only plugins (e.g. DesktopCloudBridgeService) sharing the same SQLite handle. */
  get database(): AccountSqliteDb {
    return this.db
  }

  setAuthRateLimiterStatsProvider(provider: (() => { size: number; maxSize: number }) | null): void {
    this.authRateLimiterStatsProvider = provider
  }

  getCloudWorkspacesCacheStats(): CacheStatsSnapshot {
    return {
      size: this.cloudWorkspacesCache.size,
      maxSize: CLOUD_WORKSPACES_CACHE_MAX_ENTRIES,
      hits: this.cloudWorkspacesCacheHits,
      misses: this.cloudWorkspacesCacheMisses,
    }
  }

  private cloudWorkspacesKey(accountId: string, origin: string, remoteAccountId: string): string {
    return `${accountId}\0${origin}\0${remoteAccountId}`
  }

  getCloudWorkspacesGen(accountId: string): number {
    return this.globalCloudWorkspacesGen + (this.cloudWorkspacesGen.get(accountId) ?? 0)
  }

  getCloudWorkspacesCache(
    accountId: string,
    origin: string,
    remoteAccountId: string,
  ): CloudWorkspacesCacheEntry | undefined {
    const entry = this.cloudWorkspacesCache.get(this.cloudWorkspacesKey(accountId, origin, remoteAccountId))
    if (entry !== undefined) this.cloudWorkspacesCacheHits += 1
    else this.cloudWorkspacesCacheMisses += 1
    return entry
  }

  setCloudWorkspacesCache(
    accountId: string,
    origin: string,
    remoteAccountId: string,
    entry: CloudWorkspacesCacheEntry,
    expectedGen?: number,
  ): boolean {
    if (expectedGen !== undefined && this.getCloudWorkspacesGen(accountId) !== expectedGen) {
      return false
    }
    setBounded(
      this.cloudWorkspacesCache,
      this.cloudWorkspacesKey(accountId, origin, remoteAccountId),
      entry,
      CLOUD_WORKSPACES_CACHE_MAX_ENTRIES,
    )
    return true
  }

  runCloudWorkspacesSingleflight(
    key: string,
    fn: () => Promise<CloudWorkspacesCacheEntry | null>,
  ): Promise<CloudWorkspacesCacheEntry | null> {
    const existing = this.cloudWorkspacesInFlight.get(key)
    if (existing) return existing
    const task = fn().finally(() => {
      if (this.cloudWorkspacesInFlight.get(key) === task) {
        this.cloudWorkspacesInFlight.delete(key)
      }
    })
    this.cloudWorkspacesInFlight.set(key, task)
    return task
  }

  invalidateCloudWorkspacesCache(accountId?: string): void {
    if (accountId) {
      setBounded(this.cloudWorkspacesGen, accountId, (this.cloudWorkspacesGen.get(accountId) ?? 0) + 1, 4096)
      const prefix = `${accountId}\0`
      for (const key of this.cloudWorkspacesCache.keys()) {
        if (key.startsWith(prefix)) this.cloudWorkspacesCache.delete(key)
      }
      for (const key of this.cloudWorkspacesInFlight.keys()) {
        if (key.startsWith(prefix)) this.cloudWorkspacesInFlight.delete(key)
      }
      return
    }
    this.globalCloudWorkspacesGen += 1
    this.cloudWorkspacesCache.clear()
    this.cloudWorkspacesInFlight.clear()
  }

  isLocal(collection: string, id: string) {
    const row = this.db
      .prepare('SELECT place FROM record_place WHERE collection = ? AND record_id = ?')
      .get(collection, id) as { place?: string } | undefined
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

  async isLocalAsync(collection: string, id: string): Promise<boolean> {
    const row = await this.store.sql.queryOne<{ place?: string }>(
      'SELECT place FROM record_place WHERE collection = ? AND record_id = ?',
      [collection, id],
    )
    return row?.place === 'local'
  }

  async markLocalAsync(collection: string, id: string): Promise<void> {
    await this.store.sql.execute(
      `INSERT INTO record_place (collection, record_id, place) VALUES (?, ?, 'local')
       ON CONFLICT(collection, record_id) DO UPDATE SET place = 'local'`,
      [collection, id],
    )
  }

  /** @deprecated Prefer `getCloudBridgePort(ctx)` (registered only by `@biu/host-account/desktop-cloud-link`). */
  workspaceLocation(workspaceId: string): 'device' | 'cloud' {
    if (getRuntimePolicy().hostMode === 'cloud') return 'cloud'
    return getCloudBridgePort(this.ctx)?.workspaceLocation(workspaceId) ?? 'device'
  }

  /** @deprecated Prefer `getCloudBridgePort(ctx)?.configuredCloudOrigin()`. */
  configuredCloudOrigin(): string {
    return getCloudBridgePort(this.ctx)?.configuredCloudOrigin() ?? ''
  }

  /** @deprecated Prefer `getCloudBridgePort(ctx)?.setConfiguredCloudOrigin()`. */
  setConfiguredCloudOrigin(raw: string): string {
    const bridge = getCloudBridgePort(this.ctx)
    if (!bridge) throw new CollabError('服务端不能配置远程云端地址', 400)
    return bridge.setConfiguredCloudOrigin(raw)
  }

  /** @deprecated Prefer `getCloudBridgePort(ctx)?.cloudConnection()`. */
  cloudConnection(localAccountId: string): CloudConnectionPort | null {
    return getCloudBridgePort(this.ctx)?.cloudConnection(localAccountId) ?? null
  }

  /** @deprecated Prefer `getCloudBridgePort(ctx)?.linkedCloud()`. */
  linkedCloud(localAccountId?: string) {
    return getCloudBridgePort(this.ctx)?.linkedCloud(localAccountId) ?? null
  }

  /** @deprecated Prefer `getCloudBridgePort(ctx)?.resolveCloudTarget()`. */
  resolveCloudTarget(workspaceId = '', localAccountId?: string) {
    return getCloudBridgePort(this.ctx)?.resolveCloudTarget(workspaceId, localAccountId) ?? null
  }

  /** @deprecated Prefer `getCloudBridgePort(ctx)?.markCloudWorkspace()`. */
  markCloudWorkspace(workspaceId: string) {
    getCloudBridgePort(this.ctx)?.markCloudWorkspace(workspaceId)
  }

  /** @deprecated Prefer `getCloudBridgePort(ctx)?.purgeWorkspaceCache()`. */
  purgeWorkspaceCache(workspaceId: string) {
    getCloudBridgePort(this.ctx)?.purgeWorkspaceCache?.(workspaceId)
  }
}
