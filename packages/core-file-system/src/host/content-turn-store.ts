import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { WorkspaceShardLruCache, isWorkspaceShardingEnabled, openWorkspaceBiuForBase } from '@biu/host-storage/shards'
import { biuSqlitePath } from '@biu/host-storage/data-dir'
import { currentTenantScope } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { openAndMigrateBiu } from '@biu/host-storage/migrate'
import {
  createSqlParams,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import { diffLineStats } from './line-diff.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

export type ContentTurnFile = {
  path: string
  title: string
  before: string
  after: string
}

export type TurnOp = { op: 'create' | 'update' | 'delete'; path: string; title: string }

export type ContentEditSummary = {
  path: string
  title: string
  added: number
  removed: number
  jump_line: number
  kind?: 'content' | 'create' | 'update' | 'delete'
}

export type ContentTurnStoreOpenOptions = {
  legacyJsonPath?: string
  maxRows?: number
  maxAgeMs?: number
}

type TurnBucket = {
  files: Record<string, ContentTurnFile>
  ops: TurnOp[]
}

type StoreShape = {
  sessions: Record<string, Record<string, TurnBucket>>
}

export const MAX_CONTENT_TURN_SESSIONS = 512
export const MAX_CONTENT_TURNS_PER_SESSION = 32
export const MAX_CONTENT_TURN_ROWS = 50_000
export const MAX_CONTENT_TURN_AGE_MS = 30 * 24 * 60 * 60 * 1000

const MAX_TURNS = MAX_CONTENT_TURNS_PER_SESSION
const RETENTION_PRUNE_INTERVAL = 64
const LEGACY_IMPORT_KEY = 'migration:content_turns_json_imported'

const ENSURE_CONTENT_TURNS_SQL = `
CREATE TABLE IF NOT EXISTS content_turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  target_path TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_content_turns_session ON content_turns(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_content_turns_path ON content_turns(target_path, created_at DESC);
`

function isDatabaseSync(value: unknown): value is DatabaseSync {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof (value as DatabaseSync).prepare === 'function' &&
      typeof (value as DatabaseSync).exec === 'function',
  )
}

function isStandaloneJsonPath(path: string) {
  return path.toLowerCase().endsWith('.json')
}

function fileRowId(sessionId: string, turn: number, path: string) {
  return `f|${encodeURIComponent(sessionId)}|${turn}|${path}`
}

function fileTurnPrefix(sessionId: string, turn: number) {
  return `f|${encodeURIComponent(sessionId)}|${turn}|`
}

function opRowId(sessionId: string, turn: number, op: TurnOp['op'], path: string) {
  return `o|${encodeURIComponent(sessionId)}|${turn}|${op}|${path}`
}

function opTurnPrefix(sessionId: string, turn: number) {
  return `o|${encodeURIComponent(sessionId)}|${turn}|`
}

function parseTurnFromRowId(id: string): number | null {
  const first = id.indexOf('|')
  if (first < 0) return null
  const second = id.indexOf('|', first + 1)
  if (second < 0) return null
  const third = id.indexOf('|', second + 1)
  if (third < 0) return null
  const turn = Number(id.slice(second + 1, third))
  return Number.isInteger(turn) && turn >= 1 ? turn : null
}

function parseFilePayload(raw: string): ContentTurnFile | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ContentTurnFile> & { kind?: string }
    if (!parsed || typeof parsed !== 'object') return null
    if (parsed.kind && parsed.kind !== 'file') return null
    const path = typeof parsed.path === 'string' ? parsed.path : ''
    if (!path) return null
    return {
      path,
      title: typeof parsed.title === 'string' ? parsed.title : path,
      before: typeof parsed.before === 'string' ? parsed.before : '',
      after: typeof parsed.after === 'string' ? parsed.after : '',
    }
  } catch {
    return null
  }
}

function parseOpPayload(raw: string): TurnOp | null {
  try {
    const parsed = JSON.parse(raw) as Partial<TurnOp> & { kind?: string }
    if (!parsed || typeof parsed !== 'object') return null
    if (parsed.kind && parsed.kind !== 'op') return null
    if (parsed.op !== 'create' && parsed.op !== 'update' && parsed.op !== 'delete') return null
    const path = typeof parsed.path === 'string' ? parsed.path : ''
    if (!path) return null
    return {
      op: parsed.op,
      path,
      title: typeof parsed.title === 'string' ? parsed.title : path,
    }
  } catch {
    return null
  }
}

function asBucket(raw: unknown): TurnBucket {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { files: {}, ops: [] }
  const rec = raw as { files?: unknown; ops?: unknown }
  if (rec.files && typeof rec.files === 'object' && !Array.isArray(rec.files)) {
    return {
      files: rec.files as Record<string, ContentTurnFile>,
      ops: Array.isArray(rec.ops) ? (rec.ops as TurnOp[]) : [],
    }
  }
  return { files: raw as Record<string, ContentTurnFile>, ops: [] }
}

function hasCollabStateTable(db: DatabaseSync): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'collab_state'`).get())
}

function runSavepoint<T>(db: DatabaseSync, name: string, fn: () => T): T {
  db.exec(`SAVEPOINT ${name}`)
  try {
    const result = fn()
    db.exec(`RELEASE SAVEPOINT ${name}`)
    return result
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${name}`)
      db.exec(`RELEASE SAVEPOINT ${name}`)
    } catch {
      /* ignore rollback error */
    }
    throw error
  }
}

function importLegacyContentTurnsJson(db: DatabaseSync, legacyJsonPath: string) {
  if (!legacyJsonPath) return
  const collabStateReady = hasCollabStateTable(db)
  if (collabStateReady) {
    const marker = db.prepare(`SELECT value FROM collab_state WHERE key = ?`).get(LEGACY_IMPORT_KEY) as
      | { value?: string }
      | undefined
    if (marker?.value) return
  }
  const existing = db.prepare(`SELECT 1 FROM content_turns LIMIT 1`).get()
  if (existing) {
    if (collabStateReady) {
      db.prepare(`INSERT OR REPLACE INTO collab_state (key, value) VALUES (?, ?)`).run(
        LEGACY_IMPORT_KEY,
        JSON.stringify({ importedAt: Date.now(), skipped: 'table_not_empty' }),
      )
    }
    return
  }
  if (!existsSync(legacyJsonPath)) return

  let parsed: { sessions?: Record<string, Record<string, unknown>> } | null = null
  try {
    const raw = JSON.parse(readFileSync(legacyJsonPath, 'utf8')) as unknown
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = raw as { sessions?: Record<string, Record<string, unknown>> }
    }
  } catch (error) {
    console.warn('[content-turn-store] failed to parse legacy content-turns.json', error)
    return
  }
  if (!parsed) return

  const now = Date.now()
  let importedCount = 0

  try {
    runSavepoint(db, 'biu_content_turns_import', () => {
      const insert = db.prepare(
        `INSERT OR IGNORE INTO content_turns
          (id, session_id, workspace_id, target_path, created_at, payload_json)
         VALUES (?, ?, '', ?, ?, ?)`,
      )
      for (const [rawSid, rawTurns] of Object.entries(parsed?.sessions ?? {})) {
        const sid = rawSid.trim()
        if (!sid || !rawTurns || typeof rawTurns !== 'object' || Array.isArray(rawTurns)) continue
        const turnNumbers = Object.keys(rawTurns)
          .map(Number)
          .filter((n) => Number.isInteger(n) && n >= 1)
          .sort((a, b) => a - b)
          .slice(-MAX_TURNS)
        for (const turn of turnNumbers) {
          const bucket = asBucket(rawTurns[String(turn)])
          for (const [rawKey, rawFile] of Object.entries(bucket.files ?? {})) {
            if (!rawFile || typeof rawFile !== 'object') continue
            const targetPath = String(rawFile.path ?? rawKey ?? '').trim()
            if (!targetPath) continue
            const file: ContentTurnFile = {
              path: targetPath,
              title: String(rawFile.title ?? targetPath),
              before: String(rawFile.before ?? ''),
              after: String(rawFile.after ?? ''),
            }
            const res = insert.run(
              fileRowId(sid, turn, targetPath),
              sid,
              targetPath,
              now,
              JSON.stringify({ kind: 'file', turn, ...file }),
            )
            importedCount += Number(res.changes) || 0
          }
          for (const rawOp of bucket.ops ?? []) {
            if (!rawOp || typeof rawOp !== 'object') continue
            if (rawOp.op !== 'create' && rawOp.op !== 'update' && rawOp.op !== 'delete') continue
            const targetPath = String(rawOp.path ?? '').trim()
            if (!targetPath) continue
            const op: TurnOp = {
              op: rawOp.op,
              path: targetPath,
              title: String(rawOp.title ?? targetPath),
            }
            const res = insert.run(
              opRowId(sid, turn, op.op, targetPath),
              sid,
              targetPath,
              now,
              JSON.stringify({ kind: 'op', turn, ...op }),
            )
            importedCount += Number(res.changes) || 0
          }
        }
      }
      if (collabStateReady) {
        db.prepare(`INSERT OR REPLACE INTO collab_state (key, value) VALUES (?, ?)`).run(
          LEGACY_IMPORT_KEY,
          JSON.stringify({ importedAt: now, count: importedCount }),
        )
      }
    })
  } catch (error) {
    console.warn('[content-turn-store] legacy content-turns.json import failed', error)
  }
}

export class ContentTurnStore {
  private rootDriver: SqlDriverPort | null = null
  private file = ''
  private db: DatabaseSync | null = null
  private baseSqlitePath = ''
  private shardDbs = new WorkspaceShardLruCache<DatabaseSync>((db) => {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  })
  private ownsDb = false
  private maxRows = MAX_CONTENT_TURN_ROWS
  private maxAgeMs = MAX_CONTENT_TURN_AGE_MS
  private sqlWriteCount = 0
  private data: StoreShape = { sessions: {} }
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private flushInFlight: Promise<void> | null = null
  private flushDirty = false
  private flushSeq = 0

  setSqlDriver(driver: SqlDriverPort | null, options?: ContentTurnStoreOpenOptions) {
    this.rootDriver = driver
    if (options?.maxRows !== undefined) this.maxRows = Math.max(1, options.maxRows)
    if (options?.maxAgeMs !== undefined) this.maxAgeMs = Math.max(1, options.maxAgeMs)
  }

  hasSqlDriver(): boolean {
    return Boolean(this.rootDriver)
  }

  private driverFor(workspaceId?: string): SqlDriverPort | null {
    if (!this.rootDriver) return null
    const ws = String(workspaceId ?? currentTenantScope().workspaceId ?? '').trim()
    return typeof this.rootDriver.forWorkspace === 'function' ? this.rootDriver.forWorkspace(ws) : this.rootDriver
  }

  private closeDb() {
    this.shardDbs.clear()
    this.baseSqlitePath = ''
    if (this.db && this.ownsDb) {
      try {
        this.db.close()
      } catch {
        /* ignore close error */
      }
    }
    this.db = null
    this.ownsDb = false
  }

  private dbFor(workspaceId?: string): DatabaseSync | null {
    if (!this.db) return null
    const ws = String(workspaceId ?? currentTenantScope().workspaceId ?? '').trim()
    if (this.baseSqlitePath && this.baseSqlitePath !== ':memory:' && ws && isWorkspaceShardingEnabled()) {
      return this.shardDbs.getOrCreate(ws, () => {
        const shardDb = openWorkspaceBiuForBase(this.baseSqlitePath, ws, { foreignKeys: false })
        shardDb.exec(ENSURE_CONTENT_TURNS_SQL)
        return shardDb
      })
    }
    return this.db
  }

  open(target?: string | DatabaseSync, options?: ContentTurnStoreOpenOptions) {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    this.flushDirty = false
    this.closeDb()
    this.data = { sessions: {} }
    this.sqlWriteCount = 0
    this.maxRows = Math.max(1, options?.maxRows ?? MAX_CONTENT_TURN_ROWS)
    this.maxAgeMs = Math.max(1, options?.maxAgeMs ?? MAX_CONTENT_TURN_AGE_MS)

    if (isDatabaseSync(target)) {
      this.db = target
      this.ownsDb = false
      this.file = ''
      target.exec(ENSURE_CONTENT_TURNS_SQL)
      if (options?.legacyJsonPath) {
        importLegacyContentTurnsJson(target, options.legacyJsonPath)
      }
      return this
    }

    const path = target ?? biuSqlitePath()
    if (path === ':memory:') {
      this.file = ':memory:'
      return this
    }

    if (isStandaloneJsonPath(path)) {
      this.file = path
      try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as { sessions?: Record<string, Record<string, unknown>> }
        const sessions: StoreShape['sessions'] = {}
        for (const [sid, turns] of Object.entries(raw?.sessions ?? {})) {
          sessions[sid] = {}
          for (const [turn, bucket] of Object.entries(turns ?? {})) {
            sessions[sid]![turn] = asBucket(bucket)
          }
        }
        this.data = { sessions }
      } catch {
        this.data = { sessions: {} }
      }
      return this
    }

    const sqliteTarget = path === 'sqlite::memory:' ? ':memory:' : path
    if (sqliteTarget !== ':memory:') {
      mkdirSync(dirname(sqliteTarget), { recursive: true })
    }
    const db = openAndMigrateBiu(sqliteTarget, { foreignKeys: false })
    db.exec(ENSURE_CONTENT_TURNS_SQL)
    this.db = db
    this.baseSqlitePath = sqliteTarget
    this.ownsDb = true
    this.file = ''
    const legacyPath =
      options?.legacyJsonPath !== undefined
        ? options.legacyJsonPath
        : sqliteTarget !== ':memory:'
          ? join(dirname(sqliteTarget), 'content-turns.json')
          : ''
    if (legacyPath) {
      importLegacyContentTurnsJson(db, legacyPath)
    }
    return this
  }

  private bucket(sessionId: string, turn: number) {
    const sid = sessionId.trim()
    if (!sid || !Number.isInteger(turn) || turn < 1) return null
    const existing = this.data.sessions[sid]
    if (existing) {
      // Refresh insertion order for LRU eviction across concurrent user sessions.
      delete this.data.sessions[sid]
      this.data.sessions[sid] = existing
    }
    const turns = (this.data.sessions[sid] ??= {})
    return (turns[String(turn)] ??= { files: {}, ops: [] })
  }

  record(input: { sessionId: string; turn: number; path: string; title: string; before: string; after: string }) {
    const sid = input.sessionId.trim()
    const path = input.path.trim()
    if (!sid || !Number.isInteger(input.turn) || input.turn < 1 || !path) return

    const db = this.dbFor()
    if (db) {
      const id = fileRowId(sid, input.turn, path)
      const existing = db.prepare(`SELECT payload_json FROM content_turns WHERE id = ?`).get(id) as
        | { payload_json: string }
        | undefined
      const prev = existing ? parseFilePayload(existing.payload_json) : null
      const nextFile: ContentTurnFile = {
        path,
        title: input.title || prev?.title || path,
        before: prev?.before ?? input.before,
        after: input.after,
      }
      const workspaceId = currentTenantScope().workspaceId.trim()
      const now = Date.now()
      db.prepare(
        `INSERT INTO content_turns (id, session_id, workspace_id, target_path, created_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           payload_json = excluded.payload_json,
           workspace_id = CASE WHEN excluded.workspace_id != '' THEN excluded.workspace_id ELSE content_turns.workspace_id END`,
      ).run(id, sid, workspaceId, path, now, JSON.stringify({ kind: 'file', turn: input.turn, ...nextFile }))

      this.trimSessionSql(db, sid)
      this.sqlWriteCount += 1
      if (this.sqlWriteCount % RETENTION_PRUNE_INTERVAL === 0) {
        this.pruneRetentionSql(db, now)
      }
      return
    }

    const bucket = this.bucket(sid, input.turn)
    if (!bucket) return
    const prev = bucket.files[path]
    bucket.files[path] = {
      path,
      title: input.title || prev?.title || path,
      before: prev?.before ?? input.before,
      after: input.after,
    }
    this.trim(sid)
    this.flush()
  }

  recordOp(sessionId: string, turn: number, op: TurnOp) {
    const sid = sessionId.trim()
    const path = op.path.trim()
    if (!sid || !Number.isInteger(turn) || turn < 1 || !path) return

    const db = this.dbFor()
    if (db) {
      const id = opRowId(sid, turn, op.op, path)
      const workspaceId = currentTenantScope().workspaceId.trim()
      const now = Date.now()
      const res = db
        .prepare(
          `INSERT OR IGNORE INTO content_turns (id, session_id, workspace_id, target_path, created_at, payload_json)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          sid,
          workspaceId,
          path,
          now,
          JSON.stringify({ kind: 'op', turn, op: op.op, path, title: op.title }),
        )
      if ((Number(res.changes) || 0) > 0) {
        this.trimSessionSql(db, sid)
        this.sqlWriteCount += 1
        if (this.sqlWriteCount % RETENTION_PRUNE_INTERVAL === 0) {
          this.pruneRetentionSql(db, now)
        }
      }
      return
    }

    const bucket = this.bucket(sid, turn)
    if (!bucket) return
    if (bucket.ops.some((row) => row.op === op.op && row.path === op.path)) return
    bucket.ops.push({ op: op.op, path: op.path, title: op.title })
    this.trim(sid)
    this.flush()
  }

  summaries(sessionId: string, turn: number): ContentEditSummary[] {
    return this.listFiles(sessionId, turn)
      .map((row) => {
        const stats = diffLineStats(row.before, row.after)
        return {
          path: row.path,
          title: row.title,
          added: stats.added,
          removed: stats.removed,
          jump_line: stats.jump_line,
          kind: 'content' as const,
        }
      })
      .filter((row) => row.added > 0 || row.removed > 0)
  }

  listFiles(sessionId: string, turn: number): ContentTurnFile[] {
    const sid = sessionId.trim()
    if (!sid || !Number.isInteger(turn) || turn < 1) return []
    const db = this.dbFor()
    if (db) {
      const prefix = fileTurnPrefix(sid, turn)
      const rows = db
        .prepare(
          `SELECT payload_json FROM content_turns
           WHERE session_id = ? AND substr(id, 1, ?) = ?
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(sid, prefix.length, prefix) as Array<{ payload_json: string }>
      const out: ContentTurnFile[] = []
      for (const row of rows) {
        const file = parseFilePayload(row.payload_json)
        if (file) out.push(file)
      }
      return out
    }
    const files = this.data.sessions[sid]?.[String(turn)]?.files
    return files ? Object.values(files) : []
  }

  listOps(sessionId: string, turn: number): TurnOp[] {
    const sid = sessionId.trim()
    if (!sid || !Number.isInteger(turn) || turn < 1) return []
    const db = this.dbFor()
    if (db) {
      const prefix = opTurnPrefix(sid, turn)
      const rows = db
        .prepare(
          `SELECT payload_json FROM content_turns
           WHERE session_id = ? AND substr(id, 1, ?) = ?
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(sid, prefix.length, prefix) as Array<{ payload_json: string }>
      const out: TurnOp[] = []
      for (const row of rows) {
        const op = parseOpPayload(row.payload_json)
        if (op) out.push(op)
      }
      return out
    }
    const ops = this.data.sessions[sid]?.[String(turn)]?.ops
    return ops ? [...ops] : []
  }

  /** 回合内某文件的 before/after；过期裁剪后没有。不进 session 事件，避免把全文再存一份。 */
  snapshot(sessionId: string, turn: number, path: string): ContentTurnFile | null {
    const sid = sessionId.trim()
    const targetPath = path.trim()
    if (!sid || !Number.isInteger(turn) || turn < 1 || !targetPath) return null
    const db = this.dbFor()
    if (db) {
      const row = db
        .prepare(`SELECT payload_json FROM content_turns WHERE id = ?`)
        .get(fileRowId(sid, turn, targetPath)) as { payload_json: string } | undefined
      return row ? parseFilePayload(row.payload_json) : null
    }
    const files = this.data.sessions[sid]?.[String(turn)]?.files
    return files?.[targetPath] ?? null
  }

  /** Prune expired / excess SQLite rows according to configured age & total-row retention bounds. */
  pruneRetention(now = Date.now()) {
    const db = this.dbFor()
    if (!db) return 0
    return this.pruneRetentionSql(db, now)
  }

  // ---- Native Async SqlDriverPort APIs (zero Atomics.wait, zero rowid/INSERT OR IGNORE) ----

  async recordAsync(input: {
    sessionId: string
    turn: number
    path: string
    title: string
    before: string
    after: string
  }): Promise<void> {
    const driver = this.driverFor()
    if (!driver) {
      this.record(input)
      return
    }
    const sid = input.sessionId.trim()
    const path = input.path.trim()
    if (!sid || !Number.isInteger(input.turn) || input.turn < 1 || !path) return
    const id = fileRowId(sid, input.turn, path)
    const pSel = createSqlParams(driver.dialect)
    const existing = await queryOneNativeOrFallback<{ payload_json: string }>(
      driver,
      `SELECT payload_json FROM content_turns WHERE id = ${pSel.add(id)}`,
      pSel.params,
    )
    const prev = existing ? parseFilePayload(existing.payload_json) : null
    const nextFile: ContentTurnFile = {
      path,
      title: input.title || prev?.title || path,
      before: prev?.before ?? input.before,
      after: input.after,
    }
    const workspaceId = currentTenantScope().workspaceId.trim()
    const now = Date.now()
    const pUp = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO content_turns (id, session_id, workspace_id, target_path, created_at, payload_json)
       VALUES (${pUp.add(id)}, ${pUp.add(sid)}, ${pUp.add(workspaceId)}, ${pUp.add(path)}, ${pUp.add(now)}, ${pUp.add(
         JSON.stringify({ kind: 'file', turn: input.turn, ...nextFile }),
       )})
       ON CONFLICT(id) DO UPDATE SET
         payload_json = EXCLUDED.payload_json,
         workspace_id = CASE WHEN EXCLUDED.workspace_id != '' THEN EXCLUDED.workspace_id ELSE content_turns.workspace_id END`,
      pUp.params,
    )
    await this.trimSessionAsync(driver, sid)
    this.sqlWriteCount += 1
    if (this.sqlWriteCount % RETENTION_PRUNE_INTERVAL === 0) {
      await this.pruneRetentionDriverAsync(driver, now)
    }
  }

  async recordOpAsync(sessionId: string, turn: number, op: TurnOp): Promise<void> {
    const driver = this.driverFor()
    if (!driver) {
      this.recordOp(sessionId, turn, op)
      return
    }
    const sid = sessionId.trim()
    const path = op.path.trim()
    if (!sid || !Number.isInteger(turn) || turn < 1 || !path) return
    const id = opRowId(sid, turn, op.op, path)
    const workspaceId = currentTenantScope().workspaceId.trim()
    const now = Date.now()
    const p = createSqlParams(driver.dialect)
    const res = await executeNativeOrFallback(
      driver,
      `INSERT INTO content_turns (id, session_id, workspace_id, target_path, created_at, payload_json)
       VALUES (${p.add(id)}, ${p.add(sid)}, ${p.add(workspaceId)}, ${p.add(path)}, ${p.add(now)}, ${p.add(
         JSON.stringify({ kind: 'op', turn, op: op.op, path, title: op.title }),
       )})
       ON CONFLICT (id) DO NOTHING`,
      p.params,
    )
    if ((Number(res.changes) || 0) > 0) {
      await this.trimSessionAsync(driver, sid)
      this.sqlWriteCount += 1
      if (this.sqlWriteCount % RETENTION_PRUNE_INTERVAL === 0) {
        await this.pruneRetentionDriverAsync(driver, now)
      }
    }
  }

  async listFilesAsync(sessionId: string, turn: number): Promise<ContentTurnFile[]> {
    const driver = this.driverFor()
    if (!driver) return this.listFiles(sessionId, turn)
    const sid = sessionId.trim()
    if (!sid || !Number.isInteger(turn) || turn < 1) return []
    const prefix = fileTurnPrefix(sid, turn)
    const p = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<{ payload_json: string }>(
      driver,
      `SELECT payload_json FROM content_turns
       WHERE session_id = ${p.add(sid)} AND substr(id, 1, ${p.add(prefix.length)}) = ${p.add(prefix)}
       ORDER BY created_at ASC, id ASC`,
      p.params,
    )
    const out: ContentTurnFile[] = []
    for (const row of rows) {
      const file = parseFilePayload(row.payload_json)
      if (file) out.push(file)
    }
    return out
  }

  async listOpsAsync(sessionId: string, turn: number): Promise<TurnOp[]> {
    const driver = this.driverFor()
    if (!driver) return this.listOps(sessionId, turn)
    const sid = sessionId.trim()
    if (!sid || !Number.isInteger(turn) || turn < 1) return []
    const prefix = opTurnPrefix(sid, turn)
    const p = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<{ payload_json: string }>(
      driver,
      `SELECT payload_json FROM content_turns
       WHERE session_id = ${p.add(sid)} AND substr(id, 1, ${p.add(prefix.length)}) = ${p.add(prefix)}
       ORDER BY created_at ASC, id ASC`,
      p.params,
    )
    const out: TurnOp[] = []
    for (const row of rows) {
      const op = parseOpPayload(row.payload_json)
      if (op) out.push(op)
    }
    return out
  }

  async summariesAsync(sessionId: string, turn: number): Promise<ContentEditSummary[]> {
    const files = await this.listFilesAsync(sessionId, turn)
    return files
      .map((row) => {
        const stats = diffLineStats(row.before, row.after)
        return {
          path: row.path,
          title: row.title,
          added: stats.added,
          removed: stats.removed,
          jump_line: stats.jump_line,
          kind: 'content' as const,
        }
      })
      .filter((row) => row.added > 0 || row.removed > 0)
  }

  async snapshotAsync(sessionId: string, turn: number, path: string): Promise<ContentTurnFile | null> {
    const driver = this.driverFor()
    if (!driver) return this.snapshot(sessionId, turn, path)
    const sid = sessionId.trim()
    const targetPath = path.trim()
    if (!sid || !Number.isInteger(turn) || turn < 1 || !targetPath) return null
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<{ payload_json: string }>(
      driver,
      `SELECT payload_json FROM content_turns WHERE id = ${p.add(fileRowId(sid, turn, targetPath))}`,
      p.params,
    )
    return row ? parseFilePayload(row.payload_json) : null
  }

  async pruneRetentionAsync(now = Date.now()): Promise<number> {
    const driver = this.driverFor()
    if (!driver) return this.pruneRetention(now)
    return this.pruneRetentionDriverAsync(driver, now)
  }

  private async trimSessionAsync(driver: SqlDriverPort, sessionId: string): Promise<void> {
    const p = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<{ id: string }>(
      driver,
      `SELECT id FROM content_turns WHERE session_id = ${p.add(sessionId)}`,
      p.params,
    )
    const byTurn = new Map<number, string[]>()
    for (const row of rows) {
      const turn = parseTurnFromRowId(row.id)
      if (turn == null) continue
      let list = byTurn.get(turn)
      if (!list) {
        list = []
        byTurn.set(turn, list)
      }
      list.push(row.id)
    }
    if (byTurn.size <= MAX_TURNS) return
    const turns = [...byTurn.keys()].sort((a, b) => a - b)
    const dropTurns = turns.slice(0, turns.length - MAX_TURNS)
    const dropIds: string[] = []
    for (const turn of dropTurns) {
      for (const id of byTurn.get(turn) ?? []) dropIds.push(id)
    }
    if (dropIds.length > 0) {
      const pDel = createSqlParams(driver.dialect)
      const inClause = pDel.inList(dropIds)
      await executeNativeOrFallback(driver, `DELETE FROM content_turns WHERE id ${inClause}`, pDel.params)
    }
  }

  private async pruneRetentionDriverAsync(driver: SqlDriverPort, now: number): Promise<number> {
    let removed = 0
    const cutoff = now - this.maxAgeMs
    if (cutoff > 0) {
      const pCut = createSqlParams(driver.dialect)
      const res = await executeNativeOrFallback(
        driver,
        `DELETE FROM content_turns WHERE created_at < ${pCut.add(cutoff)}`,
        pCut.params,
      )
      removed += Number(res.changes) || 0
    }
    const countRow = await queryOneNativeOrFallback<{ cnt?: number }>(
      driver,
      'SELECT COUNT(*) AS cnt FROM content_turns',
    )
    const total = Number(countRow?.cnt ?? 0)
    if (total > this.maxRows) {
      const excess = total - this.maxRows
      const pDel = createSqlParams(driver.dialect)
      const res = await executeNativeOrFallback(
        driver,
        `DELETE FROM content_turns
         WHERE id IN (
           SELECT id FROM content_turns
           ORDER BY created_at ASC, id ASC
           LIMIT ${pDel.add(excess)}
         )`,
        pDel.params,
      )
      removed += Number(res.changes) || 0
    }
    return removed
  }

  private trimSessionSql(db: DatabaseSync, sessionId: string) {
    const rows = db.prepare(`SELECT id FROM content_turns WHERE session_id = ?`).all(sessionId) as Array<{
      id: string
    }>
    const byTurn = new Map<number, string[]>()
    for (const row of rows) {
      const turn = parseTurnFromRowId(row.id)
      if (turn == null) continue
      let list = byTurn.get(turn)
      if (!list) {
        list = []
        byTurn.set(turn, list)
      }
      list.push(row.id)
    }
    if (byTurn.size <= MAX_TURNS) return
    const turns = [...byTurn.keys()].sort((a, b) => a - b)
    const dropTurns = turns.slice(0, turns.length - MAX_TURNS)
    runSavepoint(db, 'biu_content_turns_trim', () => {
      const del = db.prepare(`DELETE FROM content_turns WHERE id = ?`)
      for (const turn of dropTurns) {
        for (const id of byTurn.get(turn) ?? []) {
          del.run(id)
        }
      }
    })
  }

  private pruneRetentionSql(db: DatabaseSync, now: number): number {
    let removed = 0
    const cutoff = now - this.maxAgeMs
    if (cutoff > 0) {
      const res = db.prepare(`DELETE FROM content_turns WHERE created_at < ?`).run(cutoff)
      removed += Number(res.changes) || 0
    }
    const countRow = db.prepare(`SELECT COUNT(*) AS cnt FROM content_turns`).get() as { cnt?: number } | undefined
    const total = Number(countRow?.cnt ?? 0)
    if (total > this.maxRows) {
      const excess = total - this.maxRows
      const res = db
        .prepare(
          `DELETE FROM content_turns
           WHERE id IN (
             SELECT id FROM content_turns
             ORDER BY created_at ASC, rowid ASC
             LIMIT ?
           )`,
        )
        .run(excess)
      removed += Number(res.changes) || 0
    }
    return removed
  }

  private trim(sessionId: string) {
    const ids = Object.keys(this.data.sessions)
    if (ids.length > MAX_CONTENT_TURN_SESSIONS) {
      for (const id of ids.slice(0, ids.length - MAX_CONTENT_TURN_SESSIONS)) delete this.data.sessions[id]
    }
    const turns = this.data.sessions[sessionId]
    if (!turns) return
    const keys = Object.keys(turns)
      .map(Number)
      .filter((n) => Number.isInteger(n))
      .sort((a, b) => a - b)
    while (keys.length > MAX_TURNS) {
      const drop = keys.shift()
      if (drop != null) delete turns[String(drop)]
    }
  }

  private flush() {
    if (this.db || !this.file || this.file === ':memory:') return
    this.flushDirty = true
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      void this.drainFlush()
    }, 200)
    this.flushTimer.unref?.()
  }

  async flushNow() {
    if (this.db) return
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (this.flushInFlight) await this.flushInFlight
    if (this.flushDirty) await this.drainFlush()
  }

  private async drainFlush() {
    if (this.db || this.flushInFlight) return this.flushInFlight
    const targetFile = this.file
    if (!targetFile || targetFile === ':memory:') return
    this.flushInFlight = (async () => {
      while (this.flushDirty) {
        this.flushDirty = false
        const tmpFile = `${targetFile}.${process.pid}.${++this.flushSeq}.tmp`
        try {
          const payload = JSON.stringify(this.data)
          await mkdir(dirname(targetFile), { recursive: true })
          await writeFile(tmpFile, payload, 'utf8')
          await rename(tmpFile, targetFile)
        } catch {
          await unlink(tmpFile).catch(() => {})
          /* non-fatal persistence error */
        }
      }
    })().finally(() => {
      this.flushInFlight = null
      if (this.flushDirty) void this.drainFlush()
    })
    await this.flushInFlight
  }

  dispose() {
    if (this.db) {
      this.closeDb()
      return
    }
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (this.flushDirty) {
      void this.drainFlush()
    }
  }
}
