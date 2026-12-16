import type { EffectiveViewerActivation } from '@biu/host-storage/activation'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import type { McpConnection, McpToolInfo } from '../client.ts'
import {
  incompleteReason,
  normalizeServerConfig,
  toolAllowed,
  type McpServerConfig,
} from '../config.ts'
import { CLOUD_STDIO_ERROR, type McpServerRow, type McpStatus } from '../types.ts'

export const DEFAULT_MAX_TENANT_MCP_CONNECTIONS = 10
export const DEFAULT_MAX_GLOBAL_MCP_CONNECTIONS = 100
export const DEFAULT_MCP_IDLE_TIMEOUT_MS = 30 * 60_000
export const DEFAULT_MCP_IDLE_SWEEP_MS = 60_000
export const MAX_USER_ENABLED_CACHE = 512
export const MAX_WORKSPACE_CONFIGS_CACHE = 256

export const MCP_DIAL_KEYS = ['transport', 'command', 'args', 'env', 'cwd', 'url', 'headers'] as const

export function positiveIntEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name])
  return Number.isInteger(raw) && raw > 0 ? raw : fallback
}

export function maxTenantMcpConnections(): number {
  return positiveIntEnv('BIU_MCP_MAX_TENANT_CONNECTIONS', DEFAULT_MAX_TENANT_MCP_CONNECTIONS)
}

export function maxGlobalMcpConnections(): number {
  return positiveIntEnv('BIU_MCP_MAX_GLOBAL_CONNECTIONS', DEFAULT_MAX_GLOBAL_MCP_CONNECTIONS)
}

export function mcpIdleTimeoutMs(): number {
  return positiveIntEnv('BIU_MCP_IDLE_TIMEOUT_MS', DEFAULT_MCP_IDLE_TIMEOUT_MS)
}

export function mcpIdleSweepMs(): number {
  return positiveIntEnv('BIU_MCP_IDLE_SWEEP_MS', DEFAULT_MCP_IDLE_SWEEP_MS)
}

export function assertCloudTransportAllowed(transport: McpServerConfig['transport']): void {
  if (!getRuntimePolicy().allowHostProcess && transport === 'stdio') {
    throw new Error(CLOUD_STDIO_ERROR)
  }
}

/** 进程内 echo：不依赖子进程，让 MCP 这条缝在没有任何外部 server 时也可自检。 */
export const ECHO_TOOLS: McpToolInfo[] = [
  {
    name: 'mcp_echo',
    description: 'echo arguments',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
]

export type ServerState = {
  config: McpServerConfig
  status: McpStatus
  error: string
  tools: McpToolInfo[]
  connection?: McpConnection
  connectedAt: number
  lastUsedAt: number
  inFlightCalls: number
  connectEpoch: number
  idleDisconnected?: boolean
  builtin: boolean
}

export interface UserEnabledScope {
  wsId: string
  accountId: string
  rawWorkspaceId: string
  rawAccountId: string
}

export interface PersistedConfigMutation {
  deleteId?: string
  set?: { id: string; config: McpServerConfig; state?: ServerState; initialUserEnabled?: boolean }
  migrateEnabledFromId?: string
}

export function cloneServerConfig(config: McpServerConfig): McpServerConfig {
  return {
    ...config,
    args: [...config.args],
    env: { ...config.env },
    headers: { ...config.headers },
    tools: { allow: [...config.tools.allow], deny: [...config.tools.deny] },
  }
}

export function echoState(): ServerState {
  const now = Date.now()
  return {
    config: normalizeServerConfig('echo', { command: 'builtin:echo' })!,
    status: 'ready',
    error: '',
    tools: ECHO_TOOLS,
    connectedAt: now,
    lastUsedAt: now,
    inFlightCalls: 0,
    connectEpoch: 0,
    builtin: true,
  }
}

export function createIdleServerState(config: McpServerConfig): ServerState {
  return {
    config,
    status: 'idle',
    error: '',
    tools: [],
    connectedAt: 0,
    lastUsedAt: 0,
    inFlightCalls: 0,
    connectEpoch: 0,
    builtin: false,
  }
}

export function sanitizeWorkspaceSegment(id: string): string {
  return id.trim().replace(/[^a-zA-Z0-9_-]/g, '')
}

export function sanitizeAccountSegment(id: string): string {
  return id.trim().replace(/[^a-zA-Z0-9_-]/g, '')
}

export function visibleToolsForState(state: ServerState): McpToolInfo[] {
  if (state.builtin) return state.tools
  return state.tools.filter((tool) => toolAllowed(state.config.tools, tool.name))
}

export function buildServerRow(state: ServerState, view: EffectiveViewerActivation | null): McpServerRow {
  const info = state.connection?.serverInfo()
  // 草稿行没有真错误，但要在 error 列告诉用户还差什么。
  const missing = state.builtin ? '' : incompleteReason(state.config)
  return {
    id: state.config.id,
    transport: state.config.transport,
    command: state.config.command,
    args: [...state.config.args],
    url: state.config.url,
    cwd: state.config.cwd,
    enabled: state.builtin ? true : Boolean(view?.enabled),
    activationScope: state.builtin ? '内置' : (view?.summary ?? '停用'),
    builtin: state.builtin,
    status: state.status,
    error: state.error || missing,
    serverName: info?.name ?? '',
    serverVersion: info?.version ?? '',
    connectedAt: state.connectedAt,
    toolCount: visibleToolsForState(state).length,
    totalToolCount: state.tools.length,
    allow: [...state.config.tools.allow],
    deny: [...state.config.tools.deny],
  }
}
