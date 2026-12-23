import { spawn, type ChildProcess } from 'node:child_process'
import { buildAcpProcessEnv, resolveAcpBinaryPath } from './presets.ts'
import { killProcessGroup, sanitizeAcpChildEnv, wrapAcpArgvWithOsPriority } from './process-priority.ts'

export const ACP_PROTOCOL_VERSION = 1
const DEFAULT_INIT_TIMEOUT_MS = 20_000
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
export const DEFAULT_LOAD_SESSION_TIMEOUT_MS = 60_000
const MAX_STDERR_TAIL_CHARS = 4_000

export interface AcpClientInfo {
  name: string
  version: string
  title?: string
}

export interface AcpInitializeResult {
  protocolVersion?: number
  agentInfo?: { name?: string; version?: string; title?: string }
  agentCapabilities?: {
    loadSession?: boolean
    promptCapabilities?: {
      image?: boolean
      audio?: boolean
      embeddedContext?: boolean
    }
    mcpCapabilities?: {
      http?: boolean
      sse?: boolean
    }
    [key: string]: unknown
  }
  authMethods?: Array<{ id?: string; name?: string; description?: string }>
  [key: string]: unknown
}

export interface AcpConfigOptionChoice {
  value: string
  name?: string
  description?: string
}

export interface AcpConfigOption {
  id: string
  name?: string
  category?: string
  type?: string
  currentValue?: string
  options: AcpConfigOptionChoice[]
}

export interface AcpMcpHeader {
  name: string
  value: string
}

export interface AcpMcpHttpServerSpec {
  type: 'http'
  name: string
  url: string
  headers: AcpMcpHeader[]
}

export interface AcpMcpStdioServerSpec {
  type?: 'stdio'
  name: string
  command: string
  args: string[]
  env?: AcpMcpHeader[]
}

export type AcpMcpServerSpec = AcpMcpHttpServerSpec | AcpMcpStdioServerSpec

export interface AcpSessionNewResult {
  sessionId: string
  models?: {
    currentModelId?: string
    availableModels?: Array<{ modelId: string; name?: string; description?: string }>
  }
  modes?: {
    currentModeId?: string
    availableModes?: Array<{ id: string; name?: string; description?: string }>
  }
  configOptions?: AcpConfigOption[]
  [key: string]: unknown
}

export interface AcpPromptContentBlock {
  type: 'text' | 'image' | 'resource_link'
  text?: string
  data?: string
  mimeType?: string
  uri?: string
  name?: string
}

export interface AcpPromptResult {
  stopReason?: string
  usage?: {
    inputTokens?: number
    outputTokens?: number
    totalTokens?: number
    cachedReadTokens?: number
    cacheReadTokens?: number
  }
  [key: string]: unknown
}

export interface AcpPermissionOption {
  optionId: string
  name?: string
  kind?: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string
}

export interface AcpPermissionRequestParams {
  sessionId?: string
  toolCall?: {
    toolCallId?: string
    title?: string
    kind?: string
    status?: string
    rawInput?: unknown
    locations?: Array<{ path?: string; line?: number }>
  }
  options?: AcpPermissionOption[]
}

export interface AcpPermissionOutcome {
  outcome: 'selected' | 'cancelled'
  optionId?: string
}

export interface AcpSessionUpdateParams {
  sessionId?: string
  update?: Record<string, unknown>
}

export interface AcpProcessExitInfo {
  code: number | null
  signal: NodeJS.Signals | null
  stderr: string
}

export type AcpProcessExitListener = (info: AcpProcessExitInfo) => void

export interface AcpClientHandlers {
  onSessionUpdate?: (params: AcpSessionUpdateParams) => void | Promise<void>
  onPermissionRequest?: (params: AcpPermissionRequestParams) => Promise<AcpPermissionOutcome>
  onExit?: (info: AcpProcessExitInfo) => void
}

export interface AcpSpawnOptions {
  command: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  clientInfo?: AcpClientInfo
}

interface PendingRpc {
  method: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer?: ReturnType<typeof setTimeout>
  cleanupAbort?: () => void
}

export function pickAcpPermissionOption(
  options: readonly AcpPermissionOption[] | undefined,
  allow: boolean,
): AcpPermissionOutcome {
  const list = Array.isArray(options) ? options.filter((o) => o && typeof o.optionId === 'string' && o.optionId) : []
  if (!list.length) return { outcome: 'cancelled' }
  if (allow) {
    const chosen =
      list.find((o) => o.kind === 'allow_once') ??
      list.find((o) => o.kind === 'allow_always') ??
      list.find((o) => /allow|approve|accept|yes/i.test(`${o.kind ?? ''} ${o.optionId} ${o.name ?? ''}`)) ??
      list[0]!
    return { outcome: 'selected', optionId: chosen.optionId }
  }
  const chosen =
    list.find((o) => o.kind === 'reject_once') ??
    list.find((o) => o.kind === 'reject_always') ??
    list.find((o) => /reject|deny|cancel|no/i.test(`${o.kind ?? ''} ${o.optionId} ${o.name ?? ''}`))
  return chosen ? { outcome: 'selected', optionId: chosen.optionId } : { outcome: 'cancelled' }
}

/**
 * 零依赖 ACP（Agent Client Protocol）JSON-RPC 2.0 over stdio NDJSON 客户端。
 * 兼容 gemini --acp / agy acp / claude-code-acp / codex-acp / opencode acp 等原生 ACP 进程。
 */
export class AcpStdioClient {
  private child: ChildProcess | null = null
  private nextId = 1
  private pending = new Map<number, PendingRpc>()
  private stdoutBuf = ''
  private stderrTail = ''
  private closed = false
  private handlers: AcpClientHandlers = {}
  private processExitListeners = new Set<AcpProcessExitListener>()
  private resolvedCommand = ''
  initResult: AcpInitializeResult | null = null

  constructor(private readonly opts: AcpSpawnOptions) {}

  setHandlers(handlers: AcpClientHandlers) {
    this.handlers = handlers
  }

  /**
   * Register a persistent process-exit listener that survives per-turn `setHandlers({})`
   * resets (e.g. pool cleanup & CLI token revocation on unexpected idle crashes).
   */
  onProcessExit(listener: AcpProcessExitListener): () => void {
    this.processExitListeners.add(listener)
    return () => {
      this.processExitListeners.delete(listener)
    }
  }

  getPid(): number | undefined {
    return this.child?.pid
  }

  isAlive(): boolean {
    return Boolean(!this.closed && this.child && this.child.exitCode === null && !this.child.killed)
  }

  getStderrTail(): string {
    return this.stderrTail.trim()
  }

  getResolvedCommand(): string {
    return this.resolvedCommand
  }

  async start(): Promise<void> {
    if (this.child) return
    const env = sanitizeAcpChildEnv(buildAcpProcessEnv(this.opts.env), 'acp')
    const command = this.opts.command.trim()
    if (!command) throw new Error('ACP command is required')
    const resolved = await resolveAcpBinaryPath(command, env)
    if (!resolved) {
      if (command === 'gemini') {
        throw new Error(
          '未找到 ACP 命令「gemini」，请先安装 @google/gemini-cli（npm i -g @google/gemini-cli），或将 ACP 启动命令改为 npx -y @google/gemini-cli --acp',
        )
      }
      if (command === 'agy') {
        throw new Error(
          '未找到 ACP 命令「agy」，请先安装 Antigravity CLI（curl -fsSL https://antigravity.google/cli/install.sh | bash），并运行 agy acp --login 登录',
        )
      }
      if (command === 'cursor-agent' || command === 'agent') {
        throw new Error(
          '未找到 Cursor CLI（cursor-agent / agent），请先安装：curl https://cursor.com/install -fsS | bash',
        )
      }
      throw new Error(`未找到 ACP 命令「${command}」，请确认已在本地安装并加入 PATH`)
    }
    this.resolvedCommand = resolved
    const args = Array.isArray(this.opts.args) ? [...this.opts.args] : []
    const cwd = this.opts.cwd?.trim() || process.cwd()
    const spawnArgv = wrapAcpArgvWithOsPriority([resolved, ...args], 'acp')

    const child = spawn(spawnArgv[0]!, spawnArgv.slice(1), {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    this.child = child

    child.stdin?.on('error', () => {
      /* 进程提前退出时的 EPIPE 由 exit 事件统一收口，避免未捕获流异常 */
    })

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      this.stdoutBuf += chunk
      this.drainStdoutLines()
    })

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      this.stderrTail += chunk
      if (this.stderrTail.length > MAX_STDERR_TAIL_CHARS) {
        this.stderrTail = this.stderrTail.slice(-MAX_STDERR_TAIL_CHARS)
      }
    })

    child.on('error', (error) => {
      this.failAllPending(new Error(`ACP 进程启动失败（${command}）：${error.message}`))
      this.closed = true
    })

    child.on('exit', (code, signal) => {
      this.closed = true
      const tail = this.getStderrTail()
      const suffix = tail ? `\n${tail}` : ''
      this.failAllPending(
        new Error(`ACP 进程已退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）${suffix}`),
      )
      const exitInfo: AcpProcessExitInfo = { code, signal, stderr: tail }
      try {
        this.handlers.onExit?.(exitInfo)
      } catch {
        /* ignore */
      }
      for (const listener of [...this.processExitListeners]) {
        try {
          listener(exitInfo)
        } catch {
          /* ignore */
        }
      }
    })
  }

  private drainStdoutLines() {
    while (true) {
      const nl = this.stdoutBuf.indexOf('\n')
      if (nl === -1) break
      const line = this.stdoutBuf.slice(0, nl).replace(/\r$/, '').trim()
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1)
      if (!line) continue
      let parsed: Record<string, unknown>
      try {
        const value = JSON.parse(line)
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue
        parsed = value as Record<string, unknown>
      } catch {
        // 忽略少数 CLI 在握手前打印到 stdout 的非 JSON 提示行，记入诊断日志尾部。
        this.stderrTail = `${this.stderrTail}\n[stdout] ${line}`.slice(-MAX_STDERR_TAIL_CHARS)
        continue
      }
      this.handleMessage(parsed)
    }
  }

  private handleMessage(msg: Record<string, unknown>) {
    const hasId = 'id' in msg && msg.id !== undefined && msg.id !== null
    const method = typeof msg.method === 'string' ? msg.method : ''

    // 1. Response to an outgoing client request
    if (hasId && !method) {
      const id = Number(msg.id)
      const entry = this.pending.get(id)
      if (!entry) return
      this.pending.delete(id)
      if (entry.timer) clearTimeout(entry.timer)
      entry.cleanupAbort?.()
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { code?: unknown; message?: unknown; data?: unknown }
        const detail = typeof errObj.message === 'string' ? errObj.message : JSON.stringify(errObj)
        const extra = errObj.data !== undefined ? ` (${typeof errObj.data === 'string' ? errObj.data : JSON.stringify(errObj.data)})` : ''
        entry.reject(new Error(`ACP ${entry.method} 失败 [${errObj.code ?? 'error'}]: ${detail}${extra}`))
      } else {
        entry.resolve(msg.result)
      }
      return
    }

    // 2. Incoming request from ACP agent to client (needs a JSON-RPC reply)
    if (hasId && method) {
      void this.handleIncomingRequest(msg.id as string | number, method, msg.params)
      return
    }

    // 3. Incoming notification from ACP agent
    if (!hasId && method === 'session/update') {
      const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as AcpSessionUpdateParams
      try {
        void Promise.resolve(this.handlers.onSessionUpdate?.(params)).catch(() => undefined)
      } catch {
        /* ignore */
      }
    }
  }

  private async handleIncomingRequest(id: string | number, method: string, params: unknown) {
    const safeReply = (payload: Record<string, unknown>) => {
      if (!this.isAlive()) return
      try {
        this.writeJson(payload)
      } catch {
        /* ignore if child exited while handling incoming request */
      }
    }
    if (method === 'session/request_permission') {
      const req = (params && typeof params === 'object' ? params : {}) as AcpPermissionRequestParams
      try {
        const outcome = this.handlers.onPermissionRequest
          ? await this.handlers.onPermissionRequest(req)
          : pickAcpPermissionOption(req.options, true)
        safeReply({ jsonrpc: '2.0', id, result: { outcome } })
      } catch (error) {
        safeReply({
          jsonrpc: '2.0',
          id,
          result: { outcome: { outcome: 'cancelled' } },
        })
        if (error instanceof Error && !/cancelled|aborted/i.test(error.message)) {
          this.stderrTail = `${this.stderrTail}\n[permission-error] ${error.message}`.slice(-MAX_STDERR_TAIL_CHARS)
        }
      }
      return
    }
    safeReply({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Client method not supported: ${method}`,
      },
    })
  }

  private writeJson(payload: Record<string, unknown>) {
    if (!this.child?.stdin || this.child.stdin.destroyed || this.closed) {
      throw new Error('ACP stdin is closed')
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`)
  }

  private failAllPending(error: Error) {
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.cleanupAbort?.()
      entry.reject(error)
    }
    this.pending.clear()
  }

  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    if (!this.isAlive()) {
      return Promise.reject(new Error(`ACP 进程未运行，无法调用 ${method}`))
    }
    if (opts?.signal?.aborted) {
      return Promise.reject(new Error('cancelled'))
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = () => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        if (entry.timer) clearTimeout(entry.timer)
        reject(new Error('cancelled'))
      }
      if (opts?.signal) {
        opts.signal.addEventListener('abort', onAbort, { once: true })
      }
      const timeoutMs = opts?.timeoutMs
      if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          const entry = this.pending.get(id)
          if (!entry) return
          this.pending.delete(id)
          entry.cleanupAbort?.()
          const tail = this.getStderrTail()
          reject(new Error(`ACP ${method} 超时（${timeoutMs}ms）${tail ? `\n${tail}` : ''}`))
        }, timeoutMs)
        timer.unref?.()
      }
      this.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        cleanupAbort: () => opts?.signal?.removeEventListener('abort', onAbort),
      })
      try {
        this.writeJson({
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        })
      } catch (error) {
        const entry = this.pending.get(id)
        if (entry) {
          this.pending.delete(id)
          if (entry.timer) clearTimeout(entry.timer)
          entry.cleanupAbort?.()
        }
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (!this.isAlive()) return
    try {
      this.writeJson({
        jsonrpc: '2.0',
        method,
        ...(params !== undefined ? { params } : {}),
      })
    } catch {
      /* ignore */
    }
  }

  async initialize(opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<AcpInitializeResult> {
    await this.start()
    const defaultTimeout = this.opts.command.trim() === 'npx' ? 45_000 : DEFAULT_INIT_TIMEOUT_MS
    const result = await this.request<AcpInitializeResult>(
      'initialize',
      {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: this.opts.clientInfo ?? {
          name: 'biu',
          title: 'BIU Workspace',
          version: '0.1.1',
        },
      },
      { timeoutMs: opts?.timeoutMs ?? defaultTimeout, signal: opts?.signal },
    )
    this.initResult = result ?? {}
    return this.initResult
  }

  async newSession(
    params: { cwd: string; mcpServers?: AcpMcpServerSpec[] },
    signal?: AbortSignal,
  ): Promise<AcpSessionNewResult> {
    return this.request<AcpSessionNewResult>(
      'session/new',
      {
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
      },
      { timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS, signal },
    )
  }

  async loadSession(
    params: { sessionId: string; cwd: string; mcpServers?: AcpMcpServerSpec[] },
    signal?: AbortSignal,
  ): Promise<AcpSessionNewResult | Record<string, unknown>> {
    return this.request(
      'session/load',
      {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
      },
      { timeoutMs: DEFAULT_LOAD_SESSION_TIMEOUT_MS, signal },
    )
  }

  async setModel(params: { sessionId: string; modelId: string }, signal?: AbortSignal): Promise<unknown> {
    return this.request(
      'session/set_model',
      {
        sessionId: params.sessionId,
        modelId: params.modelId,
      },
      { timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS, signal },
    )
  }

  async setConfigOption(
    params: { sessionId: string; configId: string; value: string },
    signal?: AbortSignal,
  ): Promise<{ configOptions?: AcpConfigOption[]; [key: string]: unknown }> {
    return this.request(
      'session/set_config_option',
      {
        sessionId: params.sessionId,
        configId: params.configId,
        value: params.value,
      },
      { timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS, signal },
    )
  }

  async prompt(
    params: { sessionId: string; prompt: AcpPromptContentBlock[] },
    signal?: AbortSignal,
  ): Promise<AcpPromptResult> {
    // coding turn 可能持续数分钟，这里不设短超时，靠 AbortSignal / 进程退出终止。
    return this.request<AcpPromptResult>(
      'session/prompt',
      {
        sessionId: params.sessionId,
        prompt: params.prompt,
      },
      { signal },
    )
  }

  cancel(sessionId: string): void {
    this.notify('session/cancel', { sessionId })
  }

  close(): void {
    if (this.closed && !this.child) return
    this.closed = true
    this.failAllPending(new Error('cancelled'))
    const child = this.child
    this.child = null
    if (!child) return
    try {
      child.stdin?.end()
    } catch {
      /* ignore */
    }
    killProcessGroup(child, 'SIGTERM')
    const forceKill = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          killProcessGroup(child, 'SIGKILL')
        }
      } catch {
        /* ignore */
      }
    }, 1500)
    forceKill.unref?.()
  }
}

export interface AcpProbeResult {
  ok: boolean
  latencyMs: number
  command: string
  args: string[]
  resolvedPath?: string
  protocolVersion?: number
  agentInfo?: AcpInitializeResult['agentInfo']
  agentCapabilities?: AcpInitializeResult['agentCapabilities']
  authMethods?: AcpInitializeResult['authMethods']
  detail: string
}

export async function probeAcpAgent(opts: {
  command: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  timeoutMs?: number
}): Promise<AcpProbeResult> {
  const startedAt = Date.now()
  const command = opts.command.trim()
  const args = Array.isArray(opts.args) ? opts.args : []
  const client = new AcpStdioClient({
    command,
    args,
    cwd: opts.cwd || process.cwd(),
    env: opts.env,
  })
  try {
    const defaultTimeout = command === 'npx' ? 45_000 : 15_000
    const init = await client.initialize({ timeoutMs: opts.timeoutMs ?? defaultTimeout })
    const agentName = init.agentInfo?.title || init.agentInfo?.name || command
    const agentVer = init.agentInfo?.version ? ` v${init.agentInfo.version}` : ''
    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      command,
      args,
      resolvedPath: client.getResolvedCommand() || undefined,
      protocolVersion: init.protocolVersion,
      agentInfo: init.agentInfo,
      agentCapabilities: init.agentCapabilities,
      authMethods: init.authMethods,
      detail: `ACP 握手成功：${agentName}${agentVer}（protocol v${init.protocolVersion ?? ACP_PROTOCOL_VERSION}）`,
    }
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      command,
      args,
      resolvedPath: client.getResolvedCommand() || undefined,
      detail: error instanceof Error ? error.message : String(error),
    }
  } finally {
    client.close()
  }
}
