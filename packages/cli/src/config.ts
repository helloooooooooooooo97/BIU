import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const DEFAULT_HOST = 'http://127.0.0.1:3141'

export type ConfigSource = 'flag' | 'env' | 'file' | 'default' | 'none'

export interface StoredConfig {
  host?: string
  token?: string
  workspaceId?: string
  account?: { id?: string; name?: string; email?: string }
  savedAt?: number
}

export interface ResolvedConfig {
  host: string
  token: string
  workspaceId: string
  configPath: string
  sources: { host: ConfigSource; token: ConfigSource; workspaceId: ConfigSource }
  stored: StoredConfig
}

export interface ConfigOverrides {
  host?: string
  token?: string
  workspace?: string
}

export function configPath(homeDir: string, env: Record<string, string | undefined> = {}): string {
  const explicit = env.BIU_CLI_CONFIG?.trim()
  if (explicit) return explicit
  return join(homeDir, '.biu', 'cli.json')
}

export function normalizeHost(raw: string): string {
  let value = raw.trim()
  if (!value) return DEFAULT_HOST
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `http://${value}`
  if (/^wss?:\/\//i.test(value)) value = value.replace(/^ws/i, 'http')
  return value.replace(/\/+$/, '')
}

export function readStoredConfig(path: string): StoredConfig {
  if (!existsSync(path)) return {}
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as StoredConfig
  } catch {
    return {}
  }
}

/** Atomically persist the CLI config with owner-only permissions (dir 0700, file 0600): it may hold a session token. */
export function writeStoredConfig(path: string, config: StoredConfig) {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
  chmodSync(path, 0o600)
}

export function updateStoredConfig(path: string, patch: Partial<StoredConfig>, remove: Array<keyof StoredConfig> = []) {
  const next: StoredConfig = { ...readStoredConfig(path), ...patch, savedAt: Date.now() }
  for (const key of remove) delete next[key]
  for (const key of Object.keys(next) as Array<keyof StoredConfig>) {
    if (next[key] === undefined || next[key] === '') delete next[key]
  }
  writeStoredConfig(path, next)
  return next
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

/** Resolution order: CLI flags > env (`BIU_HOST_URL`/`BIU_URL`, `BIU_TOKEN`, `BIU_WORKSPACE_ID`) > `~/.biu/cli.json` > defaults. */
export function resolveConfig(
  overrides: ConfigOverrides,
  env: Record<string, string | undefined>,
  homeDir: string,
): ResolvedConfig {
  const path = configPath(homeDir, env)
  const stored = readStoredConfig(path)
  const host = pick(overrides.host, [env.BIU_HOST_URL, env.BIU_URL], stored.host)
  const token = pick(overrides.token, [env.BIU_TOKEN], stored.token)
  const workspace = pick(overrides.workspace, [env.BIU_WORKSPACE_ID], stored.workspaceId)
  return {
    host: host.value ? normalizeHost(host.value) : DEFAULT_HOST,
    token: token.value,
    workspaceId: workspace.value,
    configPath: path,
    sources: {
      host: host.value ? host.source : 'default',
      token: token.source,
      workspaceId: workspace.source,
    },
    stored,
  }
}

export function maskToken(token: string): string {
  if (!token) return ''
  if (token.length <= 10) return `${token.slice(0, 2)}…`
  return `${token.slice(0, 6)}…${token.slice(-4)}`
}
