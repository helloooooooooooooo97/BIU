import type { Context } from 'cordis'
import { getCloudBridgePort } from '@biu/host-plugin-loader/ports'
import { getRuntimePolicy } from '@biu/host-plugin-loader/runtime'
import { emitWorkspaceDeleted } from '@biu/host-plugin-loader/tenant-state'
import { CollabError } from './store.ts'
import type { AccountService } from './account-service.ts'
import { cacheWorkspaceList } from './route-helpers.ts'
import {
  purgeSessionEvents,
  relayAccount,
  rememberLogin,
  requestPublicOrigin,
  type AccountRouteKit,
} from './route-kit.ts'

export function registerWorkspaceRoutes(ctx: Context, account: AccountService, kit: AccountRouteKit) {
  const { handledRoute, authedRoute, requireCollaborativeWorkspace, broadcastAccessChange } = kit

  authedRoute(
    'GET',
    '/api/account/workspaces',
    async (route, me) => {
      const bridge = getCloudBridgePort(ctx)
      const local = account.store
        .listWorkspaces(me.id)
        .filter((workspace) => account.workspaceLocation(workspace.id) === 'device')
        .map((workspace) => ({ ...workspace, location: 'device' as const }))
      const cachedCloud = () =>
        account.store
          .listWorkspaces(me.id)
          .filter((workspace) => account.workspaceLocation(workspace.id) === 'cloud')
          .map((workspace) => ({ ...workspace, location: 'cloud' as const }))
      const allowCloudLinking = getRuntimePolicy().allowCloudLinking
      const activeCloudConn = bridge?.cloudConnection(me.id) ?? null
      let cloud: Array<Record<string, unknown>> = !allowCloudLinking ? cachedCloud() : []
      let cloudUnavailable = false
      if (allowCloudLinking && activeCloudConn) {
        cloud = cachedCloud()
        try {
          const relayed = await relayAccount(ctx, route, me.id, '/api/account/workspaces')
          if (relayed?.status && relayed.status < 300) {
            cacheWorkspaceList(account, me.id, relayed.payload, bridge)
            cloud = (Array.isArray(relayed.payload.workspaces) ? relayed.payload.workspaces : []).map((workspace) => ({
              ...(workspace as Record<string, unknown>),
              location: 'cloud',
            }))
          } else if (relayed) {
            cloudUnavailable = true
          }
        } catch {
          cloudUnavailable = true
        }
      }
      if (allowCloudLinking && !activeCloudConn) {
        const active = account.store.activeWorkspaceId()
        const device = local[0]
        if (active && account.workspaceLocation(active) === 'cloud' && device) account.store.setActive(me.id, device.id)
      }
      route.send(200, {
        workspaces: [...local, ...cloud],
        cloudConnected: Boolean(activeCloudConn),
        cloudUnavailable,
      })
    },
    { scope: 'host' },
  )

  authedRoute(
    'POST',
    '/api/account/workspaces',
    async (route, me) => {
      const body = (await route.json()) as { name?: string; location?: string }
      const name = String(body.name ?? '').trim() || (body.location === 'device' ? '本机空间' : '云端空间')
      if (!getRuntimePolicy().allowCloudLinking) {
        const workspace = account.store.createWorkspace(me.id, name)
        route.send(201, { ...workspace, location: 'cloud' })
        return
      }
      if (body.location === 'cloud') {
        const bridge = getCloudBridgePort(ctx)
        const connection = bridge?.cloudConnection(me.id) ?? null
        if (!connection) throw new CollabError('请先登录云端账号', 401)
        let response: Response
        try {
          response = await fetch(`${connection.origin}/api/account/workspaces`, {
            method: 'POST',
            headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ name, location: 'cloud' }),
          })
        } catch {
          throw new CollabError('云端暂时连不上', 503)
        }
        const payload = (await response.json().catch(() => ({}))) as {
          id?: string
          name?: string
          ownerId?: string
          role?: string
          createdAt?: number
          error?: string
        }
        if (!response.ok || !payload.id) throw new CollabError(payload.error || '创建云端空间失败', response.status)
        account.store.upsertPulledWorkspace({
          accountId: me.id,
          id: payload.id,
          name: String(payload.name ?? name),
          ownerId: payload.ownerId,
          role: payload.role || 'owner',
          createdAt: payload.createdAt,
        })
        bridge?.markCloudWorkspace(payload.id)
        account.store.setActive(me.id, payload.id)
        route.send(201, { ...payload, location: 'cloud' })
        return
      }
      const workspace = account.store.createWorkspace(me.id, name)
      route.send(201, { ...workspace, location: 'device' })
    },
    { scope: 'host' },
  )

  authedRoute('PATCH', '/api/account/workspaces/:id', async (route, me) => {
    const body = (await route.json()) as { name?: string; avatar?: string }
    if (getRuntimePolicy().allowCloudLinking && account.workspaceLocation(route.params.id!) === 'cloud') {
      const connection = getCloudBridgePort(ctx)?.cloudConnection(me.id) ?? null
      if (!connection) throw new CollabError('请先登录云端账号', 401)
      let response: Response
      try {
        response = await fetch(`${connection.origin}/api/account/workspaces/${encodeURIComponent(route.params.id!)}`, {
          method: 'PATCH',
          headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      } catch {
        throw new CollabError('云端暂时连不上', 503)
      }
      const payload = (await response.json().catch(() => ({}))) as {
        id?: string
        name?: string
        avatar?: string
        ownerId?: string
        role?: string
        createdAt?: number
        error?: string
      }
      if (!response.ok || !payload.id) throw new CollabError(payload.error || '更新云端空间失败', response.status)
      account.store.upsertPulledWorkspace({
        accountId: me.id,
        id: payload.id,
        name: String(payload.name ?? ''),
        ...(payload.avatar !== undefined ? { avatar: payload.avatar } : {}),
        ownerId: payload.ownerId,
        role: payload.role,
        createdAt: payload.createdAt,
      })
      route.send(200, { ...payload, location: 'cloud' })
      return
    }
    route.send(
      200,
      account.store.updateWorkspace(me.id, route.params.id!, {
        ...(body.name !== undefined ? { name: String(body.name) } : {}),
        ...(body.avatar !== undefined ? { avatar: String(body.avatar) } : {}),
      }),
    )
  })

  authedRoute('GET', '/api/account/workspaces/:id/permissions', async (route, me) => {
    const workspaceId = route.params.id!
    if (getRuntimePolicy().allowCloudLinking && account.workspaceLocation(workspaceId) === 'cloud') {
      const connection = getCloudBridgePort(ctx)?.cloudConnection(me.id) ?? null
      if (!connection) throw new CollabError('请先登录云端账号', 401)
      let response: Response
      try {
        response = await fetch(`${connection.origin}/api/account/workspaces/${encodeURIComponent(workspaceId)}/permissions`, {
          headers: { authorization: `Bearer ${connection.token}` },
        })
      } catch {
        throw new CollabError('云端暂时连不上', 503)
      }
      const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>
      if (!response.ok) throw new CollabError(String(payload.error || '读取空间权限设置失败'), response.status)
      route.send(200, payload)
      return
    }
    route.send(200, account.store.getWorkspacePermissions(me.id, workspaceId))
  })

  authedRoute('PATCH', '/api/account/workspaces/:id/permissions', async (route, me) => {
    const workspaceId = route.params.id!
    const body = (await route.json().catch(() => ({}))) as Record<string, unknown>
    if (getRuntimePolicy().allowCloudLinking && account.workspaceLocation(workspaceId) === 'cloud') {
      const connection = getCloudBridgePort(ctx)?.cloudConnection(me.id) ?? null
      if (!connection) throw new CollabError('请先登录云端账号', 401)
      let response: Response
      try {
        response = await fetch(`${connection.origin}/api/account/workspaces/${encodeURIComponent(workspaceId)}/permissions`, {
          method: 'PATCH',
          headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      } catch {
        throw new CollabError('云端暂时连不上', 503)
      }
      const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>
      if (!response.ok) throw new CollabError(String(payload.error || '更新空间权限设置失败'), response.status)
      broadcastAccessChange(workspaceId, 'records')
      route.send(200, payload)
      return
    }
    const result = account.store.updateWorkspacePermissions(me.id, workspaceId, body)
    broadcastAccessChange(workspaceId, 'records')
    route.send(200, result)
  })

  authedRoute('DELETE', '/api/account/workspaces/:id', async (route, me) => {
    const body = (await route.json().catch(() => ({}))) as { name?: string }
    const confirmName = String(body.name ?? '')
    const workspaceId = route.params.id!
    if (getRuntimePolicy().allowCloudLinking && account.workspaceLocation(workspaceId) === 'cloud') {
      const bridge = getCloudBridgePort(ctx)
      const connection = bridge?.cloudConnection(me.id) ?? null
      if (!connection) throw new CollabError('请先登录云端账号', 401)
      let response: Response
      try {
        response = await fetch(`${connection.origin}/api/account/workspaces/${encodeURIComponent(workspaceId)}`, {
          method: 'DELETE',
          headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ name: confirmName }),
        })
      } catch {
        throw new CollabError('云端暂时连不上', 503)
      }
      const payload = (await response.json().catch(() => ({}))) as { error?: string; activeWorkspaceId?: string }
      if (!response.ok) throw new CollabError(payload.error || '删除云端空间失败', response.status)
      try {
        const deleted = account.store.deleteWorkspace(me.id, workspaceId, confirmName)
        emitWorkspaceDeleted(ctx, workspaceId)
        purgeSessionEvents(deleted.sessionIds)
        bridge?.purgeWorkspaceCache?.(workspaceId)
        route.send(200, { id: workspaceId, deleted: true, activeWorkspaceId: deleted.activeWorkspaceId })
      } catch {
        bridge?.purgeWorkspaceCache?.(workspaceId)
        const fallback = account.store.listWorkspaces(me.id).find((ws) => ws.id !== workspaceId)?.id ?? ''
        if (fallback) account.store.setActive(me.id, fallback)
        route.send(200, { id: workspaceId, deleted: true, activeWorkspaceId: fallback })
      }
      return
    }
    const deleted = account.store.deleteWorkspace(me.id, workspaceId, confirmName)
    emitWorkspaceDeleted(ctx, workspaceId)
    purgeSessionEvents(deleted.sessionIds)
    route.send(200, { id: deleted.id, deleted: true, activeWorkspaceId: deleted.activeWorkspaceId })
  })

  authedRoute('POST', '/api/account/workspaces/:id/invites', async (route, me) => {
    requireCollaborativeWorkspace(route.params.id!)
    const body = (await route.json()) as { role?: string; expiresInHours?: number }
    const role = body.role === 'member' ? 'member' : 'viewer'
    const invite = account.store.createWorkspaceInvite(
      me.id,
      route.params.id!,
      role,
      Number(body.expiresInHours ?? 168),
    )
    const invitePath = `/?workspaceInvite=${encodeURIComponent(invite.token)}`
    const origin = requestPublicOrigin(route)
    route.send(201, {
      ...invite,
      path: invitePath,
      ...(origin ? { url: `${origin}${invitePath}` } : {}),
    })
  })

  authedRoute(
    'POST',
    '/api/account/invites/:token/accept',
    async (route, me) => {
      const bridge = getRuntimePolicy().allowCloudLinking ? getCloudBridgePort(ctx) : undefined
      const connection = bridge?.cloudConnection(me.id) ?? null
      if (connection) {
        const relayed = await relayAccount(
          ctx,
          route,
          me.id,
          `/api/account/invites/${encodeURIComponent(route.params.token!)}/accept`,
        )
        if (!relayed) throw new CollabError('请先登录云端账号', 401)
        if (relayed.status < 300) {
          try {
            const listed = await fetch(`${connection.origin}/api/account/workspaces`, {
              headers: { authorization: `Bearer ${connection.token}` },
            })
            const payload = (await listed.json().catch(() => ({}))) as Record<string, unknown>
            if (listed.ok) cacheWorkspaceList(account, me.id, payload, bridge)
          } catch {
            /* 接受已经成功，空间列表稍后刷新 */
          }
        }
        route.send(relayed.status, relayed.payload)
        return
      }
      if (!getRuntimePolicy().allowWorkspaceInvites) throw new CollabError('本机空间不提供成员邀请', 403)
      const result = account.store.acceptWorkspaceInvite(me.id, route.params.token!)
      const joinedWorkspaceId = (result as { workspace?: { id?: string } })?.workspace?.id
      ctx.http.broadcast(
        'database',
        { ts: Date.now(), scope: 'records', path: '/workspace-members' },
        joinedWorkspaceId || undefined,
      )
      route.send(200, result)
    },
    { scope: 'host' },
  )

  handledRoute('POST', '/api/account/guest-invites/:token/accept', async (route) => {
    if (!getRuntimePolicy().allowWorkspaceInvites) throw new CollabError('本机空间不提供访客邀请', 403)
    const body = (await route.json()) as { name?: string }
    const result = account.store.acceptGuestInvite(route.params.token!, String(body.name ?? ''))
    rememberLogin(route, result.token)
    const joinedWorkspaceId =
      (result as { workspaceId?: string; workspace?: { id?: string } })?.workspaceId ??
      (result as { workspace?: { id?: string } })?.workspace?.id
    ctx.http.broadcast(
      'database',
      { ts: Date.now(), scope: 'records', path: '/workspace-members' },
      joinedWorkspaceId || undefined,
    )
    route.send(200, result)
  })
}
