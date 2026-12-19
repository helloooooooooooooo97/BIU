import WebSocket from 'ws'
import type { ResolvedConfig } from './config.ts'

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
  busy?: boolean
  updatedAt?: number
  lastMessageAt?: number
  eventCount?: number
  runtime?: string
  pinned?: boolean
  project?: { name?: string; path?: string }
  [key: string]: unknown
}

export interface WsFrame {
  type: string
  payload?: unknown
  ts?: number
  seq?: number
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

  // --------------------------------------------------------------- agent plane

  async listAgents(): Promise<AgentSummary[]> {
    const res = await this.get<{ sessions?: AgentSummary[] }>('/api/agents')
    return Array.isArray(res?.sessions) ? res.sessions : []
  }

  createAgent(input: { title?: string; runtime?: 'native' | 'acp'; projectPath?: string } = {}) {
    return this.post<{ id: string; title?: string; [key: string]: unknown }>('/api/agents', input)
  }

  getAgent(id: string, query: { turns?: number | 'all' } = {}) {
    return this.get<{
      id?: string
      events?: Array<Record<string, unknown>>
      busy?: boolean
      config?: Record<string, unknown>
      project?: { name?: string; path?: string }
      [key: string]: unknown
    }>(`/api/agents/${encodeURIComponent(id)}`, { turns: query.turns })
  }

  sendMessage(id: string, body: { text: string; wait?: boolean; kind?: 'wake' | 'inject' }, signal?: AbortSignal) {
    return this.post<{
      agentId?: string
      text?: string
      busy?: boolean
      queued?: boolean
      error?: string
      inbox?: unknown[]
      steps?: unknown
    }>(`/api/agents/${encodeURIComponent(id)}/messages`, body, signal)
  }

  cancelAgent(id: string) {
    return this.post<{ ok?: boolean }>(`/api/agents/${encodeURIComponent(id)}/cancel`, {})
  }

  patchAgentConfig(id: string, patch: Record<string, unknown>) {
    return this.request<Record<string, unknown>>('PATCH', `/api/agents/${encodeURIComponent(id)}/config`, { body: patch })
  }

  // ------------------------------------------------------------------- account

  me() {
    return this.get<{ id?: string; name?: string; email?: string; [key: string]: unknown }>('/api/account/me')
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

/** A live `/ws` subscription. The host pushes `{ type, payload, ts, seq }` frames; `hello` arrives first. */
export class EventStream {
  private socket: WebSocket | null = null
  private readonly listeners = new Set<FrameListener>()
  private closedByUser = false
  private readonly client: BiuClient
  hello: { workspaceId?: string; seq?: number } | null = null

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

  async connect(timeoutMs = 8_000): Promise<{ workspaceId?: string; seq?: number }> {
    const target = await this.client.wsTarget()
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(target.url, { headers: target.headers })
      this.socket = socket
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        socket.terminate()
        reject(new Error(`timed out waiting for /ws hello from ${this.client.host}`))
      }, timeoutMs)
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
          clearTimeout(timer)
          this.hello = (frame.payload as { workspaceId?: string; seq?: number }) ?? {}
          resolve(this.hello)
        }
        for (const listener of [...this.listeners]) listener(frame)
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
          reject(new Error(`/ws closed during handshake: ${why}`))
          return
        }
        if (!this.closedByUser) {
          for (const listener of [...this.listeners]) listener({ type: 'ws/closed', payload: { code, reason: String(reason) } })
        }
      })
    })
  }

  close() {
    this.closedByUser = true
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
