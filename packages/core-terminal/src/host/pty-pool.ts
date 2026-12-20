import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { IPty, IPtyForkOptions } from 'node-pty'
import {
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
import { shellFileReadArg } from '../shared/cli-launchers.ts'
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

export type TerminalEvent =
  | { type: 'output'; data: string }
  | { type: 'title'; title: string }
  | { type: 'exit'; exitCode: number; signal?: number }

export type TerminalListener = (event: TerminalEvent) => void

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
  /** Called when a PTY exits on its own (not via destroy/restart). */
  onSessionExit?: (sessionId: string) => void
}

const DEFAULT_MAX_SESSIONS = 20
const DEFAULT_MAX_REPLAY_BYTES = 256 * 1024
const DEFAULT_COLS = 100
const DEFAULT_ROWS = 30
const DEFAULT_INITIAL_COMMAND_DELAY_MS = 180

// OSC 0 or OSC 2 window title sequence: ESC ] (0|2) ; <title> (BEL | ESC \)
// eslint-disable-next-line no-control-regex
const OSC_TITLE_RE = /\x1b\](?:0|2);([^\x07\x1b]*)(?:\x07|\x1b\\)/g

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
  createdAt: number
  lastActiveAt: number
  exited: boolean
  exitCode?: number
  pty: IPty
  replayChunks: string[]
  replayBytes: number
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
  private readonly onSessionExit?: (sessionId: string) => void

  constructor(options?: TerminalPtyPoolOptions) {
    this.maxSessions = options?.maxSessions ?? DEFAULT_MAX_SESSIONS
    this.maxReplayBytes = options?.maxReplayBytes ?? DEFAULT_MAX_REPLAY_BYTES
    this.spawnFn = options?.spawnFn ?? getDefaultPtySpawn()
    this.initialCommandDelayMs = options?.initialCommandDelayMs ?? DEFAULT_INITIAL_COMMAND_DELAY_MS
    this.defaultExtraEnv = options?.extraEnv
    this.onSessionExit = options?.onSessionExit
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

  createOrGet(
    req: CreateTerminalSessionRequest = {},
    extras?: TerminalSessionSpawnExtras,
  ): TerminalSessionSummary {
    const id = sanitizeId(req.id)
    const existing = this.sessions.get(id)
    if (existing) {
      // If a bare-shell session (no cliId) exists on this deterministic agent session ID,
      // and the caller is now launching an explicit CLI with an initialCommand, replace the bare shell.
      const upgradingBareShell = !existing.cliId && Boolean(req.cliId?.trim() && req.initialCommand?.trim())
      if (upgradingBareShell) {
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
        return this.toSummary(existing)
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
      extraEnv: extras?.extraEnv,
      mcpEndpoint: extras?.mcpEndpoint,
      biuCli: extras?.biuCli,
      agentResume: extras?.agentResume,
    })
    this.sessions.set(id, session)
    return this.toSummary(session)
  }

  attach(
    id: string,
    listener: TerminalListener,
  ): { session: TerminalSessionSummary; replay: string; detach: () => void } | null {
    const session = this.sessions.get(id)
    if (!session) return null
    session.lastActiveAt = Date.now()
    session.listeners.add(listener)
    const replay = session.replayChunks.join('')
    return {
      session: this.toSummary(session),
      replay,
      detach: () => {
        session.listeners.delete(listener)
      },
    }
  }

  write(id: string, data: string): boolean {
    const session = this.sessions.get(id)
    if (!session || session.exited || !data) return false
    session.lastActiveAt = Date.now()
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
    try {
      session.pty.resize(nextCols, nextRows)
    } catch {
      /* ignore resize race during process exit */
    }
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
    this.sessions.delete(id)
    session.listeners.clear()
    this.disposeSessionProcess(session)
    return true
  }

  destroyAll(): void {
    for (const session of this.sessions.values()) {
      session.listeners.clear()
      this.disposeSessionProcess(session)
    }
    this.sessions.clear()
  }

  private evictOldest(): void {
    let victim: InternalSession | null = null
    for (const candidate of this.sessions.values()) {
      // Prefer evicting detached sessions first, then oldest lastActiveAt
      if (!victim) {
        victim = candidate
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
      this.destroy(victimId)
      // Evicted sessions are killed too: let the host flush any sidecar transcript sync.
      try {
        this.onSessionExit?.(victimId)
      } catch {
        /* isolate callback errors */
      }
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
    let pendingCommand = opts.initialCommand?.trim() || null
    // When a persisted CLI tab re-creates its PTY session (e.g. after daemon restart, reboot, or reload)
    // without a one-shot `initialCommand` from localStorage, automatically fall back to the CLI's
    // interactive launch command so it starts the CLI and receives --resume / handoff injection
    // instead of dropping into a bare shell.
    if (!pendingCommand && cliLauncher) {
      if (effectiveCliId === 'biu') {
        pendingCommand =
          resolvedAgentId && isSafeCliSessionId(resolvedAgentId)
            ? `biu attach ${resolvedAgentId}`
            : cliLauncher.runCommand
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
      createdAt: now,
      lastActiveAt: now,
      exited: false,
      pty: ptyProc,
      replayChunks: [],
      replayBytes: 0,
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
      session.lastActiveAt = Date.now()
      this.appendReplay(session, data)
      if (!session.titleLocked) {
        const oscTitle = extractOscTitle(data)
        if (oscTitle && oscTitle !== session.title) {
          session.title = oscTitle
          this.emit(session, { type: 'title', title: oscTitle })
        }
      }
      this.emit(session, { type: 'output', data })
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
      session.exited = true
      session.exitCode = exitCode
      session.pendingCommandText = null
      if (session.pendingCommandTimer) {
        clearTimeout(session.pendingCommandTimer)
        session.pendingCommandTimer = null
      }
      this.cleanupSessionTempFiles(session)
      this.emit(session, { type: 'exit', exitCode, signal })
      try {
        this.onSessionExit?.(id)
      } catch {
        /* isolate callback errors */
      }
    })

    return session
  }

  private appendReplay(session: InternalSession, chunk: string): void {
    if (!chunk) return
    const bytes = Buffer.byteLength(chunk, 'utf8')
    if (bytes >= this.maxReplayBytes) {
      const sliced = chunk.slice(-Math.floor(this.maxReplayBytes / 2))
      session.replayChunks = [sliced]
      session.replayBytes = Buffer.byteLength(sliced, 'utf8')
      return
    }
    session.replayChunks.push(chunk)
    session.replayBytes += bytes
    while (session.replayBytes > this.maxReplayBytes && session.replayChunks.length > 1) {
      const removed = session.replayChunks.shift()!
      session.replayBytes -= Buffer.byteLength(removed, 'utf8')
    }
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
