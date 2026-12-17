import type { SandboxDriverKind } from './runtime.ts'

export type EnvSource = Record<string, string | undefined>

export type HttpLogLevel = 'debug' | 'info' | 'warn' | 'error'
export type PluginIsolationEnvMode = 'worker' | 'in-process' | 'auto'

export const DEFAULT_WS_MAX_PER_ACCOUNT = 20
export const DEFAULT_HTTP_KEEP_ALIVE_TIMEOUT_MS = 65_000
export const DEFAULT_HTTP_HEADERS_TIMEOUT_MS = 70_000
export const DEFAULT_HTTP_REQUEST_TIMEOUT_MS = 120_000
export const DEFAULT_HTTP_SHUTDOWN_GRACE_MS = 5_000
export const DEFAULT_HTTP_SHUTDOWN_GRACE_TEST_MS = 500
export const DEFAULT_WORKER_METRICS_HOST = '127.0.0.1'
export const DEFAULT_OBS_SLOW_REQ_MS = 300
export const DEFAULT_OBS_N_PLUS_ONE_SQL = 30
export const DEFAULT_OBS_STALL_MS = 100
export const DEFAULT_OBS_SLOW_SQL_MS = 15
export const DEFAULT_EXEC_SANDBOX_MAX_QUEUE = 64
export const DEFAULT_EXEC_SANDBOX_QUEUE_TIMEOUT_MS = 30_000
export const DEFAULT_EXEC_SANDBOX_TMPFS_SIZE_BYTES = 256 * 1024 * 1024
export const MIN_EXEC_SANDBOX_TMPFS_SIZE_BYTES = 1024 * 1024
export const DEFAULT_EXEC_SANDBOX_MAX_MEM_MB = 1024
export const DEFAULT_EXEC_SANDBOX_MAX_PROCS = 128
export const DEFAULT_EXEC_SANDBOX_MAX_NOFILE = 256
export const DEFAULT_EXEC_SANDBOX_MAX_CPU_SEC = 300
export const DEFAULT_EXEC_SHELL_MAX_TIMEOUT_MS = 10 * 60_000
export const DEFAULT_EXEC_JOBS_HISTORY_TTL_MS = 10 * 60_000
export const DEFAULT_EXEC_JOBS_PRUNE_INTERVAL_MS = 60_000
export const DEFAULT_EXEC_JOBS_MAX_TENANT_RUNNING = 4
export const DEFAULT_EXEC_JOBS_MAX_GLOBAL_RUNNING = 32
export const DEFAULT_EXEC_JOBS_MAX_TENANT_RETAINED = 20
export const DEFAULT_EXEC_JOBS_MAX_GLOBAL_RETAINED = 200
export const DEFAULT_WEB_MAX_CONCURRENCY = 16
export const DEFAULT_WEB_MAX_QUEUE = 128
export const DEFAULT_WEB_QUEUE_TIMEOUT_MS = 15_000
export const DEFAULT_WEB_MAX_RESPONSE_BYTES = 10 * 1024 * 1024
export const DEFAULT_WEB_IMAGE_TTL_MS = 60 * 60 * 1000
export const DEFAULT_WEB_IMAGE_MAX_BYTES = 128 * 1024 * 1024
export const DEFAULT_STORAGE_DATA_DIR_REVALIDATE_MS = 5_000
export const DEFAULT_AGENT_IDLE_TTL_MS = 30 * 60_000
export const DEFAULT_AGENT_MAX_INBOX = 64
export const DEFAULT_AGENT_MAX_LIVES = 512
export const DEFAULT_AGENT_MAX_REPEAT_FAILURES = 5
export const DEFAULT_TOOL_CONCURRENCY = 4
export const MAX_TOOL_CONCURRENCY = 32
export const DEFAULT_SESSION_CACHE_MAX = 256
export const DEFAULT_SESSION_CACHE_MAX_BYTES = 64 * 1024 * 1024
export const DEFAULT_SESSION_SUMMARY_CACHE_MAX = 2048
export const DEFAULT_AGENT_MAX_HOPS = 6
export const MAX_AGENT_HOPS = 32
export const DEFAULT_AGENT_SEND_TIMEOUT_MS = 120_000
export const DEFAULT_SUBAGENT_MAX_DEPTH = 3
export const DEFAULT_SUBAGENT_MAX_PER_PARENT = 4
export const DEFAULT_SUBAGENT_MAX_GLOBAL = 16
export const DEFAULT_LSP_RPC_TIMEOUT_MS = 15_000
export const DEFAULT_MCP_TIMEOUT_MS = 30_000
export const DEFAULT_MCP_MAX_TENANT_CONNECTIONS = 10
export const DEFAULT_MCP_MAX_GLOBAL_CONNECTIONS = 100
export const DEFAULT_MCP_IDLE_TIMEOUT_MS = 30 * 60_000
export const DEFAULT_MCP_IDLE_SWEEP_MS = 60_000
export const DEFAULT_PLUGIN_WORKER_MAX_OLD_GEN_MB = 128
export const DEFAULT_PLUGIN_WORKER_BOOT_TIMEOUT_MS = 10_000
export const DEFAULT_PLUGIN_WORKER_RPC_TIMEOUT_MS = 15_000

const VALID_SANDBOX_DRIVERS = new Set<SandboxDriverKind>([
  'none',
  'env-only',
  'container',
  'bwrap',
  'sandbox-exec',
])

function parseOptionalPositiveInt(raw: string | undefined): number | null {
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : null
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  return parseOptionalPositiveInt(raw) ?? fallback
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : fallback
}

function parseNonNegativeFinite(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function parseNonNegativeFlooredInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw.trim())
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

function parsePositiveFinite(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function parsePositiveFlooredInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function parseClampedPositiveFlooredInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

function parseOptionalTriStateBool(raw: string | undefined): boolean | null {
  const clean = String(raw ?? '').trim().toLowerCase()
  if (clean === '0' || clean === 'false' || clean === 'off') return false
  if (clean === '1' || clean === 'true' || clean === 'on') return true
  return null
}

function parseOptionalAgentMaxSteps(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return null
  const clean = raw.trim().toLowerCase()
  if (clean === 'infinity' || clean === 'unlimited') return Number.POSITIVE_INFINITY
  const n = Number(clean)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null
}

export function parseHttpLogLevel(raw: string | undefined): HttpLogLevel {
  const clean = String(raw ?? '').trim().toLowerCase()
  return clean === 'debug' || clean === 'info' || clean === 'warn' || clean === 'error' ? clean : 'info'
}

export function parseCorsOrigins(raw: string | undefined): string[] {
  const clean = String(raw ?? '').trim()
  if (!clean) return []
  return clean
    .split(',')
    .map((item) => item.trim().replace(/\/+$/, ''))
    .filter(Boolean)
}

export function parseWorkerMetricsPortValue(raw: string | undefined): number | null {
  const clean = String(raw ?? '').trim()
  if (!clean) return null
  const port = Number(clean)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null
}

export function parseSandboxTmpfsSizeBytes(raw: string | number | undefined): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0
      ? Math.max(MIN_EXEC_SANDBOX_TMPFS_SIZE_BYTES, Math.floor(raw))
      : DEFAULT_EXEC_SANDBOX_TMPFS_SIZE_BYTES
  }
  const text = String(raw ?? '').trim().toLowerCase()
  if (!text) return DEFAULT_EXEC_SANDBOX_TMPFS_SIZE_BYTES
  const match = /^(\d+(?:\.\d+)?)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib)?$/i.exec(text)
  if (!match) return DEFAULT_EXEC_SANDBOX_TMPFS_SIZE_BYTES
  const value = Number(match[1])
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_EXEC_SANDBOX_TMPFS_SIZE_BYTES
  const unit = match[2] ?? 'b'
  const mult =
    unit === 'g' || unit === 'gb' || unit === 'gib'
      ? 1024 * 1024 * 1024
      : unit === 'm' || unit === 'mb' || unit === 'mib'
        ? 1024 * 1024
        : unit === 'k' || unit === 'kb' || unit === 'kib'
          ? 1024
          : 1
  return Math.max(MIN_EXEC_SANDBOX_TMPFS_SIZE_BYTES, Math.floor(value * mult))
}

export function parseSandboxDriver(raw: string | undefined): SandboxDriverKind | null {
  const clean = String(raw ?? '').trim().toLowerCase() as SandboxDriverKind
  return VALID_SANDBOX_DRIVERS.has(clean) ? clean : null
}

export function parsePluginIsolationMode(raw: string | undefined): PluginIsolationEnvMode {
  const norm = String(raw ?? '').trim().toLowerCase()
  if (norm === 'worker') return 'worker'
  if (norm === 'in-process' || norm === 'inprocess') return 'in-process'
  return 'auto'
}

export interface HttpEnvConfig {
  publicDir: string
  portFallback: boolean
  metricsToken: string
  corsOriginsRaw: string
  corsOrigins: string[]
  wsMaxPerAccount: number
  httpMaxBodyBytes: number | null
  s3PresignRedirect: boolean
  logLevel: HttpLogLevel
  keepAliveTimeoutMs: number
  headersTimeoutMs: number
  requestTimeoutMs: number
  shutdownGraceMs: number
  assetSignSecret: string
}

export function getHttpEnvConfig(env: EnvSource = process.env): HttpEnvConfig {
  const corsOriginsRaw = String(env.BIU_CORS_ORIGINS ?? '').trim()
  return {
    publicDir: String(env.BIU_PUBLIC_DIR ?? '').trim(),
    portFallback: env.BIU_PORT_FALLBACK === '1',
    metricsToken: String(env.BIU_METRICS_TOKEN ?? '').trim(),
    corsOriginsRaw,
    corsOrigins: parseCorsOrigins(corsOriginsRaw),
    wsMaxPerAccount: parsePositiveInt(env.BIU_WS_MAX_PER_ACCOUNT, DEFAULT_WS_MAX_PER_ACCOUNT),
    httpMaxBodyBytes: parseOptionalPositiveInt(env.BIU_HTTP_MAX_BODY_BYTES),
    s3PresignRedirect: env.BIU_S3_PRESIGN_REDIRECT === '1',
    logLevel: parseHttpLogLevel(env.BIU_LOG_LEVEL),
    keepAliveTimeoutMs: parsePositiveInt(env.BIU_HTTP_KEEP_ALIVE_TIMEOUT_MS, DEFAULT_HTTP_KEEP_ALIVE_TIMEOUT_MS),
    headersTimeoutMs: parsePositiveInt(env.BIU_HTTP_HEADERS_TIMEOUT_MS, DEFAULT_HTTP_HEADERS_TIMEOUT_MS),
    requestTimeoutMs: parsePositiveInt(env.BIU_HTTP_REQUEST_TIMEOUT_MS, DEFAULT_HTTP_REQUEST_TIMEOUT_MS),
    shutdownGraceMs: parseNonNegativeInt(
      env.BIU_HTTP_SHUTDOWN_GRACE_MS,
      env.VITEST ? DEFAULT_HTTP_SHUTDOWN_GRACE_TEST_MS : DEFAULT_HTTP_SHUTDOWN_GRACE_MS,
    ),
    assetSignSecret: String(env.BIU_ASSET_SIGN_SECRET ?? '').trim(),
  }
}

export interface ObservabilityEnvConfig {
  workerMetricsHost: string
  workerMetricsPort: number | null
  metricsToken: string
  slowReqMs: number
  nPlusOneSql: number
  stallMs: number
  slowSqlMs: number
  fetchInstrumentation: boolean | null
}

export function getObservabilityEnvConfig(env: EnvSource = process.env): ObservabilityEnvConfig {
  return {
    workerMetricsHost: String(env.BIU_WORKER_METRICS_HOST ?? '').trim() || DEFAULT_WORKER_METRICS_HOST,
    workerMetricsPort: parseWorkerMetricsPortValue(env.BIU_WORKER_METRICS_PORT),
    metricsToken: String(env.BIU_METRICS_TOKEN ?? '').trim(),
    slowReqMs: parseNonNegativeFinite(env.BIU_OBS_SLOW_REQ_MS, DEFAULT_OBS_SLOW_REQ_MS),
    nPlusOneSql: parsePositiveFlooredInt(env.BIU_OBS_N_PLUS_ONE_SQL, DEFAULT_OBS_N_PLUS_ONE_SQL),
    stallMs: parsePositiveFinite(env.BIU_OBS_STALL_MS, DEFAULT_OBS_STALL_MS),
    slowSqlMs: parseNonNegativeFinite(env.BIU_OBS_SLOW_SQL_MS, DEFAULT_OBS_SLOW_SQL_MS),
    fetchInstrumentation: parseOptionalTriStateBool(env.BIU_OBS_FETCH),
  }
}

export interface ExecEnvConfig {
  sandboxMaxConcurrency: number | null
  sandboxTenantConcurrency: number | null
  sandboxMaxQueue: number
  sandboxQueueTimeoutMs: number
  sandboxTmpfsSizeBytes: number
  sandboxAllowNetwork: boolean
  sandboxDriver: SandboxDriverKind | null
  sandboxLimitsEnabled: boolean
  sandboxMaxMemMb: number
  sandboxMaxProcs: number
  sandboxMaxNofile: number
  sandboxMaxCpuSec: number
  shellMaxTimeoutMs: number
  shellBin: string
  jobsHistoryTtlMs: number
  jobsPruneIntervalMs: number
  jobsMaxTenantRunning: number
  jobsMaxGlobalRunning: number
  jobsMaxTenantRetained: number
  jobsMaxGlobalRetained: number
}

export function getExecEnvConfig(env: EnvSource = process.env): ExecEnvConfig {
  const rawLimits = String(env.BIU_SANDBOX_LIMITS ?? '').trim().toLowerCase()
  return {
    sandboxMaxConcurrency: parseOptionalPositiveInt(env.BIU_SANDBOX_MAX_CONCURRENCY),
    sandboxTenantConcurrency: parseOptionalPositiveInt(env.BIU_SANDBOX_TENANT_CONCURRENCY),
    sandboxMaxQueue: parsePositiveInt(env.BIU_SANDBOX_MAX_QUEUE, DEFAULT_EXEC_SANDBOX_MAX_QUEUE),
    sandboxQueueTimeoutMs: parsePositiveInt(env.BIU_SANDBOX_QUEUE_TIMEOUT_MS, DEFAULT_EXEC_SANDBOX_QUEUE_TIMEOUT_MS),
    sandboxTmpfsSizeBytes: parseSandboxTmpfsSizeBytes(env.BIU_SANDBOX_TMPFS_SIZE),
    sandboxAllowNetwork: env.BIU_SANDBOX_NET === '1',
    sandboxDriver: parseSandboxDriver(env.BIU_SANDBOX_DRIVER),
    sandboxLimitsEnabled: !(rawLimits === '0' || rawLimits === 'false' || rawLimits === 'off'),
    sandboxMaxMemMb: parseNonNegativeFlooredInt(env.BIU_SANDBOX_MAX_MEM_MB, DEFAULT_EXEC_SANDBOX_MAX_MEM_MB),
    sandboxMaxProcs: parseNonNegativeFlooredInt(env.BIU_SANDBOX_MAX_PROCS, DEFAULT_EXEC_SANDBOX_MAX_PROCS),
    sandboxMaxNofile: parseNonNegativeFlooredInt(env.BIU_SANDBOX_MAX_NOFILE, DEFAULT_EXEC_SANDBOX_MAX_NOFILE),
    sandboxMaxCpuSec: parseNonNegativeFlooredInt(env.BIU_SANDBOX_MAX_CPU_SEC, DEFAULT_EXEC_SANDBOX_MAX_CPU_SEC),
    shellMaxTimeoutMs: parsePositiveInt(env.BIU_SHELL_MAX_TIMEOUT_MS, DEFAULT_EXEC_SHELL_MAX_TIMEOUT_MS),
    shellBin: String(env.BIU_SHELL ?? '').trim(),
    jobsHistoryTtlMs: parsePositiveInt(env.BIU_JOBS_HISTORY_TTL_MS, DEFAULT_EXEC_JOBS_HISTORY_TTL_MS),
    jobsPruneIntervalMs: parsePositiveInt(env.BIU_JOBS_PRUNE_INTERVAL_MS, DEFAULT_EXEC_JOBS_PRUNE_INTERVAL_MS),
    jobsMaxTenantRunning: parsePositiveInt(env.BIU_JOBS_MAX_TENANT_RUNNING, DEFAULT_EXEC_JOBS_MAX_TENANT_RUNNING),
    jobsMaxGlobalRunning: parsePositiveInt(env.BIU_JOBS_MAX_GLOBAL_RUNNING, DEFAULT_EXEC_JOBS_MAX_GLOBAL_RUNNING),
    jobsMaxTenantRetained: parsePositiveInt(env.BIU_JOBS_MAX_TENANT_RETAINED, DEFAULT_EXEC_JOBS_MAX_TENANT_RETAINED),
    jobsMaxGlobalRetained: parsePositiveInt(env.BIU_JOBS_MAX_GLOBAL_RETAINED, DEFAULT_EXEC_JOBS_MAX_GLOBAL_RETAINED),
  }
}

export interface WebEnvConfig {
  searchProvider: string
  fetchProvider: string
  tenantConcurrency: number | null
  maxConcurrency: number
  maxQueue: number
  queueTimeoutMs: number
  maxResponseBytes: number
  imageTtlMs: number
  imageMaxBytes: number
}

export function getWebEnvConfig(env: EnvSource = process.env): WebEnvConfig {
  return {
    searchProvider: String(env.BIU_WEB_SEARCH_PROVIDER ?? '').trim(),
    fetchProvider: String(env.BIU_WEB_FETCH_PROVIDER ?? '').trim(),
    tenantConcurrency: parseOptionalPositiveInt(env.BIU_WEB_TENANT_CONCURRENCY),
    maxConcurrency: parsePositiveInt(env.BIU_WEB_MAX_CONCURRENCY, DEFAULT_WEB_MAX_CONCURRENCY),
    maxQueue: parsePositiveInt(env.BIU_WEB_MAX_QUEUE, DEFAULT_WEB_MAX_QUEUE),
    queueTimeoutMs: parsePositiveInt(env.BIU_WEB_QUEUE_TIMEOUT_MS, DEFAULT_WEB_QUEUE_TIMEOUT_MS),
    maxResponseBytes: parsePositiveInt(env.BIU_WEB_MAX_RESPONSE_BYTES, DEFAULT_WEB_MAX_RESPONSE_BYTES),
    imageTtlMs: parsePositiveInt(env.BIU_WEB_IMAGE_TTL_MS, DEFAULT_WEB_IMAGE_TTL_MS),
    imageMaxBytes: parsePositiveInt(env.BIU_WEB_IMAGE_MAX_BYTES, DEFAULT_WEB_IMAGE_MAX_BYTES),
  }
}

export interface StorageEnvConfig {
  dataDirRevalidateMs: number
  workspaceSharding: boolean
  userProfilePath: string
  profile: string
}

export function getStorageEnvConfig(env: EnvSource = process.env): StorageEnvConfig {
  return {
    dataDirRevalidateMs: parseNonNegativeFinite(
      env.BIU_DATA_DIR_REVALIDATE_MS,
      env.VITEST ? 0 : DEFAULT_STORAGE_DATA_DIR_REVALIDATE_MS,
    ),
    workspaceSharding: env.BIU_WORKSPACE_SHARDING !== '0',
    userProfilePath: String(env.BIU_USER_PROFILE_PATH ?? '').trim(),
    profile: String(env.BIU_PROFILE ?? '').trim(),
  }
}

export interface SessionsEnvConfig {
  agentIdleTtlMs: number
  agentMaxInbox: number
  agentMaxLives: number
  agentMaxRepeatFailures: number
  toolConcurrency: number
  agentMaxSteps: number | null
  sessionCacheMax: number
  sessionCacheMaxBytes: number
  sessionSummaryCacheMax: number
  agentMaxHops: number
  agentSendTimeoutMs: number
  subagentMaxDepth: number
  subagentMaxPerParent: number
  subagentMaxGlobal: number
}

export function getSessionsEnvConfig(env: EnvSource = process.env): SessionsEnvConfig {
  return {
    agentIdleTtlMs: parsePositiveFinite(env.BIU_AGENT_IDLE_TTL_MS, DEFAULT_AGENT_IDLE_TTL_MS),
    agentMaxInbox: parsePositiveInt(env.BIU_AGENT_MAX_INBOX, DEFAULT_AGENT_MAX_INBOX),
    agentMaxLives: parsePositiveInt(env.BIU_AGENT_MAX_LIVES, DEFAULT_AGENT_MAX_LIVES),
    agentMaxRepeatFailures: parseNonNegativeInt(
      env.BIU_AGENT_MAX_REPEAT_FAILURES,
      DEFAULT_AGENT_MAX_REPEAT_FAILURES,
    ),
    toolConcurrency: Math.min(parsePositiveInt(env.BIU_TOOL_CONCURRENCY, DEFAULT_TOOL_CONCURRENCY), MAX_TOOL_CONCURRENCY),
    agentMaxSteps: parseOptionalAgentMaxSteps(env.BIU_AGENT_MAX_STEPS),
    sessionCacheMax: parsePositiveInt(env.BIU_SESSION_CACHE_MAX, DEFAULT_SESSION_CACHE_MAX),
    sessionCacheMaxBytes: parsePositiveFlooredInt(env.BIU_SESSION_CACHE_MAX_BYTES, DEFAULT_SESSION_CACHE_MAX_BYTES),
    sessionSummaryCacheMax: parsePositiveInt(env.BIU_SESSION_SUMMARY_CACHE_MAX, DEFAULT_SESSION_SUMMARY_CACHE_MAX),
    agentMaxHops: Math.min(parsePositiveInt(env.BIU_AGENT_MAX_HOPS, DEFAULT_AGENT_MAX_HOPS), MAX_AGENT_HOPS),
    agentSendTimeoutMs: parseNonNegativeFinite(env.BIU_AGENT_SEND_TIMEOUT_MS, DEFAULT_AGENT_SEND_TIMEOUT_MS),
    subagentMaxDepth: parsePositiveInt(env.BIU_SUBAGENT_MAX_DEPTH, DEFAULT_SUBAGENT_MAX_DEPTH),
    subagentMaxPerParent: parsePositiveInt(env.BIU_SUBAGENT_MAX_PER_PARENT, DEFAULT_SUBAGENT_MAX_PER_PARENT),
    subagentMaxGlobal: parsePositiveInt(env.BIU_SUBAGENT_MAX_GLOBAL, DEFAULT_SUBAGENT_MAX_GLOBAL),
  }
}

export interface LspEnvConfig {
  rpcTimeoutMs: number
}

export function getLspEnvConfig(env: EnvSource = process.env): LspEnvConfig {
  return {
    rpcTimeoutMs: parsePositiveFlooredInt(env.BIU_LSP_RPC_TIMEOUT_MS, DEFAULT_LSP_RPC_TIMEOUT_MS),
  }
}

export interface McpEnvConfig {
  hostConfigPath: string
  token: string
  configPath: string
  timeoutMs: number
  maxTenantConnections: number
  maxGlobalConnections: number
  idleTimeoutMs: number
  idleSweepMs: number
}

export function getMcpEnvConfig(env: EnvSource = process.env): McpEnvConfig {
  return {
    hostConfigPath: String(env.BIU_MCP_HOST ?? '').trim(),
    token: String(env.BIU_MCP_TOKEN ?? '').trim(),
    configPath: String(env.BIU_MCP_CONFIG ?? '').trim(),
    timeoutMs: parsePositiveFlooredInt(env.BIU_MCP_TIMEOUT, DEFAULT_MCP_TIMEOUT_MS),
    maxTenantConnections: parsePositiveInt(env.BIU_MCP_MAX_TENANT_CONNECTIONS, DEFAULT_MCP_MAX_TENANT_CONNECTIONS),
    maxGlobalConnections: parsePositiveInt(env.BIU_MCP_MAX_GLOBAL_CONNECTIONS, DEFAULT_MCP_MAX_GLOBAL_CONNECTIONS),
    idleTimeoutMs: parsePositiveInt(env.BIU_MCP_IDLE_TIMEOUT_MS, DEFAULT_MCP_IDLE_TIMEOUT_MS),
    idleSweepMs: parsePositiveInt(env.BIU_MCP_IDLE_SWEEP_MS, DEFAULT_MCP_IDLE_SWEEP_MS),
  }
}

/** Updates `BIU_MCP_TOKEN` in `env` only when it is already set, preserving token rotation semantics. */
export function syncMcpTokenEnvIfSet(token: string, env: EnvSource = process.env): boolean {
  if (!env.BIU_MCP_TOKEN) return false
  env.BIU_MCP_TOKEN = token
  return true
}

export interface PluginEnvConfig {
  versionsDir: string
  statePath: string
  isolation: PluginIsolationEnvMode
  workerMaxHeapMb: number
  workerBootTimeoutMs: number
  workerRpcTimeoutMs: number
}

export function getPluginEnvConfig(env: EnvSource = process.env): PluginEnvConfig {
  return {
    versionsDir: String(env.BIU_PLUGIN_VERSIONS_DIR ?? '').trim(),
    statePath: String(env.BIU_PLUGIN_STATE ?? '').trim(),
    isolation: parsePluginIsolationMode(env.BIU_PLUGIN_ISOLATION),
    workerMaxHeapMb: parseClampedPositiveFlooredInt(
      env.BIU_PLUGIN_WORKER_MAX_HEAP_MB,
      DEFAULT_PLUGIN_WORKER_MAX_OLD_GEN_MB,
      16,
      4096,
    ),
    workerBootTimeoutMs: parseClampedPositiveFlooredInt(
      env.BIU_PLUGIN_BOOT_TIMEOUT_MS,
      DEFAULT_PLUGIN_WORKER_BOOT_TIMEOUT_MS,
      50,
      300_000,
    ),
    workerRpcTimeoutMs: parseClampedPositiveFlooredInt(
      env.BIU_PLUGIN_RPC_TIMEOUT_MS,
      DEFAULT_PLUGIN_WORKER_RPC_TIMEOUT_MS,
      50,
      300_000,
    ),
  }
}

export interface SkillsEnvConfig {
  skillRoot: string
  skillsDir: string
}

export function getSkillsEnvConfig(env: EnvSource = process.env): SkillsEnvConfig {
  return {
    skillRoot: String(env.BIU_SKILL_ROOT ?? '').trim(),
    skillsDir: String(env.BIU_SKILLS_DIR ?? '').trim(),
  }
}

export interface ChatEnvConfig {
  secretKey: string
}

export function getChatEnvConfig(env: EnvSource = process.env): ChatEnvConfig {
  return {
    secretKey: String(env.BIU_CHAT_SECRET_KEY || env.BIU_SECRET_KEY || '').trim(),
  }
}

export interface AccountEnvConfig {
  authRateLimitMax: number | undefined
  authIpRateLimitMax: number | undefined
}

function parseNonNegativeIntEnvOrUndefined(raw: string | undefined, fallback: number): number | undefined {
  if (raw === undefined || raw === '') return undefined
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback
}

export function getAccountEnvConfig(
  env: EnvSource = process.env,
  fallbacks?: { authRateLimit?: number; authIpRateLimit?: number },
): AccountEnvConfig {
  return {
    authRateLimitMax: parseNonNegativeIntEnvOrUndefined(env.BIU_AUTH_RATE_LIMIT, fallbacks?.authRateLimit ?? 20),
    authIpRateLimitMax: parseNonNegativeIntEnvOrUndefined(
      env.BIU_AUTH_IP_RATE_LIMIT,
      fallbacks?.authIpRateLimit ?? 300,
    ),
  }
}

export interface LlmEnvConfig {
  allowPrivateUrls: boolean
  firstByteTimeoutMs: number
  streamIdleTimeoutMs: number
  probeTimeoutMs: number
}

function parseNonNegativeTimeoutEnv(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim()
  if (!trimmed) return fallback
  const v = Number(trimmed)
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback
}

export function getLlmEnvConfig(env: EnvSource = process.env): LlmEnvConfig {
  return {
    allowPrivateUrls: env.BIU_LLM_ALLOW_PRIVATE_URLS === '1',
    firstByteTimeoutMs: parseNonNegativeTimeoutEnv(env.BIU_LLM_FIRST_BYTE_TIMEOUT_MS, 120_000),
    streamIdleTimeoutMs: parseNonNegativeTimeoutEnv(env.BIU_LLM_STREAM_IDLE_TIMEOUT_MS, 90_000),
    probeTimeoutMs: parseNonNegativeTimeoutEnv(env.BIU_LLM_PROBE_TIMEOUT_MS, 15_000),
  }
}
