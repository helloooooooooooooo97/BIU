import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { formatAcpCommandLine, type SessionAcpConfig } from '@biu/types/session'

export interface AcpPresetDef {
  id: string
  label: string
  command: string
  args: string[]
  note: string
}

export interface AcpPresetStatus extends AcpPresetDef {
  commandLine: string
  available: boolean
  resolvedPath?: string
}

export const ACP_PRESETS: readonly AcpPresetDef[] = [
  {
    id: 'gemini',
    label: 'Gemini CLI (ACP)',
    command: 'gemini',
    args: ['--acp'],
    note: 'Google Gemini CLI 原生 ACP 协议（需安装 @google/gemini-cli；未全局安装也可改用 npx -y @google/gemini-cli --acp）',
  },
  {
    id: 'agy',
    label: 'Antigravity CLI (agy)',
    command: 'agy',
    args: ['acp'],
    note: 'Google Antigravity CLI 原生 ACP 协议（需本机已安装并登录 agy）',
  },
  {
    id: 'claude-code',
    label: 'Claude Code (ACP)',
    command: 'npx',
    args: ['-y', '@zed-industries/claude-code-acp'],
    note: 'Anthropic Claude Code ACP 适配器（复用本机 claude 登录态）',
  },
  {
    id: 'codex',
    label: 'Codex CLI (ACP)',
    command: 'npx',
    args: ['-y', '@zed-industries/codex-acp'],
    note: 'OpenAI Codex ACP 适配器（复用本机 codex 登录态）',
  },
  {
    id: 'opencode',
    label: 'OpenCode (ACP)',
    command: 'opencode',
    args: ['acp'],
    note: 'OpenCode 原生 ACP 协议',
  },
]

export function findAcpPreset(id?: string | null): AcpPresetDef | undefined {
  const key = String(id ?? '').trim().toLowerCase()
  if (!key) return undefined
  return ACP_PRESETS.find((item) => item.id === key)
}

export function inferAcpPreset(command: string, args: readonly string[] = []): string | undefined {
  const base = command.trim().split(/[\\/]/).pop()?.toLowerCase() ?? ''
  if (base === 'agy' || base === 'antigravity') return 'agy'
  if (base === 'opencode') return 'opencode'
  if (base === 'gemini') return 'gemini'
  const joined = `${base} ${args.join(' ')}`.toLowerCase()
  if (joined.includes('@google/gemini-cli') || joined.includes('gemini-cli')) return 'gemini'
  if (joined.includes('claude-code-acp')) return 'claude-code'
  if (joined.includes('codex-acp')) return 'codex'
  return undefined
}

export function buildAcpConfigFromPreset(presetId: string): SessionAcpConfig | null {
  const preset = findAcpPreset(presetId)
  if (!preset) return null
  return {
    preset: preset.id,
    command: preset.command,
    args: [...preset.args],
  }
}

/**
 * 桌面/Electron 启动时 macOS/Linux 的 PATH 往往缺少 ~/.local/bin、Homebrew、nvm/Node 与常见工具目录。
 * 这里补齐标准用户路径，确保 gemini / agy / opencode / npx 等本机 CLI 能稳定找到。
 */
export function buildAcpProcessEnv(
  extraEnv?: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (k.trim()) env[k] = v
    }
  }
  const home = homedir()
  const execDir = process.execPath ? dirname(process.execPath) : ''
  const extraDirs = [
    ...(execDir ? [execDir] : []),
    join(home, '.local', 'bin'),
    join(home, '.gemini', 'antigravity', 'bin'),
    join(home, '.antigravity', 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.pnpm'),
    join(home, 'Library', 'pnpm'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]
  const current = String(env.PATH ?? '')
    .split(delimiter)
    .map((item) => item.trim())
    .filter(Boolean)
  const merged = [...new Set([...current, ...extraDirs])]
  env.PATH = merged.join(delimiter)
  return env
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    await access(filePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

export async function resolveAcpBinaryPath(
  command: string,
  env: NodeJS.ProcessEnv = buildAcpProcessEnv(),
): Promise<string | undefined> {
  const trimmed = command.trim()
  if (!trimmed) return undefined
  if (isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    return (await isExecutableFile(trimmed)) ? trimmed : undefined
  }
  const pathVal = String(env.PATH ?? '')
  const dirs = pathVal.split(delimiter).filter(Boolean)
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, trimmed + ext)
      if (await isExecutableFile(candidate)) return candidate
    }
  }
  return undefined
}

export async function listAcpPresetsWithAvailability(
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<AcpPresetStatus[]> {
  const env = buildAcpProcessEnv(undefined, baseEnv)
  return Promise.all(
    ACP_PRESETS.map(async (preset) => {
      const resolvedPath = await resolveAcpBinaryPath(preset.command, env)
      return {
        ...preset,
        commandLine: formatAcpCommandLine(preset),
        available: Boolean(resolvedPath),
        ...(resolvedPath ? { resolvedPath } : {}),
      }
    }),
  )
}
