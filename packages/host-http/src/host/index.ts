import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Service, type Context } from 'cordis'
import type { WebSocket } from 'ws'
import { getHttpEnvConfig } from '@biu/host-runtime'
import { hostPort, hostSharePort, resolveDatabaseUrl,
  isVitestRuntime,
} from '@biu/host-runtime/env'
import { HUB_CHANGE, type Method, type RouteHandler, type RouteOptions } from '@biu/types/http'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { getRuntimeCapabilities, getRuntimePolicy, resolveDeploymentTopology, type DeploymentTopology, type HostProfile } from '@biu/host-runtime/runtime'
import {
  getAccountPort,
  getAgentDispatchPort,
  getBlobPort,
  getCloudBridgePort,
  getObservabilityPort,
  getRealtimePort,
  getSqlDriverPort,
  type ObservabilityPort,
  type RealtimeBusPort,
  type SqlDialect,
  type SqlHealthResult,
} from '@biu/host-runtime/ports'
import { signAssetTicket } from './asset-ticket.ts'
import { getWsTicketCacheStats, issueWsTicket } from './ws-ticket.ts'
import {
  BadRequestError,
  HttpRouter,
  PayloadTooLargeError,
  RequestAbortedError,
  buildCorsHeaders,
  buildSecurityHeaders,
  extractRequestTokens,
  isSecureCookieRequest,
  maxBodyBytesForPath,
  readBody,
  sendNotModified,
  shouldSanitizeHttpError,
} from './http-router.ts'
import { HttpWsHub, deliverTenantEvent, type SocketMeta } from './http-ws-hub.ts'
import { isDroppableStreamEvent } from './http-ws-auth.ts'
import { getIndexHtmlCacheStats, paintDocumentTheme } from './http-static.ts'
import {
  IMMUTABLE_PRIVATE_CACHE_CONTROL,
  parseByteRange,
  sendBinaryResponse,
  type BinaryEncoding,
  type BinaryResponseInput,
} from './binary-http.ts'
import {
  DYNAMIC_COMPRESS_MIN_BYTES,
  encodeHttpPayload,
  encodeHttpPayloadAsync,
  getActiveDynamicCompressCount,
  getDynamicCompressStats,
  getStaticCompressCacheStats,
  isCompressibleContentType,
  matchesIfNoneMatch,
  mergeVaryHeader,
  negotiateDynamicCompression,
  negotiateEncoding,
  setLibuvQueueMsProvider,
  shouldCompressLoopbackHttp,
  shouldShedDynamicCompress,
} from './compress.ts'
import {
  DEFAULT_MAX_METRIC_ROUTES,
  HostMetricsRegistry,
  MAX_REQUEST_ID_LENGTH,
  OVERFLOW_ROUTE_KEY,
  REQUEST_ID_HEADER,
  generateRequestId,
  getCurrentRequestId,
  getCurrentRequestLocale,
  getRequestContext,
  isLoopbackAddress,
  isLoopbackHttpRequest,
  isMetricsRequestLoopback,
  normalizeRoutePath,
  resolveLogLevel,
  resolveRequestId,
  runWithRequestContext,
  sanitizeRequestId,
  timingSafeTokenEqual,
  type HostMetricsOptions,
  type HostMetricsSnapshot,
  type LogLevel,
  type RequestContext,
  type RouteMetricsSnapshot,
  type WsStatsSnapshot,
} from './observability.ts'
import {
  DEFAULT_LOCALE,
  LOCALE_HEADER,
  SUPPORTED_LOCALES,
  normalizeLocaleTag,
  parseAcceptLanguage,
  parseOptionalRequestLocale,
  parseRequestLocale,
  type SupportedLocale,
} from './locale.ts'

export const HTTP_KEEP_ALIVE_TIMEOUT_MS = 65_000
export const HTTP_HEADERS_TIMEOUT_MS = 70_000
export const HTTP_REQUEST_TIMEOUT_MS = 120_000
const READYZ_SQL_TIMEOUT_MS = 1_500

async function probeSqlReadiness(
  sqlDriver: { dialect?: SqlDialect; healthCheck: () => Promise<SqlHealthResult> },
  timeoutMs = READYZ_SQL_TIMEOUT_MS,
): Promise<SqlHealthResult> {
  const dialect: SqlDialect = sqlDriver.dialect ?? 'sqlite'
  const started = performance.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeoutPromise = new Promise<SqlHealthResult>((resolve) => {
      timer = setTimeout(() => {
        resolve({
          ok: false,
          dialect,
          latencyMs: Math.round(performance.now() - started),
          error: `sql healthCheck timed out after ${timeoutMs}ms`,
        })
      }, timeoutMs)
      timer.unref?.()
    })
    return await Promise.race([
      Promise.resolve()
        .then(() => sqlDriver.healthCheck())
        .catch((err: unknown): SqlHealthResult => ({
          ok: false,
          dialect,
          latencyMs: Math.round(performance.now() - started),
          error: err instanceof Error ? err.message : String(err),
        })),
      timeoutPromise,
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export interface RealtimeHealthResult {
  driver: string
  ok: boolean
  error?: string
}

export interface DeploymentHealthMatrix {
  profile: HostProfile
  topology: DeploymentTopology
  dialect: SqlDialect
  sql: SqlHealthResult
  realtime: RealtimeHealthResult
  blob: { driver: string }
  agentDispatch: { driver: string }
}

async function probeRealtimeReadiness(
  realtime: RealtimeBusPort | undefined,
  timeoutMs = READYZ_SQL_TIMEOUT_MS,
): Promise<RealtimeHealthResult> {
  if (!realtime) {
    return { driver: 'none', ok: true }
  }
  if (!realtime.isDistributed) {
    return { driver: realtime.driver, ok: true }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeoutPromise = new Promise<RealtimeHealthResult>((resolve) => {
      timer = setTimeout(() => {
        resolve({
          driver: realtime.driver,
          ok: false,
          error: `realtime healthCheck timed out after ${timeoutMs}ms`,
        })
      }, timeoutMs)
      timer.unref?.()
    })
    return await Promise.race([
      Promise.resolve()
        .then(() => realtime.getEphemeral('__healthz__'))
        .then((): RealtimeHealthResult => ({ driver: realtime.driver, ok: true }))
        .catch((err: unknown): RealtimeHealthResult => ({
          driver: realtime.driver,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })),
      timeoutPromise,
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * 配置 Node HTTP 服务器超时：
 * - keepAliveTimeout (默认 65s) 高于常见反代/LB 的 60s 空闲阈值，避免 502；
 * - headersTimeout 严格大于 keepAliveTimeout，防止 Keep-Alive 复用竞态；
 * - requestTimeout (默认 120s) 限制慢速客户端无限占用连接。
 */
export function applyServerTimeouts(server: Server) {
  const httpEnv = getHttpEnvConfig()
  const keepAliveTimeout = httpEnv.keepAliveTimeoutMs
  const headersTimeout = Math.max(keepAliveTimeout + 5_000, httpEnv.headersTimeoutMs)
  const requestTimeout = httpEnv.requestTimeoutMs
  server.keepAliveTimeout = keepAliveTimeout
  server.headersTimeout = headersTimeout
  server.requestTimeout = requestTimeout
}

export {
  BadRequestError,
  DEFAULT_LOCALE,
  DEFAULT_MAX_METRIC_ROUTES,
  DYNAMIC_COMPRESS_MIN_BYTES,
  HostMetricsRegistry,
  IMMUTABLE_PRIVATE_CACHE_CONTROL,
  LOCALE_HEADER,
  MAX_REQUEST_ID_LENGTH,
  OVERFLOW_ROUTE_KEY,
  PayloadTooLargeError,
  REQUEST_ID_HEADER,
  RequestAbortedError,
  SUPPORTED_LOCALES,
  buildCorsHeaders,
  buildSecurityHeaders,
  deliverTenantEvent,
  encodeHttpPayload,
  encodeHttpPayloadAsync,
  generateRequestId,
  getActiveDynamicCompressCount,
  getCurrentRequestId,
  getCurrentRequestLocale,
  getDynamicCompressStats,
  getRequestContext,
  isCompressibleContentType,
  isDroppableStreamEvent,
  isLoopbackAddress,
  isLoopbackHttpRequest,
  isMetricsRequestLoopback,
  isSecureCookieRequest,
  matchesIfNoneMatch,
  maxBodyBytesForPath,
  mergeVaryHeader,
  negotiateDynamicCompression,
  negotiateEncoding,
  normalizeLocaleTag,
  normalizeRoutePath,
  paintDocumentTheme,
  parseAcceptLanguage,
  parseByteRange,
  parseOptionalRequestLocale,
  parseRequestLocale,
  readBody,
  resolveLogLevel,
  resolveRequestId,
  runWithRequestContext,
  sanitizeRequestId,
  sendBinaryResponse,
  sendNotModified,
  setLibuvQueueMsProvider,
  shouldCompressLoopbackHttp,
  shouldSanitizeHttpError,
  shouldShedDynamicCompress,
  timingSafeTokenEqual,
  type BinaryEncoding,
  type BinaryResponseInput,
  type HostMetricsOptions,
  type HostMetricsSnapshot,
  type LogLevel,
  type RequestContext,
  type RouteMetricsSnapshot,
  type SupportedLocale,
  type WsStatsSnapshot,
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
  if (isVitestRuntime()) return 0
  return port
}

function defaultPublicDir() {
  // Prefer explicit BIU_PUBLIC_DIR over built dist/ or public/
  const env = getHttpEnvConfig().publicDir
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
    fallbackPort: config?.fallbackPort ?? getHttpEnvConfig().portFallback,
    sharePort: Number.isFinite(sharePortRaw) ? sharePortRaw : 0,
    shareHost: config?.shareHost ?? process.env.SHARE_HOST ?? '0.0.0.0',
  }
}

export class HttpService extends Service {
  private router: HttpRouter
  private metrics: HostMetricsRegistry
  private wsHub: HttpWsHub
  private server: Server | null = null
  private draining = false
  private ready = false

  /** Flush any buffered assistant/chunk for `agentId` immediately before non-chunk events. */
  flushSessionChunk(agentId: string) {
    this.wsHub.flushSessionChunk(agentId)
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

  /** Live WebSocket connection counts across the default hub and plugin-registered custom paths. */
  getWsStats(): WsStatsSnapshot {
    const hub = this.wsHub as unknown as {
      sockets?: Set<unknown>
      customSockets?: Set<unknown>
      socketsByWorkspace?: Map<string, Set<unknown>>
      socketsByAccount?: Map<string, Set<unknown>>
    }
    const hubConnections = hub.sockets instanceof Set ? hub.sockets.size : 0
    const customConnections = hub.customSockets instanceof Set ? hub.customSockets.size : 0
    return {
      activeConnections: hubConnections + customConnections,
      customConnections,
      workspaces: hub.socketsByWorkspace instanceof Map ? hub.socketsByWorkspace.size : 0,
      accounts: hub.socketsByAccount instanceof Map ? hub.socketsByAccount.size : 0,
    }
  }

  /** Current host observability metrics snapshot (HTTP counts/errors, memory, WS gauges). */
  getMetricsSnapshot(): Promise<HostMetricsSnapshot> {
    return this.metrics.snapshot()
  }

  getMetricsRegistry(): HostMetricsRegistry {
    return this.metrics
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
    const initialObs = getObservabilityPort(ctx)
    this.metrics = new HostMetricsRegistry({
      getWsStats: () => this.getWsStats(),
    })
    if (initialObs) {
      this.metrics.attachObservability(initialObs)
    }
    this.router = new HttpRouter(this.metrics)
    this.wsHub = new HttpWsHub(
      ctx,
      (type, payload, workspaceId, accountId) => this.broadcast(type, payload, workspaceId, accountId),
      (predicate) => this.router.invalidatePluginAccessCache(predicate),
    )
    this.registerBuiltinRoutes()
    this.registerObservabilityHooks(ctx)
    this.startServer(ctx, config)
  }

  private async canAccessMetrics(req: IncomingMessage, query: URLSearchParams): Promise<boolean> {
    const { bearerToken, token } = extractRequestTokens(req)
    const configuredMetricsToken = getHttpEnvConfig().metricsToken
    if (configuredMetricsToken) {
      const candidate = bearerToken || String(query.get('token') ?? '').trim()
      if (timingSafeTokenEqual(candidate, configuredMetricsToken)) return true
    }
    try {
      const store = getAccountPort(this.ctx)?.store
      const scopedAccountId = currentAccountId().trim()
      const resolvedAccount =
        !scopedAccountId && token && store?.accountByTokenAsync
          ? await store.accountByTokenAsync(token)
          : null
      const accountId = scopedAccountId || (resolvedAccount?.id ?? '')
      if (accountId && store?.isSuperAdminAsync) {
        if (await store.isSuperAdminAsync(accountId)) return true
      }
    } catch {
      // Ignore store lookup failures and fall through to deny.
    }
    if (getRuntimePolicy().authzMode !== 'rbac' && isMetricsRequestLoopback(req)) {
      return true
    }
    return false
  }

  private registerObservabilityHooks(ctx: Context) {
    let attachedObs: ObservabilityPort | undefined
    let detachObs: (() => void) | undefined
    const bindObs = (obs: ObservabilityPort | undefined) => {
      if (!obs || obs === attachedObs) return
      detachObs?.()
      attachedObs = obs
      this.metrics.attachObservability(obs)
      const disposers = [
        obs.registerGauge('ws', () => this.wsHub.getWsGaugeStats()),
        obs.registerGauge('sse', () => ({ active: this.router.getActiveSseCount() })),
        obs.registerCacheStat('http.canAccessPluginCache', () => this.router.getPluginAccessCacheStats()),
        obs.registerCacheStat('http.staticCompressCache', () => getStaticCompressCacheStats()),
        obs.registerCacheStat('http.indexHtmlCache', () => getIndexHtmlCacheStats()),
        obs.registerCacheStat('http.wsTickets', () => getWsTicketCacheStats()),
        obs.registerCacheStat('ws.sessionReadCache', () => this.wsHub.getSessionReadCacheStats()),
        obs.registerCacheStat('ws.seqRings', () => this.wsHub.getSeqRingsCacheStats()),
        obs.registerCacheStat('ws.sessionVisibilityCache', () => this.wsHub.getSessionVisibilityCacheStats()),
        obs.registerCacheStat('ws.sessionTenantCache', () => this.wsHub.getSessionTenantCacheStats()),
        obs.registerCacheStat('ws.recentlyValidatedTokens', () => this.wsHub.getRecentAuthCacheStats().tokens),
        obs.registerCacheStat('ws.recentlyValidatedMembers', () => this.wsHub.getRecentAuthCacheStats().members),
      ]
      const obsWithLibuv = obs as ObservabilityPort & { getLatestLibuvQueueMs?: () => number }
      if (typeof obsWithLibuv.getLatestLibuvQueueMs === 'function') {
        setLibuvQueueMsProvider(() => obsWithLibuv.getLatestLibuvQueueMs!())
      }
      detachObs = () => {
        setLibuvQueueMsProvider(null)
        for (const dispose of disposers) dispose()
        this.metrics.attachObservability(undefined)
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

  private async collectDeploymentHealth(opts?: { skipProbes?: boolean }): Promise<{
    matrix: DeploymentHealthMatrix
    hasSqlDriver: boolean
  }> {
    const profile = getRuntimePolicy().profile
    const sqlDriver = getSqlDriverPort(this.ctx)
    const realtime = getRealtimePort(this.ctx)
    const blob = getBlobPort(this.ctx)
    const agentDispatch = getAgentDispatchPort(this.ctx)
    const hasSqlDriver = Boolean(sqlDriver && typeof sqlDriver.healthCheck === 'function')
    const inferredDialect: SqlDialect =
      sqlDriver?.dialect ?? (/^postgres(?:ql)?:\/\//i.test(resolveDatabaseUrl()) ? 'postgres' : 'sqlite')

    const [sql, realtimeCheck] = opts?.skipProbes
      ? [
          { ok: true, dialect: inferredDialect, latencyMs: 0 } satisfies SqlHealthResult,
          { driver: realtime?.driver ?? 'none', ok: true } satisfies RealtimeHealthResult,
        ]
      : await Promise.all([
          hasSqlDriver
            ? probeSqlReadiness(sqlDriver!, READYZ_SQL_TIMEOUT_MS)
            : Promise.resolve<SqlHealthResult>({ ok: true, dialect: inferredDialect, latencyMs: 0 }),
          probeRealtimeReadiness(realtime, READYZ_SQL_TIMEOUT_MS),
        ])

    const topology = resolveDeploymentTopology({
      profile,
      sqlDialect: sql.dialect,
      sqlDistributed: sqlDriver?.isDistributed,
      realtimeDistributed: realtime?.isDistributed,
      blobDriver: blob?.driver,
      agentDispatchDistributed: agentDispatch?.isDistributed,
    })

    return {
      hasSqlDriver,
      matrix: {
        profile,
        topology,
        dialect: sql.dialect,
        sql,
        realtime: realtimeCheck,
        blob: { driver: blob?.driver ?? 'none' },
        agentDispatch: { driver: agentDispatch?.driver ?? 'none' },
      },
    }
  }

  private registerBuiltinRoutes() {
    this.route(
      'GET',
      '/healthz',
      async (route) => {
        const { matrix } = await this.collectDeploymentHealth()
        const ok = Boolean(matrix.sql.ok && matrix.realtime.ok)
        route.res.setHeader('cache-control', 'no-store')
        route.send(ok ? 200 : 503, {
          ok,
          draining: this.draining,
          ...matrix,
        })
      },
      { scope: 'public' },
    )
    this.route(
      'GET',
      '/healthz/metrics',
      async (route) => {
        const deprecationHeaders = {
          Deprecation: 'true',
          Link: '</metrics>; rel="successor-version"',
        }
        route.res.setHeader('Deprecation', deprecationHeaders.Deprecation)
        route.res.setHeader('Link', deprecationHeaders.Link)
        if (!(await this.canAccessMetrics(route.req, route.query))) {
          route.send(403, { error: 'metrics endpoint requires loopback or authentication', code: 'FORBIDDEN' })
          return
        }
        const formatParam = String(route.query.get('format') ?? '')
          .trim()
          .toLowerCase()
        const accept = String(route.req.headers.accept ?? '').toLowerCase()
        const wantPrometheus =
          formatParam === 'prometheus' ||
          formatParam === 'prom' ||
          (formatParam !== 'json' && (accept.includes('text/plain') || accept.includes('application/openmetrics-text')))

        if (wantPrometheus) {
          const text = await this.metrics.formatPrometheus()
          const buf = Buffer.from(text, 'utf8')
          const corsHeaders = buildCorsHeaders(route.req.headers.origin)
          route.res.writeHead(200, {
            'content-type': 'text/plain; version=0.0.4; charset=utf-8',
            'cache-control': 'no-store',
            'content-length': String(buf.length),
            ...deprecationHeaders,
            ...corsHeaders,
          })
          route.res.end(buf)
          return
        }

        route.res.setHeader('cache-control', 'no-store')
        route.send(200, await this.metrics.snapshot())
      },
      { scope: 'public' },
    )
    this.route(
      'GET',
      '/readyz',
      async (route) => {
        const baseReady = this.ready && !this.draining
        route.res.setHeader('cache-control', 'no-store')
        if (!baseReady) {
          const { matrix } = await this.collectDeploymentHealth({ skipProbes: true })
          route.send(503, {
            ok: false,
            ready: false,
            draining: this.draining,
            ...matrix,
          })
          return
        }
        const { matrix, hasSqlDriver } = await this.collectDeploymentHealth()
        const isReady = Boolean(matrix.sql.ok && matrix.realtime.ok) && this.ready && !this.draining
        route.send(isReady ? 200 : 503, {
          ok: isReady,
          ready: isReady,
          draining: this.draining,
          ...matrix,
          ...(hasSqlDriver ? { checks: { sql: matrix.sql } } : {}),
        })
      },
      { scope: 'public' },
    )
    this.route(
      'GET',
      '/api/runtime',
      async (route) => {
        const policy = getRuntimePolicy()
        const isCloudMode = getRuntimeCapabilities().isCloudMode
        let wsId = currentRequestWorkspaceId()
        let location: 'device' | 'cloud' | null = null
        const account = getAccountPort(this.ctx)
        if (!wsId && policy.allowImplicitActiveWorkspace) {
          const store = account?.store
          wsId = String(
            (store?.activeWorkspaceIdAsync
              ? await store.activeWorkspaceIdAsync()
              : store?.peekActiveWorkspaceId?.()) ?? '',
          ).trim()
        }
        if (wsId) {
          location =
            isCloudMode
              ? 'cloud'
              : (getCloudBridgePort(this.ctx)?.workspaceLocation?.(wsId) ??
                account?.workspaceLocation?.(wsId) ??
                'device')
        }
        route.send(200, {
          ...policy,
          workspace: wsId ? { id: wsId, location: location ?? (isCloudMode ? 'cloud' : 'device') } : null,
        })
      },
      { scope: 'host' },
    )
    this.route(
      'GET',
      '/api/asset-ticket',
      async (route) => {
        const accountId = currentAccountId()
        const workspaceId = currentRequestWorkspaceId()
        if (!accountId || !workspaceId) {
          route.send(401, { error: '需要登录并指定空间', code: 'UNAUTHORIZED' })
          return
        }
        const { token } = extractRequestTokens(route.req)
        const accountStore = getAccountPort(this.ctx)?.store
        const sessionId =
          token && typeof accountStore?.sessionIdByTokenAsync === 'function'
            ? ((await accountStore.sessionIdByTokenAsync(token)) ?? '')
            : ''
        if (sessionId) {
          route.send(200, signAssetTicket({ accountId, workspaceId, sessionId }))
          return
        }
        if (typeof accountStore?.isSessionActiveAsync === 'function') {
          route.send(401, { error: '会话无效，无法签发资源票据', code: 'UNAUTHORIZED' })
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
          route.send(401, { error: '需要登录并指定空间', code: 'UNAUTHORIZED' })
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
        this.router.dispatch(this.ctx, req, res, false, this.config.publicDir).catch((error) => {
          ctx.logger('http').error('unhandled http dispatch error', error)
          if (!res.writableEnded && !res.destroyed) {
            if (!res.headersSent) {
              res.writeHead(500, {
                'content-type': 'application/json; charset=utf-8',
                ...buildSecurityHeaders('/'),
                ...buildCorsHeaders(req.headers.origin),
              })
              res.end(JSON.stringify({ error: shouldSanitizeHttpError() ? 'Internal Server Error' : String(error) }))
            } else {
              res.end()
            }
          }
        })
      })
      applyServerTimeouts(server)
      this.server = server
      const detachWs = this.wsHub.attach(server)
      ctx.on('agent/event', (payload) => this.enqueueSessionEvent(payload))
      ctx.on('agent/state', (payload) => this.broadcast('agent/state', payload))
      ctx.on('agent/inbox', (payload) => this.broadcast('inbox', payload))
      ctx.on(HUB_CHANGE, () => {
        this.router.markRoutesDirty()
        this.router.invalidatePluginAccessCache()
      })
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
          this.metrics.dispose()
          detachWs()
          this.server = null
          let finished = false
          const done = () => {
            if (finished) return
            finished = true
            if (hardTimer) clearTimeout(hardTimer)
            resolve()
          }
          const graceMs = getHttpEnvConfig().shutdownGraceMs
          const hardTimer =
            graceMs > 0
              ? setTimeout(() => {
                  server.closeAllConnections?.()
                  done()
                }, graceMs)
              : null
          hardTimer?.unref?.()
          server.close(done)
          server.closeIdleConnections?.()
          if (graceMs === 0) {
            server.closeAllConnections?.()
          }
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

  private registerSocket(socket: WebSocket, meta: SocketMeta, opts?: { protocolV2?: boolean }) {
    this.wsHub.registerSocket(socket, meta, opts)
  }

  setSocketSubscriptions(
    socket: WebSocket,
    input: { agents: ReadonlyArray<string>; stateSummary?: boolean; stateBatchCap?: boolean },
  ): string[] {
    return this.wsHub.setSocketSubscriptions(socket, input)
  }

  getWsSubscriptionStats() {
    return this.wsHub.getSubscriptionStats()
  }

  flushAgentStateSummaries() {
    this.wsHub.flushAgentStateSummaries()
  }

  getWorkspaceSeq(workspaceId = ''): number {
    return this.wsHub.getWorkspaceSeq(workspaceId)
  }

  private sweepSockets(now?: number) {
    return this.wsHub.sweepSockets(now)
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
