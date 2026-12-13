import {
  buildDefaultChannelName,
  type ChannelAgentContextMode,
  type ChannelMemberRole,
  type ChannelMemberType,
  type ChannelMemberView,
} from '../shared/channel-types.ts'
import type { ChannelAccessHelper } from './channel-access.ts'
import { runInImmediateTransaction, type ChannelDbHandle } from './channel-db.ts'
import {
  isWorkspaceDefaultRow,
  normalizeAgentContextMode,
  type AgentMeta,
  type ChannelProfile,
  type ChannelRow,
  type MemberRow,
  type MessageRow,
} from './channel-types.ts'

export type ChannelMembersCallbacks = {
  abortAgentQueue: (channelId: string, agentId: string) => void
  broadcastChannelSummaryPerViewer: (ch: ChannelRow, accountIds?: string[]) => void
}

/** Member repository: queries, view mapping, mutations, agent sync, and deleted/departed member pruning. */
export class ChannelMembersRepo {
  constructor(
    private readonly dbHandle: ChannelDbHandle,
    private readonly access: ChannelAccessHelper,
    private readonly callbacks: ChannelMembersCallbacks,
  ) {}

  private invalidateWorkspaceAuthz(workspaceId?: string) {
    const auth = this.access.accountStore()?.authorization as
      | { invalidateWorkspace?: (workspaceId: string) => void; invalidateAll?: () => void }
      | undefined
    const ws = String(workspaceId ?? '').trim()
    if (ws && typeof auth?.invalidateWorkspace === 'function') {
      auth.invalidateWorkspace(ws)
    } else {
      auth?.invalidateAll?.()
    }
  }

  private deletedAgentIdSet(): Set<string> | null {
    try {
      const rows = this.dbHandle
        .db()
        .prepare(`SELECT record_id FROM record_meta WHERE collection = '/agents' AND deleted_at IS NOT NULL`)
        .all() as Array<{ record_id?: string }>
      const out = new Set<string>()
      for (const r of rows) {
        if (r.record_id) out.add(r.record_id)
      }
      return out
    } catch {
      return null
    }
  }

  private isAgentDeleted(agentId: string, deletedSet?: Set<string> | null): boolean {
    const cleanId = String(agentId ?? '').trim()
    if (!cleanId) return true
    if (deletedSet !== undefined) {
      if (deletedSet?.has(cleanId)) return true
    } else {
      try {
        const row = this.dbHandle
          .db()
          .prepare(`SELECT deleted_at FROM record_meta WHERE collection = '/agents' AND record_id = ? LIMIT 1`)
          .get(cleanId) as { deleted_at?: number | null } | undefined
        if (row && row.deleted_at != null) return true
      } catch {
        /* record_meta may not exist in minimal test db */
      }
    }
    if (typeof this.access.ctx.sessions?.peekSummary === 'function') {
      if (!this.access.ctx.sessions.peekSummary(cleanId)) return true
    }
    return false
  }

  pruneDeletedAgents(channelId?: string): string[] {
    const db = this.dbHandle.db()
    const rows = (channelId
      ? db
          .prepare(`SELECT channel_id, member_id FROM channel_members WHERE channel_id = ? AND member_type = 'agent'`)
          .all(channelId)
      : db
          .prepare(`SELECT channel_id, member_id FROM channel_members WHERE member_type = 'agent'`)
          .all()) as Array<{ channel_id: string; member_id: string }>
    if (!rows.length) return []

    const deletedSet = this.deletedAgentIdSet()
    const removedByChannel = new Map<string, string[]>()
    for (const row of rows) {
      if (!this.isAgentDeleted(row.member_id, deletedSet)) continue
      const list = removedByChannel.get(row.channel_id) ?? []
      list.push(row.member_id)
      removedByChannel.set(row.channel_id, list)
    }
    if (!removedByChannel.size) return []

    const prunedIds: string[] = []
    for (const [chId, agentIds] of removedByChannel.entries()) {
      for (const agentId of agentIds) {
        this.callbacks.abortAgentQueue(chId, agentId)
        db.prepare(`DELETE FROM channel_members WHERE channel_id = ? AND member_type = 'agent' AND member_id = ?`).run(
          chId,
          agentId,
        )
        prunedIds.push(agentId)
      }
      const chRow = db
        .prepare(`SELECT workspace_id FROM channels WHERE id = ?`)
        .get(chId) as { workspace_id?: string } | undefined
      const workspaceId = chRow?.workspace_id || ''
      const members = this.listMembers(chId, 'local', workspaceId, true)
      this.access.broadcastToChannel(chId, workspaceId, 'channel/members', { channelId: chId, members })
    }
    return prunedIds
  }

  pruneRemovedWorkspaceMembers(opts?: { channelId?: string; workspaceId?: string; accountId?: string }): string[] {
    return this.pruneRemovedWorkspaceMembersInternal(opts).prunedAccountIds
  }

  pruneRemovedWorkspaceMembersInternal(opts?: {
    channelId?: string
    workspaceId?: string
    accountId?: string
  }): { prunedAccountIds: string[]; affectedChannelIds: string[] } {
    const store = this.access.accountStore()
    if (!store?.isMember) return { prunedAccountIds: [], affectedChannelIds: [] }

    const clauses = [
      `cm.member_type = 'account'`,
      `cm.member_id != 'local'`,
      `c.workspace_id != ''`,
      `COALESCE(c.kind, 'channel') != 'dm'`,
    ]
    const params: string[] = []
    if (opts?.channelId) {
      clauses.push(`c.id = ?`)
      params.push(opts.channelId)
    }
    if (opts?.workspaceId) {
      clauses.push(`c.workspace_id = ?`)
      params.push(opts.workspaceId)
    }
    if (opts?.accountId) {
      clauses.push(`cm.member_id = ?`)
      params.push(opts.accountId)
    }

    const db = this.dbHandle.db()
    const rows = db
      .prepare(
        `SELECT cm.channel_id, cm.member_id, c.workspace_id, c.created_by
         FROM channel_members cm
         JOIN channels c ON c.id = cm.channel_id
         WHERE ${clauses.join(' AND ')}`,
      )
      .all(...params) as Array<{
      channel_id: string
      member_id: string
      workspace_id: string
      created_by: string
    }>
    if (!rows.length) return { prunedAccountIds: [], affectedChannelIds: [] }

    // Cross-check workspace_members table directly (when populated) so legacy/external SQL deletions
    // are healed even if CollabStore.memberRoleCache still holds a cached role.
    const sqlMembersByWs = new Map<string, Set<string>>()
    const distinctWsIds = [...new Set(rows.map((r) => r.workspace_id))]
    try {
      const wsPh = distinctWsIds.map(() => '?').join(', ')
      const wsRows = db
        .prepare(`SELECT workspace_id, account_id FROM workspace_members WHERE workspace_id IN (${wsPh})`)
        .all(...distinctWsIds) as Array<{ workspace_id: string; account_id: string }>
      for (const wr of wsRows) {
        let set = sqlMembersByWs.get(wr.workspace_id)
        if (!set) {
          set = new Set<string>()
          sqlMembersByWs.set(wr.workspace_id, set)
        }
        set.add(wr.account_id)
      }
    } catch {
      /* workspace_members table absent in isolated tests */
    }

    const removedByChannel = new Map<string, { workspaceId: string; createdBy: string; accountIds: string[] }>()
    for (const row of rows) {
      const sqlWsMembers = sqlMembersByWs.get(row.workspace_id)
      const isStillMember =
        store.isMember(row.member_id, row.workspace_id) &&
        (!sqlWsMembers || sqlWsMembers.has(row.member_id))
      if (isStillMember) continue
      const entry = removedByChannel.get(row.channel_id) ?? {
        workspaceId: row.workspace_id,
        createdBy: row.created_by,
        accountIds: [],
      }
      entry.accountIds.push(row.member_id)
      removedByChannel.set(row.channel_id, entry)
    }
    if (!removedByChannel.size) return { prunedAccountIds: [], affectedChannelIds: [] }

    const delMember = db.prepare(
      `DELETE FROM channel_members WHERE channel_id = ? AND member_type = 'account' AND member_id = ?`,
    )
    const delFollow = db.prepare(
      `DELETE FROM channel_thread_follows WHERE channel_id = ? AND account_id = ?`,
    )
    const nextOwnerStmt = db.prepare(
      `SELECT member_id FROM channel_members
       WHERE channel_id = ? AND member_type = 'account'
       ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END ASC, added_at ASC, member_type ASC, member_id ASC
       LIMIT 1`,
    )
    const updateCreator = db.prepare(`UPDATE channels SET created_by = ? WHERE id = ?`)
    const promoteOwner = db.prepare(
      `UPDATE channel_members SET role = 'owner' WHERE channel_id = ? AND member_type = 'account' AND member_id = ?`,
    )

    const prunedAccountIds: string[] = []
    const affectedChannelIds: string[] = []
    runInImmediateTransaction(db, () => {
      for (const [chId, info] of removedByChannel.entries()) {
        for (const accId of info.accountIds) {
          delMember.run(chId, accId)
          try {
            delFollow.run(chId, accId)
          } catch {
            /* ignore if channel_thread_follows absent */
          }
          prunedAccountIds.push(accId)
        }
        if (info.createdBy && info.accountIds.includes(info.createdBy)) {
          const nextMember = nextOwnerStmt.get(chId) as { member_id?: string } | undefined
          if (nextMember?.member_id) {
            updateCreator.run(nextMember.member_id, chId)
            promoteOwner.run(chId, nextMember.member_id)
          }
        }
        affectedChannelIds.push(chId)
      }
    })

    const affectedWorkspaces = new Set<string>()
    for (const info of removedByChannel.values()) {
      if (info.workspaceId) affectedWorkspaces.add(info.workspaceId)
    }
    if (affectedWorkspaces.size > 0) {
      for (const ws of affectedWorkspaces) this.invalidateWorkspaceAuthz(ws)
    } else {
      this.invalidateWorkspaceAuthz()
    }

    for (const [chId, info] of removedByChannel.entries()) {
      const chRow = db.prepare(`SELECT * FROM channels WHERE id = ?`).get(chId) as ChannelRow | undefined
      if (!chRow) continue
      this.broadcastChannelMembersPerViewer(chRow)
      this.callbacks.broadcastChannelSummaryPerViewer(chRow)
      this.access.broadcastToAccounts(info.accountIds, chRow.workspace_id, 'channel/deleted', { id: chId })
    }
    return { prunedAccountIds, affectedChannelIds }
  }

  broadcastChannelMembersPerViewer(ch: ChannelRow, accountIds?: string[]) {
    if (!this.access.hasBroadcastSink()) return
    const targets =
      accountIds ??
      this.access.channelHumanAccountIds(ch.id, ch.workspace_id, ch.access_mode === 'workspace')
    const hasRealAccounts = targets.some((id) => id && id !== 'local')
    if (!hasRealAccounts) {
      const members = this.listMembers(ch.id, 'local', ch.workspace_id, true)
      this.access.broadcastWorkspace('channel/members', { channelId: ch.id, members }, ch.workspace_id, '')
      return
    }
    const reachable = this.access.filterReachableRealAccounts(targets)
    if (reachable.length === 0) return
    const rows = this.loadMemberRows(ch.id, true)
    const baseMembers = this.mapMemberRows(rows, '', ch.workspace_id)
    for (const accId of reachable) {
      const members = baseMembers.map((m) => ({
        ...m,
        isOwn:
          m.memberType === 'agent'
            ? m.ownerAccountId === accId || m.ownerAccountId === 'local'
            : m.memberId === accId,
      }))
      this.access.broadcastAccount(accId, 'channel/members', { channelId: ch.id, members })
    }
  }

  defaultNameForChannel(channelId: string, workspaceId?: string): string {
    const rows = this.dbHandle
      .db()
      .prepare(
        `SELECT member_type, member_id FROM channel_members
         WHERE channel_id = ?
         ORDER BY CASE WHEN role = 'owner' THEN 0 ELSE 1 END ASC, added_at ASC, member_type ASC, member_id ASC`,
      )
      .all(channelId) as Array<{ member_type: string; member_id: string }>
    const humans: string[] = []
    const agents: string[] = []
    for (const r of rows) {
      if (r.member_type === 'account') humans.push(this.access.accountLabel(r.member_id, workspaceId))
      else if (r.member_type === 'agent') agents.push(this.access.agentMeta(r.member_id).name)
    }
    return buildDefaultChannelName(humans, agents)
  }

  addMember(
    channelId: string,
    memberType: ChannelMemberType,
    memberId: string,
    contextMode: ChannelAgentContextMode = 'summary',
  ): ChannelMemberView[] {
    const { accountId } = this.access.currentActorIds()
    const row = this.access.requireChannelRow(channelId, accountId)
    const cleanId = String(memberId ?? '').trim()
    if (!cleanId) throw new Error('成员 ID 不能为空')

    if (memberType === 'account') {
      if (row.kind === 'dm') {
        throw new Error('1v1 私聊不支持添加新成员，请新建群聊')
      }
      if (row.workspace_id && accountId !== 'local') {
        const store = this.access.accountStore()
        if (store?.isMember && !store.isMember(cleanId, row.workspace_id)) {
          throw new Error('permission denied: 该用户不是当前空间成员')
        }
      }
    } else {
      const meta = this.access.agentMeta(cleanId)
      if (accountId !== 'local' && meta.ownerAccountId !== 'local' && meta.ownerAccountId !== accountId) {
        throw new Error('permission denied: 只能将自己创建的 Agent 拉入群聊')
      }
    }

    const now = Date.now()
    const safeMode = normalizeAgentContextMode(contextMode)
    const db = this.dbHandle.db()
    db.prepare(
      `INSERT INTO channel_members (channel_id, member_type, member_id, role, context_mode, added_by, added_at)
       VALUES (?, ?, ?, 'member', ?, ?, ?)
       ON CONFLICT(channel_id, member_type, member_id) DO UPDATE SET hidden_at = 0`,
    ).run(channelId, memberType, cleanId, safeMode, accountId, now)
    db.prepare(`UPDATE channels SET updated_at = ? WHERE id = ?`).run(now, channelId)

    const members = this.listMembers(channelId, accountId, row.workspace_id)
    this.access.broadcastToChannel(channelId, row.workspace_id, 'channel/members', { channelId, members })
    if (memberType === 'account') {
      this.invalidateWorkspaceAuthz(row.workspace_id)
      this.callbacks.broadcastChannelSummaryPerViewer(row)
    }
    return members
  }

  addMembers(
    channelId: string,
    memberType: ChannelMemberType,
    memberIds: string[],
    contextMode: ChannelAgentContextMode = 'summary',
  ): {
    members: ChannelMemberView[]
    addedIds: string[]
    skippedExistingIds: string[]
    skippedForbiddenIds: string[]
  } {
    const { accountId } = this.access.currentActorIds()
    const row = this.access.requireChannelRow(channelId, accountId)
    if (memberType === 'account' && row.kind === 'dm') {
      throw new Error('1v1 私聊不支持添加新成员，请新建群聊')
    }
    const uniqueIds = [...new Set((memberIds ?? []).map((id) => String(id ?? '').trim()).filter(Boolean))]
    if (uniqueIds.length === 0) {
      return {
        members: this.listMembers(channelId, accountId, row.workspace_id),
        addedIds: [],
        skippedExistingIds: [],
        skippedForbiddenIds: [],
      }
    }

    const db = this.dbHandle.db()
    const existingRows = db
      .prepare(
        `SELECT member_id FROM channel_members
         WHERE channel_id = ? AND member_type = ? AND hidden_at = 0`,
      )
      .all(channelId, memberType) as Array<{ member_id: string }>
    const existingSet = new Set(existingRows.map((r) => r.member_id))

    const addedIds: string[] = []
    const skippedExistingIds: string[] = []
    const skippedForbiddenIds: string[] = []
    const now = Date.now()
    const safeMode = normalizeAgentContextMode(contextMode)
    const store = memberType === 'account' ? this.access.accountStore() : undefined
    const upsertStmt = db.prepare(
      `INSERT INTO channel_members (channel_id, member_type, member_id, role, context_mode, added_by, added_at)
       VALUES (?, ?, ?, 'member', ?, ?, ?)
       ON CONFLICT(channel_id, member_type, member_id) DO UPDATE SET hidden_at = 0`,
    )

    for (const cleanId of uniqueIds) {
      if (existingSet.has(cleanId)) {
        skippedExistingIds.push(cleanId)
        continue
      }
      if (memberType === 'account') {
        if (row.workspace_id && accountId !== 'local' && store?.isMember && !store.isMember(cleanId, row.workspace_id)) {
          skippedForbiddenIds.push(cleanId)
          continue
        }
      } else {
        const meta = this.access.agentMeta(cleanId)
        if (accountId !== 'local' && meta.ownerAccountId !== 'local' && meta.ownerAccountId !== accountId) {
          skippedForbiddenIds.push(cleanId)
          continue
        }
      }
      upsertStmt.run(channelId, memberType, cleanId, safeMode, accountId, now)
      existingSet.add(cleanId)
      addedIds.push(cleanId)
    }

    if (addedIds.length > 0) {
      db.prepare(`UPDATE channels SET updated_at = ? WHERE id = ?`).run(now, channelId)
    }

    const members = this.listMembers(channelId, accountId, row.workspace_id)
    if (addedIds.length > 0) {
      this.access.broadcastToChannel(channelId, row.workspace_id, 'channel/members', { channelId, members })
      if (memberType === 'account') {
        this.invalidateWorkspaceAuthz(row.workspace_id)
        this.callbacks.broadcastChannelSummaryPerViewer(row)
      }
    }
    return { members, addedIds, skippedExistingIds, skippedForbiddenIds }
  }

  updateAgentContextMode(channelId: string, agentId: string, contextMode: ChannelAgentContextMode): ChannelMemberView[] {
    const { accountId } = this.access.currentActorIds()
    const row = this.access.requireChannelRow(channelId, accountId)
    const cleanId = String(agentId ?? '').trim()
    if (!cleanId) throw new Error('Agent ID 不能为空')
    const db = this.dbHandle.db()
    const existing = db
      .prepare(`SELECT * FROM channel_members WHERE channel_id = ? AND member_type = 'agent' AND member_id = ?`)
      .get(channelId, cleanId) as MemberRow | undefined
    if (!existing) throw new Error('该 Agent 不在当前群聊中')
    const meta = this.access.agentMeta(cleanId)
    const isOwner = accountId === 'local' || meta.ownerAccountId === 'local' || meta.ownerAccountId === accountId
    if (!isOwner) {
      throw new Error('permission denied: 仅 Agent 归属人可修改该 Agent 的上下文共享模式')
    }
    const safeMode = normalizeAgentContextMode(contextMode)
    db.prepare(`UPDATE channel_members SET context_mode = ? WHERE channel_id = ? AND member_type = 'agent' AND member_id = ?`).run(
      safeMode,
      channelId,
      cleanId,
    )
    const members = this.listMembers(channelId, accountId, row.workspace_id)
    this.access.broadcastToChannel(channelId, row.workspace_id, 'channel/members', { channelId, members })
    return members
  }

  async syncChannelToAgent(
    channelId: string,
    agentId: string,
    messageId?: string,
  ): Promise<{ ok: true; agentId: string; syncedText: string }> {
    const { accountId } = this.access.currentActorIds()
    const row = this.access.requireChannelRow(channelId, accountId)
    const cleanAgentId = String(agentId ?? '').trim()
    if (!cleanAgentId) throw new Error('Agent ID 不能为空')
    const meta = this.access.agentMeta(cleanAgentId)
    const isOwner = accountId === 'local' || meta.ownerAccountId === 'local' || meta.ownerAccountId === accountId
    if (!isOwner) {
      throw new Error('permission denied: 仅 Agent 归属人可将群聊结论同步回自己的 Agent')
    }

    const db = this.dbHandle.db()
    let noteBody = ''
    const cleanMsgId = String(messageId ?? '').trim()
    if (cleanMsgId) {
      const target = db
        .prepare(`SELECT * FROM channel_messages WHERE id = ? AND channel_id = ? AND ephemeral_to = ''`)
        .get(cleanMsgId, channelId) as MessageRow | undefined
      if (!target) throw new Error('未找到对应的群聊消息')
      const speaker =
        target.sender_type === 'agent'
          ? this.access.agentMeta(target.sender_id).name
          : target.sender_type === 'account'
            ? this.access.accountLabel(target.sender_id, row.workspace_id)
            : '系统'
      noteBody = `[来自聊天「#${row.name}」的同步结论 · ${speaker}]\n${target.text.trim()}`
    } else {
      const recent = db
        .prepare(
          `SELECT * FROM (
             SELECT * FROM channel_messages
             WHERE channel_id = ? AND ephemeral_to = '' AND sender_type IN ('account', 'agent')
             ORDER BY seq DESC LIMIT 10
           ) AS sub ORDER BY seq ASC`,
        )
        .all(channelId) as MessageRow[]
      if (recent.length === 0) throw new Error('当前聊天暂无可同步的消息')
      const lines = recent.map((m) => {
        const speaker =
          m.sender_type === 'agent'
            ? this.access.agentMeta(m.sender_id).name
            : this.access.accountLabel(m.sender_id, row.workspace_id)
        return `- ${speaker}: ${m.text.replace(/\s+/g, ' ').trim().slice(0, 220)}`
      })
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

  removeMember(channelId: string, memberType: ChannelMemberType, memberId: string): ChannelMemberView[] {
    const { accountId } = this.access.currentActorIds()
    const row = this.access.requireChannelRow(channelId, accountId)
    const cleanId = String(memberId ?? '').trim()
    if (memberType === 'account') {
      if (isWorkspaceDefaultRow(row) && this.access.isInternalWorkspaceMember(cleanId, row.workspace_id)) {
        throw new Error('空间群默认包含全部空间成员，不可移除空间成员')
      }
      const selfLeave = cleanId === accountId
      if (!selfLeave && !this.access.canManageChannel(row, accountId)) {
        throw new Error('permission denied: 仅群主或管理员可移除成员')
      }
      if (row.created_by === cleanId && !selfLeave) {
        throw new Error('不能移除群主')
      }
    } else {
      const meta = this.access.agentMeta(cleanId)
      const isAgentOwner = accountId === 'local' || meta.ownerAccountId === accountId
      if (!isAgentOwner && !this.access.canManageChannel(row, accountId)) {
        throw new Error('permission denied: 仅 Agent 归属人或群主可移除该 Agent')
      }
      this.callbacks.abortAgentQueue(channelId, cleanId)
    }
    const db = this.dbHandle.db()
    db.prepare(`DELETE FROM channel_members WHERE channel_id = ? AND member_type = ? AND member_id = ?`).run(
      channelId,
      memberType,
      cleanId,
    )
    if (memberType === 'agent') {
      db.prepare(
        `UPDATE channel_webhooks SET auto_trigger_agent_id = '', updated_at = ?
         WHERE channel_id = ? AND auto_trigger_agent_id = ?`,
      ).run(Date.now(), channelId, cleanId)
    }
    const members = this.listMembers(channelId, accountId)
    this.access.broadcastToChannel(channelId, row.workspace_id, 'channel/members', { channelId, members })
    if (memberType === 'account') {
      this.invalidateWorkspaceAuthz(row.workspace_id)
      if (row.access_mode === 'private' || !this.access.isInternalWorkspaceMember(cleanId, row.workspace_id)) {
        this.access.broadcastToAccounts([cleanId], row.workspace_id, 'channel/deleted', { id: channelId })
      }
      this.callbacks.broadcastChannelSummaryPerViewer(row)
    }
    return members
  }

  mapMemberRows(
    rows: MemberRow[],
    viewerAccountId: string,
    channelWorkspaceId?: string,
    sharedProfiles?: Map<string, ChannelProfile>,
  ): ChannelMemberView[] {
    const accountIds = new Set<string>()
    const agentMetaById = new Map<string, AgentMeta>()
    for (const row of rows) {
      if (row.member_type === 'agent') {
        const meta = this.access.agentMeta(row.member_id)
        agentMetaById.set(row.member_id, meta)
        if (meta.ownerAccountId) accountIds.add(meta.ownerAccountId)
      } else {
        accountIds.add(row.member_id)
      }
    }
    const profiles = this.access.resolveAccountProfiles(accountIds, channelWorkspaceId, sharedProfiles)
    return rows.map((row) => {
      if (row.member_type === 'agent') {
        const meta = agentMetaById.get(row.member_id) ?? this.access.agentMeta(row.member_id)
        return {
          channelId: row.channel_id,
          memberType: 'agent',
          memberId: row.member_id,
          role: (row.role as ChannelMemberRole) || 'member',
          addedBy: row.added_by,
          addedAt: row.added_at,
          name: meta.name,
          ...(meta.mascot ? { mascot: meta.mascot } : {}),
          ownerAccountId: meta.ownerAccountId,
          ownerName: profiles.get(meta.ownerAccountId)?.name ?? this.access.accountLabel(meta.ownerAccountId, channelWorkspaceId),
          systemPrompt: meta.systemPrompt.slice(0, 300),
          model: meta.model,
          contextMode: normalizeAgentContextMode(row.context_mode),
          ...(meta.projectName ? { projectName: meta.projectName } : {}),
          isOwn: viewerAccountId === 'local' || meta.ownerAccountId === viewerAccountId || meta.ownerAccountId === 'local',
        }
      }
      const prof = profiles.get(row.member_id)
      const memberAvatar = prof ? prof.avatar : this.access.accountAvatar(row.member_id, channelWorkspaceId)
      return {
        channelId: row.channel_id,
        memberType: 'account',
        memberId: row.member_id,
        role: (row.role as ChannelMemberRole) || 'member',
        addedBy: row.added_by,
        addedAt: row.added_at,
        name: prof?.name ?? this.access.accountLabel(row.member_id, channelWorkspaceId),
        ...(memberAvatar ? { avatar: memberAvatar } : {}),
        isOwn: row.member_id === viewerAccountId,
        lastReadSeq: Number(row.last_read_seq ?? 0),
      }
    })
  }

  loadMemberRows(channelId: string, skipPrune = false): MemberRow[] {
    if (!skipPrune) {
      this.pruneRemovedWorkspaceMembers({ channelId })
    }
    const db = this.dbHandle.db()
    let rows = db
      .prepare(`SELECT * FROM channel_members WHERE channel_id = ? ORDER BY added_at ASC, member_type ASC, member_id ASC`)
      .all(channelId) as MemberRow[]
    if (!skipPrune && rows.some((r) => r.member_type === 'agent')) {
      const pruned = this.pruneDeletedAgents(channelId)
      if (pruned.length > 0) {
        const prunedSet = new Set(pruned)
        rows = rows.filter((r) => !(r.member_type === 'agent' && prunedSet.has(r.member_id)))
      }
    }
    return rows
  }

  listMembers(
    channelId: string,
    viewerAccountId = this.access.currentActorIds().accountId,
    workspaceId?: string,
    skipPrune = false,
  ): ChannelMemberView[] {
    const rows = this.loadMemberRows(channelId, skipPrune)
    const channelWorkspaceId =
      workspaceId ??
      ((this.dbHandle.db().prepare(`SELECT workspace_id FROM channels WHERE id = ?`).get(channelId) as { workspace_id?: string } | undefined)
        ?.workspace_id || undefined)
    return this.mapMemberRows(rows, viewerAccountId, channelWorkspaceId)
  }
}
