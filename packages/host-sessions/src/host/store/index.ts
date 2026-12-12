import { biuSqlitePath, eventsSqlitePath } from '@biu/host-storage/data-dir'
import { getObservabilityPort } from '@biu/host-runtime/ports'
import { Service, type Context } from 'cordis'
import type { SessionRecord, SessionStore, SessionSummaryFilter } from '@biu/types/session'
import { findOpenTurnStep, findOrphanToolCalls } from '../session-heal.ts'
import { recordToSessionSummary } from '../session-summary.ts'
import { SESSION_DIRTY_SEQS, SESSION_FORCE_REPLACE } from './sqlite-session-store.ts'

export { SESSION_DIRTY_SEQS, SESSION_FORCE_REPLACE, type SessionSummaryFilter }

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

  constructor(
    ctx: Context,
    private inner: SessionStore,
  ) {
    super(ctx, 'sessionStore')
    if (typeof inner.loadEventsAfter === 'function') {
      const loadAfter = inner.loadEventsAfter.bind(inner)
      this.loadEventsAfter = (sessionId, sinceSeq) => loadAfter(sessionId, sinceSeq)
    }
    if (typeof inner.patchMascot === 'function') {
      const patch = inner.patchMascot.bind(inner)
      this.patchMascot = (id, mascot, workspaceId) => patch(id, mascot, workspaceId)
    }
    if (typeof inner.setWorkspaceFilterResolver === 'function') {
      const setResolver = inner.setWorkspaceFilterResolver.bind(inner)
      this.setWorkspaceFilterResolver = (resolver) => setResolver(resolver)
    }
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

export async function apply(
  ctx: Context,
  config: { driver?: SessionStoreDriver; path?: string; eventsPath?: string } = {},
) {
  const run = async () => {
    const envDriver = process.env.CORDIS_SESSION_STORE as SessionStoreDriver | undefined
    const driver = config.driver ?? (envDriver === 'memory' || envDriver === 'sqlite' ? envDriver : 'sqlite')
    const sqlitePath = config.path ?? biuSqlitePath()
    const eventsPath = config.eventsPath ?? (config.path ? undefined : eventsSqlitePath())

    let inner: SessionStore
    if (driver === 'memory') {
      inner = new MemorySessionStore()
    } else {
      const { ensureSqliteSessionStore } = await import('./sqlite-session-store.ts')
      inner = await ensureSqliteSessionStore(sqlitePath, eventsPath)
    }
    new SessionStoreService(ctx, inner)
  }
  const obs = getObservabilityPort(ctx)
  if (obs?.runWithObsContext) {
    await obs.runWithObsContext('boot:sessions', run)
  } else {
    await run()
  }
}
