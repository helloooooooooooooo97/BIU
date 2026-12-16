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
  STREAM_PERSIST_MS,
  dropTrailingTransientTextChunks,
  estimateEventBytes,
  findLastBeforeEnd,
  markDirtySeq,
  nextPersistedSeq,
  promoteTrailingTransientChunks,
} from './record-helpers.ts'
import type { SessionCacheStore } from './session-cache.ts'

export interface AppliedEventResult {
  storedEvent: SessionEvent
  wireEvent: SessionEvent | null
  persistMode: 'none' | 'schedule' | 'immediate'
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

  constructor(
    private readonly ctx: Context,
    private readonly cache: SessionCacheStore,
    private readonly callbacks: SessionEventPipelineCallbacks,
  ) {}

  get persistTimerCount(): number {
    return this.persistTimers.size
  }

  hasPersistTimer(id: string): boolean {
    return this.persistTimers.has(id)
  }

  private nextTransientSeq(): number {
    this.transientSeq -= 1
    return this.transientSeq
  }

  schedulePersist(id: string): void {
    if (this.persistTimers.has(id) || this.callbacks.isDisposed()) return
    const timer = setTimeout(() => {
      this.persistTimers.delete(id)
      if (this.callbacks.isDisposed()) return
      const record = this.cache.peek(id)
      if (record) {
        void this.callbacks.runWithObs('sessions:persist', () => this.callbacks.persist(record)).catch(() => undefined)
      }
    }, STREAM_PERSIST_MS)
    timer.unref?.()
    this.persistTimers.set(id, timer)
  }

  clearPersistTimer(id: string): void {
    const timer = this.persistTimers.get(id)
    if (timer == null) return
    clearTimeout(timer)
    this.persistTimers.delete(id)
  }

  flushAndDisposeTimers(): void {
    for (const [id, timer] of this.persistTimers) {
      clearTimeout(timer)
      const record = this.cache.peek(id)
      if (record) {
        void this.callbacks.runWithObs('sessions:persist', () => this.saveRecord(record)).catch(() => undefined)
      }
    }
    this.persistTimers.clear()
  }

  saveRecord(record: SessionRecord) {
    const hasTransient = record.events.some((event) => event.seq < 0)
    if (!hasTransient) return this.ctx.sessionStore.save(record)
    const clean: SessionRecord & { [SESSION_DIRTY_SEQS]?: Set<number> } = {
      ...record,
      events: record.events.filter((event) => event.seq >= 0),
    }
    const dirty = (record as SessionRecord & { [SESSION_DIRTY_SEQS]?: Set<number> })[SESSION_DIRTY_SEQS]
    if (dirty) clean[SESSION_DIRTY_SEQS] = dirty
    return this.ctx.sessionStore.save(clean)
  }

  publishDistributedInvalidation(sessionId: string): void {
    const rt = getRealtimePort(this.ctx)
    if (rt?.isDistributed !== true) return
    try {
      const p = rt.publish('biu:sessions:invalidate', { sessionId })
      if (p && typeof (p as Promise<void>).catch === 'function') {
        ;(p as Promise<void>).catch(() => undefined)
      }
    } catch {
      /* ignore realtime invalidation errors */
    }
  }

  applyEventToRecord(
    id: string,
    record: SessionRecord,
    body: SessionEventBody,
    now: number,
  ): AppliedEventResult {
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
        return { storedEvent: existing, wireEvent: existing, persistMode: 'schedule' }
      }
      return { storedEvent: event, wireEvent: event, persistMode: 'schedule' }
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
        return { storedEvent: existing, wireEvent, persistMode: 'schedule' }
      }
      return { storedEvent: event, wireEvent: event, persistMode: 'schedule' }
    }

    if (body.type === 'tool/result') {
      const existing = findLastBeforeEnd(record.events, (item) => item.type === 'tool/result' && item.id === body.id)
      if (existing && existing.type === 'tool/result') {
        const prevDetail = existing.detail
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
          persistMode: body.partial ? 'schedule' : 'immediate',
        }
      }
      return {
        storedEvent: event,
        wireEvent: event,
        persistMode: body.partial ? 'schedule' : 'immediate',
      }
    }

    if (body.type === 'system/prompt') {
      // system/prompt 动辄 10–50KB+，聊天 UI 不渲染，轨迹/调试面板按需通过 GET /api/agents/:id/events/:seq 读取；
      // 仅持久化到事件日志，不经 WS 广播。
      return { storedEvent: event, wireEvent: null, persistMode: 'immediate' }
    }

    return { storedEvent: event, wireEvent: event, persistMode: 'immediate' }
  }

  async append(id: string, body: SessionEventBody): Promise<SessionEvent> {
    const record = await this.callbacks.require(id)
    const { storedEvent, wireEvent, persistMode } = this.applyEventToRecord(id, record, body, Date.now())
    if (persistMode === 'schedule') {
      this.schedulePersist(id)
      if (wireEvent) this.ctx.emit('session/event', { sessionId: id, event: wireEvent })
    } else if (persistMode === 'immediate') {
      if (body.type === 'tool/result') {
        this.clearPersistTimer(id)
        await this.callbacks.persist(record)
        if (wireEvent) this.ctx.emit('session/event', { sessionId: id, event: wireEvent })
      } else {
        if (wireEvent) this.ctx.emit('session/event', { sessionId: id, event: wireEvent })
        this.clearPersistTimer(id)
        await this.callbacks.persist(record)
      }
    } else if (wireEvent) {
      this.ctx.emit('session/event', { sessionId: id, event: wireEvent })
    }
    return storedEvent
  }

  /**
   * 批量追加多条事件并在单次 SQLite 事务内落盘（避免并行 tool/call、tool/result 或回合收尾时产生 N 次串行写库）。
   */
  async appendBatch(id: string, bodies: readonly SessionEventBody[]): Promise<SessionEvent[]> {
    if (bodies.length === 0) return []
    if (bodies.length === 1) return [await this.append(id, bodies[0]!)]
    const record = await this.callbacks.require(id)
    const now = Date.now()
    const storedEvents: SessionEvent[] = []
    const wireEvents: SessionEvent[] = []
    let needsImmediate = false
    let needsSchedule = false
    for (const body of bodies) {
      const applied = this.applyEventToRecord(id, record, body, now)
      storedEvents.push(applied.storedEvent)
      if (applied.wireEvent) wireEvents.push(applied.wireEvent)
      if (applied.persistMode === 'immediate') needsImmediate = true
      else if (applied.persistMode === 'schedule') needsSchedule = true
    }
    if (needsImmediate) {
      this.clearPersistTimer(id)
      await this.callbacks.persist(record)
    } else if (needsSchedule) {
      this.schedulePersist(id)
    }
    for (const wireEvent of wireEvents) {
      this.ctx.emit('session/event', { sessionId: id, event: wireEvent })
    }
    return storedEvents
  }
}
