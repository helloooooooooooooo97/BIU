import { mkdirSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  WorkspaceShardLruCache,
  ensureWorkspaceEventsSeeded,
  ensureWorkspaceShardSeeded,
  isWorkspaceShardingEnabled,
  workspaceEventsPathForBase,
  workspaceShardPathForBase,
} from '@biu/host-storage/shards'
import { configureSqlite, quoteSqlitePath } from '@biu/host-storage/sqlite'
import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { migrateEvents, openAndMigrateBiu, renameSessionsTableToAgents } from '@biu/host-storage/migrate'
import {
  SESSION_FORMAT_VERSION,
  type SessionEvent,
  type SessionMascot,
  type SessionProject,
  type SessionRecord,
  type SessionStore,
  type SessionSummary,
  type SessionConfig,
  nameFromSessionMascot,
  normalizeSessionConfig,
  sessionDisplayTitle,
  lastSpokenAt,
} from '@biu/types/session'
import { isSessionMascot, parseSessionMascot } from '../session-mascot.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync
type StatementSync = import('node:sqlite').StatementSync

let sessionSavepointSeq = 0

function isSqliteInTransaction(db: DatabaseSync): boolean {
  try {
    return Boolean((db as unknown as { isTransaction?: boolean }).isTransaction)
  } catch {
    return false
  }
}

/**
 * 在共享 `biu.sqlite` 连接上安全执行同步写事务：
 * 若外层（例如 `DatabaseService.create('/agents')` 的 `runInSqliteTx`）已开启事务，
 * 则自动降级为 `SAVEPOINT / RELEASE SAVEPOINT`，彻底避免 `cannot start a transaction within a transaction`。
 */
function runSessionTx<T>(db: DatabaseSync, run: () => T): T {
  const nested = isSqliteInTransaction(db)
  const sp = nested ? `biu_sess_sp_${++sessionSavepointSeq}` : ''
  db.exec(nested ? `SAVEPOINT ${sp}` : 'BEGIN IMMEDIATE')
  try {
    const result = run()
    db.exec(nested ? `RELEASE SAVEPOINT ${sp}` : 'COMMIT')
    return result
  } catch (error) {
    try {
      if (nested) {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
        db.exec(`RELEASE SAVEPOINT ${sp}`)
      } else {
        db.exec('ROLLBACK')
      }
    } catch {
      /* ignore */
    }
    throw error
  }
}

/**
 * 可选的按工作区下推过滤条件（向后兼容：不传参数时返回全量摘要）。
 * 配合 `resource_policies(workspace_id, collection, record_id)` 复合主键避免跨租户全表扫与 3x JSON.parse。
 */
export interface SessionSummaryFilter {
  workspaceId?: string
  /** 为 true 时额外包含未被任何工作区认领的旧会话（仅本机 home 非 strict 模式）。 */
  includeUnclaimed?: boolean
}

/**
 * `SessionsService` 原地修改既有事件（如 tool/result、tool/call、content/edits、dropUserImages）时
 * 可在 record 上标记待重写的 seq 集合，由 `SqliteSessionStore.save()` 精准 upsert 后清除。
 */
export const SESSION_DIRTY_SEQS = Symbol.for('biu.session.dirtySeqs')

/**
 * 标记会话事件日志已被整体重写/重排/平移（如 `rebuildHealedEvents`、`healOpenTurnsOnLoad`、
 * `healOpenLog`、`SessionsService.replace`），强制 `SqliteSessionStore.save()` 走全量 `replaceAll()`
 * 并在事务提交后清除标记，防止增量保存路径静默丢失中间修改或重排事件。
 */
export const SESSION_FORCE_REPLACE = Symbol.for('biu.session.forceReplace')

type RecordWithDirtySeqs = SessionRecord & {
  [SESSION_DIRTY_SEQS]?: Set<number>
  [SESSION_FORCE_REPLACE]?: boolean
}

type EventsWithForceReplace = SessionEvent[] & {
  [SESSION_FORCE_REPLACE]?: boolean
}

type SessionRow = {
  id: string
  version: number
  project_json: string | null
  mascot_json: string | null
  config_json: string | null
  event_count: number
  title: string
  updated_at: number
  last_message_at?: number
  first_event_at?: number
}

function tableColumns(db: DatabaseSync, table: string) {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name)
}

const JSON_PARSE_CACHE_MAX = 2048
const projectParseCache = new Map<string, SessionProject | null>()
const mascotParseCache = new Map<string, SessionMascot | null>()
const flatConfigParseCache = new Map<string, SessionConfig>()

function setBoundedCache<V>(cache: Map<string, V>, key: string, value: V) {
  if (cache.size >= JSON_PARSE_CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
}

function isFlatSessionConfig(cfg: SessionConfig): boolean {
  return (
    cfg.goal === undefined &&
    cfg.extraTools === undefined &&
    cfg.tag === undefined &&
    cfg.inspector === undefined &&
    cfg.omitImageSeqs === undefined
  )
}

function parseProject(raw: string | null): SessionProject | undefined {
  if (!raw || raw === 'null') return undefined
  const cached = projectParseCache.get(raw)
  if (cached !== undefined) return cached ? { ...cached } : undefined
  try {
    const parsed = JSON.parse(raw) as SessionProject | null
    const valid = parsed && typeof parsed === 'object' ? parsed : null
    setBoundedCache(projectParseCache, raw, valid)
    return valid ? { ...valid } : undefined
  } catch {
    setBoundedCache(projectParseCache, raw, null)
    return undefined
  }
}

function parseMascot(raw: string | null): SessionMascot | undefined {
  if (!raw || raw === 'null') return undefined
  const cached = mascotParseCache.get(raw)
  if (cached !== undefined) return cached ? { ...cached } : undefined
  const parsed = parseSessionMascot(raw)
  const valid = parsed && isSessionMascot(parsed) ? parsed : null
  setBoundedCache(mascotParseCache, raw, valid)
  return valid ? { ...valid } : undefined
}

function parseConfig(raw: string | null): SessionConfig | undefined {
  if (!raw || raw === 'null') return undefined
  const cached = flatConfigParseCache.get(raw)
  if (cached !== undefined) return { ...cached }
  try {
    const parsed = normalizeSessionConfig(JSON.parse(raw))
    if (parsed && isFlatSessionConfig(parsed)) {
      setBoundedCache(flatConfigParseCache, raw, parsed)
      return { ...parsed }
    }
    return parsed
  } catch {
    return undefined
  }
}

/** 单个 SQLite 文件对（biu.sqlite + 可选 events.sqlite）的会话存储连接。 */
class SqliteSessionConn {
  sessions!: DatabaseSync
  splitEvents = false
  private hasResourcePolicies = false
  private stmtCache = new Map<string, StatementSync>()

  constructor(
    readonly path: string,
    readonly eventsPath?: string,
    readonly sharded = false,
  ) {}

  eventsTable() {
    return this.splitEvents ? 'eventsdb.events' : 'events'
  }

  prepareCached(sql: string): StatementSync {
    let stmt = this.stmtCache.get(sql)
    if (!stmt) {
      stmt = this.sessions.prepare(sql)
      this.stmtCache.set(sql, stmt)
    }
    return stmt
  }

  resourcePoliciesAvailable(): boolean {
    if (this.sharded) return false
    if (this.hasResourcePolicies) return true
    const row = this.prepareCached(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'resource_policies' LIMIT 1",
    ).get() as { ok?: number } | undefined
    if (row?.ok === 1) {
      try {
        this.sessions.exec(
          'CREATE INDEX IF NOT EXISTS resource_policies_lookup ON resource_policies(collection, record_id)',
        )
      } catch {
        /* read-only db */
      }
      this.hasResourcePolicies = true
      return true
    }
    return false
  }

  open(seed?: { workspaceId: string; legacyBiuPath: string; legacyEventsPath?: string }) {
    if (this.path !== ':memory:') mkdirSync(dirname(this.path), { recursive: true })
    if (this.eventsPath && this.eventsPath !== ':memory:') mkdirSync(dirname(this.eventsPath), { recursive: true })
    this.sessions = openAndMigrateBiu(this.path)
    if (seed) {
      ensureWorkspaceShardSeeded(this.sessions, seed.workspaceId, this.path, seed.legacyBiuPath)
      if (this.eventsPath && seed.legacyEventsPath) {
        ensureWorkspaceEventsSeeded(seed.workspaceId, this.eventsPath, seed.legacyEventsPath, seed.legacyBiuPath)
      }
    }
    renameSessionsTableToAgents(this.sessions)
    this.sessions.exec(`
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
    this.splitEvents = Boolean(this.eventsPath && this.eventsPath !== this.path)
    if (this.splitEvents) {
      const attached = (this.sessions.prepare('PRAGMA database_list').all() as Array<{ name?: string }>).some(
        (row) => row.name === 'eventsdb',
      )
      if (!attached) {
        this.sessions.exec(`ATTACH DATABASE ${quoteSqlitePath(this.eventsPath!)} AS eventsdb`)
      }
      configureSqlite(this.sessions, { schema: 'eventsdb' })
      migrateEvents(this.sessions, { schema: 'eventsdb' })
      try {
        this.sessions.exec('PRAGMA eventsdb.wal_checkpoint(TRUNCATE)')
      } catch {
        /* concurrent */
      }
    }
    const eventsIdxPrefix = this.splitEvents ? 'eventsdb.' : ''
    this.sessions.exec(`
      CREATE TABLE IF NOT EXISTS ${this.eventsTable()} (
        session_id TEXT NOT NULL${this.splitEvents ? '' : ' REFERENCES agents(id) ON DELETE CASCADE'},
        seq INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        type TEXT NOT NULL,
        event_json TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
      );
      CREATE INDEX IF NOT EXISTS ${eventsIdxPrefix}events_session_seq ON events(session_id, seq);
      CREATE INDEX IF NOT EXISTS ${eventsIdxPrefix}events_session_ts ON events(session_id, ts);
      CREATE INDEX IF NOT EXISTS ${eventsIdxPrefix}events_type_session_ts ON events(type, session_id, ts DESC);
    `)
    const agentCols = new Set(tableColumns(this.sessions, 'agents'))
    if (agentCols.size > 0) {
      if (!agentCols.has('mascot_json')) {
        this.sessions.exec('ALTER TABLE agents ADD COLUMN mascot_json TEXT')
      }
      if (!agentCols.has('config_json')) {
        this.sessions.exec('ALTER TABLE agents ADD COLUMN config_json TEXT')
      }
      const missingLastMessage = !agentCols.has('last_message_at')
      const missingFirstEvent = !agentCols.has('first_event_at')
      const missingStamps = missingLastMessage || missingFirstEvent
      if (missingLastMessage) {
        this.sessions.exec('ALTER TABLE agents ADD COLUMN last_message_at INTEGER NOT NULL DEFAULT 0')
      }
      if (missingFirstEvent) {
        this.sessions.exec('ALTER TABLE agents ADD COLUMN first_event_at INTEGER NOT NULL DEFAULT 0')
      }
      this.sessions.exec('CREATE INDEX IF NOT EXISTS agents_last_message_at ON agents(last_message_at DESC, updated_at DESC)')
      if (missingStamps) this.backfillSummaryStamps()
      if (agentCols.has('type')) {
        try {
          this.sessions.exec('ALTER TABLE agents DROP COLUMN type')
        } catch {
          /* older sqlite without DROP COLUMN */
        }
      }
    }
    return this
  }

  /** 旧库只扫一次 events，把侧栏时间戳写进 agents。之后 listSummaries 不再碰 events。 */
  private backfillSummaryStamps() {
    const spokenBySession = new Map<string, number>()
    const spoken = this.sessions
      .prepare(
        `SELECT session_id, MAX(ts) AS last_message_at FROM ${this.eventsTable()} WHERE type = 'user/message' GROUP BY session_id`,
      )
      .all() as Array<{ session_id: string; last_message_at: number }>
    for (const row of spoken) spokenBySession.set(row.session_id, Number(row.last_message_at) || 0)
    const firstBySession = new Map<string, number>()
    const mins = this.sessions
      .prepare(`SELECT session_id, MIN(ts) AS first_event_at FROM ${this.eventsTable()} GROUP BY session_id`)
      .all() as Array<{ session_id: string; first_event_at: number }>
    for (const row of mins) firstBySession.set(row.session_id, Number(row.first_event_at) || 0)
    const update = this.sessions.prepare('UPDATE agents SET last_message_at = ?, first_event_at = ? WHERE id = ?')
    const ids = this.sessions.prepare('SELECT id FROM agents').all() as Array<{ id: string }>
    runSessionTx(this.sessions, () => {
      for (const row of ids) {
        update.run(spokenBySession.get(row.id) ?? 0, firstBySession.get(row.id) ?? 0, row.id)
      }
    })
  }

  close() {
    this.stmtCache.clear()
    if (this.splitEvents) {
      try {
        this.sessions.exec('DETACH DATABASE eventsdb')
      } catch {
        /* already closed */
      }
    }
    this.sessions.close()
  }
}

/** SQLite session store：事件分行增量写入，并按当前 workspaceId 自动分库路由。 */
class SqliteSessionStore implements SessionStore {
  private baseConn!: SqliteSessionConn
  private workspaceFilterResolver: (() => SessionSummaryFilter | undefined) | null = null
  private shardConns = new WorkspaceShardLruCache<SqliteSessionConn>((conn) => {
    try {
      conn.close()
    } catch {
      /* ignore */
    }
  })

  constructor(
    private path: string,
    private eventsPath?: string,
  ) {}

  open() {
    this.baseConn = new SqliteSessionConn(this.path, this.eventsPath, false).open()
    return this
  }

  setWorkspaceFilterResolver(resolver: (() => SessionSummaryFilter | undefined) | null) {
    this.workspaceFilterResolver = resolver
  }

  private resolveFilter(explicit?: string | SessionSummaryFilter): SessionSummaryFilter | undefined {
    if (typeof explicit === 'string') {
      const ws = explicit.trim()
      if (!ws) return this.resolveFilter(undefined)
      const resolved = this.workspaceFilterResolver?.()
      const includeUnclaimed =
        resolved?.workspaceId?.trim() === ws ? Boolean(resolved.includeUnclaimed) : false
      return { workspaceId: ws, includeUnclaimed }
    }
    if (explicit && typeof explicit === 'object') {
      return explicit
    }
    const reqWs = currentRequestWorkspaceId().trim()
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

  private isUnclaimedInBase(id: string): boolean {
    if (!this.baseConn.resourcePoliciesAvailable()) return false
    const claimed = this.baseConn
      .prepareCached(
        "SELECT 1 AS ok FROM resource_policies WHERE collection = '/agents' AND record_id = ? LIMIT 1",
      )
      .get(id) as { ok?: number } | undefined
    return claimed?.ok !== 1
  }

  private conn(explicitWorkspaceId?: string, allowResolver = true): SqliteSessionConn {
    const wsId = (
      explicitWorkspaceId ??
      (allowResolver ? this.resolveFilter()?.workspaceId : currentRequestWorkspaceId()) ??
      ''
    ).trim()
    if (wsId && this.path !== ':memory:' && isWorkspaceShardingEnabled()) {
      return this.shardConns.getOrCreate(wsId, () => {
        const shardPath = workspaceShardPathForBase(this.path, wsId)
        const shardEventsPath = this.eventsPath ? workspaceEventsPathForBase(this.eventsPath, wsId) : undefined
        return new SqliteSessionConn(shardPath, shardEventsPath, true).open({
          workspaceId: wsId,
          legacyBiuPath: this.path,
          legacyEventsPath: this.eventsPath,
        })
      })
    }
    return this.baseConn
  }

  async loadEvent(id: string, seq: number): Promise<SessionEvent | undefined> {
    const filter = this.resolveFilter()
    const c = this.conn(filter?.workspaceId, false)
    let row = c
      .prepareCached(`SELECT event_json FROM ${c.eventsTable()} WHERE session_id = ? AND seq = ? LIMIT 1`)
      .get(id, seq) as { event_json?: string } | undefined
    if (!row?.event_json && c.sharded && filter?.includeUnclaimed && this.isUnclaimedInBase(id)) {
      row = this.baseConn
        .prepareCached(
          `SELECT event_json FROM ${this.baseConn.eventsTable()} WHERE session_id = ? AND seq = ? LIMIT 1`,
        )
        .get(id, seq) as { event_json?: string } | undefined
    }
    if (!row?.event_json) return undefined
    try {
      return JSON.parse(row.event_json) as SessionEvent
    } catch {
      return undefined
    }
  }

  /**
   * 增量读取 `seq > afterSeq` 的事件与轻量元信息，避免断线重连/切页签时把整条 100 轮历史全量反序列化。
   */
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
    let c = this.conn(filter?.workspaceId, false)
    let row = c
      .prepareCached('SELECT id, version, project_json, mascot_json, config_json, event_count FROM agents WHERE id = ?')
      .get(id) as
      | Pick<SessionRow, 'id' | 'version' | 'project_json' | 'mascot_json' | 'config_json' | 'event_count'>
      | undefined
    if (!row && c.sharded && filter?.includeUnclaimed && this.isUnclaimedInBase(id)) {
      row = this.baseConn
        .prepareCached(
          'SELECT id, version, project_json, mascot_json, config_json, event_count FROM agents WHERE id = ?',
        )
        .get(id) as
        | Pick<SessionRow, 'id' | 'version' | 'project_json' | 'mascot_json' | 'config_json' | 'event_count'>
        | undefined
      if (row) c = this.baseConn
    }
    if (!row) return undefined
    if (row.version !== SESSION_FORMAT_VERSION) {
      throw new Error(`unsupported session version ${row.version}`)
    }
    const eventRows = c
      .prepareCached(`SELECT event_json FROM ${c.eventsTable()} WHERE session_id = ? AND seq > ? ORDER BY seq ASC`)
      .all(id, afterSeq) as Array<{ event_json: string }>
    const events = eventRows.map((item) => JSON.parse(item.event_json) as SessionEvent)
    let latestSeq = afterSeq
    if (events.length > 0) {
      latestSeq = events[events.length - 1]!.seq
    } else {
      const lastRow = c
        .prepareCached(`SELECT seq FROM ${c.eventsTable()} WHERE session_id = ? ORDER BY seq DESC LIMIT 1`)
        .get(id) as { seq?: number } | undefined
      latestSeq = typeof lastRow?.seq === 'number' ? lastRow.seq : -1
    }
    const project = parseProject(row.project_json)
    const mascot = parseMascot(row.mascot_json)
    const config = parseConfig(row.config_json)
    return {
      meta: {
        id: row.id,
        version: row.version,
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
    let c = this.conn(filter?.workspaceId, false)
    let row = c
      .prepareCached('SELECT id, version, project_json, mascot_json, config_json FROM agents WHERE id = ?')
      .get(id) as Pick<SessionRow, 'id' | 'version' | 'project_json' | 'mascot_json' | 'config_json'> | undefined
    if (!row && c.sharded && filter?.includeUnclaimed && this.isUnclaimedInBase(id)) {
      row = this.baseConn
        .prepareCached('SELECT id, version, project_json, mascot_json, config_json FROM agents WHERE id = ?')
        .get(id) as Pick<SessionRow, 'id' | 'version' | 'project_json' | 'mascot_json' | 'config_json'> | undefined
      if (row) c = this.baseConn
    }
    if (!row) return undefined
    if (row.version !== SESSION_FORMAT_VERSION) {
      throw new Error(`unsupported session version ${row.version}`)
    }
    const eventRows = c
      .prepareCached(`SELECT event_json FROM ${c.eventsTable()} WHERE session_id = ? ORDER BY seq ASC`)
      .all(id) as Array<{ event_json: string }>
    const events = eventRows.map((item) => JSON.parse(item.event_json) as SessionEvent)
    const project = parseProject(row.project_json)
    const mascot = parseMascot(row.mascot_json)
    const config = parseConfig(row.config_json)
    return {
      id: row.id,
      version: row.version,
      events,
      ...(project ? { project } : {}),
      ...(mascot ? { mascot } : {}),
      ...(config ? { config } : {}),
    }
  }

  /**
   * 批量读取多条会话记录（1 次 agents + 1 次 events 批量查询），消除 N+1 单条查询。
   */
  async loadMany(ids: string[]): Promise<Map<string, SessionRecord>> {
    const out = new Map<string, SessionRecord>()
    const uniqueIds = [...new Set(ids.filter(Boolean))]
    if (uniqueIds.length === 0) return out
    const filter = this.resolveFilter()
    const c = this.conn(filter?.workspaceId, false)
    const CHUNK_SIZE = 200
    const loadFromConn = (targetConn: SqliteSessionConn, targetIds: string[], unclaimedOnly = false) => {
      const selectAgents = targetConn.prepareCached(
        unclaimedOnly
          ? `SELECT a.id, a.version, a.project_json, a.mascot_json, a.config_json
             FROM agents a
             WHERE a.id IN (SELECT value FROM json_each(?))
               AND NOT EXISTS (
                 SELECT 1 FROM resource_policies rp
                 WHERE rp.collection = '/agents' AND rp.record_id = a.id
               )`
          : 'SELECT id, version, project_json, mascot_json, config_json FROM agents WHERE id IN (SELECT value FROM json_each(?))',
      )
      const selectEvents = targetConn.prepareCached(
        `SELECT session_id, event_json FROM ${targetConn.eventsTable()} WHERE session_id IN (SELECT value FROM json_each(?)) ORDER BY session_id ASC, seq ASC`,
      )
      for (let offset = 0; offset < targetIds.length; offset += CHUNK_SIZE) {
        const chunk = targetIds.slice(offset, offset + CHUNK_SIZE)
        const agentRows = selectAgents.all(JSON.stringify(chunk)) as Array<
          Pick<SessionRow, 'id' | 'version' | 'project_json' | 'mascot_json' | 'config_json'>
        >
        if (agentRows.length === 0) continue
        for (const row of agentRows) {
          if (row.version !== SESSION_FORMAT_VERSION) {
            throw new Error(`unsupported session version ${row.version}`)
          }
        }
        const foundIds = agentRows.map((row) => row.id)
        const eventRows = selectEvents.all(JSON.stringify(foundIds)) as Array<{
          session_id: string
          event_json: string
        }>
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
            version: row.version,
            events: eventsBySession.get(row.id) ?? [],
            ...(project ? { project } : {}),
            ...(mascot ? { mascot } : {}),
            ...(config ? { config } : {}),
          })
        }
      }
    }
    loadFromConn(c, uniqueIds, false)
    if (c.sharded && filter?.includeUnclaimed && this.baseConn.resourcePoliciesAvailable()) {
      const missingIds = uniqueIds.filter((id) => !out.has(id))
      if (missingIds.length > 0) {
        loadFromConn(this.baseConn, missingIds, true)
      }
    }
    return out
  }

  /**
   * 启动修复候选集单次轻量扫描：只命中存在未闭合 turn/step 或末尾残留 partial/tool_calls 的会话 id，
   * 避免启动时把全部空闲历史会话的 agents 行与全量 events 流逐条拉进内存重放。
   */
  async findHealCandidateIds(): Promise<string[]> {
    const c = this.conn()
    const eventsTable = c.eventsTable()
    const rows = c
      .prepareCached(
        `SELECT session_id
         FROM ${eventsTable}
         WHERE type IN ('turn/start', 'turn/end', 'step/start', 'step/end')
         GROUP BY session_id
         HAVING
           COALESCE(MAX(CASE WHEN type = 'turn/start' THEN seq END), -1) > COALESCE(MAX(CASE WHEN type = 'turn/end' THEN seq END), -1)
           OR (
             COALESCE(MAX(CASE WHEN type = 'step/start' THEN seq END), -1) > COALESCE(MAX(CASE WHEN type = 'step/end' THEN seq END), -1)
             AND COALESCE(MAX(CASE WHEN type = 'step/start' THEN seq END), -1) > COALESCE(MAX(CASE WHEN type = 'turn/end' THEN seq END), -1)
           )
         UNION
         SELECT a.id AS session_id
         FROM agents a
         CROSS JOIN ${eventsTable} e
           ON e.session_id = a.id
           AND e.seq = (SELECT MAX(e2.seq) FROM ${eventsTable} e2 WHERE e2.session_id = a.id)
         WHERE (e.type = 'tool/result' AND instr(e.event_json, '"partial":true') > 0)
            OR (e.type = 'assistant/message' AND instr(e.event_json, '"tool_calls"') > 0)
            OR e.type IN ('turn/start', 'step/start', 'tool/call')`,
      )
      .all() as Array<{ session_id: string }>
    return rows.map((row) => row.session_id)
  }

  async save(record: SessionRecord): Promise<void> {
    if (record.version !== SESSION_FORMAT_VERSION) {
      throw new Error(`unsupported session version ${record.version}`)
    }
    const c = this.conn()
    const title = sessionDisplayTitle(record)
    const stamped = Number((record as { updatedAt?: number }).updatedAt)
    const updatedAt = Number.isFinite(stamped) && stamped > 0 ? stamped : Date.now()
    const projectJson = record.project ? JSON.stringify(record.project) : null
    const mascotJson = record.mascot ? JSON.stringify(record.mascot) : null
    const eventCount = record.events.length
    const eventsTable = c.eventsTable()
    const lastMessageAt = lastSpokenAt(record.events)
    const firstEventAt = record.events[0]?.ts ?? 0

    const insertEvent = c.prepareCached(
      `INSERT INTO ${eventsTable} (session_id, seq, ts, type, event_json) VALUES (?, ?, ?, ?, ?)`,
    )
    const upsertEvent = c.prepareCached(
      `INSERT OR REPLACE INTO ${eventsTable} (session_id, seq, ts, type, event_json) VALUES (?, ?, ?, ?, ?)`,
    )
    const upsertSession = c.prepareCached(`
      INSERT INTO agents (id, version, project_json, mascot_json, config_json, event_count, title, updated_at, last_message_at, first_event_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        version = excluded.version,
        project_json = excluded.project_json,
        mascot_json = excluded.mascot_json,
        config_json = excluded.config_json,
        event_count = excluded.event_count,
        title = excluded.title,
        updated_at = excluded.updated_at,
        last_message_at = excluded.last_message_at,
        first_event_at = excluded.first_event_at
    `)
    const existing = c
      .prepareCached('SELECT event_count, config_json, updated_at, first_event_at FROM agents WHERE id = ?')
      .get(record.id) as
      | { event_count: number; config_json: string | null; updated_at: number; first_event_at: number }
      | undefined
    const storedCount = existing?.event_count ?? 0
    // 固化 createdAt：老会话若 config_json 中未记录 createdAt，改 title/配置时不能让 updated_at 覆盖掉原有创建时间。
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

    const deleteSessionEvents = c.prepareCached(`DELETE FROM ${eventsTable} WHERE session_id = ?`)
    const lastSessionEvent = c.prepareCached(
      `SELECT seq, event_json FROM ${eventsTable} WHERE session_id = ? ORDER BY seq DESC LIMIT 1`,
    )

    const replaceAll = () => {
      deleteSessionEvents.run(record.id)
      for (const event of record.events) {
        insertEvent.run(record.id, event.seq, event.ts, event.type, JSON.stringify(event))
      }
    }

    const appendTail = (from: number) => {
      for (let i = from; i < record.events.length; i += 1) {
        const event = record.events[i]!
        insertEvent.run(record.id, event.seq, event.ts, event.type, JSON.stringify(event))
      }
    }

    const recordWithMarkers = record as RecordWithDirtySeqs
    const eventsWithMarker = record.events as EventsWithForceReplace
    const dirtySeqs = recordWithMarkers[SESSION_DIRTY_SEQS]
    const forceReplace = Boolean(recordWithMarkers[SESSION_FORCE_REPLACE] || eventsWithMarker[SESSION_FORCE_REPLACE])
    const flushDirtySeqs = (beforeIndex: number) => {
      if (!dirtySeqs?.size) return
      // Fast-path: seq normally matches array index; fallback to scan if compacted/shifted.
      for (const seq of dirtySeqs) {
        const targetIndex =
          record.events[seq]?.seq === seq
            ? seq
            : record.events.findIndex((item) => item.seq === seq)
        // Events at index >= beforeIndex will be written by appendTail anyway.
        if (targetIndex < 0 || targetIndex >= beforeIndex) continue
        const target = record.events[targetIndex]!
        upsertEvent.run(record.id, target.seq, target.ts, target.type, JSON.stringify(target))
      }
    }

    runSessionTx(c.sessions, () => {
      upsertSession.run(
        record.id,
        record.version,
        projectJson,
        mascotJson,
        configJson,
        eventCount,
        title,
        updatedAt,
        lastMessageAt,
        firstEventAt,
      )

      if (forceReplace) {
        replaceAll()
      } else if (storedCount === 0) {
        if (eventCount > 0) replaceAll()
      } else if (eventCount < storedCount) {
        replaceAll()
      } else if (eventCount === storedCount) {
        if (eventCount > 0) {
          const last = lastSessionEvent.get(record.id) as { seq: number; event_json: string } | undefined
          const expected = record.events.at(-1)
          if (!last || !expected || last.seq !== expected.seq) {
            replaceAll()
          } else {
            const expectedJson = JSON.stringify(expected)
            if (last.event_json !== expectedJson) {
              upsertEvent.run(record.id, expected.seq, expected.ts, expected.type, expectedJson)
            }
            flushDirtySeqs(eventCount)
          }
        }
      } else {
        const last = lastSessionEvent.get(record.id) as { seq: number; event_json: string } | undefined
        const prev = record.events[storedCount - 1]
        if (!last || !prev || last.seq !== prev.seq) {
          replaceAll()
        } else {
          const prevJson = JSON.stringify(prev)
          if (last.event_json !== prevJson) {
            upsertEvent.run(record.id, prev.seq, prev.ts, prev.type, prevJson)
          }
          flushDirtySeqs(storedCount)
          appendTail(storedCount)
        }
      }
    })
    dirtySeqs?.clear()
    if (forceReplace) {
      delete recordWithMarkers[SESSION_FORCE_REPLACE]
      delete eventsWithMarker[SESSION_FORCE_REPLACE]
    }
  }

  async list(): Promise<string[]> {
    const filter = this.resolveFilter()
    const c = this.conn(filter?.workspaceId, false)
    const rows = c.prepareCached('SELECT id FROM agents ORDER BY updated_at DESC').all() as Array<{ id: string }>
    const ids = rows.map((row) => row.id)
    if (c.sharded && filter?.includeUnclaimed && this.baseConn.resourcePoliciesAvailable()) {
      const seen = new Set(ids)
      const unclaimed = this.baseConn
        .prepareCached(
          `SELECT a.id FROM agents a
           WHERE NOT EXISTS (
             SELECT 1 FROM resource_policies rp2
             WHERE rp2.collection = '/agents' AND rp2.record_id = a.id
           )
           ORDER BY a.updated_at DESC`,
        )
        .all() as Array<{ id: string }>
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
    const workspaceId = filter?.workspaceId?.trim()
    const c = this.conn(workspaceId, false)
    // 分库模式下，空间分片内的 agents 表已天然物理隔离，无需跨库 JOIN resource_policies
    if (!c.sharded && workspaceId && c.resourcePoliciesAvailable()) {
      const rows = filter?.includeUnclaimed
        ? (c
            .prepareCached(
              `SELECT a.id, a.version, a.project_json, a.mascot_json, a.config_json, a.event_count, a.title, a.updated_at, a.last_message_at, a.first_event_at
               FROM agents a
               WHERE EXISTS (
                 SELECT 1 FROM resource_policies rp
                 WHERE rp.workspace_id = ? AND rp.collection = '/agents' AND rp.record_id = a.id
               ) OR NOT EXISTS (
                 SELECT 1 FROM resource_policies rp2
                 WHERE rp2.collection = '/agents' AND rp2.record_id = a.id
               )
               ORDER BY a.updated_at DESC`,
            )
            .all(workspaceId) as SessionRow[])
        : (c
            .prepareCached(
              `SELECT a.id, a.version, a.project_json, a.mascot_json, a.config_json, a.event_count, a.title, a.updated_at, a.last_message_at, a.first_event_at
               FROM agents a
               INNER JOIN resource_policies rp
                 ON rp.workspace_id = ? AND rp.collection = '/agents' AND rp.record_id = a.id
               ORDER BY a.updated_at DESC`,
            )
            .all(workspaceId) as SessionRow[])
      return rows.map(toSessionSummary)
    }
    const rows = c
      .prepareCached(
        'SELECT id, version, project_json, mascot_json, config_json, event_count, title, updated_at, last_message_at, first_event_at FROM agents ORDER BY updated_at DESC',
      )
      .all() as SessionRow[]
    // 本地 home 空间开启 includeUnclaimed 时，兼容合并旧单库中未被任何空间认领的历史会话
    if (c.sharded && filter?.includeUnclaimed && this.baseConn.resourcePoliciesAvailable()) {
      const seen = new Set(rows.map((r) => r.id))
      const unclaimed = this.baseConn
        .prepareCached(
          `SELECT a.id, a.version, a.project_json, a.mascot_json, a.config_json, a.event_count, a.title, a.updated_at, a.last_message_at, a.first_event_at
           FROM agents a
           WHERE NOT EXISTS (
             SELECT 1 FROM resource_policies rp2
             WHERE rp2.collection = '/agents' AND rp2.record_id = a.id
           )
           ORDER BY a.updated_at DESC`,
        )
        .all() as SessionRow[]
      for (const item of unclaimed) {
        if (!seen.has(item.id)) {
          seen.add(item.id)
          rows.push(item)
        }
      }
      rows.sort((a, b) => b.updated_at - a.updated_at)
    }
    return rows.map(toSessionSummary)
  }

  /**
   * 仅原地更新 `agents.mascot_json` 元数据列，不读取也不重写 `eventsdb.events` 事件日志。
   */
  patchMascot(
    id: string,
    mascot: SessionMascot,
    workspaceId?: string | SessionSummaryFilter,
  ): boolean {
    const filter = this.resolveFilter(workspaceId)
    const mascotJson = JSON.stringify(mascot)
    const c = this.conn(filter?.workspaceId, false)
    const res = c.prepareCached('UPDATE agents SET mascot_json = ? WHERE id = ?').run(mascotJson, id)
    if (Number(res.changes) > 0) return true
    if (c.sharded && filter?.includeUnclaimed && this.isUnclaimedInBase(id)) {
      const baseRes = this.baseConn
        .prepareCached('UPDATE agents SET mascot_json = ? WHERE id = ?')
        .run(mascotJson, id)
      return Number(baseRes.changes) > 0
    }
    return false
  }

  /**
   * 按 id 同步读一条摘要：只查 sessions 表，不扫 events。
   * 页面表格的创建人列只需要 title + mascot，别为它把整个会话日志读进内存。
   */
  peekSummary(id: string): SessionSummary | undefined {
    const filter = this.resolveFilter()
    const c = this.conn(filter?.workspaceId, false)
    let row = c
      .prepareCached(
        'SELECT id, version, project_json, mascot_json, config_json, event_count, title, updated_at, last_message_at, first_event_at FROM agents WHERE id = ?',
      )
      .get(id) as SessionRow | undefined
    if (!row && c.sharded && filter?.includeUnclaimed && this.isUnclaimedInBase(id)) {
      row = this.baseConn
        .prepareCached(
          'SELECT id, version, project_json, mascot_json, config_json, event_count, title, updated_at, last_message_at, first_event_at FROM agents WHERE id = ?',
        )
        .get(id) as SessionRow | undefined
    }
    return row ? toSessionSummary(row) : undefined
  }

  async delete(id: string): Promise<boolean> {
    const filter = this.resolveFilter()
    const c = this.conn(filter?.workspaceId, false)
    let deleted = runSessionTx(c.sessions, () => {
      c.prepareCached(`DELETE FROM ${c.eventsTable()} WHERE session_id = ?`).run(id)
      const result = c.prepareCached('DELETE FROM agents WHERE id = ?').run(id)
      return Number(result.changes) > 0
    })
    if (c.sharded && filter?.includeUnclaimed && this.isUnclaimedInBase(id)) {
      const baseDeleted = runSessionTx(this.baseConn.sessions, () => {
        this.baseConn.prepareCached(`DELETE FROM ${this.baseConn.eventsTable()} WHERE session_id = ?`).run(id)
        const result = this.baseConn.prepareCached('DELETE FROM agents WHERE id = ?').run(id)
        return Number(result.changes) > 0
      })
      deleted = deleted || baseDeleted
    }
    return deleted
  }

  close() {
    this.shardConns.clear()
    this.baseConn.close()
  }
}

function toSessionSummary(row: SessionRow): SessionSummary {
  const project = parseProject(row.project_json)
  const mascot = parseMascot(row.mascot_json)
  const config = parseConfig(row.config_json)
  const createdAt = Number(config?.createdAt)
  const firstEventAt = Number(row.first_event_at) || 0
  const lastMessageAt = Number(row.last_message_at) || 0
  const stamp =
    Number.isFinite(createdAt) && createdAt > 0
      ? createdAt
      : firstEventAt > 0
        ? firstEventAt
        : row.updated_at
  return {
    id: row.id,
    version: row.version,
    eventCount: row.event_count,
    title:
      row.title && row.title !== row.id.slice(0, 8)
        ? row.title
        : mascot
          ? nameFromSessionMascot(mascot)
          : row.title || row.id.slice(0, 8),
    updatedAt: row.updated_at,
    ...(lastMessageAt > 0 ? { lastMessageAt } : {}),
    ...(project ? { project } : {}),
    ...(mascot ? { mascot } : {}),
    ...(config || stamp ? { config: { ...(config ?? {}), createdAt: stamp } } : {}),
  }
}

export async function ensureSqliteSessionStore(path: string, eventsPath?: string) {
  await mkdir(dirname(path), { recursive: true })
  if (eventsPath) await mkdir(dirname(eventsPath), { recursive: true })
  return new SqliteSessionStore(path, eventsPath).open()
}
