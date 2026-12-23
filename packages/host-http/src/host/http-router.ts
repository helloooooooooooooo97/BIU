import type { IncomingMessage, ServerResponse } from 'node:http'
import { performance } from 'node:perf_hooks'
import type { Context } from 'cordis'
import FindMyWay, { type HTTPMethod, type Instance as FindMyWayInstance } from 'find-my-way'
import { LRUCache } from 'lru-cache'
import { HUB_CHANGE, type Method, type RouteContext, type RouteHandler, type RouteOptions, type RouteScope } from '@biu/types/http'
import { getHttpEnvConfig } from '@biu/host-runtime'
import {
  currentPluginId,
  resolveAgentTokenContext,
  runWithAccount,
  runWithAgent,
  runWithAgentCallChain,
  runWithAgentTokenContext,
  runWithPromptLocale,
  runWithRequestWorkspace,
} from '@biu/host-runtime/data-paths'
import { getRuntimeCapabilities, getRuntimePolicy } from '@biu/host-runtime/runtime'
import { getAccountPort, getBlobPort, getDatabasePort, getObservabilityPort } from '@biu/host-runtime/ports'
import { isShareApiPath, isSharePublicPath } from './share-gate.ts'
import { isAssetTicketEligiblePath, verifyAssetTicket } from './asset-ticket.ts'
import { resolveCorsOrigin } from './ws-ticket.ts'
import {
  DYNAMIC_COMPRESS_MIN_BYTES,
  decompressHttpBody,
  encodeHttpPayloadAsync,
  matchesIfNoneMatch,
  mergeVaryHeader,
  shouldCompressLoopbackHttp,
} from './compress.ts'
import { proxyShareUi, serveStatic } from './http-static.ts'
import {
  CLIENT_ROUTE_HEADER,
  HostMetricsRegistry,
  REQUEST_ID_HEADER,
  RESPONSE_TRACE_ID_HEADER,
  isLoopbackHttpRequest,
  normalizeRoutePath,
  resolveParentTraceId,
  resolveRequestId,
  runWithRequestContext,
  sanitizeClientRoute,
} from './observability.ts'
import { DEFAULT_LOCALE, parseOptionalRequestLocale } from './locale.ts'

export interface Route {
  method: Method
  pattern: string
  keys: string[]
  regexp: RegExp
  handler: RouteHandler
  pluginId?: string
  scope?: RouteScope
}

function escapeRegexSegment(segment: string): string {
  return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compile(pattern: string) {
  const keys: string[] = []
  let regexSource = '^'
  let lastIndex = 0
  const paramRe = /:([A-Za-z0-9_]+)/g
  let match: RegExpExecArray | null
  while ((match = paramRe.exec(pattern)) !== null) {
    if (match.index > lastIndex) {
      regexSource += escapeRegexSegment(pattern.slice(lastIndex, match.index))
    }
    keys.push(match[1]!)
    regexSource += '([^/]+)'
    lastIndex = match.index + match[0].length
  }
  if (lastIndex < pattern.length) {
    regexSource += escapeRegexSegment(pattern.slice(lastIndex))
  }
  regexSource += '$'
  return { keys, regexp: new RegExp(regexSource) }
}

const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024
const UPLOAD_MAX_BODY_BYTES = 50 * 1024 * 1024
const PLUGIN_ACCESS_CACHE_TTL_MS = 10_000
const PLUGIN_ACCESS_CACHE_MAX_ENTRIES = 8_192

export class PayloadTooLargeError extends Error {
  readonly status = 413
  constructor(public readonly maxBytes: number) {
    super(`payload exceeds limit of ${maxBytes} bytes`)
    this.name = 'PayloadTooLargeError'
  }
}

export class BadRequestError extends Error {
  readonly status = 400
  constructor(message: string) {
    super(message)
    this.name = 'BadRequestError'
  }
}

export class RequestAbortedError extends Error {
  readonly status = 499
  constructor(message = 'request aborted') {
    super(message)
    this.name = 'RequestAbortedError'
  }
}

export function maxBodyBytesForPath(pathname: string): number {
  const configured = getHttpEnvConfig().httpMaxBodyBytes
  if (configured !== null) return configured
  if (/\/(artifacts|assets|files|uploads?(?:-[a-z0-9]+)?|import)(\/|$)/.test(pathname)) return UPLOAD_MAX_BODY_BYTES
  return DEFAULT_MAX_BODY_BYTES
}

export function readBody(req: IncomingMessage, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<Buffer> {
  if (maxBytes > 0) {
    const rawLength = req.headers?.['content-length']
    const declared = Number(Array.isArray(rawLength) ? rawLength[0] : rawLength)
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume?.()
      return Promise.reject(new PayloadTooLargeError(maxBytes))
    }
  }
  if (req.aborted || req.destroyed) {
    return Promise.reject(new RequestAbortedError())
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    let ended = false

    const cleanup = () => {
      req.off?.('data', onData)
      req.off?.('end', onEnd)
      req.off?.('error', onError)
      req.off?.('aborted', onAborted)
      req.off?.('close', onClose)
    }

    const fail = (err: Error) => {
      if (settled) return
      settled = true
      chunks.length = 0
      cleanup()
      reject(err)
    }

    const onData = (chunk: Buffer | string) => {
      if (settled) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (maxBytes > 0 && total > maxBytes) {
        req.resume?.()
        fail(new PayloadTooLargeError(maxBytes))
        return
      }
      chunks.push(buf)
    }

    const onEnd = () => {
      if (settled) return
      ended = true
      settled = true
      cleanup()
      const raw = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total)
      chunks.length = 0
      const ce = req.headers?.['content-encoding']
      if (!ce) {
        resolve(raw)
        return
      }
      decompressHttpBody(raw, ce, maxBytes).then(resolve, (err: NodeJS.ErrnoException) => {
        if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
          reject(new PayloadTooLargeError(maxBytes))
          return
        }
        reject(new BadRequestError(`invalid content-encoding payload: ${err?.message || String(err)}`))
      })
    }

    const onError = (err: Error) => {
      fail(err)
    }

    const onAborted = () => {
      fail(new RequestAbortedError('request aborted'))
    }

    const onClose = () => {
      if (!ended) {
        fail(new RequestAbortedError('request closed before end'))
      }
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
    req.on('close', onClose)
  })
}

function parseJson(raw: Buffer): unknown {
  if (!raw.length) return null
  try {
    return JSON.parse(raw.toString('utf8'))
  } catch {
    throw new BadRequestError('invalid json')
  }
}

function safeDecodeURIComponent(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return ''
  }
}

export function extractRequestTokens(req: IncomingMessage) {
  const authHeader = String(req.headers.authorization ?? '')
  const bearerToken = /^Bearer\s+(\S+)$/i.exec(authHeader)?.[1] ?? ''
  const parts = String(req.headers.cookie ?? '')
    .split(';')
    .map((part) => part.trim())
  const encoded = parts.find((part) => part.startsWith('biu_account='))
  const legacyEncoded = parts.find((part) => part.startsWith('biu_legacy_account='))
  const accountToken = encoded ? safeDecodeURIComponent(encoded.slice('biu_account='.length)) : ''
  const legacyToken = legacyEncoded ? safeDecodeURIComponent(legacyEncoded.slice('biu_legacy_account='.length)) : ''
  const cookieToken = accountToken || legacyToken
  const token = bearerToken || cookieToken
  return { bearerToken, accountToken, legacyToken, cookieToken, token }
}

function isEmbedFramablePath(pathname: string): boolean {
  return pathname === '/embed' || pathname.startsWith('/embed/')
}

export function buildSecurityHeaders(pathname = '/'): Record<string, string> {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    ...(isEmbedFramablePath(pathname) ? {} : { 'X-Frame-Options': 'SAMEORIGIN' }),
  }
}

export function isSecureCookieRequest(req: IncomingMessage): boolean {
  const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '')
    .split(',')[0]
    ?.trim()
    .toLowerCase()
  if (forwardedProto === 'https') return true
  if ((req.socket as { encrypted?: boolean } | undefined)?.encrypted === true) return true
  return getRuntimeCapabilities().isCloudMode
}

export function shouldSanitizeHttpError(): boolean {
  return process.env.NODE_ENV === 'production' || getRuntimeCapabilities().isCloudMode
}

export function buildCorsHeaders(origin: string | undefined): Record<string, string> {
  const cors = resolveCorsOrigin(origin)
  return {
    ...(cors.allowOrigin ? { 'Access-Control-Allow-Origin': cors.allowOrigin } : {}),
    ...(cors.varyOrigin ? { Vary: 'Origin' } : {}),
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers':
      'Content-Type, Content-Encoding, Authorization, X-Biu-Workspace-Id, X-Biu-Resource-Path, X-Biu-Client-Id, X-Biu-Locale, X-Request-Id, X-Parent-Trace-Id, X-Client-Route, Traceparent, X-Share-Password, X-Lan-Member, If-Match, If-None-Match, Range, mcp-session-id, mcp-protocol-version, Last-Event-ID',
    'Access-Control-Expose-Headers':
      'ETag, Content-Disposition, Last-Modified, Accept-Ranges, Content-Range, X-Request-Id, X-Trace-Id, mcp-session-id, mcp-protocol-version',
    'Access-Control-Max-Age': '86400',
  }
}

export function sendNotModified(
  req: IncomingMessage,
  res: ServerResponse,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return
  const corsHeaders = buildCorsHeaders(req.headers.origin)
  const headers: Record<string, string> = { ...corsHeaders }
  let extraVary: string | undefined
  for (const [key, value] of Object.entries(extraHeaders)) {
    if (key.toLowerCase() === 'vary') {
      extraVary = mergeVaryHeader(extraVary, value)
      continue
    }
    headers[key] = value
  }
  const mergedVary = mergeVaryHeader(res.getHeader('vary'), corsHeaders.Vary, extraVary)
  if (mergedVary) {
    headers.Vary = mergedVary
  } else {
    delete headers.Vary
  }
  res.writeHead(304, headers)
  res.end()
}

function isPublicApiRoute(match: Route, method: Method, pathname: string) {
  return (
    match.scope === 'public' ||
    pathname === '/api/runtime' ||
    pathname.startsWith('/api/account/') ||
    pathname.startsWith('/api/share/') ||
    pathname.startsWith('/api/webhooks/') ||
    pathname === '/api/mcp' ||
    pathname.startsWith('/api/mcp/') ||
    (method === 'GET' && pathname.startsWith('/api/plugin-store/files/'))
  )
}

function isAccountControlRoute(pathname: string) {
  return (
    pathname === '/api/runtime' ||
    pathname === '/api/account/me' ||
    pathname === '/api/account/active' ||
    pathname === '/api/account/workspaces' ||
    pathname === '/api/account/logout' ||
    pathname === '/api/account/cloud' ||
    pathname === '/api/account/cloud/endpoint' ||
    pathname.startsWith('/api/account/invites/')
  )
}

function isOpsRoute(pathname: string) {
  return pathname === '/api/ops' || pathname.startsWith('/api/ops/')
}

const PLAN_READ_ONLY_DB_ACTIONS = new Set([
  'progress',
  'inspect',
  'read',
  'list',
  'stat',
  'search',
  'diff',
  'get',
  'query',
  'status',
  'retrieve',
  'preview',
])

const PLAN_READ_ONLY_TOOLS = new Set([
  'db_list',
  'db_read',
  'db_stat',
  'skill_list',
  'skill_read',
  'fs_list',
  'fs_read',
  'clock_now',
  'web_search',
  'web_fetch',
  'job_list',
  'subagent_list',
  'subagent_status',
  'workbench_get',
])

function isPlanReadOnlyTool(toolName: string, args: unknown): boolean {
  const name = toolName.trim()
  if (!name) return false
  if (PLAN_READ_ONLY_TOOLS.has(name)) return true
  if (name === 'db_content') {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return true
    const rec = args as Record<string, unknown>
    return rec.value === undefined && rec.doc === undefined && rec.patch === undefined
  }
  if (name === 'db_action') {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return false
    const action = String((args as Record<string, unknown>).action ?? '').trim().toLowerCase()
    return PLAN_READ_ONLY_DB_ACTIONS.has(action)
  }
  return false
}

function needsBodyForPlanCheck(method: Method, pathname: string): boolean {
  if (method !== 'POST') return false
  return (
    pathname === '/api/db/action' ||
    pathname === '/api/db/tool' ||
    pathname === '/api/mcp' ||
    pathname.startsWith('/api/mcp/')
  )
}

function isPlanTokenBlockedHttpRequest(method: string, pathname: string, body?: unknown): boolean {
  const upperMethod = String(method ?? 'GET').toUpperCase()
  if (upperMethod === 'GET' || upperMethod === 'HEAD' || upperMethod === 'OPTIONS') return false
  if (!pathname.startsWith('/api/')) return false
  if (upperMethod === 'POST' && (pathname === '/api/db/grouped-list' || pathname === '/api/db/view-bootstrap')) {
    return false
  }
  if (upperMethod === 'POST' && pathname === '/api/db/action') {
    const action =
      body && typeof body === 'object' && !Array.isArray(body)
        ? String((body as Record<string, unknown>).action ?? '').trim().toLowerCase()
        : ''
    return !PLAN_READ_ONLY_DB_ACTIONS.has(action)
  }
  if (upperMethod === 'POST' && pathname === '/api/db/tool') {
    const rec = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null
    const name = typeof rec?.name === 'string' ? rec.name : ''
    return !isPlanReadOnlyTool(name, rec?.args)
  }
  if (upperMethod === 'POST' && (pathname === '/api/mcp' || pathname.startsWith('/api/mcp/'))) {
    const rec = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null
    const rpcMethod = typeof rec?.method === 'string' ? rec.method.trim() : ''
    if (rpcMethod !== 'tools/call') return false
    const params =
      rec?.params && typeof rec.params === 'object' && !Array.isArray(rec.params)
        ? (rec.params as Record<string, unknown>)
        : null
    const name = typeof params?.name === 'string' ? params.name : ''
    return !isPlanReadOnlyTool(name, params?.arguments)
  }
  if (
    pathname === '/api/agents' ||
    pathname.startsWith('/api/agents/') ||
    pathname === '/api/db/create' ||
    pathname === '/api/db/update' ||
    pathname === '/api/db/batch-update' ||
    pathname === '/api/db/delete' ||
    pathname === '/api/db/restore' ||
    pathname === '/api/db/duplicate' ||
    pathname === '/api/db/content' ||
    pathname.startsWith('/api/db/content/') ||
    pathname.startsWith('/api/db/file') ||
    pathname.startsWith('/api/db/pages/') ||
    pathname.startsWith('/api/db/banner-gallery') ||
    pathname === '/api/page/sandbox/patch' ||
    pathname.startsWith('/api/chat/') ||
    pathname === '/api/profile'
  ) {
    return true
  }
  if (upperMethod === 'PUT' || upperMethod === 'PATCH' || upperMethod === 'DELETE') {
    return true
  }
  return false
}

function isPresignRedirectAssetPattern(pattern: string): boolean {
  return (
    pattern === '/api/db/file/:name' ||
    pattern === '/api/page/file/:name' ||
    pattern === '/api/doc/file/:name'
  )
}

interface AssetAuthzDatabaseLike {
  requireAsset?: (name: string, action: 'resource:read' | 'resource:update') => unknown
  requireAssetForPath?: (name: string, path: string, action: 'resource:read' | 'resource:update') => unknown
}

function isSafePresignAssetName(name: string): boolean {
  if (!name || name === '.' || name === '..') return false
  if (name.includes('..') || name.includes('/') || name.includes('\\') || name.includes('\0')) return false
  return true
}

async function tryPresignAssetRedirect(
  ctx: Context,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  corsHeaders: Record<string, string>,
  name: string,
  accountId: string,
  workspaceId: string,
): Promise<boolean> {
  if (!isSafePresignAssetName(name)) return false
  const blob = getBlobPort(ctx)
  if (!blob || typeof blob.resolveDownloadUrl !== 'function') return false
  const db = getDatabasePort(ctx) as AssetAuthzDatabaseLike | undefined
  if (db) {
    const resourcePath = url.searchParams.get('path') || String(req.headers['x-biu-resource-path'] ?? '')
    try {
      if (resourcePath && typeof db.requireAssetForPath === 'function') {
        await db.requireAssetForPath(name, resourcePath, 'resource:read')
      } else if (typeof db.requireAsset === 'function') {
        await db.requireAsset(name, 'resource:read')
      }
    } catch {
      return false
    }
  }
  try {
    const ticket =
      accountId && workspaceId && typeof blob.signAssetTicket === 'function'
        ? blob.signAssetTicket({ accountId, workspaceId })
        : undefined
    const resolved = await blob.resolveDownloadUrl(name, ticket)
    if (typeof resolved !== 'string' || !/^https?:\/\//i.test(resolved) || /[\r\n]/.test(resolved)) {
      return false
    }
    if (res.writableEnded || res.destroyed) return true
    res.writeHead(302, {
      ...corsHeaders,
      Location: resolved,
      'Cache-Control': 'private, no-store',
    })
    res.end()
    return true
  } catch (err) {
    ctx.logger?.('http')?.warn(`s3 presign redirect fallback (${name}): ${String(err)}`)
    return false
  }
}

const NOOP_FMW_HANDLER = () => {}

export class HttpRouter {
  private routes: Route[] = []
  private radix: FindMyWayInstance<FindMyWay.HTTPVersion.V1> | null = null
  private fallbackRoutes: Route[] = []
  private radixDirty = true
  private pluginAccessCache = new LRUCache<string, { allowed: boolean; expiresAt: number }>({
    max: PLUGIN_ACCESS_CACHE_MAX_ENTRIES,
  })
  private pluginAccessCacheHits = 0
  private pluginAccessCacheMisses = 0
  private lastPluginAccessStore: object | null = null
  private activeSseConnections = 0

  constructor(private metrics?: HostMetricsRegistry) {}

  getActiveSseCount(): number {
    return this.activeSseConnections
  }

  setMetrics(metrics: HostMetricsRegistry | undefined) {
    this.metrics = metrics
  }

  markRoutesDirty() {
    this.radixDirty = true
  }

  private ensureRadix(): FindMyWayInstance<FindMyWay.HTTPVersion.V1> {
    if (!this.radixDirty && this.radix) return this.radix
    const router = FindMyWay({
      caseSensitive: true,
      ignoreTrailingSlash: false,
      maxParamLength: 4096,
    })
    const fallback: Route[] = []
    // 静态段优先于 :param，同优先级下较长 pattern 优先；同一 (method, pattern) 保留最先注册的路由
    const sorted = [...this.routes].sort(
      (a, b) => a.keys.length - b.keys.length || b.pattern.length - a.pattern.length,
    )
    const seen = new Set<string>()
    for (const route of sorted) {
      const dedupKey = `${route.method} ${route.pattern}`
      if (seen.has(dedupKey)) continue
      seen.add(dedupKey)
      try {
        router.on(route.method as HTTPMethod, route.pattern, NOOP_FMW_HANDLER, route)
      } catch {
        fallback.push(route)
      }
    }
    this.radix = router
    this.fallbackRoutes = fallback
    this.radixDirty = false
    return router
  }

  getPluginAccessCacheStats(): { size: number; maxSize: number; hits: number; misses: number } {
    return {
      size: this.pluginAccessCache.size,
      maxSize: PLUGIN_ACCESS_CACHE_MAX_ENTRIES,
      hits: this.pluginAccessCacheHits,
      misses: this.pluginAccessCacheMisses,
    }
  }

  invalidatePluginAccessCache(predicate?: (meta: { accountId?: string; workspaceId?: string }) => boolean) {
    if (!predicate) {
      this.pluginAccessCache.clear()
      return
    }
    for (const key of [...this.pluginAccessCache.keys()]) {
      const firstSep = key.indexOf('\0')
      const lastSep = key.lastIndexOf('\0')
      if (firstSep < 0 || lastSep <= firstSep) {
        this.pluginAccessCache.delete(key)
        continue
      }
      const accountId = key.slice(0, firstSep)
      const workspaceId = key.slice(firstSep + 1, lastSep)
      if (predicate({ accountId, workspaceId })) {
        this.pluginAccessCache.delete(key)
      }
    }
  }

  private async checkPluginAccessAsync(
    accountStore:
      | {
          canAccessPluginAsync?: (accountId: string, workspaceId: string, pluginId: string) => Promise<boolean>
        }
      | undefined,
    accountId: string,
    workspaceId: string,
    pluginId: string,
  ): Promise<boolean> {
    if (!accountStore?.canAccessPluginAsync) return false
    if (this.lastPluginAccessStore !== accountStore) {
      this.pluginAccessCache.clear()
      this.lastPluginAccessStore = accountStore
    }
    const key = `${accountId}\0${workspaceId}\0${pluginId}`
    const now = Date.now()
    const cached = this.pluginAccessCache.get(key)
    if (cached && cached.expiresAt > now) {
      this.pluginAccessCacheHits += 1
      return cached.allowed
    }
    this.pluginAccessCacheMisses += 1
    const allowed = Boolean(await accountStore.canAccessPluginAsync(accountId, workspaceId, pluginId))
    this.pluginAccessCache.set(key, { allowed, expiresAt: now + PLUGIN_ACCESS_CACHE_TTL_MS })
    return allowed
  }

  addRoute(ctx: Context, method: Method, pattern: string, handler: RouteHandler, options?: RouteOptions) {
    const pluginId = currentPluginId()
    const scope = options?.scope
    return ctx.effect(() => {
      const { keys, regexp } = compile(pattern)
      const item: Route = {
        method,
        pattern,
        keys,
        regexp,
        handler,
        ...(pluginId ? { pluginId } : {}),
        ...(scope ? { scope } : {}),
      }
      this.routes.push(item)
      this.radixDirty = true
      ctx.emit(HUB_CHANGE)
      return () => {
        const i = this.routes.indexOf(item)
        if (i >= 0) this.routes.splice(i, 1)
        this.radixDirty = true
        ctx.emit(HUB_CHANGE)
      }
    }, `http.route ${method} ${pattern}`)
  }

  listRoutes() {
    return this.routes.map(({ method, pattern }) => ({ method, pattern }))
  }

  matchWithParams(
    method: Method,
    pathname: string,
    shareOnly: boolean,
  ): { route: Route; params: Record<string, string> } | undefined {
    if (shareOnly && !isShareApiPath(pathname)) return undefined
    const radix = this.ensureRadix()
    const found = radix.find(method as HTTPMethod, pathname)
    if (found && found.store) {
      const route = found.store as Route
      const params: Record<string, string> = {}
      if (route.keys.length > 0 && found.params) {
        for (const key of route.keys) {
          const val = found.params[key]
          params[key] = typeof val === 'string' ? val : ''
        }
      }
      return { route, params }
    }
    if (this.fallbackRoutes.length > 0) {
      for (const route of this.fallbackRoutes) {
        if (route.method !== method) continue
        const result = pathname.match(route.regexp)
        if (!result) continue
        const params: Record<string, string> = {}
        route.keys.forEach((key, i) => {
          params[key] = safeDecodeURIComponent(result[i + 1] ?? '')
        })
        return { route, params }
      }
    }
    return undefined
  }

  match(method: Method, pathname: string, shareOnly: boolean): Route | undefined {
    return this.matchWithParams(method, pathname, shareOnly)?.route
  }

  async dispatch(ctx: Context, req: IncomingMessage, res: ServerResponse, shareOnly: boolean, publicDir: string) {
    const requestId = resolveRequestId(req.headers?.[REQUEST_ID_HEADER])
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://localhost')
    } catch {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(400, {
          'content-type': 'application/json; charset=utf-8',
          [REQUEST_ID_HEADER]: requestId,
          [RESPONSE_TRACE_ID_HEADER]: requestId,
          ...buildSecurityHeaders('/'),
          ...buildCorsHeaders(req.headers.origin),
        })
        res.end(JSON.stringify({ error: 'bad request' }))
      }
      return
    }
    const method = (req.method ?? 'GET').toUpperCase() as Method
    const corsHeaders = buildCorsHeaders(req.headers.origin)
    const startedAt = Date.now()
    const startedPerf = performance.now()
    if (!res.headersSent) {
      res.setHeader?.(REQUEST_ID_HEADER, requestId)
      res.setHeader?.(RESPONSE_TRACE_ID_HEADER, requestId)
      for (const [headerName, headerValue] of Object.entries(corsHeaders)) {
        res.setHeader?.(headerName, headerValue)
      }
      for (const [headerName, headerValue] of Object.entries(buildSecurityHeaders(url.pathname))) {
        res.setHeader?.(headerName, headerValue)
      }
    }

    let metricRoute = normalizeRoutePath(url.pathname)
    const metrics = this.metrics
    const recordStandaloneMetrics = Boolean(metrics && !metrics.isDelegated())
    let metricsRecorded = false
    const finalizeMetrics = () => {
      if (metricsRecorded) return
      metricsRecorded = true
      if (!recordStandaloneMetrics || !metrics) return
      metrics.onRequestEnd()
      metrics.recordHttpRequest({
        method,
        route: metricRoute,
        statusCode: res.statusCode || 500,
        durationMs: performance.now() - startedPerf,
      })
    }
    if (recordStandaloneMetrics && metrics) {
      metrics.onRequestStart()
      res.once?.('finish', finalizeMetrics)
      res.once?.('close', finalizeMetrics)
    }

    const explicitLocale = parseOptionalRequestLocale(req)
    const locale = explicitLocale ?? DEFAULT_LOCALE
    return await runWithRequestContext({ requestId, method, path: url.pathname, startedAt, locale }, () =>
      runWithPromptLocale(explicitLocale, async () => {
      try {
        // CORS 预检：跨内网机器的浏览器请求，先给 OPTIONS 放行
        if ((req.method ?? '').toUpperCase() === 'OPTIONS') {
          if (shareOnly && !isSharePublicPath(url.pathname)) {
            res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', ...corsHeaders })
            res.end(JSON.stringify({ error: 'share-only listener' }))
            return
          }
          res.writeHead(204, corsHeaders)
          res.end()
          return
        }
        if (shareOnly && !isSharePublicPath(url.pathname)) {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', ...corsHeaders })
          res.end(JSON.stringify({ error: 'share-only listener — workstation stays on localhost' }))
          return
        }

        const matched = this.matchWithParams(method, url.pathname, shareOnly)
        if (matched) {
          metricRoute = matched.route.pattern
          await this.dispatchMatchedRoute(
            ctx,
            req,
            res,
            url,
            method,
            matched.route,
            matched.params,
            corsHeaders,
            requestId,
          )
          return
        }

        if (method === 'GET') {
          if (shareOnly && isShareApiPath(url.pathname)) {
            res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', ...corsHeaders })
            res.end(JSON.stringify({ error: 'not found' }))
            return
          }
          // 未匹配的 /api/* 绝不能走 proxyShareUi（dev 模式下会反打回 Vite，再被 Vite 代理回 host 形成死循环直到连接池耗尽）
          if (url.pathname.startsWith('/api/')) {
            res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', ...corsHeaders })
            res.end(JSON.stringify({ error: 'not found — 对应插件可能已卸载' }))
            return
          }
          const proxied = await proxyShareUi(url.pathname, res)
          if (proxied) return
          await serveStatic(publicDir, req, url.pathname, res, shareOnly)
          return
        }

        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', ...corsHeaders })
        res.end(JSON.stringify({ error: 'not found' }))
      } catch (error) {
        finalizeMetrics()
        throw error
      } finally {
        if (res.writableEnded || res.destroyed) {
          finalizeMetrics()
        }
      }
      }),
    )
  }

  private async dispatchMatchedRoute(
    ctx: Context,
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    method: Method,
    match: Route,
    params: Record<string, string>,
    corsHeaders: Record<string, string>,
    requestId: string,
  ) {
    const obs = getObservabilityPort(ctx)
    let sseTracked = false
    let sseHeadersAt = 0
    let sseHeadersPerf = 0
    const trackSseIfNeeded = (headersArg?: unknown) => {
      if (sseTracked) return
      let contentType = ''
      if (headersArg && typeof headersArg === 'object' && !Array.isArray(headersArg)) {
        for (const [k, v] of Object.entries(headersArg as Record<string, unknown>)) {
          if (k.toLowerCase() === 'content-type') {
            contentType = Array.isArray(v) ? String(v[0] ?? '') : String(v ?? '')
            break
          }
        }
      }
      if (!contentType && typeof res.getHeader === 'function') {
        const existing = res.getHeader('content-type')
        contentType = Array.isArray(existing) ? String(existing[0] ?? '') : String(existing ?? '')
      }
      if (!contentType.toLowerCase().includes('text/event-stream')) return
      sseTracked = true
      sseHeadersAt = Date.now()
      sseHeadersPerf = obs ? performance.now() : 0
      obs?.markTraceStreaming?.()
      this.activeSseConnections += 1
      let decremented = false
      const decrement = () => {
        if (decremented) return
        decremented = true
        if (this.activeSseConnections > 0) this.activeSseConnections -= 1
      }
      if (typeof res.once === 'function') {
        res.once('close', decrement)
        res.once('finish', decrement)
      }
      if (res.writableEnded || res.destroyed) decrement()
    }
    if (typeof res.writeHead === 'function') {
      const origWriteHead = res.writeHead.bind(res)
      res.writeHead = ((...args: unknown[]) => {
        const maybeHeaders = typeof args[1] === 'string' ? args[2] : args[1]
        trackSseIfNeeded(maybeHeaders)
        return (origWriteHead as (...a: unknown[]) => ServerResponse)(...args)
      }) as typeof res.writeHead
    }
    const parentTraceId = resolveParentTraceId(req.headers)
    const clientRoute = sanitizeClientRoute(req.headers?.[CLIENT_ROUTE_HEADER])
    const runMatched = async () => {
      const traceId = obs?.currentTrace?.()?.traceId || requestId
      if (traceId && !res.headersSent) {
        res.setHeader(RESPONSE_TRACE_ID_HEADER, traceId)
      }
      let rawBody: Promise<Buffer> | null = null
      const maxBytes = maxBodyBytesForPath(url.pathname)
      const body = () => {
        if (!rawBody) rawBody = readBody(req, maxBytes)
        return rawBody
      }
      let pendingSend: Promise<void> | null = null
      let responseCommitted = false
      let sentStatus = 0
      const context: RouteContext = {
        req,
        res,
        params,
        query: url.searchParams,
        json: async <T = unknown>() => parseJson(await body()) as T,
        bytes: () => body(),
        send: (status, payload) => {
          if (responseCommitted || res.headersSent || res.writableEnded || res.destroyed) return
          responseCommitted = true
          if (status === 304) {
            sentStatus = 304
            sendNotModified(req, res)
            return
          }
          const existingEtag = res.getHeader('etag')
          if (
            method === 'GET' &&
            status === 200 &&
            existingEtag &&
            matchesIfNoneMatch(req.headers['if-none-match'], String(existingEtag))
          ) {
            sentStatus = 304
            sendNotModified(req, res)
            return
          }
          sentStatus = status
          let jsonText: string
          try {
            jsonText = JSON.stringify(payload) ?? 'null'
          } catch (error) {
            jsonText = JSON.stringify({ error: shouldSanitizeHttpError() ? 'Internal Server Error' : String(error) })
          }
          const rawBuf = Buffer.from(jsonText, 'utf8')
          const contentType = 'application/json; charset=utf-8'
          const writeNow = (outBuf: Buffer, encoding: string | null) => {
            if (res.headersSent || res.writableEnded || res.destroyed) return
            const headers: Record<string, string> = {
              'content-type': contentType,
              ...corsHeaders,
              'content-length': String(outBuf.length),
            }
            const mergedVary = mergeVaryHeader(
              res.getHeader('vary'),
              headers.Vary,
              encoding ? 'Accept-Encoding' : undefined,
            )
            if (encoding) {
              headers['content-encoding'] = encoding
            }
            if (mergedVary) {
              headers.Vary = mergedVary
            } else {
              delete headers.Vary
            }
            res.writeHead(status, headers)
            res.end(outBuf)
          }
          const skipLoopbackCompress = isLoopbackHttpRequest(req) && !shouldCompressLoopbackHttp()
          if (skipLoopbackCompress || rawBuf.length < DYNAMIC_COMPRESS_MIN_BYTES || !req.headers['accept-encoding']) {
            writeNow(rawBuf, null)
            return
          }
          const obsWithLibuv = obs as (typeof obs & { getLatestLibuvQueueMs?: () => number }) | undefined
          const libuvQueueMs = obsWithLibuv?.getLatestLibuvQueueMs?.()
          const compressStarted = obs ? performance.now() : 0
          pendingSend = encodeHttpPayloadAsync(rawBuf, contentType, req.headers['accept-encoding'], {
            dynamic: true,
            ...(typeof libuvQueueMs === 'number' ? { libuvQueueMs } : {}),
          })
            .then(({ body: outBuf, encoding, shed }) => {
              if (obs && !shed) obs.recordCompressMs(performance.now() - compressStarted)
              writeNow(outBuf, encoding)
            })
            .catch(() => {
              if (obs) obs.recordCompressMs(performance.now() - compressStarted)
              writeNow(rawBuf, null)
            })
        },
      }

      const started = Date.now()
      const startedPerf = obs ? performance.now() : 0
      let effectiveWorkspace = ''
      let authRecorded = false
      const recordAuthOnce = () => {
        if (obs && !authRecorded) {
          authRecorded = true
          obs.recordAuthMs(performance.now() - startedPerf)
        }
      }
      try {
        const { bearerToken, accountToken, legacyToken, token } = extractRequestTokens(req)
        const agentTokenCtx = bearerToken ? resolveAgentTokenContext(bearerToken) : null
        let accountId = ''
        let ticketWorkspace = ''
        const accountStore = getAccountPort(ctx)?.store
        if (token) {
          try {
            const acc = accountStore?.accountByTokenAsync
              ? await accountStore.accountByTokenAsync(token)
              : null
            accountId = acc?.id ?? ''
          } catch {
            accountId = ''
          }
        }
        const assetTicketEligible = isAssetTicketEligiblePath(method, url.pathname)
        if (assetTicketEligible && (!accountId || !req.headers['x-biu-workspace-id'])) {
          const blob = getBlobPort(ctx)
          const verified: { accountId: string; workspaceId: string; sessionId?: string } | null =
            verifyAssetTicket(url.searchParams) ?? (blob ? blob.verifyAssetTicket(url.searchParams) : null)
          if (verified) {
            const sessionValid =
              typeof accountStore?.isSessionActiveAsync === 'function'
                ? Boolean(
                    verified.sessionId && (await accountStore.isSessionActiveAsync(verified.accountId, verified.sessionId)),
                  )
                : true
            if (sessionValid) {
              if (!accountId) {
                accountId = verified.accountId
                ticketWorkspace = verified.workspaceId
              } else if (verified.accountId === accountId) {
                ticketWorkspace = verified.workspaceId
              }
            }
          }
        }
        if (accountId && legacyToken && !accountToken) {
          const secureFlag = isSecureCookieRequest(req) ? '; Secure' : ''
          res.setHeader('set-cookie', [
            `biu_account=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict${secureFlag}`,
            `biu_legacy_account=; Path=/; SameSite=Strict${secureFlag}; Max-Age=0`,
          ])
        }
        const hasAccountSystem = Boolean(accountStore?.accountByTokenAsync)
        const publicApi = isPublicApiRoute(match, method, url.pathname)
        const hostScopedRoute = match.scope === 'host' || isAccountControlRoute(url.pathname) || isOpsRoute(url.pathname)
        if (hasAccountSystem && url.pathname.startsWith('/api/') && !publicApi && !accountId) {
          recordAuthOnce()
          context.send(401, { error: '需要登录', code: 'UNAUTHORIZED' })
          if (pendingSend) await pendingSend
          return
        }
        const queryWorkspace = assetTicketEligible ? String(url.searchParams.get('workspaceId') ?? '').trim() : ''
        const headerWorkspace = ticketWorkspace || String(req.headers['x-biu-workspace-id'] ?? '').trim() || queryWorkspace
        const requestedWorkspace = await runWithAccount(accountId, async () => {
          if (headerWorkspace) return headerWorkspace
          if (!accountId) return ''
          const ws = accountStore?.activeWorkspaceIdAsync
            ? await accountStore.activeWorkspaceIdAsync()
            : accountStore?.peekActiveWorkspaceId?.()
          return String(ws ?? '').trim()
        })
        if (
          hasAccountSystem &&
          accountId &&
          url.pathname.startsWith('/api/') &&
          !publicApi &&
          !hostScopedRoute &&
          !requestedWorkspace
        ) {
          recordAuthOnce()
          context.send(400, { error: '需要空间', code: 'WORKSPACE_REQUIRED' })
          if (pendingSend) await pendingSend
          return
        }
        if (accountId && token) ctx.emit('account/request', { accountId, token })
        effectiveWorkspace = requestedWorkspace
        if (
          accountId &&
          effectiveWorkspace &&
          accountStore?.isMemberAsync &&
          !(await accountStore.isMemberAsync(accountId, effectiveWorkspace))
        ) {
          if (!hostScopedRoute) {
            recordAuthOnce()
            context.send(403, { error: '不在这个空间', code: 'WORKSPACE_ACCESS_DENIED' })
            if (pendingSend) await pendingSend
            return
          }
          effectiveWorkspace = ''
        }
        if (getRuntimePolicy().authzMode === 'rbac' && match.pluginId && match.scope !== 'public') {
          const allowed = await this.checkPluginAccessAsync(accountStore, accountId, effectiveWorkspace, match.pluginId)
          if (!allowed) {
            recordAuthOnce()
            context.send(404, { error: 'not found', code: 'NOT_FOUND' })
            if (pendingSend) await pendingSend
            return
          }
        }
        if (agentTokenCtx?.templateBaseMode === 'plan') {
          const parsedBody = needsBodyForPlanCheck(method, url.pathname) ? parseJson(await body()) : undefined
          if (isPlanTokenBlockedHttpRequest(method, url.pathname, parsedBody)) {
            recordAuthOnce()
            context.send(403, { error: '只读 plan 模板代理禁止执行写操作', code: 'AGENT_READONLY_PLAN_DENIED' })
            if (pendingSend) await pendingSend
            return
          }
        }
        if (effectiveWorkspace) obs?.setTraceWorkspace(effectiveWorkspace)
        recordAuthOnce()
        await runWithAccount(accountId, () =>
          runWithRequestWorkspace(effectiveWorkspace, async () => {
            if (
              getHttpEnvConfig().s3PresignRedirect &&
              method === 'GET' &&
              params.name &&
              isPresignRedirectAssetPattern(match.pattern)
            ) {
              const redirected = await tryPresignAssetRedirect(
                ctx,
                req,
                res,
                url,
                corsHeaders,
                params.name,
                accountId,
                effectiveWorkspace,
              )
              if (redirected) {
                sentStatus = 302
                return
              }
            }
            if (agentTokenCtx) {
              await runWithAgentTokenContext(agentTokenCtx, () =>
                runWithAgent(agentTokenCtx.callerAgentId, () =>
                  runWithAgentCallChain({ chain: agentTokenCtx.callChain }, () => match.handler(context)),
                ),
              )
            } else {
              await match.handler(context)
            }
          }),
        )
        if (pendingSend) await pendingSend
      } catch (error) {
        recordAuthOnce()
        if (error instanceof RequestAbortedError) {
          sentStatus = 499
        } else if (error instanceof PayloadTooLargeError) {
          if (!responseCommitted && !pendingSend && !res.headersSent) {
            context.send(413, { error: error.message, code: 'PAYLOAD_TOO_LARGE', maxBytes: error.maxBytes })
          }
        } else if (error instanceof BadRequestError) {
          if (!responseCommitted && !pendingSend && !res.headersSent) {
            context.send(400, { error: error.message, code: 'BAD_REQUEST' })
          }
        } else if (
          error instanceof Error &&
          typeof (error as Error & { status?: unknown }).status === 'number' &&
          (error as Error & { status: number }).status >= 400 &&
          (error as Error & { status: number }).status < 500
        ) {
          const status = Math.floor((error as Error & { status: number }).status)
          const rawCode = (error as Error & { code?: unknown }).code
          const code =
            typeof rawCode === 'string' && rawCode.trim()
              ? rawCode.trim()
              : status === 403
                ? 'FORBIDDEN'
                : status === 404
                  ? 'NOT_FOUND'
                  : 'BAD_REQUEST'
          if (!responseCommitted && !pendingSend && !res.headersSent) {
            context.send(status, { error: error.message || String(error), code })
          }
        } else {
          ctx.logger('http').error(error)
          if (!responseCommitted && !pendingSend && !res.headersSent) {
            context.send(500, { error: shouldSanitizeHttpError() ? 'Internal Server Error' : String(error), code: 'INTERNAL_ERROR' })
          }
        }
        if (pendingSend) await pendingSend
      } finally {
        if (obs) {
          const finalStatus = sentStatus || res.statusCode || 200
          const elapsedPerf =
            sseTracked && sseHeadersPerf >= startedPerf
              ? sseHeadersPerf - startedPerf
              : performance.now() - startedPerf
          obs.recordHttpFinish({
            method,
            pattern: match.pattern,
            status: finalStatus,
            totalMs: elapsedPerf,
            ...(effectiveWorkspace ? { workspaceId: effectiveWorkspace } : {}),
          })
        }
      }
      const ms = sseTracked && sseHeadersAt >= started ? sseHeadersAt - started : Date.now() - started
      const finalStatus = sentStatus || res.statusCode || 200
      if (ms >= 50 || finalStatus >= 500) {
        ctx.logger('http').info(`${method} ${url.pathname}${url.search} ${finalStatus} ${ms}ms`)
      } else if (getHttpEnvConfig().logLevel === 'debug') {
        ctx.logger('http').debug(`${method} ${url.pathname}${url.search} ${finalStatus} ${ms}ms`)
      }
    }

    if (obs) {
      await obs.runWithTrace(
        {
          method,
          pattern: match.pattern,
          traceId: requestId,
          ...(parentTraceId ? { parentTraceId } : {}),
          ...(clientRoute ? { clientRoute } : {}),
          kind: 'http',
        },
        runMatched,
      )
    } else {
      await runMatched()
    }
  }
}
