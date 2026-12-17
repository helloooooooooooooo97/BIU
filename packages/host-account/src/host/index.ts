import type { Context } from 'cordis'
import { getDatabasePort, getNoticesPort, getRealtimePort } from '@biu/host-runtime/ports'
import { resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import type { ResourceRole } from './authorization.ts'
import { AccountService, type AccountConfig } from './account-service.ts'
import { registerActivationRoutes } from './activations-routes.ts'
import { registerAuthRoutes } from './auth-routes.ts'
import { registerWorkspaceRoutes } from './workspace-routes.ts'
import { registerMemberRoutes } from './member-routes.ts'
import { createAccountRouteKit, requestPublicOrigin } from './route-kit.ts'
import {
  enrichInheritanceTitles,
  mergeNoticeContent,
  resolveRecordTitleForNotice,
  roleLabelZh,
} from './access-helpers.ts'

import { ACCOUNT_ERROR_CODES, inferCollabErrorCode, type AccountErrorCode } from './error-codes.ts'

export type { Actor, Action, ResourceRef, ResourceRole, WorkspaceRole, Decision } from './authorization.ts'
export { AccountService, type AccountConfig } from './account-service.ts'
export { ACCOUNT_ERROR_CODES, inferCollabErrorCode, type AccountErrorCode }
export { clientIp } from './rate-limit.ts'

declare module 'cordis' {
  interface Context {
    account: AccountService
  }
  interface Events {
    'account/request'(payload: { accountId?: string; token?: string }): void
    dispose(): void
  }
}

export function getAccountService(ctx: Context): AccountService | undefined {
  try {
    return ctx.get('account') as AccountService | undefined
  } catch {
    return undefined
  }
}

export const name = 'account'
export const inject = [] as const

export function apply(ctx: Context, config: AccountConfig = {}) {
  const account = new AccountService(ctx, config)

  // 跨节点权限缓存失效桥接：本节点权限变更时通过 RealtimeBusPort 广播作用域，其他节点收到后精准清对应缓存。
  ctx.effect(() => {
    const realtime = getRealtimePort(ctx)
    if (!realtime) return () => {}
    let applyingRemote = false
    const unsubLocal = account.store.authorization.onInvalidate((scope) => {
      if (applyingRemote) return
      const payload = {
        ts: Date.now(),
        ...(scope?.workspaceId ? { workspaceId: scope.workspaceId } : {}),
        ...(scope?.collection ? { collection: scope.collection } : {}),
        ...(scope?.recordId ? { recordId: scope.recordId } : {}),
      }
      void (async () => {
        try {
          await realtime.publish('biu:authz:invalidate', payload)
        } catch (error) {
          ctx.logger('account').warn('failed to publish authz invalidation', error)
        }
      })().catch(() => undefined)
    })
    const unsubRemote = realtime.subscribe('biu:authz:invalidate', (message) => {
      if (message.originNodeId && message.originNodeId === realtime.nodeId) return
      const payload = (message.payload && typeof message.payload === 'object' ? message.payload : {}) as {
        workspaceId?: unknown
        collection?: unknown
        recordId?: unknown
        permissionPolicy?: unknown
      }
      const workspaceId = typeof payload.workspaceId === 'string' ? payload.workspaceId.trim() : ''
      const collection = typeof payload.collection === 'string' ? payload.collection.trim() : ''
      const recordId = typeof payload.recordId === 'string' ? payload.recordId.trim() : ''
      const permissionPolicy = payload.permissionPolicy === true
      applyingRemote = true
      try {
        if (workspaceId && collection) {
          // 集合/记录级变更：仅失效对应工作区+集合，绝不清空 tokenAuthCache / accountBasicCache 或其他租户缓存
          account.store.invalidateRemoteRecordPolicyCaches(workspaceId, collection, recordId || undefined)
          account.store.authorization.invalidate(workspaceId, collection, recordId || undefined)
          if (permissionPolicy && collection !== '/agents' && collection !== '/workspace-permissions') {
            account.store.authorization.invalidate(workspaceId, '/workspace-permissions')
          }
        } else if (workspaceId && permissionPolicy) {
          account.store.authorization.invalidate(workspaceId, '/workspace-permissions')
        } else if (workspaceId) {
          // 工作区级变更（成员角色/群聊变更）：仅失效该工作区权限缓存，保留其他工作区与账号认证缓存
          account.store.authorization.invalidateWorkspace(workspaceId)
        } else {
          // 无作用域的全局失效（兼容旧消息或全量重置）
          account.store.clearCaches()
          account.store.authorization.invalidateAll()
        }
      } finally {
        applyingRemote = false
      }
    })
    const unsubSessionRevoked = realtime.subscribe<{ accountId?: unknown }>('biu:session:revoked', (message) => {
      if (message.originNodeId && message.originNodeId === realtime.nodeId) return
      const accountId =
        message.payload && typeof message.payload === 'object' && typeof message.payload.accountId === 'string'
          ? message.payload.accountId.trim()
          : ''
      if (!accountId) return
      account.store.invalidateAccountCaches(accountId)
    })
    return () => {
      unsubLocal()
      unsubRemote()
      unsubSessionRevoked()
    }
  }, 'account.authz.realtime-bridge')

  ctx.inject(['http'], (httpCtx) => {
    registerAccountHttpRoutes(httpCtx, account)
  })
}

function registerAccountHttpRoutes(ctx: Context, account: AccountService) {

  const broadcastAccessChange = (workspaceId: string, scope: 'views' | 'records', path?: string) => {
    const cleanPath = String(path ?? '').trim()
    getDatabasePort(ctx)?.purgeWorkspaceCaches?.(cleanPath || undefined)
    const payload =
      scope === 'views'
        ? { ts: Date.now(), scope: 'views' as const, views: true, ...(cleanPath ? { path: cleanPath } : {}) }
        : { ts: Date.now(), scope: 'records' as const, ...(cleanPath ? { path: cleanPath } : {}) }
    ctx.http.broadcast('database', payload, workspaceId)
  }

  const broadcastRecordAccessChange = (workspaceId: string, collection: string, recordId: string) => {
    if (collection === '/views') {
      const cut = recordId.indexOf('::')
      const targetTable = cut > 0 ? `/${recordId.slice(0, cut).replace(/^\/+/, '')}` : ''
      broadcastAccessChange(workspaceId, 'views', targetTable || '/views')
      return
    }
    broadcastAccessChange(workspaceId, 'records', collection)
  }

  const kit = createAccountRouteKit(ctx, account, broadcastAccessChange, broadcastRecordAccessChange)
  const { authedRoute, requireCollaborativeWorkspace } = kit

  registerAuthRoutes(ctx, account, kit)
  registerWorkspaceRoutes(ctx, account, kit)
  registerMemberRoutes(ctx, account, kit)

  authedRoute('GET', '/api/account/access', async (route, me) => {
    const activeWorkspace = resolveScopedWorkspaceId(ctx)
    if (!activeWorkspace || account.workspaceLocation(activeWorkspace) !== 'cloud') {
      route.send(200, {
        scope: 'personal',
        hasExternalCollaborator: false,
        accessMode: 'private',
        memberDefaultRole: 'viewer',
        ownerId: me.id,
        people: [],
        memberViews: [],
        channels: [],
        roleChain: [],
        local: true,
      })
      return
    }
    const collection = String(route.query.get('collection') ?? '')
    const result = await account.store.recordAccessAsync(me.id, collection, String(route.query.get('recordId') ?? ''))
    const enriched = result.inheritance ? await enrichInheritanceTitles(ctx, result.inheritance) : null
    route.send(200, enriched ? { ...result, inheritance: enriched } : result)
  })

  authedRoute('POST', '/api/account/access', async (route, me) => {
    const activeWorkspace = resolveScopedWorkspaceId(ctx)
    requireCollaborativeWorkspace(activeWorkspace ?? '')
    const body = (await route.json()) as {
      collection?: string
      recordId?: string
      memberViewId?: string
      channelId?: string
      accountId?: string
      email?: string
      role?: ResourceRole
      collaboratorKind?: 'internal' | 'external'
    }
    const collection = String(body.collection ?? '')
    const recordId = String(body.recordId ?? '')
    let role: ResourceRole
    if (body.role === undefined) {
      role = 'editor'
    } else if (
      body.role === 'viewer' ||
      body.role === 'commenter' ||
      body.role === 'editor' ||
      body.role === 'manager'
    ) {
      role = body.role
    } else {
      route.send(400, { error: '无效的权限角色', code: ACCOUNT_ERROR_CODES.INVALID_ROLE })
      return
    }
    const kind = body.collaboratorKind === 'internal' ? 'internal' : 'external'
    const result = body.memberViewId
      ? await account.store.grantMemberViewAsync(me.id, collection, recordId, String(body.memberViewId), role)
      : body.channelId
        ? await account.store.grantChannelAsync(me.id, collection, recordId, String(body.channelId), role)
        : body.accountId
          ? await account.store.shareWithAccountAsync(me.id, collection, recordId, String(body.accountId), role)
          : await account.store.shareWithEmailAsync(me.id, collection, recordId, String(body.email ?? ''), role, kind)
    broadcastRecordAccessChange(activeWorkspace, collection, recordId)
    route.send(200, result)
  })

  authedRoute('PATCH', '/api/account/access', async (route, me) => {
    const activeWorkspace = resolveScopedWorkspaceId(ctx)
    requireCollaborativeWorkspace(activeWorkspace ?? '')
    const body = (await route.json()) as {
      collection?: string
      recordId?: string
      inheritanceMode?: 'inherit' | 'custom'
      accessMode?: 'private' | 'members'
      memberDefaultRole?: 'viewer' | 'editor'
    }
    const collection = String(body.collection ?? '').trim()
    const recordId = String(body.recordId ?? '').trim()
    const inheritanceMode =
      body.inheritanceMode === 'inherit' ? 'inherit' : body.inheritanceMode === 'custom' ? 'custom' : null
    const accessMode =
      body.accessMode === 'members' ? 'members' : body.accessMode === 'private' ? 'private' : null
    const memberDefaultRole =
      body.memberDefaultRole === 'viewer' || body.memberDefaultRole === 'editor' ? body.memberDefaultRole : undefined
    if (!collection || !recordId || (!inheritanceMode && !accessMode)) {
      route.send(400, { error: '参数不完整', code: ACCOUNT_ERROR_CODES.BAD_REQUEST })
      return
    }
    const result = accessMode
      ? await account.store.setRecordAccessModeAsync(me.id, collection, recordId, accessMode, memberDefaultRole)
      : await account.store.setRecordInheritanceAsync(me.id, collection, recordId, inheritanceMode!)
    broadcastRecordAccessChange(activeWorkspace, collection, recordId)
    route.send(200, result)
  })

  authedRoute('DELETE', '/api/account/access', async (route, me) => {
    const activeWorkspace = resolveScopedWorkspaceId(ctx)
    requireCollaborativeWorkspace(activeWorkspace ?? '')
    const body = (await route.json()) as {
      collection?: string
      recordId?: string
      subjectType?: 'account' | 'member_view' | 'channel'
      subjectId?: string
    }
    const collection = String(body.collection ?? '')
    const recordId = String(body.recordId ?? '')
    const subjectType =
      body.subjectType === 'member_view' ? 'member_view' : body.subjectType === 'channel' ? 'channel' : 'account'
    const result = await account.store.revokeRecordGrantAsync(
      me.id,
      collection,
      recordId,
      subjectType,
      String(body.subjectId ?? ''),
    )
    broadcastRecordAccessChange(activeWorkspace, collection, recordId)
    route.send(200, result)
  })

  authedRoute('POST', '/api/account/access/guest-invite', async (route, me) => {
    const activeWorkspace = resolveScopedWorkspaceId(ctx)
    requireCollaborativeWorkspace(activeWorkspace ?? '')
    const body = (await route.json()) as {
      collection?: string
      recordId?: string
      viewId?: string
      role?: string
      expiresInHours?: number
    }
    const invite = await account.store.createGuestInviteAsync(
      me.id,
      String(body.collection ?? ''),
      String(body.recordId ?? ''),
      body.role === 'editor' ? 'editor' : 'viewer',
      Number(body.expiresInHours ?? 24),
      Date.now(),
      String(body.viewId ?? ''),
    )
    const guestPath = `/?guestInvite=${encodeURIComponent(invite.token)}`
    const origin = requestPublicOrigin(route)
    route.send(201, {
      ...invite,
      path: guestPath,
      ...(origin ? { url: `${origin}${guestPath}` } : {}),
    })
  })

  authedRoute('POST', '/api/account/access-requests', async (route, me) => {
    const activeWorkspace = resolveScopedWorkspaceId(ctx)
    requireCollaborativeWorkspace(activeWorkspace ?? '')
    const body = (await route.json()) as {
      collection?: string
      recordId?: string
      requestedRole?: string
      note?: string
    }
    const result = await account.store.createAccessRequestAsync(
      me.id,
      String(body.collection ?? ''),
      String(body.recordId ?? ''),
      body.requestedRole ?? 'viewer',
      String(body.note ?? ''),
    )
    if (result.delivered && result.request && result.approverIds.length) {
      const req = result.request
      const notices = getNoticesPort(ctx)
      if (notices?.push) {
        const recordTitle = await resolveRecordTitleForNotice(ctx, req.collection, req.recordId)
        const roleText = roleLabelZh(req.requestedRole)
        const payload = {
          type: 'access-request',
          requestId: req.id,
          collection: req.collection,
          recordId: req.recordId,
          recordTitle,
          requesterId: req.requesterId,
          requesterName: req.requesterName,
          requesterEmail: req.requesterEmail,
          requesterMemberKind: req.requesterMemberKind,
          requestedRole: req.requestedRole,
          note: req.note,
          status: 'pending',
        }
        for (const approverId of result.approverIds) {
          notices.push({
            kind: 'approval',
            sourceKey: `access-request:${req.id}`,
            title: `${req.requesterName} 申请「${recordTitle}」的${roleText}权限`,
            body: req.note || `${req.requesterName} 申请访问 ${req.collection}/${req.recordId}`,
            href: `/database${req.collection}/record/${encodeURIComponent(req.recordId)}`,
            accountId: approverId,
            workspaceId: activeWorkspace,
            content: payload,
          })
        }
      }
    }
    route.send(200, { submitted: result.submitted, updated: result.updated, request: result.request })
  })

  authedRoute('GET', '/api/account/access-requests', async (route, me) => {
    const activeWorkspace = resolveScopedWorkspaceId(ctx)
    if (!activeWorkspace || account.workspaceLocation(activeWorkspace) !== 'cloud') {
      route.send(200, { items: [] })
      return
    }
    const rawScope = route.query.get('scope')
    const rawStatus = route.query.get('status')
    const status =
      rawStatus === 'all' ||
      rawStatus === 'pending' ||
      rawStatus === 'approved' ||
      rawStatus === 'rejected' ||
      rawStatus === 'cancelled'
        ? rawStatus
        : 'pending'
    const items = await account.store.listAccessRequestsAsync(me.id, {
      scope: rawScope === 'mine' ? 'mine' : 'inbox',
      status,
      collection: String(route.query.get('collection') ?? '').trim() || undefined,
      recordId: String(route.query.get('recordId') ?? '').trim() || undefined,
      limit: Number(route.query.get('limit') ?? 100),
    })
    route.send(200, { items })
  })

  authedRoute('POST', '/api/account/access-requests/:id/decide', async (route, me) => {
    const activeWorkspace = resolveScopedWorkspaceId(ctx)
    requireCollaborativeWorkspace(activeWorkspace ?? '')
    const body = (await route.json()) as { decision?: string; grantedRole?: string; decisionNote?: string }
    if (body.decision !== 'approve' && body.decision !== 'reject') {
      route.send(400, { error: 'decision 只能是 approve 或 reject', code: ACCOUNT_ERROR_CODES.INVALID_DECISION })
      return
    }
    const grantedRole =
      body.grantedRole === 'viewer' ||
      body.grantedRole === 'commenter' ||
      body.grantedRole === 'editor' ||
      body.grantedRole === 'manager'
        ? body.grantedRole
        : undefined
    if (body.grantedRole !== undefined && !grantedRole) {
      route.send(400, { error: '无效的授予角色', code: ACCOUNT_ERROR_CODES.INVALID_ROLE })
      return
    }
    const result = await account.store.decideAccessRequestAsync(me.id, String(route.params.id ?? ''), body.decision, {
      ...(grantedRole ? { grantedRole } : {}),
      decisionNote: String(body.decisionNote ?? ''),
    })
    const req = result.request
    if (body.decision === 'approve') {
      broadcastRecordAccessChange(activeWorkspace, req.collection, req.recordId)
    }
    const notices = getNoticesPort(ctx)
    if (notices) {
      notices.updateBySource?.(`access-request:${req.id}`, activeWorkspace, (prev) => ({
        read: true,
        content: mergeNoticeContent(prev.content, {
          status: req.status,
          ...(req.grantedRole ? { grantedRole: req.grantedRole } : {}),
          ...(req.handledByName ? { handledByName: req.handledByName } : {}),
          ...(req.decisionNote ? { decisionNote: req.decisionNote } : {}),
        }),
      }))
      if (body.decision === 'approve') {
        const recordTitle = await resolveRecordTitleForNotice(ctx, req.collection, req.recordId)
        const grantedText = roleLabelZh(req.grantedRole ?? req.requestedRole)
        notices.push?.({
          kind: 'approval',
          sourceKey: `access-request-result:${req.id}`,
          title: `已获得「${recordTitle}」的${grantedText}权限`,
          body: req.decisionNote || `${req.handledByName || '审批人'}已同意你的权限申请，点击可直达。`,
          href: `/database${req.collection}/record/${encodeURIComponent(req.recordId)}`,
          accountId: req.requesterId,
          workspaceId: activeWorkspace,
        })
      } else {
        // 拒绝时不暴露记录真实标题，防止探测
        notices.push?.({
          kind: 'approval',
          sourceKey: `access-request-result:${req.id}`,
          title: `权限申请未通过（${req.collection}/${req.recordId}）`,
          body: req.decisionNote || `${req.handledByName || '审批人'}已拒绝你的权限申请。`,
          href: '',
          accountId: req.requesterId,
          workspaceId: activeWorkspace,
        })
      }
    }
    route.send(200, { request: req })
  })

  authedRoute('POST', '/api/account/access-requests/:id/cancel', async (route, me) => {
    const activeWorkspace = resolveScopedWorkspaceId(ctx)
    requireCollaborativeWorkspace(activeWorkspace ?? '')
    const request = await account.store.cancelAccessRequestAsync(me.id, String(route.params.id ?? ''))
    getNoticesPort(ctx)?.updateBySource?.(`access-request:${request.id}`, activeWorkspace, (prev) => ({
      read: true,
      content: mergeNoticeContent(prev.content, { status: 'cancelled' }),
    }))
    route.send(200, { request })
  })

  registerActivationRoutes(ctx, account)
}
