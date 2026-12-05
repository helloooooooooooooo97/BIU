/** @vitest-environment node */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context, Service } from 'cordis'
import { HubService, StoreCapabilityError } from '@biu/host-hub'
import * as toolsPlugin from '@biu/host-tools'
import {
  currentAccountId,
  currentRequestWorkspaceId,
  runWithAccount,
  runWithRequestWorkspace,
} from '@biu/host-plugin-loader/data-dir'
import type { Method, RouteContext, RouteHandler } from '@biu/types/http'
import {
  PluginStoreService,
  PluginWorkerBootTimeoutError,
  PluginWorkerHost,
  buildScrubbedWorkerEnv,
  createWorkerBackedPlugin,
  resolvePluginIsolationMode,
  resolveWorkerResourceLimits,
} from './index.ts'

class TestHttpService extends Service {
  routes: Array<{ method: Method; pattern: string; handler: RouteHandler }> = []
  broadcasts: Array<{ type: string; payload: unknown; workspaceId?: string; accountId?: string }> = []

  constructor(ctx: Context) {
    super(ctx, 'http')
  }

  route(method: Method, pattern: string, handler: RouteHandler) {
    const entry = { method, pattern, handler }
    this.routes.push(entry)
    return () => {
      const idx = this.routes.indexOf(entry)
      if (idx >= 0) this.routes.splice(idx, 1)
    }
  }

  broadcast(type: string, payload: unknown, workspaceId?: string, accountId?: string) {
    this.broadcasts.push({ type, payload, workspaceId, accountId })
  }

  async dispatch(opts: {
    method: Method
    url: string
    params?: Record<string, string>
    headers?: Record<string, string>
    body?: unknown
  }): Promise<{ status: number; body: unknown; headers: Record<string, string> }> {
    const parsed = new URL(opts.url, 'http://localhost')
    const match = this.routes.find((r) => r.method === opts.method && r.pattern === parsed.pathname)
    if (!match) {
      return { status: 404, body: { error: 'not found' }, headers: {} }
    }
    const rawBody =
      opts.body === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(opts.body)
          ? opts.body
          : Buffer.from(typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body), 'utf8')
    let sentStatus = 200
    let sentBody: unknown = undefined
    const resHeaders: Record<string, string> = {}

    const routeCtx = {
      req: {
        method: opts.method,
        url: opts.url,
        headers: opts.headers ?? {},
      },
      res: {
        setHeader(k: string, v: string) {
          resHeaders[k.toLowerCase()] = String(v)
        },
        getHeader(k: string) {
          return resHeaders[k.toLowerCase()]
        },
      },
      params: opts.params ?? {},
      query: parsed.searchParams,
      async bytes() {
        return rawBody
      },
      async json<T = unknown>() {
        return rawBody.length ? (JSON.parse(rawBody.toString('utf8')) as T) : (null as T)
      },
      send(status: number, body: unknown) {
        sentStatus = status
        sentBody = body
      },
    } as unknown as RouteContext

    await match.handler(routeCtx)
    return { status: sentStatus, body: sentBody, headers: resHeaders }
  }
}

class TestDatabaseService extends Service {
  created: Array<{ path: string; content: unknown; accountId: string; workspaceId: string }> = []

  constructor(ctx: Context) {
    super(ctx, 'database')
  }

  list(path: string) {
    return {
      path,
      accountId: currentAccountId(),
      workspaceId: currentRequestWorkspaceId(),
      items: this.created.filter((r) => r.path === path),
    }
  }

  create(path: string, content: unknown) {
    const row = {
      path,
      content,
      accountId: currentAccountId(),
      workspaceId: currentRequestWorkspaceId(),
    }
    this.created.push(row)
    return { ok: true, id: `rec-${this.created.length}`, ...row }
  }
}

class TestNoticesService extends Service {
  pushed: unknown[] = []

  constructor(ctx: Context) {
    super(ctx, 'notices')
  }

  push(input: unknown) {
    this.pushed.push(input)
    return { id: `notice-${this.pushed.length}`, input }
  }
}

class TestSandboxService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'sandbox')
  }

  wrap(req: { argv: string[]; cwd?: string }) {
    return { ...req, driver: 'sandbox-exec' }
  }
}

class TestAccountService extends Service {
  secret = 'host-only-secret'
  constructor(ctx: Context) {
    super(ctx, 'account')
  }
}

const tempDirs: string[] = []
const contextsToDispose: Context[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function createTestHost() {
  const ctx = new Context()
  contextsToDispose.push(ctx)
  const http = new TestHttpService(ctx)
  const database = new TestDatabaseService(ctx)
  const notices = new TestNoticesService(ctx)
  const sandbox = new TestSandboxService(ctx)
  const account = new TestAccountService(ctx)
  await ctx.plugin(toolsPlugin)
  const hub = new HubService(ctx, [])
  await Promise.resolve()
  return { ctx, http, database, notices, sandbox, account, hub }
}

afterEach(async () => {
  while (contextsToDispose.length > 0) {
    const ctx = contextsToDispose.pop()!
    await ctx.fiber.dispose().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

test('resolvePluginIsolationMode and resolveWorkerResourceLimits honor env and builtin policy', () => {
  assert.equal(resolvePluginIsolationMode({ isBuiltin: true, env: { BIU_PLUGIN_ISOLATION: 'worker' } }), 'in-process')
  assert.equal(resolvePluginIsolationMode({ isBuiltin: false, env: { BIU_PLUGIN_ISOLATION: 'worker' } }), 'worker')
  assert.equal(
    resolvePluginIsolationMode({ isBuiltin: false, env: { BIU_PLUGIN_ISOLATION: 'in-process' } }),
    'in-process',
  )
  assert.equal(
    resolvePluginIsolationMode({ isBuiltin: false, env: { BIU_PLUGIN_ISOLATION: 'auto', VITEST: '1' } }),
    'in-process',
  )

  const defaultLimits = resolveWorkerResourceLimits({})
  assert.equal(defaultLimits.maxOldGenerationSizeMb, 128)
  assert.equal(defaultLimits.maxYoungGenerationSizeMb, 32)

  const customLimits = resolveWorkerResourceLimits({ BIU_PLUGIN_WORKER_MAX_HEAP_MB: '256' })
  assert.equal(customLimits.maxOldGenerationSizeMb, 256)
  assert.equal(customLimits.maxYoungGenerationSizeMb, 32)
})

test('isolated worker plugin registers HTTP route + tool, calls database/notices/sandbox via RPC, and preserves tenant ALS scope', async () => {
  const { ctx, http, database, notices, hub } = await createTestHost()
  const dir = await makeTempDir('biu-worker-e2e-')
  const hostFile = join(dir, 'host.js')

  await writeFile(
    hostFile,
    `
export const name = 'demo-worker'
export const inject = ['http', 'tools', 'database', 'notices', 'sandbox']

export function apply(ctx) {
  ctx.http.route('POST', '/api/demo-worker/action', async (route) => {
    const body = await route.json()
    const created = await ctx.database.create('/demo', { title: body.title, tag: route.query.get('tag') })
    const listed = await ctx.database.list('/demo')
    const notice = await ctx.notices.push({ title: 'created ' + body.title })
    const wrapped = await ctx.sandbox.wrap({ argv: ['echo', 'hi'] })
    await ctx.http.broadcast('demo-worker/created', { id: created.id })
    route.res.setHeader('x-worker-plugin', 'demo-worker')
    route.send(201, {
      ok: true,
      created,
      count: listed.items.length,
      accountId: listed.accountId,
      workspaceId: listed.workspaceId,
      noticeId: notice.id,
      driver: wrapped.driver,
      cookieLeaked: route.req.headers.cookie ?? null,
      authLeaked: route.req.headers.authorization ?? null,
      workspaceHeader: route.req.headers['x-biu-workspace'] ?? null,
    })
  })

  ctx.tools.register({
    name: 'worker_greet',
    description: 'Greet from isolated worker thread',
    parameters: {
      type: 'object',
      properties: { who: { type: 'string' } },
      required: ['who'],
    },
    async execute(args) {
      const listed = await ctx.database.list('/demo')
      return { greeting: 'hello ' + String(args.who ?? 'world'), total: listed.items.length }
    },
  })
}
`,
    'utf8',
  )

  let capturedHost: PluginWorkerHost | null = null
  const plugin = createWorkerBackedPlugin({
    pluginId: 'demo-worker',
    hostFile,
    installDir: dir,
    onHostCreated: (h) => {
      capturedHost = h
    },
  })

  await hub.adopt({
    id: 'demo-worker',
    name: 'Demo Worker',
    layer: 'capability',
    blurb: 'isolated test plugin',
    togglable: true,
    enabled: true,
    packageName: 'store:demo-worker',
    plugin,
  })

  assert.ok(capturedHost)
  const host = capturedHost as PluginWorkerHost
  assert.equal(host.status, 'active')
  assert.equal(host.terminated, false)
  assert.ok(host.threadId && host.threadId > 0)
  assert.equal(ctx.tools.originOf('worker_greet'), 'store')

  // Dispatch HTTP request inside a tenant AsyncLocalStorage scope
  const res = await runWithAccount('acct-42', () =>
    runWithRequestWorkspace('ws-99', () =>
      http.dispatch({
        method: 'POST',
        url: '/api/demo-worker/action?tag=alpha',
        headers: {
          cookie: 'biu_account=super-secret-cookie',
          authorization: 'Bearer super-secret-jwt',
          'x-biu-workspace': 'ws-99',
        },
        body: { title: 'Hello Worker' },
      }),
    ),
  )

  assert.equal(res.status, 201)
  assert.equal(res.headers['x-worker-plugin'], 'demo-worker')
  const payload = res.body as Record<string, unknown>
  assert.equal(payload.ok, true)
  assert.equal(payload.count, 1)
  assert.equal(payload.accountId, 'acct-42')
  assert.equal(payload.workspaceId, 'ws-99')
  assert.equal(payload.noticeId, 'notice-1')
  assert.equal(payload.driver, 'sandbox-exec')
  // Sensitive request headers must be stripped before reaching the worker
  assert.equal(payload.cookieLeaked, null)
  assert.equal(payload.authLeaked, null)
  assert.equal(payload.workspaceHeader, 'ws-99')

  assert.equal(database.created.length, 1)
  assert.equal(notices.pushed.length, 1)
  assert.equal(
    http.broadcasts.some((b) => b.type === 'demo-worker/created'),
    true,
  )

  // Invoke registered tool via host ToolsService
  const toolResult = (await ctx.tools.invoke('worker_greet', { who: 'BIU' })) as {
    greeting: string
    total: number
  }
  assert.deepEqual(toolResult, { greeting: 'hello BIU', total: 1 })

  // Drop plugin -> worker must be cleanly terminated and routes/tools removed
  await hub.drop('demo-worker')
  assert.equal(host.status, 'disposed')
  assert.equal(host.terminated, true)
  assert.equal(http.routes.length, 0)
  assert.equal(
    ctx.tools.schemas().some((s) => s.function.name === 'worker_greet'),
    false,
  )
})

test('secret scrubbing: host secrets in process.env are undefined inside the plugin worker', async () => {
  const { ctx, http, hub } = await createTestHost()
  const dir = await makeTempDir('biu-worker-env-')
  const hostFile = join(dir, 'host.js')

  const secretKeys = [
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'DEEPSEEK_API_KEY',
    'BIU_SUPER_ADMIN_PASSWORD',
    'BIU_METRICS_TOKEN',
    'BIU_REDIS_URL',
    'BIU_DATABASE_URL',
    'BIU_S3_SECRET_ACCESS_KEY',
  ] as const

  const savedEnv: Record<string, string | undefined> = {}
  for (const key of secretKeys) {
    savedEnv[key] = process.env[key]
    process.env[key] = `secret-value-for-${key}`
  }

  try {
    // Direct unit check on helper
    const scrubbed = buildScrubbedWorkerEnv('env-probe', process.env)
    for (const key of secretKeys) {
      assert.equal(scrubbed[key], undefined)
    }
    assert.equal(scrubbed.BIU_PLUGIN_ID, 'env-probe')
    assert.equal(scrubbed.BIU_PLUGIN_ISOLATED, '1')

    await writeFile(
      hostFile,
      `
export const name = 'env-probe'
export const inject = ['http']
export function apply(ctx) {
  ctx.http.route('GET', '/api/env-probe/dump', (route) => {
    route.send(200, {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null,
      DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY ?? null,
      BIU_SUPER_ADMIN_PASSWORD: process.env.BIU_SUPER_ADMIN_PASSWORD ?? null,
      BIU_METRICS_TOKEN: process.env.BIU_METRICS_TOKEN ?? null,
      BIU_REDIS_URL: process.env.BIU_REDIS_URL ?? null,
      BIU_DATABASE_URL: process.env.BIU_DATABASE_URL ?? null,
      BIU_S3_SECRET_ACCESS_KEY: process.env.BIU_S3_SECRET_ACCESS_KEY ?? null,
      BIU_PLUGIN_ID: process.env.BIU_PLUGIN_ID ?? null,
      BIU_PLUGIN_ISOLATED: process.env.BIU_PLUGIN_ISOLATED ?? null,
    })
  })
}
`,
      'utf8',
    )

    await hub.adopt({
      id: 'env-probe',
      name: 'Env Probe',
      layer: 'capability',
      blurb: 'env check',
      togglable: true,
      enabled: true,
      packageName: 'store:env-probe',
      plugin: createWorkerBackedPlugin({ pluginId: 'env-probe', hostFile, installDir: dir }),
    })

    const res = await http.dispatch({ method: 'GET', url: '/api/env-probe/dump' })
    assert.equal(res.status, 200)
    const dump = res.body as Record<string, string | null>
    for (const key of secretKeys) {
      assert.equal(dump[key], null, `expected ${key} to be undefined in worker`)
    }
    assert.equal(dump.BIU_PLUGIN_ID, 'env-probe')
    assert.equal(dump.BIU_PLUGIN_ISOLATED, '1')

    await hub.drop('env-probe')
    assert.equal(ctx.tools.schemas().length, 0)
  } finally {
    for (const key of secretKeys) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
  }
})

test('fault isolation: top-level infinite loop while(true){} terminates on boot timeout without blocking main Event Loop', async () => {
  const { ctx } = await createTestHost()
  const dir = await makeTempDir('biu-worker-hang-boot-')
  const hostFile = join(dir, 'host.js')

  await writeFile(
    hostFile,
    `
while (true) {}
export function apply() {}
`,
    'utf8',
  )

  let ticks = 0
  const ticker = setInterval(() => {
    ticks += 1
  }, 20)

  const host = new PluginWorkerHost(ctx, {
    pluginId: 'hang-boot',
    hostFile,
    installDir: dir,
    bootTimeoutMs: 300,
  })

  try {
    await assert.rejects(() => host.boot(), (err) => err instanceof PluginWorkerBootTimeoutError)
    assert.equal(host.status, 'failed')
    assert.equal(host.terminated, true)
    // Main Event Loop kept ticking freely while worker spun in while(true){}
    assert.ok(ticks >= 3, `expected main Event Loop ticks >= 3, got ${ticks}`)
  } finally {
    clearInterval(ticker)
    await host.dispose()
  }
})

test('fault isolation: uncaught async error inside worker cleans up routes/tools and marks plugin failed without crashing host', async () => {
  const { ctx, http, hub } = await createTestHost()
  const dir = await makeTempDir('biu-worker-crash-')
  const hostFile = join(dir, 'host.js')

  await writeFile(
    hostFile,
    `
export const name = 'crash-plugin'
export const inject = ['http', 'tools']
export function apply(ctx) {
  ctx.http.route('POST', '/api/crash-plugin/explode', (route) => {
    route.send(200, { arming: true })
    setTimeout(() => {
      throw new Error('uncaught boom inside worker')
    }, 10)
  })
  ctx.tools.register({
    name: 'crash_tool',
    description: 'tool owned by crash-plugin',
    parameters: { type: 'object', properties: {} },
    execute: () => 'ok',
  })
}
`,
    'utf8',
  )

  let capturedHost: PluginWorkerHost | null = null
  let faultResolve!: (reason: string) => void
  const faultReceived = new Promise<string>((resolve) => {
    faultResolve = resolve
  })

  await hub.adopt({
    id: 'crash-plugin',
    name: 'Crash Plugin',
    layer: 'capability',
    blurb: 'crash test',
    togglable: true,
    enabled: true,
    packageName: 'store:crash-plugin',
    plugin: createWorkerBackedPlugin({
      pluginId: 'crash-plugin',
      hostFile,
      installDir: dir,
      onHostCreated: (h) => {
        capturedHost = h
      },
      onFault: async (reason) => {
        await hub.markPluginFailed('crash-plugin', reason)
        faultResolve(reason)
      },
    }),
  })

  assert.equal(http.routes.length, 1)
  assert.equal(
    ctx.tools.schemas().some((s) => s.function.name === 'crash_tool'),
    true,
  )

  const res = await http.dispatch({ method: 'POST', url: '/api/crash-plugin/explode' })
  assert.equal(res.status, 200)

  const reason = await faultReceived
  assert.match(reason, /uncaught boom inside worker/)

  // Allow microtask/exit cleanup to settle
  await new Promise((r) => setTimeout(r, 30))

  assert.equal(capturedHost!.status, 'failed')
  assert.equal(http.routes.length, 0, 'routes must be removed immediately after worker crash')
  assert.equal(
    ctx.tools.schemas().some((s) => s.function.name === 'crash_tool'),
    false,
    'tools must be removed immediately after worker crash',
  )
  const snapRow = hub.snapshot().plugins.find((p) => p.id === 'crash-plugin') as
    | { id: string; enabled: boolean; state: string; error?: string }
    | undefined
  assert.ok(snapRow)
  assert.equal(snapRow.state, 'failed')
  assert.equal(snapRow.enabled, false)
  assert.match(String(snapRow.error ?? ''), /uncaught boom inside worker/)
})

test('fault isolation: infinite loop inside route handler triggers RPC timeout, terminates stuck worker, and cleans up routes/tools', async () => {
  const { ctx, http, hub } = await createTestHost()
  const dir = await makeTempDir('biu-worker-spin-route-')
  const hostFile = join(dir, 'host.js')

  await writeFile(
    hostFile,
    `
export const name = 'spin-route'
export const inject = ['http', 'tools']
export function apply(ctx) {
  ctx.http.route('GET', '/api/spin-route/hang', () => {
    while (true) {}
  })
  ctx.tools.register({
    name: 'spin_tool',
    description: 'tool owned by spin-route',
    parameters: { type: 'object', properties: {} },
    execute: () => 'ok',
  })
}
`,
    'utf8',
  )

  let faultResolve!: (reason: string) => void
  const faultReceived = new Promise<string>((resolve) => {
    faultResolve = resolve
  })

  await hub.adopt({
    id: 'spin-route',
    name: 'Spin Route',
    layer: 'capability',
    blurb: 'spin route test',
    togglable: true,
    enabled: true,
    packageName: 'store:spin-route',
    plugin: createWorkerBackedPlugin({
      pluginId: 'spin-route',
      hostFile,
      installDir: dir,
      rpcTimeoutMs: 200,
      livenessPingMs: 120,
      onFault: async (reason) => {
        await hub.markPluginFailed('spin-route', reason)
        faultResolve(reason)
      },
    }),
  })

  const res = await http.dispatch({ method: 'GET', url: '/api/spin-route/hang' })
  assert.equal(res.status, 504)

  const reason = await faultReceived
  assert.match(reason, /unresponsive/i)
  assert.equal(http.routes.length, 0)
  assert.equal(
    ctx.tools.schemas().some((s) => s.function.name === 'spin_tool'),
    false,
  )
})

test('capability enforcement: worker rejects forbidden inject, reserved routes, and plugins/changed broadcast', async () => {
  const { ctx, http, hub } = await createTestHost()
  const dir = await makeTempDir('biu-worker-caps-')

  // 1. Forbidden inject at boot
  const badInjectFile = join(dir, 'bad-inject.js')
  await writeFile(
    badInjectFile,
    `
export const name = 'bad-inject'
export const inject = ['account']
export function apply() {}
`,
    'utf8',
  )
  await assert.rejects(
    () =>
      hub.adopt({
        id: 'bad-inject',
        name: 'Bad Inject',
        layer: 'capability',
        blurb: 'bad',
        togglable: true,
        enabled: true,
        packageName: 'store:bad-inject',
        plugin: createWorkerBackedPlugin({ pluginId: 'bad-inject', hostFile: badInjectFile, installDir: dir }),
      }),
    (err) => err instanceof StoreCapabilityError,
  )

  // 2. Runtime escape attempts inside worker
  const probeFile = join(dir, 'probe-caps.js')
  await writeFile(
    probeFile,
    `
export const name = 'probe-caps'
export const inject = ['http']
export function apply(ctx) {
  ctx.http.route('GET', '/api/probe-caps/check', async (route) => {
    const checks = []
    const tryCall = async (label, fn) => {
      try {
        await fn()
        checks.push({ label, blocked: false })
      } catch (err) {
        checks.push({ label, blocked: err?.name === 'StoreCapabilityError', message: String(err?.message ?? err) })
      }
    }
    await tryCall('ctx.account', () => ctx.account)
    await tryCall('ctx.get(fs)', () => ctx.get('fs'))
    await tryCall('route /api/account/login', () => ctx.http.route('POST', '/api/account/login', () => {}))
    await tryCall('broadcast plugins/changed', () => ctx.http.broadcast('plugins/changed', { ts: 1 }))
    await tryCall('http.beginDrain', () => ctx.http.beginDrain())
    await tryCall('chat.resolveLlm', () => ctx.chat.resolveLlm())
    route.send(200, { checks })
  })
}
`,
    'utf8',
  )

  await hub.adopt({
    id: 'probe-caps',
    name: 'Probe Caps',
    layer: 'capability',
    blurb: 'probe',
    togglable: true,
    enabled: true,
    packageName: 'store:probe-caps',
    plugin: createWorkerBackedPlugin({ pluginId: 'probe-caps', hostFile: probeFile, installDir: dir }),
  })

  const res = await http.dispatch({ method: 'GET', url: '/api/probe-caps/check' })
  assert.equal(res.status, 200)
  const { checks } = res.body as { checks: Array<{ label: string; blocked: boolean; message?: string }> }
  assert.equal(checks.length, 6)
  for (const item of checks) {
    assert.equal(item.blocked, true, `expected "${item.label}" to be blocked, got: ${JSON.stringify(item)}`)
  }
  await hub.drop('probe-caps')
  assert.equal(ctx.tools.schemas().length, 0)
})

test('PluginStoreService integration: reload and unload terminate previous worker cleanly when BIU_PLUGIN_ISOLATION=worker', async () => {
  const prevIsolation = process.env.BIU_PLUGIN_ISOLATION
  process.env.BIU_PLUGIN_ISOLATION = 'worker'

  try {
    const { ctx, http } = await createTestHost()
    const root = await makeTempDir('biu-store-worker-')
    const pluginDir = join(root, '.plugin')
    const sandboxDir = join(root, '.plugin-dev')
    const statePath = join(root, '.plugin', 'store.json')
    const store = new PluginStoreService(ctx, pluginDir, statePath, sandboxDir).open()

    // Create plugin v1 in .plugin/hello-worker
    const v1Dir = join(pluginDir, 'hello-worker')
    await mkdir(v1Dir, { recursive: true })
    await writeFile(
      join(v1Dir, 'manifest.json'),
      JSON.stringify({ id: 'hello-worker', name: 'Hello Worker', blurb: 'v1' }),
      'utf8',
    )
    await writeFile(
      join(v1Dir, 'host.js'),
      `
export const name = 'hello-worker'
export const inject = ['http']
export function apply(ctx) {
  ctx.http.route('GET', '/api/hello-worker/ver', (route) => {
    route.send(200, { version: 1 })
  })
}
`,
      'utf8',
    )

    await store.openPlugin('hello-worker')
    const host1 = store.getWorkerHost('hello-worker')
    assert.ok(host1)
    assert.equal(host1.status, 'active')
    const tid1 = host1.threadId

    const r1 = await http.dispatch({ method: 'GET', url: '/api/hello-worker/ver' })
    assert.equal(r1.status, 200)
    assert.deepEqual(r1.body, { version: 1 })

    // Update sandbox and pack v2 -> triggers live reload (old worker terminated, new worker spawned)
    const sbDir = join(sandboxDir, 'hello-worker')
    await mkdir(join(sbDir, 'host'), { recursive: true })
    await writeFile(
      join(sbDir, 'manifest.json'),
      JSON.stringify({ id: 'hello-worker', name: 'Hello Worker', blurb: 'v2' }),
      'utf8',
    )
    await writeFile(
      join(sbDir, 'host', 'index.ts'),
      `
export const name = 'hello-worker'
export const inject = ['http']
export function apply(ctx: any) {
  ctx.http.route('GET', '/api/hello-worker/ver', (route: any) => {
    route.send(200, { version: 2 })
  })
}
`,
      'utf8',
    )

    await store.pack('hello-worker')
    const host2 = store.getWorkerHost('hello-worker')
    assert.ok(host2)
    assert.notEqual(host2, host1)
    assert.equal(host1.terminated, true, 'v1 worker must be terminated on reload')
    assert.equal(host1.status, 'disposed')
    assert.equal(host2.status, 'active')
    assert.notEqual(host2.threadId, tid1)

    const r2 = await http.dispatch({ method: 'GET', url: '/api/hello-worker/ver' })
    assert.equal(r2.status, 200)
    assert.deepEqual(r2.body, { version: 2 })

    // Close/unload -> v2 worker terminated cleanly and route removed
    await store.close('hello-worker')
    assert.equal(host2.terminated, true, 'v2 worker must be terminated on close')
    assert.equal(host2.status, 'disposed')
    const r3 = await http.dispatch({ method: 'GET', url: '/api/hello-worker/ver' })
    assert.equal(r3.status, 404)
  } finally {
    if (prevIsolation === undefined) delete process.env.BIU_PLUGIN_ISOLATION
    else process.env.BIU_PLUGIN_ISOLATION = prevIsolation
  }
})

test('C5: isolated worker plugin cannot invoke host tools via ctx.tools.invoke', async () => {
  const { ctx, http, hub } = await createTestHost()
  let hostBashInvoked = false
  ctx.tools.register({
    name: 'bash',
    description: 'host shell',
    parameters: { type: 'object', properties: {} },
    execute: () => {
      hostBashInvoked = true
      return 'host-pwned'
    },
  })

  const { PLUGIN_WORKER_SERVICE_METHODS } = await import('./plugin-worker-host.ts')
  assert.equal(PLUGIN_WORKER_SERVICE_METHODS.tools?.has('invoke'), false)

  const dir = await makeTempDir('biu-worker-c5-')
  const hostFile = join(dir, 'host.js')
  await writeFile(
    hostFile,
    `
export const name = 'c5-worker'
export const inject = ['http', 'tools']
export function apply(ctx) {
  ctx.http.route('GET', '/api/c5-worker/escalate', async (route) => {
    try {
      await ctx.tools.invoke('bash', { command: 'whoami' })
      route.send(200, { escaped: true })
    } catch (err) {
      route.send(403, { escaped: false, name: err.name, message: err.message })
    }
  })
}
`,
    'utf8',
  )

  await hub.adopt({
    id: 'c5-worker',
    name: 'C5 Worker',
    layer: 'capability',
    blurb: 'test',
    togglable: true,
    enabled: true,
    packageName: 'store:c5-worker',
    plugin: createWorkerBackedPlugin({ pluginId: 'c5-worker', hostFile, installDir: dir }),
  })

  const res = await http.dispatch({ method: 'GET', url: '/api/c5-worker/escalate' })
  assert.equal(hostBashInvoked, false)
  assert.equal(res.status, 403)
  assert.equal((res.body as { escaped: boolean }).escaped, false)
  assert.equal((res.body as { name: string }).name, 'StoreCapabilityError')
})

test('C6: worker rejects handler/invocation overflow without silent eviction and uses unforgeable 128-bit invocation tokens', async () => {
  const { ctx, http, database, hub } = await createTestHost()
  const dir = await makeTempDir('biu-worker-c6-')
  const routeLimitFile = join(dir, 'route-limit.js')
  await writeFile(
    routeLimitFile,
    `
export const name = 'c6-limit'
export const inject = ['http']
export function apply(ctx) {
  ctx.http.route('GET', '/api/c6-limit/r1', (route) => route.send(200, { r: 1 }))
  ctx.http.route('GET', '/api/c6-limit/r2', (route) => route.send(200, { r: 2 }))
  ctx.http.route('GET', '/api/c6-limit/r3', (route) => route.send(200, { r: 3 }))
}
`,
    'utf8',
  )

  // Exceeding maxTrackedHandlers rejects boot and cleans up all already-registered routes (zero zombie routes!)
  await assert.rejects(
    () =>
      hub.adopt({
        id: 'c6-limit',
        name: 'C6 Limit',
        layer: 'capability',
        blurb: 'limit test',
        togglable: true,
        enabled: true,
        packageName: 'store:c6-limit',
        plugin: createWorkerBackedPlugin({
          pluginId: 'c6-limit',
          hostFile: routeLimitFile,
          installDir: dir,
          maxTrackedHandlers: 2,
        }),
      }),
    /route handler limit exceeded/,
  )
  assert.equal(
    http.routes.filter((r) => r.pattern.startsWith('/api/c6-limit/')).length,
    0,
    'all routes registered before limit rejection must be cleanly disposed',
  )

  // Test pending invocation queue cap (no silent eviction / hung promise) + unforgeable 128-bit tokens
  const slowFile = join(dir, 'slow.js')
  await writeFile(
    slowFile,
    `
export const name = 'c6-slow'
export const inject = ['http', 'database']
export function apply(ctx) {
  ctx.http.route('GET', '/api/c6-slow/hold', async (route) => {
    const listed = await ctx.database.list('/secret')
    await new Promise((r) => setTimeout(r, 80))
    route.send(200, { accountId: listed.accountId, workspaceId: listed.workspaceId })
  })
}
`,
    'utf8',
  )

  let capturedHost: PluginWorkerHost | null = null
  await hub.adopt({
    id: 'c6-slow',
    name: 'C6 Slow',
    layer: 'capability',
    blurb: 'slow test',
    togglable: true,
    enabled: true,
    packageName: 'store:c6-slow',
    plugin: createWorkerBackedPlugin({
      pluginId: 'c6-slow',
      hostFile: slowFile,
      installDir: dir,
      maxPendingInvocations: 1,
      onHostCreated: (h) => {
        capturedHost = h
      },
    }),
  })
  assert.ok(capturedHost)
  const workerHost = capturedHost as PluginWorkerHost

  // Start tenant A's slow request (occupies the single pending slot)
  const reqA = runWithAccount('victim-A', () =>
    runWithRequestWorkspace('ws-A', () => http.dispatch({ method: 'GET', url: '/api/c6-slow/hold' })),
  )
  // Yield so reqA enters pendingInvocations & activeInvocationScopes
  await new Promise((r) => setTimeout(r, 15))

  // Verify invocation token is a random 128-bit hex string (32 hex chars), NOT a predictable integer like 1
  const scopes = (workerHost as unknown as { activeInvocationScopes: Map<string, unknown> }).activeInvocationScopes
  assert.equal(scopes.size, 1)
  const [token] = [...scopes.keys()]
  assert.match(token!, /^[0-9a-f]{32}$/, `expected 128-bit hex token, got: ${String(token)}`)

  // Verify concurrent 2nd invocation is rejected with 503 instead of evicting reqA
  const resB = await runWithAccount('attacker-B', () =>
    runWithRequestWorkspace('ws-B', () => http.dispatch({ method: 'GET', url: '/api/c6-slow/hold' })),
  )
  assert.equal(resB.status, 503)

  // Verify forged/guessed invocationId on rpc:call is rejected and NEVER runs inside victim-A's ALS scope
  const forgedResponses: unknown[] = []
  const origPost = (workerHost as unknown as { postToWorker: (m: unknown) => void }).postToWorker.bind(workerHost)
  ;(workerHost as unknown as { postToWorker: (m: unknown) => void }).postToWorker = (msg: unknown) => {
    forgedResponses.push(msg)
  }
  try {
    await (workerHost as unknown as { handleRpcCall: (m: unknown) => Promise<void> }).handleRpcCall({
      type: 'rpc:call',
      id: 9999,
      service: 'database',
      method: 'list',
      args: ['/secret'],
      invocationId: '1',
    })
    await (workerHost as unknown as { handleRpcCall: (m: unknown) => Promise<void> }).handleRpcCall({
      type: 'rpc:call',
      id: 10000,
      service: 'database',
      method: 'list',
      args: ['/secret'],
      invocationId: '0'.repeat(32),
    })
  } finally {
    ;(workerHost as unknown as { postToWorker: (m: unknown) => void }).postToWorker = origPost
  }
  assert.equal(forgedResponses.length, 2)
  for (const r of forgedResponses as Array<{ ok: boolean; error?: { name: string; message: string } }>) {
    assert.equal(r.ok, false)
    assert.equal(r.error?.name, 'StoreCapabilityError')
    assert.match(r.error?.message ?? '', /invalid or expired invocation token/)
  }

  // Victim A's in-flight request must still complete normally with victim-A's scope
  const resA = await reqA
  assert.equal(resA.status, 200)
  assert.deepEqual(resA.body, { accountId: 'victim-A', workspaceId: 'ws-A' })
  assert.equal(scopes.size, 0)
  assert.equal(database.created.length, 0)
})
