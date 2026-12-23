import type { Context } from 'cordis'
import {
  currentAgentId,
  currentAgentTokenContext,
  currentPromptLocale,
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
  cloneSummary,
  estimateRecordBytes,
  markForceReplace,
  resolveCloudProject,
  resolveHostProject,
  type SessionConfigPatch,
  type SessionEventsSlice,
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

  async persist(record: SessionRecord): Promise<void> {
    this.deps.cacheStore.set(record.id, record)
    await this.deps.eventPipeline.saveRecord(record)
    const stamped = Number((record as { updatedAt?: number }).updatedAt)
    const updatedAt = Number.isFinite(stamped) && stamped > 0 ? stamped : Date.now()
    const scope = await this.deps.visibility.summaryCacheScopeKeyAsync()
    this.deps.cacheStore.setSummary(record.id, recordToSessionSummary(record, updatedAt), scope)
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
    const hit = this.deps.cacheStore.peek(id)
    if (hit) {
      this.deps.cacheStore.recordHit()
      this.deps.cacheStore.set(id, hit)
      return hit
    }
    this.deps.cacheStore.recordMiss()
    const loaded = await this.ctx.sessionStore.load(id)
    if (!loaded) return loaded
    loaded.mascot =
      loaded.mascot && isSessionMascot(loaded.mascot)
        ? ensureSessionMascot(loaded.id, loaded.mascot)
        : mascotFromSessionId(loaded.id)
    const healed = await this.deps.healOpenTurnsOnLoad(loaded)
    this.deps.cacheStore.set(id, healed)
    await this.deps.visibility.attachSessionAsync(id)
    return healed
  }

  async require(id: string): Promise<SessionRecord> {
    const record = await this.get(id)
    if (!record) throw new Error(`unknown session: ${id}`)
    return record
  }

  /** 精确读取单条历史事件：命中缓存走内存，未命中直接按索引查单行 SQLite，避免全量解析整条会话。 */
  async getEvent(id: string, seq: number): Promise<SessionEvent | undefined> {
    const hit = this.deps.cacheStore.peek(id)
    if (hit) {
      this.deps.cacheStore.recordHit()
      return hit.events.find((event) => event.seq === seq)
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
   * 命中内存缓存直接从尾部切片；未命中优先走 SQLite `(agent_id, seq)` 索引范围扫描。
   */
  async getEventsAfter(id: string, afterSeq: number): Promise<SessionEventsSlice | undefined> {
    const hit = this.deps.cacheStore.peek(id)
    if (hit) {
      this.deps.cacheStore.recordHit()
      const { events, ...meta } = hit
      const filtered: SessionEvent[] = []
      let latestSeq = -1
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i]!
        if (ev.seq >= 0 && ev.seq > latestSeq) latestSeq = ev.seq
        if (ev.seq > afterSeq) filtered.push(ev)
        else if (ev.seq >= 0 && ev.seq <= afterSeq) break
      }
      filtered.reverse()
      return { meta, events: filtered, totalEvents: events.length, latestSeq }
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
    this.deps.cacheStore.set(record.id, record, estimateRecordBytes(record))
    await this.deps.eventPipeline.saveRecord(record)
    const stamped = Number((record as { updatedAt?: number }).updatedAt)
    const updatedAt = Number.isFinite(stamped) && stamped > 0 ? stamped : Date.now()
    const scope = await this.deps.visibility.summaryCacheScopeKeyAsync()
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
