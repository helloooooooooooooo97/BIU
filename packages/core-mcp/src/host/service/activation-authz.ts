import type { Context } from 'cordis'
import {
  emptyActivationBundle,
  resolveAgentActivation,
  resolveViewerActivation,
  type EffectiveAgentActivation,
  type EffectiveViewerActivation,
} from '@biu/host-storage/activation'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { getAccountPort, type AccountActorPort } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import type { McpServerConfig } from '../config.ts'
import type { McpServerRow } from '../types.ts'
import type { McpConfigStore } from './config-store.ts'
import { buildServerRow, type ServerState } from './types-and-constants.ts'

export class McpActivationAuthz {
  constructor(
    private readonly ctx: Context,
    private readonly store: McpConfigStore,
  ) {}

  private isServerOwner(_id: string, _workspaceId: string, _accountId: string): boolean {
    return true
  }

  private async isServerOwnerAsync(id: string, workspaceId: string, accountId: string): Promise<boolean> {
    const store = getAccountPort(this.ctx)?.store
    const owners = await store?.collectionRecordOwnersAsync?.(workspaceId, '/mcp')
    if (!owners) return true
    const ownerId = owners.get(id)
    if (!ownerId) return false
    return ownerId === accountId
  }

  async hasServerPolicyAsync(id: string, workspaceId: string): Promise<boolean> {
    const store = getAccountPort(this.ctx)?.store
    const owners = await store?.collectionRecordOwnersAsync?.(workspaceId, '/mcp')
    return Boolean(owners?.has(id))
  }

  isRecordTakenByOtherWorkspace(_id: string): boolean {
    return false
  }

  async isRecordTakenByOtherWorkspaceAsync(id: string): Promise<boolean> {
    if (!this.store.isTenantIsolated()) return false
    const wsId = currentRequestWorkspaceId().trim()
    if (!wsId) return false
    const store = getAccountPort(this.ctx)?.store
    return Boolean(await store?.isRecordTakenByOtherWorkspaceAsync?.(wsId, '/mcp', id))
  }

  private legacyEnabledForViewer(id: string, config: McpServerConfig): boolean {
    const scope = this.store.userEnabledScope()
    if (!scope) return config.enabled
    const map = this.store.loadUserEnabledMap(scope.wsId, scope.accountId)
    if (map.has(id)) return map.get(id)!
    if (this.isServerOwner(id, scope.rawWorkspaceId, scope.rawAccountId)) {
      return config.enabled
    }
    return false
  }

  private async legacyEnabledForViewerAsync(id: string, config: McpServerConfig): Promise<boolean> {
    const scope = this.store.userEnabledScope()
    if (!scope) return config.enabled
    const map = this.store.cloudSqlDriver()
      ? await this.store.loadUserEnabledFromSqlAsync(scope.wsId, scope.accountId)
      : await this.store.loadUserEnabledMapAsync(scope.wsId, scope.accountId)
    if (map.has(id)) return map.get(id)!
    if (await this.isServerOwnerAsync(id, scope.rawWorkspaceId, scope.rawAccountId)) {
      return config.enabled
    }
    return false
  }

  async activationContextAsync() {
    const account = getAccountPort(this.ctx)?.store
    const activations = account?.activations
    if (!activations) return null
    const workspaceId =
      currentRequestWorkspaceId().trim() ||
      String((await account?.activeWorkspaceIdAsync?.()) ?? '').trim() ||
      'default'
    const accountId = currentAccountId().trim() || 'local'
    return { account, activations, workspaceId, accountId }
  }

  resolveServerViewerActivation(id: string, config: McpServerConfig): EffectiveViewerActivation {
    const legacy = this.legacyEnabledForViewer(id, config)
    return resolveViewerActivation('mcp', emptyActivationBundle(), legacy)
  }

  resolveServerAgentActivation(id: string, config: McpServerConfig, sessionId: string): EffectiveAgentActivation {
    const legacy = this.legacyEnabledForViewer(id, config)
    return resolveAgentActivation('mcp', emptyActivationBundle(), {
      agentId: sessionId,
      usePersonalOverride: true,
      legacyEnabled: legacy,
    })
  }

  resolveEnabled(id: string, config: McpServerConfig): boolean {
    return this.resolveServerViewerActivation(id, config).enabled
  }

  async resolveServerViewerActivationAsync(id: string, config: McpServerConfig): Promise<EffectiveViewerActivation> {
    const legacy = await this.legacyEnabledForViewerAsync(id, config)
    const actCtx = await this.activationContextAsync()
    if (!actCtx) {
      return resolveViewerActivation('mcp', emptyActivationBundle(), legacy)
    }
    const bundle =
      (await actCtx.activations.bundleForAsync?.({
        workspaceId: actCtx.workspaceId,
        resourceKind: 'mcp',
        resourceId: id,
        accountId: actCtx.accountId,
      })) ?? emptyActivationBundle()
    return resolveViewerActivation('mcp', bundle, legacy)
  }

  async resolveServerAgentActivationAsync(
    id: string,
    config: McpServerConfig,
    sessionId: string,
  ): Promise<EffectiveAgentActivation> {
    const legacy = await this.legacyEnabledForViewerAsync(id, config)
    const actCtx = await this.activationContextAsync()
    if (!actCtx) {
      return resolveAgentActivation('mcp', emptyActivationBundle(), {
        agentId: sessionId,
        usePersonalOverride: true,
        legacyEnabled: legacy,
      })
    }
    const tenant = await actCtx.account?.tenantForRecordAsync?.('/agents', sessionId)
    const agentOwner = tenant?.accountId?.trim() || actCtx.accountId
    const usePersonalOverride = actCtx.accountId === 'local' || actCtx.accountId === agentOwner
    const bundle =
      (await actCtx.activations.bundleForAsync?.({
        workspaceId: actCtx.workspaceId,
        resourceKind: 'mcp',
        resourceId: id,
        accountId: actCtx.accountId,
        agentOwnerAccountId: agentOwner,
      })) ?? emptyActivationBundle()
    return resolveAgentActivation('mcp', bundle, {
      agentId: sessionId,
      usePersonalOverride,
      legacyEnabled: legacy,
    })
  }

  async resolveEnabledAsync(id: string, config: McpServerConfig): Promise<boolean> {
    return (await this.resolveServerViewerActivationAsync(id, config)).enabled
  }

  canReadServer(id: string): boolean {
    if (!getRuntimeCapabilities().isMultiTenant) return true
    const authz = getAccountPort(this.ctx)?.authorization
    const actor = authz?.currentActor?.()
    if (!authz?.authorize || !actor) return true
    return authz.authorize(actor, 'resource:read', {
      type: 'record',
      workspaceId: actor.workspaceId,
      collection: '/mcp',
      recordId: id,
    }).allowed
  }

  async canReadServerAsync(id: string): Promise<boolean> {
    if (!getRuntimeCapabilities().isMultiTenant) return true
    const authz = getAccountPort(this.ctx)?.authorization as
      | (NonNullable<ReturnType<typeof getAccountPort>>['authorization'] & {
          currentActorAsync?: () => Promise<AccountActorPort | null>
        })
      | undefined
    const actor =
      typeof authz?.currentActorAsync === 'function' ? await authz.currentActorAsync() : authz?.currentActor?.()
    if (!authz || !actor) return true
    if (typeof authz.authorizeAsync === 'function') {
      return (
        await authz.authorizeAsync(actor, 'resource:read', {
          type: 'record',
          workspaceId: actor.workspaceId,
          collection: '/mcp',
          recordId: id,
        })
      ).allowed
    }
    if (!authz.authorize) return true
    return authz.authorize(actor, 'resource:read', {
      type: 'record',
      workspaceId: actor.workspaceId,
      collection: '/mcp',
      recordId: id,
    }).allowed
  }

  row(state: ServerState): McpServerRow {
    const view = state.builtin ? null : this.resolveServerViewerActivation(state.config.id, state.config)
    return buildServerRow(state, view)
  }

  async rowAsync(state: ServerState): Promise<McpServerRow> {
    const view = state.builtin ? null : await this.resolveServerViewerActivationAsync(state.config.id, state.config)
    return buildServerRow(state, view)
  }
}
