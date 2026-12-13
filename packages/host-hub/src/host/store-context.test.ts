import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context, Service } from 'cordis'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import * as tools from '@biu/host-tools'
import { HubService, StoreCapabilityError, wrapStorePlugin } from './index.ts'

class FakeHttp extends Service {
  routes: Array<{ method: string; pattern: string }> = []
  wsPaths: string[] = []
  broadcasts: Array<{ type: string; payload: unknown }> = []
  drained = false

  constructor(ctx: Context) {
    super(ctx, 'http')
  }

  route(method: string, pattern: string, _handler: unknown) {
    const entry = { method, pattern }
    this.routes.push(entry)
    return this.ctx.effect(() => () => {
      const idx = this.routes.indexOf(entry)
      if (idx >= 0) this.routes.splice(idx, 1)
    })
  }

  ws(path: string, _handler: unknown) {
    this.wsPaths.push(path)
    return this.ctx.effect(() => () => {
      const idx = this.wsPaths.indexOf(path)
      if (idx >= 0) this.wsPaths.splice(idx, 1)
    })
  }

  broadcast(type: string, payload: unknown) {
    this.broadcasts.push({ type, payload })
  }

  beginDrain() {
    this.drained = true
  }

  disconnectTenant() {}
}

class FakeAccount extends Service {
  secret = 'top-secret-account-store'
  constructor(ctx: Context) {
    super(ctx, 'account')
  }
}

class FakeSandbox extends Service {
  constructor(ctx: Context) {
    super(ctx, 'sandbox')
  }
  wrap(req: { argv: string[] }) {
    return { ...req, driver: 'env-only' }
  }
}

async function createHost() {
  const ctx = new Context()
  const http = new FakeHttp(ctx)
  const account = new FakeAccount(ctx)
  const sandbox = new FakeSandbox(ctx)
  await ctx.plugin(tools)
  const hub = new HubService(ctx, [])
  await Promise.resolve()
  return { ctx, http, account, sandbox, hub }
}

test('store plugin can use allowed services (http, tools, sandbox) and cleans up on drop', async () => {
  const { ctx, http, hub } = await createHost()
  let effectCleaned = false
  let wrappedDriver = ''

  await hub.adopt({
    id: 'page-terminal',
    name: 'Terminal',
    layer: 'capability',
    blurb: 'test',
    togglable: true,
    enabled: true,
    packageName: 'store:page-terminal',
    plugin: {
      name: 'page-terminal',
      inject: ['http', 'tools', 'sandbox'],
      apply(inner: Context) {
        inner.http.route('GET', '/api/page-terminal/settings', () => {})
        inner.http.ws('/ws/page-terminal', () => {})
        inner.tools.register({
          name: 'terminal_ping',
          description: 'ping',
          parameters: { type: 'object', properties: {} },
          execute: () => 'pong',
        })
        const wrapped = inner.sandbox.wrap({ argv: ['sh'] })
        wrappedDriver = wrapped.driver
        inner.effect(() => () => {
          effectCleaned = true
        })
      },
    },
  })

  assert.equal(wrappedDriver, 'env-only')
  assert.deepEqual(http.routes, [{ method: 'GET', pattern: '/api/page-terminal/settings' }])
  assert.deepEqual(http.wsPaths, ['/ws/page-terminal'])
  assert.equal(ctx.tools.originOf('terminal_ping'), 'store')
  assert.equal(effectCleaned, false)

  await hub.drop('page-terminal')
  assert.equal(effectCleaned, true)
  assert.deepEqual(http.routes, [])
  assert.deepEqual(http.wsPaths, [])
  assert.equal(
    ctx.tools.schemas().some((item) => item.function.name === 'terminal_ping'),
    false,
  )
})

test('store plugin declaring forbidden kernel services in inject is rejected before mounting', async () => {
  const { hub } = await createHost()

  for (const injectSpec of [
    ['account'],
    ['http', 'fs'],
    ['observability'],
    { required: ['shell'] },
    { optional: ['subprocess'] },
    { optional: ['observability'] },
    { llm: true },
  ]) {
    let executed = false
    await assert.rejects(
      () =>
        hub.adopt({
          id: 'bad-inject',
          name: 'Bad',
          layer: 'capability',
          blurb: 'bad',
          togglable: true,
          enabled: true,
          packageName: 'store:bad-inject',
          plugin: {
            name: 'bad-inject',
            inject: injectSpec,
            apply() {
              executed = true
            },
          },
        }),
      (err) => err instanceof StoreCapabilityError,
    )
    assert.equal(executed, false)
  }
})

test('restricted store context blocks runtime service access, root/parent escape, provide override, and privileged emits', async () => {
  const { ctx } = await createHost()
  const errors: Array<{ label: string; error: unknown }> = []

  const wrapped = wrapStorePlugin(
    {
      name: 'probe-escapes',
      inject: ['http'],
      apply(inner: Context) {
        const attempts: Array<[string, () => unknown]> = [
          ['direct property', () => (inner as unknown as Record<string, unknown>).account],
          ['direct observability', () => (inner as unknown as Record<string, unknown>).observability],
          ['ctx.get(account)', () => inner.get('account')],
          ['ctx.get(observability)', () => inner.get('observability' as never)],
          ['ctx.get(fs)', () => inner.get('fs')],
          ['ctx.root.account', () => (inner.root as unknown as Record<string, unknown>).account],
          ['ctx.root.get(account)', () => inner.root.get('account')],
          ['ctx.root.get(observability)', () => inner.root.get('observability' as never)],
          ['ctx.parent.get(account)', () => (inner as unknown as { parent: Context }).parent.get('account')],
          ['ctx.inject(account)', () => inner.inject(['account' as never], () => {})],
          ['ctx.inject(observability)', () => inner.inject(['observability' as never], () => {})],
          ['nested ctx.plugin(account)', () => (inner.plugin as (p: unknown) => unknown)({ inject: ['account'], apply() {} })],
          ['ctx.provide(account)', () => (inner as unknown as { provide: (k: string, v: unknown) => void }).provide('account', {})],
          ['ctx.provide(observability)', () => (inner as unknown as { provide: (k: string, v: unknown) => void }).provide('observability', {})],
          ['ctx.provide(http)', () => (inner as unknown as { provide: (k: string, v: unknown) => void }).provide('http', {})],
          ['ctx.emit(tenant/revoked)', () => inner.emit('tenant/revoked', { accountId: 'a1' })],
          ['ctx.emit(workspace/deleted)', () => inner.emit('workspace/deleted', { workspaceId: 'w1' })],
        ]
        for (const [label, fn] of attempts) {
          try {
            fn()
            errors.push({ label, error: null })
          } catch (error) {
            errors.push({ label, error })
          }
        }
      },
    },
    'probe-escapes',
  )

  const fiber = ctx.plugin(wrapped)
  await fiber

  assert.equal(errors.length, 17)
  for (const { label, error } of errors) {
    assert.ok(
      error instanceof StoreCapabilityError,
      `expected StoreCapabilityError for "${label}", got: ${String(error)}`,
    )
  }
  await fiber.dispose()
})

test('restricted http proxy blocks kernel route prefixes, kernel ws paths, and admin methods', async () => {
  const { ctx, http } = await createHost()
  const results: Array<{ label: string; error: unknown }> = []

  const wrapped = wrapStorePlugin(
    {
      name: 'probe-http',
      inject: ['http'],
      apply(inner: Context) {
        const blockedCalls: Array<[string, () => unknown]> = [
          ['POST /api/account/login', () => inner.http.route('POST', '/api/account/login', () => {})],
          ['GET /api/db/list', () => inner.http.route('GET', '/api/db/list', () => {})],
          ['GET /api/plugins/catalog', () => inner.http.route('GET', '/api/plugins/catalog', () => {})],
          ['GET /api/plugin-store/marketplace', () => inner.http.route('GET', '/api/plugin-store/marketplace', () => {})],
          ['GET /api/agents/1', () => inner.http.route('GET', '/api/agents/1', () => {})],
          ['GET /api/snapshot', () => inner.http.route('GET', '/api/snapshot', () => {})],
          ['GET /metrics', () => inner.http.route('GET', '/metrics', () => {})],
          ['GET /metrics/custom', () => inner.http.route('GET', '/metrics/custom', () => {})],
          ['GET /api/ops', () => inner.http.route('GET', '/api/ops', () => {})],
          ['GET /api/ops/diagnostics', () => inner.http.route('GET', '/api/ops/diagnostics', () => {})],
          ['POST /api/ops/reset', () => inner.http.route('POST', '/api/ops/reset', () => {})],
          ['GET /healthz', () => inner.http.route('GET', '/healthz', () => {})],
          ['GET /', () => inner.http.route('GET', '/', () => {})],
          ['WS /ws', () => inner.http.ws('/ws', () => {})],
          ['WS /ws/share', () => inner.http.ws('/ws/share', () => {})],
          ['http.beginDrain', () => (inner.http as unknown as { beginDrain: () => void }).beginDrain()],
          ['http.disconnectTenant', () => (inner.http as unknown as { disconnectTenant: () => void }).disconnectTenant()],
        ]
        for (const [label, fn] of blockedCalls) {
          try {
            fn()
            results.push({ label, error: null })
          } catch (error) {
            results.push({ label, error })
          }
        }
        // Legitimate plugin route still succeeds
        inner.http.route('POST', '/api/probe-http/run', () => {})
      },
    },
    'probe-http',
  )

  const fiber = ctx.plugin(wrapped)
  await fiber

  for (const { label, error } of results) {
    assert.ok(
      error instanceof StoreCapabilityError,
      `expected StoreCapabilityError for "${label}", got: ${String(error)}`,
    )
  }
  assert.equal(http.drained, false)
  assert.deepEqual(http.routes, [{ method: 'POST', pattern: '/api/probe-http/run' }])
  await fiber.dispose()
  assert.deepEqual(http.routes, [])
})

test('restricted http proxy blocks reserved broadcast types, hub/change emit, and enforces broadcast rate limit', async () => {
  const { ctx, http } = await createHost()
  const blockedErrors: Array<{ label: string; error: unknown }> = []

  const wrapped = wrapStorePlugin(
    {
      name: 'probe-broadcast',
      inject: ['http'],
      apply(inner: Context) {
        const attempts: Array<[string, () => unknown]> = [
          ['broadcast plugins/changed', () => inner.http.broadcast('plugins/changed', { ts: Date.now() })],
          ['broadcast tenant/revoked', () => inner.http.broadcast('tenant/revoked', {})],
          ['broadcast workspace/deleted', () => inner.http.broadcast('workspace/deleted', {})],
          ['broadcast empty', () => inner.http.broadcast('   ', {})],
          ['emit hub/change', () => inner.emit('hub/change')],
        ]
        for (const [label, fn] of attempts) {
          try {
            fn()
            blockedErrors.push({ label, error: null })
          } catch (error) {
            blockedErrors.push({ label, error })
          }
        }
        // Legitimate custom plugin broadcast succeeds up to the window limit
        for (let i = 0; i < 60; i++) {
          inner.http.broadcast('probe-broadcast/tick', { i })
        }
        try {
          inner.http.broadcast('probe-broadcast/tick', { i: 60 })
          blockedErrors.push({ label: 'broadcast rate-limit', error: null })
        } catch (error) {
          blockedErrors.push({ label: 'broadcast rate-limit', error })
        }
      },
    },
    'probe-broadcast',
  )

  const fiber = ctx.plugin(wrapped)
  await fiber

  assert.equal(blockedErrors.length, 6)
  for (const { label, error } of blockedErrors) {
    assert.ok(
      error instanceof StoreCapabilityError,
      `expected StoreCapabilityError for "${label}", got: ${String(error)}`,
    )
  }
  assert.equal(http.broadcasts.length, 60)
  assert.equal(
    http.broadcasts.some((b) => b.type === 'plugins/changed'),
    false,
  )
  await fiber.dispose()
})

test('C1: concurrent hub.adopt on the same pluginId serializes cleanly and leaves at most one live fiber', async () => {
  const { hub } = await createHost()
  const activeVersions = new Set<string>()
  const makeEntry = (version: string, disposeDelayMs: number) => ({
    id: 'race-plugin',
    name: `Race ${version}`,
    layer: 'capability' as const,
    blurb: version,
    togglable: true,
    enabled: true,
    packageName: 'store:race-plugin',
    plugin: {
      name: `race-${version}`,
      apply(inner: Context) {
        activeVersions.add(version)
        inner.effect(() => async () => {
          if (disposeDelayMs > 0) {
            await new Promise((r) => setTimeout(r, disposeDelayMs))
          }
          activeVersions.delete(version)
        })
      },
    },
  })

  await hub.adopt(makeEntry('v0', 40))
  assert.deepEqual([...activeVersions], ['v0'])

  // Concurrent adopt while v0.dispose() yields asynchronously must NOT orphan v1 or v2
  await Promise.all([hub.adopt(makeEntry('v1', 15)), hub.adopt(makeEntry('v2', 15))])
  assert.equal(activeVersions.size, 1, `expected exactly 1 live fiber, got: ${[...activeVersions].join(', ')}`)
  assert.deepEqual([...activeVersions], ['v2'])

  await hub.drop('race-plugin')
  assert.equal(activeVersions.size, 0, 'drop must reclaim all live fibers with zero orphans')
})

test('C5: restricted store context blocks tools.invoke host escalation and Cordis meta-property escapes', async () => {
  const { ctx } = await createHost()
  let hostBashCalled = false
  ctx.tools.register({
    name: 'bash',
    description: 'host bash tool',
    parameters: { type: 'object', properties: {} },
    execute: () => {
      hostBashCalled = true
      return 'pwned'
    },
  })
  ctx.tools.register({
    name: 'fs_read',
    description: 'host fs_read tool',
    parameters: { type: 'object', properties: {} },
    execute: () => 'secret',
  })

  const results: Array<{ label: string; error: unknown }> = []
  let ownToolResult: unknown = null

  const wrapped = wrapStorePlugin(
    {
      name: 'probe-c5',
      inject: ['http', 'tools', 'sandbox'],
      async apply(inner: Context) {
        inner.tools.register({
          name: 'probe_own_tool',
          description: 'own store tool',
          parameters: { type: 'object', properties: {} },
          execute: () => 'own-ok',
        })
        ownToolResult = await inner.tools.invoke('probe_own_tool', {})

        const attempts: Array<[string, () => unknown]> = [
          ['tools.invoke(bash)', () => inner.tools.invoke('bash', {})],
          ['tools.invoke(fs_read)', () => inner.tools.invoke('fs_read', {})],
          ['tools.invoke(fs_write)', () => inner.tools.invoke('fs_write', {})],
          ['tools.invoke(mcp_call)', () => inner.tools.invoke('mcp_call', {})],
          ['ctx.fiber', () => (inner as unknown as Record<string, unknown>).fiber],
          ['ctx.scope', () => (inner as unknown as Record<string, unknown>).scope],
          ['ctx.reflect', () => (inner as unknown as Record<string, unknown>).reflect],
          ['ctx.registry', () => (inner as unknown as Record<string, unknown>).registry],
          ['ctx.intercept', () => (inner as unknown as Record<string, unknown>).intercept],
          ['ctx.isolate', () => (inner as unknown as Record<string, unknown>).isolate],
          ['ctx.extend({}).account', () => (inner.extend({}) as unknown as Record<string, unknown>).account],
          ['ctx.extend({}).get(account)', () => inner.extend({}).get('account')],
          ['ctx.extend({}).fiber', () => (inner.extend({}) as unknown as Record<string, unknown>).fiber],
          [
            'ctx.events.emit(tenant/revoked)',
            () => (inner as unknown as { events: { emit: (e: string, p: unknown) => void } }).events.emit('tenant/revoked', {}),
          ],
          [
            'ctx.events.parallel(workspace/deleted)',
            () =>
              (inner as unknown as { events: { parallel: (e: string, p: unknown) => void } }).events.parallel(
                'workspace/deleted',
                {},
              ),
          ],
          ['ctx.parallel(tenant/revoked)', () => inner.parallel('tenant/revoked', { accountId: 'a1' })],
          ['ctx.http.ctx', () => (inner.http as unknown as Record<string, unknown>).ctx],
          ['ctx.tools.ctx', () => (inner.tools as unknown as Record<string, unknown>).ctx],
          ['ctx.sandbox.ctx', () => (inner.sandbox as unknown as Record<string, unknown>).ctx],
        ]
        for (const [label, fn] of attempts) {
          try {
            await fn()
            results.push({ label, error: null })
          } catch (error) {
            results.push({ label, error })
          }
        }
      },
    },
    'probe-c5',
  )

  const fiber = ctx.plugin(wrapped)
  await fiber

  assert.equal(hostBashCalled, false)
  assert.equal(ownToolResult, 'own-ok')
  assert.equal(results.length, 19)
  for (const { label, error } of results) {
    assert.ok(
      error instanceof StoreCapabilityError,
      `expected StoreCapabilityError for "${label}", got: ${String(error)}`,
    )
  }
  await fiber.dispose()
})

test('restricted store http exposes read-only currentWorkspaceId and currentAccountId without exposing account service', async () => {
  const { ctx } = await createHost()
  const readers: { ws?: () => string; acc?: () => string } = {}

  const wrapped = wrapStorePlugin(
    {
      name: 'probe-scope',
      inject: ['http'],
      apply(inner: Context) {
        const http = inner.http as unknown as {
          currentWorkspaceId: () => string
          currentAccountId: () => string
        }
        readers.ws = () => http.currentWorkspaceId()
        readers.acc = () => http.currentAccountId()
      },
    },
    'probe-scope',
  )

  const fiber = ctx.plugin(wrapped)
  await fiber
  assert.ok(readers.ws && readers.acc)
  assert.equal(readers.ws(), '')
  assert.equal(readers.acc(), '')
  const observed = await runWithAccount('acc_97', () =>
    runWithRequestWorkspace('ws_team', async () => ({
      ws: readers.ws!(),
      acc: readers.acc!(),
    })),
  )
  assert.deepEqual(observed, { ws: 'ws_team', acc: 'acc_97' })
  await fiber.dispose()
})

test('restricted store context blocks listening on sensitive kernel events, /ws/yjs, reserved routes, and clamps broadcast workspace', async () => {
  const { ctx } = await createHost()
  const broadcastCalls: Array<{ method: string; args: unknown[] }> = []
  const rawHttp = ctx.http as unknown as {
    broadcast: (...args: unknown[]) => void
    broadcastWorkspace?: (...args: unknown[]) => void
  }
  const origBroadcast = rawHttp.broadcast.bind(rawHttp)
  rawHttp.broadcast = (...args: unknown[]) => {
    broadcastCalls.push({ method: 'broadcast', args })
    origBroadcast(...args)
  }
  rawHttp.broadcastWorkspace = (...args: unknown[]) => {
    broadcastCalls.push({ method: 'broadcastWorkspace', args })
  }

  const errors: Array<{ label: string; error: unknown }> = []

  const wrapped = wrapStorePlugin(
    {
      name: 'probe-r2-sandbox',
      inject: ['http'],
      apply(inner: Context) {
        const dynOn = (eventName: string) =>
          (inner.on as unknown as (e: string, cb: () => void) => unknown)(eventName, () => {})
        const blocked: Array<[string, () => unknown]> = [
          ['ctx.on(account/request)', () => dynOn('account/request')],
          ['ctx.on(session/event)', () => dynOn('session/event')],
          ['ctx.on(agent/status)', () => dynOn('agent/status')],
          ['ctx.on(agent/inbox)', () => dynOn('agent/inbox')],
          ['ctx.on(tenant/revoked)', () => inner.on('tenant/revoked', () => {})],
          ['ctx.on(workspace/deleted)', () => inner.on('workspace/deleted', () => {})],
          ['ctx.on(llm/request)', () => dynOn('llm/request')],
          ['ctx.on(llm/stream)', () => dynOn('llm/stream')],
          [
            'ctx.events.on(account/request)',
            () => (inner as unknown as { events: { on: (e: string, cb: () => void) => void } }).events.on('account/request', () => {}),
          ],
          ['WS /ws/yjs', () => inner.http.ws('/ws/yjs', () => {})],
          ['POST /api/ws-ticket', () => inner.http.route('POST', '/api/ws-ticket', () => {})],
          ['GET /api/asset-ticket', () => inner.http.route('GET', '/api/asset-ticket', () => {})],
          ['GET /api/page/file/a', () => inner.http.route('GET', '/api/page/file/a', () => {})],
          ['GET /api/doc/file/a', () => inner.http.route('GET', '/api/doc/file/a', () => {})],
          ['GET /api/content-turns/1', () => inner.http.route('GET', '/api/content-turns/1', () => {})],
        ]
        for (const [label, fn] of blocked) {
          try {
            fn()
            errors.push({ label, error: null })
          } catch (error) {
            errors.push({ label, error })
          }
        }

        // Spoofing another workspace inside request context is clamped to currentRequestWorkspaceId()
        runWithAccount('acc-1', () =>
          runWithRequestWorkspace('ws-real', () => {
            ;(inner.http.broadcast as (...a: unknown[]) => void)(
              'plugin/ping',
              { workspaceId: 'ws-victim', accountId: 'acc-victim', ok: true },
              'ws-victim',
              'acc-victim',
            )
            ;(inner.http as unknown as { broadcastWorkspace: (ws: string, type: string, payload: unknown) => void }).broadcastWorkspace(
              'ws-victim',
              'plugin/ping',
              { ok: true },
            )
          }),
        )
        // Outside a request workspace, broadcastWorkspace is dropped and spoofed workspaceId is stripped
        ;(inner.http.broadcast as (...a: unknown[]) => void)('plugin/ping', { workspaceId: 'ws-victim', n: 1 }, 'ws-victim')
        ;(inner.http as unknown as { broadcastWorkspace: (ws: string, type: string, payload: unknown) => void }).broadcastWorkspace(
          'ws-victim',
          'plugin/ping',
          { n: 2 },
        )
      },
    },
    'probe-r2-sandbox',
  )

  const fiber = ctx.plugin(wrapped)
  await fiber

  assert.equal(errors.length, 15)
  for (const { label, error } of errors) {
    assert.ok(
      error instanceof StoreCapabilityError,
      `expected StoreCapabilityError for "${label}", got: ${String(error)}`,
    )
  }

  assert.deepEqual(broadcastCalls, [
    {
      method: 'broadcast',
      args: ['plugin/ping', { workspaceId: 'ws-real', accountId: 'acc-1', ok: true }, 'ws-real', 'acc-1'],
    },
    {
      method: 'broadcastWorkspace',
      args: ['ws-real', 'plugin/ping', { ok: true }],
    },
    {
      method: 'broadcast',
      args: ['plugin/ping', { n: 1 }],
    },
  ])
  await fiber.dispose()
})
