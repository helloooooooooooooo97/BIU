import type { Context } from 'cordis'
import { getRuntimeCapabilities, getRuntimePolicy } from '@biu/host-runtime/runtime'
import { getRealtimePort } from '@biu/host-runtime/ports'
import { buildCorsHeaders, matchesIfNoneMatch, sendNotModified } from '@biu/host-http'
import { parseContractBody, sendValidationError } from '@biu/host-http/contract-route'
import { ACCOUNT_CONTRACTS } from '@biu/types/api-contracts'
import type { RouteContext } from '@biu/types/http'
import { ACCOUNT_ERROR_CODES } from './error-codes.ts'
import { CollabError } from './store.ts'
import type { AccountService } from './account-service.ts'
import { authRateLimitMax, checkAuthRateLimit, clientIp, MemoryRateLimiter } from './rate-limit.ts'
import { decodeBase64AvatarDataUrl, toAccountAvatarUrl } from './avatar-url.ts'
import { asJsonObject, bearer, fail } from './route-helpers.ts'
import { buildAccountCookie, isSecureAccountCookie, rememberLogin, type AccountRouteKit } from './route-kit.ts'

export function registerAuthRoutes(ctx: Context, account: AccountService, kit: AccountRouteKit) {
  const { actorAsync, handledRoute, authedRoute } = kit

  // 云端模式不加载 @biu/host-account/desktop-cloud-link，仅保留只读探测端点告知前端无需云端桥接。
  if (!getRuntimePolicy().allowCloudLinking) {
    ctx.http.route(
      'GET',
      '/api/account/cloud/endpoint',
      async (route) => {
        const requested = String(route.query.get('workspaceId') ?? '').trim()
        route.send(200, { mode: 'local', workspaceId: requested || (await account.store.activeWorkspaceIdAsync()) || '' })
      },
      { scope: 'host' },
    )
    handledRoute(
      'GET',
      '/api/account/cloud',
      (route) => {
        route.send(200, { available: false, connected: false, configuredOrigin: '' })
      },
      { scope: 'host' },
    )
  }

  handledRoute(
    'GET',
    '/api/account/active',
    async (route) => {
      await actorAsync(route)
      const workspaceId = await account.store.activeWorkspaceIdAsync()
      route.send(200, {
        workspaceId,
        ...(workspaceId ? { location: account.workspaceLocation(workspaceId) } : {}),
      })
    },
    { scope: 'host' },
  )

  authedRoute(
    'POST',
    '/api/account/active',
    async (route, me) => {
      const parsed = parseContractBody(ACCOUNT_CONTRACTS.setActiveWorkspace, await route.json())
      if (!parsed.ok) {
        sendValidationError(route, parsed.issues)
        return
      }
      const workspaceId = await account.store.setActiveAsync(me.id, String(parsed.data.workspaceId ?? ''))
      route.send(200, { workspaceId, location: account.workspaceLocation(workspaceId) })
    },
    { scope: 'host' },
  )

  const authLimiter = new MemoryRateLimiter()
  account.setAuthRateLimiterStatsProvider(() => authLimiter.getStats())
  const enforceAuthRateLimit = async (
    route: RouteContext,
    action: 'login' | 'register' | 'password',
    identifier?: string,
  ) => {
    const limit = authRateLimitMax()
    if (limit <= 0) return true
    const result = await checkAuthRateLimit(getRealtimePort(ctx), authLimiter, {
      action,
      ip: clientIp(route.req),
      identifier,
      windowMs: 60_000,
      accountMaxAttempts: limit,
    })
    if (result.allowed) return true
    route.res.setHeader('retry-after', String(result.retryAfterSec))
    route.send(429, {
      error: '操作过于频繁，请稍后再试',
      code: ACCOUNT_ERROR_CODES.RATE_LIMITED,
      retryAfterSec: result.retryAfterSec,
    })
    return false
  }

  ctx.http.route(
    'POST',
    '/api/account/register',
    async (route) => {
      try {
        const parsed = parseContractBody(ACCOUNT_CONTRACTS.register, await route.json())
        if (!parsed.ok) {
          sendValidationError(route, parsed.issues)
          return
        }
        const email = String(parsed.data.email ?? '').trim().toLowerCase()
        if (!(await enforceAuthRateLimit(route, 'register', email))) return
        const password = String(parsed.data.password ?? '')
        const name = String(parsed.data.name ?? '')
        if (!password.trim()) throw new CollabError('密码不能为空', 400)
        if (!email.trim()) throw new CollabError('邮箱不能为空', 400)
        const created = await account.store.registerAsync(name, Date.now(), password, email)
        const workspaceId = await account.store.enterAsync(created.id)
        const session = await account.store.openSessionAsync(
          created.id,
          String(route.req.headers['user-agent'] ?? '浏览器').slice(0, 120),
        )
        rememberLogin(route, session.token)
        ctx.http.broadcast('database', { ts: Date.now(), scope: 'records', path: '/workspace-members' }, workspaceId, created.id)
        route.send(201, {
          id: created.id,
          name: created.name,
          avatar: created.avatar ?? '',
          createdAt: created.createdAt,
          token: session.token,
          workspaceId,
        })
      } catch (error) {
        fail(route, error)
      }
    },
    { scope: 'host' },
  )

  ctx.http.route(
    'POST',
    '/api/account/login',
    async (route) => {
      try {
        const parsed = parseContractBody(ACCOUNT_CONTRACTS.login, await route.json())
        if (!parsed.ok) {
          sendValidationError(route, parsed.issues)
          return
        }
        const email = String(parsed.data.email ?? '').trim().toLowerCase()
        if (!(await enforceAuthRateLimit(route, 'login', email))) return
        const found = await account.store.loginAsync(
          email,
          String(parsed.data.password ?? ''),
          String(route.req.headers['user-agent'] ?? '浏览器'),
        )
        const workspaceId = await account.store.enterAsync(found.id)
        rememberLogin(route, found.token)
        ctx.http.broadcast('database', { ts: Date.now(), scope: 'records', path: '/workspace-members' }, workspaceId, found.id)
        route.send(200, {
          id: found.id,
          name: found.name,
          avatar: found.avatar ?? '',
          createdAt: found.createdAt,
          token: found.token,
          workspaceId,
          mustChangePassword: found.mustChangePassword === true,
        })
      } catch (error) {
        fail(route, error)
      }
    },
    { scope: 'host' },
  )

  const notifySessionRevoked = (accountId: string) => {
    ctx.http.disconnectRevokedSessions(accountId)
    const realtime = getRealtimePort(ctx)
    if (realtime?.isDistributed && typeof realtime.publish === 'function') {
      try {
        const pending = realtime.publish('biu:session:revoked', { accountId, ts: Date.now() })
        if (pending && typeof (pending as Promise<void>).catch === 'function') {
          ;(pending as Promise<void>).catch((err) => {
            ctx.logger?.('account')?.warn(`failed to publish session revocation: ${String(err)}`)
          })
        }
      } catch (err) {
        ctx.logger?.('account')?.warn(`failed to publish session revocation: ${String(err)}`)
      }
    }
  }

  ctx.http.route(
    'POST',
    '/api/account/logout',
    async (route) => {
      const token = bearer(route)
      const found = token ? await account.store.accountByTokenAsync(token) : null
      await account.store.revokeSessionAsync(token)
      if (found) {
        account.invalidateCloudWorkspacesCache(found.id)
        notifySessionRevoked(found.id)
      }
      const secureFlag = isSecureAccountCookie(route.req) ? '; Secure' : ''
      route.res.setHeader('set-cookie', [
        buildAccountCookie(route.req, '', { maxAge: 0 }),
        `biu_legacy_account=; Path=/; SameSite=Strict${secureFlag}; Max-Age=0`,
      ])
      route.send(200, { ok: true })
    },
    { scope: 'host' },
  )

  authedRoute(
    'POST',
    '/api/account/password',
    async (route, me) => {
      if (!(await enforceAuthRateLimit(route, 'password', me.id))) return
      const parsed = parseContractBody(ACCOUNT_CONTRACTS.changePassword, await route.json())
      if (!parsed.ok) {
        sendValidationError(route, parsed.issues)
        return
      }
      const changed = await account.store.changePasswordAsync(
        me.id,
        String(parsed.data.currentPassword ?? ''),
        String(parsed.data.nextPassword ?? ''),
        bearer(route),
      )
      notifySessionRevoked(me.id)
      route.send(200, changed)
    },
    { scope: 'host' },
  )

  authedRoute('GET', '/api/account/agents', async (route, me) => {
    const agents = await account.store.listSessionsAsync(me.id)
    route.send(200, { agents, sessions: agents })
  })

  authedRoute('DELETE', '/api/account/agents/:id', async (route, me) => {
    const revoked = await account.store.revokeSessionByIdAsync(me.id, String(route.params.id ?? ''))
    notifySessionRevoked(me.id)
    route.send(200, revoked)
  })

  authedRoute('POST', '/api/account/mcp/credentials', async (route, me) => {
    const body = asJsonObject<{ workspaceId?: string; allowedTools?: unknown; expiresInHours?: unknown }>(await route.json())
    const workspaceId = String(body.workspaceId ?? '').trim()
    if (!workspaceId) throw new CollabError('需要空间', 400)
    const rawHours = Number(body.expiresInHours ?? 24 * 90)
    const hours = Math.min(24 * 365, Math.max(1, Number.isFinite(rawHours) ? rawHours : 24 * 90))
    const allowedTools = Array.isArray(body.allowedTools) ? body.allowedTools.map(String) : []
    route.send(
      201,
      await account.store.issueMcpCredentialAsync(me.id, workspaceId, {
        allowedTools,
        expiresAt: Date.now() + hours * 60 * 60 * 1000,
      }),
    )
  })

  authedRoute('GET', '/api/account/mcp/credentials', async (route, me) => {
    const workspaceId = String(route.query.get('workspaceId') ?? '').trim()
    if (!workspaceId) throw new CollabError('需要空间', 400)
    route.send(200, { credentials: await account.store.listMcpCredentialsAsync(me.id, workspaceId) })
  })

  authedRoute('DELETE', '/api/account/mcp/credentials/:id', async (route, me) => {
    const credentialId = String(route.params.id ?? '')
    route.send(200, await account.store.revokeMcpCredentialAsync(me.id, credentialId))
  })

  authedRoute('GET', '/api/account/mcp/audit', async (route, me) => {
    const workspaceId = String(route.query.get('workspaceId') ?? '').trim()
    if (!workspaceId) throw new CollabError('需要空间', 400)
    const limit = Number(route.query.get('limit') ?? 100)
    route.send(200, {
      events: await account.store.listMcpAuditAsync(me.id, workspaceId, limit),
    })
  })

  // 公开只读头像图片端点：把数据库内联 Base64 头像转为可长期缓存的二进制图片，消除聊天/成员列表 JSON 的重复 Base64 膨胀
  ctx.http.route(
    'GET',
    '/api/account/avatar/:accountId',
    async (route) => {
      const accountId = String(route.params.accountId ?? '').trim()
      const workspaceId = String(route.query.get('ws') ?? '').trim()
      const version = String(route.query.get('v') ?? '').trim()
      if (!accountId) {
        route.send(404, { error: 'avatar not found', code: ACCOUNT_ERROR_CODES.AVATAR_NOT_FOUND })
        return
      }
      let rawAvatar = ''
      if (workspaceId) {
        rawAvatar = (await account.store.publicMemberProfileAsync(workspaceId, accountId))?.avatar?.trim() ?? ''
      }
      if (!rawAvatar) {
        rawAvatar = (await account.store.publicMemberProfileAsync('', accountId))?.avatar?.trim() ?? ''
      }
      const decoded = decodeBase64AvatarDataUrl(rawAvatar)
      if (!decoded) {
        route.send(404, { error: 'avatar not found', code: ACCOUNT_ERROR_CODES.AVATAR_NOT_FOUND })
        return
      }
      const etag = `"${decoded.hash}"`
      const cacheControl =
        version && version === decoded.hash ? 'public, max-age=31536000, immutable' : 'public, max-age=300'
      if (matchesIfNoneMatch(route.req.headers['if-none-match'], etag)) {
        sendNotModified(route.req, route.res, { etag, 'cache-control': cacheControl })
        return
      }
      route.res.writeHead(200, {
        ...buildCorsHeaders(route.req.headers.origin),
        'content-type': decoded.contentType,
        'content-length': String(decoded.body.length),
        etag,
        'cache-control': cacheControl,
        'x-content-type-options': 'nosniff',
      })
      route.res.end(decoded.body)
    },
    { scope: 'public' },
  )

  authedRoute(
    'GET',
    '/api/account/me',
    async (route, me) => {
      let wp: { workspaceId?: string; name: string; fallbackName?: string; avatar: string } | null = null
      try {
        wp = await account.store.workspaceProfileAsync(me.id)
      } catch {
        /* 无活跃空间时回退全局账号 */
      }
      const rawAvatar = wp ? wp.avatar : me.avatar
      const avatarWorkspaceId = wp ? wp.workspaceId : undefined
      route.send(200, {
        ...me,
        name: wp ? (wp.name || wp.fallbackName || me.name) : me.name,
        avatar: toAccountAvatarUrl(rawAvatar ?? '', me.id, avatarWorkspaceId),
        online: getRuntimeCapabilities().isCloudMode,
        isSuperAdmin: await account.store.isSuperAdminAsync(me.id),
      })
    },
    { scope: 'host' },
  )

  authedRoute(
    'POST',
    '/api/account/profile',
    async (route, me) => {
      const parsed = parseContractBody(ACCOUNT_CONTRACTS.updateProfile, await route.json())
      if (!parsed.ok) {
        sendValidationError(route, parsed.issues)
        return
      }
      const updated = await account.store.saveAccountProfileAsync(me.id, {
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.avatar !== undefined ? { avatar: parsed.data.avatar } : {}),
      })
      route.send(200, {
        ...updated,
        online: getRuntimeCapabilities().isCloudMode,
        isSuperAdmin: await account.store.isSuperAdminAsync(me.id),
      })
    },
    { scope: 'host' },
  )

  authedRoute('GET', '/api/account/workspace-profile', async (route, me) => {
    route.send(200, await account.store.workspaceProfileAsync(me.id))
  })

  authedRoute('POST', '/api/account/workspace-profile', async (route, me) => {
    const parsed = parseContractBody(ACCOUNT_CONTRACTS.updateWorkspaceProfile, await route.json())
    if (!parsed.ok) {
      sendValidationError(route, parsed.issues)
      return
    }
    const saved = await account.store.saveWorkspaceProfileAsync(me.id, {
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      ...(parsed.data.avatar !== undefined ? { avatar: parsed.data.avatar } : {}),
    })
    ctx.http.broadcast('database', { ts: Date.now(), scope: 'records', path: '/workspace-members' }, saved.workspaceId)
    route.send(200, saved)
  })

  authedRoute('GET', '/api/account/starred', async (route, me) => {
    const prefs = await account.store.workspacePrefsAsync(me.id)
    route.send(200, {
      workspaceId: prefs.workspaceId,
      starredViews: prefs.starredViews,
      starredRecords: prefs.starredRecords,
      pinnedAgents: prefs.pinnedAgents,
      viewOrder: prefs.viewOrder,
    })
  })

  authedRoute('POST', '/api/account/starred', async (route, me) => {
    const body = asJsonObject<{
      starredViews?: unknown
      starredRecords?: unknown
      pinnedAgents?: unknown
      viewOrder?: unknown
    }>(await route.json())
    const saved = await account.store.saveWorkspacePrefsAsync(me.id, body)
    route.send(200, {
      workspaceId: saved.workspaceId,
      starredViews: saved.starredViews,
      starredRecords: saved.starredRecords,
      pinnedAgents: saved.pinnedAgents,
      viewOrder: saved.viewOrder,
    })
  })

  authedRoute('POST', '/api/agents/:id/pin', async (route, me) => {
    const parsed = parseContractBody(ACCOUNT_CONTRACTS.pinAgent, await route.json())
    if (!parsed.ok) {
      sendValidationError(route, parsed.issues)
      return
    }
    const saved = await account.store.setAgentPinnedAsync(me.id, String(route.params.id ?? ''), Boolean(parsed.data.pinned))
    route.send(200, {
      id: String(route.params.id ?? ''),
      pinned: saved.pinnedAgents.includes(String(route.params.id ?? '')),
      pinnedAgents: saved.pinnedAgents,
    })
  })
}
