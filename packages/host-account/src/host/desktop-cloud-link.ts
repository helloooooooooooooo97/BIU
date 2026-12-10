import type { Context } from 'cordis'
import { getObservabilityPort } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import type { RouteContext } from '@biu/types/http'
import { DesktopCloudBridgeService, type CloudConnection } from './cloud-bridge-service.ts'
import { ACCOUNT_ERROR_CODES } from './error-codes.ts'
import { CollabError } from './store.ts'
import { setBounded } from './store-core.ts'
import { bearer, cacheWorkspaceList, fail } from './route-helpers.ts'

export { DesktopCloudBridgeService, normalizeCloudOrigin, type CloudConnection } from './cloud-bridge-service.ts'

export const CLOUD_IDENTITY_REFRESH_COOLDOWN_MS = 60_000
const CLOUD_IDENTITY_REFRESH_CACHE_MAX_ENTRIES = 512

export const name = 'desktop-cloud-link'
export const inject = ['account'] as const

/**
 * 桌面端专属：注册 `cloudBridge` 服务（`CloudBridgePort`）并挂载远端云端账号连接路由
 * （`cloud_connections` / `workspace_place` / `/api/account/cloud*`）。
 * 通过 cordis.plugins.json 的 `profiles: ["desktop"]` 物理隔离，云端镜像不会打包或加载本插件。
 */
export function apply(ctx: Context) {
  if (!getRuntimePolicy().allowCloudLinking) return
  const account = ctx.account
  if (!account) return

  const cloudBridge = new DesktopCloudBridgeService(ctx, account)
  const identityRefreshAt = new Map<string, number>()
  const identityRefreshInFlight = new Map<string, Promise<void>>()

  const identityRefreshKey = (localAccountId: string, origin: string) => `${localAccountId}\0${origin}`

  const clearIdentityRefreshState = (localAccountId: string, origin?: string) => {
    const prefix = origin ? `${localAccountId}\0${origin}` : `${localAccountId}\0`
    for (const key of identityRefreshAt.keys()) {
      if (origin ? key === prefix : key.startsWith(prefix)) identityRefreshAt.delete(key)
    }
    for (const key of identityRefreshInFlight.keys()) {
      if (origin ? key === prefix : key.startsWith(prefix)) identityRefreshInFlight.delete(key)
    }
  }

  const refreshCloudIdentity = (
    localAccountId: string,
    conn: CloudConnection,
    opts?: { force?: boolean },
  ): Promise<void> | null => {
    const key = identityRefreshKey(localAccountId, conn.origin)
    const inFlight = identityRefreshInFlight.get(key)
    if (inFlight) return inFlight
    if (!opts?.force) {
      const lastAt = identityRefreshAt.get(key) ?? 0
      if (lastAt > 0 && Date.now() - lastAt < CLOUD_IDENTITY_REFRESH_COOLDOWN_MS) {
        return null
      }
    }
    const runRefresh = async () => {
      try {
        const res = await fetch(`${conn.origin}/api/account/me`, {
          headers: { authorization: `Bearer ${conn.token}` },
          signal: AbortSignal.timeout(2000),
        })
        setBounded(identityRefreshAt, key, Date.now(), CLOUD_IDENTITY_REFRESH_CACHE_MAX_ENTRIES)
        if (res.ok) {
          const latest = cloudBridge.cloudConnection(localAccountId)
          if (latest && latest.origin === conn.origin && latest.remoteAccountId === conn.remoteAccountId) {
            const remoteMe = (await res.json().catch(() => ({}))) as {
              name?: unknown
              email?: unknown
              avatar?: unknown
            }
            cloudBridge.updateCloudIdentity(localAccountId, conn.origin, conn.remoteAccountId, {
              ...(typeof remoteMe.name === 'string' && remoteMe.name.trim() ? { name: remoteMe.name } : {}),
              ...(typeof remoteMe.email === 'string' && remoteMe.email.trim() ? { email: remoteMe.email } : {}),
              ...(typeof remoteMe.avatar === 'string' ? { avatar: remoteMe.avatar } : {}),
            })
          }
        }
      } catch {
        /* 远端不可达时沿用本地缓存的名称与默认头像，并进入冷却避免高频重试 */
        setBounded(identityRefreshAt, key, Date.now(), CLOUD_IDENTITY_REFRESH_CACHE_MAX_ENTRIES)
      }
    }
    const obs = getObservabilityPort(ctx)
    const task = (
      obs?.runWithObsContext ? obs.runWithObsContext('account.cloud-swr', runRefresh) : runRefresh()
    ).finally(() => {
      if (identityRefreshInFlight.get(key) === task) {
        identityRefreshInFlight.delete(key)
      }
    })
    identityRefreshInFlight.set(key, task)
    return task
  }

  ctx.effect(() => () => {
    identityRefreshAt.clear()
    identityRefreshInFlight.clear()
  }, 'desktop-cloud-link.refresh-state')

  function actor(route: RouteContext) {
    const token = bearer(route)
    const found = token ? account.store.accountByToken(token) : null
    if (!found) throw new CollabError('需要登录', 401)
    return found
  }

  async function connectCloudIdentity(
    local: { id: string },
    action: 'login' | 'register',
    email: string,
    password: string,
    requestedOrigin = '',
    remoteName = '',
  ) {
    const origin = requestedOrigin.trim()
      ? cloudBridge.setConfiguredCloudOrigin(requestedOrigin)
      : cloudBridge.configuredCloudOrigin()
    if (!origin) throw new CollabError('请先配置远程主机服务地址', 400)
    let remote: Response
    try {
      remote = await fetch(`${origin}/api/account/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email,
          password,
          ...(remoteName.trim() ? { name: remoteName.trim() } : {}),
        }),
      })
    } catch {
      throw new CollabError('云端暂时连不上', 503)
    }
    const payload = (await remote.json().catch(() => ({}))) as {
      id?: string
      name?: string
      avatar?: string
      token?: string
      workspaceId?: string
      error?: string
    }
    if (!remote.ok || !payload.id || !payload.token) {
      throw new CollabError(payload.error || (action === 'login' ? '云端登录失败' : '云端注册失败'), remote.status || 400)
    }
    if (typeof payload.avatar === 'string') {
      cloudBridge.setCloudAvatar(origin, payload.id, payload.avatar)
    }
    const connection = cloudBridge.saveCloudConnection({
      localAccountId: local.id,
      origin,
      remoteAccountId: payload.id,
      remoteName: payload.name || remoteName.trim() || email,
      remoteEmail: email.trim().toLowerCase(),
      token: payload.token,
    })
    account.invalidateCloudWorkspacesCache(local.id)
    clearIdentityRefreshState(local.id)
    setBounded(identityRefreshAt, identityRefreshKey(local.id, connection.origin), Date.now(), CLOUD_IDENTITY_REFRESH_CACHE_MAX_ENTRIES)
    let workspaces: unknown[] = []
    try {
      const listed = await fetch(`${origin}/api/account/workspaces`, {
        headers: { authorization: `Bearer ${payload.token}` },
      })
      const listedBody = (await listed.json().catch(() => ({}))) as Record<string, unknown>
      if (listed.ok) {
        cacheWorkspaceList(account, local.id, listedBody, cloudBridge)
        workspaces = Array.isArray(listedBody.workspaces) ? listedBody.workspaces : []
        account.setCloudWorkspacesCache(local.id, connection.origin, connection.remoteAccountId, {
          workspaces: workspaces.map((ws) => ({ ...(ws as Record<string, unknown>), location: 'cloud' })),
          fetchedAt: Date.now(),
          unavailable: false,
        })
      }
    } catch {
      /* 登录已经成功，空间稍后重试加载 */
    }
    const workspaceId = String(payload.workspaceId ?? '')
    if (workspaceId) {
      cloudBridge.markCloudWorkspace(workspaceId)
    }
    return {
      account: {
        id: connection.remoteAccountId,
        name: connection.remoteName,
        email: connection.remoteEmail,
        avatar: cloudBridge.cloudAvatar(connection.origin, connection.remoteAccountId),
      },
      origin: connection.origin,
      workspaceId,
      workspaces,
    }
  }

  async function connectCloud(route: RouteContext, action: 'login' | 'register') {
    const local = actor(route)
    const body = (await route.json()) as { email?: string; password?: string; origin?: string; name?: string }
    return connectCloudIdentity(
      local,
      action,
      String(body.email ?? ''),
      String(body.password ?? ''),
      String(body.origin ?? ''),
      String(body.name ?? ''),
    )
  }

  ctx.inject(['http'], (httpCtx) => {
    type RouteArg = Parameters<Parameters<typeof httpCtx.http.route>[2]>[0]
    const handledRoute = (
      method: Parameters<typeof httpCtx.http.route>[0],
      path: string,
      fn: (route: RouteArg) => Promise<void> | void,
    ) =>
      httpCtx.http.route(
        method,
        path,
        async (route) => {
          try {
            await fn(route)
          } catch (error) {
            fail(route, error)
          }
        },
        { scope: 'host' },
      )
    const authedRoute = (
      method: Parameters<typeof httpCtx.http.route>[0],
      path: string,
      fn: (route: RouteArg, me: ReturnType<typeof actor>) => Promise<void> | void,
    ) => handledRoute(method, path, (route) => fn(route, actor(route)))

    httpCtx.http.route(
      'GET',
      '/api/account/cloud/endpoint',
      async (route) => {
        try {
          const requested = String(route.query.get('workspaceId') ?? '').trim()
          const me = actor(route)
          const targetWorkspace = requested || account.store.activeWorkspaceId() || ''
          if (!targetWorkspace || cloudBridge.workspaceLocation(targetWorkspace) !== 'cloud') {
            route.send(200, { mode: 'local', workspaceId: targetWorkspace })
            return
          }
          const remote = cloudBridge.resolveCloudTarget(targetWorkspace, me.id)
          if (!remote) {
            route.send(401, { error: '请先登录云端账号', code: ACCOUNT_ERROR_CODES.CLOUD_LOGIN_REQUIRED })
            return
          }
          route.send(200, {
            mode: 'cloud',
            origin: remote.origin,
            workspaceId: remote.workspaceId,
            token: remote.token,
          })
        } catch (error) {
          fail(route, error)
        }
      },
      { scope: 'host' },
    )

    handledRoute('GET', '/api/account/cloud', async (route) => {
      const me = actor(route)
      const forceRefresh = route.query.get('refresh') === '1' || route.query.get('refresh') === 'true'
      let connection = cloudBridge.cloudConnection(me.id)
      if (connection?.origin && connection.token) {
        if (forceRefresh) {
          const pending = refreshCloudIdentity(me.id, connection, { force: true })
          if (pending) await pending
          connection = cloudBridge.cloudConnection(me.id)
        } else {
          // Stale-While-Revalidate: immediately serve local cached cloud_connections and refresh in background.
          void refreshCloudIdentity(me.id, connection)
        }
      }
      const configuredOrigin = cloudBridge.configuredCloudOrigin()
      const accounts = cloudBridge.listCloudConnections(me.id).map((item) => ({
        id: item.remoteAccountId,
        name: item.remoteName,
        email: item.remoteEmail,
        avatar: cloudBridge.cloudAvatar(item.origin, item.remoteAccountId),
        origin: item.origin,
        active: item.active,
      }))
      route.send(200, {
        available: true,
        configuredOrigin,
        connected: Boolean(connection),
        accounts,
        ...(connection
          ? {
              account: {
                id: connection.remoteAccountId,
                name: connection.remoteName,
                email: connection.remoteEmail,
                avatar: cloudBridge.cloudAvatar(connection.origin, connection.remoteAccountId),
              },
              origin: connection.origin,
            }
          : {}),
      })
    })

    handledRoute('POST', '/api/account/cloud/config', async (route) => {
      actor(route)
      const body = (await route.json()) as { origin?: string }
      const origin = cloudBridge.setConfiguredCloudOrigin(String(body.origin ?? ''))
      account.invalidateCloudWorkspacesCache()
      identityRefreshAt.clear()
      route.send(200, { origin, available: true })
    })

    handledRoute('POST', '/api/account/cloud/login', async (route) => {
      route.send(200, await connectCloud(route, 'login'))
    })

    handledRoute('POST', '/api/account/cloud/register', async (route) => {
      route.send(201, await connectCloud(route, 'register'))
    })

    handledRoute('POST', '/api/account/cloud/sync-create', async (route) => {
      const local = actor(route)
      const body = (await route.json().catch(() => ({}))) as { origin?: string }
      const requestedOrigin = String(body.origin ?? '')
      if (!local.email) throw new CollabError('本地账号没有可同步的邮箱', 400)
      const password = account.store.recalledPassword(local.id)
      if (!password) throw new CollabError('请退出后重新登录一次，就能用本地密码创建云端账号', 400)
      try {
        route.send(201, {
          ...(await connectCloudIdentity(local, 'register', local.email, password, requestedOrigin, local.name)),
          created: true,
        })
      } catch (error) {
        if (!(error instanceof CollabError) || error.status !== 409) throw error
        route.send(200, {
          ...(await connectCloudIdentity(local, 'login', local.email, password, requestedOrigin)),
          created: false,
        })
      }
    })

    authedRoute('POST', '/api/account/cloud/active', async (route, me) => {
      const body = (await route.json()) as { remoteAccountId?: string; origin?: string }
      const connection = cloudBridge.activateCloud(me.id, String(body.origin ?? ''), String(body.remoteAccountId ?? ''))
      account.invalidateCloudWorkspacesCache(me.id)
      clearIdentityRefreshState(me.id)
      httpCtx.http.broadcast('database', { ts: Date.now() })
      route.send(200, {
        account: {
          id: connection.remoteAccountId,
          name: connection.remoteName,
          email: connection.remoteEmail,
          avatar: cloudBridge.cloudAvatar(connection.origin, connection.remoteAccountId),
        },
        origin: connection.origin,
      })
    })

    authedRoute('DELETE', '/api/account/cloud', async (route, me) => {
      const queryOrigin = String(route.query.get('origin') ?? '').trim()
      let bodyOrigin = ''
      if (!queryOrigin) {
        const body = (await route.json().catch(() => ({}))) as { origin?: string }
        bodyOrigin = String(body?.origin ?? '').trim()
      }
      const targetOrigin = queryOrigin || bodyOrigin || undefined
      cloudBridge.removeCloudConnection(me.id, targetOrigin)
      account.invalidateCloudWorkspacesCache(me.id)
      clearIdentityRefreshState(me.id, targetOrigin)
      httpCtx.http.broadcast('database', { ts: Date.now() })
      route.send(200, { ok: true, workspaceId: account.store.activeWorkspaceId() })
    })
  })
}
