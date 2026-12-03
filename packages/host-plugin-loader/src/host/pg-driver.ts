import { performance } from 'node:perf_hooks'
import { PgWirePool, type PgWirePoolOptions, type PgWirePoolStats } from './pg-wire-client.ts'
import { PG_SCHEMA_DDL } from './pg-schema.ts'
import type {
  SqlDialect,
  SqlDriverPort,
  SqlHealthResult,
  SqlRow,
  SqlRunResult,
  SqlTx,
} from './ports.ts'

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

export interface PostgresSqlDriverOptions extends Omit<PgWirePoolOptions, 'connectionString'> {
  /** Automatically run idempotent BIU PostgreSQL DDL on first connect (default: true). */
  autoEnsureSchema?: boolean
}

function extractLastInsertRowid(rows: readonly Record<string, unknown>[]): number | string | undefined {
  const first = rows[0]
  if (!first) return undefined
  const candidate = first.id ?? first.rowid
  if (typeof candidate === 'number' || typeof candidate === 'string') return candidate
  return undefined
}

/**
 * Distributed PostgreSQL `SqlDriverPort` built on the zero-dependency
 * native `node:net` / `node:tls` PostgreSQL Wire Protocol v3.0 pool.
 */
export class PostgresSqlDriver implements SqlDriverPort {
  readonly driver = 'postgres'
  readonly dialect: SqlDialect = 'postgres'
  readonly isDistributed = true

  private readonly pool: PgWirePool
  private readonly autoEnsureSchema: boolean
  private schemaReadyPromise: Promise<void> | null = null
  private schemaEnsured = false

  constructor(connectionString: string, opts: PostgresSqlDriverOptions = {}) {
    this.pool = new PgWirePool({
      connectionString,
      maxConnections: opts.maxConnections,
      idleTimeoutMs: opts.idleTimeoutMs,
      acquireTimeoutMs: opts.acquireTimeoutMs,
      connectTimeoutMs: opts.connectTimeoutMs,
    })
    this.autoEnsureSchema = opts.autoEnsureSchema !== false
  }

  poolStats(): PgWirePoolStats {
    return this.pool.stats()
  }

  private async ensureSchemaReady(): Promise<void> {
    if (!this.autoEnsureSchema || this.schemaEnsured) return
    if (!this.schemaReadyPromise) {
      this.schemaReadyPromise = this.pool
        .simpleQuery(PG_SCHEMA_DDL)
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

  async query<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T[]> {
    await this.ensureSchemaReady()
    const pgSql = translateSqlForPostgres(sql)
    const result = await this.pool.query<T>(pgSql, params)
    return result.rows
  }

  async queryOne<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T | null> {
    const rows = await this.query<T>(sql, params)
    return rows[0] ?? null
  }

  async execute(sql: string, params?: readonly unknown[]): Promise<SqlRunResult> {
    await this.ensureSchemaReady()
    const pgSql = translateSqlForPostgres(sql)
    const result = await this.pool.query<Record<string, unknown>>(pgSql, params)
    const lastInsertRowid = extractLastInsertRowid(result.rows)
    return lastInsertRowid !== undefined
      ? { changes: result.rowCount, lastInsertRowid }
      : { changes: result.rowCount }
  }

  async execRaw(sql: string): Promise<void> {
    await this.ensureSchemaReady()
    const pgSql = translateSqlForPostgres(sql)
    await this.pool.simpleQuery(pgSql)
  }

  async transaction<T>(fn: (tx: SqlTx) => Promise<T>): Promise<T> {
    await this.ensureSchemaReady()
    const conn = await this.pool.acquire()
    let destroy = false
    let active = true

    const ensureActive = () => {
      if (!active) throw new Error('PostgreSQL transaction has already completed')
    }

    const tx: SqlTx = {
      dialect: 'postgres',
      query: async <R = SqlRow>(sql: string, params?: readonly unknown[]) => {
        ensureActive()
        const pgSql = translateSqlForPostgres(sql)
        const res = await conn.extendedQuery<R>(pgSql, params ?? [])
        return res.rows
      },
      queryOne: async <R = SqlRow>(sql: string, params?: readonly unknown[]) => {
        ensureActive()
        const pgSql = translateSqlForPostgres(sql)
        const res = await conn.extendedQuery<R>(pgSql, params ?? [])
        return res.rows[0] ?? null
      },
      execute: async (sql: string, params?: readonly unknown[]) => {
        ensureActive()
        const pgSql = translateSqlForPostgres(sql)
        const res = await conn.extendedQuery<Record<string, unknown>>(pgSql, params ?? [])
        const lastInsertRowid = extractLastInsertRowid(res.rows)
        return lastInsertRowid !== undefined
          ? { changes: res.rowCount, lastInsertRowid }
          : { changes: res.rowCount }
      },
      execRaw: async (sql: string) => {
        ensureActive()
        const pgSql = translateSqlForPostgres(sql)
        await conn.simpleQuery(pgSql)
      },
    }

    try {
      await conn.simpleQuery('BEGIN')
      const result = await fn(tx)
      await conn.simpleQuery('COMMIT')
      active = false
      return result
    } catch (error) {
      active = false
      if (conn.closed) {
        destroy = true
      } else {
        try {
          await conn.simpleQuery('ROLLBACK')
        } catch {
          destroy = true
        }
      }
      throw error
    } finally {
      if (conn.closed || conn.txStatus !== 'I') destroy = true
      this.pool.release(conn, destroy)
    }
  }

  async healthCheck(): Promise<SqlHealthResult> {
    const start = performance.now()
    try {
      await this.pool.query('SELECT 1 AS ok', [])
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
    await this.pool.close()
  }
}
