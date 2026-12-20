import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename } from 'node:path'
import { buildAcpProcessEnv } from '@biu/host-sessions/acp'

export interface ResolvedShellCommand {
  file: string
  args: string[]
  name: string
}

export interface TerminalMcpEndpoint {
  url: string
  token: string
  workspaceId?: string
}

/**
 * BIU CLI connection target injected into built-in terminal PTYs so `biu` inside the terminal
 * talks to the workspace the user is looking at (local desktop host or linked cloud origin).
 * Lives only in the spawned PTY `env`: never logged, never part of session summaries, never on disk.
 */
export interface TerminalBiuCliTarget {
  hostUrl: string
  token?: string
  workspaceId?: string
  mode?: 'local' | 'cloud'
  /** Optional identity context; injected as `BIU_AGENT_ID` / `BIU_TERMINAL_ID` / `BIU_CLI_ID` when present. */
  agentId?: string
  terminalId?: string
  cliId?: string
}

/** Credential-bearing BIU CLI env keys; inherited host values are scrubbed from every PTY env. */
export const BIU_CLI_ENV_KEYS = [
  'BIU_HOST_URL',
  'BIU_URL',
  'BIU_TOKEN',
  'BIU_WORKSPACE_ID',
  'BIU_CLI_PROFILE',
  'BIU_AGENT_ID',
  'BIU_TERMINAL_ID',
  'BIU_CLI_ID',
] as const

/**
 * Per-session identity so CLI hooks / sidecar sync know which BIU agent + terminal a PTY belongs to.
 * Inherited host values are always scrubbed (see BIU_CLI_ENV_KEYS); only these resolved values reach the PTY.
 */
export function buildBiuTerminalContextEnv(ctx?: null | {
  agentId?: string | null
  terminalId?: string | null
  cliId?: string | null
}): Record<string, string> {
  const env: Record<string, string> = {}
  const agentId = ctx?.agentId?.trim()
  if (agentId) env.BIU_AGENT_ID = agentId
  const terminalId = ctx?.terminalId?.trim()
  if (terminalId) env.BIU_TERMINAL_ID = terminalId
  const cliId = ctx?.cliId?.trim()
  if (cliId) env.BIU_CLI_ID = cliId
  return env
}

/** Accept only absolute `http(s)://` origins without embedded credentials; returns the normalized origin or null. */
export function normalizeBiuHostUrl(raw?: string | null): string | null {
  const value = String(raw ?? '').trim()
  if (!value) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username || url.password || !url.hostname) return null
  const path = url.pathname.replace(/\/+$/, '')
  return `${url.protocol}//${url.host}${path}`
}

export function buildBiuCliEnv(target?: TerminalBiuCliTarget | null): Record<string, string> {
  const env: Record<string, string> = {}
  const hostUrl = normalizeBiuHostUrl(target?.hostUrl)
  if (!hostUrl) {
    Object.assign(env, buildBiuTerminalContextEnv(target))
    return env
  }
  env.BIU_HOST_URL = hostUrl
  const token = target?.token?.trim()
  if (token) env.BIU_TOKEN = token
  const workspaceId = target?.workspaceId?.trim()
  if (workspaceId) env.BIU_WORKSPACE_ID = workspaceId
  Object.assign(env, buildBiuTerminalContextEnv(target))
  return env
}

export function buildBiuMcpEnv(
  endpoint?: TerminalMcpEndpoint | null,
  mcpConfigPath?: string | null,
): Record<string, string> {
  const env: Record<string, string> = {}
  const url = endpoint?.url?.trim()
  const token = endpoint?.token?.trim()
  if (url && token) {
    env.BIU_MCP_URL = url
    env.BIU_MCP_TOKEN = token
    const wsId = endpoint?.workspaceId?.trim()
    if (wsId) {
      env.BIU_WORKSPACE_ID = wsId
    }
  }
  const configPath = mcpConfigPath?.trim()
  if (configPath) {
    env.BIU_MCP_CONFIG_PATH = configPath
  }
  return env
}

export function resolveDefaultShell(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedShellCommand {
  if (platform === 'win32') {
    const comspec = env.COMSPEC?.trim() || 'powershell.exe'
    return {
      file: comspec,
      args: [],
      name: basename(comspec),
    }
  }

  const candidates = [env.SHELL?.trim(), platform === 'darwin' ? '/bin/zsh' : '/bin/bash', '/bin/zsh', '/bin/bash', '/bin/sh'].filter(
    (item): item is string => Boolean(item),
  )

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const shellName = basename(candidate).toLowerCase()
      const args = shellName === 'zsh' || shellName === 'bash' || shellName === 'fish' ? ['-l'] : []
      return {
        file: candidate,
        args,
        name: basename(candidate),
      }
    }
  }

  return {
    file: '/bin/sh',
    args: [],
    name: 'sh',
  }
}

export function resolveSafeCwd(requested?: string | null): string {
  const trimmed = String(requested ?? '').trim()
  if (trimmed) {
    try {
      if (existsSync(trimmed) && statSync(trimmed).isDirectory()) {
        return trimmed
      }
    } catch {
      /* fall through to home */
    }
  }
  const home = homedir()
  if (home && existsSync(home)) {
    return home
  }
  return process.cwd()
}

export function buildTerminalEnv(
  extraEnv?: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  // Never let the host process's own BIU CLI credentials leak into user terminals: the only
  // BIU_* connection values a PTY sees are the ones resolved for this session (via extraEnv).
  const scrubbedBase: NodeJS.ProcessEnv = { ...baseEnv }
  for (const key of BIU_CLI_ENV_KEYS) delete scrubbedBase[key]
  const merged = buildAcpProcessEnv(extraEnv, scrubbedBase)
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(merged)) {
    if (typeof value === 'string') {
      env[key] = value
    }
  }
  env.TERM = env.TERM && env.TERM !== 'dumb' ? env.TERM : 'xterm-256color'
  env.COLORTERM = env.COLORTERM || 'truecolor'
  if (!env.LANG && process.platform !== 'win32') {
    env.LANG = 'en_US.UTF-8'
  }
  // Avoid leaking parent agent-session sentinel variables into fresh user terminals.
  delete env.CLAUDECODE
  delete env.CLAUDE_CODE_ENTRYPOINT
  return env
}
