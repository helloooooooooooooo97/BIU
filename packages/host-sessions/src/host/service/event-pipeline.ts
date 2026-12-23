import type { Context } from 'cordis'
import { getRealtimePort } from '@biu/host-runtime/ports'
import {
  mergeContentEditFiles,
  type SessionEvent,
  type SessionEventBody,
  type SessionRecord,
} from '@biu/types/session'
import {
  SESSION_DIRTY_SEQS,
  SESSION_FORCE_REPLACE,
  SESSION_SUMMARY_SCOPE,
  SESSION_WINDOW_STATE,
  SESSION_WORKSPACE_ID,
  STREAM_PERSIST_MS,
  dropTrailingTransientTextChunks,
  estimateEventBytes,
  findLastBeforeEnd,
  markDirtySeq,
  nextPersistedSeq,
  promoteTrailingTransientChunks,
  type SessionWindowState,
} from './record-helpers.ts'
import type { SessionCacheStore } from './session-cache.ts'

export const DEFAULT_WRITE_BATCH_MS = 250
export const MAX_WRITE_BATCH_EVENTS = 32
export const DEFAULT_LONG_PARTIAL_THRESHOLD_MS = 10_000
export const DEFAULT_LONG_PARTIAL_CHECKPOINT_MS = 5_000

const BATCHABLE_EVENT_TYPES = new Set<string>([
  'tool/call',
  'tool/result',
  'step/start',
  'step/end',
  'assistant/message',
  'content/edits',
  'turn/start',
])

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback
}

/**
 * Write-behind micro-batch delay in ms (`BIU_SESSION_WRITE_BATCH_MS`, default 250ms; `0` disables batching).
 */
export function resolveWriteBatchMs(override?: number): number {
  if (override !== undefined && Number.isInteger(override) && override >= 0) return override
  return positiveIntEnv('BIU_SESSION_WRITE_BATCH_MS', DEFAULT_WRITE_BATCH_MS)
}

function isCrashSafetyBoundaryType(type: string): boolean {
  if (type === 'user/message' || type === 'turn/end' || type === 'error') return true
  if (type.includes('error') || type.includes('approval') || type.includes('permission')) return true
  return !BATCHABLE_EVENT_TYPES.has(type)
}

export interface AppliedEventResult {
  storedEvent: SessionEvent
  wireEvent: SessionEvent | null
  persistMode: 'none' | 'schedule' | 'batch' | 'immediate'
}

export interface SessionEventPipelineOptions {
  batchMs?: number
  maxBatchEvents?: number
  partialCheckpointThresholdMs?: number
  partialCheckpointIntervalMs?: number
}

export interface SessionEventPipelineCallbacks {
  isDisposed: () => boolean
  runWithObs: <T>(label: string, fn: () => T) => T
  require: (id: string) => Promise<SessionRecord>
  persist: (record: SessionRecord) => Promise<void>
}

export class SessionEventPipeline {
  private transientSeq = -1_000_000
  private persistTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private pendingBatchCount = new Map<string, number>()
  private flushInFlight = new Map<string, Promise<void>>()
  private partialStreamStartedAt = new Map<string, number>()
  private partialStreamLastCheckpointAt = new Map<string, number>()

  constructor(
    private readonly ctx: Context,
    private readonly cache: SessionCacheStore,
    private readonly callbacks: SessionEventPipelineCallbacks,
    private readonly options: SessionEventPipelineOptions = {},
  ) {}

  get persistTimerCount(): number {
    return this.persistTimers.size
  }

  hasPersistTimer(id: string): boolean {
    return this.persistTimers.has(id) || (this.pendingBatchCount.get(id) ?? 0) > 0 || this.flushInFlight.has(id)
  }

  hasPendingWrites(id: string): boolean {
    return (this.pendingBatchCount.get(id) ?? 0) > 0 || this.persistTimers.has(id) || this.flushInFlight.has(id)
  }

  pendingEventCount(id: string): number {
    return this.pendingBatchCount.get(id) ?? 0
  }

  private batchMs(): number {
    return resolveWriteBatchMs(this.options.batchMs)
  }

  private maxBatchEvents(): number {
    return this.options.maxBatchEvents ?? MAX_WRITE_BATCH_EVENTS
  }

  private partialCheckpointThresholdMs(): number {
    return (
      this.options.partialCheckpointThresholdMs ??
      positiveIntEnv('BIU_PARTIAL_CHECKPOINT_THRESHOLD_MS', DEFAULT_LONG_PARTIAL_THRESHOLD_MS)
    )
  }

  private partialCheckpointIntervalMs(): number {
    return (
      this.options.partialCheckpointIntervalMs ??
      positiveIntEnv('BIU_PARTIAL_CHECKPOINT_INTERVAL_MS', DEFAULT_LONG_PARTIAL_CHECKPOINT_MS)
    )
  }

  private nextTransientSeq(): number {
    this.transientSeq -= 1
    return this.transientSeq
  }

  private clearPartialStreamsForSession(id: string): void {
    const prefix = `${id}\0`
    for (const key of [...this.partialStreamStartedAt.keys()]) {
      if (key.startsWith(prefix)) {
        this.partialStreamStartedAt.delete(key)
        this.partialStreamLastCheckpointAt.delete(key)
      }
    }
  }

  schedulePersist(id: string, delayMs?: number): void {
    if (this.persistTimers.has(id) || this.callbacks.isDisposed()) return
    const waitMs = delayMs ?? (this.batchMs() > 0 ? this.batchMs() : STREAM_PERSIST_MS)
    const timer = setTimeout(() => {
      this.persistTimers.delete(id)
      if (this.callbacks.isDisposed()) return
      void this.flushNow(id).catch(() => undefined)
    }, waitMs)
    timer.unref?.()
    this.persistTimers.set(id, timer)
  }

  clearPersistTimer(id: string): void {
    const timer = this.persistTimers.get(id)
    if (timer != null) {
      clearTimeout(timer)
      this.persistTimers.delete(id)
    }
    this.pendingBatchCount.delete(id)
    this.clearPartialStreamsForSession(id)
  }

  /**
   * Immediately flushes any buffered write-behind events for `id` in a single transactional write.
   * Serializes concurrent flushes so read-after-write consistency is strictly preserved.
   */
  async flushNow(id: string): Promise<void> {
    const timer = this.persistTimers.get(id)
    if (timer != null) {
      clearTimeout(timer)
      this.persistTimers.delete(id)
    }

    const existing = this.flushInFlight.get(id)
    if (existing) {
      await existing
      if ((this.pendingBatchCount.get(id) ?? 0) === 0 && !this.persistTimers.has(id)) {
        return
      }
    }

    const runFlush = async () => {
      while (true) {
        const t = this.persistTimers.get(id)
        if (t != null) {
          clearTimeout(t)
          this.persistTimers.delete(id)
        }
        const record = this.cache.peek(id)
        this.pendingBatchCount.delete(id)
        if (!record) return
        await this.callbacks.runWithObs('sessions:persist', () => this.callbacks.persist(record))
        if ((this.pendingBatchCount.get(id) ?? 0) === 0) return
      }
    }

    const promise = runFlush().finally(() => {
      if (this.flushInFlight.get(id) === promise) {
        this.flushInFlight.delete(id)
      }
    })
    this.flushInFlight.set(id, promise)
    await promise
  }

  /** Flushes all sessions with pending write-behind buffers and awaits completion. */
  async flushAll(): Promise<void> {
    const ids = new Set<string>([
      ...this.persistTimers.keys(),
      ...this.pendingBatchCount.keys(),
      ...this.flushInFlight.keys(),
    ])
    for (const id of ids) {
      await this.flushNow(id)
    }
  }

  flushAndDisposeTimers(): void {
    const pendingIds = new Set<string>([...this.persistTimers.keys(), ...this.pendingBatchCount.keys()])
    for (const timer of this.persistTimers.values()) {
      clearTimeout(timer)
    }
    this.persistTimers.clear()
    this.pendingBatchCount.clear()
    this.partialStreamStartedAt.clear()
    this.partialStreamLastCheckpointAt.clear()
    for (const id of pendingIds) {
      const record = this.cache.peek(id)
      if (record) {
        void this.callbacks.runWithObs('sessions:persist', () => this.saveRecord(record)).catch(() => undefined)
      }
    }
    this.cache.dispose()
  }

  saveRecord(record: SessionRecord) {
    const hasTransient = record.events.some((event) => event.seq < 0)
    if (!hasTransient) return this.ctx.sessionStore.save(record)
    type RecordWithMeta = SessionRecord & {
      [SESSION_DIRTY_SEQS]?: Set<number>
      [SESSION_FORCE_REPLACE]?: boolean
      [SESSION_WORKSPACE_ID]?: string
      [SESSION_SUMMARY_SCOPE]?: string
      [SESSION_WINDOW_STATE]?: SessionWindowState
    }
    const src = record as RecordWithMeta
    const clean: RecordWithMeta = {
      ...record,
      events: record.events.filter((event) => event.seq >= 0),
    }
    if (src[SESSION_DIRTY_SEQS]) clean[SESSION_DIRTY_SEQS] = src[SESSION_DIRTY_SEQS]
    if (src[SESSION_FORCE_REPLACE]) clean[SESSION_FORCE_REPLACE] = src[SESSION_FORCE_REPLACE]
    if (src[SESSION_WORKSPACE_ID] !== undefined) clean[SESSION_WORKSPACE_ID] = src[SESSION_WORKSPACE_ID]
    if (src[SESSION_SUMMARY_SCOPE] !== undefined) clean[SESSION_SUMMARY_SCOPE] = src[SESSION_SUMMARY_SCOPE]
    if (src[SESSION_WINDOW_STATE]) clean[SESSION_WINDOW_STATE] = src[SESSION_WINDOW_STATE]
    return this.ctx.sessionStore.save(clean)
  }

  publishDistributedInvalidation(agentId: string): void {
    const rt = getRealtimePort(this.ctx)
    if (rt?.isDistributed !== true) return
    try {
      const p = rt.publish('biu:agents:invalidate', { agentId })
      if (p && typeof (p as Promise<void>).catch === 'function') {
        ;(p as Promise<void>).catch(() => undefined)
      }
    } catch {
      /* ignore realtime invalidation errors */
    }
  }

  private partialToolPersistMode(id: string, toolCallId: string, now: number): 'none' | 'batch' {
    const key = `${id}\0${toolCallId}`
    let startedAt = this.partialStreamStartedAt.get(key)
    if (startedAt === undefined) {
      startedAt = now
      this.partialStreamStartedAt.set(key, startedAt)
      return 'none'
    }
    const threshold = this.partialCheckpointThresholdMs()
    const interval = this.partialCheckpointIntervalMs()
    if (threshold > 0 && interval > 0 && now - startedAt >= threshold) {
      const lastCkpt = this.partialStreamLastCheckpointAt.get(key) ?? 0
      if (lastCkpt === 0 || now - lastCkpt >= interval) {
        this.partialStreamLastCheckpointAt.set(key, now)
        return 'batch'
      }
    }
    return 'none'
  }

  applyEventToRecord(
    id: string,
    record: SessionRecord,
    body: SessionEventBody,
    now: number,
  ): AppliedEventResult {
    const batchEnabled = this.batchMs() > 0

    // 流式 assistant/chunk 仅驻留内存并走 WS 推送，绝不每 400ms 触发跨库同步 SQLite 写入；
    // 同通道连续 chunk 在内存中原地合并，正文的瞬态 chunk 在 assistant/message 落盘时自动回收。
    if (body.type === 'assistant/chunk') {
      const last = record.events.at(-1)
      if (body.channel === 'reasoning') {
        if (last?.type === 'assistant/chunk' && last.channel === 'reasoning') {
          last.text += body.text
          last.ts = now
          markDirtySeq(record, last.seq)
          this.cache.adjustBytes(id, body.text.length * 2)
          this.cache.set(id, record)
          const wireEvent: SessionEvent = { ...body, seq: this.nextTransientSeq(), ts: now }
          return { storedEvent: last, wireEvent, persistMode: 'none' }
        }
        promoteTrailingTransientChunks(record)
        const event: SessionEvent = { ...body, seq: nextPersistedSeq(record.events), ts: now }
        record.events.push(event)
        this.cache.adjustBytes(id, estimateEventBytes(event))
        this.cache.set(id, record)
        return { storedEvent: event, wireEvent: event, persistMode: 'none' }
      }
      if (last?.type === 'assistant/chunk' && last.channel !== 'reasoning' && last.seq < 0) {
        last.text += body.text
        last.ts = now
        this.cache.adjustBytes(id, body.text.length * 2)
        this.cache.set(id, record)
        const wireEvent: SessionEvent = { ...body, seq: this.nextTransientSeq(), ts: now }
        return { storedEvent: last, wireEvent, persistMode: 'none' }
      }
      const event: SessionEvent = { ...body, seq: this.nextTransientSeq(), ts: now }
      record.events.push(event)
      this.cache.adjustBytes(id, estimateEventBytes(event))
      this.cache.set(id, record)
      return { storedEvent: event, wireEvent: event, persistMode: 'none' }
    }

    if (body.type === 'assistant/message') {
      const dropped = dropTrailingTransientTextChunks(record)
      if (dropped > 0) {
        this.cache.adjustBytes(id, -dropped)
        this.cache.evictDerived(id)
      }
    } else {
      promoteTrailingTransientChunks(record)
    }

    const event: SessionEvent = { ...body, seq: nextPersistedSeq(record.events), ts: now }
    record.events.push(event)
    this.cache.adjustBytes(id, estimateEventBytes(event))
    this.cache.set(id, record)

    if (body.type === 'content/edits') {
      const existing = findLastBeforeEnd(
        record.events,
        (item) => item.type === 'content/edits' && item.turn === body.turn,
      )
      if (existing && existing.type === 'content/edits') {
        const beforeBytes = estimateEventBytes(existing)
        existing.files = mergeContentEditFiles(existing.files, body.files)
        existing.ts = event.ts
        record.events.pop()
        markDirtySeq(record, existing.seq)
        this.cache.deleteCompCache(id)
        this.cache.adjustBytes(id, estimateEventBytes(existing) - beforeBytes - estimateEventBytes(event))
        return { storedEvent: existing, wireEvent: existing, persistMode: batchEnabled ? 'batch' : 'schedule' }
      }
      return { storedEvent: event, wireEvent: event, persistMode: batchEnabled ? 'batch' : 'schedule' }
    }

    if (body.type === 'tool/call') {
      const existing = findLastBeforeEnd(record.events, (item) => item.type === 'tool/call' && item.id === body.id)
      if (existing && existing.type === 'tool/call') {
        const prevArgs = existing.arguments
        const beforeBytes = estimateEventBytes(existing)
        existing.name = body.name || existing.name
        existing.arguments = body.arguments
        existing.ts = event.ts
        if (body.partial) existing.partial = true
        else delete existing.partial
        record.events.pop()
        markDirtySeq(record, existing.seq)
        this.cache.deleteCompCache(id)
        this.cache.adjustBytes(id, estimateEventBytes(existing) - beforeBytes - estimateEventBytes(event))
        const wireEvent: SessionEvent =
          body.partial && prevArgs.length > 0 && body.arguments.startsWith(prevArgs)
            ? { ...existing, arguments: '', argumentsDelta: body.arguments.slice(prevArgs.length) }
            : existing
        return { storedEvent: existing, wireEvent, persistMode: batchEnabled ? 'batch' : 'schedule' }
      }
      return { storedEvent: event, wireEvent: event, persistMode: batchEnabled ? 'batch' : 'schedule' }
    }

    if (body.type === 'tool/result') {
      const streamKey = `${id}\0${body.id}`
      if (!body.partial) {
        this.partialStreamStartedAt.delete(streamKey)
        this.partialStreamLastCheckpointAt.delete(streamKey)
      }
      const persistMode: AppliedEventResult['persistMode'] = body.partial
        ? this.partialToolPersistMode(id, body.id, now)
        : batchEnabled
          ? 'batch'
          : 'immediate'

      const existing = findLastBeforeEnd(record.events, (item) => item.type === 'tool/result' && item.id === body.id)
      if (existing && existing.type === 'tool/result') {
        const prevDetail = typeof existing.detail === 'string' ? existing.detail : ''
        const beforeBytes = estimateEventBytes(existing)
        existing.name = body.name || existing.name
        existing.ok = body.ok
        existing.detail = body.detail
        existing.ts = event.ts
        if (body.partial) existing.partial = true
        else delete existing.partial
        record.events.pop()
        markDirtySeq(record, existing.seq)
        this.cache.evictDerived(id)
        this.cache.adjustBytes(id, estimateEventBytes(existing) - beforeBytes - estimateEventBytes(event))
        const wireEvent: SessionEvent =
          body.partial && prevDetail.length > 0 && body.detail.startsWith(prevDetail)
            ? { ...existing, detail: '', detailDelta: body.detail.slice(prevDetail.length) }
            : existing
        return {
          storedEvent: existing,
          wireEvent,
          persistMode,
        }
      }
      return {
        storedEvent: event,
        wireEvent: event,
        persistMode,
      }
    }

    if (body.type === 'system/prompt') {
      // system/prompt 动辄 10–50KB+，聊天 UI 不渲染，轨迹/调试面板按需通过 GET /api/agents/:id/events/:seq 读取；
      // 仅持久化到事件日志，不经 WS 广播。
      return { storedEvent: event, wireEvent: null, persistMode: 'immediate' }
    }

    if (batchEnabled && !isCrashSafetyBoundaryType(body.type)) {
      return { storedEvent: event, wireEvent: event, persistMode: 'batch' }
    }

    return { storedEvent: event, wireEvent: event, persistMode: 'immediate' }
  }

  private async enqueueBatchedPersist(id: string, addedCount: number): Promise<void> {
    const nextCount = (this.pendingBatchCount.get(id) ?? 0) + Math.max(1, addedCount)
    this.pendingBatchCount.set(id, nextCount)
    if (nextCount >= this.maxBatchEvents()) {
      await this.flushNow(id)
      return
    }
    this.schedulePersist(id, this.batchMs())
  }

  async append(id: string, body: SessionEventBody): Promise<SessionEvent> {
    const record = this.cache.peek(id) ?? (await this.callbacks.require(id))
    const { storedEvent, wireEvent, persistMode } = this.applyEventToRecord(id, record, body, Date.now())
    if (persistMode === 'batch') {
      if (wireEvent) this.ctx.emit('agent/event', { agentId: id, event: wireEvent })
      await this.enqueueBatchedPersist(id, 1)
    } else if (persistMode === 'schedule') {
      this.pendingBatchCount.set(id, (this.pendingBatchCount.get(id) ?? 0) + 1)
      this.schedulePersist(id, STREAM_PERSIST_MS)
      if (wireEvent) this.ctx.emit('agent/event', { agentId: id, event: wireEvent })
    } else if (persistMode === 'immediate') {
      if (body.type === 'tool/result') {
        await this.flushNow(id)
        if (wireEvent) this.ctx.emit('agent/event', { agentId: id, event: wireEvent })
      } else {
        if (wireEvent) this.ctx.emit('agent/event', { agentId: id, event: wireEvent })
        await this.flushNow(id)
      }
    } else if (wireEvent) {
      this.ctx.emit('agent/event', { agentId: id, event: wireEvent })
    }
    return storedEvent
  }

  /**
   * 批量追加多条事件并在单次 SQLite 事务内落盘（避免并行 tool/call、tool/result 或回合收尾时产生 N 次串行写库）。
   */
  async appendBatch(id: string, bodies: readonly SessionEventBody[]): Promise<SessionEvent[]> {
    if (bodies.length === 0) return []
    if (bodies.length === 1) return [await this.append(id, bodies[0]!)]
    const record = this.cache.peek(id) ?? (await this.callbacks.require(id))
    const now = Date.now()
    const storedEvents: SessionEvent[] = []
    const wireEvents: SessionEvent[] = []
    let needsImmediate = false
    let needsSchedule = false
    let batchedCount = 0
    for (const body of bodies) {
      const applied = this.applyEventToRecord(id, record, body, now)
      storedEvents.push(applied.storedEvent)
      if (applied.wireEvent) wireEvents.push(applied.wireEvent)
      if (applied.persistMode === 'immediate') needsImmediate = true
      else if (applied.persistMode === 'batch') batchedCount += 1
      else if (applied.persistMode === 'schedule') needsSchedule = true
    }
    if (needsImmediate || batchedCount > 0) {
      await this.flushNow(id)
    } else if (needsSchedule) {
      this.pendingBatchCount.set(id, (this.pendingBatchCount.get(id) ?? 0) + 1)
      this.schedulePersist(id, STREAM_PERSIST_MS)
    }
    for (const wireEvent of wireEvents) {
      this.ctx.emit('agent/event', { agentId: id, event: wireEvent })
    }
    return storedEvents
  }
}
