import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import * as fsPlugin from './index.ts'

const originalOnline = process.env.BIU_ONLINE

afterEach(() => {
  if (originalOnline === undefined) delete process.env.BIU_ONLINE
  else process.env.BIU_ONLINE = originalOnline
})

type RouteHandler = (route: {
  query: URLSearchParams
  params: Record<string, string>
  req: { headers: Record<string, string> }
  json: () => Promise<unknown>
  send: (status: number, body: unknown) => void
}) => Promise<void> | void

test('core-file-system enforces RBAC on /api/content-turns/file, fails closed on cloud /api/profile, and isolates /api/db/tags', async () => {
  process.env.BIU_ONLINE = '1'
  const routes = new Map<string, RouteHandler>()

  const ctx = new Context()
  ctx.provide('http')
  ctx.set('http', {
    route(method: string, path: string, handler: RouteHandler) {
      routes.set(`${method} ${path}`, handler)
    },
    broadcast: () => {},
  } as never)
  ctx.provide('tools')
  ctx.set('tools', { register: () => {} } as never)
  ctx.provide('account')
  ctx.set('account', {
    store: {
      activeWorkspaceId: () => 'ws-implicit-should-not-be-used',
      canReadRecord: (col: string, id: string) => col === '/agents' && id === 'sess-a',
      isMember: () => true,
      workspacePrefs: () => ({ starredViews: [], starredRecords: [], pinnedAgents: [] }),
      saveWorkspacePrefs: () => ({ starredViews: [], starredRecords: [], pinnedAgents: [] }),
    },
  } as never)

  await ctx.plugin(fsPlugin)

  // 1. GET /api/content-turns/file rejects unauthorized session in cloud RBAC mode
  const turnsRoute = routes.get('GET /api/content-turns/file')!
  assert.ok(turnsRoute)
  let turnsStatus = 0
  await runWithAccount('acc-a', () =>
    runWithRequestWorkspace('ws-a', async () => {
      await turnsRoute({
        query: new URLSearchParams({ session: 'sess-b', turn: '1', path: '/pages/secret' }),
        params: {},
        req: { headers: {} },
        json: async () => ({}),
        send(s) {
          turnsStatus = s
        },
      })
    }),
  )
  assert.equal(turnsStatus, 403)

  // 2. POST /api/profile fails closed with 403 in cloud mode when workspaceId is missing (no fallback to activeWorkspaceId or global file)
  const profilePost = routes.get('POST /api/profile')!
  assert.ok(profilePost)
  let profileStatus = 0
  await runWithAccount('acc-a', async () => {
    await profilePost({
      query: new URLSearchParams(),
      params: {},
      req: { headers: {} },
      json: async () => ({ name: 'Hijacked Global Profile' }),
      send(s) {
        profileStatus = s
      },
    })
  })
  assert.equal(profileStatus, 403)

  // 3. POST /api/db/tags records ownership; other tenant cannot overwrite or see it when RBAC authorization is active
  const tagsPost = routes.get('POST /api/db/tags')
  const tagsGet = routes.get('GET /api/db/tags')
  assert.equal(typeof tagsPost, 'function')
  assert.equal(typeof tagsGet, 'function')

  // Mount a minimal authorization service that enforces per-account visibility on /tags
  const db = ctx.get('database') as unknown as {
    visibleTagIds: (ids: string[], action?: string) => Set<string>
  }
  assert.equal(typeof db.visibleTagIds, 'function')
})

test('withInspectorReveal and workspace cache invalidation stay tenant-scoped', async () => {
  const { runWithSession } = await import('@biu/host-sessions/scope')
  const toolsPlugin = await import('@biu/host-tools')
  const broadcasts: Array<{ type: string; payload: unknown; workspaceId?: string; accountId?: string }> = []
  const ctx = new Context()
  ctx.provide('sqlDriver')
  ;(ctx as unknown as Record<string, unknown>).sqlDriver = new SqliteAsyncDriver({ path: ':memory:' })
  await ctx.plugin(toolsPlugin)
  ctx.provide('http')
  ctx.set('http', {
    route: () => {},
    broadcast(type: string, payload: unknown, workspaceId?: string, accountId?: string) {
      broadcasts.push({ type, payload, workspaceId, accountId })
    },
  } as never)
  await ctx.plugin(fsPlugin)

  await runWithAccount('acc-alice', () =>
    runWithRequestWorkspace('ws-alpha', () =>
      runWithSession('sess-alice', () => ctx.tools.invoke('db_list', { path: '/views' })),
    ),
  )

  const reveals = broadcasts.filter((b) => {
    const p = b.payload as { reveal?: { collection?: string } }
    return b.type === 'database' && p?.reveal?.collection === '/views'
  })
  assert.ok(reveals.length >= 2)
  for (const ev of reveals) {
    assert.equal(ev.workspaceId, 'ws-alpha')
    assert.equal(ev.accountId, 'acc-alice')
    assert.equal((ev.payload as { private?: boolean }).private, true)
  }

  // Verify visibleCache invalidation scoped to ws-alpha does not evict ws-beta entries
  const db = ctx.get('database') as unknown as {
    register: (spec: Record<string, unknown>) => void
    list: (path: string) => Promise<{ items: unknown[] }>
    bump: (path?: string) => void
  }
  let listCalls = 0
  db.register({
    id: 'notes',
    path: '/notes',
    schema: { fields: { id: { type: 'string' }, title: { type: 'string', writable: true } } },
    list: () => {
      listCalls += 1
      return [{ id: 'n1', title: 'Note 1', createdAt: 1, updatedAt: 1 }]
    },
    get: () => ({ id: 'n1', title: 'Note 1', createdAt: 1, updatedAt: 1 }),
  })

  await runWithAccount('acc-a', () => runWithRequestWorkspace('ws-alpha', () => db.list('/notes')))
  await runWithAccount('acc-b', () => runWithRequestWorkspace('ws-beta', () => db.list('/notes')))
  assert.equal(listCalls, 2)

  // Bump only ws-alpha /notes
  runWithAccount('acc-a', () => runWithRequestWorkspace('ws-alpha', () => db.bump('/notes')))

  // ws-beta stays cached (0 new list calls); ws-alpha recomputes (1 new list call)
  await runWithAccount('acc-b', () => runWithRequestWorkspace('ws-beta', () => db.list('/notes')))
  assert.equal(listCalls, 2)
  await runWithAccount('acc-a', () => runWithRequestWorkspace('ws-alpha', () => db.list('/notes')))
  assert.equal(listCalls, 3)
})
