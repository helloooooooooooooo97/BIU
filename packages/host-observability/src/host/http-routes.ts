import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Context } from 'cordis'
import type { Method, RouteContext, RouteHandler, RouteOptions } from '@biu/types/http'
import { getObservabilityEnvConfig } from '@biu/host-runtime'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import {
  getAccountPort,
  type ClientRouteTraceSample,
  type DiagnosticsClientErrorItem,
  type DiagnosticsSnapshot,
  type SqlExplainResult,
} from '@biu/host-runtime/ports'
import { getRuntimeCapabilities, getRuntimePolicy } from '@biu/host-runtime/runtime'
import { ProfilerBusyError } from './profiler.ts'
import { SqlExplainNotFoundError, SqlExplainValidationError } from './sql-explain.ts'
import { resolveSlowSqlThresholdMs } from './sql-profiler.ts'
import { resolveNPlusOneThreshold, resolveSlowReqMs, type SlowTraceRecord } from './trace-store.ts'
import { resolveStallThresholdMs } from './runtime-collector.ts'

export interface HttpRouteRegistrar {
  route(method: Method, pattern: string, handler: RouteHandler, options?: RouteOptions): unknown
}

export interface ObservabilityRouteTarget {
  getDiagnostics(window?: '5m' | '15m' | '60m'): DiagnosticsSnapshot
  renderPrometheusMetrics(): Promise<string>
  getTrace(traceId: string): SlowTraceRecord | undefined
  getRouteTrace?(navId: string): ClientRouteTraceSample | undefined
  getRelatedTraces?(traceId: string, trace?: SlowTraceRecord): SlowTraceRecord[]
  captureCpuProfile(durationSec?: number): Promise<Record<string, unknown>>
  isCpuProfiling(): boolean
  recordRumSamples?(samples: ReadonlyArray<{ name: string; value: number; route?: string; rating?: 'good' | 'needs-improvement' | 'poor'; ts?: number }>): number
  recordRumTelemetry?(telemetry: {
    longTasks?: unknown
    marks?: unknown
    slowFetches?: unknown
    routeTraces?: unknown
    route?: string
  }): number
  recordClientErrors?(
    errors: ReadonlyArray<Omit<DiagnosticsClientErrorItem, 'ts' | 'level'> & { ts?: number; level?: 'warn' | 'error' }>,
  ): number
  explainSql?(sql: string, workspaceId?: string): SqlExplainResult | Promise<SqlExplainResult>
  reset(): void
}

function extractBearerToken(route: RouteContext): string {
  const header = String(route.req.headers.authorization ?? '')
  return /^Bearer\s+(\S+)$/i.exec(header)?.[1] ?? ''
}

function safeDecodeCookieValue(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return ''
  }
}

function extractCookieToken(route: RouteContext): string {
  const parts = String(route.req.headers.cookie ?? '')
    .split(';')
    .map((part) => part.trim())
  const primary = parts.find((part) => part.startsWith('biu_account='))
  if (primary) return safeDecodeCookieValue(primary.slice('biu_account='.length))
  const legacy = parts.find((part) => part.startsWith('biu_legacy_account='))
  return legacy ? safeDecodeCookieValue(legacy.slice('biu_legacy_account='.length)) : ''
}

export function constantTimeEquals(a: string, b: string): boolean {
  if (!a || !b) return false
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false
  const n = address.trim().toLowerCase()
  return (
    n === '127.0.0.1' ||
    n === '::1' ||
    n === '::ffff:127.0.0.1' ||
    n.startsWith('127.') ||
    n.startsWith('::ffff:127.')
  )
}

export function isMetricsRequestLoopback(
  req: Pick<IncomingMessage, 'headers'> & { socket?: { remoteAddress?: string } },
): boolean {
  const xff = req.headers?.['x-forwarded-for']
  const firstForwarded = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim()
  if (firstForwarded && !isLoopbackAddress(firstForwarded)) return false
  const remote = req.socket?.remoteAddress
  if (!req.socket || remote === undefined) return false
  return isLoopbackAddress(remote)
}

export function authorizeMetricsTokenOrLoopback(
  req: Pick<IncomingMessage, 'headers'> & { socket?: { remoteAddress?: string } },
  queryToken = '',
): { allowed: boolean; configuredToken: string } {
  const configuredToken = getObservabilityEnvConfig().metricsToken
  const authHeader = String(req.headers?.authorization ?? '')
  const bearer = /^Bearer\s+(\S+)$/i.exec(authHeader)?.[1] ?? ''

  if (configuredToken) {
    const candidate = bearer || queryToken.trim()
    if (candidate && constantTimeEquals(candidate, configuredToken)) {
      return { allowed: true, configuredToken }
    }
  }

  if (getRuntimePolicy().authzMode !== 'rbac' && isMetricsRequestLoopback(req)) {
    return { allowed: true, configuredToken }
  }

  return { allowed: false, configuredToken }
}

async function resolveAccountIdAsync(ctx: Context, route: RouteContext): Promise<string> {
  const scoped = currentAccountId().trim()
  if (scoped) return scoped
  const token = extractBearerToken(route) || extractCookieToken(route)
  if (!token) return ''
  try {
    const store = getAccountPort(ctx)?.store
    if (!store?.accountByTokenAsync) return ''
    return (await store.accountByTokenAsync(token))?.id ?? ''
  } catch {
    return ''
  }
}

async function isSuperAdminAccountAsync(ctx: Context, accountId: string): Promise<boolean> {
  if (!accountId) return false
  try {
    const store = getAccountPort(ctx)?.store
    if (!store?.isSuperAdminAsync) return false
    return Boolean(await store.isSuperAdminAsync(accountId))
  } catch {
    return false
  }
}

async function requireOpsAdminAsync(ctx: Context, route: RouteContext): Promise<boolean> {
  if (getRuntimePolicy().authzMode !== 'rbac') return true
  const accountId = await resolveAccountIdAsync(ctx, route)
  if (!accountId) {
    route.send(401, { error: '需要登录' })
    return false
  }
  if (!(await isSuperAdminAccountAsync(ctx, accountId))) {
    route.send(403, { error: '仅超级管理员可访问运维诊断接口' })
    return false
  }
  return true
}

async function authorizeMetricsRequestAsync(ctx: Context, route: RouteContext): Promise<boolean> {
  const queryToken = String(route.query.get('token') ?? '').trim()
  const { allowed, configuredToken } = authorizeMetricsTokenOrLoopback(route.req, queryToken)
  if (allowed) {
    return true
  }

  const accountId = await resolveAccountIdAsync(ctx, route)
  if (await isSuperAdminAccountAsync(ctx, accountId)) {
    return true
  }

  if (!accountId) {
    route.send(401, {
      error: configuredToken ? 'Unauthorized: invalid or missing metrics token' : 'Unauthorized',
    })
  } else {
    route.send(403, {
      error: configuredToken
        ? 'Forbidden: super admin or metrics token required'
        : 'Forbidden: super admin required',
    })
  }
  return false
}

function parseWindow(raw: string | null, fallback: '5m' | '15m' | '60m' = '15m'): '5m' | '15m' | '60m' {
  if (raw === '5m' || raw === '15m' || raw === '60m') return raw
  return fallback
}

const DIAGNOSTICS_CACHE_TTL_MS = 2_000

type DiagnosticsTraceList = DiagnosticsSnapshot['slowTraces']

function stripTraceSpans(traces: DiagnosticsTraceList | undefined): DiagnosticsTraceList | undefined {
  if (!Array.isArray(traces)) return traces
  return traces.map((trace) => {
    const rawSpans = (trace as { spans?: unknown[] }).spans
    const existingCount = (trace as { spanCount?: number }).spanCount
    const spanCount =
      typeof existingCount === 'number'
        ? existingCount
        : Array.isArray(rawSpans)
          ? rawSpans.length
          : 0
    if (rawSpans === undefined && typeof existingCount === 'number') {
      return trace
    }
    const { spans: _stripped, ...rest } = trace as DiagnosticsTraceList[number] & { spans?: unknown }
    return {
      ...rest,
      spanCount,
    }
  })
}

export function summarizeDiagnosticsSnapshot(snapshot: DiagnosticsSnapshot): DiagnosticsSnapshot {
  return {
    ...snapshot,
    slowTraces: stripTraceSpans(snapshot.slowTraces) ?? [],
    ...(snapshot.recentTraces !== undefined
      ? { recentTraces: stripTraceSpans(snapshot.recentTraces) }
      : {}),
  }
}

function buildSafeEnvSummary(): Record<string, string | number | boolean> {
  const policy = getRuntimePolicy()
  return {
    profile: policy.profile,
    hostMode: getRuntimeCapabilities().isCloudMode ? 'cloud' : 'desktop',
    authzMode: policy.authzMode,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    uvThreadpoolSize: Number(process.env.UV_THREADPOOL_SIZE) || 4,
    slowSqlMs: resolveSlowSqlThresholdMs(),
    slowReqMs: resolveSlowReqMs(),
    nPlusOneSql: resolveNPlusOneThreshold(),
    stallMs: resolveStallThresholdMs(),
    metricsTokenConfigured: Boolean(getObservabilityEnvConfig().metricsToken),
  }
}

export function registerObservabilityRoutes(
  ctx: Context,
  http: HttpRouteRegistrar,
  obs: ObservabilityRouteTarget,
): void {
  const diagnosticsCache = new Map<string, { ts: number; data: DiagnosticsSnapshot }>()

  http.route(
    'GET',
    '/metrics',
    async (route) => {
      if (!(await authorizeMetricsRequestAsync(ctx, route))) return
      const payload = Buffer.from(await obs.renderPrometheusMetrics(), 'utf8')
      route.res.writeHead(200, {
        'content-type': 'text/plain; version=0.0.4; charset=utf-8',
        'content-length': String(payload.length),
        'cache-control': 'no-store',
      })
      route.res.end(payload)
    },
    { scope: 'public' },
  )

  http.route(
    'GET',
    '/api/ops/diagnostics',
    async (route) => {
      if (!(await requireOpsAdminAsync(ctx, route))) return
      const window = parseWindow(route.query.get('window'), '15m')
      const mode = route.query.get('mode') === 'full' ? 'full' : 'summary'
      const cacheKey = `${window}:${mode}`
      const now = Date.now()
      const cached = diagnosticsCache.get(cacheKey)
      let payload: DiagnosticsSnapshot
      if (cached && now - cached.ts < DIAGNOSTICS_CACHE_TTL_MS) {
        payload = cached.data
      } else {
        const full = obs.getDiagnostics(window)
        payload = mode === 'full' ? full : summarizeDiagnosticsSnapshot(full)
        diagnosticsCache.set(cacheKey, { ts: now, data: payload })
      }
      route.res.setHeader('cache-control', 'no-store')
      route.send(200, payload)
    },
    { scope: 'host' },
  )

  http.route(
    'GET',
    '/api/ops/diagnostics/export',
    async (route) => {
      if (!(await requireOpsAdminAsync(ctx, route))) return
      const window = parseWindow(route.query.get('window'), '60m')
      const snapshot = obs.getDiagnostics(window)
      const exported = {
        ...snapshot,
        exportedAt: new Date().toISOString(),
        envSummary: buildSafeEnvSummary(),
      }
      route.res.setHeader('content-disposition', `attachment; filename="biu-diagnostics-${Date.now()}.json"`)
      route.res.setHeader('cache-control', 'no-store')
      route.send(200, exported)
    },
    { scope: 'host' },
  )

  http.route(
    'GET',
    '/api/ops/traces/:traceId',
    async (route) => {
      if (!(await requireOpsAdminAsync(ctx, route))) return
      const traceId = String(route.params.traceId ?? '').trim()
      const trace = obs.getTrace(traceId)
      const routeTrace =
        obs.getRouteTrace?.(traceId) ??
        (trace?.parentTraceId ? obs.getRouteTrace?.(trace.parentTraceId) : undefined)
      const relatedTraces = obs.getRelatedTraces ? obs.getRelatedTraces(traceId, trace) : []
      if (!trace && !routeTrace && relatedTraces.length === 0) {
        route.send(404, { error: 'trace not found' })
        return
      }
      route.res.setHeader('cache-control', 'no-store')
      route.send(200, {
        trace: trace ?? null,
        relatedTraces,
        ...(routeTrace ? { routeTrace } : {}),
      })
    },
    { scope: 'host' },
  )

  http.route(
    'POST',
    '/api/ops/profile/cpu',
    async (route) => {
      if (!(await requireOpsAdminAsync(ctx, route))) return
      if (obs.isCpuProfiling()) {
        route.send(409, { error: 'CPU profiler is already running' })
        return
      }
      let durationSec: number | undefined
      try {
        const body = (await route.json()) as { durationSec?: unknown } | null
        if (body && typeof body === 'object' && body.durationSec !== undefined) {
          const parsed = Number(body.durationSec)
          if (Number.isFinite(parsed)) durationSec = parsed
        }
      } catch {
        // Empty or non-JSON body falls back to default durationSec (10s)
      }
      try {
        const profile = await obs.captureCpuProfile(durationSec)
        route.res.setHeader('content-disposition', `attachment; filename="biu-cpu-${Date.now()}.cpuprofile"`)
        route.res.setHeader('cache-control', 'no-store')
        route.send(200, profile)
      } catch (error) {
        if (error instanceof ProfilerBusyError) {
          route.send(409, { error: error.message })
          return
        }
        route.send(500, { error: String(error instanceof Error ? error.message : error) })
      }
    },
    { scope: 'host' },
  )

  http.route(
    'POST',
    '/api/ops/rum',
    async (route) => {
      if (getRuntimePolicy().authzMode === 'rbac') {
        const accountId = await resolveAccountIdAsync(ctx, route)
        if (!accountId) {
          route.send(401, { error: '需要登录' })
          return
        }
      }
      let body: unknown
      try {
        body = await route.json()
      } catch {
        route.send(400, { error: 'invalid json' })
        return
      }
      if (!body || typeof body !== 'object') {
        route.send(400, { error: 'invalid rum payload' })
        return
      }
      const raw = body as {
        metrics?: unknown
        samples?: unknown
        vitals?: unknown
        longTasks?: unknown
        marks?: unknown
        slowFetches?: unknown
        routeTraces?: unknown
        path?: unknown
        name?: unknown
        value?: unknown
        route?: unknown
        rating?: unknown
        ts?: unknown
      }
      const routePath = typeof raw.path === 'string' ? raw.path : typeof raw.route === 'string' ? raw.route : undefined
      const ts = typeof raw.ts === 'number' && Number.isFinite(raw.ts) ? raw.ts : undefined

      let list: unknown[]
      if (Array.isArray(raw.metrics)) {
        list = raw.metrics
      } else if (Array.isArray(raw.samples)) {
        list = raw.samples
      } else if (raw.name !== undefined) {
        list = [raw]
      } else if (raw.vitals && typeof raw.vitals === 'object' && !Array.isArray(raw.vitals)) {
        const v = raw.vitals as Record<string, unknown>
        const vitalMap: ReadonlyArray<readonly [string, 'LCP' | 'INP' | 'CLS' | 'TTFB' | 'FCP']> = [
          ['lcpMs', 'LCP'],
          ['inpMs', 'INP'],
          ['cls', 'CLS'],
          ['ttfbMs', 'TTFB'],
          ['fcpMs', 'FCP'],
        ]
        list = []
        for (const [key, name] of vitalMap) {
          const val = v[key]
          if (typeof val === 'number' && Number.isFinite(val)) {
            list.push({ name, value: val, route: routePath, ts })
          }
        }
      } else {
        list = []
      }

      const acceptedVitals = obs.recordRumSamples ? obs.recordRumSamples(list as never) : 0
      const acceptedTelemetry =
        obs.recordRumTelemetry &&
        (raw.longTasks !== undefined ||
          raw.marks !== undefined ||
          raw.slowFetches !== undefined ||
          raw.routeTraces !== undefined)
          ? obs.recordRumTelemetry({
              longTasks: raw.longTasks,
              marks: raw.marks,
              slowFetches: raw.slowFetches,
              routeTraces: raw.routeTraces,
              route: routePath,
            })
          : 0
      route.send(200, { ok: true, accepted: acceptedVitals + acceptedTelemetry })
    },
    { scope: 'host' },
  )

  http.route(
    'POST',
    '/api/ops/client-errors',
    async (route) => {
      if (getRuntimePolicy().authzMode === 'rbac') {
        const accountId = await resolveAccountIdAsync(ctx, route)
        if (!accountId) {
          route.send(401, { error: '需要登录' })
          return
        }
      }
      let body: unknown
      try {
        body = await route.json()
      } catch {
        route.send(400, { error: 'invalid json' })
        return
      }
      if (!body || typeof body !== 'object') {
        route.send(400, { error: 'invalid client error payload' })
        return
      }
      let list: unknown[]
      if (Array.isArray(body)) {
        list = body
      } else if (Array.isArray((body as { errors?: unknown }).errors)) {
        list = (body as { errors: unknown[] }).errors
      } else {
        list = [body]
      }
      const accepted = obs.recordClientErrors ? obs.recordClientErrors(list as never) : 0
      route.send(200, { ok: true, accepted })
    },
    { scope: 'host' },
  )

  http.route(
    'POST',
    '/api/ops/sql/explain',
    async (route) => {
      if (!(await requireOpsAdminAsync(ctx, route))) return
      if (!obs.explainSql) {
        route.send(501, { error: 'SQL explain is not supported on this target' })
        return
      }
      let body: unknown
      try {
        body = await route.json()
      } catch {
        route.send(400, { error: 'invalid json' })
        return
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        route.send(400, { error: 'invalid sql explain payload' })
        return
      }
      const raw = body as { sql?: unknown; workspaceId?: unknown }
      if (typeof raw.sql !== 'string' || !raw.sql.trim()) {
        route.send(400, { error: 'sql is required' })
        return
      }
      const bodyWorkspaceId = typeof raw.workspaceId === 'string' ? raw.workspaceId.trim() : ''
      const headerWorkspaceId = String(route.req.headers['x-biu-workspace-id'] ?? '').trim()
      let activeWorkspaceId = ''
      if (!bodyWorkspaceId && !currentRequestWorkspaceId().trim() && !headerWorkspaceId) {
        try {
          const store = getAccountPort(ctx)?.store
          activeWorkspaceId = String(
            (store?.activeWorkspaceIdAsync
              ? await store.activeWorkspaceIdAsync()
              : store?.peekActiveWorkspaceId?.()) ?? '',
          ).trim()
        } catch {
          activeWorkspaceId = ''
        }
      }
      const resolvedWorkspaceId =
        bodyWorkspaceId || currentRequestWorkspaceId().trim() || headerWorkspaceId || activeWorkspaceId || undefined

      try {
        const result = await obs.explainSql(raw.sql, resolvedWorkspaceId)
        route.res.setHeader('cache-control', 'no-store')
        route.send(200, result)
      } catch (error) {
        if (error instanceof SqlExplainValidationError) {
          route.send(400, { error: error.message })
          return
        }
        if (error instanceof SqlExplainNotFoundError) {
          route.send(404, { error: error.message })
          return
        }
        route.send(500, { error: String(error instanceof Error ? error.message : error) })
      }
    },
    { scope: 'host' },
  )

  http.route(
    'POST',
    '/api/ops/reset',
    async (route) => {
      if (!(await requireOpsAdminAsync(ctx, route))) return
      obs.reset()
      diagnosticsCache.clear()
      route.send(200, { ok: true, resetAt: Date.now() })
    },
    { scope: 'host' },
  )
}
