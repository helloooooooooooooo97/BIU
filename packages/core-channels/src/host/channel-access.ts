import type { Context } from 'cordis'
import {
  currentAccountId,
  currentRequestWorkspaceId,
  runWithAccount,
  runWithRequestWorkspace,
} from '@biu/host-runtime/data-paths'
import { getAccountPort, getHttpPort, getRealtimePort } from '@biu/host-runtime/ports'
import type { SessionGoalStatus } from '@biu/types/session'
import type { ChannelDbHandle } from './channel-db.ts'
import {
  buildReadonlySessionContextSummary,
  type AccountStoreLike,
  type AgentMeta,
} from './channel-types.ts'

/** Actor identity, profile/agent metadata resolution, RBAC checks, and broadcast primitives. */
export class ChannelAccessHelper {
  constructor(
    public readonly ctx: Context,
    private readonly dbHandle: ChannelDbHandle,
  ) {}

  currentActorIds() {
    const accountId = currentAccountId().trim()
    const resolveWorkspaceId = () => {
      const reqWs = currentRequestWorkspaceId().trim()
      if (reqWs) return reqWs
      if (!accountId) return ''
      return this.accountStore()?.activeWorkspaceId?.() ?? ''
    }
    return {
      accountId: accountId || 'local',
      rawAccountId: accountId,
      get workspaceId() {
        return resolveWorkspaceId()
      },
    }
  }

  async currentActorIdsAsync() {
    const accountId = currentAccountId().trim()
    const store = this.accountStore()
    let workspaceId = currentRequestWorkspaceId().trim()
    if (!workspaceId && accountId) {
      workspaceId =
        (typeof store?.activeWorkspaceIdAsync === 'function'
          ? await store.activeWorkspaceIdAsync()
          : store?.activeWorkspaceId?.()) ?? ''
    }
    return { accountId: accountId || 'local', rawAccountId: accountId, workspaceId }
  }

  accountStore(): AccountStoreLike | undefined {
    const port = getAccountPort(this.ctx)
    if (port?.store) return port.store as AccountStoreLike
    try {
      const direct = (this.ctx as unknown as { account?: { store?: unknown } }).account
      return direct?.store as AccountStoreLike | undefined
    } catch {
      return undefined
    }
  }

  accountLabel(accountId: string, workspaceId?: string): string {
    if (!accountId || accountId === 'local') return '本地用户'
    const store = this.accountStore()
    const ws = workspaceId || this.currentActorIds().workspaceId
    if (ws && store?.publicMemberProfile) {
      const pub = store.publicMemberProfile(ws, accountId)
      if (pub?.name?.trim()) return pub.name.trim()
    }
    const person = store?.workspacePerson?.(accountId)
    if (person?.name) return person.name
    return accountId.slice(0, 8)
  }

  async accountLabelAsync(accountId: string, workspaceId?: string): Promise<string> {
    if (!accountId || accountId === 'local') return '本地用户'
    const store = this.accountStore()
    const ws = workspaceId || (await this.currentActorIdsAsync()).workspaceId
    if (ws && (typeof store?.publicMemberProfileAsync === 'function' || typeof store?.publicMemberProfile === 'function')) {
      const pub =
        typeof store.publicMemberProfileAsync === 'function'
          ? await store.publicMemberProfileAsync(ws, accountId)
          : store.publicMemberProfile?.(ws, accountId)
      if (pub?.name?.trim()) return pub.name.trim()
    }
    const person =
      typeof store?.workspacePersonAsync === 'function'
        ? await store.workspacePersonAsync(accountId)
        : store?.workspacePerson?.(accountId)
    if (person?.name) return person.name
    return accountId.slice(0, 8)
  }

  webhookLabel(_webhookId: string, fallbackName?: string): string {
    const cleanFallback = String(fallbackName ?? '').trim()
    if (cleanFallback) return cleanFallback
    return 'Webhook'
  }

  agentMeta(agentId: string): AgentMeta {
    let summary:
      | {
          title?: string
          mascot?: AgentMeta['mascot']
          config?: { systemPrompt?: string; model?: string }
          project?: { name?: string; path?: string }
        }
      | null
      | undefined
    try {
      summary = this.ctx.sessions?.peekSummary?.(agentId)
    } catch {
      summary = undefined
    }
    const tenant = this.accountStore()?.tenantForRecord?.('/agents', agentId)
    const ownerAccountId = tenant?.accountId || 'local'
    return {
      name: summary?.title?.trim() || agentId,
      ...(summary?.mascot ? { mascot: summary.mascot } : {}),
      ownerAccountId,
      systemPrompt: summary?.config?.systemPrompt ?? '',
      model: summary?.config?.model ?? '',
      projectName: summary?.project?.name?.trim() ?? '',
      projectPath: summary?.project?.path?.trim() ?? '',
    }
  }

  async agentMetaAsync(agentId: string): Promise<AgentMeta> {
    let summary:
      | {
          title?: string
          mascot?: AgentMeta['mascot']
          config?: { systemPrompt?: string; model?: string }
          project?: { name?: string; path?: string }
        }
      | null
      | undefined
    try {
      const sessions = this.ctx.sessions as
        | {
            peekSummaryAsync?: (id: string) => Promise<typeof summary>
            peekSummary?: (id: string) => typeof summary
          }
        | undefined
      summary =
        typeof sessions?.peekSummaryAsync === 'function'
          ? await sessions.peekSummaryAsync(agentId)
          : sessions?.peekSummary?.(agentId)
    } catch {
      summary = undefined
    }
    const store = this.accountStore()
    const tenant =
      typeof store?.tenantForRecordAsync === 'function'
        ? await store.tenantForRecordAsync('/agents', agentId)
        : store?.tenantForRecord?.('/agents', agentId)
    const ownerAccountId = tenant?.accountId || 'local'
    return {
      name: summary?.title?.trim() || agentId,
      ...(summary?.mascot ? { mascot: summary.mascot } : {}),
      ownerAccountId,
      systemPrompt: summary?.config?.systemPrompt ?? '',
      model: summary?.config?.model ?? '',
      projectName: summary?.project?.name?.trim() ?? '',
      projectPath: summary?.project?.path?.trim() ?? '',
    }
  }

  async buildAgentReadonlyProjection(agentId: string, ownerAccountId: string, workspaceId?: string): Promise<string> {
    const sessions = this.ctx.sessions as
      | {
          peekSummary?: (id: string) => {
            title?: string
            project?: { name?: string; path?: string }
          } | null
          require?: (id: string) => Promise<{
            title?: string
            project?: { name?: string; path?: string }
            goal?: { objective?: string; status?: SessionGoalStatus }
            events?: Array<{ type?: string; text?: string; content?: string }>
          }>
        }
      | undefined
    if (!sessions) return ''
    const runRead = async () => {
      try {
        if (typeof sessions.require === 'function') {
          const full = await sessions.require(agentId)
          if (full) return buildReadonlySessionContextSummary(full)
        }
      } catch {
        /* fallback to lightweight summary */
      }
      const summary = sessions.peekSummary?.(agentId)
      return summary ? buildReadonlySessionContextSummary(summary) : ''
    }
    const runAccount = ownerAccountId && ownerAccountId !== 'local' ? ownerAccountId : ''
    if (runAccount && workspaceId) {
      return runWithAccount(runAccount, () => runWithRequestWorkspace(workspaceId, runRead))
    }
    if (runAccount) {
      return runWithAccount(runAccount, runRead)
    }
    return runRead()
  }

  isWorkspaceAdmin(accountId: string, workspaceId: string): boolean {
    if (!workspaceId || accountId === 'local') return true
    const role = this.accountStore()?.authorization?.membership?.(accountId, workspaceId)
    return role === 'owner' || role === 'admin'
  }

  async isWorkspaceAdminAsync(accountId: string, workspaceId: string): Promise<boolean> {
    if (!workspaceId || accountId === 'local') return true
    const auth = this.accountStore()?.authorization
    const role =
      typeof auth?.membershipAsync === 'function'
        ? await auth.membershipAsync(accountId, workspaceId)
        : auth?.membership?.(accountId, workspaceId)
    return role === 'owner' || role === 'admin'
  }

  /** 对齐 AuthorizationService：空间 viewer 与 guest 封顶只读，不可新建频道或绕过权限发言。 */
  isReadOnlyWorkspaceAccount(accountId: string, workspaceId: string): boolean {
    if (!workspaceId || accountId === 'local') return false
    const auth = this.accountStore()?.authorization
    const role = auth?.membership?.(accountId, workspaceId)
    const kind = auth?.membershipKind?.(accountId, workspaceId)
    return role === 'viewer' || kind === 'guest'
  }

  async isReadOnlyWorkspaceAccountAsync(accountId: string, workspaceId: string): Promise<boolean> {
    if (!workspaceId || accountId === 'local') return false
    const auth = this.accountStore()?.authorization
    const role =
      typeof auth?.membershipAsync === 'function'
        ? await auth.membershipAsync(accountId, workspaceId)
        : auth?.membership?.(accountId, workspaceId)
    const kind =
      typeof auth?.membershipKindAsync === 'function'
        ? await auth.membershipKindAsync(accountId, workspaceId)
        : auth?.membershipKind?.(accountId, workspaceId)
    return role === 'viewer' || kind === 'guest'
  }

  private httpPort() {
    const port = getHttpPort(this.ctx)
    if (port) return port
    try {
      return (this.ctx as { http?: ReturnType<typeof getHttpPort> }).http
    } catch {
      return undefined
    }
  }

  private publishRealtime(channel: string, payload: unknown) {
    const realtime = getRealtimePort(this.ctx)
    if (!realtime?.publish) return
    try {
      const pending = realtime.publish(channel, payload)
      if (pending && typeof (pending as Promise<void>).catch === 'function') {
        ;(pending as Promise<void>).catch((err) => {
          this.ctx.logger?.('chat')?.warn(`realtime publish failed (${channel}): ${String(err)}`)
        })
      }
    } catch (err) {
      this.ctx.logger?.('chat')?.warn(`realtime publish failed (${channel}): ${String(err)}`)
    }
  }

  hasBroadcastSink(): boolean {
    return Boolean(this.httpPort() || getRealtimePort(this.ctx))
  }

  broadcastWorkspace(type: string, payload: unknown, workspaceId: string, accountId = '') {
    const http = this.httpPort()
    if (http?.broadcast) {
      http.broadcast(type, payload, workspaceId, accountId)
      return
    }
    this.publishRealtime('biu:ws:broadcast', {
      type,
      payload,
      workspaceId,
      accountId,
      sessionId: '',
    })
  }

  broadcastAccount(accountId: string, type: string, payload: unknown) {
    const http = this.httpPort()
    if (http?.broadcastAccount) {
      http.broadcastAccount(accountId, type, payload)
      return
    }
    this.publishRealtime('biu:ws:account', {
      accountId,
      type,
      payload,
    })
  }

  filterReachableRealAccounts(accounts: Iterable<string>): string[] {
    const http = this.httpPort() as
      | (ReturnType<typeof getHttpPort> & { filterReachableAccounts?: (ids: Iterable<string>) => string[] })
      | undefined
    if (typeof http?.filterReachableAccounts === 'function') {
      return http.filterReachableAccounts(accounts)
    }
    const out: string[] = []
    const seen = new Set<string>()
    for (const accId of accounts) {
      if (!accId || accId === 'local' || seen.has(accId)) continue
      seen.add(accId)
      out.push(accId)
    }
    return out
  }

  broadcastToAccounts(accounts: string[], workspaceId: string, type: string, payload: Record<string, unknown>) {
    const http = this.httpPort() as
      | (ReturnType<typeof getHttpPort> & { broadcastAccounts?: (ids: Iterable<string>, type: string, payload: unknown) => void })
      | undefined
    const hasRealAccounts = accounts.some((id) => id && id !== 'local')
    if (!hasRealAccounts) {
      this.broadcastWorkspace(type, payload, workspaceId, '')
      return
    }
    if (http) {
      if (typeof http.broadcastAccounts === 'function') {
        http.broadcastAccounts(accounts, type, payload)
        return
      }
      for (const accId of new Set(accounts)) {
        if (!accId || accId === 'local') continue
        http.broadcastAccount?.(accId, type, payload)
      }
      return
    }
    const realAccountIds = [...new Set(accounts.filter((id) => id && id !== 'local'))]
    if (realAccountIds.length === 0) return
    this.publishRealtime('biu:ws:accounts', {
      accountIds: realAccountIds,
      type,
      payload,
    })
  }
}
