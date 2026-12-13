import type { Context } from 'cordis'
import { getDatabasePort } from '@biu/host-runtime/ports'
import { resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import { emitTenantRevoked } from '@biu/host-runtime/tenant-state'
import { CollabError } from './store.ts'
import type { ResourceRole } from './authorization.ts'
import type { AccountService } from './account-service.ts'
import { toAccountAvatarUrl } from './avatar-url.ts'
import { asJsonObject } from './route-helpers.ts'
import type { AccountRouteKit } from './route-kit.ts'

function withMemberAvatarUrls<T extends { id: string; avatar?: string }>(members: T[], workspaceId: string): T[] {
  return members.map((member) => ({
    ...member,
    avatar: toAccountAvatarUrl(member.avatar ?? '', member.id, workspaceId),
  }))
}

export function registerMemberRoutes(ctx: Context, account: AccountService, kit: AccountRouteKit) {
  const { authedRoute, requireCollaborativeWorkspace } = kit

  authedRoute('GET', '/api/account/workspaces/:id/members', async (route, me) => {
    const workspaceId = route.params.id!
    requireCollaborativeWorkspace(workspaceId)
    route.send(200, { members: withMemberAvatarUrls(await account.store.membersAsync(me.id, workspaceId), workspaceId) })
  })

  authedRoute('POST', '/api/account/workspaces/:id/members', async (route, me) => {
    const workspaceId = route.params.id!
    requireCollaborativeWorkspace(workspaceId)
    const body = asJsonObject<{ accountId?: string; email?: string }>(await route.json())
    const email = String(body.email ?? '').trim()
    const members = email
      ? await account.store.addMemberByEmailAsync(me.id, workspaceId, email)
      : await account.store.addMemberAsync(me.id, workspaceId, String(body.accountId ?? ''))
    route.send(200, { members: withMemberAvatarUrls(members, workspaceId) })
  })

  authedRoute('DELETE', '/api/account/workspaces/:id/members/:accountId', async (route, me) => {
    const workspaceId = route.params.id!
    requireCollaborativeWorkspace(workspaceId)
    const queryTransfer = String(route.query.get('transferToAccountId') ?? '').trim()
    const body = (await route.json().catch(() => ({}))) as { transferToAccountId?: string }
    const transferToAccountId = queryTransfer || String(body?.transferToAccountId ?? '').trim() || undefined
    const removed = await account.store.removeMemberAsync(me.id, workspaceId, route.params.accountId!, {
      ...(transferToAccountId ? { transferToAccountId } : {}),
    })
    ctx.http.disconnectTenant(route.params.accountId!, workspaceId)
    emitTenantRevoked(ctx, {
      accountId: route.params.accountId!,
      workspaceId,
      ...(removed.removedChannelIds.length > 0 ? { affectedChannelIds: removed.removedChannelIds } : {}),
    })
    route.send(200, {
      members: withMemberAvatarUrls(await account.store.membersAsync(me.id, workspaceId), workspaceId),
      transfer: removed,
    })
  })

  authedRoute('GET', '/api/account/workspaces/:id/actor-scopes', async (route, me) => {
    const workspaceId = route.params.id!
    requireCollaborativeWorkspace(workspaceId)
    const role = await account.store.memberRoleAsync(me.id, workspaceId)
    if (role !== 'owner' && role !== 'admin') throw new CollabError('仅管理员可查看代理作用域', 403)
    const actorType = String(route.query.get('actorType') ?? '')
    const actorId = String(route.query.get('actorId') ?? '').trim()
    if ((actorType !== 'agent' && actorType !== 'mcp' && actorType !== 'public-link') || !actorId) {
      throw new CollabError('参数 actorType / actorId 无效', 400)
    }
    const scope = await account.authorization.getActorScopeAsync(workspaceId, actorType, actorId)
    route.send(200, { scope })
  })

  authedRoute('POST', '/api/account/workspaces/:id/actor-scopes', async (route, me) => {
    const workspaceId = route.params.id!
    requireCollaborativeWorkspace(workspaceId)
    const role = await account.store.memberRoleAsync(me.id, workspaceId)
    if (role !== 'owner' && role !== 'admin') throw new CollabError('仅管理员可配置代理作用域', 403)
    const body = asJsonObject<{
      actorType?: string
      actorId?: string
      allowedCollections?: string[] | null
      allowedViews?: string[] | null
      maxRole?: ResourceRole
      expiresAt?: number | null
    }>(await route.json())
    const actorType = body.actorType
    const actorId = String(body.actorId ?? '').trim()
    if ((actorType !== 'agent' && actorType !== 'mcp' && actorType !== 'public-link') || !actorId) {
      throw new CollabError('参数 actorType / actorId 无效', 400)
    }
    await account.authorization.setActorScopeAsync(workspaceId, actorType, actorId, me.id, {
      allowedCollections: Array.isArray(body.allowedCollections) ? body.allowedCollections : null,
      allowedViews: Array.isArray(body.allowedViews) ? body.allowedViews : null,
      maxRole: body.maxRole,
      expiresAt: typeof body.expiresAt === 'number' ? body.expiresAt : null,
    })
    route.send(200, { scope: await account.authorization.getActorScopeAsync(workspaceId, actorType, actorId) })
  })

  authedRoute('DELETE', '/api/account/workspaces/:id/actor-scopes', async (route, me) => {
    const workspaceId = route.params.id!
    requireCollaborativeWorkspace(workspaceId)
    const role = await account.store.memberRoleAsync(me.id, workspaceId)
    if (role !== 'owner' && role !== 'admin') throw new CollabError('仅管理员可吊销代理作用域', 403)
    const body = asJsonObject<{ actorType?: string; actorId?: string }>(await route.json())
    const actorType = body.actorType
    const actorId = String(body.actorId ?? '').trim()
    if ((actorType !== 'agent' && actorType !== 'mcp' && actorType !== 'public-link') || !actorId) {
      throw new CollabError('参数 actorType / actorId 无效', 400)
    }
    await account.authorization.revokeActorScopeAsync(workspaceId, actorType, actorId)
    route.send(200, { ok: true })
  })

  authedRoute('PATCH', '/api/account/workspaces/:id/members/:accountId', async (route, me) => {
    const workspaceId = route.params.id!
    requireCollaborativeWorkspace(workspaceId)
    const body = asJsonObject<{ role?: string }>(await route.json())
    const role = String(body.role ?? '')
    if (role !== 'owner' && role !== 'admin' && role !== 'member' && role !== 'viewer') {
      throw new CollabError('角色只能是 owner、admin、member 或 viewer', 400)
    }
    await account.store.updateMemberRoleAsync(me.id, workspaceId, route.params.accountId!, role)
    route.send(200, { members: withMemberAvatarUrls(await account.store.membersAsync(me.id, workspaceId), workspaceId) })
  })

  authedRoute('GET', '/api/account/member-activity', async (route, me) => {
    const memberId = String(route.query.get('memberId') ?? '').trim() || me.id
    const days = Number(route.query.get('days') ?? 182)
    const limit = Number(route.query.get('limit') ?? 80)
    const data = await account.store.memberActivityAsync(me.id, memberId, {
      days: Number.isFinite(days) ? days : 182,
      limit: Number.isFinite(limit) ? limit : 80,
    })
    const db = getDatabasePort(ctx)
    const titleMap = new Map<string, string>()
    for (const item of data.recent) {
      const key = `${item.collection}\t${item.recordId}`
      const title = item.recordTitle?.trim()
      if (item.collection && item.recordId && title && !titleMap.has(key)) {
        titleMap.set(key, title)
      }
    }
    const collectionLabels = new Map<string, string>()
    if (db?.list && data.grants.records.length) {
      const byCollection = new Map<string, string[]>()
      for (const grant of data.grants.records) {
        const list = byCollection.get(grant.collection) ?? []
        list.push(grant.recordId)
        byCollection.set(grant.collection, list)
      }
      for (const [collection, ids] of byCollection) {
        const spec = db.collection?.(collection)
        const label = spec?.label?.trim() ?? ''
        if (label) collectionLabels.set(collection, label)
        const labelField = spec?.schema?.labelField?.trim()
        const columns = [...new Set(['title', 'name', 'label', ...(labelField ? [labelField] : [])])]
        const resolvedIds = new Set<string>()
        const collectRows = (items: Array<Record<string, unknown>> | undefined) => {
          for (const row of items ?? []) {
            const id = String(row.id ?? '')
            if (!id) continue
            resolvedIds.add(id)
            const rawTitle = String(
              (labelField ? row[labelField] : undefined) ?? row.title ?? row.name ?? row.label ?? '',
            ).trim()
            titleMap.set(`${collection}\t${id}`, rawTitle || (label ? `未命名${label}` : '未命名'))
          }
        }
        try {
          const listed = await db.list(collection, { $ids: ids }, { columns, limit: Math.max(ids.length, 100) })
          collectRows(listed?.items)
          const missingIds = ids.filter((id) => !resolvedIds.has(id))
          if (missingIds.length) {
            const trashed = await db.list(
              collection,
              { $ids: missingIds, deleted: true },
              { columns, limit: Math.max(missingIds.length, 100) },
            )
            collectRows(trashed?.items)
          }
        } catch {
          /* 无法读取该集合时回退为已有标题或 recordId */
        }
      }
    }
    const viewNameMap = new Map<string, string>()
    if (db?.viewCatalog && data.grants.views.length) {
      const collections = new Set(data.grants.views.map((item) => item.collection))
      for (const collection of collections) {
        const label = db.collection?.(collection)?.label?.trim()
        if (label) collectionLabels.set(collection, label)
        try {
          for (const view of db.viewCatalog.viewsFor(collection)) {
            const id = String(view.id ?? '')
            const name = String(view.name ?? '').trim()
            if (id && name) viewNameMap.set(`${collection}\t${id}`, name)
          }
        } catch {
          /* 视图目录不可用时回退为 viewId */
        }
      }
    }
    route.send(200, {
      ...data,
      grants: {
        records: data.grants.records.map((grant) => ({
          ...grant,
          title: titleMap.get(`${grant.collection}\t${grant.recordId}`) ?? '',
          collectionLabel: collectionLabels.get(grant.collection) ?? '',
        })),
        views: data.grants.views.map((grant) => ({
          ...grant,
          viewName: viewNameMap.get(`${grant.collection}\t${grant.viewId}`) ?? '',
          collectionLabel: collectionLabels.get(grant.collection) ?? '',
        })),
      },
    })
  })

  const resolvePresenceViewerRoleAsync = async (
    workspaceId: string,
    accountId: string,
    collection: string,
    recordId: string,
  ): Promise<'owner' | 'manager' | 'editor' | 'commenter' | 'viewer' | undefined> => {
    if (collection && recordId) {
      try {
        const decision = await account.store.authorization.authorizeAsync(
          { type: 'account', accountId, workspaceId },
          'resource:read',
          { type: 'record', workspaceId, collection, recordId },
        )
        if (decision.allowed && decision.effectiveRole) {
          return decision.effectiveRole
        }
      } catch {
        /* fall back to workspace membership role */
      }
    }
    const memberRole = await account.store.memberRoleAsync(accountId, workspaceId)
    if (memberRole === 'owner') return 'owner'
    if (memberRole === 'admin') return 'manager'
    if (memberRole === 'member') return 'editor'
    if (memberRole === 'viewer') return 'viewer'
    return undefined
  }

  authedRoute('POST', '/api/account/presence', async (route, me) => {
    const body = asJsonObject<{ workspaceId?: string; collection?: string; recordId?: string }>(await route.json())
    const workspaceId = String(body.workspaceId ?? '').trim() || (resolveScopedWorkspaceId(ctx) ?? '')
    if (!workspaceId || account.workspaceLocation(workspaceId) !== 'cloud') {
      route.send(200, { presence: [], local: true })
      return
    }
    const collection = String(body.collection ?? '').trim()
    const recordId = String(body.recordId ?? '').trim()
    await account.store.pulseAsync(me.id, workspaceId, collection, recordId)
    const filter = collection ? { collection, ...(recordId ? { recordId } : {}) } : undefined
    const rawPresence = await account.store.presenceAsync(me.id, workspaceId, Date.now(), filter)
    const presence = await Promise.all(
      rawPresence.map(async (row) => {
        const role = await resolvePresenceViewerRoleAsync(
          row.workspaceId || workspaceId,
          row.accountId,
          row.collection || collection,
          row.recordId || recordId,
        )
        return {
          ...row,
          avatar: toAccountAvatarUrl(row.avatar ?? '', row.accountId, row.workspaceId),
          ...(role ? { role } : {}),
        }
      }),
    )
    route.send(200, { presence })
  })
}
