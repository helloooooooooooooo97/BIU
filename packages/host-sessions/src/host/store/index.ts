import { currentAccountId } from '@biu/host-runtime/data-paths'
import { getObservabilityPort, getSqlDriverPort, type SqlDriverPort } from '@biu/host-runtime/ports'
import { Service, type Context } from 'cordis'
import type { SessionMascot, SessionRecord, SessionStore, SessionSummary, SessionSummaryFilter } from '@biu/types/session'
import { findOpenTurnStep, findOrphanToolCalls } from '../session-heal.ts'
import { recordToSessionSummary } from '../session-summary.ts'
import {
  WINDOW_MAX_EVENTS,
  getRecordWindowState,
  isTruncatedToolDetail,
  type SessionMeta,
  type SessionTailResult,
} from '../service/record-helpers.ts'
import { AsyncSqlSessionStore, SESSION_DIRTY_SEQS, SESSION_FORCE_REPLACE } from './sql-session-store.ts'

export { SESSION_DIRTY_SEQS, SESSION_FORCE_REPLACE, AsyncSqlSessionStore, type SessionSummaryFilter }

export class MemorySessionStore implements SessionStore {
  private records = new Map<string, SessionRecord>()
  private touched = new Map<string, number>()
  private reviewedCursors = new Map<string, number>()

  private cursorKey(agentId: string, accountId?: string): string {
    const acct = String(accountId !== undefined ? accountId : currentAccountId()).trim() || 'local'
    return `${acct}\0${agentId}`
  }

  getReviewedAt(agentId: string, accountId?: string): number | undefined {
    const id = String(agentId ?? '').trim()
    if (!id) return undefined
    const hit = this.reviewedCursors.get(this.cursorKey(id, accountId))
    return typeof hit === 'number' && Number.isFinite(hit) && hit > 0 ? hit : undefined
  }

  async getReviewedAtAsync(agentId: string, accountId?: string): Promise<number | undefined> {
    return this.getReviewedAt(agentId, accountId)
  }

  async hydrateReviewedAts(agentIds: ReadonlyArray<string>, accountId?: string): Promise<Map<string, number>> {
    const out = new Map<string, number>()
    for (const raw of agentIds) {
      const id = String(raw ?? '').trim()
      if (!id) continue
      const ts = this.getReviewedAt(id, accountId)
      if (ts !== undefined) out.set(id, ts)
    }
    return out
  }

  async markReviewed(agentId: string, reviewedAt: number, accountId?: string): Promise<number> {
    const id = String(agentId ?? '').trim()
    if (!id) return 0
    const ts = Number.isFinite(reviewedAt) && reviewedAt > 0 ? Math.floor(reviewedAt) : Date.now()
    const key = this.cursorKey(id, accountId)
    const next = Math.max(this.reviewedCursors.get(key) ?? 0, ts)
    this.reviewedCursors.set(key, next)
    return next
  }

  async load(id: string) {
    return this.records.get(id)
  }

  async loadMany(ids: string[]): Promise<Map<string, SessionRecord>> {
    const out = new Map<string, SessionRecord>()
    for (const id of ids) {
      const record = this.records.get(id)
      if (record) out.set(id, record)
    }
    return out
  }

  async findHealCandidateIds(): Promise<string[]> {
    const out: string[] = []
    for (const [id, record] of this.records) {
      const { openTurn, openStep } = findOpenTurnStep(record.events)
      if (
        openTurn !== null ||
        openStep !== null ||
        record.events.some((event) => event.type === 'tool/result' && event.partial) ||
        findOrphanToolCalls(record.events).length > 0
      ) {
        out.push(id)
      }
    }
    return out
  }

  async loadEvent(id: string, seq: number) {
    return this.records.get(id)?.events.find((e) => e.seq === seq)
  }

  async loadMeta(id: string): Promise<SessionMeta | undefined> {
    const record = this.records.get(id)
    if (!record) return undefined
    const summary = recordToSessionSummary(record, this.touched.get(id))
    return {
      id: record.id,
      version: record.version,
      eventCount: record.events.length,
      updatedAt: summary.updatedAt,
      ...(summary.lastMessageAt ? { lastMessageAt: summary.lastMessageAt } : {}),
      ...(summary.title ? { title: summary.title } : {}),
      ...(record.project ? { project: { ...record.project } } : {}),
      ...(record.mascot ? { mascot: { ...record.mascot } } : {}),
      ...(record.config ? { config: { ...record.config } } : {}),
    }
  }

  async loadTail(id: string, limit = WINDOW_MAX_EVENTS): Promise<SessionTailResult | undefined> {
    const record = this.records.get(id)
    if (!record) return undefined
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(Number(limit) || WINDOW_MAX_EVENTS)))
    const meta = (await this.loadMeta(id))!
    const start = Math.max(0, record.events.length - safeLimit)
    const events = record.events.slice(start)
    const latestSeq = events.length > 0 ? events[events.length - 1]!.seq : -1
    return {
      meta,
      events,
      totalEvents: record.events.length,
      latestSeq,
      hasMore: start > 0,
    }
  }

  async save(record: SessionRecord) {
    const forceReplace = Boolean(
      (record as SessionRecord & { [SESSION_FORCE_REPLACE]?: boolean })[SESSION_FORCE_REPLACE],
    )
    const prev = forceReplace ? undefined : this.records.get(record.id)
    const windowState = getRecordWindowState(record)
    let prevBySeq: Map<number, SessionRecord['events'][number]> | null = null
    const mergedEvents: SessionRecord['events'] = []
    if (prev && windowState && windowState.trimmedHeadCount > 0) {
      const firstSeq = record.events.find((e) => e.seq >= 0)?.seq ?? Number.POSITIVE_INFINITY
      for (const oldEv of prev.events) {
        if (oldEv.seq >= 0 && oldEv.seq < firstSeq) {
          mergedEvents.push({ ...oldEv })
        }
      }
    }
    for (const ev of record.events) {
      if (ev.type === 'tool/result' && isTruncatedToolDetail(ev.detail) && prev) {
        if (!prevBySeq) {
          prevBySeq = new Map()
          for (const oldEv of prev.events) {
            if (oldEv.seq >= 0) prevBySeq.set(oldEv.seq, oldEv)
          }
        }
        const restored = prevBySeq.get(ev.seq)
        if (restored && restored.type === 'tool/result' && typeof restored.detail === 'string') {
          mergedEvents.push({ ...ev, detail: restored.detail })
          continue
        }
      }
      mergedEvents.push({ ...ev })
    }
    this.records.set(record.id, { ...record, events: mergedEvents })
    this.touched.set(record.id, Date.now())
  }

  async list() {
    return [...this.records.keys()]
  }

  async listSummaries(_filter?: SessionSummaryFilter) {
    return [...this.records.values()]
      .map((record) => recordToSessionSummary(record, this.touched.get(record.id)))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  peekSummary(id: string) {
    const record = this.records.get(id)
    return record ? recordToSessionSummary(record, this.touched.get(id)) : undefined
  }

  async delete(id: string) {
    this.touched.delete(id)
    const suffix = `\0${id}`
    for (const key of [...this.reviewedCursors.keys()]) {
      if (key.endsWith(suffix)) this.reviewedCursors.delete(key)
    }
    return this.records.delete(id)
  }
}

export class SessionStoreService extends Service implements SessionStore {
  loadEventsAfter?: SessionStore['loadEventsAfter']
  patchMascot?: SessionStore['patchMascot']
  setWorkspaceFilterResolver?: SessionStore['setWorkspaceFilterResolver']
  private workspaceFilterResolver: (() => SessionSummaryFilter | undefined) | null = null

  constructor(
    ctx: Context,
    private inner: SessionStore,
  ) {
    super(ctx, 'sessionStore')
    this.bindInnerMethods(inner)
  }

  private bindInnerMethods(inner: SessionStore) {
    if (typeof inner.loadEventsAfter === 'function') {
      const loadAfter = inner.loadEventsAfter.bind(inner)
      this.loadEventsAfter = (agentId, sinceSeq) => loadAfter(agentId, sinceSeq)
    } else {
      this.loadEventsAfter = undefined
    }
    if (typeof inner.patchMascot === 'function') {
      const patch = inner.patchMascot.bind(inner)
      this.patchMascot = (id, mascot, workspaceId) => patch(id, mascot, workspaceId)
    } else {
      this.patchMascot = undefined
    }
    if (typeof inner.setWorkspaceFilterResolver === 'function') {
      const setResolver = inner.setWorkspaceFilterResolver.bind(inner)
      this.setWorkspaceFilterResolver = (resolver) => {
        this.workspaceFilterResolver = resolver
        setResolver(resolver)
      }
      if (this.workspaceFilterResolver) setResolver(this.workspaceFilterResolver)
    } else {
      this.setWorkspaceFilterResolver = undefined
    }
  }

  attachSqlDriver(driver: SqlDriverPort) {
    const next = new AsyncSqlSessionStore(driver)
    const prev = this.inner as { close?: () => void }
    this.inner = next
    this.bindInnerMethods(next)
    if (typeof prev.close === 'function' && prev !== next) {
      try {
        prev.close()
      } catch {
        /* ignore */
      }
    }
  }

  sqlDriverForWorkspace(workspaceId?: string): SqlDriverPort | null {
    const inner = this.inner as { sqlDriverForWorkspace?: (ws?: string) => SqlDriverPort }
    return typeof inner.sqlDriverForWorkspace === 'function' ? inner.sqlDriverForWorkspace(workspaceId) : null
  }

  async peekSummaryAsync(id: string): Promise<SessionSummary | undefined> {
    const inner = this.inner as { peekSummaryAsync?: (id: string) => Promise<SessionSummary | undefined> }
    if (typeof inner.peekSummaryAsync === 'function') {
      return inner.peekSummaryAsync(id)
    }
    return this.inner.peekSummary?.(id)
  }

  async hydrateLastTurnEnds(
    items: ReadonlyArray<{ id: string; eventCount: number; updatedAt: number }>,
    explicitWsId?: string,
  ): Promise<Map<string, { endedAt: number; reason?: string } | undefined>> {
    const inner = this.inner as {
      hydrateLastTurnEnds?: (
        items: ReadonlyArray<{ id: string; eventCount: number; updatedAt: number }>,
        explicitWsId?: string,
      ) => Promise<Map<string, { endedAt: number; reason?: string } | undefined>>
    }
    if (typeof inner.hydrateLastTurnEnds === 'function') {
      return inner.hydrateLastTurnEnds(items, explicitWsId)
    }
    return new Map()
  }

  getReviewedAt(agentId: string, accountId?: string): number | undefined {
    return this.inner.getReviewedAt?.(agentId, accountId)
  }

  async getReviewedAtAsync(agentId: string, accountId?: string): Promise<number | undefined> {
    if (typeof this.inner.getReviewedAtAsync === 'function') {
      return this.inner.getReviewedAtAsync(agentId, accountId)
    }
    return this.inner.getReviewedAt?.(agentId, accountId)
  }

  async hydrateReviewedAts(agentIds: ReadonlyArray<string>, accountId?: string): Promise<Map<string, number>> {
    if (typeof this.inner.hydrateReviewedAts === 'function') {
      return this.inner.hydrateReviewedAts(agentIds, accountId)
    }
    return new Map()
  }

  async markReviewed(agentId: string, reviewedAt: number, accountId?: string): Promise<number> {
    if (typeof this.inner.markReviewed === 'function') {
      return this.inner.markReviewed(agentId, reviewedAt, accountId)
    }
    return Number.isFinite(reviewedAt) && reviewedAt > 0 ? Math.floor(reviewedAt) : Date.now()
  }

  async patchMascotAsync(
    id: string,
    mascot: SessionMascot,
    workspaceId?: string | SessionSummaryFilter,
  ): Promise<boolean> {
    const inner = this.inner as {
      patchMascotAsync?: (
        id: string,
        mascot: SessionMascot,
        workspaceId?: string | SessionSummaryFilter,
      ) => Promise<boolean>
    }
    if (typeof inner.patchMascotAsync === 'function') {
      return inner.patchMascotAsync(id, mascot, workspaceId)
    }
    return Boolean(this.inner.patchMascot?.(id, mascot, workspaceId))
  }

  load(id: string) {
    return this.inner.load(id)
  }

  async loadMany(ids: string[]): Promise<Map<string, SessionRecord>> {
    if (typeof this.inner.loadMany === 'function') {
      return this.inner.loadMany(ids)
    }
    const out = new Map<string, SessionRecord>()
    for (const id of ids) {
      const record = await this.inner.load(id)
      if (record) out.set(id, record)
    }
    return out
  }

  async findHealCandidateIds(): Promise<string[] | undefined> {
    if (typeof this.inner.findHealCandidateIds === 'function') {
      return this.inner.findHealCandidateIds()
    }
    return undefined
  }

  save(record: SessionRecord) {
    return this.inner.save(record)
  }

  list() {
    return this.inner.list()
  }

  listSummaries(filter?: SessionSummaryFilter) {
    return this.inner.listSummaries(filter)
  }

  peekSummary(id: string) {
    return this.inner.peekSummary?.(id)
  }

  async loadEvent(id: string, seq: number) {
    if (this.inner.loadEvent) return this.inner.loadEvent(id, seq)
    const record = await this.inner.load(id)
    return record?.events.find((e) => e.seq === seq)
  }

  async loadMeta(id: string): Promise<SessionMeta | undefined> {
    const inner = this.inner as { loadMeta?: (id: string) => Promise<SessionMeta | undefined> }
    if (typeof inner.loadMeta === 'function') {
      return inner.loadMeta(id)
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

  async loadTail(id: string, limit = WINDOW_MAX_EVENTS): Promise<SessionTailResult | undefined> {
    const inner = this.inner as { loadTail?: (id: string, limit?: number) => Promise<SessionTailResult | undefined> }
    if (typeof inner.loadTail === 'function') {
      return inner.loadTail(id, limit)
    }
    const record = await this.inner.load(id)
    if (!record) return undefined
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(Number(limit) || WINDOW_MAX_EVENTS)))
    const summary = recordToSessionSummary(record)
    const start = Math.max(0, record.events.length - safeLimit)
    const events = record.events.slice(start)
    const latestSeq = events.length > 0 ? events[events.length - 1]!.seq : -1
    return {
      meta: {
        id: record.id,
        version: record.version,
        eventCount: record.events.length,
        updatedAt: summary.updatedAt,
        ...(summary.lastMessageAt ? { lastMessageAt: summary.lastMessageAt } : {}),
        ...(summary.title ? { title: summary.title } : {}),
        ...(record.project ? { project: record.project } : {}),
        ...(record.mascot ? { mascot: record.mascot } : {}),
        ...(record.config ? { config: record.config } : {}),
      },
      events,
      totalEvents: record.events.length,
      latestSeq,
      hasMore: start > 0,
    }
  }

  delete(id: string) {
    return this.inner.delete(id)
  }
}

export const name = 'session-store'
export const inject = [] as const

export type SessionStoreDriver = 'memory' | 'sqlite'

export interface SessionStoreConfig {
  driver?: SessionStoreDriver
  /** Explicit `SqlDriverPort` (overrides `getSqlDriverPort(ctx)`). */
  sqlDriver?: SqlDriverPort
  /** Whether disposing the plugin closes an explicitly provided `sqlDriver` (default: false). */
  ownsSqlDriver?: boolean
}

export async function apply(ctx: Context, config: SessionStoreConfig = {}) {
  const run = async () => {
    const envDriver = process.env.CORDIS_SESSION_STORE as SessionStoreDriver | undefined
    const driver = config.driver ?? (envDriver === 'memory' || envDriver === 'sqlite' ? envDriver : 'sqlite')

    let inner: SessionStore
    const explicitDriver = config.sqlDriver
    const sqlDriver = driver !== 'memory' ? (explicitDriver ?? getSqlDriverPort(ctx)) : undefined
    if (driver === 'memory') {
      inner = new MemorySessionStore()
    } else if (sqlDriver) {
      const store = new AsyncSqlSessionStore(sqlDriver, Boolean(explicitDriver && config.ownsSqlDriver))
      await store.prepare()
      inner = store
    } else {
      throw new Error(
        'SessionStoreService requires an injected SqlDriverPort (ctx.sqlDriver or config.sqlDriver) when driver is not "memory"',
      )
    }
    const svc = new SessionStoreService(ctx, inner)
    ctx.effect(() => () => {
      const current = (svc as unknown as { inner?: { close?: () => void } }).inner
      current?.close?.()
    }, 'session-store.dispose')
    if (driver !== 'memory' && !explicitDriver) {
      ctx.inject(['sqlDriver'], (innerCtx) => {
        const nextDriver = getSqlDriverPort(innerCtx)
        if (nextDriver && !svc.sqlDriverForWorkspace()) {
          svc.attachSqlDriver(nextDriver)
        }
      })
    }
  }
  const obs = getObservabilityPort(ctx)
  if (obs?.runWithObsContext) {
    await obs.runWithObsContext('boot:sessions', run)
  } else {
    await run()
  }
}
