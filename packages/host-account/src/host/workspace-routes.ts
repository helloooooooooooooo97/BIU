import type { Context } from 'cordis'
import { getCloudBridgePort, getObservabilityPort } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { emitWorkspaceCreated, emitWorkspaceDeleted } from '@biu/host-runtime/tenant-state'
import type { RouteContext } from '@biu/types/http'
import { CollabError } from './store.ts'
import {
  CLOUD_WORKSPACES_SWR_TTL_MS,
  CLOUD_WORKSPACES_UNAVAILABLE_RETRY_MS,
  type AccountService,
} from './account-service.ts'
import { asJsonObject, cacheWorkspaceListAsync } from './route-helpers.ts'
import {
  proxyCloudWorkspaceJson,
  purgeSessionEventsAsync,
  relayAccount,
  rememberLogin,
  requestPublicOrigin,
  type AccountRouteKit,
} from './route-kit.ts'

function workspaceListsDiffer(
  a: Array<Record<string, unknown>>,
  b: Array<Record<string, unknown>>,
): boolean {
  if (a.length !== b.length) return true
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]
    const right = b[i]
    if (
      left?.id !== right?.id ||
      left?.name !== right?.name ||
      (left?.avatar ?? '') !== (right?.avatar ?? '') ||
      left?.role !== right?.role
    ) {
      return true
    }
  }
  return false
}

export function registerWorkspaceRoutes(ctx: Context, account: AccountService, kit: AccountRouteKit) {
  const { handledRoute, authedRoute, requireCollaborativeWorkspace, broadcastAccessChange } = kit

  authedRoute(
    'GET',
    '/api/account/workspaces',
    async (route, me) => {
      const bridge = getCloudBridgePort(ctx)
      const allWorkspaces = await account.store.listWorkspacesAsync(me.id)
      const local: Array<(typeof allWorkspaces)[number] & { location: 'device' }> = []
      const localCachedCloud: Array<Record<string, unknown>> = []
      for (const workspace of allWorkspaces) {
        if (account.workspaceLocation(workspace.id) === 'cloud') {
          localCachedCloud.push({ ...workspace, location: 'cloud' as const })
        } else {
          local.push({ ...workspace, location: 'device' as const })
        }
      }
      const allowCloudLinking = getRuntimePolicy().allowCloudLinking
      const activeCloudConn = bridge?.cloudConnection(me.id) ?? null
      const forceRefresh = route.query.get('refresh') === '1' || route.query.get('refresh') === 'true'
      let cloud: Array<Record<string, unknown>> = !allowCloudLinking ? localCachedCloud : []
      let cloudUnavailable = false
      if (allowCloudLinking && activeCloudConn) {
        const origin = activeCloudConn.origin
        const remoteAccountId = activeCloudConn.remoteAccountId
        const memCached = account.getCloudWorkspacesCache(me.id, origin, remoteAccountId)
        const ttl = memCached?.unavailable ? CLOUD_WORKSPACES_UNAVAILABLE_RETRY_MS : CLOUD_WORKSPACES_SWR_TTL_MS
        const isFresh = Boolean(memCached && Date.now() - memCached.fetchedAt < ttl)

        const fetchCloudWorkspaces = (
          previousCloud: Array<Record<string, unknown>>,
          notifyOnChange: boolean,
        ) => {
          const startGen = account.getCloudWorkspacesGen(me.id)
          const flightKey = `${me.id}\0${origin}\0${remoteAccountId}`
          const runRefresh = async () => {
            try {
              const bgRoute = { req: { method: 'GET' } } as RouteContext
              const relayed = await relayAccount(ctx, bgRoute, me.id, '/api/account/workspaces')
              const currentConn = bridge?.cloudConnection(me.id) ?? null
              const stillSameConn = Boolean(
                currentConn &&
                  currentConn.origin === origin &&
                  currentConn.remoteAccountId === remoteAccountId,
              )
              if (!stillSameConn || account.getCloudWorkspacesGen(me.id) !== startGen) {
                return null
              }
              if (relayed?.status && relayed.status < 300) {
                await cacheWorkspaceListAsync(account, me.id, relayed.payload, bridge)
                const freshCloud = (
                  Array.isArray(relayed.payload.workspaces) ? relayed.payload.workspaces : []
                ).map((workspace) => ({
                  ...(workspace as Record<string, unknown>),
                  location: 'cloud',
                }))
                const entry = { workspaces: freshCloud, fetchedAt: Date.now(), unavailable: false }
                account.setCloudWorkspacesCache(me.id, origin, remoteAccountId, entry, startGen)
                if (notifyOnChange && workspaceListsDiffer(previousCloud, freshCloud)) {
                  ctx.http.broadcast('database', { ts: Date.now(), scope: 'workspaces' }, undefined, me.id)
                }
                return entry
              }
              if (relayed) {
                const entry = {
                  workspaces: previousCloud,
                  fetchedAt: Date.now(),
                  unavailable: true,
                }
                account.setCloudWorkspacesCache(me.id, origin, remoteAccountId, entry, startGen)
                return entry
              }
              return { workspaces: previousCloud, fetchedAt: 0, unavailable: false }
            } catch {
              const currentConn = bridge?.cloudConnection(me.id) ?? null
              if (
                currentConn &&
                currentConn.origin === origin &&
                currentConn.remoteAccountId === remoteAccountId &&
                account.getCloudWorkspacesGen(me.id) === startGen
              ) {
                const entry = {
                  workspaces: previousCloud,
                  fetchedAt: Date.now(),
                  unavailable: true,
                }
                account.setCloudWorkspacesCache(me.id, origin, remoteAccountId, entry, startGen)
                return entry
              }
              return { workspaces: previousCloud, fetchedAt: 0, unavailable: true }
            }
          }
          return account.runCloudWorkspacesSingleflight(flightKey, () => {
            const obs = getObservabilityPort(ctx)
            return obs?.runWithObsContext ? obs.runWithObsContext('account.workspaces-swr', runRefresh) : runRefresh()
          })
        }

        if (!forceRefresh && isFresh && memCached) {
          cloud = memCached.workspaces
          cloudUnavailable = memCached.unavailable
        } else if (!forceRefresh && (localCachedCloud.length > 0 || (memCached && memCached.workspaces.length > 0))) {
          cloud = memCached && memCached.workspaces.length > 0 ? memCached.workspaces : localCachedCloud
          cloudUnavailable = memCached?.unavailable ?? false
          void fetchCloudWorkspaces(cloud, true).catch(() => undefined)
        } else {
          cloud = localCachedCloud
          const fresh = await fetchCloudWorkspaces(localCachedCloud, false)
          if (fresh) {
            cloud = fresh.workspaces
            cloudUnavailable = fresh.unavailable
          }
        }
      }
      if (allowCloudLinking && !activeCloudConn) {
        const active = await account.store.activeWorkspaceIdAsync()
        const device = local[0]
        if (active && account.workspaceLocation(active) === 'cloud' && device) {
          await account.store.setActiveAsync(me.id, device.id)
        }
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
      const body = asJsonObject<{ name?: string; location?: string }>(await route.json())
      const name = String(body.name ?? '').trim() || (body.location === 'device' ? '本机空间' : '云端空间')
      if (!getRuntimePolicy().allowCloudLinking) {
        const workspace = await account.store.createWorkspaceAsync(me.id, name)
        emitWorkspaceCreated(ctx, { workspaceId: workspace.id, ownerId: me.id })
        route.send(201, { ...workspace, location: 'cloud' })
        return
      }
      if (body.location === 'cloud') {
        const bridge = getCloudBridgePort(ctx)
        const proxied = await proxyCloudWorkspaceJson(ctx, me.id, '/api/account/workspaces', {
          method: 'POST',
          body: { name, location: 'cloud' },
        })
        const payload = proxied.payload as {
          id?: string
          name?: string
          ownerId?: string
          role?: string
          createdAt?: number
          error?: string
        }
        if (!proxied.ok || !payload.id) throw new CollabError(payload.error || '创建云端空间失败', proxied.status)
        await account.store.upsertPulledWorkspaceAsync({
          accountId: me.id,
          id: payload.id,
          name: String(payload.name ?? name),
          ownerId: payload.ownerId,
          role: payload.role || 'owner',
          createdAt: payload.createdAt,
        })
        bridge?.markCloudWorkspace(payload.id)
        await account.store.setActiveAsync(me.id, payload.id)
        account.invalidateCloudWorkspacesCache(me.id)
        route.send(201, { ...payload, location: 'cloud' })
        return
      }
      const workspace = await account.store.createWorkspaceAsync(me.id, name)
      emitWorkspaceCreated(ctx, { workspaceId: workspace.id, ownerId: me.id })
      route.send(201, { ...workspace, location: 'device' })
    },
    { scope: 'host' },
  )

  authedRoute('PATCH', '/api/account/workspaces/:id', async (route, me) => {
    const body = asJsonObject<{ name?: string; avatar?: string }>(await route.json())
    if (getRuntimePolicy().allowCloudLinking && account.workspaceLocation(route.params.id!) === 'cloud') {
      const proxied = await proxyCloudWorkspaceJson(
        ctx,
        me.id,
        `/api/account/workspaces/${encodeURIComponent(route.params.id!)}`,
        { method: 'PATCH', body },
      )
      const payload = proxied.payload as {
        id?: string
        name?: string
        avatar?: string
        ownerId?: string
        role?: string
        createdAt?: number
        error?: string
      }
      if (!proxied.ok || !payload.id) throw new CollabError(payload.error || '更新云端空间失败', proxied.status)
      await account.store.upsertPulledWorkspaceAsync({
        accountId: me.id,
        id: payload.id,
        name: String(payload.name ?? ''),
        ...(payload.avatar !== undefined ? { avatar: payload.avatar } : {}),
        ownerId: payload.ownerId,
        role: payload.role,
        createdAt: payload.createdAt,
      })
      account.invalidateCloudWorkspacesCache(me.id)
      route.send(200, { ...payload, location: 'cloud' })
      return
    }
    route.send(
      200,
      await account.store.updateWorkspaceAsync(me.id, route.params.id!, {
        ...(body.name !== undefined ? { name: String(body.name) } : {}),
        ...(body.avatar !== undefined ? { avatar: String(body.avatar) } : {}),
      }),
    )
  })

  authedRoute('GET', '/api/account/workspaces/:id/permissions', async (route, me) => {
    const workspaceId = route.params.id!
    if (getRuntimePolicy().allowCloudLinking && account.workspaceLocation(workspaceId) === 'cloud') {
      const proxied = await proxyCloudWorkspaceJson(
        ctx,
        me.id,
        `/api/account/workspaces/${encodeURIComponent(workspaceId)}/permissions`,
      )
      if (!proxied.ok) throw new CollabError(String(proxied.payload.error || '读取空间权限设置失败'), proxied.status)
      route.send(200, proxied.payload)
      return
    }
    route.send(200, await account.store.getWorkspacePermissionsAsync(me.id, workspaceId))
  })

  authedRoute('PATCH', '/api/account/workspaces/:id/permissions', async (route, me) => {
    const workspaceId = route.params.id!
    const body = (await route.json().catch(() => ({}))) as Record<string, unknown>
    if (getRuntimePolicy().allowCloudLinking && account.workspaceLocation(workspaceId) === 'cloud') {
      const proxied = await proxyCloudWorkspaceJson(
        ctx,
        me.id,
        `/api/account/workspaces/${encodeURIComponent(workspaceId)}/permissions`,
        { method: 'PATCH', body },
      )
      if (!proxied.ok) throw new CollabError(String(proxied.payload.error || '更新空间权限设置失败'), proxied.status)
      broadcastAccessChange(workspaceId, 'records')
      route.send(200, proxied.payload)
      return
    }
    const result = await account.store.updateWorkspacePermissionsAsync(me.id, workspaceId, body)
    broadcastAccessChange(workspaceId, 'records')
    route.send(200, result)
  })

  authedRoute('DELETE', '/api/account/workspaces/:id', async (route, me) => {
    const body = asJsonObject<{ name?: string }>(await route.json().catch(() => ({})))
    const confirmName = String(body.name ?? '')
    const workspaceId = route.params.id!
    if (getRuntimePolicy().allowCloudLinking && account.workspaceLocation(workspaceId) === 'cloud') {
      const bridge = getCloudBridgePort(ctx)
      const proxied = await proxyCloudWorkspaceJson(
        ctx,
        me.id,
        `/api/account/workspaces/${encodeURIComponent(workspaceId)}`,
        { method: 'DELETE', body: { name: confirmName } },
      )
      const payload = proxied.payload as { error?: string; activeWorkspaceId?: string }
      if (!proxied.ok) throw new CollabError(payload.error || '删除云端空间失败', proxied.status)
      account.invalidateCloudWorkspacesCache(me.id)
      try {
        const deleted = await account.store.deleteWorkspaceAsync(me.id, workspaceId, confirmName)
        emitWorkspaceDeleted(ctx, workspaceId)
        await purgeSessionEventsAsync(ctx, workspaceId, deleted.sessionIds)
        bridge?.purgeWorkspaceCache?.(workspaceId)
        route.send(200, { id: workspaceId, deleted: true, activeWorkspaceId: deleted.activeWorkspaceId })
      } catch {
        bridge?.purgeWorkspaceCache?.(workspaceId)
        const fallback = (await account.store.listWorkspacesAsync(me.id)).find((ws) => ws.id !== workspaceId)?.id ?? ''
        if (fallback) await account.store.setActiveAsync(me.id, fallback)
        route.send(200, { id: workspaceId, deleted: true, activeWorkspaceId: fallback })
      }
      return
    }
    const deleted = await account.store.deleteWorkspaceAsync(me.id, workspaceId, confirmName)
    emitWorkspaceDeleted(ctx, workspaceId)
    await purgeSessionEventsAsync(ctx, workspaceId, deleted.sessionIds)
    route.send(200, { id: deleted.id, deleted: true, activeWorkspaceId: deleted.activeWorkspaceId })
  })

  authedRoute('POST', '/api/account/workspaces/:id/invites', async (route, me) => {
    requireCollaborativeWorkspace(route.params.id!)
    const body = asJsonObject<{ role?: string; expiresInHours?: number }>(await route.json())
    const role = body.role === 'member' ? 'member' : 'viewer'
    const rawHours = Number(body.expiresInHours ?? 168)
    const invite = await account.store.createWorkspaceInviteAsync(
      me.id,
      route.params.id!,
      role,
      Number.isFinite(rawHours) ? rawHours : 168,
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
          account.invalidateCloudWorkspacesCache(me.id)
          try {
            const listed = await proxyCloudWorkspaceJson(ctx, me.id, '/api/account/workspaces')
            if (listed.ok) {
              await cacheWorkspaceListAsync(account, me.id, listed.payload, bridge)
              account.setCloudWorkspacesCache(me.id, connection.origin, connection.remoteAccountId, {
                workspaces: (Array.isArray(listed.payload.workspaces) ? listed.payload.workspaces : []).map((ws) => ({
                  ...(ws as Record<string, unknown>),
                  location: 'cloud',
                })),
                fetchedAt: Date.now(),
                unavailable: false,
              })
            }
          } catch {
            /* 接受已经成功，空间列表稍后刷新 */
          }
        }
        route.send(relayed.status, relayed.payload)
        return
      }
      if (!getRuntimePolicy().allowWorkspaceInvites) throw new CollabError('本机空间不提供成员邀请', 403)
      const result = await account.store.acceptWorkspaceInviteAsync(me.id, route.params.token!)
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
    const body = asJsonObject<{ name?: string }>(await route.json())
    const result = await account.store.acceptGuestInviteAsync(route.params.token!, String(body.name ?? ''))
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
