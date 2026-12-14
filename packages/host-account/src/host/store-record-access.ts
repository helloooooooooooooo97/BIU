import type { SqlTx } from '@biu/host-runtime/ports'
import { currentAccountId } from '@biu/host-runtime/data-paths'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { ROLE_RANK, type ResourcePolicyInput, type ResourceRole } from './authorization.ts'
import { upsertRecordGrantRowAsync } from './authorization-grants.ts'
import type { StoreCore } from './store-core.ts'
import {
  CollabError,
  isRegisteredBuiltinPlugin,
  type BatchPermissionApplyInput,
  type BatchPermissionApplyResult,
  type BatchPermissionPreviewResult,
  type BatchPermissionSubject,
} from './store-types.ts'
import { isPolicyAgentEditShareAllowed, isPolicyExternalShareAllowed } from './workspace-permissions.ts'

export type RecordAccessDeps = {
  cleanupExternalMembership: (workspaceId: string, accountId: string) => void
  cleanupExternalMembershipAsync?: (workspaceId: string, accountId: string, tx?: SqlTx) => Promise<void>
}

export class RecordAccessStore {
  constructor(
    private readonly core: StoreCore,
    private readonly deps: RecordAccessDeps,
  ) {}

  private get db() {
    return this.core.db
  }

  private get sql() {
    return this.core.sql
  }

  recordIds(workspaceId: string, collection: string) {
    const rows = this.db
      .prepare('SELECT record_id FROM resource_policies WHERE workspace_id = ? AND collection = ?')
      .all(workspaceId, collection) as Array<{ record_id: string }>
    return new Set(rows.map((row) => row.record_id))
  }

  isRecordTakenByOtherWorkspace(workspaceId: string, collection: string, recordId: string): boolean {
    return this.core.isRecordTakenByOtherWorkspace(workspaceId, collection, recordId)
  }

  attach(
    workspaceId: string,
    collection: string,
    recordId: string,
    now = Date.now(),
    policy: ResourcePolicyInput = {},
  ) {
    const ownerId = this.core.getWorkspaceOwnerId(workspaceId)
    if (ownerId === null) throw new CollabError('工作区不存在', 404)
    if (collection === '/plugins' && isRegisteredBuiltinPlugin(recordId)) return
    const caller = currentAccountId()
    const recordOwner = caller || ownerId
    if (this.isRecordTakenByOtherWorkspace(workspaceId, collection, recordId)) {
      throw new CollabError('这条记录已经属于另一个空间', 409)
    }
    if (this.core.hasKnownRecordPolicy(workspaceId, collection, recordId)) {
      return
    }
    if (this.isPolicyRowInReadScope(workspaceId, collection, recordId)) return
    const inserted = this.core.authorization.attach(
      { type: 'account', accountId: recordOwner, workspaceId },
      { type: 'record', workspaceId, collection, recordId },
      policy,
      now,
    )
    this.notePolicyAttachResult(workspaceId, collection, recordId, inserted)
  }

  /** 批量作用域内若该集合策略已被扫描且记录已存在，直接标记已知并跳过冗余写入。 */
  private isPolicyRowInReadScope(workspaceId: string, collection: string, recordId: string): boolean {
    const scoped = this.core.peekScopedCollectionPolicies(workspaceId, collection)
    if (!scoped || !scoped.some((row) => row.record_id === recordId)) return false
    this.core.noteRecordPolicyKnown(workspaceId, collection, recordId)
    return true
  }

  /** 仅在真正插入新策略行时失效跨空间归属缓存；记录已存在时只记为已知。 */
  private notePolicyAttachResult(workspaceId: string, collection: string, recordId: string, inserted: boolean) {
    if (inserted) this.core.noteRecordPolicyAttached(workspaceId, collection, recordId)
    else this.core.noteRecordPolicyKnown(workspaceId, collection, recordId)
  }

  /** 以显式 owner 挂载记录归属与策略（用于 /views 视图创建与默认种子视图懒初始化）。 */
  attachAs(
    workspaceId: string,
    collection: string,
    recordId: string,
    ownerAccountId: string,
    policy: ResourcePolicyInput = {},
    now = Date.now(),
  ) {
    if (!workspaceId || !collection || !recordId) return
    const ownerId = this.core.getWorkspaceOwnerId(workspaceId)
    if (ownerId === null) return
    const recordOwner = ownerAccountId.trim() || ownerId
    if (!recordOwner) return
    if (this.core.hasKnownRecordPolicy(workspaceId, collection, recordId)) {
      return
    }
    if (this.isPolicyRowInReadScope(workspaceId, collection, recordId)) return
    const inserted = this.core.authorization.attach(
      { type: 'account', accountId: recordOwner, workspaceId },
      { type: 'record', workspaceId, collection, recordId },
      policy,
      now,
    )
    this.notePolicyAttachResult(workspaceId, collection, recordId, inserted)
  }

  /** 移除记录在工作区内的归属、策略与定向授权（用于删除视图等硬删场景）。 */
  detachRecord(workspaceId: string, collection: string, recordId: string) {
    if (!workspaceId || !collection || !recordId) return
    this.db
      .prepare('DELETE FROM record_grants WHERE workspace_id = ? AND collection = ? AND record_id = ?')
      .run(workspaceId, collection, recordId)
    this.db
      .prepare('DELETE FROM access_requests WHERE workspace_id = ? AND collection = ? AND record_id = ?')
      .run(workspaceId, collection, recordId)
    this.db
      .prepare('DELETE FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?')
      .run(workspaceId, collection, recordId)
    this.core.noteRecordPolicyDetached(workspaceId, collection, recordId)
    this.core.authorization.invalidate(workspaceId, collection, recordId)
  }

  canReadRecord(collection: string, recordId: string, record?: Record<string, unknown>, actorId?: string) {
    const caller = actorId || currentAccountId()
    const workspaceId = this.core.activeWorkspaceId()
    if (getRuntimePolicy().authzMode === 'rbac' && (!caller || !workspaceId)) return false
    if (!caller || !workspaceId) return true
    return this.core.authorization.authorize(
      { type: 'account', accountId: caller, workspaceId },
      'resource:read',
      { type: 'record', workspaceId, collection, recordId, ...(record ? { record } : {}) },
    ).allowed
  }

  recordAccess(actorId: string, collection: string, recordId: string, record?: Record<string, unknown>) {
    const workspaceId = this.core.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.core.requireMember(actorId, workspaceId)
    const target = this.core.resolveRecordTarget(collection, recordId)
    if (!this.canReadRecord(target.collection, target.recordId, record, actorId)) {
      throw new CollabError('没有权限', 403)
    }
    const resource = {
      type: 'record' as const,
      workspaceId,
      collection: target.collection,
      recordId: target.recordId,
      ...(record ? { record } : {}),
    }
    const actorObj = { type: 'account' as const, accountId: actorId, workspaceId }
    const canManage = this.core.authorization.authorize(actorObj, 'resource:manage-permissions', resource).allowed
    const readDecision = this.core.authorization.authorize(actorObj, 'resource:read', resource)
    const effectiveRole = readDecision.allowed ? readDecision.effectiveRole : undefined
    const inheritance = this.core.authorization.inheritanceInfo(resource)
    const base = this.accessRows(workspaceId, target.collection, target.recordId)
    const ancestors = inheritance.ancestors
      .filter(
        (ancestor) =>
          this.core.authorization.authorize(actorObj, 'resource:read', {
            type: 'record',
            workspaceId,
            collection: ancestor.collection,
            recordId: ancestor.recordId,
          }).allowed,
      )
      .map((ancestor) => ({
        ...ancestor,
        ...this.accessRows(workspaceId, ancestor.collection, ancestor.recordId),
      }))
    let effectiveScope = base.scope
    let effectiveHasExternalCollaborator = base.hasExternalCollaborator
    if (inheritance.mode === 'inherit' && ancestors.length > 0) {
      if (effectiveScope !== 'workspace' && ancestors.some((a) => a.scope === 'workspace')) {
        effectiveScope = 'workspace'
      } else if (
        effectiveScope === 'personal' &&
        ancestors.some(
          (a) =>
            a.scope === 'shared' ||
            a.people.some((p) => p.id !== a.ownerId) ||
            a.memberViews.length > 0 ||
            a.channels.length > 0,
        )
      ) {
        effectiveScope = 'shared'
      }
      if (!effectiveHasExternalCollaborator && ancestors.some((a) => a.hasExternalCollaborator)) {
        effectiveHasExternalCollaborator = true
      }
    }
    return {
      ...base,
      private: effectiveScope === 'personal',
      scope: effectiveScope,
      hasExternalCollaborator: effectiveHasExternalCollaborator,
      canManage,
      ...(effectiveRole ? { effectiveRole } : {}),
      people: base.people.map((row) => {
        const editable = Boolean(canManage && row.role !== 'owner' && row.id !== base.ownerId && row.id !== actorId)
        return { ...row, canEdit: editable, canRevoke: editable }
      }),
      memberViews: base.memberViews.map((row) => ({
        ...row,
        canEdit: canManage,
        canRevoke: canManage,
      })),
      channels: base.channels.map((row) => ({
        ...row,
        canEdit: canManage,
        canRevoke: canManage,
      })),
      currentAccountId: actorId,
      roleChain: this.core.authorization.roleChain(actorId, resource),
      policy: (() => {
        const wsPolicy = this.core.workspacePermissionPolicy(workspaceId)
        return {
          allowExternalShare: isPolicyExternalShareAllowed(wsPolicy, target.collection),
          allowAgentEditShare: isPolicyAgentEditShareAllowed(wsPolicy),
        }
      })(),
      inheritance: {
        mode: inheritance.mode,
        hasParent: inheritance.hasParent,
        parent: inheritance.parent,
        ancestors,
      },
    }
  }

  /**
   * 校验将某个 `/views` 视图从空间全员（members）切回仅受邀（private）时，
   * 该表在 `saved_views` 中仍至少保留 1 个有效的空间视图（忽略已删除旧视图残留的幽灵策略行）。
   */
  private assertWorkspaceViewRemainsForPrivatize(workspaceId: string, recordId: string) {
    const sep = recordId.indexOf('::')
    if (sep <= 0) return
    const tableName = recordId.slice(0, sep)
    const tablePrefix = `${tableName}::`
    const collectionPath = `/${tableName}`
    const current = this.db
      .prepare(
        `SELECT access_mode FROM resource_policies
         WHERE workspace_id = ? AND collection = '/views' AND record_id = ?`,
      )
      .get(workspaceId, recordId) as { access_mode?: string } | undefined
    if (current?.access_mode !== 'members') return

    const wsDb = this.core.workspaceDataDb(workspaceId)
    let savedViewIds: Set<string> | null = null
    try {
      const svRows = wsDb
        .prepare(
          `SELECT view_id FROM saved_views
           WHERE (workspace_id = ? OR workspace_id = '') AND collection = ?`,
        )
        .all(workspaceId, collectionPath) as Array<{ view_id: string }>
      if (svRows.length > 0) {
        savedViewIds = new Set(svRows.map((r) => String(r.view_id)))
      }
    } catch {
      savedViewIds = null
    }

    let row: { cnt?: number } | undefined
    if (savedViewIds) {
      const policyRows = this.db
        .prepare(
          `SELECT record_id FROM resource_policies
           WHERE workspace_id = ? AND collection = '/views'
             AND substr(record_id, 1, ?) = ?
             AND access_mode = 'members'`,
        )
        .all(workspaceId, tablePrefix.length, tablePrefix) as Array<{ record_id: string }>
      let count = 0
      for (const p of policyRows) {
        if (savedViewIds.has(p.record_id.slice(tablePrefix.length))) count += 1
      }
      row = { cnt: count }
    } else {
      row = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM resource_policies
           WHERE workspace_id = ? AND collection = '/views'
             AND substr(record_id, 1, ?) = ?
             AND access_mode = 'members'`,
        )
        .get(workspaceId, tablePrefix.length, tablePrefix) as { cnt?: number } | undefined
    }

    if (Number(row?.cnt ?? 0) <= 1) {
      throw new CollabError('至少保留一个空间视图', 400)
    }
  }

  setRecordAccessMode(
    actorId: string,
    collection: string,
    recordId: string,
    accessMode: 'private' | 'members',
    memberDefaultRole?: 'viewer' | 'editor',
  ) {
    const workspaceId = this.core.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.core.requireMember(actorId, workspaceId)
    const target = this.core.resolveRecordTarget(collection, recordId)
    if (target.collection === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (target.collection === '/comments' || target.collection === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    let effectiveDefaultRole: 'viewer' | 'editor' | undefined = memberDefaultRole
    if (target.collection === '/agents' && accessMode === 'members') {
      if (memberDefaultRole === 'editor') {
        const validated = this.core.validateAgentShareRole(workspaceId, 'editor', 'internal')
        effectiveDefaultRole = validated === 'editor' ? 'editor' : 'viewer'
      } else {
        effectiveDefaultRole = 'viewer'
      }
    }
    if (target.collection === '/views' && accessMode === 'private') {
      this.assertWorkspaceViewRemainsForPrivatize(workspaceId, target.recordId)
    }
    const resource = { type: 'record' as const, workspaceId, collection: target.collection, recordId: target.recordId }
    try {
      this.core.authorization.setAccessMode(
        { type: 'account', accountId: actorId, workspaceId },
        resource,
        accessMode,
        effectiveDefaultRole,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('permission denied')) throw new CollabError('没有权限', 403)
      throw new CollabError(message, 400)
    }
    this.core.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.mode',
      collection: target.collection,
      recordId: target.recordId,
      detail: accessMode === 'private' ? '切换为仅受邀人员可见' : '切换为空间全员可见',
    })
    return this.recordAccess(actorId, collection, recordId)
  }

  shareWithEmail(
    actorId: string,
    collection: string,
    recordId: string,
    email: string,
    role: ResourceRole = 'editor',
    collaboratorKind: 'internal' | 'external' = 'external',
    now = Date.now(),
  ) {
    const workspaceId = this.core.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.core.requireMember(actorId, workspaceId)
    const target = this.core.resolveRecordTarget(collection, recordId)
    if (target.collection === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (target.collection === '/comments' || target.collection === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    if (collaboratorKind === 'external') {
      this.core.assertExternalShareAllowed(workspaceId, target.collection)
    }
    const effectiveRole: ResourceRole =
      target.collection === '/agents' ? this.core.validateAgentShareRole(workspaceId, role, collaboratorKind) : role
    const owned = this.db
      .prepare('SELECT 1 AS ok FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?')
      .get(workspaceId, target.collection, target.recordId) as { ok: number } | undefined
    if (!owned) throw new CollabError('记录不在这个工作区', 404)
    const normalized = email.trim().toLowerCase()
    if (!normalized) throw new CollabError('邮箱不能为空', 400)
    const account = this.db.prepare('SELECT id FROM accounts WHERE email = ?').get(normalized) as { id: string } | undefined
    if (!account) throw new CollabError('没有这个邮箱，对方需要先注册', 404)
    const resource = { type: 'record' as const, workspaceId, collection: target.collection, recordId: target.recordId }
    const decision = this.core.authorization.authorize(
      { type: 'account', accountId: actorId, workspaceId },
      'resource:share',
      resource,
    )
    if (!decision.allowed) throw new CollabError('没有权限', 403)
    const membership = this.db
      .prepare('SELECT member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?')
      .get(workspaceId, account.id) as { member_kind: string } | undefined
    if (collaboratorKind === 'internal') {
      if (membership?.member_kind !== 'member') {
        throw new CollabError('内部协作者必须先加入当前空间', 409)
      }
    } else {
      if (membership?.member_kind === 'member') {
        throw new CollabError('这个账号已经是内部空间成员', 409)
      }
      if (membership?.member_kind === 'guest') {
        throw new CollabError('临时访客不能转为外部协作者', 409)
      }
      this.db
        .prepare(
          `INSERT INTO workspace_members (workspace_id, account_id, role, member_kind, created_at)
           VALUES (?, ?, 'member', 'external', ?)
           ON CONFLICT(workspace_id, account_id) DO NOTHING`,
        )
        .run(workspaceId, account.id, now)
      this.core.invalidateMemberCache(workspaceId, account.id)
    }
    this.core.authorization.grant(actorId, resource, 'account', account.id, effectiveRole, now)
    this.core.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.grant',
      collection: target.collection,
      recordId: target.recordId,
      detail: `授权给 ${normalized}（${effectiveRole}）`,
      now,
    })
    return this.accessRows(workspaceId, target.collection, target.recordId)
  }

  /** 按账号 ID 直接授权给当前空间内成员（用于 1v1 私聊内一键授权给对方）。 */
  shareWithAccount(
    actorId: string,
    collection: string,
    recordId: string,
    targetAccountId: string,
    role: ResourceRole = 'editor',
    now = Date.now(),
  ) {
    const workspaceId = this.core.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.core.requireMember(actorId, workspaceId)
    const normalizedId = targetAccountId.trim()
    if (!normalizedId) throw new CollabError('目标账号不能为空', 400)
    if (normalizedId === actorId) throw new CollabError('无需给自己重复授权', 400)
    const target = this.core.resolveRecordTarget(collection, recordId)
    if (target.collection === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (target.collection === '/comments' || target.collection === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    const owned = this.db
      .prepare('SELECT 1 AS ok FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?')
      .get(workspaceId, target.collection, target.recordId) as { ok: number } | undefined
    if (!owned) throw new CollabError('记录不在这个工作区', 404)
    const account = this.db
      .prepare('SELECT id, email, name FROM accounts WHERE id = ?')
      .get(normalizedId) as { id: string; email?: string; name?: string } | undefined
    if (!account) throw new CollabError('目标账号不存在', 404)
    const membership = this.db
      .prepare('SELECT member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?')
      .get(workspaceId, account.id) as { member_kind: string } | undefined
    if (!membership || membership.member_kind === 'guest') {
      throw new CollabError('对方不是当前空间的成员或外部协作者', 409)
    }
    const collabKind: 'internal' | 'external' = membership.member_kind === 'member' ? 'internal' : 'external'
    if (collabKind === 'external') {
      this.core.assertExternalShareAllowed(workspaceId, target.collection)
    }
    const effectiveRole: ResourceRole =
      target.collection === '/agents' ? this.core.validateAgentShareRole(workspaceId, role, collabKind) : role
    const resource = { type: 'record' as const, workspaceId, collection: target.collection, recordId: target.recordId }
    const decision = this.core.authorization.authorize(
      { type: 'account', accountId: actorId, workspaceId },
      'resource:share',
      resource,
    )
    if (!decision.allowed) throw new CollabError('没有权限', 403)
    this.core.authorization.grant(actorId, resource, 'account', account.id, effectiveRole, now)
    this.core.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.grant',
      collection: target.collection,
      recordId: target.recordId,
      detail: `授权给 ${account.name || account.email || account.id}（${effectiveRole}）`,
      now,
    })
    return this.accessRows(workspaceId, target.collection, target.recordId)
  }

  revokeRecordGrant(
    actorId: string,
    collection: string,
    recordId: string,
    subjectType: 'account' | 'member_view' | 'channel',
    subjectId: string,
  ) {
    const workspaceId = this.core.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    const target = this.core.resolveRecordTarget(collection, recordId)
    const resource = { type: 'record' as const, workspaceId, collection: target.collection, recordId: target.recordId }
    const decision = this.core.authorization.authorize(
      { type: 'account', accountId: actorId, workspaceId },
      'resource:manage-permissions',
      resource,
    )
    if (!decision.allowed) throw new CollabError('没有权限', 403)
    const policy = this.db
      .prepare(
        `SELECT owner_account_id FROM resource_policies
         WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
      )
      .get(workspaceId, target.collection, target.recordId) as { owner_account_id?: string } | undefined
    if (subjectType === 'account' && subjectId === policy?.owner_account_id) {
      throw new CollabError('不能移除数据创建者', 400)
    }
    if (subjectType === 'account' && subjectId === actorId) {
      throw new CollabError('不能移除自己的权限', 400)
    }
    const removed = this.db
      .prepare(
        `DELETE FROM record_grants
         WHERE workspace_id = ? AND collection = ? AND record_id = ?
           AND subject_type = ? AND subject_id = ?`,
      )
      .run(workspaceId, target.collection, target.recordId, subjectType, subjectId)
    if (!removed.changes) throw new CollabError('协作者不存在', 404)
    if (subjectType === 'account') this.deps.cleanupExternalMembership(workspaceId, subjectId)
    this.core.authorization.invalidate(workspaceId, target.collection, target.recordId)
    this.core.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.revoke',
      collection: target.collection,
      recordId: target.recordId,
      detail: `移除了协作者权限（${subjectType}）`,
    })
    return this.accessRows(workspaceId, target.collection, target.recordId)
  }

  /** 列出当前用户在工作区内可用于动态授权的群聊（排除 1v1 私聊）。 */
  listGrantableChannels(
    actorId: string,
    workspaceId: string,
  ): Array<{ id: string; name: string; memberCount: number; accessMode: 'private' | 'workspace'; grantCount: number }> {
    if (!workspaceId || !actorId) return []
    try {
      const wsDb = this.core.workspaceDataDb(workspaceId)
      const memberRow = this.db
        .prepare(`SELECT role FROM workspace_members WHERE workspace_id = ? AND account_id = ? LIMIT 1`)
        .get(workspaceId, actorId) as { role?: string } | undefined
      const isWsAdmin = memberRow?.role === 'owner' || memberRow?.role === 'admin'
      const wsMemberIds = new Set(
        (
          this.db
            .prepare(`SELECT account_id FROM workspace_members WHERE workspace_id = ?`)
            .all(workspaceId) as Array<{ account_id: string }>
        ).map((r) => r.account_id),
      )
      const grantCounts = new Map<string, number>()
      const grantRows = this.db
        .prepare(
          `SELECT subject_id, COUNT(*) AS cnt FROM record_grants
           WHERE workspace_id = ? AND subject_type = 'channel'
           GROUP BY subject_id`,
        )
        .all(workspaceId) as Array<{ subject_id: string; cnt: number }>
      for (const g of grantRows) grantCounts.set(g.subject_id, Number(g.cnt ?? 0))

      const rows = wsDb
        .prepare(
          `SELECT c.id, c.name, c.access_mode
           FROM channels c
           WHERE c.workspace_id = ?
             AND COALESCE(c.kind, 'channel') != 'dm'
             AND (
               ? = 1
               OR c.access_mode = 'workspace'
               OR EXISTS (
                 SELECT 1 FROM channel_members cm2
                 WHERE cm2.channel_id = c.id AND cm2.member_type = 'account' AND cm2.member_id = ?
               )
             )
           ORDER BY c.updated_at DESC, c.created_at DESC
           LIMIT 200`,
        )
        .all(workspaceId, isWsAdmin ? 1 : 0, actorId) as Array<{
        id: string
        name: string
        access_mode: string
      }>
      if (rows.length === 0) return []
      const channelIds = rows.map((r) => r.id)
      const placeholders = channelIds.map(() => '?').join(', ')
      const cmRows = wsDb
        .prepare(
          `SELECT channel_id, member_id FROM channel_members
           WHERE channel_id IN (${placeholders}) AND member_type = 'account'`,
        )
        .all(...channelIds) as Array<{ channel_id: string; member_id: string }>
      const memberCounts = new Map<string, number>()
      for (const cm of cmRows) {
        if (!wsMemberIds.has(cm.member_id)) continue
        memberCounts.set(cm.channel_id, (memberCounts.get(cm.channel_id) ?? 0) + 1)
      }
      return rows.map((r) => ({
        id: r.id,
        name: String(r.name || r.id).trim(),
        memberCount: memberCounts.get(r.id) ?? 0,
        accessMode: r.access_mode === 'workspace' ? 'workspace' : 'private',
        grantCount: grantCounts.get(r.id) ?? 0,
      }))
    } catch {
      return []
    }
  }

  /** 群聊解散时清理所有绑定该聊天组的动态授权记录，并立即失效权限缓存。 */
  cleanupChannelGrants(workspaceId: string, channelId: string): number {
    if (!channelId) return 0
    const removed = workspaceId
      ? this.db
          .prepare(
            `DELETE FROM record_grants
             WHERE workspace_id = ? AND subject_type = 'channel' AND subject_id = ?`,
          )
          .run(workspaceId, channelId)
      : this.db
          .prepare(
            `DELETE FROM record_grants
             WHERE subject_type = 'channel' AND subject_id = ?`,
          )
          .run(channelId)
    if (workspaceId) this.core.authorization.invalidateWorkspace(workspaceId)
    else this.core.authorization.invalidateAll()
    return Number(removed.changes ?? 0)
  }

  /** 将单条记录授权给 `/workspace-members` 管理员锁定视图（动态成员组）。 */
  grantMemberView(
    actorId: string,
    collection: string,
    recordId: string,
    viewId: string,
    role: ResourceRole,
    now = Date.now(),
  ) {
    const workspaceId = this.core.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.core.requireMember(actorId, workspaceId)
    const normalizedViewId = viewId.trim()
    if (!normalizedViewId) throw new CollabError('成员视图不能为空', 400)
    const target = this.core.resolveRecordTarget(collection, recordId)
    if (target.collection === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (target.collection === '/comments' || target.collection === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    const effectiveRole: ResourceRole =
      target.collection === '/agents' ? this.core.validateAgentShareRole(workspaceId, role, 'internal') : role
    const owned = this.db
      .prepare('SELECT 1 AS ok FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?')
      .get(workspaceId, target.collection, target.recordId) as { ok: number } | undefined
    if (!owned) throw new CollabError('记录不在这个工作区', 404)
    try {
      this.core.authorization.grant(
        actorId,
        { type: 'record', workspaceId, collection: target.collection, recordId: target.recordId },
        'member_view',
        normalizedViewId,
        effectiveRole,
        now,
      )
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (msg.includes('LOCKED_MEMBER_VIEW_REQUIRED')) {
        throw new CollabError('只有管理员锁定的成员视图可以作为动态组授权', 400)
      }
      if (msg.includes('permission denied')) throw new CollabError('没有权限', 403)
      throw new CollabError(msg, 400)
    }
    this.core.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.grant',
      collection: target.collection,
      recordId: target.recordId,
      detail: `授权给锁定成员视图 ${normalizedViewId}（${role}）`,
      now,
    })
    return this.accessRows(workspaceId, target.collection, target.recordId)
  }

  /** 统计指定 `/workspace-members` 锁定视图当前被多少条记录动态引用。 */
  memberViewGrantCount(workspaceId: string, viewId: string): number {
    if (!workspaceId || !viewId) return 0
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM record_grants
         WHERE workspace_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
      )
      .get(workspaceId, viewId) as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  /**
   * 解锁或删除已被引用的 `/workspace-members` 锁定视图前，将动态引用固化为此刻命中的成员个人授权快照。
   * 仅 space owner / admin 可执行。
   */
  freezeMemberViewGrants(
    actorId: string,
    workspaceId: string,
    viewId: string,
    memberIds: string[],
    now = Date.now(),
  ) {
    this.core.requireManager(actorId, workspaceId)
    const normalizedViewId = viewId.trim()
    if (!normalizedViewId) return { frozenRecords: 0, expandedGrants: 0 }
    const refs = this.db
      .prepare(
        `SELECT collection, record_id, role, granted_by
         FROM record_grants
         WHERE workspace_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
      )
      .all(workspaceId, normalizedViewId) as Array<{
      collection: string
      record_id: string
      role: ResourceRole
      granted_by: string
    }>
    if (!refs.length) return { frozenRecords: 0, expandedGrants: 0 }
    const uniqueMembers = [...new Set(memberIds.map((m) => m.trim()).filter(Boolean))]
    let expandedGrants = 0
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const ref of refs) {
        const ownerRow = this.db
          .prepare(
            `SELECT owner_account_id FROM resource_policies
             WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
          )
          .get(workspaceId, ref.collection, ref.record_id) as { owner_account_id?: string } | undefined
        for (const memberId of uniqueMembers) {
          if (ownerRow?.owner_account_id && memberId === ownerRow.owner_account_id) continue
          const existing = this.db
            .prepare(
              `SELECT role FROM record_grants
               WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'account' AND subject_id = ?`,
            )
            .get(workspaceId, ref.collection, ref.record_id, memberId) as { role: string } | undefined
          if (!existing) {
            this.db
              .prepare(
                `INSERT INTO record_grants
                  (workspace_id, collection, record_id, subject_type, subject_id, role, granted_by, created_at)
                 VALUES (?, ?, ?, 'account', ?, ?, ?, ?)`,
              )
              .run(workspaceId, ref.collection, ref.record_id, memberId, ref.role, actorId, now)
            expandedGrants += 1
          } else if ((ROLE_RANK[ref.role] ?? 0) > (ROLE_RANK[existing.role as ResourceRole] ?? 0)) {
            this.db
              .prepare(
                `UPDATE record_grants SET role = ?, granted_by = ?, created_at = ?
                 WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'account' AND subject_id = ?`,
              )
              .run(ref.role, actorId, now, workspaceId, ref.collection, ref.record_id, memberId)
            expandedGrants += 1
          }
        }
      }
      this.db
        .prepare(
          `DELETE FROM record_grants
           WHERE workspace_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
        )
        .run(workspaceId, normalizedViewId)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.core.authorization.invalidateWorkspace(workspaceId)
    return { frozenRecords: refs.length, expandedGrants }
  }

  /** 解锁或删除已被引用的 `/workspace-members` 锁定视图时，直接撤销其全部动态授权引用。 */
  revokeAllMemberViewGrants(actorId: string, workspaceId: string, viewId: string) {
    this.core.requireManager(actorId, workspaceId)
    const normalizedViewId = viewId.trim()
    if (!normalizedViewId) return { revokedRecords: 0 }
    const res = this.db
      .prepare(
        `DELETE FROM record_grants
         WHERE workspace_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
      )
      .run(workspaceId, normalizedViewId)
    this.core.authorization.invalidateWorkspace(workspaceId)
    return { revokedRecords: Number(res.changes) }
  }

  /** 预览批量静态授权：统计总目标数、当前用户可管理记录数与将跳过的无权记录数。 */
  previewBatchRecordPermissions(
    actorId: string,
    collection: string,
    recordIds: string[],
  ): BatchPermissionPreviewResult {
    const workspaceId = this.core.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.core.requireMember(actorId, workspaceId)
    const normalizedCol = collection.trim()
    if (!normalizedCol.startsWith('/')) throw new CollabError('集合路径不合法', 400)
    const uniqueIds = [...new Set(recordIds.map((item) => String(item ?? '').trim()).filter(Boolean))]
    if (!uniqueIds.length) {
      return { collection: normalizedCol, totalCount: 0, manageableCount: 0, skippedCount: 0, manageableIds: [] }
    }
    const actor = { type: 'account' as const, accountId: actorId, workspaceId }
    this.core.authorization.preloadCollection(workspaceId, normalizedCol, actorId)
    try {
      const manageableIds: string[] = []
      for (const rawId of uniqueIds) {
        const target = this.core.resolveRecordTarget(normalizedCol, rawId)
        const allowed = this.core.authorization.authorize(actor, 'resource:manage-permissions', {
          type: 'record',
          workspaceId,
          collection: target.collection,
          recordId: target.recordId,
        }).allowed
        if (allowed) manageableIds.push(rawId)
      }
      return {
        collection: normalizedCol,
        totalCount: uniqueIds.length,
        manageableCount: manageableIds.length,
        skippedCount: uniqueIds.length - manageableIds.length,
        manageableIds,
      }
    } finally {
      this.core.authorization.releaseCollection(workspaceId, normalizedCol, actorId)
    }
  }

  /**
   * 单事务批量静态授权：仅对当前操作者具备 resource:manage-permissions 的记录生效，其余自动跳过。
   * 支持增量叠加协作者（不覆写原协作者）、批量移除协作者、批量切换通用访问（private / members）。
   */
  batchUpdateRecordPermissions(
    actorId: string,
    input: BatchPermissionApplyInput,
    now = Date.now(),
  ): BatchPermissionApplyResult {
    const workspaceId = this.core.activeWorkspaceId()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    this.core.requireMember(actorId, workspaceId)
    const normalizedCol = input.collection.trim()
    if (!normalizedCol.startsWith('/')) throw new CollabError('集合路径不合法', 400)
    if (normalizedCol === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (normalizedCol === '/comments' || normalizedCol === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    if (normalizedCol === '/agents') {
      if (input.mode === 'grant' && input.role) {
        const validated = this.core.validateAgentShareRole(workspaceId, input.role, 'internal')
        input = { ...input, role: validated }
      }
      if (input.mode === 'access_mode' && input.accessMode === 'members') {
        if (input.memberDefaultRole === 'editor') {
          const validated = this.core.validateAgentShareRole(workspaceId, 'editor', 'internal')
          input = { ...input, memberDefaultRole: validated === 'editor' ? 'editor' : 'viewer' }
        } else {
          input = { ...input, memberDefaultRole: 'viewer' }
        }
      }
    }
    const uniqueIds = [...new Set((input.recordIds ?? []).map((item) => String(item ?? '').trim()).filter(Boolean))]
    if (!uniqueIds.length) {
      return { collection: normalizedCol, totalCount: 0, updatedCount: 0, skippedCount: 0, updatedIds: [] }
    }
    const actor = { type: 'account' as const, accountId: actorId, workspaceId }
    const subjects: BatchPermissionSubject[] = (input.subjects ?? [])
      .map((s) => ({ subjectType: s.subjectType, subjectId: String(s.subjectId ?? '').trim() }))
      .filter(
        (s): s is BatchPermissionSubject =>
          (s.subjectType === 'account' || s.subjectType === 'member_view' || s.subjectType === 'channel') &&
          Boolean(s.subjectId),
      )

    if (input.mode === 'grant') {
      if (!subjects.length) throw new CollabError('请至少选择一个协作者、成员视图或聊天组', 400)
      if (!input.role || !['viewer', 'commenter', 'editor', 'manager'].includes(input.role)) {
        throw new CollabError('不支持的权限角色', 400)
      }
      for (const s of subjects) {
        if (s.subjectType === 'member_view' && !this.core.authorization.isLockedMemberView(workspaceId, s.subjectId)) {
          throw new CollabError('只有管理员锁定的成员视图可以作为动态组授权', 400)
        }
        if (s.subjectType === 'channel' && !this.core.authorization.isGrantableChannel(workspaceId, s.subjectId, actorId)) {
          throw new CollabError('仅支持授权给当前空间内可见的群聊', 400)
        }
      }
    } else if (input.mode === 'revoke') {
      if (!subjects.length) throw new CollabError('请至少选择一个要移除的协作者、成员视图或聊天组', 400)
    } else if (input.mode === 'access_mode') {
      if (input.accessMode !== 'private' && input.accessMode !== 'members') {
        throw new CollabError('不支持的访问模式', 400)
      }
    } else {
      throw new CollabError('不支持的批量授权动作', 400)
    }

    const touchedCollections = new Set<string>([normalizedCol])
    const updatedIds: string[] = []
    const revokedAccountIds = new Set<string>()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const rawId of uniqueIds) {
        const target = this.core.resolveRecordTarget(normalizedCol, rawId)
        const resource = {
          type: 'record' as const,
          workspaceId,
          collection: target.collection,
          recordId: target.recordId,
        }
        const decision = this.core.authorization.authorize(actor, 'resource:manage-permissions', resource)
        if (!decision.allowed) continue

        if (input.mode === 'access_mode') {
          try {
            if (target.collection === '/views' && input.accessMode === 'private') {
              this.assertWorkspaceViewRemainsForPrivatize(workspaceId, target.recordId)
            }
            this.core.authorization.setAccessMode(
              actor,
              resource,
              input.accessMode!,
              input.memberDefaultRole,
              { skipInvalidate: true },
            )
            touchedCollections.add(target.collection)
            updatedIds.push(rawId)
          } catch {
            continue
          }
          continue
        }

        const policyRow = this.db
          .prepare(
            `SELECT owner_account_id FROM resource_policies
             WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
          )
          .get(workspaceId, target.collection, target.recordId) as { owner_account_id?: string } | undefined
        const ownerId = policyRow?.owner_account_id ?? ''
        let recordChanged = false

        for (const subject of subjects) {
          if (subject.subjectType === 'account' && (subject.subjectId === ownerId || subject.subjectId === actorId)) {
            continue
          }
          if (input.mode === 'grant') {
            try {
              this.core.authorization.grant(
                actorId,
                resource,
                subject.subjectType,
                subject.subjectId,
                input.role!,
                now,
                { skipInvalidate: true },
              )
              recordChanged = true
            } catch {
              /* 跳过违反防自锁或防角色放大的单项 */
            }
          } else {
            const removed = this.db
              .prepare(
                `DELETE FROM record_grants
                 WHERE workspace_id = ? AND collection = ? AND record_id = ?
                   AND subject_type = ? AND subject_id = ?`,
              )
              .run(workspaceId, target.collection, target.recordId, subject.subjectType, subject.subjectId)
            if (Number(removed.changes) > 0) {
              recordChanged = true
              if (subject.subjectType === 'account') revokedAccountIds.add(subject.subjectId)
            }
          }
        }
        if (recordChanged) {
          touchedCollections.add(target.collection)
          updatedIds.push(rawId)
        }
      }
      for (const accountId of revokedAccountIds) {
        this.deps.cleanupExternalMembership(workspaceId, accountId)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }

    for (const col of touchedCollections) {
      this.core.authorization.invalidate(workspaceId, col)
    }
    if (updatedIds.length > 0) {
      const detail =
        input.mode === 'access_mode'
          ? `批量修改 ${updatedIds.length} 条记录为${input.accessMode === 'members' ? '空间全员可见' : '仅受邀人员可见'}`
          : input.mode === 'grant'
            ? `批量授权 ${updatedIds.length} 条记录（${input.role}）`
            : `批量移除 ${updatedIds.length} 条记录的协作者`
      this.core.recordActivity({
        workspaceId,
        actorId,
        category: 'access',
        action: 'access.batch',
        collection: normalizedCol,
        detail,
        now,
      })
    }
    return {
      collection: normalizedCol,
      totalCount: uniqueIds.length,
      updatedCount: updatedIds.length,
      skippedCount: uniqueIds.length - updatedIds.length,
      updatedIds,
    }
  }

  private channelName(workspaceId: string, channelId: string): string {
    try {
      const row = this.db
        .prepare(`SELECT name FROM channels WHERE id = ? AND workspace_id = ? LIMIT 1`)
        .get(channelId, workspaceId) as { name?: string } | undefined
      if (row?.name && row.name.trim()) return row.name.trim()
    } catch {
      /* ignore */
    }
    return channelId
  }

  private channelMemberCount(channelId: string): number {
    try {
      const row = this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM channel_members WHERE channel_id = ? AND member_type = 'account'`)
        .get(channelId) as { cnt?: number } | undefined
      return Number(row?.cnt ?? 0)
    } catch {
      return 0
    }
  }

  private memberViewName(workspaceId: string, viewId: string): string {
    try {
      const row = this.db
        .prepare(
          `SELECT payload_json FROM saved_views
           WHERE (workspace_id = ? OR workspace_id = '') AND collection = '/workspace-members' AND view_id = ?
           ORDER BY CASE WHEN workspace_id = ? THEN 0 ELSE 1 END
           LIMIT 1`,
        )
        .get(workspaceId, viewId, workspaceId) as { payload_json?: string } | undefined
      if (row?.payload_json) {
        const parsed = JSON.parse(row.payload_json) as { name?: unknown }
        if (typeof parsed.name === 'string' && parsed.name.trim()) return parsed.name.trim()
      }
    } catch {
      /* ignore */
    }
    return viewId
  }

  private accessRows(workspaceId: string, collection: string, recordId: string) {
    const rows = this.db
      .prepare(
        `SELECT a.id, COALESCE(NULLIF(m.display_name, ''), NULLIF(a.name, ''), NULLIF(a.email, ''), '未设置') AS name,
                COALESCE(m.avatar, '') AS avatar,
                COALESCE(a.email, '') AS email, g.role, m.member_kind
         FROM record_grants g
         JOIN accounts a ON g.subject_type = 'account' AND a.id = g.subject_id
         LEFT JOIN workspace_members m ON m.workspace_id = g.workspace_id AND m.account_id = g.subject_id
         WHERE g.workspace_id = ? AND g.collection = ? AND g.record_id = ? AND g.subject_type = 'account'
         ORDER BY g.created_at`,
      )
      .all(workspaceId, collection, recordId) as Array<{
      id: string
      name: string
      avatar: string
      email: string
      role: string
      member_kind: 'member' | 'external' | 'guest'
    }>
    const memberViewRows = this.db
      .prepare(
        `SELECT subject_id AS id, role
         FROM record_grants
         WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'member_view'
         ORDER BY created_at`,
      )
      .all(workspaceId, collection, recordId) as Array<{ id: string; role: string }>
    const memberViews = memberViewRows.map((row) => ({
      id: row.id,
      name: this.memberViewName(workspaceId, row.id),
      role: row.role,
    }))
    const channelRows = this.db
      .prepare(
        `SELECT subject_id AS id, role
         FROM record_grants
         WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'channel'
         ORDER BY created_at`,
      )
      .all(workspaceId, collection, recordId) as Array<{ id: string; role: string }>
    const channels = channelRows.map((row) => ({
      id: row.id,
      name: this.channelName(workspaceId, row.id),
      role: row.role,
      memberCount: this.channelMemberCount(row.id),
    }))
    const policy = this.db
      .prepare(
        `SELECT access_mode, member_default_role, owner_account_id FROM resource_policies
         WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
      )
      .get(workspaceId, collection, recordId) as
      | { access_mode: string; member_default_role: 'viewer' | 'editor'; owner_account_id: string }
      | undefined
    const ownerId = policy?.owner_account_id || ''
    const collaboratorCount = rows.filter((row) => row.id !== ownerId).length + memberViews.length + channels.length
    const hasExternalCollaborator = rows.some(
      (row) => row.id !== ownerId && (row.member_kind === 'external' || row.member_kind === 'guest'),
    )
    const effectiveMode = this.core.authorization.effectiveAccessMode({
      type: 'record',
      workspaceId,
      collection,
      recordId,
    })
    // Notion 对齐三态内部域（外部协作者/外链改为正交标记，不覆盖内部状态）
    const scope =
      effectiveMode === 'members'
        ? ('workspace' as const)
        : collaboratorCount > 0
          ? ('shared' as const)
          : ('personal' as const)
    const rawMode = policy?.access_mode
    const accessMode = (rawMode === 'members' || rawMode === 'inherit' ? rawMode : 'private') as
      | 'inherit'
      | 'private'
      | 'members'
    const memberDefaultRole: 'viewer' | 'editor' = policy?.member_default_role === 'editor' ? 'editor' : 'viewer'
    return {
      private: effectiveMode === 'private' && collaboratorCount === 0,
      scope,
      hasExternalCollaborator,
      accessMode,
      memberDefaultRole,
      ownerId,
      people: rows.map(({ member_kind, ...row }) => ({ ...row, memberKind: member_kind })),
      memberViews,
      channels,
    }
  }

  // ---------------------------------------------------------------------------
  // Native Async SqlDriverPort Record Access & Sharing
  // ---------------------------------------------------------------------------

  async recordIdsAsync(workspaceId: string, collection: string): Promise<Set<string>> {
    const rows = await this.sql.query<{ record_id: string }>(
      'SELECT record_id FROM resource_policies WHERE workspace_id = ? AND collection = ?',
      [workspaceId, collection],
    )
    return new Set(rows.map((row) => row.record_id))
  }

  isRecordTakenByOtherWorkspaceAsync(workspaceId: string, collection: string, recordId: string): Promise<boolean> {
    return this.core.isRecordTakenByOtherWorkspaceAsync(workspaceId, collection, recordId)
  }

  async attachAsync(
    workspaceId: string,
    collection: string,
    recordId: string,
    now = Date.now(),
    policy: ResourcePolicyInput = {},
  ): Promise<void> {
    const ownerId = await this.core.getWorkspaceOwnerIdAsync(workspaceId)
    if (ownerId === null) throw new CollabError('工作区不存在', 404)
    if (collection === '/plugins' && isRegisteredBuiltinPlugin(recordId)) return
    const caller = currentAccountId()
    const recordOwner = caller || ownerId
    if (await this.isRecordTakenByOtherWorkspaceAsync(workspaceId, collection, recordId)) {
      throw new CollabError('这条记录已经属于另一个空间', 409)
    }
    if (this.core.hasKnownRecordPolicy(workspaceId, collection, recordId)) {
      return
    }
    if (this.isPolicyRowInReadScope(workspaceId, collection, recordId)) return
    const inserted = await this.core.authorization.attachAsync(
      { type: 'account', accountId: recordOwner, workspaceId },
      { type: 'record', workspaceId, collection, recordId },
      policy,
      now,
    )
    this.notePolicyAttachResult(workspaceId, collection, recordId, inserted)
  }

  async attachAsAsync(
    workspaceId: string,
    collection: string,
    recordId: string,
    ownerAccountId: string,
    policy: ResourcePolicyInput = {},
    now = Date.now(),
  ): Promise<void> {
    if (!workspaceId || !collection || !recordId) return
    const ownerId = await this.core.getWorkspaceOwnerIdAsync(workspaceId)
    if (ownerId === null) return
    const recordOwner = ownerAccountId.trim() || ownerId
    if (!recordOwner) return
    if (this.core.hasKnownRecordPolicy(workspaceId, collection, recordId)) {
      return
    }
    if (this.isPolicyRowInReadScope(workspaceId, collection, recordId)) return
    const inserted = await this.core.authorization.attachAsync(
      { type: 'account', accountId: recordOwner, workspaceId },
      { type: 'record', workspaceId, collection, recordId },
      policy,
      now,
    )
    this.notePolicyAttachResult(workspaceId, collection, recordId, inserted)
  }

  async detachRecordAsync(workspaceId: string, collection: string, recordId: string): Promise<void> {
    if (!workspaceId || !collection || !recordId) return
    await this.sql.transaction(async (tx) => {
      await tx.execute(
        'DELETE FROM record_grants WHERE workspace_id = ? AND collection = ? AND record_id = ?',
        [workspaceId, collection, recordId],
      )
      await tx.execute(
        'DELETE FROM access_requests WHERE workspace_id = ? AND collection = ? AND record_id = ?',
        [workspaceId, collection, recordId],
      )
      await tx.execute(
        'DELETE FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?',
        [workspaceId, collection, recordId],
      )
    })
    this.core.noteRecordPolicyDetached(workspaceId, collection, recordId)
    this.core.authorization.invalidate(workspaceId, collection, recordId)
  }

  async canReadRecordAsync(
    collection: string,
    recordId: string,
    record?: Record<string, unknown>,
    actorId?: string,
  ): Promise<boolean> {
    const caller = actorId || currentAccountId()
    const workspaceId = await this.core.activeWorkspaceIdAsync()
    if (getRuntimePolicy().authzMode === 'rbac' && (!caller || !workspaceId)) return false
    if (!caller || !workspaceId) return true
    const decision = await this.core.authorization.authorizeAsync(
      { type: 'account', accountId: caller, workspaceId },
      'resource:read',
      { type: 'record', workspaceId, collection, recordId, ...(record ? { record } : {}) },
    )
    return decision.allowed
  }

  private async channelNameAsync(workspaceId: string, channelId: string): Promise<string> {
    try {
      const wsSql = this.core.workspaceSql(workspaceId)
      const row = await wsSql.queryOne<{ name?: string }>(
        `SELECT name FROM channels WHERE id = ? AND workspace_id = ? LIMIT 1`,
        [channelId, workspaceId],
      )
      if (row?.name && row.name.trim()) return row.name.trim()
    } catch {
      /* ignore */
    }
    return channelId
  }

  private async channelMemberCountAsync(workspaceId: string, channelId: string): Promise<number> {
    try {
      const wsSql = this.core.workspaceSql(workspaceId)
      const row = await wsSql.queryOne<{ cnt?: number }>(
        `SELECT COUNT(*) AS cnt FROM channel_members WHERE channel_id = ? AND member_type = 'account'`,
        [channelId],
      )
      return Number(row?.cnt ?? 0)
    } catch {
      return 0
    }
  }

  private async memberViewNameAsync(workspaceId: string, viewId: string): Promise<string> {
    try {
      const wsSql = this.core.workspaceSql(workspaceId)
      const row = await wsSql.queryOne<{ payload_json?: string }>(
        `SELECT payload_json FROM saved_views
         WHERE (workspace_id = ? OR workspace_id = '') AND collection = '/workspace-members' AND view_id = ?
         ORDER BY CASE WHEN workspace_id = ? THEN 0 ELSE 1 END
         LIMIT 1`,
        [workspaceId, viewId, workspaceId],
      )
      if (row?.payload_json) {
        const parsed = JSON.parse(row.payload_json) as { name?: unknown }
        if (typeof parsed.name === 'string' && parsed.name.trim()) return parsed.name.trim()
      }
    } catch {
      /* ignore */
    }
    return viewId
  }

  private async accessRowsAsync(workspaceId: string, collection: string, recordId: string) {
    const [rows, memberViewRows, channelRows, policy, effectiveMode] = await Promise.all([
      this.sql.query<{
        id: string
        name: string
        avatar: string
        email: string
        role: string
        member_kind: 'member' | 'external' | 'guest'
      }>(
        `SELECT a.id, COALESCE(NULLIF(m.display_name, ''), NULLIF(a.name, ''), NULLIF(a.email, ''), '未设置') AS name,
                COALESCE(m.avatar, '') AS avatar,
                COALESCE(a.email, '') AS email, g.role, m.member_kind
         FROM record_grants g
         JOIN accounts a ON g.subject_type = 'account' AND a.id = g.subject_id
         LEFT JOIN workspace_members m ON m.workspace_id = g.workspace_id AND m.account_id = g.subject_id
         WHERE g.workspace_id = ? AND g.collection = ? AND g.record_id = ? AND g.subject_type = 'account'
         ORDER BY g.created_at`,
        [workspaceId, collection, recordId],
      ),
      this.sql.query<{ id: string; role: string }>(
        `SELECT subject_id AS id, role
         FROM record_grants
         WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'member_view'
         ORDER BY created_at`,
        [workspaceId, collection, recordId],
      ),
      this.sql.query<{ id: string; role: string }>(
        `SELECT subject_id AS id, role
         FROM record_grants
         WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'channel'
         ORDER BY created_at`,
        [workspaceId, collection, recordId],
      ),
      this.sql.queryOne<{ access_mode: string; member_default_role: 'viewer' | 'editor'; owner_account_id: string }>(
        `SELECT access_mode, member_default_role, owner_account_id FROM resource_policies
         WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
        [workspaceId, collection, recordId],
      ),
      this.core.authorization.effectiveAccessModeAsync({
        type: 'record',
        workspaceId,
        collection,
        recordId,
      }),
    ])
    const memberViews = await Promise.all(
      memberViewRows.map(async (row) => ({
        id: row.id,
        name: await this.memberViewNameAsync(workspaceId, row.id),
        role: row.role,
      })),
    )
    const channels = await Promise.all(
      channelRows.map(async (row) => ({
        id: row.id,
        name: await this.channelNameAsync(workspaceId, row.id),
        role: row.role,
        memberCount: await this.channelMemberCountAsync(workspaceId, row.id),
      })),
    )
    const ownerId = policy?.owner_account_id || ''
    const collaboratorCount = rows.filter((row) => row.id !== ownerId).length + memberViews.length + channels.length
    const hasExternalCollaborator = rows.some(
      (row) => row.id !== ownerId && (row.member_kind === 'external' || row.member_kind === 'guest'),
    )
    const scope =
      effectiveMode === 'members'
        ? ('workspace' as const)
        : collaboratorCount > 0
          ? ('shared' as const)
          : ('personal' as const)
    const rawMode = policy?.access_mode
    const accessMode = (rawMode === 'members' || rawMode === 'inherit' ? rawMode : 'private') as
      | 'inherit'
      | 'private'
      | 'members'
    const memberDefaultRole: 'viewer' | 'editor' = policy?.member_default_role === 'editor' ? 'editor' : 'viewer'
    return {
      private: effectiveMode === 'private' && collaboratorCount === 0,
      scope,
      hasExternalCollaborator,
      accessMode,
      memberDefaultRole,
      ownerId,
      people: rows.map(({ member_kind, ...row }) => ({ ...row, memberKind: member_kind })),
      memberViews,
      channels,
    }
  }

  async recordAccessAsync(actorId: string, collection: string, recordId: string, record?: Record<string, unknown>) {
    const workspaceId = await this.core.activeWorkspaceIdAsync()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    await this.core.requireMemberAsync(actorId, workspaceId)
    const target = this.core.resolveRecordTarget(collection, recordId)
    if (!(await this.canReadRecordAsync(target.collection, target.recordId, record, actorId))) {
      throw new CollabError('没有权限', 403)
    }
    const resource = {
      type: 'record' as const,
      workspaceId,
      collection: target.collection,
      recordId: target.recordId,
      ...(record ? { record } : {}),
    }
    const actorObj = { type: 'account' as const, accountId: actorId, workspaceId }
    const [canManageDecision, readDecision, inheritance, base, roleChain, wsPolicy] = await Promise.all([
      this.core.authorization.authorizeAsync(actorObj, 'resource:manage-permissions', resource),
      this.core.authorization.authorizeAsync(actorObj, 'resource:read', resource),
      this.core.authorization.inheritanceInfoAsync(resource),
      this.accessRowsAsync(workspaceId, target.collection, target.recordId),
      this.core.authorization.roleChainAsync(actorId, resource),
      this.core.workspacePermissionPolicyAsync(workspaceId),
    ])
    const canManage = canManageDecision.allowed
    const effectiveRole = readDecision.allowed ? readDecision.effectiveRole : undefined
    const ancestors: Array<
      { collection: string; recordId: string } & Awaited<ReturnType<RecordAccessStore['accessRowsAsync']>>
    > = []
    for (const ancestor of inheritance.ancestors) {
      const readable = await this.core.authorization.authorizeAsync(actorObj, 'resource:read', {
        type: 'record',
        workspaceId,
        collection: ancestor.collection,
        recordId: ancestor.recordId,
      })
      if (readable.allowed) {
        ancestors.push({
          ...ancestor,
          ...(await this.accessRowsAsync(workspaceId, ancestor.collection, ancestor.recordId)),
        })
      }
    }
    let effectiveScope = base.scope
    let effectiveHasExternalCollaborator = base.hasExternalCollaborator
    if (inheritance.mode === 'inherit' && ancestors.length > 0) {
      if (effectiveScope !== 'workspace' && ancestors.some((a) => a.scope === 'workspace')) {
        effectiveScope = 'workspace'
      } else if (
        effectiveScope === 'personal' &&
        ancestors.some(
          (a) =>
            a.scope === 'shared' ||
            a.people.some((p) => p.id !== a.ownerId) ||
            a.memberViews.length > 0 ||
            a.channels.length > 0,
        )
      ) {
        effectiveScope = 'shared'
      }
      if (!effectiveHasExternalCollaborator && ancestors.some((a) => a.hasExternalCollaborator)) {
        effectiveHasExternalCollaborator = true
      }
    }
    return {
      ...base,
      private: effectiveScope === 'personal',
      scope: effectiveScope,
      hasExternalCollaborator: effectiveHasExternalCollaborator,
      canManage,
      ...(effectiveRole ? { effectiveRole } : {}),
      people: base.people.map((row) => {
        const editable = Boolean(canManage && row.role !== 'owner' && row.id !== base.ownerId && row.id !== actorId)
        return { ...row, canEdit: editable, canRevoke: editable }
      }),
      memberViews: base.memberViews.map((row) => ({
        ...row,
        canEdit: canManage,
        canRevoke: canManage,
      })),
      channels: base.channels.map((row) => ({
        ...row,
        canEdit: canManage,
        canRevoke: canManage,
      })),
      currentAccountId: actorId,
      roleChain,
      policy: {
        allowExternalShare: isPolicyExternalShareAllowed(wsPolicy, target.collection),
        allowAgentEditShare: isPolicyAgentEditShareAllowed(wsPolicy),
      },
      inheritance: {
        mode: inheritance.mode,
        hasParent: inheritance.hasParent,
        parent: inheritance.parent,
        ancestors,
      },
    }
  }

  async setRecordInheritanceAsync(
    actorId: string,
    collection: string,
    recordId: string,
    mode: 'inherit' | 'custom',
  ) {
    const workspaceId = await this.core.activeWorkspaceIdAsync()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    await this.core.requireMemberAsync(actorId, workspaceId)
    const target = this.core.resolveRecordTarget(collection, recordId)
    const resource = { type: 'record' as const, workspaceId, collection: target.collection, recordId: target.recordId }
    const active = await this.core.authorization.currentActorAsync()
    const actor =
      active && (active.type === 'agent' || active.type === 'mcp') && active.accountId === actorId
        ? active
        : ({ type: 'account' as const, accountId: actorId, workspaceId })
    try {
      await this.core.authorization.setInheritanceModeAsync(actor, resource, mode)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('permission denied')) throw new CollabError('没有权限', 403)
      throw new CollabError(message, 400)
    }
    this.core.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.inherit',
      collection: target.collection,
      recordId: target.recordId,
      detail: mode === 'inherit' ? '开启继承上级权限' : '断开上级继承，改为独立权限',
    })
    return this.recordAccessAsync(actorId, target.collection, target.recordId)
  }

  private async assertWorkspaceViewRemainsForPrivatizeAsync(
    workspaceId: string,
    recordId: string,
    conn: SqlTx | StoreCore['sql'] = this.sql,
  ): Promise<void> {
    const sep = recordId.indexOf('::')
    if (sep <= 0) return
    const tableName = recordId.slice(0, sep)
    const tablePrefix = `${tableName}::`
    const collectionPath = `/${tableName}`
    const current = await conn.queryOne<{ access_mode?: string }>(
      `SELECT access_mode FROM resource_policies
       WHERE workspace_id = ? AND collection = '/views' AND record_id = ?`,
      [workspaceId, recordId],
    )
    if (current?.access_mode !== 'members') return

    const wsSql = this.core.workspaceSql(workspaceId)
    let savedViewIds: Set<string> | null = null
    try {
      const svRows = await wsSql.query<{ view_id: string }>(
        `SELECT view_id FROM saved_views
         WHERE (workspace_id = ? OR workspace_id = '') AND collection = ?`,
        [workspaceId, collectionPath],
      )
      if (svRows.length > 0) {
        savedViewIds = new Set(svRows.map((r) => String(r.view_id)))
      }
    } catch {
      savedViewIds = null
    }

    let count = 0
    if (savedViewIds) {
      const policyRows = await conn.query<{ record_id: string }>(
        `SELECT record_id FROM resource_policies
         WHERE workspace_id = ? AND collection = '/views'
           AND substr(record_id, 1, ?) = ?
           AND access_mode = 'members'`,
        [workspaceId, tablePrefix.length, tablePrefix],
      )
      for (const p of policyRows) {
        if (savedViewIds.has(p.record_id.slice(tablePrefix.length))) count += 1
      }
    } else {
      const row = await conn.queryOne<{ cnt?: number }>(
        `SELECT COUNT(*) AS cnt FROM resource_policies
         WHERE workspace_id = ? AND collection = '/views'
           AND substr(record_id, 1, ?) = ?
           AND access_mode = 'members'`,
        [workspaceId, tablePrefix.length, tablePrefix],
      )
      count = Number(row?.cnt ?? 0)
    }

    if (count <= 1) {
      throw new CollabError('至少保留一个空间视图', 400)
    }
  }

  async setRecordAccessModeAsync(
    actorId: string,
    collection: string,
    recordId: string,
    accessMode: 'private' | 'members',
    memberDefaultRole?: 'viewer' | 'editor',
  ) {
    const workspaceId = await this.core.activeWorkspaceIdAsync()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    await this.core.requireMemberAsync(actorId, workspaceId)
    const target = this.core.resolveRecordTarget(collection, recordId)
    if (target.collection === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (target.collection === '/comments' || target.collection === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    let effectiveDefaultRole: 'viewer' | 'editor' | undefined = memberDefaultRole
    if (target.collection === '/agents' && accessMode === 'members') {
      if (memberDefaultRole === 'editor') {
        const validated = await this.core.validateAgentShareRoleAsync(workspaceId, 'editor', 'internal')
        effectiveDefaultRole = validated === 'editor' ? 'editor' : 'viewer'
      } else {
        effectiveDefaultRole = 'viewer'
      }
    }
    if (target.collection === '/views' && accessMode === 'private') {
      await this.assertWorkspaceViewRemainsForPrivatizeAsync(workspaceId, target.recordId)
    }
    const resource = { type: 'record' as const, workspaceId, collection: target.collection, recordId: target.recordId }
    try {
      await this.core.authorization.setAccessModeAsync(
        { type: 'account', accountId: actorId, workspaceId },
        resource,
        accessMode,
        effectiveDefaultRole,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('permission denied')) throw new CollabError('没有权限', 403)
      throw new CollabError(message, 400)
    }
    this.core.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.mode',
      collection: target.collection,
      recordId: target.recordId,
      detail: accessMode === 'private' ? '切换为仅受邀人员可见' : '切换为空间全员可见',
    })
    return this.recordAccessAsync(actorId, collection, recordId)
  }

  async shareWithEmailAsync(
    actorId: string,
    collection: string,
    recordId: string,
    email: string,
    role: ResourceRole = 'editor',
    collaboratorKind: 'internal' | 'external' = 'external',
    now = Date.now(),
  ) {
    const workspaceId = await this.core.activeWorkspaceIdAsync()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    await this.core.requireMemberAsync(actorId, workspaceId)
    const target = this.core.resolveRecordTarget(collection, recordId)
    if (target.collection === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (target.collection === '/comments' || target.collection === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    if (collaboratorKind === 'external') {
      await this.core.assertExternalShareAllowedAsync(workspaceId, target.collection)
    }
    const effectiveRole: ResourceRole =
      target.collection === '/agents'
        ? await this.core.validateAgentShareRoleAsync(workspaceId, role, collaboratorKind)
        : role
    const owned = await this.sql.queryOne<{ ok: number }>(
      'SELECT 1 AS ok FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?',
      [workspaceId, target.collection, target.recordId],
    )
    if (!owned) throw new CollabError('记录不在这个工作区', 404)
    const normalized = email.trim().toLowerCase()
    if (!normalized) throw new CollabError('邮箱不能为空', 400)
    const account = await this.sql.queryOne<{ id: string }>('SELECT id FROM accounts WHERE email = ?', [normalized])
    if (!account) throw new CollabError('没有这个邮箱，对方需要先注册', 404)
    const resource = { type: 'record' as const, workspaceId, collection: target.collection, recordId: target.recordId }
    const decision = await this.core.authorization.authorizeAsync(
      { type: 'account', accountId: actorId, workspaceId },
      'resource:share',
      resource,
    )
    if (!decision.allowed) throw new CollabError('没有权限', 403)
    const membership = await this.sql.queryOne<{ member_kind: string }>(
      'SELECT member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?',
      [workspaceId, account.id],
    )
    if (collaboratorKind === 'internal') {
      if (membership?.member_kind !== 'member') {
        throw new CollabError('内部协作者必须先加入当前空间', 409)
      }
    } else {
      if (membership?.member_kind === 'member') {
        throw new CollabError('这个账号已经是内部空间成员', 409)
      }
      if (membership?.member_kind === 'guest') {
        throw new CollabError('临时访客不能转为外部协作者', 409)
      }
      await this.sql.execute(
        `INSERT INTO workspace_members (workspace_id, account_id, role, member_kind, created_at)
         VALUES (?, ?, 'member', 'external', ?)
         ON CONFLICT(workspace_id, account_id) DO NOTHING`,
        [workspaceId, account.id, now],
      )
      this.core.invalidateMemberCache(workspaceId, account.id)
    }
    await this.core.authorization.grantAsync(actorId, resource, 'account', account.id, effectiveRole, now)
    this.core.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.grant',
      collection: target.collection,
      recordId: target.recordId,
      detail: `授权给 ${normalized}（${effectiveRole}）`,
      now,
    })
    return this.accessRowsAsync(workspaceId, target.collection, target.recordId)
  }

  async shareWithAccountAsync(
    actorId: string,
    collection: string,
    recordId: string,
    targetAccountId: string,
    role: ResourceRole = 'editor',
    now = Date.now(),
  ) {
    const workspaceId = await this.core.activeWorkspaceIdAsync()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    await this.core.requireMemberAsync(actorId, workspaceId)
    const normalizedId = targetAccountId.trim()
    if (!normalizedId) throw new CollabError('目标账号不能为空', 400)
    if (normalizedId === actorId) throw new CollabError('无需给自己重复授权', 400)
    const target = this.core.resolveRecordTarget(collection, recordId)
    if (target.collection === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (target.collection === '/comments' || target.collection === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    const [owned, account, membership] = await Promise.all([
      this.sql.queryOne<{ ok: number }>(
        'SELECT 1 AS ok FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?',
        [workspaceId, target.collection, target.recordId],
      ),
      this.sql.queryOne<{ id: string; email?: string; name?: string }>(
        'SELECT id, email, name FROM accounts WHERE id = ?',
        [normalizedId],
      ),
      this.sql.queryOne<{ member_kind: string }>(
        'SELECT member_kind FROM workspace_members WHERE workspace_id = ? AND account_id = ?',
        [workspaceId, normalizedId],
      ),
    ])
    if (!owned) throw new CollabError('记录不在这个工作区', 404)
    if (!account) throw new CollabError('目标账号不存在', 404)
    if (!membership || membership.member_kind === 'guest') {
      throw new CollabError('对方不是当前空间的成员或外部协作者', 409)
    }
    const collabKind: 'internal' | 'external' = membership.member_kind === 'member' ? 'internal' : 'external'
    if (collabKind === 'external') {
      await this.core.assertExternalShareAllowedAsync(workspaceId, target.collection)
    }
    const effectiveRole: ResourceRole =
      target.collection === '/agents'
        ? await this.core.validateAgentShareRoleAsync(workspaceId, role, collabKind)
        : role
    const resource = { type: 'record' as const, workspaceId, collection: target.collection, recordId: target.recordId }
    const decision = await this.core.authorization.authorizeAsync(
      { type: 'account', accountId: actorId, workspaceId },
      'resource:share',
      resource,
    )
    if (!decision.allowed) throw new CollabError('没有权限', 403)
    await this.core.authorization.grantAsync(actorId, resource, 'account', account.id, effectiveRole, now)
    this.core.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.grant',
      collection: target.collection,
      recordId: target.recordId,
      detail: `授权给 ${account.name || account.email || account.id}（${effectiveRole}）`,
      now,
    })
    return this.accessRowsAsync(workspaceId, target.collection, target.recordId)
  }

  async revokeRecordGrantAsync(
    actorId: string,
    collection: string,
    recordId: string,
    subjectType: 'account' | 'member_view' | 'channel',
    subjectId: string,
  ) {
    const workspaceId = await this.core.activeWorkspaceIdAsync()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    const target = this.core.resolveRecordTarget(collection, recordId)
    const resource = { type: 'record' as const, workspaceId, collection: target.collection, recordId: target.recordId }
    const decision = await this.core.authorization.authorizeAsync(
      { type: 'account', accountId: actorId, workspaceId },
      'resource:manage-permissions',
      resource,
    )
    if (!decision.allowed) throw new CollabError('没有权限', 403)
    const policy = await this.sql.queryOne<{ owner_account_id?: string }>(
      `SELECT owner_account_id FROM resource_policies
       WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
      [workspaceId, target.collection, target.recordId],
    )
    if (subjectType === 'account' && subjectId === policy?.owner_account_id) {
      throw new CollabError('不能移除数据创建者', 400)
    }
    if (subjectType === 'account' && subjectId === actorId) {
      throw new CollabError('不能移除自己的权限', 400)
    }
    const removed = await this.sql.execute(
      `DELETE FROM record_grants
       WHERE workspace_id = ? AND collection = ? AND record_id = ?
         AND subject_type = ? AND subject_id = ?`,
      [workspaceId, target.collection, target.recordId, subjectType, subjectId],
    )
    if (!removed.changes) throw new CollabError('协作者不存在', 404)
    if (subjectType === 'account') {
      await this.deps.cleanupExternalMembershipAsync?.(workspaceId, subjectId)
    }
    this.core.authorization.invalidate(workspaceId, target.collection, target.recordId)
    this.core.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.revoke',
      collection: target.collection,
      recordId: target.recordId,
      detail: `移除了协作者权限（${subjectType}）`,
    })
    return this.accessRowsAsync(workspaceId, target.collection, target.recordId)
  }

  async grantChannelAsync(
    actorId: string,
    collection: string,
    recordId: string,
    channelId: string,
    role: ResourceRole,
    now = Date.now(),
  ) {
    const workspaceId = await this.core.activeWorkspaceIdAsync()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    await this.core.requireMemberAsync(actorId, workspaceId)
    const normalizedChannelId = channelId.trim()
    if (!normalizedChannelId) throw new CollabError('聊天组不能为空', 400)
    const target = this.core.resolveRecordTarget(collection, recordId)
    if (target.collection === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (target.collection === '/comments' || target.collection === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    const effectiveRole: ResourceRole =
      target.collection === '/agents'
        ? await this.core.validateAgentShareRoleAsync(workspaceId, role, 'internal')
        : role
    const owned = await this.sql.queryOne<{ ok: number }>(
      'SELECT 1 AS ok FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?',
      [workspaceId, target.collection, target.recordId],
    )
    if (!owned) throw new CollabError('记录不在这个工作区', 404)
    try {
      await this.core.authorization.grantAsync(
        actorId,
        { type: 'record', workspaceId, collection: target.collection, recordId: target.recordId },
        'channel',
        normalizedChannelId,
        effectiveRole,
        now,
      )
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (msg.includes('INVALID_CHANNEL_SUBJECT')) {
        throw new CollabError('仅支持授权给当前空间内可见的群聊', 400)
      }
      if (msg.includes('permission denied')) throw new CollabError('没有权限', 403)
      throw new CollabError(msg, 400)
    }
    const chName = await this.channelNameAsync(workspaceId, normalizedChannelId)
    this.core.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.grant',
      collection: target.collection,
      recordId: target.recordId,
      detail: `授权给聊天组「${chName}」（${effectiveRole}）`,
      now,
    })
    return this.accessRowsAsync(workspaceId, target.collection, target.recordId)
  }

  async grantMemberViewAsync(
    actorId: string,
    collection: string,
    recordId: string,
    viewId: string,
    role: ResourceRole,
    now = Date.now(),
  ) {
    const workspaceId = await this.core.activeWorkspaceIdAsync()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    await this.core.requireMemberAsync(actorId, workspaceId)
    const normalizedViewId = viewId.trim()
    if (!normalizedViewId) throw new CollabError('成员视图不能为空', 400)
    const target = this.core.resolveRecordTarget(collection, recordId)
    if (target.collection === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (target.collection === '/comments' || target.collection === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    const effectiveRole: ResourceRole =
      target.collection === '/agents'
        ? await this.core.validateAgentShareRoleAsync(workspaceId, role, 'internal')
        : role
    const owned = await this.sql.queryOne<{ ok: number }>(
      'SELECT 1 AS ok FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?',
      [workspaceId, target.collection, target.recordId],
    )
    if (!owned) throw new CollabError('记录不在这个工作区', 404)
    try {
      await this.core.authorization.grantAsync(
        actorId,
        { type: 'record', workspaceId, collection: target.collection, recordId: target.recordId },
        'member_view',
        normalizedViewId,
        effectiveRole,
        now,
      )
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (msg.includes('LOCKED_MEMBER_VIEW_REQUIRED')) {
        throw new CollabError('只有管理员锁定的成员视图可以作为动态组授权', 400)
      }
      if (msg.includes('permission denied')) throw new CollabError('没有权限', 403)
      throw new CollabError(msg, 400)
    }
    this.core.recordActivity({
      workspaceId,
      actorId,
      category: 'access',
      action: 'access.grant',
      collection: target.collection,
      recordId: target.recordId,
      detail: `授权给锁定成员视图 ${normalizedViewId}（${role}）`,
      now,
    })
    return this.accessRowsAsync(workspaceId, target.collection, target.recordId)
  }

  async channelBatchParticipantsAsync(
    workspaceId: string,
    channelId: string,
  ): Promise<{ accountIds: string[]; agentIds: string[] }> {
    if (!workspaceId || !channelId) return { accountIds: [], agentIds: [] }
    try {
      const wsSql = this.core.workspaceSql(workspaceId)
      const channel = await wsSql.queryOne<{ id: string; access_mode?: string }>(
        `SELECT id, access_mode FROM channels WHERE id = ? AND workspace_id = ? LIMIT 1`,
        [channelId, workspaceId],
      )
      if (!channel) return { accountIds: [], agentIds: [] }
      const rows = await wsSql.query<{ member_type: string; member_id: string }>(
        `SELECT member_type, member_id FROM channel_members WHERE channel_id = ?`,
        [channelId],
      )
      const accountIds = new Set<string>()
      const agentIds = new Set<string>()
      for (const row of rows) {
        const cleanId = String(row.member_id ?? '').trim()
        if (!cleanId) continue
        if (row.member_type === 'agent') agentIds.add(cleanId)
        else if (row.member_type === 'account' && (await this.core.isMemberAsync(cleanId, workspaceId))) {
          accountIds.add(cleanId)
        }
      }
      if (channel.access_mode === 'workspace') {
        const internal = await this.sql.query<{ account_id: string }>(
          `SELECT account_id FROM workspace_members
           WHERE workspace_id = ? AND COALESCE(member_kind, 'member') = 'member'`,
          [workspaceId],
        )
        for (const row of internal) {
          const cleanId = String(row.account_id ?? '').trim()
          if (cleanId) accountIds.add(cleanId)
        }
      }
      return { accountIds: [...accountIds], agentIds: [...agentIds] }
    } catch {
      return { accountIds: [], agentIds: [] }
    }
  }

  async listGrantableChannelsAsync(
    actorId: string,
    workspaceId: string,
  ): Promise<Array<{ id: string; name: string; memberCount: number; accessMode: 'private' | 'workspace'; grantCount: number }>> {
    if (!workspaceId || !actorId) return []
    try {
      const wsSql = this.core.workspaceSql(workspaceId)
      const [memberRow, wsMemberRows, grantRows] = await Promise.all([
        this.sql.queryOne<{ role?: string }>(
          `SELECT role FROM workspace_members WHERE workspace_id = ? AND account_id = ? LIMIT 1`,
          [workspaceId, actorId],
        ),
        this.sql.query<{ account_id: string }>(
          `SELECT account_id FROM workspace_members WHERE workspace_id = ?`,
          [workspaceId],
        ),
        this.sql.query<{ subject_id: string; cnt: number }>(
          `SELECT subject_id, COUNT(*) AS cnt FROM record_grants
           WHERE workspace_id = ? AND subject_type = 'channel'
           GROUP BY subject_id`,
          [workspaceId],
        ),
      ])
      const isWsAdmin = memberRow?.role === 'owner' || memberRow?.role === 'admin'
      const wsMemberIds = new Set(wsMemberRows.map((r) => r.account_id))
      const grantCounts = new Map<string, number>()
      for (const g of grantRows) grantCounts.set(g.subject_id, Number(g.cnt ?? 0))

      const rows = await wsSql.query<{ id: string; name: string; access_mode: string }>(
        `SELECT c.id, c.name, c.access_mode
         FROM channels c
         WHERE c.workspace_id = ?
           AND COALESCE(c.kind, 'channel') != 'dm'
           AND (
             ? = 1
             OR c.access_mode = 'workspace'
             OR EXISTS (
               SELECT 1 FROM channel_members cm2
               WHERE cm2.channel_id = c.id AND cm2.member_type = 'account' AND cm2.member_id = ?
             )
           )
         ORDER BY c.updated_at DESC, c.created_at DESC
         LIMIT 200`,
        [workspaceId, isWsAdmin ? 1 : 0, actorId],
      )
      if (rows.length === 0) return []
      const channelIds = rows.map((r) => r.id)
      const placeholders = channelIds.map(() => '?').join(', ')
      const cmRows = await wsSql.query<{ channel_id: string; member_id: string }>(
        `SELECT channel_id, member_id FROM channel_members
         WHERE channel_id IN (${placeholders}) AND member_type = 'account'`,
        channelIds,
      )
      const memberCounts = new Map<string, number>()
      for (const cm of cmRows) {
        if (!wsMemberIds.has(cm.member_id)) continue
        memberCounts.set(cm.channel_id, (memberCounts.get(cm.channel_id) ?? 0) + 1)
      }
      return rows.map((r) => ({
        id: r.id,
        name: String(r.name || r.id).trim(),
        memberCount: memberCounts.get(r.id) ?? 0,
        accessMode: r.access_mode === 'workspace' ? 'workspace' : 'private',
        grantCount: grantCounts.get(r.id) ?? 0,
      }))
    } catch {
      return []
    }
  }

  async cleanupChannelGrantsAsync(workspaceId: string, channelId: string): Promise<number> {
    if (!channelId) return 0
    const removed = workspaceId
      ? await this.sql.execute(
          `DELETE FROM record_grants
           WHERE workspace_id = ? AND subject_type = 'channel' AND subject_id = ?`,
          [workspaceId, channelId],
        )
      : await this.sql.execute(
          `DELETE FROM record_grants
           WHERE subject_type = 'channel' AND subject_id = ?`,
          [channelId],
        )
    if (workspaceId) this.core.authorization.invalidateWorkspace(workspaceId)
    else this.core.authorization.invalidateAll()
    return Number(removed.changes ?? 0)
  }

  async memberViewGrantCountAsync(workspaceId: string, viewId: string): Promise<number> {
    if (!workspaceId || !viewId) return 0
    const row = await this.sql.queryOne<{ cnt?: number }>(
      `SELECT COUNT(*) AS cnt FROM record_grants
       WHERE workspace_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
      [workspaceId, viewId],
    )
    return Number(row?.cnt ?? 0)
  }

  async memberViewGrantCountsAsync(workspaceId: string): Promise<Map<string, number>> {
    const out = new Map<string, number>()
    if (!workspaceId) return out
    const rows = await this.sql.query<{ subject_id: string; cnt: number }>(
      `SELECT subject_id, COUNT(*) AS cnt FROM record_grants
       WHERE workspace_id = ? AND subject_type = 'member_view'
       GROUP BY subject_id`,
      [workspaceId],
    )
    for (const row of rows) {
      if (row.subject_id) out.set(row.subject_id, Number(row.cnt ?? 0))
    }
    return out
  }

  async freezeMemberViewGrantsAsync(
    actorId: string,
    workspaceId: string,
    viewId: string,
    memberIds: string[],
    now = Date.now(),
  ): Promise<{ frozenRecords: number; expandedGrants: number }> {
    await this.core.requireManagerAsync(actorId, workspaceId)
    const normalizedViewId = viewId.trim()
    if (!normalizedViewId) return { frozenRecords: 0, expandedGrants: 0 }
    const refs = await this.sql.query<{
      collection: string
      record_id: string
      role: ResourceRole
      granted_by: string
    }>(
      `SELECT collection, record_id, role, granted_by
       FROM record_grants
       WHERE workspace_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
      [workspaceId, normalizedViewId],
    )
    if (!refs.length) return { frozenRecords: 0, expandedGrants: 0 }
    const uniqueMembers = [...new Set(memberIds.map((m) => m.trim()).filter(Boolean))]
    let expandedGrants = 0
    await this.sql.transaction(async (tx) => {
      for (const ref of refs) {
        const ownerRow = await tx.queryOne<{ owner_account_id?: string }>(
          `SELECT owner_account_id FROM resource_policies
           WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
          [workspaceId, ref.collection, ref.record_id],
        )
        for (const memberId of uniqueMembers) {
          if (ownerRow?.owner_account_id && memberId === ownerRow.owner_account_id) continue
          const existing = await tx.queryOne<{ role: string }>(
            `SELECT role FROM record_grants
             WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'account' AND subject_id = ?`,
            [workspaceId, ref.collection, ref.record_id, memberId],
          )
          if (!existing) {
            await tx.execute(
              `INSERT INTO record_grants
                (workspace_id, collection, record_id, subject_type, subject_id, role, granted_by, created_at)
               VALUES (?, ?, ?, 'account', ?, ?, ?, ?)`,
              [workspaceId, ref.collection, ref.record_id, memberId, ref.role, actorId, now],
            )
            expandedGrants += 1
          } else if ((ROLE_RANK[ref.role] ?? 0) > (ROLE_RANK[existing.role as ResourceRole] ?? 0)) {
            await tx.execute(
              `UPDATE record_grants SET role = ?, granted_by = ?, created_at = ?
               WHERE workspace_id = ? AND collection = ? AND record_id = ? AND subject_type = 'account' AND subject_id = ?`,
              [ref.role, actorId, now, workspaceId, ref.collection, ref.record_id, memberId],
            )
            expandedGrants += 1
          }
        }
      }
      await tx.execute(
        `DELETE FROM record_grants
         WHERE workspace_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
        [workspaceId, normalizedViewId],
      )
    })
    this.core.authorization.invalidateWorkspace(workspaceId)
    return { frozenRecords: refs.length, expandedGrants }
  }

  async revokeAllMemberViewGrantsAsync(
    actorId: string,
    workspaceId: string,
    viewId: string,
  ): Promise<{ revokedRecords: number }> {
    await this.core.requireManagerAsync(actorId, workspaceId)
    const normalizedViewId = viewId.trim()
    if (!normalizedViewId) return { revokedRecords: 0 }
    const res = await this.sql.execute(
      `DELETE FROM record_grants
       WHERE workspace_id = ? AND subject_type = 'member_view' AND subject_id = ?`,
      [workspaceId, normalizedViewId],
    )
    this.core.authorization.invalidateWorkspace(workspaceId)
    return { revokedRecords: Number(res.changes) }
  }

  async previewBatchRecordPermissionsAsync(
    actorId: string,
    collection: string,
    recordIds: string[],
  ): Promise<BatchPermissionPreviewResult> {
    const workspaceId = await this.core.activeWorkspaceIdAsync()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    await this.core.requireMemberAsync(actorId, workspaceId)
    const normalizedCol = collection.trim()
    if (!normalizedCol.startsWith('/')) throw new CollabError('集合路径不合法', 400)
    const uniqueIds = [...new Set(recordIds.map((item) => String(item ?? '').trim()).filter(Boolean))]
    if (!uniqueIds.length) {
      return { collection: normalizedCol, totalCount: 0, manageableCount: 0, skippedCount: 0, manageableIds: [] }
    }
    const actor = { type: 'account' as const, accountId: actorId, workspaceId }
    await this.core.authorization.preloadCollectionAsync(workspaceId, normalizedCol, actorId)
    try {
      const manageableIds: string[] = []
      for (const rawId of uniqueIds) {
        const target = this.core.resolveRecordTarget(normalizedCol, rawId)
        const decision = await this.core.authorization.authorizeAsync(actor, 'resource:manage-permissions', {
          type: 'record',
          workspaceId,
          collection: target.collection,
          recordId: target.recordId,
        })
        if (decision.allowed) manageableIds.push(rawId)
      }
      return {
        collection: normalizedCol,
        totalCount: uniqueIds.length,
        manageableCount: manageableIds.length,
        skippedCount: uniqueIds.length - manageableIds.length,
        manageableIds,
      }
    } finally {
      this.core.authorization.releaseCollection(workspaceId, normalizedCol, actorId)
    }
  }

  async batchUpdateRecordPermissionsAsync(
    actorId: string,
    input: BatchPermissionApplyInput,
    now = Date.now(),
  ): Promise<BatchPermissionApplyResult> {
    const workspaceId = await this.core.activeWorkspaceIdAsync()
    if (!workspaceId) throw new CollabError('没有工作区', 400)
    await this.core.requireMemberAsync(actorId, workspaceId)
    const normalizedCol = input.collection.trim()
    if (!normalizedCol.startsWith('/')) throw new CollabError('集合路径不合法', 400)
    if (normalizedCol === '/notices') {
      throw new CollabError('该数据类型仅自己可见，不支持分享', 400)
    }
    if (normalizedCol === '/comments' || normalizedCol === '/editor-blocks') {
      throw new CollabError('该衍生数据类型权限跟随源记录，不支持独立分享', 400)
    }
    if (normalizedCol === '/agents') {
      if (input.mode === 'grant' && input.role) {
        const validated = await this.core.validateAgentShareRoleAsync(workspaceId, input.role, 'internal')
        input = { ...input, role: validated }
      }
      if (input.mode === 'access_mode' && input.accessMode === 'members') {
        if (input.memberDefaultRole === 'editor') {
          const validated = await this.core.validateAgentShareRoleAsync(workspaceId, 'editor', 'internal')
          input = { ...input, memberDefaultRole: validated === 'editor' ? 'editor' : 'viewer' }
        } else {
          input = { ...input, memberDefaultRole: 'viewer' }
        }
      }
    }
    const uniqueIds = [...new Set((input.recordIds ?? []).map((item) => String(item ?? '').trim()).filter(Boolean))]
    if (!uniqueIds.length) {
      return { collection: normalizedCol, totalCount: 0, updatedCount: 0, skippedCount: 0, updatedIds: [] }
    }
    const actor = { type: 'account' as const, accountId: actorId, workspaceId }
    const subjects: BatchPermissionSubject[] = (input.subjects ?? [])
      .map((s) => ({ subjectType: s.subjectType, subjectId: String(s.subjectId ?? '').trim() }))
      .filter(
        (s): s is BatchPermissionSubject =>
          (s.subjectType === 'account' || s.subjectType === 'member_view' || s.subjectType === 'channel') &&
          Boolean(s.subjectId),
      )

    if (input.mode === 'grant') {
      if (!subjects.length) throw new CollabError('请至少选择一个协作者、成员视图或聊天组', 400)
      if (!input.role || !['viewer', 'commenter', 'editor', 'manager'].includes(input.role)) {
        throw new CollabError('不支持的权限角色', 400)
      }
      for (const s of subjects) {
        if (
          s.subjectType === 'member_view' &&
          !(await this.core.authorization.isLockedMemberViewAsync(workspaceId, s.subjectId))
        ) {
          throw new CollabError('只有管理员锁定的成员视图可以作为动态组授权', 400)
        }
        if (
          s.subjectType === 'channel' &&
          !(await this.core.authorization.isGrantableChannelAsync(workspaceId, s.subjectId, actorId))
        ) {
          throw new CollabError('仅支持授权给当前空间内可见的群聊', 400)
        }
      }
    } else if (input.mode === 'revoke') {
      if (!subjects.length) throw new CollabError('请至少选择一个要移除的协作者、成员视图或聊天组', 400)
    } else if (input.mode === 'access_mode') {
      if (input.accessMode !== 'private' && input.accessMode !== 'members') {
        throw new CollabError('不支持的访问模式', 400)
      }
    } else {
      throw new CollabError('不支持的批量授权动作', 400)
    }

    const activeActor = await this.core.authorization.currentActorAsync()
    const authActor =
      activeActor && (activeActor.type === 'agent' || activeActor.type === 'mcp') && activeActor.accountId === actorId
        ? activeActor
        : actor

    // Pre-check permissions, policies, and view invariants BEFORE opening the write transaction
    // so we never issue out-of-transaction queries on `this.sql` / `wsSql` while holding `tx`
    // (prevents single-connection SQLite deadlocks and PG connection-pool exhaustion).
    const manageable: Array<{
      rawId: string
      target: { collection: string; recordId: string }
      resource: { type: 'record'; workspaceId: string; collection: string; recordId: string }
      effectiveRole: ResourceRole
      ownerId: string
      currentAccessMode: string
      currentMemberDefaultRole: 'viewer' | 'editor'
    }> = []
    if (input.mode === 'access_mode' && input.accessMode === 'members') {
      if ((await this.core.authorization.membershipKindAsync(actorId, workspaceId)) !== 'member') {
        return {
          collection: normalizedCol,
          totalCount: uniqueIds.length,
          updatedCount: 0,
          skippedCount: uniqueIds.length,
          updatedIds: [],
        }
      }
    }
    await this.core.authorization.preloadCollectionAsync(workspaceId, normalizedCol, actorId)
    try {
      for (const rawId of uniqueIds) {
        const target = this.core.resolveRecordTarget(normalizedCol, rawId)
        const resource = {
          type: 'record' as const,
          workspaceId,
          collection: target.collection,
          recordId: target.recordId,
        }
        const decision = await this.core.authorization.authorizeAsync(authActor, 'resource:manage-permissions', resource)
        if (!decision.allowed) continue
        const policyRow = await this.sql.queryOne<{
          owner_account_id?: string
          access_mode?: string
          member_default_role?: 'viewer' | 'editor'
        }>(
          `SELECT owner_account_id, access_mode, member_default_role FROM resource_policies
           WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
          [workspaceId, target.collection, target.recordId],
        )
        if (input.mode === 'access_mode' && !policyRow) continue
        manageable.push({
          rawId,
          target,
          resource,
          effectiveRole: decision.effectiveRole,
          ownerId: policyRow?.owner_account_id ?? '',
          currentAccessMode: policyRow?.access_mode ?? 'private',
          currentMemberDefaultRole: policyRow?.member_default_role === 'editor' ? 'editor' : 'viewer',
        })
      }
    } finally {
      this.core.authorization.releaseCollection(workspaceId, normalizedCol, actorId)
    }

    // For /views privatize checks, prefetch saved_views IDs per table outside `this.sql.transaction`
    const savedViewIdsByTable = new Map<string, Set<string> | null>()
    if (input.mode === 'access_mode' && input.accessMode === 'private') {
      for (const item of manageable) {
        if (item.target.collection !== '/views') continue
        const sep = item.target.recordId.indexOf('::')
        if (sep <= 0) continue
        const tableName = item.target.recordId.slice(0, sep)
        if (savedViewIdsByTable.has(tableName)) continue
        try {
          const wsSql = this.core.workspaceSql(workspaceId)
          const svRows = await wsSql.query<{ view_id: string }>(
            `SELECT view_id FROM saved_views
             WHERE (workspace_id = ? OR workspace_id = '') AND collection = ?`,
            [workspaceId, `/${tableName}`],
          )
          savedViewIdsByTable.set(tableName, svRows.length > 0 ? new Set(svRows.map((r) => String(r.view_id))) : null)
        } catch {
          savedViewIdsByTable.set(tableName, null)
        }
      }
    }

    const touchedCollections = new Set<string>([normalizedCol])
    const updatedIds: string[] = []
    const revokedAccountIds = new Set<string>()
    await this.sql.transaction(async (tx) => {
      for (const item of manageable) {
        const { rawId, target, resource, effectiveRole, ownerId } = item
        if (input.mode === 'access_mode') {
          if (target.collection === '/views' && input.accessMode === 'private') {
            const sep = target.recordId.indexOf('::')
            if (sep > 0) {
              const tableName = target.recordId.slice(0, sep)
              const tablePrefix = `${tableName}::`
              const curRow = await tx.queryOne<{ access_mode?: string }>(
                `SELECT access_mode FROM resource_policies
                 WHERE workspace_id = ? AND collection = '/views' AND record_id = ?`,
                [workspaceId, target.recordId],
              )
              if (curRow?.access_mode === 'members') {
                const svIds = savedViewIdsByTable.get(tableName) ?? null
                let count = 0
                if (svIds) {
                  const pRows = await tx.query<{ record_id: string }>(
                    `SELECT record_id FROM resource_policies
                     WHERE workspace_id = ? AND collection = '/views'
                       AND substr(record_id, 1, ?) = ?
                       AND access_mode = 'members'`,
                    [workspaceId, tablePrefix.length, tablePrefix],
                  )
                  for (const p of pRows) {
                    if (svIds.has(p.record_id.slice(tablePrefix.length))) count += 1
                  }
                } else {
                  const cRow = await tx.queryOne<{ cnt?: number }>(
                    `SELECT COUNT(*) AS cnt FROM resource_policies
                     WHERE workspace_id = ? AND collection = '/views'
                       AND substr(record_id, 1, ?) = ?
                       AND access_mode = 'members'`,
                    [workspaceId, tablePrefix.length, tablePrefix],
                  )
                  count = Number(cRow?.cnt ?? 0)
                }
                if (count <= 1) continue
              }
            }
          }
          const nextDefaultRole: 'viewer' | 'editor' =
            input.memberDefaultRole ??
            (input.accessMode === 'members'
              ? item.currentAccessMode === 'members'
                ? item.currentMemberDefaultRole
                : 'editor'
              : item.currentMemberDefaultRole)
          await tx.execute(
            `UPDATE resource_policies
             SET access_mode = ?, member_default_role = ?
             WHERE workspace_id = ? AND collection = ? AND record_id = ?`,
            [input.accessMode!, nextDefaultRole, workspaceId, target.collection, target.recordId],
          )
          this.core.authorization.evictPolicyCache(workspaceId, target.collection, target.recordId)
          touchedCollections.add(target.collection)
          updatedIds.push(rawId)
          continue
        }

        let recordChanged = false
        for (const subject of subjects) {
          if (subject.subjectType === 'account' && (subject.subjectId === ownerId || subject.subjectId === actorId)) {
            continue
          }
          if (input.mode === 'grant') {
            if (ownerId && ROLE_RANK[input.role!] > ROLE_RANK[effectiveRole]) {
              continue
            }
            await upsertRecordGrantRowAsync(
              tx,
              actorId,
              resource,
              subject.subjectType,
              subject.subjectId,
              input.role!,
              now,
            )
            recordChanged = true
          } else {
            const removed = await tx.execute(
              `DELETE FROM record_grants
               WHERE workspace_id = ? AND collection = ? AND record_id = ?
                 AND subject_type = ? AND subject_id = ?`,
              [workspaceId, target.collection, target.recordId, subject.subjectType, subject.subjectId],
            )
            if (Number(removed.changes) > 0) {
              recordChanged = true
              if (subject.subjectType === 'account') revokedAccountIds.add(subject.subjectId)
            }
          }
        }
        if (recordChanged) {
          touchedCollections.add(target.collection)
          updatedIds.push(rawId)
        }
      }
      for (const accountId of revokedAccountIds) {
        await this.deps.cleanupExternalMembershipAsync?.(workspaceId, accountId, tx)
      }
    })

    for (const col of touchedCollections) {
      this.core.authorization.invalidate(workspaceId, col)
    }
    if (updatedIds.length > 0) {
      const detail =
        input.mode === 'access_mode'
          ? `批量修改 ${updatedIds.length} 条记录为${input.accessMode === 'members' ? '空间全员可见' : '仅受邀人员可见'}`
          : input.mode === 'grant'
            ? `批量授权 ${updatedIds.length} 条记录（${input.role}）`
            : `批量移除 ${updatedIds.length} 条记录的协作者`
      this.core.recordActivity({
        workspaceId,
        actorId,
        category: 'access',
        action: 'access.batch',
        collection: normalizedCol,
        detail,
        now,
      })
    }
    return {
      collection: normalizedCol,
      totalCount: uniqueIds.length,
      updatedCount: updatedIds.length,
      skippedCount: uniqueIds.length - updatedIds.length,
      updatedIds,
    }
  }
}
