import {
  Client,
  DatabaseError,
  Pool,
  TypeOverrides,
  type ClientConfig,
  type CustomTypesConfig,
  type FieldDef,
  type PoolClient,
  type PoolConfig,
  type QueryConfig,
  type QueryResult,
} from 'pg'

export type PgSslMode = 'disable' | 'prefer' | 'require' | 'verify-ca' | 'verify-full'

export interface PgConnectionConfig {
  host: string
  port: number
  user: string
  password: string
  database: string
  sslmode: PgSslMode
  applicationName: string
  connectTimeoutMs: number
}

export interface PgFieldInfo {
  name: string
  tableOid: number
  columnAttr: number
  typeOid: number
  typeSize: number
  typeMod: number
  formatCode: number
}

export interface PgQueryResult<T = Record<string, unknown>> {
  rows: T[]
  fields: PgFieldInfo[]
  rowCount: number
  command: string
}

export interface PgErrorFields {
  severity?: string
  code?: string
  message: string
  detail?: string
  hint?: string
  position?: string
  table?: string
  constraint?: string
}

export class PgWireError extends Error {
  readonly code?: string
  readonly severity?: string
  readonly detail?: string
  readonly hint?: string
  readonly position?: string
  readonly table?: string
  readonly constraint?: string

  constructor(fields: PgErrorFields) {
    super(fields.message || 'PostgreSQL error')
    this.name = 'PgWireError'
    this.code = fields.code
    this.severity = fields.severity
    this.detail = fields.detail
    this.hint = fields.hint
    this.position = fields.position
    this.table = fields.table
    this.constraint = fields.constraint
  }
}

// Standard PostgreSQL built-in OIDs
export const PG_OID = {
  BOOL: 16,
  BYTEA: 17,
  INT8: 20,
  INT2: 21,
  INT4: 23,
  TEXT: 25,
  OID: 26,
  JSON: 114,
  FLOAT4: 700,
  FLOAT8: 701,
  VARCHAR: 1043,
  NUMERIC: 1700,
  UUID: 2950,
  JSONB: 3802,
} as const

function parseSslMode(raw: string | null, sslFlag: string | null): PgSslMode {
  const mode = (raw ?? '').trim().toLowerCase()
  if (mode === 'disable' || mode === 'prefer' || mode === 'require' || mode === 'verify-ca' || mode === 'verify-full') {
    return mode
  }
  const flag = (sslFlag ?? '').trim().toLowerCase()
  if (flag === 'true' || flag === '1') return 'require'
  if (flag === 'false' || flag === '0') return 'disable'
  return 'disable'
}

export function parsePostgresUrl(rawUrl: string): PgConnectionConfig {
  const trimmed = rawUrl.trim()
  if (!/^postgres(?:ql)?:\/\//i.test(trimmed)) {
    throw new Error(`Invalid PostgreSQL URL protocol: expected postgres:// or postgresql://`)
  }
  const parsed = new URL(trimmed)
  const rawHost = parsed.hostname || '127.0.0.1'
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 5432
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PostgreSQL port: ${parsed.port}`)
  }
  const user = parsed.username ? decodeURIComponent(parsed.username) : 'postgres'
  const password = parsed.password ? decodeURIComponent(parsed.password) : ''
  const rawPath = parsed.pathname.replace(/^\/+/, '')
  const database = rawPath ? decodeURIComponent(rawPath) : user || 'postgres'
  const sslmode = parseSslMode(parsed.searchParams.get('sslmode'), parsed.searchParams.get('ssl'))
  const applicationName = parsed.searchParams.get('application_name')?.trim() || 'biu'
  const timeoutSecRaw = parsed.searchParams.get('connect_timeout')
  const timeoutSec = timeoutSecRaw ? Number(timeoutSecRaw) : Number.NaN
  const connectTimeoutMs = Number.isFinite(timeoutSec) && timeoutSec > 0 ? Math.round(timeoutSec * 1000) : 10_000

  return {
    host,
    port,
    user,
    password,
    database,
    sslmode,
    applicationName,
    connectTimeoutMs,
  }
}

export function decodePgValue(raw: Buffer, typeOid: number, formatCode = 0): unknown {
  if (formatCode === 1) {
    // Binary format fallback
    return Buffer.from(raw)
  }
  const text = raw.toString('utf8')
  switch (typeOid) {
    case PG_OID.BOOL:
      return text === 't' || text === 'true' || text === '1'
    case PG_OID.INT2:
    case PG_OID.INT4:
    case PG_OID.OID:
      return Number.parseInt(text, 10)
    case PG_OID.INT8: {
      const asNum = Number(text)
      if (Number.isSafeInteger(asNum)) return asNum
      return text
    }
    case PG_OID.FLOAT4:
    case PG_OID.FLOAT8:
    case PG_OID.NUMERIC:
      return Number.parseFloat(text)
    case PG_OID.JSON:
    case PG_OID.JSONB:
      try {
        return JSON.parse(text)
      } catch {
        return text
      }
    case PG_OID.BYTEA:
      if (text.startsWith('\\x') || text.startsWith('\\X')) {
        return Buffer.from(text.slice(2), 'hex')
      }
      return Buffer.from(text, 'utf8')
    default:
      return text
  }
}

function createPgTypeOverrides(): CustomTypesConfig {
  const overrides = new TypeOverrides()
  overrides.setTypeParser(PG_OID.INT8, (val: string) => {
    const asNum = Number(val)
    return Number.isSafeInteger(asNum) ? asNum : val
  })
  overrides.setTypeParser(PG_OID.OID, (val: string) => Number.parseInt(val, 10))
  overrides.setTypeParser(PG_OID.NUMERIC, (val: string) => Number.parseFloat(val))
  const safeJsonParse = (val: string): unknown => {
    try {
      return JSON.parse(val)
    } catch {
      return val
    }
  }
  overrides.setTypeParser(PG_OID.JSON, safeJsonParse)
  overrides.setTypeParser(PG_OID.JSONB, safeJsonParse)
  return overrides
}

function resolvePgSslOption(sslmode: PgSslMode): ClientConfig['ssl'] {
  switch (sslmode) {
    case 'disable':
      return false
    case 'prefer':
    case 'require':
      return { rejectUnauthorized: false }
    case 'verify-ca':
    case 'verify-full':
      return { rejectUnauthorized: true }
  }
}

function isSslNotSupportedError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  return /server does not support SSL connections/i.test(err.message)
}

function isDatabaseErrorLike(err: unknown): err is DatabaseError {
  if (err instanceof DatabaseError) return true
  if (!(err instanceof Error)) return false
  const rec = err as unknown as Record<string, unknown>
  return typeof rec.code === 'string' && typeof rec.severity === 'string'
}

function normalizePgError(err: unknown): Error {
  if (err instanceof PgWireError) return err
  if (isDatabaseErrorLike(err)) {
    return new PgWireError({
      message: err.message,
      code: err.code,
      severity: err.severity,
      detail: err.detail,
      hint: err.hint,
      position: err.position,
      table: err.table,
      constraint: err.constraint,
    })
  }
  if (err instanceof Error) {
    if (/Connection terminated/i.test(err.message) && !/closed/i.test(err.message)) {
      return new Error(`PostgreSQL connection closed: ${err.message}`, { cause: err })
    }
    return err
  }
  return new Error(String(err))
}

function mapFieldDef(field: FieldDef): PgFieldInfo {
  return {
    name: field.name,
    tableOid: field.tableID,
    columnAttr: field.columnID,
    typeOid: field.dataTypeID,
    typeSize: field.dataTypeSize,
    typeMod: field.dataTypeModifier,
    formatCode: field.format === 'binary' ? 1 : 0,
  }
}

function toPgQueryResult<T>(raw: QueryResult | QueryResult[]): PgQueryResult<T> {
  const result = Array.isArray(raw) ? raw[raw.length - 1] : raw
  if (!result) {
    return { rows: [], fields: [], rowCount: 0, command: '' }
  }
  return {
    rows: (result.rows ?? []) as T[],
    fields: (result.fields ?? []).map(mapFieldDef),
    rowCount: result.rowCount ?? 0,
    command: result.command ?? '',
  }
}

function buildClientConfig(config: PgConnectionConfig, sslOverride?: ClientConfig['ssl']): ClientConfig {
  return {
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    application_name: config.applicationName,
    connectionTimeoutMillis: config.connectTimeoutMs,
    ssl: sslOverride !== undefined ? sslOverride : resolvePgSslOption(config.sslmode),
    types: createPgTypeOverrides(),
  }
}

interface ExtendedQueryConfig extends QueryConfig {
  queryMode?: 'simple' | 'extended'
}

/**
 * Single PostgreSQL connection backed by `pg.Client` / `pg.PoolClient`.
 */
export class PgWireConnection {
  private readonly client: Client | PoolClient
  private readonly onPoolRelease?: (destroy: boolean) => void
  private readonly onClientError: (err: Error) => void
  private readonly onClientEnd: () => void
  private busy = false
  private _closed = false
  private released = false

  readonly serverParameters = new Map<string, string>()

  private constructor(
    client: Client | PoolClient,
    serverParameters?: Map<string, string>,
    onPoolRelease?: (destroy: boolean) => void,
  ) {
    this.client = client
    this.onPoolRelease = onPoolRelease
    if (serverParameters) {
      for (const [k, v] of serverParameters) {
        this.serverParameters.set(k, v)
      }
    }

    this.onClientError = () => {
      this._closed = true
    }
    this.onClientEnd = () => {
      this._closed = true
    }
    this.client.on('error', this.onClientError)
    this.client.on('end', this.onClientEnd)
  }

  /** @internal Wraps a checked-out `pg.PoolClient` with a pool release hook. */
  static fromPoolClient(
    client: PoolClient,
    serverParameters: Map<string, string> | undefined,
    onPoolRelease: (destroy: boolean) => void,
  ): PgWireConnection {
    return new PgWireConnection(client, serverParameters, onPoolRelease)
  }

  get closed(): boolean {
    return this._closed
  }

  get txStatus(): 'I' | 'T' | 'E' {
    const status = this.client.getTransactionStatus()
    if (status === 'T' || status === 'E') return status
    return 'I'
  }

  private static async connectClient(
    config: PgConnectionConfig,
    sslOverride?: ClientConfig['ssl'],
  ): Promise<{ client: Client; serverParameters: Map<string, string> }> {
    const client = new Client(buildClientConfig(config, sslOverride))
    const serverParameters = new Map<string, string>()
    const connection = client.connection as unknown as {
      on?: (event: string, listener: (msg: { parameterName?: string; parameterValue?: string }) => void) => void
    }
    connection?.on?.('parameterStatus', (msg) => {
      if (typeof msg.parameterName === 'string' && typeof msg.parameterValue === 'string') {
        serverParameters.set(msg.parameterName, msg.parameterValue)
      }
    })
    try {
      await client.connect()
      return { client, serverParameters }
    } catch (err) {
      await client.end().catch(() => undefined)
      throw err
    }
  }

  static async connect(config: PgConnectionConfig): Promise<PgWireConnection> {
    try {
      const { client, serverParameters } = await PgWireConnection.connectClient(config)
      return new PgWireConnection(client, serverParameters)
    } catch (err) {
      if (config.sslmode === 'prefer' && isSslNotSupportedError(err)) {
        try {
          const { client, serverParameters } = await PgWireConnection.connectClient(config, false)
          return new PgWireConnection(client, serverParameters)
        } catch (fallbackErr) {
          throw normalizePgError(fallbackErr)
        }
      }
      if (config.sslmode !== 'disable' && config.sslmode !== 'prefer' && isSslNotSupportedError(err)) {
        throw new Error(`PostgreSQL server does not support SSL (sslmode=${config.sslmode})`, { cause: err })
      }
      throw normalizePgError(err)
    }
  }

  async simpleQuery<T = Record<string, unknown>>(sql: string): Promise<PgQueryResult<T>> {
    if (this._closed) throw new Error('PostgreSQL connection is closed')
    if (this.busy) throw new Error('PostgreSQL connection is busy with another query')
    this.busy = true
    try {
      const res = await this.client.query(sql)
      return toPgQueryResult<T>(res as QueryResult | QueryResult[])
    } catch (err) {
      throw normalizePgError(err)
    } finally {
      this.busy = false
    }
  }

  async extendedQuery<T = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PgQueryResult<T>> {
    if (this._closed) throw new Error('PostgreSQL connection is closed')
    if (this.busy) throw new Error('PostgreSQL connection is busy with another query')
    this.busy = true
    try {
      const queryConfig: ExtendedQueryConfig = {
        text: sql,
        values: [...params],
        queryMode: 'extended',
      }
      const res = await this.client.query(queryConfig)
      return toPgQueryResult<T>(res as QueryResult | QueryResult[])
    } catch (err) {
      throw normalizePgError(err)
    } finally {
      this.busy = false
    }
  }

  /** @internal Releases a pooled client back to its owning `PgWirePool`. */
  releaseToPool(destroy = false): void {
    if (!this.onPoolRelease) {
      if (destroy) this.close()
      return
    }
    if (this.released) return
    this.released = true
    const shouldDestroy = destroy || this._closed || this.txStatus !== 'I'
    this._closed = true
    this.detachListeners()
    this.onPoolRelease(shouldDestroy)
  }

  private detachListeners(): void {
    this.client.removeListener('error', this.onClientError)
    this.client.removeListener('end', this.onClientEnd)
  }

  close(): void {
    if (this.onPoolRelease) {
      this.releaseToPool(true)
      return
    }
    if (this._closed) return
    this._closed = true
    this.detachListeners()
    // Keep a no-op error listener during teardown so late socket errors cannot crash the process.
    this.client.on('error', () => undefined)
    void (this.client as Client).end().catch(() => undefined)
  }
}

export interface PgWirePoolOptions {
  connectionString: string
  maxConnections?: number
  idleTimeoutMs?: number
  acquireTimeoutMs?: number
  connectTimeoutMs?: number
}

export interface PgWirePoolStats {
  total: number
  active: number
  idle: number
  waiting: number
  max: number
}

/**
 * Bounded connection pool backed by `pg.Pool` (`node-postgres`) with idle eviction,
 * bounded wait queue with timeout, `sslmode=prefer` fallback, and graceful drain on `close()`.
 */
export class PgWirePool {
  readonly config: PgConnectionConfig
  readonly maxConnections: number
  private readonly idleTimeoutMs: number
  private readonly acquireTimeoutMs: number
  private readonly typeOverrides: CustomTypesConfig
  private readonly clientParams = new WeakMap<PoolClient, Map<string, string>>()

  private pool: Pool
  private sslFallbackDone = false
  private closed = false

  constructor(opts: PgWirePoolOptions) {
    this.config = parsePostgresUrl(opts.connectionString)
    if (opts.connectTimeoutMs !== undefined && opts.connectTimeoutMs > 0) {
      this.config.connectTimeoutMs = opts.connectTimeoutMs
    }
    const maxRaw = opts.maxConnections ?? 16
    this.maxConnections = Math.max(1, Math.floor(Number.isFinite(maxRaw) ? maxRaw : 16))
    this.idleTimeoutMs = Math.max(0, opts.idleTimeoutMs ?? 30_000)
    this.acquireTimeoutMs = Math.max(100, opts.acquireTimeoutMs ?? 15_000)
    this.typeOverrides = createPgTypeOverrides()
    this.pool = this.createPool(resolvePgSslOption(this.config.sslmode))
  }

  private createPool(ssl: PoolConfig['ssl']): Pool {
    const pool = new Pool({
      host: this.config.host,
      port: this.config.port,
      user: this.config.user,
      password: this.config.password,
      database: this.config.database,
      application_name: this.config.applicationName,
      max: this.maxConnections,
      idleTimeoutMillis: this.idleTimeoutMs,
      connectionTimeoutMillis: Math.min(this.config.connectTimeoutMs, this.acquireTimeoutMs),
      allowExitOnIdle: true,
      ssl,
      types: this.typeOverrides,
    })
    pool.on('error', () => {
      // pg-pool automatically evicts broken idle clients; attach a listener so Node never crashes.
    })
    pool.on('connect', (client: PoolClient) => {
      const params = new Map<string, string>()
      this.clientParams.set(client, params)
      const connection = client.connection as unknown as {
        on?: (event: string, listener: (msg: { parameterName?: string; parameterValue?: string }) => void) => void
      }
      connection?.on?.('parameterStatus', (msg) => {
        if (typeof msg.parameterName === 'string' && typeof msg.parameterValue === 'string') {
          params.set(msg.parameterName, msg.parameterValue)
        }
      })
    })
    return pool
  }

  stats(): PgWirePoolStats {
    const total = this.pool.totalCount
    const idle = this.pool.idleCount
    return {
      total,
      active: Math.max(0, total - idle),
      idle,
      waiting: this.pool.waitingCount,
      max: this.maxConnections,
    }
  }

  async acquire(): Promise<PgWireConnection> {
    if (this.closed) {
      throw new Error('PostgreSQL pool is closed')
    }

    let client: PoolClient
    try {
      client = await this.pool.connect()
    } catch (err) {
      if (!this.closed && this.config.sslmode === 'prefer' && isSslNotSupportedError(err)) {
        if (!this.sslFallbackDone) {
          this.sslFallbackDone = true
          const oldPool = this.pool
          this.pool = this.createPool(false)
          void oldPool.end().catch(() => undefined)
        }
        try {
          client = await this.pool.connect()
        } catch (fallbackErr) {
          throw normalizePgError(fallbackErr)
        }
      } else if (this.config.sslmode !== 'disable' && this.config.sslmode !== 'prefer' && isSslNotSupportedError(err)) {
        throw new Error(`PostgreSQL server does not support SSL (sslmode=${this.config.sslmode})`, { cause: err })
      } else {
        throw normalizePgError(err)
      }
    }

    if (this.closed) {
      client.release(true)
      throw new Error('PostgreSQL pool is closed')
    }

    return PgWireConnection.fromPoolClient(client, this.clientParams.get(client), (destroy) => {
      client.release(destroy || this.closed)
    })
  }

  release(conn: PgWireConnection, destroy = false): void {
    conn.releaseToPool(destroy || this.closed)
  }

  async withConnection<T>(fn: (conn: PgWireConnection) => Promise<T>): Promise<T> {
    const conn = await this.acquire()
    let destroy = false
    try {
      return await fn(conn)
    } catch (error) {
      if (conn.closed || conn.txStatus !== 'I') destroy = true
      throw error
    } finally {
      this.release(conn, destroy)
    }
  }

  async query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PgQueryResult<T>> {
    return this.withConnection((conn) => conn.extendedQuery<T>(sql, params ?? []))
  }

  async simpleQuery<T = Record<string, unknown>>(sql: string): Promise<PgQueryResult<T>> {
    return this.withConnection((conn) => conn.simpleQuery<T>(sql))
  }

  async close(drainTimeoutMs = 5_000): Promise<void> {
    if (this.closed) return
    this.closed = true

    const endPromise = this.pool.end().catch(() => undefined)
    if (drainTimeoutMs <= 0) {
      await endPromise
      return
    }

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        resolve()
      }, drainTimeoutMs)
      timer.unref?.()
      void endPromise.finally(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
}
