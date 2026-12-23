import type { Context } from 'cordis'
import {
  currentAgentId,
  currentAgentTokenContext,
  currentPromptLocale,
  currentRequestWorkspaceId,
  normalizePromptLocale,
  runWithAgent,
} from '@biu/host-runtime/data-paths'
import { getDatabasePort, type SqlDriverPort } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { allocateRecordId, type CollectionListPageQuery } from '@biu/type-file-system'
import {
  SESSION_FORMAT_VERSION,
  mergeSessionConfig,
  nameFromSessionMascot,
  normalizeSessionConfig,
  type SessionConfig,
  type SessionEvent,
  type SessionRecord,
  type SessionSummary,
} from '@biu/types/session'
import {
  ensureSessionMascot,
  isSessionMascot,
  mascotFromSessionId,
  pickSessionMascot,
  type SessionMascot as AssignedMascot,
} from '../session-mascot.ts'
import { buildSessionSummary, recordToSessionSummary } from '../session-summary.ts'
import { queryAgentsListPageAsync } from '../sessions-collection.ts'
import { forkSessionTitle } from './context-budget.ts'
import type { SessionEventPipeline } from './event-pipeline.ts'
import {
  WINDOW_MAX_EVENTS,
  cloneSummary,
  estimateRecordBytes,
  getRecordSummaryScope,
  getRecordWindowState,
  getRecordWorkspaceId,
  isRecordCompactedInRam,
  isTruncatedToolDetail,
  markForceReplace,
  resolveCloudProject,
  resolveHostProject,
  setRecordWorkspaceCache,
  type SessionConfigPatch,
  type SessionEventsSlice,
  type SessionMeta,
  type SessionTailResult,
} from './record-helpers.ts'
import type { SessionCacheStore } from './session-cache.ts'
import type { SessionVisibilityController } from './workspace-visibility.ts'

export interface SessionLifecycleDeps {
  cacheStore: SessionCacheStore
  eventPipeline: SessionEventPipeline
  visibility: SessionVisibilityController
  healOpenTurnsOnLoad: (record: SessionRecord) => Promise<SessionRecord>
}

export class SessionLifecycleController {
  private defaultSessionPromise: Promise<string> | null = null

  constructor(
    private readonly ctx: Context,
    private readonly deps: SessionLifecycleDeps,
  ) {}

  private async resolveAndCacheRecordScope(record: SessionRecord): Promise<string> {
    const reqWs = currentRequestWorkspaceId().trim()
    const cachedScope = getRecordSummaryScope(record)
    const cachedWs = getRecordWorkspaceId(record)
    if (cachedScope !== undefined && (!reqWs || cachedWs === reqWs)) {
      return cachedScope
    }
    const scope = await this.deps.visibility.summaryCacheScopeKeyAsync()
    const wsId = reqWs || (scope.split('\0')[0] ?? '')
    setRecordWorkspaceCache(record, wsId, scope)
    return scope
  }

  private buildSummaryWithWindowState(record: SessionRecord, updatedAt?: number): SessionSummary {
    const summary = recordToSessionSummary(record, updatedAt)
    const ws = getRecordWindowState(record)
    if (ws) {
      summary.eventCount = ws.trimmedHeadCount + record.events.length
      if (ws.lastMessageAt > (summary.lastMessageAt ?? 0)) {
        summary.lastMessageAt = ws.lastMessageAt
      }
    }
    return summary
  }

  async persist(record: SessionRecord): Promise<void> {
    const scope = await this.resolveAndCacheRecordScope(record)
    this.deps.cacheStore.set(record.id, record)
    await this.deps.eventPipeline.saveRecord(record)
    const stamped = Number((record as { updatedAt?: number }).updatedAt)
    const updatedAt = Number.isFinite(stamped) && stamped > 0 ? stamped : Date.now()
    this.deps.cacheStore.setSummary(record.id, this.buildSummaryWithWindowState(record, updatedAt), scope)
    if (this.deps.cacheStore.isPinned(record.id) || record.events.length > WINDOW_MAX_EVENTS) {
      this.deps.cacheStore.compactWindow(record.id)
    }
    this.deps.eventPipeline.publishDistributedInvalidation(record.id)
  }

  private async collectUsedMascots(): Promise<AssignedMascot[]> {
    const items = await this.ctx.sessionStore.listSummaries(
      await this.deps.visibility.workspaceSummaryFilterAsync(),
    )
    const used: AssignedMascot[] = []
    for (const item of items) {
      if (item.mascot && isSessionMascot(item.mascot)) used.push(item.mascot)
    }
    return used
  }

  private async resolveSpawnLineage(
    targetId: string,
    config?: SessionConfig,
  ): Promise<{ spawnedBy?: string; spawnDepth?: number }> {
    const explicitSpawnedBy = typeof config?.spawnedBy === 'string' ? config.spawnedBy.trim() : ''
    const callerTokenCtx = currentAgentTokenContext()
    const callerId = callerTokenCtx?.callerAgentId?.trim() || currentAgentId()?.trim() || ''
    const spawnedBy =
      explicitSpawnedBy && explicitSpawnedBy !== targetId
        ? explicitSpawnedBy
        : callerId && callerId !== targetId
          ? callerId
          : ''
    if (!spawnedBy) return {}

    let spawnDepth =
      typeof config?.spawnDepth === 'number' && Number.isInteger(config.spawnDepth) && config.spawnDepth >= 0
        ? config.spawnDepth
        : undefined
    if (spawnDepth === undefined) {
      let parentDepth: number | undefined =
        callerTokenCtx && callerTokenCtx.callerAgentId?.trim() === spawnedBy
          ? callerTokenCtx.spawnDepth
          : undefined
      if (parentDepth === undefined) {
        const parentSummary = this.peekSummary(spawnedBy) ?? (await this.peekSummaryAsync(spawnedBy))
        parentDepth = parentSummary?.config?.spawnDepth
      }
      spawnDepth =
        typeof parentDepth === 'number' && Number.isFinite(parentDepth) && parentDepth >= 0
          ? Math.floor(parentDepth) + 1
          : 1
    }
    return { spawnedBy, spawnDepth }
  }

  private async touchSessionActor(recordId: string, spawnedBy?: string): Promise<void> {
    const db = getDatabasePort(this.ctx)
    if (!db?.touchActor) return
    const activeCaller = currentAgentTokenContext()?.callerAgentId?.trim() || currentAgentId()?.trim() || ''
    if (spawnedBy && !activeCaller) {
      await runWithAgent(spawnedBy, () => db.touchActor!('/agents', recordId))
      return
    }
    await db.touchActor('/agents', recordId)
  }

  async create(
    id: string = allocateRecordId(),
    opts: { title?: string; config?: SessionConfig; locale?: string } = {},
  ): Promise<SessionRecord> {
    const normalizedLocale =
      normalizePromptLocale(opts.locale) ??
      normalizePromptLocale(opts.config?.locale) ??
      currentPromptLocale()
    const used = await this.collectUsedMascots()
    const mascot = pickSessionMascot(id, used)
    const title = opts.title?.trim() || nameFromSessionMascot(mascot, normalizedLocale ?? opts.locale)
    const now = Date.now()
    const lineage = await this.resolveSpawnLineage(id, opts.config)
    const seeded = normalizeSessionConfig({
      ...(opts.config ?? {}),
      ...(lineage.spawnedBy ? { spawnedBy: lineage.spawnedBy } : {}),
      ...(lineage.spawnDepth !== undefined ? { spawnDepth: lineage.spawnDepth } : {}),
      ...(normalizedLocale ? { locale: normalizedLocale } : {}),
      title,
      createdAt: Number(opts.config?.createdAt) > 0 ? opts.config?.createdAt : now,
    })
    const record: SessionRecord = {
      id,
      version: SESSION_FORMAT_VERSION,
      events: [{ type: 'session/open', version: SESSION_FORMAT_VERSION, seq: 0, ts: now }],
      mascot,
      ...(seeded ? { config: seeded } : {}),
    }
    await this.persist(record)
    await this.deps.visibility.attachSessionAsync(record.id)
    await this.touchSessionActor(record.id, seeded?.spawnedBy)
    return record
  }

  /** 会话列表为空时补一条；并发刷新共用同一次创建，避免首屏产生多个默认会话。 */
  async ensureDefaultSession(): Promise<string> {
    if (!this.defaultSessionPromise) {
      this.defaultSessionPromise = (async () => {
        const existing = await this.ctx.sessionStore.list()
        if (existing[0]) return existing[0]
        return (await this.create()).id
      })()
    }
    const pending = this.defaultSessionPromise
    try {
      return await pending
    } finally {
      if (this.defaultSessionPromise === pending) this.defaultSessionPromise = null
    }
  }

  async get(id: string): Promise<SessionRecord | undefined> {
    if (this.deps.eventPipeline.hasPendingWrites(id)) {
      await this.deps.eventPipeline.flushNow(id)
    }
    const hit = this.deps.cacheStore.peek(id)
    if (hit && !isRecordCompactedInRam(hit)) {
      this.deps.cacheStore.recordHit()
      this.deps.cacheStore.set(id, hit)
      return hit
    }
    if (hit && isRecordCompactedInRam(hit)) {
      // Transparently hydrate full history from SQLite when full record is explicitly requested.
      const loaded = await this.ctx.sessionStore.load(id)
      if (!loaded) return hit
      const trailingTransient = hit.events.filter((ev) => ev.seq < 0)
      if (trailingTransient.length > 0) {
        loaded.events.push(...trailingTransient)
      }
      const cachedScope = getRecordSummaryScope(hit)
      const cachedWs = getRecordWorkspaceId(hit)
      if (cachedScope !== undefined && cachedWs !== undefined) {
        setRecordWorkspaceCache(loaded, cachedWs, cachedScope)
      }
      loaded.mascot =
        loaded.mascot && isSessionMascot(loaded.mascot)
          ? ensureSessionMascot(loaded.id, loaded.mascot)
          : mascotFromSessionId(loaded.id)
      this.deps.cacheStore.recordHit()
      this.deps.cacheStore.set(id, loaded, estimateRecordBytes(loaded))
      return loaded
    }
    this.deps.cacheStore.recordMiss()
    const loaded = await this.ctx.sessionStore.load(id)
    if (!loaded) return loaded
    loaded.mascot =
      loaded.mascot && isSessionMascot(loaded.mascot)
        ? ensureSessionMascot(loaded.id, loaded.mascot)
        : mascotFromSessionId(loaded.id)
    await this.resolveAndCacheRecordScope(loaded)
    const healed = await this.deps.healOpenTurnsOnLoad(loaded)
    this.deps.cacheStore.set(id, healed)
    await this.deps.visibility.attachSessionAsync(id)
    return healed
  }

  /** Lightweight metadata-only read (`agents` row / summary cache; zero `events` table reads). */
  async getMeta(id: string): Promise<SessionMeta | undefined> {
    const hit = this.deps.cacheStore.peek(id)
    if (hit) {
      const summary = this.buildSummaryWithWindowState(hit)
      return {
        id: hit.id,
        version: hit.version,
        eventCount: summary.eventCount,
        updatedAt: summary.updatedAt,
        ...(summary.lastMessageAt ? { lastMessageAt: summary.lastMessageAt } : {}),
        ...(summary.title ? { title: summary.title } : {}),
        ...(hit.project ? { project: { ...hit.project } } : {}),
        ...(hit.mascot ? { mascot: { ...hit.mascot } } : {}),
        ...(hit.config ? { config: { ...hit.config } } : {}),
      }
    }
    const scope = await this.deps.visibility.summaryCacheScopeKeyAsync()
    const cachedSummary = this.deps.cacheStore.getSummary(id, scope)
    if (cachedSummary) {
      const clean = cloneSummary(cachedSummary)
      return {
        id: clean.id,
        version: clean.version,
        eventCount: clean.eventCount,
        updatedAt: clean.updatedAt,
        ...(clean.lastMessageAt ? { lastMessageAt: clean.lastMessageAt } : {}),
        ...(clean.title ? { title: clean.title } : {}),
        ...(clean.project ? { project: clean.project } : {}),
        ...(clean.mascot ? { mascot: clean.mascot } : {}),
        ...(clean.config ? { config: clean.config } : {}),
      }
    }
    const store = this.ctx.sessionStore as { loadMeta?: (id: string) => Promise<SessionMeta | undefined> }
    if (typeof store.loadMeta === 'function') {
      return store.loadMeta(id)
    }
    const summary = await this.peekSummaryAsync(id)
    if (!summary) return undefined
    return {
      id: summary.id,
      version: summary.version,
      eventCount: summary.eventCount,
      updatedAt: summary.updatedAt,
      ...(summary.lastMessageAt ? { lastMessageAt: summary.lastMessageAt } : {}),
      ...(summary.title ? { title: summary.title } : {}),
      ...(summary.project ? { project: summary.project } : {}),
      ...(summary.mascot ? { mascot: summary.mascot } : {}),
      ...(summary.config ? { config: summary.config } : {}),
    }
  }

  /** Lightweight sliding tail read (`limit` most recent events without hydrating full history). */
  async getTail(id: string, limit = WINDOW_MAX_EVENTS): Promise<SessionTailResult | undefined> {
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(Number(limit) || WINDOW_MAX_EVENTS)))
    if (this.deps.eventPipeline.hasPendingWrites(id)) {
      await this.deps.eventPipeline.flushNow(id)
    }
    const hit = this.deps.cacheStore.peek(id)
    if (hit) {
      const ws = getRecordWindowState(hit)
      const trimmedHead = ws?.trimmedHeadCount ?? 0
      const canServeFromRam = trimmedHead === 0 || hit.events.length >= safeLimit
      if (canServeFromRam) {
        const start = Math.max(0, hit.events.length - safeLimit)
        const slice = hit.events.slice(start)
        const hasTruncated = slice.some(
          (ev) => ev.type === 'tool/result' && isTruncatedToolDetail(ev.detail),
        )
        if (!hasTruncated) {
          this.deps.cacheStore.recordHit()
          const summary = this.buildSummaryWithWindowState(hit)
          const totalEvents = trimmedHead + hit.events.length
          const latestSeq = hit.events.reduce((max, ev) => (ev.seq >= 0 && ev.seq > max ? ev.seq : max), -1)
          return {
            meta: {
              id: hit.id,
              version: hit.version,
              eventCount: totalEvents,
              updatedAt: summary.updatedAt,
              ...(summary.lastMessageAt ? { lastMessageAt: summary.lastMessageAt } : {}),
              ...(summary.title ? { title: summary.title } : {}),
              ...(hit.project ? { project: { ...hit.project } } : {}),
              ...(hit.mascot ? { mascot: { ...hit.mascot } } : {}),
              ...(hit.config ? { config: { ...hit.config } } : {}),
            },
            events: slice,
            totalEvents,
            latestSeq,
            hasMore: trimmedHead > 0 || start > 0,
          }
        }
      }
    }
    const store = this.ctx.sessionStore as {
      loadTail?: (id: string, limit?: number) => Promise<SessionTailResult | undefined>
    }
    if (typeof store.loadTail === 'function') {
      if (!hit) this.deps.cacheStore.recordMiss()
      return store.loadTail(id, safeLimit)
    }
    const loaded = await this.get(id)
    if (!loaded) return undefined
    const summary = this.buildSummaryWithWindowState(loaded)
    const start = Math.max(0, loaded.events.length - safeLimit)
    const slice = loaded.events.slice(start)
    const latestSeq = loaded.events.reduce((max, ev) => (ev.seq >= 0 && ev.seq > max ? ev.seq : max), -1)
    return {
      meta: {
        id: loaded.id,
        version: loaded.version,
        eventCount: loaded.events.length,
        updatedAt: summary.updatedAt,
        ...(summary.lastMessageAt ? { lastMessageAt: summary.lastMessageAt } : {}),
        ...(summary.title ? { title: summary.title } : {}),
        ...(loaded.project ? { project: { ...loaded.project } } : {}),
        ...(loaded.mascot ? { mascot: { ...loaded.mascot } } : {}),
        ...(loaded.config ? { config: { ...loaded.config } } : {}),
      },
      events: slice,
      totalEvents: loaded.events.length,
      latestSeq,
      hasMore: start > 0,
    }
  }

  async require(id: string): Promise<SessionRecord> {
    const record = await this.get(id)
    if (!record) throw new Error(`unknown session: ${id}`)
    return record
  }

  /** 精确读取单条历史事件：命中缓存走内存，未命中或已在 RAM 截断则按索引查单行 SQLite，避免全量解析整条会话。 */
  async getEvent(id: string, seq: number): Promise<SessionEvent | undefined> {
    if (this.deps.eventPipeline.hasPendingWrites(id)) {
      await this.deps.eventPipeline.flushNow(id)
    }
    const hit = this.deps.cacheStore.peek(id)
    if (hit) {
      const found = hit.events.find((event) => event.seq === seq)
      if (found && !(found.type === 'tool/result' && isTruncatedToolDetail(found.detail))) {
        this.deps.cacheStore.recordHit()
        return found
      }
      // If event is absent only because of sliding window trim, or its detail was truncated in RAM, hydrate single row from SQLite.
      const ws = getRecordWindowState(hit)
      const needsHydrate =
        (found !== undefined && found.type === 'tool/result' && isTruncatedToolDetail(found.detail)) ||
        (found === undefined && Boolean(ws && ws.trimmedHeadCount > 0 && seq < ws.windowStartSeq))
      if (!needsHydrate) {
        this.deps.cacheStore.recordHit()
        return undefined
      }
      if (typeof this.ctx.sessionStore.loadEvent === 'function') {
        return this.ctx.sessionStore.loadEvent(id, seq)
      }
    }
    if (typeof this.ctx.sessionStore.loadEvent === 'function') {
      this.deps.cacheStore.recordMiss()
      return this.ctx.sessionStore.loadEvent(id, seq)
    }
    const loaded = await this.get(id)
    return loaded?.events.find((event) => event.seq === seq)
  }

  /**
   * 增量拉取 `seq > afterSeq` 的事件切片 + 轻量元信息（不加载全部 100 轮历史）。
   * 命中内存缓存直接从尾部切片；未命中或跨越滑动窗口头端时优先走 SQLite `(agent_id, seq)` 索引范围扫描。
   */
  async getEventsAfter(id: string, afterSeq: number): Promise<SessionEventsSlice | undefined> {
    if (this.deps.eventPipeline.hasPendingWrites(id)) {
      await this.deps.eventPipeline.flushNow(id)
    }
    const hit = this.deps.cacheStore.peek(id)
    if (hit) {
      const ws = getRecordWindowState(hit)
      const trimmedHead = ws?.trimmedHeadCount ?? 0
      const spansTrimmed = trimmedHead > 0 && afterSeq < (ws?.windowStartSeq ?? 0) - 1
      if (!spansTrimmed) {
        const { events, ...meta } = hit
        const filtered: SessionEvent[] = []
        let latestSeq = -1
        let hasTruncated = false
        for (let i = events.length - 1; i >= 0; i -= 1) {
          const ev = events[i]!
          if (ev.seq >= 0 && ev.seq > latestSeq) latestSeq = ev.seq
          if (ev.seq > afterSeq) {
            if (ev.type === 'tool/result' && isTruncatedToolDetail(ev.detail)) {
              hasTruncated = true
              break
            }
            filtered.push(ev)
          } else if (ev.seq >= 0 && ev.seq <= afterSeq) {
            break
          }
        }
        if (!hasTruncated) {
          this.deps.cacheStore.recordHit()
          filtered.reverse()
          return { meta, events: filtered, totalEvents: trimmedHead + events.length, latestSeq }
        }
      }
      if (typeof this.ctx.sessionStore.loadEventsAfter === 'function') {
        return this.ctx.sessionStore.loadEventsAfter(id, afterSeq)
      }
    }
    if (typeof this.ctx.sessionStore.loadEventsAfter === 'function') {
      this.deps.cacheStore.recordMiss()
      return this.ctx.sessionStore.loadEventsAfter(id, afterSeq)
    }
    const loaded = await this.get(id)
    if (!loaded) return undefined
    const { events, ...meta } = loaded
    const filtered = events.filter((ev) => ev.seq > afterSeq)
    const latestSeq = events.reduce((max, ev) => (ev.seq >= 0 && ev.seq > max ? ev.seq : max), -1)
    return { meta, events: filtered, totalEvents: events.length, latestSeq }
  }

  /** 用来自受信任同步端的完整记录替换本地缓存与持久化副本。 */
  async replace(record: SessionRecord): Promise<SessionRecord> {
    this.deps.eventPipeline.clearPersistTimer(record.id)
    markForceReplace(record)
    const scope = await this.resolveAndCacheRecordScope(record)
    this.deps.cacheStore.set(record.id, record, estimateRecordBytes(record))
    await this.deps.eventPipeline.saveRecord(record)
    const stamped = Number((record as { updatedAt?: number }).updatedAt)
    const updatedAt = Number.isFinite(stamped) && stamped > 0 ? stamped : Date.now()
    this.deps.cacheStore.setSummary(record.id, recordToSessionSummary(record, updatedAt), scope)
    await this.deps.visibility.attachSessionAsync(record.id)
    await getDatabasePort(this.ctx)?.touchActor?.('/agents', record.id)
    return record
  }

  /** 合并写入会话配置；传 null/空字符串可清除 title / systemPrompt。 */
  async patchConfig(id: string, patch: SessionConfigPatch): Promise<SessionRecord> {
    const record = await this.require(id)
    const next = mergeSessionConfig(record.config, patch)
    if (next) record.config = next
    else delete record.config
    await this.persist(record)
    return record
  }

  /** 只把被点名的事件 seq 从模型投影里拿掉图。没有 seq 才整段 skip。 */
  async quarantineLlmImages(id: string, seqs: number[] = []): Promise<void> {
    const unique = [...new Set(seqs.filter((seq) => Number.isInteger(seq) && seq >= 0))]
    if (unique.length) {
      const prev = this.deps.cacheStore.peek(id)?.config?.omitImageSeqs ?? []
      await this.patchConfig(id, { omitImageSeqs: [...new Set([...prev, ...unique])] })
      return
    }
    await this.patchConfig(id, { skipLlmImages: true })
  }

  async allowLlmImages(id: string): Promise<void> {
    const config = this.deps.cacheStore.peek(id)?.config
    if (config?.skipLlmImages !== true) return
    await this.patchConfig(id, { skipLlmImages: false })
  }

  async fork(
    sourceId: string,
    childId: string = allocateRecordId(),
    options?: { upToSeq?: number },
  ): Promise<SessionRecord> {
    const source = await this.require(sourceId)
    const used = await this.collectUsedMascots()
    const mascot = pickSessionMascot(childId, used)
    const sourceConfig = { ...(source.config ?? {}) }
    delete sourceConfig.inspector
    delete sourceConfig.acpRemoteSessions
    delete sourceConfig.spawnedBy
    delete sourceConfig.spawnDepth
    if (sourceConfig.acp) {
      const { remoteSessionId: _dropSid, syncedEventSeq: _dropSeq, ...cleanAcp } = sourceConfig.acp
      sourceConfig.acp = cleanAcp
    }
    const rawUpTo = options?.upToSeq
    const upToSeq =
      typeof rawUpTo === 'number' && Number.isFinite(rawUpTo) && rawUpTo >= 0 ? Math.floor(rawUpTo) : null
    const sliced = upToSeq == null ? source.events : source.events.filter((event) => event.seq <= upToSeq)
    const events = sliced.map((event, seq) => ({ ...event, seq }))
    if (Array.isArray(sourceConfig.omitImageSeqs) && upToSeq != null) {
      const seqMap = new Map<number, number>()
      sliced.forEach((event, index) => seqMap.set(event.seq, index))
      sourceConfig.omitImageSeqs = sourceConfig.omitImageSeqs
        .map((seq) => seqMap.get(seq))
        .filter((seq): seq is number => seq !== undefined)
    }
    const lineage = await this.resolveSpawnLineage(childId)
    const forkedConfig = normalizeSessionConfig({
      ...sourceConfig,
      ...(lineage.spawnedBy ? { spawnedBy: lineage.spawnedBy } : {}),
      ...(lineage.spawnDepth !== undefined ? { spawnDepth: lineage.spawnDepth } : {}),
      title: forkSessionTitle(source),
      createdAt: Date.now(),
    })
    const record: SessionRecord = {
      id: childId,
      version: source.version,
      events,
      ...(source.project ? { project: { ...source.project } } : {}),
      mascot,
      config: forkedConfig,
    }
    await this.persist(record)
    await this.deps.visibility.attachSessionAsync(record.id)
    await this.touchSessionActor(record.id, forkedConfig?.spawnedBy)
    return record
  }

  async setProject(id: string, project: { path: string; create?: boolean } | null) {
    const record = await this.require(id)
    if (!project) {
      delete record.project
      await this.persist(record)
      return undefined
    }
    record.project = getRuntimePolicy().allowHostPathBinding
      ? await resolveHostProject(project.path)
      : await resolveCloudProject(project.path, { create: project.create })
    await this.persist(record)
    return record.project
  }

  peekSummary(id: string): SessionSummary | null {
    const summaryHit = this.deps.cacheStore.getSummary(id)
    if (summaryHit) {
      this.deps.cacheStore.recordSummaryHit()
      return cloneSummary(summaryHit)
    }
    const cached = this.deps.cacheStore.peek(id)
    if (cached) {
      this.deps.cacheStore.recordSummaryHit()
      const summary = recordToSessionSummary(cached)
      this.deps.cacheStore.setSummary(id, summary)
      return cloneSummary(summary)
    }
    this.deps.cacheStore.recordSummaryMiss()
    const loaded = this.ctx.sessionStore.peekSummary?.(id) ?? null
    if (loaded) {
      this.deps.cacheStore.setSummary(id, loaded)
      return cloneSummary(loaded)
    }
    return null
  }

  async peekSummaryAsync(id: string): Promise<SessionSummary | null> {
    const scope = await this.deps.visibility.summaryCacheScopeKeyAsync()
    const summaryHit = this.deps.cacheStore.getSummary(id, scope)
    if (summaryHit) {
      this.deps.cacheStore.recordSummaryHit()
      return cloneSummary(summaryHit)
    }
    const cached = this.deps.cacheStore.peek(id)
    if (cached) {
      this.deps.cacheStore.recordSummaryHit()
      const summary = recordToSessionSummary(cached)
      this.deps.cacheStore.setSummary(id, summary, scope)
      return cloneSummary(summary)
    }
    this.deps.cacheStore.recordSummaryMiss()
    const store = this.ctx.sessionStore as { peekSummaryAsync?: (id: string) => Promise<SessionSummary | undefined> }
    const loaded =
      typeof store.peekSummaryAsync === 'function'
        ? (await store.peekSummaryAsync(id)) ?? null
        : this.ctx.sessionStore.peekSummary?.(id) ?? null
    if (loaded) {
      this.deps.cacheStore.setSummary(id, loaded, scope)
      return cloneSummary(loaded)
    }
    return null
  }

  async listPage(query: CollectionListPageQuery) {
    const store = this.ctx.sessionStore as {
      sqlDriverForWorkspace?: (ws?: string) => SqlDriverPort | null
      hydrateLastTurnEnds?: (
        items: ReadonlyArray<{ id: string; eventCount: number; updatedAt: number }>,
        explicitWsId?: string,
      ) => Promise<Map<string, { endedAt: number; reason?: string } | undefined>>
      hydrateReviewedAts?: (ids: ReadonlyArray<string>) => Promise<Map<string, number>>
    }
    const driver = typeof store.sqlDriverForWorkspace === 'function' ? store.sqlDriverForWorkspace() : null
    if (!driver) return null
    const page = await queryAgentsListPageAsync(driver, query)
    if (!page || !page.rows.length) {
      return page
    }
    const ids = page.rows.map((row) => String(row.id ?? '')).filter(Boolean)
    const [ends] = await Promise.all([
      typeof store.hydrateLastTurnEnds === 'function'
        ? store.hydrateLastTurnEnds(
            page.rows.map((row) => ({
              id: String(row.id ?? ''),
              eventCount: Number(row.eventCount) || 0,
              updatedAt: Number(row.updatedAt) || 0,
            })),
          )
        : Promise.resolve(new Map<string, { endedAt: number; reason?: string } | undefined>()),
      typeof store.hydrateReviewedAts === 'function'
        ? store.hydrateReviewedAts(ids)
        : Promise.resolve(new Map<string, number>()),
    ])
    if (!ends.size) return page
    return {
      ...page,
      rows: page.rows.map((row) => {
        const end = ends.get(String(row.id ?? ''))
        if (!end) return row
        return {
          ...row,
          lastTurnEndedAt: end.endedAt,
          ...(end.reason ? { lastTurnEndReason: end.reason } : {}),
        }
      }),
    }
  }

  async listSummaries(): Promise<SessionSummary[]> {
    const filter = !this.deps.visibility.customViewAccessInstalled
      ? await this.deps.visibility.workspaceSummaryFilterAsync()
      : undefined
    const authorization = this.deps.visibility.authorization()
    const actor = authorization ? await authorization.currentActorAsync() : null
    const preloadedActor =
      authorization && actor?.workspaceId && typeof authorization.preloadCollectionAsync === 'function' ? actor : null
    if (preloadedActor && authorization) {
      await authorization.preloadCollectionAsync(preloadedActor.workspaceId, '/agents', preloadedActor.accountId)
    }
    let items: SessionSummary[]
    try {
      const listed = await this.ctx.sessionStore.listSummaries(filter)
      const visibility = await Promise.all(
        listed.map((item) => this.deps.visibility.inWorkspaceAsync(item.id, item)),
      )
      items = listed.filter((_item, idx) => visibility[idx])
    } finally {
      if (preloadedActor && authorization && typeof authorization.releaseCollection === 'function') {
        authorization.releaseCollection(preloadedActor.workspaceId, '/agents', preloadedActor.accountId)
      }
    }
    const scope = await this.deps.visibility.summaryCacheScopeKeyAsync()
    const out: SessionSummary[] = []
    for (const item of items) {
      const cached = this.deps.cacheStore.peek(item.id)
      const next = buildSessionSummary({
        ...item,
        mascot: item.mascot && isSessionMascot(item.mascot) ? item.mascot : cached?.mascot,
      })
      this.deps.cacheStore.setSummary(next.id, next, scope)
      out.push(next)
    }
    return out
  }

  async delete(id: string) {
    this.deps.eventPipeline.clearPersistTimer(id)
    this.deps.cacheStore.delete(id)
    return this.ctx.sessionStore.delete(id)
  }
}
