import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Service, type Context } from 'cordis'
import type { WebSocket } from 'ws'
import { hostPort, hostSharePort } from '@biu/host-plugin-loader/env'
import { HUB_CHANGE, type Method, type RouteHandler, type RouteOptions } from '@biu/types/http'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-plugin-loader/data-dir'
import { getRuntimePolicy } from '@biu/host-plugin-loader/runtime'
import {
  getAccountPort,
  getBlobPort,
  getCloudBridgePort,
  getObservabilityPort,
  getRealtimePort,
  type ObservabilityPort,
} from '@biu/host-plugin-loader/ports'
import { signAssetTicket } from './asset-ticket.ts'
import { issueWsTicket } from './ws-ticket.ts'
import {
  HttpRouter,
  PayloadTooLargeError,
  buildCorsHeaders,
  extractRequestTokens,
  maxBodyBytesForPath,
  readBody,
  rewriteLegacyAgentApi,
  sendNotModified,
} from './http-router.ts'
import { HttpWsHub, deliverTenantEvent, type SocketMeta } from './http-ws-hub.ts'
import { isDroppableStreamEvent } from './http-ws-auth.ts'
import { paintDocumentTheme } from './http-static.ts'
import {
  encodeHttpPayload,
  encodeHttpPayloadAsync,
  getStaticCompressCacheStats,
  matchesIfNoneMatch,
  mergeVaryHeader,
  negotiateEncoding,
} from './compress.ts'

export const HTTP_KEEP_ALIVE_TIMEOUT_MS = 65_000
export const HTTP_HEADERS_TIMEOUT_MS = 70_000
export const HTTP_REQUEST_TIMEOUT_MS = 120_000

function parsePositiveIntEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name])
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * 配置 Node HTTP 服务器超时：
 * - keepAliveTimeout (默认 65s) 高于常见反代/LB 的 60s 空闲阈值，避免 502；
 * - headersTimeout 严格大于 keepAliveTimeout，防止 Keep-Alive 复用竞态；
 * - requestTimeout (默认 120s) 限制慢速客户端无限占用连接。
 */
export function applyServerTimeouts(server: Server) {
  const keepAliveTimeout = parsePositiveIntEnv('BIU_HTTP_KEEP_ALIVE_TIMEOUT_MS', HTTP_KEEP_ALIVE_TIMEOUT_MS)
  const headersTimeout = Math.max(
    keepAliveTimeout + 5_000,
    parsePositiveIntEnv('BIU_HTTP_HEADERS_TIMEOUT_MS', HTTP_HEADERS_TIMEOUT_MS),
  )
  const requestTimeout = parsePositiveIntEnv('BIU_HTTP_REQUEST_TIMEOUT_MS', HTTP_REQUEST_TIMEOUT_MS)
  server.keepAliveTimeout = keepAliveTimeout
  server.headersTimeout = headersTimeout
  server.requestTimeout = requestTimeout
}

export {
  PayloadTooLargeError,
  buildCorsHeaders,
  deliverTenantEvent,
  encodeHttpPayload,
  encodeHttpPayloadAsync,
  isDroppableStreamEvent,
  matchesIfNoneMatch,
  maxBodyBytesForPath,
  mergeVaryHeader,
  negotiateEncoding,
  paintDocumentTheme,
  readBody,
  rewriteLegacyAgentApi,
  sendNotModified,
}

export type HttpListenConfig = {
  port?: number
  host?: string
  publicDir?: string
  /** 请求端口被占用时回退到系统分配端口。 */
  fallbackPort?: boolean
  /** LAN listener that only serves share pages. 0 = off. */
  sharePort?: number
  shareHost?: string
}

function defaultSharePort(port: number) {
  const raw = hostSharePort()
  if (raw !== undefined && raw !== '') return Number(raw)
  if (process.env.VITEST) return 0
  return port
}

function defaultPublicDir() {
  const env = String(process.env.BIU_PUBLIC_DIR ?? '').trim()
  if (env) return env
  const dist = join(process.cwd(), 'dist')
  if (existsSync(join(dist, 'index.html'))) return dist
  return join(process.cwd(), 'public')
}

function resolveListenConfig(config?: HttpListenConfig) {
  const port = hostPort(config?.port)
  const sharePortRaw = config?.sharePort ?? defaultSharePort(port)
  return {
    port,
    host: config?.host ?? process.env.HTTP_HOST ?? '0.0.0.0',
    publicDir: config?.publicDir ?? defaultPublicDir(),
    fallbackPort: config?.fallbackPort ?? process.env.BIU_PORT_FALLBACK === '1',
    sharePort: Number.isFinite(sharePortRaw) ? sharePortRaw : 0,
    shareHost: config?.shareHost ?? process.env.SHARE_HOST ?? '0.0.0.0',
  }
}

export class HttpService extends Service {
  private router = new HttpRouter()
  private wsHub: HttpWsHub
  private server: Server | null = null
  private draining = false
  private ready = false

  /** Flush any buffered assistant/chunk for `sessionId` immediately before non-chunk events. */
  flushSessionChunk(sessionId: string) {
    this.wsHub.flushSessionChunk(sessionId)
  }

  /** Coalesce rapid `assistant/chunk` tokens into 25ms WS frames while strictly preserving event order. */
  enqueueSessionEvent(payload: unknown, coalesceMs = 25) {
    this.wsHub.enqueueSessionEvent(payload, coalesceMs)
  }

  /** 进入优雅下线排空阶段：/readyz 立即返回 503，通知负载均衡摘除本节点流量。 */
  beginDrain() {
    this.draining = true
  }

  isDraining() {
    return this.draining
  }

  constructor(
    ctx: Context,
    public config: {
      port: number
      host: string
      publicDir: string
      fallbackPort: boolean
      sharePort: number
      shareHost: string
    },
  ) {
    super(ctx, 'http')
    this.wsHub = new HttpWsHub(
      ctx,
      (type, payload, workspaceId, accountId) => this.broadcast(type, payload, workspaceId, accountId),
      (predicate) => this.router.invalidatePluginAccessCache(predicate),
    )
    this.registerBuiltinRoutes()
    this.registerObservabilityHooks(ctx)
    this.startServer(ctx, config)
  }

  private registerObservabilityHooks(ctx: Context) {
    let attachedObs: ObservabilityPort | undefined
    let detachObs: (() => void) | undefined
    const bindObs = (obs: ObservabilityPort | undefined) => {
      if (!obs || obs === attachedObs) return
      detachObs?.()
      attachedObs = obs
      const disposers = [
        obs.registerGauge('ws', () => this.wsHub.getWsGaugeStats()),
        obs.registerCacheStat('http.canAccessPluginCache', () => this.router.getPluginAccessCacheStats()),
        obs.registerCacheStat('http.staticCompressCache', () => getStaticCompressCacheStats()),
        obs.registerCacheStat('ws.sessionReadCache', () => this.wsHub.getSessionReadCacheStats()),
      ]
      detachObs = () => {
        for (const dispose of disposers) dispose()
      }
    }
    ctx.effect(() => {
      bindObs(getObservabilityPort(ctx))
      return () => {
        detachObs?.()
        detachObs = undefined
        attachedObs = undefined
      }
    }, 'http.observability')
    ctx.inject(['observability'], (obsCtx) => {
      const obs = getObservabilityPort(obsCtx)
      bindObs(obs)
      return () => {
        if (attachedObs === obs) {
          detachObs?.()
          detachObs = undefined
          attachedObs = undefined
        }
      }
    })
  }

  private registerBuiltinRoutes() {
    this.route(
      'GET',
      '/healthz',
      (route) => {
        route.send(200, { ok: true, draining: this.draining })
      },
      { scope: 'public' },
    )
    this.route(
      'GET',
      '/readyz',
      (route) => {
        const isReady = this.ready && !this.draining
        route.send(isReady ? 200 : 503, { ok: isReady, ready: isReady, draining: this.draining })
      },
      { scope: 'public' },
    )
    this.route(
      'GET',
      '/api/runtime',
      (route) => {
        const policy = getRuntimePolicy()
        let wsId = currentRequestWorkspaceId()
        let location: 'device' | 'cloud' | null = null
        const account = getAccountPort(this.ctx)
        if (!wsId && policy.allowImplicitActiveWorkspace) {
          wsId = String(account?.store?.activeWorkspaceId?.() ?? '').trim()
        }
        if (wsId) {
          location =
            policy.hostMode === 'cloud'
              ? 'cloud'
              : (getCloudBridgePort(this.ctx)?.workspaceLocation?.(wsId) ??
                account?.workspaceLocation?.(wsId) ??
                'device')
        }
        route.send(200, {
          ...policy,
          workspace: wsId ? { id: wsId, location: location ?? (policy.hostMode === 'cloud' ? 'cloud' : 'device') } : null,
        })
      },
      { scope: 'host' },
    )
    this.route(
      'GET',
      '/api/asset-ticket',
      (route) => {
        const accountId = currentAccountId()
        const workspaceId = currentRequestWorkspaceId()
        if (!accountId || !workspaceId) {
          route.send(401, { error: '需要登录并指定空间' })
          return
        }
        const blob = getBlobPort(this.ctx)
        route.send(200, blob ? blob.signAssetTicket({ accountId, workspaceId }) : signAssetTicket({ accountId, workspaceId }))
      },
      { scope: 'workspace' },
    )
    this.route(
      'POST',
      '/api/ws-ticket',
      async (route) => {
        const accountId = currentAccountId()
        const workspaceId = currentRequestWorkspaceId()
        if (!accountId || !workspaceId) {
          route.send(401, { error: '需要登录并指定空间' })
          return
        }
        const { bearerToken, cookieToken } = extractRequestTokens(route.req)
        const sessionToken = bearerToken || cookieToken
        const realtime = getRealtimePort(this.ctx)
        const issued = realtime
          ? await realtime.issueWsTicket({ accountId, workspaceId, sessionToken })
          : issueWsTicket({ accountId, workspaceId, sessionToken })
        route.send(200, issued)
      },
      { scope: 'workspace' },
    )
  }

  private startServer(ctx: Context, config: HttpService['config']) {
    ctx.effect(() => {
      const server = createServer((req, res) => {
        void this.router.dispatch(this.ctx, req, res, false, this.config.publicDir)
      })
      applyServerTimeouts(server)
      this.server = server
      const detachWs = this.wsHub.attach(server)
      ctx.on('session/event', (payload) => this.enqueueSessionEvent(payload))
      ctx.on('agent/status', (payload) => this.broadcast('agent', payload))
      ctx.on('agent/inbox', (payload) => this.broadcast('inbox', payload))
      ctx.on(HUB_CHANGE, () => this.router.invalidatePluginAccessCache())
      ctx.on('tenant/revoked', (payload) => {
        this.disconnectTenantSockets(
          (meta) =>
            meta.accountId === payload.accountId && (!payload.workspaceId || meta.workspaceId === payload.workspaceId),
          'tenant revoked',
        )
      })
      ctx.on('workspace/deleted', (payload) => {
        this.disconnectTenantSockets((meta) => meta.workspaceId === payload.workspaceId, 'workspace deleted')
      })
      let portFallbackUsed = false
      server.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EADDRINUSE' && config.fallbackPort && config.port > 0 && !portFallbackUsed) {
          portFallbackUsed = true
          server.listen(0, config.host ?? '127.0.0.1')
          return
        }
        if (error.code === 'EADDRINUSE') {
          ctx.logger('http').error(
            `端口 ${config.port} 已被占用。请先结束旧进程：make stop  或  lsof -ti:${config.port} | xargs kill`,
          )
        } else {
          ctx.logger('http').error(error)
        }
        process.exit(1)
      })
      const host = config.host ?? '127.0.0.1'
      server.listen(config.port, host, () => {
        this.ready = true
        const address = server.address()
        const port = address && typeof address !== 'string' ? address.port : config.port
        if (config.sharePort > 0 && config.sharePort === config.port) {
          process.env.SHARE_PORT = String(port)
          ctx.emit('http/share-ready', { port })
        }
        ctx.emit('http/ready', { port })
        ctx.logger('http').info(`listening on http://${host}:${port}${host === '0.0.0.0' ? ' (内网可达，工作台 API 需要鉴权)' : ''}`)
      })
      return () =>
        new Promise<void>((resolve) => {
          this.ready = false
          this.draining = true
          detachWs()
          this.server = null
          server.closeAllConnections?.()
          server.close(() => resolve())
        })
    }, 'http.listen')
  }

  route(method: Method, pattern: string, handler: RouteHandler, options?: RouteOptions) {
    return this.router.addRoute(this.ctx, method, pattern, handler, options)
  }

  /** 在已有 HTTP 服务上再挂一条 WebSocket 路径（和 /ws 共用一条 upgrade 分发，互不 abort）。 */
  ws(path: string, handler: (socket: WebSocket, request: IncomingMessage) => void) {
    return this.wsHub.registerWsPath(path, handler)
  }

  private registerSocket(socket: WebSocket, meta: SocketMeta) {
    this.wsHub.registerSocket(socket, meta)
  }

  private sweepSockets(now?: number) {
    this.wsHub.sweepSockets(now)
  }

  /** 租户吊销或工作区删除时立即踢出匹配的 WebSocket 长连接并局部失效权限缓存。 */
  disconnectTenantSockets(
    predicate: (meta: { accountId?: string; workspaceId?: string }) => boolean,
    reason = 'tenant revoked',
  ): number {
    return this.wsHub.disconnectTenantSockets(predicate, reason)
  }

  filterReachableAccounts(accountIds: Iterable<string>): string[] {
    return this.wsHub.filterReachableAccounts(accountIds)
  }

  corsHeaders(reqOrOrigin?: IncomingMessage | string): Record<string, string> {
    const origin = typeof reqOrOrigin === 'string' ? reqOrOrigin : reqOrOrigin?.headers?.origin
    return buildCorsHeaders(origin)
  }

  sendNotModified(req: IncomingMessage, res: ServerResponse, extraHeaders?: Record<string, string>) {
    sendNotModified(req, res, extraHeaders)
  }

  broadcast(type: string, payload: unknown, workspaceId?: string, accountId?: string) {
    this.wsHub.broadcast(type, payload, workspaceId, accountId)
  }

  broadcastWorkspace(workspaceId: string, type: string, payload: unknown) {
    this.wsHub.broadcastWorkspace(workspaceId, type, payload)
  }

  broadcastAccount(accountId: string, type: string, payload: unknown) {
    this.wsHub.broadcastAccount(accountId, type, payload)
  }

  /** 向多个账号推送同一载荷：单次序列化 + 跨节点单条 Pub/Sub 消息，避免 N 倍序列化与消息放大。 */
  broadcastAccounts(accountIds: Iterable<string>, type: string, payload: unknown) {
    this.wsHub.broadcastAccounts(accountIds, type, payload)
  }

  disconnectTenant(accountId: string, workspaceId: string) {
    this.wsHub.disconnectTenant(accountId, workspaceId)
  }

  disconnectRevokedSessions(accountId: string) {
    this.wsHub.disconnectRevokedSessions(accountId)
  }

  listRoutes() {
    return this.router.listRoutes()
  }
}

export const name = 'http'
export const inject = [] as const

export function apply(ctx: Context, config?: HttpListenConfig) {
  new HttpService(ctx, resolveListenConfig(config))
}
