import WebSocket from 'ws'
import type { ResolvedConfig } from './config.ts'
import type { HostAgentStateSnapshot } from './events.ts'

export class BiuHttpError extends Error {
  readonly status: number
  readonly body: unknown
  readonly code?: string

  constructor(status: number, body: unknown, method: string, path: string) {
    const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
    const detail =
      typeof record.error === 'string'
        ? record.error
        : typeof record.message === 'string'
          ? record.message
          : typeof body === 'string' && body
            ? body.slice(0, 300)
            : `HTTP ${status}`
    super(`${method} ${path} → ${status}: ${detail}`)
    this.status = status
    this.body = body
    this.code = typeof record.code === 'string' ? record.code : undefined
  }
}

export class BiuConnectionError extends Error {
  constructor(host: string, cause: unknown) {
    const reason = cause instanceof Error ? ((cause.cause as Error | undefined)?.message ?? cause.message) : String(cause)
    super(`cannot reach BIU host at ${host} (${reason}). Is the host running? Try \`biu doctor\`.`)
  }
}

export type Query = Record<string, string | number | boolean | undefined | null>

export interface CliMessageImage {
  name: string
  mime: string
  url: string
}

export interface RequestOptions {
  query?: Query
  body?: unknown
  signal?: AbortSignal
  headers?: Record<string, string>
}

export interface ClientOptions {
  host: string
  token?: string
  workspaceId?: string
  fetch?: typeof fetch
  userAgent?: string
}

export interface DbListOptions {
  q?: string
  limit?: number
  offset?: number
  filter?: Record<string, unknown>
  sort?: string
  dir?: 'asc' | 'desc'
  columns?: string
  viewId?: string
}

export interface AgentSummary {
  id: string
  title?: string
  agentState?: HostAgentStateSnapshot
  updatedAt?: number
  lastMessageAt?: number
  eventCount?: number
  runtime?: string
  pinned?: boolean
  project?: { name?: string; path?: string }
  [key: string]: unknown
}

export interface CreateAgentInput {
  title?: string
  runtime?: 'native' | 'acp'
  projectPath?: string
  createProject?: boolean
  acp?: Record<string, unknown> | null
  provider?: 'deepseek' | 'openai' | 'anthropic'
  model?: string
  templateId?: string
  agentMode?: string
  systemPrompt?: string
  extraTools?: string[]
  skills?: string[]
  tools?: string[]
  dependsOn?: string[]
  pipelineTitle?: string
  pipelinePrompt?: string
  handoffMode?: 'manual' | 'auto'
}

export interface CreateAgentResponse {
  id: string
  title?: string
  project?: {
    name?: string
    path?: string
    repoRoot?: string
    isWorktree?: boolean
    worktreeName?: string
    branch?: string
    raceId?: string
  }
  config?: Record<string, unknown>
  spawnedBy?: string
  spawnDepth?: number
  createdByAgent?: {
    kind: 'agent'
    agentId: string
    name?: string
    mascot?: { shape: string; color: string; eye?: number }
  }
  [key: string]: unknown
}

export type SwitchEngineRequest =
  | {
      kind: 'native'
      provider?: 'deepseek' | 'openai' | 'anthropic'
      model?: string
      setAsDefault?: boolean
    }
  | {
      kind: 'acp'
      acp: Record<string, unknown>
      setAsDefault?: boolean
    }
  | {
      kind: 'terminal-cli'
      cliId: string
      cwd?: string
      terminalSessionId?: string
      title?: string
      workspaceId?: string
    }
  | {
      kind: 'release-terminal'
    }

export interface SwitchEngineResponse {
  ok: true
  agentId: string
  agentState: HostAgentStateSnapshot
  config: Record<string, unknown> | null
  terminalSessionId?: string
  terminalSession?: {
    id: string
    cliId?: string
    agentId?: string
    title?: string
    cwd?: string
    exited?: boolean
  }
}

export interface InboxItem {
  id: string
  kind: 'wake' | 'inject' | string
  text: string
}

export interface ChatEndpointSummary {
  id: string
  label?: string
  provider?: string
  configured?: boolean
  note?: string
}

export interface ChatModelCatalogItem {
  id: string
  label?: string
  provider: string
  endpointId?: string
  model: string
  note?: string
  endpointConfigured?: boolean
}

export interface ChatConfigSummary {
  endpointId?: string
  provider?: string
  model?: string
  endpoints?: ChatEndpointSummary[]
  modelCatalog?: ChatModelCatalogItem[]
  [key: string]: unknown
}

export interface AcpPresetInfo {
  id: string
  label: string
  shortLabel?: string
  command: string
  args?: string[]
  commandLine?: string
  available?: boolean
  installedNative?: boolean
  viaNpx?: boolean
  note?: string
}

export interface AcpModelOption {
  modelId: string
  name?: string
  description?: string
}

export interface AcpConfigOption {
  id: string
  name?: string
  category?: string
  currentValue?: string
  options?: Array<{ value: string; name?: string; description?: string }>
}

export interface AcpModelCatalog {
  currentModelId?: string
  availableModels?: AcpModelOption[]
  configOptions?: AcpConfigOption[]
}

export interface WorkspaceSummary {
  id: string
  name?: string
  location?: 'device' | 'cloud'
  [key: string]: unknown
}

export interface WsFrame {
  type: string
  payload?: unknown
  ts?: number
  seq?: number
}

export interface CliSyncPayload {
  agentId: string
  terminalSessionId?: string
  cliId?: string
  remoteSessionId?: string
  transcriptPath?: string
  cwd?: string
  event?: string
}

export interface NotifyPayload {
  title: string
  body?: string
  level?: 'info' | 'success' | 'warning' | 'error'
  channel?: 'both' | 'toast' | 'inbox'
  kind?: 'system' | 'task' | 'session' | 'channel'
  href?: string
  durationMs?: number
}

/** Thin HTTP client over the BIU Host REST surface (`/api/db/*`, `/api/agents/*`, `/api/account/*`). */
export class BiuClient {
  readonly host: string
  readonly token: string
  readonly workspaceId: string
  private readonly fetchImpl: typeof fetch
  private readonly userAgent: string

  constructor(options: ClientOptions) {
    this.host = options.host.replace(/\/+$/, '')
    this.token = options.token ?? ''
    this.workspaceId = options.workspaceId ?? ''
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
    this.userAgent = options.userAgent ?? 'biu-cli'
  }

  static fromConfig(config: Pick<ResolvedConfig, 'host' | 'token' | 'workspaceId'>, extra: Partial<ClientOptions> = {}) {
    return new BiuClient({ host: config.host, token: config.token, workspaceId: config.workspaceId, ...extra })
  }

  authHeaders(): Record<string, string> {
    const headers: Record<string, string> = {}
    if (this.token) headers.authorization = `Bearer ${this.token}`
    if (this.workspaceId) headers['x-biu-workspace-id'] = this.workspaceId
    return headers
  }

  url(path: string, query?: Query): string {
    const url = new URL(path, `${this.host}/`)
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null || value === '') continue
      url.searchParams.set(key, String(value))
    }
    return url.toString()
  }

  async request<T = unknown>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': this.userAgent,
      'x-biu-client-id': 'biu-cli',
      ...this.authHeaders(),
      ...(options.headers ?? {}),
    }
    let body: string | undefined
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(options.body)
    }
    let res: Response
    try {
      res = await this.fetchImpl(this.url(path, options.query), { method, headers, body, signal: options.signal })
    } catch (error) {
      if ((error as { name?: string })?.name === 'AbortError') throw error
      throw new BiuConnectionError(this.host, error)
    }
    const text = await res.text()
    let parsed: unknown = text
    if (text) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = text
      }
    } else {
      parsed = null
    }
    if (!res.ok) throw new BiuHttpError(res.status, parsed, method, path)
    return parsed as T
  }

  get<T = unknown>(path: string, query?: Query, signal?: AbortSignal) {
    return this.request<T>('GET', path, { query, signal })
  }

  post<T = unknown>(path: string, body?: unknown, signal?: AbortSignal) {
    return this.request<T>('POST', path, { body: body ?? {}, signal })
  }

  // ---------------------------------------------------------------- data plane

  dbList(path: string, options: DbListOptions = {}) {
    return this.get<{ items?: unknown[]; total?: number; schema?: unknown; [key: string]: unknown }>('/api/db/list', {
      path: path || '/',
      q: options.q,
      limit: options.limit,
      offset: options.offset,
      filter: options.filter && Object.keys(options.filter).length ? JSON.stringify(options.filter) : undefined,
      sort: options.sort,
      dir: options.dir,
      columns: options.columns,
      viewId: options.viewId,
      includeSchema: '0',
    })
  }

  dbStat(path: string) {
    return this.get<Record<string, unknown>>('/api/db/stat', { path: path || '/' })
  }

  dbRead(path: string) {
    return this.get<Record<string, unknown>>('/api/db/read', { path })
  }

  dbContent(path: string) {
    return this.get<Record<string, unknown>>('/api/db/content', { path })
  }

  dbWriteContent(path: string, value: string, version?: number) {
    return this.post<Record<string, unknown>>('/api/db/content', {
      path,
      value,
      ...(typeof version === 'number' ? { version } : {}),
    })
  }

  dbCreate(collection: string, records: Array<Record<string, unknown>>) {
    return this.post<Record<string, unknown>>('/api/db/create', { path: collection, records })
  }

  dbUpdate(path: string, content: Record<string, unknown>) {
    return this.post<Record<string, unknown>>('/api/db/update', { path, content })
  }

  dbDelete(path: string, options: { purge?: boolean } = {}) {
    return this.post<Record<string, unknown>>('/api/db/delete', { path, ...(options.purge ? { purge: true } : {}) })
  }

  dbAction(path: string, action: string, args?: Record<string, unknown>) {
    return this.post<unknown>('/api/db/action', { path, action, ...(args && Object.keys(args).length ? { args } : {}) })
  }

  notify(payload: NotifyPayload) {
    return this.post<{ ok: boolean; id?: string; channel?: string; level?: string; noticeId?: string }>(
      '/api/db/notices/notify',
      payload,
    )
  }

  // ------------------------------------------------------------ terminal plane

  /** Ask the host to sync an external CLI's (Claude/Codex/Gemini) transcript into the bound BIU agent. */
  cliSync(payload: CliSyncPayload, signal?: AbortSignal) {
    return this.post<{ ok?: boolean; agentId?: string; remoteSessionId?: string; syncedCount?: number }>(
      '/api/terminal/cli-sync',
      payload,
      signal,
    )
  }

  // --------------------------------------------------------------- agent plane

  async listAgents(): Promise<AgentSummary[]> {
    const res = await this.get<{ sessions?: AgentSummary[] }>('/api/agents')
    return Array.isArray(res?.sessions) ? res.sessions : []
  }

  createAgent(input: CreateAgentInput = {}) {
    return this.post<CreateAgentResponse>('/api/agents', input)
  }

  getAgent(id: string, query: { turns?: number | 'all' } = {}) {
    return this.get<{
      id?: string
      events?: Array<Record<string, unknown>>
      agentState?: HostAgentStateSnapshot
      config?: Record<string, unknown>
      project?: { name?: string; path?: string }
      [key: string]: unknown
    }>(`/api/agents/${encodeURIComponent(id)}`, { turns: query.turns })
  }

  sendMessage(
    id: string,
    body: { text: string; wait?: boolean; kind?: 'wake' | 'inject'; images?: CliMessageImage[] },
    signal?: AbortSignal,
  ) {
    return this.post<{
      agentId?: string
      text?: string
      agentState?: HostAgentStateSnapshot
      queued?: boolean
      error?: string
      inbox?: unknown[]
      steps?: unknown
    }>(`/api/agents/${encodeURIComponent(id)}/messages`, body, signal)
  }

  cancelAgent(id: string) {
    return this.post<{ ok?: boolean; agentState?: HostAgentStateSnapshot }>(`/api/agents/${encodeURIComponent(id)}/cancel`, {})
  }

  switchAgentEngine(id: string, req: SwitchEngineRequest, signal?: AbortSignal) {
    return this.post<SwitchEngineResponse>(`/api/agents/${encodeURIComponent(id)}/engine`, req, signal)
  }

  /** `GET /api/agents/:id/inbox` — queued wake / inject items waiting for the agent. */
  async listInbox(id: string): Promise<InboxItem[]> {
    const res = await this.get<{ inbox?: InboxItem[] }>(`/api/agents/${encodeURIComponent(id)}/inbox`)
    return Array.isArray(res?.inbox) ? res.inbox : []
  }

  flushInbox(id: string) {
    return this.post<{ agentId?: string; flushed?: boolean; inbox?: InboxItem[] }>(`/api/agents/${encodeURIComponent(id)}/inbox/flush`, {})
  }

  dropInbox(id: string, itemId: string) {
    return this.post<{ ok?: boolean; inbox?: InboxItem[] }>(`/api/agents/${encodeURIComponent(id)}/inbox/drop`, { id: itemId })
  }

  patchInbox(id: string, itemId: string, text: string) {
    return this.post<{ ok?: boolean; inbox?: InboxItem[] }>(`/api/agents/${encodeURIComponent(id)}/inbox/patch`, { id: itemId, text })
  }

  patchAgentConfig(id: string, patch: Record<string, unknown>) {
    return this.request<Record<string, unknown>>('PATCH', `/api/agents/${encodeURIComponent(id)}/config`, { body: patch })
  }

  createPipelineLoop(
    agentId: string,
    body: {
      maxIterations?: number
      loopMode?: 'manual' | 'auto'
      stopOnNoChange?: boolean
      seedPrompt?: string
      title?: string
    } = {},
  ) {
    return this.post<{ ok?: boolean; loop: Record<string, unknown> }>(
      `/api/agents/${encodeURIComponent(agentId)}/pipeline/loop`,
      body,
    )
  }

  getPipelineLoop(loopRunId: string) {
    return this.get<{ loop: Record<string, unknown> }>(
      `/api/pipeline-loops/${encodeURIComponent(loopRunId)}`,
    )
  }

  patchPipelineLoop(
    loopRunId: string,
    body: {
      loopMode?: 'manual' | 'auto'
      maxIterations?: number
      stopOnNoChange?: boolean
      seedPrompt?: string
    },
  ) {
    return this.request<{ ok?: boolean; loop: Record<string, unknown> }>(
      'PATCH',
      `/api/pipeline-loops/${encodeURIComponent(loopRunId)}`,
      { body },
    )
  }

  continuePipelineLoop(loopRunId: string, body: { seedPrompt?: string } = {}) {
    return this.post<{ ok?: boolean; loop: Record<string, unknown> }>(
      `/api/pipeline-loops/${encodeURIComponent(loopRunId)}/continue`,
      body,
    )
  }

  stopPipelineLoop(loopRunId: string) {
    return this.post<{ ok?: boolean; loop: Record<string, unknown> }>(
      `/api/pipeline-loops/${encodeURIComponent(loopRunId)}/stop`,
      {},
    )
  }

  getChatConfig() {
    return this.get<ChatConfigSummary>('/api/chat/config')
  }

  async listAcpPresets(): Promise<{ supported: boolean; presets: AcpPresetInfo[] }> {
    const res = await this.get<{ supported?: boolean; presets?: AcpPresetInfo[] }>('/api/chat/acp/presets')
    return {
      supported: Boolean(res?.supported),
      presets: Array.isArray(res?.presets) ? res.presets : [],
    }
  }

  async probeAcpModels(input: {
    preset?: string
    command: string
    args?: string[]
    model?: string
    cwd?: string
  }): Promise<AcpModelCatalog | null> {
    const res = await this.post<{ ok?: boolean; models?: AcpModelCatalog | null }>('/api/chat/acp/models', input)
    return res?.models && typeof res.models === 'object' ? res.models : null
  }

  // ------------------------------------------------------------------- account

  me() {
    return this.get<{ id?: string; name?: string; email?: string; [key: string]: unknown }>('/api/account/me')
  }

  /** `GET /api/account/workspaces` — device + cloud workspaces visible to the signed-in account. */
  async listWorkspaces(): Promise<WorkspaceSummary[]> {
    const res = await this.get<{ workspaces?: WorkspaceSummary[] }>('/api/account/workspaces')
    return Array.isArray(res?.workspaces) ? res.workspaces : []
  }

  activeWorkspace() {
    return this.get<{ workspaceId?: string | null; location?: string }>('/api/account/active')
  }

  login(email: string, password: string) {
    return this.post<{ id?: string; name?: string; token?: string; workspaceId?: string }>('/api/account/login', {
      email,
      password,
    })
  }

  logout() {
    return this.post<{ ok?: boolean }>('/api/account/logout', {})
  }

  healthz() {
    return this.request<Record<string, unknown>>('GET', '/healthz').catch((error: unknown) => {
      if (error instanceof BiuHttpError) return { ok: false, status: error.status, ...(error.body as object) }
      throw error
    })
  }

  wsTicket() {
    return this.post<{ ticket: string; exp?: number; workspaceId?: string }>('/api/ws-ticket', {})
  }

  /**
   * Resolve the `/ws` URL and handshake headers.
   * With a session token, prefer a single-use `wsTicket` (keeps the long-lived token out of URLs, same as the web client);
   * when ticket minting is unavailable, fall back to `Authorization: Bearer` on the upgrade request.
   */
  async wsTarget(): Promise<{ url: string; headers: Record<string, string> }> {
    const url = new URL('/ws', `${this.host}/`)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    if (this.token) {
      try {
        const issued = await this.wsTicket()
        if (issued?.ticket) {
          url.searchParams.set('wsTicket', issued.ticket)
          return { url: url.toString(), headers: { 'user-agent': this.userAgent } }
        }
      } catch (error) {
        if (error instanceof BiuConnectionError) throw error
        /* fall back to bearer header */
      }
    }
    if (this.workspaceId) url.searchParams.set('workspaceId', this.workspaceId)
    return { url: url.toString(), headers: { 'user-agent': this.userAgent, ...this.authHeaders() } }
  }
}

export type FrameListener = (frame: WsFrame) => void

export interface EventStreamConnectOptions {
  /** Handshake timeout (default 8000ms). */
  timeoutMs?: number
  /** Re-open the socket after an unexpected close (default false). Never retries on 4401/4403. */
  autoReconnect?: boolean
  /** Max consecutive reconnect attempts before giving up (default Infinity). */
  maxRetries?: number
  /** First backoff delay (default 500ms); doubles each attempt. */
  baseDelayMs?: number
  /** Backoff ceiling (default 10000ms). */
  maxDelayMs?: number
}

type HelloPayload = { workspaceId?: string; seq?: number }

/** Handshake failure carrying the ws close code (when the server closed the socket). */
class HandshakeError extends Error {
  readonly closeCode?: number
  constructor(message: string, closeCode?: number) {
    super(message)
    this.closeCode = closeCode
  }
}

const FATAL_CLOSE_CODES = new Set([4401, 4403])

/** A live `/ws` subscription. The host pushes `{ type, payload, ts, seq }` frames; `hello` arrives first. */
export class EventStream {
  private socket: WebSocket | null = null
  private readonly listeners = new Set<FrameListener>()
  private closedByUser = false
  private readonly client: BiuClient
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempt = 0
  private opts: Required<Omit<EventStreamConnectOptions, 'autoReconnect'>> & { autoReconnect: boolean } = {
    timeoutMs: 8_000,
    autoReconnect: false,
    maxRetries: Infinity,
    baseDelayMs: 500,
    maxDelayMs: 10_000,
  }
  hello: HelloPayload | null = null

  constructor(client: BiuClient) {
    this.client = client
  }

  on(listener: FrameListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  get isOpen() {
    return this.socket?.readyState === WebSocket.OPEN
  }

  private emit(frame: WsFrame) {
    for (const listener of [...this.listeners]) listener(frame)
  }

  async connect(options?: number | EventStreamConnectOptions): Promise<HelloPayload> {
    const given = typeof options === 'number' ? { timeoutMs: options } : (options ?? {})
    this.opts = {
      timeoutMs: given.timeoutMs ?? 8_000,
      autoReconnect: given.autoReconnect ?? false,
      maxRetries: given.maxRetries ?? Infinity,
      baseDelayMs: given.baseDelayMs ?? 500,
      maxDelayMs: given.maxDelayMs ?? 10_000,
    }
    this.closedByUser = false
    return this.openSocket()
  }

  private async openSocket(): Promise<HelloPayload> {
    const target = await this.client.wsTarget()
    if (this.closedByUser) throw new Error('event stream closed')
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(target.url, { headers: target.headers })
      this.socket = socket
      let settled = false
      let established = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        socket.terminate()
        reject(new HandshakeError(`timed out waiting for /ws hello from ${this.client.host}`))
      }, this.opts.timeoutMs)
      timer.unref?.()
      socket.on('message', (data) => {
        let frame: WsFrame
        try {
          frame = JSON.parse(String(data)) as WsFrame
        } catch {
          return
        }
        if (!frame || typeof frame.type !== 'string') return
        if (frame.type === 'hello' && !settled) {
          settled = true
          established = true
          clearTimeout(timer)
          this.hello = (frame.payload as HelloPayload) ?? {}
          resolve(this.hello)
        }
        this.emit(frame)
      })
      socket.on('error', (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(new BiuConnectionError(this.client.host, error))
      })
      socket.on('close', (code, reason) => {
        clearTimeout(timer)
        if (!settled) {
          settled = true
          const why = code === 4401 ? 'unauthorized (run `biu login`)' : code === 4403 ? 'workspace forbidden' : String(reason || code)
          reject(new HandshakeError(`/ws closed during handshake: ${why}`, code))
          return
        }
        if (!established || this.closedByUser || this.socket !== socket) return
        this.handleUnexpectedClose(code, String(reason))
      })
    })
  }

  private handleUnexpectedClose(code: number, reason: string) {
    if (!this.opts.autoReconnect || FATAL_CLOSE_CODES.has(code)) {
      this.emit({ type: 'ws/closed', payload: { code, reason } })
      return
    }
    this.scheduleReconnect(code, reason)
  }

  private scheduleReconnect(code: number, reason: string) {
    if (this.closedByUser) return
    if (this.reconnectAttempt >= this.opts.maxRetries) {
      this.emit({ type: 'ws/closed', payload: { code, reason } })
      return
    }
    const attempt = ++this.reconnectAttempt
    const delayMs = Math.min(this.opts.maxDelayMs, this.opts.baseDelayMs * 2 ** (attempt - 1))
    this.emit({ type: 'ws/reconnecting', payload: { attempt, delayMs, code } })
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.attemptReconnect(attempt, code, reason)
    }, delayMs)
  }

  private async attemptReconnect(attempt: number, code: number, reason: string) {
    if (this.closedByUser) return
    try {
      const hello = await this.openSocket()
      if (this.closedByUser) return
      this.reconnectAttempt = 0
      this.emit({ type: 'ws/reconnected', payload: { attempt, hello } })
    } catch (error) {
      if (this.closedByUser) return
      const closeCode = error instanceof HandshakeError ? error.closeCode : undefined
      if (closeCode !== undefined && FATAL_CLOSE_CODES.has(closeCode)) {
        this.emit({ type: 'ws/closed', payload: { code: closeCode, reason: error instanceof Error ? error.message : String(reason) } })
        return
      }
      this.scheduleReconnect(closeCode ?? code, error instanceof Error ? error.message : reason)
    }
  }

  close() {
    this.closedByUser = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    const socket = this.socket
    this.socket = null
    if (!socket) return
    try {
      socket.close()
    } catch {
      /* ignore */
    }
  }
}
