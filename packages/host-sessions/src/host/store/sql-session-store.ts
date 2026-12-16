import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import {
  createSqlParams,
  executeBatchInsert,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
  sqlBatchChunkSize,
  strposSql,
} from '@biu/host-storage/sql-portable'
import {
  SESSION_FORMAT_VERSION,
  lastSpokenAt,
  sessionDisplayTitle,
  type SessionEvent,
  type SessionMascot,
  type SessionRecord,
  type SessionStore,
  type SessionSummary,
  type SessionSummaryFilter,
} from '@biu/types/session'
import {
  parseSessionConfigJson as parseConfig,
  parseSessionMascotJson as parseMascot,
  parseSessionProjectJson as parseProject,
  sqlRowToSessionSummary,
  type SqlSessionSummaryRow as SessionRow,
} from '../session-summary.ts'
/**
 * 原地修改历史事件（例如工具流式 `partial: true` 最终写回）但未改变事件总数/末条 seq 时，
 * 可在 record 上标记待重写的 seq 集合，由 `AsyncSqlSessionStore.save()` 精准 upsert 后清除。
 */
export const SESSION_DIRTY_SEQS = Symbol.for('biu.session.dirtySeqs')

/**
 * 重建整条事件日志（例如 `healOpenLog`、`SessionsService.replace`），强制 `AsyncSqlSessionStore.save()`
 * 走全量 `replaceAll()`，避免因为事件总数/末条 seq 恰好未变而被增量写入路径跳过。
 */
export const SESSION_FORCE_REPLACE = Symbol.for('biu.session.forceReplace')

function cloneSessionSummary(summary: SessionSummary): SessionSummary {
  return {
    ...summary,
    ...(summary.project ? { project: { ...summary.project } } : {}),
    ...(summary.mascot ? { mascot: { ...summary.mascot } } : {}),
    ...(summary.config ? { config: { ...summary.config } } : {}),
  }
}

type RecordWithDirtySeqs = SessionRecord & {
  [SESSION_DIRTY_SEQS]?: Set<number>
  [SESSION_FORCE_REPLACE]?: boolean
}

type EventsWithForceReplace = SessionEvent[] & {
  [SESSION_FORCE_REPLACE]?: boolean
}

const SUMMARY_SELECT_COLS =
  'id, version, project_json, mascot_json, config_json, event_count, title, updated_at, last_message_at, first_event_at'

/**
 * Native async `SqlDriverPort`-backed `SessionStore` (equal first-class SQLite + PostgreSQL).
 * Routes `agents` to `driver.forWorkspace(wsId)` and `events` to `driver.forEvents(wsId)` —
 * completely eliminating `ATTACH DATABASE eventsdb`, `PRAGMA`, `sqlite_master`, `json_each`,
 * `json_extract`, `instr()`, and `INSERT OR REPLACE`!
 */
export class AsyncSqlSessionStore implements SessionStore {
  private workspaceFilterResolver: (() => SessionSummaryFilter | undefined) | null = null
  private baseHasResourcePolicies: boolean | null = null
  private summaryMemo = new Map<string, SessionSummary>()
  private sqliteSchemaReady = new WeakSet<SqlDriverPort>()
  private sqliteEventsSchemaReady = new WeakSet<SqlDriverPort>()

  constructor(
    private readonly rootDriver: SqlDriverPort,
    private readonly ownsDriver = false,
  ) {}

  async prepare(): Promise<void> {
    await this.ensureDriversReady(this.rootDriver, this.eventsDriverForWorkspace('', false))
  }

  private async ensureDriversReady(wsDriver: SqlDriverPort, evDriver?: SqlDriverPort): Promise<void> {
    if (wsDriver.dialect === 'sqlite' && !this.sqliteSchemaReady.has(wsDriver)) {
      const legacySessions = await wsDriver.queryOne<{ name?: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions' LIMIT 1`,
      )
      if (legacySessions?.name === 'sessions') {
        const hasAgents = await wsDriver.queryOne<{ name?: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agents' LIMIT 1`,
        )
        if (!hasAgents?.name) {
          await wsDriver.execRaw('ALTER TABLE sessions RENAME TO agents')
        }
      }
      await wsDriver.execRaw(`
        CREATE TABLE IF NOT EXISTS agents (
          id TEXT PRIMARY KEY,
          version INTEGER NOT NULL,
          project_json TEXT,
          event_count INTEGER NOT NULL DEFAULT 0,
          title TEXT NOT NULL DEFAULT '',
          updated_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS agents_updated_at ON agents(updated_at DESC, id DESC);
      `)
      const cols = new Set(
        (await wsDriver.query<{ name: string }>('PRAGMA table_info(agents)')).map((r) => r.name),
      )
      if (cols.size > 0) {
        if (!cols.has('mascot_json')) await wsDriver.execRaw('ALTER TABLE agents ADD COLUMN mascot_json TEXT')
        if (!cols.has('config_json')) await wsDriver.execRaw('ALTER TABLE agents ADD COLUMN config_json TEXT')
        if (!cols.has('last_message_at')) {
          await wsDriver.execRaw('ALTER TABLE agents ADD COLUMN last_message_at INTEGER NOT NULL DEFAULT 0')
        }
        if (!cols.has('first_event_at')) {
          await wsDriver.execRaw('ALTER TABLE agents ADD COLUMN first_event_at INTEGER NOT NULL DEFAULT 0')
        }
        await wsDriver.execRaw(
          'CREATE INDEX IF NOT EXISTS agents_last_message_at ON agents(last_message_at DESC, updated_at DESC)',
        )
        if (cols.has('type')) {
          try {
            await wsDriver.execRaw('ALTER TABLE agents DROP COLUMN type')
          } catch {
            /* older sqlite without DROP COLUMN */
          }
        }
      }
      this.sqliteSchemaReady.add(wsDriver)
    }
    if (evDriver && evDriver.dialect === 'sqlite' && !this.sqliteEventsSchemaReady.has(evDriver)) {
      await evDriver.execRaw(`
        CREATE TABLE IF NOT EXISTS events (
          session_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          ts INTEGER NOT NULL,
          type TEXT NOT NULL,
          event_json TEXT NOT NULL,
          PRIMARY KEY (session_id, seq)
        );
        CREATE INDEX IF NOT EXISTS events_session_seq ON events(session_id, seq);
        CREATE INDEX IF NOT EXISTS events_session_ts ON events(session_id, ts);
        CREATE INDEX IF NOT EXISTS events_type_session_ts ON events(type, session_id, ts DESC);
      `)
      this.sqliteEventsSchemaReady.add(evDriver)
    }
  }

  setWorkspaceFilterResolver(resolver: (() => SessionSummaryFilter | undefined) | null) {
    this.workspaceFilterResolver = resolver
  }

  private resolveFilter(explicit?: string | SessionSummaryFilter): SessionSummaryFilter | undefined {
    const isRbac = getRuntimeCapabilities().isMultiTenant
    if (typeof explicit === 'string') {
      const ws = explicit.trim()
      if (!ws) return this.resolveFilter(undefined)
      if (isRbac) return { workspaceId: ws, includeUnclaimed: false }
      const resolved = this.workspaceFilterResolver?.()
      const includeUnclaimed =
        resolved?.workspaceId?.trim() === ws ? Boolean(resolved.includeUnclaimed) : false
      return { workspaceId: ws, includeUnclaimed }
    }
    if (explicit && typeof explicit === 'object') {
      return explicit
    }
    const reqWs = currentRequestWorkspaceId().trim()
    if (reqWs && isRbac) {
      return { workspaceId: reqWs, includeUnclaimed: false }
    }
    const resolved = this.workspaceFilterResolver?.()
    const resolvedWs = resolved?.workspaceId?.trim() || ''
    if (reqWs) {
      return {
        workspaceId: reqWs,
        includeUnclaimed: resolvedWs === reqWs ? Boolean(resolved?.includeUnclaimed) : false,
      }
    }
    if (resolvedWs) {
      return {
        workspaceId: resolvedWs,
        includeUnclaimed: Boolean(resolved?.includeUnclaimed),
      }
    }
    return undefined
  }

  private resolveWorkspaceId(explicitWorkspaceId?: string, allowResolver = true): string {
    if (explicitWorkspaceId !== undefined) return explicitWorkspaceId.trim()
    const reqWs = currentRequestWorkspaceId().trim()
    if (reqWs) return reqWs
    return ((allowResolver ? this.resolveFilter()?.workspaceId : '') ?? '').trim()
  }

  sqlDriverForWorkspace(explicitWorkspaceId?: string, allowResolver = true): SqlDriverPort {
    const wsId = this.resolveWorkspaceId(explicitWorkspaceId, allowResolver)
    if (wsId && typeof this.rootDriver.forWorkspace === 'function') {
      return this.rootDriver.forWorkspace(wsId)
    }
    return this.rootDriver
  }

  private eventsDriverForWorkspace(explicitWorkspaceId?: string, allowResolver = true): SqlDriverPort {
    const wsId = this.resolveWorkspaceId(explicitWorkspaceId, allowResolver)
    if (typeof this.rootDriver.forEvents === 'function') {
      return this.rootDriver.forEvents(wsId || undefined)
    }
    return this.sqlDriverForWorkspace(explicitWorkspaceId, allowResolver)
  }

  private isShardedWorkspace(wsId: string): boolean {
    return Boolean(wsId) && typeof this.rootDriver.forWorkspace === 'function'
  }

  private memoKey(wsId: string, id: string): string {
    return `${wsId}\0${id}`
  }

  private rememberSummary(wsId: string, summary: SessionSummary) {
    if (this.summaryMemo.size > 4096) {
      this.summaryMemo.clear()
    }
    this.summaryMemo.set(this.memoKey(wsId, summary.id), cloneSessionSummary(summary))
  }

  private forgetSummary(wsId: string, id: string) {
    this.summaryMemo.delete(this.memoKey(wsId, id))
    if (wsId) this.summaryMemo.delete(this.memoKey('', id))
  }

  private async resourcePoliciesAvailableInBase(): Promise<boolean> {
    if (this.baseHasResourcePolicies !== null) return this.baseHasResourcePolicies
    try {
      await queryOneNativeOrFallback<{ ok?: number }>(
        this.rootDriver,
        `SELECT 1 AS ok FROM resource_policies LIMIT 1`,
      )
      if (this.rootDriver.dialect === 'sqlite') {
        try {
          await this.rootDriver.execRaw(
            'CREATE INDEX IF NOT EXISTS resource_policies_lookup ON resource_policies(collection, record_id)',
          )
        } catch {
          /* read-only db */
        }
      }
      this.baseHasResourcePolicies = true
    } catch {
      this.baseHasResourcePolicies = false
    }
    return this.baseHasResourcePolicies
  }

  private async isUnclaimedInBase(id: string): Promise<boolean> {
    if (!(await this.resourcePoliciesAvailableInBase())) return false
    const p = createSqlParams(this.rootDriver.dialect)
    const claimed = await queryOneNativeOrFallback<{ ok?: number }>(
      this.rootDriver,
      `SELECT 1 AS ok FROM resource_policies WHERE collection = '/agents' AND record_id = ${p.add(id)} LIMIT 1`,
      p.params,
    )
    return claimed?.ok !== 1
  }

  async loadEvent(id: string, seq: number): Promise<SessionEvent | undefined> {
    const filter = this.resolveFilter()
    const wsId = this.resolveWorkspaceId(filter?.workspaceId, false)
    const evDriver = this.eventsDriverForWorkspace(wsId, false)
    await this.ensureDriversReady(this.sqlDriverForWorkspace(wsId, false), evDriver)
    const p1 = createSqlParams(evDriver.dialect)
    let row = await queryOneNativeOrFallback<{ event_json?: string }>(
      evDriver,
      `SELECT event_json FROM events WHERE session_id = ${p1.add(id)} AND seq = ${p1.add(seq)} LIMIT 1`,
      p1.params,
    )
    if (!row?.event_json && this.isShardedWorkspace(wsId) && filter?.includeUnclaimed && (await this.isUnclaimedInBase(id))) {
      const baseEv = this.eventsDriverForWorkspace('', false)
      const p2 = createSqlParams(baseEv.dialect)
      row = await queryOneNativeOrFallback<{ event_json?: string }>(
        baseEv,
        `SELECT event_json FROM events WHERE session_id = ${p2.add(id)} AND seq = ${p2.add(seq)} LIMIT 1`,
        p2.params,
      )
    }
    if (!row?.event_json) return undefined
    try {
      return JSON.parse(row.event_json) as SessionEvent
    } catch {
      return undefined
    }
  }

  async loadEventsAfter(
    id: string,
    afterSeq: number,
  ): Promise<
    | {
        meta: Omit<SessionRecord, 'events'>
        events: SessionEvent[]
        totalEvents: number
        latestSeq: number
      }
    | undefined
  > {
    const filter = this.resolveFilter()
    const wsId = this.resolveWorkspaceId(filter?.workspaceId, false)
    let wsDriver = this.sqlDriverForWorkspace(wsId, false)
    let evDriver = this.eventsDriverForWorkspace(wsId, false)
    await this.ensureDriversReady(wsDriver, evDriver)
    const p1 = createSqlParams(wsDriver.dialect)
    let row = await queryOneNativeOrFallback<
      Pick<SessionRow, 'id' | 'version' | 'project_json' | 'mascot_json' | 'config_json' | 'event_count'>
    >(
      wsDriver,
      `SELECT id, version, project_json, mascot_json, config_json, event_count FROM agents WHERE id = ${p1.add(id)}`,
      p1.params,
    )
    if (!row && this.isShardedWorkspace(wsId) && filter?.includeUnclaimed && (await this.isUnclaimedInBase(id))) {
      const p2 = createSqlParams(this.rootDriver.dialect)
      row = await queryOneNativeOrFallback<
        Pick<SessionRow, 'id' | 'version' | 'project_json' | 'mascot_json' | 'config_json' | 'event_count'>
      >(
        this.rootDriver,
        `SELECT id, version, project_json, mascot_json, config_json, event_count FROM agents WHERE id = ${p2.add(id)}`,
        p2.params,
      )
      if (row) {
        wsDriver = this.rootDriver
        evDriver = this.eventsDriverForWorkspace('', false)
      }
    }
    if (!row) return undefined
    if (Number(row.version) !== SESSION_FORMAT_VERSION) {
      throw new Error(`unsupported session version ${row.version}`)
    }
    const pEv = createSqlParams(evDriver.dialect)
    const eventRows = await queryNativeOrFallback<{ event_json: string }>(
      evDriver,
      `SELECT event_json FROM events WHERE session_id = ${pEv.add(id)} AND seq > ${pEv.add(afterSeq)} ORDER BY seq ASC`,
      pEv.params,
    )
    const events = eventRows.map((item) => JSON.parse(item.event_json) as SessionEvent)
    let latestSeq = afterSeq
    if (events.length > 0) {
      latestSeq = events[events.length - 1]!.seq
    } else {
      const pLast = createSqlParams(evDriver.dialect)
      const lastRow = await queryOneNativeOrFallback<{ seq?: number }>(
        evDriver,
        `SELECT seq FROM events WHERE session_id = ${pLast.add(id)} ORDER BY seq DESC LIMIT 1`,
        pLast.params,
      )
      latestSeq = typeof lastRow?.seq === 'number' ? lastRow.seq : -1
    }
    const project = parseProject(row.project_json)
    const mascot = parseMascot(row.mascot_json)
    const config = parseConfig(row.config_json)
    return {
      meta: {
        id: row.id,
        version: Number(row.version),
        ...(project ? { project } : {}),
        ...(mascot ? { mascot } : {}),
        ...(config ? { config } : {}),
      },
      events,
      totalEvents: Number(row.event_count) || 0,
      latestSeq,
    }
  }

  async load(id: string): Promise<SessionRecord | undefined> {
    const filter = this.resolveFilter()
    const wsId = this.resolveWorkspaceId(filter?.workspaceId, false)
    const wsDriver = this.sqlDriverForWorkspace(wsId, false)
    let evDriver = this.eventsDriverForWorkspace(wsId, false)
    await this.ensureDriversReady(wsDriver, evDriver)
    const p1 = createSqlParams(wsDriver.dialect)
    let row = await queryOneNativeOrFallback<
      Pick<SessionRow, 'id' | 'version' | 'project_json' | 'mascot_json' | 'config_json'>
    >(
      wsDriver,
      `SELECT id, version, project_json, mascot_json, config_json FROM agents WHERE id = ${p1.add(id)}`,
      p1.params,
    )
    if (!row && this.isShardedWorkspace(wsId) && filter?.includeUnclaimed && (await this.isUnclaimedInBase(id))) {
      const p2 = createSqlParams(this.rootDriver.dialect)
      row = await queryOneNativeOrFallback<
        Pick<SessionRow, 'id' | 'version' | 'project_json' | 'mascot_json' | 'config_json'>
      >(
        this.rootDriver,
        `SELECT id, version, project_json, mascot_json, config_json FROM agents WHERE id = ${p2.add(id)}`,
        p2.params,
      )
      if (row) {
        evDriver = this.eventsDriverForWorkspace('', false)
      }
    }
    if (!row) return undefined
    if (Number(row.version) !== SESSION_FORMAT_VERSION) {
      throw new Error(`unsupported session version ${row.version}`)
    }
    const pEv = createSqlParams(evDriver.dialect)
    const eventRows = await queryNativeOrFallback<{ event_json: string }>(
      evDriver,
      `SELECT event_json FROM events WHERE session_id = ${pEv.add(id)} ORDER BY seq ASC`,
      pEv.params,
    )
    const events = eventRows.map((item) => JSON.parse(item.event_json) as SessionEvent)
    const project = parseProject(row.project_json)
    const mascot = parseMascot(row.mascot_json)
    const config = parseConfig(row.config_json)
    return {
      id: row.id,
      version: Number(row.version),
      events,
      ...(project ? { project } : {}),
      ...(mascot ? { mascot } : {}),
      ...(config ? { config } : {}),
    }
  }

  async loadMany(ids: string[]): Promise<Map<string, SessionRecord>> {
    const out = new Map<string, SessionRecord>()
    const uniqueIds = [...new Set(ids.filter(Boolean))]
    if (uniqueIds.length === 0) return out
    const filter = this.resolveFilter()
    const wsId = this.resolveWorkspaceId(filter?.workspaceId, false)
    const wsDriver = this.sqlDriverForWorkspace(wsId, false)
    const evDriver = this.eventsDriverForWorkspace(wsId, false)
    await this.ensureDriversReady(wsDriver, evDriver)

    const loadFromDrivers = async (
      targetWs: SqlDriverPort,
      targetEv: SqlDriverPort,
      targetIds: string[],
      unclaimedOnly = false,
    ) => {
      const CHUNK = sqlBatchChunkSize(targetWs, { pg: 2000, sqlite: 200 })
      for (let offset = 0; offset < targetIds.length; offset += CHUNK) {
        const chunk = targetIds.slice(offset, offset + CHUNK)
        const pa = createSqlParams(targetWs.dialect)
        const agentSql = unclaimedOnly
          ? `SELECT a.id, a.version, a.project_json, a.mascot_json, a.config_json
             FROM agents a
             WHERE a.id ${pa.inList(chunk, 'text')}
               AND NOT EXISTS (
                 SELECT 1 FROM resource_policies rp
                 WHERE rp.collection = '/agents' AND rp.record_id = a.id
               )`
          : `SELECT id, version, project_json, mascot_json, config_json FROM agents WHERE id ${pa.inList(chunk, 'text')}`
        const agentRows = await queryNativeOrFallback<
          Pick<SessionRow, 'id' | 'version' | 'project_json' | 'mascot_json' | 'config_json'>
        >(targetWs, agentSql, pa.params)
        if (agentRows.length === 0) continue
        for (const row of agentRows) {
          if (Number(row.version) !== SESSION_FORMAT_VERSION) {
            throw new Error(`unsupported session version ${row.version}`)
          }
        }
        const foundIds = agentRows.map((r) => r.id)
        const pe = createSqlParams(targetEv.dialect)
        const eventRows = await queryNativeOrFallback<{ session_id: string; event_json: string }>(
          targetEv,
          `SELECT session_id, event_json FROM events WHERE session_id ${pe.inList(foundIds, 'text')} ORDER BY session_id ASC, seq ASC`,
          pe.params,
        )
        const eventsBySession = new Map<string, SessionEvent[]>()
        for (const item of eventRows) {
          let list = eventsBySession.get(item.session_id)
          if (!list) {
            list = []
            eventsBySession.set(item.session_id, list)
          }
          list.push(JSON.parse(item.event_json) as SessionEvent)
        }
        for (const row of agentRows) {
          const project = parseProject(row.project_json)
          const mascot = parseMascot(row.mascot_json)
          const config = parseConfig(row.config_json)
          out.set(row.id, {
            id: row.id,
            version: Number(row.version),
            events: eventsBySession.get(row.id) ?? [],
            ...(project ? { project } : {}),
            ...(mascot ? { mascot } : {}),
            ...(config ? { config } : {}),
          })
        }
      }
    }

    await loadFromDrivers(wsDriver, evDriver, uniqueIds, false)
    if (this.isShardedWorkspace(wsId) && filter?.includeUnclaimed && (await this.resourcePoliciesAvailableInBase())) {
      const missingIds = uniqueIds.filter((id) => !out.has(id))
      if (missingIds.length > 0) {
        await loadFromDrivers(this.rootDriver, this.eventsDriverForWorkspace('', false), missingIds, true)
      }
    }
    return out
  }

  /**
   * Native async heal candidate scan — queries `forEvents(wsId)` directly using portable
   * `strposSql` + `GROUP BY` without `ATTACH DATABASE eventsdb` or cross-DB `CROSS JOIN`!
   */
  async findHealCandidateIds(): Promise<string[]> {
    const wsId = this.resolveWorkspaceId()
    const wsDriver = this.sqlDriverForWorkspace(wsId)
    const evDriver = this.eventsDriverForWorkspace(wsId)
    await this.ensureDriversReady(wsDriver, evDriver)
    const dialect = evDriver.dialect

    const partialCond = `${strposSql(dialect, 'e.event_json', `'"partial":true'`)} > 0`
    const toolCallsCond = `${strposSql(dialect, 'e.event_json', `'"tool_calls"'`)} > 0`

    const rows = await queryNativeOrFallback<{ session_id: string }>(
      evDriver,
      `SELECT session_id
       FROM events
       WHERE type IN ('turn/start', 'turn/end', 'step/start', 'step/end')
       GROUP BY session_id
       HAVING
         COALESCE(MAX(CASE WHEN type = 'turn/start' THEN seq END), -1) > COALESCE(MAX(CASE WHEN type = 'turn/end' THEN seq END), -1)
         OR (
           COALESCE(MAX(CASE WHEN type = 'step/start' THEN seq END), -1) > COALESCE(MAX(CASE WHEN type = 'step/end' THEN seq END), -1)
           AND COALESCE(MAX(CASE WHEN type = 'step/start' THEN seq END), -1) > COALESCE(MAX(CASE WHEN type = 'turn/end' THEN seq END), -1)
         )
       UNION
       SELECT e.session_id
       FROM events e
       INNER JOIN (
         SELECT session_id, MAX(seq) AS max_seq FROM events GROUP BY session_id
       ) latest ON latest.session_id = e.session_id AND latest.max_seq = e.seq
       WHERE (e.type = 'tool/result' AND ${partialCond})
          OR (e.type = 'assistant/message' AND ${toolCallsCond})
          OR e.type IN ('turn/start', 'step/start', 'tool/call')`,
    )

    if (rows.length === 0) return []
    const candidates = rows.map((r) => r.session_id)
    const p = createSqlParams(wsDriver.dialect)
    const liveAgents = await queryNativeOrFallback<{ id: string }>(
      wsDriver,
      `SELECT id FROM agents WHERE id ${p.inList(candidates, 'text')}`,
      p.params,
    )
    const liveSet = new Set(liveAgents.map((a) => a.id))
    return candidates.filter((id) => liveSet.has(id))
  }

  async save(record: SessionRecord): Promise<void> {
    if (record.version !== SESSION_FORMAT_VERSION) {
      throw new Error(`unsupported session version ${record.version}`)
    }
    const wsId = this.resolveWorkspaceId()
    const wsDriver = this.sqlDriverForWorkspace(wsId)
    const evDriver = this.eventsDriverForWorkspace(wsId)
    await this.ensureDriversReady(wsDriver, evDriver)
    const title = sessionDisplayTitle(record)
    const stamped = Number((record as { updatedAt?: number }).updatedAt)
    const updatedAt = Number.isFinite(stamped) && stamped > 0 ? stamped : Date.now()
    const projectJson = record.project ? JSON.stringify(record.project) : null
    const mascotJson = record.mascot ? JSON.stringify(record.mascot) : null
    const eventCount = record.events.length
    const lastMessageAt = lastSpokenAt(record.events)
    const firstEventAt = record.events[0]?.ts ?? 0

    const pEx = createSqlParams(wsDriver.dialect)
    const existing = await queryOneNativeOrFallback<{
      event_count: number
      config_json: string | null
      updated_at: number
      first_event_at: number
    }>(
      wsDriver,
      `SELECT event_count, config_json, updated_at, first_event_at FROM agents WHERE id = ${pEx.add(record.id)}`,
      pEx.params,
    )

    const storedCount = Number(existing?.event_count ?? 0)
    const incomingCreatedAt = Number(record.config?.createdAt)
    const hasIncomingCreatedAt = Number.isFinite(incomingCreatedAt) && incomingCreatedAt > 0
    const existingConfig = !hasIncomingCreatedAt && existing ? parseConfig(existing.config_json) : undefined
    const existingCreatedAt = Number(existingConfig?.createdAt)
    const preservedCreatedAt = hasIncomingCreatedAt
      ? incomingCreatedAt
      : Number.isFinite(existingCreatedAt) && existingCreatedAt > 0
        ? existingCreatedAt
        : firstEventAt > 0
          ? firstEventAt
          : Number(existing?.first_event_at) > 0
            ? Number(existing!.first_event_at)
            : Number(existing?.updated_at) > 0
              ? Number(existing!.updated_at)
              : updatedAt
    const persistedConfig =
      record.config || preservedCreatedAt > 0
        ? { ...(record.config ?? {}), createdAt: preservedCreatedAt }
        : undefined
    const configJson = persistedConfig ? JSON.stringify(persistedConfig) : null

    const recordWithMarkers = record as RecordWithDirtySeqs
    const eventsWithMarker = record.events as EventsWithForceReplace
    const dirtySeqs = recordWithMarkers[SESSION_DIRTY_SEQS]
    const forceReplace = Boolean(recordWithMarkers[SESSION_FORCE_REPLACE] || eventsWithMarker[SESSION_FORCE_REPLACE])

    // 1. Upsert agents row
    const pUp = createSqlParams(wsDriver.dialect)
    await executeNativeOrFallback(
      wsDriver,
      `INSERT INTO agents (id, version, project_json, mascot_json, config_json, event_count, title, updated_at, last_message_at, first_event_at)
       VALUES (${pUp.add(record.id)}, ${pUp.add(record.version)}, ${pUp.add(projectJson)}, ${pUp.add(mascotJson)}, ${pUp.add(configJson)}, ${pUp.add(eventCount)}, ${pUp.add(title)}, ${pUp.add(updatedAt)}, ${pUp.add(lastMessageAt)}, ${pUp.add(firstEventAt)})
       ON CONFLICT(id) DO UPDATE SET
         version = EXCLUDED.version,
         project_json = EXCLUDED.project_json,
         mascot_json = EXCLUDED.mascot_json,
         config_json = EXCLUDED.config_json,
         event_count = EXCLUDED.event_count,
         title = EXCLUDED.title,
         updated_at = EXCLUDED.updated_at,
         last_message_at = EXCLUDED.last_message_at,
         first_event_at = EXCLUDED.first_event_at`,
      pUp.params,
    )

    // 2. Persist events in a single atomic transaction on events driver with batched multi-row upserts
    await evDriver.transaction(async (tx) => {
      const replaceAll = async () => {
        const pDel = createSqlParams(tx.dialect)
        await executeNativeOrFallback(
          tx,
          `DELETE FROM events WHERE session_id = ${pDel.add(record.id)}`,
          pDel.params,
        )
        if (record.events.length > 0) {
          await executeBatchInsert(tx, {
            table: 'events',
            columns: ['session_id', 'seq', 'ts', 'type', 'event_json'],
            rows: record.events,
            mapRow: (ev) => [record.id, ev.seq, ev.ts, ev.type, JSON.stringify(ev)],
            conflictColumns: ['session_id', 'seq'],
          })
        }
      }

      const upsertBatch = async (rowsToWrite: Array<[string, number, number, string, string]>) => {
        if (rowsToWrite.length === 0) return
        await executeBatchInsert(tx, {
          table: 'events',
          columns: ['session_id', 'seq', 'ts', 'type', 'event_json'],
          rows: rowsToWrite,
          conflictColumns: ['session_id', 'seq'],
        })
      }

      const collectDirtyRows = (beforeIndex: number): Array<[string, number, number, string, string]> => {
        const out: Array<[string, number, number, string, string]> = []
        if (!dirtySeqs?.size) return out
        for (const seq of dirtySeqs) {
          const targetIndex =
            record.events[seq]?.seq === seq ? seq : record.events.findIndex((item) => item.seq === seq)
          if (targetIndex < 0 || targetIndex >= beforeIndex) continue
          const target = record.events[targetIndex]!
          out.push([record.id, target.seq, target.ts, target.type, JSON.stringify(target)])
        }
        return out
      }

      if (forceReplace) {
        await replaceAll()
      } else if (storedCount === 0) {
        if (eventCount > 0) await replaceAll()
      } else if (eventCount < storedCount) {
        await replaceAll()
      } else if (eventCount === storedCount) {
        if (eventCount > 0) {
          const pLast = createSqlParams(tx.dialect)
          const last = await queryOneNativeOrFallback<{ seq: number; event_json: string }>(
            tx,
            `SELECT seq, event_json FROM events WHERE session_id = ${pLast.add(record.id)} ORDER BY seq DESC LIMIT 1`,
            pLast.params,
          )
          const expected = record.events.at(-1)
          if (!last || !expected || Number(last.seq) !== expected.seq) {
            await replaceAll()
          } else {
            const toWrite: Array<[string, number, number, string, string]> = []
            const expectedJson = JSON.stringify(expected)
            if (last.event_json !== expectedJson) {
              toWrite.push([record.id, expected.seq, expected.ts, expected.type, expectedJson])
            }
            for (const row of collectDirtyRows(eventCount)) {
              if (row[1] === expected.seq && toWrite.length > 0) continue
              toWrite.push(row)
            }
            await upsertBatch(toWrite)
          }
        }
      } else {
        const pLast = createSqlParams(tx.dialect)
        const last = await queryOneNativeOrFallback<{ seq: number; event_json: string }>(
          tx,
          `SELECT seq, event_json FROM events WHERE session_id = ${pLast.add(record.id)} ORDER BY seq DESC LIMIT 1`,
          pLast.params,
        )
        const prev = record.events[storedCount - 1]
        if (!last || !prev || Number(last.seq) !== prev.seq) {
          await replaceAll()
        } else {
          const toWrite: Array<[string, number, number, string, string]> = []
          const prevJson = JSON.stringify(prev)
          if (last.event_json !== prevJson) {
            toWrite.push([record.id, prev.seq, prev.ts, prev.type, prevJson])
          }
          for (const row of collectDirtyRows(storedCount)) {
            if (row[1] === prev.seq && toWrite.length > 0) continue
            toWrite.push(row)
          }
          for (let i = storedCount; i < record.events.length; i += 1) {
            const ev = record.events[i]!
            toWrite.push([record.id, ev.seq, ev.ts, ev.type, JSON.stringify(ev)])
          }
          await upsertBatch(toWrite)
        }
      }
    })

    dirtySeqs?.clear()
    if (forceReplace) {
      delete recordWithMarkers[SESSION_FORCE_REPLACE]
      delete eventsWithMarker[SESSION_FORCE_REPLACE]
    }

    this.rememberSummary(
      wsId,
      sqlRowToSessionSummary({
        id: record.id,
        version: record.version,
        project_json: projectJson,
        mascot_json: mascotJson,
        config_json: configJson,
        event_count: eventCount,
        title,
        updated_at: updatedAt,
        last_message_at: lastMessageAt,
        first_event_at: firstEventAt,
      }),
    )
  }

  async list(): Promise<string[]> {
    const filter = this.resolveFilter()
    const wsId = this.resolveWorkspaceId(filter?.workspaceId, false)
    const wsDriver = this.sqlDriverForWorkspace(wsId, false)
    await this.ensureDriversReady(wsDriver)
    const rows = await queryNativeOrFallback<{ id: string }>(wsDriver, 'SELECT id FROM agents ORDER BY updated_at DESC')
    const ids = rows.map((row) => row.id)
    if (this.isShardedWorkspace(wsId) && filter?.includeUnclaimed && (await this.resourcePoliciesAvailableInBase())) {
      const seen = new Set(ids)
      const unclaimed = await queryNativeOrFallback<{ id: string }>(
        this.rootDriver,
        `SELECT a.id FROM agents a
         WHERE NOT EXISTS (
           SELECT 1 FROM resource_policies rp2
           WHERE rp2.collection = '/agents' AND rp2.record_id = a.id
         )
         ORDER BY a.updated_at DESC`,
      )
      for (const item of unclaimed) {
        if (!seen.has(item.id)) {
          seen.add(item.id)
          ids.push(item.id)
        }
      }
    }
    return ids
  }

  async listSummaries(...args: [filter?: SessionSummaryFilter]): Promise<SessionSummary[]> {
    const filter = args.length > 0 ? args[0] : this.resolveFilter()
    const workspaceId = filter?.workspaceId?.trim() ?? ''
    const wsDriver = this.sqlDriverForWorkspace(workspaceId, false)
    await this.ensureDriversReady(wsDriver)
    const sharded = this.isShardedWorkspace(workspaceId)

    if (!sharded && workspaceId && (await this.resourcePoliciesAvailableInBase())) {
      const p = createSqlParams(wsDriver.dialect)
      const rows = filter?.includeUnclaimed
        ? await queryNativeOrFallback<SessionRow>(
            wsDriver,
            `SELECT a.id, a.version, a.project_json, a.mascot_json, a.config_json, a.event_count, a.title, a.updated_at, a.last_message_at, a.first_event_at
             FROM agents a
             WHERE EXISTS (
               SELECT 1 FROM resource_policies rp
               WHERE rp.workspace_id = ${p.add(workspaceId)} AND rp.collection = '/agents' AND rp.record_id = a.id
             ) OR NOT EXISTS (
               SELECT 1 FROM resource_policies rp2
               WHERE rp2.collection = '/agents' AND rp2.record_id = a.id
             )
             ORDER BY a.updated_at DESC`,
            p.params,
          )
        : await queryNativeOrFallback<SessionRow>(
            wsDriver,
            `SELECT a.id, a.version, a.project_json, a.mascot_json, a.config_json, a.event_count, a.title, a.updated_at, a.last_message_at, a.first_event_at
             FROM agents a
             INNER JOIN resource_policies rp
               ON rp.workspace_id = ${p.add(workspaceId)} AND rp.collection = '/agents' AND rp.record_id = a.id
             ORDER BY a.updated_at DESC`,
            p.params,
          )
      const summaries = rows.map(sqlRowToSessionSummary)
      for (const s of summaries) this.rememberSummary(workspaceId, s)
      return summaries
    }

    const rows = await queryNativeOrFallback<SessionRow>(
      wsDriver,
      `SELECT ${SUMMARY_SELECT_COLS} FROM agents ORDER BY updated_at DESC`,
    )
    if (sharded && filter?.includeUnclaimed && (await this.resourcePoliciesAvailableInBase())) {
      const seen = new Set(rows.map((r) => r.id))
      const unclaimed = await queryNativeOrFallback<SessionRow>(
        this.rootDriver,
        `SELECT a.id, a.version, a.project_json, a.mascot_json, a.config_json, a.event_count, a.title, a.updated_at, a.last_message_at, a.first_event_at
         FROM agents a
         WHERE NOT EXISTS (
           SELECT 1 FROM resource_policies rp2
           WHERE rp2.collection = '/agents' AND rp2.record_id = a.id
         )
         ORDER BY a.updated_at DESC`,
      )
      for (const item of unclaimed) {
        if (!seen.has(item.id)) {
          seen.add(item.id)
          rows.push(item)
        }
      }
      rows.sort((a, b) => Number(b.updated_at) - Number(a.updated_at))
    }
    const summaries = rows.map(sqlRowToSessionSummary)
    for (const s of summaries) this.rememberSummary(workspaceId, s)
    return summaries
  }

  async patchMascotAsync(
    id: string,
    mascot: SessionMascot,
    workspaceId?: string | SessionSummaryFilter,
  ): Promise<boolean> {
    const filter = this.resolveFilter(workspaceId)
    const wsId = this.resolveWorkspaceId(filter?.workspaceId, false)
    const wsDriver = this.sqlDriverForWorkspace(wsId, false)
    const mascotJson = JSON.stringify(mascot)
    const p1 = createSqlParams(wsDriver.dialect)
    const res = await executeNativeOrFallback(
      wsDriver,
      `UPDATE agents SET mascot_json = ${p1.add(mascotJson)} WHERE id = ${p1.add(id)}`,
      p1.params,
    )
    if (Number(res.changes) > 0) {
      const prev = this.summaryMemo.get(this.memoKey(wsId, id))
      if (prev) this.rememberSummary(wsId, { ...prev, mascot })
      return true
    }
    if (this.isShardedWorkspace(wsId) && filter?.includeUnclaimed && (await this.isUnclaimedInBase(id))) {
      const p2 = createSqlParams(this.rootDriver.dialect)
      const baseRes = await executeNativeOrFallback(
        this.rootDriver,
        `UPDATE agents SET mascot_json = ${p2.add(mascotJson)} WHERE id = ${p2.add(id)}`,
        p2.params,
      )
      if (Number(baseRes.changes) > 0) {
        const prev = this.summaryMemo.get(this.memoKey(wsId, id))
        if (prev) this.rememberSummary(wsId, { ...prev, mascot })
        return true
      }
    }
    return false
  }

  async peekSummaryAsync(id: string): Promise<SessionSummary | undefined> {
    const filter = this.resolveFilter()
    const wsId = this.resolveWorkspaceId(filter?.workspaceId, false)
    const wsDriver = this.sqlDriverForWorkspace(wsId, false)
    await this.ensureDriversReady(wsDriver)
    const p1 = createSqlParams(wsDriver.dialect)
    let row = await queryOneNativeOrFallback<SessionRow>(
      wsDriver,
      `SELECT ${SUMMARY_SELECT_COLS} FROM agents WHERE id = ${p1.add(id)}`,
      p1.params,
    )
    if (!row && this.isShardedWorkspace(wsId) && filter?.includeUnclaimed && (await this.isUnclaimedInBase(id))) {
      const p2 = createSqlParams(this.rootDriver.dialect)
      row = await queryOneNativeOrFallback<SessionRow>(
        this.rootDriver,
        `SELECT ${SUMMARY_SELECT_COLS} FROM agents WHERE id = ${p2.add(id)}`,
        p2.params,
      )
    }
    if (!row) return undefined
    const summary = sqlRowToSessionSummary(row)
    this.rememberSummary(wsId, summary)
    return summary
  }

  /** Non-blocking synchronous cache lookup. */
  peekSummary(id: string): SessionSummary | undefined {
    const filter = this.resolveFilter()
    const wsId = this.resolveWorkspaceId(filter?.workspaceId, false)
    const hit = this.summaryMemo.get(this.memoKey(wsId, id)) ?? this.summaryMemo.get(this.memoKey('', id))
    return hit ? cloneSessionSummary(hit) : undefined
  }

  async delete(id: string): Promise<boolean> {
    const filter = this.resolveFilter()
    const wsId = this.resolveWorkspaceId(filter?.workspaceId, false)
    const wsDriver = this.sqlDriverForWorkspace(wsId, false)
    const evDriver = this.eventsDriverForWorkspace(wsId, false)
    await this.ensureDriversReady(wsDriver, evDriver)

    const pEv = createSqlParams(evDriver.dialect)
    await executeNativeOrFallback(evDriver, `DELETE FROM events WHERE session_id = ${pEv.add(id)}`, pEv.params)
    const pAg = createSqlParams(wsDriver.dialect)
    const res = await executeNativeOrFallback(wsDriver, `DELETE FROM agents WHERE id = ${pAg.add(id)}`, pAg.params)
    let deleted = Number(res.changes) > 0

    if (this.isShardedWorkspace(wsId) && filter?.includeUnclaimed && (await this.isUnclaimedInBase(id))) {
      const baseEv = this.eventsDriverForWorkspace('', false)
      const pBEv = createSqlParams(baseEv.dialect)
      await executeNativeOrFallback(baseEv, `DELETE FROM events WHERE session_id = ${pBEv.add(id)}`, pBEv.params)
      const pBAg = createSqlParams(this.rootDriver.dialect)
      const baseRes = await executeNativeOrFallback(
        this.rootDriver,
        `DELETE FROM agents WHERE id = ${pBAg.add(id)}`,
        pBAg.params,
      )
      deleted = deleted || Number(baseRes.changes) > 0
    }
    this.forgetSummary(wsId, id)
    return deleted
  }

  close() {
    this.summaryMemo.clear()
    if (this.ownsDriver) {
      void this.rootDriver.close().catch(() => undefined)
    }
  }
}
