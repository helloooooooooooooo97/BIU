import { lastSpokenAt, type SessionEvent, type SessionRecord, type SessionSummary } from '@biu/types/session'
import {
  advanceDerivedState,
  createDerivedState,
  finalizeDerivedMessages,
  type DerivedState,
} from '../derive-messages.ts'
import { recordToSessionSummary } from '../session-summary.ts'
import { statInputComposition, type InputComposition } from './context-budget.ts'
import {
  DEFAULT_SESSION_CACHE_IDLE_TTL_MS,
  RAM_TOOL_RESULT_TRUNCATE_BYTES,
  SESSION_DIRTY_SEQS,
  WINDOW_MAX_EVENTS,
  cloneSummary,
  estimateEventBytes,
  estimateRecordBytes,
  getRecordWindowState,
  isTruncatedToolDetail,
  sessionCacheMaxBytes,
  sessionCacheMaxEntries,
  setRecordWindowState,
  summaryCacheMaxEntries,
  type SessionCacheStats,
  type SessionWindowState,
  type TruncatedToolDetailPlaceholder,
} from './record-helpers.ts'

export interface SessionCacheOptions {
  getSummaryScope: () => string
  isPinned: (id: string) => boolean
  idleTtlMs?: number
  sweepIntervalMs?: number
}

export interface CompactWindowOptions {
  maxEvents?: number
  truncateBytes?: number
  keepRecentTail?: number
  maxPersistedSeq?: number
}

function resolveSessionCacheIdleTtlMs(override?: number): number {
  if (override !== undefined && Number.isInteger(override) && override >= 0) return override
  const raw = process.env.BIU_SESSION_CACHE_IDLE_TTL_MS
  if (raw === undefined || raw === '') return DEFAULT_SESSION_CACHE_IDLE_TTL_MS
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_SESSION_CACHE_IDLE_TTL_MS
}

export function estimateDerivedStateBytes(state: DerivedState): number {
  let bytes = 256 + state.system.length * 2
  for (const msg of state.body) {
    bytes += 64
    if (typeof msg.content === 'string') {
      bytes += msg.content.length * 2
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        bytes += 32
        if (part && typeof part === 'object') {
          const p = part as { text?: unknown; image_url?: { url?: unknown } }
          if (typeof p.text === 'string') bytes += p.text.length * 2
          if (typeof p.image_url?.url === 'string') bytes += p.image_url.url.length * 2
        }
      }
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const call of msg.tool_calls) {
        const fn = (call as { function?: { name?: string; arguments?: string }; name?: string; arguments?: string })
        const nameLen = fn.function?.name?.length ?? fn.name?.length ?? 0
        const argsLen = fn.function?.arguments?.length ?? fn.arguments?.length ?? 0
        bytes += ((call.id?.length ?? 0) + nameLen + argsLen) * 2 + 48
      }
    }
  }
  for (const entry of state.readyDetail.values()) {
    bytes += entry.detail.length * 2 + 48
  }
  for (const val of state.partialToolDetail.values()) {
    bytes += val.length * 2 + 32
  }
  return bytes
}

export class SessionCacheStore {
  private cache = new Map<string, SessionRecord>()
  private lastAccessAt = new Map<string, number>()
  private summaryCache = new Map<string, { scope: string; summary: SessionSummary }>()
  private derivedCache = new Map<
    string,
    {
      eventsRef: SessionEvent[]
      len: number
      lastSeq: number
      lastTs: number
      omitKey: string
      state: DerivedState
    }
  >()
  private compCache = new Map<
    string,
    { eventsRef: SessionEvent[]; len: number; lastSeq: number; lastTs: number; value: InputComposition }
  >()
  private cacheBytes = new Map<string, number>()
  private derivedCacheBytes = new Map<string, number>()
  private totalCacheBytes = 0
  private cacheHits = 0
  private cacheMisses = 0
  private summaryCacheHits = 0
  private summaryCacheMisses = 0
  private idleTimer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly opts: SessionCacheOptions) {}

  private idleTtlMs(): number {
    return resolveSessionCacheIdleTtlMs(this.opts.idleTtlMs)
  }

  private ensureIdleTimer(): void {
    if (this.idleTimer != null || this.cache.size === 0) return
    const ttl = this.idleTtlMs()
    if (ttl <= 0) return
    const sweepMs = this.opts.sweepIntervalMs ?? Math.min(60_000, Math.max(1_000, Math.floor(ttl / 4)))
    this.idleTimer = setInterval(() => {
      this.evictIdle()
    }, sweepMs)
    this.idleTimer.unref?.()
  }

  private stopIdleTimerIfEmpty(): void {
    if (this.cache.size > 0 || this.idleTimer == null) return
    clearInterval(this.idleTimer)
    this.idleTimer = null
  }

  dispose(): void {
    if (this.idleTimer != null) {
      clearInterval(this.idleTimer)
      this.idleTimer = null
    }
  }

  isPinned(id: string): boolean {
    return this.opts.isPinned(id)
  }

  has(id: string): boolean {
    return this.cache.has(id)
  }

  peek(id: string, now = Date.now()): SessionRecord | undefined {
    const hit = this.cache.get(id)
    if (hit) this.lastAccessAt.set(id, now)
    return hit
  }

  recordHit(): void {
    this.cacheHits += 1
  }

  recordMiss(): void {
    this.cacheMisses += 1
  }

  recordSummaryHit(): void {
    this.summaryCacheHits += 1
  }

  recordSummaryMiss(): void {
    this.summaryCacheMisses += 1
  }

  getCacheStats(): SessionCacheStats {
    return {
      size: this.cache.size,
      maxSize: sessionCacheMaxEntries(),
      hits: this.cacheHits,
      misses: this.cacheMisses,
    }
  }

  getSummaryCacheStats(): SessionCacheStats {
    return {
      size: this.summaryCache.size,
      maxSize: summaryCacheMaxEntries(),
      hits: this.summaryCacheHits,
      misses: this.summaryCacheMisses,
    }
  }

  getTotalCacheBytes(): number {
    return this.totalCacheBytes
  }

  getDerivedCacheBytes(id?: string): number {
    if (id !== undefined) return this.derivedCacheBytes.get(id) ?? 0
    let sum = 0
    for (const b of this.derivedCacheBytes.values()) sum += b
    return sum
  }

  getGaugeSnapshot(persistTimers: number) {
    return {
      cacheEntries: this.cache.size,
      cacheBytes: this.totalCacheBytes,
      summaryCacheEntries: this.summaryCache.size,
      persistTimers,
      derivedCacheSize: this.derivedCache.size,
    }
  }

  getSummary(id: string, explicitScope?: string): SessionSummary | undefined {
    const scope = explicitScope ?? this.opts.getSummaryScope()
    const hit = this.summaryCache.get(id)
    if (!hit || hit.scope !== scope) return undefined
    this.summaryCache.delete(id)
    this.summaryCache.set(id, hit)
    return hit.summary
  }

  setSummary(id: string, summary: SessionSummary, explicitScope?: string): void {
    const scope = explicitScope ?? this.opts.getSummaryScope()
    const clean = cloneSummary(summary)
    if (this.summaryCache.has(id)) {
      this.summaryCache.delete(id)
    } else if (this.summaryCache.size >= summaryCacheMaxEntries()) {
      const oldest = this.summaryCache.keys().next().value
      if (oldest !== undefined) this.summaryCache.delete(oldest)
    }
    this.summaryCache.set(id, { scope, summary: clean })
  }

  private updateDerivedBytes(id: string, bytes: number): void {
    const prev = this.derivedCacheBytes.get(id) ?? 0
    if (bytes <= 0) {
      this.derivedCacheBytes.delete(id)
    } else {
      this.derivedCacheBytes.set(id, bytes)
    }
    this.totalCacheBytes = Math.max(0, this.totalCacheBytes - prev + Math.max(0, bytes))
  }

  evictDerived(id: string): void {
    this.derivedCache.delete(id)
    this.updateDerivedBytes(id, 0)
    this.compCache.delete(id)
    this.summaryCache.delete(id)
  }

  deleteCompCache(id: string): void {
    this.compCache.delete(id)
  }

  delete(id: string): void {
    this.evictDerived(id)
    this.lastAccessAt.delete(id)
    if (!this.cache.has(id)) return
    this.cache.delete(id)
    const prev = this.cacheBytes.get(id) ?? 0
    this.cacheBytes.delete(id)
    this.totalCacheBytes = Math.max(0, this.totalCacheBytes - prev)
    this.stopIdleTimerIfEmpty()
  }

  private updateBytes(id: string, bytes: number): void {
    const prev = this.cacheBytes.get(id) ?? 0
    this.cacheBytes.set(id, bytes)
    this.totalCacheBytes = Math.max(0, this.totalCacheBytes - prev + bytes)
  }

  adjustBytes(id: string, delta: number): void {
    if (!this.cache.has(id) || delta === 0) return
    const prev = this.cacheBytes.get(id) ?? 0
    const next = Math.max(256, prev + delta)
    this.cacheBytes.set(id, next)
    this.totalCacheBytes = Math.max(0, this.totalCacheBytes - prev + next)
  }

  private preserveSummaryOnEvict(id: string, record: SessionRecord | undefined): void {
    const preservedSummary = this.summaryCache.get(id)
    this.delete(id)
    if (preservedSummary) {
      this.setSummary(id, preservedSummary.summary, preservedSummary.scope)
    } else if (record) {
      const ws = getRecordWindowState(record)
      const base = recordToSessionSummary(record)
      if (ws) {
        base.eventCount = ws.trimmedHeadCount + record.events.length
        if (ws.lastMessageAt > (base.lastMessageAt ?? 0)) base.lastMessageAt = ws.lastMessageAt
      }
      this.setSummary(id, base)
    }
  }

  evict(protectedId?: string): void {
    const maxEntries = sessionCacheMaxEntries()
    const maxBytes = sessionCacheMaxBytes()
    if (this.cache.size <= maxEntries && this.totalCacheBytes <= maxBytes) return
    for (const candidate of [...this.cache.keys()]) {
      if (candidate === protectedId) continue
      if (this.opts.isPinned(candidate)) continue
      const record = this.cache.get(candidate)
      this.preserveSummaryOnEvict(candidate, record)
      if (this.cache.size <= maxEntries && this.totalCacheBytes <= maxBytes) break
    }
  }

  /**
   * Evicts unpinned session cache entries idle for at least `idleTtlMs` (default 5 minutes),
   * preserving their lightweight summaries in `summaryCache`.
   */
  evictIdle(now = Date.now()): number {
    const ttl = this.idleTtlMs()
    if (ttl <= 0 || this.cache.size === 0) return 0
    let evicted = 0
    for (const candidate of [...this.cache.keys()]) {
      if (this.opts.isPinned(candidate)) continue
      const accessed = this.lastAccessAt.get(candidate) ?? 0
      if (now - accessed < ttl) continue
      const record = this.cache.get(candidate)
      this.preserveSummaryOnEvict(candidate, record)
      evicted += 1
    }
    this.stopIdleTimerIfEmpty()
    return evicted
  }

  set(id: string, record: SessionRecord, knownBytes?: number, now = Date.now()): void {
    const isHit = this.cache.has(id)
    if (isHit) {
      this.cache.delete(id)
    }
    this.cache.set(id, record)
    this.lastAccessAt.set(id, now)
    if (knownBytes !== undefined) {
      this.updateBytes(id, knownBytes)
    } else if (!isHit || !this.cacheBytes.has(id)) {
      this.updateBytes(id, estimateRecordBytes(record))
    }
    this.ensureIdleTimer()
    this.evict(id)
  }

  /**
   * Maintains a bounded sliding tail window (`WINDOW_MAX_EVENTS = 120`) in RAM for persisted
   * sessions and replaces >4KB historical persisted `tool/result.detail` strings with lightweight
   * `{ _truncated: true, bytes, seq }` placeholders recoverable transparently from SQLite.
   *
   * Must only be called AFTER events are durably persisted to SQLite.
   */
  compactWindow(id: string, opts: CompactWindowOptions = {}): boolean {
    const record = this.cache.get(id)
    if (!record) return false
    const maxEvents = Math.max(1, opts.maxEvents ?? WINDOW_MAX_EVENTS)
    const truncateThreshold = Math.max(0, opts.truncateBytes ?? RAM_TOOL_RESULT_TRUNCATE_BYTES)
    const keepRecentTail = Math.max(0, opts.keepRecentTail ?? 2)
    const maxPersistedSeq = opts.maxPersistedSeq ?? Number.POSITIVE_INFINITY
    const dirtySeqs = (record as SessionRecord & { [SESSION_DIRTY_SEQS]?: Set<number> })[SESSION_DIRTY_SEQS]

    let changed = false
    let state: SessionWindowState = getRecordWindowState(record) ?? {
      trimmedHeadCount: 0,
      windowStartSeq: record.events.find((e) => e.seq >= 0)?.seq ?? -1,
      truncatedDetailSeqs: new Set<number>(),
      firstEventAt: record.events[0]?.ts ?? 0,
      lastMessageAt: lastSpokenAt(record.events),
    }

    // 1. Replace bulky (>4KB) historical persisted tool/result.detail in RAM with lightweight placeholder.
    const truncatableLimit = Math.max(0, record.events.length - keepRecentTail)
    for (let i = 0; i < truncatableLimit; i += 1) {
      const ev = record.events[i]!
      if (ev.type !== 'tool/result') continue
      if (ev.partial) continue
      if (ev.seq < 0 || ev.seq > maxPersistedSeq) continue
      if (dirtySeqs?.has(ev.seq)) continue
      if (isTruncatedToolDetail(ev.detail) || typeof ev.detail !== 'string') continue
      const byteLen = Buffer.byteLength(ev.detail, 'utf8')
      if (byteLen <= truncateThreshold) continue
      const placeholder: TruncatedToolDetailPlaceholder = {
        _truncated: true,
        bytes: byteLen,
        seq: ev.seq,
      }
      // Replace the event slot with a shallow clone so in-memory stores or callers holding
      // the original event object never have their `detail` string mutated in place.
      record.events[i] = { ...ev, detail: placeholder } as unknown as SessionEvent
      state.truncatedDetailSeqs.add(ev.seq)
      changed = true
    }

    // 2. Keep a sliding tail window of at most `maxEvents` events in RAM.
    if (record.events.length > maxEvents) {
      const targetTrim = record.events.length - maxEvents
      let safeTrim = 0
      for (let i = 0; i < targetTrim; i += 1) {
        const ev = record.events[i]!
        if (ev.seq < 0 || ev.seq > maxPersistedSeq || dirtySeqs?.has(ev.seq)) break
        safeTrim += 1
      }
      if (safeTrim > 0) {
        const trimmed = record.events.slice(0, safeTrim)
        if (!state.firstEventAt && trimmed[0]?.ts) {
          state.firstEventAt = trimmed[0].ts
        }
        const trimmedLastMsg = lastSpokenAt(trimmed)
        if (trimmedLastMsg > state.lastMessageAt) {
          state.lastMessageAt = trimmedLastMsg
        }
        for (const ev of trimmed) {
          state.truncatedDetailSeqs.delete(ev.seq)
        }
        state.trimmedHeadCount += safeTrim
        record.events = record.events.slice(safeTrim)
        state.windowStartSeq = record.events.find((e) => e.seq >= 0)?.seq ?? -1
        changed = true
      }
    }

    if (changed) {
      setRecordWindowState(record, state)
      this.compCache.delete(id)
      this.updateBytes(id, estimateRecordBytes(record))
    }
    return changed
  }

  deriveMessages(id: string) {
    const record = this.cache.get(id)
    if (!record) throw new Error(`unknown session: ${id}`)
    const events = record.events
    const skipAll = record.config?.skipLlmImages === true
    const omit = skipAll ? events.map((event) => event.seq) : record.config?.omitImageSeqs
    const omitKey = skipAll ? '*' : omit?.length ? omit.join(',') : ''
    const last = events[events.length - 1]
    const lastSeq = last?.seq ?? -1
    const lastTs = last?.ts ?? 0
    const cached = this.derivedCache.get(id)

    if (
      cached &&
      cached.eventsRef === events &&
      cached.len === events.length &&
      cached.lastSeq === lastSeq &&
      cached.lastTs === lastTs &&
      cached.omitKey === omitKey
    ) {
      return finalizeDerivedMessages(cached.state)
    }

    // 增量投影快路径：沿用完整状态机（含 pending tool_calls / system/prompt / compact），仅扫描新增切片 O(delta)
    if (cached && cached.omitKey === omitKey && !skipAll) {
      if (cached.eventsRef === events && events.length > cached.len) {
        const delta = events.slice(cached.len)
        advanceDerivedState(cached.state, delta, new Set(omit))
        cached.len = events.length
        cached.lastSeq = lastSeq
        cached.lastTs = lastTs
        this.updateDerivedBytes(id, estimateDerivedStateBytes(cached.state))
        this.evict(id)
        return finalizeDerivedMessages(cached.state)
      }
      // Sliding tail window trim shifted `events` reference, advance by `seq > cached.lastSeq`
      if (cached.eventsRef !== events && cached.lastSeq >= 0) {
        const delta = events.filter((ev) => ev.seq > cached.lastSeq)
        if (delta.length > 0 || (events.length > 0 && lastSeq === cached.lastSeq)) {
          if (delta.length > 0) {
            advanceDerivedState(cached.state, delta, new Set(omit))
          }
          cached.eventsRef = events
          cached.len = events.length
          cached.lastSeq = lastSeq
          cached.lastTs = lastTs
          this.updateDerivedBytes(id, estimateDerivedStateBytes(cached.state))
          this.evict(id)
          return finalizeDerivedMessages(cached.state)
        }
      }
    }

    const state = createDerivedState()
    advanceDerivedState(state, events, new Set(omit))
    this.derivedCache.set(id, {
      eventsRef: events,
      len: events.length,
      lastSeq,
      lastTs,
      omitKey,
      state,
    })
    this.updateDerivedBytes(id, estimateDerivedStateBytes(state))
    this.evict(id)
    return finalizeDerivedMessages(state)
  }

  statInputComposition(id: string): InputComposition {
    const record = this.cache.get(id)
    if (!record) throw new Error(`unknown session: ${id}`)
    const events = record.events
    const last = events[events.length - 1]
    const lastSeq = last?.seq ?? -1
    const lastTs = last?.ts ?? 0
    const cached = this.compCache.get(id)
    if (
      cached &&
      cached.eventsRef === events &&
      cached.len === events.length &&
      cached.lastSeq === lastSeq &&
      cached.lastTs === lastTs
    ) {
      return cached.value
    }
    const value = statInputComposition(events)
    this.compCache.set(id, { eventsRef: events, len: events.length, lastSeq, lastTs, value })
    return value
  }
}
