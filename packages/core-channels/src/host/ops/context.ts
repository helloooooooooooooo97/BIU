import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import {
  createSqlParams,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
  sqlBatchChunkSize,
} from '@biu/host-storage/sql-portable'
import type { SessionMascot } from '@biu/types/session'
import type {
  ChannelAttachment,
  ChannelMemberRole,
  ChannelMemberView,
  ChannelMessageMeta,
  ChannelReactionSummary,
} from '../../shared/channel-types.ts'
import type { ChannelAccessHelper } from '../channel-access.ts'
import type { ChannelAgentRunner } from '../channel-agent-runner.ts'
import type { ChannelDbHandle } from '../channel-db.ts'
import {
  normalizeAgentContextMode,
  safeJsonParse,
  toAvatarUrl,
  type AccountStoreLike,
  type AgentMeta,
  type ChannelProfile,
  type ChannelRow,
  type MemberRow,
} from '../channel-types.ts'

export function chunkArray<T>(items: readonly T[], size = 400): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

export function previewLastMessageText(row?: {
  text?: string
  attachments_json?: string
  meta_json?: string
  deleted_at?: number
}): string {
  if (!row) return ''
  if (Number(row.deleted_at ?? 0) > 0) return '此消息已撤回'
  const meta = safeJsonParse<ChannelMessageMeta>(row.meta_json, {})
  const postTitle = typeof meta.postTitle === 'string' ? meta.postTitle.trim() : ''
  const raw = String(row.text ?? '').replace(/\s+/g, ' ').trim()
  if (postTitle) {
    const combined = raw ? `【${postTitle}】${raw}` : `【${postTitle}】`
    return combined.slice(0, 140)
  }
  if (raw) return raw.slice(0, 140)
  const attachments = safeJsonParse<ChannelAttachment[]>(row.attachments_json, [])
  if (attachments.length > 0) return `[附件: ${attachments[0]!.name}]`
  return ''
}

export function groupReactionRows(
  rows: Array<{ emoji: string; account_id: string }>,
  viewerAccountId: string,
  accountLabel: (id: string) => string,
): ChannelReactionSummary[] {
  const map = new Map<string, string[]>()
  for (const r of rows) {
    let list = map.get(r.emoji)
    if (!list) {
      list = []
      map.set(r.emoji, list)
    }
    list.push(r.account_id)
  }
  const out: ChannelReactionSummary[] = []
  for (const [emoji, accountIds] of map) {
    out.push({
      emoji,
      count: accountIds.length,
      reactedByMe: accountIds.includes(viewerAccountId),
      accountIds,
      accountNames: accountIds.map((id) => accountLabel(id)),
    })
  }
  return out
}

export type ChannelAsyncCallbacks = {
  maybeScheduleAutoName: (channelId: string, row: ChannelRow, accountId: string) => void
  abortChannelQueues: (channelId: string) => void
  abortAgentQueue: (channelId: string, agentId: string) => void
  onChannelDeletedCleanup: (channelId: string) => void
  emitMemberRead?: (
    channelId: string,
    workspaceId: string,
    audience: string[],
    update: { accountId: string; lastReadSeq: number; name: string; avatar?: string },
  ) => void
  shouldEmitTyping?: (channelId: string, accountId: string, audienceSize: number) => boolean
}

export type DefaultChannelSyncEntry = {
  wsMemberCount: number | null
  syncedAccountIds: Set<string>
}

/**
 * Shared runtime context, SQL driver resolution, RBAC/membership helpers, profile/agent metadata
 * resolution, member loading, and thread-follow primitives used by all channel async op modules.
 */
export class ChannelOpsContext {
  readonly defaultChannelSynced = new WeakMap<SqlDriverPort, Map<string, DefaultChannelSyncEntry>>()

  constructor(
    readonly dbHandle: ChannelDbHandle,
    readonly access: ChannelAccessHelper,
    readonly runner: ChannelAgentRunner,
    readonly callbacks: ChannelAsyncCallbacks,
  ) {}

  invalidateDefaultChannelSync(workspaceId?: string) {
    try {
      const driver = this.wsDriver(workspaceId)
      const map = this.defaultChannelSynced.get(driver)
      if (!map) return
      if (workspaceId) map.delete(workspaceId)
      else map.clear()
    } catch {
      /* ignore if driver not ready */
    }
  }

  wsDriver(workspaceId?: string): SqlDriverPort {
    return this.dbHandle.driver(workspaceId)
  }

  controlDriver(): SqlDriverPort {
    return this.dbHandle.rootDriver() ?? this.dbHandle.driver()
  }

  asyncAccountStore(): AccountStoreLike | undefined {
    return this.access.accountStore()
  }

  async isMemberAsync(accountId: string, workspaceId: string): Promise<boolean> {
    const store = this.asyncAccountStore()
    if (!store) return true
    if (typeof store.isMemberAsync === 'function') return store.isMemberAsync(accountId, workspaceId)
    return true
  }

  async isWorkspaceAdminAsync(accountId: string, workspaceId: string): Promise<boolean> {
    if (!workspaceId || accountId === 'local') return true
    const auth = this.asyncAccountStore()?.authorization
    const role = await auth?.membershipAsync?.(accountId, workspaceId)
    return role === 'owner' || role === 'admin'
  }

  async isInternalWorkspaceMemberAsync(accountId: string, workspaceId: string): Promise<boolean> {
    if (!workspaceId || accountId === 'local') return true
    if (!(await this.isMemberAsync(accountId, workspaceId))) return false
    const auth = this.asyncAccountStore()?.authorization
    const kind = await auth?.membershipKindAsync?.(accountId, workspaceId)
    if (kind === 'external' || kind === 'guest') return false
    return true
  }

  async isReadOnlyWorkspaceAccountAsync(accountId: string, workspaceId: string): Promise<boolean> {
    if (!workspaceId || accountId === 'local') return false
    const auth = this.asyncAccountStore()?.authorization
    const role = await auth?.membershipAsync?.(accountId, workspaceId)
    const kind = await auth?.membershipKindAsync?.(accountId, workspaceId)
    return role === 'viewer' || kind === 'guest'
  }

  async resolveAccountProfilesAsync(
    accountIds: Iterable<string>,
    workspaceId?: string,
    existing?: Map<string, ChannelProfile>,
  ): Promise<Map<string, ChannelProfile>> {
    const out = existing ?? new Map<string, ChannelProfile>()
    const store = this.asyncAccountStore()
    const ws = workspaceId || (await this.access.currentActorIdsAsync()).workspaceId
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
      if (ws && typeof store?.publicMemberProfileAsync === 'function') {
        const pub = await store.publicMemberProfileAsync(ws, id)
        if (pub?.name?.trim()) name = pub.name.trim()
        if (pub?.avatar?.trim()) avatar = pub.avatar.trim()
      }
      if (!name || !avatar) {
        const person = await store?.workspacePersonAsync?.(id)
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
        const ctrl = this.controlDriver()
        for (const chunk of chunkArray(needDbIds, sqlBatchChunkSize(ctrl))) {
          const p = createSqlParams(ctrl.dialect)
          const rows = await queryNativeOrFallback<{ id: string; name?: string; email?: string; avatar?: string }>(
            ctrl,
            `SELECT id, name, email, avatar FROM accounts WHERE id ${p.inList(chunk, 'text')}`,
            p.params,
          )
          for (const r of rows) dbById.set(r.id, r)
        }
      } catch {
        /* accounts table absent in isolated tests */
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

  async accountLabelAsync(accountId: string, workspaceId?: string): Promise<string> {
    if (!accountId || accountId === 'local') return '本地用户'
    const profiles = await this.resolveAccountProfilesAsync([accountId], workspaceId)
    return profiles.get(accountId)?.name || accountId.slice(0, 8)
  }

  async accountAvatarAsync(accountId: string, workspaceId?: string): Promise<string | undefined> {
    if (!accountId || accountId === 'local') return undefined
    const profiles = await this.resolveAccountProfilesAsync([accountId], workspaceId)
    return profiles.get(accountId)?.avatar
  }

  async agentMetaAsync(agentId: string): Promise<AgentMeta> {
    let sessions:
      | {
          peekSummaryAsync?: (id: string) => Promise<{
            title?: string
            mascot?: SessionMascot
            config?: { systemPrompt?: string; model?: string }
            project?: { name?: string; path?: string }
          } | null>
          peekSummary?: (id: string) => {
            title?: string
            mascot?: SessionMascot
            config?: { systemPrompt?: string; model?: string }
            project?: { name?: string; path?: string }
          } | null
        }
      | undefined
    try {
      sessions = this.access.ctx.sessions as typeof sessions
    } catch {
      sessions = undefined
    }
    const summary =
      typeof sessions?.peekSummaryAsync === 'function'
        ? await sessions.peekSummaryAsync(agentId)
        : sessions?.peekSummary?.(agentId)
    const accStore = this.asyncAccountStore()
    const tenant = await accStore?.tenantForRecordAsync?.('/agents', agentId)
    let ownerAccountId = tenant?.accountId ?? ''
    if (!ownerAccountId) {
      try {
        const ctrl = this.controlDriver()
        const p = createSqlParams(ctrl.dialect)
        const policy = await queryOneNativeOrFallback<{ owner_account_id?: string }>(
          ctrl,
          `SELECT owner_account_id FROM resource_policies WHERE collection = '/agents' AND record_id = ${p.add(agentId)} LIMIT 1`,
          p.params,
        )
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

  async isChannelMemberAsync(channelId: string, accountId: string, workspaceId?: string): Promise<MemberRow | null> {
    const driver = this.wsDriver(workspaceId)
    const p = createSqlParams(driver.dialect)
    return queryOneNativeOrFallback<MemberRow>(
      driver,
      `SELECT * FROM channel_members WHERE channel_id = ${p.add(channelId)} AND member_type = 'account' AND member_id = ${p.add(accountId)}`,
      p.params,
    )
  }

  async canReadChannelAsync(channel: ChannelRow, accountId: string): Promise<boolean> {
    if (accountId === 'local' || !channel.workspace_id) return true
    if (!(await this.isMemberAsync(accountId, channel.workspace_id))) return false
    if (channel.access_mode === 'workspace') {
      if (await this.isInternalWorkspaceMemberAsync(accountId, channel.workspace_id)) return true
      return Boolean(await this.isChannelMemberAsync(channel.id, accountId, channel.workspace_id))
    }
    return Boolean(await this.isChannelMemberAsync(channel.id, accountId, channel.workspace_id))
  }

  async canManageChannelAsync(channel: ChannelRow, accountId: string): Promise<boolean> {
    if (accountId === 'local' || !channel.workspace_id) return true
    if (await this.isReadOnlyWorkspaceAccountAsync(accountId, channel.workspace_id)) return false
    if (channel.created_by === accountId) return true
    const mem = await this.isChannelMemberAsync(channel.id, accountId, channel.workspace_id)
    if (mem && (mem.role === 'owner' || mem.role === 'admin')) return true
    if (channel.access_mode === 'workspace') {
      return this.isWorkspaceAdminAsync(accountId, channel.workspace_id)
    }
    return false
  }

  async requireChannelRowAsync(channelId: string, accountId: string, workspaceId?: string): Promise<ChannelRow> {
    const driver = this.wsDriver(workspaceId)
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<ChannelRow>(
      driver,
      `SELECT * FROM channels WHERE id = ${p.add(channelId)}`,
      p.params,
    )
    if (!row || !(await this.canReadChannelAsync(row, accountId))) {
      throw new Error('unknown channel')
    }
    return row
  }

  async channelHumanAccountIdsAsync(
    channelId: string,
    workspaceId: string,
    isWorkspaceChannel: boolean,
  ): Promise<string[]> {
    const driver = this.wsDriver(workspaceId)
    const p = createSqlParams(driver.dialect)
    const explicitRows = await queryNativeOrFallback<{ member_id: string }>(
      driver,
      `SELECT member_id FROM channel_members WHERE channel_id = ${p.add(channelId)} AND member_type = 'account'`,
      p.params,
    )
    const explicit: string[] = []
    for (const r of explicitRows) {
      if (!r.member_id) continue
      if (r.member_id === 'local' || !workspaceId || (await this.isMemberAsync(r.member_id, workspaceId))) {
        explicit.push(r.member_id)
      }
    }
    if (!isWorkspaceChannel || !workspaceId) return [...new Set(explicit)]
    const all = new Set(explicit)
    try {
      const ctrl = this.controlDriver()
      const pw = createSqlParams(ctrl.dialect)
      const wsMembers = await queryNativeOrFallback<{ account_id: string }>(
        ctrl,
        `SELECT account_id FROM workspace_members WHERE workspace_id = ${pw.add(workspaceId)}`,
        pw.params,
      )
      for (const row of wsMembers) {
        if (!row.account_id) continue
        if (await this.isInternalWorkspaceMemberAsync(row.account_id, workspaceId)) {
          all.add(row.account_id)
        }
      }
    } catch {
      /* ignore */
    }
    return [...all]
  }

  async broadcastToChannelAsync(
    channelId: string,
    workspaceId: string,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const driver = this.wsDriver(workspaceId)
    const p = createSqlParams(driver.dialect)
    const ch = await queryOneNativeOrFallback<{ access_mode?: string }>(
      driver,
      `SELECT access_mode FROM channels WHERE id = ${p.add(channelId)}`,
      p.params,
    )
    const accounts = await this.channelHumanAccountIdsAsync(channelId, workspaceId, ch?.access_mode === 'workspace')
    this.access.broadcastToAccounts(accounts, workspaceId, type, payload)
  }

  async loadMemberRowsAsync(channelId: string, workspaceId?: string): Promise<MemberRow[]> {
    const driver = this.wsDriver(workspaceId)
    const p = createSqlParams(driver.dialect)
    return queryNativeOrFallback<MemberRow>(
      driver,
      `SELECT * FROM channel_members WHERE channel_id = ${p.add(channelId)} ORDER BY added_at ASC, member_type ASC, member_id ASC`,
      p.params,
    )
  }

  async mapMemberRowsAsync(
    rows: MemberRow[],
    viewerAccountId: string,
    workspaceId?: string,
    sharedProfiles?: Map<string, ChannelProfile>,
  ): Promise<ChannelMemberView[]> {
    const humanIds = rows.filter((r) => r.member_type !== 'agent').map((r) => r.member_id)
    const profiles =
      humanIds.length > 0
        ? await this.resolveAccountProfilesAsync(humanIds, workspaceId, sharedProfiles)
        : sharedProfiles ?? new Map<string, ChannelProfile>()
    const out: ChannelMemberView[] = []
    for (const r of rows) {
      if (r.member_type === 'agent') {
        const meta = await this.agentMetaAsync(r.member_id)
        const ownerProfiles = await this.resolveAccountProfilesAsync([meta.ownerAccountId], workspaceId, profiles)
        out.push({
          channelId: r.channel_id,
          memberType: 'agent',
          memberId: r.member_id,
          role: r.role as ChannelMemberRole,
          addedBy: r.added_by,
          addedAt: r.added_at,
          name: meta.name,
          ...(meta.mascot ? { mascot: meta.mascot } : {}),
          ownerAccountId: meta.ownerAccountId,
          ownerName: ownerProfiles.get(meta.ownerAccountId)?.name || meta.ownerAccountId,
          isOwn: viewerAccountId === 'local' || meta.ownerAccountId === 'local' || meta.ownerAccountId === viewerAccountId,
          contextMode: normalizeAgentContextMode(r.context_mode),
        })
      } else {
        const prof = profiles.get(r.member_id)
        out.push({
          channelId: r.channel_id,
          memberType: 'account',
          memberId: r.member_id,
          role: r.role as ChannelMemberRole,
          addedBy: r.added_by,
          addedAt: r.added_at,
          name: prof?.name || (r.member_id === 'local' ? '本地用户' : r.member_id.slice(0, 8)),
          ...(prof?.avatar ? { avatar: prof.avatar } : {}),
          isOwn: r.member_id === viewerAccountId,
          lastReadSeq: Number(r.last_read_seq ?? 0),
        })
      }
    }
    return out
  }

  async listMembersAsync(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    workspaceId?: string,
    sharedProfiles?: Map<string, ChannelProfile>,
  ): Promise<ChannelMemberView[]> {
    const rows = await this.loadMemberRowsAsync(channelId, workspaceId)
    let ws = workspaceId
    if (!ws) {
      const driver = this.wsDriver()
      const p = createSqlParams(driver.dialect)
      const ch = await queryOneNativeOrFallback<{ workspace_id?: string }>(
        driver,
        `SELECT workspace_id FROM channels WHERE id = ${p.add(channelId)}`,
        p.params,
      )
      ws = ch?.workspace_id ?? ''
    }
    return this.mapMemberRowsAsync(rows, viewerAccountId, ws, sharedProfiles)
  }

  async setThreadFollowStateAsync(
    txOrDriver: SqlDriverPort | SqlTx,
    channelId: string,
    rootMsgId: string,
    accountId: string,
    state: 'follow' | 'mute',
    opts?: { onlyIfUnset?: boolean },
  ): Promise<void> {
    if (!channelId || !rootMsgId || !accountId) return
    const now = Date.now()
    const p = createSqlParams(txOrDriver.dialect)
    if (opts?.onlyIfUnset) {
      await executeNativeOrFallback(
        txOrDriver,
        `INSERT INTO channel_thread_follows (channel_id, root_message_id, account_id, state, updated_at)
         VALUES (${p.add(channelId)}, ${p.add(rootMsgId)}, ${p.add(accountId)}, ${p.add(state)}, ${p.add(now)})
         ON CONFLICT DO NOTHING`,
        p.params,
      )
      return
    }
    await executeNativeOrFallback(
      txOrDriver,
      `INSERT INTO channel_thread_follows (channel_id, root_message_id, account_id, state, updated_at)
       VALUES (${p.add(channelId)}, ${p.add(rootMsgId)}, ${p.add(accountId)}, ${p.add(state)}, ${p.add(now)})
       ON CONFLICT(root_message_id, account_id) DO UPDATE SET
         state = EXCLUDED.state,
         updated_at = EXCLUDED.updated_at`,
      p.params,
    )
  }

  async isFollowingThreadAsync(
    channelId: string,
    rootMsgId: string,
    viewerAccountId: string,
    workspaceId?: string,
  ): Promise<boolean> {
    if (!viewerAccountId) return false
    const driver = this.wsDriver(workspaceId)
    const p1 = createSqlParams(driver.dialect)
    const explicit = await queryOneNativeOrFallback<{ state?: string }>(
      driver,
      `SELECT state FROM channel_thread_follows WHERE root_message_id = ${p1.add(rootMsgId)} AND account_id = ${p1.add(viewerAccountId)}`,
      p1.params,
    )
    if (explicit?.state === 'follow') return true
    if (explicit?.state === 'mute') return false
    const p2 = createSqlParams(driver.dialect)
    const participated = await queryOneNativeOrFallback<{ ok?: number }>(
      driver,
      `SELECT 1 AS ok FROM channel_messages
       WHERE channel_id = ${p2.add(channelId)} AND ephemeral_to = '' AND deleted_at = 0
         AND (id = ${p2.add(rootMsgId)} OR thread_root_id = ${p2.add(rootMsgId)})
         AND sender_type = 'account' AND sender_id = ${p2.add(viewerAccountId)}
       LIMIT 1`,
      p2.params,
    )
    return Boolean(participated)
  }
}
