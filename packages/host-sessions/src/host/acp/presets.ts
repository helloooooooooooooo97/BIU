import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { formatAcpCommandLine, type SessionAcpConfig } from '@biu/types/session'

export interface AcpPresetDef {
  id: string
  label: string
  shortLabel: string
  command: string
  args: string[]
  /** 本机原生 CLI 可执行名候选（用于区分原生已安装 vs 仅 npx 临时拉起） */
  nativeBinaries?: readonly string[]
  /** 原生 CLI 未全局安装时的兜底启动命令（例如 Gemini CLI 走 npx -y @google/gemini-cli --acp） */
  fallbackCommand?: string
  fallbackArgs?: readonly string[]
  /** 引导用户的安装命令（未安装时前端一键复制） */
  installCommand?: string
  note: string
}

export interface AcpPresetStatus {
  id: string
  label: string
  shortLabel: string
  command: string
  args: string[]
  note: string
  commandLine: string
  available: boolean
  installedNative: boolean
  viaNpx: boolean
  installCommand?: string
  resolvedPath?: string
}

export const ACP_PRESETS: readonly AcpPresetDef[] = [
  {
    id: 'gemini',
    label: 'Gemini CLI',
    shortLabel: 'Gemini',
    command: 'gemini',
    args: ['--acp'],
    nativeBinaries: ['gemini'],
    fallbackCommand: 'npx',
    fallbackArgs: ['-y', '@google/gemini-cli', '--acp'],
    installCommand: 'npm i -g @google/gemini-cli',
    note: 'Google Gemini CLI 原生 ACP 协议（未全局安装时可自动通过 npx 拉起）',
  },
  {
    id: 'claude-code',
    label: 'Claude Code',
    shortLabel: 'Claude Code',
    command: 'npx',
    args: ['-y', '@zed-industries/claude-code-acp'],
    nativeBinaries: ['claude'],
    installCommand: 'npm i -g @anthropic-ai/claude-code',
    note: 'Anthropic Claude Code ACP 适配器（复用本机 claude 登录态）',
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    shortLabel: 'Codex',
    command: 'npx',
    args: ['-y', '@zed-industries/codex-acp'],
    nativeBinaries: ['codex'],
    installCommand: 'npm i -g @openai/codex',
    note: 'OpenAI Codex ACP 适配器（复用本机 codex 登录态）',
  },
  {
    id: 'cursor',
    label: 'Cursor CLI',
    shortLabel: 'Cursor',
    command: 'cursor-agent',
    args: ['acp'],
    nativeBinaries: ['cursor-agent', 'agent'],
    installCommand: 'curl https://cursor.com/install -fsS | bash',
    note: 'Cursor Agent CLI 原生 ACP 协议（支持 cursor-agent acp / agent acp）',
  },
  {
    id: 'agy',
    label: 'Antigravity CLI',
    shortLabel: 'Antigravity',
    command: 'agy',
    args: ['acp'],
    nativeBinaries: ['agy'],
    installCommand: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    note: 'Google Antigravity CLI 原生 ACP 协议（安装后运行 agy acp --login 登录即可）',
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    shortLabel: 'OpenCode',
    command: 'opencode',
    args: ['acp'],
    nativeBinaries: ['opencode'],
    installCommand: 'curl -fsSL https://opencode.ai/install | bash',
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
  if (base === 'cursor-agent') return 'cursor'
  const joined = `${base} ${args.join(' ')}`.toLowerCase()
  if (base === 'agent' && /\bacp\b/.test(joined)) return 'cursor'
  if (joined.includes('cursor-agent')) return 'cursor'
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

/** Inherited BIU CLI credential/context env keys scrubbed from every ACP subprocess before injecting scoped values. */
export const ACP_SCRUBBED_BIU_ENV_KEYS = [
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
 * 桌面/Electron 启动时 macOS/Linux 的 PATH 往往缺少 ~/.local/bin、Homebrew、nvm/Node 与常见工具目录。
 * 这里补齐标准用户路径，确保 gemini / agy / opencode / npx 等本机 CLI 能稳定找到。
 * 同时剥离宿主进程继承的 BIU_* 凭证环境变量，防止越权泄露到 ACP 子进程或模型探测进程。
 */
export function buildAcpProcessEnv(
  extraEnv?: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  for (const key of ACP_SCRUBBED_BIU_ENV_KEYS) {
    delete env[key]
  }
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
    join(home, '.gemini', 'bin'),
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

const PRESET_AVAILABILITY_CACHE_TTL_MS = 20_000
const availabilityCache = new Map<string, { expiresAt: number; presets: AcpPresetStatus[] }>()
const inflightAvailability = new Map<string, Promise<AcpPresetStatus[]>>()

function clonePresetStatuses(list: readonly AcpPresetStatus[]): AcpPresetStatus[] {
  return list.map((item) => ({ ...item, args: [...item.args] }))
}

export function resetAcpPresetsCache(): void {
  availabilityCache.clear()
  inflightAvailability.clear()
}

export async function listAcpPresetsWithAvailability(
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<AcpPresetStatus[]> {
  const env = buildAcpProcessEnv(undefined, baseEnv)
  const cacheKey = `${process.platform}\0${String(env.PATH ?? '')}`
  const now = Date.now()
  const cached = availabilityCache.get(cacheKey)
  if (cached && cached.expiresAt > now) {
    return clonePresetStatuses(cached.presets)
  }
  const inflight = inflightAvailability.get(cacheKey)
  if (inflight) {
    return clonePresetStatuses(await inflight)
  }

  const scan = (async (): Promise<AcpPresetStatus[]> => {
    const resolvedByBin = new Map<string, Promise<string | undefined>>()
    const resolveCached = (bin: string): Promise<string | undefined> => {
      const hit = resolvedByBin.get(bin)
      if (hit) return hit
      const pending = resolveAcpBinaryPath(bin, env)
      resolvedByBin.set(bin, pending)
      return pending
    }

    const list = await Promise.all(
      ACP_PRESETS.map(async (preset) => {
        const candidates = preset.nativeBinaries?.length ? preset.nativeBinaries : [preset.command]
        let nativeBinary: string | undefined
        let nativePath: string | undefined
        for (const bin of candidates) {
          const hit = await resolveCached(bin)
          if (hit) {
            nativeBinary = bin
            nativePath = hit
            break
          }
        }

        let command = preset.command
        let args = [...preset.args]
        let resolvedPath: string | undefined
        let viaNpx = preset.command === 'npx'

        if (preset.command === 'npx') {
          resolvedPath = await resolveCached('npx')
        } else if (nativeBinary && nativePath) {
          command = nativeBinary
          resolvedPath = nativePath
          viaNpx = false
        } else if (preset.fallbackCommand) {
          const fallbackPath = await resolveCached(preset.fallbackCommand)
          if (fallbackPath) {
            command = preset.fallbackCommand
            args = [...(preset.fallbackArgs ?? [])]
            resolvedPath = fallbackPath
            viaNpx = preset.fallbackCommand === 'npx'
          }
        } else {
          resolvedPath = await resolveCached(preset.command)
        }

        const installedNative = Boolean(nativePath)
        const available = Boolean(resolvedPath)
        return {
          id: preset.id,
          label: preset.label,
          shortLabel: preset.shortLabel,
          command,
          args,
          note: preset.note,
          commandLine: formatAcpCommandLine({ command, args }),
          available,
          installedNative,
          viaNpx,
          ...(preset.installCommand ? { installCommand: preset.installCommand } : {}),
          ...(resolvedPath ? { resolvedPath } : {}),
        }
      }),
    )
    availabilityCache.set(cacheKey, {
      expiresAt: Date.now() + PRESET_AVAILABILITY_CACHE_TTL_MS,
      presets: list,
    })
    return list
  })().finally(() => {
    if (inflightAvailability.get(cacheKey) === scan) {
      inflightAvailability.delete(cacheKey)
    }
  })

  inflightAvailability.set(cacheKey, scan)
  return clonePresetStatuses(await scan)
}
