import { randomBytes } from 'node:crypto'
import { emptyActivationBundle } from '@biu/host-storage/activation'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import {
  incompleteReason,
  normalizeServerConfig,
  normalizeToolFilter,
  type McpServerConfig,
} from '../config.ts'
import { isMcpPolicyOrQuotaError, type McpServerRow } from '../types.ts'
import type { McpActivationAuthz } from './activation-authz.ts'
import type { McpConfigStore } from './config-store.ts'
import { assertCloudTransportAllowed, MCP_DIAL_KEYS } from './types-and-constants.ts'

export interface McpServerMutationCallbacks {
  onChanged: () => void
  connect: (id: string) => Promise<McpServerRow>
  disconnect: (id: string) => Promise<McpServerRow>
}

export class McpServerMutations {
  constructor(
    private readonly store: McpConfigStore,
    private readonly authz: McpActivationAuthz,
    private readonly cb: McpServerMutationCallbacks,
  ) {}

  async syncActivationConnection(id: string): Promise<void> {
    await this.store.refreshCloudStateAsync()
    const state = this.store.getServersBucket().get(id)
    if (!state || state.builtin) return
    const actCtx = await this.authz.activationContextAsync()
    const hasAnyEnabled = Boolean(
      actCtx && (await actCtx.activations.hasAnyEnabledRuleAsync?.(actCtx.workspaceId, 'mcp', id)),
    )
    const shouldConnect = (await this.authz.resolveEnabledAsync(id, state.config)) || hasAnyEnabled
    this.cb.onChanged()
    if (shouldConnect) {
      if (!state.connection && !incompleteReason(state.config)) {
        await this.cb.connect(id).catch(() => undefined)
      }
      return
    }
    if (state.connection) {
      await this.cb.disconnect(id).catch(() => undefined)
    }
  }

  /** 挂载/覆盖一台 server，落盘到共享配置（云端写 SQL `mcp_servers`）。当前账号 enabled 时立刻连。 */
  async upsert(raw: Record<string, unknown> & { id: string }): Promise<McpServerRow> {
    await this.store.refreshCloudStateAsync()
    const config = normalizeServerConfig(raw.id, raw)
    if (!config) throw new Error(`invalid mcp server config: ${raw.id}`)
    assertCloudTransportAllowed(config.transport)
    if (config.id === 'echo') throw new Error('echo is reserved for the built-in server')
    const existing = this.store.getServersBucket().get(config.id)
    if (existing?.connection) await this.cb.disconnect(config.id)
    await this.store.mutatePersistedConfigsAsync({
      set: { id: config.id, config, initialUserEnabled: config.enabled },
    })
    if (await this.authz.resolveEnabledAsync(config.id, config)) await this.cb.connect(config.id)
    return this.authz.rowAsync(this.store.require(config.id))
  }

  async setEnabled(id: string, enabled: boolean): Promise<McpServerRow> {
    await this.store.refreshCloudStateAsync()
    const state = this.store.require(id)
    if (state.builtin) throw new Error('built-in echo server is always enabled')
    const scope = this.store.userEnabledScope()
    const actCtx = await this.authz.activationContextAsync()
    if (scope) {
      if (
        (await this.authz.hasServerPolicyAsync(id, scope.rawWorkspaceId)) &&
        !(await this.authz.canReadServerAsync(id))
      ) {
        throw new Error(`permission denied: mcp server is private (${id})`)
      }
      await this.store.writeUserEnabledAsync(scope.wsId, scope.accountId, id, enabled)
      if (actCtx) {
        const current =
          (await actCtx.activations.bundleForAsync?.({
            workspaceId: actCtx.workspaceId,
            resourceKind: 'mcp',
            resourceId: id,
            accountId: actCtx.accountId,
          })) ?? emptyActivationBundle()
        await actCtx.activations.setRuleAsync?.({
          workspaceId: actCtx.workspaceId,
          resourceKind: 'mcp' as const,
          resourceId: id,
          scopeKind: 'account' as const,
          accountId: actCtx.accountId,
          enabled,
          targetMode: current.personalRule?.targetMode ?? ('all' as const),
          agentIds: current.personalRule?.agentIds ?? [],
          updatedBy: actCtx.accountId,
        })
      }
      this.cb.onChanged()
      if (!enabled) {
        const hasAny = Boolean(
          actCtx && (await actCtx.activations.hasAnyEnabledRuleAsync?.(actCtx.workspaceId, 'mcp', id)),
        )
        if (hasAny) {
          return this.authz.rowAsync(this.store.require(id))
        }
        return this.cb.disconnect(id)
      }
      return this.cb.connect(id)
    }
    if (actCtx) {
      const current =
        (await actCtx.activations.bundleForAsync?.({
          workspaceId: actCtx.workspaceId,
          resourceKind: 'mcp',
          resourceId: id,
          accountId: actCtx.accountId,
        })) ?? emptyActivationBundle()
      if (current.personalRule) {
        await actCtx.activations.setRuleAsync?.({
          workspaceId: actCtx.workspaceId,
          resourceKind: 'mcp' as const,
          resourceId: id,
          scopeKind: 'account' as const,
          accountId: actCtx.accountId,
          enabled,
          targetMode: current.personalRule?.targetMode ?? ('all' as const),
          agentIds: current.personalRule?.agentIds ?? [],
          updatedBy: actCtx.accountId,
        })
      }
    }
    const nextConfig = { ...state.config, enabled }
    await this.store.mutatePersistedConfigsAsync({ set: { id, config: nextConfig, state } })
    if (!enabled) return this.cb.disconnect(id)
    return this.cb.connect(id)
  }

  /** 改 id：迁移配置并按需重连。表格里改「服务器」列走这条。 */
  async rename(id: string, nextId: string): Promise<McpServerRow> {
    await this.store.refreshCloudStateAsync()
    const state = this.store.require(id)
    if (state.builtin) throw new Error('cannot rename the built-in echo server')
    const wanted = String(nextId ?? '').trim()
    if (wanted === id) return this.authz.rowAsync(state)
    if (this.store.getServersBucket().has(wanted)) throw new Error(`mcp server already exists: ${wanted}`)
    if (await this.authz.isRecordTakenByOtherWorkspaceAsync(wanted)) {
      throw new Error(`mcp server already exists: ${wanted}`)
    }
    const config = normalizeServerConfig(wanted, { ...state.config, id: wanted })
    if (!config) throw new Error(`invalid mcp server id: ${nextId}`)
    const wasConnected = Boolean(state.connection)
    const wasEnabled = await this.authz.resolveEnabledAsync(id, state.config)
    await state.connection?.close()
    await this.store.mutatePersistedConfigsAsync({ deleteId: id, set: { id: wanted, config }, migrateEnabledFromId: id })
    if (wasConnected || (wasEnabled && !incompleteReason(config))) {
      await this.cb.connect(wanted).catch(() => undefined)
    }
    this.cb.onChanged()
    return this.authz.rowAsync(this.store.require(wanted))
  }

  /**
   * 合并配置字段。只有连接参数变了才重连；工具选择与开关各走各的路，
   * 这样在表格里改一个 deny 不会白白掐断一条正常连接。
   */
  async patchConfig(id: string, patch: Partial<McpServerConfig>): Promise<McpServerRow> {
    await this.store.refreshCloudStateAsync()
    const state = this.store.require(id)
    if (state.builtin) throw new Error('cannot edit the built-in echo server')
    const scope = this.store.userEnabledScope()
    const patchKeys = Object.keys(patch).filter((k) => patch[k as keyof McpServerConfig] !== undefined)
    if (scope && patchKeys.length === 1 && patchKeys[0] === 'enabled') {
      return this.setEnabled(id, patch.enabled !== false).catch((error) => {
        if (isMcpPolicyOrQuotaError(error)) throw error
        return this.authz.rowAsync(this.store.require(id))
      })
    }
    const before = state.config
    const beforeEnabled = await this.authz.resolveEnabledAsync(id, before)
    const { enabled: nextEnabledRaw, ...sharedPatch } = patch
    const merged = normalizeServerConfig(id, {
      ...before,
      ...(scope ? sharedPatch : patch),
      id,
    })
    if (!merged) throw new Error(`invalid mcp server config: ${id}`)
    assertCloudTransportAllowed(merged.transport)
    const redial = MCP_DIAL_KEYS.some((key) => JSON.stringify(before[key]) !== JSON.stringify(merged[key]))
    if (scope && nextEnabledRaw !== undefined) {
      await this.store.writeUserEnabledAsync(scope.wsId, scope.accountId, id, nextEnabledRaw !== false)
    }
    const effectiveEnabled = await this.authz.resolveEnabledAsync(id, merged)
    await this.store.mutatePersistedConfigsAsync({ set: { id, config: merged, state } })
    this.cb.onChanged()
    if (redial) {
      if (state.connection) await this.cb.disconnect(id)
      if (effectiveEnabled && !incompleteReason(merged)) {
        await this.cb.connect(id).catch((error) => {
          if (isMcpPolicyOrQuotaError(error)) throw error
        })
      }
      return this.authz.rowAsync(this.store.require(id))
    }
    if (effectiveEnabled !== beforeEnabled) {
      return this.setEnabled(id, effectiveEnabled).catch((error) => {
        if (isMcpPolicyOrQuotaError(error)) throw error
        return this.authz.rowAsync(this.store.require(id))
      })
    }
    return this.authz.rowAsync(this.store.require(id))
  }

  /** 工具选择：只改配置，读时过滤立即生效，不需要重连。 */
  setToolFilter(id: string, filter: unknown): McpServerRow {
    const state = this.store.require(id)
    if (state.builtin) throw new Error('cannot filter the built-in echo server')
    const nextConfig = { ...state.config, tools: normalizeToolFilter(filter) }
    this.store.mutatePersistedConfigs({ set: { id, config: nextConfig, state } })
    this.cb.onChanged()
    return this.authz.row(state)
  }

  async setToolFilterAsync(id: string, filter: unknown): Promise<McpServerRow> {
    await this.store.refreshCloudStateAsync()
    const state = this.store.require(id)
    if (state.builtin) throw new Error('cannot filter the built-in echo server')
    const nextConfig = { ...state.config, tools: normalizeToolFilter(filter) }
    await this.store.mutatePersistedConfigsAsync({ set: { id, config: nextConfig, state } })
    this.cb.onChanged()
    return this.authz.rowAsync(state)
  }

  async remove(id: string): Promise<{ id: string; removed: true }> {
    await this.store.refreshCloudStateAsync()
    const state = this.store.require(id)
    if (state.builtin) throw new Error('cannot remove built-in echo server')
    state.connectEpoch += 1
    const conn = state.connection
    state.connection = undefined
    await conn?.close()
    await this.store.mutatePersistedConfigsAsync({ deleteId: id })
    const actCtx = await this.authz.activationContextAsync()
    if (actCtx) {
      await actCtx.activations.deleteResourceAsync?.('mcp', id, actCtx.workspaceId)
    }
    this.cb.onChanged()
    return { id, removed: true }
  }

  private allocateDraftId(): string {
    const servers = this.store.getServersBucket()
    let id = 'new-server'
    if (this.store.isTenantIsolated()) {
      let allocated = ''
      for (let attempt = 0; attempt < 64; attempt++) {
        const candidate = `new-server-${randomBytes(4).toString('hex')}`
        if (!servers.has(candidate) && !this.authz.isRecordTakenByOtherWorkspace(candidate)) {
          allocated = candidate
          break
        }
      }
      if (!allocated) throw new Error('could not allocate mcp draft id')
      id = allocated
    } else {
      for (let n = 2; servers.has(id); n++) id = `new-server-${n}`
    }
    return id
  }

  private async allocateDraftIdAsync(): Promise<string> {
    const servers = this.store.getServersBucket()
    let id = 'new-server'
    if (this.store.isTenantIsolated()) {
      let allocated = ''
      for (let attempt = 0; attempt < 64; attempt++) {
        const candidate = `new-server-${randomBytes(4).toString('hex')}`
        if (!servers.has(candidate) && !(await this.authz.isRecordTakenByOtherWorkspaceAsync(candidate))) {
          allocated = candidate
          break
        }
      }
      if (!allocated) throw new Error('could not allocate mcp draft id')
      id = allocated
    } else {
      for (let n = 2; servers.has(id); n++) id = `new-server-${n}`
    }
    return id
  }

  /** 界面「新建」用：先落一行停用的草稿（云端默认 http，桌面默认 stdio），字段在表格里慢慢填。 */
  draft(): McpServerRow {
    const id = this.allocateDraftId()
    const defaultTransport = getRuntimePolicy().allowHostProcess ? 'stdio' : 'http'
    const config = normalizeServerConfig(id, { transport: defaultTransport, command: '', url: '', enabled: false })
    if (!config) throw new Error(`cannot create mcp draft: ${id}`)
    this.store.mutatePersistedConfigs({ set: { id, config, initialUserEnabled: false } })
    this.cb.onChanged()
    return this.authz.row(this.store.require(id))
  }

  async draftAsync(): Promise<McpServerRow> {
    await this.store.refreshCloudStateAsync()
    const id = await this.allocateDraftIdAsync()
    const defaultTransport = getRuntimePolicy().allowHostProcess ? 'stdio' : 'http'
    const config = normalizeServerConfig(id, { transport: defaultTransport, command: '', url: '', enabled: false })
    if (!config) throw new Error(`cannot create mcp draft: ${id}`)
    await this.store.mutatePersistedConfigsAsync({ set: { id, config, initialUserEnabled: false } })
    this.cb.onChanged()
    return this.authz.rowAsync(this.store.require(id))
  }
}
