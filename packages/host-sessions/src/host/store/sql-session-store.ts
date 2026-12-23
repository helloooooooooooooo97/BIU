import { createHash } from 'node:crypto'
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
import {
  SESSION_WINDOW_STATE,
  SESSION_WORKSPACE_ID,
  WINDOW_MAX_EVENTS,
  isTruncatedToolDetail,
  type SessionMeta,
  type SessionTailResult,
  type SessionWindowState,
} from '../service/record-helpers.ts'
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
  [SESSION_WORKSPACE_ID]?: string
  [SESSION_WINDOW_STATE]?: SessionWindowState
}

type EventsWithForceReplace = SessionEvent[] & {
  [SESSION_FORCE_REPLACE]?: boolean
}

const SUMMARY_SELECT_COLS =
  'id, version, project_json, mascot_json, config_json, event_count, title, updated_at, last_message_at, first_event_at'

const EVENTS_TABLE_COLUMNS = ['agent_id', 'seq', 'ts', 'type', 'event_json'] as const
const MAX_SINGLE_CHUNK_EVENT_ROWS = Math.max(1, Math.floor(BATCH_INSERT_MAX_PARAMS / EVENTS_TABLE_COLUMNS.length))
const MAX_PERSISTED_STATE_ENTRIES = 4096
const DEFAULT_AGENTS_STATS_THROTTLE_MS = 2_000
const DEFAULT_PROMPT_BLOB_MIN_BYTES = 1024
const MAX_PROMPT_BLOB_CACHE_ENTRIES = 256
const MAX_KNOWN_BLOBS_PER_DRIVER = 1024
const MAX_REVIEWED_CURSOR_SCOPES = 256

function agentsStatsThrottleMs(): number {
  const raw = process.env.BIU_AGENTS_STATS_THROTTLE_MS
  if (raw === undefined || raw === '') return DEFAULT_AGENTS_STATS_THROTTLE_MS
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_AGENTS_STATS_THROTTLE_MS
}

function isPromptBlobDedupEnabled(): boolean {
  return process.env.BIU_PROMPT_BLOB_DEDUP !== '0'
}

function promptBlobMinBytes(): number {
  const raw = process.env.BIU_PROMPT_BLOB_MIN_BYTES
  if (raw === undefined || raw === '') return DEFAULT_PROMPT_BLOB_MIN_BYTES
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_PROMPT_BLOB_MIN_BYTES
}

function isMissingPromptBlobsTableError(err: unknown): boolean {
  const msg = String((err as { message?: unknown })?.message ?? err ?? '')
  return /prompt_blobs/i.test(msg) && /no such table|does not exist|unknown table/i.test(msg)
}

type EventRowTuple = [string, number, number, string, string]

interface PersistedSessionState {
  version: number
  projectJson: string | null
  mascotJson: string | null
  configJson: string | null
  title: string
  /** Actual event row count stored in the `events` table. */
  eventCount: number
  /** Latest stats written to the `agents` metadata row (may lag when statsDirty=true). */
  agentsEventCount: number
  agentsUpdatedAt: number
  agentsLastMessageAt: number
  lastStatsWriteAt: number
  statsDirty: boolean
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
  /** Write-through cache for `agent_read_cursors`: Map<`${wsId}:${accountId}`, Map<agentId, reviewedAt>>. */
  private reviewedCursorCache = new Map<string, Map<string, number>>()
  private reviewedCursorHydratedScopes = new Set<string>()
  /** Per-driver availability and known-hash set for `prompt_blobs` content-addressed dedup. */
  private promptBlobsAvailable = new WeakMap<SqlDriverPort, boolean>()
  private knownPromptBlobs = new WeakMap<SqlDriverPort, Set<string>>()
  private promptBlobContentCache = new Map<string, string>()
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

  private reviewedCursorScopeKey(wsId: string, accountId: string): string {
    return `${wsId}:${accountId}`
  }

  private getOrCreateReviewedScopeMap(scopeKey: string): Map<string, number> {
    let map = this.reviewedCursorCache.get(scopeKey)
    if (!map) {
      if (this.reviewedCursorCache.size >= MAX_REVIEWED_CURSOR_SCOPES) {
        const oldest = this.reviewedCursorCache.keys().next().value
        if (oldest !== undefined) {
          this.reviewedCursorCache.delete(oldest)
          this.reviewedCursorHydratedScopes.delete(oldest)
        }
      }
      map = new Map<string, number>()
      this.reviewedCursorCache.set(scopeKey, map)
    }
    return map
  }

  private rememberReviewedCursor(wsId: string, accountId: string, agentId: string, reviewedAt: number): void {
    if (!agentId || !Number.isFinite(reviewedAt) || reviewedAt <= 0) return
    const scopeKey = this.reviewedCursorScopeKey(wsId, accountId)
    const map = this.getOrCreateReviewedScopeMap(scopeKey)
    const prev = map.get(agentId) ?? 0
    map.set(agentId, Math.max(prev, reviewedAt))
  }

  private forgetReviewedCursorsForAgent(wsId: string, agentId: string): void {
    const wsPrefix = `${wsId}:`
    for (const [scopeKey, map] of this.reviewedCursorCache.entries()) {
      if (scopeKey.startsWith(wsPrefix) || scopeKey.startsWith(':')) {
        map.delete(agentId)
      }
    }
  }

  /** Invalidates write-through `agent_read_cursors` cache for a scope, workspace, or globally. */
  invalidateReviewedCursors(wsId?: string, accountId?: string): void {
    if (wsId === undefined && accountId === undefined) {
      this.reviewedCursorCache.clear()
      this.reviewedCursorHydratedScopes.clear()
      return
    }
    if (wsId !== undefined && accountId !== undefined) {
      const scopeKey = this.reviewedCursorScopeKey(wsId, accountId)
      this.reviewedCursorCache.delete(scopeKey)
      this.reviewedCursorHydratedScopes.delete(scopeKey)
      return
    }
    const prefix = `${wsId ?? ''}:`
    for (const scopeKey of [...this.reviewedCursorCache.keys()]) {
      if (scopeKey.startsWith(prefix)) {
        this.reviewedCursorCache.delete(scopeKey)
        this.reviewedCursorHydratedScopes.delete(scopeKey)
      }
    }
  }

  getReviewedAt(agentId: string, explicitAccountId?: string): number | undefined {
    const id = String(agentId ?? '').trim()
    if (!id) return undefined
    const filter = this.resolveFilter()
    const wsId = this.resolveWorkspaceId(filter?.workspaceId, false)
    const accountId = this.resolveAccountId(explicitAccountId)
    const scopeKey = this.reviewedCursorScopeKey(wsId, accountId)
    const hit = this.reviewedCursorCache.get(scopeKey)?.get(id)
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
    const scopeKey = this.reviewedCursorScopeKey(wsId, accountId)
    const wsDriver = this.sqlDriverForWorkspace(wsId, false)

    // Fast path for single-writer local SQLite: warm the entire (wsId:accountId) cursor map once,
    // then serve all subsequent hydrateReviewedAts calls directly from memory with 0 SQL queries.
    if (!wsDriver.isDistributed) {
      if (this.reviewedCursorHydratedScopes.has(scopeKey)) {
        const cachedScope = this.reviewedCursorCache.get(scopeKey)
        if (cachedScope) {
          for (const id of uniqueIds) {
            const ts = cachedScope.get(id)
            if (typeof ts === 'number' && ts > 0) out.set(id, ts)
          }
        }
        return out
      }
      try {
        const p = createSqlParams(wsDriver.dialect)
        const rows = await queryNativeOrFallback<{ agent_id: string; reviewed_at: number | string }>(
          wsDriver,
          `SELECT agent_id, reviewed_at FROM agent_read_cursors WHERE account_id = ${p.add(accountId)}`,
          p.params,
        )
        const scopeMap = this.getOrCreateReviewedScopeMap(scopeKey)
        for (const row of rows) {
          const id = String(row.agent_id ?? '').trim()
          const ts = Number(row.reviewed_at)
          if (!id || !Number.isFinite(ts) || ts <= 0) continue
          scopeMap.set(id, Math.max(scopeMap.get(id) ?? 0, ts))
        }
        this.reviewedCursorHydratedScopes.add(scopeKey)
        for (const id of uniqueIds) {
          const ts = scopeMap.get(id)
          if (typeof ts === 'number' && ts > 0) out.set(id, ts)
        }
        return out
      } catch {
        const cachedScope = this.reviewedCursorCache.get(scopeKey)
        if (cachedScope) {
          for (const id of uniqueIds) {
            const ts = cachedScope.get(id)
            if (typeof ts === 'number' && ts > 0) out.set(id, ts)
          }
        }
        return out
      }
    }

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
          const effective = this.reviewedCursorCache.get(scopeKey)?.get(id) ?? ts
          out.set(id, effective)
        }
        for (const id of chunkIds) {
          if (!seen.has(id)) {
            const cached = this.reviewedCursorCache.get(scopeKey)?.get(id)
            if (typeof cached === 'number' && cached > 0) out.set(id, cached)
          }
        }
      }
    } catch {
      // Minimal/legacy SQLite fixtures without agent_read_cursors fall back cleanly to memory cache
      const cachedScope = this.reviewedCursorCache.get(scopeKey)
      if (cachedScope) {
        for (const id of uniqueIds) {
          const cached = cachedScope.get(id)
          if (typeof cached === 'number' && cached > 0) out.set(id, cached)
        }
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
    const scopeKey = this.reviewedCursorScopeKey(wsId, accountId)
    const wsDriver = this.sqlDriverForWorkspace(wsId, false)

    const cachedPrev = this.reviewedCursorCache.get(scopeKey)?.get(id) ?? 0
    if (!wsDriver.isDistributed && cachedPrev >= ts) {
      return cachedPrev
    }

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

    let effective = Math.max(cachedPrev, ts)
    if (wsDriver.isDistributed || !this.reviewedCursorHydratedScopes.has(scopeKey)) {
      const readP = createSqlParams(wsDriver.dialect)
      const row = await queryOneNativeOrFallback<{ reviewed_at: number | string }>(
        wsDriver,
        `SELECT reviewed_at FROM agent_read_cursors WHERE account_id = ${readP.add(accountId)} AND agent_id = ${readP.add(id)}`,
        readP.params,
      )
      const stored = Number(row?.reviewed_at)
      if (Number.isFinite(stored) && stored > 0) {
        effective = Math.max(effective, stored)
      }
    }
    this.rememberReviewedCursor(wsId, accountId, id, effective)
    return this.reviewedCursorCache.get(scopeKey)?.get(id) ?? effective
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

  private rememberPromptBlobContent(sha256: string, content: string): void {
    if (this.promptBlobContentCache.has(sha256)) {
      this.promptBlobContentCache.delete(sha256)
    } else if (this.promptBlobContentCache.size >= MAX_PROMPT_BLOB_CACHE_ENTRIES) {
      const oldest = this.promptBlobContentCache.keys().next().value
      if (oldest !== undefined) this.promptBlobContentCache.delete(oldest)
    }
    this.promptBlobContentCache.set(sha256, content)
  }

  private getKnownPromptBlobs(driver: SqlDriverPort): Set<string> {
    let set = this.knownPromptBlobs.get(driver)
    if (!set) {
      set = new Set<string>()
      this.knownPromptBlobs.set(driver, set)
    }
    return set
  }

  private encodeEventForStorage(
    ev: SessionEvent,
    evDriver: SqlDriverPort,
    pendingBlobs: Map<string, string>,
  ): string {
    if (
      ev.type === 'system/prompt' &&
      isPromptBlobDedupEnabled() &&
      this.promptBlobsAvailable.get(evDriver) !== false &&
      typeof ev.text === 'string' &&
      ev.text.length >= promptBlobMinBytes()
    ) {
      const sha256 = createHash('sha256').update(ev.text).digest('hex')
      pendingBlobs.set(sha256, ev.text)
      return JSON.stringify({ ...ev, text: '', promptBlobSha256: sha256 })
    }
    return JSON.stringify(ev)
  }

  private async persistPendingPromptBlobs(
    exec: PortableSqlExecutor,
    evDriver: SqlDriverPort,
    pendingBlobs: Map<string, string>,
  ): Promise<boolean> {
    if (pendingBlobs.size === 0) return true
    if (this.promptBlobsAvailable.get(evDriver) === false) return false
    const known = this.getKnownPromptBlobs(evDriver)
    const missing: Array<[string, string]> = []
    for (const [sha, content] of pendingBlobs.entries()) {
      this.rememberPromptBlobContent(sha, content)
      if (!known.has(sha)) missing.push([sha, content])
    }
    if (missing.length === 0) return true
    try {
      for (const [sha, content] of missing) {
        const p = createSqlParams(exec.dialect)
        await executeNativeOrFallback(
          exec,
          `INSERT INTO prompt_blobs (sha256, content) VALUES (${p.add(sha)}, ${p.add(content)}) ON CONFLICT(sha256) DO NOTHING`,
          p.params,
        )
        if (known.size >= MAX_KNOWN_BLOBS_PER_DRIVER) {
          known.clear()
        }
        known.add(sha)
      }
      this.promptBlobsAvailable.set(evDriver, true)
      return true
    } catch (err) {
      if (isMissingPromptBlobsTableError(err)) {
        this.promptBlobsAvailable.set(evDriver, false)
        return false
      }
      throw err
    }
  }

  private async hydratePromptBlobs(evDriver: SqlDriverPort, events: SessionEvent[]): Promise<void> {
    const refs: Array<{ event: SessionEvent & { text: string; promptBlobSha256?: string }; sha: string }> = []
    const missingHashes = new Set<string>()
    for (const ev of events) {
      if (ev.type !== 'system/prompt') continue
      const carrier = ev as SessionEvent & { text: string; promptBlobSha256?: unknown }
      if (typeof carrier.promptBlobSha256 !== 'string' || !carrier.promptBlobSha256) continue
      const sha = carrier.promptBlobSha256
      if (carrier.text) {
        delete carrier.promptBlobSha256
        continue
      }
      const cached = this.promptBlobContentCache.get(sha)
      if (cached !== undefined) {
        carrier.text = cached
        delete carrier.promptBlobSha256
        continue
      }
      refs.push({ event: carrier as SessionEvent & { text: string; promptBlobSha256?: string }, sha })
      missingHashes.add(sha)
    }
    if (refs.length === 0) return
    const hashes = [...missingHashes]
    const fetched = new Map<string, string>()
    const CHUNK = sqlBatchChunkSize(evDriver, { pg: 500, sqlite: 200 })
    try {
      for (let offset = 0; offset < hashes.length; offset += CHUNK) {
        const slice = hashes.slice(offset, offset + CHUNK)
        const p = createSqlParams(evDriver.dialect)
        const rows = await queryNativeOrFallback<{ sha256: string; content: string }>(
          evDriver,
          `SELECT sha256, content FROM prompt_blobs WHERE sha256 ${p.inList(slice, 'text')}`,
          p.params,
        )
        for (const row of rows) {
          if (typeof row.sha256 === 'string' && typeof row.content === 'string') {
            fetched.set(row.sha256, row.content)
            this.rememberPromptBlobContent(row.sha256, row.content)
          }
        }
      }
    } catch (err) {
      if (!isMissingPromptBlobsTableError(err)) throw err
    }
    for (const { event, sha } of refs) {
      const content = fetched.get(sha)
      if (content !== undefined) {
        event.text = content
        delete event.promptBlobSha256
      }
    }
  }

  private overlayPendingStatsOnRow<
    T extends { id: string; event_count: number; updated_at?: number | null; last_message_at?: number | null },
  >(wsId: string, row: T): T {
    const cached = this.persistedState.get(this.memoKey(wsId, row.id))
    if (!cached?.statsDirty) return row
    return {
      ...row,
      event_count: Math.max(Number(row.event_count) || 0, cached.eventCount),
      ...(row.updated_at !== undefined
        ? { updated_at: Math.max(Number(row.updated_at ?? 0) || 0, cached.updatedAt) }
        : {}),
      ...(row.last_message_at !== undefined
        ? { last_message_at: Math.max(Number(row.last_message_at ?? 0) || 0, cached.lastMessageAt) }
        : {}),
    }
  }

  private rowToSessionMeta(row: SessionRow, wsId = ''): SessionMeta {
    const effective = this.overlayPendingStatsOnRow(wsId, row)
    const project = parseProject(effective.project_json)
    const mascot = parseMascot(effective.mascot_json)
    const config = parseConfig(effective.config_json)
    const lastMessageAt = Number(effective.last_message_at) || 0
    return {
      id: effective.id,
      version: Number(effective.version),
      eventCount: Number(effective.event_count) || 0,
      updatedAt: Number(effective.updated_at) || 0,
      ...(lastMessageAt > 0 ? { lastMessageAt } : {}),
      ...(effective.title ? { title: effective.title } : {}),
      ...(project ? { project } : {}),
      ...(mascot ? { mascot } : {}),
      ...(config ? { config } : {}),
    }
  }

  /** Lightweight metadata-only read from `agents` table (zero `events` queries). */
  async loadMeta(id: string): Promise<SessionMeta | undefined> {
    const filter = this.resolveFilter()
    const wsId = this.resolveWorkspaceId(filter?.workspaceId, false)
    const wsDriver = this.sqlDriverForWorkspace(wsId, false)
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
    if (Number(row.version) !== SESSION_FORMAT_VERSION) {
      throw new Error(`unsupported session version ${row.version}`)
    }
    return this.rowToSessionMeta(row, wsId)
  }

  /** Tail-only event read using `(agent_id, seq DESC)` index with `LIMIT`, hydrating `prompt_blobs`. */
  async loadTail(id: string, limit = WINDOW_MAX_EVENTS): Promise<SessionTailResult | undefined> {
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(Number(limit) || WINDOW_MAX_EVENTS)))
    const filter = this.resolveFilter()
    const wsId = this.resolveWorkspaceId(filter?.workspaceId, false)
    const wsDriver = this.sqlDriverForWorkspace(wsId, false)
    let evDriver = this.eventsDriverForWorkspace(wsId, false)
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
      }
    }
    if (!row) return undefined
    if (Number(row.version) !== SESSION_FORMAT_VERSION) {
      throw new Error(`unsupported session version ${row.version}`)
    }
    const pEv = createSqlParams(evDriver.dialect)
    const eventRows = await queryNativeOrFallback<{ event_json: string }>(
      evDriver,
      `SELECT event_json FROM events WHERE agent_id = ${pEv.add(id)} ORDER BY seq DESC LIMIT ${pEv.add(safeLimit + 1)}`,
      pEv.params,
    )
    const hasMore = eventRows.length > safeLimit
    const sliced = hasMore ? eventRows.slice(0, safeLimit) : eventRows
    sliced.reverse()
    const events = sliced.map((item) => JSON.parse(item.event_json) as SessionEvent)
    await this.hydratePromptBlobs(evDriver, events)
    const latestSeq = events.length > 0 ? events[events.length - 1]!.seq : -1
    const meta = this.rowToSessionMeta(row, wsId)
    const totalEvents = Math.max(meta.eventCount, events.length)
    return {
      meta,
      events,
      totalEvents,
      latestSeq,
      hasMore,
    }
  }

  async loadEvent(id: string, seq: number): Promise<SessionEvent | undefined> {
    const filter = this.resolveFilter()
    const wsId = this.resolveWorkspaceId(filter?.workspaceId, false)
    let evDriver = this.eventsDriverForWorkspace(wsId, false)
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
      if (row?.event_json) evDriver = baseEv
    }
    if (!row?.event_json) return undefined
    try {
      const ev = JSON.parse(row.event_json) as SessionEvent
      await this.hydratePromptBlobs(evDriver, [ev])
      return ev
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
    await this.hydratePromptBlobs(evDriver, events)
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
    const pendingState = this.persistedState.get(this.memoKey(wsId, row.id))
    const totalEvents = pendingState?.statsDirty
      ? Math.max(Number(row.event_count) || 0, pendingState.eventCount)
      : Number(row.event_count) || 0
    return {
      meta: {
        id: row.id,
        version: Number(row.version),
        ...(project ? { project } : {}),
        ...(mascot ? { mascot } : {}),
        ...(config ? { config } : {}),
      },
      events,
      totalEvents,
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
    await this.hydratePromptBlobs(evDriver, events)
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
      const rowUpdatedAt = Number(row.updated_at) || 0
      const rowLastMsgAt = Number(row.last_message_at) || 0
      this.rememberPersistedState(wsId, row.id, {
        version: Number(row.version),
        projectJson: row.project_json ?? null,
        mascotJson: row.mascot_json ?? null,
        configJson: row.config_json ?? null,
        title: row.title ?? '',
        eventCount: events.length,
        agentsEventCount: Number(row.event_count) || events.length,
        agentsUpdatedAt: rowUpdatedAt,
        agentsLastMessageAt: rowLastMsgAt,
        lastStatsWriteAt: Date.now(),
        statsDirty: false,
        createdAt: Number.isFinite(parsedCreatedAt) && parsedCreatedAt > 0 ? parsedCreatedAt : 0,
        updatedAt: rowUpdatedAt,
        lastMessageAt: rowLastMsgAt,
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
        const allParsedEvents: SessionEvent[] = []
        for (const item of eventRows) {
          let list = eventsBySession.get(item.agent_id)
          if (!list) {
            list = []
            eventsBySession.set(item.agent_id, list)
          }
          const parsed = JSON.parse(item.event_json) as SessionEvent
          list.push(parsed)
          allParsedEvents.push(parsed)
        }
        await this.hydratePromptBlobs(targetEv, allParsedEvents)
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
    const recordWithMarkers = record as RecordWithDirtySeqs
    const cachedRecordWs = recordWithMarkers[SESSION_WORKSPACE_ID]
    const reqWs = currentRequestWorkspaceId().trim()
    const wsId = reqWs ? reqWs : cachedRecordWs !== undefined ? cachedRecordWs : this.resolveWorkspaceId()
    const wsDriver = this.sqlDriverForWorkspace(wsId, false)
    const evDriver = this.eventsDriverForWorkspace(wsId, false)
    const windowState = recordWithMarkers[SESSION_WINDOW_STATE]
    const trimmedHead = windowState?.trimmedHeadCount ?? 0
    const title = sessionDisplayTitle(record)
    const stamped = Number((record as { updatedAt?: number }).updatedAt)
    const updatedAt = Number.isFinite(stamped) && stamped > 0 ? stamped : Date.now()
    const projectJson = record.project ? JSON.stringify(record.project) : null
    const mascotJson = record.mascot ? JSON.stringify(record.mascot) : null
    const eventCount = trimmedHead + record.events.length
    const lastMessageAt = Math.max(windowState?.lastMessageAt ?? 0, lastSpokenAt(record.events))
    const firstEventAt = windowState?.firstEventAt || record.events[0]?.ts || 0

    const eventsWithMarker = record.events as EventsWithForceReplace
    const dirtySeqs = recordWithMarkers[SESSION_DIRTY_SEQS]
    const forceReplace = Boolean(
      (recordWithMarkers[SESSION_FORCE_REPLACE] || eventsWithMarker[SESSION_FORCE_REPLACE]) && trimmedHead === 0,
    )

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

      const pendingBlobs = new Map<string, string>()
      const rawEventsBySeq = new Map<number, SessionEvent>()

      const encodeRow = (ev: SessionEvent): EventRowTuple | null => {
        if (ev.type === 'tool/result' && isTruncatedToolDetail(ev.detail)) {
          return null
        }
        const json = this.encodeEventForStorage(ev, evDriver, pendingBlobs)
        if (ev.type === 'system/prompt') {
          rawEventsBySeq.set(ev.seq, ev)
        }
        return [record.id, ev.seq, ev.ts, ev.type, json]
      }

      const collectDirtyRows = (beforeLocalIndex: number): EventRowTuple[] => {
        const out: EventRowTuple[] = []
        if (!dirtySeqs?.size) return out
        for (const seq of dirtySeqs) {
          const hintedIndex = seq - trimmedHead
          const targetIndex =
            hintedIndex >= 0 && record.events[hintedIndex]?.seq === seq
              ? hintedIndex
              : record.events.findIndex((item) => item.seq === seq)
          if (targetIndex < 0 || targetIndex >= beforeLocalIndex) continue
          const target = record.events[targetIndex]!
          const encoded = encodeRow(target)
          if (encoded) out.push(encoded)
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
      } else if (storedCount === 0 && trimmedHead === 0) {
        plan = eventCount > 0 ? { kind: 'replaceAll' } : { kind: 'noop' }
      } else if (eventCount < storedCount && trimmedHead === 0) {
        plan = { kind: 'replaceAll' }
      } else if (cached) {
        const localStoredCount = storedCount - trimmedHead
        if (eventCount === storedCount) {
          const expected = record.events.at(-1)
          if (
            cached.lastSeq === null ||
            cached.lastEventJson === null ||
            !expected ||
            cached.lastSeq !== expected.seq
          ) {
            plan = trimmedHead === 0 ? { kind: 'replaceAll' } : { kind: 'queryAndSync' }
          } else {
            const toWrite: EventRowTuple[] = []
            const expectedRow = encodeRow(expected)
            const pushedExpected = expectedRow !== null && cached.lastEventJson !== expectedRow[4]
            if (pushedExpected && expectedRow) {
              toWrite.push(expectedRow)
            }
            for (const row of collectDirtyRows(record.events.length)) {
              if (pushedExpected && row[1] === expected.seq) continue
              toWrite.push(row)
            }
            plan = toWrite.length > 0 ? { kind: 'upsert', rows: toWrite } : { kind: 'noop' }
          }
        } else {
          const prev = localStoredCount > 0 ? record.events[localStoredCount - 1] : undefined
          if (
            cached.lastSeq === null ||
            cached.lastEventJson === null ||
            !prev ||
            cached.lastSeq !== prev.seq
          ) {
            if (trimmedHead > 0 && localStoredCount <= 0) {
              // All current in-memory events are newer than or start at the boundary; upsert them without deleting history.
              const toWrite: EventRowTuple[] = []
              for (const ev of record.events) {
                const encoded = encodeRow(ev)
                if (encoded) toWrite.push(encoded)
              }
              plan = toWrite.length > 0 ? { kind: 'upsert', rows: toWrite } : { kind: 'noop' }
            } else {
              plan = trimmedHead === 0 ? { kind: 'replaceAll' } : { kind: 'queryAndSync' }
            }
          } else {
            const toWrite: EventRowTuple[] = []
            const prevRow = encodeRow(prev)
            const pushedPrev = prevRow !== null && cached.lastEventJson !== prevRow[4]
            if (pushedPrev && prevRow) {
              toWrite.push(prevRow)
            }
            for (const row of collectDirtyRows(localStoredCount)) {
              if (pushedPrev && row[1] === prev.seq) continue
              toWrite.push(row)
            }
            for (let i = Math.max(0, localStoredCount); i < record.events.length; i += 1) {
              const ev = record.events[i]!
              const encoded = encodeRow(ev)
              if (encoded) toWrite.push(encoded)
            }
            plan = toWrite.length > 0 ? { kind: 'upsert', rows: toWrite } : { kind: 'noop' }
          }
        }
      } else {
        plan = { kind: 'queryAndSync' }
      }

      const metaDirty =
        cached === undefined ||
        forceReplace ||
        cached.version !== record.version ||
        cached.projectJson !== projectJson ||
        cached.mascotJson !== mascotJson ||
        cached.configJson !== configJson ||
        cached.title !== title ||
        cached.firstEventAt !== firstEventAt

      const statsChanged =
        cached === undefined ||
        cached.agentsEventCount !== eventCount ||
        cached.agentsUpdatedAt !== updatedAt ||
        cached.agentsLastMessageAt !== lastMessageAt

      const hasTurnBoundary =
        plan.kind === 'upsert'
          ? plan.rows.some((r) => r[3] === 'turn/start' || r[3] === 'turn/end')
          : plan.kind !== 'noop' &&
            (record.events.at(-1)?.type === 'turn/start' || record.events.at(-1)?.type === 'turn/end')

      const lastMessageChanged = cached === undefined || cached.agentsLastMessageAt !== lastMessageAt
      const now = Date.now()
      const throttleMs = agentsStatsThrottleMs()

      type AgentWriteAction = 'skip' | 'throttled' | 'statsUpdate' | 'upsert'
      let agentWriteAction: AgentWriteAction
      if (metaDirty) {
        agentWriteAction = 'upsert'
      } else if (!statsChanged && !cached.statsDirty) {
        agentWriteAction = 'skip'
      } else if (
        hasTurnBoundary ||
        lastMessageChanged ||
        throttleMs === 0 ||
        now - cached.lastStatsWriteAt >= throttleMs
      ) {
        agentWriteAction = 'statsUpdate'
      } else {
        agentWriteAction = 'throttled'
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

      const writeAgent = async (exec: PortableSqlExecutor) => {
        if (agentWriteAction === 'skip' || agentWriteAction === 'throttled') return
        if (agentWriteAction === 'statsUpdate') {
          const pUp = createSqlParams(exec.dialect)
          await executeNativeOrFallback(
            exec,
            `UPDATE agents SET event_count = ${pUp.add(eventCount)}, updated_at = ${pUp.add(updatedAt)}, last_message_at = ${pUp.add(lastMessageAt)} WHERE id = ${pUp.add(record.id)}`,
            pUp.params,
          )
          return
        }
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
        const blobsPersisted = await this.persistPendingPromptBlobs(exec, evDriver, pendingBlobs)
        let finalRows = rowsToWrite
        if (!blobsPersisted && rawEventsBySeq.size > 0) {
          finalRows = rowsToWrite.map((row) => {
            const orig = rawEventsBySeq.get(row[1])
            return orig ? [row[0], row[1], row[2], row[3], JSON.stringify(orig)] : row
          })
        }
        await executeBatchInsert(exec, {
          table: 'events',
          columns: EVENTS_TABLE_COLUMNS,
          rows: finalRows,
          conflictColumns: ['agent_id', 'seq'],
        })
        noteUpsertedRows(finalRows)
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
          const rows: EventRowTuple[] = []
          for (const ev of record.events) {
            const encoded = encodeRow(ev)
            if (encoded) rows.push(encoded)
          }
          await upsertBatch(tx, rows)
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
        const localStoredCount = storedCount - trimmedHead
        if (eventCount === storedCount) {
          const expected = record.events.at(-1)
          if (!last || !expected || Number(last.seq) !== expected.seq) {
            if (trimmedHead === 0) await replaceAll(tx)
            else {
              const rows: EventRowTuple[] = []
              for (const ev of record.events) {
                const encoded = encodeRow(ev)
                if (encoded) rows.push(encoded)
              }
              await upsertBatch(tx, rows)
            }
          } else {
            nextLastSeq = Number(last.seq)
            nextLastEventJson = last.event_json
            const toWrite: EventRowTuple[] = []
            const expectedRow = encodeRow(expected)
            const pushedExpected = expectedRow !== null && last.event_json !== expectedRow[4]
            if (pushedExpected && expectedRow) {
              toWrite.push(expectedRow)
            }
            for (const row of collectDirtyRows(record.events.length)) {
              if (pushedExpected && row[1] === expected.seq) continue
              toWrite.push(row)
            }
            await upsertBatch(tx, toWrite)
          }
        } else {
          const prev = localStoredCount > 0 ? record.events[localStoredCount - 1] : undefined
          if (!last || !prev || Number(last.seq) !== prev.seq) {
            if (trimmedHead === 0) await replaceAll(tx)
            else {
              const rows: EventRowTuple[] = []
              const lastDbSeq = last ? Number(last.seq) : -1
              for (const ev of record.events) {
                if (ev.seq <= lastDbSeq && !dirtySeqs?.has(ev.seq)) continue
                const encoded = encodeRow(ev)
                if (encoded) rows.push(encoded)
              }
              await upsertBatch(tx, rows)
            }
          } else {
            nextLastSeq = Number(last.seq)
            nextLastEventJson = last.event_json
            const toWrite: EventRowTuple[] = []
            const prevRow = encodeRow(prev)
            const pushedPrev = prevRow !== null && last.event_json !== prevRow[4]
            if (pushedPrev && prevRow) {
              toWrite.push(prevRow)
            }
            for (const row of collectDirtyRows(localStoredCount)) {
              if (pushedPrev && row[1] === prev.seq) continue
              toWrite.push(row)
            }
            for (let i = Math.max(0, localStoredCount); i < record.events.length; i += 1) {
              const ev = record.events[i]!
              const encoded = encodeRow(ev)
              if (encoded) toWrite.push(encoded)
            }
            await upsertBatch(tx, toWrite)
          }
        }
      }

      if (wsDriver === evDriver) {
        if (plan.kind === 'noop') {
          await writeAgent(wsDriver)
        } else {
          await wsDriver.transaction(async (tx) => {
            await writeAgent(tx)
            await runEventsPlan(tx)
          })
        }
      } else {
        await writeAgent(wsDriver)
        if (plan.kind === 'upsert' && plan.rows.length <= MAX_SINGLE_CHUNK_EVENT_ROWS && pendingBlobs.size === 0) {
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
          const wroteAgents = agentWriteAction === 'upsert' || agentWriteAction === 'statsUpdate'
          this.rememberPersistedState(wsId, record.id, {
            version: record.version,
            projectJson,
            mascotJson,
            configJson,
            title,
            eventCount,
            agentsEventCount: wroteAgents ? eventCount : (cached?.agentsEventCount ?? eventCount),
            agentsUpdatedAt: wroteAgents ? updatedAt : (cached?.agentsUpdatedAt ?? updatedAt),
            agentsLastMessageAt: wroteAgents ? lastMessageAt : (cached?.agentsLastMessageAt ?? lastMessageAt),
            lastStatsWriteAt: wroteAgents ? now : (cached?.lastStatsWriteAt ?? now),
            statsDirty: agentWriteAction === 'throttled',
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
      const rawSummaries = rows.map((r) => sqlRowToSessionSummary(this.overlayPendingStatsOnRow(workspaceId, r)))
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
    const rawSummaries = rows.map((r) => sqlRowToSessionSummary(this.overlayPendingStatsOnRow(workspaceId, r)))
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
    const raw = sqlRowToSessionSummary(this.overlayPendingStatsOnRow(wsId, row))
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
    this.reviewedCursorCache.clear()
    this.reviewedCursorHydratedScopes.clear()
    this.promptBlobContentCache.clear()
    this.persistedState.clear()
    this.activeSaves.clear()
    if (this.ownsDriver) {
      void this.rootDriver.close().catch(() => undefined)
    }
  }
}
