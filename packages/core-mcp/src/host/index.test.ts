import { afterEach, beforeEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from 'cordis'
import * as tools from '@biu/host-tools'
import * as mcp from './index.ts'
import {
  incompleteReason,
  listToEnv,
  listToHeaders,
  parseMcpConfig,
  readMcpConfigAsync,
  serializeMcpConfig,
  toolAllowed,
  writeMcpConfig,
  writeMcpConfigAsync,
} from './config.ts'

let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'biu-mcp-'))
  process.env.BIU_MCP_CONFIG = join(dir, 'mcp.json')
})

afterEach(() => {
  delete process.env.BIU_MCP_CONFIG
  rmSync(dir, { recursive: true, force: true })
})

async function boot() {
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(mcp)
  return ctx
}

test('in-process mcp echo provider', async () => {
  const ctx = await boot()
  const listed = await ctx.tools.invoke('mcp_list')
  assert.equal(Array.isArray(listed) && listed.some((item: { name: string }) => item.name === 'mcp_echo'), true)
  assert.equal(ctx.tools.executionMode('mcp_servers'), 'parallel')
  assert.equal(ctx.tools.executionMode('mcp_list'), 'parallel')
  assert.equal(ctx.tools.executionMode('mcp_call', { server: 'echo', name: 'mcp_echo' }), 'parallel')
  assert.equal(ctx.tools.executionMode('mcp_call', { server: 'missing', name: 'unknown' }), 'exclusive')
  const result = (await ctx.tools.invoke('mcp_call', { server: 'echo', name: 'mcp_echo', arguments: { text: 'hi' } })) as { text: string }
  assert.equal(result.text, 'hi')
  const catalog = ctx.mcp.catalog('echo')
  assert.equal(catalog.length, 1)
  assert.equal(catalog[0]?.name, 'mcp_echo')
  assert.equal(catalog[0]?.allowed, true)
})

test('mcp_list and mcp_call accept id as alias for server, preferring server when both are provided', async () => {
  const ctx = await boot()

  const schemas = ctx.tools.schemas()
  const listSchema = schemas.find((item) => item.function.name === 'mcp_list')
  const callSchema = schemas.find((item) => item.function.name === 'mcp_call')
  assert.match(listSchema?.function.description ?? '', /server.*id|id.*server/)
  assert.match(callSchema?.function.description ?? '', /server.*id|id.*server/)

  const listedById = (await ctx.tools.invoke('mcp_list', { id: 'echo' })) as Array<{ server: string; name: string }>
  assert.equal(listedById.some((item) => item.server === 'echo' && item.name === 'mcp_echo'), true)

  const listedPreferServer = (await ctx.tools.invoke('mcp_list', { server: 'echo', id: 'missing' })) as Array<{
    server: string
    name: string
  }>
  assert.equal(listedPreferServer.some((item) => item.server === 'echo' && item.name === 'mcp_echo'), true)

  assert.equal(ctx.tools.executionMode('mcp_call', { id: 'echo', name: 'mcp_echo' }), 'parallel')
  assert.equal(ctx.tools.executionMode('mcp_call', { server: 'echo', id: 'missing', name: 'mcp_echo' }), 'parallel')

  const calledById = (await ctx.tools.invoke('mcp_call', {
    id: 'echo',
    name: 'mcp_echo',
    arguments: { text: 'via-id' },
  })) as { text: string }
  assert.equal(calledById.text, 'via-id')

  const calledPreferServer = (await ctx.tools.invoke('mcp_call', {
    server: 'echo',
    id: 'missing',
    name: 'mcp_echo',
    arguments: { text: 'prefer-server' },
  })) as { text: string }
  assert.equal(calledPreferServer.text, 'prefer-server')

  await assert.rejects(
    () => ctx.tools.invoke('mcp_call', { name: 'mcp_echo' }),
    /missing required argument "server" \(alias: "id"\) for mcp_call/,
  )
  await assert.rejects(
    () => ctx.tools.invoke('mcp_call', { server: '   ', id: '  ', name: 'mcp_echo' }),
    /missing required argument "server" \(alias: "id"\) for mcp_call/,
  )
  await assert.rejects(
    () => ctx.tools.invoke('mcp_call', { id: 'echo' }),
    /missing required argument "name" for mcp_call/,
  )
})

test('mcp_remove refuses built-in echo and exposes add/remove tools', async () => {
  const ctx = await boot()
  for (const name of ['mcp_add_stdio', 'mcp_remove', 'mcp_servers', 'mcp_list', 'mcp_call']) {
    assert.equal(ctx.tools.names().includes(name), true, name)
  }
  await assert.rejects(() => ctx.tools.invoke('mcp_remove', { id: 'echo' }), /cannot remove built-in/)
  assert.deepEqual(ctx.mcp.listServers().map((row) => row.id), ['echo'])
})

test('mcp_servers reports the built-in row as ready', async () => {
  const ctx = await boot()
  const rows = (await ctx.tools.invoke('mcp_servers')) as Array<{ id: string; status: string; builtin: boolean; toolCount: number }>
  assert.deepEqual(rows.map((row) => row.id), ['echo'])
  assert.equal(rows[0]?.status, 'ready')
  assert.equal(rows[0]?.builtin, true)
  assert.equal(rows[0]?.toolCount, 1)
})

test('config parses the Cursor mcpServers shape and infers transport', () => {
  const parsed = parseMcpConfig({
    mcpServers: {
      local: { command: 'npx', args: ['-y', 'server-filesystem', '/tmp'], env: { TOKEN: 'x' } },
      remote: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer k' } },
      legacy: { type: 'sse', url: 'https://example.com/sse' },
      off: { command: 'noop', enabled: false },
      broken: { args: ['nothing'] },
    },
  })
  // broken 缺 command，但不会被丢掉：它成为一行草稿，界面上能看到还差什么。
  assert.deepEqual(parsed.map((item) => item.id), ['broken', 'legacy', 'local', 'off', 'remote'])
  const byId = new Map(parsed.map((item) => [item.id, item]))
  assert.equal(incompleteReason(byId.get('broken')!), '还没填命令（command），填好后启用')
  assert.equal(incompleteReason(byId.get('local')!), '')
  assert.equal(incompleteReason(byId.get('remote')!), '')
  assert.equal(byId.get('local')?.transport, 'stdio')
  assert.equal(byId.get('local')?.env.TOKEN, 'x')
  assert.equal(byId.get('remote')?.transport, 'http')
  assert.equal(byId.get('legacy')?.transport, 'sse')
  assert.equal(byId.get('local')?.enabled, true)
  assert.equal(byId.get('off')?.enabled, false)
})

test('config round-trips through the mcpServers shape', () => {
  const source = {
    mcpServers: {
      local: { command: 'npx', args: ['-y', 'x'], tools: { deny: ['write_file'] } },
      remote: { type: 'http', url: 'https://example.com/mcp', enabled: false },
    },
  }
  const again = parseMcpConfig(serializeMcpConfig(parseMcpConfig(source)))
  assert.equal(again.length, 2)
  assert.deepEqual(again[0]?.tools.deny, ['write_file'])
  assert.equal(again[1]?.enabled, false)
})

test('tool selection: deny wins over allow and both take wildcards', () => {
  assert.equal(toolAllowed({ allow: [], deny: [] }, 'read_file'), true)
  assert.equal(toolAllowed({ allow: ['read_file'], deny: [] }, 'read_file'), true)
  assert.equal(toolAllowed({ allow: ['read_file'], deny: [] }, 'write_file'), false)
  assert.equal(toolAllowed({ allow: [], deny: ['write_file'] }, 'write_file'), false)
  assert.equal(toolAllowed({ allow: ['read_*'], deny: [] }, 'read_text_file'), true)
  assert.equal(toolAllowed({ allow: ['*'], deny: ['write_*'] }, 'write_file'), false)
  assert.equal(toolAllowed({ allow: ['read_file'], deny: ['read_file'] }, 'read_file'), false)
})

test('restore loads .biu/mcp.json and keeps disabled servers idle', async () => {
  writeFileSync(
    process.env.BIU_MCP_CONFIG!,
    JSON.stringify({ mcpServers: { parked: { command: 'noop-command', enabled: false } } }),
  )
  const ctx = await boot()
  await ctx.mcp.restore()
  const rows = ctx.mcp.listServers()
  assert.deepEqual(rows.map((row) => row.id), ['echo', 'parked'])
  const parked = rows.find((row) => row.id === 'parked')
  assert.equal(parked?.status, 'idle')
  assert.equal(parked?.enabled, false)
})

test('setToolFilter persists the selection without reconnecting', async () => {
  writeFileSync(
    process.env.BIU_MCP_CONFIG!,
    JSON.stringify({ mcpServers: { parked: { command: 'noop-command', enabled: false } } }),
  )
  const ctx = await boot()
  await ctx.mcp.restore()
  const row = ctx.mcp.setToolFilter('parked', { allow: ['read_*'], deny: ['read_secret'] })
  assert.deepEqual(row.allow, ['read_*'])
  assert.deepEqual(row.deny, ['read_secret'])
  const onDisk = parseMcpConfig(JSON.parse(readFileSync(process.env.BIU_MCP_CONFIG!, 'utf8')) as unknown)
  assert.deepEqual(onDisk[0]?.tools, { allow: ['read_*'], deny: ['read_secret'] })
})

test('a disabled tool cannot be reached even by guessing its name', async () => {
  writeFileSync(
    process.env.BIU_MCP_CONFIG!,
    JSON.stringify({
      mcpServers: { parked: { command: 'noop-command', enabled: false, tools: { deny: ['write_file'] } } },
    }),
  )
  const ctx = await boot()
  await ctx.mcp.restore()
  await assert.rejects(
    () => ctx.tools.invoke('mcp_call', { server: 'parked', name: 'write_file' }),
    /disabled by server config/,
  )
  // 未被排除的工具走到连接检查才失败，说明过滤没有误伤。
  await assert.rejects(
    () => ctx.tools.invoke('mcp_call', { server: 'parked', name: 'read_file' }),
    /not connected/,
  )
})

test('echo is reserved and cannot be overwritten by upsert', async () => {
  const ctx = await boot()
  await assert.rejects(() => ctx.mcp.upsert({ id: 'echo', command: 'noop' }), /reserved/)
})

test('draft(): a new row lands disabled, persisted, and says what it needs', async () => {
  const ctx = await boot()
  const row = ctx.mcp.draft()
  assert.equal(row.id, 'new-server')
  assert.equal(row.enabled, false)
  assert.equal(row.status, 'idle')
  assert.equal(row.error, '还没填命令（command），填好后启用')
  // 已经落盘，重启后这行草稿还在。
  assert.deepEqual(parseMcpConfig(JSON.parse(readFileSync(process.env.BIU_MCP_CONFIG!, 'utf8')) as unknown).map((c) => c.id), ['new-server'])
  // 连续新建不会撞名。
  assert.equal(ctx.mcp.draft().id, 'new-server-2')
})

test('a draft cannot be connected until it has a command', async () => {
  const ctx = await boot()
  ctx.mcp.draft()
  await assert.rejects(() => ctx.mcp.connect('new-server'), /not configured yet/)
})

test('patchConfig fills a draft field by field and persists each step', async () => {
  const ctx = await boot()
  ctx.mcp.draft()
  await ctx.mcp.patchConfig('new-server', { command: 'noop-command' })
  let row = ctx.mcp.listServers().find((item) => item.id === 'new-server')
  assert.equal(row?.command, 'noop-command')
  assert.equal(row?.error, '', '填完命令后不该再提示缺字段')
  await ctx.mcp.patchConfig('new-server', { args: ['-y', 'pkg'], env: { TOKEN: 'x' } })
  const config = ctx.mcp.configOf('new-server')
  assert.deepEqual(config.args, ['-y', 'pkg'])
  assert.deepEqual(config.env, { TOKEN: 'x' })
  row = ctx.mcp.listServers().find((item) => item.id === 'new-server')
  assert.equal(row?.status, 'idle', '草稿还停用着，填字段不该去连接')
})

test('switching transport to http asks for a url instead of a command', async () => {
  const ctx = await boot()
  ctx.mcp.draft()
  await ctx.mcp.patchConfig('new-server', { command: 'noop' })
  await ctx.mcp.patchConfig('new-server', { transport: 'http' })
  const row = ctx.mcp.listServers().find((item) => item.id === 'new-server')
  assert.equal(row?.error, '还没填地址（url），需要 http(s) 开头')
  await ctx.mcp.patchConfig('new-server', { url: 'https://example.com/mcp' })
  assert.equal(ctx.mcp.listServers().find((item) => item.id === 'new-server')?.error, '')
})

test('rename moves the config to the new key and frees the old one', async () => {
  const ctx = await boot()
  ctx.mcp.draft()
  await ctx.mcp.patchConfig('new-server', { command: 'noop-command' })
  await ctx.mcp.rename('new-server', 'filesystem')
  assert.deepEqual(ctx.mcp.listServers().map((row) => row.id), ['echo', 'filesystem'])
  assert.equal(ctx.mcp.configOf('filesystem').command, 'noop-command')
  const onDisk = parseMcpConfig(JSON.parse(readFileSync(process.env.BIU_MCP_CONFIG!, 'utf8')) as unknown)
  assert.deepEqual(onDisk.map((c) => c.id), ['filesystem'])
  // 不能撞上已有的名字，也不能改内置行。
  ctx.mcp.draft()
  await assert.rejects(() => ctx.mcp.rename('new-server', 'filesystem'), /already exists/)
  await assert.rejects(() => ctx.mcp.rename('echo', 'anything'), /built-in/)
})

test('env / headers survive the round trip through their table form', () => {
  assert.deepEqual(listToEnv(['TOKEN=abc', 'EMPTY=', 'no-separator', '=nokey']), { TOKEN: 'abc', EMPTY: '' })
  // token 里带逗号不能被当成分隔符切开。
  assert.deepEqual(listToEnv(['LIST=a,b,c']), { LIST: 'a,b,c' })
  assert.deepEqual(listToHeaders(['Authorization: Bearer x,y', 'Bad']), { Authorization: 'Bearer x,y' })
})

test('mcp table only keeps enable, disable, and uninstall actions', () => {
  const src = readFileSync(resolve(import.meta.dirname, './collection.ts'), 'utf8')
  assert.match(src, /id: 'enable'/)
  assert.match(src, /id: 'disable'/)
  assert.match(src, /id: 'uninstall'/)
  for (const id of ['add', 'connect', 'disconnect', 'refresh', 'list_tools', 'select']) {
    assert.doesNotMatch(src, new RegExp(`id: '${id}'`), id)
  }
})

test('mcp_call forwards AbortSignal down to mcp.call and connection.callTool', async () => {
  const ctx = await boot()
  const ac = new AbortController()
  let receivedSignal: AbortSignal | undefined
  const origCall = ctx.mcp.call.bind(ctx.mcp)
  ctx.mcp.call = async (serverId, name, args, signal) => {
    receivedSignal = signal
    return origCall(serverId, name, args, signal)
  }
  const ok = (await ctx.tools.invoke(
    'mcp_call',
    { server: 'echo', name: 'mcp_echo', arguments: { text: 'ping' } },
    ac.signal,
  )) as { text: string }
  assert.equal(ok.text, 'ping')
  assert.equal(receivedSignal, ac.signal)

  ac.abort()
  await assert.rejects(() => ctx.mcp.call('echo', 'mcp_echo', { text: 'ping' }, ac.signal), /cancelled/)
})

test('writeMcpConfig writes atomically leaving no leftover temp files', () => {
  const target = join(dir, 'atomic-mcp.json')
  writeMcpConfig(
    parseMcpConfig({ mcpServers: { demo: { command: 'node', args: ['-v'] } } }),
    target,
  )
  const parsed = parseMcpConfig(JSON.parse(readFileSync(target, 'utf8')) as unknown)
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0]?.id, 'demo')
  const leftovers = readdirSync(dir).filter((name) => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [])
})

test('writeMcpConfigAsync and readMcpConfigAsync round-trip atomically via fs/promises', async () => {
  const target = join(dir, 'atomic-mcp-async.json')
  await writeMcpConfigAsync(
    parseMcpConfig({ mcpServers: { demoAsync: { command: 'node', args: ['-v'] } } }),
    target,
  )
  const parsed = await readMcpConfigAsync(target)
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0]?.id, 'demoAsync')
  const leftovers = readdirSync(dir).filter((name) => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [])
})

test('McpService prunes idle connections and respects connection limits', async () => {
  const prevIdle = process.env.BIU_MCP_IDLE_TIMEOUT_MS
  process.env.BIU_MCP_IDLE_TIMEOUT_MS = '100'
  try {
    const ctx = await boot()
    ctx.mcp.draft()
    await ctx.mcp.patchConfig('new-server', { command: 'noop' })
    let closedCount = 0
    const fakeConn = {
      id: 'new-server',
      close: async () => {
        closedCount += 1
      },
      callTool: async () => ({ ok: true }),
      serverInfo: () => ({ name: 'fake', version: '1.0' }),
    }
    const map = (ctx.mcp as unknown as { defaultServers: Map<string, Record<string, unknown>> }).defaultServers
    const state = map.get('new-server')!
    state.connection = fakeConn
    state.status = 'ready'
    state.connectedAt = Date.now() - 500
    state.lastUsedAt = Date.now() - 500
    state.inFlightCalls = 1

    // In-flight connection must NOT be pruned
    assert.equal(await ctx.mcp.pruneIdleConnections(), 0)
    assert.equal(closedCount, 0)

    // Once idle, connection is pruned cleanly
    state.inFlightCalls = 0
    assert.equal(await ctx.mcp.pruneIdleConnections(), 1)
    assert.equal(closedCount, 1)
    assert.equal(state.connection, undefined)
    assert.equal(state.status, 'idle')
    assert.equal(state.idleDisconnected, true)
  } finally {
    if (prevIdle === undefined) delete process.env.BIU_MCP_IDLE_TIMEOUT_MS
    else process.env.BIU_MCP_IDLE_TIMEOUT_MS = prevIdle
  }
})

test('patchConfig, collection update, and call propagate quota and permission errors instead of swallowing them', async () => {
  const prevMax = process.env.BIU_MCP_MAX_TENANT_CONNECTIONS
  process.env.BIU_MCP_MAX_TENANT_CONNECTIONS = '1'
  try {
    const ctx = await boot()
    ctx.mcp.draft()
    ctx.mcp.draft()
    await ctx.mcp.patchConfig('new-server', { command: 'noop' })
    await ctx.mcp.patchConfig('new-server-2', { command: 'noop' })

    const map = (ctx.mcp as unknown as { defaultServers: Map<string, Record<string, unknown>> }).defaultServers
    const state1 = map.get('new-server')!
    state1.connection = {
      id: 'new-server',
      close: async () => {},
      callTool: async () => ({ ok: true }),
      serverInfo: () => ({ name: 'fake', version: '1.0' }),
    }
    state1.status = 'ready'
    state1.inFlightCalls = 1

    await assert.rejects(
      () => ctx.mcp.patchConfig('new-server-2', { enabled: true }),
      /mcp tenant connection limit reached/,
    )

    const { mcpCollection } = await import('./collection.ts')
    const col = mcpCollection(ctx.mcp)
    // Reset enabled to false so collection.update triggers setEnabled(true)
    ;(map.get('new-server-2')!.config as { enabled: boolean }).enabled = false
    await assert.rejects(
      async () => col.update!('new-server-2', { enabled: true }),
      /mcp tenant connection limit reached/,
    )

    // Lazy reconnect on idleDisconnected server inside call() propagates quota error instead of "(idle)"
    const state2 = map.get('new-server-2')!
    ;(state2.config as { enabled: boolean }).enabled = true
    state2.idleDisconnected = true
    state2.error = ''
    state2.status = 'idle'
    await assert.rejects(
      () => ctx.mcp.call('new-server-2', 'any_tool', {}),
      /mcp tenant connection limit reached/,
    )
  } finally {
    if (prevMax === undefined) delete process.env.BIU_MCP_MAX_TENANT_CONNECTIONS
    else process.env.BIU_MCP_MAX_TENANT_CONNECTIONS = prevMax
  }
})
