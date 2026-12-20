import { afterEach, beforeEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from 'cordis'
import {
  getMcpPort,
  type LocalMcpEndpointInfo,
  type SqlDialect,
  type SqlDriverPort,
  type SqlRow,
} from '@biu/host-runtime/ports'
import * as tools from '@biu/host-tools'
import * as http from '@biu/host-http'
import * as mcp from './index.ts'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  MCP_HOST_TOKEN_STATE_KEY,
  bearerToken,
  generateMcpToken,
  loadOrCreateMcpTokenAsync,
  rotateMcpTokenAsync,
  tokensMatch,
} from './host-token.ts'
import { isLoopbackAddress, isMcpWriteCall, resolveStaticMcpAnnotations } from './serve.ts'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import WebSocket from 'ws'

let dir = ''
let prevHost = ''
let prevToken: string | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'biu-mcp-host-'))
  process.env.BIU_MCP_CONFIG = join(dir, 'mcp.json')
  prevHost = process.env.BIU_MCP_HOST ?? ''
  process.env.BIU_MCP_HOST = join(dir, 'mcp-host.json')
  prevToken = process.env.BIU_MCP_TOKEN
  delete process.env.BIU_MCP_TOKEN
})

afterEach(() => {
  delete process.env.BIU_MCP_CONFIG
  if (prevHost) process.env.BIU_MCP_HOST = prevHost
  else delete process.env.BIU_MCP_HOST
  if (prevToken === undefined) delete process.env.BIU_MCP_TOKEN
  else process.env.BIU_MCP_TOKEN = prevToken
  rmSync(dir, { recursive: true, force: true })
})

async function boot() {
  const ctx = new Context()
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(http, { port: 0, host: '127.0.0.1', sharePort: 0 })
  await ctx.plugin(tools)
  ctx.tools.register({
    name: 'db_list',
    description: 'list tables',
    parameters: { type: 'object', properties: { path: { type: 'string' } } },
    execute: (args) => ({ path: String(args.path ?? '/'), rows: ['ok'] }),
  })
  ctx.tools.register({
    name: 'bash',
    description: 'should stay hidden from file-mode MCP',
    parameters: { type: 'object', properties: {} },
    execute: () => ({ leaked: true }),
  })
  await ctx.plugin(mcp)
  const port = await ready
  return { ctx, port }
}

async function mcpClient(url: string, token: string, extraHeaders?: Record<string, string>) {
  const client = new Client({ name: 'biu-test', version: '0.0.0' }, { capabilities: {} })
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}`, ...extraHeaders } },
  })
  await client.connect(transport)
  return client
}

test('bearer parser and token compare', () => {
  assert.equal(bearerToken('Bearer abc'), 'abc')
  assert.equal(tokensMatch('a', 'a'), true)
  assert.equal(tokensMatch('a', 'b'), false)
  assert.equal(tokensMatch('', generateMcpToken()), false)
  assert.equal(isLoopbackAddress('127.0.0.1'), true)
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true)
  assert.equal(isLoopbackAddress('192.168.1.2'), false)
})

test('host MCP requires a bearer token and only exposes file-mode db tools', async () => {
  const { ctx, port } = await boot()
  try {
    const denied = await fetch(`http://127.0.0.1:${port}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    assert.equal(denied.status, 401)

    const infoRes = await fetch(`http://127.0.0.1:${port}/api/mcp/info`)
    assert.equal(infoRes.status, 200)
    const info = (await infoRes.json()) as {
      url: string
      localUrl?: string
      token: string
      tools: string[]
      clients: { cursor: { mcpServers: { biu: { url: string } } } }
    }
    assert.equal(info.url, `http://127.0.0.1:${port}/api/mcp`)
    assert.equal(info.localUrl, info.url)
    assert.match(info.token, /^biu_mcp_/)
    assert.equal(info.tools.includes('db_list'), true)
    assert.equal(info.clients.cursor.mcpServers.biu.url, info.url)

    const client = await mcpClient(info.url, info.token)
    const listed = await client.listTools()
    const names = listed.tools.map((tool) => tool.name).sort()
    assert.deepEqual(names, ['db_list'])
    const called = await client.callTool({ name: 'db_list', arguments: { path: '/mcp' } })
    const text = (called.content as Array<{ text?: string }>)[0]?.text ?? ''
    assert.match(text, /"path": "\/mcp"/)
    const blockedTool = await client.callTool({ name: 'bash', arguments: {} })
    assert.equal(blockedTool.isError, true)
    await client.close()

    const rotated = await fetch(`http://127.0.0.1:${port}/api/mcp/rotate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${info.token}` },
    })
    assert.equal(rotated.status, 200)
    const next = (await rotated.json()) as { token: string }
    assert.notEqual(next.token, info.token)
    const stale = await fetch(`http://127.0.0.1:${port}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${info.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    assert.equal(stale.status, 401)

  } finally {
    await ctx.fiber.dispose()
  }
}, 20000)

test('online MCP enforces workspace credentials, tool allowlists, viewer writes, and audit', async () => {
  const previous = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  const ctx = new Context()
  const audits: Array<{ toolName: string; success: boolean }> = []
  class FakeAccount extends Service {
    store = {
      accountByTokenAsync: async (token: string) => token === 'web-token' ? { id: 'bob' } : null,
      isMemberAsync: async (accountId: string, workspaceId: string) => accountId === 'bob' && workspaceId === 'ws-a',
      resolveMcpCredentialAsync: async (token: string) =>
        token === 'viewer-token' || token === 'limited-token'
          ? {
              credentialId: token === 'viewer-token' ? 'mcp-1' : 'mcp-2',
              accountId: 'bob',
              workspaceId: 'ws-a',
              role: token === 'viewer-token' ? 'viewer' : 'owner',
              allowedTools: token === 'viewer-token' ? ['db_list', 'db_update'] : ['db_list'],
            }
          : null,
      auditMcpAsync: async (_tenant: unknown, toolName: string, success: boolean) => {
        audits.push({ toolName, success })
      },
    }
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(FakeAccount)
  await ctx.plugin(http, { port: 0, host: '127.0.0.1', sharePort: 0 })
  await ctx.plugin(tools)
  ctx.tools.register({
    name: 'db_list',
    description: 'list',
    parameters: { type: 'object', properties: {} },
    execution: 'parallel',
    execute: () => ({ ok: true }),
  })
  ctx.tools.register({
    name: 'db_update',
    description: 'update',
    parameters: { type: 'object', properties: {} },
    execute: () => ({ changed: true }),
  })
  await ctx.plugin(mcp)
  const port = await ready
  try {
    const safeInfo = await fetch(`http://127.0.0.1:${port}/api/mcp/info`, {
      headers: { Authorization: 'Bearer web-token', 'X-Biu-Workspace-Id': 'ws-a' },
    })
    assert.equal(safeInfo.status, 200)
    assert.equal(((await safeInfo.json()) as { token?: string }).token, '')
    const denied = await fetch(`http://127.0.0.1:${port}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer wrong' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    assert.equal(denied.status, 401)
    const client = await mcpClient(`http://127.0.0.1:${port}/api/mcp`, 'viewer-token')
    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), ['db_list', 'db_update'])
    assert.equal((await client.callTool({ name: 'db_list', arguments: {} })).isError, undefined)
    assert.equal((await client.callTool({ name: 'db_update', arguments: {} })).isError, true)
    await client.close()
    const limited = await mcpClient(`http://127.0.0.1:${port}/api/mcp`, 'limited-token')
    assert.deepEqual((await limited.listTools()).tools.map((tool) => tool.name), ['db_list'])
    assert.equal((await limited.callTool({ name: 'db_update', arguments: {} })).isError, true)
    await limited.close()
    assert.deepEqual(audits, [
      { toolName: 'db_list', success: true },
      { toolName: 'db_update', success: false },
      { toolName: 'db_update', success: false },
    ])
    // Cloud mode must never create pod-local mcp-host.json on disk
    assert.equal(existsSync(process.env.BIU_MCP_HOST!), false)
  } finally {
    await ctx.fiber.dispose()
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
  }
}, 20000)

test('share listener exposes token-gated MCP on the LAN port, not the workstation', async () => {
  const ctx = new Context()
  const localP = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(http, { port: 0, host: '127.0.0.1', sharePort: 0 })
  await ctx.plugin(tools)
  ctx.tools.register({
    name: 'db_list',
    description: 'list',
    parameters: { type: 'object', properties: {} },
    execution: 'parallel',
    execute: () => ({ ok: true }),
  })
  await ctx.plugin(mcp)
  const localPort = await localP
  try {
    const info = (await (await fetch(`http://127.0.0.1:${localPort}/api/mcp/info`)).json()) as {
      url: string
      localUrl: string
      bind: string
      token: string
    }
    assert.equal(info.localUrl, `http://127.0.0.1:${localPort}/api/mcp`)
    assert.equal(info.url, info.localUrl)
    assert.equal(info.bind, '127.0.0.1')

    const denied = await fetch(`http://127.0.0.1:${localPort}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    assert.equal(denied.status, 401)

    const client = await mcpClient(info.url, info.token)
    const listed = await client.listTools()
    assert.deepEqual(listed.tools.map((tool) => tool.name), ['db_list'])
    await client.close()
  } finally {
    await ctx.fiber.dispose()
  }
}, 20000)

test('local host-token MCP runs under active local account, updates on account switch, and broadcasts writes to same-workspace WS clients only', async () => {
  const ctx = new Context()
  let activeActor = { accountId: 'acc-ada', workspaceId: 'ws-a' }
  const seenActors: Array<{ accountId: string; workspaceId: string }> = []
  class FakeAccount extends Service {
    store = {
      accountByTokenAsync: async (token: string) =>
        token === 'ada-web' ? { id: 'acc-ada' } : token === 'bob-web' ? { id: 'acc-bob' } : null,
      activeWorkspaceIdAsync: async () => (currentAccountId() === 'acc-bob' ? 'ws-b' : 'ws-a'),
      isMemberAsync: async (accountId: string, workspaceId: string) =>
        (accountId === 'acc-ada' && workspaceId === 'ws-a') ||
        (accountId === 'acc-bob' && workspaceId === 'ws-b'),
      activeLocalActorAsync: async () => activeActor,
    }
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(FakeAccount)
  await ctx.plugin(http, { port: 0, host: '127.0.0.1', sharePort: 0 })
  await ctx.plugin(tools)
  ctx.tools.register({
    name: 'db_create',
    description: 'create',
    parameters: { type: 'object', properties: { fail: { type: 'boolean' } } },
    execute: (args) => {
      const actor = { accountId: currentAccountId(), workspaceId: currentRequestWorkspaceId() }
      seenActors.push(actor)
      if (args.fail) throw new Error('write failed')
      ctx.http.broadcast('database', { scope: 'records', ts: Date.now() })
      return { ok: true, actor }
    },
  })
  await ctx.plugin(mcp)
  const port = await ready

  const connectWs = (token: string, wsId: string) =>
    new Promise<{ ws: WebSocket; msgs: Array<{ type: string; payload?: Record<string, unknown> }> }>((resolve, reject) => {
      const msgs: Array<{ type: string; payload?: Record<string, unknown> }> = []
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { Cookie: `biu_account=${token}`, 'X-Biu-Workspace-Id': wsId },
      })
      ws.on('message', (raw) => {
        try {
          msgs.push(JSON.parse(String(raw)) as { type: string; payload?: Record<string, unknown> })
        } catch {
          /* ignore */
        }
      })
      ws.once('open', () => resolve({ ws, msgs }))
      ws.once('error', reject)
    })

  const adaSocket = await connectWs('ada-web', 'ws-a')
  const bobSocket = await connectWs('bob-web', 'ws-b')
  try {
    const info = (await (await fetch(`http://127.0.0.1:${port}/api/mcp/info`)).json()) as { url: string; token: string }
    const client = await mcpClient(info.url, info.token)

    // 1. Write as Ada (ws-a) -> attributed to acc-ada/ws-a, broadcast hits Ada's WS only, no reveal
    const res1 = await client.callTool({ name: 'db_create', arguments: {} })
    assert.equal(res1.isError, undefined)
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.deepEqual(seenActors[0], { accountId: 'acc-ada', workspaceId: 'ws-a' })
    const adaDb1 = adaSocket.msgs.filter((m) => m.type === 'database')
    const bobDb1 = bobSocket.msgs.filter((m) => m.type === 'database')
    assert.equal(adaDb1.length, 1)
    assert.equal(adaDb1[0]?.payload?.scope, 'records')
    assert.equal(adaDb1[0]?.payload?.reveal, undefined)
    assert.equal(bobDb1.length, 0)

    // 2. Failed write -> no broadcast
    const resFail = await client.callTool({ name: 'db_create', arguments: { fail: true } })
    assert.equal(resFail.isError, true)
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(adaSocket.msgs.filter((m) => m.type === 'database').length, 1)
    assert.equal(bobSocket.msgs.filter((m) => m.type === 'database').length, 0)

    // 3. Switch active account to Bob (ws-b) -> next MCP call runs as acc-bob/ws-b and broadcasts to Bob only
    activeActor = { accountId: 'acc-bob', workspaceId: 'ws-b' }
    const res2 = await client.callTool({ name: 'db_create', arguments: {} })
    assert.equal(res2.isError, undefined)
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.deepEqual(seenActors[2], { accountId: 'acc-bob', workspaceId: 'ws-b' })
    assert.equal(adaSocket.msgs.filter((m) => m.type === 'database').length, 1)
    assert.equal(bobSocket.msgs.filter((m) => m.type === 'database').length, 1)

    await client.close()
  } finally {
    adaSocket.ws.close()
    bobSocket.ws.close()
    await ctx.fiber.dispose()
  }
}, 20000)

test('isMcpWriteCall delegates to tools.executionMode for read-only vs write classification', async () => {
  const { isMcpWriteCall } = await import('./serve.ts')
  const ctx = new Context()
  await ctx.plugin(tools)
  ctx.tools.register({ name: 'db_list', description: 'list', parameters: { type: 'object', properties: {} }, execution: 'parallel', execute: () => ({}) })
  ctx.tools.register({ name: 'db_read', description: 'read', parameters: { type: 'object', properties: {} }, execution: 'parallel', execute: () => ({}) })
  ctx.tools.register({ name: 'db_update', description: 'update', parameters: { type: 'object', properties: {} }, execute: () => ({}) })
  ctx.tools.register({
    name: 'db_content',
    description: 'content',
    parameters: { type: 'object', properties: { path: { type: 'string' }, command: { type: 'string' }, value: { type: 'string' } } },
    execution: (args) => (String(args.command ?? (args.value !== undefined ? 'write' : 'view')) === 'view' ? 'parallel' : 'exclusive'),
    execute: () => ({}),
  })
  assert.equal(isMcpWriteCall(ctx.tools, 'db_list', {}), false)
  assert.equal(isMcpWriteCall(ctx.tools, 'db_read', {}), false)
  assert.equal(isMcpWriteCall(ctx.tools, 'db_content', { path: '/pages/p1', command: 'view' }), false)
  assert.equal(isMcpWriteCall(ctx.tools, 'db_content', { path: '/pages/p1' }), false)
  assert.equal(isMcpWriteCall(ctx.tools, 'db_content', { path: '/pages/p1', command: 'write', value: '# hi' }), true)
  assert.equal(isMcpWriteCall(ctx.tools, 'db_content', { path: '/pages/p1', value: '# hi' }), true)
  assert.equal(isMcpWriteCall(ctx.tools, 'db_content', { path: '/pages/p1', command: 'str_replace', old_str: 'a', new_str: 'b' }), true)
  assert.equal(isMcpWriteCall(ctx.tools, 'db_update', { path: '/pages/p1' }), true)
})

test('desktop MCP info and rotate prefer CloudBridgePort over AccountServicePort when cloudBridge is mounted', async () => {
  const prevOnline = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '0'
  const ctx = new Context()
  class BareAccount extends Service {
    store = {
      activeLocalActorAsync: async () => ({ accountId: 'acc-local', workspaceId: 'ws-cloud-9' }),
    }
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  class FakeCloudBridge extends Service {
    configuredCloudOrigin = () => 'https://remote.biu.example'
    setConfiguredCloudOrigin = (raw: string) => raw
    workspaceLocation = (wsId: string) => (wsId === 'ws-cloud-9' ? ('cloud' as const) : ('device' as const))
    cloudConnection = (accId: string) =>
      accId === 'acc-local'
        ? {
            localAccountId: accId,
            origin: 'https://remote.biu.example',
            remoteAccountId: 'rem-1',
            remoteName: 'Remote',
            remoteEmail: 'rem@example.com',
            token: 'tok-rem',
            connectedAt: Date.now(),
          }
        : null
    linkedCloud = () => ({ origin: 'https://remote.biu.example', token: 'tok-rem' })
    resolveCloudTarget = () => ({ origin: 'https://remote.biu.example', token: 'tok-rem', workspaceId: 'ws-cloud-9' })
    markCloudWorkspace = () => {}
    constructor(inner: Context) {
      super(inner, 'cloudBridge')
    }
  }
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(BareAccount)
  await ctx.plugin(FakeCloudBridge)
  await ctx.plugin(http, { port: 0, host: '127.0.0.1', sharePort: 0 })
  await ctx.plugin(tools)
  await ctx.plugin(mcp)
  const port = await ready
  try {
    const infoRes = await fetch(`http://127.0.0.1:${port}/api/mcp/info`)
    assert.equal(infoRes.status, 200)
    const info = (await infoRes.json()) as { url?: string; online?: boolean; workspaceId?: string; token?: string }
    assert.equal(info.url, 'https://remote.biu.example/api/mcp')
    assert.equal(info.online, true)
    assert.equal(info.workspaceId, 'ws-cloud-9')
    assert.equal(info.token, '')

    const rotateRes = await fetch(`http://127.0.0.1:${port}/api/mcp/rotate`, {
      method: 'POST',
      headers: { 'X-Biu-Workspace-Id': 'ws-cloud-9' },
    })
    assert.equal(rotateRes.status, 410)
  } finally {
    await ctx.fiber.dispose()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
  }
}, 20000)

function createInMemoryCollabSqlDriver(dialect: SqlDialect = 'postgres') {
  const kv = new Map<string, string>()

  const checkSql = (sql: string) => {
    if (dialect === 'postgres') {
      assert.equal(sql.includes('?'), false, `PostgreSQL SQL must not contain '?': ${sql}`)
    }
    assert.equal(/INSERT\s+OR\s+REPLACE/i.test(sql), false, `SQL must not use INSERT OR REPLACE: ${sql}`)
  }

  const queryOne = async <T = SqlRow>(sql: string, params: readonly unknown[] = []): Promise<T | null> => {
    checkSql(sql)
    const key = String(params[0] ?? '')
    return (kv.has(key) ? { value: kv.get(key)! } : null) as T | null
  }

  const execute = async (sql: string, params: readonly unknown[] = []) => {
    checkSql(sql)
    if (/INSERT\s+INTO\s+collab_state/i.test(sql)) {
      const key = String(params[0] ?? '')
      const value = String(params[1] ?? '')
      if (/DO\s+NOTHING/i.test(sql) && kv.has(key)) {
        return { changes: 0 }
      }
      kv.set(key, value)
      return { changes: 1 }
    }
    return { changes: 0 }
  }

  const driver: SqlDriverPort = {
    driver: dialect === 'postgres' ? 'mock-pg' : 'mock-sqlite',
    dialect,
    isDistributed: dialect === 'postgres',
    query: async <T = SqlRow>(sql: string, params?: readonly unknown[]) => {
      const row = await queryOne<T>(sql, params)
      return row ? [row] : []
    },
    queryOne,
    queryNative: async <T = SqlRow>(sql: string, params?: readonly unknown[]) => {
      const row = await queryOne<T>(sql, params)
      return row ? [row] : []
    },
    queryOneNative: queryOne,
    execute,
    executeNative: execute,
    execRaw: async () => undefined,
    transaction: async (fn) =>
      fn({
        dialect,
        query: driver.query,
        queryOne: driver.queryOne,
        execute: driver.execute,
        execRaw: driver.execRaw,
        queryNative: driver.queryNative,
        queryOneNative: driver.queryOneNative,
        executeNative: driver.executeNative,
      }),
    forWorkspace: () => driver,
    forEvents: () => driver,
    hasWorkspace: async () => true,
    dropWorkspace: async () => undefined,
    healthCheck: async () => ({ ok: true, dialect, latencyMs: 1 }),
    close: async () => undefined,
  }

  return { driver, kv }
}

test('cloud MCP host token uses BIU_MCP_TOKEN or SqlDriverPort across replicas with zero local mcp-host.json writes', async () => {
  const prevOnline = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  const hostPath = join(dir, 'cloud-must-not-exist-mcp-host.json')
  try {
    // 1. BIU_MCP_TOKEN env var takes precedence with zero disk writes
    process.env.BIU_MCP_TOKEN = 'biu_mcp_from_env_shared'
    const envToken = await loadOrCreateMcpTokenAsync(null, hostPath)
    assert.equal(envToken, 'biu_mcp_from_env_shared')
    assert.equal(existsSync(hostPath), false)
    delete process.env.BIU_MCP_TOKEN

    // 2. Without env var, concurrent cloud replicas share one token via SqlDriverPort (collab_state)
    const pgSql = createInMemoryCollabSqlDriver('postgres')
    const [podAToken, podBToken, podCToken] = await Promise.all([
      loadOrCreateMcpTokenAsync(pgSql.driver, hostPath),
      loadOrCreateMcpTokenAsync(pgSql.driver, hostPath),
      loadOrCreateMcpTokenAsync(pgSql.driver, hostPath),
    ])
    assert.match(podAToken, /^biu_mcp_/)
    assert.equal(podBToken, podAToken)
    assert.equal(podCToken, podAToken)
    assert.equal(pgSql.kv.get(MCP_HOST_TOKEN_STATE_KEY), podAToken)
    assert.equal(existsSync(hostPath), false)

    // 3. Rotating token updates shared SQL state so all replicas observe the new token
    const rotated = await rotateMcpTokenAsync(pgSql.driver, hostPath)
    assert.notEqual(rotated, podAToken)
    assert.equal(await loadOrCreateMcpTokenAsync(pgSql.driver, hostPath), rotated)
    assert.equal(pgSql.kv.get(MCP_HOST_TOKEN_STATE_KEY), rotated)
    assert.equal(existsSync(hostPath), false)

    // 4. Even without SqlDriverPort in cloud mode, never writes local mcp-host.json
    const memToken = await loadOrCreateMcpTokenAsync(null, hostPath)
    assert.match(memToken, /^biu_mcp_/)
    assert.equal(existsSync(hostPath), false)
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
  }
})

test('desktop MCP host token persists and rotates atomically via fs/promises', async () => {
  const hostPath = join(dir, 'desktop-atomic-mcp-host.json')
  const created = await loadOrCreateMcpTokenAsync(null, hostPath)
  assert.match(created, /^biu_mcp_/)
  assert.equal(existsSync(hostPath), true)
  assert.equal(await loadOrCreateMcpTokenAsync(null, hostPath), created)
  const rotated = await rotateMcpTokenAsync(null, hostPath)
  assert.notEqual(rotated, created)
  assert.equal(await loadOrCreateMcpTokenAsync(null, hostPath), rotated)
  const leftovers = readdirSync(dir).filter((name) => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [])
})

test('getLocalEndpointAsync exposes local MCP url/token/workspaceId via McpPort and returns null in cloud mode or before listen', async () => {
  const { ctx, port } = await boot()
  try {
    const mcpPort = getMcpPort(ctx)
    assert.ok(mcpPort?.getLocalEndpointAsync, 'McpPort should expose getLocalEndpointAsync')

    const withWorkspace: LocalMcpEndpointInfo | null = await mcpPort.getLocalEndpointAsync('ws-acp-1')
    assert.ok(withWorkspace)
    assert.equal(withWorkspace.url, `http://127.0.0.1:${port}/api/mcp`)
    assert.match(withWorkspace.token, /^biu_mcp_/)
    assert.equal(withWorkspace.workspaceId, 'ws-acp-1')

    const withoutWorkspace = await mcpPort.getLocalEndpointAsync()
    assert.ok(withoutWorkspace)
    assert.equal(withoutWorkspace.url, `http://127.0.0.1:${port}/api/mcp`)
    assert.equal(withoutWorkspace.token, withWorkspace.token)
    assert.equal('workspaceId' in withoutWorkspace, false)

    // Cloud mode must return null
    const prevOnline = process.env.BIU_ONLINE
    process.env.BIU_ONLINE = '1'
    try {
      assert.equal(await mcpPort.getLocalEndpointAsync('ws-acp-1'), null)
    } finally {
      if (prevOnline === undefined) delete process.env.BIU_ONLINE
      else process.env.BIU_ONLINE = prevOnline
    }
  } finally {
    await ctx.fiber.dispose()
  }

  // Before listenPort > 0, getLocalEndpointAsync must return null
  const unreadyCtx = new Context()
  unreadyCtx.provide('tools')
  unreadyCtx.set('tools', { register: () => {}, schemas: () => [] } as never)
  unreadyCtx.provide('http')
  unreadyCtx.set('http', {
    config: { host: '127.0.0.1', port: 0, shareHost: '0.0.0.0', sharePort: 0 },
    route: () => {},
  } as never)
  const fork = unreadyCtx.plugin(mcp)
  await fork
  try {
    const mcpPort = getMcpPort(unreadyCtx)
    assert.equal(await mcpPort?.getLocalEndpointAsync?.('ws-acp-1'), null)
  } finally {
    await fork.dispose()
  }
}, 20000)

test('POST /api/mcp respects X-Biu-Workspace-Id in local mode with and without an account service', async () => {
  // 1. Bare local mode (no account service mounted)
  const bare = await boot()
  const bareWorkspaces: string[] = []
  bare.ctx.tools.register({
    name: 'db_read',
    description: 'read workspace context',
    parameters: { type: 'object', properties: {} },
    execution: 'parallel',
    execute: () => {
      const workspaceId = currentRequestWorkspaceId()
      bareWorkspaces.push(workspaceId)
      return { workspaceId }
    },
  })
  try {
    const endpoint = await getMcpPort(bare.ctx)?.getLocalEndpointAsync?.('ws-terminal-42')
    assert.ok(endpoint)
    const client = await mcpClient(endpoint.url, endpoint.token, {
      'X-Biu-Workspace-Id': endpoint.workspaceId!,
    })
    const called = await client.callTool({ name: 'db_read', arguments: {} })
    assert.equal(called.isError, undefined)
    assert.deepEqual(bareWorkspaces, ['ws-terminal-42'])
    await client.close()
  } finally {
    await bare.ctx.fiber.dispose()
  }

  // 2. Local mode with account service: X-Biu-Workspace-Id selects target workspace over active UI workspace
  const ctx = new Context()
  const seenActors: Array<{ accountId: string; workspaceId: string }> = []
  class MultiWorkspaceAccount extends Service {
    store = {
      isMemberAsync: async (accountId: string, workspaceId: string) =>
        accountId === 'acc-ada' && (workspaceId === 'ws-a' || workspaceId === 'ws-b'),
      activeLocalActorAsync: async (requestedWorkspaceId?: string) => {
        const requested = String(requestedWorkspaceId ?? '').trim()
        const workspaceId = requested && (await this.store.isMemberAsync('acc-ada', requested)) ? requested : 'ws-a'
        return { accountId: 'acc-ada', workspaceId }
      },
    }
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(MultiWorkspaceAccount)
  await ctx.plugin(http, { port: 0, host: '127.0.0.1', sharePort: 0 })
  await ctx.plugin(tools)
  ctx.tools.register({
    name: 'db_read',
    description: 'read actor & workspace context',
    parameters: { type: 'object', properties: {} },
    execution: 'parallel',
    execute: () => {
      const actor = { accountId: currentAccountId(), workspaceId: currentRequestWorkspaceId() }
      seenActors.push(actor)
      return actor
    },
  })
  await ctx.plugin(mcp)
  await ready
  try {
    const endpoint = await getMcpPort(ctx)?.getLocalEndpointAsync?.('ws-b')
    assert.ok(endpoint)
    const targetedClient = await mcpClient(endpoint.url, endpoint.token, {
      'X-Biu-Workspace-Id': endpoint.workspaceId!,
    })
    const targetedRes = await targetedClient.callTool({ name: 'db_read', arguments: {} })
    assert.equal(targetedRes.isError, undefined)
    await targetedClient.close()

    const defaultClient = await mcpClient(endpoint.url, endpoint.token)
    const defaultRes = await defaultClient.callTool({ name: 'db_read', arguments: {} })
    assert.equal(defaultRes.isError, undefined)
    await defaultClient.close()

    assert.deepEqual(seenActors, [
      { accountId: 'acc-ada', workspaceId: 'ws-b' },
      { accountId: 'acc-ada', workspaceId: 'ws-a' },
    ])
  } finally {
    await ctx.fiber.dispose()
  }
}, 20000)

test('ListTools never falsely advertises readOnlyHint/idempotentHint on multi-command write tools while preserving pure read tools and per-call viewer enforcement', async () => {
  const ctx = new Context()
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(http, { port: 0, host: '127.0.0.1', sharePort: 0 })
  await ctx.plugin(tools)

  const resolveCmd = (args: Record<string, unknown>) =>
    String(args.command ?? (args.value !== undefined || args.from !== undefined ? 'write' : 'view'))

  ctx.tools.register({
    name: 'db_list',
    description: 'list records',
    parameters: { type: 'object', properties: { path: { type: 'string' } } },
    execution: 'parallel',
    annotations: { readOnly: true, idempotent: true },
    execute: () => ({ rows: [] }),
  })
  ctx.tools.register({
    name: 'db_read',
    description: 'read record',
    parameters: { type: 'object', properties: { path: { type: 'string' } } },
    execution: 'parallel',
    annotations: { readOnly: true, idempotent: true },
    execute: () => ({ id: 'p1' }),
  })
  ctx.tools.register({
    name: 'db_content',
    description: 'read or edit page content',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        command: {
          type: 'string',
          enum: ['view', 'outline', 'blocks', 'str_replace', 'write', 'delete_block'],
        },
        value: { type: 'string' },
      },
      required: ['path'],
    },
    execution: (args) => {
      const cmd = resolveCmd(args)
      return cmd === 'view' || cmd === 'outline' || cmd === 'blocks' ? 'parallel' : 'exclusive'
    },
    annotations: (args) => {
      const cmd = resolveCmd(args)
      const ro = cmd === 'view' || cmd === 'outline' || cmd === 'blocks'
      return { readOnly: ro, ...(ro ? { idempotent: true } : cmd === 'write' ? { destructive: true } : {}) }
    },
    execute: () => ({ ok: true }),
  })
  ctx.tools.register({
    name: 'db_media',
    description: 'read or write immutable media',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        command: { type: 'string', enum: ['view', 'write'] },
        value: { type: 'string' },
        from: { type: 'string' },
      },
      required: ['path'],
    },
    execution: (args) => (resolveCmd(args) === 'view' ? 'parallel' : 'exclusive'),
    annotations: (args) => {
      const ro = resolveCmd(args) === 'view'
      return { readOnly: ro, ...(ro ? { idempotent: true } : {}) }
    },
    execute: () => ({ ok: true }),
  })
  ctx.tools.register({
    name: 'db_file',
    description: 'read or edit mutable record file',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        command: { type: 'string', enum: ['view', 'outline', 'str_replace', 'write'] },
        value: { type: 'string' },
      },
      required: ['path'],
    },
    execution: (args) => {
      const cmd = resolveCmd(args)
      return cmd === 'view' || cmd === 'outline' ? 'parallel' : 'exclusive'
    },
    annotations: (args) => {
      const cmd = resolveCmd(args)
      const ro = cmd === 'view' || cmd === 'outline'
      return { readOnly: ro, ...(ro ? { idempotent: true } : cmd === 'write' ? { destructive: true } : {}) }
    },
    execute: () => ({ ok: true }),
  })

  await ctx.plugin(mcp)
  const port = await ready
  try {
    const info = (await (await fetch(`http://127.0.0.1:${port}/api/mcp/info`)).json()) as {
      url: string
      token: string
    }
    const client = await mcpClient(info.url, info.token)
    const listed = await client.listTools()
    const byName = new Map(listed.tools.map((tool) => [tool.name, tool]))

    // Pure read tools keep readOnlyHint: true and idempotentHint: true
    assert.deepEqual(byName.get('db_list')?.annotations, { readOnlyHint: true, idempotentHint: true })
    assert.deepEqual(byName.get('db_read')?.annotations, { readOnlyHint: true, idempotentHint: true })

    // Multi-command tools must NEVER advertise readOnlyHint: true or idempotentHint: true
    const contentAnn = byName.get('db_content')?.annotations
    assert.equal(contentAnn?.readOnlyHint, false)
    assert.equal(contentAnn?.destructiveHint, true)
    assert.notEqual(contentAnn?.idempotentHint, true)

    const mediaAnn = byName.get('db_media')?.annotations
    assert.equal(mediaAnn?.readOnlyHint, false)
    assert.notEqual(mediaAnn?.idempotentHint, true)

    const fileAnn = byName.get('db_file')?.annotations
    assert.equal(fileAnn?.readOnlyHint, false)
    assert.equal(fileAnn?.destructiveHint, true)
    assert.notEqual(fileAnn?.idempotentHint, true)

    // Per-call viewer-role enforcement remains accurate for read vs write commands
    assert.equal(isMcpWriteCall(ctx.tools, 'db_content', { path: '/pages/p1', command: 'view' }), false)
    assert.equal(isMcpWriteCall(ctx.tools, 'db_content', { path: '/pages/p1', command: 'blocks' }), false)
    assert.equal(isMcpWriteCall(ctx.tools, 'db_content', { path: '/pages/p1', command: 'write', value: '# x' }), true)
    assert.equal(isMcpWriteCall(ctx.tools, 'db_content', { path: '/pages/p1', command: 'delete_block' }), true)
    assert.equal(isMcpWriteCall(ctx.tools, 'db_media', { path: '/pages/p1', command: 'view' }), false)
    assert.equal(isMcpWriteCall(ctx.tools, 'db_media', { path: '/pages/p1', from: '/tmp/a.png' }), true)
    assert.equal(isMcpWriteCall(ctx.tools, 'db_file', { path: '/pages/p1', command: 'outline' }), false)
    assert.equal(isMcpWriteCall(ctx.tools, 'db_file', { path: '/pages/p1', command: 'write', value: 'x' }), true)

    await client.close()
  } finally {
    await ctx.fiber.dispose()
  }
}, 20000)

test('mcp_* tools declare explicit readOnly/destructive/idempotent annotations and static MCP hints', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(mcp)
  try {
    assert.deepEqual(ctx.tools.annotationsOf('mcp_servers'), {
      readOnly: true,
      destructive: false,
      idempotent: true,
    })
    assert.deepEqual(ctx.tools.annotationsOf('mcp_list'), {
      readOnly: true,
      destructive: false,
      idempotent: true,
    })
    assert.deepEqual(ctx.tools.annotationsOf('mcp_call'), {
      readOnly: false,
      destructive: true,
      idempotent: false,
    })
    assert.deepEqual(ctx.tools.annotationsOf('mcp_add_stdio'), {
      readOnly: false,
      destructive: false,
      idempotent: false,
    })
    assert.deepEqual(ctx.tools.annotationsOf('mcp_remove'), {
      readOnly: false,
      destructive: true,
      idempotent: false,
    })

    // Static MCP ListTools hints match the declared annotations
    assert.deepEqual(resolveStaticMcpAnnotations(ctx.tools, 'mcp_servers'), {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    })
    assert.deepEqual(resolveStaticMcpAnnotations(ctx.tools, 'mcp_list'), {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    })
    assert.deepEqual(resolveStaticMcpAnnotations(ctx.tools, 'mcp_call'), {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    })
    assert.deepEqual(resolveStaticMcpAnnotations(ctx.tools, 'mcp_add_stdio'), {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    })
    assert.deepEqual(resolveStaticMcpAnnotations(ctx.tools, 'mcp_remove'), {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    })

    // isReadOnly reflects explicit annotations without breaking mcp_call parallel scheduling
    assert.equal(ctx.tools.isReadOnly('mcp_servers'), true)
    assert.equal(ctx.tools.isReadOnly('mcp_list'), true)
    assert.equal(ctx.tools.isReadOnly('mcp_call', { server: 'echo', name: 'mcp_echo' }), false)
    assert.equal(ctx.tools.executionMode('mcp_call', { server: 'echo', name: 'mcp_echo' }), 'parallel')
    assert.equal(ctx.tools.isReadOnly('mcp_add_stdio'), false)
    assert.equal(ctx.tools.isReadOnly('mcp_remove'), false)
  } finally {
    await ctx.fiber.dispose()
  }
})
