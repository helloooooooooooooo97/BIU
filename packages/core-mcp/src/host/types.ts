import type { McpServerConfig } from './config.ts'

export const CLOUD_STDIO_ERROR = 'stdio MCP servers are disabled in cloud runtime'

export function isMcpPolicyOrQuotaError(error: unknown): boolean {
  const msg = String(error instanceof Error ? error.message : error)
  return (
    msg.includes('permission denied:') ||
    msg.includes('connection limit reached') ||
    msg.includes(CLOUD_STDIO_ERROR) ||
    msg.includes('built-in echo server') ||
    msg.includes('workspace scope is required')
  )
}

export type McpStatus = 'idle' | 'connecting' | 'ready' | 'error'

export type McpServerRow = {
  id: string
  transport: McpServerConfig['transport']
  command: string
  args: string[]
  url: string
  cwd: string
  enabled: boolean
  activationScope?: string
  builtin: boolean
  status: McpStatus
  error: string
  serverName: string
  serverVersion: string
  connectedAt: number
  /** 过滤后暴露给 Agent 的工具数 / 服务器实际提供的工具数 */
  toolCount: number
  totalToolCount: number
  allow: string[]
  deny: string[]
}

export type McpCatalogEntry = { name: string; description?: string; allowed: boolean }
export type McpToolFilterInput = { allow: string[]; deny: string[] }

/**
 * 集合定义（collection.ts）只依赖该接口，不依赖 McpService 实现类，
 * 从而避免 `collection.ts -> index.ts -> collection.ts` 的运行时循环导入。
 * 同步方法保留供本地/单测使用，异步方法（`*Async`）为标准路径。
 */
export interface McpCollectionHost {
  listServers(): McpServerRow[]
  listServersAsync: () => Promise<McpServerRow[]>
  configOf(id: string): McpServerConfig
  configOfAsync: (id: string) => Promise<McpServerConfig>
  catalog(serverId: string): McpCatalogEntry[]
  draft(): McpServerRow
  draftAsync: () => Promise<McpServerRow>
  rename(id: string, next: string): Promise<unknown>
  patchConfig(id: string, patch: Partial<McpServerConfig>): Promise<unknown>
  setToolFilterAsync(id: string, filter: McpToolFilterInput): Promise<unknown>
  setEnabled(id: string, enabled: boolean): Promise<unknown>
  remove(id: string): Promise<unknown>
}
