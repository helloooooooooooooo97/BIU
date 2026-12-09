import { performance } from 'node:perf_hooks'
import { BoundedMap } from '@biu/web-client/cache'
import type { DiagnosticsSnapshot, SqlMetricEvent } from '@biu/host-runtime/ports'
import { RingBuffer, computePercentile, round2 } from './metrics-registry.ts'

const FINGERPRINT_CACHE_MAX = 2048
const MAX_CACHEABLE_SQL_LEN = 4096
const MAX_FINGERPRINT_LEN = 240
const SLOW_SQL_MAP_MAX = 500
const HOT_SQL_MAP_MAX = 500
const TOP_SLOW_SQL_LIMIT = 50
const TOP_HOT_SQL_LIMIT = 30
const DEFAULT_SLOW_SQL_MS = 15

const BLOCK_COMMENT_RE = /\/\*[\s\S]*?\*\//g
const LINE_COMMENT_RE = /--[^\n]*/g
const HEX_BLOB_RE = /\bX'[0-9a-fA-F]*'/g
const SINGLE_QUOTE_RE = /'(?:''|[^'])*'/g
const NUMBER_LITERAL_RE = /(?<![A-Za-z0-9_$])-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?![A-Za-z0-9_$])/g
const WHITESPACE_RE = /\s+/g
const IN_LIST_RE = /\bIN\s*\(\s*\?(?:\s*,\s*\?)+\s*\)/gi
const MULTI_VALUES_RE = /\bVALUES\s*\([^)]+\)(?:\s*,\s*\([^)]+\))+/gi

const fingerprintCache = new BoundedMap<string, string>(FINGERPRINT_CACHE_MAX)

export function normalizeSqlFingerprint(sql: string): string {
  const raw = String(sql ?? '')
  if (!raw) return ''
  const cacheable = raw.length <= MAX_CACHEABLE_SQL_LEN
  if (cacheable) {
    const cached = fingerprintCache.get(raw)
    if (cached !== undefined) return cached
  }
  let normalized = raw
    .replace(BLOCK_COMMENT_RE, ' ')
    .replace(LINE_COMMENT_RE, ' ')
    .replace(HEX_BLOB_RE, '?')
    .replace(SINGLE_QUOTE_RE, '?')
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

export function getFingerprintCacheStats(): { size: number; maxSize: number } {
  return { size: fingerprintCache.size, maxSize: fingerprintCache.maxSize }
}

export function clearFingerprintCache(): void {
  fingerprintCache.clear()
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

  record(ev: SqlMetricEvent, route = ''): RecordedSqlOutcome {
    const fingerprint = normalizeSqlFingerprint(ev.sql)
    const durationMs = Number.isFinite(ev.durationMs) && ev.durationMs >= 0 ? ev.durationMs : 0
    const now = Date.now()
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
    if (ev.isBeginTx && ev.isEndTx) {
      this.recordTxDuration(durationMs)
    } else if (ev.isBeginTx) {
      const startedAt = performance.now() - durationMs
      if (this.txStartStack.length < 32) this.txStartStack.push(startedAt)
    } else if (ev.isEndTx) {
      const startedAt = this.txStartStack.pop()
      const txMs = startedAt !== undefined ? Math.max(durationMs, performance.now() - startedAt) : durationMs
      this.recordTxDuration(txMs)
    }

    if (fingerprint) {
      let hotRec = this.hotSql.get(fingerprint)
      if (!hotRec) {
        hotRec = {
          fingerprint,
          count: 0,
          totalMs: 0,
          maxMs: 0,
          lastRoute: route,
          lastSeenAt: now,
        }
        this.hotSql.set(fingerprint, hotRec)
      }
      hotRec.count += 1
      hotRec.totalMs += durationMs
      if (durationMs > hotRec.maxMs) hotRec.maxMs = durationMs
      if (route) hotRec.lastRoute = route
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
          lastRoute: route,
          lastSeenAt: now,
          durations: new RingBuffer<number>(64),
        }
        this.slowSql.set(fingerprint, rec)
      }
      rec.count += 1
      rec.totalMs += durationMs
      if (durationMs > rec.maxMs) rec.maxMs = durationMs
      if (isBusy) rec.busyCount += 1
      if (route) rec.lastRoute = route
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
    this.lastBlockingSql = null
  }
}
