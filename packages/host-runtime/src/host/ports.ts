import type { Context } from 'cordis'
import type { McpTenant } from './data-paths.ts'

export type ActivationResourceKind = 'plugin' | 'mcp' | 'skill'
export type ActivationScopeKind = 'account' | 'agent'
export type ActivationTargetMode = 'all' | 'selected' | 'manual'

export interface ActivationRule {
  enabled: boolean
  targetMode: ActivationTargetMode
  agentIds: string[]
  updatedBy?: string
  updatedAt?: number
}

export interface ResourceActivationRow {
  workspaceId: string
  resourceKind: ActivationResourceKind
  resourceId: string
  scopeKind: ActivationScopeKind
  accountId: string
  agentId: string
  enabled: boolean
  targetMode: ActivationTargetMode
  agentIds: string[]
  updatedBy: string
  updatedAt: number
}

export interface ResourceActivationBundle {
  personalRule: ActivationRule | null
  agentRules: Map<string, boolean>
}

export interface EffectiveViewerActivation {
  enabled: boolean
  targetMode: ActivationTargetMode
  agentIds: string[]
  source: 'personal' | 'legacy' | 'agent-only' | 'off'
  summary: string
  personalRule: ActivationRule | null
  agentOnIds: string[]
  agentOffIds: string[]
}

export interface EffectiveAgentActivation {
  active: boolean
  autoInject: boolean
  reason: 'agent-on' | 'agent-off' | 'all' | 'selected' | 'manual' | 'off'
  sourceLabel: string
}

export interface ResourceActivationStorePort {
  setRule?(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    resourceId: string
    scopeKind: ActivationScopeKind
    accountId?: string
    agentId?: string
    enabled: boolean
    targetMode?: ActivationTargetMode
    agentIds?: string[]
    updatedBy?: string
    now?: number
  }): ResourceActivationRow
  setRuleAsync?(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    resourceId: string
    scopeKind: ActivationScopeKind
    accountId?: string
    agentId?: string
    enabled: boolean
    targetMode?: ActivationTargetMode
    agentIds?: string[]
    updatedBy?: string
    now?: number
  }): Promise<ResourceActivationRow>
  clearRule?(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    resourceId: string
    scopeKind: ActivationScopeKind
    accountId?: string
    agentId?: string
  }): void
  clearRuleAsync?(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    resourceId: string
    scopeKind: ActivationScopeKind
    accountId?: string
    agentId?: string
  }): Promise<void>
  deleteResource?(resourceKind: ActivationResourceKind, resourceId: string, workspaceId?: string): void
  deleteResourceAsync?(resourceKind: ActivationResourceKind, resourceId: string, workspaceId?: string): Promise<void>
  deleteResourceForWorkspace?(workspaceId: string, resourceKind: ActivationResourceKind, resourceId: string): void
  deleteResourceForWorkspaceAsync?(
    workspaceId: string,
    resourceKind: ActivationResourceKind,
    resourceId: string,
  ): Promise<void>
  bundleFor?(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    resourceId: string
    accountId?: string
    agentOwnerAccountId?: string
  }): ResourceActivationBundle
  bundleForAsync?(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    resourceId: string
    accountId?: string
    agentOwnerAccountId?: string
  }): Promise<ResourceActivationBundle>
  bundlesForKind?(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    accountId?: string
    agentOwnerAccountId?: string
  }): Map<string, ResourceActivationBundle>
  bundlesForKindAsync?(input: {
    workspaceId: string
    resourceKind: ActivationResourceKind
    accountId?: string
    agentOwnerAccountId?: string
  }): Promise<Map<string, ResourceActivationBundle>>
  hasAnyEnabledRule?(workspaceId: string, resourceKind: ActivationResourceKind, resourceId: string): boolean
  hasAnyEnabledRuleAsync?(
    workspaceId: string,
    resourceKind: ActivationResourceKind,
    resourceId: string,
  ): Promise<boolean>
  hasAnyEnabledRuleAcrossWorkspaces?(
    resourceKind: ActivationResourceKind,
    resourceId: string,
    exclude?: { workspaceId?: string; accountId?: string },
  ): boolean
  hasAnyEnabledRuleAcrossWorkspacesAsync?(
    resourceKind: ActivationResourceKind,
    resourceId: string,
    exclude?: { workspaceId?: string; accountId?: string },
  ): Promise<boolean>
}

export type MaybePromise<T> = T | Promise<T>

export type AsyncifyPort<T> = {
  [K in keyof T]: NonNullable<T[K]> extends (...args: infer A) => infer R
    ? undefined extends T[K]
      ? ((...args: A) => MaybePromise<R>) | undefined
      : (...args: A) => MaybePromise<R>
    : T[K]
}

export interface RemoteCloudTargetPort {
  origin: string
  token: string
  workspaceId: string
}

export interface AccountStorePort {
  accountByToken?(token: string): { id: string } | null
  accountByTokenAsync?(token: string): Promise<{ id: string } | null>
  isMember?(accountId: string, workspaceId: string): boolean
  isMemberAsync?(accountId: string, workspaceId: string): Promise<boolean>
  isSuperAdmin?(accountId: string): boolean
  isSuperAdminAsync?(accountId: string): Promise<boolean>
  canAccessPlugin?(accountId: string, workspaceId: string, pluginId: string): boolean
  canAccessPluginAsync?(accountId: string, workspaceId: string, pluginId: string): Promise<boolean>
  hasUserPluginInstall?(accountId: string, workspaceId: string, pluginId: string): boolean
  hasUserPluginInstallAsync?(accountId: string, workspaceId: string, pluginId: string): Promise<boolean>
  pinnedPluginVersion?(accountId: string, workspaceId: string, pluginId: string): string | null
  pinnedPluginVersionAsync?(accountId: string, workspaceId: string, pluginId: string): Promise<string | null>
  isPluginTakenDown?(pluginId: string): boolean
  isPluginTakenDownAsync?(pluginId: string): Promise<boolean>
  isPublicPlugin?(pluginId: string): boolean
  isPublicPluginAsync?(pluginId: string): Promise<boolean>
  isPublicPluginRelease?(pluginId: string, versionHash: string): boolean
  isPublicPluginReleaseAsync?(pluginId: string, versionHash: string): Promise<boolean>
  listPublicPluginReleases?(
    pluginId?: string,
    opts?: { includeTakenDown?: boolean },
  ): Array<{
    pluginId: string
    versionHash: string
    versionLabel: string
    authorAccountId: string
    authorName: string
    manifest: Record<string, unknown>
    approvedBy: string
    approvedAt: number
  }>
  listPublicPluginReleasesAsync?(
    pluginId?: string,
    opts?: { includeTakenDown?: boolean },
  ): Promise<
    Array<{
      pluginId: string
      versionHash: string
      versionLabel: string
      authorAccountId: string
      authorName: string
      manifest: Record<string, unknown>
      approvedBy: string
      approvedAt: number
    }>
  >
  canReadRecord?(collection: string, recordId: string): boolean
  canReadRecordAsync?(collection: string, recordId: string): Promise<boolean>
  activeWorkspaceId?(): string | null
  activeWorkspaceIdAsync?(): Promise<string | null>
  accountActiveWorkspace?(accountId: string): string | null
  accountActiveWorkspaceAsync?(accountId: string): Promise<string | null>
  activeLocalActor?(requestedWorkspaceId?: string): { accountId: string; workspaceId: string } | null
  activeLocalActorAsync?(requestedWorkspaceId?: string): Promise<{ accountId: string; workspaceId: string } | null>
  tenantForRecord?(collection: string, recordId: string): { workspaceId: string; accountId: string } | null
  tenantForRecordAsync?(collection: string, recordId: string): Promise<{ workspaceId: string; accountId: string } | null>
  resolveMcpCredential?(token: string): McpTenant | null
  resolveMcpCredentialAsync?(token: string): Promise<McpTenant | null>
  auditMcp?(tenant: McpTenant, toolName: string, success: boolean): void
  auditMcpAsync?(tenant: McpTenant, toolName: string, success: boolean): Promise<void>
  workspacePrefs?(actorId: string, workspaceId?: string): {
    starredViews: unknown[]
    starredRecords: unknown[]
    pinnedAgents: string[]
    viewOrder?: Record<string, string[]>
    theme?: string
    accent?: string
    pagePrefs?: Record<string, unknown>
  }
  workspacePrefsAsync?(actorId: string, workspaceId?: string): Promise<{
    starredViews: unknown[]
    starredRecords: unknown[]
    pinnedAgents: string[]
    viewOrder?: Record<string, string[]>
    theme?: string
    accent?: string
    pagePrefs?: Record<string, unknown>
  }>
  collectionRecordOwners?(workspaceId: string, collection: string): Map<string, string>
  collectionRecordOwnersAsync?(workspaceId: string, collection: string): Promise<Map<string, string>>
  isRecordTakenByOtherWorkspace?(workspaceId: string, collection: string, recordId: string): boolean
  isRecordTakenByOtherWorkspaceAsync?(workspaceId: string, collection: string, recordId: string): Promise<boolean>
  memberRole?(accountId: string, workspaceId: string): string | null
  memberRoleAsync?(accountId: string, workspaceId: string): Promise<string | null>
  canManageWorkspaceActivation?(accountId: string, workspaceId: string): boolean
  canManageWorkspaceActivationAsync?(accountId: string, workspaceId: string): Promise<boolean>
  activations?: ResourceActivationStorePort
}

export type AccountActorPort =
  | { type: 'account'; accountId: string; workspaceId: string }
  | { type: 'agent' | 'mcp'; accountId: string; delegatedBy: string; workspaceId: string }

export interface AccountAuthorizationPort {
  currentActor?(): AccountActorPort | null
  authorize?(
    actor: AccountActorPort,
    action: 'resource:read' | 'resource:list' | 'resource:update' | 'resource:delete' | 'resource:create',
    target: { type: 'record'; workspaceId: string; collection: string; recordId: string },
  ): { allowed: boolean; reason?: string }
  authorizeAsync?(
    actor: AccountActorPort,
    action: 'resource:read' | 'resource:list' | 'resource:update' | 'resource:delete' | 'resource:create',
    target: { type: 'record'; workspaceId: string; collection: string; recordId: string },
  ): Promise<{ allowed: boolean; reason?: string }>
}

/**
 * Async-ready account store contract for future distributed/async DB drivers (e.g. Postgres).
 * Keeps sync `AccountStorePort` intact for zero breakage at existing synchronous call sites.
 */
export type AsyncAccountStorePort = AsyncifyPort<AccountStorePort>

/**
 * Wraps a synchronous (or already async) `AccountStorePort` into an `AsyncAccountStorePort`
 * whose method calls return Promises while preserving `this` binding and non-function properties.
 */
export function toAsyncAccountStore(store: AccountStorePort | AsyncAccountStorePort): AsyncAccountStorePort {
  return new Proxy(store as AsyncAccountStorePort, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target)
      if (typeof value === 'function') {
        return (...args: unknown[]) => Promise.resolve(value.apply(target, args))
      }
      return value
    },
  })
}

export interface CloudConnectionPort {
  localAccountId: string
  origin: string
  remoteAccountId: string
  remoteName: string
  remoteEmail: string
  token: string
  connectedAt: number
}

/**
 * Explicit desktop-only cloud-bridge port (`'cloudBridge'`), registered ONLY by
 * `@biu/host-account/desktop-cloud-link` under `profiles: ["desktop"]`.
 * Absent in `cloud-api` and `cloud-worker` profiles.
 */
export interface CloudBridgePort {
  configuredCloudOrigin(): string
  setConfiguredCloudOrigin(raw: string): string
  workspaceLocation(workspaceId: string): 'device' | 'cloud'
  cloudConnection(localAccountId: string): CloudConnectionPort | null
  linkedCloud(localAccountId?: string): { origin: string; token: string } | null
  resolveCloudTarget(workspaceId?: string, localAccountId?: string): RemoteCloudTargetPort | null
  markCloudWorkspace(workspaceId: string): void
  listCloudConnections?(localAccountId: string): Array<CloudConnectionPort & { active: boolean }>
  relayAccount?(
    route: unknown,
    localAccountId: string,
    path: string,
    opts?: { body?: unknown; workspaceId?: string },
  ): Promise<{ status: number; payload: Record<string, unknown> } | null>
  proxyWorkspaceJson?(
    localAccountId: string,
    path: string,
    opts?: { method?: string; body?: unknown },
  ): Promise<{ status: number; ok: boolean; payload: Record<string, unknown> }>
  purgeWorkspaceCache?(workspaceId: string): void
}

export interface AccountServicePort {
  store?: AccountStorePort
  authorization?: AccountAuthorizationPort
  /** @deprecated Prefer `getCloudBridgePort(ctx)` */
  workspaceLocation?(workspaceId: string): 'device' | 'cloud'
  /** @deprecated Prefer `getCloudBridgePort(ctx)` */
  cloudConnection?(localAccountId: string): { origin: string; token: string } | null
  /** @deprecated Prefer `getCloudBridgePort(ctx)` */
  linkedCloud?(localAccountId?: string): { origin: string; token: string } | null
  /** @deprecated Prefer `getCloudBridgePort(ctx)` */
  resolveCloudTarget?(workspaceId?: string, localAccountId?: string): RemoteCloudTargetPort | null
}

export interface ChatEffectivePort {
  effective: {
    agentMode?: string
    extraTools?: string[]
  }
}

export interface ChatServicePort {
  resolveLlm?<T = unknown>(sessionId?: string | null): T
  resolveEffective?(sessionId?: string | null): ChatEffectivePort
  contextWindowFor?(sessionId: string): string
}

export interface NoticesServicePort {
  markSourceRead?(key: string): unknown
  push?(input: {
    title: string
    body?: string
    kind: 'approval' | 'task' | 'session' | 'channel' | 'system' | 'access_request' | string
    href?: string
    sourceKey?: string
    accountId?: string
    workspaceId?: string
    content?: unknown
  }): unknown
  updateBySource?(
    sourceKey: string,
    workspaceId: string,
    updater: (prev: { title: string; body: string; content?: unknown; read: boolean }) => {
      title?: string
      body?: string
      content?: unknown
      read?: boolean
    },
  ): number
}

export interface PluginStorePort {
  list?(): Promise<Array<{ id: string; name: string; enabled: boolean; builtin?: boolean }>>
  syncActivationMount?(id: string): Promise<void>
  openPlugin?(id: string): Promise<unknown>
  close?(id: string): Promise<void>
  isBuiltin?(id: string): boolean
  isTakenDown?(pluginId: string): boolean
}

export interface McpPort {
  listServers?(): Array<{
    id: string
    status: string
    enabled: boolean
    builtin: boolean
    toolCount: number
    totalToolCount: number
    error?: string
  }>
  listServersAsync?(): Promise<
    Array<{
      id: string
      status: string
      enabled: boolean
      builtin: boolean
      toolCount: number
      totalToolCount: number
      error?: string
    }>
  >
  configOf?(id: string): { enabled: boolean }
  syncActivationConnection?(id: string): Promise<void>
}

export interface SkillsPort {
  list?(): Array<{ id: string; name: string; description: string; source: string; enabled: boolean }>
  listAsync?(): Promise<Array<{ id: string; name: string; description: string; source: string; enabled: boolean }>>
}

export interface HttpBroadcastPort {
  broadcast?(type: string, payload: unknown, workspaceId?: string, accountId?: string): void
  broadcastAccount?(accountId: string, type: string, payload: unknown): void
}

export interface SessionsPort {
  peek?(id: string): {
    events?: Array<{ type?: string; turn?: number; [key: string]: unknown }>
    project?: { path?: string; [key: string]: unknown }
    [key: string]: unknown
  } | undefined
  get?(id: string): Promise<{
    events?: Array<{ type?: string; turn?: number; [key: string]: unknown }>
    project?: { path?: string; [key: string]: unknown }
    [key: string]: unknown
  } | undefined>
  append?(id: string, body: unknown): Promise<unknown>
}

export interface DatabasePort {
  touchActor?(collection: string, recordId: string): Promise<void>
  notifyShareChange?(): void
  bump?(path?: string): void
  collectionsList?(): Array<{ id: string; path: string; label?: string; view?: unknown }>
  purgeWorkspaceCaches?(path?: string): void
  list?(
    path: string,
    filter?: Record<string, unknown>,
    page?: { columns?: string[]; limit?: number; offset?: number },
  ): Promise<{ items?: Array<Record<string, unknown>> }>
  read?(path: string): Promise<{ value?: Record<string, unknown> }>
  action?(
    path: string,
    actionId: string,
    args?: Record<string, unknown>,
  ): Promise<{ result?: Record<string, unknown> }>
  collection?(path: string):
    | {
        label?: string
        schema?: { labelField?: string }
        get?: (id: string) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null
      }
    | undefined
  viewCatalog?: { viewsFor(path: string): Array<{ id?: unknown; name?: unknown }> }
}

export interface FsPort {
  workspace: { resolve: (p: string) => string }
  effectiveRoot?(): string
  resolveIn: (r: string, p: string) => string
  readIn: (r: string, p: string) => Promise<string>
  writeIn: (r: string, p: string, c: string) => Promise<unknown>
  listIn: (r: string, p: string) => Promise<string[]>
}

export interface LlmPort {
  forConfig?<TConfig = unknown, TClient = unknown>(config: TConfig): TClient
}

export interface ToolsInvokePort {
  invoke?(toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
}

export interface AgentsPort {
  create?(sessionId?: string): Promise<{
    sessionId: string
    send: (text: string, opts?: unknown) => Promise<{ text: string; steps?: unknown[] }>
    cancel?: () => void
    dispose?: () => void
  }>
  get?(id: string): {
    sessionId?: string
    send?: (text: string, opts?: unknown) => Promise<{ text: string; steps?: unknown[] }>
    cancel?: () => void
    dispose?: () => void
  } | undefined
}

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

// ============================================================================
// Runtime Observability Port
// ============================================================================

export interface SqlMetricEvent {
  sql: string
  op: 'get' | 'all' | 'run' | 'exec' | 'tx' | 'iterate'
  durationMs: number
  rows?: number
  errorCode?: string | number
  isBeginTx?: boolean
  isEndTx?: boolean
}

export interface OutboundFetchInput {
  method: string
  url: string
  status: number
  durationMs: number
  error?: string
}

export interface OutboundTraceCall {
  method: string
  target: string
  status: number
  durationMs: number
  error?: string
}

export interface OutboundTargetSummary {
  method: string
  target: string
  count: number
  errors: number
  p95Ms: number
  maxMs: number
}

export interface OutboundDiagnosticsSnapshot {
  totalRequests: number
  errors: number
  timeouts: number
  p50Ms: number
  p95Ms: number
  topTargets: OutboundTargetSummary[]
}

export type TraceSpanKind =
  | 'auth'
  | 'sql'
  | 'outbound'
  | 'llm'
  | 'mcp'
  | 'subprocess'
  | 'compress'
  | 'ws'
  | 'storage'
  | 'handler'

export type TraceKind = 'http' | 'agent' | 'ws' | 'task'

export interface TraceSpanRecord {
  spanId: string
  parentSpanId?: string
  kind: TraceSpanKind
  name: string
  startOffsetMs: number
  durationMs: number
  status: 'ok' | 'error'
  meta?: Record<string, string | number | boolean>
}

export interface ClientRouteFetchItem {
  traceId?: string
  method: string
  path: string
  status?: number
  startOffsetMs: number
  durationMs: number
  error?: boolean
}

export interface ClientRouteTraceSample {
  navId: string
  route: string
  rawPath?: string
  trigger: 'initial' | 'push' | 'replace' | 'popstate' | 'action'
  startedAt: number
  durationMs: number
  fetchCount: number
  errorCount: number
  fetches?: ClientRouteFetchItem[]
}

export interface RequestTraceContext {
  traceId: string
  startedAt: number
  method: string
  pattern: string
  workspaceId: string
  parentTraceId?: string
  clientRoute?: string
  kind?: TraceKind
  authMs: number
  sqlMs: number
  sqlCount: number
  compressMs: number
  topSql: Array<{ fingerprint: string; durationMs: number }>
  outboundMs?: number
  outboundCount?: number
  topOutbound?: OutboundTraceCall[]
  spans?: TraceSpanRecord[]
  spanCount?: number
}

export interface CacheStatSnapshot {
  name: string
  size: number
  maxSize: number
  utilization: number
  hits?: number
  misses?: number
  hitRate?: number
}

export type RumMetricName = 'LCP' | 'INP' | 'CLS' | 'TTFB' | 'FCP'
export type RumRating = 'good' | 'needs-improvement' | 'poor'

export interface RumMetricSummary {
  count: number
  p50: number
  p75: number
  p95: number
  max: number
  goodRate: number
}

export interface RumRouteSummary {
  route: string
  count: number
  lcpP75Ms?: number
  inpP75Ms?: number
  clsP75?: number
  ttfbP75Ms?: number
}

export interface RumLongTasksSummary {
  count: number
  maxMs: number
  totalBlockingMs: number
}

export interface RumLongTaskSample {
  route: string
  durationMs: number
  blockingMs: number
  script?: string
  name?: string
  ts: number
}

export interface RumSlowFetchSample {
  path: string
  durationMs: number
  status?: number
  route: string
  ts: number
  traceId?: string
  navId?: string
}

export interface RumMarkSummary {
  count: number
  p50Ms: number
  p95Ms: number
  maxMs: number
}

export interface RumDiagnosticsSnapshot {
  totalSamples: number
  metrics: Partial<Record<RumMetricName, RumMetricSummary>>
  byRoute: RumRouteSummary[]
  longTasks?: RumLongTasksSummary
  marks?: Record<string, RumMarkSummary>
  topLongTasks?: RumLongTaskSample[]
  slowFetches?: RumSlowFetchSample[]
  routeTraces?: ClientRouteTraceSample[]
}

export interface DiagnosticsInsight {
  id: string
  severity: 'warn' | 'critical' | 'info'
  title: string
  detail: string
}

export interface HotSqlEntry {
  fingerprint: string
  count: number
  totalMs: number
  avgMs: number
  maxMs: number
  lastRoute: string
  lastSeenAt: number
}

export interface SqlExplainStep {
  id: number
  parent: number
  detail: string
  isFullScan: boolean
  usesIndex: boolean
  usesTempBTree: boolean
}

export interface SqlExplainResult {
  normalizedSql: string
  preparedSql: string
  steps: SqlExplainStep[]
  summary: {
    hasFullScan: boolean
    hasTempBTree: boolean
    indexCount: number
  }
}

export interface DiagnosticsServerLogItem {
  ts: number
  level: 'warn' | 'error'
  scope: string
  message: string
  traceId?: string
  workspaceId?: string
}

export interface DiagnosticsClientErrorItem {
  ts: number
  level: 'warn' | 'error'
  source: string
  message: string
  stack?: string
  route?: string
  traceId?: string
  navId?: string
}

export interface DiagnosticsSnapshot {
  ts: number
  window: '5m' | '15m' | '60m'
  health: 'healthy' | 'degraded' | 'critical'
  healthReasons: string[]
  runtime: {
    profile: string
    nodeVersion: string
    pid: number
    uptimeSec: number
    uvThreadpoolSize: number
    eventLoop: { p50Ms: number; p95Ms: number; p99Ms: number; maxMs: number; utilization?: number }
    libuvQueueMs: { latest: number; p95: number; max: number }
    memory: {
      rssBytes: number
      heapUsedBytes: number
      heapTotalBytes: number
      externalBytes: number
      arrayBuffersBytes: number
      heapLimitBytes?: number
      heapUsageRatio?: number
      heapGrowthMbPerMin?: number
      rssGrowthMbPerMin?: number
    }
    gc: { count: number; totalPauseMs: number; maxPauseMs: number; byKind: Record<string, { count: number; totalMs: number }> }
    cpu: { userMs: number; systemMs: number }
    dbFiles: {
      biuBytes: number
      biuWalBytes: number
      eventsBytes: number
      eventsWalBytes: number
      poolConnections: number
      poolRefs: number
      workspaceWalBytes?: number
      maxWorkspaceWalBytes?: number
    }
    activeResources?: { total: number; byType: Record<string, number> }
    processHealth?: {
      unhandledRejections: number
      uncaughtExceptions: number
      warnings: number
      maxListenersWarnings: number
      lastWarning?: string
      lastRejection?: string
    }
  }
  timeseries: Array<{
    ts: number
    elP95Ms: number
    elMaxMs: number
    elUtilization?: number
    libuvMs: number
    heapUsedMb: number
    rssMb: number
    httpRps: number
    httpP95Ms: number
    wsConnections: number
    sqlQps: number
    activeAgents: number
  }>
  http: {
    totalRequests: number
    inFlight: number
    oldestInFlightMs?: number
    stuckInFlightCount?: number
    sseConnections?: number
    error4xx: number
    error5xx: number
    p50Ms: number
    p95Ms: number
    p99Ms: number
    routes: Array<{
      method: string
      pattern: string
      count: number
      errors: number
      errors4xx?: number
      errors5xx?: number
      p50Ms: number
      p95Ms: number
      p99Ms: number
      maxMs: number
    }>
  }
  ws: {
    connections: number
    broadcastFrames: number
    droppedFrames: number
    kickedSlowClients: number
    maxBufferedBytes: number
    lastSweepMs: number
    customConnections?: number
    pendingChunkBuffers?: number
    seqRingFrames?: number
  }
  sqlite: {
    totalQueries: number
    slowQueryCount: number
    busyCount: number
    txCount: number
    txMaxMs: number
    txP95Ms: number
    activeSql: string | null
    topSlowSql: Array<{ fingerprint: string; count: number; totalMs: number; avgMs: number; p95Ms: number; maxMs: number; busyCount: number; lastRoute: string; lastSeenAt: number }>
    topHotSql?: HotSqlEntry[]
  }
  agentAndRuntime: {
    activeAgents: number
    activeSubagents: number
    queuedInbox: number
    sessionCacheEntries: number
    sessionCacheBytes: number
    llm: { requests: number; errors: number; timeouts: number; ttftP50Ms: number; ttftP95Ms: number; inFlight?: number }
    subprocess: { active: number; limit: number; queued: number; queueWaitP95Ms: number }
    jobs: { active: number; retained: number }
    webCurl: { active: number; queued: number; timeouts: number }
    mcp: { connections: number; calls: number; errors: number; inFlightConnects?: number; inFlightCalls?: number }
    lsp?: { activeProcesses: number; sessions: number; pendingRpc: number }
    approvals?: { pending: number }
  }
  slowTraces: Array<{
    traceId: string
    ts: number
    method: string
    pattern: string
    status: number
    workspaceId: string
    parentTraceId?: string
    clientRoute?: string
    kind?: TraceKind
    totalMs: number
    authMs: number
    sqlMs: number
    sqlCount: number
    compressMs: number
    nPlusOne: boolean
    topSql: Array<{ fingerprint: string; durationMs: number }>
    outboundMs?: number
    outboundCount?: number
    topOutbound?: OutboundTraceCall[]
    spans?: TraceSpanRecord[]
    spanCount?: number
  }>
  recentTraces?: Array<{
    traceId: string
    ts: number
    method: string
    pattern: string
    status: number
    workspaceId: string
    parentTraceId?: string
    clientRoute?: string
    kind?: TraceKind
    totalMs: number
    authMs: number
    sqlMs: number
    sqlCount: number
    compressMs: number
    nPlusOne: boolean
    topSql: Array<{ fingerprint: string; durationMs: number }>
    outboundMs?: number
    outboundCount?: number
    topOutbound?: OutboundTraceCall[]
    spans?: TraceSpanRecord[]
    spanCount?: number
  }>
  routeTraces?: ClientRouteTraceSample[]
  stallSnapshots: Array<{
    ts: number
    lagMs: number
    activeSql: string | null
    inFlightCount: number
    inFlightRoutes: string[]
    heapUsedMb: number
    activeAgents: number
    subprocessActive: number
    activeTasks?: string[]
    recentSqlCount?: number
    recentTopSql?: Array<{ fingerprint: string; count: number; totalMs: number }>
  }>
  hotWorkspaces: Array<{
    workspaceId: string
    httpRequests: number
    sqlCount: number
    sqlTotalMs: number
    wsBroadcasts: number
    activeAgents: number
  }>
  caches: CacheStatSnapshot[]
  profiler: {
    cpuProfiling: boolean
    heapSpaces: Array<{ name: string; usedBytes: number; sizeBytes: number; availableBytes: number }>
  }
  outbound?: OutboundDiagnosticsSnapshot
  rum?: RumDiagnosticsSnapshot
  diagnosticsInsights?: DiagnosticsInsight[]
  recentLogs?: DiagnosticsServerLogItem[]
  clientErrors?: DiagnosticsClientErrorItem[]
}

export interface ObservabilityPort {
  runWithTrace<T>(
    meta: {
      method: string
      pattern: string
      workspaceId?: string
      traceId?: string
      parentTraceId?: string
      clientRoute?: string
      kind?: TraceKind
    },
    fn: () => Promise<T> | T,
  ): Promise<T> | T
  currentTrace(): RequestTraceContext | undefined
  runWithObsContext?<T>(label: string, fn: () => T): T
  currentObsContext?(): string | null
  recordSpan?(span: Omit<TraceSpanRecord, 'spanId'> & { spanId?: string }): void
  recordAuthMs(ms: number): void
  recordCompressMs(ms: number): void
  markTraceStreaming?(): void
  recordOutboundFetch?(entry: OutboundFetchInput): void
  setTraceWorkspace(workspaceId: string): void
  setWorkspaceAgents?(byWorkspace: Record<string, number>): void
  registerWorkspaceAgentsProvider?(fn: () => Record<string, number>): () => void
  recordHttpFinish(info: {
    method: string
    pattern: string
    status: number
    totalMs: number
    workspaceId?: string
  }): void
  recordWsEvent(event: 'broadcast' | 'drop' | 'kick', count?: number, workspaceId?: string): void
  recordWsSweep(ms: number): void
  recordLlmMetric(info: {
    ttftMs?: number
    totalMs?: number
    error?: boolean
    timeout?: boolean
    provider?: string
    model?: string
    inputTokens?: number
    outputTokens?: number
  }): void
  recordSubprocessQueueWait(waitMs: number): void
  recordWebEvent(event: 'timeout'): void
  recordMcpCall(info: {
    error?: boolean
    toolName?: string
    serverName?: string
    durationMs?: number
  }): void
  recordLogEvent?(entry: Omit<DiagnosticsServerLogItem, 'ts'> & { ts?: number }): void
  recordClientErrors?(
    errors: ReadonlyArray<Omit<DiagnosticsClientErrorItem, 'ts' | 'level'> & { ts?: number; level?: 'warn' | 'error' }>,
  ): number
  recordProcessEvent?(
    kind: 'unhandledRejection' | 'uncaughtException' | 'warning',
    detail?: { name?: string; message?: string },
  ): void
  registerGauge(name: string, fn: () => Record<string, number>): () => void
  registerCacheStat(
    name: string,
    fn: () => { size: number; maxSize: number; hits?: number; misses?: number },
  ): () => void
  getDiagnostics(window?: '5m' | '15m' | '60m'): DiagnosticsSnapshot
  renderPrometheusMetrics(): Promise<string>
  explainSql?(sql: string, workspaceId?: string): SqlExplainResult | Promise<SqlExplainResult>
}

function safeGet<T>(ctx: Context, name: string): T | undefined {
  try {
    return ctx.get(name as never) as T | undefined
  } catch {
    return undefined
  }
}

export function getAccountPort(ctx: Context): AccountServicePort | undefined {
  return safeGet<AccountServicePort>(ctx, 'account')
}

export function getCloudBridgePort(ctx: Context): CloudBridgePort | undefined {
  return safeGet<CloudBridgePort>(ctx, 'cloudBridge')
}

export function getChatPort(ctx: Context): ChatServicePort | undefined {
  return safeGet<ChatServicePort>(ctx, 'chat')
}

export function getNoticesPort(ctx: Context): NoticesServicePort | undefined {
  return safeGet<NoticesServicePort>(ctx, 'notices')
}

export function getHttpPort(ctx: Context): HttpBroadcastPort | undefined {
  return safeGet<HttpBroadcastPort>(ctx, 'http')
}

export function getSessionsPort(ctx: Context): SessionsPort | undefined {
  return safeGet<SessionsPort>(ctx, 'sessions')
}

export function getToolsPort(ctx: Context): ToolsInvokePort | undefined {
  return safeGet<ToolsInvokePort>(ctx, 'tools')
}

export function getAgentsPort(ctx: Context): AgentsPort | undefined {
  return safeGet<AgentsPort>(ctx, 'agents')
}

export function getDatabasePort(ctx: Context): DatabasePort | undefined {
  return safeGet<DatabasePort>(ctx, 'database')
}

export function getFsPort(ctx: Context): FsPort | undefined {
  return safeGet<FsPort>(ctx, 'fs')
}

export function getLlmPort(ctx: Context): LlmPort | undefined {
  return safeGet<LlmPort>(ctx, 'llm')
}

export function getRealtimePort(ctx: Context): RealtimeBusPort | undefined {
  return safeGet<RealtimeBusPort>(ctx, 'realtime')
}

export function getBlobPort(ctx: Context): BlobStorePort | undefined {
  return safeGet<BlobStorePort>(ctx, 'blob')
}

export function getAgentDispatchPort(ctx: Context): AgentDispatchPort | undefined {
  return safeGet<AgentDispatchPort>(ctx, 'agentDispatch')
}

export function getPluginStorePort(ctx: Context): PluginStorePort | undefined {
  return safeGet<PluginStorePort>(ctx, 'pluginStore')
}

export function getMcpPort(ctx: Context): McpPort | undefined {
  return safeGet<McpPort>(ctx, 'mcp')
}

export function getSkillsPort(ctx: Context): SkillsPort | undefined {
  return safeGet<SkillsPort>(ctx, 'skills')
}

export function getObservabilityPort(ctx: Context): ObservabilityPort | undefined {
  return safeGet<ObservabilityPort>(ctx, 'observability')
}

export function bindObservability(
  ctx: Context,
  effectName: string,
  attach: (obs: ObservabilityPort) => (() => void) | Array<() => void>,
): void {
  let attachedObs: ObservabilityPort | undefined
  let detachObs: (() => void) | undefined
  const bindObs = (obs: ObservabilityPort | undefined) => {
    if (!obs || obs === attachedObs) return
    detachObs?.()
    attachedObs = obs
    const cleanup = attach(obs)
    detachObs = Array.isArray(cleanup)
      ? () => {
          for (const dispose of cleanup) dispose()
        }
      : cleanup
  }
  ctx.effect(() => {
    bindObs(getObservabilityPort(ctx))
    return () => {
      detachObs?.()
      detachObs = undefined
      attachedObs = undefined
    }
  }, effectName)
  ctx.inject(['observability'], (obsCtx) => {
    const obs = getObservabilityPort(obsCtx)
    bindObs(obs)
    return () => {
      if (attachedObs === obs) {
        detachObs?.()
        detachObs = undefined
        attachedObs = undefined
      }
    }
  })
}

export function getSqlDriverPort(ctx: Context): SqlDriverPort | undefined {
  return safeGet<SqlDriverPort>(ctx, 'sqlDriver')
}
