import { networkInterfaces } from 'node:os'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { FILE_TOOL_NAMES, runWithToolPolicy, type ToolExecutionMode } from '@biu/host-tools'
import {
  currentAccountId,
  currentMcpTenant,
  currentRequestWorkspaceId,
  type McpTenant,
  runWithAccount,
  runWithActorContext,
  runWithMcpTenant,
  runWithRequestWorkspace,
} from '@biu/host-runtime/data-paths'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { getAccountPort, getCloudBridgePort, getSqlDriverPort } from '@biu/host-runtime/ports'
import type { Context } from 'cordis'
import type { RouteContext } from '@biu/types/http'
import {
  bearerToken,
  loadOrCreateMcpToken,
  loadOrCreateMcpTokenAsync,
  mcpClientSnippets,
  mcpHostConfigPath,
  rotateMcpTokenAsync,
  tokensMatch,
} from './host-token.ts'

const SERVER_INFO = { name: 'biu', version: '0.1.0' } as const

/** 优先使用工具显式 annotations.readOnly 判定只读性，与并发调度 executionMode 解耦；未声明时回退到 executionMode。 */
export function isMcpWriteCall(
  tools: {
    executionMode(name: string, args?: Record<string, unknown>): ToolExecutionMode
    isReadOnly?(name: string, args?: Record<string, unknown>): boolean
  },
  name: string,
  args: Record<string, unknown> = {},
): boolean {
  if (typeof tools.isReadOnly === 'function') return !tools.isReadOnly(name, args)
  return tools.executionMode(name, args) !== 'parallel'
}

const MCP_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, X-Biu-Workspace-Id, mcp-session-id, mcp-protocol-version, Last-Event-ID',
  'Access-Control-Expose-Headers': 'mcp-session-id, mcp-protocol-version',
}

function stringify(value: unknown) {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function asInputSchema(parameters: unknown) {
  if (parameters && typeof parameters === 'object' && !Array.isArray(parameters)) {
    const record = parameters as Record<string, unknown>
    if (record.type === 'object' || record.properties) return record
  }
  return { type: 'object', properties: {} }
}

function listenHost(host: string) {
  return host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
}

export function isLoopbackAddress(addr?: string | null) {
  const ip = String(addr ?? '')
  return ip === '127.0.0.1' || ip === '::1' || ip === ':ffff:127.0.0.1' || ip === '::ffff:127.0.0.1'
}

/** 给局域网客户端看的 IPv4；0.0.0.0 不能当 URL host。 */
export function lanIPv4() {
  const preferred: string[] = []
  const rest: string[] = []
  for (const addrs of Object.values(networkInterfaces())) {
    for (const item of addrs ?? []) {
      const v4 = item.family === 'IPv4' || (item.family as string | number) === 4
      if (!v4 || item.internal) continue
      if (item.address.startsWith('169.254.')) continue
      if (item.address.startsWith('192.168.') || item.address.startsWith('10.') || item.address.startsWith('172.')) {
        preferred.push(item.address)
      } else {
        rest.push(item.address)
      }
    }
  }
  return preferred[0] || rest[0] || '127.0.0.1'
}

function createBiuMcpServer(ctx: Context) {
  const server = new Server(SERVER_INFO, {
    capabilities: { tools: {} },
    instructions:
      'BIU 工作台的 MCP 入口。默认只开放文件系统 db_* 工具（文件模式）。请求必须带 Authorization: Bearer <token>。' +
      '统一命名约定：db_list path="/" 列出所有表；db_stat 查表结构；db_read 读单条记录；' +
      'db_create 用 records 非空数组新建；db_update 用 fields 对象更新属性；' +
      'db_content / db_file / db_media 统一用 command + value / from 读写正文与附件（command=view 为只读）。',
  })

  server.setRequestHandler(ListToolsRequestSchema, async () =>
    runWithToolPolicy({ mode: 'file' }, () => {
      const tenant = currentMcpTenant()
      const schemas = ctx.tools
        .schemas()
        .filter((item) => !tenant || tenant.allowedTools.includes(item.function.name))
      return {
        tools: schemas.map((item) => {
          const ann = ctx.tools.annotationsOf?.(item.function.name) ?? {}
          const mcpAnnotations: Record<string, boolean> = {}
          if (typeof ann.readOnly === 'boolean') mcpAnnotations.readOnlyHint = ann.readOnly
          if (typeof ann.destructive === 'boolean') mcpAnnotations.destructiveHint = ann.destructive
          if (typeof ann.idempotent === 'boolean') mcpAnnotations.idempotentHint = ann.idempotent
          return {
            name: item.function.name,
            description: item.function.description,
            inputSchema: asInputSchema(item.function.parameters),
            ...(Object.keys(mcpAnnotations).length ? { annotations: mcpAnnotations } : {}),
          }
        }),
      }
    }),
  )

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = String(request.params.name ?? '')
    const rawArgs = request.params.arguments
    if (rawArgs !== undefined && (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
      return {
        content: [{ type: 'text' as const, text: `invalid arguments for ${name}: expected JSON object` }],
        isError: true,
      }
    }
    const args = (rawArgs as Record<string, unknown> | undefined) ?? {}
    const tenant = currentMcpTenant()
    const audit = async (success: boolean) => {
      if (!tenant) return
      const store = getAccountPort(ctx)?.store as
        | (NonNullable<ReturnType<typeof getAccountPort>>['store'] & {
            auditMcpAsync?: (t: McpTenant, toolName: string, ok: boolean) => Promise<void>
          })
        | undefined
      if (typeof store?.auditMcpAsync === 'function') {
        await store.auditMcpAsync(tenant, name, success)
        return
      }
      store?.auditMcp?.(tenant, name, success)
    }
    try {
      if (tenant && !tenant.allowedTools.includes(name)) {
        throw new Error(`这个 MCP 凭证不允许使用该工具: ${name}。可用工具: ${tenant.allowedTools.join(', ')}`)
      }
      if (tenant?.role === 'viewer' && isMcpWriteCall(ctx.tools, name, args)) {
        throw new Error('查看者不能写入')
      }
      const invoke = () => runWithToolPolicy({ mode: 'file' }, () => {
        const available = ctx.tools.schemas().map((item) => item.function.name)
        if (!available.includes(name)) {
          throw new Error(`unknown tool: ${name}. Available tools: ${available.join(', ')}`)
        }
        return ctx.tools.invoke(name, args)
      })
      const result = tenant
        ? await runWithAccount(tenant.accountId, () =>
            runWithRequestWorkspace(tenant.workspaceId, () =>
              runWithActorContext(
                {
                  type: 'mcp',
                  actorId: tenant.credentialId,
                  delegatedBy: tenant.accountId,
                  invokerId: tenant.accountId,
                  ...(tenant.role === 'viewer' ? { maxRole: 'viewer' as const } : {}),
                },
                invoke,
              ),
            ),
          )
        : await invoke()
      await audit(true)
      return { content: [{ type: 'text' as const, text: stringify(result) }] }
    } catch (error) {
      await audit(false)
      return {
        content: [{ type: 'text' as const, text: String(error instanceof Error ? error.message : error) }],
        isError: true,
      }
    }
  })

  return server
}

function applyCors(route: RouteContext) {
  for (const [key, value] of Object.entries(MCP_CORS)) {
    if (!route.res.getHeader(key)) route.res.setHeader(key, value)
  }
}

export function applyHostServer(ctx: Context) {
  const path = mcpHostConfigPath()
  const sqlDriver = () => getSqlDriverPort(ctx) ?? null
  let token = ''
  let tokenLoaded = false
  let tokenPromise: Promise<string> | null = null

  async function ensureTokenAsync(): Promise<string> {
    const fromEnv = String(process.env.BIU_MCP_TOKEN ?? '').trim()
    if (fromEnv) {
      token = fromEnv
      tokenLoaded = true
      return token
    }
    const sql = sqlDriver()
    if (tokenLoaded && token && !sql) return token
    if (!tokenPromise) {
      tokenPromise = loadOrCreateMcpTokenAsync(sql, path)
        .then((loaded) => {
          token = loaded
          tokenLoaded = true
          return loaded
        })
        .finally(() => {
          tokenPromise = null
        })
    }
    return tokenPromise
  }

  if (getRuntimePolicy().hostMode !== 'cloud' && !sqlDriver()) {
    token = loadOrCreateMcpToken(path)
    tokenLoaded = true
  } else {
    void ensureTokenAsync().catch((error) => {
      console.warn('[mcp] failed to load host token', error)
    })
  }
  let listenPort = ctx.http.config.port
  let sharePort = ctx.http.config.sharePort

  ctx.on('http/ready', ({ port }) => {
    listenPort = port
  })
  ctx.on('http/share-ready', ({ port }) => {
    sharePort = port
  })

  function localUrl() {
    const host = listenHost(ctx.http.config.host)
    return `http://${host}:${listenPort}/api/mcp`
  }

  function publicUrl() {
    if (sharePort > 0) {
      const bind = ctx.http.config.shareHost
      const host = bind === '0.0.0.0' || bind === '::' ? lanIPv4() : listenHost(bind)
      return `http://${host}:${sharePort}/api/mcp`
    }
    return localUrl()
  }

  function payload(workspaceId?: string) {
    const url = publicUrl()
    const local = localUrl()
    const shareBind = ctx.http.config.shareHost
    return {
      url,
      localUrl: local,
      bind: sharePort > 0 ? shareBind || '0.0.0.0' : listenHost(ctx.http.config.host),
      token,
      tools: [...FILE_TOOL_NAMES],
      clients: mcpClientSnippets(url, token, workspaceId),
      ...(workspaceId ? { workspaceId } : {}),
      note:
        'MCP 与工作台复用同一个局域网端口，账号 API 与 MCP 均执行鉴权。' +
        '调用必须带 Authorization: Bearer <token>；token 只在本机 info 里明文给出。',
    }
  }

  async function mcpTenantAsync(route: RouteContext) {
    const got = bearerToken(route.req.headers.authorization)
    const store = getAccountPort(ctx)?.store as
      | (NonNullable<ReturnType<typeof getAccountPort>>['store'] & {
          resolveMcpCredentialAsync?: (token: string) => Promise<McpTenant | null>
        })
      | undefined
    const credential = got
      ? typeof store?.resolveMcpCredentialAsync === 'function'
        ? await store.resolveMcpCredentialAsync(got)
        : store?.resolveMcpCredential?.(got)
      : null
    if (credential) return credential
    if (getRuntimePolicy().authzMode !== 'rbac') {
      const expected = await ensureTokenAsync()
      if (tokensMatch(got, expected)) return null
    }
    route.send(401, { error: 'mcp token required — 使用绑定空间的凭证' })
    return false as const
  }

  ctx.http.route('GET', '/api/mcp/info', async (route) => {
    applyCors(route)
    if (getRuntimePolicy().hostMode === 'cloud') {
      const accountId = currentAccountId()
      const workspaceId = currentRequestWorkspaceId()
      if (!accountId) return route.send(401, { error: '需要登录' })
      if (!workspaceId) return route.send(400, { error: '需要空间' })
      const store = getAccountPort(ctx)?.store
      const member =
        typeof store?.isMemberAsync === 'function'
          ? await store.isMemberAsync(accountId, workspaceId)
          : Boolean(store?.isMember?.(accountId, workspaceId))
      if (!member) return route.send(403, { error: '不在这个空间' })
      const { token: _token, clients: _clients, ...safe } = payload()
      return route.send(200, { ...safe, token: '', online: true, workspaceId })
    }
    if (!isLoopbackAddress(route.req.socket.remoteAddress) && (await mcpTenantAsync(route)) === false) return
    const actor = await localActorAsync(route)
    const workspaceId = actor?.workspaceId || ''
    const cloudBridge = getCloudBridgePort(ctx)
    const account = getAccountPort(ctx)
    const location = workspaceId
      ? (cloudBridge?.workspaceLocation(workspaceId) ?? account?.workspaceLocation?.(workspaceId))
      : undefined
    if (workspaceId && location === 'cloud') {
      const connection =
        (actor?.accountId ? cloudBridge?.cloudConnection(actor.accountId) : null) ??
        cloudBridge?.linkedCloud(actor?.accountId) ??
        (actor?.accountId ? account?.cloudConnection?.(actor.accountId) : null) ??
        account?.linkedCloud?.(actor?.accountId)
      if (!connection?.origin) return route.send(401, { error: '请先连接云端账号' })
      return route.send(200, {
        url: `${connection.origin}/api/mcp`,
        tools: [...FILE_TOOL_NAMES],
        token: '',
        online: true,
        workspaceId,
        note: '当前为云端空间，MCP 地址与空间凭证由远程主机提供。',
      })
    }
    await ensureTokenAsync()
    route.send(200, payload(workspaceId || undefined))
  })

  ctx.http.route('POST', '/api/mcp/rotate', async (route) => {
    applyCors(route)
    if (getRuntimePolicy().hostMode === 'cloud') {
      route.send(410, { error: '在线模式请使用空间 MCP 凭证' })
      return
    }
    const workspaceId = String(route.req.headers['x-biu-workspace-id'] ?? '').trim()
    const location = workspaceId
      ? (getCloudBridgePort(ctx)?.workspaceLocation(workspaceId) ?? getAccountPort(ctx)?.workspaceLocation?.(workspaceId))
      : undefined
    if (workspaceId && location === 'cloud') {
      route.send(410, { error: '云端空间请使用空间 MCP 凭证' })
      return
    }
    if ((await mcpTenantAsync(route)) === false) return
    token = await rotateMcpTokenAsync(sqlDriver(), path)
    tokenLoaded = true
    route.send(200, payload())
  })

  async function localActorAsync(route: RouteContext) {
    const headerWorkspace = String(route.req.headers['x-biu-workspace-id'] ?? '').trim()
    const store = getAccountPort(ctx)?.store as
      | (NonNullable<ReturnType<typeof getAccountPort>>['store'] & {
          activeLocalActorAsync?: (requestedWorkspaceId?: string) => Promise<{ accountId: string; workspaceId: string } | null>
        })
      | undefined
    const existingAccount = currentAccountId()
    if (existingAccount) {
      const headerAllowed = headerWorkspace
        ? typeof store?.isMemberAsync === 'function'
          ? await store.isMemberAsync(existingAccount, headerWorkspace)
          : Boolean(store?.isMember?.(existingAccount, headerWorkspace))
        : false
      const workspaceId = headerAllowed
        ? headerWorkspace
        : currentRequestWorkspaceId() ||
          (typeof store?.accountActiveWorkspaceAsync === 'function'
            ? await store.accountActiveWorkspaceAsync(existingAccount)
            : store?.accountActiveWorkspace?.(existingAccount)) ||
          (typeof store?.activeWorkspaceIdAsync === 'function'
            ? await store.activeWorkspaceIdAsync()
            : store?.activeWorkspaceId?.()) ||
          ''
      return { accountId: existingAccount, workspaceId }
    }
    if (typeof store?.activeLocalActorAsync === 'function') {
      return (await store.activeLocalActorAsync(headerWorkspace)) ?? null
    }
    return store?.activeLocalActor?.(headerWorkspace) ?? null
  }

  const handle = async (route: RouteContext) => {
    applyCors(route)
    const tenant = await mcpTenantAsync(route)
    if (tenant === false) return
    const actor = tenant ? null : await localActorAsync(route)
    const method = (route.req.method ?? 'GET').toUpperCase()
    let parsed: unknown
    if (method === 'POST') {
      try {
        parsed = await route.json()
      } catch {
        route.send(400, {
          jsonrpc: '2.0',
          error: { code: -32700, message: 'Parse error: invalid JSON body' },
          id: null,
        })
        return
      }
    }
    const server = createBiuMcpServer(ctx)
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    try {
      await server.connect(transport)
      const run = () => transport.handleRequest(route.req, route.res, parsed)
      if (tenant) await runWithMcpTenant(tenant, run)
      else if (actor) await runWithAccount(actor.accountId, () => runWithRequestWorkspace(actor.workspaceId, run))
      else await run()
    } finally {
      await transport.close().catch(() => undefined)
      await server.close().catch(() => undefined)
    }
  }

  ctx.http.route('POST', '/api/mcp', handle)
  ctx.http.route('GET', '/api/mcp', handle)
  ctx.http.route('DELETE', '/api/mcp', handle)
}
