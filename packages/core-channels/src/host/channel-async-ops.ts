import { runWithAccount, runWithRequestWorkspace, type ActorRoomContext } from '@biu/host-runtime/data-paths'
import { getNoticesPort, type SqlDriverPort, type SqlTx } from '@biu/host-runtime/ports'
import {
  castBigIntSql,
  createSqlParams,
  executeBatchInsert,
  executeNativeOrFallback,
  greatestSql,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import { allocateRecordId } from '@biu/type-file-system'
import type { SessionMascot } from '@biu/types/session'
import {
  buildDefaultChannelName,
  computeChannelShareScope,
  normalizeChannelKind,
  normalizeForumPostStatus,
  normalizeForumTags,
  normalizeGroupChannelKind,
  workspaceDefaultChannelId,
  type ChannelAccessMode,
  type ChannelAgentActivity,
  type ChannelAgentContextMode,
  type ChannelAttachment,
  type ChannelDetailPayload,
  type ChannelKind,
  type ChannelMemberRole,
  type ChannelMemberType,
  type ChannelMemberView,
  type ChannelMention,
  type ChannelMessageMeta,
  type ChannelMessageView,
  type ChannelParticipantPreview,
  type ChannelReactionSummary,
  type ChannelRunDetail,
  type ChannelRunEvent,
  type ChannelRunStatus,
  type ChannelSavedMessageView,
  type ChannelSearchHit,
  type ChannelSidebarThreadItem,
  type ChannelSummary,
  type ChannelThreadPayload,
  type ChannelThreadSummary,
  type ChannelWebhookView,
  type ForumPostStatus,
  type GroupChannelKind,
} from '../shared/channel-types.ts'
import type { ChannelAccessHelper } from './channel-access.ts'
import { currentChannelRunContext, type ChannelAgentRunner } from './channel-agent-runner.ts'
import {
  hasChannelMessagesFtsAsync,
  invalidateChannelMessagesFtsCache,
  type ChannelDbHandle,
} from './channel-db.ts'
import {
  MAX_CHANNEL_HANDOFF_HOPS,
  buildChannelFtsMatchQuery,
  deriveForumPostTitle,
  formatIncomingWebhookText,
  generateWebhookToken,
  isWorkspaceDefaultRow,
  normalizeAgentContextMode,
  redactChannelRunEvents,
  resolveMentionedAgents,
  safeJsonParse,
  toAvatarUrl,
  webhookPathForToken,
  type AgentMeta,
  type ChannelConfigJson,
  type ChannelLlmResolver,
  type ChannelProfile,
  type ChannelRow,
  type InsertMessageInput,
  type MemberRow,
  type MessageRow,
  type RunRow,
  type WebhookRow,
} from './channel-types.ts'

function chunkArray<T>(items: readonly T[], size = 400): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

function previewLastMessageText(row?: {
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

function groupReactionRows(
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

/**
 * Native async `SqlDriverPort` engine for `core-channels` (equal first-class SQLite + PostgreSQL).
 * Zero `rowid`, zero 2-arg `MAX()`, zero `INSERT OR IGNORE`, zero FTS5 DDL errors on PostgreSQL.
 */
export class ChannelAsyncOps {
  private readonly defaultChannelSynced = new WeakMap<SqlDriverPort, Map<string, { wsMemberCount: number | null; syncedAccountIds: Set<string> }>>()

  constructor(
    private readonly dbHandle: ChannelDbHandle,
    private readonly access: ChannelAccessHelper,
    private readonly runner: ChannelAgentRunner,
    private readonly callbacks: ChannelAsyncCallbacks,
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

  private wsDriver(workspaceId?: string): SqlDriverPort {
    return this.dbHandle.driver(workspaceId)
  }

  private controlDriver(): SqlDriverPort {
    return this.dbHandle.rootDriver() ?? this.dbHandle.driver()
  }

  private asyncAccountStore() {
    return this.access.accountStore() as
      | (ReturnType<ChannelAccessHelper['accountStore']> & {
          publicMemberProfileAsync?: (
            workspaceId: string,
            accountId: string,
          ) => Promise<{ name?: string; avatar?: string } | null | undefined>
          workspacePersonAsync?: (
            actorId: string,
          ) => Promise<{ name?: string; avatar?: string } | null | undefined>
          tenantForRecordAsync?: (
            collection: string,
            recordId: string,
          ) => Promise<{ accountId?: string; workspaceId?: string } | null | undefined>
          isMemberAsync?: (accountId: string, workspaceId: string) => Promise<boolean>
          cleanupChannelGrantsAsync?: (wsId: string, channelId: string) => Promise<void>
          authorization?: {
            invalidateAll?: () => void
            membership?: (accountId: string, workspaceId: string) => string | null | undefined
            membershipAsync?: (accountId: string, workspaceId: string) => Promise<string | null | undefined>
            membershipKind?: (accountId: string, workspaceId: string) => string | null | undefined
            membershipKindAsync?: (accountId: string, workspaceId: string) => Promise<string | null | undefined>
          }
        })
      | undefined
  }

  private async isMemberAsync(accountId: string, workspaceId: string): Promise<boolean> {
    const store = this.asyncAccountStore()
    if (!store) return true
    if (typeof store.isMemberAsync === 'function') return store.isMemberAsync(accountId, workspaceId)
    if (typeof store.isMember === 'function') return store.isMember(accountId, workspaceId)
    return true
  }

  private async isWorkspaceAdminAsync(accountId: string, workspaceId: string): Promise<boolean> {
    if (!workspaceId || accountId === 'local') return true
    const auth = this.asyncAccountStore()?.authorization
    const role =
      typeof auth?.membershipAsync === 'function'
        ? await auth.membershipAsync(accountId, workspaceId)
        : auth?.membership?.(accountId, workspaceId)
    return role === 'owner' || role === 'admin'
  }

  private async isInternalWorkspaceMemberAsync(accountId: string, workspaceId: string): Promise<boolean> {
    if (!workspaceId || accountId === 'local') return true
    if (!(await this.isMemberAsync(accountId, workspaceId))) return false
    const auth = this.asyncAccountStore()?.authorization
    const kind =
      typeof auth?.membershipKindAsync === 'function'
        ? await auth.membershipKindAsync(accountId, workspaceId)
        : auth?.membershipKind?.(accountId, workspaceId)
    if (kind === 'external' || kind === 'guest') return false
    return true
  }

  private async isReadOnlyWorkspaceAccountAsync(accountId: string, workspaceId: string): Promise<boolean> {
    if (!workspaceId || accountId === 'local') return false
    const auth = this.asyncAccountStore()?.authorization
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

  // --- Access / Profile Helpers ---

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
      if (ws && (store?.publicMemberProfileAsync || store?.publicMemberProfile)) {
        const pub =
          typeof store.publicMemberProfileAsync === 'function'
            ? await store.publicMemberProfileAsync(ws, id)
            : store.publicMemberProfile?.(ws, id)
        if (pub?.name?.trim()) name = pub.name.trim()
        if (pub?.avatar?.trim()) avatar = pub.avatar.trim()
      }
      if (!name || !avatar) {
        const person =
          typeof store?.workspacePersonAsync === 'function'
            ? await store.workspacePersonAsync(id)
            : store?.workspacePerson?.(id)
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
        for (const chunk of chunkArray(needDbIds, ctrl.dialect === 'postgres' ? 2000 : 400)) {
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
    const tenant =
      typeof accStore?.tenantForRecordAsync === 'function'
        ? await accStore.tenantForRecordAsync('/agents', agentId)
        : accStore?.tenantForRecord?.('/agents', agentId)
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

  // --- Members ---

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

  async addMemberAsync(
    channelId: string,
    memberType: ChannelMemberType,
    memberId: string,
    contextMode?: ChannelAgentContextMode,
  ): Promise<ChannelMemberView[]> {
    const { accountId } = this.access.currentActorIds()
    const row = await this.requireChannelRowAsync(channelId, accountId)
    if (row.kind === 'dm') throw new Error('1v1 私聊不支持添加新成员')
    if (await this.isReadOnlyWorkspaceAccountAsync(accountId, row.workspace_id)) {
      throw new Error('permission denied: 只读成员或访客无权添加聊天成员')
    }
    const cleanId = String(memberId ?? '').trim()
    if (!cleanId) throw new Error('memberId 不能为空')

    if (memberType === 'agent') {
      const meta = await this.agentMetaAsync(cleanId)
      if (accountId !== 'local' && meta.ownerAccountId !== 'local' && meta.ownerAccountId !== accountId) {
        throw new Error('permission denied: 只能将自己创建的 Agent 加入聊天')
      }
    } else if (row.workspace_id && accountId !== 'local') {
      if (!(await this.isMemberAsync(cleanId, row.workspace_id))) {
        throw new Error('permission denied: 只能邀请当前空间的成员')
      }
    }

    const effectiveContextMode: ChannelAgentContextMode =
      memberType === 'agent' ? normalizeAgentContextMode(contextMode) : 'summary'
    const driver = this.wsDriver(row.workspace_id)
    const now = Date.now()
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO channel_members (channel_id, member_type, member_id, role, context_mode, added_by, added_at)
       VALUES (${p.add(channelId)}, ${p.add(memberType)}, ${p.add(cleanId)}, 'member', ${p.add(effectiveContextMode)}, ${p.add(accountId)}, ${p.add(now)})
       ON CONFLICT(channel_id, member_type, member_id) DO UPDATE SET hidden_at = 0`,
      p.params,
    )
    const members = await this.listMembersAsync(channelId, accountId, row.workspace_id)
    await this.broadcastToChannelAsync(channelId, row.workspace_id, 'channel/members', { channelId, members })
    await this.broadcastChannelSummaryPerViewerAsync(row)
    return members
  }

  async addMembersAsync(
    channelId: string,
    memberType: ChannelMemberType,
    memberIds: string[],
    contextMode?: ChannelAgentContextMode,
  ): Promise<{
    members: ChannelMemberView[]
    addedIds: string[]
    skippedExistingIds: string[]
    skippedForbiddenIds: string[]
  }> {
    const { accountId } = this.access.currentActorIds()
    const row = await this.requireChannelRowAsync(channelId, accountId)
    if (row.kind === 'dm') throw new Error('1v1 私聊不支持添加新成员')
    if (await this.isReadOnlyWorkspaceAccountAsync(accountId, row.workspace_id)) {
      throw new Error('permission denied: 只读成员或访客无权添加聊天成员')
    }
    const uniqueIds: string[] = []
    for (const raw of memberIds) {
      const clean = String(raw ?? '').trim()
      if (clean && !uniqueIds.includes(clean)) uniqueIds.push(clean)
    }
    if (uniqueIds.length === 0) {
      return {
        members: await this.listMembersAsync(channelId, accountId, row.workspace_id),
        addedIds: [],
        skippedExistingIds: [],
        skippedForbiddenIds: [],
      }
    }
    const existingRows = await this.loadMemberRowsAsync(channelId, row.workspace_id)
    const existingIds = new Set(existingRows.filter((r) => r.member_type === memberType).map((r) => r.member_id))
    const toAdd: string[] = []
    const skippedExistingIds: string[] = []
    const skippedForbiddenIds: string[] = []
    for (const cleanId of uniqueIds) {
      if (existingIds.has(cleanId)) {
        skippedExistingIds.push(cleanId)
        continue
      }
      if (memberType === 'agent') {
        const meta = await this.agentMetaAsync(cleanId)
        if (accountId !== 'local' && meta.ownerAccountId !== 'local' && meta.ownerAccountId !== accountId) {
          skippedForbiddenIds.push(cleanId)
          continue
        }
      } else if (row.workspace_id && accountId !== 'local') {
        if (!(await this.isMemberAsync(cleanId, row.workspace_id))) {
          skippedForbiddenIds.push(cleanId)
          continue
        }
      }
      toAdd.push(cleanId)
    }
    if (toAdd.length === 0) {
      return {
        members: await this.listMembersAsync(channelId, accountId, row.workspace_id),
        addedIds: [],
        skippedExistingIds,
        skippedForbiddenIds,
      }
    }
    const effectiveContextMode: ChannelAgentContextMode =
      memberType === 'agent' ? normalizeAgentContextMode(contextMode) : 'summary'
    const driver = this.wsDriver(row.workspace_id)
    const now = Date.now()
    await driver.transaction(async (tx) => {
      await executeBatchInsert(tx, {
        table: 'channel_members',
        columns: ['channel_id', 'member_type', 'member_id', 'role', 'context_mode', 'added_by', 'added_at', 'hidden_at'],
        rows: toAdd.map((cleanId, idx) => [channelId, memberType, cleanId, 'member', effectiveContextMode, accountId, now + idx, 0]),
        conflictColumns: ['channel_id', 'member_type', 'member_id'],
        updateColumns: ['hidden_at'],
      })
    })
    if (memberType === 'account') {
      this.access.accountStore()?.authorization?.invalidateAll?.()
    }
    const members = await this.listMembersAsync(channelId, accountId, row.workspace_id)
    await this.broadcastToChannelAsync(channelId, row.workspace_id, 'channel/members', { channelId, members })
    await this.broadcastChannelSummaryPerViewerAsync(row)
    return { members, addedIds: toAdd, skippedExistingIds, skippedForbiddenIds }
  }

  async updateAgentContextModeAsync(
    channelId: string,
    agentId: string,
    contextMode: ChannelAgentContextMode,
  ): Promise<ChannelMemberView[]> {
    const { accountId } = this.access.currentActorIds()
    const row = await this.requireChannelRowAsync(channelId, accountId)
    const cleanId = String(agentId ?? '').trim()
    if (!cleanId) throw new Error('agentId 不能为空')
    const meta = await this.agentMetaAsync(cleanId)
    const isOwner = accountId === 'local' || meta.ownerAccountId === 'local' || meta.ownerAccountId === accountId
    if (!isOwner && !(await this.canManageChannelAsync(row, accountId))) {
      throw new Error('permission denied: 仅 Agent 归属人或群管理员可调整上下文范围')
    }
    const nextMode = normalizeAgentContextMode(contextMode)
    const driver = this.wsDriver(row.workspace_id)
    const p = createSqlParams(driver.dialect)
    const res = await executeNativeOrFallback(
      driver,
      `UPDATE channel_members SET context_mode = ${p.add(nextMode)}
       WHERE channel_id = ${p.add(channelId)} AND member_type = 'agent' AND member_id = ${p.add(cleanId)}`,
      p.params,
    )
    if (Number(res.changes ?? 0) === 0) throw new Error('该 Agent 不在当前聊天中')
    const members = await this.listMembersAsync(channelId, accountId, row.workspace_id)
    await this.broadcastToChannelAsync(channelId, row.workspace_id, 'channel/members', { channelId, members })
    return members
  }

  async removeMemberAsync(
    channelId: string,
    memberType: ChannelMemberType,
    memberId: string,
  ): Promise<ChannelMemberView[]> {
    const { accountId } = this.access.currentActorIds()
    const row = await this.requireChannelRowAsync(channelId, accountId)
    if (row.kind === 'dm') throw new Error('私聊不支持移除成员')
    if (memberType === 'account' && isWorkspaceDefaultRow(row)) {
      throw new Error('空间群为默认群聊，不可移除空间成员')
    }
    if (memberType === 'account' && memberId === row.created_by && accountId !== 'local') {
      throw new Error('不能移除群主')
    }
    if (memberType === 'agent') {
      const meta = await this.agentMetaAsync(memberId)
      const isOwner = accountId === 'local' || meta.ownerAccountId === 'local' || meta.ownerAccountId === accountId
      if (!isOwner && !(await this.canManageChannelAsync(row, accountId))) {
        throw new Error('permission denied: 仅 Agent 归属人或群管理员可移除')
      }
      this.callbacks.abortAgentQueue(channelId, memberId)
    } else if (memberId !== accountId && !(await this.canManageChannelAsync(row, accountId))) {
      throw new Error('permission denied: 仅群主或管理员可移除成员')
    }
    const driver = this.wsDriver(row.workspace_id)
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `DELETE FROM channel_members WHERE channel_id = ${p.add(channelId)} AND member_type = ${p.add(memberType)} AND member_id = ${p.add(memberId)}`,
      p.params,
    )
    if (memberType === 'account') {
      const pf = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `DELETE FROM channel_thread_follows WHERE channel_id = ${pf.add(channelId)} AND account_id = ${pf.add(memberId)}`,
        pf.params,
      )
      this.access.accountStore()?.authorization?.invalidateAll?.()
    } else if (memberType === 'agent') {
      const pw = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `UPDATE channel_webhooks SET auto_trigger_agent_id = '' WHERE channel_id = ${pw.add(channelId)} AND auto_trigger_agent_id = ${pw.add(memberId)}`,
        pw.params,
      )
    }
    const members = await this.listMembersAsync(channelId, accountId, row.workspace_id)
    await this.broadcastToChannelAsync(channelId, row.workspace_id, 'channel/members', { channelId, members })
    await this.broadcastChannelSummaryPerViewerAsync(row)
    if (memberType === 'account' && row.access_mode === 'private') {
      this.access.broadcastToAccounts([memberId], row.workspace_id, 'channel/deleted', { id: channelId })
    }
    return members
  }

  async pruneDeletedAgentsAsync(channelId?: string): Promise<string[]> {
    let sessions:
      | { peekSummaryAsync?: (id: string) => Promise<unknown>; peekSummary?: (id: string) => unknown }
      | undefined
    try {
      sessions = this.access.ctx.sessions as typeof sessions
    } catch {
      sessions = undefined
    }
    const driver = this.wsDriver()
    const agentRows = channelId
      ? await (() => {
          const p = createSqlParams(driver.dialect)
          return queryNativeOrFallback<{ channel_id: string; member_id: string }>(
            driver,
            `SELECT channel_id, member_id FROM channel_members WHERE channel_id = ${p.add(channelId)} AND member_type = 'agent'`,
            p.params,
          )
        })()
      : await queryNativeOrFallback<{ channel_id: string; member_id: string }>(
          driver,
          `SELECT channel_id, member_id FROM channel_members WHERE member_type = 'agent'`,
        )
    if (agentRows.length === 0) return []
    const uniqueAgentIds = [...new Set(agentRows.map((r) => r.member_id))]
    const dead = new Set<string>()
    try {
      const ctrl = this.controlDriver()
      const pm = createSqlParams(ctrl.dialect)
      const softDeleted = await queryNativeOrFallback<{ record_id: string }>(
        ctrl,
        `SELECT record_id FROM record_meta WHERE collection = '/agents' AND deleted_at IS NOT NULL AND record_id ${pm.inList(uniqueAgentIds, 'text')}`,
        pm.params,
      )
      for (const sd of softDeleted) {
        if (sd.record_id) dead.add(sd.record_id)
      }
    } catch {
      /* record_meta absent in minimal test db */
    }
    if (sessions) {
      for (const id of uniqueAgentIds) {
        if (dead.has(id)) continue
        const found =
          typeof sessions.peekSummaryAsync === 'function'
            ? await sessions.peekSummaryAsync(id)
            : sessions.peekSummary?.(id)
        if (!found) dead.add(id)
      }
    }
    if (dead.size === 0) return []
    const affectedChannels = new Set<string>()
    for (const r of agentRows) {
      if (!dead.has(r.member_id)) continue
      const p = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `DELETE FROM channel_members WHERE channel_id = ${p.add(r.channel_id)} AND member_type = 'agent' AND member_id = ${p.add(r.member_id)}`,
        p.params,
      )
      const pw = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `UPDATE channel_webhooks SET auto_trigger_agent_id = '' WHERE channel_id = ${pw.add(r.channel_id)} AND auto_trigger_agent_id = ${pw.add(r.member_id)}`,
        pw.params,
      )
      this.callbacks.abortAgentQueue(r.channel_id, r.member_id)
      affectedChannels.add(r.channel_id)
    }
    for (const chId of affectedChannels) {
      const pch = createSqlParams(driver.dialect)
      const ch = await queryOneNativeOrFallback<ChannelRow>(
        driver,
        `SELECT * FROM channels WHERE id = ${pch.add(chId)}`,
        pch.params,
      )
      if (!ch) continue
      const members = await this.listMembersAsync(chId, ch.created_by || 'local', ch.workspace_id)
      await this.broadcastToChannelAsync(chId, ch.workspace_id, 'channel/members', { channelId: chId, members })
      await this.broadcastChannelSummaryPerViewerAsync(ch)
    }
    return [...affectedChannels]
  }

  async pruneRemovedWorkspaceMembersAsync(opts?: {
    channelId?: string
    workspaceId?: string
    accountId?: string
    affectedChannelIds?: string[]
  }): Promise<string[]> {
    const store = this.asyncAccountStore()
    if (!store?.isMemberAsync && !store?.isMember) return []
    const ws = opts?.workspaceId?.trim() || (await this.access.currentActorIdsAsync()).workspaceId
    if (!ws) return []
    const driver = this.wsDriver(ws)
    const p = createSqlParams(driver.dialect)
    const conds = [`c.workspace_id = ${p.add(ws)}`, `c.kind != 'dm'`, `m.member_type = 'account'`]
    if (opts?.channelId) conds.push(`m.channel_id = ${p.add(opts.channelId)}`)
    if (opts?.accountId) conds.push(`m.member_id = ${p.add(opts.accountId)}`)
    const rows = await queryNativeOrFallback<{ channel_id: string; member_id: string; created_by: string }>(
      driver,
      `SELECT m.channel_id, m.member_id, c.created_by
       FROM channel_members m
       INNER JOIN channels c ON c.id = m.channel_id
       WHERE ${conds.join(' AND ')}`,
      p.params,
    )
    // Cross-check workspace_members table directly (when populated) so legacy/external SQL deletions
    // are healed even if CollabStore.memberRoleCache still holds a cached role.
    let sqlMembers: Set<string> | null = null
    try {
      const ctrl = this.controlDriver()
      const pw = createSqlParams(ctrl.dialect)
      const wsRows = await queryNativeOrFallback<{ account_id: string }>(
        ctrl,
        `SELECT account_id FROM workspace_members WHERE workspace_id = ${pw.add(ws)}`,
        pw.params,
      )
      if (wsRows.length > 0) {
        sqlMembers = new Set(wsRows.map((r) => r.account_id))
      }
    } catch {
      sqlMembers = null
    }
    const stale: Array<{ channel_id: string; member_id: string; created_by: string }> = []
    for (const r of rows) {
      if (!r.member_id || r.member_id === 'local') continue
      const stillInWs = sqlMembers ? sqlMembers.has(r.member_id) : await this.isMemberAsync(r.member_id, ws)
      if (!stillInWs) stale.push(r)
    }
    const affected = new Set<string>()
    const removedPairs = new Map<string, Set<string>>()
    const ownerHandoverChannels = new Set<string>()
    for (const r of stale) {
      const pd = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `DELETE FROM channel_members WHERE channel_id = ${pd.add(r.channel_id)} AND member_type = 'account' AND member_id = ${pd.add(r.member_id)}`,
        pd.params,
      )
      const pf = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `DELETE FROM channel_thread_follows WHERE channel_id = ${pf.add(r.channel_id)} AND account_id = ${pf.add(r.member_id)}`,
        pf.params,
      )
      affected.add(r.channel_id)
      if (r.created_by === r.member_id) ownerHandoverChannels.add(r.channel_id)
      let set = removedPairs.get(r.channel_id)
      if (!set) {
        set = new Set()
        removedPairs.set(r.channel_id, set)
      }
      set.add(r.member_id)
    }
    for (const chId of ownerHandoverChannels) {
      const pNext = createSqlParams(driver.dialect)
      const nextOwner = await queryOneNativeOrFallback<{ member_id: string }>(
        driver,
        `SELECT member_id FROM channel_members
         WHERE channel_id = ${pNext.add(chId)} AND member_type = 'account'
         ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, added_at ASC
         LIMIT 1`,
        pNext.params,
      )
      if (nextOwner?.member_id) {
        const pu1 = createSqlParams(driver.dialect)
        await executeNativeOrFallback(
          driver,
          `UPDATE channel_members SET role = 'owner' WHERE channel_id = ${pu1.add(chId)} AND member_type = 'account' AND member_id = ${pu1.add(nextOwner.member_id)}`,
          pu1.params,
        )
        const pu2 = createSqlParams(driver.dialect)
        await executeNativeOrFallback(
          driver,
          `UPDATE channels SET created_by = ${pu2.add(nextOwner.member_id)} WHERE id = ${pu2.add(chId)}`,
          pu2.params,
        )
      }
    }
    for (const extraChId of opts?.affectedChannelIds ?? []) {
      if (!extraChId) continue
      affected.add(extraChId)
      if (opts?.accountId) {
        let set = removedPairs.get(extraChId)
        if (!set) {
          set = new Set()
          removedPairs.set(extraChId, set)
        }
        set.add(opts.accountId)
      }
    }
    if (affected.size === 0) return []
    this.access.accountStore()?.authorization?.invalidateAll?.()
    for (const chId of affected) {
      const pch = createSqlParams(driver.dialect)
      const ch = await queryOneNativeOrFallback<ChannelRow>(
        driver,
        `SELECT * FROM channels WHERE id = ${pch.add(chId)}`,
        pch.params,
      )
      if (!ch || ch.kind === 'dm') continue
      const members = await this.listMembersAsync(chId, ch.created_by || 'local', ch.workspace_id)
      await this.broadcastToChannelAsync(chId, ch.workspace_id, 'channel/members', { channelId: chId, members })
      await this.broadcastChannelSummaryPerViewerAsync(ch)
      const removedForCh = [...(removedPairs.get(chId) ?? [])]
      if (removedForCh.length > 0) {
        this.access.broadcastToAccounts(removedForCh, ch.workspace_id, 'channel/deleted', { id: chId })
      }
    }
    return [...affected]
  }

  // --- Summaries ---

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

  async buildSummariesBatchAsync(
    rows: ChannelRow[],
    viewerAccountId: string,
    preloadedMembersByChannel?: Map<string, MemberRow[]>,
    sharedProfiles?: Map<string, ChannelProfile>,
  ): Promise<ChannelSummary[]> {
    if (rows.length === 0) return []
    const wsId = rows[0]!.workspace_id
    const driver = this.wsDriver(wsId)
    const dialect = driver.dialect
    const channelIds = rows.map((r) => r.id)

    // 1. Batch members
    const membersByChannel = new Map<string, MemberRow[]>()
    const missingMemberChIds: string[] = []
    for (const id of channelIds) {
      const pre = preloadedMembersByChannel?.get(id)
      if (pre) membersByChannel.set(id, pre)
      else missingMemberChIds.push(id)
    }
    if (missingMemberChIds.length > 0) {
      for (const idChunk of chunkArray(missingMemberChIds, dialect === 'postgres' ? 2000 : 400)) {
        const p = createSqlParams(dialect)
        const allMembers = await queryNativeOrFallback<MemberRow>(
          driver,
          `SELECT * FROM channel_members
           WHERE channel_id ${p.inList(idChunk, 'text')}
           ORDER BY added_at ASC, member_type ASC, member_id ASC`,
          p.params,
        )
        for (const m of allMembers) {
          let list = membersByChannel.get(m.channel_id)
          if (!list) {
            list = []
            membersByChannel.set(m.channel_id, list)
          }
          list.push(m)
        }
      }
    }

    // 2. Batch last non-ephemeral main message
    const lastByChannel = new Map<
      string,
      { text?: string; attachments_json?: string; meta_json?: string; deleted_at?: number; created_at?: number }
    >()
    for (const idChunk of chunkArray(channelIds, dialect === 'postgres' ? 2000 : 400)) {
      const p = createSqlParams(dialect)
      const lastRows = await queryNativeOrFallback<{
        channel_id: string
        text?: string
        attachments_json?: string
        meta_json?: string
        deleted_at?: number
        created_at?: number
      }>(
        driver,
        `SELECT m.channel_id, m.text, m.attachments_json, m.meta_json, m.deleted_at, m.created_at
         FROM channels c
         JOIN channel_messages m
           ON m.channel_id = c.id
          AND m.seq = (
            SELECT lm.seq
            FROM channel_messages lm
            WHERE lm.channel_id = c.id AND lm.thread_root_id = '' AND lm.ephemeral_to = ''
            ORDER BY lm.seq DESC
            LIMIT 1
          )
         WHERE c.id ${p.inList(idChunk, 'text')}`,
        p.params,
      )
      for (const lr of lastRows) lastByChannel.set(lr.channel_id, lr)
    }

    // 3. Batch unread + mention counts using portable VALUES CTE with explicit casts
    const unreadByChannel = new Map<string, number>()
    const mentionCandidateChannelIds: string[] = []
    for (const rowChunk of chunkArray(rows, 200)) {
      const p = createSqlParams(dialect)
      const tuples: string[] = []
      for (const row of rowChunk) {
        const memRows = membersByChannel.get(row.id) ?? []
        const vm = memRows.find((m) => m.member_type === 'account' && m.member_id === viewerAccountId)
        const cidPh = p.add(row.id)
        const seqPh = p.add(Number(vm?.last_read_seq ?? 0))
        tuples.push(`(CAST(${cidPh} AS TEXT), ${castBigIntSql(dialect, seqPh)})`)
      }
      const viewerPh = p.add(viewerAccountId)
      const unreadAggRows = await queryNativeOrFallback<{
        channel_id: string
        unread_cnt: number
        mention_cnt: number
      }>(
        driver,
        `WITH cursors(channel_id, last_read_seq) AS (VALUES ${tuples.join(', ')})
         SELECT
           c.channel_id,
           COUNT(*) AS unread_cnt,
           SUM(CASE WHEN m.mentions_json != '' AND m.mentions_json != '[]' THEN 1 ELSE 0 END) AS mention_cnt
         FROM cursors c
         JOIN channel_messages m
           ON m.channel_id = c.channel_id
          AND m.thread_root_id = ''
          AND m.seq > c.last_read_seq
         WHERE m.ephemeral_to = '' AND m.deleted_at = 0
           AND NOT (m.sender_type = 'account' AND m.sender_id = ${viewerPh})
         GROUP BY c.channel_id`,
        p.params,
      )
      for (const ur of unreadAggRows) {
        const cnt = Number(ur.unread_cnt ?? 0)
        if (cnt > 0) unreadByChannel.set(ur.channel_id, cnt)
        if (Number(ur.mention_cnt ?? 0) > 0) mentionCandidateChannelIds.push(ur.channel_id)
      }
    }

    const mentionCountByChannel = new Map<string, number>()
    if (mentionCandidateChannelIds.length > 0) {
      for (const cidChunk of chunkArray(mentionCandidateChannelIds, 200)) {
        const p = createSqlParams(dialect)
        const tuples: string[] = []
        for (const cid of cidChunk) {
          const memRows = membersByChannel.get(cid) ?? []
          const vm = memRows.find((m) => m.member_type === 'account' && m.member_id === viewerAccountId)
          tuples.push(`(CAST(${p.add(cid)} AS TEXT), ${castBigIntSql(dialect, p.add(Number(vm?.last_read_seq ?? 0)))})`)
        }
        const viewerPh = p.add(viewerAccountId)
        const mentionRows = await queryNativeOrFallback<{ channel_id: string; mentions_json?: string }>(
          driver,
          `WITH cursors(channel_id, last_read_seq) AS (VALUES ${tuples.join(', ')})
           SELECT c.channel_id, m.mentions_json
           FROM cursors c
           JOIN channel_messages m
             ON m.channel_id = c.channel_id
            AND m.thread_root_id = ''
            AND m.seq > c.last_read_seq
           WHERE m.ephemeral_to = '' AND m.deleted_at = 0
             AND NOT (m.sender_type = 'account' AND m.sender_id = ${viewerPh})
             AND m.mentions_json != '' AND m.mentions_json != '[]'`,
          p.params,
        )
        for (const mr of mentionRows) {
          const ms = safeJsonParse<ChannelMention[]>(mr.mentions_json, [])
          if (ms.some((m) => m.kind === 'everyone' || (m.kind === 'account' && m.id === viewerAccountId))) {
            mentionCountByChannel.set(mr.channel_id, (mentionCountByChannel.get(mr.channel_id) ?? 0) + 1)
          }
        }
      }
    }

    // 4. Followed sidebar threads
    const threadsByChannel = new Map<string, ChannelSidebarThreadItem[]>()
    for (const idChunk of chunkArray(channelIds, dialect === 'postgres' ? 2000 : 400)) {
      const p = createSqlParams(dialect)
      const v1 = p.add(viewerAccountId)
      const inClause = p.inList(idChunk, 'text')
      const v2 = p.add(viewerAccountId)
      const v3 = p.add(viewerAccountId)
      const threadRows = await queryNativeOrFallback<{
        channel_id: string
        root_id: string
        reply_count: number
        last_reply_at: number
        root_text?: string
        root_attachments?: string
        root_meta?: string
      }>(
        driver,
        `SELECT
           r.channel_id AS channel_id,
           r.thread_root_id AS root_id,
           COUNT(*) AS reply_count,
           MAX(r.created_at) AS last_reply_at,
           root.text AS root_text,
           root.attachments_json AS root_attachments,
           root.meta_json AS root_meta
         FROM channel_messages r
         JOIN channel_messages root ON root.id = r.thread_root_id
         LEFT JOIN channel_thread_follows f
           ON f.root_message_id = r.thread_root_id AND f.account_id = ${v1}
         WHERE r.channel_id ${inClause}
           AND r.thread_root_id > ''
           AND r.ephemeral_to = ''
           AND r.deleted_at = 0
         GROUP BY
           r.channel_id,
           r.thread_root_id,
           root.text,
           root.attachments_json,
           root.meta_json,
           root.sender_type,
           root.sender_id,
           f.state
         HAVING f.state = 'follow'
            OR (
              f.state IS NULL AND (
                (root.sender_type = 'account' AND root.sender_id = ${v2})
                OR MAX(CASE WHEN r.sender_type = 'account' AND r.sender_id = ${v3} THEN 1 ELSE 0 END) = 1
              )
            )
         ORDER BY last_reply_at DESC`,
        p.params,
      )
      for (const tr of threadRows) {
        let list = threadsByChannel.get(tr.channel_id)
        if (!list) {
          list = []
          threadsByChannel.set(tr.channel_id, list)
        }
        if (list.length >= 12) continue
        const rootMeta = safeJsonParse<ChannelMessageMeta>(tr.root_meta, {})
        const title =
          String(rootMeta.postTitle ?? '').trim() ||
          previewLastMessageText({
            text: tr.root_text,
            attachments_json: tr.root_attachments,
            meta_json: tr.root_meta,
          }) ||
          '话题讨论'
        list.push({
          rootId: tr.root_id,
          title,
          replyCount: Number(tr.reply_count ?? 0),
          lastReplyAt: Number(tr.last_reply_at ?? 0),
        })
      }
    }

    // 5. Resolve human profiles + workspace member counts
    const humanIds = new Set<string>()
    for (const mList of membersByChannel.values()) {
      for (const m of mList) {
        if (m.member_type === 'account' && m.member_id) humanIds.add(m.member_id)
      }
    }
    const profiles = await this.resolveAccountProfilesAsync(humanIds, wsId, sharedProfiles)

    let wsInternalCount: number | null = null
    if (wsId && rows.some((r) => r.access_mode === 'workspace')) {
      try {
        const ctrl = this.controlDriver()
        const pw = createSqlParams(ctrl.dialect)
        const wsMembers = await queryNativeOrFallback<{ account_id: string }>(
          ctrl,
          `SELECT account_id FROM workspace_members WHERE workspace_id = ${pw.add(wsId)}`,
          pw.params,
        )
        let cnt = 0
        for (const wm of wsMembers) {
          if (wm.account_id && (await this.isInternalWorkspaceMemberAsync(wm.account_id, wsId))) cnt += 1
        }
        if (cnt > 0) wsInternalCount = cnt
      } catch {
        /* ignore */
      }
    }

    const out: ChannelSummary[] = []
    for (const row of rows) {
      const memRows = membersByChannel.get(row.id) ?? []
      const humans = memRows.filter((m) => m.member_type === 'account')
      const agents = memRows.filter((m) => m.member_type === 'agent')
      const viewerMem = humans.find((m) => m.member_id === viewerAccountId)
      const kind = normalizeChannelKind(row.kind)
      const accessMode: ChannelAccessMode = row.access_mode === 'workspace' ? 'workspace' : 'private'
      const cfg = safeJsonParse<ChannelConfigJson>(row.config_json, {})
      const last = lastByChannel.get(row.id)
      const isDefault = isWorkspaceDefaultRow(row)

      let displayName = row.name
      let peerAccountId: string | undefined
      let peerName: string | undefined
      let peerAvatar: string | undefined
      if (kind === 'dm') {
        const peer = humans.find((m) => m.member_id !== viewerAccountId) ?? humans[0]
        if (peer) {
          peerAccountId = peer.member_id
          const prof = profiles.get(peer.member_id)
          peerName = prof?.name || peer.member_id.slice(0, 8)
          peerAvatar = prof?.avatar
          displayName = peerName
        }
      }

      const participants: ChannelParticipantPreview[] = []
      if (kind !== 'dm') {
        const otherHumans = humans.filter((m) => m.member_id !== viewerAccountId)
        const selfRows = humans.filter((m) => m.member_id === viewerAccountId)
        const max = 3
        const humanQuota = agents.length > 0 ? Math.max(1, max - 1) : max
        const picked: MemberRow[] = []
        picked.push(...otherHumans.slice(0, humanQuota))
        picked.push(...agents.slice(0, Math.max(0, max - picked.length)))
        if (picked.length < max) {
          picked.push(...otherHumans.slice(humanQuota, humanQuota + (max - picked.length)))
        }
        if (picked.length < max) {
          picked.push(...selfRows.slice(0, max - picked.length))
        }
        for (const pRow of picked) {
          if (pRow.member_type === 'agent') {
            const meta = await this.agentMetaAsync(pRow.member_id)
            participants.push({
              memberType: 'agent',
              memberId: pRow.member_id,
              name: meta.name,
              ...(meta.mascot ? { mascot: meta.mascot } : {}),
            })
          } else {
            const prof = profiles.get(pRow.member_id)
            participants.push({
              memberType: 'account',
              memberId: pRow.member_id,
              name: prof?.name || pRow.member_id.slice(0, 8),
              ...(prof?.avatar ? { avatar: prof.avatar } : {}),
            })
          }
        }
      }

      const effectiveHumanCount =
        accessMode === 'workspace' && wsInternalCount !== null ? Math.max(humans.length, wsInternalCount) : humans.length
      const isReadOnly = await this.isReadOnlyWorkspaceAccountAsync(viewerAccountId, row.workspace_id)
      const isWsAdmin = accessMode === 'workspace' ? await this.isWorkspaceAdminAsync(viewerAccountId, row.workspace_id) : false
      const isInternalViewer = await this.isInternalWorkspaceMemberAsync(viewerAccountId, row.workspace_id)
      const canManage =
        viewerAccountId === 'local' ||
        !row.workspace_id ||
        (!isReadOnly &&
          (row.created_by === viewerAccountId ||
            Boolean(viewerMem && (viewerMem.role === 'owner' || viewerMem.role === 'admin')) ||
            isWsAdmin))
      const canPost = !isReadOnly && (kind !== 'announcement' || canManage)
      const canChangeAccessMode = !isDefault && kind !== 'dm' && canManage && isInternalViewer

      const threads = threadsByChannel.get(row.id)
      out.push({
        id: row.id,
        workspaceId: row.workspace_id,
        kind,
        dmKey: row.dm_key ?? '',
        ...(peerAccountId ? { peerAccountId, peerName, ...(peerAvatar ? { peerAvatar } : {}) } : {}),
        name: displayName,
        topic: row.topic,
        accessMode,
        shareScope: computeChannelShareScope(accessMode, effectiveHumanCount, kind),
        createdBy: row.created_by,
        createdAt: Number(row.created_at) || 0,
        updatedAt: Number(row.updated_at) || 0,
        memberCount: effectiveHumanCount,
        agentCount: agents.length,
        ...(participants.length > 0 ? { participants } : {}),
        lastMessageAt: Number(last?.created_at ?? 0),
        lastMessageText: previewLastMessageText(last),
        unreadCount: unreadByChannel.get(row.id) ?? 0,
        mentionCount: mentionCountByChannel.get(row.id) ?? 0,
        lastReadSeq: Number(viewerMem?.last_read_seq ?? 0),
        muted: Number(viewerMem?.muted ?? 0) > 0,
        pinned: Number(viewerMem?.pinned ?? 0) > 0,
        hidden: Number(viewerMem?.hidden_at ?? 0) > 0,
        canManage,
        ...(isDefault ? { isWorkspaceDefault: true } : {}),
        canChangeAccessMode,
        canPost,
        ...(Array.isArray(cfg.forumTags) && cfg.forumTags.length > 0 ? { forumTags: cfg.forumTags } : {}),
        ...(threads && threads.length > 0 ? { threads } : {}),
      })
    }
    return out
  }

  async toSummaryAsync(
    row: ChannelRow,
    viewerAccountId: string,
    preloadedMembers?: MemberRow[],
    sharedProfiles?: Map<string, ChannelProfile>,
  ): Promise<ChannelSummary> {
    const pre = preloadedMembers ? new Map<string, MemberRow[]>([[row.id, preloadedMembers]]) : undefined
    const [summary] = await this.buildSummariesBatchAsync([row], viewerAccountId, pre, sharedProfiles)
    return summary!
  }

  async broadcastChannelSummaryPerViewerAsync(ch: ChannelRow, accountIds?: string[]): Promise<void> {
    if (!this.access.hasBroadcastSink()) return
    const targetIds =
      accountIds ?? (await this.channelHumanAccountIdsAsync(ch.id, ch.workspace_id, ch.access_mode === 'workspace'))
    const hasRealAccounts = targetIds.some((id) => id && id !== 'local')
    if (!hasRealAccounts) {
      const summary = await this.toSummaryAsync(ch, 'local')
      this.access.broadcastWorkspace('channel/updated', { channel: summary }, ch.workspace_id, '')
      return
    }
    const reachable = this.access.filterReachableRealAccounts(targetIds)
    if (reachable.length === 0) return
    const memberRows = await this.loadMemberRowsAsync(ch.id, ch.workspace_id)
    const profiles = new Map<string, ChannelProfile>()
    for (const accId of reachable) {
      const summary = await this.toSummaryAsync(ch, accId, memberRows, profiles)
      this.access.broadcastAccount(accId, 'channel/updated', { channel: summary })
    }
  }

  // --- Messages ---

  async hydrateMessagesBatchAsync(
    rows: MessageRow[],
    lookup?: Map<string, MessageRow>,
    workspaceId?: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    sharedProfiles?: Map<string, ChannelProfile>,
  ): Promise<ChannelMessageView[]> {
    if (rows.length === 0) return []
    const driver = this.wsDriver(workspaceId)
    const dialect = driver.dialect

    const effectiveLookup = new Map<string, MessageRow>(lookup ?? [])
    for (const r of rows) effectiveLookup.set(r.id, r)

    // 1. Reply targets
    const missingReplyIds = [...new Set(rows.map((r) => r.reply_to_id).filter((id) => id && !effectiveLookup.has(id)))]
    if (missingReplyIds.length > 0) {
      for (const chunk of chunkArray(missingReplyIds, dialect === 'postgres' ? 2000 : 400)) {
        const p = createSqlParams(dialect)
        const fetched = await queryNativeOrFallback<MessageRow>(
          driver,
          `SELECT * FROM channel_messages WHERE id ${p.inList(chunk, 'text')}`,
          p.params,
        )
        for (const r of fetched) effectiveLookup.set(r.id, r)
      }
    }

    // 2. Thread replies + follow states
    const rootMsgIds = rows.filter((r) => !String(r.thread_root_id ?? '').trim() && !r.ephemeral_to).map((r) => r.id)
    const threadRepliesByRoot = new Map<string, Array<{ sender_type: string; sender_id: string; created_at: number }>>()
    const followStateByRoot = new Map<string, string>()
    if (rootMsgIds.length > 0) {
      for (const chunk of chunkArray(rootMsgIds, dialect === 'postgres' ? 2000 : 400)) {
        const p1 = createSqlParams(dialect)
        const tRows = await queryNativeOrFallback<{
          thread_root_id: string
          sender_type: string
          sender_id: string
          created_at: number
        }>(
          driver,
          `SELECT thread_root_id, sender_type, sender_id, created_at
           FROM channel_messages
           WHERE thread_root_id ${p1.inList(chunk, 'text')} AND ephemeral_to = '' AND deleted_at = 0
           ORDER BY seq ASC`,
          p1.params,
        )
        for (const tr of tRows) {
          let list = threadRepliesByRoot.get(tr.thread_root_id)
          if (!list) {
            list = []
            threadRepliesByRoot.set(tr.thread_root_id, list)
          }
          list.push(tr)
        }
        if (viewerAccountId) {
          const p2 = createSqlParams(dialect)
          const fRows = await queryNativeOrFallback<{ root_message_id: string; state: string }>(
            driver,
            `SELECT root_message_id, state
             FROM channel_thread_follows
             WHERE root_message_id ${p2.inList(chunk, 'text')} AND account_id = ${p2.add(viewerAccountId)}`,
            p2.params,
          )
          for (const fr of fRows) followStateByRoot.set(fr.root_message_id, fr.state)
        }
      }
    }

    // 3. Reactions + saved
    const activeIds = rows.filter((r) => Number(r.deleted_at ?? 0) === 0 && !r.ephemeral_to).map((r) => r.id)
    const reactionsByMsg = new Map<string, Array<{ emoji: string; account_id: string }>>()
    const savedMsgIds = new Set<string>()
    if (activeIds.length > 0) {
      for (const chunk of chunkArray(activeIds, dialect === 'postgres' ? 2000 : 400)) {
        const pr = createSqlParams(dialect)
        const rRows = await queryNativeOrFallback<{ message_id: string; emoji: string; account_id: string }>(
          driver,
          `SELECT message_id, emoji, account_id
           FROM channel_message_reactions
           WHERE message_id ${pr.inList(chunk, 'text')}
           ORDER BY created_at ASC`,
          pr.params,
        )
        for (const rr of rRows) {
          let list = reactionsByMsg.get(rr.message_id)
          if (!list) {
            list = []
            reactionsByMsg.set(rr.message_id, list)
          }
          list.push({ emoji: rr.emoji, account_id: rr.account_id })
        }
        if (viewerAccountId) {
          const ps = createSqlParams(dialect)
          const sRows = await queryNativeOrFallback<{ message_id: string }>(
            driver,
            `SELECT message_id FROM channel_saved_messages
             WHERE account_id = ${ps.add(viewerAccountId)} AND message_id ${ps.inList(chunk, 'text')}`,
            ps.params,
          )
          for (const sr of sRows) savedMsgIds.add(sr.message_id)
        }
      }
    }

    // 4. Batch resolve accounts, webhooks, agents
    const accountIds = new Set<string>()
    const webhookIds = new Set<string>()
    const agentIds = new Set<string>()
    const parsedMetaById = new Map<string, ChannelMessageMeta>()
    for (const r of rows) {
      const meta = safeJsonParse<ChannelMessageMeta>(r.meta_json, {})
      parsedMetaById.set(r.id, meta)
      if (r.sender_type === 'account' && r.sender_id) accountIds.add(r.sender_id)
      if (r.sender_type === 'agent' && r.sender_id) agentIds.add(r.sender_id)
      if (r.sender_type === 'system' && r.sender_id) agentIds.add(r.sender_id)
      if (r.sender_type === 'webhook' && r.sender_id && !meta.webhookName) webhookIds.add(r.sender_id)
      if (r.pinned_by) accountIds.add(r.pinned_by)
      if (meta.viaAgentId) agentIds.add(String(meta.viaAgentId).trim())
      if (r.reply_to_id) {
        const target = effectiveLookup.get(r.reply_to_id)
        if (target) {
          if (target.sender_type === 'account' && target.sender_id) accountIds.add(target.sender_id)
          if (target.sender_type === 'agent' && target.sender_id) agentIds.add(target.sender_id)
          if (target.sender_type === 'webhook' && target.sender_id) webhookIds.add(target.sender_id)
        }
      }
      for (const tr of threadRepliesByRoot.get(r.id) ?? []) {
        if (tr.sender_type === 'account' && tr.sender_id) accountIds.add(tr.sender_id)
        if (tr.sender_type === 'agent' && tr.sender_id) agentIds.add(tr.sender_id)
        if (tr.sender_type === 'webhook' && tr.sender_id) webhookIds.add(tr.sender_id)
      }
      for (const rr of reactionsByMsg.get(r.id) ?? []) {
        if (rr.account_id) accountIds.add(rr.account_id)
      }
    }

    const profiles = await this.resolveAccountProfilesAsync(accountIds, workspaceId, sharedProfiles)
    const webhookNames = new Map<string, string>()
    if (webhookIds.size > 0) {
      const p = createSqlParams(dialect)
      const wRows = await queryNativeOrFallback<{ id: string; name: string }>(
        driver,
        `SELECT id, name FROM channel_webhooks WHERE id ${p.inList([...webhookIds], 'text')}`,
        p.params,
      )
      for (const wr of wRows) webhookNames.set(wr.id, wr.name)
    }
    const agentMetaMap = new Map<string, AgentMeta>()
    for (const aid of agentIds) {
      if (aid) agentMetaMap.set(aid, await this.agentMetaAsync(aid))
    }

    const getLabel = (id: string) => profiles.get(id)?.name || (id === 'local' ? '本地用户' : id.slice(0, 8))
    const getAvatar = (id: string) => profiles.get(id)?.avatar
    const getAgent = (id: string): AgentMeta =>
      agentMetaMap.get(id) ?? { name: id, ownerAccountId: 'local', systemPrompt: '', model: '', projectName: '', projectPath: '' }
    const getWebhook = (id: string, fallback?: string) =>
      String(fallback ?? '').trim() || webhookNames.get(id) || 'Webhook'

    return rows.map((row) => {
      const meta = parsedMetaById.get(row.id) ?? {}
      let senderName = '系统'
      let senderAvatar: string | undefined
      let senderMascot: SessionMascot | undefined
      if (row.sender_type === 'agent') {
        const am = getAgent(row.sender_id)
        senderName = am.name
        senderMascot = am.mascot
      } else if (row.sender_type === 'account') {
        senderName = getLabel(row.sender_id)
        senderAvatar = getAvatar(row.sender_id)
      } else if (row.sender_type === 'webhook') {
        senderName = getWebhook(row.sender_id, meta.webhookName)
      } else if (row.sender_id) {
        const am = getAgent(row.sender_id)
        senderName = am.name
        senderMascot = am.mascot
      }

      let replyPreview: ChannelMessageView['replyPreview'] = null
      if (row.reply_to_id) {
        const target = effectiveLookup.get(row.reply_to_id)
        if (target && !target.ephemeral_to) {
          const targetMeta = safeJsonParse<ChannelMessageMeta>(target.meta_json, {})
          const targetName =
            target.sender_type === 'agent'
              ? getAgent(target.sender_id).name
              : target.sender_type === 'account'
                ? getLabel(target.sender_id)
                : target.sender_type === 'webhook'
                  ? getWebhook(target.sender_id, targetMeta.webhookName)
                  : '系统'
          const targetDeleted = Number(target.deleted_at ?? 0) > 0
          replyPreview = {
            id: target.id,
            senderType: target.sender_type as ChannelMessageView['senderType'],
            senderId: target.sender_id,
            senderName: targetName,
            text: targetDeleted ? '此消息已撤回' : target.text.slice(0, 120),
          }
        }
      }

      let viaAgentId: string | undefined
      let viaAgentName: string | undefined
      let viaAgentMascot: SessionMascot | undefined
      if (meta.viaAgentId) {
        viaAgentId = String(meta.viaAgentId).trim() || undefined
        if (viaAgentId) {
          const viaMeta = getAgent(viaAgentId)
          viaAgentName = (viaMeta.name && viaMeta.name !== viaAgentId ? viaMeta.name : '') || meta.viaAgentName || viaMeta.name
          viaAgentMascot = viaMeta.mascot
        }
      }

      const attachments = safeJsonParse<ChannelAttachment[]>(row.attachments_json, [])
      const editedAt = Number(row.edited_at ?? 0)
      const deletedAt = Number(row.deleted_at ?? 0)
      const pinnedAt = Number(row.pinned_at ?? 0)
      const pinnedBy = String(row.pinned_by ?? '').trim()
      const threadRootId = String(row.thread_root_id ?? '').trim()

      let threadSummary: ChannelThreadSummary | undefined
      if (!threadRootId && !row.ephemeral_to) {
        const tRows = threadRepliesByRoot.get(row.id)
        if (tRows && tRows.length > 0) {
          const seen = new Set<string>()
          const participantNames: string[] = []
          let lastReplyAt = 0
          let participated = row.sender_type === 'account' && row.sender_id === viewerAccountId && deletedAt === 0
          for (const tr of tRows) {
            if (Number(tr.created_at) > lastReplyAt) lastReplyAt = Number(tr.created_at)
            if (!participated && tr.sender_type === 'account' && tr.sender_id === viewerAccountId) {
              participated = true
            }
            const key = `${tr.sender_type}:${tr.sender_id}`
            if (seen.has(key)) continue
            seen.add(key)
            if (participantNames.length < 6) {
              const name =
                tr.sender_type === 'agent'
                  ? getAgent(tr.sender_id).name
                  : tr.sender_type === 'account'
                    ? getLabel(tr.sender_id)
                    : tr.sender_type === 'webhook'
                      ? getWebhook(tr.sender_id)
                      : '系统'
              participantNames.push(name)
            }
          }
          const explicitState = followStateByRoot.get(row.id)
          const following = explicitState ? explicitState === 'follow' : participated
          threadSummary = {
            replyCount: tRows.length,
            lastReplyAt,
            participantNames,
            ...(viewerAccountId ? { following } : {}),
          }
        }
      }

      let reactions: ChannelReactionSummary[] = []
      if (deletedAt === 0 && !row.ephemeral_to) {
        const rRows = reactionsByMsg.get(row.id)
        if (rRows && rRows.length > 0) {
          reactions = groupReactionRows(rRows, viewerAccountId, getLabel)
        }
      }

      return {
        id: row.id,
        channelId: row.channel_id,
        seq: Number(row.seq),
        senderType: row.sender_type as ChannelMessageView['senderType'],
        senderId: row.sender_id,
        senderName,
        ...(senderAvatar ? { senderAvatar } : {}),
        ...(senderMascot ? { senderMascot } : {}),
        ...(viaAgentId ? { viaAgentId, ...(viaAgentName ? { viaAgentName } : {}), ...(viaAgentMascot ? { viaAgentMascot } : {}) } : {}),
        replyToId: row.reply_to_id,
        replyPreview,
        ...(threadRootId ? { threadRootId } : {}),
        ...(threadSummary ? { threadSummary } : {}),
        text: deletedAt > 0 ? '' : row.text,
        mentions: safeJsonParse<ChannelMention[]>(row.mentions_json, []),
        ...(deletedAt === 0 && attachments.length ? { attachments } : {}),
        ...(reactions.length ? { reactions } : {}),
        ...(pinnedAt > 0 ? { pinnedAt, ...(pinnedBy ? { pinnedBy, pinnedByName: getLabel(pinnedBy) } : {}) } : {}),
        ...(savedMsgIds.has(row.id) ? { savedByMe: true } : {}),
        traceId: row.trace_id,
        ephemeralTo: row.ephemeral_to,
        ...(Object.keys(meta).length ? { meta } : {}),
        ...(editedAt > 0 ? { editedAt } : {}),
        ...(deletedAt > 0 ? { deletedAt } : {}),
        createdAt: Number(row.created_at),
      }
    })
  }

  async hydrateMessageAsync(
    row: MessageRow,
    lookup?: Map<string, MessageRow>,
    workspaceId?: string,
    viewerAccountId = this.access.currentActorIds().accountId,
  ): Promise<ChannelMessageView> {
    const [view] = await this.hydrateMessagesBatchAsync([row], lookup, workspaceId, viewerAccountId)
    return view!
  }

  async listMessagesPageForRowAsync(
    ch: ChannelRow,
    viewerAccountId: string,
    limit = 100,
    beforeSeq?: number,
    sharedProfiles?: Map<string, ChannelProfile>,
  ): Promise<{ messages: ChannelMessageView[]; hasMore: boolean }> {
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 100))
    const fetchLimit = safeLimit + 1
    const driver = this.wsDriver(ch.workspace_id)
    await this.dbHandle.ensureReady(driver)
    const p = createSqlParams(driver.dialect)
    const rowsDesc =
      typeof beforeSeq === 'number' && Number.isFinite(beforeSeq) && beforeSeq > 0
        ? await queryNativeOrFallback<MessageRow>(
            driver,
            `SELECT * FROM channel_messages
             WHERE channel_id = ${p.add(ch.id)} AND thread_root_id = '' AND seq < ${p.add(Math.floor(beforeSeq))}
               AND (ephemeral_to = '' OR ephemeral_to = ${p.add(viewerAccountId)})
             ORDER BY seq DESC
             LIMIT ${p.add(fetchLimit)}`,
            p.params,
          )
        : await queryNativeOrFallback<MessageRow>(
            driver,
            `SELECT * FROM channel_messages
             WHERE channel_id = ${p.add(ch.id)} AND thread_root_id = ''
               AND (ephemeral_to = '' OR ephemeral_to = ${p.add(viewerAccountId)})
             ORDER BY seq DESC
             LIMIT ${p.add(fetchLimit)}`,
            p.params,
          )
    const hasMore = rowsDesc.length > safeLimit
    const pageRows = (hasMore ? rowsDesc.slice(0, safeLimit) : rowsDesc).reverse()
    const lookup = new Map(pageRows.map((r) => [r.id, r]))
    return {
      messages: await this.hydrateMessagesBatchAsync(pageRows, lookup, ch.workspace_id, viewerAccountId, sharedProfiles),
      hasMore,
    }
  }

  async listMessagesPageAsync(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    limit = 100,
    beforeSeq?: number,
  ): Promise<{ messages: ChannelMessageView[]; hasMore: boolean }> {
    const ch = await this.requireChannelRowAsync(channelId, viewerAccountId)
    return this.listMessagesPageForRowAsync(ch, viewerAccountId, limit, beforeSeq)
  }

  async listMessagesAroundAsync(
    channelId: string,
    aroundMsgId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    limit = 60,
  ): Promise<{ messages: ChannelMessageView[]; hasMore: boolean }> {
    const ch = await this.requireChannelRowAsync(channelId, viewerAccountId)
    const driver = this.wsDriver(ch.workspace_id)
    const pT = createSqlParams(driver.dialect)
    const target = await queryOneNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM channel_messages WHERE id = ${pT.add(aroundMsgId)} AND channel_id = ${pT.add(channelId)}`,
      pT.params,
    )
    if (!target || (target.ephemeral_to && target.ephemeral_to !== viewerAccountId)) {
      return this.listMessagesPageForRowAsync(ch, viewerAccountId, limit)
    }
    let anchorSeq = Number(target.seq)
    if (String(target.thread_root_id ?? '').trim()) {
      const pR = createSqlParams(driver.dialect)
      const root = await queryOneNativeOrFallback<{ seq?: number }>(
        driver,
        `SELECT seq FROM channel_messages WHERE id = ${pR.add(target.thread_root_id)} AND channel_id = ${pR.add(channelId)}`,
        pR.params,
      )
      if (root?.seq) anchorSeq = Number(root.seq)
    }
    const half = Math.max(10, Math.floor(Math.min(120, Math.max(20, limit)) / 2))
    const pBefore = createSqlParams(driver.dialect)
    const beforeDesc = await queryNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM channel_messages
       WHERE channel_id = ${pBefore.add(channelId)} AND thread_root_id = '' AND seq <= ${pBefore.add(anchorSeq)}
         AND (ephemeral_to = '' OR ephemeral_to = ${pBefore.add(viewerAccountId)})
       ORDER BY seq DESC
       LIMIT ${pBefore.add(half + 1)}`,
      pBefore.params,
    )
    const hasMore = beforeDesc.length > half
    const beforeRows = (hasMore ? beforeDesc.slice(0, half) : beforeDesc).reverse()
    const pAfter = createSqlParams(driver.dialect)
    const afterRows = await queryNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM channel_messages
       WHERE channel_id = ${pAfter.add(channelId)} AND thread_root_id = '' AND seq > ${pAfter.add(anchorSeq)}
         AND (ephemeral_to = '' OR ephemeral_to = ${pAfter.add(viewerAccountId)})
       ORDER BY seq ASC
       LIMIT ${pAfter.add(half)}`,
      pAfter.params,
    )
    const combined = [...beforeRows, ...afterRows]
    const lookup = new Map(combined.map((r) => [r.id, r]))
    return {
      messages: await this.hydrateMessagesBatchAsync(combined, lookup, ch.workspace_id, viewerAccountId),
      hasMore,
    }
  }

  async listMessagesAsync(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    limit = 100,
    beforeSeq?: number,
  ): Promise<ChannelMessageView[]> {
    return (await this.listMessagesPageAsync(channelId, viewerAccountId, limit, beforeSeq)).messages
  }

  async getThreadAsync(channelId: string, rootMsgId: string): Promise<ChannelThreadPayload> {
    const { accountId } = this.access.currentActorIds()
    const ch = await this.requireChannelRowAsync(channelId, accountId)
    const driver = this.wsDriver(ch.workspace_id)
    const p1 = createSqlParams(driver.dialect)
    const root = await queryOneNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM channel_messages WHERE id = ${p1.add(rootMsgId)} AND channel_id = ${p1.add(channelId)}`,
      p1.params,
    )
    if (!root || (root.ephemeral_to && root.ephemeral_to !== accountId)) {
      throw new Error('未找到对应的话题根消息')
    }
    const p2 = createSqlParams(driver.dialect)
    const replies = await queryNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM channel_messages
       WHERE channel_id = ${p2.add(channelId)} AND thread_root_id = ${p2.add(rootMsgId)}
         AND (ephemeral_to = '' OR ephemeral_to = ${p2.add(accountId)})
       ORDER BY seq ASC
       LIMIT 300`,
      p2.params,
    )
    const all = [root, ...replies]
    const lookup = new Map(all.map((r) => [r.id, r]))
    const hydrated = await this.hydrateMessagesBatchAsync(all, lookup, ch.workspace_id, accountId)
    const following = await this.isFollowingThreadAsync(channelId, rootMsgId, accountId, ch.workspace_id)
    return {
      channelId,
      root: hydrated[0]!,
      replies: hydrated.slice(1),
      following,
    }
  }

  async setThreadFollowAsync(
    channelId: string,
    rootMsgId: string,
    follow: boolean,
  ): Promise<{ ok: true; channelId: string; rootMessageId: string; following: boolean }> {
    const { accountId } = this.access.currentActorIds()
    const ch = await this.requireChannelRowAsync(channelId, accountId)
    const driver = this.wsDriver(ch.workspace_id)
    const p = createSqlParams(driver.dialect)
    const root = await queryOneNativeOrFallback<{ id?: string; ephemeral_to?: string }>(
      driver,
      `SELECT id, ephemeral_to FROM channel_messages WHERE id = ${p.add(rootMsgId)} AND channel_id = ${p.add(channelId)}`,
      p.params,
    )
    if (!root || root.ephemeral_to) throw new Error('未找到对应的话题根消息')
    await this.setThreadFollowStateAsync(driver, channelId, rootMsgId, accountId, follow ? 'follow' : 'mute')
    const summary = await this.toSummaryAsync(ch, accountId)
    this.access.broadcastToAccounts([accountId], ch.workspace_id, 'channel/updated', { channel: summary })
    return { ok: true, channelId, rootMessageId: rootMsgId, following: follow }
  }

  async insertMessageAsync(input: InsertMessageInput, workspaceId?: string): Promise<ChannelMessageView> {
    const driver = this.wsDriver(workspaceId)
    const id = allocateRecordId()
    const now = Date.now()
    const threadRootId = String(input.threadRootId ?? '').trim()
    const mentions = input.mentions ?? []
    const mentionsJson = JSON.stringify(mentions)
    const attachmentsJson = JSON.stringify(input.attachments ?? [])
    const metaJson = JSON.stringify(input.meta ?? {})

    const { row, ch, unhiddenAccountIds } = await driver.transaction(async (tx) => {
      const pMax = createSqlParams(tx.dialect)
      const maxRow = await queryOneNativeOrFallback<{ max_seq?: number }>(
        tx,
        `SELECT COALESCE(MAX(seq), 0) AS max_seq FROM channel_messages WHERE channel_id = ${pMax.add(input.channelId)}`,
        pMax.params,
      )
      const seq = Number(maxRow?.max_seq ?? 0) + 1
      const pIns = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `INSERT INTO channel_messages
          (id, channel_id, seq, sender_type, sender_id, reply_to_id, thread_root_id, text, mentions_json, attachments_json, trace_id, ephemeral_to, meta_json, created_at)
         VALUES (${pIns.add(id)}, ${pIns.add(input.channelId)}, ${pIns.add(seq)}, ${pIns.add(input.senderType)}, ${pIns.add(input.senderId)}, ${pIns.add(input.replyToId ?? '')}, ${pIns.add(threadRootId)}, ${pIns.add(input.text)}, ${pIns.add(mentionsJson)}, ${pIns.add(attachmentsJson)}, ${pIns.add(input.traceId ?? '')}, ${pIns.add(input.ephemeralTo ?? '')}, ${pIns.add(metaJson)}, ${pIns.add(now)})`,
        pIns.params,
      )

      let unhidden: string[] = []
      if (!input.ephemeralTo) {
        const pUpCh = createSqlParams(tx.dialect)
        await executeNativeOrFallback(
          tx,
          `UPDATE channels SET updated_at = ${pUpCh.add(now)} WHERE id = ${pUpCh.add(input.channelId)}`,
          pUpCh.params,
        )
        const pHid = createSqlParams(tx.dialect)
        const hiddenRows = await queryNativeOrFallback<{ member_id: string }>(
          tx,
          `SELECT member_id FROM channel_members
           WHERE channel_id = ${pHid.add(input.channelId)} AND member_type = 'account' AND hidden_at > 0`,
          pHid.params,
        )
        if (hiddenRows.length > 0) {
          unhidden = hiddenRows.map((r) => r.member_id)
          const pUnh = createSqlParams(tx.dialect)
          await executeNativeOrFallback(
            tx,
            `UPDATE channel_members SET hidden_at = 0
             WHERE channel_id = ${pUnh.add(input.channelId)} AND member_type = 'account' AND hidden_at > 0`,
            pUnh.params,
          )
        }
        if (input.senderType === 'account' && input.senderId && !threadRootId) {
          const pRead = createSqlParams(tx.dialect)
          const seqPh = pRead.add(seq)
          await executeNativeOrFallback(
            tx,
            `UPDATE channel_members
             SET last_read_seq = ${greatestSql(tx.dialect, 'last_read_seq', seqPh)}
             WHERE channel_id = ${pRead.add(input.channelId)} AND member_type = 'account' AND member_id = ${pRead.add(input.senderId)}`,
            pRead.params,
          )
        }
        if (threadRootId) {
          if (input.senderType === 'account' && input.senderId) {
            await this.setThreadFollowStateAsync(tx, input.channelId, threadRootId, input.senderId, 'follow')
          }
          const pRoot = createSqlParams(tx.dialect)
          const rootAuthor = await queryOneNativeOrFallback<{ sender_type?: string; sender_id?: string }>(
            tx,
            `SELECT sender_type, sender_id FROM channel_messages WHERE id = ${pRoot.add(threadRootId)} AND channel_id = ${pRoot.add(input.channelId)}`,
            pRoot.params,
          )
          if (rootAuthor?.sender_type === 'account' && rootAuthor.sender_id) {
            await this.setThreadFollowStateAsync(tx, input.channelId, threadRootId, rootAuthor.sender_id, 'follow', {
              onlyIfUnset: true,
            })
          }
          for (const m of mentions) {
            if (m.kind === 'account' && m.id) {
              await this.setThreadFollowStateAsync(tx, input.channelId, threadRootId, m.id, 'follow')
            }
          }
        }
      }

      const pSelMsg = createSqlParams(tx.dialect)
      const insertedRow = (await queryOneNativeOrFallback<MessageRow>(
        tx,
        `SELECT * FROM channel_messages WHERE id = ${pSelMsg.add(id)}`,
        pSelMsg.params,
      ))!
      const pSelCh = createSqlParams(tx.dialect)
      const channelRow = await queryOneNativeOrFallback<ChannelRow>(
        tx,
        `SELECT * FROM channels WHERE id = ${pSelCh.add(input.channelId)}`,
        pSelCh.params,
      )
      return { row: insertedRow, ch: channelRow ?? undefined, unhiddenAccountIds: unhidden }
    })

    if (!input.ephemeralTo && threadRootId && ch && mentions.some((m) => m.kind === 'everyone')) {
      const hids = await this.channelHumanAccountIdsAsync(ch.id, ch.workspace_id, ch.access_mode === 'workspace')
      const validHids = hids.filter(Boolean)
      if (validHids.length > 0) {
        await executeBatchInsert(driver, {
          table: 'channel_thread_follows',
          columns: ['channel_id', 'root_message_id', 'account_id', 'state', 'updated_at'],
          rows: validHids.map((hid) => [input.channelId, threadRootId, hid, 'follow', now]),
          onConflict: 'nothing',
        })
      }
    }

    const view = await this.hydrateMessageAsync(row, undefined, ch?.workspace_id ?? workspaceId)
    if (ch) {
      if (input.ephemeralTo) {
        this.access.broadcastToAccounts([input.ephemeralTo], ch.workspace_id, 'channel/message', { message: view })
      } else {
        await this.broadcastToChannelAsync(input.channelId, ch.workspace_id, 'channel/message', { message: view })
        if (threadRootId) {
          const pR = createSqlParams(driver.dialect)
          const rootRow = await queryOneNativeOrFallback<MessageRow>(
            driver,
            `SELECT * FROM channel_messages WHERE id = ${pR.add(threadRootId)} AND channel_id = ${pR.add(input.channelId)}`,
            pR.params,
          )
          if (rootRow) {
            const rootView = await this.hydrateMessageAsync(rootRow, undefined, ch.workspace_id)
            await this.broadcastToChannelAsync(input.channelId, ch.workspace_id, 'channel/message-updated', { message: rootView })
          }
          await this.broadcastChannelSummaryPerViewerAsync(ch)
        } else {
          if (unhiddenAccountIds.length > 0) {
            await this.broadcastChannelSummaryPerViewerAsync(ch, unhiddenAccountIds)
          }
          if (input.senderType === 'account' || input.senderType === 'agent') {
            const actorForNaming = input.senderType === 'account' ? input.senderId : ch.created_by
            this.callbacks.maybeScheduleAutoName(input.channelId, ch, actorForNaming)
          }
        }
      }
    }
    return view
  }

  async editMessageAsync(channelId: string, messageId: string, text: string): Promise<ChannelMessageView> {
    const { accountId } = this.access.currentActorIds()
    const ch = await this.requireChannelRowAsync(channelId, accountId)
    const nextText = String(text ?? '').trim()
    if (!nextText) throw new Error('消息内容不能为空')
    const driver = this.wsDriver(ch.workspace_id)
    const p1 = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM channel_messages WHERE id = ${p1.add(messageId)} AND channel_id = ${p1.add(channelId)}`,
      p1.params,
    )
    if (!row || row.ephemeral_to) throw new Error('未找到对应的消息')
    if (Number(row.deleted_at ?? 0) > 0) throw new Error('已撤回的消息无法编辑')
    if (row.sender_type !== 'account' || (accountId !== 'local' && row.sender_id !== accountId)) {
      throw new Error('permission denied: 仅消息发送者可编辑该消息')
    }
    const now = Date.now()
    const p2 = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE channel_messages SET text = ${p2.add(nextText)}, edited_at = ${p2.add(now)} WHERE id = ${p2.add(messageId)}`,
      p2.params,
    )
    const p3 = createSqlParams(driver.dialect)
    const updatedRow = (await queryOneNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM channel_messages WHERE id = ${p3.add(messageId)}`,
      p3.params,
    ))!
    const view = await this.hydrateMessageAsync(updatedRow, undefined, ch.workspace_id)
    await this.broadcastToChannelAsync(channelId, ch.workspace_id, 'channel/message-updated', { message: view })
    return view
  }

  async updateForumPostAsync(
    channelId: string,
    messageId: string,
    patch: { text?: string; postTitle?: string; postTags?: string[]; postStatus?: ForumPostStatus },
  ): Promise<ChannelMessageView> {
    const { accountId } = this.access.currentActorIds()
    const ch = await this.requireChannelRowAsync(channelId, accountId)
    const driver = this.wsDriver(ch.workspace_id)
    const p1 = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM channel_messages WHERE id = ${p1.add(messageId)} AND channel_id = ${p1.add(channelId)}`,
      p1.params,
    )
    if (!row || row.ephemeral_to) throw new Error('未找到对应的帖子')
    if (Number(row.deleted_at ?? 0) > 0) throw new Error('已撤回的帖子无法编辑')
    if (String(row.thread_root_id ?? '').trim()) throw new Error('仅论坛顶层帖子支持修改标题、标签或状态')
    const isSelf = row.sender_type === 'account' && (accountId === 'local' || row.sender_id === accountId)
    const isManager = await this.canManageChannelAsync(ch, accountId)
    if (!isSelf && !isManager) {
      throw new Error('permission denied: 仅帖子作者或频道管理员可修改帖子信息')
    }
    const nextText = patch.text !== undefined ? String(patch.text).trim() : row.text
    if (patch.text !== undefined) {
      if (!isSelf) throw new Error('permission denied: 仅帖子作者可编辑帖子正文')
      if (!nextText) throw new Error('消息内容不能为空')
    }
    const prevMeta = safeJsonParse<ChannelMessageMeta>(row.meta_json, {})
    const nextMeta: ChannelMessageMeta = { ...prevMeta }
    if (patch.postTitle !== undefined) {
      const cleanTitle = String(patch.postTitle).replace(/\s+/g, ' ').trim().slice(0, 80)
      if (!cleanTitle) throw new Error('帖子标题不能为空')
      nextMeta.postTitle = cleanTitle
    }
    if (patch.postTags !== undefined) nextMeta.postTags = normalizeForumTags(patch.postTags, 5)
    if (patch.postStatus !== undefined) nextMeta.postStatus = normalizeForumPostStatus(patch.postStatus)
    const now = Date.now()
    const nextEditedAt = patch.text !== undefined ? now : Number(row.edited_at ?? 0)
    const p2 = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE channel_messages SET text = ${p2.add(nextText)}, meta_json = ${p2.add(JSON.stringify(nextMeta))}, edited_at = ${p2.add(nextEditedAt)} WHERE id = ${p2.add(messageId)}`,
      p2.params,
    )
    const p3 = createSqlParams(driver.dialect)
    const updatedRow = (await queryOneNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM channel_messages WHERE id = ${p3.add(messageId)}`,
      p3.params,
    ))!
    const view = await this.hydrateMessageAsync(updatedRow, undefined, ch.workspace_id, accountId)
    await this.broadcastToChannelAsync(channelId, ch.workspace_id, 'channel/message-updated', { message: view })
    await this.broadcastChannelSummaryPerViewerAsync(ch)
    return view
  }

  async recallMessageAsync(channelId: string, messageId: string): Promise<ChannelMessageView> {
    const { accountId } = this.access.currentActorIds()
    const ch = await this.requireChannelRowAsync(channelId, accountId)
    const driver = this.wsDriver(ch.workspace_id)
    const p1 = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM channel_messages WHERE id = ${p1.add(messageId)} AND channel_id = ${p1.add(channelId)}`,
      p1.params,
    )
    if (!row || row.ephemeral_to) throw new Error('未找到对应的消息')
    const isSelf = row.sender_type === 'account' && (accountId === 'local' || row.sender_id === accountId)
    if (!isSelf && !(await this.canManageChannelAsync(ch, accountId))) {
      throw new Error('permission denied: 仅发送者或群管理员可撤回该消息')
    }
    const now = Date.now()
    await driver.transaction(async (tx) => {
      const pu = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `UPDATE channel_messages SET text = '', attachments_json = '[]', pinned_at = 0, pinned_by = '', deleted_at = ${pu.add(now)} WHERE id = ${pu.add(messageId)}`,
        pu.params,
      )
      const pd1 = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `DELETE FROM channel_message_reactions WHERE message_id = ${pd1.add(messageId)}`,
        pd1.params,
      )
      const pd2 = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `DELETE FROM channel_saved_messages WHERE message_id = ${pd2.add(messageId)}`,
        pd2.params,
      )
    })
    const p3 = createSqlParams(driver.dialect)
    const updatedRow = (await queryOneNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM channel_messages WHERE id = ${p3.add(messageId)}`,
      p3.params,
    ))!
    const view = await this.hydrateMessageAsync(updatedRow, undefined, ch.workspace_id, accountId)
    await this.broadcastToChannelAsync(channelId, ch.workspace_id, 'channel/message-updated', { message: view })
    const recalledThreadRootId = String(row.thread_root_id ?? '').trim()
    if (recalledThreadRootId) {
      const pR = createSqlParams(driver.dialect)
      const rootRow = await queryOneNativeOrFallback<MessageRow>(
        driver,
        `SELECT * FROM channel_messages WHERE id = ${pR.add(recalledThreadRootId)} AND channel_id = ${pR.add(channelId)}`,
        pR.params,
      )
      if (rootRow) {
        const rootView = await this.hydrateMessageAsync(rootRow, undefined, ch.workspace_id)
        await this.broadcastToChannelAsync(channelId, ch.workspace_id, 'channel/message-updated', { message: rootView })
      }
    }
    await this.broadcastChannelSummaryPerViewerAsync(ch)
    return view
  }

  async toggleReactionAsync(
    channelId: string,
    messageId: string,
    emoji: string,
  ): Promise<{ channelId: string; messageId: string; reactions: ChannelReactionSummary[] }> {
    const { accountId } = this.access.currentActorIds()
    const ch = await this.requireChannelRowAsync(channelId, accountId)
    const cleanEmoji = String(emoji ?? '').trim().slice(0, 16)
    if (!cleanEmoji) throw new Error('表情不能为空')
    const driver = this.wsDriver(ch.workspace_id)
    const p1 = createSqlParams(driver.dialect)
    const msg = await queryOneNativeOrFallback<{ id?: string; ephemeral_to?: string; deleted_at?: number }>(
      driver,
      `SELECT id, ephemeral_to, deleted_at FROM channel_messages WHERE id = ${p1.add(messageId)} AND channel_id = ${p1.add(channelId)}`,
      p1.params,
    )
    if (!msg || msg.ephemeral_to || Number(msg.deleted_at ?? 0) > 0) throw new Error('无法对该消息添加表情回应')
    const p2 = createSqlParams(driver.dialect)
    const existing = await queryOneNativeOrFallback<{ ok?: number }>(
      driver,
      `SELECT 1 AS ok FROM channel_message_reactions WHERE message_id = ${p2.add(messageId)} AND account_id = ${p2.add(accountId)} AND emoji = ${p2.add(cleanEmoji)}`,
      p2.params,
    )
    if (existing) {
      const pd = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `DELETE FROM channel_message_reactions WHERE message_id = ${pd.add(messageId)} AND account_id = ${pd.add(accountId)} AND emoji = ${pd.add(cleanEmoji)}`,
        pd.params,
      )
    } else {
      const pi = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `INSERT INTO channel_message_reactions (channel_id, message_id, account_id, emoji, created_at)
         VALUES (${pi.add(channelId)}, ${pi.add(messageId)}, ${pi.add(accountId)}, ${pi.add(cleanEmoji)}, ${pi.add(Date.now())})
         ON CONFLICT DO NOTHING`,
        pi.params,
      )
    }
    const pr = createSqlParams(driver.dialect)
    const rRows = await queryNativeOrFallback<{ emoji: string; account_id: string }>(
      driver,
      `SELECT emoji, account_id FROM channel_message_reactions WHERE message_id = ${pr.add(messageId)} ORDER BY created_at ASC`,
      pr.params,
    )
    const profiles = await this.resolveAccountProfilesAsync(rRows.map((r) => r.account_id), ch.workspace_id)
    const reactions = groupReactionRows(
      rRows,
      accountId,
      (id) => profiles.get(id)?.name || (id === 'local' ? '本地用户' : id.slice(0, 8)),
    )
    await this.broadcastToChannelAsync(channelId, ch.workspace_id, 'channel/reactions', {
      channelId,
      messageId,
      reactions,
    })
    return { channelId, messageId, reactions }
  }

  async togglePinMessageAsync(channelId: string, messageId: string): Promise<ChannelMessageView> {
    const { accountId } = this.access.currentActorIds()
    const ch = await this.requireChannelRowAsync(channelId, accountId)
    const driver = this.wsDriver(ch.workspace_id)
    const p1 = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM channel_messages WHERE id = ${p1.add(messageId)} AND channel_id = ${p1.add(channelId)}`,
      p1.params,
    )
    if (!row || row.ephemeral_to || Number(row.deleted_at ?? 0) > 0) throw new Error('未找到可置顶的消息')
    const isPinned = Number(row.pinned_at ?? 0) > 0
    if (isPinned) {
      const pu = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `UPDATE channel_messages SET pinned_at = 0, pinned_by = '' WHERE id = ${pu.add(messageId)}`,
        pu.params,
      )
    } else {
      const pu = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `UPDATE channel_messages SET pinned_at = ${pu.add(Date.now())}, pinned_by = ${pu.add(accountId)} WHERE id = ${pu.add(messageId)}`,
        pu.params,
      )
    }
    const p3 = createSqlParams(driver.dialect)
    const updatedRow = (await queryOneNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM channel_messages WHERE id = ${p3.add(messageId)}`,
      p3.params,
    ))!
    const view = await this.hydrateMessageAsync(updatedRow, undefined, ch.workspace_id, accountId)
    await this.broadcastToChannelAsync(channelId, ch.workspace_id, 'channel/message-updated', { message: view })
    return view
  }

  async listPinnedMessagesAsync(channelId: string): Promise<ChannelMessageView[]> {
    const { accountId } = this.access.currentActorIds()
    const ch = await this.requireChannelRowAsync(channelId, accountId)
    const driver = this.wsDriver(ch.workspace_id)
    const p = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM channel_messages
       WHERE channel_id = ${p.add(channelId)} AND ephemeral_to = '' AND deleted_at = 0 AND pinned_at > 0
       ORDER BY pinned_at DESC LIMIT 50`,
      p.params,
    )
    return this.hydrateMessagesBatchAsync(rows, undefined, ch.workspace_id, accountId)
  }

  async toggleSaveMessageAsync(
    channelId: string,
    messageId: string,
  ): Promise<{ ok: true; saved: boolean; messageId: string }> {
    const { accountId } = this.access.currentActorIds()
    const ch = await this.requireChannelRowAsync(channelId, accountId)
    const driver = this.wsDriver(ch.workspace_id)
    const p1 = createSqlParams(driver.dialect)
    const msg = await queryOneNativeOrFallback<{ id?: string; ephemeral_to?: string; deleted_at?: number }>(
      driver,
      `SELECT id, ephemeral_to, deleted_at FROM channel_messages WHERE id = ${p1.add(messageId)} AND channel_id = ${p1.add(channelId)}`,
      p1.params,
    )
    if (!msg || msg.ephemeral_to || Number(msg.deleted_at ?? 0) > 0) throw new Error('未找到可收藏的消息')
    const p2 = createSqlParams(driver.dialect)
    const existing = await queryOneNativeOrFallback<{ ok?: number }>(
      driver,
      `SELECT 1 AS ok FROM channel_saved_messages WHERE account_id = ${p2.add(accountId)} AND message_id = ${p2.add(messageId)}`,
      p2.params,
    )
    if (existing) {
      const pd = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `DELETE FROM channel_saved_messages WHERE account_id = ${pd.add(accountId)} AND message_id = ${pd.add(messageId)}`,
        pd.params,
      )
      return { ok: true, saved: false, messageId }
    }
    const pi = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO channel_saved_messages (account_id, channel_id, message_id, created_at)
       VALUES (${pi.add(accountId)}, ${pi.add(channelId)}, ${pi.add(messageId)}, ${pi.add(Date.now())})
       ON CONFLICT DO NOTHING`,
      pi.params,
    )
    return { ok: true, saved: true, messageId }
  }

  private async resolveChannelDisplayNamesAsync(
    channels: Iterable<ChannelRow>,
    viewerAccountId: string,
    workspaceId?: string,
  ): Promise<Map<string, string>> {
    const names = new Map<string, string>()
    const dmChannels: ChannelRow[] = []
    for (const ch of channels) {
      if (normalizeChannelKind(ch.kind) === 'dm') dmChannels.push(ch)
      else names.set(ch.id, ch.name)
    }
    if (dmChannels.length > 0) {
      const driver = this.wsDriver(workspaceId ?? dmChannels[0]!.workspace_id)
      const dmIds = dmChannels.map((c) => c.id)
      const p = createSqlParams(driver.dialect)
      const memberRows = await queryNativeOrFallback<{ channel_id: string; member_id: string }>(
        driver,
        `SELECT channel_id, member_id FROM channel_members
         WHERE channel_id ${p.inList(dmIds, 'text')} AND member_type = 'account'
         ORDER BY added_at ASC, member_type ASC, member_id ASC`,
        p.params,
      )
      const membersByCh = new Map<string, string[]>()
      for (const mr of memberRows) {
        let list = membersByCh.get(mr.channel_id)
        if (!list) {
          list = []
          membersByCh.set(mr.channel_id, list)
        }
        list.push(mr.member_id)
      }
      const peerIds: string[] = []
      for (const ch of dmChannels) {
        const dmHumans = membersByCh.get(ch.id) ?? []
        const peerId = dmHumans.find((id) => id !== viewerAccountId) ?? dmHumans[0]
        if (peerId) peerIds.push(peerId)
      }
      const profiles = await this.resolveAccountProfilesAsync(peerIds, workspaceId ?? dmChannels[0]!.workspace_id)
      for (const ch of dmChannels) {
        const dmHumans = membersByCh.get(ch.id) ?? []
        const peerId = dmHumans.find((id) => id !== viewerAccountId) ?? dmHumans[0]
        names.set(ch.id, peerId ? profiles.get(peerId)?.name || peerId.slice(0, 8) : ch.name)
      }
    }
    return names
  }

  async listSavedMessagesAsync(): Promise<ChannelSavedMessageView[]> {
    const { accountId, workspaceId } = await this.access.currentActorIdsAsync()
    const driver = this.wsDriver(workspaceId)
    const p1 = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<MessageRow & { saved_at: number }>(
      driver,
      `SELECT s.channel_id, s.created_at AS saved_at, m.*
       FROM channel_saved_messages s
       JOIN channel_messages m ON m.id = s.message_id
       JOIN channels c ON c.id = s.channel_id
       WHERE s.account_id = ${p1.add(accountId)} AND c.workspace_id = ${p1.add(workspaceId)} AND m.deleted_at = 0 AND m.ephemeral_to = ''
       ORDER BY s.created_at DESC
       LIMIT 100`,
      p1.params,
    )
    if (rows.length === 0) return []
    const uniqueChannelIds = [...new Set(rows.map((r) => r.channel_id))]
    const p2 = createSqlParams(driver.dialect)
    const channelRows = await queryNativeOrFallback<ChannelRow>(
      driver,
      `SELECT * FROM channels WHERE id ${p2.inList(uniqueChannelIds, 'text')}`,
      p2.params,
    )
    const readableChannels = new Map<string, ChannelRow>()
    for (const ch of channelRows) {
      if (await this.canReadChannelAsync(ch, accountId)) readableChannels.set(ch.id, ch)
    }
    if (readableChannels.size === 0) return []
    const visibleRows = rows.filter((r) => readableChannels.has(r.channel_id))
    if (visibleRows.length === 0) return []
    const effectiveWorkspaceId = workspaceId || [...readableChannels.values()][0]?.workspace_id || undefined
    const channelNames = await this.resolveChannelDisplayNamesAsync(readableChannels.values(), accountId, effectiveWorkspaceId)
    const hydrated = await this.hydrateMessagesBatchAsync(visibleRows, undefined, effectiveWorkspaceId, accountId)
    return visibleRows.map((r, idx) => ({
      channelId: r.channel_id,
      channelName: channelNames.get(r.channel_id) ?? '',
      savedAt: Number(r.saved_at),
      message: hydrated[idx]!,
    }))
  }

  async searchMessagesAsync(opts: {
    q: string
    channelId?: string
    senderId?: string
    limit?: number
  }): Promise<ChannelSearchHit[]> {
    const { accountId, workspaceId } = await this.access.currentActorIdsAsync()
    const q = String(opts.q ?? '').trim().slice(0, 200)
    if (!q) return []
    const safeLimit = Math.min(50, Math.max(1, Number(opts.limit ?? 20)))
    const driver = this.wsDriver(workspaceId)
    let readableChannels: ChannelRow[]
    if (opts.channelId) {
      readableChannels = [await this.requireChannelRowAsync(opts.channelId, accountId, workspaceId)]
    } else {
      const pCh = createSqlParams(driver.dialect)
      const all = await queryNativeOrFallback<ChannelRow>(
        driver,
        `SELECT * FROM channels WHERE workspace_id = ${pCh.add(workspaceId)}`,
        pCh.params,
      )
      readableChannels = []
      for (const c of all) {
        if (await this.canReadChannelAsync(c, accountId)) readableChannels.push(c)
      }
    }
    if (readableChannels.length === 0) return []
    const rowById = new Map<string, ChannelRow>(readableChannels.map((c) => [c.id, c]))
    const channelIds = readableChannels.map((c) => c.id)
    const trimmedSenderId = opts.senderId?.trim() || ''

    let rows: MessageRow[] | null = null
    if (driver.dialect === 'sqlite') {
      await this.dbHandle.ensureReady(driver)
      const ftsQuery = buildChannelFtsMatchQuery(q)
      if (ftsQuery && (await hasChannelMessagesFtsAsync(driver))) {
        try {
          const pf = createSqlParams('sqlite')
          const ftsIn = pf.inList(channelIds, 'text')
          const matchPh = pf.add(ftsQuery)
          const ftsSenderClause = trimmedSenderId ? ` AND m.sender_id = ${pf.add(trimmedSenderId)}` : ''
          const ftsLim = pf.add(safeLimit)
          rows = await queryNativeOrFallback<MessageRow>(
            driver,
            `SELECT m.* FROM channel_messages_fts f
             JOIN channel_messages m ON m.rowid = f.rowid
             WHERE m.channel_id ${ftsIn}
               AND m.ephemeral_to = ''
               AND m.deleted_at = 0
               AND channel_messages_fts MATCH ${matchPh}
               ${ftsSenderClause}
             ORDER BY m.created_at DESC, m.seq DESC
             LIMIT ${ftsLim}`,
            pf.params,
          )
        } catch {
          invalidateChannelMessagesFtsCache(driver)
          rows = null
        }
      }
    }

    if (!rows) {
      const pattern = `%${q.toLowerCase().replace(/[%_\\]/g, '\\$&')}%`
      const p = createSqlParams(driver.dialect)
      const inClause = p.inList(channelIds, 'text')
      const pat1 = p.add(pattern)
      const pat2 = p.add(pattern)
      const senderClause = trimmedSenderId ? ` AND m.sender_id = ${p.add(trimmedSenderId)}` : ''
      const limPh = p.add(safeLimit)

      rows = await queryNativeOrFallback<MessageRow>(
        driver,
        `SELECT m.* FROM channel_messages m
         WHERE m.channel_id ${inClause}
           AND m.ephemeral_to = ''
           AND m.deleted_at = 0
           AND (
             lower(m.text) LIKE ${pat1} ESCAPE '\\'
             OR (m.attachments_json != '' AND m.attachments_json != '[]' AND lower(m.attachments_json) LIKE ${pat2} ESCAPE '\\')
           )
           ${senderClause}
         ORDER BY m.created_at DESC, m.seq DESC
         LIMIT ${limPh}`,
        p.params,
      )
    }
    if (rows.length === 0) return []
    const visibleRows = rows.filter((r) => rowById.has(r.channel_id))
    if (visibleRows.length === 0) return []
    const matchedChannels = [...new Set(visibleRows.map((r) => r.channel_id))]
      .map((id) => rowById.get(id))
      .filter((ch): ch is ChannelRow => Boolean(ch))
    const effectiveWorkspaceId = workspaceId || matchedChannels[0]?.workspace_id || undefined
    const channelNames = await this.resolveChannelDisplayNamesAsync(matchedChannels, accountId, effectiveWorkspaceId)
    const hydrated = await this.hydrateMessagesBatchAsync(visibleRows, undefined, effectiveWorkspaceId, accountId)
    return visibleRows.map((r, idx) => {
      const ch = rowById.get(r.channel_id)
      const view = hydrated[idx]!
      return {
        id: view.id,
        channelId: view.channelId,
        channelName: channelNames.get(r.channel_id) ?? ch?.name ?? '',
        channelKind: normalizeChannelKind(ch?.kind),
        seq: view.seq,
        senderType: view.senderType,
        senderId: view.senderId,
        senderName: view.senderName,
        ...(view.senderAvatar ? { senderAvatar: view.senderAvatar } : {}),
        ...(view.senderMascot ? { senderMascot: view.senderMascot } : {}),
        ...(view.threadRootId ? { threadRootId: view.threadRootId } : {}),
        text: view.text,
        ...(view.attachments?.length ? { attachments: view.attachments } : {}),
        createdAt: view.createdAt,
      }
    })
  }

  async notifyMentionedHumansAsync(
    channel: ChannelRow,
    message: ChannelMessageView,
    mentions: ChannelMention[],
    channelHumans: Array<{ id: string; name: string }>,
  ): Promise<void> {
    if (mentions.length === 0) return
    const notices = getNoticesPort(this.access.ctx) as
      | (ReturnType<typeof getNoticesPort> & { pushAsync?: (input: Record<string, unknown>) => Promise<unknown> })
      | undefined
    if (!notices?.push && !notices?.pushAsync) return
    const targetIds = new Set<string>()
    for (const m of mentions) {
      if (m.kind === 'account' && m.id && m.id !== message.senderId) {
        targetIds.add(m.id)
      } else if (m.kind === 'everyone') {
        const allHumans =
          channel.access_mode === 'workspace'
            ? await this.channelHumanAccountIdsAsync(channel.id, channel.workspace_id, true)
            : channelHumans.map((h) => h.id)
        for (const hid of allHumans) {
          if (hid && hid !== message.senderId) targetIds.add(hid)
        }
      }
    }
    if (targetIds.size === 0) return
    const preview = message.text.replace(/\s+/g, ' ').trim().slice(0, 140) || '在群聊中提及了你'
    const href = message.threadRootId
      ? `/channels/${encodeURIComponent(channel.id)}?thread=${encodeURIComponent(message.threadRootId)}&msg=${encodeURIComponent(message.id)}`
      : `/channels/${encodeURIComponent(channel.id)}?msg=${encodeURIComponent(message.id)}`
    for (const targetAccountId of targetIds) {
      if (!targetAccountId || targetAccountId === 'local') continue
      const payload = {
        kind: 'channel' as const,
        sourceKey: `channel-mention:${channel.id}`,
        title: `${message.senderName} 在 #${channel.name} @了你`,
        body: preview,
        href,
        accountId: targetAccountId,
        workspaceId: channel.workspace_id,
      }
      try {
        if (typeof notices.pushAsync === 'function') await notices.pushAsync(payload)
        else await notices.push?.(payload)
      } catch {
        /* ignore */
      }
    }
  }

  // --- Channel Lifecycle ---

  async ensureWorkspaceDefaultChannelAsync(workspaceId: string, accountId: string): Promise<void> {
    if (!workspaceId) return
    const driver = this.wsDriver(workspaceId)
    await this.dbHandle.ensureReady(driver)
    let byWs = this.defaultChannelSynced.get(driver)
    if (!byWs) {
      byWs = new Map()
      this.defaultChannelSynced.set(driver, byWs)
    }
    const prev = byWs.get(workspaceId)
    let wsMemberCount: number | null = null
    let wsMembers: Array<{ account_id: string; role: string }> | null = null
    try {
      const ctrl = this.controlDriver()
      const pw = createSqlParams(ctrl.dialect)
      const allWs = await queryNativeOrFallback<{ account_id: string; role: string }>(
        ctrl,
        `SELECT account_id, role FROM workspace_members WHERE workspace_id = ${pw.add(workspaceId)}`,
        pw.params,
      )
      wsMembers = []
      for (const m of allWs) {
        if (m.account_id && (await this.isInternalWorkspaceMemberAsync(m.account_id, workspaceId))) {
          wsMembers.push(m)
        }
      }
      wsMemberCount = wsMembers.length
    } catch {
      wsMemberCount = null
    }
    if (!wsMembers || wsMembers.length === 0) {
      const acc = this.asyncAccountStore() as
        | { listMembers?: (wsId: string) => Array<{ accountId: string; role: string }> }
        | null
      if (typeof acc?.listMembers === 'function') {
        try {
          const fromStore = acc.listMembers(workspaceId)
          if (Array.isArray(fromStore) && fromStore.length > 0) {
            wsMembers = []
            for (const m of fromStore) {
              if (m.accountId && (await this.isInternalWorkspaceMemberAsync(m.accountId, workspaceId))) {
                wsMembers.push({ account_id: m.accountId, role: m.role })
              }
            }
            wsMemberCount = wsMembers.length
          }
        } catch {
          /* ignore */
        }
      }
    }
    if (
      prev &&
      prev.wsMemberCount === wsMemberCount &&
      (!accountId || prev.syncedAccountIds.has(accountId))
    ) {
      return
    }

    const defaultId = workspaceDefaultChannelId(workspaceId)
    const now = Date.now()
    const syncedAccountIds = new Set(prev?.syncedAccountIds ?? [])
    const desiredMembers: Array<[string, string, string, string, string, number]> = []
    if (wsMembers && wsMembers.length > 0) {
      for (const wm of wsMembers) {
        const chRole = wm.role === 'owner' ? 'owner' : wm.role === 'admin' ? 'admin' : 'member'
        desiredMembers.push([defaultId, 'account', wm.account_id, chRole, 'system', now])
        syncedAccountIds.add(wm.account_id)
      }
    } else if (accountId) {
      desiredMembers.push([defaultId, 'account', accountId, 'owner', 'system', now])
      syncedAccountIds.add(accountId)
    }
    const pPre = createSqlParams(driver.dialect)
    const channelExists = Boolean(
      await queryOneNativeOrFallback<{ ok?: number }>(
        driver,
        `SELECT 1 AS ok FROM channels WHERE id = ${pPre.add(defaultId)} LIMIT 1`,
        pPre.params,
      ),
    )
    const presentAccountIds = new Set<string>()
    if (channelExists) {
      const pMem = createSqlParams(driver.dialect)
      const presentRows = await queryNativeOrFallback<{ member_id: string }>(
        driver,
        `SELECT member_id FROM channel_members WHERE channel_id = ${pMem.add(defaultId)} AND member_type = 'account'`,
        pMem.params,
      )
      for (const r of presentRows) presentAccountIds.add(r.member_id)
    }
    const missingMembers = desiredMembers.filter((row) => !presentAccountIds.has(row[2]))
    if (!channelExists || missingMembers.length > 0) {
      await driver.transaction(async (tx) => {
        const pChk = createSqlParams(tx.dialect)
        const existing = await queryOneNativeOrFallback<{ id?: string }>(
          tx,
          `SELECT id FROM channels WHERE id = ${pChk.add(defaultId)} LIMIT 1`,
          pChk.params,
        )
        if (!existing) {
          const pIns = createSqlParams(tx.dialect)
          await executeNativeOrFallback(
            tx,
            `INSERT INTO channels (id, workspace_id, kind, dm_key, name, topic, access_mode, config_json, created_by, created_at, updated_at)
             VALUES (${pIns.add(defaultId)}, ${pIns.add(workspaceId)}, 'channel', '', '空间群', '', 'workspace', ${pIns.add(JSON.stringify({ workspaceDefault: true }))}, ${pIns.add(accountId || 'system')}, ${pIns.add(now)}, 0)
             ON CONFLICT DO NOTHING`,
            pIns.params,
          )
        }
        const toInsert = channelExists ? missingMembers : desiredMembers
        if (toInsert.length > 0) {
          await executeBatchInsert(tx, {
            table: 'channel_members',
            columns: ['channel_id', 'member_type', 'member_id', 'role', 'added_by', 'added_at'],
            rows: toInsert,
            onConflict: 'nothing',
          })
        }
      })
    }
    byWs.set(workspaceId, { wsMemberCount, syncedAccountIds })
  }

  async listChannelsAsync(): Promise<ChannelSummary[]> {
    const { accountId, workspaceId } = await this.access.currentActorIdsAsync()
    if (workspaceId) {
      const pruned = await this.pruneRemovedWorkspaceMembersAsync({ workspaceId })
      if (pruned.length > 0) {
        this.defaultChannelSynced.get(this.wsDriver(workspaceId))?.delete(workspaceId)
      }
    }
    await this.ensureWorkspaceDefaultChannelAsync(workspaceId, accountId)
    const driver = this.wsDriver(workspaceId)
    const p = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<ChannelRow>(
      driver,
      `SELECT * FROM channels WHERE workspace_id = ${p.add(workspaceId)} ORDER BY updated_at DESC, created_at DESC`,
      p.params,
    )
    if (rows.length === 0) return []

    const channelIds = rows.map((r) => r.id)
    const allMembers: MemberRow[] = []
    for (const chunk of chunkArray(channelIds, driver.dialect === 'postgres' ? 2000 : 400)) {
      const pm = createSqlParams(driver.dialect)
      const chunkRows = await queryNativeOrFallback<MemberRow>(
        driver,
        `SELECT * FROM channel_members
         WHERE channel_id ${pm.inList(chunk, 'text')}
         ORDER BY added_at ASC, member_type ASC, member_id ASC`,
        pm.params,
      )
      for (const m of chunkRows) allMembers.push(m)
    }

    const membersByChannel = new Map<string, MemberRow[]>()
    const memberChannelSet = new Set<string>()
    const hiddenChannelSet = new Set<string>()
    for (const m of allMembers) {
      let list = membersByChannel.get(m.channel_id)
      if (!list) {
        list = []
        membersByChannel.set(m.channel_id, list)
      }
      list.push(m)
      if (m.member_type === 'account' && m.member_id === accountId) {
        memberChannelSet.add(m.channel_id)
        if (Number(m.hidden_at ?? 0) > 0) hiddenChannelSet.add(m.channel_id)
      }
    }

    const isInternal =
      accountId === 'local' || !workspaceId ? true : await this.isInternalWorkspaceMemberAsync(accountId, workspaceId)
    const readable = rows.filter((row) => {
      if (hiddenChannelSet.has(row.id)) return false
      if (accountId === 'local' || !row.workspace_id) return true
      if (row.access_mode === 'workspace' && isInternal) return true
      return memberChannelSet.has(row.id)
    })
    if (readable.length === 0) return []

    return (await this.buildSummariesBatchAsync(readable, accountId, membersByChannel))
      .filter((summary) => !summary.hidden)
      .sort(
        (a, b) =>
          Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
          b.lastMessageAt - a.lastMessageAt ||
          b.updatedAt - a.updatedAt,
      )
  }

  async markReadAsync(channelId: string, upToSeq?: number): Promise<{ ok: true; channelId: string; lastReadSeq: number }> {
    const { accountId } = this.access.currentActorIds()
    const row = await this.requireChannelRowAsync(channelId, accountId)
    const driver = this.wsDriver(row.workspace_id)
    const pMax = createSqlParams(driver.dialect)
    const maxRow = await queryOneNativeOrFallback<{ max_seq?: number }>(
      driver,
      `SELECT COALESCE(MAX(seq), 0) AS max_seq FROM channel_messages WHERE channel_id = ${pMax.add(channelId)} AND ephemeral_to = ''`,
      pMax.params,
    )
    const maxSeq = Number(maxRow?.max_seq ?? 0)
    const targetSeq =
      typeof upToSeq === 'number' && Number.isFinite(upToSeq) && upToSeq > 0
        ? Math.min(maxSeq, Math.floor(upToSeq))
        : maxSeq
    const existingMember = await this.isChannelMemberAsync(channelId, accountId, row.workspace_id)
    const prevSeq = existingMember ? Number(existingMember.last_read_seq ?? 0) : 0
    let finalSeq = prevSeq
    if (!existingMember) {
      const pIns = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `INSERT INTO channel_members (channel_id, member_type, member_id, role, last_read_seq, added_by, added_at)
         VALUES (${pIns.add(channelId)}, 'account', ${pIns.add(accountId)}, 'member', ${pIns.add(targetSeq)}, ${pIns.add(accountId)}, ${pIns.add(Date.now())})
         ON CONFLICT DO NOTHING`,
        pIns.params,
      )
      const pSel = createSqlParams(driver.dialect)
      const updatedRow = await queryOneNativeOrFallback<{ last_read_seq?: number }>(
        driver,
        `SELECT last_read_seq FROM channel_members WHERE channel_id = ${pSel.add(channelId)} AND member_type = 'account' AND member_id = ${pSel.add(accountId)}`,
        pSel.params,
      )
      finalSeq = Number(updatedRow?.last_read_seq ?? targetSeq)
    } else if (targetSeq > prevSeq) {
      const pUp = createSqlParams(driver.dialect)
      const seqPh = pUp.add(targetSeq)
      await executeNativeOrFallback(
        driver,
        `UPDATE channel_members
         SET last_read_seq = ${greatestSql(driver.dialect, 'last_read_seq', seqPh)}
         WHERE channel_id = ${pUp.add(channelId)} AND member_type = 'account' AND member_id = ${pUp.add(accountId)}`,
        pUp.params,
      )
      const pSel = createSqlParams(driver.dialect)
      const updatedRow = await queryOneNativeOrFallback<{ last_read_seq?: number }>(
        driver,
        `SELECT last_read_seq FROM channel_members WHERE channel_id = ${pSel.add(channelId)} AND member_type = 'account' AND member_id = ${pSel.add(accountId)}`,
        pSel.params,
      )
      finalSeq = Number(updatedRow?.last_read_seq ?? targetSeq)
    }
    const notices = getNoticesPort(this.access.ctx) as
      | (ReturnType<typeof getNoticesPort> & { markSourceReadAsync?: (key: string) => Promise<unknown> })
      | undefined
    try {
      if (typeof notices?.markSourceReadAsync === 'function') {
        await notices.markSourceReadAsync(`channel-mention:${channelId}`)
      } else {
        await notices?.markSourceRead?.(`channel-mention:${channelId}`)
      }
    } catch {
      /* ignore */
    }
    this.access.broadcastToAccounts([accountId], row.workspace_id, 'channel/read', {
      channelId,
      lastReadSeq: finalSeq,
    })
    if (finalSeq > 0 && (!existingMember || finalSeq > prevSeq)) {
      const readerAvatar = await this.accountAvatarAsync(accountId, row.workspace_id)
      const readerName = await this.accountLabelAsync(accountId, row.workspace_id)
      const audience = await this.channelHumanAccountIdsAsync(channelId, row.workspace_id, row.access_mode === 'workspace')
      if (audience.length > 0) {
        if (this.callbacks.emitMemberRead) {
          this.callbacks.emitMemberRead(channelId, row.workspace_id, audience, {
            accountId,
            lastReadSeq: finalSeq,
            name: readerName,
            ...(readerAvatar ? { avatar: readerAvatar } : {}),
          })
        } else {
          this.access.broadcastToAccounts(audience, row.workspace_id, 'channel/member-read', {
            channelId,
            accountId,
            lastReadSeq: finalSeq,
            name: readerName,
            ...(readerAvatar ? { avatar: readerAvatar } : {}),
          })
        }
      }
    }
    return { ok: true, channelId, lastReadSeq: finalSeq }
  }

  async openOrCreateDmAsync(targetAccountId: string): Promise<ChannelDetailPayload> {
    const { accountId, workspaceId } = await this.access.currentActorIdsAsync()
    const target = String(targetAccountId ?? '').trim()
    if (!target) throw new Error('目标成员 ID 不能为空')
    if (workspaceId && accountId !== 'local') {
      if (!(await this.isMemberAsync(target, workspaceId))) {
        throw new Error('permission denied: 该用户不是当前空间成员')
      }
    }
    const pair = [accountId, target].sort()
    const dmKey = `${pair[0]}\0${pair[1]}`
    const driver = this.wsDriver(workspaceId)
    await this.dbHandle.ensureReady(driver)
    const pEx = createSqlParams(driver.dialect)
    const existing = await queryOneNativeOrFallback<ChannelRow>(
      driver,
      `SELECT * FROM channels WHERE workspace_id = ${pEx.add(workspaceId)} AND kind = 'dm' AND dm_key = ${pEx.add(dmKey)} LIMIT 1`,
      pEx.params,
    )
    if (existing) {
      const pu = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `UPDATE channel_members SET hidden_at = 0
         WHERE channel_id = ${pu.add(existing.id)} AND member_type = 'account' AND member_id = ${pu.add(accountId)} AND hidden_at > 0`,
        pu.params,
      )
      const detail = await this.getChannelDetailAsync(existing.id)
      this.access.broadcastToAccounts([accountId], workspaceId, 'channel/updated', { channel: detail.channel })
      return detail
    }
    const id = allocateRecordId()
    const now = Date.now()
    const peerLabel = await this.accountLabelAsync(target, workspaceId)
    await driver.transaction(async (tx) => {
      const pc = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `INSERT INTO channels (id, workspace_id, kind, dm_key, name, topic, access_mode, created_by, created_at, updated_at)
         VALUES (${pc.add(id)}, ${pc.add(workspaceId)}, 'dm', ${pc.add(dmKey)}, ${pc.add(peerLabel)}, '', 'private', ${pc.add(accountId)}, ${pc.add(now)}, ${pc.add(now)})`,
        pc.params,
      )
      const membersToAdd: Array<[string, string, string, string, string, number]> = [
        [id, 'account', accountId, 'owner', accountId, now],
      ]
      if (target !== accountId) {
        membersToAdd.push([id, 'account', target, 'member', accountId, now])
      }
      await executeBatchInsert(tx, {
        table: 'channel_members',
        columns: ['channel_id', 'member_type', 'member_id', 'role', 'added_by', 'added_at'],
        rows: membersToAdd,
        onConflict: 'nothing',
      })
    })
    const detail = await this.getChannelDetailAsync(id)
    await this.broadcastToChannelAsync(id, workspaceId, 'channel/updated', { channel: detail.channel })
    return detail
  }

  async createChannelAsync(input: {
    name?: string
    topic?: string
    kind?: GroupChannelKind
    accessMode?: ChannelAccessMode
    forumTags?: string[]
    memberAccountIds?: string[]
    agentIds?: string[]
    agentContextMode?: ChannelAgentContextMode
  }): Promise<ChannelDetailPayload> {
    const { accountId, workspaceId } = await this.access.currentActorIdsAsync()
    if (await this.isReadOnlyWorkspaceAccountAsync(accountId, workspaceId)) {
      throw new Error('permission denied: 只读成员或访客无法新建聊天')
    }
    const kind = normalizeGroupChannelKind(input.kind)
    const accessMode: ChannelAccessMode = input.accessMode === 'workspace' ? 'workspace' : 'private'
    if (accessMode === 'workspace' && !(await this.isInternalWorkspaceMemberAsync(accountId, workspaceId))) {
      throw new Error('permission denied: 仅空间内部成员可创建空间全员可见的聊天')
    }
    const agentContextMode = normalizeAgentContextMode(input.agentContextMode)
    const cleanHumanIds: string[] = []
    for (const memberId of input.memberAccountIds ?? []) {
      const clean = String(memberId ?? '').trim()
      if (!clean || clean === accountId || cleanHumanIds.includes(clean)) continue
      cleanHumanIds.push(clean)
    }
    const cleanAgentIds: string[] = []
    const agentNames: string[] = []
    for (const agentId of input.agentIds ?? []) {
      const clean = String(agentId ?? '').trim()
      if (!clean || cleanAgentIds.includes(clean)) continue
      const meta = await this.agentMetaAsync(clean)
      if (accountId !== 'local' && meta.ownerAccountId !== 'local' && meta.ownerAccountId !== accountId) continue
      cleanAgentIds.push(clean)
      agentNames.push(meta.name)
    }
    const providedName = String(input.name ?? '').trim().slice(0, 80)
    let name = providedName
    if (!name) {
      if (kind === 'announcement') name = '新公告频道'
      else if (kind === 'forum') name = '新论坛频道'
      else {
        const profiles = await this.resolveAccountProfilesAsync([accountId, ...cleanHumanIds], workspaceId)
        name = buildDefaultChannelName(
          [accountId, ...cleanHumanIds].map((id) => profiles.get(id)?.name || id.slice(0, 8)),
          agentNames,
        )
      }
    }
    const topic = String(input.topic ?? '').trim().slice(0, 240)
    const forumTags = normalizeForumTags(input.forumTags, 12)
    const configJson = JSON.stringify(forumTags.length > 0 ? { forumTags } : {})
    const id = allocateRecordId()
    const now = Date.now()
    const driver = this.wsDriver(workspaceId)
    await driver.transaction(async (tx) => {
      const pc = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `INSERT INTO channels (id, workspace_id, kind, name, topic, access_mode, config_json, created_by, created_at, updated_at)
         VALUES (${pc.add(id)}, ${pc.add(workspaceId)}, ${pc.add(kind)}, ${pc.add(name)}, ${pc.add(topic)}, ${pc.add(accessMode)}, ${pc.add(configJson)}, ${pc.add(accountId)}, ${pc.add(now)}, ${pc.add(now)})`,
        pc.params,
      )
      let memberTs = now
      const memberRows: Array<[string, string, string, string, string, string, number]> = [
        [id, 'account', accountId, 'owner', 'summary', accountId, memberTs++],
        ...cleanHumanIds.map((clean): [string, string, string, string, string, string, number] => [
          id,
          'account',
          clean,
          'member',
          'summary',
          accountId,
          memberTs++,
        ]),
        ...cleanAgentIds.map((clean): [string, string, string, string, string, string, number] => [
          id,
          'agent',
          clean,
          'member',
          agentContextMode,
          accountId,
          memberTs++,
        ]),
      ]
      await executeBatchInsert(tx, {
        table: 'channel_members',
        columns: ['channel_id', 'member_type', 'member_id', 'role', 'context_mode', 'added_by', 'added_at'],
        rows: memberRows,
        onConflict: 'nothing',
      })
    })
    const detail = await this.getChannelDetailAsync(id)
    const createdRow = await this.requireChannelRowAsync(id, accountId, workspaceId)
    await this.broadcastChannelSummaryPerViewerAsync(createdRow)
    return detail
  }

  async updateChannelAsync(
    channelId: string,
    patch: {
      name?: string
      topic?: string
      accessMode?: ChannelAccessMode
      kind?: GroupChannelKind
      forumTags?: string[]
    },
  ): Promise<ChannelSummary> {
    const { accountId } = this.access.currentActorIds()
    const row = await this.requireChannelRowAsync(channelId, accountId)
    if (!(await this.canManageChannelAsync(row, accountId))) {
      throw new Error('permission denied: 仅群主或管理员可修改群信息')
    }
    if (row.kind === 'dm' && patch.kind !== undefined) throw new Error('私聊不支持切换频道模式')
    const nextName = patch.name !== undefined ? String(patch.name).trim().slice(0, 80) : row.name
    if (!nextName) throw new Error('群聊名称不能为空')
    const nextTopic = patch.topic !== undefined ? String(patch.topic).trim().slice(0, 240) : row.topic
    const nextMode: ChannelAccessMode =
      patch.accessMode !== undefined
        ? patch.accessMode === 'workspace'
          ? 'workspace'
          : 'private'
        : row.access_mode === 'workspace'
          ? 'workspace'
          : 'private'
    if (row.kind === 'dm' && patch.accessMode === 'workspace') throw new Error('私聊不支持设为空间全员可见')
    if (isWorkspaceDefaultRow(row) && patch.accessMode !== undefined && nextMode !== 'workspace') {
      throw new Error('空间群为空间默认群聊，访问权限不可改为仅受邀成员')
    }
    if (nextMode === 'workspace' && !(await this.isInternalWorkspaceMemberAsync(accountId, row.workspace_id))) {
      throw new Error('permission denied: 仅空间内部成员可将聊天设为空间全员可见')
    }
    const prevAudience = await this.channelHumanAccountIdsAsync(channelId, row.workspace_id, row.access_mode === 'workspace')
    const nextKind: ChannelKind =
      row.kind === 'dm'
        ? 'dm'
        : patch.kind !== undefined
          ? normalizeGroupChannelKind(patch.kind)
          : normalizeChannelKind(row.kind)
    const prevConfig = safeJsonParse<ChannelConfigJson>(row.config_json, {})
    const nextConfig: ChannelConfigJson = { ...prevConfig }
    if (patch.forumTags !== undefined) {
      const cleaned = normalizeForumTags(patch.forumTags, 12)
      if (cleaned.length > 0) nextConfig.forumTags = cleaned
      else delete nextConfig.forumTags
    }
    const now = Date.now()
    const driver = this.wsDriver(row.workspace_id)
    const pu = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE channels SET kind = ${pu.add(nextKind)}, name = ${pu.add(nextName)}, topic = ${pu.add(nextTopic)}, access_mode = ${pu.add(nextMode)}, config_json = ${pu.add(JSON.stringify(nextConfig))}, updated_at = ${pu.add(now)} WHERE id = ${pu.add(channelId)}`,
      pu.params,
    )
    const updatedRow = await this.requireChannelRowAsync(channelId, accountId, row.workspace_id)
    const nextAudience = await this.channelHumanAccountIdsAsync(channelId, updatedRow.workspace_id, nextMode === 'workspace')
    const nextSet = new Set(nextAudience)
    const removedAudience = prevAudience.filter((id) => !nextSet.has(id))
    if (removedAudience.length > 0) {
      this.access.broadcastToAccounts(removedAudience, updatedRow.workspace_id, 'channel/deleted', { id: channelId })
    }
    await this.broadcastChannelSummaryPerViewerAsync(updatedRow, nextAudience)
    return this.toSummaryAsync(updatedRow, accountId)
  }

  async deleteChannelAsync(channelId: string): Promise<{ ok: true; id: string }> {
    const { accountId } = this.access.currentActorIds()
    const row = await this.requireChannelRowAsync(channelId, accountId)
    if (isWorkspaceDefaultRow(row)) throw new Error('permission denied: 空间群为默认群聊，不可解散或删除')
    if (!(await this.canManageChannelAsync(row, accountId))) {
      throw new Error('permission denied: 仅群主或管理员可解散群聊')
    }
    const humanIds = await this.channelHumanAccountIdsAsync(channelId, row.workspace_id, row.access_mode === 'workspace')
    this.callbacks.abortChannelQueues(channelId)
    this.callbacks.onChannelDeletedCleanup(channelId)
    const driver = this.wsDriver(row.workspace_id)
    await driver.transaction(async (tx) => {
      for (const tbl of [
        'channel_webhooks',
        'channel_thread_follows',
        'channel_message_reactions',
        'channel_saved_messages',
        'channel_agent_runs',
        'channel_messages',
        'channel_members',
      ]) {
        const pd = createSqlParams(tx.dialect)
        await executeNativeOrFallback(tx, `DELETE FROM ${tbl} WHERE channel_id = ${pd.add(channelId)}`, pd.params)
      }
      const pdCh = createSqlParams(tx.dialect)
      await executeNativeOrFallback(tx, `DELETE FROM channels WHERE id = ${pdCh.add(channelId)}`, pdCh.params)
    })
    const accStore = this.access.accountStore() as
      | (ReturnType<ChannelAccessHelper['accountStore']> & {
          cleanupChannelGrantsAsync?: (wsId: string, channelId: string) => Promise<void>
        })
      | undefined
    if (typeof accStore?.cleanupChannelGrantsAsync === 'function') {
      await accStore.cleanupChannelGrantsAsync(row.workspace_id, channelId)
    } else if (accStore?.cleanupChannelGrants) {
      accStore.cleanupChannelGrants(row.workspace_id, channelId)
    } else {
      try {
        const ctrl = this.controlDriver()
        const pg = createSqlParams(ctrl.dialect)
        await executeNativeOrFallback(
          ctrl,
          `DELETE FROM record_grants WHERE subject_type = 'channel' AND subject_id = ${pg.add(channelId)}`,
          pg.params,
        )
      } catch {
        /* ignore */
      }
      accStore?.authorization?.invalidateAll?.()
    }
    this.access.broadcastToAccounts(humanIds, row.workspace_id, 'channel/deleted', { id: channelId })
    return { ok: true, id: channelId }
  }

  async getChannelDetailAsync(channelId: string, limit = 100): Promise<ChannelDetailPayload> {
    const { accountId } = this.access.currentActorIds()
    const row = await this.requireChannelRowAsync(channelId, accountId)
    await this.pruneDeletedAgentsAsync(channelId)
    const sharedProfiles = new Map<string, ChannelProfile>()
    const memberRows = await this.loadMemberRowsAsync(channelId, row.workspace_id)
    const members = await this.mapMemberRowsAsync(memberRows, accountId, row.workspace_id, sharedProfiles)
    const page = await this.listMessagesPageForRowAsync(row, accountId, limit, undefined, sharedProfiles)
    const activities = await this.listActivitiesAsync(channelId, accountId)
    const summary = await this.toSummaryAsync(row, accountId, memberRows, sharedProfiles)
    return {
      channel: summary,
      members,
      messages: page.messages,
      hasMoreMessages: page.hasMore,
      activities,
      myAccountId: accountId,
      canManageMembers: Boolean(summary.canManage),
    }
  }

  async updatePreferencesAsync(
    channelId: string,
    patch: { muted?: boolean; pinned?: boolean; hidden?: boolean },
  ): Promise<ChannelSummary> {
    const { accountId } = this.access.currentActorIds()
    const row = await this.requireChannelRowAsync(channelId, accountId)
    if (patch.hidden === true && isWorkspaceDefaultRow(row)) throw new Error('空间群为默认群聊，不可隐藏')
    const driver = this.wsDriver(row.workspace_id)
    if (!(await this.isChannelMemberAsync(channelId, accountId, row.workspace_id))) {
      const pi = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `INSERT INTO channel_members (channel_id, member_type, member_id, role, added_by, added_at)
         VALUES (${pi.add(channelId)}, 'account', ${pi.add(accountId)}, 'member', ${pi.add(accountId)}, ${pi.add(Date.now())})
         ON CONFLICT DO NOTHING`,
        pi.params,
      )
    }
    if (typeof patch.muted === 'boolean') {
      const p = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `UPDATE channel_members SET muted = ${p.add(patch.muted ? 1 : 0)} WHERE channel_id = ${p.add(channelId)} AND member_type = 'account' AND member_id = ${p.add(accountId)}`,
        p.params,
      )
    }
    if (typeof patch.pinned === 'boolean') {
      const p = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `UPDATE channel_members SET pinned = ${p.add(patch.pinned ? 1 : 0)} WHERE channel_id = ${p.add(channelId)} AND member_type = 'account' AND member_id = ${p.add(accountId)}`,
        p.params,
      )
    }
    if (typeof patch.hidden === 'boolean') {
      const p = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `UPDATE channel_members SET hidden_at = ${p.add(patch.hidden ? Date.now() : 0)} WHERE channel_id = ${p.add(channelId)} AND member_type = 'account' AND member_id = ${p.add(accountId)}`,
        p.params,
      )
    }
    const summary = await this.toSummaryAsync(row, accountId)
    this.access.broadcastToAccounts([accountId], row.workspace_id, 'channel/updated', { channel: summary })
    return summary
  }

  async leaveChannelAsync(channelId: string): Promise<{ ok: true; channelId: string }> {
    const { accountId } = this.access.currentActorIds()
    const row = await this.requireChannelRowAsync(channelId, accountId)
    if (isWorkspaceDefaultRow(row)) throw new Error('空间群为默认群聊，不可退出')
    if (row.kind === 'dm') throw new Error('私聊不支持退出，请隐藏对话')
    if (row.created_by === accountId && accountId !== 'local') throw new Error('群主不能直接退群，请先解散聊天')
    const driver = this.wsDriver(row.workspace_id)
    const p1 = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `DELETE FROM channel_members WHERE channel_id = ${p1.add(channelId)} AND member_type = 'account' AND member_id = ${p1.add(accountId)}`,
      p1.params,
    )
    const p2 = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `DELETE FROM channel_thread_follows WHERE channel_id = ${p2.add(channelId)} AND account_id = ${p2.add(accountId)}`,
      p2.params,
    )
    this.access.accountStore()?.authorization?.invalidateAll?.()
    const members = await this.listMembersAsync(channelId, accountId, row.workspace_id)
    await this.broadcastToChannelAsync(channelId, row.workspace_id, 'channel/members', { channelId, members })
    if (row.access_mode === 'private') {
      this.access.broadcastToAccounts([accountId], row.workspace_id, 'channel/deleted', { id: channelId })
    }
    return { ok: true, channelId }
  }

  async notifyTypingAsync(channelId: string): Promise<{ ok: true }> {
    const { accountId } = this.access.currentActorIds()
    const row = await this.requireChannelRowAsync(channelId, accountId)
    const others = (await this.channelHumanAccountIdsAsync(channelId, row.workspace_id, row.access_mode === 'workspace')).filter(
      (id) => id !== accountId,
    )
    if (others.length === 0) return { ok: true }
    if (this.callbacks.shouldEmitTyping && !this.callbacks.shouldEmitTyping(channelId, accountId, others.length + 1)) {
      return { ok: true }
    }
    const accountName = await this.accountLabelAsync(accountId, row.workspace_id)
    this.access.broadcastToAccounts(others, row.workspace_id, 'channel/typing', {
      channelId,
      accountId,
      accountName,
      ts: Date.now(),
    })
    return { ok: true }
  }

  async sendMessageAsync(
    channelId: string,
    input: {
      text: string
      replyToId?: string
      threadRootId?: string
      mentions?: ChannelMention[]
      attachments?: ChannelAttachment[]
      postTitle?: string
      postTags?: string[]
      postStatus?: ForumPostStatus
      viaAgentId?: string
      suppressAgentTrigger?: boolean
    },
  ): Promise<{ message: ChannelMessageView; triggeredRunIds: string[] }> {
    const { accountId } = this.access.currentActorIds()
    const channel = await this.requireChannelRowAsync(channelId, accountId)
    if (await this.isReadOnlyWorkspaceAccountAsync(accountId, channel.workspace_id)) {
      throw new Error('permission denied: 只读成员或访客无权在聊天中发言')
    }
    const channelKind = normalizeChannelKind(channel.kind)
    const text = String(input.text ?? '').trim()
    let threadRootId = String(input.threadRootId ?? '').trim()
    const driver = this.wsDriver(channel.workspace_id)
    if (threadRootId) {
      const pR = createSqlParams(driver.dialect)
      const rootRow = await queryOneNativeOrFallback<{
        id?: string
        thread_root_id?: string
        ephemeral_to?: string
        meta_json?: string
      }>(
        driver,
        `SELECT id, thread_root_id, ephemeral_to, meta_json FROM channel_messages WHERE id = ${pR.add(threadRootId)} AND channel_id = ${pR.add(channelId)}`,
        pR.params,
      )
      if (!rootRow || rootRow.ephemeral_to) throw new Error('未找到对应的话题根消息')
      threadRootId = rootRow.thread_root_id?.trim() || rootRow.id!
      if (channelKind === 'forum') {
        const canonicalRoot =
          threadRootId === rootRow.id
            ? rootRow
            : await (() => {
                const pC = createSqlParams(driver.dialect)
                return queryOneNativeOrFallback<{ meta_json?: string }>(
                  driver,
                  `SELECT meta_json FROM channel_messages WHERE id = ${pC.add(threadRootId)} AND channel_id = ${pC.add(channelId)}`,
                  pC.params,
                )
              })()
        const rootMeta = safeJsonParse<ChannelMessageMeta>(canonicalRoot?.meta_json, {})
        if (rootMeta.postStatus === 'closed') throw new Error('该帖子已关闭，重新打开后可继续回复')
      }
    } else if (channelKind === 'announcement' && !(await this.canManageChannelAsync(channel, accountId))) {
      throw new Error('permission denied: 公告频道仅群主或管理员可发布公告，请在公告下方的讨论串中回复')
    }

    const attachments: ChannelAttachment[] = Array.isArray(input.attachments)
      ? input.attachments
          .filter((a) => a && typeof a === 'object' && typeof a.id === 'string' && typeof a.url === 'string')
          .slice(0, 12)
          .map((a) => ({
            id: String(a.id),
            name: String(a.name || a.id).slice(0, 140),
            mime: String(a.mime || 'application/octet-stream'),
            size: Number(a.size) || 0,
            url: String(a.url),
            kind: a.kind === 'image' ? 'image' : 'file',
          }))
      : []
    const cleanPostTitle = String(input.postTitle ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
    if (!text && attachments.length === 0 && !(channelKind === 'forum' && !threadRootId && cleanPostTitle)) {
      throw new Error('消息内容不能为空')
    }

    if (channel.access_mode === 'workspace' && !(await this.isChannelMemberAsync(channelId, accountId, channel.workspace_id))) {
      const pi = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `INSERT INTO channel_members (channel_id, member_type, member_id, role, added_by, added_at)
         VALUES (${pi.add(channelId)}, 'account', ${pi.add(accountId)}, 'member', ${pi.add(accountId)}, ${pi.add(Date.now())})
         ON CONFLICT DO NOTHING`,
        pi.params,
      )
    }

    const allMembers = await this.listMembersAsync(channelId, accountId, channel.workspace_id)
    const channelAgents = allMembers.filter((m) => m.memberType === 'agent').map((m) => ({ id: m.memberId, name: m.name }))
    const channelHumans = allMembers.filter((m) => m.memberType === 'account').map((m) => ({ id: m.memberId, name: m.name }))
    const { agentIds, mentions } = resolveMentionedAgents(text, input.mentions ?? [], channelAgents, channelHumans)

    const viaAgentId = String(input.viaAgentId ?? '').trim()
    const viaMeta = viaAgentId ? await this.agentMetaAsync(viaAgentId) : null
    const messageMeta: ChannelMessageMeta = {}
    if (viaAgentId) {
      messageMeta.viaAgentId = viaAgentId
      messageMeta.viaAgentName = viaMeta?.name || viaAgentId
    }
    if (channelKind === 'forum' && !threadRootId) {
      messageMeta.postTitle = deriveForumPostTitle(cleanPostTitle, text, attachments)
      const postTags = normalizeForumTags(input.postTags, 5)
      if (postTags.length > 0) messageMeta.postTags = postTags
      messageMeta.postStatus = input.postStatus ? normalizeForumPostStatus(input.postStatus) : 'open'
    }

    const message = await this.insertMessageAsync(
      {
        channelId,
        senderType: 'account',
        senderId: accountId,
        replyToId: input.replyToId ?? '',
        threadRootId,
        text,
        mentions,
        attachments,
        ...(Object.keys(messageMeta).length > 0 ? { meta: messageMeta } : {}),
      },
      channel.workspace_id,
    )

    await this.notifyMentionedHumansAsync(channel, message, mentions, channelHumans)

    const activeRun = currentChannelRunContext()
    const nextHopCount = activeRun ? activeRun.hopCount + 1 : 0
    const nextVisited = activeRun ? new Set([...activeRun.visitedAgents, activeRun.agentId]) : new Set<string>()
    const triggeredRunIds: string[] = []
    if (!input.suppressAgentTrigger && nextHopCount <= MAX_CHANNEL_HANDOFF_HOPS) {
      const effectiveThreadRootId = threadRootId || (channelKind === 'forum' ? message.id : '')
      for (const agentId of agentIds) {
        if (viaAgentId && agentId === viaAgentId) continue
        if (nextVisited.has(agentId)) continue
        const runId = await this.runner.enqueueAgentRunAsync({
          channelId,
          workspaceId: channel.workspace_id,
          agentId,
          invokerId: accountId,
          originMessageId: message.id,
          ...(effectiveThreadRootId ? { threadRootId: effectiveThreadRootId } : {}),
          senderName: message.senderName,
          text: text || cleanPostTitle || attachments.map((a) => `[附件: ${a.name}]`).join(' '),
          hopCount: nextHopCount,
          visitedAgents: nextVisited,
        })
        if (runId) triggeredRunIds.push(runId)
      }
    }

    return { message, triggeredRunIds }
  }

  // --- Webhooks ---

  private async toWebhookViewAsync(
    row: WebhookRow,
    channel: ChannelRow,
    viewerAccountId: string,
  ): Promise<ChannelWebhookView> {
    const canManage =
      (await this.canManageChannelAsync(channel, viewerAccountId)) ||
      (Boolean(viewerAccountId) && (viewerAccountId === 'local' || row.created_by === viewerAccountId))
    const autoAgentId = String(row.auto_trigger_agent_id ?? '').trim()
    const autoAgentName = autoAgentId ? (await this.agentMetaAsync(autoAgentId)).name : undefined
    return {
      id: row.id,
      channelId: row.channel_id,
      name: row.name,
      token: canManage ? row.token : '',
      url: canManage ? webhookPathForToken(row.token) : '',
      enabled: Number(row.enabled ?? 0) > 0,
      ...(autoAgentId ? { autoTriggerAgentId: autoAgentId, autoTriggerAgentName: autoAgentName } : {}),
      createdBy: row.created_by,
      createdByName: await this.accountLabelAsync(row.created_by, channel.workspace_id),
      canManage,
      lastUsedAt: Number(row.last_used_at ?? 0),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  async listWebhooksAsync(channelId: string): Promise<ChannelWebhookView[]> {
    const { accountId } = this.access.currentActorIds()
    const ch = await this.requireChannelRowAsync(channelId, accountId)
    const driver = this.wsDriver(ch.workspace_id)
    const p = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<WebhookRow>(
      driver,
      `SELECT * FROM channel_webhooks WHERE channel_id = ${p.add(channelId)} ORDER BY created_at DESC`,
      p.params,
    )
    return Promise.all(rows.map((r) => this.toWebhookViewAsync(r, ch, accountId)))
  }

  async createWebhookAsync(
    channelId: string,
    input: { name: string; autoTriggerAgentId?: string },
  ): Promise<ChannelWebhookView> {
    const { accountId } = this.access.currentActorIds()
    const ch = await this.requireChannelRowAsync(channelId, accountId)
    if (ch.kind === 'dm') throw new Error('私聊暂不支持创建 Webhook，请在群聊中配置')
    const name = String(input.name ?? '').trim().slice(0, 48)
    if (!name) throw new Error('Webhook 名称不能为空')
    const autoTriggerAgentId = String(input.autoTriggerAgentId ?? '').trim()
    const driver = this.wsDriver(ch.workspace_id)
    if (autoTriggerAgentId) {
      const pChk = createSqlParams(driver.dialect)
      const exists = await queryOneNativeOrFallback<{ ok?: number }>(
        driver,
        `SELECT 1 AS ok FROM channel_members WHERE channel_id = ${pChk.add(channelId)} AND member_type = 'agent' AND member_id = ${pChk.add(autoTriggerAgentId)} LIMIT 1`,
        pChk.params,
      )
      if (!exists) throw new Error('自动唤醒的 Agent 不在当前群聊中')
    }
    const id = allocateRecordId()
    const token = generateWebhookToken()
    const now = Date.now()
    const pi = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO channel_webhooks
        (id, channel_id, workspace_id, name, token, enabled, auto_trigger_agent_id, created_by, last_used_at, created_at, updated_at)
       VALUES (${pi.add(id)}, ${pi.add(channelId)}, ${pi.add(ch.workspace_id)}, ${pi.add(name)}, ${pi.add(token)}, 1, ${pi.add(autoTriggerAgentId)}, ${pi.add(accountId)}, 0, ${pi.add(now)}, ${pi.add(now)})`,
      pi.params,
    )
    const ps = createSqlParams(driver.dialect)
    const created = (await queryOneNativeOrFallback<WebhookRow>(
      driver,
      `SELECT * FROM channel_webhooks WHERE id = ${ps.add(id)}`,
      ps.params,
    ))!
    return this.toWebhookViewAsync(created, ch, accountId)
  }

  private async requireEditableWebhookAsync(channelId: string, webhookId: string) {
    const { accountId } = this.access.currentActorIds()
    const channel = await this.requireChannelRowAsync(channelId, accountId)
    const driver = this.wsDriver(channel.workspace_id)
    const p = createSqlParams(driver.dialect)
    const webhook = await queryOneNativeOrFallback<WebhookRow>(
      driver,
      `SELECT * FROM channel_webhooks WHERE id = ${p.add(webhookId)} AND channel_id = ${p.add(channelId)}`,
      p.params,
    )
    if (!webhook) throw new Error('not found: 未找到对应的 Webhook')
    const isCreator = accountId === 'local' || webhook.created_by === accountId
    if (!isCreator && !(await this.canManageChannelAsync(channel, accountId))) {
      throw new Error('permission denied: 仅创建者或群管理员可管理该 Webhook')
    }
    return { channel, webhook, accountId, driver }
  }

  async updateWebhookAsync(
    channelId: string,
    webhookId: string,
    patch: { name?: string; enabled?: boolean; autoTriggerAgentId?: string },
  ): Promise<ChannelWebhookView> {
    const { channel, webhook, accountId, driver } = await this.requireEditableWebhookAsync(channelId, webhookId)
    const nextName = patch.name !== undefined ? String(patch.name).trim().slice(0, 48) : webhook.name
    if (!nextName) throw new Error('Webhook 名称不能为空')
    const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : webhook.enabled
    let nextAgentId = webhook.auto_trigger_agent_id
    if (patch.autoTriggerAgentId !== undefined) {
      nextAgentId = String(patch.autoTriggerAgentId ?? '').trim()
      if (nextAgentId) {
        const pChk = createSqlParams(driver.dialect)
        const exists = await queryOneNativeOrFallback<{ ok?: number }>(
          driver,
          `SELECT 1 AS ok FROM channel_members WHERE channel_id = ${pChk.add(channelId)} AND member_type = 'agent' AND member_id = ${pChk.add(nextAgentId)} LIMIT 1`,
          pChk.params,
        )
        if (!exists) throw new Error('自动唤醒的 Agent 不在当前群聊中')
      }
    }
    const now = Date.now()
    const pu = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE channel_webhooks SET name = ${pu.add(nextName)}, enabled = ${pu.add(nextEnabled)}, auto_trigger_agent_id = ${pu.add(nextAgentId)}, updated_at = ${pu.add(now)} WHERE id = ${pu.add(webhookId)} AND channel_id = ${pu.add(channelId)}`,
      pu.params,
    )
    const ps = createSqlParams(driver.dialect)
    const updated = (await queryOneNativeOrFallback<WebhookRow>(
      driver,
      `SELECT * FROM channel_webhooks WHERE id = ${ps.add(webhookId)}`,
      ps.params,
    ))!
    return this.toWebhookViewAsync(updated, channel, accountId)
  }

  async rotateWebhookTokenAsync(channelId: string, webhookId: string): Promise<ChannelWebhookView> {
    const { channel, accountId, driver } = await this.requireEditableWebhookAsync(channelId, webhookId)
    const nextToken = generateWebhookToken()
    const now = Date.now()
    const pu = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE channel_webhooks SET token = ${pu.add(nextToken)}, updated_at = ${pu.add(now)} WHERE id = ${pu.add(webhookId)} AND channel_id = ${pu.add(channelId)}`,
      pu.params,
    )
    const ps = createSqlParams(driver.dialect)
    const updated = (await queryOneNativeOrFallback<WebhookRow>(
      driver,
      `SELECT * FROM channel_webhooks WHERE id = ${ps.add(webhookId)}`,
      ps.params,
    ))!
    return this.toWebhookViewAsync(updated, channel, accountId)
  }

  async deleteWebhookAsync(channelId: string, webhookId: string): Promise<{ ok: true; id: string }> {
    const { driver } = await this.requireEditableWebhookAsync(channelId, webhookId)
    const pd = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `DELETE FROM channel_webhooks WHERE id = ${pd.add(webhookId)} AND channel_id = ${pd.add(channelId)}`,
      pd.params,
    )
    return { ok: true, id: webhookId }
  }

  async testWebhookAsync(
    channelId: string,
    webhookId: string,
  ): Promise<{ message: ChannelMessageView; triggeredRunIds: string[] }> {
    const { webhook } = await this.requireEditableWebhookAsync(channelId, webhookId)
    if (!Number(webhook.enabled)) throw new Error('该 Webhook 已停用，请先启用后再发送测试消息')
    const result = await this.receiveWebhookByTokenAsync(webhook.token, {
      title: `${webhook.name} · 连通性测试`,
      text: `这是一条来自 **${webhook.name}** 的测试推送，外部系统向该 Webhook URL 发送 \`POST\` 请求即可推送消息到此频道。`,
    })
    return { message: result.message, triggeredRunIds: result.triggeredRunIds }
  }

  async receiveWebhookByTokenAsync(
    rawToken: string,
    payload: {
      text?: unknown
      content?: unknown
      message?: unknown
      title?: unknown
      username?: unknown
      senderName?: unknown
      threadRootId?: unknown
      rawBody?: unknown
    },
  ): Promise<{ ok: true; message: ChannelMessageView; triggeredRunIds: string[] }> {
    const token = String(rawToken ?? '').trim()
    if (!token) throw new Error('not found: 无效的 Webhook')
    const driver = this.wsDriver()
    const pw = createSqlParams(driver.dialect)
    const webhook = await queryOneNativeOrFallback<WebhookRow>(
      driver,
      `SELECT * FROM channel_webhooks WHERE token = ${pw.add(token)}`,
      pw.params,
    )
    if (!webhook) throw new Error('not found: 无效的 Webhook')
    if (!Number(webhook.enabled)) throw new Error('permission denied: 该 Webhook 已停用')
    const pc = createSqlParams(driver.dialect)
    const channel = await queryOneNativeOrFallback<ChannelRow>(
      driver,
      `SELECT * FROM channels WHERE id = ${pc.add(webhook.channel_id)}`,
      pc.params,
    )
    if (!channel) throw new Error('not found: 对应聊天不存在或已解散')
    const text = formatIncomingWebhookText(payload)
    if (!text) throw new Error('消息内容不能为空（请传 text / content / message 字段）')
    const overrideName =
      (typeof payload.username === 'string' && payload.username.trim()) ||
      (typeof payload.senderName === 'string' && payload.senderName.trim()) ||
      ''
    const displayName = (overrideName || webhook.name || 'Webhook').slice(0, 48)

    const deliver = async () => {
      let threadRootId = typeof payload.threadRootId === 'string' ? payload.threadRootId.trim() : ''
      if (threadRootId) {
        const pR = createSqlParams(driver.dialect)
        const rootRow = await queryOneNativeOrFallback<{
          id?: string
          thread_root_id?: string
          ephemeral_to?: string
        }>(
          driver,
          `SELECT id, thread_root_id, ephemeral_to FROM channel_messages WHERE id = ${pR.add(threadRootId)} AND channel_id = ${pR.add(channel.id)}`,
          pR.params,
        )
        if (!rootRow || rootRow.ephemeral_to) throw new Error('未找到对应的话题根消息')
        threadRootId = rootRow.thread_root_id?.trim() || rootRow.id!
      }
      const now = Date.now()
      const pu = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `UPDATE channel_webhooks SET last_used_at = ${pu.add(now)}, updated_at = ${pu.add(now)} WHERE id = ${pu.add(webhook.id)}`,
        pu.params,
      )
      const channelKind = normalizeChannelKind(channel.kind)
      const webhookMeta: ChannelMessageMeta = {
        kind: 'info',
        webhookId: webhook.id,
        webhookName: displayName,
        ...(channelKind === 'forum' && !threadRootId
          ? { postTitle: deriveForumPostTitle(payload.title, text, []), postStatus: 'open' as ForumPostStatus }
          : {}),
      }
      const message = await this.insertMessageAsync(
        {
          channelId: channel.id,
          senderType: 'webhook',
          senderId: webhook.id,
          threadRootId,
          text,
          mentions: [],
          meta: webhookMeta,
        },
        channel.workspace_id,
      )
      const triggeredRunIds: string[] = []
      const autoAgentId = String(webhook.auto_trigger_agent_id ?? '').trim()
      if (autoAgentId) {
        const pAg = createSqlParams(driver.dialect)
        const agentInChannel = await queryOneNativeOrFallback<{ ok?: number }>(
          driver,
          `SELECT 1 AS ok FROM channel_members WHERE channel_id = ${pAg.add(channel.id)} AND member_type = 'agent' AND member_id = ${pAg.add(autoAgentId)} LIMIT 1`,
          pAg.params,
        )
        if (agentInChannel) {
          const invokerId = webhook.created_by || channel.created_by || 'local'
          const effectiveThreadRootId = threadRootId || (channelKind === 'forum' ? message.id : '')
          const runId = await this.runner.enqueueAgentRunAsync({
            channelId: channel.id,
            workspaceId: channel.workspace_id,
            agentId: autoAgentId,
            invokerId,
            originMessageId: message.id,
            ...(effectiveThreadRootId ? { threadRootId: effectiveThreadRootId } : {}),
            senderName: `Webhook · ${displayName}`,
            text,
            hopCount: 0,
            visitedAgents: new Set(),
          })
          if (runId) triggeredRunIds.push(runId)
        }
      }
      return { ok: true as const, message, triggeredRunIds }
    }

    const withWs = () => (channel.workspace_id ? runWithRequestWorkspace(channel.workspace_id, deliver) : deliver())
    const invokerAccount = webhook.created_by && webhook.created_by !== 'local' ? webhook.created_by : ''
    return invokerAccount ? runWithAccount(invokerAccount, withWs) : withWs()
  }

  // --- Agent Runs / Activities ---

  async listActivitiesAsync(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
  ): Promise<ChannelAgentActivity[]> {
    const channel = await this.requireChannelRowAsync(channelId, viewerAccountId)
    const isAdmin = await this.canManageChannelAsync(channel, viewerAccountId)
    const live = this.runner.snapshotLiveActivities(channelId)
    const out: ChannelAgentActivity[] = []
    for (const item of live) {
      const meta = await this.agentMetaAsync(item.agentId)
      out.push({
        runId: item.runId,
        channelId,
        agentId: item.agentId,
        agentName: meta.name,
        ...(meta.mascot ? { agentMascot: meta.mascot } : {}),
        agentOwnerId: item.agentOwnerId,
        agentOwnerName: await this.accountLabelAsync(item.agentOwnerId, channel.workspace_id),
        invokerId: item.invokerId,
        invokerName: await this.accountLabelAsync(item.invokerId, channel.workspace_id),
        originMessageId: item.originMessageId,
        status: item.status,
        queueCount: item.queueCount,
        stepLabel: item.stepLabel,
        canCancel:
          viewerAccountId === 'local' ||
          viewerAccountId === item.invokerId ||
          viewerAccountId === item.agentOwnerId ||
          isAdmin,
      })
    }
    return out
  }

  async getRunDetailAsync(channelId: string, runId: string): Promise<ChannelRunDetail> {
    const { accountId } = this.access.currentActorIds()
    const channel = await this.requireChannelRowAsync(channelId, accountId)
    const driver = this.wsDriver(channel.workspace_id)
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<RunRow>(
      driver,
      `SELECT * FROM channel_agent_runs WHERE id = ${p.add(runId)} AND channel_id = ${p.add(channelId)}`,
      p.params,
    )
    if (!row) throw new Error('unknown run')
    const isOwner = accountId === 'local' || row.agent_owner_id === accountId || row.agent_owner_id === 'local'
    const isInvoker = row.invoker_id === accountId
    const viewerRole: 'owner' | 'invoker' | 'member' = isOwner ? 'owner' : isInvoker ? 'invoker' : 'member'
    const live = this.runner.snapshotLiveRunState(channelId, row.agent_id, runId)
    const rawEvents = live?.events ?? safeJsonParse<ChannelRunEvent[]>(row.events_json, [])
    const meta = await this.agentMetaAsync(row.agent_id)
    const status = (live?.status ?? row.status) as ChannelRunStatus
    return {
      id: row.id,
      channelId: row.channel_id,
      agentId: row.agent_id,
      agentName: meta.name,
      ...(meta.mascot ? { agentMascot: meta.mascot } : {}),
      agentOwnerId: row.agent_owner_id,
      agentOwnerName: await this.accountLabelAsync(row.agent_owner_id, channel.workspace_id),
      invokerId: row.invoker_id,
      invokerName: await this.accountLabelAsync(row.invoker_id, channel.workspace_id),
      originMessageId: row.origin_message_id,
      replyMessageId: row.reply_message_id,
      status,
      viewerRole,
      canCancel:
        (status === 'queued' || status === 'running' || status === 'waiting_approval') &&
        (isOwner || isInvoker || (await this.canManageChannelAsync(channel, accountId))),
      events: redactChannelRunEvents(rawEvents, viewerRole),
      error: viewerRole === 'member' && row.error ? '执行失败' : row.error,
      createdAt: Number(row.created_at),
      finishedAt: Number(row.finished_at),
    }
  }

  async cancelRunAsync(channelId: string, runId: string): Promise<{ ok: true; runId: string }> {
    const { accountId } = this.access.currentActorIds()
    const channel = await this.requireChannelRowAsync(channelId, accountId)
    const driver = this.wsDriver(channel.workspace_id)
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<RunRow>(
      driver,
      `SELECT * FROM channel_agent_runs WHERE id = ${p.add(runId)} AND channel_id = ${p.add(channelId)}`,
      p.params,
    )
    if (!row) throw new Error('unknown run')
    const allowed =
      accountId === 'local' ||
      row.invoker_id === accountId ||
      row.agent_owner_id === accountId ||
      (await this.canManageChannelAsync(channel, accountId))
    if (!allowed) throw new Error('permission denied: 仅本次触发者、Agent 归属人或群主可中止')
    const cancelledInMemory = this.runner.cancelLiveRun(channelId, runId)
    if (cancelledInMemory.removedFromQueue || (!cancelledInMemory.found && (row.status === 'queued' || row.status === 'running' || row.status === 'waiting_approval'))) {
      const pu = createSqlParams(driver.dialect)
      await executeNativeOrFallback(
        driver,
        `UPDATE channel_agent_runs SET status = 'cancelled', finished_at = ${pu.add(Date.now())} WHERE id = ${pu.add(runId)}`,
        pu.params,
      )
    }
    return { ok: true, runId }
  }

  async buildRoomContextAsync(channelId: string, workspaceId: string): Promise<ActorRoomContext> {
    const driver = this.wsDriver(workspaceId)
    const p = createSqlParams(driver.dialect)
    const ch = await queryOneNativeOrFallback<{ access_mode?: string }>(
      driver,
      `SELECT access_mode FROM channels WHERE id = ${p.add(channelId)}`,
      p.params,
    )
    const audience = await this.channelHumanAccountIdsAsync(channelId, workspaceId, ch?.access_mode === 'workspace')
    const store = this.asyncAccountStore()
    let hasExternalMember = false
    if (workspaceId && store?.authorization) {
      for (const accId of audience) {
        if (accId === 'local') continue
        const kind =
          typeof store.authorization.membershipKindAsync === 'function'
            ? await store.authorization.membershipKindAsync(accId, workspaceId)
            : store.authorization.membershipKind?.(accId, workspaceId)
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

  async updateApprovalMessageStatusAsync(
    channelId: string,
    approvalId: string,
    status: 'allowed' | 'denied',
    targetAccountId: string,
    workspaceId?: string,
  ): Promise<void> {
    const driver = this.wsDriver(workspaceId)
    const p = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<MessageRow>(
      driver,
      `SELECT * FROM channel_messages WHERE channel_id = ${p.add(channelId)} AND ephemeral_to != '' ORDER BY seq DESC LIMIT 30`,
      p.params,
    )
    for (const row of rows) {
      const meta = safeJsonParse<ChannelMessageMeta>(row.meta_json, {})
      if (meta.kind === 'approval' && meta.approvalId === approvalId) {
        meta.status = status
        const nextMetaJson = JSON.stringify(meta)
        const pu = createSqlParams(driver.dialect)
        await executeNativeOrFallback(
          driver,
          `UPDATE channel_messages SET meta_json = ${pu.add(nextMetaJson)} WHERE id = ${pu.add(row.id)}`,
          pu.params,
        )
        const pCh = createSqlParams(driver.dialect)
        const ch = await queryOneNativeOrFallback<ChannelRow>(
          driver,
          `SELECT * FROM channels WHERE id = ${pCh.add(channelId)}`,
          pCh.params,
        )
        const updated = await this.hydrateMessageAsync({ ...row, meta_json: nextMetaJson }, undefined, ch?.workspace_id ?? workspaceId)
        if (ch) {
          this.access.broadcastToAccounts([targetAccountId || row.ephemeral_to], ch.workspace_id, 'channel/message-updated', {
            message: updated,
          })
        }
        break
      }
    }
  }

  async defaultNameForChannelAsync(channelId: string, workspaceId?: string): Promise<string> {
    const rows = await this.loadMemberRowsAsync(channelId, workspaceId)
    const humanNames: string[] = []
    const agentNames: string[] = []
    for (const r of rows) {
      if (r.member_type === 'agent') {
        agentNames.push((await this.agentMetaAsync(r.member_id)).name)
      } else {
        humanNames.push(await this.accountLabelAsync(r.member_id, workspaceId))
      }
    }
    return buildDefaultChannelName(humanNames, agentNames)
  }

  async syncChannelToAgentAsync(
    channelId: string,
    agentId: string,
    messageId?: string,
  ): Promise<{ ok: true; agentId: string; syncedText: string }> {
    const { accountId } = this.access.currentActorIds()
    const row = await this.requireChannelRowAsync(channelId, accountId)
    const cleanAgentId = String(agentId ?? '').trim()
    if (!cleanAgentId) throw new Error('Agent ID 不能为空')
    const meta = await this.agentMetaAsync(cleanAgentId)
    const isOwner = accountId === 'local' || meta.ownerAccountId === 'local' || meta.ownerAccountId === accountId
    if (!isOwner) {
      throw new Error('permission denied: 仅 Agent 归属人可将群聊结论同步回自己的 Agent')
    }

    const driver = this.wsDriver(row.workspace_id)
    let noteBody = ''
    const cleanMsgId = String(messageId ?? '').trim()
    if (cleanMsgId) {
      const p = createSqlParams(driver.dialect)
      const target = await queryOneNativeOrFallback<MessageRow>(
        driver,
        `SELECT * FROM channel_messages WHERE id = ${p.add(cleanMsgId)} AND channel_id = ${p.add(channelId)} AND ephemeral_to = ''`,
        p.params,
      )
      if (!target) throw new Error('未找到对应的群聊消息')
      const speaker =
        target.sender_type === 'agent'
          ? (await this.agentMetaAsync(target.sender_id)).name
          : target.sender_type === 'account'
            ? await this.accountLabelAsync(target.sender_id, row.workspace_id)
            : '系统'
      noteBody = `[来自聊天「#${row.name}」的同步结论 · ${speaker}]\n${target.text.trim()}`
    } else {
      const p = createSqlParams(driver.dialect)
      const recent = await queryNativeOrFallback<MessageRow>(
        driver,
        `SELECT * FROM (
           SELECT * FROM channel_messages
           WHERE channel_id = ${p.add(channelId)} AND ephemeral_to = '' AND sender_type IN ('account', 'agent')
           ORDER BY seq DESC LIMIT 10
         ) AS sub ORDER BY seq ASC`,
        p.params,
      )
      if (recent.length === 0) throw new Error('当前聊天暂无可同步的消息')
      const lines: string[] = []
      for (const m of recent) {
        const speaker =
          m.sender_type === 'agent'
            ? (await this.agentMetaAsync(m.sender_id)).name
            : await this.accountLabelAsync(m.sender_id, row.workspace_id)
        lines.push(`- ${speaker}: ${m.text.replace(/\s+/g, ' ').trim().slice(0, 220)}`)
      }
      noteBody = `[来自聊天「#${row.name}」的手动同步摘要]\n${lines.join('\n')}`
    }

    const sessions = this.access.ctx.sessions as
      | { append?: (id: string, body: { type: 'user/message'; text: string; kind: 'inject' }) => Promise<unknown> }
      | undefined
    if (typeof sessions?.append !== 'function') {
      throw new Error('当前环境不支持写回代理会话')
    }
    await sessions.append(cleanAgentId, {
      type: 'user/message',
      text: noteBody,
      kind: 'inject',
    })
    return { ok: true, agentId: cleanAgentId, syncedText: noteBody }
  }

  async summarizeChannelAsync(
    channelId: string,
    resolveLlmClient: ChannelLlmResolver,
    opts?: { unreadOnly?: boolean },
  ): Promise<{ summary: string; messageCount: number; scopeLabel: string }> {
    const { accountId } = this.access.currentActorIds()
    const ch = await this.requireChannelRowAsync(channelId, accountId)
    const driver = this.wsDriver(ch.workspace_id)
    const pm = createSqlParams(driver.dialect)
    const memberRow = await queryOneNativeOrFallback<{ last_read_seq?: number }>(
      driver,
      `SELECT last_read_seq FROM channel_members WHERE channel_id = ${pm.add(channelId)} AND member_type = 'account' AND member_id = ${pm.add(accountId)}`,
      pm.params,
    )
    const lastReadSeq = Number(memberRow?.last_read_seq ?? 0)
    let rows: MessageRow[] = []
    let scopeLabel = '近期消息'
    if (opts?.unreadOnly && lastReadSeq > 0) {
      const pu = createSqlParams(driver.dialect)
      rows = await queryNativeOrFallback<MessageRow>(
        driver,
        `SELECT * FROM channel_messages
         WHERE channel_id = ${pu.add(channelId)} AND ephemeral_to = '' AND deleted_at = 0 AND seq > ${pu.add(lastReadSeq)}
         ORDER BY seq ASC LIMIT 40`,
        pu.params,
      )
      if (rows.length > 0) scopeLabel = '未读消息'
    }
    if (rows.length === 0) {
      const pr = createSqlParams(driver.dialect)
      rows = await queryNativeOrFallback<MessageRow>(
        driver,
        `SELECT * FROM (
           SELECT * FROM channel_messages
           WHERE channel_id = ${pr.add(channelId)} AND ephemeral_to = '' AND deleted_at = 0
           ORDER BY seq DESC LIMIT 30
         ) AS sub ORDER BY seq ASC`,
        pr.params,
      )
    }
    if (rows.length === 0) {
      return { summary: '当前聊天暂无可总结的消息。', messageCount: 0, scopeLabel }
    }
    const speakers: string[] = []
    for (const r of rows) {
      const rMeta = safeJsonParse<ChannelMessageMeta>(r.meta_json, {})
      if (r.sender_type === 'agent') speakers.push((await this.agentMetaAsync(r.sender_id)).name)
      else if (r.sender_type === 'account') speakers.push(await this.accountLabelAsync(r.sender_id, ch.workspace_id))
      else if (r.sender_type === 'webhook') speakers.push(this.access.webhookLabel(r.sender_id, rMeta.webhookName))
      else speakers.push('系统')
    }
    const viewerName = await this.accountLabelAsync(accountId, ch.workspace_id)
    const transcript = rows
      .map((r, idx) => {
        const threadTag = r.thread_root_id ? '[话题回复] ' : ''
        return `- ${threadTag}${speakers[idx]}: ${r.text.replace(/\s+/g, ' ').trim().slice(0, 260)}`
      })
      .join('\n')

    try {
      const llm = resolveLlmClient('', accountId, accountId)
      const res = await llm.chat(
        [
          {
            role: 'system',
            content: `你是 BIU 聊天总结助手。请为「${viewerName}」总结聊天「#${ch.name}」的${scopeLabel}，输出简洁清晰的 Markdown，包含：\n1. 核心结论与进展\n2. 待办与负责人\n3. 与「${viewerName}」直接相关或被 @ 提及的事项（如有）。`,
          },
          { role: 'user', content: transcript },
        ],
        [],
      )
      const raw = String(res?.content ?? '').trim()
      if (raw && !raw.startsWith('未配置 API Key')) {
        return { summary: raw, messageCount: rows.length, scopeLabel }
      }
    } catch {
      /* fallback below */
    }
    const offset = Math.max(0, rows.length - 8)
    const fallbackLines = rows.slice(offset).map((r, i) => {
      return `- **${speakers[offset + i]}**：${r.text.replace(/\s+/g, ' ').trim().slice(0, 140) || '[附件]'}`
    })
    return {
      summary: `### #${ch.name} · ${scopeLabel}摘要（共 ${rows.length} 条）\n\n${fallbackLines.join('\n')}`,
      messageCount: rows.length,
      scopeLabel,
    }
  }

  async autoNameChannelAsync(channelId: string, resolveLlmClient: ChannelLlmResolver): Promise<ChannelSummary> {
    const { accountId } = this.access.currentActorIds()
    const row = await this.requireChannelRowAsync(channelId, accountId)
    if (row.kind === 'dm') return this.toSummaryAsync(row, accountId)
    const driver = this.wsDriver(row.workspace_id)
    const p = createSqlParams(driver.dialect)
    const msgs = await queryNativeOrFallback<{ sender_type: string; sender_id: string; text: string }>(
      driver,
      `SELECT sender_type, sender_id, text FROM channel_messages
       WHERE channel_id = ${p.add(channelId)} AND ephemeral_to = '' AND sender_type IN ('account', 'agent')
       ORDER BY seq ASC LIMIT 12`,
      p.params,
    )
    if (msgs.length === 0) {
      const fallback = await this.defaultNameForChannelAsync(channelId, row.workspace_id)
      return this.applyChannelAutoNameAsync(channelId, row, accountId, fallback)
    }

    const lines: string[] = []
    for (const m of msgs) {
      const who =
        m.sender_type === 'agent'
          ? (await this.agentMetaAsync(m.sender_id)).name
          : await this.accountLabelAsync(m.sender_id, row.workspace_id)
      lines.push(`${who}: ${m.text.slice(0, 200)}`)
    }
    const transcript = lines.join('\n')

    const fallbackFromText = async () => {
      const first = msgs.find((m) => m.text.trim())?.text ?? ''
      const stripped = first
        .replace(/@[^\s@]+/g, ' ')
        .replace(/[`*_#>\[\]()]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (!stripped) return this.defaultNameForChannelAsync(channelId, row.workspace_id)
      return stripped.length > 16 ? `${stripped.slice(0, 16)}…` : stripped
    }

    let generated = ''
    try {
      const llm = resolveLlmClient('', accountId, accountId)
      const res = await llm.chat(
        [
          {
            role: 'system',
            content:
              '你是聊天命名助手。请根据聊天记录生成一个简短准确的中文标题（4到12个字），不要加引号、书名号或多余解释，只输出标题本身。',
          },
          { role: 'user', content: transcript },
        ],
        [],
      )
      const raw = String(res?.content ?? '')
        .split(/\r?\n/)[0]
        ?.replace(/^[\s"'「」『』《》【】#*-]+|[\s"'「」『』《》【】。，,.!?！？]+$/g, '')
        .trim()
      if (raw && !raw.startsWith('未配置 API Key')) {
        generated = raw.slice(0, 24)
      }
    } catch {
      /* fallback below */
    }

    const nextName = generated || (await fallbackFromText())
    return this.applyChannelAutoNameAsync(channelId, row, accountId, nextName)
  }

  private async applyChannelAutoNameAsync(
    channelId: string,
    row: ChannelRow,
    accountId: string,
    nextName: string,
  ): Promise<ChannelSummary> {
    const clean = nextName.trim().slice(0, 80)
    if (!clean || clean === row.name) return this.toSummaryAsync(row, accountId)
    const driver = this.wsDriver(row.workspace_id)
    const now = Date.now()
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `UPDATE channels SET name = ${p.add(clean)}, updated_at = ${p.add(now)} WHERE id = ${p.add(channelId)}`,
      p.params,
    )
    const updatedRow = await this.requireChannelRowAsync(channelId, accountId, row.workspace_id)
    const updated = await this.toSummaryAsync(updatedRow, accountId)
    await this.broadcastToChannelAsync(channelId, row.workspace_id, 'channel/updated', { channel: updated })
    return updated
  }

  async shouldAutoNameChannelAsync(channelId: string, row: ChannelRow): Promise<boolean> {
    if (row.kind === 'dm') return false
    const driver = this.wsDriver(row.workspace_id)
    const p = createSqlParams(driver.dialect)
    const countRow = await queryOneNativeOrFallback<{ cnt?: number }>(
      driver,
      `SELECT COUNT(*) AS cnt FROM channel_messages WHERE channel_id = ${p.add(channelId)} AND ephemeral_to = '' AND sender_type IN ('account', 'agent')`,
      p.params,
    )
    if (Number(countRow?.cnt ?? 0) < 2) return false
    const expectedDefault = await this.defaultNameForChannelAsync(channelId, row.workspace_id)
    return row.name === expectedDefault
  }

  async buildChannelSummariesForViewersAsync(
    ch: ChannelRow,
    viewerAccountIds: string[],
  ): Promise<Map<string, ChannelSummary>> {
    const unique = [...new Set(viewerAccountIds.filter(Boolean))]
    const out = new Map<string, ChannelSummary>()
    if (unique.length === 0) return out
    const memberRows = await this.loadMemberRowsAsync(ch.id, ch.workspace_id)
    const profiles = new Map<string, ChannelProfile>()
    for (const accId of unique) {
      out.set(accId, await this.toSummaryAsync(ch, accId, memberRows, profiles))
    }
    return out
  }
}
