import { getObservabilityPort, getSqlDriverPort, type SqlDriverPort } from '@biu/host-runtime/ports'
import { Service, type Context } from 'cordis'
import type { SessionMascot, SessionRecord, SessionStore, SessionSummary, SessionSummaryFilter } from '@biu/types/session'
import { findOpenTurnStep, findOrphanToolCalls } from '../session-heal.ts'
import { recordToSessionSummary } from '../session-summary.ts'
import { AsyncSqlSessionStore, SESSION_DIRTY_SEQS, SESSION_FORCE_REPLACE } from './sql-session-store.ts'

export { SESSION_DIRTY_SEQS, SESSION_FORCE_REPLACE, AsyncSqlSessionStore, type SessionSummaryFilter }

export class MemorySessionStore implements SessionStore {
  private records = new Map<string, SessionRecord>()
  private touched = new Map<string, number>()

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

  async save(record: SessionRecord) {
    this.records.set(record.id, { ...record, events: [...record.events] })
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
