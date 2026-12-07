import { Service, type Context } from 'cordis'
import { biuSqlitePath, dataPath } from '@biu/host-storage/data-dir'
import { currentTenantScope, dataHome } from '@biu/host-runtime/data-paths'
import { getHttpPort } from '@biu/host-runtime/ports'
import { noticesCollection } from './notices-collection.ts'
import { NoticesStore, type NoticeInput, type NoticesStoreOpenOptions } from './notices-store.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

export class NoticesService extends Service {
  store = new NoticesStore()

  constructor(ctx: Context) {
    super(ctx, 'notices')
    ctx.effect(() => () => {
      this.store.dispose()
    }, 'notices.store-dispose')
    ctx.inject(['database'], (inner) => {
      inner.database.register(noticesCollection(this.store))
    })
    ctx.inject(['http'], (inner) => {
      inner.http.route('POST', '/api/db/notices/clear', (route: { send: (status: number, body: unknown) => void }) => {
        route.send(200, { ok: true, cleared: this.clear() })
      })
      inner.http.route('POST', '/api/db/notices/read-all', (route: { send: (status: number, body: unknown) => void }) => {
        route.send(200, { ok: true, marked: this.markAllRead() })
      })
    })
  }

  open(target?: string | DatabaseSync, options?: NoticesStoreOpenOptions) {
    this.store.open(target, options)
    return this
  }

  push(input: NoticeInput) {
    const row = this.store.push(input)
    if (row) this.bump(row.workspaceId, row.accountId)
    return row
  }

  updateBySource(
    sourceKey: string,
    workspaceId: string,
    updater: Parameters<NoticesStore['updateBySource']>[2],
  ) {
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

  markSourceRead(sourceKey: string) {
    const n = this.store.markSourceRead(sourceKey)
    if (n) this.bump()
    return n
  }

  markAllRead() {
    const n = this.store.markAllRead()
    if (n) this.bump()
    return n
  }

  clear() {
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
  new NoticesService(ctx).open(
    process.env.VITEST ? ':memory:' : biuSqlitePath(),
    process.env.VITEST ? undefined : { legacyJsonPath: dataPath(dataHome(), 'notices.json') },
  )
}

declare module 'cordis' {
  interface Context {
    notices: NoticesService
  }
}
