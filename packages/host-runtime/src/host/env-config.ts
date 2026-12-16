import type { SandboxDriverKind } from './runtime.ts'

export type EnvSource = Record<string, string | undefined>

export type HttpLogLevel = 'debug' | 'info' | 'warn' | 'error'

export const DEFAULT_WS_MAX_PER_ACCOUNT = 20
export const DEFAULT_WORKER_METRICS_HOST = '127.0.0.1'
export const DEFAULT_OBS_SLOW_REQ_MS = 300
export const DEFAULT_OBS_N_PLUS_ONE_SQL = 30
export const DEFAULT_OBS_STALL_MS = 100
export const DEFAULT_OBS_SLOW_SQL_MS = 15
export const DEFAULT_EXEC_SANDBOX_MAX_QUEUE = 64
export const DEFAULT_EXEC_SANDBOX_QUEUE_TIMEOUT_MS = 30_000
export const DEFAULT_EXEC_SANDBOX_TMPFS_SIZE_BYTES = 256 * 1024 * 1024
export const MIN_EXEC_SANDBOX_TMPFS_SIZE_BYTES = 1024 * 1024
export const DEFAULT_EXEC_SHELL_MAX_TIMEOUT_MS = 10 * 60_000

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

function parseNonNegativeFinite(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function parsePositiveFinite(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function parsePositiveFlooredInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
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
  shellMaxTimeoutMs: number
}

export function getExecEnvConfig(env: EnvSource = process.env): ExecEnvConfig {
  return {
    sandboxMaxConcurrency: parseOptionalPositiveInt(env.BIU_SANDBOX_MAX_CONCURRENCY),
    sandboxTenantConcurrency: parseOptionalPositiveInt(env.BIU_SANDBOX_TENANT_CONCURRENCY),
    sandboxMaxQueue: parsePositiveInt(env.BIU_SANDBOX_MAX_QUEUE, DEFAULT_EXEC_SANDBOX_MAX_QUEUE),
    sandboxQueueTimeoutMs: parsePositiveInt(env.BIU_SANDBOX_QUEUE_TIMEOUT_MS, DEFAULT_EXEC_SANDBOX_QUEUE_TIMEOUT_MS),
    sandboxTmpfsSizeBytes: parseSandboxTmpfsSizeBytes(env.BIU_SANDBOX_TMPFS_SIZE),
    sandboxAllowNetwork: env.BIU_SANDBOX_NET === '1',
    sandboxDriver: parseSandboxDriver(env.BIU_SANDBOX_DRIVER),
    shellMaxTimeoutMs: parsePositiveInt(env.BIU_SHELL_MAX_TIMEOUT_MS, DEFAULT_EXEC_SHELL_MAX_TIMEOUT_MS),
  }
}

export interface WebEnvConfig {
  searchProvider: string
  fetchProvider: string
  tenantConcurrency: number | null
}

export function getWebEnvConfig(env: EnvSource = process.env): WebEnvConfig {
  return {
    searchProvider: String(env.BIU_WEB_SEARCH_PROVIDER ?? '').trim(),
    fetchProvider: String(env.BIU_WEB_FETCH_PROVIDER ?? '').trim(),
    tenantConcurrency: parseOptionalPositiveInt(env.BIU_WEB_TENANT_CONCURRENCY),
  }
}
