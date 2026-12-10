import { performance } from 'node:perf_hooks'
import { Pool, TypeOverrides, type PoolClient, type PoolConfig, type QueryResult } from 'pg'
import { PG_SCHEMA_DDL } from './pg-schema.ts'
import { getSqliteObserver } from './sqlite-pool.ts'
import type {
  SqlDialect,
  SqlDriverPort,
  SqlHealthResult,
  SqlMetricEvent,
  SqlRow,
  SqlRunResult,
  SqlTx,
} from '@biu/host-runtime/ports'

interface SqlToken {
  kind: 'code' | 'opaque'
  text: string
}

/**
 * Tokenizes SQL into code spans and opaque spans (single-quoted literals,
 * double-quoted identifiers, dollar-quoted literals, `--` line comments,
 * and nested `/* ... *\/` block comments) so SQL dialect rewriting never
 * corrupts string literals or comments.
 */
function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = []
  let i = 0
  let codeStart = 0
  const n = sql.length

  const flushCode = (end: number) => {
    if (end > codeStart) {
      tokens.push({ kind: 'code', text: sql.slice(codeStart, end) })
    }
  }

  while (i < n) {
    const ch = sql[i]!
    const next = sql[i + 1]

    // Single-quoted string literal (handles '' escapes)
    if (ch === "'") {
      flushCode(i)
      const start = i++
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2
            continue
          }
          i++
          break
        }
        i++
      }
      tokens.push({ kind: 'opaque', text: sql.slice(start, i) })
      codeStart = i
      continue
    }

    // Double-quoted identifier (handles "" escapes)
    if (ch === '"') {
      flushCode(i)
      const start = i++
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2
            continue
          }
          i++
          break
        }
        i++
      }
      tokens.push({ kind: 'opaque', text: sql.slice(start, i) })
      codeStart = i
      continue
    }

    // Line comment: -- ... \n
    if (ch === '-' && next === '-') {
      flushCode(i)
      const start = i
      i += 2
      while (i < n && sql[i] !== '\n') i++
      if (i < n && sql[i] === '\n') i++
      tokens.push({ kind: 'opaque', text: sql.slice(start, i) })
      codeStart = i
      continue
    }

    // Block comment: /* ... */ (supports PostgreSQL nested block comments)
    if (ch === '/' && next === '*') {
      flushCode(i)
      const start = i
      i += 2
      let depth = 1
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1
          i += 2
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1
          i += 2
        } else {
          i++
        }
      }
      tokens.push({ kind: 'opaque', text: sql.slice(start, i) })
      codeStart = i
      continue
    }

    // Dollar-quoted literal: $tag$ ... $tag$ or $$ ... $$
    if (ch === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))
      if (m) {
        const delim = m[0]
        const endIdx = sql.indexOf(delim, i + delim.length)
        if (endIdx >= 0) {
          flushCode(i)
          const start = i
          i = endIdx + delim.length
          tokens.push({ kind: 'opaque', text: sql.slice(start, i) })
          codeStart = i
          continue
        }
      }
    }

    i++
  }

  flushCode(n)
  return tokens
}

function splitStatements(tokens: SqlToken[]): SqlToken[][] {
  const statements: SqlToken[][] = []
  let current: SqlToken[] = []
  for (const tok of tokens) {
    if (tok.kind === 'opaque') {
      current.push(tok)
      continue
    }
    const parts = tok.text.split(';')
    for (let idx = 0; idx < parts.length; idx++) {
      const part = parts[idx]!
      if (part.length > 0) {
        current.push({ kind: 'code', text: part })
      }
      if (idx < parts.length - 1) {
        current.push({ kind: 'code', text: ';' })
        statements.push(current)
        current = []
      }
    }
  }
  if (current.length > 0) statements.push(current)
  return statements
}

/**
 * Translates SQLite-flavored SQL into PostgreSQL-compatible SQL:
 * - Converts `?` placeholders (outside literals & comments) to `$1, $2, ...`
 * - Rewrites `INSERT OR IGNORE INTO ...` -> `INSERT INTO ... ON CONFLICT DO NOTHING`
 * - Rewrites `BEGIN IMMEDIATE|EXCLUSIVE|DEFERRED` -> `BEGIN`
 * - Rewrites `eventsdb.` schema prefix -> `events.`
 */
export function translateSqlForPostgres(sql: string): string {
  const tokens = tokenizeSql(sql)
  const statements = splitStatements(tokens)
  let paramIndex = 0

  const rewrittenStatements = statements.map((stmtTokens) => {
    let hasInsertOrIgnore = false
    let hasOnConflict = false
    let trailingSemi = false

    const working = stmtTokens.map((tok) => ({ ...tok }))
    if (working.length > 0 && working[working.length - 1]!.kind === 'code' && working[working.length - 1]!.text === ';') {
      trailingSemi = true
      working.pop()
    }

    for (const tok of working) {
      if (tok.kind !== 'code') continue
      let text = tok.text

      // 1. BEGIN IMMEDIATE / EXCLUSIVE / DEFERRED -> BEGIN
      text = text.replace(/\bBEGIN\s+(?:IMMEDIATE|EXCLUSIVE|DEFERRED)\b/gi, 'BEGIN')

      // 2. eventsdb. -> events. (avoid touching longer identifiers like my_eventsdb.)
      text = text.replace(/(^|[^A-Za-z0-9_$])eventsdb\./gi, '$1events.')

      // 3. INSERT OR IGNORE INTO -> INSERT INTO
      if (/\bINSERT\s+OR\s+IGNORE\s+INTO\b/i.test(text)) {
        hasInsertOrIgnore = true
        text = text.replace(/\bINSERT\s+OR\s+IGNORE\s+INTO\b/gi, 'INSERT INTO')
      }

      if (/\bON\s+CONFLICT\b/i.test(text)) {
        hasOnConflict = true
      }

      // 4. ? placeholders -> $1, $2, ...
      let out = ''
      for (let i = 0; i < text.length; i++) {
        const ch = text[i]!
        if (ch === '?') {
          paramIndex += 1
          out += `$${paramIndex}`
        } else {
          out += ch
        }
      }
      tok.text = out
    }

    let joined = working.map((t) => t.text).join('')

    if (hasInsertOrIgnore && !hasOnConflict) {
      // Insert ON CONFLICT DO NOTHING before any top-level RETURNING clause if present,
      // otherwise append before trailing whitespace.
      let injected = false
      for (let idx = working.length - 1; idx >= 0; idx--) {
        const tok = working[idx]!
        if (tok.kind !== 'code') continue
        const m = /\bRETURNING\b/i.exec(tok.text)
        if (m) {
          const before = tok.text.slice(0, m.index).replace(/\s+$/, '')
          const after = tok.text.slice(m.index)
          tok.text = `${before} ON CONFLICT DO NOTHING ${after}`
          injected = true
          break
        }
      }
      if (injected) {
        joined = working.map((t) => t.text).join('')
      } else {
        const trailingWsMatch = /(\s*)$/.exec(joined)
        const ws = trailingWsMatch ? trailingWsMatch[1]! : ''
        const body = joined.slice(0, joined.length - ws.length)
        joined = `${body} ON CONFLICT DO NOTHING${ws}`
      }
    }

    return trailingSemi ? `${joined};` : joined
  })

  return rewrittenStatements.join('')
}

export interface UpsertSqlOptions {
  table: string
  columns: readonly string[]
  conflictColumns: readonly string[]
  updateColumns?: readonly string[]
  dialect?: SqlDialect
}

/**
 * Generates a portable `INSERT ... ON CONFLICT ...` statement for either SQLite or PostgreSQL.
 */
export function upsertSql(opts: UpsertSqlOptions): string {
  const dialect = opts.dialect ?? 'sqlite'
  if (opts.columns.length === 0) throw new Error('upsertSql requires at least one column')
  if (opts.conflictColumns.length === 0) throw new Error('upsertSql requires at least one conflict column')

  const placeholders = opts.columns.map((_, idx) => (dialect === 'postgres' ? `$${idx + 1}` : '?'))
  const cols = opts.columns.join(', ')
  const conflict = opts.conflictColumns.join(', ')
  const updateCols = opts.updateColumns ?? opts.columns.filter((c) => !opts.conflictColumns.includes(c))

  if (updateCols.length === 0) {
    return `INSERT INTO ${opts.table} (${cols}) VALUES (${placeholders.join(', ')}) ON CONFLICT (${conflict}) DO NOTHING`
  }
  const updates = updateCols.map((col) => `${col} = EXCLUDED.${col}`).join(', ')
  return `INSERT INTO ${opts.table} (${cols}) VALUES (${placeholders.join(', ')}) ON CONFLICT (${conflict}) DO UPDATE SET ${updates}`
}

/**
 * Returns a SQL expression yielding the current Unix epoch timestamp in milliseconds.
 */
export function currentTimestampSql(dialect: SqlDialect): string {
  if (dialect === 'postgres') {
    return '(EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT'
  }
  return "CAST(unixepoch('subsec') * 1000 AS INTEGER)"
}

const PG_TYPES = new TypeOverrides()
PG_TYPES.setTypeParser(20, (val: string) => {
  const num = Number(val)
  return Number.isSafeInteger(num) ? num : val
})

export interface PostgresSqlDriverOptions extends Omit<PoolConfig, 'connectionString'> {
  /** Automatically run idempotent BIU PostgreSQL DDL on first connect (default: true). */
  autoEnsureSchema?: boolean
  /** Optional pre-constructed `pg.Pool` instance (e.g. for dependency injection / tests). */
  pool?: Pool
}

function toRunResult(res: Pick<QueryResult, 'rows' | 'rowCount'>): SqlRunResult {
  const first = res.rows?.[0] as Record<string, unknown> | undefined
  const rowid = first?.id ?? first?.rowid
  const changes = res.rowCount ?? 0
  return typeof rowid === 'number' || typeof rowid === 'string'
    ? { changes, lastInsertRowid: rowid }
    : { changes }
}

function extractPgErrorCode(err: unknown): string | number {
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; errno?: unknown; name?: unknown }
    if (typeof e.code === 'string' && e.code) return e.code
    if (typeof e.code === 'number') return e.code
    if (typeof e.errno === 'number') return e.errno
    if (typeof e.name === 'string' && e.name) return e.name
  }
  return 'PG_ERROR'
}

/**
 * Distributed PostgreSQL `SqlDriverPort` backed directly by `pg.Pool`.
 */
export class PostgresSqlDriver implements SqlDriverPort {
  readonly driver = 'postgres'
  readonly dialect: SqlDialect = 'postgres'
  readonly isDistributed = true

  private readonly pool: Pool
  private readonly autoEnsureSchema: boolean
  private schemaReadyPromise: Promise<void> | null = null
  private schemaEnsured = false
  private closed = false

  constructor(connectionString: string, opts: PostgresSqlDriverOptions = {}) {
    const { autoEnsureSchema = true, pool, ...poolConfig } = opts
    this.pool =
      pool ??
      new Pool({
        connectionString,
        application_name: 'biu',
        max: 16,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 10_000,
        allowExitOnIdle: true,
        types: PG_TYPES,
        ...poolConfig,
      })
    this.pool.on?.('error', () => {
      // pg.Pool evicts broken idle clients automatically; keep a listener so Node never crashes.
    })
    this.autoEnsureSchema = autoEnsureSchema
  }

  private async ensureSchemaReady(): Promise<void> {
    if (!this.autoEnsureSchema || this.schemaEnsured) return
    if (!this.schemaReadyPromise) {
      this.schemaReadyPromise = this.pool
        .query(PG_SCHEMA_DDL)
        .then(() => {
          this.schemaEnsured = true
        })
        .catch((err) => {
          this.schemaReadyPromise = null
          throw err
        })
    }
    await this.schemaReadyPromise
  }

  private async runObserved<R>(op: SqlMetricEvent['op'], sql: string, fn: () => Promise<R>): Promise<R> {
    const obs = getSqliteObserver()
    if (!obs) return fn()
    const start = performance.now()
    try {
      const result = await fn()
      const durationMs = performance.now() - start
      try {
        obs({ sql, op, durationMs })
      } catch {
        /* observer failure must never affect query results */
      }
      return result
    } catch (err) {
      const durationMs = performance.now() - start
      try {
        obs({ sql, op, durationMs, errorCode: extractPgErrorCode(err) })
      } catch {
        /* observer failure must never mask PostgreSQL errors */
      }
      throw err
    }
  }

  async query<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T[]> {
    await this.ensureSchemaReady()
    const translated = translateSqlForPostgres(sql)
    const res = await this.runObserved('all', translated, () =>
      this.pool.query(translated, params ? [...params] : undefined),
    )
    return res.rows as T[]
  }

  async queryOne<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T | null> {
    await this.ensureSchemaReady()
    const translated = translateSqlForPostgres(sql)
    const res = await this.runObserved('get', translated, () =>
      this.pool.query(translated, params ? [...params] : undefined),
    )
    return (res.rows[0] as T | undefined) ?? null
  }

  async execute(sql: string, params?: readonly unknown[]): Promise<SqlRunResult> {
    await this.ensureSchemaReady()
    const translated = translateSqlForPostgres(sql)
    const res = await this.runObserved('run', translated, () =>
      this.pool.query(translated, params ? [...params] : undefined),
    )
    return toRunResult(res)
  }

  async execRaw(sql: string): Promise<void> {
    await this.ensureSchemaReady()
    const translated = translateSqlForPostgres(sql)
    await this.runObserved('exec', translated, () => this.pool.query(translated))
  }

  async transaction<T>(fn: (tx: SqlTx) => Promise<T>): Promise<T> {
    await this.ensureSchemaReady()
    const client: PoolClient = await this.pool.connect()
    let destroy = false
    let active = true

    const ensureActive = () => {
      if (!active) throw new Error('PostgreSQL transaction has already completed')
    }

    const tx: SqlTx = {
      dialect: 'postgres',
      query: async <R = SqlRow>(sql: string, params?: readonly unknown[]) => {
        ensureActive()
        const translated = translateSqlForPostgres(sql)
        const res = await this.runObserved('all', translated, () =>
          client.query(translated, params ? [...params] : undefined),
        )
        return res.rows as R[]
      },
      queryOne: async <R = SqlRow>(sql: string, params?: readonly unknown[]) => {
        ensureActive()
        const translated = translateSqlForPostgres(sql)
        const res = await this.runObserved('get', translated, () =>
          client.query(translated, params ? [...params] : undefined),
        )
        return (res.rows[0] as R | undefined) ?? null
      },
      execute: async (sql: string, params?: readonly unknown[]) => {
        ensureActive()
        const translated = translateSqlForPostgres(sql)
        const res = await this.runObserved('run', translated, () =>
          client.query(translated, params ? [...params] : undefined),
        )
        return toRunResult(res)
      },
      execRaw: async (sql: string) => {
        ensureActive()
        const translated = translateSqlForPostgres(sql)
        await this.runObserved('exec', translated, () => client.query(translated))
      },
    }

    const obsAtStart = getSqliteObserver()
    const txStart = obsAtStart ? performance.now() : 0
    try {
      await client.query('BEGIN')
      const result = await fn(tx)
      await client.query('COMMIT')
      active = false
      const obs = getSqliteObserver() ?? obsAtStart
      if (obs) {
        try {
          obs({
            sql: 'TRANSACTION COMMIT',
            op: 'exec',
            durationMs: obsAtStart ? performance.now() - txStart : 0,
            isBeginTx: true,
            isEndTx: true,
          })
        } catch {
          /* observer failure must never affect transaction results */
        }
      }
      return result
    } catch (error) {
      active = false
      try {
        await client.query('ROLLBACK')
      } catch {
        destroy = true
      }
      const obs = getSqliteObserver() ?? obsAtStart
      if (obs) {
        try {
          obs({
            sql: 'TRANSACTION ROLLBACK',
            op: 'exec',
            durationMs: obsAtStart ? performance.now() - txStart : 0,
            errorCode: extractPgErrorCode(error),
            isBeginTx: true,
            isEndTx: true,
          })
        } catch {
          /* observer failure must never mask transaction errors */
        }
      }
      throw error
    } finally {
      client.release(destroy)
    }
  }

  async healthCheck(): Promise<SqlHealthResult> {
    const start = performance.now()
    try {
      await this.pool.query('SELECT 1 AS ok')
      return {
        ok: true,
        dialect: 'postgres',
        latencyMs: Math.max(0, Math.round((performance.now() - start) * 100) / 100),
      }
    } catch (error) {
      return {
        ok: false,
        dialect: 'postgres',
        latencyMs: Math.max(0, Math.round((performance.now() - start) * 100) / 100),
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.pool.end()
  }
}
