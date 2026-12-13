import { Service, type Context } from 'cordis'
import { biuSqlitePath, dataPath } from '@biu/host-storage/data-dir'
import { isPostgresDatabaseUrl } from '@biu/host-storage/sql-driver'
import { currentTenantScope, dataHome } from '@biu/host-runtime/data-paths'
import { getHttpPort, getSqlDriverPort } from '@biu/host-runtime/ports'
import { noticesCollection } from './notices-collection.ts'
import { NoticesStore, type NoticeInput, type NoticesStoreOpenOptions } from './notices-store.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

export class NoticesService extends Service {
  store = new NoticesStore()

  constructor(ctx: Context) {
    super(ctx, 'notices')
    const initialDriver = getSqlDriverPort(ctx)
    if (initialDriver) {
      this.store.attachSqlDriver(initialDriver)
    }
    ctx.inject(['sqlDriver'], (inner) => {
      const driver = getSqlDriverPort(inner)
      if (!driver) return
      this.store.attachSqlDriver(driver)
      return () => {
        if (this.store.hasSqlDriver()) {
          this.store.attachSqlDriver(null)
        }
      }
    })
    ctx.effect(() => () => {
      this.store.dispose()
    }, 'notices.store-dispose')
    ctx.inject(['database'], (inner) => {
      inner.database.register(noticesCollection(this.store))
    })
    ctx.inject(['http'], (inner) => {
      inner.http.route('POST', '/api/db/notices/clear', async (route: { send: (status: number, body: unknown) => void }) => {
        route.send(200, { ok: true, cleared: await this.clearAsync() })
      })
      inner.http.route('POST', '/api/db/notices/read-all', async (route: { send: (status: number, body: unknown) => void }) => {
        route.send(200, { ok: true, marked: await this.markAllReadAsync() })
      })
    })
  }

  open(target?: string | DatabaseSync, options?: NoticesStoreOpenOptions) {
    if (this.store.hasSqlDriver() && typeof target !== 'object') {
      return this
    }
    this.store.open(target, options)
    return this
  }

  async pushAsync(input: NoticeInput) {
    const row = await this.store.pushAsync(input)
    if (row) this.bump(row.workspaceId, row.accountId)
    return row
  }

  push(input: NoticeInput) {
    if (this.store.hasSqlDriver()) {
      return this.pushAsync(input).catch((err) => {
        console.warn('[notices-service] async push failed', err)
        return null
      })
    }
    const row = this.store.push(input)
    if (row) this.bump(row.workspaceId, row.accountId)
    return row
  }

  async updateBySourceAsync(
    sourceKey: string,
    workspaceId: string,
    updater: Parameters<NoticesStore['updateBySource']>[2],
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
    updater: Parameters<NoticesStore['updateBySource']>[2],
  ) {
    if (this.store.hasSqlDriver()) {
      void this.updateBySourceAsync(sourceKey, workspaceId, updater).catch((err) => {
        console.warn('[notices-service] async updateBySource failed', err)
      })
      return 0
    }
    const touched = this.store.updateBySource(sourceKey, workspaceId, updater)
    const seen = new Set<string>()
    for (const target of touched) {
      const k = `${target.workspaceId}\0${target.accountId}`
      if (seen.has(k)) continue
      seen.add(k)
      this.bump(target.workspaceId, target.accountId)
    }
    return touched.length
  }

  async markSourceReadAsync(sourceKey: string) {
    const n = await this.store.markSourceReadAsync(sourceKey)
    if (n) this.bump()
    return n
  }

  markSourceRead(sourceKey: string) {
    if (this.store.hasSqlDriver()) {
      return this.markSourceReadAsync(sourceKey).catch((err) => {
        console.warn('[notices-service] async markSourceRead failed', err)
        return 0
      })
    }
    const n = this.store.markSourceRead(sourceKey)
    if (n) this.bump()
    return n
  }

  async markAllReadAsync() {
    const n = await this.store.markAllReadAsync()
    if (n) this.bump()
    return n
  }

  markAllRead() {
    if (this.store.hasSqlDriver()) {
      void this.markAllReadAsync().catch((err) => {
        console.warn('[notices-service] async markAllRead failed', err)
      })
      return 0
    }
    const n = this.store.markAllRead()
    if (n) this.bump()
    return n
  }

  async clearAsync() {
    const n = await this.store.clearAsync()
    if (n) this.bump()
    return n
  }

  clear() {
    if (this.store.hasSqlDriver()) {
      void this.clearAsync().catch((err) => {
        console.warn('[notices-service] async clear failed', err)
      })
      return 0
    }
    const n = this.store.clear()
    if (n) this.bump()
    return n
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
  const service = new NoticesService(ctx)
  if (!service.store.hasSqlDriver() && !isPostgresDatabaseUrl(process.env.BIU_DATABASE_URL)) {
    service.open(
      process.env.VITEST ? ':memory:' : biuSqlitePath(),
      process.env.VITEST ? undefined : { legacyJsonPath: dataPath(dataHome(), 'notices.json') },
    )
  }
}

declare module 'cordis' {
  interface Context {
    notices: NoticesService
  }
}
