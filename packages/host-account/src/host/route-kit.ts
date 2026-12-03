import { existsSync } from 'node:fs'
import type { Context } from 'cordis'
import { eventsSqlitePath, openAndMigrateEvents } from '@biu/host-plugin-loader/data-dir'
import type { RouteContext } from '@biu/types/http'
import { CollabError } from './store.ts'
import type { AccountService } from './account-service.ts'
import { bearer, fail } from './route-helpers.ts'

export function rememberLogin(route: RouteContext, token: string) {
  route.res.setHeader('set-cookie', `biu_account=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict`)
}

export function requestPublicOrigin(route: RouteContext): string {
  const origin = String(route.req.headers.origin ?? '').trim()
  if (/^https?:\/\//i.test(origin)) {
    try {
      return new URL(origin).origin
    } catch {
      /* ignore malformed Origin */
    }
  }
  const host = String(route.req.headers['x-forwarded-host'] ?? route.req.headers.host ?? '').split(',')[0]?.trim() ?? ''
  if (!host) return ''
  const proto = String(route.req.headers['x-forwarded-proto'] ?? 'http').split(',')[0]?.trim() || 'http'
  return `${proto}://${host}`
}

export async function relayAccount(
  route: RouteContext,
  account: AccountService,
  localAccountId: string,
  path: string,
  opts?: { body?: unknown; workspaceId?: string },
) {
  const connection = account.linkedCloud(localAccountId)
  if (!connection) return null
  const activeWorkspaceId = opts?.workspaceId ?? account.store.activeWorkspaceId()
  const cloudWorkspaceId =
    activeWorkspaceId && account.workspaceLocation(activeWorkspaceId) === 'cloud' ? activeWorkspaceId : ''
  const method = route.req.method ?? 'GET'
  const hasBody = method !== 'GET' && method !== 'HEAD'
  const raw = hasBody ? (opts && 'body' in opts ? opts.body : await route.json().catch(() => ({}))) : undefined
  let res: Response
  try {
    res = await fetch(`${connection.origin}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${connection.token}`,
        ...(cloudWorkspaceId ? { 'x-biu-workspace-id': cloudWorkspaceId } : {}),
        ...(hasBody ? { 'content-type': 'application/json' } : {}),
      },
      body: hasBody ? JSON.stringify(raw ?? {}) : undefined,
    })
  } catch {
    throw new CollabError('云端暂时连不上', 503)
  }
  const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>
  return { status: res.status, payload }
}

export function purgeSessionEvents(sessionIds: string[]) {
  if (!sessionIds.length) return
  const path = eventsSqlitePath()
  if (!existsSync(path)) return
  const db = openAndMigrateEvents(path)
  try {
    const stmt = db.prepare('DELETE FROM events WHERE session_id = ?')
    for (const id of sessionIds) stmt.run(id)
  } catch {
    /* 事件库还没有这张表时，空间记录本身已经删除。 */
  } finally {
    db.close()
  }
}

export type RouteMethod = Parameters<Context['http']['route']>[0]
export type RouteArg = Parameters<Parameters<Context['http']['route']>[2]>[0]
export type AuthenticatedAccount = NonNullable<ReturnType<AccountService['store']['accountByToken']>>

export type AccountRouteKit = {
  actor: (route: RouteContext) => AuthenticatedAccount
  requireCollaborativeWorkspace: (workspaceId: string) => void
  handledRoute: (method: RouteMethod, path: string, fn: (route: RouteArg) => Promise<void> | void) => unknown
  authedRoute: (
    method: RouteMethod,
    path: string,
    fn: (route: RouteArg, me: AuthenticatedAccount) => Promise<void> | void,
  ) => unknown
  broadcastAccessChange: (workspaceId: string, scope: 'views' | 'records', path?: string) => void
  broadcastRecordAccessChange: (workspaceId: string, collection: string, recordId: string) => void
}

export function createAccountRouteKit(
  ctx: Context,
  account: AccountService,
  broadcastAccessChange: (workspaceId: string, scope: 'views' | 'records', path?: string) => void,
  broadcastRecordAccessChange: (workspaceId: string, collection: string, recordId: string) => void,
): AccountRouteKit {
  const actor = (route: RouteContext): AuthenticatedAccount => {
    const token = bearer(route)
    const found = token ? account.store.accountByToken(token) : null
    if (!found) throw new CollabError('需要登录', 401)
    rememberLogin(route, token)
    return found
  }

  const requireCollaborativeWorkspace = (workspaceId: string) => {
    if (!workspaceId || account.workspaceLocation(workspaceId) !== 'cloud') {
      throw new CollabError('本机空间仅供当前本地账号使用，不提供成员、分享或权限功能', 404)
    }
  }

  const handledRoute: AccountRouteKit['handledRoute'] = (method, path, fn) =>
    ctx.http.route(method, path, async (route) => {
      try {
        await fn(route)
      } catch (error) {
        fail(route, error)
      }
    })

  const authedRoute: AccountRouteKit['authedRoute'] = (method, path, fn) =>
    handledRoute(method, path, (route) => fn(route, actor(route)))

  return {
    actor,
    requireCollaborativeWorkspace,
    handledRoute,
    authedRoute,
    broadcastAccessChange,
    broadcastRecordAccessChange,
  }
}
