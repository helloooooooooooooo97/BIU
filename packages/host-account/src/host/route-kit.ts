import type { IncomingMessage } from 'node:http'
import type { Context } from 'cordis'
import { createSqlParams, executeNativeOrFallback } from '@biu/host-storage/sql-portable'
import { getCloudBridgePort, getSqlDriverPort } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import type { RouteContext, RouteScope } from '@biu/types/http'
import { CollabError } from './store.ts'
import type { AccountService } from './account-service.ts'
import { bearer, fail } from './route-helpers.ts'

export function isSecureAccountCookie(req: IncomingMessage): boolean {
  const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '')
    .split(',')[0]
    ?.trim()
    .toLowerCase()
  if (forwardedProto === 'https') return true
  if ((req.socket as { encrypted?: boolean } | undefined)?.encrypted === true) return true
  return getRuntimePolicy().hostMode === 'cloud'
}

export function buildAccountCookie(req: IncomingMessage, token: string, opts?: { maxAge?: number }): string {
  const secureFlag = isSecureAccountCookie(req) ? '; Secure' : ''
  const maxAgeFlag = opts?.maxAge !== undefined ? `; Max-Age=${opts.maxAge}` : ''
  return `biu_account=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict${secureFlag}${maxAgeFlag}`
}

export function rememberLogin(route: RouteContext, token: string) {
  route.res.setHeader('set-cookie', buildAccountCookie(route.req, token))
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

type WorkspaceProxyCloudBridge = NonNullable<ReturnType<typeof getCloudBridgePort>> & {
  proxyWorkspaceJson?: (
    localAccountId: string,
    path: string,
    opts?: { method?: string; body?: unknown },
  ) => Promise<{ status: number; ok: boolean; payload: Record<string, unknown> }>
}

export async function proxyCloudWorkspaceJson(
  ctx: Context,
  localAccountId: string,
  path: string,
  opts?: { method?: string; body?: unknown },
): Promise<{ status: number; ok: boolean; payload: Record<string, unknown> }> {
  const bridge = getCloudBridgePort(ctx) as WorkspaceProxyCloudBridge | undefined
  if (!bridge?.proxyWorkspaceJson) throw new CollabError('请先登录云端账号', 401)
  return bridge.proxyWorkspaceJson(localAccountId, path, opts)
}

export async function relayAccount(
  ctx: Context,
  route: RouteContext,
  localAccountId: string,
  path: string,
  opts?: { body?: unknown; workspaceId?: string },
) {
  const bridge = getCloudBridgePort(ctx)
  if (!bridge?.relayAccount) return null
  return bridge.relayAccount(route, localAccountId, path, opts)
}

export async function purgeSessionEventsAsync(
  ctx: Context,
  workspaceId: string,
  sessionIds: string[],
): Promise<void> {
  if (!sessionIds.length) return
  const driver = getSqlDriverPort(ctx)
  if (!driver) return
  // On PostgreSQL, `dropWorkspace(workspaceId)` already dropped the workspace events schema CASCADE;
  // also clean up any legacy rows in the root events schema without touching SQLite files.
  const eventsDriver = driver.dialect === 'postgres' ? driver.forEvents() : driver.forEvents(workspaceId)
  try {
    const b = createSqlParams(eventsDriver.dialect)
    const pred = b.inList(sessionIds)
    await executeNativeOrFallback(eventsDriver, `DELETE FROM events WHERE session_id ${pred}`, b.params)
  } catch {
    /* 事件库还没有这张表时，空间记录本身已经删除。 */
  }
}

export type RouteMethod = Parameters<Context['http']['route']>[0]
export type RouteArg = Parameters<Parameters<Context['http']['route']>[2]>[0]
export type AuthenticatedAccount = NonNullable<Awaited<ReturnType<AccountService['store']['accountByTokenAsync']>>>

export type AccountRouteKit = {
  actorAsync: (route: RouteContext) => Promise<AuthenticatedAccount>
  requireCollaborativeWorkspace: (workspaceId: string) => void
  handledRoute: (
    method: RouteMethod,
    path: string,
    fn: (route: RouteArg) => Promise<void> | void,
    options?: { scope?: RouteScope },
  ) => unknown
  authedRoute: (
    method: RouteMethod,
    path: string,
    fn: (route: RouteArg, me: AuthenticatedAccount) => Promise<void> | void,
    options?: { scope?: RouteScope },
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
  const actorAsync = async (route: RouteContext): Promise<AuthenticatedAccount> => {
    const token = bearer(route)
    const found = token ? await account.store.accountByTokenAsync(token) : null
    if (!found) throw new CollabError('需要登录', 401)
    rememberLogin(route, token)
    return found
  }

  const requireCollaborativeWorkspace = (workspaceId: string) => {
    if (!workspaceId || account.workspaceLocation(workspaceId) !== 'cloud') {
      throw new CollabError('本机空间仅供当前本地账号使用，不提供成员、分享或权限功能', 404)
    }
  }

  const handledRoute: AccountRouteKit['handledRoute'] = (method, path, fn, options) =>
    ctx.http.route(
      method,
      path,
      async (route) => {
        try {
          await fn(route)
        } catch (error) {
          fail(route, error)
        }
      },
      options,
    )

  const authedRoute: AccountRouteKit['authedRoute'] = (method, path, fn, options) =>
    handledRoute(method, path, async (route) => fn(route, await actorAsync(route)), options)

  return {
    actorAsync,
    requireCollaborativeWorkspace,
    handledRoute,
    authedRoute,
    broadcastAccessChange,
    broadcastRecordAccessChange,
  }
}
