import { randomUUID } from 'node:crypto'
import { accessSync, chmodSync, constants as fsConstants, existsSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import type { IPty, IPtyForkOptions } from 'node-pty'
import {
  AGENT_TERMINAL_SESSION_PREFIX,
  augmentClaudeCommandWithMcpConfig,
  augmentCliCommandWithResume,
  buildInteractiveHandoffPromptText,
  findTerminalCliLauncher,
  isClaudeCliId,
  isInteractiveClaudeCommand,
  isSafeCliSessionId,
  supportsInteractiveHandoffPrompt,
  type CreateTerminalSessionRequest,
  type RestartTerminalSessionRequest,
  type TerminalSessionSummary,
} from '../shared/index.ts'
import {
  isInstallTerminalTitle,
  resolveInteractiveCliCommand,
  shellFileReadArg,
} from '../shared/cli-launchers.ts'
import {
  buildBiuCliEnv,
  buildBiuMcpEnv,
  buildBiuTerminalContextEnv,
  buildTerminalEnv,
  resolveDefaultShell,
  resolveSafeCwd,
  type TerminalBiuCliTarget,
  type TerminalMcpEndpoint,
} from './shell-env.ts'
import { TerminalSnapshotBuffer } from './terminal-snapshot.ts'

export type TerminalEvent =
  | { type: 'output'; data: string }
  | { type: 'title'; title: string }
  | { type: 'exit'; exitCode: number; signal?: number }

export type TerminalListener = (event: TerminalEvent) => void

export type PtySignalState = 'working' | 'waiting' | 'idle' | 'activity'
export type PtySignalSource =
  | 'osc7501'
  | 'osc_title'
  | 'background_workers'
  | 'interrupt_prompt'
  | 'prompt_debounce'
  | 'output_activity'

export interface PtySignalEvent {
  sessionId: string
  state: PtySignalState
  source: PtySignalSource
  timestamp: number
  lastOutputAt: number
  lastInputAt: number
  lastInterruptAt: number
  hasActiveSpinner: boolean
  hasActiveBackgroundWorkers?: boolean
}

export interface TerminalSessionExitInfo {
  agentId?: string
  exitCode?: number
  signal?: number
  evicted?: boolean
}

export type PtySpawnFn = (file: string, args: string[], options: IPtyForkOptions) => IPty

export interface TerminalAgentResumeExtras {
  agentId?: string
  remoteSessionId?: string
  handoffText?: string
}

export interface TerminalSessionSpawnExtras {
  extraEnv?: Record<string, string>
  mcpEndpoint?: TerminalMcpEndpoint | null
  /** BIU CLI target (`BIU_HOST_URL` / `BIU_TOKEN` / `BIU_WORKSPACE_ID`); injected into the PTY env only. */
  biuCli?: TerminalBiuCliTarget | null
  agentResume?: TerminalAgentResumeExtras | null
}

export interface TerminalPtyPoolOptions {
  maxSessions?: number
  maxReplayBytes?: number
  spawnFn?: PtySpawnFn
  initialCommandDelayMs?: number
  extraEnv?: Record<string, string>
  /** Called when a PTY exits on its own or is evicted (not via explicit destroy/restart). */
  onSessionExit?: (sessionId: string, info?: TerminalSessionExitInfo) => void
  /** Called when OSC 7501, OSC title, background worker footer, or debounced prompt telemetry emits a status signal. */
  onPtySignal?: (signal: PtySignalEvent) => void
  /** Optional override to test whether a CLI executable exists on PATH (for fallbackRunCommand). */
  commandExists?: (binary: string, env: Record<string, string>) => boolean
  /** Quiet window (ms) before emitting debounced `waiting` for approval prompts (default 1200). */
  ptySignalWaitingDebounceMs?: number
  /** Quiet window (ms) before emitting debounced `idle` for idle prompts (default 2500). */
  ptySignalIdleDebounceMs?: number
  /** Quiet window (ms) after Ctrl+C / Esc interrupt before emitting debounced `idle` (default 1500). */
  ptySignalInterruptIdleDebounceMs?: number
  /** Throttle interval (ms) for raw `output_activity` telemetry updates (default 2000). */
  ptyActivityThrottleMs?: number
  /** Throttle interval (ms) for ANSI tail regex analysis during PTY output bursts (default 100, auto-scaled for small debounces). */
  ptySignalTailThrottleMs?: number
  /** Micro-batch coalescing window (ms) for rapid PTY output bursts (default 8; 0 disables batching). */
  outputBatchMs?: number
  /** Immediate-flush byte threshold for buffered PTY output chunks (default 32768). */
  outputBatchMaxBytes?: number
  /** Trailing-edge coalescing window (ms) for rapid PTY resize / SIGWINCH bursts (default 40; 0 disables coalescing). */
  resizeCoalesceMs?: number
}

const DEFAULT_MAX_SESSIONS = 20
const DEFAULT_MAX_REPLAY_BYTES = 256 * 1024
const DEFAULT_COLS = 100
const DEFAULT_ROWS = 30
const DEFAULT_INITIAL_COMMAND_DELAY_MS = 180
const DEFAULT_WAITING_DEBOUNCE_MS = 1_200
const DEFAULT_IDLE_DEBOUNCE_MS = 2_500
const DEFAULT_INTERRUPT_IDLE_DEBOUNCE_MS = 1_500
const DEFAULT_ACTIVITY_THROTTLE_MS = 2_000
const DEFAULT_SIGNAL_TAIL_THROTTLE_MS = 100
const DEFAULT_OUTPUT_BATCH_MS = 8
const DEFAULT_OUTPUT_BATCH_MAX_BYTES = 32 * 1024
const DEFAULT_RESIZE_COALESCE_MS = 40
const MAX_SIGNAL_TAIL_CHARS = 4096
const RECENT_INTERRUPT_WINDOW_MS = 15_000

// OSC 0 or OSC 2 window title sequence: ESC ] (0|2) ; <title> (BEL | ESC \)
// eslint-disable-next-line no-control-regex
const OSC_TITLE_RE = /\x1b\](?:0|2);([^\x07\x1b]*)(?:\x07|\x1b\\)/g
// OSC 7501 agent status sequence: ESC ] 7501 ; <payload> (BEL | ESC \)
// eslint-disable-next-line no-control-regex
const OSC_7501_RE = /\x1b\]7501;([^\x07\x1b]*)(?:\x07|\x1b\\)/g
// Clear screen / alt-screen redraw markers
// eslint-disable-next-line no-control-regex
const SCREEN_CLEAR_RE = /\x1b\[(?:2J|3J|H|1;1H)|\x1b\[\?1049[hl]/g
// ANSI stripping patterns
// eslint-disable-next-line no-control-regex
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
// eslint-disable-next-line no-control-regex
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
// eslint-disable-next-line no-control-regex
const ANSI_ESC_RE = /\x1b[@-Z\\-_]/g
// eslint-disable-next-line no-control-regex
const CTRL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g

const BRAILLE_SPINNER_RE = /[\u2801-\u28ff]/
const OSC_TITLE_SPINNER_RE = /[\u2801-\u28ff◐◓◑◒✳⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]|\b(?:thinking|working|generating|running|streaming)\b/i
const OSC_TITLE_IDLE_RE = /[✓✔✅]|\b(?:idle|ready|done|completed)\b/i

const ACTIVE_WORKING_TAIL_RE =
  /[\u2801-\u28ff]|\besc\s+to\s+(?:cancel|interrupt)\b|\bctrl\+c\s+to\s+(?:cancel|interrupt|stop)\b|\b(?:thinking|generating|streaming|running\s+tool|executing)\.{2,3}/i
const APPROVAL_PROMPT_RE =
  /\[y\/n\]|\(y\/n\)|\bDo you want to\b|\b(?:Allow|Approve)\s+(?:once|always|this|tool|command|edit|bash|shell|\S+\()|\b(?:allow|approve)\b[^\n]*\?|^\s*(?:[❯›>]\s*)?(?:1\.\s*)?(?:Allow|Approve|Yes,\s*allow)\b/im
const IDLE_PROMPT_RE =
  /^\s*(?:[❯›>$%#λ]\s*(?:$|Type\b|Ask\b|Send\b|Message\b|Try\b|Enter\b|\/help\b)|(?:claude|codex|gemini|agy|biu)\s*[❯›>$%]\s*$|[a-zA-Z0-9._@-]+(?::[^\s]+)?\s*[$%#❯›>]\s*$)|\b(?:\?\s*for\s+shortcuts|for\s+shortcuts|Type\s+a\s+message|Ask\s+anything|Press\s+Enter\s+to\s+send)\b/im

// agy /swarm & invoke_subagent active vs finished footer patterns
// NOTE: Finished swarms still show `● Swarm(Work...)  Done · alt+s board · alt+x dismiss`,
// so NEVER treat `alt+s board` alone as active working!
const AGY_DONE_STATUS_WORD_RE =
  /\b(?:done|completed|finished|exited|killed|stopped|failed|cancelled|canceled|waiting|idle|ready|paused)\b/i
const AGY_SWARM_SUMMARY_DONE_RE =
  /\bSwarm\([^)]*\)[^\n]*\b(?:done|completed|finished|stopped|cancelled|canceled|failed|waiting|idle|ready|paused)\b/i
const AGY_SWARM_WORKER_ACTIVE_RE = /^\s*(?:[│├└─]\s*)?●\s*(?:Agent\(\s*worker\s*:|Swarm\s+Worker\b)/i
const AGY_SWARM_COORDINATOR_ACTIVE_RE = /^\s*(?:[│├└─]\s*)?●\s*coordinator\s*:/i
const AGY_ACTIVE_SUBAGENT_LINE_RE = /^\s*(?:[│├└─]\s*)?●\s*Agent\([^)]+\)/i
const AGY_INTERRUPTED_PROMPT_RE = /\bInterrupted\s*·\s*What should Antigravity CLI do\b/i

export function isExecutableOnPath(
  command: string,
  pathEnv: string | undefined = process.env.PATH,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const bin = String(command ?? '').trim().split(/\s+/)[0] ?? ''
  if (!bin) return false
  const canExecute = (filePath: string): boolean => {
    try {
      if (platform === 'win32') return existsSync(filePath)
      accessSync(filePath, fsConstants.X_OK)
      return true
    } catch {
      return false
    }
  }
  if (isAbsolute(bin) || bin.includes('/') || (platform === 'win32' && bin.includes('\\'))) {
    return canExecute(bin)
  }
  const rawPath = pathEnv ?? ''
  if (!rawPath) return false
  const dirs = rawPath.split(platform === 'win32' ? ';' : delimiter).filter(Boolean)
  const exts =
    platform === 'win32'
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .map((e) => e.trim())
          .filter(Boolean)
      : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, ext && !bin.toLowerCase().endsWith(ext.toLowerCase()) ? `${bin}${ext}` : bin)
      if (canExecute(candidate)) return true
    }
  }
  return false
}

export function stripAnsiForSignal(raw: string): string {
  if (!raw) return ''
  const noAnsi = raw
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_ESC_RE, '')
  const lines = noAnsi.split('\n').map((line) => {
    // Handle carriage return overwrites on the same line (spinners, progress bars)
    const parts = line.split('\r')
    let visible = ''
    for (const part of parts) {
      if (part.length > 0) visible = part
    }
    return visible.replace(CTRL_CHAR_RE, '')
  })
  return lines.join('\n')
}

function normalizeOsc7501State(raw: string): PtySignalState | undefined {
  let token = raw.trim()
  if (!token) return undefined
  if (token.startsWith('{') && token.endsWith('}')) {
    try {
      const parsed = JSON.parse(token) as Record<string, unknown>
      const val = parsed.state ?? parsed.status
      if (typeof val === 'string') token = val.trim()
    } catch {
      /* treat as raw string */
    }
  } else if (token.includes('=') || token.includes(';')) {
    const parts = token.split(/[;&]/).map((p) => p.trim())
    for (const part of parts) {
      const eq = part.indexOf('=')
      if (eq > 0) {
        const key = part.slice(0, eq).trim().toLowerCase()
        if (key === 'state' || key === 'status') {
          token = part.slice(eq + 1).trim()
          break
        }
      }
    }
  }
  const normalized = token.toLowerCase()
  if (
    normalized === 'working' ||
    normalized === 'busy' ||
    normalized === 'running' ||
    normalized === 'thinking' ||
    normalized === 'active'
  ) {
    return 'working'
  }
  if (
    normalized === 'waiting' ||
    normalized === 'approval' ||
    normalized === 'permission' ||
    normalized === 'needs_input' ||
    normalized === 'prompt'
  ) {
    return 'waiting'
  }
  if (
    normalized === 'idle' ||
    normalized === 'ready' ||
    normalized === 'done' ||
    normalized === 'completed' ||
    normalized === 'stopped' ||
    normalized === 'cancelled' ||
    normalized === 'canceled'
  ) {
    return 'idle'
  }
  return undefined
}

export function parseOsc7501Signals(chunk: string): { probe: boolean; state?: PtySignalState } {
  if (!chunk || !chunk.includes('\x1b]7501;')) return { probe: false }
  let probe = false
  let state: PtySignalState | undefined
  OSC_7501_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = OSC_7501_RE.exec(chunk)) !== null) {
    const payload = (match[1] ?? '').trim()
    if (payload === '?') {
      probe = true
      continue
    }
    const parsed = normalizeOsc7501State(payload)
    if (parsed) state = parsed
  }
  return { probe, ...(state ? { state } : {}) }
}

export function classifyOscTitleSignal(title: string): 'working' | 'idle' | null {
  const trimmed = title.trim()
  if (!trimmed) return null
  if (OSC_TITLE_SPINNER_RE.test(trimmed)) return 'working'
  if (OSC_TITLE_IDLE_RE.test(trimmed)) return 'idle'
  return null
}

export function detectPtyTailSignals(tailText: string): {
  hasActiveSpinner: boolean
  hasActiveBackgroundWorkers: boolean
  hasApprovalPrompt: boolean
  hasInterruptedPrompt: boolean
  hasIdlePrompt: boolean
} {
  const clean = stripAnsiForSignal(tailText)
  const nonEmptyLines = clean
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0)
  const tailLines = nonEmptyLines.slice(-15)
  const recentBlock = tailLines.join('\n')
  const bottomBlock = tailLines.slice(-6).join('\n')

  const hasActiveSpinner = ACTIVE_WORKING_TAIL_RE.test(bottomBlock) || BRAILLE_SPINNER_RE.test(bottomBlock)
  let hasActiveBackgroundWorkers = false
  for (const line of tailLines) {
    if (AGY_SWARM_SUMMARY_DONE_RE.test(line)) continue
    if (
      (AGY_SWARM_WORKER_ACTIVE_RE.test(line) ||
        AGY_SWARM_COORDINATOR_ACTIVE_RE.test(line) ||
        AGY_ACTIVE_SUBAGENT_LINE_RE.test(line)) &&
      !AGY_DONE_STATUS_WORD_RE.test(line)
    ) {
      hasActiveBackgroundWorkers = true
      break
    }
  }
  const hasApprovalPrompt = !hasActiveSpinner && APPROVAL_PROMPT_RE.test(recentBlock)
  const hasIdlePrompt =
    !hasActiveSpinner && !hasActiveBackgroundWorkers && !hasApprovalPrompt && IDLE_PROMPT_RE.test(bottomBlock)
  const hasInterruptedPrompt = hasIdlePrompt && AGY_INTERRUPTED_PROMPT_RE.test(recentBlock)

  return {
    hasActiveSpinner,
    hasActiveBackgroundWorkers,
    hasApprovalPrompt,
    hasInterruptedPrompt,
    hasIdlePrompt,
  }
}

function isInterruptInput(data: string): boolean {
  if (!data) return false
  if (data.includes('\x03')) return true
  if (data === '\x1b') return true
  // Bare ESC not followed by CSI `[`, SS3 `O`, or OSC `]` sequence introducer
  // eslint-disable-next-line no-control-regex
  return /(?:^|[^\x1b])\x1b(?![\[O\]])/.test(data)
}

let spawnHelperChecked = false

export function ensureSpawnHelperExecutable(): void {
  if (spawnHelperChecked || process.platform === 'win32') return
  spawnHelperChecked = true
  try {
    const req = createRequire(import.meta.url)
    const pkgJson = req.resolve('node-pty/package.json')
    const prebuildsDir = join(dirname(pkgJson), 'prebuilds')
    if (!existsSync(prebuildsDir)) return
    for (const arch of readdirSync(prebuildsDir)) {
      const helper = join(prebuildsDir, arch, 'spawn-helper')
      if (!existsSync(helper)) continue
      try {
        chmodSync(helper, 0o755)
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

let cachedDefaultSpawn: PtySpawnFn | null = null

function getDefaultPtySpawn(): PtySpawnFn {
  if (!cachedDefaultSpawn) {
    ensureSpawnHelperExecutable()
    const req = createRequire(import.meta.url)
    const nodePty = req('node-pty') as { spawn: PtySpawnFn }
    cachedDefaultSpawn = (file, args, options) => nodePty.spawn(file, args, options)
  }
  return cachedDefaultSpawn
}

function clampCols(cols?: number): number {
  if (typeof cols !== 'number' || !Number.isFinite(cols)) return DEFAULT_COLS
  return Math.max(10, Math.min(500, Math.floor(cols)))
}

function clampRows(rows?: number): number {
  if (typeof rows !== 'number' || !Number.isFinite(rows)) return DEFAULT_ROWS
  return Math.max(4, Math.min(200, Math.floor(rows)))
}

export function sanitizeTerminalSessionId(raw?: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9._:-]/g, '')
    .slice(0, 96)
}

function sanitizeId(raw?: string): string {
  return sanitizeTerminalSessionId(raw) || randomUUID().slice(0, 12)
}

function extractOscTitle(chunk: string): string | null {
  if (!chunk || !chunk.includes('\x1b]')) return null
  let latest: string | null = null
  OSC_TITLE_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = OSC_TITLE_RE.exec(chunk)) !== null) {
    const candidate = (match[1] ?? '').trim()
    if (candidate) latest = candidate.slice(0, 80)
  }
  return latest
}

function writeSessionMcpConfigFile(sessionId: string, endpoint: TerminalMcpEndpoint): string {
  const safeId = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_') || 'session'
  const nonce = randomUUID().replace(/-/g, '').slice(0, 12)
  const filePath = join(tmpdir(), `biu-terminal-mcp-${safeId}-${nonce}.json`)
  const headers: Record<string, string> = {
    Authorization: `Bearer ${endpoint.token}`,
  }
  const wsId = endpoint.workspaceId?.trim()
  if (wsId) {
    headers['X-Biu-Workspace-Id'] = wsId
  }
  const payload = {
    mcpServers: {
      biu: {
        type: 'http',
        url: endpoint.url,
        headers,
      },
    },
  }
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  if (process.platform !== 'win32') {
    try {
      chmodSync(filePath, 0o600)
    } catch {
      /* ignore */
    }
  }
  return filePath
}

function writeSessionHandoffFile(sessionId: string, handoffText: string): string {
  const safeId = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_') || 'session'
  const nonce = randomUUID().replace(/-/g, '').slice(0, 12)
  const filePath = join(tmpdir(), `biu-terminal-handoff-${safeId}-${nonce}.md`)
  writeFileSync(filePath, `${handoffText.trimEnd()}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  if (process.platform !== 'win32') {
    try {
      chmodSync(filePath, 0o600)
    } catch {
      /* ignore */
    }
  }
  return filePath
}

function removeFileQuietly(filePath: string): void {
  try {
    unlinkSync(filePath)
  } catch {
    /* ignore */
  }
}

interface InternalSession {
  id: string
  title: string
  titleLocked: boolean
  cwd: string
  shell: string
  cliId?: string
  agentId?: string
  cols: number
  rows: number
  ptyCols: number
  ptyRows: number
  pendingResize: { cols: number; rows: number } | null
  resizeCoalesceTimer: ReturnType<typeof setTimeout> | null
  createdAt: number
  lastActiveAt: number
  lastOutputAt: number
  lastInputAt: number
  lastInterruptAt: number
  lastActivitySignalAt: number
  oscTitleSpinner: boolean
  oscTitleSpinnerSawVisibleOutput: boolean
  hasActiveSpinner: boolean
  hasActiveBackgroundWorkers: boolean
  lastEmittedSignal?: PtySignalState
  lastEmittedBackgroundWorkers: boolean
  tailBuffer: string
  lastTailAnalysisAt: number
  signalTailTimer: ReturnType<typeof setTimeout> | null
  signalDebounceTimer: ReturnType<typeof setTimeout> | null
  exited: boolean
  exitCode?: number
  pty: IPty
  snapshotBuffer: TerminalSnapshotBuffer
  outputBatchChunks: string[]
  outputBatchBytes: number
  outputBatchTimer: ReturnType<typeof setTimeout> | null
  listeners: Set<TerminalListener>
  pendingCommandTimer: ReturnType<typeof setTimeout> | null
  pendingCommandText: string | null
  mcpConfigPath: string | null
  handoffFilePath: string | null
  dataDisposable: { dispose(): void }
  exitDisposable: { dispose(): void }
}

export class TerminalPtyPool {
  private readonly sessions = new Map<string, InternalSession>()
  readonly maxSessions: number
  readonly maxReplayBytes: number
  private readonly spawnFn: PtySpawnFn
  private readonly initialCommandDelayMs: number
  private readonly defaultExtraEnv?: Record<string, string>
  private readonly onSessionExit?: (sessionId: string, info?: TerminalSessionExitInfo) => void
  private readonly onPtySignal?: (signal: PtySignalEvent) => void
  private readonly commandExists?: (binary: string, env: Record<string, string>) => boolean
  private readonly ptySignalWaitingDebounceMs: number
  private readonly ptySignalIdleDebounceMs: number
  private readonly ptySignalInterruptIdleDebounceMs: number
  private readonly ptyActivityThrottleMs: number
  private readonly ptySignalTailThrottleMs: number
  private readonly outputBatchMs: number
  private readonly outputBatchMaxBytes: number
  private readonly resizeCoalesceMs: number

  constructor(options?: TerminalPtyPoolOptions) {
    this.maxSessions = options?.maxSessions ?? DEFAULT_MAX_SESSIONS
    this.maxReplayBytes = options?.maxReplayBytes ?? DEFAULT_MAX_REPLAY_BYTES
    this.spawnFn = options?.spawnFn ?? getDefaultPtySpawn()
    this.initialCommandDelayMs = options?.initialCommandDelayMs ?? DEFAULT_INITIAL_COMMAND_DELAY_MS
    this.defaultExtraEnv = options?.extraEnv
    this.onSessionExit = options?.onSessionExit
    this.onPtySignal = options?.onPtySignal
    this.commandExists = options?.commandExists
    this.ptySignalWaitingDebounceMs = Math.max(0, options?.ptySignalWaitingDebounceMs ?? DEFAULT_WAITING_DEBOUNCE_MS)
    this.ptySignalIdleDebounceMs = Math.max(0, options?.ptySignalIdleDebounceMs ?? DEFAULT_IDLE_DEBOUNCE_MS)
    this.ptySignalInterruptIdleDebounceMs = Math.max(
      0,
      options?.ptySignalInterruptIdleDebounceMs ?? DEFAULT_INTERRUPT_IDLE_DEBOUNCE_MS,
    )
    this.ptyActivityThrottleMs = Math.max(0, options?.ptyActivityThrottleMs ?? DEFAULT_ACTIVITY_THROTTLE_MS)
    const minPromptDebounceMs = Math.min(
      this.ptySignalWaitingDebounceMs,
      this.ptySignalIdleDebounceMs,
      this.ptySignalInterruptIdleDebounceMs,
    )
    const autoTailThrottleMs =
      minPromptDebounceMs > 0
        ? Math.min(DEFAULT_SIGNAL_TAIL_THROTTLE_MS, Math.floor(minPromptDebounceMs / 4))
        : 0
    this.ptySignalTailThrottleMs =
      options?.ptySignalTailThrottleMs !== undefined
        ? Math.max(0, options.ptySignalTailThrottleMs)
        : autoTailThrottleMs
    this.outputBatchMs = Math.max(0, options?.outputBatchMs ?? DEFAULT_OUTPUT_BATCH_MS)
    this.outputBatchMaxBytes = Math.max(1, options?.outputBatchMaxBytes ?? DEFAULT_OUTPUT_BATCH_MAX_BYTES)
    this.resizeCoalesceMs = Math.max(0, options?.resizeCoalesceMs ?? DEFAULT_RESIZE_COALESCE_MS)
  }

  get activeCount(): number {
    return this.sessions.size
  }

  list(): TerminalSessionSummary[] {
    return Array.from(this.sessions.values()).map((session) => this.toSummary(session))
  }

  get(id: string): TerminalSessionSummary | null {
    const session = this.sessions.get(id)
    return session ? this.toSummary(session) : null
  }

  createOrGetDetailed(
    req: CreateTerminalSessionRequest = {},
    extras?: TerminalSessionSpawnExtras,
  ): { session: TerminalSessionSummary; created: boolean } {
    const id = sanitizeId(req.id)
    const existing = this.sessions.get(id)
    if (existing) {
      // Allow upgrading a bare shell (no cliId) to an explicit CLI even when initialCommand is empty (reload fallback).
      const upgradingBareShell = !existing.cliId && Boolean(req.cliId?.trim())
      // Respawn dead deterministic `agent-<id>` sessions instead of returning an exited PTY.
      const respawningExitedAgent = existing.exited && id.startsWith(AGENT_TERMINAL_SESSION_PREFIX)
      if (upgradingBareShell || respawningExitedAgent) {
        this.destroy(id)
      } else {
        existing.lastActiveAt = Date.now()
        if (typeof req.title === 'string' && req.title.trim()) {
          existing.title = req.title.trim().slice(0, 80)
          if (req.titleLocked !== undefined) existing.titleLocked = Boolean(req.titleLocked)
        }
        if (req.cols !== undefined && req.rows !== undefined && !existing.exited) {
          this.resize(id, req.cols, req.rows)
        }
        return { session: this.toSummary(existing), created: false }
      }
    }

    if (this.sessions.size >= this.maxSessions) {
      this.evictOldest()
    }

    const session = this.spawnSession(id, {
      cwd: req.cwd,
      cols: req.cols,
      rows: req.rows,
      title: req.title,
      titleLocked: req.titleLocked,
      cliId: req.cliId,
      agentId: extras?.agentResume?.agentId ?? req.agentId,
      initialCommand: req.initialCommand,
      mode: (req as { mode?: string }).mode,
      extraEnv: extras?.extraEnv,
      mcpEndpoint: extras?.mcpEndpoint,
      biuCli: extras?.biuCli,
      agentResume: extras?.agentResume,
    })
    this.sessions.set(id, session)
    return { session: this.toSummary(session), created: true }
  }

  createOrGet(
    req: CreateTerminalSessionRequest = {},
    extras?: TerminalSessionSpawnExtras,
  ): TerminalSessionSummary {
    return this.createOrGetDetailed(req, extras).session
  }

  attach(
    id: string,
    listener: TerminalListener,
  ): { session: TerminalSessionSummary; replay: string; detach: () => void } | null {
    const session = this.sessions.get(id)
    if (!session) return null
    // Flush any pending micro-batched output to existing listeners before registering the new
    // listener so the new listener sees it once via `replay` and never receives a duplicate frame.
    if (session.outputBatchChunks.length > 0) {
      this.flushOutputBatch(session, true)
    }
    session.lastActiveAt = Date.now()
    session.listeners.add(listener)
    const replay = session.snapshotBuffer.getSnapshot()
    return {
      session: this.toSummary(session),
      replay,
      detach: () => {
        session.listeners.delete(listener)
      },
    }
  }

  getSnapshot(id: string): string | null {
    const session = this.sessions.get(id)
    if (!session) return null
    if (session.outputBatchChunks.length > 0) {
      this.flushOutputBatch(session, true)
    }
    return session.snapshotBuffer.getSnapshot()
  }

  write(id: string, data: string): boolean {
    const session = this.sessions.get(id)
    if (!session || session.exited || !data) return false
    const now = Date.now()
    session.lastActiveAt = now
    session.lastInputAt = now
    if (isInterruptInput(data)) {
      session.lastInterruptAt = now
      session.oscTitleSpinner = false
      session.oscTitleSpinnerSawVisibleOutput = false
      if (this.onPtySignal) {
        this.clearSignalTailTimer(session)
        const tailSignals = detectPtyTailSignals(session.tailBuffer)
        session.lastTailAnalysisAt = now
        session.hasActiveSpinner = tailSignals.hasActiveSpinner
        session.hasActiveBackgroundWorkers = tailSignals.hasActiveBackgroundWorkers
        if (!session.hasActiveSpinner && !session.hasActiveBackgroundWorkers && tailSignals.hasIdlePrompt) {
          this.schedulePromptDebounce(session, 'idle', this.ptySignalInterruptIdleDebounceMs)
        }
      }
    }
    session.pty.write(data)
    return true
  }

  resize(id: string, cols: number, rows: number): boolean {
    const session = this.sessions.get(id)
    if (!session || session.exited) return false
    const nextCols = clampCols(cols)
    const nextRows = clampRows(rows)
    if (nextCols === session.cols && nextRows === session.rows) return true
    session.cols = nextCols
    session.rows = nextRows
    session.lastActiveAt = Date.now()

    if (this.resizeCoalesceMs <= 0 || !session.resizeCoalesceTimer) {
      session.pendingResize = null
      this.applyPtyResize(session, nextCols, nextRows)
      if (this.resizeCoalesceMs > 0 && !session.exited) {
        this.scheduleResizeCoalesceTimer(session)
      }
      return true
    }

    session.pendingResize = { cols: nextCols, rows: nextRows }
    this.scheduleResizeCoalesceTimer(session)
    return true
  }

  rename(id: string, title: string, titleLocked = true): TerminalSessionSummary | null {
    const session = this.sessions.get(id)
    if (!session) return null
    const trimmed = title.trim().slice(0, 80)
    if (trimmed) {
      session.title = trimmed
      session.titleLocked = titleLocked
      session.lastActiveAt = Date.now()
      this.emit(session, { type: 'title', title: trimmed })
    }
    return this.toSummary(session)
  }

  restart(
    id: string,
    opts: RestartTerminalSessionRequest = {},
    extras?: TerminalSessionSpawnExtras,
  ): TerminalSessionSummary | null {
    const prev = this.sessions.get(id)
    if (!prev) return null
    this.flushOutputBatch(prev, false)
    const listeners = new Set(prev.listeners)
    this.disposeSessionProcess(prev)

    const next = this.spawnSession(id, {
      cwd: opts.cwd ?? prev.cwd,
      cols: opts.cols ?? prev.cols,
      rows: opts.rows ?? prev.rows,
      title: prev.title,
      titleLocked: prev.titleLocked,
      cliId: opts.cliId !== undefined ? opts.cliId : prev.cliId,
      agentId: extras?.agentResume?.agentId ?? opts.agentId ?? prev.agentId,
      initialCommand: opts.initialCommand,
      listeners,
      extraEnv: extras?.extraEnv,
      mcpEndpoint: extras?.mcpEndpoint,
      biuCli: extras?.biuCli,
      agentResume: extras?.agentResume,
    })
    this.sessions.set(id, next)
    return this.toSummary(next)
  }

  destroy(id: string): boolean {
    const session = this.sessions.get(id)
    if (!session) return false
    this.flushOutputBatch(session, false)
    this.sessions.delete(id)
    session.listeners.clear()
    this.disposeSessionProcess(session)
    return true
  }

  destroyAll(): void {
    const sessions = Array.from(this.sessions.values())
    this.sessions.clear()
    for (const session of sessions) {
      this.flushOutputBatch(session, false)
      session.listeners.clear()
      this.disposeSessionProcess(session)
    }
  }

  private evictOldest(): void {
    let victim: InternalSession | null = null
    for (const candidate of this.sessions.values()) {
      // Prioritize evicting exited sessions BEFORE live sessions,
      // then detached before attached, then oldest lastActiveAt.
      if (!victim) {
        victim = candidate
        continue
      }
      if (candidate.exited !== victim.exited) {
        if (candidate.exited) victim = candidate
        continue
      }
      const victimAttached = victim.listeners.size > 0
      const candAttached = candidate.listeners.size > 0
      if (victimAttached && !candAttached) {
        victim = candidate
      } else if (victimAttached === candAttached && candidate.lastActiveAt < victim.lastActiveAt) {
        victim = candidate
      }
    }
    if (victim) {
      const victimId = victim.id
      const victimInfo: TerminalSessionExitInfo = {
        ...(victim.agentId ? { agentId: victim.agentId } : {}),
        ...(victim.exitCode !== undefined ? { exitCode: victim.exitCode } : {}),
        evicted: true,
      }
      this.destroy(victimId)
      // Evicted sessions are killed too: let the host flush any sidecar transcript sync.
      try {
        this.onSessionExit?.(victimId, victimInfo)
      } catch {
        /* isolate callback errors */
      }
    }
  }

  private isRunCommandInstalled(command: string, env: Record<string, string>): boolean {
    const bin = command.trim().split(/\s+/)[0] ?? ''
    if (!bin) return false
    if (this.commandExists) return this.commandExists(bin, env)
    return isExecutableOnPath(bin, env.PATH)
  }

  private emitPtySignal(session: InternalSession, state: PtySignalState, source: PtySignalSource, now = Date.now()): void {
    session.lastEmittedSignal = state
    session.lastEmittedBackgroundWorkers = session.hasActiveBackgroundWorkers
    session.lastActivitySignalAt = now
    if (!this.onPtySignal) return
    try {
      this.onPtySignal({
        sessionId: session.id,
        state,
        source,
        timestamp: now,
        lastOutputAt: session.lastOutputAt,
        lastInputAt: session.lastInputAt,
        lastInterruptAt: session.lastInterruptAt,
        hasActiveSpinner: session.hasActiveSpinner,
        hasActiveBackgroundWorkers: session.hasActiveBackgroundWorkers,
      })
    } catch {
      /* isolate callback errors */
    }
  }

  private clearSignalDebounceTimer(session: InternalSession): void {
    if (session.signalDebounceTimer) {
      clearTimeout(session.signalDebounceTimer)
      session.signalDebounceTimer = null
    }
  }

  private clearSignalTailTimer(session: InternalSession): void {
    if (session.signalTailTimer) {
      clearTimeout(session.signalTailTimer)
      session.signalTailTimer = null
    }
  }

  private schedulePromptDebounce(session: InternalSession, targetState: 'waiting' | 'idle', quietMs: number): void {
    this.clearSignalDebounceTimer(session)
    const scheduledOutputAt = session.lastOutputAt
    session.signalDebounceTimer = setTimeout(() => {
      session.signalDebounceTimer = null
      if (session.exited) return
      if (session.lastOutputAt !== scheduledOutputAt) return
      if (session.hasActiveSpinner || session.hasActiveBackgroundWorkers) return
      const now = Date.now()
      if (now - session.lastOutputAt < quietMs) return
      this.emitPtySignal(session, targetState, 'prompt_debounce', now)
    }, quietMs)
    session.signalDebounceTimer.unref?.()
  }

  private analyzeTailSignals(session: InternalSession, now: number): void {
    session.lastTailAnalysisAt = now
    const tailSignals = detectPtyTailSignals(session.tailBuffer)
    // Clear sticky OSC title spinner when visible non-spinner output returns to a prompt.
    if (
      session.oscTitleSpinner &&
      session.oscTitleSpinnerSawVisibleOutput &&
      !tailSignals.hasActiveSpinner &&
      (tailSignals.hasIdlePrompt || tailSignals.hasInterruptedPrompt || tailSignals.hasApprovalPrompt)
    ) {
      session.oscTitleSpinner = false
      session.oscTitleSpinnerSawVisibleOutput = false
    }
    session.hasActiveSpinner = tailSignals.hasActiveSpinner || session.oscTitleSpinner
    session.hasActiveBackgroundWorkers = tailSignals.hasActiveBackgroundWorkers

    this.clearSignalDebounceTimer(session)

    if (session.hasActiveBackgroundWorkers) {
      if (
        session.lastEmittedSignal !== 'working' ||
        !session.lastEmittedBackgroundWorkers ||
        now - session.lastActivitySignalAt >= this.ptyActivityThrottleMs
      ) {
        this.emitPtySignal(session, 'working', 'background_workers', now)
      }
      return
    }

    if (session.hasActiveSpinner) {
      const source: PtySignalSource =
        session.oscTitleSpinner && !tailSignals.hasActiveSpinner ? 'osc_title' : 'output_activity'
      if (
        session.lastEmittedSignal !== 'working' ||
        session.lastEmittedBackgroundWorkers ||
        now - session.lastActivitySignalAt >= this.ptyActivityThrottleMs
      ) {
        this.emitPtySignal(session, 'working', source, now)
      }
      return
    }

    // Immediate confirmation for explicit agy `Interrupted · What should Antigravity CLI do` + prompt
    if (tailSignals.hasInterruptedPrompt) {
      session.lastInterruptAt = Math.max(session.lastInterruptAt, now)
      this.emitPtySignal(session, 'idle', 'interrupt_prompt', now)
      return
    }

    // Emit throttled non-working output activity telemetry so L3 stale watchdog sees fresh PTY output
    // without promoting arbitrary banners/prompts/redraws into `working`.
    const shouldEmitActivity =
      !(session.lastEmittedSignal === 'waiting' && tailSignals.hasApprovalPrompt) &&
      (session.lastEmittedBackgroundWorkers ||
        session.lastEmittedSignal === 'working' ||
        (session.lastEmittedSignal === 'waiting' && !tailSignals.hasApprovalPrompt) ||
        now - session.lastActivitySignalAt >= this.ptyActivityThrottleMs)
    if (shouldEmitActivity) {
      this.emitPtySignal(session, 'activity', 'output_activity', now)
    }

    // Schedule debounced waiting / idle detection (never trust a single frame without debounce)
    if (tailSignals.hasApprovalPrompt) {
      this.schedulePromptDebounce(session, 'waiting', this.ptySignalWaitingDebounceMs)
    } else if (tailSignals.hasIdlePrompt) {
      const interruptedRecently =
        session.lastInterruptAt > 0 && now - session.lastInterruptAt < RECENT_INTERRUPT_WINDOW_MS
      const quietMs = interruptedRecently
        ? this.ptySignalInterruptIdleDebounceMs
        : this.ptySignalIdleDebounceMs
      this.schedulePromptDebounce(session, 'idle', quietMs)
    }
  }

  private handlePtySignalChunk(
    session: InternalSession,
    data: string,
    now: number,
    preExtractedOscTitle?: string | null,
  ): void {
    // 1. Parse explicit OSC 7501 probe & status signals (fast-pathed when ESC ] 7501; is absent)
    const osc7501 = parseOsc7501Signals(data)
    if (osc7501.probe && !session.exited) {
      try {
        session.pty.write('\x1b]7501;supported\x07')
      } catch {
        /* ignore */
      }
    }

    if (osc7501.state === 'idle' || osc7501.state === 'waiting') {
      session.oscTitleSpinner = false
      session.oscTitleSpinnerSawVisibleOutput = false
    }

    if (!this.onPtySignal) return

    // 2. Parse OSC 0/2 title signals (even when titleLocked is true)
    let oscTitleSetWorking = false
    let oscTitleChanged = false
    const oscTitle = preExtractedOscTitle !== undefined ? preExtractedOscTitle : extractOscTitle(data)
    if (oscTitle) {
      const titleSignal = classifyOscTitleSignal(oscTitle)
      const prevSpinner = session.oscTitleSpinner
      if (titleSignal === 'working') {
        session.oscTitleSpinner = true
        session.oscTitleSpinnerSawVisibleOutput = false
        oscTitleSetWorking = true
      } else {
        // Any non-working OSC title (explicit idle/done or restored CLI/shell title) clears sticky spinner.
        session.oscTitleSpinner = false
        session.oscTitleSpinnerSawVisibleOutput = false
      }
      oscTitleChanged = session.oscTitleSpinner !== prevSpinner || titleSignal !== null
    }
    if (
      session.oscTitleSpinner &&
      !oscTitleSetWorking &&
      !session.oscTitleSpinnerSawVisibleOutput &&
      stripAnsiForSignal(data).trim().length > 0
    ) {
      session.oscTitleSpinnerSawVisibleOutput = true
    }

    // 3. Maintain rolling tail buffer (reset on clear-screen redraws)
    let lastClearEnd = -1
    if (data.includes('\x1b[')) {
      SCREEN_CLEAR_RE.lastIndex = 0
      let clearMatch: RegExpExecArray | null
      while ((clearMatch = SCREEN_CLEAR_RE.exec(data)) !== null) {
        lastClearEnd = clearMatch.index + clearMatch[0].length
      }
    }
    if (lastClearEnd >= 0) {
      session.tailBuffer = data.slice(lastClearEnd)
    } else {
      session.tailBuffer += data
    }
    if (session.tailBuffer.length > MAX_SIGNAL_TAIL_CHARS) {
      session.tailBuffer = session.tailBuffer.slice(-MAX_SIGNAL_TAIL_CHARS)
    }

    // Output arrived: reset pending quiet-window debounce
    this.clearSignalDebounceTimer(session)

    if (osc7501.state) {
      this.clearSignalTailTimer(session)
      session.hasActiveSpinner = osc7501.state === 'working'
      this.emitPtySignal(session, osc7501.state, 'osc7501', now)
      return
    }

    // Leading-edge + trailing-edge throttle for expensive ANSI stripping / tail regexes so
    // high-throughput PTY output bursts across 10+ terminals never saturate the host event loop.
    const elapsed = now - session.lastTailAnalysisAt
    const needsImmediate =
      this.ptySignalTailThrottleMs <= 0 ||
      elapsed >= this.ptySignalTailThrottleMs ||
      oscTitleChanged ||
      data.includes('Interrupted')

    if (needsImmediate) {
      this.clearSignalTailTimer(session)
      this.analyzeTailSignals(session, now)
      return
    }

    if (!session.signalTailTimer) {
      const waitMs = Math.max(1, this.ptySignalTailThrottleMs - elapsed)
      session.signalTailTimer = setTimeout(() => {
        session.signalTailTimer = null
        if (session.exited || this.sessions.get(session.id) !== session) return
        this.analyzeTailSignals(session, Date.now())
      }, waitMs)
      session.signalTailTimer.unref?.()
    }
  }

  private spawnSession(
    id: string,
    opts: {
      cwd?: string
      cols?: number
      rows?: number
      title?: string
      titleLocked?: boolean
      cliId?: string
      agentId?: string
      initialCommand?: string
      mode?: string
      listeners?: Set<TerminalListener>
      extraEnv?: Record<string, string>
      mcpEndpoint?: TerminalMcpEndpoint | null
      biuCli?: TerminalBiuCliTarget | null
      agentResume?: TerminalAgentResumeExtras | null
    },
  ): InternalSession {
    const shellCmd = resolveDefaultShell()
    const cwd = resolveSafeCwd(opts.cwd)
    const cols = clampCols(opts.cols)
    const rows = clampRows(opts.rows)
    const cliLauncher = findTerminalCliLauncher(opts.cliId)
    const effectiveCliId = cliLauncher?.id ?? (opts.cliId?.trim() || undefined)
    const validMcpEndpoint =
      opts.mcpEndpoint?.url?.trim() && opts.mcpEndpoint?.token?.trim()
        ? {
            url: opts.mcpEndpoint.url.trim(),
            token: opts.mcpEndpoint.token.trim(),
            workspaceId: opts.mcpEndpoint.workspaceId?.trim() || undefined,
          }
        : null

    const resolvedAgentId = opts.agentResume?.agentId?.trim() || opts.agentId?.trim() || undefined
    const isInstallTab = opts.mode === 'install' || isInstallTerminalTitle(opts.title, cliLauncher)
    let pendingCommand = opts.initialCommand?.trim() || null
    // When a persisted CLI tab re-creates its PTY session (e.g. after daemon restart, reboot, or reload)
    // without a one-shot `initialCommand` from localStorage, automatically fall back to the CLI's
    // interactive launch command so it starts the CLI and receives --resume / handoff injection
    // instead of dropping into a bare shell. Never auto-launch interactive CLI for an install tab.
    if (!pendingCommand && cliLauncher && !isInstallTab) {
      if (effectiveCliId === 'biu') {
        pendingCommand =
          resolvedAgentId && isSafeCliSessionId(resolvedAgentId)
            ? `biu attach ${resolvedAgentId}`
            : cliLauncher.runCommand
      } else if (cliLauncher.fallbackRunCommand) {
        const probeEnv = buildTerminalEnv({ ...this.defaultExtraEnv, ...opts.extraEnv })
        const installed = this.isRunCommandInstalled(cliLauncher.runCommand, probeEnv)
        pendingCommand = resolveInteractiveCliCommand(cliLauncher, installed)
      } else {
        pendingCommand = cliLauncher.runCommand
      }
    }
    let mcpConfigPath: string | null = null
    let handoffFilePath: string | null = null

    if (validMcpEndpoint && isClaudeCliId(effectiveCliId) && isInteractiveClaudeCommand(pendingCommand)) {
      try {
        mcpConfigPath = writeSessionMcpConfigFile(id, validMcpEndpoint)
        pendingCommand = augmentClaudeCommandWithMcpConfig(pendingCommand!, mcpConfigPath, { shell: shellCmd.file })
      } catch {
        mcpConfigPath = null
      }
    }

    if (opts.agentResume && pendingCommand) {
      const handoffText = opts.agentResume.handoffText?.trim()
      if (handoffText && isClaudeCliId(effectiveCliId) && isInteractiveClaudeCommand(pendingCommand)) {
        try {
          handoffFilePath = writeSessionHandoffFile(id, handoffText)
        } catch {
          handoffFilePath = null
        }
      } else if (
        handoffText &&
        supportsInteractiveHandoffPrompt(effectiveCliId, pendingCommand) &&
        shellFileReadArg('handoff', { shell: shellCmd.file }) !== null
      ) {
        try {
          handoffFilePath = writeSessionHandoffFile(id, buildInteractiveHandoffPromptText(handoffText))
        } catch {
          handoffFilePath = null
        }
      }
      pendingCommand = augmentCliCommandWithResume(pendingCommand, effectiveCliId, {
        remoteSessionId: opts.agentResume.remoteSessionId,
        handoffFilePath,
        shell: shellCmd.file,
      })
    }

    const agentResumeEnv: Record<string, string> = {
      ...buildBiuTerminalContextEnv({
        agentId: opts.agentResume?.agentId ?? opts.agentId,
        terminalId: id,
        cliId: effectiveCliId,
      }),
    }
    if (handoffFilePath) {
      agentResumeEnv.BIU_HANDOFF_FILE = handoffFilePath
    }

    const mergedExtraEnv: Record<string, string> = {
      ...this.defaultExtraEnv,
      ...buildBiuMcpEnv(validMcpEndpoint, mcpConfigPath),
      ...buildBiuCliEnv(opts.biuCli),
      ...agentResumeEnv,
      ...opts.extraEnv,
    }
    const env = buildTerminalEnv(Object.keys(mergedExtraEnv).length > 0 ? mergedExtraEnv : undefined)

    let ptyProc: IPty
    try {
      ptyProc = this.spawnFn(shellCmd.file, shellCmd.args, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd,
        env,
      })
    } catch (err) {
      if (mcpConfigPath) removeFileQuietly(mcpConfigPath)
      if (handoffFilePath) removeFileQuietly(handoffFilePath)
      throw err
    }

    const defaultTitle = opts.title?.trim() || cliLauncher?.label || shellCmd.name || 'Terminal'
    const titleLocked = opts.titleLocked ?? Boolean(opts.title?.trim() || cliLauncher)
    const now = Date.now()

    const session: InternalSession = {
      id,
      title: defaultTitle.slice(0, 80),
      titleLocked,
      cwd,
      shell: shellCmd.file,
      cliId: effectiveCliId,
      agentId: opts.agentResume?.agentId?.trim() || opts.agentId?.trim() || undefined,
      cols,
      rows,
      ptyCols: cols,
      ptyRows: rows,
      pendingResize: null,
      resizeCoalesceTimer: null,
      createdAt: now,
      lastActiveAt: now,
      lastOutputAt: 0,
      lastInputAt: 0,
      lastInterruptAt: 0,
      lastActivitySignalAt: 0,
      oscTitleSpinner: false,
      oscTitleSpinnerSawVisibleOutput: false,
      hasActiveSpinner: false,
      hasActiveBackgroundWorkers: false,
      lastEmittedBackgroundWorkers: false,
      tailBuffer: '',
      lastTailAnalysisAt: Number.NEGATIVE_INFINITY,
      signalTailTimer: null,
      signalDebounceTimer: null,
      exited: false,
      pty: ptyProc,
      snapshotBuffer: new TerminalSnapshotBuffer({ maxBytes: this.maxReplayBytes }),
      outputBatchChunks: [],
      outputBatchBytes: 0,
      outputBatchTimer: null,
      listeners: opts.listeners ?? new Set(),
      pendingCommandTimer: null,
      pendingCommandText: pendingCommand,
      mcpConfigPath,
      handoffFilePath,
      dataDisposable: { dispose() {} },
      exitDisposable: { dispose() {} },
    }

    const flushInitialCommand = () => {
      if (!session.pendingCommandText || session.exited) return
      const cmd = session.pendingCommandText
      session.pendingCommandText = null
      if (session.pendingCommandTimer) {
        clearTimeout(session.pendingCommandTimer)
        session.pendingCommandTimer = null
      }
      try {
        session.pty.write(`${cmd}\r`)
      } catch {
        /* ignore write failure if process exited */
      }
    }

    if (pendingCommand) {
      session.pendingCommandTimer = setTimeout(flushInitialCommand, this.initialCommandDelayMs)
      session.pendingCommandTimer.unref?.()
    }

    session.dataDisposable = ptyProc.onData((data) => {
      const dataNow = Date.now()
      session.lastActiveAt = dataNow
      if (data) session.lastOutputAt = dataNow
      this.appendReplay(session, data)
      let oscTitle: string | null | undefined
      if (!session.titleLocked) {
        oscTitle = extractOscTitle(data)
        if (oscTitle && oscTitle !== session.title) {
          session.title = oscTitle
          this.emit(session, { type: 'title', title: oscTitle })
        }
      }
      if (data) {
        this.handlePtySignalChunk(session, data, dataNow, oscTitle)
      }
      this.enqueueOutputChunk(session, data)
      if (session.pendingCommandText) {
        // Shell produced its first prompt bytes; run initial command right away.
        if (session.pendingCommandTimer) {
          clearTimeout(session.pendingCommandTimer)
          session.pendingCommandTimer = null
        }
        session.pendingCommandTimer = setTimeout(flushInitialCommand, 40)
        session.pendingCommandTimer.unref?.()
      }
    })

    session.exitDisposable = ptyProc.onExit(({ exitCode, signal }) => {
      this.flushOutputBatch(session, false)
      this.clearResizeCoalesceTimer(session)
      session.exited = true
      session.exitCode = exitCode
      session.pendingCommandText = null
      this.clearSignalTailTimer(session)
      this.clearSignalDebounceTimer(session)
      if (session.pendingCommandTimer) {
        clearTimeout(session.pendingCommandTimer)
        session.pendingCommandTimer = null
      }
      this.cleanupSessionTempFiles(session)
      this.emit(session, { type: 'exit', exitCode, signal })
      try {
        this.onSessionExit?.(id, {
          ...(session.agentId ? { agentId: session.agentId } : {}),
          exitCode,
          ...(signal !== undefined ? { signal } : {}),
        })
      } catch {
        /* isolate callback errors */
      }
    })

    return session
  }

  private enqueueOutputChunk(session: InternalSession, data: string): void {
    if (!data || session.listeners.size === 0) return
    if (this.outputBatchMs <= 0) {
      this.emit(session, { type: 'output', data })
      return
    }
    if (!session.outputBatchTimer && session.outputBatchChunks.length === 0) {
      this.emit(session, { type: 'output', data })
      if (!session.exited && this.sessions.get(session.id) === session && !session.outputBatchTimer) {
        this.scheduleOutputBatchTimer(session)
      }
      return
    }
    session.outputBatchChunks.push(data)
    session.outputBatchBytes += Buffer.byteLength(data, 'utf8')
    if (session.outputBatchBytes >= this.outputBatchMaxBytes) {
      this.flushOutputBatch(session, true)
    }
  }

  private scheduleOutputBatchTimer(session: InternalSession): void {
    if (session.outputBatchTimer) {
      clearTimeout(session.outputBatchTimer)
      session.outputBatchTimer = null
    }
    session.outputBatchTimer = setTimeout(() => {
      session.outputBatchTimer = null
      if (session.exited || this.sessions.get(session.id) !== session) {
        session.outputBatchChunks = []
        session.outputBatchBytes = 0
        return
      }
      if (session.outputBatchChunks.length === 0) return
      this.flushOutputBatch(session, true)
    }, this.outputBatchMs)
    session.outputBatchTimer.unref?.()
  }

  private flushOutputBatch(session: InternalSession, restartWindow: boolean): void {
    if (session.outputBatchTimer) {
      clearTimeout(session.outputBatchTimer)
      session.outputBatchTimer = null
    }
    if (session.outputBatchChunks.length === 0) return
    const combined =
      session.outputBatchChunks.length === 1
        ? session.outputBatchChunks[0]!
        : session.outputBatchChunks.join('')
    session.outputBatchChunks = []
    session.outputBatchBytes = 0
    this.emit(session, { type: 'output', data: combined })
    if (
      restartWindow &&
      !session.exited &&
      this.sessions.get(session.id) === session &&
      this.outputBatchMs > 0 &&
      !session.outputBatchTimer
    ) {
      this.scheduleOutputBatchTimer(session)
    }
  }

  private applyPtyResize(session: InternalSession, cols: number, rows: number): void {
    if (session.exited) return
    if (cols === session.ptyCols && rows === session.ptyRows) return
    session.ptyCols = cols
    session.ptyRows = rows
    try {
      session.pty.resize(cols, rows)
    } catch {
      /* ignore resize race during process exit */
    }
  }

  private scheduleResizeCoalesceTimer(session: InternalSession): void {
    if (session.resizeCoalesceTimer) {
      clearTimeout(session.resizeCoalesceTimer)
      session.resizeCoalesceTimer = null
    }
    session.resizeCoalesceTimer = setTimeout(() => {
      session.resizeCoalesceTimer = null
      if (session.exited || this.sessions.get(session.id) !== session) {
        session.pendingResize = null
        return
      }
      const pending = session.pendingResize
      session.pendingResize = null
      if (!pending) return
      if (pending.cols === session.ptyCols && pending.rows === session.ptyRows) return
      this.applyPtyResize(session, pending.cols, pending.rows)
      if (!session.exited && this.sessions.get(session.id) === session) {
        this.scheduleResizeCoalesceTimer(session)
      }
    }, this.resizeCoalesceMs)
    session.resizeCoalesceTimer.unref?.()
  }

  private clearResizeCoalesceTimer(session: InternalSession): void {
    if (session.resizeCoalesceTimer) {
      clearTimeout(session.resizeCoalesceTimer)
      session.resizeCoalesceTimer = null
    }
    session.pendingResize = null
  }

  private appendReplay(session: InternalSession, chunk: string): void {
    if (!chunk) return
    session.snapshotBuffer.append(chunk)
  }

  private emit(session: InternalSession, event: TerminalEvent): void {
    for (const listener of session.listeners) {
      try {
        listener(event)
      } catch {
        /* isolate subscriber errors */
      }
    }
  }

  private cleanupSessionTempFiles(session: InternalSession): void {
    if (session.mcpConfigPath) {
      removeFileQuietly(session.mcpConfigPath)
      session.mcpConfigPath = null
    }
    if (session.handoffFilePath) {
      removeFileQuietly(session.handoffFilePath)
      session.handoffFilePath = null
    }
  }

  private disposeSessionProcess(session: InternalSession): void {
    this.clearSignalTailTimer(session)
    this.clearSignalDebounceTimer(session)
    this.clearResizeCoalesceTimer(session)
    if (session.outputBatchTimer) {
      clearTimeout(session.outputBatchTimer)
      session.outputBatchTimer = null
    }
    session.outputBatchChunks = []
    session.outputBatchBytes = 0
    if (session.pendingCommandTimer) {
      clearTimeout(session.pendingCommandTimer)
      session.pendingCommandTimer = null
    }
    session.pendingCommandText = null
    this.cleanupSessionTempFiles(session)
    try {
      session.dataDisposable.dispose()
    } catch {
      /* ignore */
    }
    try {
      session.exitDisposable.dispose()
    } catch {
      /* ignore */
    }
    if (!session.exited) {
      session.exited = true
      try {
        session.pty.kill()
      } catch {
        /* ignore */
      }
    }
  }

  private toSummary(session: InternalSession): TerminalSessionSummary {
    return {
      id: session.id,
      title: session.title,
      titleLocked: session.titleLocked,
      cwd: session.cwd,
      shell: session.shell,
      cliId: session.cliId,
      ...(session.agentId ? { agentId: session.agentId } : {}),
      pid: session.pty.pid,
      cols: session.cols,
      rows: session.rows,
      createdAt: session.createdAt,
      lastActiveAt: session.lastActiveAt,
      exited: session.exited,
      exitCode: session.exitCode,
    }
  }
}
