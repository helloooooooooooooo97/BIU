import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import {
  formatAcpCommandLine,
  type AcpPresetAuthStatus,
  type SessionAcpConfig,
} from '@biu/types/session'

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
  installed: boolean
  authenticated: boolean
  status: AcpPresetAuthStatus
  authStatus: AcpPresetAuthStatus
  installedNative: boolean
  viaNpx: boolean
  installCommand?: string
  resolvedPath?: string
}

export type KeychainLookupResult = 'found' | 'not_found' | 'unknown'

export interface AcpAuthProbeDeps {
  platform?: NodeJS.Platform
  checkKeychain?: (service: string, account?: string) => Promise<KeychainLookupResult>
  runCommand?: (
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
  ) => Promise<{ code: number | null; stdout: string } | null>
}

export interface AcpAuthProbeResult {
  authenticated: boolean
  /** 静态诊断标签（不含任何密钥/token/路径敏感内容） */
  reason: string
}

export interface ListAcpPresetsOptions {
  authProbeDeps?: AcpAuthProbeDeps
  /** Fresh TTL in ms for SWR availability cache (default 120_000). */
  ttlMs?: number
  /** Explicitly enable/disable availability caching (defaults to true unless custom authProbeDeps is passed). */
  useCache?: boolean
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

const BINARY_PATH_CACHE_TTL_MS = 120_000
const MAX_BINARY_PATH_CACHE_ENTRIES = 256
const binaryPathCache = new Map<string, { path: string | undefined; expiresAt: number }>()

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
  const isPathLike = isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')
  const pathVal = String(env.PATH ?? '')
  const cacheKey = isPathLike
    ? `${process.platform}\0abs\0${trimmed}`
    : `${process.platform}\0${trimmed}\0${pathVal}`
  const now = Date.now()
  const cached = binaryPathCache.get(cacheKey)
  if (cached && cached.expiresAt > now) {
    return cached.path
  }

  let resolved: string | undefined
  if (isPathLike) {
    resolved = (await isExecutableFile(trimmed)) ? trimmed : undefined
  } else {
    const dirs = pathVal.split(delimiter).filter(Boolean)
    const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
    outer: for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = join(dir, trimmed + ext)
        if (await isExecutableFile(candidate)) {
          resolved = candidate
          break outer
        }
      }
    }
  }

  if (binaryPathCache.size >= MAX_BINARY_PATH_CACHE_ENTRIES) {
    const oldestKey = binaryPathCache.keys().next().value
    if (oldestKey !== undefined) binaryPathCache.delete(oldestKey)
  }
  binaryPathCache.set(cacheKey, { path: resolved, expiresAt: now + BINARY_PATH_CACHE_TTL_MS })
  return resolved
}

const AUTH_COMMAND_TIMEOUT_MS = 2_000
const AUTH_KEYCHAIN_TIMEOUT_MS = 1_500
const AUTH_STDOUT_MAX_BYTES = 64 * 1024

const AUTH_PRESENCE_CACHE_ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'GEMINI_CLI_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
] as const

const AUTH_SECRET_CACHE_ENV_KEYS = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'CURSOR_API_KEY',
  'CURSOR_AUTH_TOKEN',
  'AGY_API_KEY',
  'ANTIGRAVITY_API_KEY',
  'OPENCODE_API_KEY',
] as const

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function hasAnyEnv(env: NodeJS.ProcessEnv, keys: readonly string[]): boolean {
  return keys.some((key) => isNonEmptyString(env[key]))
}

function resolveEnvHome(env: NodeJS.ProcessEnv): string {
  const fromEnv = env.HOME?.trim() || env.USERPROFILE?.trim()
  return fromEnv || homedir()
}

async function readJsonObject(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function runAuthCommandDefault(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string } | null> {
  return new Promise((resolve) => {
    let settled = false
    let stdout = ''
    let timer: ReturnType<typeof setTimeout> | null = null
    let child: ReturnType<typeof spawn> | null = null
    const finish = (result: { code: number | null; stdout: string } | null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(result)
    }

    try {
      child = spawn(command, [...args], {
        env,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      })
    } catch {
      finish(null)
      return
    }

    timer = setTimeout(() => {
      try {
        child?.kill('SIGKILL')
      } catch {
        /* ignore kill errors */
      }
      finish(null)
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length >= AUTH_STDOUT_MAX_BYTES) return
      stdout += chunk.toString('utf8').slice(0, AUTH_STDOUT_MAX_BYTES - stdout.length)
    })
    child.on('error', () => finish(null))
    child.on('close', (code) => finish({ code, stdout }))
  })
}

async function checkMacKeychainDefault(
  service: string,
  account?: string,
  env: NodeJS.ProcessEnv = buildAcpProcessEnv(),
): Promise<KeychainLookupResult> {
  // Never pass `-w`: only check metadata existence so keychain secrets never enter process memory.
  const args = ['find-generic-password', '-s', service, ...(account ? ['-a', account] : [])]
  const res = await runAuthCommandDefault('security', args, env, AUTH_KEYCHAIN_TIMEOUT_MS)
  if (!res) return 'unknown'
  if (res.code === 0) return 'found'
  if (res.code === 44) return 'not_found'
  return 'unknown'
}

function hasObjectNonEmptyString(obj: Record<string, unknown> | null, keys: readonly string[]): boolean {
  if (!obj) return false
  return keys.some((key) => isNonEmptyString(obj[key]))
}

function hasOpenCodeAuthEntry(obj: Record<string, unknown> | null): boolean {
  if (!obj) return false
  for (const val of Object.values(obj)) {
    if (isNonEmptyString(val)) return true
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      if (hasObjectNonEmptyString(val as Record<string, unknown>, ['key', 'access', 'refresh', 'token', 'apiKey', 'api_key'])) {
        return true
      }
    }
  }
  return false
}

function hasCursorAuthInfo(obj: Record<string, unknown> | null): boolean {
  const authInfo = obj?.authInfo
  if (!authInfo || typeof authInfo !== 'object' || Array.isArray(authInfo)) return false
  const info = authInfo as Record<string, unknown>
  return (
    isNonEmptyString(info.authId) ||
    isNonEmptyString(info.email) ||
    (typeof info.userId === 'number' && Number.isFinite(info.userId) && info.userId > 0) ||
    isNonEmptyString(info.userId)
  )
}

export function resolveAcpPresetStatus(installed: boolean, authenticated: boolean): AcpPresetAuthStatus {
  if (!installed) return 'not_installed'
  return authenticated ? 'ready' : 'unauthenticated'
}

/**
 * 探测已安装 CLI 的登录态（仅返回布尔结果与静态原因码，严禁读取或返回任何密钥/token 明文）。
 * 未知 preset 采用保守策略返回 authenticated: true，避免将未知自定义命令误标为「未登录」。
 */
export async function detectAcpPresetAuth(
  presetId: string,
  opts: {
    env?: NodeJS.ProcessEnv
    nativePath?: string
    deps?: AcpAuthProbeDeps
  } = {},
): Promise<AcpAuthProbeResult> {
  const env = opts.env ?? buildAcpProcessEnv()
  const platform = opts.deps?.platform ?? process.platform
  const home = resolveEnvHome(env)
  const checkKeychain =
    opts.deps?.checkKeychain ??
    ((service: string, account?: string) => checkMacKeychainDefault(service, account, env))
  const runCommand = opts.deps?.runCommand ?? runAuthCommandDefault
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, '.config')
  const xdgData = env.XDG_DATA_HOME?.trim() || join(home, '.local', 'share')
  const id = presetId.trim().toLowerCase()

  try {
    if (id === 'gemini') {
      if (hasAnyEnv(env, ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS'])) {
        return { authenticated: true, reason: 'env' }
      }
      const geminiDirs = [...new Set([
        ...(env.GEMINI_CLI_HOME?.trim() ? [join(env.GEMINI_CLI_HOME.trim(), '.gemini')] : []),
        join(home, '.gemini'),
      ])]
      for (const dir of geminiDirs) {
        const settings = await readJsonObject(join(dir, 'settings.json'))
        const security = settings?.security as Record<string, unknown> | undefined
        const auth = security?.auth as Record<string, unknown> | undefined
        if (auth?.selectedType === 'gemini-api-key') {
          return { authenticated: false, reason: 'missing_api_key' }
        }
        const oauthCreds = await readJsonObject(join(dir, 'oauth_creds.json'))
        if (hasObjectNonEmptyString(oauthCreds, ['access_token', 'refresh_token'])) {
          return { authenticated: true, reason: 'oauth_creds' }
        }
        const accounts = await readJsonObject(join(dir, 'google_accounts.json'))
        if (isNonEmptyString(accounts?.active)) {
          return { authenticated: true, reason: 'google_account' }
        }
      }
      if (platform === 'darwin') {
        // NOTE: Keychain service "gemini" with account "antigravity" belongs to agy, NOT Gemini CLI.
        const kc = await checkKeychain('gemini-cli-oauth')
        if (kc === 'found') return { authenticated: true, reason: 'keychain' }
      }
      return { authenticated: false, reason: 'missing_credentials' }
    }

    if (id === 'claude-code') {
      if (
        hasAnyEnv(env, [
          'ANTHROPIC_API_KEY',
          'ANTHROPIC_AUTH_TOKEN',
          'CLAUDE_CODE_OAUTH_TOKEN',
          'CLAUDE_CODE_USE_BEDROCK',
          'CLAUDE_CODE_USE_VERTEX',
        ])
      ) {
        return { authenticated: true, reason: 'env' }
      }
      const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude')
      for (const credFile of [join(claudeDir, '.credentials.json'), join(claudeDir, 'credentials.json')]) {
        const creds = await readJsonObject(credFile)
        const oauth = creds?.claudeAiOauth as Record<string, unknown> | undefined
        if (
          hasObjectNonEmptyString(oauth ?? null, ['accessToken', 'refreshToken']) ||
          hasObjectNonEmptyString(creds, ['accessToken', 'access_token', 'refreshToken', 'apiKey'])
        ) {
          return { authenticated: true, reason: 'credentials_file' }
        }
      }
      const settings = await readJsonObject(join(claudeDir, 'settings.json'))
      if (isNonEmptyString(settings?.apiKeyHelper)) {
        return { authenticated: true, reason: 'api_key_helper' }
      }
      const settingsEnv = settings?.env
      if (settingsEnv && typeof settingsEnv === 'object' && !Array.isArray(settingsEnv)) {
        if (
          hasObjectNonEmptyString(settingsEnv as Record<string, unknown>, [
            'ANTHROPIC_API_KEY',
            'ANTHROPIC_AUTH_TOKEN',
            'CLAUDE_CODE_OAUTH_TOKEN',
            'CLAUDE_CODE_USE_BEDROCK',
            'CLAUDE_CODE_USE_VERTEX',
          ])
        ) {
          return { authenticated: true, reason: 'settings_env' }
        }
      }
      const claudeJson = await readJsonObject(join(home, '.claude.json'))
      const oauthAccount = claudeJson?.oauthAccount
      if (oauthAccount && typeof oauthAccount === 'object' && !Array.isArray(oauthAccount)) {
        if (hasObjectNonEmptyString(oauthAccount as Record<string, unknown>, ['emailAddress', 'accountUuid', 'organizationUuid'])) {
          return { authenticated: true, reason: 'oauth_account' }
        }
      }
      if (platform === 'darwin') {
        const kc = await checkKeychain('Claude Code-credentials')
        if (kc === 'found') return { authenticated: true, reason: 'keychain' }
      }
      if (opts.nativePath) {
        const res = await runCommand(opts.nativePath, ['auth', 'status'], env, AUTH_COMMAND_TIMEOUT_MS)
        if (res?.stdout) {
          try {
            const parsed = JSON.parse(res.stdout) as { loggedIn?: unknown }
            if (typeof parsed.loggedIn === 'boolean') {
              return { authenticated: parsed.loggedIn, reason: 'cli_status' }
            }
          } catch {
            /* ignore unparseable stdout */
          }
        }
      }
      return { authenticated: false, reason: 'missing_credentials' }
    }

    if (id === 'codex') {
      if (hasAnyEnv(env, ['OPENAI_API_KEY', 'CODEX_API_KEY'])) {
        return { authenticated: true, reason: 'env' }
      }
      const codexDir = env.CODEX_HOME?.trim() || join(home, '.codex')
      const auth = await readJsonObject(join(codexDir, 'auth.json'))
      if (isNonEmptyString(auth?.OPENAI_API_KEY)) {
        return { authenticated: true, reason: 'auth_file_key' }
      }
      const tokens = auth?.tokens
      if (tokens && typeof tokens === 'object' && !Array.isArray(tokens)) {
        if (hasObjectNonEmptyString(tokens as Record<string, unknown>, ['access_token', 'refresh_token', 'id_token'])) {
          return { authenticated: true, reason: 'auth_file_tokens' }
        }
      }
      return { authenticated: false, reason: 'missing_credentials' }
    }

    if (id === 'cursor') {
      if (hasAnyEnv(env, ['CURSOR_API_KEY', 'CURSOR_AUTH_TOKEN'])) {
        return { authenticated: true, reason: 'env' }
      }
      for (const authPath of [join(home, '.cursor', 'auth.json'), join(xdgConfig, 'cursor', 'auth.json')]) {
        const auth = await readJsonObject(authPath)
        if (hasObjectNonEmptyString(auth, ['accessToken', 'access_token', 'refreshToken', 'refresh_token', 'apiKey'])) {
          return { authenticated: true, reason: 'auth_file' }
        }
      }
      if (platform === 'darwin') {
        const kc = await checkKeychain('cursor-access-token')
        if (kc === 'found') return { authenticated: true, reason: 'keychain' }
        if (kc === 'not_found') return { authenticated: false, reason: 'keychain_not_found' }
      }
      const cliConfig = await readJsonObject(join(home, '.cursor', 'cli-config.json'))
      if (hasCursorAuthInfo(cliConfig)) {
        return { authenticated: true, reason: 'cli_config' }
      }
      return { authenticated: false, reason: 'missing_credentials' }
    }

    if (id === 'agy') {
      if (hasAnyEnv(env, ['AGY_API_KEY', 'ANTIGRAVITY_API_KEY'])) {
        return { authenticated: true, reason: 'env' }
      }
      for (const authPath of [
        join(home, '.gemini', 'antigravity-cli', 'auth.json'),
        join(home, '.gemini', 'antigravity-cli', 'credentials.json'),
        join(home, '.gemini', 'antigravity', 'auth.json'),
        join(home, '.gemini', 'antigravity', 'credentials.json'),
      ]) {
        const auth = await readJsonObject(authPath)
        if (hasObjectNonEmptyString(auth, ['access_token', 'accessToken', 'refresh_token', 'refreshToken', 'api_key', 'apiKey', 'token'])) {
          return { authenticated: true, reason: 'auth_file' }
        }
      }
      if (platform === 'darwin') {
        // NOTE: Do NOT invoke `agy login --status` because it may block/timeout on network checks.
        const kc = await checkKeychain('gemini', 'antigravity')
        if (kc === 'found') return { authenticated: true, reason: 'keychain' }
        if (kc === 'not_found') return { authenticated: false, reason: 'keychain_not_found' }
      }
      return { authenticated: false, reason: 'missing_credentials' }
    }

    if (id === 'opencode') {
      if (hasAnyEnv(env, ['OPENCODE_API_KEY'])) {
        return { authenticated: true, reason: 'env' }
      }
      for (const authPath of [join(xdgData, 'opencode', 'auth.json'), join(xdgConfig, 'opencode', 'auth.json')]) {
        const auth = await readJsonObject(authPath)
        if (hasOpenCodeAuthEntry(auth)) {
          return { authenticated: true, reason: 'auth_file' }
        }
      }
      return { authenticated: false, reason: 'missing_credentials' }
    }

    // Unknown preset command: conservatively avoid falsely labeling it as unauthenticated.
    return { authenticated: true, reason: 'unknown_preset' }
  } catch {
    return { authenticated: false, reason: 'probe_error' }
  }
}

export const PRESET_AVAILABILITY_CACHE_TTL_MS = 120_000
const availabilityCache = new Map<string, { freshUntil: number; presets: AcpPresetStatus[] }>()
const inflightAvailability = new Map<string, Promise<AcpPresetStatus[]>>()

function clonePresetStatuses(list: readonly AcpPresetStatus[]): AcpPresetStatus[] {
  return list.map((item) => ({ ...item, args: [...item.args] }))
}

function buildAvailabilityCacheKey(env: NodeJS.ProcessEnv): string {
  // Include only directory paths and secret presence bits (never raw secret values).
  const dirParts = AUTH_PRESENCE_CACHE_ENV_KEYS.map((key) => String(env[key] ?? ''))
  const presenceBits = AUTH_SECRET_CACHE_ENV_KEYS.map((key) => (isNonEmptyString(env[key]) ? '1' : '0')).join('')
  return `${process.platform}\0${String(env.PATH ?? '')}\0${dirParts.join('\0')}\0${presenceBits}`
}

export function resetAcpPresetsCache(): void {
  availabilityCache.clear()
  inflightAvailability.clear()
  binaryPathCache.clear()
}

export async function listAcpPresetsWithAvailability(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options?: ListAcpPresetsOptions,
): Promise<AcpPresetStatus[]> {
  const env = buildAcpProcessEnv(undefined, baseEnv)
  const useCache = options?.useCache ?? !options?.authProbeDeps
  const ttlMs =
    typeof options?.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs >= 0
      ? options.ttlMs
      : PRESET_AVAILABILITY_CACHE_TTL_MS
  const cacheKey = buildAvailabilityCacheKey(env)

  const startScan = (): Promise<AcpPresetStatus[]> => {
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
          const installed = installedNative
          const available = Boolean(resolvedPath)
          let authenticated = false
          if (installed) {
            try {
              const auth = await detectAcpPresetAuth(preset.id, {
                env,
                nativePath,
                deps: options?.authProbeDeps,
              })
              authenticated = auth.authenticated
            } catch {
              authenticated = false
            }
          }
          const status = resolveAcpPresetStatus(installed, authenticated)
          return {
            id: preset.id,
            label: preset.label,
            shortLabel: preset.shortLabel,
            command,
            args,
            note: preset.note,
            commandLine: formatAcpCommandLine({ command, args }),
            available,
            installed,
            authenticated,
            status,
            authStatus: status,
            installedNative,
            viaNpx,
            ...(preset.installCommand ? { installCommand: preset.installCommand } : {}),
            ...(resolvedPath ? { resolvedPath } : {}),
          }
        }),
      )
      if (useCache) {
        availabilityCache.set(cacheKey, {
          freshUntil: Date.now() + ttlMs,
          presets: list,
        })
      }
      return list
    })().finally(() => {
      if (useCache && inflightAvailability.get(cacheKey) === scan) {
        inflightAvailability.delete(cacheKey)
      }
    })
    if (useCache) {
      inflightAvailability.set(cacheKey, scan)
    }
    return scan
  }

  if (useCache) {
    const now = Date.now()
    const cached = availabilityCache.get(cacheKey)
    if (cached) {
      if (now < cached.freshUntil) {
        return clonePresetStatuses(cached.presets)
      }
      // Stale-While-Revalidate: return cached statuses immediately without blocking on
      // macOS Keychain or CLI auth probes, and trigger a deduplicated background refresh.
      if (!inflightAvailability.has(cacheKey)) {
        void startScan().catch(() => undefined)
      }
      return clonePresetStatuses(cached.presets)
    }
    const inflight = inflightAvailability.get(cacheKey)
    if (inflight) {
      return clonePresetStatuses(await inflight)
    }
  }

  return clonePresetStatuses(await startScan())
}
