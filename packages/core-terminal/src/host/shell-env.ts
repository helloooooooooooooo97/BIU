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
  const merged = buildAcpProcessEnv(extraEnv, baseEnv)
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
