import { Service, type Context } from 'cordis'
import { dataPath } from '@biu/host-storage/data-dir'
import { isVitestRuntime } from '@biu/host-runtime/env'
import { currentTenantScope, dataHome } from '@biu/host-runtime/data-paths'
import { getHttpPort, getSqlDriverPort, type SqlDriverPort } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { noticesCollection } from './notices-collection.ts'
import { attachAgentStateNotifier } from './agent-state-notifier.ts'
import { NoticesStore, type NoticeInput, type NoticesStoreOpenOptions } from './notices-store.ts'
import { dispatchNotice, registerNoticeTools } from './notices-tools.ts'

export type NoticeToastLevel = 'info' | 'success' | 'warning' | 'error'

export type NoticeToastPayload = {
  id: string
  title: string
  body?: string
  level: NoticeToastLevel
  href?: string
  durationMs: number
  createdAt: number
  agentId?: string
  silentIfFocused?: boolean
}

export class NoticesService extends Service {
  store = new NoticesStore()

  constructor(ctx: Context) {
    super(ctx, 'notices')
    const attachOptions = (driver: SqlDriverPort): NoticesStoreOpenOptions | undefined =>
      !driver.isDistributed && !isVitestRuntime() && getRuntimeCapabilities().allowLocalDiskState
        ? { legacyJsonPath: dataPath(dataHome(), 'notices.json') }
        : undefined
    const initialDriver = getSqlDriverPort(ctx)
    if (initialDriver) {
      this.store.attachSqlDriver(initialDriver, attachOptions(initialDriver))
    }
    ctx.inject(['sqlDriver'], (inner) => {
      const driver = getSqlDriverPort(inner)
      if (!driver) return
      this.store.attachSqlDriver(driver, attachOptions(driver))
      return () => {
        if (this.store.sqlDriverPort() === driver) {
          this.store.attachSqlDriver(null)
        }
      }
    })
    ctx.effect(() => {
      const watcher = attachAgentStateNotifier(ctx, this)
      return () => {
        watcher.dispose()
      }
    }, 'notices.agent-state-notify')
    ctx.effect(() => () => {
      this.store.dispose()
    }, 'notices.store-dispose')
    ctx.inject(['database'], (inner) => {
      inner.database.register(noticesCollection(this.store))
    })
    ctx.inject(['tools'], (inner) => {
      registerNoticeTools(inner, this)
    })
    ctx.inject(['http'], (inner) => {
      inner.http.route('POST', '/api/db/notices/clear', async (route: { send: (status: number, body: unknown) => void }) => {
        route.send(200, { ok: true, cleared: await this.clearAsync() })
      })
      inner.http.route('POST', '/api/db/notices/read-all', async (route: { send: (status: number, body: unknown) => void }) => {
        route.send(200, { ok: true, marked: await this.markAllReadAsync() })
      })
      inner.http.route(
        'POST',
        '/api/db/notices/notify',
        async (route: { json: () => Promise<unknown>; send: (status: number, body: unknown) => void }) => {
          try {
            const raw = await route.json()
            const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
            route.send(200, await dispatchNotice(this, body))
          } catch (error) {
            route.send(400, { error: error instanceof Error ? error.message : String(error) })
          }
        },
      )
    })
  }

  openSqlDriver(driver: SqlDriverPort | null, options?: NoticesStoreOpenOptions) {
    this.store.attachSqlDriver(driver, options)
    return this
  }

  setSqlDriver(driver: SqlDriverPort | null, options?: NoticesStoreOpenOptions) {
    this.store.attachSqlDriver(driver, options)
    return this
  }

  async pushAsync(input: NoticeInput) {
    const row = await this.store.pushAsync(input)
    if (row) this.bump(row.workspaceId, row.accountId)
    return row
  }

  push(input: NoticeInput) {
    return this.pushAsync(input).catch((err) => {
      console.warn('[notices-service] async push failed', err)
      return null
    })
  }

  async updateBySourceAsync(
    sourceKey: string,
    workspaceId: string,
    updater: Parameters<NoticesStore['updateBySourceAsync']>[2],
  ) {
    const touched = await this.store.updateBySourceAsync(sourceKey, workspaceId, updater)
    const seen = new Set<string>()
    for (const target of touched) {
      const k = `${target.workspaceId}\0${target.accountId}`
      if (seen.has(k)) continue
      seen.add(k)
      this.bump(target.workspaceId, target.accountId)
    }
    return touched.length
  }

  updateBySource(
    sourceKey: string,
    workspaceId: string,
    updater: Parameters<NoticesStore['updateBySourceAsync']>[2],
  ) {
    void this.updateBySourceAsync(sourceKey, workspaceId, updater).catch((err) => {
      console.warn('[notices-service] async updateBySource failed', err)
    })
    return 0
  }

  async markSourceReadAsync(sourceKey: string) {
    const n = await this.store.markSourceReadAsync(sourceKey)
    if (n) this.bump()
    return n
  }

  markSourceRead(sourceKey: string) {
    return this.markSourceReadAsync(sourceKey).catch((err) => {
      console.warn('[notices-service] async markSourceRead failed', err)
      return 0
    })
  }

  async markAllReadAsync() {
    const n = await this.store.markAllReadAsync()
    if (n) this.bump()
    return n
  }

  markAllRead() {
    void this.markAllReadAsync().catch((err) => {
      console.warn('[notices-service] async markAllRead failed', err)
    })
    return 0
  }

  async clearAsync() {
    const n = await this.store.clearAsync()
    if (n) this.bump()
    return n
  }

  clear() {
    void this.clearAsync().catch((err) => {
      console.warn('[notices-service] async clear failed', err)
    })
    return 0
  }

  emitToast(payload: NoticeToastPayload, targetWorkspaceId?: string, targetAccountId?: string) {
    const scope = currentTenantScope()
    const workspaceId = (targetWorkspaceId ?? scope.workspaceId).trim()
    const accountId = (targetAccountId ?? scope.accountId).trim()
    const http = getHttpPort(this.ctx)
    const eventPayload = {
      ...payload,
      ...(workspaceId ? { workspaceId } : {}),
    }
    if (accountId && http?.broadcastAccount) {
      http.broadcastAccount(accountId, 'ui/toast', eventPayload)
    } else {
      http?.broadcast?.('ui/toast', eventPayload, workspaceId || undefined, accountId || undefined)
    }
  }

  private bump(targetWorkspaceId?: string, targetAccountId?: string) {
    // /notices 已显式绕过 DatabaseService.visibleCache，禁止因个人通知清空全空间列表缓存
    const scope = currentTenantScope()
    const workspaceId = (targetWorkspaceId ?? scope.workspaceId).trim()
    const accountId = (targetAccountId ?? scope.accountId).trim()
    const http = getHttpPort(this.ctx)
    const noticeEvent = { ts: Date.now(), ...(workspaceId ? { workspaceId } : {}) }
    if (accountId && http?.broadcastAccount) {
      http.broadcastAccount(accountId, 'notices/change', noticeEvent)
    } else {
      http?.broadcast?.('notices/change', noticeEvent, workspaceId || undefined, accountId || undefined)
    }
  }
}

export const name = 'core-notices'

export function apply(ctx: Context) {
  new NoticesService(ctx)
}

declare module 'cordis' {
  interface Context {
    notices: NoticesService
  }
}
