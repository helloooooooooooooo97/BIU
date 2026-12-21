import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import type { HostAgentState, HostAgentStateSnapshot } from '../events.ts'
import type { CliIO } from '../io.ts'

export interface RecordedRequest {
  method: string
  path: string
  query: Record<string, string>
  headers: IncomingMessage['headers']
  body: unknown
}

export type RouteResult = { status?: number; body?: unknown } | undefined
export type RouteHandler = (req: RecordedRequest, params: Record<string, string>) => RouteResult | Promise<RouteResult>

export type ScriptStep =
  | { event: Record<string, unknown> }
  | {
      state: HostAgentState
      step?: number
      waitingCount?: number
      waitingSource?: 'approval' | 'terminal-prompt'
      errorReason?: string
      lastTurnEndReason?: string
      revision?: number
    }
  | { delayMs: number }

export interface MockHostOptions {
  /** When set, `/api/*` (except login) and `/ws` require `Bearer <token>` or a minted `wsTicket`. */
  token?: string
  /** Disable `/api/ws-ticket` (exercise the Bearer-header fallback). */
  ticketDisabled?: boolean
  /** Emit a stale tail of a previous turn before the scripted turn. */
  staleFirst?: boolean
  script?: (agentId: string, text: string) => ScriptStep[]
}

export function defaultScript(agentId: string, text: string): ScriptStep[] {
  void agentId
  return [
    { state: 'working', step: 1 },
    { event: { type: 'user/message', text, kind: 'wake' } },
    { event: { type: 'turn/start', turn: 1 } },
    { event: { type: 'step/start', turn: 1, step: 1 } },
    { event: { type: 'assistant/chunk', text: 'Thinking about it', channel: 'reasoning' } },
    { event: { type: 'assistant/chunk', text: 'Let me ' } },
    { event: { type: 'assistant/chunk', text: 'check.' } },
    { event: { type: 'tool/call', id: 'call-1', name: 'db_list', arguments: '{"path":', partial: true } },
    { event: { type: 'tool/call', id: 'call-1', name: 'db_list', arguments: '{"path":"/pages"}' } },
    { event: { type: 'tool/result', id: 'call-1', name: 'db_list', ok: true, detail: '3 records\n- a\n- b' } },
    { event: { type: 'assistant/message', text: 'Let me check.', tool_calls: [{ id: 'call-1', name: 'db_list', arguments: '{}' }] } },
    { event: { type: 'step/end', turn: 1, step: 1 } },
    { event: { type: 'step/start', turn: 1, step: 2 } },
    { event: { type: 'assistant/chunk', text: 'Done: ' } },
    { event: { type: 'assistant/chunk', text: '3 pages.' } },
    { event: { type: 'assistant/message', text: 'Done: 3 pages.' } },
    { event: { type: 'step/end', turn: 1, step: 2 } },
    { event: { type: 'turn/end', turn: 1, reason: 'complete' } },
    { state: 'idle', lastTurnEndReason: 'complete' },
  ]
}

export class MockHost {
  readonly server: Server
  readonly wss: WebSocketServer
  readonly requests: RecordedRequest[] = []
  readonly wsConnections: Array<{ url: string; headers: IncomingMessage['headers'] }> = []
  readonly sockets = new Set<WebSocket>()
  readonly routes = new Map<string, RouteHandler>()
  readonly agents: Array<Record<string, unknown>> = [
    { id: 'agent-old', title: 'Old agent', updatedAt: 1_000 },
    { id: 'agent-recent', title: 'Recent agent', updatedAt: 5_000, lastMessageAt: 9_000 },
  ]
  readonly agentStates = new Map<string, HostAgentStateSnapshot>()
  readonly history = new Map<string, Array<Record<string, unknown>>>()
  readonly tickets = new Set<string>()
  url = ''
  private readonly options: MockHostOptions
  private seq = 0
  private nextAgent = 1
  private readonly running = new Map<string, { cancelled: boolean }>()

  constructor(options: MockHostOptions = {}) {
    this.options = options
    this.server = createServer((req, res) => {
      void this.handle(req, res)
    })
    this.wss = new WebSocketServer({ noServer: true })
    this.server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname !== '/ws') {
        socket.destroy()
        return
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wsConnections.push({ url: req.url ?? '', headers: req.headers })
        const ticket = url.searchParams.get('wsTicket') ?? ''
        const bearer = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''))?.[1] ?? ''
        let authorized = !this.options.token
        if (ticket && this.tickets.delete(ticket)) authorized = true
        else if (ticket) authorized = false
        else if (this.options.token && bearer === this.options.token) authorized = true
        if (!authorized) {
          ws.close(4401, 'tenant')
          return
        }
        this.sockets.add(ws)
        ws.on('close', () => this.sockets.delete(ws))
        ws.send(JSON.stringify({ type: 'hello', payload: { ok: true, workspaceId: 'ws-1', seq: this.seq } }))
      })
    })
  }

  async start() {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    const { port } = this.server.address() as AddressInfo
    this.url = `http://127.0.0.1:${port}`
    return this
  }

  async close() {
    for (const socket of this.sockets) socket.terminate()
    this.wss.close()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }

  route(key: string, handler: RouteHandler) {
    this.routes.set(key, handler)
  }

  find(method: string, path: string) {
    return this.requests.filter((req) => req.method === method && req.path === path)
  }

  broadcast(frame: Record<string, unknown>) {
    const data = JSON.stringify(frame)
    for (const socket of this.sockets) socket.send(data)
  }

  emitEvent(agentId: string, event: Record<string, unknown>) {
    const seq = ++this.seq
    this.broadcast({ type: 'session', payload: { agentId, event: { ...event, seq, ts: Date.now() } }, ts: Date.now(), seq })
  }

  makeAgentState(
    agentId: string,
    state: HostAgentState = 'idle',
    extra: Partial<Omit<HostAgentStateSnapshot, 'agentId' | 'state'>> = {},
  ): HostAgentStateSnapshot {
    const prev = this.agentStates.get(agentId)
    const revision = extra.revision ?? (prev ? prev.revision + 1 : 1)
    const snapshot: HostAgentStateSnapshot = {
      agentId,
      revision,
      state,
      engine: extra.engine ?? prev?.engine ?? { kind: 'native' },
      updatedAt: extra.updatedAt ?? Date.now(),
      ...(extra.step !== undefined ? { step: extra.step } : {}),
      ...(extra.waitingCount !== undefined ? { waitingCount: extra.waitingCount } : {}),
      ...(extra.waitingSource !== undefined ? { waitingSource: extra.waitingSource } : {}),
      ...(extra.errorReason !== undefined ? { errorReason: extra.errorReason } : {}),
      ...(extra.lastTurnEndedAt !== undefined ? { lastTurnEndedAt: extra.lastTurnEndedAt } : {}),
      ...(extra.lastTurnEndReason !== undefined ? { lastTurnEndReason: extra.lastTurnEndReason } : {}),
      ...(extra.lastCompletedRevision !== undefined ? { lastCompletedRevision: extra.lastCompletedRevision } : {}),
    }
    if (!prev || snapshot.revision >= prev.revision) this.agentStates.set(agentId, snapshot)
    return snapshot
  }

  getAgentState(agentId: string): HostAgentStateSnapshot {
    return this.agentStates.get(agentId) ?? this.makeAgentState(agentId, 'idle')
  }

  emitAgentState(
    agentId: string,
    state: HostAgentState,
    extra: Partial<Omit<HostAgentStateSnapshot, 'agentId' | 'state'>> = {},
  ): HostAgentStateSnapshot {
    const snapshot = this.makeAgentState(agentId, state, extra)
    this.broadcast({ type: 'agent/state', payload: snapshot, ts: Date.now() })
    return snapshot
  }

  async playScript(agentId: string, text: string) {
    const state = { cancelled: false }
    this.running.set(agentId, state)
    if (this.options.staleFirst) {
      this.emitEvent(agentId, { type: 'assistant/chunk', text: 'STALE previous turn' })
      this.emitEvent(agentId, { type: 'assistant/message', text: 'STALE previous turn' })
      this.emitEvent(agentId, { type: 'turn/end', turn: 0, reason: 'complete' })
    }
    const steps = (this.options.script ?? defaultScript)(agentId, text)
    for (const step of steps) {
      if (state.cancelled) break
      await new Promise((resolve) => setTimeout(resolve, 'delayMs' in step ? step.delayMs : 2))
      if (state.cancelled) break
      if ('event' in step) this.emitEvent(agentId, step.event)
      else if ('state' in step) {
        const { state: agentState, ...extra } = step
        this.emitAgentState(agentId, agentState, extra)
      }
    }
    if (state.cancelled) {
      this.emitEvent(agentId, { type: 'turn/end', turn: 1, reason: 'cancelled' })
      this.emitAgentState(agentId, 'idle', { lastTurnEndReason: 'cancelled' })
    }
    this.running.delete(agentId)
  }

  private authorized(req: RecordedRequest) {
    if (!this.options.token) return true
    if (req.path === '/api/account/login' || req.path === '/healthz') return true
    return req.headers.authorization === `Bearer ${this.options.token}`
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const rawBody = Buffer.concat(chunks).toString('utf8')
    let body: unknown = undefined
    if (rawBody) {
      try {
        body = JSON.parse(rawBody)
      } catch {
        body = rawBody
      }
    }
    const recorded: RecordedRequest = {
      method: req.method ?? 'GET',
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      headers: req.headers,
      body,
    }
    this.requests.push(recorded)
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    }
    if (!this.authorized(recorded)) {
      send(401, { error: '未登录', code: 'UNAUTHORIZED' })
      return
    }
    for (const [key, handler] of this.routes) {
      const [method, pattern] = key.split(' ') as [string, string]
      const params = matchPath(pattern, url.pathname)
      if (method === recorded.method && params) {
        const result = await handler(recorded, params)
        if (result) {
          send(result.status ?? 200, result.body ?? {})
          return
        }
      }
    }
    const result = this.defaultRoute(recorded)
    send(result.status ?? 200, result.body ?? {})
  }

  private defaultRoute(req: RecordedRequest): { status?: number; body?: unknown } {
    const { method, path } = req
    const body = (req.body ?? {}) as Record<string, unknown>
    if (method === 'GET' && path === '/healthz') return { body: { ok: true } }
    if (method === 'GET' && path === '/api/account/me') {
      return this.options.token ? { body: { id: 'acc-1', name: 'Ada' } } : { status: 401, body: { error: '未登录' } }
    }
    if (method === 'GET' && path === '/api/account/active') return { body: { workspaceId: 'ws-1', location: 'device' } }
    if (method === 'POST' && path === '/api/account/login') {
      if (body.email === 'ada@biu.dev' && body.password === 'pw') {
        return { body: { id: 'acc-1', name: 'Ada', token: 'tok-login', workspaceId: 'ws-login' } }
      }
      return { status: 401, body: { error: '邮箱或密码错误' } }
    }
    if (method === 'POST' && path === '/api/account/logout') return { body: { ok: true } }
    if (method === 'POST' && path === '/api/ws-ticket') {
      if (this.options.ticketDisabled || !this.options.token) return { status: 401, body: { error: '需要登录并指定空间' } }
      const ticket = `biu_wst_${this.tickets.size + 1}_${Date.now()}`
      this.tickets.add(ticket)
      return { body: { ticket, exp: Date.now() + 30_000, workspaceId: 'ws-1' } }
    }
    if (method === 'GET' && path === '/api/agents') {
      return {
        body: {
          sessions: this.agents.map((agent) => ({
            ...agent,
            agentState: this.agentStates.get(String(agent.id)) ?? (agent.agentState as HostAgentStateSnapshot | undefined) ?? this.getAgentState(String(agent.id)),
          })),
        },
      }
    }
    if (method === 'POST' && path === '/api/agents') {
      const id = `agent-new-${this.nextAgent++}`
      const agentState = this.makeAgentState(id, 'idle')
      this.agents.push({ id, title: body.title, updatedAt: Date.now() + 100_000 })
      return { status: 201, body: { id, version: 1, title: body.title, agentState } }
    }
    const agentMatch = /^\/api\/agents\/([^/]+)(\/.*)?$/.exec(path)
    if (agentMatch) {
      const id = decodeURIComponent(agentMatch[1]!)
      const sub = agentMatch[2] ?? ''
      const known = this.agents.find((agent) => agent.id === id)
      if (!known) return { status: 404, body: { error: 'unknown session' } }
      if (method === 'GET' && sub === '') {
        return { body: { id, agentState: this.getAgentState(id), events: this.history.get(id) ?? [], config: { title: known.title } } }
      }
      if (method === 'PATCH' && sub === '/config') return { body: { id, config: body } }
      if (method === 'POST' && sub === '/engine') {
        const kind = body.kind === 'acp' || body.kind === 'terminal-cli' ? body.kind : 'native'
        const engine =
          kind === 'acp'
            ? { kind: 'acp' as const, acp: (body.acp as Record<string, unknown>) ?? {} }
            : kind === 'terminal-cli'
              ? {
                  kind: 'terminal-cli' as const,
                  terminal: {
                    cliId: String(body.cliId ?? 'claude'),
                    terminalSessionId: String(body.terminalSessionId ?? `agent-${id}`),
                    fallbackKind: 'native' as const,
                  },
                }
              : {
                  kind: 'native' as const,
                  ...(typeof body.provider === 'string' ? { provider: body.provider as 'deepseek' | 'openai' | 'anthropic' } : {}),
                  ...(typeof body.model === 'string' ? { model: body.model } : {}),
                }
        const agentState = this.emitAgentState(id, 'idle', { engine })
        return {
          body: {
            ok: true,
            agentId: id,
            agentState,
            config: { title: known.title, runtime: kind === 'acp' ? 'acp' : 'native' },
          },
        }
      }
      if (method === 'POST' && sub === '/messages') {
        const text = String(body.text ?? '')
        if (body.wait === true) {
          return {
            body: {
              agentId: id,
              text: 'Done: 3 pages.',
              agentState: this.makeAgentState(id, 'idle', { lastTurnEndReason: 'complete' }),
              queued: false,
              inbox: [],
            },
          }
        }
        setTimeout(() => void this.playScript(id, text), 5)
        return { body: { agentId: id, agentState: this.makeAgentState(id, 'working'), queued: true, inbox: [] } }
      }
      if (method === 'POST' && sub === '/cancel') {
        const state = this.running.get(id)
        if (state) state.cancelled = true
        return { body: { ok: true, agentState: this.getAgentState(id) } }
      }
    }
    if (method === 'GET' && path === '/api/db/list') {
      return {
        body: {
          items: [
            { id: 'p1', title: 'First page', updatedAt: Date.now() - 120_000 },
            { id: 'p2', title: 'Second page' },
          ],
          total: 5,
        },
      }
    }
    if (method === 'GET' && path === '/api/db/stat') {
      return { body: { kind: 'collection', path: req.query.path, label: 'Pages', total: 5, schema: { fields: [{ name: 'title' }, { name: 'tag' }] } } }
    }
    if (method === 'GET' && path === '/api/db/read') {
      return { body: { kind: 'record', path: req.query.path, value: { id: 'p1', title: 'First page', status: 'draft' } } }
    }
    if (method === 'GET' && path === '/api/db/content') {
      return { body: { path: req.query.path, value: '# Hello\n\nBody text', version: 3 } }
    }
    if (method === 'POST' && path === '/api/db/content') return { body: { ok: true, path: body.path, version: 4 } }
    if (method === 'POST' && path === '/api/db/create') return { body: { ok: true, path: body.path, ids: ['new-1'] } }
    if (method === 'POST' && path === '/api/db/update') return { body: { ok: true, path: body.path } }
    if (method === 'POST' && path === '/api/db/delete') return { body: { ok: true, path: body.path, deleted: 1 } }
    if (method === 'POST' && path === '/api/db/action') return { body: { ok: true, action: body.action, args: body.args ?? null } }
    return { status: 404, body: { error: `no mock route for ${method} ${path}` } }
  }
}

function matchPath(pattern: string, path: string): Record<string, string> | null {
  const keys: string[] = []
  const regexp = new RegExp(
    `^${pattern.replace(/:[^/]+/g, (match) => {
      keys.push(match.slice(1))
      return '([^/]+)'
    })}$`,
  )
  const match = regexp.exec(path)
  if (!match) return null
  return Object.fromEntries(keys.map((key, index) => [key, decodeURIComponent(match[index + 1]!)]))
}

export async function startMockHost(options: MockHostOptions = {}) {
  return new MockHost(options).start()
}

export interface TestIO extends CliIO {
  stdinStream: PassThrough
  out(): string
  err(): string
}

export function createTestIO(options: { env?: Record<string, string | undefined>; homeDir: string; stdin?: string; piped?: boolean }): TestIO {
  const stdinStream = new PassThrough()
  if (options.stdin !== undefined) stdinStream.end(options.stdin)
  let out = ''
  let err = ''
  return {
    stdinStream,
    stdin: stdinStream,
    stdout: { write: (chunk: string) => ((out += chunk), true) },
    stderr: { write: (chunk: string) => ((err += chunk), true) },
    stdinIsTTY: false,
    stdinIsPiped: options.piped ?? options.stdin !== undefined,
    stdoutIsTTY: false,
    env: options.env ?? {},
    homeDir: options.homeDir,
    onInterrupt: () => () => {},
    out: () => out,
    err: () => err,
  }
}
