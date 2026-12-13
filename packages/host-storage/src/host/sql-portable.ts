import type { SqlDialect, SqlRow, SqlRunResult, SqlTx } from '@biu/host-runtime/ports'

/**
 * Maximum bound parameters per multi-row batch `INSERT` statement.
 * Safe for both SQLite (`SQLITE_MAX_VARIABLE_NUMBER = 32766`) and PostgreSQL (`65535`).
 */
export const BATCH_INSERT_MAX_PARAMS = 30_000

/**
 * Returns a single parameter placeholder for the target SQL dialect:
 * - SQLite: `'?'`
 * - PostgreSQL: `'$1'`, `'$2'`, ...
 */
export function placeholder(dialect: SqlDialect, index: number): string {
  return dialect === 'postgres' ? `$${index}` : '?'
}

/**
 * Returns a comma-separated placeholder list for `count` parameters starting at `startIdx` (1-based).
 */
export function placeholders(dialect: SqlDialect, count: number, startIdx = 1): string {
  if (count <= 0) return ''
  if (dialect === 'sqlite') {
    return Array.from({ length: count }, () => '?').join(', ')
  }
  const parts = new Array<string>(count)
  for (let i = 0; i < count; i++) {
    parts[i] = `$${startIdx + i}`
  }
  return parts.join(', ')
}

export interface BatchInsertSqlOptions {
  table: string
  columns: readonly string[]
  rowCount: number
  dialect: SqlDialect
  conflictColumns?: readonly string[]
  updateColumns?: readonly string[]
  /** Explicit conflict behavior when `conflictColumns` is set or omitted. */
  onConflict?: 'update' | 'nothing' | 'none'
  /** Optional `RETURNING ...` projection (without the `RETURNING` keyword). */
  returning?: string
  /** 1-based starting parameter index (default: 1). */
  startParamIdx?: number
}

/**
 * Generates a single multi-row `INSERT INTO table (cols...) VALUES (...), (...) [ON CONFLICT ...]`
 * statement that executes natively on BOTH SQLite and PostgreSQL without regex translation.
 */
export function batchInsertSql(opts: BatchInsertSqlOptions): string {
  const { table, columns, rowCount, dialect } = opts
  if (columns.length === 0) {
    throw new Error('batchInsertSql requires at least one column')
  }
  if (rowCount <= 0) {
    throw new Error('batchInsertSql requires rowCount >= 1')
  }

  const colCount = columns.length
  const startIdx = opts.startParamIdx ?? 1
  const valueTuples = new Array<string>(rowCount)

  if (dialect === 'sqlite') {
    const rowTuple = `(${Array.from({ length: colCount }, () => '?').join(', ')})`
    for (let r = 0; r < rowCount; r++) {
      valueTuples[r] = rowTuple
    }
  } else {
    let idx = startIdx
    for (let r = 0; r < rowCount; r++) {
      const tuple = new Array<string>(colCount)
      for (let c = 0; c < colCount; c++) {
        tuple[c] = `$${idx++}`
      }
      valueTuples[r] = `(${tuple.join(', ')})`
    }
  }

  let sql = `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${valueTuples.join(', ')}`

  const conflictCols = opts.conflictColumns ?? []
  if (conflictCols.length > 0 && opts.onConflict !== 'none') {
    const conflictTarget = conflictCols.join(', ')
    if (opts.onConflict === 'nothing') {
      sql += ` ON CONFLICT (${conflictTarget}) DO NOTHING`
    } else {
      const conflictSet = new Set(conflictCols)
      const updateCols =
        opts.updateColumns !== undefined
          ? opts.updateColumns
          : columns.filter((col) => !conflictSet.has(col))
      if (updateCols.length === 0) {
        sql += ` ON CONFLICT (${conflictTarget}) DO NOTHING`
      } else {
        const setExprs = updateCols.map((col) => `${col} = EXCLUDED.${col}`).join(', ')
        sql += ` ON CONFLICT (${conflictTarget}) DO UPDATE SET ${setExprs}`
      }
    }
  } else if (opts.onConflict === 'nothing') {
    sql += ' ON CONFLICT DO NOTHING'
  }

  if (opts.returning && opts.returning.trim()) {
    sql += ` RETURNING ${opts.returning.trim()}`
  }

  return sql
}

export interface BatchInsertChunk {
  sql: string
  params: unknown[]
  rowCount: number
}

export interface BatchInsertChunksOptions<R = readonly unknown[]> {
  table: string
  columns: readonly string[]
  rows: readonly R[]
  dialect: SqlDialect
  /** Maps each row item to a tuple of values matching `columns`. Optional when `rows` are already value tuples. */
  mapRow?: (row: R) => readonly unknown[]
  conflictColumns?: readonly string[]
  updateColumns?: readonly string[]
  onConflict?: 'update' | 'nothing' | 'none'
  returning?: string
  /** Maximum bound parameters per chunk (default: 30,000). */
  maxParams?: number
}

/**
 * Splits arbitrarily large row sets into parameter-safe multi-row `INSERT` chunks
 * (<= `maxParams`, default 30,000 params per statement) for both SQLite and PostgreSQL.
 */
export function buildBatchInsertChunks<R = readonly unknown[]>(
  opts: BatchInsertChunksOptions<R>,
): BatchInsertChunk[] {
  const { table, columns, rows, dialect } = opts
  if (rows.length === 0) return []
  if (columns.length === 0) {
    throw new Error('buildBatchInsertChunks requires at least one column')
  }

  const maxParams = Math.max(columns.length, Math.floor(opts.maxParams ?? BATCH_INSERT_MAX_PARAMS))
  const maxRowsPerChunk = Math.max(1, Math.floor(maxParams / columns.length))
  const mapRow = opts.mapRow ?? ((row: R) => row as unknown as readonly unknown[])

  const chunks: BatchInsertChunk[] = []
  for (let offset = 0; offset < rows.length; offset += maxRowsPerChunk) {
    const slice = rows.slice(offset, offset + maxRowsPerChunk)
    const params = new Array<unknown>(slice.length * columns.length)
    let p = 0
    for (let i = 0; i < slice.length; i++) {
      const tuple = mapRow(slice[i]!)
      for (let c = 0; c < columns.length; c++) {
        params[p++] = tuple[c]
      }
    }
    const sql = batchInsertSql({
      table,
      columns,
      rowCount: slice.length,
      dialect,
      conflictColumns: opts.conflictColumns,
      updateColumns: opts.updateColumns,
      onConflict: opts.onConflict,
      returning: opts.returning,
    })
    chunks.push({ sql, params, rowCount: slice.length })
  }
  return chunks
}

export type PortableSqlExecutor = Pick<SqlTx, 'dialect' | 'execute'> &
  Partial<Pick<SqlTx, 'executeNative'>>

/**
 * Executes a multi-row batched insert (automatically chunked at 30,000 params) directly on a
 * `SqlDriverPort` or `SqlTx`, bypassing regex translation via `executeNative` when available.
 */
export async function executeBatchInsert<R = readonly unknown[]>(
  exec: PortableSqlExecutor,
  opts: Omit<BatchInsertChunksOptions<R>, 'dialect'>,
): Promise<number> {
  const chunks = buildBatchInsertChunks({ ...opts, dialect: exec.dialect })
  let totalChanges = 0
  for (const chunk of chunks) {
    const res = exec.executeNative
      ? await exec.executeNative(chunk.sql, chunk.params)
      : await exec.execute(chunk.sql, chunk.params)
    totalChanges += res.changes
  }
  return totalChanges
}

export interface InListSqlResult {
  sql: string
  params: unknown[]
  nextParamIdx: number
}

/**
 * Generates a portable membership predicate (`IN (?, ?, ?)` on SQLite vs `= ANY($N::text[])` on PostgreSQL).
 * Handles empty lists safely without producing invalid `IN ()` SQL.
 */
export function inListSql(
  dialect: SqlDialect,
  values: readonly unknown[],
  startParamIdx = 1,
  pgArrayType: 'text' | 'bigint' | 'int' | 'double precision' = 'text',
): InListSqlResult {
  if (dialect === 'postgres') {
    return {
      sql: `= ANY($${startParamIdx}::${pgArrayType}[])`,
      params: [[...values]],
      nextParamIdx: startParamIdx + 1,
    }
  }
  if (values.length === 0) {
    return {
      sql: 'IN (SELECT 1 WHERE 0)',
      params: [],
      nextParamIdx: startParamIdx,
    }
  }
  return {
    sql: `IN (${placeholders('sqlite', values.length)})`,
    params: [...values],
    nextParamIdx: startParamIdx + values.length,
  }
}

/**
 * Generates a portable negated membership predicate (`NOT IN (?, ?)` on SQLite vs `<> ALL($N::text[])` on PostgreSQL).
 */
export function notInListSql(
  dialect: SqlDialect,
  values: readonly unknown[],
  startParamIdx = 1,
  pgArrayType: 'text' | 'bigint' | 'int' | 'double precision' = 'text',
): InListSqlResult {
  if (dialect === 'postgres') {
    return {
      sql: `<> ALL($${startParamIdx}::${pgArrayType}[])`,
      params: [[...values]],
      nextParamIdx: startParamIdx + 1,
    }
  }
  if (values.length === 0) {
    return {
      sql: 'NOT IN (SELECT 1 WHERE 0)',
      params: [],
      nextParamIdx: startParamIdx,
    }
  }
  return {
    sql: `NOT IN (${placeholders('sqlite', values.length)})`,
    params: [...values],
    nextParamIdx: startParamIdx + values.length,
  }
}

function escapeSqlSingleQuotes(raw: string): string {
  return raw.replace(/'/g, "''")
}

/**
 * Portable JSON text field extraction:
 * - SQLite: `json_extract(col, '$.key')`
 * - PostgreSQL: `(NULLIF((col)::text, '')::jsonb ->> 'key')` (or `#>> '{a,b}'` for dotted paths)
 */
export function jsonFieldTextSql(dialect: SqlDialect, column: string, key: string): string {
  const cleanKey = key.startsWith('$.') ? key.slice(2) : key.startsWith('$') ? key.slice(1) : key
  if (dialect === 'sqlite') {
    return `json_extract(${column}, '$.${escapeSqlSingleQuotes(cleanKey)}')`
  }
  if (!cleanKey.includes('.')) {
    return `(NULLIF((${column})::text, '')::jsonb ->> '${escapeSqlSingleQuotes(cleanKey)}')`
  }
  const segments = cleanKey.split('.').map((seg) => {
    if (/[,{}"\\\s]/.test(seg) || seg.length === 0) {
      return `"${seg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    }
    return seg
  })
  return `(NULLIF((${column})::text, '')::jsonb #>> '{${escapeSqlSingleQuotes(segments.join(','))}}')`
}

/**
 * Portable case-insensitive `ORDER BY` expression:
 * - SQLite: `expr COLLATE NOCASE ASC`
 * - PostgreSQL: `lower(expr) ASC`
 */
export function caseInsensitiveOrderSql(
  dialect: SqlDialect,
  expr: string,
  dir: 'ASC' | 'DESC' = 'ASC',
): string {
  return dialect === 'postgres' ? `lower(${expr}) ${dir}` : `${expr} COLLATE NOCASE ${dir}`
}

/**
 * Portable case-insensitive comparison (`=`, `!=`, `<`, `<=`, `>`, `>=`):
 * - SQLite: `lhs COLLATE NOCASE = rhs`
 * - PostgreSQL: `lower(lhs) = lower(rhs)`
 */
export function caseInsensitiveCmpSql(
  dialect: SqlDialect,
  lhs: string,
  op: '=' | '!=' | '<>' | '<' | '<=' | '>' | '>=',
  rhs: string,
): string {
  return dialect === 'postgres' ? `lower(${lhs}) ${op} lower(${rhs})` : `${lhs} COLLATE NOCASE ${op} ${rhs}`
}

/**
 * Portable scalar maximum of 2+ expressions:
 * - SQLite: `MAX(a, b)`
 * - PostgreSQL: `GREATEST(a, b)`
 */
export function greatestSql(dialect: SqlDialect, a: string, b: string, ...rest: string[]): string {
  const args = [a, b, ...rest].join(', ')
  return dialect === 'postgres' ? `GREATEST(${args})` : `MAX(${args})`
}

/**
 * Portable scalar minimum of 2+ expressions:
 * - SQLite: `MIN(a, b)`
 * - PostgreSQL: `LEAST(a, b)`
 */
export function leastSql(dialect: SqlDialect, a: string, b: string, ...rest: string[]): string {
  const args = [a, b, ...rest].join(', ')
  return dialect === 'postgres' ? `LEAST(${args})` : `MIN(${args})`
}

/**
 * Portable 1-based substring position:
 * - SQLite: `instr(haystack, needle)`
 * - PostgreSQL: `strpos(haystack, needle)`
 */
export function strposSql(dialect: SqlDialect, haystack: string, needle: string): string {
  return dialect === 'postgres' ? `strpos(${haystack}, ${needle})` : `instr(${haystack}, ${needle})`
}

/**
 * Portable 64-bit integer cast:
 * - SQLite: `CAST(expr AS INTEGER)`
 * - PostgreSQL: `CAST(expr AS BIGINT)`
 */
export function castBigIntSql(dialect: SqlDialect, expr: string): string {
  return dialect === 'postgres' ? `CAST(${expr} AS BIGINT)` : `CAST(${expr} AS INTEGER)`
}

/**
 * Converts binary data into a `Buffer` accepted natively by both SQLite `BLOB` and PostgreSQL `BYTEA`.
 */
export function toByteParam(buf: Uint8Array | Buffer | ArrayBuffer): Buffer {
  if (Buffer.isBuffer(buf)) return buf
  if (buf instanceof Uint8Array) {
    return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
  }
  return Buffer.from(buf)
}

/**
 * Converts a raw `BLOB` / `BYTEA` column value returned by either SQLite or PostgreSQL into an owned `Uint8Array`.
 */
export function toUint8Array(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) {
    return Uint8Array.from(raw)
  }
  if (ArrayBuffer.isView(raw)) {
    return Uint8Array.from(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength))
  }
  if (raw instanceof ArrayBuffer || Object.prototype.toString.call(raw) === '[object ArrayBuffer]') {
    return new Uint8Array((raw as ArrayBuffer).slice(0))
  }
  if (typeof raw === 'string' && raw.startsWith('\\x')) {
    return Uint8Array.from(Buffer.from(raw.slice(2), 'hex'))
  }
  return new Uint8Array(0)
}

/**
 * Lightweight stateful parameter collector for building complex cross-dialect queries
 * with zero manual `$1..$N` index arithmetic.
 */
export class SqlParamBuilder {
  readonly params: unknown[] = []

  constructor(readonly dialect: SqlDialect) {}

  get nextIndex(): number {
    return this.params.length + 1
  }

  /** Appends a single parameter and returns its dialect placeholder (`?` or `$N`). */
  add(value: unknown): string {
    this.params.push(value)
    return placeholder(this.dialect, this.params.length)
  }

  /** Appends multiple parameters and returns a comma-separated placeholder list. */
  addMany(values: readonly unknown[]): string {
    const startIdx = this.params.length + 1
    for (const v of values) this.params.push(v)
    return placeholders(this.dialect, values.length, startIdx)
  }

  /** Appends a portable `IN (...)` / `= ANY($N::type[])` clause and binds its parameter(s). */
  inList(
    values: readonly unknown[],
    pgArrayType: 'text' | 'bigint' | 'int' | 'double precision' = 'text',
  ): string {
    const res = inListSql(this.dialect, values, this.params.length + 1, pgArrayType)
    for (const p of res.params) this.params.push(p)
    return res.sql
  }

  /** Appends a portable `NOT IN (...)` / `<> ALL($N::type[])` clause and binds its parameter(s). */
  notInList(
    values: readonly unknown[],
    pgArrayType: 'text' | 'bigint' | 'int' | 'double precision' = 'text',
  ): string {
    const res = notInListSql(this.dialect, values, this.params.length + 1, pgArrayType)
    for (const p of res.params) this.params.push(p)
    return res.sql
  }
}

export function createSqlParams(dialect: SqlDialect): SqlParamBuilder {
  return new SqlParamBuilder(dialect)
}

/**
 * Convenience helpers that invoke `queryNative` / `queryOneNative` / `executeNative` when available,
 * falling back cleanly to `query` / `queryOne` / `execute`.
 */
export function queryNativeOrFallback<T = SqlRow>(
  conn: Pick<SqlTx, 'query'> & Partial<Pick<SqlTx, 'queryNative'>>,
  sql: string,
  params?: readonly unknown[],
): Promise<T[]> {
  return conn.queryNative ? conn.queryNative<T>(sql, params) : conn.query<T>(sql, params)
}

export function queryOneNativeOrFallback<T = SqlRow>(
  conn: Pick<SqlTx, 'queryOne'> & Partial<Pick<SqlTx, 'queryOneNative'>>,
  sql: string,
  params?: readonly unknown[],
): Promise<T | null> {
  return conn.queryOneNative ? conn.queryOneNative<T>(sql, params) : conn.queryOne<T>(sql, params)
}

export function executeNativeOrFallback(
  conn: Pick<SqlTx, 'execute'> & Partial<Pick<SqlTx, 'executeNative'>>,
  sql: string,
  params?: readonly unknown[],
): Promise<SqlRunResult> {
  return conn.executeNative ? conn.executeNative(sql, params) : conn.execute(sql, params)
}
