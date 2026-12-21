import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { apply, noticesCollection } from './index.ts'

test('notify tool lets agents push notifications and toasts while /notices UI stays create=false', async () => {
  const ctx = new Context()
  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  const registeredTools = new Map<string, { execute: (args: Record<string, unknown>) => Promise<unknown> }>()
  const registeredCollections: Array<{ path: string; records?: { create?: boolean } }> = []
  const accountEvents: Array<{ accountId: string; type: string; payload: Record<string, unknown> }> = []

  class DatabaseStub extends Service {
    constructor(c: Context) {
      super(c, 'database')
    }
    register(spec: { path: string; records?: { create?: boolean } }) {
      registeredCollections.push(spec)
    }
  }
  class HttpStub extends Service {
    constructor(c: Context) {
      super(c, 'http')
    }
    route() {}
    broadcastAccount(accountId: string, type: string, payload: Record<string, unknown>) {
      accountEvents.push({ accountId, type, payload })
    }
    broadcast() {}
  }
  class ToolsStub extends Service {
    constructor(c: Context) {
      super(c, 'tools')
    }
    register(spec: { name: string; execute: (args: Record<string, unknown>) => Promise<unknown> }) {
      registeredTools.set(spec.name, spec)
    }
  }

  ctx.provide('sqlDriver')
  ctx.set('sqlDriver', driver as never)
  new DatabaseStub(ctx)
  new HttpStub(ctx)
  new ToolsStub(ctx)

  try {
    await ctx.plugin({ apply })
    const svc = ctx.get('notices')
    assert.ok(svc)

    // Frontend /notices collection must NOT expose a "Create" button
    const spec = noticesCollection(svc.store)
    assert.equal(spec.records?.create, false)
    assert.equal(registeredCollections.find((c) => c.path === '/notices')?.records?.create, false)

    const notifyTool = registeredTools.get('notify')
    assert.ok(notifyTool, 'notify tool should be registered on ctx.tools')

    await runWithAccount('acct-alice', () =>
      runWithRequestWorkspace('ws-1', async () => {
        // Default channel="both": writes inbox + emits toast
        const bothRes = (await notifyTool.execute({
          title: '构建完成',
          body: 'dist 已就绪',
          level: 'success',
          href: '/pages/abc123',
        })) as Record<string, unknown>
        assert.equal(bothRes.ok, true)
        assert.equal(bothRes.channel, 'both')
        assert.equal(bothRes.level, 'success')
        assert.ok(typeof bothRes.noticeId === 'string')

        const rowsAfterBoth = await svc.store.listAsync()
        assert.equal(rowsAfterBoth.length, 1)
        assert.equal(rowsAfterBoth[0]?.title, '构建完成')
        assert.equal(rowsAfterBoth[0]?.href, '/pages/abc123')
        assert.ok(accountEvents.some((e) => e.accountId === 'acct-alice' && e.type === 'notices/change'))
        const toastEvt = accountEvents.find((e) => e.accountId === 'acct-alice' && e.type === 'ui/toast')
        assert.ok(toastEvt)
        assert.equal(toastEvt.payload.title, '构建完成')
        assert.equal(toastEvt.payload.level, 'success')
        assert.equal(toastEvt.payload.href, '/pages/abc123')

        // channel="toast": emits toast only, does NOT add inbox row; strips unsafe href
        accountEvents.length = 0
        const toastOnly = (await notifyTool.execute({
          title: '仅轻提示',
          channel: 'toast',
          level: 'warning',
          href: 'javascript:alert(1)',
        })) as Record<string, unknown>
        assert.equal(toastOnly.ok, true)
        assert.equal(toastOnly.noticeId, undefined)
        assert.equal((await svc.store.listAsync()).length, 1)
        assert.equal(accountEvents.length, 1)
        assert.equal(accountEvents[0]?.type, 'ui/toast')
        assert.equal(accountEvents[0]?.payload.href, undefined)

        // channel="inbox": writes inbox only, does NOT emit toast
        accountEvents.length = 0
        const inboxOnly = (await notifyTool.execute({
          title: '仅收件箱',
          channel: 'inbox',
          kind: 'task',
        })) as Record<string, unknown>
        assert.equal(inboxOnly.ok, true)
        assert.ok(typeof inboxOnly.noticeId === 'string')
        assert.equal((await svc.store.listAsync()).length, 2)
        assert.equal(accountEvents.some((e) => e.type === 'ui/toast'), false)
        assert.equal(accountEvents.some((e) => e.type === 'notices/change'), true)
      }),
    )
  } finally {
    await driver.close()
  }
})
