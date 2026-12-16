import type { Histogram } from 'prom-client'
import { BoundedMap } from '@biu/web-client/cache'
import type {
  ClientRouteFetchItem,
  ClientRouteTraceSample,
  RumDiagnosticsSnapshot,
  RumLongTaskSample,
  RumMarkSummary,
  RumMetricName,
  RumMetricSummary,
  RumSlowFetchSample,
} from '@biu/host-runtime/ports'
import { RingBuffer, computePercentile, round2 } from '../metrics-registry.ts'
import { sanitizeClientRoutePattern, sanitizeTraceIdentifier } from '../trace-store.ts'
import {
  ALLOWED_ROUTE_TRIGGERS,
  MAX_FETCHES_PER_ROUTE_TRACE,
  MAX_ROUTE_PATTERN_LEN,
  MAX_ROUTE_TRACES,
  MAX_ROUTE_TRACES_PER_BATCH,
  MAX_RUM_MARKS,
  MAX_RUM_ROUTES,
  MAX_RUM_SLOW_FETCHES,
  MAX_RUM_TOP_LONG_TASKS,
  boundHttpMethod,
  boundedTrim,
  isSelfNoiseClientRoute,
  type RumSampleInput,
} from './constants.ts'

interface RumMarkBucket {
  count: number
  maxMs: number
  samples: RingBuffer<number>
}

interface RumBucket {
  count: number
  goodCount: number
  max: number
  samples: RingBuffer<number>
}

interface RumRouteBucket {
  route: string
  count: number
  lcp: RingBuffer<number>
  inp: RingBuffer<number>
  cls: RingBuffer<number>
  ttfb: RingBuffer<number>
}

const VALID_RUM_METRICS = new Set<RumMetricName>(['LCP', 'INP', 'CLS', 'TTFB', 'FCP'])

const RUM_GOOD_THRESHOLD: Record<RumMetricName, number> = {
  LCP: 2500,
  INP: 200,
  CLS: 0.1,
  TTFB: 800,
  FCP: 1800,
}

function normalizeRumRoute(raw: string | undefined, maxSegments = 4): string {
  const rawStr = String(raw ?? '/')
  const bounded = rawStr.length > 512 ? rawStr.slice(0, 512) : rawStr
  const clean = bounded
    .split('?')[0]
    ?.split('#')[0]
    ?.trim()
  if (!clean || clean === '/') return '/'
  const parts = clean.split('/').filter(Boolean).slice(0, maxSegments)
  return (
    '/' +
    parts
      .map((seg) =>
        /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(seg) || /^\d+$/.test(seg) || seg.length > 24 ? ':id' : seg,
      )
      .join('/')
  )
}

function toValidMs(raw: unknown): number | undefined {
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 && n <= 3_600_000 ? n : undefined
}

export class RumTracker {
  private readonly rumMetrics = new Map<RumMetricName, RumBucket>()
  private readonly rumRoutes = new BoundedMap<string, RumRouteBucket>(MAX_RUM_ROUTES)
  private readonly rumMarks = new BoundedMap<string, RumMarkBucket>(MAX_RUM_MARKS)
  private readonly routeTraces = new RingBuffer<ClientRouteTraceSample>(MAX_ROUTE_TRACES)
  private readonly routeTraceByNavId = new BoundedMap<string, ClientRouteTraceSample>(MAX_ROUTE_TRACES)
  private rumTopLongTasks: RumLongTaskSample[] = []
  private rumSlowFetches: RumSlowFetchSample[] = []
  private rumLongTaskCount = 0
  private rumLongTaskMaxMs = 0
  private rumLongTaskBlockingMs = 0
  private rumTotalSamples = 0

  constructor(private readonly rumVitalsHistogram: Histogram<string>) {}

  getRumRoutesCacheStats(): { size: number; maxSize: number } {
    return { size: this.rumRoutes.size, maxSize: this.rumRoutes.maxSize }
  }

  getRumMarksCacheStats(): { size: number; maxSize: number } {
    return { size: this.rumMarks.size, maxSize: this.rumMarks.maxSize }
  }

  recordRumSamples(samples: readonly RumSampleInput[]): number {
    if (!Array.isArray(samples)) return 0
    let accepted = 0
    const limit = Math.min(samples.length, 50)
    for (let i = 0; i < limit; i++) {
      const sample = samples[i]
      if (!sample || typeof sample !== 'object') continue
      const metric = String(sample.name ?? '')
        .trim()
        .toUpperCase() as RumMetricName
      if (!VALID_RUM_METRICS.has(metric)) continue
      const value = Number(sample.value)
      if (!Number.isFinite(value) || value < 0 || value > 3_600_000) continue

      accepted += 1
      this.rumTotalSamples += 1

      let bucket = this.rumMetrics.get(metric)
      if (!bucket) {
        bucket = { count: 0, goodCount: 0, max: 0, samples: new RingBuffer<number>(512) }
        this.rumMetrics.set(metric, bucket)
      }
      bucket.count += 1
      const isGood =
        sample.rating === 'good' || (sample.rating === undefined && value <= RUM_GOOD_THRESHOLD[metric])
      if (isGood) bucket.goodCount += 1
      if (value > bucket.max) bucket.max = value
      bucket.samples.push(value)

      if (metric !== 'CLS') {
        this.rumVitalsHistogram.observe({ metric }, value)
      } else {
        this.rumVitalsHistogram.observe({ metric: 'CLS_x1000' }, Math.round(value * 1000))
      }

      if (sample.route) {
        const normRoute = normalizeRumRoute(sample.route)
        let routeBucket = this.rumRoutes.get(normRoute)
        if (!routeBucket) {
          routeBucket = {
            route: normRoute,
            count: 0,
            lcp: new RingBuffer<number>(64),
            inp: new RingBuffer<number>(64),
            cls: new RingBuffer<number>(64),
            ttfb: new RingBuffer<number>(64),
          }
          this.rumRoutes.set(normRoute, routeBucket)
        }
        routeBucket.count += 1
        if (metric === 'LCP') routeBucket.lcp.push(value)
        else if (metric === 'INP') routeBucket.inp.push(value)
        else if (metric === 'CLS') routeBucket.cls.push(value)
        else if (metric === 'TTFB') routeBucket.ttfb.push(value)
      }
    }
    return accepted
  }

  recordRouteTraces(rawList: unknown): number {
    if (!Array.isArray(rawList)) return 0
    let accepted = 0
    const batchLimit = Math.min(rawList.length, MAX_ROUTE_TRACES_PER_BATCH)
    for (let i = 0; i < batchLimit; i += 1) {
      const item = rawList[i]
      if (!item || typeof item !== 'object') continue
      const raw = item as {
        navId?: unknown
        route?: unknown
        rawPath?: unknown
        trigger?: unknown
        startedAt?: unknown
        durationMs?: unknown
        fetchCount?: unknown
        errorCount?: unknown
        fetches?: unknown
      }
      const navId = sanitizeTraceIdentifier(raw.navId)
      if (!navId) continue
      const routeStr = sanitizeClientRoutePattern(raw.route, MAX_ROUTE_PATTERN_LEN) || '/'
      const rawPathStr =
        typeof raw.rawPath === 'string' ? sanitizeClientRoutePattern(raw.rawPath, 160) || undefined : undefined
      if (isSelfNoiseClientRoute(routeStr, rawPathStr)) continue

      const durationMs = toValidMs(raw.durationMs)
      if (durationMs === undefined) continue
      const triggerRaw = String(raw.trigger ?? 'action').trim() as ClientRouteTraceSample['trigger']
      const trigger: ClientRouteTraceSample['trigger'] = ALLOWED_ROUTE_TRIGGERS.has(triggerRaw)
        ? triggerRaw
        : 'action'
      const startedAtNum = Number(raw.startedAt)
      const startedAt =
        Number.isFinite(startedAtNum) && startedAtNum > 0 ? Math.floor(startedAtNum) : Date.now()

      let fetches: ClientRouteFetchItem[] | undefined
      if (Array.isArray(raw.fetches)) {
        const cleanFetches: ClientRouteFetchItem[] = []
        const fetchLimit = Math.min(raw.fetches.length, MAX_FETCHES_PER_ROUTE_TRACE)
        for (let j = 0; j < fetchLimit; j += 1) {
          const fItem = raw.fetches[j]
          if (!fItem || typeof fItem !== 'object') continue
          const f = fItem as {
            traceId?: unknown
            method?: unknown
            path?: unknown
            status?: unknown
            startOffsetMs?: unknown
            durationMs?: unknown
            error?: unknown
          }
          const fPath = sanitizeClientRoutePattern(f.path, 160)
          if (!fPath || isSelfNoiseClientRoute(fPath)) continue
          const fDur = toValidMs(f.durationMs) ?? 0
          const fStart = toValidMs(f.startOffsetMs) ?? 0
          const fMethod = boundHttpMethod(typeof f.method === 'string' ? f.method : 'GET')
          const fTraceId = sanitizeTraceIdentifier(f.traceId) || undefined
          const statusNum = Number(f.status)
          const fStatus =
            Number.isFinite(statusNum) && statusNum >= 0 && statusNum <= 599
              ? Math.floor(statusNum)
              : undefined
          cleanFetches.push({
            ...(fTraceId ? { traceId: fTraceId } : {}),
            method: fMethod,
            path: fPath,
            ...(fStatus !== undefined ? { status: fStatus } : {}),
            startOffsetMs: round2(fStart),
            durationMs: round2(fDur),
            ...(typeof f.error === 'boolean' ? { error: f.error } : {}),
          })
        }
        if (cleanFetches.length > 0) fetches = cleanFetches
      }

      const rawFetchCount = Number(raw.fetchCount)
      const fetchCount = Math.min(
        10_000,
        Math.max(
          fetches?.length ?? 0,
          Number.isFinite(rawFetchCount) && rawFetchCount >= 0 ? Math.floor(rawFetchCount) : 0,
        ),
      )
      const rawErrorCount = Number(raw.errorCount)
      const errorCount = Math.min(
        10_000,
        Math.max(
          fetches ? fetches.filter((f) => f.error || (f.status !== undefined && f.status >= 400)).length : 0,
          Number.isFinite(rawErrorCount) && rawErrorCount >= 0 ? Math.floor(rawErrorCount) : 0,
        ),
      )

      const sample: ClientRouteTraceSample = {
        navId,
        route: routeStr,
        ...(rawPathStr ? { rawPath: rawPathStr } : {}),
        trigger,
        startedAt,
        durationMs: round2(durationMs),
        fetchCount,
        errorCount,
        ...(fetches ? { fetches } : {}),
      }
      this.routeTraces.push(sample)
      this.routeTraceByNavId.set(navId, sample)
      this.rumTotalSamples += 1
      accepted += 1
    }
    return accepted
  }

  getRouteTraces(): ClientRouteTraceSample[] {
    const raw = this.routeTraces.toArrayReverse()
    if (raw.length <= 1) return raw
    const seen = new Set<string>()
    const deduped: ClientRouteTraceSample[] = []
    for (const item of raw) {
      if (seen.has(item.navId)) continue
      seen.add(item.navId)
      deduped.push(this.routeTraceByNavId.get(item.navId) ?? item)
    }
    return deduped
  }

  getRouteTrace(navId: string): ClientRouteTraceSample | undefined {
    const clean = sanitizeTraceIdentifier(navId)
    if (!clean) return undefined
    return this.routeTraceByNavId.get(clean)
  }

  recordRumTelemetry(telemetry: {
    longTasks?: unknown
    marks?: unknown
    slowFetches?: unknown
    routeTraces?: unknown
    route?: string
  }): number {
    let accepted = 0
    const fallbackRoute = normalizeRumRoute(telemetry.route)

    if (telemetry.longTasks && typeof telemetry.longTasks === 'object' && !Array.isArray(telemetry.longTasks)) {
      const lt = telemetry.longTasks as {
        count?: unknown
        maxMs?: unknown
        totalBlockingMs?: unknown
        samples?: unknown
      }
      const rawCount = Number(lt.count)
      if (Number.isFinite(rawCount) && rawCount > 0 && rawCount <= 100_000) {
        const count = Math.floor(rawCount)
        const maxMs = toValidMs(lt.maxMs) ?? 0
        const tbt = toValidMs(lt.totalBlockingMs) ?? 0
        this.rumLongTaskCount += count
        if (maxMs > this.rumLongTaskMaxMs) this.rumLongTaskMaxMs = maxMs
        this.rumLongTaskBlockingMs += tbt
        this.rumTotalSamples += 1
        accepted += 1
      }
      if (Array.isArray(lt.samples)) {
        const limit = Math.min(lt.samples.length, 10)
        for (let i = 0; i < limit; i += 1) {
          const item = lt.samples[i]
          if (!item || typeof item !== 'object') continue
          const s = item as {
            route?: unknown
            durationMs?: unknown
            blockingMs?: unknown
            script?: unknown
            name?: unknown
            ts?: unknown
          }
          const durationMs = toValidMs(s.durationMs)
          if (durationMs === undefined || durationMs <= 0) continue
          const blockingMs = toValidMs(s.blockingMs) ?? Math.max(0, durationMs - 50)
          const route = typeof s.route === 'string' ? normalizeRumRoute(s.route) : fallbackRoute
          const script = (() => {
            if (typeof s.script !== 'string') return undefined
            const trimmed = boundedTrim(s.script, 256)
            if (!trimmed) return undefined
            const hashIdx = trimmed.indexOf('#')
            const urlPart = (hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed).split('?')[0]!.trim()
            const fnPart = hashIdx >= 0 ? trimmed.slice(hashIdx + 1).trim().slice(0, 48) : ''
            if (!urlPart) return undefined
            const combined = fnPart && /^[A-Za-z0-9_$.<>():-]+$/.test(fnPart) ? `${urlPart}#${fnPart}` : urlPart
            return combined.slice(0, 120)
          })()
          const name = typeof s.name === 'string' ? boundedTrim(s.name, 64) || undefined : undefined
          const ts = typeof s.ts === 'number' && Number.isFinite(s.ts) ? s.ts : Date.now()
          this.rumTopLongTasks.push({
            route,
            durationMs: round2(durationMs),
            blockingMs: round2(blockingMs),
            ...(script ? { script } : {}),
            ...(name ? { name } : {}),
            ts,
          })
        }
        if (this.rumTopLongTasks.length > MAX_RUM_TOP_LONG_TASKS) {
          this.rumTopLongTasks.sort((a, b) => b.durationMs - a.durationMs || b.blockingMs - a.blockingMs || b.ts - a.ts)
          this.rumTopLongTasks.length = MAX_RUM_TOP_LONG_TASKS
        } else if (this.rumTopLongTasks.length > 1) {
          this.rumTopLongTasks.sort((a, b) => b.durationMs - a.durationMs || b.blockingMs - a.blockingMs || b.ts - a.ts)
        }
      }
    }

    if (Array.isArray(telemetry.slowFetches)) {
      const limit = Math.min(telemetry.slowFetches.length, 20)
      for (let i = 0; i < limit; i += 1) {
        const item = telemetry.slowFetches[i]
        if (!item || typeof item !== 'object') continue
        const f = item as {
          path?: unknown
          durationMs?: unknown
          status?: unknown
          route?: unknown
          ts?: unknown
          traceId?: unknown
          navId?: unknown
        }
        const rawPath = typeof f.path === 'string' ? f.path.split('?')[0]?.trim() ?? '' : ''
        if (!rawPath.startsWith('/api/') || rawPath === '/api/ops' || rawPath.startsWith('/api/ops/')) {
          continue
        }
        const durationMs = toValidMs(f.durationMs)
        if (durationMs === undefined || durationMs <= 0) continue
        const statusNum = Number(f.status)
        const status =
          Number.isFinite(statusNum) && statusNum >= 100 && statusNum <= 599 ? Math.floor(statusNum) : undefined
        const route = typeof f.route === 'string' ? normalizeRumRoute(f.route) : fallbackRoute
        const ts = typeof f.ts === 'number' && Number.isFinite(f.ts) ? f.ts : Date.now()
        const traceId = sanitizeTraceIdentifier(f.traceId) || undefined
        const navId = sanitizeTraceIdentifier(f.navId) || undefined
        this.rumSlowFetches.push({
          path: normalizeRumRoute(rawPath, 6),
          durationMs: round2(durationMs),
          ...(status !== undefined ? { status } : {}),
          route,
          ts,
          ...(traceId ? { traceId } : {}),
          ...(navId ? { navId } : {}),
        })
        this.rumTotalSamples += 1
        accepted += 1
      }
      if (this.rumSlowFetches.length > MAX_RUM_SLOW_FETCHES) {
        this.rumSlowFetches.sort((a, b) => b.durationMs - a.durationMs || b.ts - a.ts)
        this.rumSlowFetches.length = MAX_RUM_SLOW_FETCHES
      } else if (this.rumSlowFetches.length > 1) {
        this.rumSlowFetches.sort((a, b) => b.durationMs - a.durationMs || b.ts - a.ts)
      }
    }

    if (telemetry.marks && typeof telemetry.marks === 'object' && !Array.isArray(telemetry.marks)) {
      const marksObj = telemetry.marks as Record<string, unknown>
      let seenMarks = 0
      for (const rawName in marksObj) {
        if (!Object.prototype.hasOwnProperty.call(marksObj, rawName)) continue
        if (seenMarks >= 32) break
        seenMarks += 1
        const rawVal = marksObj[rawName]
        const markName = boundedTrim(rawName, 64)
        if (!markName || !rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue
        const m = rawVal as {
          count?: unknown
          lastMs?: unknown
          p50Ms?: unknown
          p95Ms?: unknown
          maxMs?: unknown
          samples?: unknown
        }

        if (Array.isArray(m.samples)) {
          const validSamples: number[] = []
          let sampleMax = 0
          const limit = Math.min(m.samples.length, 256)
          for (let i = 0; i < limit; i += 1) {
            const v = toValidMs(m.samples[i])
            if (v !== undefined) {
              validSamples.push(v)
              if (v > sampleMax) sampleMax = v
            }
          }
          if (validSamples.length === 0) continue

          let bucket = this.rumMarks.get(markName)
          if (!bucket) {
            bucket = { count: 0, maxMs: 0, samples: new RingBuffer<number>(256) }
            this.rumMarks.set(markName, bucket)
          }
          for (const sample of validSamples) {
            bucket.samples.push(sample)
          }
          bucket.count += validSamples.length
          const declaredMax = toValidMs(m.maxMs) ?? 0
          const effectiveMax = Math.max(sampleMax, declaredMax)
          if (effectiveMax > bucket.maxMs) bucket.maxMs = effectiveMax
          this.rumTotalSamples += 1
          accepted += 1
          continue
        }

        const rawCount = Number(m.count)
        if (!Number.isFinite(rawCount) || rawCount <= 0 || rawCount > 100_000) continue
        const count = Math.floor(rawCount)
        const p50 = toValidMs(m.p50Ms)
        const p95 = toValidMs(m.p95Ms)
        const last = toValidMs(m.lastMs)
        const max = toValidMs(m.maxMs)
        const effectiveMax = max ?? p95 ?? p50 ?? last
        if (effectiveMax === undefined) continue

        let bucket = this.rumMarks.get(markName)
        if (!bucket) {
          bucket = { count: 0, maxMs: 0, samples: new RingBuffer<number>(256) }
          this.rumMarks.set(markName, bucket)
        }
        bucket.count += count
        if (effectiveMax > bucket.maxMs) bucket.maxMs = effectiveMax
        bucket.samples.push(last ?? p50 ?? effectiveMax)
        this.rumTotalSamples += 1
        accepted += 1
      }
    }

    if (telemetry.routeTraces !== undefined) {
      accepted += this.recordRouteTraces(telemetry.routeTraces)
    }

    return accepted
  }

  getRumSnapshot(): RumDiagnosticsSnapshot {
    const metrics: Partial<Record<RumMetricName, RumMetricSummary>> = {}
    for (const [name, bucket] of this.rumMetrics) {
      const arr = bucket.samples.toArray()
      const p50 = computePercentile(arr, 0.5)
      const p75 = computePercentile(arr, 0.75)
      const p95 = computePercentile(arr, 0.95)
      const roundVal = name === 'CLS' ? (v: number) => Math.round(v * 10000) / 10000 : round2
      metrics[name] = {
        count: bucket.count,
        p50: roundVal(p50),
        p75: roundVal(p75),
        p95: roundVal(p95),
        max: roundVal(bucket.max),
        goodRate: bucket.count > 0 ? round2(bucket.goodCount / bucket.count) : 1,
      }
    }
    const byRoute = [...this.rumRoutes.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 20)
      .map((r) => {
        const lcpArr = r.lcp.toArray()
        const inpArr = r.inp.toArray()
        const clsArr = r.cls.toArray()
        const ttfbArr = r.ttfb.toArray()
        return {
          route: r.route,
          count: r.count,
          ...(lcpArr.length > 0 ? { lcpP75Ms: round2(computePercentile(lcpArr, 0.75)) } : {}),
          ...(inpArr.length > 0 ? { inpP75Ms: round2(computePercentile(inpArr, 0.75)) } : {}),
          ...(clsArr.length > 0 ? { clsP75: Math.round(computePercentile(clsArr, 0.75) * 10000) / 10000 } : {}),
          ...(ttfbArr.length > 0 ? { ttfbP75Ms: round2(computePercentile(ttfbArr, 0.75)) } : {}),
        }
      })
    let marksOut: Record<string, RumMarkSummary> | undefined
    if (this.rumMarks.size > 0) {
      marksOut = {}
      for (const [markName, bucket] of this.rumMarks) {
        const arr = bucket.samples.toArray()
        marksOut[markName] = {
          count: bucket.count,
          p50Ms: round2(computePercentile(arr, 0.5)),
          p95Ms: round2(computePercentile(arr, 0.95)),
          maxMs: round2(bucket.maxMs),
        }
      }
    }
    const routeTraces = this.getRouteTraces()
    return {
      totalSamples: this.rumTotalSamples,
      metrics,
      byRoute,
      ...(this.rumLongTaskCount > 0
        ? {
            longTasks: {
              count: this.rumLongTaskCount,
              maxMs: round2(this.rumLongTaskMaxMs),
              totalBlockingMs: round2(this.rumLongTaskBlockingMs),
            },
          }
        : {}),
      ...(marksOut ? { marks: marksOut } : {}),
      ...(this.rumTopLongTasks.length > 0 ? { topLongTasks: this.rumTopLongTasks.slice(0, 20) } : {}),
      ...(this.rumSlowFetches.length > 0 ? { slowFetches: this.rumSlowFetches.slice(0, 20) } : {}),
      ...(routeTraces.length > 0 ? { routeTraces } : {}),
    }
  }

  reset(): void {
    this.rumMetrics.clear()
    this.rumRoutes.clear()
    this.rumMarks.clear()
    this.rumTopLongTasks = []
    this.rumSlowFetches = []
    this.routeTraces.clear()
    this.routeTraceByNavId.clear()
    this.rumLongTaskCount = 0
    this.rumLongTaskMaxMs = 0
    this.rumLongTaskBlockingMs = 0
    this.rumTotalSamples = 0
  }
}
