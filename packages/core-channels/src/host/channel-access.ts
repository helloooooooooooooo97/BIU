import type { Context } from 'cordis'
import {
  currentAccountId,
  currentRequestWorkspaceId,
  runWithAccount,
  runWithRequestWorkspace,
  type ActorRoomContext,
} from '@biu/host-runtime/data-paths'
import { getAccountPort, getHttpPort, getRealtimePort } from '@biu/host-runtime/ports'
import type { SessionGoalStatus } from '@biu/types/session'
import type { ChannelDbHandle } from './channel-db.ts'
import {
  buildReadonlySessionContextSummary,
  toAvatarUrl,
  type AccountStoreLike,
  type AgentMeta,
  type ChannelProfile,
  type ChannelRow,
  type MemberRow,
} from './channel-types.ts'

/** Actor identity, profile/agent metadata resolution, RBAC checks, and broadcast primitives. */
export class ChannelAccessHelper {
  constructor(
    public readonly ctx: Context,
    private readonly dbHandle: ChannelDbHandle,
  ) {}

  currentActorIds() {
    const accountId = currentAccountId().trim()
    const store = getAccountPort(this.ctx)?.store
    const workspaceId =
      currentRequestWorkspaceId().trim() ||
      (accountId ? store?.activeWorkspaceId?.() ?? '' : '') ||
      ''
    return { accountId: accountId || 'local', rawAccountId: accountId, workspaceId }
  }

  accountStore(): AccountStoreLike | undefined {
    return getAccountPort(this.ctx)?.store as AccountStoreLike | undefined
  }

  resolveAccountProfiles(
    accountIds: Iterable<string>,
    workspaceId?: string,
    existing?: Map<string, ChannelProfile>,
  ): Map<string, ChannelProfile> {
    const out = existing ?? new Map<string, ChannelProfile>()
    const store = this.accountStore()
    const ws = workspaceId || this.currentActorIds().workspaceId
    const needDbIds: string[] = []
    const partial = new Map<string, { name?: string; avatar?: string }>()

    for (const rawId of accountIds) {
      const id = String(rawId ?? '').trim()
      if (!id || out.has(id) || partial.has(id)) continue
      if (id === 'local') {
        out.set(id, { name: '本地用户' })
        continue
      }
      let name = ''
      let avatar = ''
      if (ws && store?.publicMemberProfile) {
        const pub = store.publicMemberProfile(ws, id)
        if (pub?.name?.trim()) name = pub.name.trim()
        if (pub?.avatar?.trim()) avatar = pub.avatar.trim()
      }
      if (!name || !avatar) {
        const person = store?.workspacePerson?.(id)
        if (!name && person?.name) name = person.name
        if (!avatar && person?.avatar?.trim()) avatar = person.avatar.trim()
      }
      if (name && avatar) {
        const resolvedAvatar = toAvatarUrl(avatar, id, ws)
        out.set(id, { name, ...(resolvedAvatar ? { avatar: resolvedAvatar } : {}) })
      } else {
        partial.set(id, { ...(name ? { name } : {}), ...(avatar ? { avatar } : {}) })
        needDbIds.push(id)
      }
    }

    if (needDbIds.length > 0) {
      const dbById = new Map<string, { name?: string; email?: string; avatar?: string }>()
      try {
        for (let i = 0; i < needDbIds.length; i += 400) {
          const chunk = needDbIds.slice(i, i + 400)
          const ph = chunk.map(() => '?').join(', ')
          const rows = this.dbHandle
            .db()
            .prepare(`SELECT id, name, email, avatar FROM accounts WHERE id IN (${ph})`)
            .all(...chunk) as Array<{ id: string; name?: string; email?: string; avatar?: string }>
          for (const r of rows) dbById.set(r.id, r)
        }
      } catch {
        /* accounts table absent in minimal test db */
      }
      for (const id of needDbIds) {
        const cur = partial.get(id)
        const dbRow = dbById.get(id)
        const name = cur?.name || dbRow?.name?.trim() || dbRow?.email?.trim() || id.slice(0, 8)
        const avatar = toAvatarUrl(cur?.avatar || dbRow?.avatar?.trim() || undefined, id, ws)
        out.set(id, { name, ...(avatar ? { avatar } : {}) })
      }
    }
    return out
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
    try {
      const row = this.dbHandle
        .db()
        .prepare('SELECT name, email FROM accounts WHERE id = ?')
        .get(accountId) as { name?: string; email?: string } | undefined
      if (row?.name?.trim()) return row.name.trim()
      if (row?.email?.trim()) return row.email.trim()
    } catch {
      /* ignore */
    }
    return accountId.slice(0, 8)
  }

  accountAvatar(accountId: string, workspaceId?: string): string | undefined {
    if (!accountId || accountId === 'local') return undefined
    const store = this.accountStore()
    const ws = workspaceId || this.currentActorIds().workspaceId
    if (ws && store?.publicMemberProfile) {
      const pub = store.publicMemberProfile(ws, accountId)
      if (pub?.avatar?.trim()) return toAvatarUrl(pub.avatar.trim(), accountId, ws)
    }
    const person = store?.workspacePerson?.(accountId)
    if (person?.avatar?.trim()) return toAvatarUrl(person.avatar.trim(), accountId, ws)
    try {
      const row = this.dbHandle
        .db()
        .prepare('SELECT avatar FROM accounts WHERE id = ?')
        .get(accountId) as { avatar?: string } | undefined
      return toAvatarUrl(row?.avatar?.trim() || undefined, accountId, ws)
    } catch {
      return undefined
    }
  }

  webhookLabel(webhookId: string, fallbackName?: string): string {
    const cleanFallback = String(fallbackName ?? '').trim()
    if (cleanFallback) return cleanFallback
    if (webhookId) {
      const row = this.dbHandle
        .db()
        .prepare(`SELECT name FROM channel_webhooks WHERE id = ?`)
        .get(webhookId) as { name?: string } | undefined
      if (row?.name?.trim()) return row.name.trim()
    }
    return 'Webhook'
  }

  agentMeta(agentId: string): AgentMeta {
    const summary = this.ctx.sessions?.peekSummary?.(agentId)
    const tenant = this.accountStore()?.tenantForRecord?.('/agents', agentId)
    let ownerAccountId = tenant?.accountId ?? ''
    if (!ownerAccountId) {
      try {
        const policy = this.dbHandle
          .db()
          .prepare(`SELECT owner_account_id FROM resource_policies WHERE collection = '/agents' AND record_id = ? LIMIT 1`)
          .get(agentId) as { owner_account_id?: string } | undefined
        ownerAccountId = policy?.owner_account_id ?? ''
      } catch {
        /* ignore */
      }
    }
    if (!ownerAccountId) ownerAccountId = 'local'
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

  /** 对齐 AuthorizationService：仅空间内部成员（member_kind === 'member'）可享受/开启「空间全员」通用访问，external 与 guest 必须显式受邀。 */
  isInternalWorkspaceMember(accountId: string, workspaceId: string): boolean {
    if (!workspaceId || accountId === 'local') return true
    const store = this.accountStore()
    if (store?.isMember && !store.isMember(accountId, workspaceId)) return false
    const kind = store?.authorization?.membershipKind?.(accountId, workspaceId)
    if (kind === 'external' || kind === 'guest') return false
    return true
  }

  /** 对齐 AuthorizationService：空间 viewer 与 guest 封顶只读，不可新建频道或绕过权限发言。 */
  isReadOnlyWorkspaceAccount(accountId: string, workspaceId: string): boolean {
    if (!workspaceId || accountId === 'local') return false
    const auth = this.accountStore()?.authorization
    const role = auth?.membership?.(accountId, workspaceId)
    const kind = auth?.membershipKind?.(accountId, workspaceId)
    return role === 'viewer' || kind === 'guest'
  }

  isChannelMember(channelId: string, accountId: string): MemberRow | null {
    const row = this.dbHandle
      .db()
      .prepare(`SELECT * FROM channel_members WHERE channel_id = ? AND member_type = 'account' AND member_id = ?`)
      .get(channelId, accountId) as MemberRow | undefined
    return row ?? null
  }

  canReadChannel(channel: ChannelRow, accountId: string): boolean {
    if (accountId === 'local' || !channel.workspace_id) return true
    const store = this.accountStore()
    if (store?.isMember && !store.isMember(accountId, channel.workspace_id)) return false
    if (channel.access_mode === 'workspace') {
      if (this.isInternalWorkspaceMember(accountId, channel.workspace_id)) return true
      return Boolean(this.isChannelMember(channel.id, accountId))
    }
    return Boolean(this.isChannelMember(channel.id, accountId))
  }

  canManageChannel(channel: ChannelRow, accountId: string): boolean {
    if (accountId === 'local' || !channel.workspace_id) return true
    if (this.isReadOnlyWorkspaceAccount(accountId, channel.workspace_id)) return false
    if (channel.created_by === accountId) return true
    const mem = this.isChannelMember(channel.id, accountId)
    if (mem && (mem.role === 'owner' || mem.role === 'admin')) return true
    if (channel.access_mode === 'workspace') {
      return this.isWorkspaceAdmin(accountId, channel.workspace_id)
    }
    return false
  }

  requireChannelRow(channelId: string, accountId: string): ChannelRow {
    const row = this.dbHandle
      .db()
      .prepare(`SELECT * FROM channels WHERE id = ?`)
      .get(channelId) as ChannelRow | undefined
    if (!row || !this.canReadChannel(row, accountId)) {
      throw new Error('unknown channel')
    }
    return row
  }

  channelHumanAccountIds(channelId: string, workspaceId: string, isWorkspaceChannel: boolean): string[] {
    const store = workspaceId ? this.accountStore() : undefined
    const db = this.dbHandle.db()
    const explicit = (
      db
        .prepare(`SELECT member_id FROM channel_members WHERE channel_id = ? AND member_type = 'account'`)
        .all(channelId) as Array<{ member_id: string }>
    )
      .map((r) => r.member_id)
      .filter((id) => id === 'local' || !store?.isMember || store.isMember(id, workspaceId))
    if (!isWorkspaceChannel || !workspaceId) return [...new Set(explicit)]
    const all = new Set(explicit)
    try {
      const wsMembers = db
        .prepare(`SELECT account_id FROM workspace_members WHERE workspace_id = ?`)
        .all(workspaceId) as Array<{ account_id: string }>
      for (const row of wsMembers) {
        if (!row.account_id) continue
        if (this.isInternalWorkspaceMember(row.account_id, workspaceId)) {
          all.add(row.account_id)
        }
      }
    } catch {
      /* ignore */
    }
    return [...all]
  }

  buildRoomContext(channelId: string, workspaceId: string): ActorRoomContext {
    const ch = this.dbHandle
      .db()
      .prepare(`SELECT access_mode FROM channels WHERE id = ?`)
      .get(channelId) as { access_mode?: string } | undefined
    const audience = this.channelHumanAccountIds(channelId, workspaceId, ch?.access_mode === 'workspace')
    const store = this.accountStore()
    let hasExternalMember = false
    if (workspaceId && store?.authorization?.membershipKind) {
      for (const accId of audience) {
        if (accId === 'local') continue
        const kind = store.authorization.membershipKind(accId, workspaceId)
        if (kind === 'external' || kind === 'guest') {
          hasExternalMember = true
          break
        }
      }
    }
    return {
      channelId,
      denyPersonal: true,
      hasExternalMember,
      audienceAccountIds: audience.filter((id) => id && id !== 'local'),
    }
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

  broadcastToChannel(channelId: string, workspaceId: string, type: string, payload: Record<string, unknown>) {
    const ch = this.dbHandle
      .db()
      .prepare(`SELECT access_mode FROM channels WHERE id = ?`)
      .get(channelId) as { access_mode?: string } | undefined
    const accounts = this.channelHumanAccountIds(channelId, workspaceId, ch?.access_mode === 'workspace')
    this.broadcastToAccounts(accounts, workspaceId, type, payload)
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
