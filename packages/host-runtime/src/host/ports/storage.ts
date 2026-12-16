// ============================================================================
// Backend Infrastructure Ports (Single-node Local vs Multi-node Distributed)
// ============================================================================

export interface RealtimeMessage<T = unknown> {
  channel: string
  payload: T
  originNodeId?: string
  ts: number
}

export interface WsTicketRecord {
  accountId: string
  workspaceId: string
  sessionToken: string
  exp: number
}

export interface RateLimitCheckResult {
  allowed: boolean
  remaining: number
  retryAfterSec: number
}

export interface RealtimeBusPort {
  readonly driver: string
  readonly nodeId: string
  /** True for cross-node distributed drivers (e.g. Redis); false/omitted for single-node in-memory drivers. */
  readonly isDistributed?: boolean
  publish<T = unknown>(channel: string, payload: T): Promise<void> | void
  subscribe<T = unknown>(channel: string, handler: (message: RealtimeMessage<T>) => void): () => void
  issueWsTicket(input: {
    accountId: string
    workspaceId: string
    sessionToken: string
    ttlMs?: number
    now?: number
  }): Promise<{ ticket: string; exp: number; workspaceId: string }> | { ticket: string; exp: number; workspaceId: string }
  consumeWsTicket(ticket: string, now?: number): Promise<WsTicketRecord | null> | WsTicketRecord | null
  checkRateLimit(
    key: string,
    opts: { windowMs: number; maxAttempts: number; now?: number },
  ): Promise<RateLimitCheckResult> | RateLimitCheckResult
  setEphemeral(key: string, value: string, ttlMs: number): Promise<void> | void
  getEphemeral(key: string): Promise<string | null> | string | null
  deleteEphemeral(key: string): Promise<void> | void
  acquireLock(key: string, owner: string, ttlMs: number): Promise<boolean> | boolean
  releaseLock(key: string, owner: string): Promise<boolean> | boolean
}

export interface BlobObjectMeta {
  key: string
  size: number
  contentType?: string
  etag?: string
  updatedAt?: number
}

export interface BlobSignedTicket {
  uid: string
  ws: string
  exp: number
  sig: string
}

export interface BlobScopeOptions {
  /** Logical storage namespace (e.g. 'assets', 'channel-uploads', 'artifacts/<sessionId>', 'skills', 'plugins'). */
  namespace?: string
  /** Local filesystem root override used only by single-node local drivers; ignored by distributed cloud drivers. */
  rootDir?: string
}

export interface BlobStorePort {
  readonly driver: string
  /** True for cross-node distributed object storage drivers (e.g. S3); false/omitted for single-node local drivers. */
  readonly isDistributed?: boolean
  put(
    key: string,
    data: Buffer | Uint8Array | string,
    opts?: BlobScopeOptions & { contentType?: string },
  ): Promise<BlobObjectMeta>
  get(key: string, opts?: BlobScopeOptions): Promise<Buffer | null>
  head(key: string, opts?: BlobScopeOptions): Promise<BlobObjectMeta | null>
  delete(key: string, opts?: BlobScopeOptions): Promise<boolean>
  list(prefix?: string, opts?: BlobScopeOptions): Promise<string[]>
  putCas(
    data: Buffer | Uint8Array,
    opts?: BlobScopeOptions & { ext?: string; hint?: string },
  ): Promise<{ hash: string; name: string; size: number }>
  getCas(name: string, opts?: BlobScopeOptions): Promise<Buffer | null>
  signAssetTicket(input: { accountId: string; workspaceId: string; ttlMs?: number; now?: number }): BlobSignedTicket
  verifyAssetTicket(query: URLSearchParams, now?: number): { accountId: string; workspaceId: string } | null
  resolveDownloadUrl(name: string, ticket?: BlobSignedTicket): string
}

export interface AgentDispatchPort {
  readonly driver: string
  readonly isDistributed?: boolean
  dispatchSessionTurn(input: {
    sessionId: string
    prompt: string
    workspaceId?: string
    accountId?: string
    locale?: string
    traceId?: string
    clientRoute?: string
  }): Promise<{ text: string; sessionId: string; steps?: number }>
  cancelSessionTurn?(sessionId: string): Promise<boolean> | boolean
}

export type SqlDialect = 'sqlite' | 'postgres'
export type SqlRow = Record<string, unknown>

export interface SqlRunResult {
  changes: number
  lastInsertRowid?: number | string
}

export interface SqlHealthResult {
  ok: boolean
  dialect: SqlDialect
  latencyMs: number
  error?: string
}

export interface SqlBatchQuery {
  sql: string
  params?: readonly unknown[]
  single?: boolean
}

export interface SqlBatchStatement {
  sql: string
  params?: readonly unknown[]
}

export interface SqlTx {
  readonly dialect: SqlDialect
  query<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T[]>
  queryOne<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T | null>
  execute(sql: string, params?: readonly unknown[]): Promise<SqlRunResult>
  execRaw(sql: string): Promise<void>
  queryNative?<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T[]>
  queryOneNative?<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T | null>
  executeNative?(sql: string, params?: readonly unknown[]): Promise<SqlRunResult>
}

export interface SqlDriverPort {
  readonly driver: string
  readonly dialect: SqlDialect
  readonly isDistributed: boolean
  query<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T[]>
  queryOne<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T | null>
  execute(sql: string, params?: readonly unknown[]): Promise<SqlRunResult>
  execRaw(sql: string): Promise<void>
  transaction<T>(fn: (tx: SqlTx) => Promise<T>): Promise<T>
  forWorkspace(workspaceId: string): SqlDriverPort
  forEvents(workspaceId?: string): SqlDriverPort
  hasWorkspace(workspaceId: string): Promise<boolean>
  dropWorkspace(workspaceId: string): Promise<void>
  queryBatch?(queries: readonly SqlBatchQuery[]): Promise<unknown[]>
  executeBatch?(statements: readonly SqlBatchStatement[]): Promise<SqlRunResult[]>
  queryNative?<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T[]>
  queryOneNative?<T = SqlRow>(sql: string, params?: readonly unknown[]): Promise<T | null>
  executeNative?(sql: string, params?: readonly unknown[]): Promise<SqlRunResult>
  /**
   * Optional desktop-only hook allowing local SQLite drivers to adopt legacy `.biu/assets`
   * trees into the CAS ledger before running asset GC. Cloud/distributed drivers omit this.
   */
  adoptLegacyAssets?(): Promise<void> | void
  healthCheck(): Promise<SqlHealthResult>
  close(): Promise<void>
}

declare module 'cordis' {
  interface Context {
    sqlDriver: SqlDriverPort
  }
}
