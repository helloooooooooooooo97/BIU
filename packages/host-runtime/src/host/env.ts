import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const DEFAULT_SUPER_ADMIN_EMAIL = '97@biu.com'
export const DEFAULT_SUPER_ADMIN_PASSWORD = '123456'

function stripQuotes(value: string) {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1)
  }
  return value
}

function applyEnvFile(file: string) {
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 1) continue
    const key = line.slice(0, eq).trim()
    if (!key || process.env[key] !== undefined) continue
    process.env[key] = stripQuotes(line.slice(eq + 1).trim())
  }
}

/**
 * Maps standard cloud/container platform environment aliases (`DATABASE_URL`, `REDIS_URL`)
 * into `BIU_DATABASE_URL` / `BIU_REDIS_URL` when the `BIU_*` canonical variable is unset or blank.
 * Also enables local Redis dispatch fallback automatically when `BIU_DEPLOYMENT_MODE` is explicitly
 * configured as `monolith` / `cloud-monolith`.
 */
export function applyCloudEnvAliases(env: Record<string, string | undefined> = process.env): void {
  const biuDb = String(env.BIU_DATABASE_URL ?? '').trim()
  const stdDb = String(env.DATABASE_URL ?? '').trim()
  if (!biuDb && stdDb) {
    env.BIU_DATABASE_URL = stdDb
  }

  const biuRedis = String(env.BIU_REDIS_URL ?? '').trim()
  const stdRedis = String(env.REDIS_URL ?? '').trim()
  if (!biuRedis && stdRedis) {
    env.BIU_REDIS_URL = stdRedis
  }

  const mode = String(env.BIU_DEPLOYMENT_MODE ?? '').trim().toLowerCase()
  const effectiveRedis = String(env.BIU_REDIS_URL ?? '').trim()
  if (
    (mode === 'monolith' || mode === 'cloud-monolith') &&
    effectiveRedis &&
    !String(env.BIU_AGENT_WORKER ?? '').trim() &&
    !String(env.BIU_AGENT_LOCAL_FALLBACK ?? '').trim()
  ) {
    env.BIU_AGENT_LOCAL_FALLBACK = '1'
  }
}

export function resolveDatabaseUrl(env: Record<string, string | undefined> = process.env): string {
  return String(env.BIU_DATABASE_URL ?? '').trim() || String(env.DATABASE_URL ?? '').trim()
}

export function isPostgresUrl(raw: string | undefined): boolean {
  return /^postgres(?:ql)?:\/\//i.test(String(raw ?? '').trim())
}

export const CLOUD_POSTGRES_REQUIRED_ERROR =
  'Cloud deployments require PostgreSQL 16: set BIU_DATABASE_URL (or DATABASE_URL) to a valid postgres:// or postgresql:// connection URL. ' +
  'SQLite is local desktop-only (set BIU_ONLINE=0 or BIU_PROFILE=desktop for local desktop mode).'

export const SQLITE_DESKTOP_ONLY_ERROR =
  'SQLite is local desktop-only; cloud runtime must use SqlDriverPort (PostgreSQL)'

/**
 * True when an explicit cloud profile (`cloud-api` / `cloud-worker`) or cloud deployment mode
 * (`cloud-monolith` / `cloud-split` / `monolith` / `split`) is configured in `env`.
 */
export function hasExplicitCloudTopologyEnv(env: Record<string, string | undefined> = process.env): boolean {
  const mode = String(env.BIU_DEPLOYMENT_MODE ?? '').trim().toLowerCase()
  if (mode === 'monolith' || mode === 'cloud-monolith' || mode === 'split' || mode === 'cloud-split') {
    return true
  }
  const profile = String(env.BIU_PROFILE ?? '').trim().toLowerCase()
  return profile === 'cloud-api' || profile === 'cloud-worker'
}

/**
 * True when the environment explicitly targets local desktop mode
 * (`BIU_DEPLOYMENT_MODE=desktop`, `BIU_PROFILE=desktop`, or `BIU_ONLINE=0`
 * without an overriding cloud profile/deployment mode).
 *
 * Used so desktop processes launched alongside cloud processes (`start:both`,
 * `make dev`, `make rebuild`) stay strictly on local SQLite / in-memory drivers
 * even when shared `.env` or parent shell defines `BIU_DATABASE_URL` / `BIU_REDIS_URL`.
 */
export function isExplicitDesktopEnv(env: Record<string, string | undefined> = process.env): boolean {
  const mode = String(env.BIU_DEPLOYMENT_MODE ?? '').trim().toLowerCase()
  if (mode === 'desktop') return true
  if (mode === 'monolith' || mode === 'cloud-monolith' || mode === 'split' || mode === 'cloud-split') {
    return false
  }
  const profile = String(env.BIU_PROFILE ?? '').trim().toLowerCase()
  if (profile === 'desktop') return true
  if (profile === 'cloud-api' || profile === 'cloud-worker') return false
  return String(env.BIU_ONLINE ?? '').trim() === '0'
}

/**
 * True when the environment targets a cloud deployment (`BIU_ONLINE=1`, `BIU_PROFILE=cloud-api|cloud-worker`,
 * or `BIU_DEPLOYMENT_MODE=cloud-monolith|cloud-split`), unless explicitly forced to desktop mode.
 */
export function isCloudDeploymentEnv(env: Record<string, string | undefined> = process.env): boolean {
  const mode = String(env.BIU_DEPLOYMENT_MODE ?? '').trim().toLowerCase()
  if (mode === 'desktop') return false
  if (mode === 'monolith' || mode === 'cloud-monolith' || mode === 'split' || mode === 'cloud-split') {
    return true
  }
  const profile = String(env.BIU_PROFILE ?? '').trim().toLowerCase()
  if (profile === 'desktop') return false
  if (profile === 'cloud-api' || profile === 'cloud-worker') return true
  return env.BIU_ONLINE === '1'
}

/**
 * Fail-fast guard preventing SQLite handles from opening when PostgreSQL is configured or
 * in a cloud runtime process.
 *
 * Explicit desktop mode (`BIU_ONLINE=0`, `BIU_PROFILE=desktop`, `BIU_DEPLOYMENT_MODE=desktop`)
 * always permits SQLite even when a shared `.env` / parent shell sets `BIU_DATABASE_URL` for
 * a sibling cloud process.
 *
 * Also allows Vitest unit tests that toggle only the online RBAC flag without configuring
 * PostgreSQL or an explicit cloud profile / deployment mode.
 */
export function assertSqliteAllowed(env: Record<string, string | undefined> = process.env): void {
  if (isExplicitDesktopEnv(env)) return
  if (isPostgresUrl(resolveDatabaseUrl(env))) {
    throw new Error(SQLITE_DESKTOP_ONLY_ERROR)
  }
  if (!isCloudDeploymentEnv(env)) return
  if (env.VITEST && !hasExplicitCloudTopologyEnv(env)) return
  throw new Error(SQLITE_DESKTOP_ONLY_ERROR)
}

export function resolveRedisUrl(env: Record<string, string | undefined> = process.env): string {
  return String(env.BIU_REDIS_URL ?? '').trim() || String(env.REDIS_URL ?? '').trim()
}

export function assertValidDatabaseUrl(raw: string | undefined): void {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return
  if (/^(?:sqlite|file):/i.test(trimmed)) return
  if (!/^postgres(?:ql)?:\/\//i.test(trimmed)) {
    throw new Error(
      `Invalid BIU_DATABASE_URL: expected a postgres:// or postgresql:// connection URL (or leave unset for embedded SQLite)`,
    )
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Invalid BIU_DATABASE_URL: malformed PostgreSQL connection URL')
  }
  const socketHost = String(parsed.searchParams.get('host') ?? '').trim()
  if (!parsed.hostname && !socketHost) {
    throw new Error('Invalid BIU_DATABASE_URL: missing PostgreSQL host')
  }
}

export function assertValidRedisUrl(raw: string | undefined): void {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return
  if (!/^rediss?:\/\//i.test(trimmed)) {
    throw new Error('Invalid BIU_REDIS_URL: expected a redis:// or rediss:// connection URL')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Invalid BIU_REDIS_URL: malformed Redis connection URL')
  }
  if (!parsed.hostname) {
    throw new Error('Invalid BIU_REDIS_URL: missing Redis host')
  }
}

const VALID_DEPLOYMENT_MODES = new Set([
  'desktop',
  'monolith',
  'cloud-monolith',
  'split',
  'cloud-split',
])

export interface ValidatedHostEnv {
  databaseUrl: string
  redisUrl: string
  s3Bucket: string
}

/**
 * Normalizes fallback aliases (`DATABASE_URL` / `REDIS_URL`) and validates configured cloud
 * connection URLs and deployment mode flags at startup before host plugins boot.
 * Enforces the hard boundary: Cloud deployments REQUIRE PostgreSQL 16; SQLite is desktop-only.
 */
export function validateHostEnv(env: Record<string, string | undefined> = process.env): ValidatedHostEnv {
  applyCloudEnvAliases(env)
  const databaseUrl = resolveDatabaseUrl(env)
  const redisUrl = resolveRedisUrl(env)
  const s3Bucket = String(env.BIU_S3_BUCKET ?? '').trim()
  const deploymentMode = String(env.BIU_DEPLOYMENT_MODE ?? '').trim().toLowerCase()

  if (deploymentMode === 'standalone') {
    throw new Error(
      'Invalid BIU_DEPLOYMENT_MODE "standalone": standalone SQLite cloud mode has been removed. ' +
        'Cloud deployments require PostgreSQL 16 (use cloud-monolith or cloud-split; SQLite is desktop-only).',
    )
  }
  if (deploymentMode && !VALID_DEPLOYMENT_MODES.has(deploymentMode)) {
    throw new Error(
      `Invalid BIU_DEPLOYMENT_MODE "${env.BIU_DEPLOYMENT_MODE}": expected desktop, cloud-monolith, or cloud-split`,
    )
  }

  assertValidDatabaseUrl(databaseUrl)
  assertValidRedisUrl(redisUrl)

  if (isCloudDeploymentEnv(env) && !isPostgresUrl(databaseUrl)) {
    throw new Error(CLOUD_POSTGRES_REQUIRED_ERROR)
  }

  return { databaseUrl, redisUrl, s3Bucket }
}

/** 读仓库根 `.env`，不覆盖已经在进程里的变量（脚本 / CI 优先）。 */
export function loadBiuEnv(from = process.cwd()) {
  let dir = from
  let loadedFile: string | null = null
  for (let i = 0; i < 8; i++) {
    const file = join(dir, '.env')
    if (existsSync(file)) {
      applyEnvFile(file)
      loadedFile = file
      break
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  applyCloudEnvAliases(process.env)
  return loadedFile
}

export function superAdminEmail() {
  return (process.env.BIU_SUPER_ADMIN_EMAIL || DEFAULT_SUPER_ADMIN_EMAIL).trim().toLowerCase()
}

export function superAdminPassword() {
  const value = process.env.BIU_SUPER_ADMIN_PASSWORD
  return (value == null || value === '' ? DEFAULT_SUPER_ADMIN_PASSWORD : value)
}

export function isSuperAdminEmail(email: string | null | undefined) {
  return String(email ?? '').trim().toLowerCase() === superAdminEmail()
}

// ── Unified typed host environment accessors ────────────────────────────────

function hostEnvString(key: string, fallback = ''): string {
  const raw = process.env[key]
  if (raw == null || raw === '') return fallback
  return raw
}

function hostEnvUrl(key: string): string {
  const raw = process.env[key]?.trim()
  return raw ? raw.replace(/\/+$/, '') : ''
}

function hostEnvNumber(key: string, fallback: number): number {
  const raw = process.env[key]
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

export function hostRemoteOrigin(): string {
  return hostEnvUrl('BIU_REMOTE_ORIGIN')
}

export function hostPort(override?: number | string): number {
  if (override !== undefined && override !== '') {
    const n = Number(override)
    if (Number.isFinite(n)) return n
  }
  return hostEnvNumber('PORT', 3141)
}

export function hostSharePort(): string | undefined {
  return process.env.SHARE_PORT
}

export function hostShareProxyUi(): string {
  return hostEnvUrl('SHARE_PROXY_UI')
}

export function hostSharePublicUrl(): string {
  return hostEnvUrl('SHARE_PUBLIC_URL')
}

export function hostCtxBudget(): number {
  return hostEnvNumber('CTX_BUDGET', 1_000_000)
}

export function hostPluginDir(cwd = process.cwd()): string {
  return hostEnvString('BIU_PLUGIN_DIR', join(cwd, '.plugin'))
}

export function hostPluginDevDir(cwd = process.cwd()): string {
  return hostEnvString('BIU_PLUGIN_DEV_DIR', join(cwd, '.plugin-dev'))
}

export function hostPluginVersionsDir(cwd = process.cwd()): string {
  return hostEnvString('BIU_PLUGIN_VERSIONS_DIR', join(cwd, '.plugin-versions'))
}

export const DEFAULT_PLUGIN_REGISTRY_URL =
  'https://raw.githubusercontent.com/helloooooooooooooo97/BIU/main/plugins-registry.json'

export function hostPluginRegistryUrl(): string {
  return hostEnvString('BIU_PLUGIN_REGISTRY_URL', DEFAULT_PLUGIN_REGISTRY_URL)
}

/**
 * True when running under Vitest. Centralized so business plugins never branch on the raw
 * test-runner env var directly.
 */
export function isVitestRuntime(): boolean {
  return Boolean(process.env.VITEST)
}
