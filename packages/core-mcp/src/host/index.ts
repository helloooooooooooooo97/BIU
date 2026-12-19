import { Service, type Context } from 'cordis'
import type { EffectiveAgentActivation, EffectiveViewerActivation } from '@biu/host-storage/activation'
import { currentAgentId } from '@biu/host-runtime/data-paths'
import {
  bindObservability,
  getObservabilityPort,
  type LocalMcpEndpointInfo,
} from '@biu/host-runtime/ports'
import { mcpCollection } from './collection.ts'
import { incompleteReason, toolAllowed, type McpServerConfig, type McpToolFilter } from './config.ts'
import { applyHostServer } from './serve.ts'
import type { McpServerRow } from './types.ts'
import { McpActivationAuthz } from './service/activation-authz.ts'
import { McpConfigStore } from './service/config-store.ts'
import { McpConnectionManager } from './service/connection-manager.ts'
import { McpServerMutations } from './service/server-mutations.ts'
import { invokeMcpToolCall, registerMcpTools } from './service/tools-registration.ts'
import { mcpIdleSweepMs, visibleToolsForState, type ServerState } from './service/types-and-constants.ts'

export { CLOUD_STDIO_ERROR, isMcpPolicyOrQuotaError, type McpServerRow, type McpStatus } from './types.ts'
export {
  DEFAULT_MAX_GLOBAL_MCP_CONNECTIONS,
  DEFAULT_MAX_TENANT_MCP_CONNECTIONS,
  DEFAULT_MCP_IDLE_TIMEOUT_MS,
} from './service/types-and-constants.ts'
export type { McpServerConfig, McpToolFilter }
export { mcpConfigPath, parseMcpConfig, serializeMcpConfig, toolAllowed } from './config.ts'

export class McpService extends Service {
  private readonly store: McpConfigStore
  private readonly authz: McpActivationAuthz
  private readonly connections: McpConnectionManager
  private readonly mutations: McpServerMutations
  private readonly defaultServers: Map<string, ServerState>
  private localEndpointResolver: ((workspaceId?: string) => Promise<LocalMcpEndpointInfo | null>) | null = null

  constructor(ctx: Context) {
    super(ctx, 'mcp')
    this.store = new McpConfigStore(ctx)
    this.defaultServers = this.store.defaultServers
    this.authz = new McpActivationAuthz(ctx, this.store)
    this.connections = new McpConnectionManager(this.store, {
      onChanged: () => this.changed(),
      rowAsync: (state) => this.authz.rowAsync(state),
    })
    this.mutations = new McpServerMutations(this.store, this.authz, {
      onChanged: () => this.changed(),
      connect: (id) => this.connect(id),
      disconnect: (id) => this.disconnect(id),
    })

    ctx.effect(() => {
      const offDeleted = ctx.on('workspace/deleted', ({ workspaceId }) => {
        this.store.handleWorkspaceDeleted(workspaceId)
      })
      const offRevoked = ctx.on('tenant/revoked', ({ accountId, workspaceId }) => {
        this.store.handleTenantRevoked(accountId, workspaceId)
      })
      const idleTimer = setInterval(() => {
        const obs = getObservabilityPort(ctx)
        const run = () => void this.pruneIdleConnections().catch(() => undefined)
        if (obs?.runWithObsContext) obs.runWithObsContext('mcp:idle-prune', run)
        else run()
      }, mcpIdleSweepMs())
      idleTimer.unref?.()
      return () => {
        clearInterval(idleTimer)
        offDeleted()
        offRevoked()
        void this.connections.closeAll().catch(() => undefined)
      }
    }, 'mcp.dispose-all')

    ctx.inject(['database'], (inner) => {
      inner.database.register(mcpCollection(this))
    })

    bindObservability(ctx, 'mcp.observability', (obs) => [
      obs.registerGauge('mcp', () => this.connections.getGaugeSnapshot()),
      obs.registerCacheStat('mcp.workspaceConfigs', () => this.store.getWorkspaceConfigsCacheStats()),
      obs.registerCacheStat('mcp.userEnabledCache', () => this.store.getUserEnabledCacheStats()),
    ])
  }

  private get servers(): Map<string, ServerState> {
    return this.store.getServersBucket()
  }

  private changed() {
    this.ctx.emit('hub/change')
    try {
      this.ctx.emit('database/change')
    } catch {
      // File System 还没挂上时不影响 MCP 自身。
    }
  }

  resolveServerViewerActivation(id: string, config: McpServerConfig): EffectiveViewerActivation {
    return this.authz.resolveServerViewerActivation(id, config)
  }

  resolveServerAgentActivation(id: string, config: McpServerConfig, agentId: string): EffectiveAgentActivation {
    return this.authz.resolveServerAgentActivation(id, config, agentId)
  }

  syncActivationConnection(id: string) {
    return this.mutations.syncActivationConnection(id)
  }

  /** 读 .biu/mcp.json（或云端 SQL `mcp_servers`）并连上当前账号 enabled 的 server。连接失败只记在行上，不拖住启动。 */
  async restore() {
    const bucket = await this.store.restoreFromStorageAsync()
    if (!bucket) return
    this.changed()
    const pending: Promise<unknown>[] = []
    for (const state of bucket.values()) {
      if (state.builtin || incompleteReason(state.config)) continue
      const enabled = await this.authz.resolveEnabledAsync(state.config.id, state.config)
      if (enabled) pending.push(this.connect(state.config.id).catch(() => undefined))
    }
    await Promise.all(pending)
  }

  pruneIdleConnections(now = Date.now()): Promise<number> {
    return this.connections.pruneIdleConnections(now)
  }

  connect(id: string) {
    return this.connections.connect(id)
  }

  disconnect(id: string) {
    return this.connections.disconnect(id)
  }

  upsert(raw: Record<string, unknown> & { id: string }) {
    return this.mutations.upsert(raw)
  }

  setEnabled(id: string, enabled: boolean) {
    return this.mutations.setEnabled(id, enabled)
  }

  configOf(id: string): McpServerConfig {
    const state = this.store.require(id)
    return {
      ...state.config,
      enabled: state.builtin ? true : this.authz.resolveEnabled(id, state.config),
      args: [...state.config.args],
      tools: { ...state.config.tools },
    }
  }

  async configOfAsync(id: string): Promise<McpServerConfig> {
    await this.store.refreshCloudStateAsync()
    const state = this.store.require(id)
    return {
      ...state.config,
      enabled: state.builtin ? true : await this.authz.resolveEnabledAsync(id, state.config),
      args: [...state.config.args],
      tools: { ...state.config.tools },
    }
  }

  rename(id: string, nextId: string) {
    return this.mutations.rename(id, nextId)
  }

  patchConfig(id: string, patch: Partial<McpServerConfig>) {
    return this.mutations.patchConfig(id, patch)
  }

  setToolFilter(id: string, filter: unknown) {
    return this.mutations.setToolFilter(id, filter)
  }

  setToolFilterAsync(id: string, filter: unknown) {
    return this.mutations.setToolFilterAsync(id, filter)
  }

  remove(id: string) {
    return this.mutations.remove(id)
  }

  refresh(id: string) {
    return this.connections.refresh(id)
  }

  draft() {
    return this.mutations.draft()
  }

  draftAsync() {
    return this.mutations.draftAsync()
  }

  /** 兼容旧签名：等价于 upsert 一台 stdio server 并连上。 */
  async addStdio(id: string, command: string, args: string[] = [], extra: Record<string, unknown> = {}) {
    await this.upsert({ ...extra, id, command, args, transport: 'stdio' })
    return this.listToolsAsync()
  }

  listTools(serverId?: string) {
    const agentId = currentAgentId()
    const states = (serverId ? [this.store.require(serverId)] : [...this.servers.values()]).filter((state) => {
      if (state.builtin) return true
      if (!this.authz.canReadServer(state.config.id)) return false
      if (agentId) {
        const act = this.authz.resolveServerAgentActivation(state.config.id, state.config, agentId)
        return serverId ? act.active : act.autoInject
      }
      return this.authz.resolveEnabled(state.config.id, state.config)
    })
    return states.flatMap((state) =>
      visibleToolsForState(state).map((tool) => ({ server: state.config.id, ...tool })),
    )
  }

  toolExecutionMode(serverId: string, name: string): 'parallel' | 'exclusive' {
    const state = this.servers.get(serverId)
    const tool = state && visibleToolsForState(state).find((item) => item.name === name)
    return tool?.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true
      ? 'parallel'
      : 'exclusive'
  }

  /** 未过滤的全量清单，供 /mcp 表勾选工具用。 */
  catalog(serverId: string) {
    const state = this.store.require(serverId)
    return state.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      allowed: state.builtin || toolAllowed(state.config.tools, tool.name),
    }))
  }

  listServers(): McpServerRow[] {
    return [...this.servers.values()]
      .map((state) => this.authz.row(state))
      .sort((a, b) => a.id.localeCompare(b.id))
  }

  async listServersAsync(): Promise<McpServerRow[]> {
    await this.store.refreshCloudStateAsync()
    const rows = await Promise.all([...this.servers.values()].map((state) => this.authz.rowAsync(state)))
    return rows.sort((a, b) => a.id.localeCompare(b.id))
  }

  listVisibleServers(): McpServerRow[] {
    const agentId = currentAgentId()
    return this.listServers().filter((row) => {
      if (row.builtin) return true
      if (!this.authz.canReadServer(row.id)) return false
      if (!agentId) return true
      const state = this.servers.get(row.id)
      if (!state) return false
      return this.authz.resolveServerAgentActivation(row.id, state.config, agentId).active
    })
  }

  async listVisibleServersAsync(): Promise<McpServerRow[]> {
    const agentId = currentAgentId()
    const all = await this.listServersAsync()
    const out: McpServerRow[] = []
    for (const row of all) {
      if (row.builtin) {
        out.push(row)
        continue
      }
      if (!(await this.authz.canReadServerAsync(row.id))) continue
      if (!agentId) {
        out.push(row)
        continue
      }
      const state = this.servers.get(row.id)
      if (!state) continue
      if ((await this.authz.resolveServerAgentActivationAsync(row.id, state.config, agentId)).active) {
        out.push(row)
      }
    }
    return out
  }

  async listToolsAsync(serverId?: string) {
    await this.store.refreshCloudStateAsync()
    const agentId = currentAgentId()
    const candidates = serverId ? [this.store.require(serverId)] : [...this.servers.values()]
    const states: ServerState[] = []
    for (const state of candidates) {
      if (state.builtin) {
        states.push(state)
        continue
      }
      if (!(await this.authz.canReadServerAsync(state.config.id))) continue
      if (agentId) {
        const act = await this.authz.resolveServerAgentActivationAsync(state.config.id, state.config, agentId)
        if (serverId ? act.active : act.autoInject) states.push(state)
      } else if (await this.authz.resolveEnabledAsync(state.config.id, state.config)) {
        states.push(state)
      }
    }
    return states.flatMap((state) =>
      visibleToolsForState(state).map((tool) => ({ server: state.config.id, ...tool })),
    )
  }

  /** @internal */
  setLocalEndpointResolver(
    resolver: ((workspaceId?: string) => Promise<LocalMcpEndpointInfo | null>) | null,
  ) {
    this.localEndpointResolver = resolver
  }

  async getLocalEndpointAsync(workspaceId?: string): Promise<LocalMcpEndpointInfo | null> {
    if (!this.localEndpointResolver) return null
    return this.localEndpointResolver(workspaceId)
  }

  call(serverId: string, name: string, args: Record<string, unknown>, signal?: AbortSignal) {
    return invokeMcpToolCall(
      this.ctx,
      {
        refreshCloudStateAsync: () => this.store.refreshCloudStateAsync(),
        require: (id) => this.store.require(id),
        canReadServerAsync: (id) => this.authz.canReadServerAsync(id),
        resolveServerAgentActivationAsync: (id, config, agentId) =>
          this.authz.resolveServerAgentActivationAsync(id, config, agentId),
        resolveEnabledAsync: (id, config) => this.authz.resolveEnabledAsync(id, config),
        connect: (id) => this.connect(id),
      },
      serverId,
      name,
      args,
      signal,
    )
  }
}

export const name = 'mcp'
export const inject = ['tools']

export function apply(ctx: Context) {
  const mcp = new McpService(ctx)
  void mcp.restore().catch(() => undefined)
  ctx.inject(['http'], (inner) => {
    const hostServer = applyHostServer(inner)
    mcp.setLocalEndpointResolver(hostServer.getLocalEndpointAsync)
    inner.effect(() => () => {
      mcp.setLocalEndpointResolver(null)
    })
  })
  registerMcpTools(ctx, mcp)
}
