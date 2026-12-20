export interface TerminalCliLauncher {
  readonly id: string
  readonly label: string
  readonly shortLabel: string
  /** 交互式 TUI 启动命令（当本机已安装原生 CLI 时直接运行） */
  readonly runCommand: string
  /** 备用交互命令（如本机未全局安装 Gemini CLI 时走 npx） */
  readonly fallbackRunCommand?: string
  /** 安装命令（在未安装卡片点击「在终端中安装」时执行） */
  readonly installCommand: string
  /** 对应工作台标签图标标识（workbench-tab-bar 解析 `acp:<id>` 为品牌 Logo） */
  readonly iconKey: string
}

export const TERMINAL_CLI_LAUNCHERS: readonly TerminalCliLauncher[] = [
  {
    id: 'biu',
    label: 'BIU CLI',
    shortLabel: 'BIU',
    runCommand: 'biu',
    installCommand: 'npm i -g @biu/cli',
    iconKey: 'acp:biu',
  },
  {
    id: 'agy',
    label: 'Antigravity CLI',
    shortLabel: 'Antigravity',
    runCommand: 'agy',
    installCommand: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    iconKey: 'acp:agy',
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    shortLabel: 'Gemini',
    runCommand: 'gemini',
    fallbackRunCommand: 'npx -y @google/gemini-cli',
    installCommand: 'npm i -g @google/gemini-cli',
    iconKey: 'acp:gemini',
  },
  {
    id: 'claude-code',
    label: 'Claude Code',
    shortLabel: 'Claude Code',
    runCommand: 'claude',
    installCommand: 'npm i -g @anthropic-ai/claude-code',
    iconKey: 'acp:claude-code',
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    shortLabel: 'Codex',
    runCommand: 'codex',
    installCommand: 'npm i -g @openai/codex',
    iconKey: 'acp:codex',
  },
  {
    id: 'cursor',
    label: 'Cursor CLI',
    shortLabel: 'Cursor',
    runCommand: 'cursor-agent',
    installCommand: 'curl https://cursor.com/install -fsS | bash',
    iconKey: 'acp:cursor',
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    shortLabel: 'OpenCode',
    runCommand: 'opencode',
    installCommand: 'curl -fsSL https://opencode.ai/install | bash',
    iconKey: 'acp:opencode',
  },
] as const

export function normalizeTerminalCliId(id?: string | null): string {
  const key = String(id ?? '').trim().toLowerCase()
  if (!key) return ''
  if (key === 'claude') return 'claude-code'
  if (key === 'antigravity') return 'agy'
  if (key === 'cursor-agent' || key === 'agent') return 'cursor'
  return key
}

export function findTerminalCliLauncher(id?: string | null): TerminalCliLauncher | undefined {
  const key = normalizeTerminalCliId(id)
  if (!key) return undefined
  return TERMINAL_CLI_LAUNCHERS.find((item) => item.id === key)
}

export function isClaudeCliId(cliId?: string | null): boolean {
  const key = String(cliId ?? '').trim().toLowerCase()
  return key === 'claude' || key === 'claude-code'
}

export function isInteractiveClaudeCommand(command?: string | null): boolean {
  const trimmed = String(command ?? '').trim()
  if (!trimmed) return false
  return /^claude(?:\s|$)/.test(trimmed)
}

export const BIU_TERMINAL_HANDOFF_MARKER = '[BIU Handoff]'

const SAFE_CLI_SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
const RESUME_FLAG_RE = /(?:^|\s)(?:--resume(?:=|\s|$)|-r(?:=|\s|$))/
const AGY_RESUME_FLAG_RE = /(?:^|\s)(?:--resume(?:=|\s|$)|--conversation(?:=|\s|$)|-r(?:=|\s|$))/
const OPENCODE_SESSION_FLAG_RE = /(?:^|\s)(?:--session(?:=|\s|$)|-s(?:=|\s|$))/
const APPEND_SYSTEM_PROMPT_FILE_FLAG_RE = /(?:^|\s)--append-system-prompt-file(?:=|\s|$)/
const INTERACTIVE_PROMPT_FLAG_RE = /(?:^|\s)(?:--prompt-interactive(?:=|\s|$)|-i(?:=|\s|$)|--prompt(?:=|\s|$)|--print(?:=|\s|$)|-p(?:=|\s|$))/
const AGY_INTERACTIVE_RE = /^agy(?:\s+-|$)/
const GEMINI_INTERACTIVE_RE = /^(?:gemini|npx\s+-y\s+@google\/gemini-cli)(?:\s+-|$)/
const CODEX_INTERACTIVE_RE = /^codex(?:\s+-|\s+resume\b|$)/
const CURSOR_INTERACTIVE_RE = /^(?:cursor-agent|agent)(?:\s+-|$)/
const OPENCODE_INTERACTIVE_RE = /^opencode(?:\s+-|$)/

function escapeShellDoubleQuoted(value: string): string {
  return value.replace(/(["\\$`])/g, '\\$1')
}

export function supportsInteractiveHandoffPrompt(cliId?: string | null, command?: string | null): boolean {
  const trimmed = String(command ?? '').trim()
  if (!trimmed) return false
  const normalizedCliId = normalizeTerminalCliId(cliId)
  if (normalizedCliId === 'agy') return AGY_INTERACTIVE_RE.test(trimmed) && !INTERACTIVE_PROMPT_FLAG_RE.test(trimmed)
  if (normalizedCliId === 'gemini') {
    return (
      GEMINI_INTERACTIVE_RE.test(trimmed) &&
      !/(?:^|\s)(?:--acp|--experimental-acp)(?:=|\s|$)/.test(trimmed) &&
      !INTERACTIVE_PROMPT_FLAG_RE.test(trimmed)
    )
  }
  if (normalizedCliId === 'codex') {
    return CODEX_INTERACTIVE_RE.test(trimmed) && !/\$\(cat\s/.test(trimmed) && !/\$\(Get-Content\s/.test(trimmed)
  }
  return false
}

export function buildInteractiveHandoffPromptText(handoffText: string): string {
  const body = handoffText.trim()
  if (!body) return ''
  return [
    BIU_TERMINAL_HANDOFF_MARKER,
    body,
    '请先消化以上历史上下文与当前目标，用一句简短确认回复已接手（不要执行工具或修改文件），等待我的下一步指令。',
  ].join('\n\n')
}

function shellFileReadArg(filePath: string, platform: NodeJS.Platform = process.platform): string {
  const escaped = escapeShellDoubleQuoted(filePath)
  if (platform === 'win32') {
    return `"$(Get-Content -Raw "${escaped}")"`
  }
  return `"$(cat "${escaped}")"`
}

export function isSafeCliSessionId(id?: string | null): boolean {
  const trimmed = String(id ?? '').trim()
  return Boolean(trimmed) && SAFE_CLI_SESSION_ID_RE.test(trimmed)
}

export interface AugmentCliCommandWithResumeOptions {
  remoteSessionId?: string | null
  handoffFilePath?: string | null
}

export function augmentClaudeCommandWithMcpConfig(command: string, configPath?: string | null): string {
  const trimmed = command.trim()
  const path = String(configPath ?? '').trim()
  if (!trimmed || !path || !isInteractiveClaudeCommand(trimmed)) {
    return trimmed
  }
  if (/(?:^|\s)--mcp-config(?:=|\s|$)/.test(trimmed)) {
    return trimmed
  }
  const escapedPath = escapeShellDoubleQuoted(path)
  return `${trimmed} --mcp-config "${escapedPath}"`
}

export function augmentCliCommandWithResume(
  command: string,
  cliId?: string | null,
  opts?: AugmentCliCommandWithResumeOptions,
): string {
  const trimmed = command.trim()
  if (!trimmed) return trimmed

  const normalizedCliId = normalizeTerminalCliId(cliId)
  const rawRemoteId = String(opts?.remoteSessionId ?? '').trim()
  const safeRemoteId = isSafeCliSessionId(rawRemoteId) ? rawRemoteId : ''
  const handoffPath = String(opts?.handoffFilePath ?? '').trim()

  if (isClaudeCliId(normalizedCliId) && isInteractiveClaudeCommand(trimmed)) {
    let result = trimmed
    if (safeRemoteId && !RESUME_FLAG_RE.test(result)) {
      result = `${result} --resume "${escapeShellDoubleQuoted(safeRemoteId)}"`
    }
    if (handoffPath && !APPEND_SYSTEM_PROMPT_FILE_FLAG_RE.test(result)) {
      result = `${result} --append-system-prompt-file "${escapeShellDoubleQuoted(handoffPath)}"`
    }
    return result
  }

  if (normalizedCliId === 'agy' && AGY_INTERACTIVE_RE.test(trimmed)) {
    let result = trimmed
    if (safeRemoteId && !AGY_RESUME_FLAG_RE.test(result)) {
      result = `${result} --resume "${escapeShellDoubleQuoted(safeRemoteId)}"`
    }
    if (handoffPath && !INTERACTIVE_PROMPT_FLAG_RE.test(result)) {
      result = `${result} -i ${shellFileReadArg(handoffPath)}`
    }
    return result
  }

  if (
    normalizedCliId === 'gemini' &&
    GEMINI_INTERACTIVE_RE.test(trimmed) &&
    !/(?:^|\s)(?:--acp|--experimental-acp)(?:=|\s|$)/.test(trimmed)
  ) {
    let result = trimmed
    if (safeRemoteId && !RESUME_FLAG_RE.test(result)) {
      result = `${result} --resume "${escapeShellDoubleQuoted(safeRemoteId)}"`
    }
    if (handoffPath && !INTERACTIVE_PROMPT_FLAG_RE.test(result)) {
      result = `${result} -i ${shellFileReadArg(handoffPath)}`
    }
    return result
  }

  if (normalizedCliId === 'codex' && CODEX_INTERACTIVE_RE.test(trimmed)) {
    let result = trimmed
    if (safeRemoteId && !/\bresume\b/.test(result)) {
      result = result.replace(/^codex(?=\s|$)/, `codex resume "${escapeShellDoubleQuoted(safeRemoteId)}"`)
    }
    if (handoffPath && !/\$\(cat\s/.test(result) && !/\$\(Get-Content\s/.test(result)) {
      result = `${result} ${shellFileReadArg(handoffPath)}`
    }
    return result
  }

  if (normalizedCliId === 'cursor' && CURSOR_INTERACTIVE_RE.test(trimmed)) {
    if (safeRemoteId && !RESUME_FLAG_RE.test(trimmed)) {
      return `${trimmed} --resume "${escapeShellDoubleQuoted(safeRemoteId)}"`
    }
    return trimmed
  }

  if (normalizedCliId === 'opencode' && OPENCODE_INTERACTIVE_RE.test(trimmed)) {
    if (safeRemoteId && !OPENCODE_SESSION_FLAG_RE.test(trimmed)) {
      return `${trimmed} --session "${escapeShellDoubleQuoted(safeRemoteId)}"`
    }
    return trimmed
  }

  return trimmed
}

export function resolveTerminalLaunchCommand(
  cliId?: string | null,
  mode: 'shell' | 'interactive' | 'install' = 'shell',
  overrideCommand?: string | null,
): string | undefined {
  const explicit = String(overrideCommand ?? '').trim()
  if (explicit) return explicit
  if (mode === 'shell') return undefined
  const launcher = findTerminalCliLauncher(cliId)
  if (!launcher) return undefined
  if (mode === 'install') return launcher.installCommand
  return launcher.runCommand
}
