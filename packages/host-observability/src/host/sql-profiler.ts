import { performance } from 'node:perf_hooks'
import { BoundedMap } from '@biu/web-client/cache'
import type { DiagnosticsSnapshot, SqlMetricEvent } from '@biu/host-runtime/ports'
import { RingBuffer, computePercentile, round2 } from './metrics-registry.ts'
import { currentObsContext } from './obs-context.ts'

const FINGERPRINT_CACHE_MAX = 2048
const MAX_CACHEABLE_SQL_LEN = 4096
const MAX_NORMALIZE_SQL_LEN = 8192
const MAX_FINGERPRINT_LEN = 240
const SLOW_SQL_MAP_MAX = 500
const HOT_SQL_MAP_MAX = 500
const RECENT_SQL_RING_CAPACITY = 512
const TOP_SLOW_SQL_LIMIT = 50
const TOP_HOT_SQL_LIMIT = 30
const DEFAULT_SLOW_SQL_MS = 15
const MAX_STALE_TX_AGE_MS = 300_000

const PG_PARAM_RE = /(?<![A-Za-z0-9_$])\$\d+(?![A-Za-z0-9_$])/g
const NUMBER_LITERAL_RE = /(?<![A-Za-z0-9_$])-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?![A-Za-z0-9_$])/g
const WHITESPACE_RE = /\s+/g
const IN_LIST_RE = /\bIN\s*\(\s*\?(?:\s*,\s*\?)+(?:\s*\)|\s*,?\s*$)/gi
const MULTI_VALUES_RE = /\bVALUES\s*\([^)]+\)(?:\s*,\s*\([^)]+\))+(?:\s*,\s*\([^)]*)?/gi

function isIdentChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 36 // $
  )
}

function isHexDigit(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  )
}

/**
 * Single-pass O(N) SQL comment & literal stripper.
 * Immune to ReDoS on pathological inputs (e.g. repeated unclosed `/*` or escaped quotes).
 */
function stripSqlCommentsAndLiterals(input: string): string {
  const len = input.length
  let out = ''
  let chunkStart = 0
  let i = 0

  while (i < len) {
    const ch = input.charCodeAt(i)

    // Block comment: /* ... */ (unclosed skips to EOF in O(N))
    if (ch === 47 /* / */ && i + 1 < len && input.charCodeAt(i + 1) === 42 /* * */) {
      if (i > chunkStart) out += input.slice(chunkStart, i)
      out += ' '
      const closeIdx = input.indexOf('*/', i + 2)
      i = closeIdx === -1 ? len : closeIdx + 2
      chunkStart = i
      continue
    }

    // Line comment: -- ... \n
    if (ch === 45 /* - */ && i + 1 < len && input.charCodeAt(i + 1) === 45 /* - */) {
      if (i > chunkStart) out += input.slice(chunkStart, i)
      out += ' '
      const nlIdx = input.indexOf('\n', i + 2)
      i = nlIdx === -1 ? len : nlIdx
      chunkStart = i
      continue
    }

    // Hex blob literal: X'deadbeef'
    if (
      (ch === 88 /* X */ || ch === 120 /* x */) &&
      i + 1 < len &&
      input.charCodeAt(i + 1) === 39 /* ' */ &&
      (i === 0 || !isIdentChar(input.charCodeAt(i - 1)))
    ) {
      let j = i + 2
      while (j < len && isHexDigit(input.charCodeAt(j))) j += 1
      if (j < len && input.charCodeAt(j) === 39 /* ' */) {
        if (i > chunkStart) out += input.slice(chunkStart, i)
        out += '?'
        i = j + 1
        chunkStart = i
        continue
      }
    }

    // Single-quoted string literal: '...' with '' escape
    if (ch === 39 /* ' */) {
      if (i > chunkStart) out += input.slice(chunkStart, i)
      out += '?'
      i += 1
      while (i < len) {
        if (input.charCodeAt(i) === 39 /* ' */) {
          if (i + 1 < len && input.charCodeAt(i + 1) === 39 /* '' */) {
            i += 2
            continue
          }
          i += 1
          break
        }
        i += 1
      }
      chunkStart = i
      continue
    }

    i += 1
  }

  if (chunkStart === 0) return input
  if (chunkStart < len) out += input.slice(chunkStart)
  return out
}

const fingerprintCache = new BoundedMap<string, string>(FINGERPRINT_CACHE_MAX)
let fingerprintCacheHits = 0
let fingerprintCacheMisses = 0

export function normalizeSqlFingerprint(sql: string): string {
  const raw = String(sql ?? '')
  if (!raw) return ''
  const cacheable = raw.length <= MAX_CACHEABLE_SQL_LEN
  if (cacheable) {
    const cached = fingerprintCache.get(raw)
    if (cached !== undefined) {
      fingerprintCacheHits += 1
      return cached
    }
    fingerprintCacheMisses += 1
  }
  const bounded = raw.length > MAX_NORMALIZE_SQL_LEN ? raw.slice(0, MAX_NORMALIZE_SQL_LEN) : raw
  let normalized = stripSqlCommentsAndLiterals(bounded)
    .replace(PG_PARAM_RE, '?')
    .replace(NUMBER_LITERAL_RE, '?')
    .replace(WHITESPACE_RE, ' ')
    .trim()
    .replace(IN_LIST_RE, 'IN (?,...)')
    .replace(MULTI_VALUES_RE, 'VALUES (...)')

  if (normalized.length > MAX_FINGERPRINT_LEN) {
    normalized = normalized.slice(0, MAX_FINGERPRINT_LEN - 3) + '...'
  }
  if (cacheable) {
    fingerprintCache.set(raw, normalized)
  }
  return normalized
}

export function getFingerprintCacheStats(): { size: number; maxSize: number; hits: number; misses: number } {
  return {
    size: fingerprintCache.size,
    maxSize: fingerprintCache.maxSize,
    hits: fingerprintCacheHits,
    misses: fingerprintCacheMisses,
  }
}

export function clearFingerprintCache(): void {
  fingerprintCache.clear()
  fingerprintCacheHits = 0
  fingerprintCacheMisses = 0
}

export function resolveSlowSqlThresholdMs(): number {
  const parsed = Number(process.env.BIU_OBS_SLOW_SQL_MS)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_SLOW_SQL_MS
}

interface SlowSqlRecord {
  fingerprint: string
  count: number
  totalMs: number
  maxMs: number
  busyCount: number
  lastRoute: string
  lastSeenAt: number
  durations: RingBuffer<number>
}

interface HotSqlRecord {
  fingerprint: string
  count: number
  totalMs: number
  maxMs: number
  lastRoute: string
  lastSeenAt: number
}

interface RecentSqlSample {
  ts: number
  fingerprint: string
  durationMs: number
}

export interface RecentSqlSummary {
  count: number
  topSql: Array<{ fingerprint: string; count: number; totalMs: number }>
}

export interface RecordedSqlOutcome {
  fingerprint: string
  durationMs: number
  isSlow: boolean
  isBusy: boolean
}

export class SqlProfiler {
  private totalQueries = 0
  private slowQueryCount = 0
  private busyCount = 0
  private txCount = 0
  private txMaxMs = 0
  private readonly txDurations = new RingBuffer<number>(512)
  private readonly txStartStack: number[] = []
  private readonly slowSql = new BoundedMap<string, SlowSqlRecord>(SLOW_SQL_MAP_MAX)
  private readonly hotSql = new BoundedMap<string, HotSqlRecord>(HOT_SQL_MAP_MAX)
  private readonly recentSql = new RingBuffer<RecentSqlSample>(RECENT_SQL_RING_CAPACITY)
  private activeSqlValue: string | null = null
  private lastBlockingSql: { fingerprint: string; ts: number; durationMs: number } | null = null
  private readonly slowThresholdOverride?: number

  constructor(opts?: { slowSqlMs?: number }) {
    this.slowThresholdOverride = opts?.slowSqlMs
  }

  slowThresholdMs(): number {
    return this.slowThresholdOverride ?? resolveSlowSqlThresholdMs()
  }

  setActiveSql(sql: string | null): void {
    this.activeSqlValue = sql ? normalizeSqlFingerprint(sql) : null
  }

  getActiveSql(): string | null {
    return this.activeSqlValue
  }

  /**
   * Returns active SQL if currently set, or a recently completed blocking SQL
   * (for event-loop stall snapshots that execute immediately after a synchronous SQLite call).
   */
  getStallSql(maxAgeMs = 2000): string | null {
    if (this.activeSqlValue) return this.activeSqlValue
    if (this.lastBlockingSql && Date.now() - this.lastBlockingSql.ts <= maxAgeMs) {
      return this.lastBlockingSql.fingerprint
    }
    return null
  }

  getTotalQueries(): number {
    return this.totalQueries
  }

  getSlowSqlMapStats(): { size: number; maxSize: number } {
    return { size: this.slowSql.size, maxSize: this.slowSql.maxSize }
  }

  getHotSqlMapStats(): { size: number; maxSize: number } {
    return { size: this.hotSql.size, maxSize: this.hotSql.maxSize }
  }

  getRecentSqlSummary(windowMs = 5000, now = Date.now(), limit = 5): RecentSqlSummary {
    const cleanWindow = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : 5000
    const cutoff = now - cleanWindow
    const samples = this.recentSql.toArray()
    let count = 0
    const agg = new Map<string, { count: number; totalMs: number }>()
    for (let i = samples.length - 1; i >= 0; i -= 1) {
      const sample = samples[i]!
      if (sample.ts < cutoff) break
      count += 1
      let bucket = agg.get(sample.fingerprint)
      if (!bucket) {
        bucket = { count: 0, totalMs: 0 }
        agg.set(sample.fingerprint, bucket)
      }
      bucket.count += 1
      bucket.totalMs += sample.durationMs
    }
    if (count === 0) return { count: 0, topSql: [] }
    const topSql = [...agg.entries()]
      .sort((a, b) => b[1].totalMs - a[1].totalMs || b[1].count - a[1].count)
      .slice(0, Math.max(1, limit))
      .map(([fingerprint, stat]) => ({
        fingerprint,
        count: stat.count,
        totalMs: round2(stat.totalMs),
      }))
    return { count, topSql }
  }

  record(ev: SqlMetricEvent, route = ''): RecordedSqlOutcome {
    const fingerprint = normalizeSqlFingerprint(ev.sql)
    const durationMs = Number.isFinite(ev.durationMs) && ev.durationMs >= 0 ? ev.durationMs : 0
    const now = Date.now()
    const obsCtx = route ? null : currentObsContext()
    const effectiveRoute = route || (obsCtx ? (obsCtx.startsWith('task:') ? obsCtx : `task:${obsCtx}`) : '')
    const isBusy =
      ev.errorCode === 'SQLITE_BUSY' ||
      ev.errorCode === 5 ||
      (typeof ev.errorCode === 'string' && /SQLITE_BUSY|locked/i.test(ev.errorCode))
    const isSlow = durationMs >= this.slowThresholdMs()

    this.totalQueries += 1
    if (isSlow) {
      this.slowQueryCount += 1
      this.lastBlockingSql = { fingerprint, ts: now, durationMs }
    }
    if (isBusy) {
      this.busyCount += 1
    }

    // Track write/explicit transaction duration from BEGIN to COMMIT/ROLLBACK
    // Guard against failed BEGIN (e.g. SQLITE_BUSY) polluting txStartStack.
    if (ev.isBeginTx && ev.isEndTx) {
      if (!ev.errorCode) this.recordTxDuration(durationMs)
    } else if (ev.isBeginTx) {
      if (!ev.errorCode) {
        const nowPerf = performance.now()
        const startedAt = nowPerf - durationMs
        // Prune abandoned tx starts older than MAX_STALE_TX_AGE_MS
        while (this.txStartStack.length > 0 && nowPerf - this.txStartStack[0]! > MAX_STALE_TX_AGE_MS) {
          this.txStartStack.shift()
        }
        if (this.txStartStack.length < 32) this.txStartStack.push(startedAt)
      }
    } else if (ev.isEndTx) {
      const startedAt = this.txStartStack.pop()
      const txMs = startedAt !== undefined ? Math.max(durationMs, performance.now() - startedAt) : durationMs
      this.recordTxDuration(txMs)
    } else if (ev.op === 'tx') {
      this.recordTxDuration(durationMs)
    }

    if (fingerprint) {
      this.recentSql.push({ ts: now, fingerprint, durationMs })
      let hotRec = this.hotSql.get(fingerprint)
      if (!hotRec) {
        hotRec = {
          fingerprint,
          count: 0,
          totalMs: 0,
          maxMs: 0,
          lastRoute: effectiveRoute,
          lastSeenAt: now,
        }
        this.hotSql.set(fingerprint, hotRec)
      }
      hotRec.count += 1
      hotRec.totalMs += durationMs
      if (durationMs > hotRec.maxMs) hotRec.maxMs = durationMs
      if (effectiveRoute) hotRec.lastRoute = effectiveRoute
      hotRec.lastSeenAt = now
    }

    if (isSlow || isBusy) {
      let rec = this.slowSql.get(fingerprint)
      if (!rec) {
        rec = {
          fingerprint,
          count: 0,
          totalMs: 0,
          maxMs: 0,
          busyCount: 0,
          lastRoute: effectiveRoute,
          lastSeenAt: now,
          durations: new RingBuffer<number>(64),
        }
        this.slowSql.set(fingerprint, rec)
      }
      rec.count += 1
      rec.totalMs += durationMs
      if (durationMs > rec.maxMs) rec.maxMs = durationMs
      if (isBusy) rec.busyCount += 1
      if (effectiveRoute) rec.lastRoute = effectiveRoute
      rec.lastSeenAt = now
      rec.durations.push(durationMs)
    }

    return { fingerprint, durationMs, isSlow, isBusy }
  }

  private recordTxDuration(txMs: number): void {
    const clean = Number.isFinite(txMs) && txMs >= 0 ? txMs : 0
    this.txCount += 1
    if (clean > this.txMaxMs) this.txMaxMs = clean
    this.txDurations.push(clean)
  }

  getSnapshot(): DiagnosticsSnapshot['sqlite'] {
    const entries = [...this.slowSql.values()]
    entries.sort((a, b) => b.totalMs - a.totalMs || b.maxMs - a.maxMs)
    const topSlowSql = entries.slice(0, TOP_SLOW_SQL_LIMIT).map((rec) => ({
      fingerprint: rec.fingerprint,
      count: rec.count,
      totalMs: round2(rec.totalMs),
      avgMs: rec.count > 0 ? round2(rec.totalMs / rec.count) : 0,
      p95Ms: round2(computePercentile(rec.durations.toArray(), 0.95)),
      maxMs: round2(rec.maxMs),
      busyCount: rec.busyCount,
      lastRoute: rec.lastRoute,
      lastSeenAt: rec.lastSeenAt,
    }))

    const hotEntries = [...this.hotSql.values()]
    hotEntries.sort((a, b) => b.count - a.count || b.totalMs - a.totalMs)
    const topHotSql = hotEntries.slice(0, TOP_HOT_SQL_LIMIT).map((rec) => ({
      fingerprint: rec.fingerprint,
      count: rec.count,
      totalMs: round2(rec.totalMs),
      avgMs: rec.count > 0 ? round2(rec.totalMs / rec.count) : 0,
      maxMs: round2(rec.maxMs),
      lastRoute: rec.lastRoute,
      lastSeenAt: rec.lastSeenAt,
    }))

    return {
      totalQueries: this.totalQueries,
      slowQueryCount: this.slowQueryCount,
      busyCount: this.busyCount,
      txCount: this.txCount,
      txMaxMs: round2(this.txMaxMs),
      txP95Ms: round2(computePercentile(this.txDurations.toArray(), 0.95)),
      activeSql: this.activeSqlValue,
      topSlowSql,
      topHotSql,
    }
  }

  reset(): void {
    this.totalQueries = 0
    this.slowQueryCount = 0
    this.busyCount = 0
    this.txCount = 0
    this.txMaxMs = 0
    this.txDurations.clear()
    this.txStartStack.length = 0
    this.slowSql.clear()
    this.hotSql.clear()
    this.recentSql.clear()
    this.lastBlockingSql = null
  }
}
