import type { Context } from 'cordis'
import type { EffectiveAgentActivation } from '@biu/host-storage/activation'
import { currentAgentId } from '@biu/host-runtime/data-paths'
import { getObservabilityPort } from '@biu/host-runtime/ports'
import type { McpToolInfo } from '../client.ts'
import { incompleteReason, toolAllowed, type McpServerConfig } from '../config.ts'
import { isMcpPolicyOrQuotaError, type McpServerRow } from '../types.ts'
import type { ServerState } from './types-and-constants.ts'

export interface McpToolCallDeps {
  refreshCloudStateAsync: () => Promise<void>
  require: (id: string) => ServerState
  canReadServerAsync: (id: string) => Promise<boolean>
  resolveServerAgentActivationAsync: (
    id: string,
    config: McpServerConfig,
    agentId: string,
  ) => Promise<EffectiveAgentActivation>
  resolveEnabledAsync: (id: string, config: McpServerConfig) => Promise<boolean>
  connect: (id: string) => Promise<McpServerRow>
}

export async function invokeMcpToolCall(
  ctx: Context,
  deps: McpToolCallDeps,
  serverId: string,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const obs = getObservabilityPort(ctx)
  const started = performance.now()
  try {
    if (signal?.aborted) throw new Error('cancelled')
    await deps.refreshCloudStateAsync()
    const state = deps.require(serverId)
    if (state.builtin) {
      if (name !== 'mcp_echo') throw new Error(`unknown mcp tool: ${name}`)
      const result = { text: String(args.text ?? '') }
      obs?.recordMcpCall?.({
        error: false,
        serverName: serverId,
        toolName: name,
        durationMs: performance.now() - started,
      })
      return result
    }
    if (!(await deps.canReadServerAsync(serverId))) {
      throw new Error(`permission denied: mcp server is private (${serverId})`)
    }
    // 工具选择是硬约束：被排除的工具即使 Agent 猜到名字也调不动。
    if (!toolAllowed(state.config.tools, name)) {
      throw new Error(`mcp tool disabled by server config: ${serverId}/${name}`)
    }
    const agentId = currentAgentId()
    let connectError: unknown
    if (agentId) {
      const act = await deps.resolveServerAgentActivationAsync(serverId, state.config, agentId)
      if (!act.active) {
        throw new Error(`mcp server disabled for current agent (${act.sourceLabel}): ${serverId}`)
      }
      if (!state.connection && !incompleteReason(state.config)) {
        await deps.connect(serverId).catch((error) => {
          connectError = error
        })
      }
    } else if (!(await deps.resolveEnabledAsync(serverId, state.config))) {
      throw new Error(`mcp server not connected (disabled for current account): ${serverId}`)
    } else if (!state.connection && state.idleDisconnected && !incompleteReason(state.config)) {
      await deps.connect(serverId).catch((error) => {
        connectError = error
      })
    }
    if (signal?.aborted) throw new Error('cancelled')
    if (!state.connection) {
      if (connectError && (isMcpPolicyOrQuotaError(connectError) || !state.error)) {
        throw connectError instanceof Error ? connectError : new Error(String(connectError))
      }
      throw new Error(`mcp server not connected: ${serverId} (${state.error || state.status})`)
    }
    state.lastUsedAt = Date.now()
    state.inFlightCalls += 1
    try {
      const result = await state.connection.callTool(name, args, signal)
      obs?.recordMcpCall?.({
        error: false,
        serverName: serverId,
        toolName: name,
        durationMs: performance.now() - started,
      })
      return result
    } finally {
      state.inFlightCalls = Math.max(0, state.inFlightCalls - 1)
      state.lastUsedAt = Date.now()
    }
  } catch (error) {
    obs?.recordMcpCall?.({
      error: true,
      serverName: serverId,
      toolName: name,
      durationMs: performance.now() - started,
    })
    throw error
  }
}

export interface McpToolsFacade {
  listVisibleServersAsync(): Promise<McpServerRow[]>
  listToolsAsync(serverId?: string): Promise<Array<{ server: string } & McpToolInfo>>
  toolExecutionMode(serverId: string, name: string): 'parallel' | 'exclusive'
  call(serverId: string, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
  addStdio(
    id: string,
    command: string,
    args?: string[],
    extra?: Record<string, unknown>,
  ): Promise<Array<{ server: string } & McpToolInfo>>
  remove(id: string): Promise<{ id: string; removed: true }>
}

function resolveServerArg(args: Record<string, unknown>): string {
  const server = String(args.server ?? '').trim()
  if (server) return server
  return String(args.id ?? '').trim()
}

export function registerMcpTools(ctx: Context, mcp: McpToolsFacade): void {
  ctx.tools.register({
    name: 'mcp_servers',
    description:
      '列出已挂载的 MCP 服务器及连接状态（status: ready/idle/connecting/error）。toolCount 是工具选择后暴露的数量，totalToolCount 是服务器实际提供的数量。',
    parameters: { type: 'object', properties: {} },
    execution: 'parallel',
    annotations: { readOnly: true, destructive: false, idempotent: true },
    execute: () => mcp.listVisibleServersAsync(),
  })
  ctx.tools.register({
    name: 'mcp_list',
    description:
      '列出 MCP 工具（已按各服务器的工具选择过滤）。不传 server（别名：id）就列全部；可传 query 按名称/简介过滤，或 include_schema=false 仅看名称和简介以大幅节省 token。',
    parameters: {
      type: 'object',
      properties: {
        server: { type: 'string', description: '只列这台服务器的工具（规范参数名；与 mcp_servers 返回的 id 对应）' },
        id: { type: 'string', description: '可选别名：等价于 server（与 mcp_servers 返回的 id 一致）；同时传时优先 server' },
        query: { type: 'string', description: '可选：按工具名或描述子串（不区分大小写）过滤' },
        include_schema: {
          type: 'boolean',
          description: '是否包含完整 inputSchema（默认 true；传 false 仅返回 server/name/description 省 token）',
        },
      },
    },
    execution: 'parallel',
    annotations: { readOnly: true, destructive: false, idempotent: true },
    execute: async (args) => {
      const server = resolveServerArg(args)
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
      const includeSchema = args.include_schema !== false
      const listed = await mcp.listToolsAsync(server || undefined)
      const filtered = query
        ? listed.filter(
            (item) =>
              item.name.toLowerCase().includes(query) ||
              String(item.description ?? '').toLowerCase().includes(query),
          )
        : listed
      if (includeSchema) return filtered
      return filtered.map(({ inputSchema: _schema, ...rest }) => rest)
    },
  })
  ctx.tools.register({
    name: 'mcp_call',
    description:
      '调用 MCP 工具。server（别名：id，对应 mcp_servers 返回的 id 或 mcp_list 的 server）与 name 取自 mcp_list；被禁用的工具会直接报错。',
    parameters: {
      type: 'object',
      properties: {
        server: { type: 'string', description: '目标 MCP 服务器标识（别名：id）；同时传时优先 server' },
        id: { type: 'string', description: '可选别名：等价于 server（与 mcp_servers 返回的 id 一致）；同时传时优先 server' },
        name: { type: 'string' },
        arguments: { type: 'object' },
      },
      required: ['name'],
    },
    execution: (args) => mcp.toolExecutionMode(resolveServerArg(args), String(args.name ?? '')),
    annotations: { readOnly: false, destructive: true, idempotent: false },
    execute: (args, signal) => {
      const server = resolveServerArg(args)
      if (!server) {
        throw new Error('missing required argument "server" (alias: "id") for mcp_call')
      }
      return mcp.call(server, String(args.name), (args.arguments as Record<string, unknown>) ?? {}, signal)
    },
  })
  ctx.tools.register({
    name: 'mcp_add_stdio',
    description:
      '挂载 stdio MCP 服务（command + args），写入 .biu/mcp.json 后重启仍在。远端服务器请用 /mcp 表的 add 动作填 url。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        command: { type: 'string' },
        args: { type: 'array', items: { type: 'string' } },
        env: { type: 'object', description: '追加的环境变量' },
        cwd: { type: 'string', description: '子进程工作目录' },
      },
      required: ['id', 'command'],
    },
    annotations: { readOnly: false, destructive: false, idempotent: false },
    execute: (args) =>
      mcp.addStdio(String(args.id), String(args.command), Array.isArray(args.args) ? args.args.map(String) : [], {
        env: args.env,
        cwd: args.cwd,
      }),
  })
  ctx.tools.register({
    name: 'mcp_remove',
    description: '卸载 MCP 服务：断开连接并从 .biu/mcp.json 删掉。只想临时停用请改用 /mcp 表的 disable 动作。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
    annotations: { readOnly: false, destructive: true, idempotent: false },
    execute: (args) => mcp.remove(String(args.id)),
  })
}
