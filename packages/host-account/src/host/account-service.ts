import { Service, type Context } from 'cordis'
import { biuSqlitePath } from '@biu/host-storage/data-dir'
import { openAndMigrateBiu } from '@biu/host-storage/migrate'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import {
  getCloudBridgePort,
  getObservabilityPort,
  type AccountServicePort,
  type CloudConnectionPort,
  type ObservabilityPort,
} from '@biu/host-runtime/ports'
import { emitTenantRevoked } from '@biu/host-runtime/tenant-state'
import { CollabError, CollabStore } from './store.ts'
import type { AuthorizationService } from './authorization.ts'
import { workspaceMembersCollection } from './workspace-members-collection.ts'

export type AccountConfig = { sqlitePath?: string }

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
        this.store.flushLastSeenUpdates()
        this.store.closeWorkspaceShards?.()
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
        obs.registerCacheStat('account.accountBasicCache', () => this.store.getAccountBasicCacheStats()),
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
