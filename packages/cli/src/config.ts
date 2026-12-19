import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const DEFAULT_HOST = 'http://127.0.0.1:3141'
/** Reserved `biu use` target: no active profile, fall back to desktop-runtime discovery / default host. */
export const AUTO_PROFILE = 'auto'
export const LOCAL_PROFILE = 'local'

export type ConfigSource = 'flag' | 'env' | 'file' | 'desktop-runtime' | 'default' | 'none'
export type ProfileSource = 'flag' | 'env' | 'file' | 'none'

export interface StoredAccount {
  id?: string
  name?: string
  email?: string
}

/** One saved connection (`profiles.<name>` in `~/.biu/cli.json`). Also the legacy flat file shape. */
export interface StoredProfile {
  host?: string
  token?: string
  workspaceId?: string
  account?: StoredAccount
  savedAt?: number
}

/** @deprecated legacy name kept for API compatibility; a stored config is one profile. */
export type StoredConfig = StoredProfile

/** Normalized in-memory view of `~/.biu/cli.json`. */
export interface CliConfigFile {
  activeProfile?: string
  profiles: Record<string, StoredProfile>
  /** The file on disk is a legacy flat `{ host, token, workspaceId, account }` document (pre-profiles). */
  legacy: boolean
}

/** Live local desktop host published by the BIU desktop app (`~/.biu/desktop-runtime.json`). */
export interface DesktopRuntimeInfo {
  pid: number
  host: string
  port?: number
  updatedAt?: number
  path: string
}

export interface ResolvedConfig {
  host: string
  token: string
  workspaceId: string
  configPath: string
  sources: { host: ConfigSource; token: ConfigSource; workspaceId: ConfigSource }
  /** The saved profile backing this resolution (`{}` when none). */
  stored: StoredProfile
  /** Name of the saved profile in use ('' when running on env/flags/auto-discovery only). */
  profile: string
  profileSource: ProfileSource
  /** `--profile` / `BIU_CLI_PROFILE` named a profile that is not saved. */
  profileMissing: boolean
  activeProfile?: string
  profiles: Record<string, StoredProfile>
  /** Live desktop runtime discovery (whether or not it supplied the host). */
  runtime: DesktopRuntimeInfo | null
  runtimePath: string
}

export interface ConfigOverrides {
  host?: string
  token?: string
  workspace?: string
  profile?: string
}

export interface ResolveDeps {
  /** Liveness probe for the desktop runtime pid (default: `process.kill(pid, 0)`). */
  isPidAlive?: (pid: number) => boolean
}

type Env = Record<string, string | undefined>

export function configPath(homeDir: string, env: Env = {}): string {
  const explicit = env.BIU_CLI_CONFIG?.trim()
  if (explicit) return explicit
  return join(homeDir, '.biu', 'cli.json')
}

export function desktopRuntimePath(homeDir: string, env: Env = {}): string {
  const explicit = env.BIU_CLI_RUNTIME_FILE?.trim()
  if (explicit) return explicit
  return join(homeDir, '.biu', 'desktop-runtime.json')
}

export function normalizeHost(raw: string): string {
  let value = raw.trim()
  if (!value) return DEFAULT_HOST
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `http://${value}`
  if (/^wss?:\/\//i.test(value)) value = value.replace(/^ws/i, 'http')
  return value.replace(/\/+$/, '')
}

function sameHost(a: string | undefined, b: string | undefined): boolean {
  if (!a?.trim() || !b?.trim()) return false
  return normalizeHost(a).toLowerCase() === normalizeHost(b).toLowerCase()
}

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0'])

/** Default profile name for a host: `local` for loopback hosts, otherwise the hostname (e.g. `biu.example.com`). */
export function defaultProfileName(host: string): string {
  try {
    const hostname = new URL(normalizeHost(host)).hostname.toLowerCase()
    if (!hostname || LOOPBACK_HOSTNAMES.has(hostname)) return LOCAL_PROFILE
    return hostname
  } catch {
    return LOCAL_PROFILE
  }
}

const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,63}$/

export function isValidProfileName(name: string): boolean {
  return PROFILE_NAME_RE.test(name) && name !== AUTO_PROFILE
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function cleanProfile(raw: unknown): StoredProfile {
  if (!isRecord(raw)) return {}
  const out: StoredProfile = {}
  for (const key of ['host', 'token', 'workspaceId'] as const) {
    const value = raw[key]
    if (typeof value === 'string' && value.trim()) out[key] = value.trim()
  }
  if (isRecord(raw.account)) {
    const account: StoredAccount = {}
    for (const key of ['id', 'name', 'email'] as const) {
      const value = raw.account[key]
      if (typeof value === 'string' && value) account[key] = value
    }
    if (Object.keys(account).length) out.account = account
  }
  if (typeof raw.savedAt === 'number' && Number.isFinite(raw.savedAt)) out.savedAt = raw.savedAt
  return out
}

function hasProfileFields(profile: StoredProfile): boolean {
  return Boolean(profile.host || profile.token || profile.workspaceId || profile.account)
}

/** Parse `~/.biu/cli.json`, accepting both the profiles format and legacy flat files. Never throws. */
export function readCliConfigFile(path: string): CliConfigFile {
  if (!existsSync(path)) return { profiles: {}, legacy: false }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return { profiles: {}, legacy: false }
  }
  if (!isRecord(parsed)) return { profiles: {}, legacy: false }
  if (isRecord(parsed.profiles)) {
    const profiles: Record<string, StoredProfile> = {}
    for (const [name, value] of Object.entries(parsed.profiles)) {
      if (PROFILE_NAME_RE.test(name) && name !== AUTO_PROFILE && isRecord(value)) profiles[name] = cleanProfile(value)
    }
    const active = typeof parsed.activeProfile === 'string' ? parsed.activeProfile.trim() : ''
    return { profiles, legacy: false, ...(active && profiles[active] ? { activeProfile: active } : {}) }
  }
  // Legacy flat file: expose it as one profile named after its host and keep using it as active.
  const flat = cleanProfile(parsed)
  if (!hasProfileFields(flat)) return { profiles: {}, legacy: true }
  const name = defaultProfileName(flat.host ?? DEFAULT_HOST)
  return { activeProfile: name, profiles: { [name]: flat }, legacy: true }
}

/** Atomically write `data` as JSON with owner-only permissions (dir 0700, file 0600): it may hold session tokens. */
function writeSecretJson(path: string, data: unknown) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, path)
    chmodSync(path, 0o600)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

/**
 * Persist the profiles format. The active profile is also mirrored as top-level flat fields so
 * older `biu` builds that only understand the legacy shape keep working against the same file.
 */
export function writeCliConfigFile(path: string, file: Pick<CliConfigFile, 'activeProfile' | 'profiles'>) {
  const active = file.activeProfile && file.profiles[file.activeProfile] ? file.activeProfile : undefined
  const mirror = active ? cleanProfile(file.profiles[active]) : {}
  writeSecretJson(path, {
    ...mirror,
    version: 2,
    ...(active ? { activeProfile: active } : {}),
    profiles: file.profiles,
  })
}

/** Active profile of the stored file (`{}` when none). Kept for API compatibility. */
export function readStoredConfig(path: string): StoredProfile {
  const file = readCliConfigFile(path)
  return file.activeProfile ? (file.profiles[file.activeProfile] ?? {}) : {}
}

/** Legacy writer: replace the active profile (or a new one named after its host) with `config`. */
export function writeStoredConfig(path: string, config: StoredProfile) {
  const file = readCliConfigFile(path)
  const name = file.activeProfile ?? defaultProfileName(config.host ?? DEFAULT_HOST)
  writeCliConfigFile(path, { activeProfile: name, profiles: { ...file.profiles, [name]: cleanProfile(config) } })
}

function applyPatch(base: StoredProfile, patch: Partial<StoredProfile>, remove: Array<keyof StoredProfile>): StoredProfile {
  const next: StoredProfile = { ...base, ...patch, savedAt: Date.now() }
  for (const key of remove) delete next[key]
  for (const key of Object.keys(next) as Array<keyof StoredProfile>) {
    if (next[key] === undefined || next[key] === '') delete next[key]
  }
  return next
}

/**
 * Patch one saved profile without touching the others. Defaults to the active profile (or a new
 * profile named after the patched host). `activate` makes it the active profile.
 */
export function saveProfile(
  path: string,
  name: string | undefined,
  patch: Partial<StoredProfile>,
  opts: { remove?: Array<keyof StoredProfile>; activate?: boolean } = {},
): { name: string; profile: StoredProfile } {
  const file = readCliConfigFile(path)
  const target = name || file.activeProfile || defaultProfileName(patch.host ?? DEFAULT_HOST)
  if (!isValidProfileName(target)) throw new Error(`invalid profile name "${target}"`)
  const profile = applyPatch(file.profiles[target] ?? {}, patch, opts.remove ?? [])
  const activeProfile = opts.activate || !file.activeProfile ? target : file.activeProfile
  writeCliConfigFile(path, { activeProfile, profiles: { ...file.profiles, [target]: profile } })
  return { name: target, profile }
}

/** Legacy helper: patch the active profile. */
export function updateStoredConfig(path: string, patch: Partial<StoredProfile>, remove: Array<keyof StoredProfile> = []) {
  return saveProfile(path, undefined, patch, { remove }).profile
}

/** Switch the active profile (`undefined` → auto-discovery). Returns the updated file view. */
export function setActiveProfile(path: string, name: string | undefined): CliConfigFile {
  const file = readCliConfigFile(path)
  if (name !== undefined && !file.profiles[name]) throw new Error(`unknown profile "${name}"`)
  writeCliConfigFile(path, { activeProfile: name, profiles: file.profiles })
  return readCliConfigFile(path)
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

/** Read `~/.biu/desktop-runtime.json`; only returns a record whose pid is alive and host is http(s). */
export function readDesktopRuntime(path: string, isPidAlive: (pid: number) => boolean = defaultIsPidAlive): DesktopRuntimeInfo | null {
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (!isRecord(parsed)) return null
    const pid = parsed.pid
    const rawHost = typeof parsed.host === 'string' ? parsed.host.trim() : ''
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || !/^https?:\/\//i.test(rawHost)) return null
    if (!isPidAlive(pid)) return null
    return {
      pid,
      host: normalizeHost(rawHost),
      ...(typeof parsed.port === 'number' ? { port: parsed.port } : {}),
      ...(typeof parsed.updatedAt === 'number' ? { updatedAt: parsed.updatedAt } : {}),
      path,
    }
  } catch {
    return null
  }
}

function pick(
  flag: string | undefined,
  envValues: Array<string | undefined>,
  file: string | undefined,
): { value: string; source: ConfigSource } {
  if (flag !== undefined && flag.trim() !== '') return { value: flag.trim(), source: 'flag' }
  for (const value of envValues) {
    if (value !== undefined && value.trim() !== '') return { value: value.trim(), source: 'env' }
  }
  if (file !== undefined && String(file).trim() !== '') return { value: String(file).trim(), source: 'file' }
  return { value: '', source: 'none' }
}

/**
 * Resolution order per key: CLI flags > env (`BIU_HOST_URL`/`BIU_URL`, `BIU_TOKEN`, `BIU_WORKSPACE_ID`)
 * > saved profile in `~/.biu/cli.json` (`--profile` > `BIU_CLI_PROFILE` > `activeProfile`)
 * > live `~/.biu/desktop-runtime.json` (host only) > `DEFAULT_HOST`.
 *
 * A saved token is never sent to a host it was not saved for: when the host is overridden by a flag
 * or env var (and no profile was named explicitly), the profile whose host matches is used instead.
 */
export function resolveConfig(overrides: ConfigOverrides, env: Env, homeDir: string, deps: ResolveDeps = {}): ResolvedConfig {
  const path = configPath(homeDir, env)
  const file = readCliConfigFile(path)
  const runtimePath = desktopRuntimePath(homeDir, env)
  const runtime = readDesktopRuntime(runtimePath, deps.isPidAlive)

  const flagProfile = overrides.profile?.trim()
  const envProfile = env.BIU_CLI_PROFILE?.trim()
  let profileSource: ProfileSource = flagProfile ? 'flag' : envProfile ? 'env' : file.activeProfile ? 'file' : 'none'
  const requested = flagProfile || envProfile || file.activeProfile || ''
  const profileMissing = Boolean(requested && requested !== AUTO_PROFILE && !file.profiles[requested])
  let profile = requested && requested !== AUTO_PROFILE && file.profiles[requested] ? requested : ''
  let stored: StoredProfile = profile ? file.profiles[profile]! : {}

  // Bind saved credentials to the host they were saved for. When the effective host comes from a
  // flag/env override (or from desktop auto-discovery while no profile is active), use the saved
  // profile whose host matches instead of leaking another host's token.
  const explicitProfile = Boolean(flagProfile || envProfile)
  const hostOverride = [overrides.host, env.BIU_HOST_URL, env.BIU_URL].find((value) => value !== undefined && value.trim() !== '')
  const boundHost = hostOverride ?? (!profile && !explicitProfile ? runtime?.host : undefined)
  const storedMatches = stored.host ? sameHost(stored.host, boundHost) : hasProfileFields(stored)
  let matchedViaRuntime = false
  if (boundHost && !explicitProfile && !storedMatches) {
    const match =
      (file.activeProfile && sameHost(file.profiles[file.activeProfile]?.host, boundHost)
        ? ([file.activeProfile, file.profiles[file.activeProfile]!] as const)
        : undefined) ?? Object.entries(file.profiles).find(([, value]) => sameHost(value.host, boundHost))
    profile = match?.[0] ?? ''
    stored = match?.[1] ?? {}
    profileSource = match ? 'file' : 'none'
    matchedViaRuntime = !hostOverride && Boolean(match)
  }

  const host = pick(overrides.host, [env.BIU_HOST_URL, env.BIU_URL], stored.host)
  const token = pick(overrides.token, [env.BIU_TOKEN], stored.token)
  const workspace = pick(overrides.workspace, [env.BIU_WORKSPACE_ID], stored.workspaceId)

  let resolvedHost: string
  let hostSource: ConfigSource
  if (host.value && !matchedViaRuntime) {
    resolvedHost = normalizeHost(host.value)
    hostSource = host.source
  } else if (runtime) {
    resolvedHost = runtime.host
    hostSource = 'desktop-runtime'
  } else {
    resolvedHost = DEFAULT_HOST
    hostSource = 'default'
  }

  return {
    host: resolvedHost,
    token: token.value,
    workspaceId: workspace.value,
    configPath: path,
    sources: { host: hostSource, token: token.source, workspaceId: workspace.source },
    stored,
    profile,
    profileSource: profile ? profileSource : flagProfile ? 'flag' : envProfile ? 'env' : 'none',
    profileMissing,
    ...(file.activeProfile ? { activeProfile: file.activeProfile } : {}),
    profiles: file.profiles,
    runtime,
    runtimePath,
  }
}

export function maskToken(token: string): string {
  if (!token) return ''
  if (token.length <= 10) return `${token.slice(0, 2)}…`
  return `${token.slice(0, 6)}…${token.slice(-4)}`
}
