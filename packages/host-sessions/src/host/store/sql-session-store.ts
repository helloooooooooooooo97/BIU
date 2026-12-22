import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import {
  BATCH_INSERT_MAX_PARAMS,
  createSqlParams,
  executeBatchInsert,
  executeNativeOrFallback,
  greatestSql,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
  sqlBatchChunkSize,
  strposSql,
  type PortableSqlExecutor,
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
  extractLastTurnEnd,
  parseSessionConfigJson as parseConfig,
  parseSessionMascotJson as parseMascot,
  parseSessionProjectJson as parseProject,
  sqlRowToSessionSummary,
  type SessionLastTurnEnd,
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

const EVENTS_TABLE_COLUMNS = ['agent_id', 'seq', 'ts', 'type', 'event_json'] as const
const MAX_SINGLE_CHUNK_EVENT_ROWS = Math.max(1, Math.floor(BATCH_INSERT_MAX_PARAMS / EVENTS_TABLE_COLUMNS.length))
const MAX_PERSISTED_STATE_ENTRIES = 4096

type EventRowTuple = [string, number, number, string, string]

interface PersistedSessionState {
  version: number
  projectJson: string | null
  mascotJson: string | null
  configJson: string | null
  title: string
  eventCount: number
  createdAt: number
  updatedAt: number
  lastMessageAt: number
  firstEventAt: number
  lastSeq: number | null
  lastEventJson: string | null
}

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
  private lastTurnEndMemo = new Map<
    string,
    { eventCount: number; updatedAt: number; value: SessionLastTurnEnd | null }
  >()
  private reviewedCursorMemo = new Map<string, number>()
  /**
   * Bounded LRU of last persisted `(agents, events tail)` state per `(wsId, agentId)` for
   * local single-writer SQLite drivers. Avoids redundant `SELECT ... FROM agents` and
   * `SELECT seq, event_json FROM events ORDER BY seq DESC LIMIT 1` on hot incremental appends.
   */
  private persistedState = new Map<string, PersistedSessionState>()
  /** Tracks latest in-flight save token per `(wsId, agentId)` to detect overlapping writes/deletes. */
  private activeSaves = new Map<string, number>()
  private writeSeq = 0

  constructor(
    private readonly rootDriver: SqlDriverPort,
    private readonly ownsDriver = false,
  ) {}

  async prepare(): Promise<void> {}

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

  private resolveAccountId(explicitAccountId?: string): string {
    const raw = explicitAccountId !== undefined ? explicitAccountId : currentAccountId()
    return String(raw ?? '').trim() || 'local'
  }

  private reviewedCursorKey(wsId: string, accountId: string, agentId: string): string {
    return `${wsId}\0${accountId}\0${agentId}`
  }

  private rememberReviewedCursor(wsId: string, accountId: string, agentId: string, reviewedAt: number): void {
    if (!agentId || !Number.isFinite(reviewedAt) || reviewedAt <= 0) return
    if (this.reviewedCursorMemo.size > 8192) {
      this.reviewedCursorMemo.clear()
    }
    const key = this.reviewedCursorKey(wsId, accountId, agentId)
    const prev = this.reviewedCursorMemo.get(key) ?? 0
    this.reviewedCursorMemo.set(key, Math.max(prev, reviewedAt))
  }

  private forgetReviewedCursorsForAgent(wsId: string, agentId: string): void {
    const suffix = `\0${agentId}`
    for (const key of [...this.reviewedCursorMemo.keys()]) {
      if ((key.startsWith(`${wsId}\0`) || key.startsWith('\0')) && key.endsWith(suffix)) {
        this.reviewedCursorMemo.delete(key)
      }
    }
  }

  getReviewedAt(agentId: string, explicitAccountId?: string): number | undefined {
    const id = String(agentId ?? '').trim()
    if (!id) return undefined
    const filter = this.resolveFilter()
    const wsId = this.resolveWorkspaceId(filter?.workspaceId, false)
    const accountId = this.resolveAccountId(explicitAccountId)
    const hit = this.reviewedCursorMemo.get(this.reviewedCursorKey(wsId, accountId, id))
    return typeof hit === 'number' && Number.isFinite(hit) && hit > 0 ? hit : undefined
  }

  async getReviewedAtAsync(agentId: string, explicitAccountId?: string): Promise<number | undefined> {
    const id = String(agentId ?? '').trim()
    if (!id) return undefined
    const map = await this.hydrateReviewedAts([id], explicitAccountId)
    return map.get(id)
  }

  async hydrateReviewedAts(
    agentIds: ReadonlyArray<string>,
    explicitAccountId?: string,
  ): Promise<Map<string, number>> {
    const out = new Map<string, number>()
    const uniqueIds = [...new Set(agentIds.map((id) => String(id ?? '').trim()).filter(Boolean))]
    if (!uniqueIds.length) return out
    const filter = this.resolveFilter()
    const wsId = this.resolveWorkspaceId(filter?.workspaceId, false)
    const accountId = this.resolveAccountId(explicitAccountId)
    const wsDriver = this.sqlDriverForWorkspace(wsId, false)
    const CHUNK = sqlBatchChunkSize(wsDriver, { pg: 500, sqlite: 200 })
    try {
      for (let offset = 0; offset < uniqueIds.length; offset += CHUNK) {
        const chunkIds = uniqueIds.slice(offset, offset + CHUNK)
        const p = createSqlParams(wsDriver.dialect)
        const acctPh = p.add(accountId)
        const rows = await queryNativeOrFallback<{ agent_id: string; reviewed_at: number | string }>(
          wsDriver,
          `SELECT agent_id, reviewed_at
           FROM agent_read_cursors
           WHERE account_id = ${acctPh} AND agent_id ${p.inList(chunkIds, 'text')}`,
          p.params,
        )
        const seen = new Set<string>()
        for (const row of rows) {
          const id = String(row.agent_id ?? '').trim()
          const ts = Number(row.reviewed_at)
          if (!id || !Number.isFinite(ts) || ts <= 0) continue
          seen.add(id)
          this.rememberReviewedCursor(wsId, accountId, id, ts)
          out.set(id, this.reviewedCursorMemo.get(this.reviewedCursorKey(wsId, accountId, id)) ?? ts)
        }
        for (const id of chunkIds) {
          if (!seen.has(id)) {
            const cached = this.reviewedCursorMemo.get(this.reviewedCursorKey(wsId, accountId, id))
            if (typeof cached === 'number' && cached > 0) out.set(id, cached)
          }
        }
      }
    } catch {
      // Minimal/legacy SQLite fixtures without agent_read_cursors fall back cleanly to memory cache
      for (const id of uniqueIds) {
        const cached = this.reviewedCursorMemo.get(this.reviewedCursorKey(wsId, accountId, id))
        if (typeof cached === 'number' && cached > 0) out.set(id, cached)
      }
    }
    return out
  }

  async markReviewed(agentId: string, reviewedAt: number, explicitAccountId?: string): Promise<number> {
    const id = String(agentId ?? '').trim()
    if (!id) return 0
    const ts = Number.isFinite(reviewedAt) && reviewedAt > 0 ? Math.floor(reviewedAt) : Date.now()
    const now = Date.now()
    const filter = this.resolveFilter()
    const wsId = this.resolveWorkspaceId(filter?.workspaceId, false)
    const accountId = this.resolveAccountId(explicitAccountId)
    const wsDriver = this.sqlDriverForWorkspace(wsId, false)
    const p = createSqlParams(wsDriver.dialect)
    const acctPh = p.add(accountId)
    const agPh = p.add(id)
    const tsPh = p.add(ts)
    const nowPh = p.add(now)
    const maxReviewedSql = greatestSql(wsDriver.dialect, 'agent_read_cursors.reviewed_at', 'EXCLUDED.reviewed_at')
    const maxUpdatedSql = greatestSql(wsDriver.dialect, 'agent_read_cursors.updated_at', 'EXCLUDED.updated_at')
    await executeNativeOrFallback(
      wsDriver,
      `INSERT INTO agent_read_cursors (account_id, agent_id, reviewed_at, updated_at)
       VALUES (${acctPh}, ${agPh}, ${tsPh}, ${nowPh})
       ON CONFLICT (account_id, agent_id) DO UPDATE SET
         reviewed_at = ${maxReviewedSql},
         updated_at = ${maxUpdatedSql}`,
      p.params,
    )
    const readP = createSqlParams(wsDriver.dialect)
    const row = await queryOneNativeOrFallback<{ reviewed_at: number | string }>(
      wsDriver,
      `SELECT reviewed_at FROM agent_read_cursors WHERE account_id = ${readP.add(accountId)} AND agent_id = ${readP.add(id)}`,
      readP.params,
    )
    const stored = Number(row?.reviewed_at)
    const effective = Number.isFinite(stored) && stored > 0 ? Math.max(stored, ts) : ts
    this.rememberReviewedCursor(wsId, accountId, id, effective)
    return this.reviewedCursorMemo.get(this.reviewedCursorKey(wsId, accountId, id)) ?? effective
  }

  private rememberSummary(wsId: string, summary: SessionSummary) {
    if (this.summaryMemo.size > 4096) {
      this.summaryMemo.clear()
    }
    this.summaryMemo.set(this.memoKey(wsId, summary.id), cloneSessionSummary(summary))
  }

  private forgetSummary(wsId: string, id: string) {
    this.summaryMemo.delete(this.memoKey(wsId, id))
    this.lastTurnEndMemo.delete(this.memoKey(wsId, id))
    if (wsId) {
      this.summaryMemo.delete(this.memoKey('', id))
      this.lastTurnEndMemo.delete(this.memoKey('', id))
    }
  }

  private rememberLastTurnEnd(
    wsId: string,
    id: string,
    eventCount: number,
    updatedAt: number,
    value: SessionLastTurnEnd | null,
  ): void {
    if (this.lastTurnEndMemo.size > 4096) {
      this.lastTurnEndMemo.clear()
    }
    this.lastTurnEndMemo.set(this.memoKey(wsId, id), {
      eventCount,
      updatedAt,
      value: value ? { ...value } : null,
    })
  }

  private parseLastTurnEndRow(row: {
    type?: string
    ts?: number | string | null
    event_json?: string | null
  }): SessionLastTurnEnd | null {
    if (!row || row.type === 'turn/start') return null
    if (row.type !== 'turn/end') return null
    const rawTs = Number(row.ts)
    let endedAt = Number.isFinite(rawTs) && rawTs > 0 ? rawTs : 0
    let reason: string | undefined
    if (row.event_json) {
      try {
        const parsed = JSON.parse(row.event_json) as { ts?: unknown; reason?: unknown }
        if (endedAt <= 0 && typeof parsed.ts === 'number' && Number.isFinite(parsed.ts) && parsed.ts > 0) {
          endedAt = parsed.ts
        }
        if (typeof parsed.reason === 'string' && parsed.reason.trim()) {
          reason = parsed.reason.trim()
        }
      } catch {
        /* ignore malformed event_json */
      }
    }
    if (endedAt <= 0) return null
    return reason ? { endedAt, reason } : { endedAt }
  }

  /**
   * Hydrate latest completed `turn/end` metadata for a bounded set of session summaries
   * using indexed tail lookups on `(agent_id, seq)` — never loads full event streams.
   */
  async hydrateLastTurnEnds(
    items: ReadonlyArray<{ id: string; eventCount: number; updatedAt: number }>,
    explicitWsId?: string,
    unclaimedIds?: ReadonlySet<string>,
  ): Promise<Map<string, SessionLastTurnEnd | undefined>> {
    const out = new Map<string, SessionLastTurnEnd | undefined>()
    if (!items.length) return out
    const wsId = this.resolveWorkspaceId(explicitWsId, false)
    const wsMisses: Array<{ id: string; eventCount: number; updatedAt: number }> = []
    const baseMisses: Array<{ id: string; eventCount: number; updatedAt: number }> = []

    for (const item of items) {
      const id = item.id
      if (!id) continue
      const eventCount = Number(item.eventCount) || 0
      const updatedAt = Number(item.updatedAt) || 0
      if (eventCount <= 1) {
        out.set(id, undefined)
        continue
      }
      const cached = this.lastTurnEndMemo.get(this.memoKey(wsId, id))
      if (cached && cached.eventCount === eventCount && cached.updatedAt === updatedAt) {
        out.set(id, cached.value ? { ...cached.value } : undefined)
        continue
      }
      if (unclaimedIds?.has(id)) baseMisses.push({ id, eventCount, updatedAt })
      else wsMisses.push({ id, eventCount, updatedAt })
    }

    const fetchFromDriver = async (
      driver: SqlDriverPort,
      targets: Array<{ id: string; eventCount: number; updatedAt: number }>,
    ) => {
      if (!targets.length) return
      const targetById = new Map(targets.map((t) => [t.id, t]))
      const found = new Map<string, SessionLastTurnEnd | null>()
      if (driver.dialect === 'postgres') {
        const CHUNK = sqlBatchChunkSize(driver, { pg: 500, sqlite: 200 })
        for (let offset = 0; offset < targets.length; offset += CHUNK) {
          const chunkIds = targets.slice(offset, offset + CHUNK).map((t) => t.id)
          const p = createSqlParams(driver.dialect)
          const rows = await queryNativeOrFallback<{
            agent_id: string
            ts: number
            type: string
            event_json: string
          }>(
            driver,
            `SELECT DISTINCT ON (agent_id) agent_id, ts, type, event_json
             FROM events
             WHERE agent_id ${p.inList(chunkIds, 'text')}
               AND type IN ('turn/start', 'turn/end')
             ORDER BY agent_id, seq DESC`,
            p.params,
          )
          for (const row of rows) {
            found.set(row.agent_id, this.parseLastTurnEndRow(row))
          }
        }
      } else {
        await Promise.all(
          targets.map(async (target) => {
            const p = createSqlParams(driver.dialect)
            const row = await queryOneNativeOrFallback<{
              ts: number
              type: string
              event_json: string
            }>(
              driver,
              `SELECT ts, type, event_json
               FROM events
               WHERE agent_id = ${p.add(target.id)}
                 AND type IN ('turn/start', 'turn/end')
               ORDER BY seq DESC
               LIMIT 1`,
              p.params,
            )
            found.set(target.id, row ? this.parseLastTurnEndRow(row) : null)
          }),
        )
      }
      for (const [id, target] of targetById) {
        const val = found.get(id) ?? null
        this.rememberLastTurnEnd(wsId, id, target.eventCount, target.updatedAt, val)
        out.set(id, val ? { ...val } : undefined)
      }
    }

    if (wsMisses.length) {
      await fetchFromDriver(this.eventsDriverForWorkspace(wsId, false), wsMisses)
    }
    if (baseMisses.length) {
      await fetchFromDriver(this.eventsDriverForWorkspace('', false), baseMisses)
    }
    return out
  }

  private applyCachedLastTurnEnds(wsId: string, summaries: SessionSummary[]): SessionSummary[] {
    return summaries.map((summary) => {
      const cached = this.lastTurnEndMemo.get(this.memoKey(wsId, summary.id))
      if (!cached || cached.eventCount !== summary.eventCount || cached.updatedAt !== summary.updatedAt) {
        return summary
      }
      if (!cached.value) return summary
      return {
        ...summary,
        lastTurnEndedAt: cached.value.endedAt,
        ...(cached.value.reason ? { lastTurnEndReason: cached.value.reason } : {}),
      }
    })
  }

  private applyLastTurnEndMap(
    summaries: SessionSummary[],
    ends: Map<string, SessionLastTurnEnd | undefined>,
  ): SessionSummary[] {
    return summaries.map((summary) => {
      const end = ends.get(summary.id)
      if (!end) return summary
      return {
        ...summary,
        lastTurnEndedAt: end.endedAt,
        ...(end.reason ? { lastTurnEndReason: end.reason } : {}),
      }
    })
  }

  private isLocalSqliteCacheEligible(wsDriver: SqlDriverPort, evDriver: SqlDriverPort): boolean {
    return (
      wsDriver.dialect === 'sqlite' &&
      evDriver.dialect === 'sqlite' &&
      !wsDriver.isDistributed &&
      !evDriver.isDistributed
    )
  }

  private getPersistedState(wsId: string, id: string): PersistedSessionState | undefined {
    const key = this.memoKey(wsId, id)
    const hit = this.persistedState.get(key)
    if (!hit) return undefined
    this.persistedState.delete(key)
    this.persistedState.set(key, hit)
    return hit
  }

  private rememberPersistedState(wsId: string, id: string, state: PersistedSessionState) {
    const key = this.memoKey(wsId, id)
    if (this.persistedState.has(key)) {
      this.persistedState.delete(key)
    } else if (this.persistedState.size >= MAX_PERSISTED_STATE_ENTRIES) {
      const oldest = this.persistedState.keys().next().value
      if (oldest !== undefined) this.persistedState.delete(oldest)
    }
    this.persistedState.set(key, state)
  }

  private invalidatePersistedState(wsId: string, id: string) {
    const key = this.memoKey(wsId, id)
    this.persistedState.delete(key)
    this.activeSaves.delete(key)
    if (wsId) {
      const baseKey = this.memoKey('', id)
      this.persistedState.delete(baseKey)
      this.activeSaves.delete(baseKey)
    }
  }

  private async resourcePoliciesAvailableInBase(): Promise<boolean> {
    if (this.baseHasResourcePolicies !== null) return this.baseHasResourcePolicies
    try {
      await queryOneNativeOrFallback<{ ok?: number }>(
        this.rootDriver,
        `SELECT 1 AS ok FROM resource_policies LIMIT 1`,
      )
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
    const p1 = createSqlParams(evDriver.dialect)
    let row = await queryOneNativeOrFallback<{ event_json?: string }>(
      evDriver,
      `SELECT event_json FROM events WHERE agent_id = ${p1.add(id)} AND seq = ${p1.add(seq)} LIMIT 1`,
      p1.params,
    )
    if (!row?.event_json && this.isShardedWorkspace(wsId) && filter?.includeUnclaimed && (await this.isUnclaimedInBase(id))) {
      const baseEv = this.eventsDriverForWorkspace('', false)
      const p2 = createSqlParams(baseEv.dialect)
      row = await queryOneNativeOrFallback<{ event_json?: string }>(
        baseEv,
        `SELECT event_json FROM events WHERE agent_id = ${p2.add(id)} AND seq = ${p2.add(seq)} LIMIT 1`,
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
      `SELECT event_json FROM events WHERE agent_id = ${pEv.add(id)} AND seq > ${pEv.add(afterSeq)} ORDER BY seq ASC`,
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
        `SELECT seq FROM events WHERE agent_id = ${pLast.add(id)} ORDER BY seq DESC LIMIT 1`,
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
    let loadedFromBaseFallback = false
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
      if (row) {
        evDriver = this.eventsDriverForWorkspace('', false)
        loadedFromBaseFallback = true
      }
    }
    if (!row) return undefined
    if (Number(row.version) !== SESSION_FORMAT_VERSION) {
      throw new Error(`unsupported session version ${row.version}`)
    }
    const pEv = createSqlParams(evDriver.dialect)
    const eventRows = await queryNativeOrFallback<{ event_json: string }>(
      evDriver,
      `SELECT event_json FROM events WHERE agent_id = ${pEv.add(id)} ORDER BY seq ASC`,
      pEv.params,
    )
    const events = eventRows.map((item) => JSON.parse(item.event_json) as SessionEvent)
    const project = parseProject(row.project_json)
    const mascot = parseMascot(row.mascot_json)
    const config = parseConfig(row.config_json)
    if (
      !loadedFromBaseFallback &&
      this.isLocalSqliteCacheEligible(wsDriver, evDriver) &&
      !this.activeSaves.has(this.memoKey(wsId, row.id)) &&
      Number(row.event_count) === events.length
    ) {
      const lastEvent = events.at(-1)
      const lastEventJson = eventRows.at(-1)?.event_json ?? null
      const parsedCreatedAt = Number(config?.createdAt)
      this.rememberPersistedState(wsId, row.id, {
        version: Number(row.version),
        projectJson: row.project_json ?? null,
        mascotJson: row.mascot_json ?? null,
        configJson: row.config_json ?? null,
        title: row.title ?? '',
        eventCount: events.length,
        createdAt: Number.isFinite(parsedCreatedAt) && parsedCreatedAt > 0 ? parsedCreatedAt : 0,
        updatedAt: Number(row.updated_at) || 0,
        lastMessageAt: Number(row.last_message_at) || 0,
        firstEventAt: Number(row.first_event_at) || 0,
        lastSeq: lastEvent ? lastEvent.seq : null,
        lastEventJson: lastEvent ? lastEventJson : null,
      })
    }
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
        const eventRows = await queryNativeOrFallback<{ agent_id: string; event_json: string }>(
          targetEv,
          `SELECT agent_id, event_json FROM events WHERE agent_id ${pe.inList(foundIds, 'text')} ORDER BY agent_id ASC, seq ASC`,
          pe.params,
        )
        const eventsBySession = new Map<string, SessionEvent[]>()
        for (const item of eventRows) {
          let list = eventsBySession.get(item.agent_id)
          if (!list) {
            list = []
            eventsBySession.set(item.agent_id, list)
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
    const dialect = evDriver.dialect

    const partialCond = `${strposSql(dialect, 'e.event_json', `'"partial":true'`)} > 0`
    const toolCallsCond = `${strposSql(dialect, 'e.event_json', `'"tool_calls"'`)} > 0`

    const rows = await queryNativeOrFallback<{ agent_id: string }>(
      evDriver,
      `SELECT agent_id
       FROM events
       WHERE type IN ('turn/start', 'turn/end', 'step/start', 'step/end')
       GROUP BY agent_id
       HAVING
         COALESCE(MAX(CASE WHEN type = 'turn/start' THEN seq END), -1) > COALESCE(MAX(CASE WHEN type = 'turn/end' THEN seq END), -1)
         OR (
           COALESCE(MAX(CASE WHEN type = 'step/start' THEN seq END), -1) > COALESCE(MAX(CASE WHEN type = 'step/end' THEN seq END), -1)
           AND COALESCE(MAX(CASE WHEN type = 'step/start' THEN seq END), -1) > COALESCE(MAX(CASE WHEN type = 'turn/end' THEN seq END), -1)
         )
       UNION
       SELECT e.agent_id
       FROM events e
       INNER JOIN (
         SELECT agent_id, MAX(seq) AS max_seq FROM events GROUP BY agent_id
       ) latest ON latest.agent_id = e.agent_id AND latest.max_seq = e.seq
       WHERE (e.type = 'tool/result' AND ${partialCond})
          OR (e.type = 'assistant/message' AND ${toolCallsCond})
          OR e.type IN ('turn/start', 'step/start', 'tool/call')`,
    )

    if (rows.length === 0) return []
    const candidates = rows.map((r) => r.agent_id)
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
    const title = sessionDisplayTitle(record)
    const stamped = Number((record as { updatedAt?: number }).updatedAt)
    const updatedAt = Number.isFinite(stamped) && stamped > 0 ? stamped : Date.now()
    const projectJson = record.project ? JSON.stringify(record.project) : null
    const mascotJson = record.mascot ? JSON.stringify(record.mascot) : null
    const eventCount = record.events.length
    const lastMessageAt = lastSpokenAt(record.events)
    const firstEventAt = record.events[0]?.ts ?? 0

    const recordWithMarkers = record as RecordWithDirtySeqs
    const eventsWithMarker = record.events as EventsWithForceReplace
    const dirtySeqs = recordWithMarkers[SESSION_DIRTY_SEQS]
    const forceReplace = Boolean(recordWithMarkers[SESSION_FORCE_REPLACE] || eventsWithMarker[SESSION_FORCE_REPLACE])

    const stateKey = this.memoKey(wsId, record.id)
    const myToken = ++this.writeSeq
    const hasOverlap = this.activeSaves.has(stateKey)
    this.activeSaves.set(stateKey, myToken)

    const localCacheEligible = this.isLocalSqliteCacheEligible(wsDriver, evDriver)
    const cached =
      localCacheEligible && !forceReplace && !hasOverlap
        ? this.getPersistedState(wsId, record.id)
        : undefined

    try {
      let storedCount: number
      let existingCreatedAt: number
      let existingFirstEventAt: number
      let existingUpdatedAt: number

      const incomingCreatedAt = Number(record.config?.createdAt)
      const hasIncomingCreatedAt = Number.isFinite(incomingCreatedAt) && incomingCreatedAt > 0

      if (cached) {
        storedCount = cached.eventCount
        existingCreatedAt = cached.createdAt
        existingFirstEventAt = cached.firstEventAt
        existingUpdatedAt = cached.updatedAt
      } else {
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
        storedCount = Number(existing?.event_count ?? 0)
        const existingConfig = !hasIncomingCreatedAt && existing ? parseConfig(existing.config_json) : undefined
        existingCreatedAt = Number(existingConfig?.createdAt)
        existingFirstEventAt = Number(existing?.first_event_at ?? 0)
        existingUpdatedAt = Number(existing?.updated_at ?? 0)
      }

      const preservedCreatedAt = hasIncomingCreatedAt
        ? incomingCreatedAt
        : Number.isFinite(existingCreatedAt) && existingCreatedAt > 0
          ? existingCreatedAt
          : firstEventAt > 0
            ? firstEventAt
            : existingFirstEventAt > 0
              ? existingFirstEventAt
              : existingUpdatedAt > 0
                ? existingUpdatedAt
                : updatedAt
      const persistedConfig =
        record.config || preservedCreatedAt > 0
          ? { ...(record.config ?? {}), createdAt: preservedCreatedAt }
          : undefined
      const configJson = persistedConfig ? JSON.stringify(persistedConfig) : null

      const agentRowUnchanged =
        cached !== undefined &&
        cached.version === record.version &&
        cached.projectJson === projectJson &&
        cached.mascotJson === mascotJson &&
        cached.configJson === configJson &&
        cached.eventCount === eventCount &&
        cached.title === title &&
        cached.updatedAt === updatedAt &&
        cached.lastMessageAt === lastMessageAt &&
        cached.firstEventAt === firstEventAt

      const collectDirtyRows = (beforeIndex: number): EventRowTuple[] => {
        const out: EventRowTuple[] = []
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

      type EventsPlan =
        | { kind: 'noop' }
        | { kind: 'replaceAll' }
        | { kind: 'upsert'; rows: EventRowTuple[] }
        | { kind: 'queryAndSync' }

      let plan: EventsPlan
      if (forceReplace) {
        plan = { kind: 'replaceAll' }
      } else if (storedCount === 0) {
        plan = eventCount > 0 ? { kind: 'replaceAll' } : { kind: 'noop' }
      } else if (eventCount < storedCount) {
        plan = { kind: 'replaceAll' }
      } else if (cached) {
        if (eventCount === storedCount) {
          const expected = record.events.at(-1)
          if (cached.lastSeq === null || cached.lastEventJson === null || !expected || cached.lastSeq !== expected.seq) {
            plan = { kind: 'replaceAll' }
          } else {
            const toWrite: EventRowTuple[] = []
            const expectedJson = JSON.stringify(expected)
            const pushedExpected = cached.lastEventJson !== expectedJson
            if (pushedExpected) {
              toWrite.push([record.id, expected.seq, expected.ts, expected.type, expectedJson])
            }
            for (const row of collectDirtyRows(eventCount)) {
              if (pushedExpected && row[1] === expected.seq) continue
              toWrite.push(row)
            }
            plan = toWrite.length > 0 ? { kind: 'upsert', rows: toWrite } : { kind: 'noop' }
          }
        } else {
          const prev = record.events[storedCount - 1]
          if (cached.lastSeq === null || cached.lastEventJson === null || !prev || cached.lastSeq !== prev.seq) {
            plan = { kind: 'replaceAll' }
          } else {
            const toWrite: EventRowTuple[] = []
            const prevJson = JSON.stringify(prev)
            const pushedPrev = cached.lastEventJson !== prevJson
            if (pushedPrev) {
              toWrite.push([record.id, prev.seq, prev.ts, prev.type, prevJson])
            }
            for (const row of collectDirtyRows(storedCount)) {
              if (pushedPrev && row[1] === prev.seq) continue
              toWrite.push(row)
            }
            for (let i = storedCount; i < record.events.length; i += 1) {
              const ev = record.events[i]!
              toWrite.push([record.id, ev.seq, ev.ts, ev.type, JSON.stringify(ev)])
            }
            plan = toWrite.length > 0 ? { kind: 'upsert', rows: toWrite } : { kind: 'noop' }
          }
        }
      } else {
        plan = { kind: 'queryAndSync' }
      }

      let nextLastSeq: number | null = eventCount === 0 ? null : (cached?.lastSeq ?? null)
      let nextLastEventJson: string | null = eventCount === 0 ? null : (cached?.lastEventJson ?? null)

      const noteUpsertedRows = (rows: readonly EventRowTuple[]) => {
        for (const row of rows) {
          if (nextLastSeq === null || row[1] >= nextLastSeq) {
            nextLastSeq = row[1]
            nextLastEventJson = row[4]
          }
        }
      }

      const upsertAgent = async (exec: PortableSqlExecutor) => {
        if (agentRowUnchanged) return
        const pUp = createSqlParams(exec.dialect)
        await executeNativeOrFallback(
          exec,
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
      }

      const upsertBatch = async (exec: PortableSqlExecutor, rowsToWrite: EventRowTuple[]) => {
        if (rowsToWrite.length === 0) return
        await executeBatchInsert(exec, {
          table: 'events',
          columns: EVENTS_TABLE_COLUMNS,
          rows: rowsToWrite,
          conflictColumns: ['agent_id', 'seq'],
        })
        noteUpsertedRows(rowsToWrite)
      }

      const replaceAll = async (tx: SqlTx) => {
        nextLastSeq = null
        nextLastEventJson = null
        const pDel = createSqlParams(tx.dialect)
        await executeNativeOrFallback(
          tx,
          `DELETE FROM events WHERE agent_id = ${pDel.add(record.id)}`,
          pDel.params,
        )
        if (record.events.length > 0) {
          await executeBatchInsert(tx, {
            table: 'events',
            columns: EVENTS_TABLE_COLUMNS,
            rows: record.events,
            mapRow: (ev) => {
              const json = JSON.stringify(ev)
              if (nextLastSeq === null || ev.seq >= nextLastSeq) {
                nextLastSeq = ev.seq
                nextLastEventJson = json
              }
              return [record.id, ev.seq, ev.ts, ev.type, json]
            },
            conflictColumns: ['agent_id', 'seq'],
          })
        }
      }

      const runEventsPlan = async (tx: SqlTx) => {
        if (plan.kind === 'noop') return
        if (plan.kind === 'replaceAll') {
          await replaceAll(tx)
          return
        }
        if (plan.kind === 'upsert') {
          await upsertBatch(tx, plan.rows)
          return
        }
        // Cold cache / distributed path: verify DB tail seq & payload inside tx
        const pLast = createSqlParams(tx.dialect)
        const last = await queryOneNativeOrFallback<{ seq: number; event_json: string }>(
          tx,
          `SELECT seq, event_json FROM events WHERE agent_id = ${pLast.add(record.id)} ORDER BY seq DESC LIMIT 1`,
          pLast.params,
        )
        if (eventCount === storedCount) {
          const expected = record.events.at(-1)
          if (!last || !expected || Number(last.seq) !== expected.seq) {
            await replaceAll(tx)
          } else {
            nextLastSeq = Number(last.seq)
            nextLastEventJson = last.event_json
            const toWrite: EventRowTuple[] = []
            const expectedJson = JSON.stringify(expected)
            const pushedExpected = last.event_json !== expectedJson
            if (pushedExpected) {
              toWrite.push([record.id, expected.seq, expected.ts, expected.type, expectedJson])
            }
            for (const row of collectDirtyRows(eventCount)) {
              if (pushedExpected && row[1] === expected.seq) continue
              toWrite.push(row)
            }
            await upsertBatch(tx, toWrite)
          }
        } else {
          const prev = record.events[storedCount - 1]
          if (!last || !prev || Number(last.seq) !== prev.seq) {
            await replaceAll(tx)
          } else {
            nextLastSeq = Number(last.seq)
            nextLastEventJson = last.event_json
            const toWrite: EventRowTuple[] = []
            const prevJson = JSON.stringify(prev)
            const pushedPrev = last.event_json !== prevJson
            if (pushedPrev) {
              toWrite.push([record.id, prev.seq, prev.ts, prev.type, prevJson])
            }
            for (const row of collectDirtyRows(storedCount)) {
              if (pushedPrev && row[1] === prev.seq) continue
              toWrite.push(row)
            }
            for (let i = storedCount; i < record.events.length; i += 1) {
              const ev = record.events[i]!
              toWrite.push([record.id, ev.seq, ev.ts, ev.type, JSON.stringify(ev)])
            }
            await upsertBatch(tx, toWrite)
          }
        }
      }

      if (wsDriver === evDriver) {
        if (plan.kind === 'noop') {
          await upsertAgent(wsDriver)
        } else {
          await wsDriver.transaction(async (tx) => {
            await upsertAgent(tx)
            await runEventsPlan(tx)
          })
        }
      } else {
        await upsertAgent(wsDriver)
        if (plan.kind === 'upsert' && plan.rows.length <= MAX_SINGLE_CHUNK_EVENT_ROWS) {
          // Single multi-row INSERT ... ON CONFLICT is already atomic in SQLite without BEGIN/COMMIT overhead.
          await upsertBatch(evDriver, plan.rows)
        } else if (plan.kind !== 'noop') {
          await evDriver.transaction(runEventsPlan)
        }
      }

      dirtySeqs?.clear()
      if (forceReplace) {
        delete recordWithMarkers[SESSION_FORCE_REPLACE]
        delete eventsWithMarker[SESSION_FORCE_REPLACE]
      }

      if (localCacheEligible) {
        if (this.activeSaves.get(stateKey) === myToken) {
          this.rememberPersistedState(wsId, record.id, {
            version: record.version,
            projectJson,
            mascotJson,
            configJson,
            title,
            eventCount,
            createdAt: preservedCreatedAt,
            updatedAt,
            lastMessageAt,
            firstEventAt,
            lastSeq: nextLastSeq,
            lastEventJson: nextLastEventJson,
          })
        } else {
          this.persistedState.delete(stateKey)
        }
      }

      const lastTurnEnd = extractLastTurnEnd(record.events)
      this.rememberLastTurnEnd(wsId, record.id, eventCount, updatedAt, lastTurnEnd ?? null)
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
          ...(lastTurnEnd
            ? { last_turn_ended_at: lastTurnEnd.endedAt, last_turn_end_reason: lastTurnEnd.reason }
            : {}),
        }),
      )
    } catch (err) {
      this.invalidatePersistedState(wsId, record.id)
      throw err
    } finally {
      if (this.activeSaves.get(stateKey) === myToken) {
        this.activeSaves.delete(stateKey)
      }
    }
  }

  async list(): Promise<string[]> {
    const filter = this.resolveFilter()
    const wsId = this.resolveWorkspaceId(filter?.workspaceId, false)
    const wsDriver = this.sqlDriverForWorkspace(wsId, false)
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
      const rawSummaries = rows.map(sqlRowToSessionSummary)
      // Keep listSummaries free of events-table queries (see diagnostics-fixes.test.ts);
      // reuse already-memoized turn-end metadata and let /agents list/listPage/peekSummaryAsync hydrate cold rows.
      const summaries = this.applyCachedLastTurnEnds(workspaceId, rawSummaries)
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
    const rawSummaries = rows.map(sqlRowToSessionSummary)
    const summaries = this.applyCachedLastTurnEnds(workspaceId, rawSummaries)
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
      this.invalidatePersistedState(wsId, id)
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
        this.invalidatePersistedState(wsId, id)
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
    let fromBase = false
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
      fromBase = Boolean(row)
    }
    if (!row) return undefined
    const raw = sqlRowToSessionSummary(row)
    const ends = await this.hydrateLastTurnEnds(
      [raw],
      wsId,
      fromBase ? new Set([id]) : undefined,
    )
    const [summary] = this.applyLastTurnEndMap([raw], ends)
    const resolved = summary ?? raw
    this.rememberSummary(wsId, resolved)
    return resolved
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

    this.invalidatePersistedState(wsId, id)

    const pEv = createSqlParams(evDriver.dialect)
    await executeNativeOrFallback(evDriver, `DELETE FROM events WHERE agent_id = ${pEv.add(id)}`, pEv.params)
    const pAg = createSqlParams(wsDriver.dialect)
    const res = await executeNativeOrFallback(wsDriver, `DELETE FROM agents WHERE id = ${pAg.add(id)}`, pAg.params)
    try {
      const pCur = createSqlParams(wsDriver.dialect)
      await executeNativeOrFallback(
        wsDriver,
        `DELETE FROM agent_read_cursors WHERE agent_id = ${pCur.add(id)}`,
        pCur.params,
      )
    } catch {
      /* ignore if table absent in minimal test schema */
    }
    let deleted = Number(res.changes) > 0

    if (this.isShardedWorkspace(wsId) && filter?.includeUnclaimed && (await this.isUnclaimedInBase(id))) {
      const baseEv = this.eventsDriverForWorkspace('', false)
      const pBEv = createSqlParams(baseEv.dialect)
      await executeNativeOrFallback(baseEv, `DELETE FROM events WHERE agent_id = ${pBEv.add(id)}`, pBEv.params)
      const pBAg = createSqlParams(this.rootDriver.dialect)
      const baseRes = await executeNativeOrFallback(
        this.rootDriver,
        `DELETE FROM agents WHERE id = ${pBAg.add(id)}`,
        pBAg.params,
      )
      deleted = deleted || Number(baseRes.changes) > 0
    }
    this.forgetSummary(wsId, id)
    this.forgetReviewedCursorsForAgent(wsId, id)
    this.invalidatePersistedState(wsId, id)
    return deleted
  }

  close() {
    this.summaryMemo.clear()
    this.lastTurnEndMemo.clear()
    this.reviewedCursorMemo.clear()
    this.persistedState.clear()
    this.activeSaves.clear()
    if (this.ownsDriver) {
      void this.rootDriver.close().catch(() => undefined)
    }
  }
}
