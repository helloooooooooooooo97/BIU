import { basename } from 'node:path'
import { createInterface } from 'node:readline'
import { BiuHttpError, EventStream, type BiuClient } from '../client.ts'
import type { CommandContext } from '../context.ts'
import { turnStopReasonForAcp, type TurnUpdate } from '../events.ts'
import type { CliWritable } from '../io.ts'
import { historyUpdates, runLiveTurn } from '../session.ts'

/** ACP protocol version spoken by `biu acp` (matches `ACP_PROTOCOL_VERSION` in `@biu/host-sessions` ACP client). */
export const ACP_PROTOCOL_VERSION = 1

const MAX_TOOL_OUTPUT_CHARS = 8_000

interface JsonRpcMessage {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: unknown
  result?: unknown
  error?: unknown
}

class RpcError extends Error {
  readonly code: number
  readonly data?: unknown
  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.code = code
    this.data = data
  }
}

export interface AcpContentBlock {
  type: string
  text?: string
  uri?: string
  name?: string
  mimeType?: string
  resource?: { uri?: string; text?: string; mimeType?: string; blob?: string }
}

/** Flatten ACP prompt content blocks into the single text message a BIU agent receives. */
export function promptBlocksToText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return typeof blocks === 'string' ? blocks : ''
  const parts: string[] = []
  for (const raw of blocks) {
    if (!raw || typeof raw !== 'object') continue
    const block = raw as AcpContentBlock
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'resource_link' && block.uri) parts.push(`@${block.uri}`)
    else if (block.type === 'resource' && block.resource) {
      const uri = block.resource.uri ?? ''
      if (typeof block.resource.text === 'string') parts.push(`<context uri="${uri}">\n${block.resource.text}\n</context>`)
      else if (uri) parts.push(`@${uri}`)
    } else if (block.type === 'image') parts.push('[image omitted: BIU CLI ACP bridge does not forward images yet]')
  }
  return parts.join('\n\n').trim()
}

/** Best-effort ACP `ToolKind` for a BIU tool name. */
export function toolKindFor(name: string): string {
  const value = name.toLowerCase()
  if (/(delete|remove|trash|purge)/.test(value)) return 'delete'
  if (/(search|grep|find|query)/.test(value)) return 'search'
  if (/(exec|shell|bash|terminal|run_command|command)/.test(value)) return 'execute'
  if (/(fetch|http|web|url)/.test(value)) return 'fetch'
  if (/(move|rename)/.test(value)) return 'move'
  if (/(content|update|create|write|edit|patch|insert|replace)/.test(value)) return 'edit'
  if (/(read|list|stat|view|get|open)/.test(value)) return 'read'
  if (/(think|plan)/.test(value)) return 'think'
  return 'other'
}

function parseToolInput(args: string): unknown {
  if (!args.trim()) return {}
  try {
    return JSON.parse(args)
  } catch {
    return { raw: args }
  }
}

/** Map one BIU turn update onto an ACP `session/update` payload (or null when it has no ACP counterpart). */
export function acpUpdateFor(update: TurnUpdate): Record<string, unknown> | null {
  switch (update.kind) {
    case 'user':
      return { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: update.text } }
    case 'text':
      return {
        sessionUpdate: update.channel === 'reasoning' ? 'agent_thought_chunk' : 'agent_message_chunk',
        content: { type: 'text', text: update.text },
      }
    case 'tool_call':
      if (update.first) {
        return {
          sessionUpdate: 'tool_call',
          toolCallId: update.id,
          title: update.name,
          kind: toolKindFor(update.name),
          status: update.partial ? 'pending' : 'in_progress',
          rawInput: parseToolInput(update.args),
        }
      }
      return {
        sessionUpdate: 'tool_call_update',
        toolCallId: update.id,
        status: 'in_progress',
        rawInput: parseToolInput(update.args),
      }
    case 'tool_result': {
      const detail =
        update.detail.length > MAX_TOOL_OUTPUT_CHARS ? `${update.detail.slice(0, MAX_TOOL_OUTPUT_CHARS)}…` : update.detail
      return {
        sessionUpdate: 'tool_call_update',
        toolCallId: update.id,
        status: update.ok ? 'completed' : 'failed',
        ...(detail ? { content: [{ type: 'content', content: { type: 'text', text: detail } }] } : {}),
        rawOutput: { ok: update.ok, detail },
      }
    }
    case 'turn_end':
      return null
  }
}

export interface AcpServerOptions {
  client: BiuClient
  input: NodeJS.ReadableStream
  output: CliWritable
  log: CliWritable
  version: string
}

/** `biu acp`: an Agent Client Protocol (JSON-RPC 2.0 over stdio) agent backed by BIU Host HTTP + `/ws`. */
export class AcpServer {
  private readonly client: BiuClient
  private readonly input: NodeJS.ReadableStream
  private readonly output: CliWritable
  private readonly log: CliWritable
  private readonly version: string
  private stream: EventStream | null = null
  private streamReady: Promise<EventStream> | null = null
  private readonly active = new Map<string, { cancelled: boolean }>()
  private readonly inflight = new Set<Promise<void>>()

  constructor(options: AcpServerOptions) {
    this.client = options.client
    this.input = options.input
    this.output = options.output
    this.log = options.log
    this.version = options.version
  }

  run(): Promise<void> {
    const rl = createInterface({ input: this.input, terminal: false })
    rl.on('line', (line) => {
      const task = this.handleLine(line).catch((error: unknown) => {
        this.log.write(`biu acp: ${error instanceof Error ? error.message : String(error)}\n`)
      })
      this.inflight.add(task)
      void task.finally(() => this.inflight.delete(task))
    })
    return new Promise((resolve) => {
      rl.on('close', () => {
        void Promise.allSettled([...this.inflight]).finally(() => {
          this.stream?.close()
          resolve()
        })
      })
    })
  }

  private send(message: Record<string, unknown>) {
    this.output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  }

  private notify(method: string, params: Record<string, unknown>) {
    this.send({ method, params })
  }

  private async handleLine(line: string) {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg: JsonRpcMessage
    try {
      msg = JSON.parse(trimmed) as JsonRpcMessage
    } catch {
      this.send({ id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') return // responses to us / junk
    const hasId = msg.id !== undefined && msg.id !== null
    if (!hasId) {
      await this.handleNotification(msg.method, msg.params)
      return
    }
    try {
      const result = await this.handleRequest(msg.method, (msg.params ?? {}) as Record<string, unknown>)
      this.send({ id: msg.id, result: result ?? null })
    } catch (error) {
      if (error instanceof RpcError) {
        this.send({ id: msg.id, error: { code: error.code, message: error.message, ...(error.data !== undefined ? { data: error.data } : {}) } })
      } else {
        const message = error instanceof Error ? error.message : String(error)
        this.send({ id: msg.id, error: { code: -32603, message } })
      }
    }
  }

  private async handleNotification(method: string, params: unknown) {
    if (method === 'session/cancel') {
      const sessionId = String((params as { sessionId?: unknown } | undefined)?.sessionId ?? '')
      await this.cancel(sessionId)
    }
  }

  private async handleRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: ACP_PROTOCOL_VERSION,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: false, audio: false, embeddedContext: true },
            mcpCapabilities: { http: false, sse: false },
          },
          agentInfo: { name: 'biu', title: 'BIU CLI', version: this.version },
          authMethods: [],
        }
      case 'authenticate':
        return {}
      case 'session/new':
        return this.newSession(params)
      case 'session/load':
        return this.loadSession(params)
      case 'session/prompt':
        return this.prompt(params)
      case 'session/cancel':
        await this.cancel(String(params.sessionId ?? ''))
        return null
      case 'session/set_model': {
        const sessionId = this.requireSessionId(params)
        const modelId = String(params.modelId ?? '').trim()
        if (!modelId) throw new RpcError(-32602, 'modelId is required')
        await this.client.patchAgentConfig(sessionId, { model: modelId })
        return {}
      }
      default:
        throw new RpcError(-32601, `Method not found: ${method}`)
    }
  }

  private requireSessionId(params: Record<string, unknown>): string {
    const sessionId = String(params.sessionId ?? '').trim()
    if (!sessionId) throw new RpcError(-32602, 'sessionId is required')
    return sessionId
  }

  private async newSession(params: Record<string, unknown>) {
    const cwd = typeof params.cwd === 'string' ? params.cwd.trim() : ''
    const title = cwd ? `ACP · ${basename(cwd) || cwd}` : 'ACP'
    let created: { id: string }
    try {
      created = await this.client.createAgent({ title, runtime: 'native', ...(cwd ? { projectPath: cwd } : {}) })
    } catch (error) {
      // The host may live on another machine where `cwd` does not exist: retry without binding a project.
      if (!(cwd && error instanceof BiuHttpError && error.status === 400)) throw error
      this.log.write(`biu acp: project binding for ${cwd} rejected (${error.message}); creating an unbound agent\n`)
      created = await this.client.createAgent({ title, runtime: 'native' })
    }
    return { sessionId: created.id }
  }

  private async loadSession(params: Record<string, unknown>) {
    const sessionId = this.requireSessionId(params)
    let detail: Awaited<ReturnType<BiuClient['getAgent']>>
    try {
      detail = await this.client.getAgent(sessionId, { turns: 'all' })
    } catch (error) {
      if (error instanceof BiuHttpError && error.status === 404) throw new RpcError(-32002, `Session not found: ${sessionId}`)
      throw error
    }
    for (const update of historyUpdates(Array.isArray(detail.events) ? detail.events : [])) {
      const payload = acpUpdateFor(update)
      if (payload) this.notify('session/update', { sessionId, update: payload })
    }
    return null
  }

  private ensureStream(): Promise<EventStream> {
    if (this.stream?.isOpen && this.streamReady) return this.streamReady
    const stream = new EventStream(this.client)
    this.stream = stream
    this.streamReady = stream.connect().then(() => stream)
    this.streamReady.catch(() => {
      this.streamReady = null
    })
    return this.streamReady
  }

  private async prompt(params: Record<string, unknown>) {
    const sessionId = this.requireSessionId(params)
    const text = promptBlocksToText(params.prompt)
    if (!text) throw new RpcError(-32602, 'prompt is empty')
    if (this.active.has(sessionId)) throw new RpcError(-32000, `a prompt is already running for session ${sessionId}`)
    const state = { cancelled: false }
    this.active.set(sessionId, state)
    try {
      const stream = await this.ensureStream()
      const result = await runLiveTurn({
        client: this.client,
        stream,
        agentId: sessionId,
        text,
        onUpdate: (update) => {
          const payload = acpUpdateFor(update)
          if (payload && update.kind !== 'user') this.notify('session/update', { sessionId, update: payload })
        },
      })
      return { stopReason: state.cancelled ? 'cancelled' : turnStopReasonForAcp(result.reason) }
    } catch (error) {
      if (state.cancelled) return { stopReason: 'cancelled' }
      throw error
    } finally {
      this.active.delete(sessionId)
    }
  }

  private async cancel(sessionId: string) {
    if (!sessionId) return
    const state = this.active.get(sessionId)
    if (state) state.cancelled = true
    try {
      await this.client.cancelAgent(sessionId)
    } catch (error) {
      this.log.write(`biu acp: cancel failed for ${sessionId}: ${error instanceof Error ? error.message : String(error)}\n`)
    }
  }
}

export async function cmdAcp(ctx: CommandContext, version: string): Promise<number> {
  const server = new AcpServer({ client: ctx.client, input: ctx.io.stdin, output: ctx.io.stdout, log: ctx.io.stderr, version })
  await server.run()
  return 0
}
