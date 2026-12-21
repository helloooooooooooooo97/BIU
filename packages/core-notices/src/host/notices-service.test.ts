import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { apply } from './notices-service.ts'

test('notices plugin registers /notices when database is present', async () => {
  const ctx = new Context()
  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  const paths: string[] = []
  const routes = new Map<string, (route: { json: () => Promise<unknown>; send: (status: number, body: unknown) => void }) => Promise<void>>()
  const accountEvents: Array<{ accountId: string; type: string }> = []
  const workspaceBroadcasts: Array<{ type: string }> = []
  class DatabaseStub extends Service {
    constructor(c: Context) {
      super(c, 'database')
    }
    register(spec: { path: string }) {
      paths.push(spec.path)
    }
  }
  class HttpStub extends Service {
    constructor(c: Context) {
      super(c, 'http')
    }
    route(
      _method: string,
      pattern: string,
      handler: (route: { json: () => Promise<unknown>; send: (status: number, body: unknown) => void }) => Promise<void>,
    ) {
      routes.set(pattern, handler)
    }
    broadcastAccount(accountId: string, type: string) {
      accountEvents.push({ accountId, type })
    }
    broadcast(type: string) {
      workspaceBroadcasts.push({ type })
    }
  }
  ctx.provide('sqlDriver')
  ctx.set('sqlDriver', driver as never)
  new DatabaseStub(ctx)
  new HttpStub(ctx)
  try {
    await ctx.plugin({ apply })
    assert.equal(paths.includes('/notices'), true)
    assert.equal(routes.has('/api/db/notices/clear'), true)
    assert.equal(routes.has('/api/db/notices/read-all'), true)
    assert.equal(routes.has('/api/db/notices/notify'), true)

    const notifyHandler = routes.get('/api/db/notices/notify')!
    let reply: { status: number; body: Record<string, unknown> } | null = null
    await notifyHandler({
      json: async () => ({ title: 'CLI 通知', body: 'ok', level: 'success', channel: 'inbox' }),
      send: (status, body) => {
        reply = { status, body: body as Record<string, unknown> }
      },
    })
    assert.equal(reply!.status, 200)
    assert.equal(reply!.body.ok, true)
    assert.equal(reply!.body.level, 'success')
    assert.equal(reply!.body.channel, 'inbox')

    await notifyHandler({
      json: async () => ({ title: '   ' }),
      send: (status, body) => {
        reply = { status, body: body as Record<string, unknown> }
      },
    })
    assert.equal(reply!.status, 400)
    assert.match(String(reply!.body.error), /non-empty title/)

    const svc = ctx.get('notices')
    assert.ok(svc)
    accountEvents.length = 0
    workspaceBroadcasts.length = 0
    await svc.pushAsync({ kind: 'channel', title: '@了你', sourceKey: 'channel-mention:c1', accountId: 'acct-bob', workspaceId: 'ws-1' })
    assert.deepEqual(accountEvents, [{ accountId: 'acct-bob', type: 'notices/change' }])
    assert.deepEqual(workspaceBroadcasts, [], 'account-scoped notice push must not double-broadcast database channel')
  } finally {
    await driver.close()
  }
})
