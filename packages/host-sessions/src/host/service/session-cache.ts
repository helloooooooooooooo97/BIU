import type { SessionEvent, SessionRecord, SessionSummary } from '@biu/types/session'
import {
  advanceDerivedState,
  createDerivedState,
  finalizeDerivedMessages,
  type DerivedState,
} from '../derive-messages.ts'
import { recordToSessionSummary } from '../session-summary.ts'
import { statInputComposition, type InputComposition } from './context-budget.ts'
import {
  cloneSummary,
  estimateRecordBytes,
  sessionCacheMaxBytes,
  sessionCacheMaxEntries,
  summaryCacheMaxEntries,
  type SessionCacheStats,
} from './record-helpers.ts'

export interface SessionCacheOptions {
  getSummaryScope: () => string
  isPinned: (id: string) => boolean
}

export class SessionCacheStore {
  private cache = new Map<string, SessionRecord>()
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
  private totalCacheBytes = 0
  private cacheHits = 0
  private cacheMisses = 0
  private summaryCacheHits = 0
  private summaryCacheMisses = 0

  constructor(private readonly opts: SessionCacheOptions) {}

  has(id: string): boolean {
    return this.cache.has(id)
  }

  peek(id: string): SessionRecord | undefined {
    return this.cache.get(id)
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

  evictDerived(id: string): void {
    this.derivedCache.delete(id)
    this.compCache.delete(id)
    this.summaryCache.delete(id)
  }

  deleteCompCache(id: string): void {
    this.compCache.delete(id)
  }

  delete(id: string): void {
    this.evictDerived(id)
    if (!this.cache.has(id)) return
    this.cache.delete(id)
    const prev = this.cacheBytes.get(id) ?? 0
    this.cacheBytes.delete(id)
    this.totalCacheBytes = Math.max(0, this.totalCacheBytes - prev)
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

  evict(protectedId?: string): void {
    const maxEntries = sessionCacheMaxEntries()
    const maxBytes = sessionCacheMaxBytes()
    if (this.cache.size <= maxEntries && this.totalCacheBytes <= maxBytes) return
    for (const candidate of this.cache.keys()) {
      if (candidate === protectedId) continue
      if (this.opts.isPinned(candidate)) continue
      const record = this.cache.get(candidate)
      const preservedSummary = this.summaryCache.get(candidate)
      this.delete(candidate)
      if (preservedSummary) {
        this.setSummary(candidate, preservedSummary.summary, preservedSummary.scope)
      } else if (record) {
        this.setSummary(candidate, recordToSessionSummary(record))
      }
      if (this.cache.size <= maxEntries && this.totalCacheBytes <= maxBytes) break
    }
  }

  set(id: string, record: SessionRecord, knownBytes?: number): void {
    const isHit = this.cache.has(id)
    if (isHit) {
      this.cache.delete(id)
    }
    this.cache.set(id, record)
    if (knownBytes !== undefined) {
      this.updateBytes(id, knownBytes)
    } else if (!isHit || !this.cacheBytes.has(id)) {
      this.updateBytes(id, estimateRecordBytes(record))
    }
    this.evict(id)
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
    if (
      cached &&
      cached.eventsRef === events &&
      cached.omitKey === omitKey &&
      events.length > cached.len &&
      !skipAll
    ) {
      const delta = events.slice(cached.len)
      advanceDerivedState(cached.state, delta, new Set(omit))
      cached.len = events.length
      cached.lastSeq = lastSeq
      cached.lastTs = lastTs
      return finalizeDerivedMessages(cached.state)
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
