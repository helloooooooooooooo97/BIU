import type { WsFrame } from './client.ts'

/** Wire shape of a BIU session event (see `SessionEventBody` in `@biu/types/session`). */
export interface SessionEvent {
  type: string
  seq?: number
  ts?: number
  text?: string
  channel?: string
  id?: string
  name?: string
  arguments?: string
  partial?: boolean
  ok?: boolean
  detail?: string
  reason?: string
  turn?: number
  step?: number
  kind?: string
  [key: string]: unknown
}

/** Extract `{ agentId, event }` from a `/ws` `session` frame (`{ type: 'session', payload: { agentId, event } }`). */
export function sessionEventFromFrame(frame: WsFrame): { agentId: string; event: SessionEvent } | null {
  if (frame.type !== 'session' || !frame.payload || typeof frame.payload !== 'object') return null
  const payload = frame.payload as { agentId?: unknown; event?: unknown }
  if (typeof payload.agentId !== 'string' || !payload.event || typeof payload.event !== 'object') return null
  const event = payload.event as SessionEvent
  if (typeof event.type !== 'string') return null
  return { agentId: payload.agentId, event }
}

export type HostAgentState = 'idle' | 'working' | 'waiting' | 'error'
export type AgentRuntimeKind = 'native' | 'acp' | 'terminal-cli'
export type AgentWaitingSource = 'approval' | 'terminal-prompt'

export interface AgentTerminalEngineBinding {
  cliId: string
  terminalSessionId: string
  fallbackKind: 'native' | 'acp'
}

export interface AgentEngineSpec {
  kind: AgentRuntimeKind
  provider?: 'deepseek' | 'openai' | 'anthropic'
  model?: string
  acp?: Record<string, unknown>
  terminal?: AgentTerminalEngineBinding
}

export interface HostAgentStateSnapshot {
  agentId: string
  revision: number
  state: HostAgentState
  step?: number
  waitingCount?: number
  waitingSource?: AgentWaitingSource
  errorReason?: string
  lastTurnEndedAt?: number
  lastTurnEndReason?: string
  lastCompletedRevision?: number
  engine: AgentEngineSpec
  updatedAt: number
}

const VALID_HOST_AGENT_STATES = new Set<HostAgentState>(['idle', 'working', 'waiting', 'error'])

/** True when the agent is actively executing or waiting on approval/prompt input. */
export function isAgentStateActive(state?: HostAgentState | null): boolean {
  return state === 'working' || state === 'waiting'
}

/** Extract a `HostAgentStateSnapshot` from a `/ws` `agent/state` frame. */
export function agentStateFromFrame(frame: WsFrame): HostAgentStateSnapshot | null {
  if (frame.type !== 'agent/state' || !frame.payload || typeof frame.payload !== 'object') return null
  const payload = frame.payload as Partial<HostAgentStateSnapshot>
  if (typeof payload.agentId !== 'string' || !payload.agentId) return null
  if (typeof payload.revision !== 'number' || !Number.isFinite(payload.revision)) return null
  if (typeof payload.state !== 'string' || !VALID_HOST_AGENT_STATES.has(payload.state as HostAgentState)) return null
  const rawEngine = payload.engine && typeof payload.engine === 'object' ? payload.engine : { kind: 'native' as const }
  const engine: AgentEngineSpec = {
    ...rawEngine,
    kind: rawEngine.kind === 'acp' || rawEngine.kind === 'terminal-cli' ? rawEngine.kind : 'native',
  }
  const updatedAt = typeof payload.updatedAt === 'number' && Number.isFinite(payload.updatedAt) ? payload.updatedAt : Date.now()
  return {
    ...payload,
    agentId: payload.agentId,
    revision: payload.revision,
    state: payload.state as HostAgentState,
    engine,
    updatedAt,
  }
}

/** Extract `{ agentId, inbox }` from a `/ws` `inbox` frame (`{ type: 'inbox', payload: { agentId, inbox } }`). */
export function inboxFromFrame(frame: WsFrame): { agentId: string; inbox: Array<{ id: string; kind: string; text: string }> } | null {
  if (frame.type !== 'inbox' || !frame.payload || typeof frame.payload !== 'object') return null
  const payload = frame.payload as { agentId?: unknown; inbox?: unknown }
  if (typeof payload.agentId !== 'string') return null
  const raw = Array.isArray(payload.inbox) ? payload.inbox : []
  const inbox: Array<{ id: string; kind: string; text: string }> = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const entry = item as { id?: unknown; kind?: unknown; text?: unknown }
    if (typeof entry.id !== 'string') continue
    inbox.push({ id: entry.id, kind: typeof entry.kind === 'string' ? entry.kind : 'wake', text: typeof entry.text === 'string' ? entry.text : '' })
  }
  return { agentId: payload.agentId, inbox }
}

export type TurnUpdate =
  | { kind: 'user'; text: string }
  | { kind: 'text'; text: string; channel: 'text' | 'reasoning' }
  | { kind: 'tool_call'; id: string; name: string; args: string; partial: boolean; first: boolean }
  | { kind: 'tool_result'; id: string; name: string; ok: boolean; detail: string }
  | { kind: 'turn_end'; reason: string }

/**
 * Follows one prompt's turn on a live session event stream.
 *
 * Events that belong to an earlier, still-running turn are ignored until our turn starts
 * (our `user/message` shows up, or a fresh `turn/start` arrives after the prompt was sent).
 * Streams text from `assistant/chunk` deltas and falls back to `assistant/message` text for steps that produced no chunks.
 */
export class TurnTracker {
  started = false
  done = false
  reason = ''
  private readonly promptText: string
  private readonly gate: boolean
  private stepChunkText = ''
  private stepHasChunks = false
  private lastAssistantText = ''
  private readonly seenTools = new Set<string>()
  private readonly finishedTools = new Set<string>()
  readonly toolCalls: Array<{ id: string; name: string; ok?: boolean }> = []

  constructor(options: { promptText?: string; gate?: boolean } = {}) {
    this.promptText = (options.promptText ?? '').trim()
    this.gate = options.gate !== false
    if (!this.gate) this.started = true
  }

  finalText(): string {
    return this.lastAssistantText || this.stepChunkText
  }

  feed(event: SessionEvent): TurnUpdate[] {
    if (this.done) return []
    if (!this.started) {
      if (event.type === 'turn/start') this.started = true
      else if (event.type === 'user/message' && this.matchesPrompt(event.text)) this.started = true
      else return []
    }
    switch (event.type) {
      case 'user/message':
        return [{ kind: 'user', text: String(event.text ?? '') }]
      case 'step/start':
        this.stepChunkText = ''
        this.stepHasChunks = false
        return []
      case 'assistant/chunk': {
        const text = String(event.text ?? '')
        if (!text) return []
        const channel = event.channel === 'reasoning' ? 'reasoning' : 'text'
        if (channel === 'text') {
          this.stepHasChunks = true
          this.stepChunkText += text
        }
        return [{ kind: 'text', text, channel }]
      }
      case 'assistant/message': {
        const text = String(event.text ?? '')
        if (text.trim()) this.lastAssistantText = text
        if (text && !this.stepHasChunks) {
          this.stepHasChunks = true
          this.stepChunkText = text
          return [{ kind: 'text', text, channel: 'text' }]
        }
        return []
      }
      case 'tool/call': {
        const id = String(event.id ?? '')
        if (!id) return []
        const first = !this.seenTools.has(id)
        const partial = event.partial === true
        if (first) {
          this.seenTools.add(id)
          this.toolCalls.push({ id, name: String(event.name ?? '') })
        }
        if (!first && partial) return []
        return [{ kind: 'tool_call', id, name: String(event.name ?? ''), args: String(event.arguments ?? ''), partial, first }]
      }
      case 'tool/result': {
        const id = String(event.id ?? '')
        if (!id || event.partial === true || this.finishedTools.has(id)) return []
        this.finishedTools.add(id)
        const ok = event.ok !== false
        const tracked = this.toolCalls.find((call) => call.id === id)
        if (tracked) tracked.ok = ok
        return [{ kind: 'tool_result', id, name: String(event.name ?? ''), ok, detail: String(event.detail ?? '') }]
      }
      case 'turn/end':
        this.done = true
        this.reason = String(event.reason ?? 'complete')
        return [{ kind: 'turn_end', reason: this.reason }]
      default:
        return []
    }
  }

  /** Mark the turn finished from an `agent/state` terminal frame (used when `turn/end` was missed). */
  finishFromIdle(reason = 'complete'): TurnUpdate[] {
    if (this.done || !this.started) return []
    this.done = true
    this.reason = reason || 'complete'
    return [{ kind: 'turn_end', reason: this.reason }]
  }

  private matchesPrompt(text: unknown): boolean {
    if (!this.promptText) return true
    const value = String(text ?? '').trim()
    return value === this.promptText || value.startsWith(this.promptText)
  }
}

export function summarizeToolArgs(args: string, max = 100): string {
  const raw = args.trim()
  if (!raw || raw === '{}') return ''
  let text = raw
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      text = Object.entries(parsed as Record<string, unknown>)
        .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
        .join(' ')
    }
  } catch {
    /* keep raw */
  }
  text = text.replace(/\s+/g, ' ')
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

export function firstLine(text: string, max = 160): string {
  const line = text.split('\n').find((part) => part.trim()) ?? ''
  const trimmed = line.trim()
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed
}

export function turnStopReasonForAcp(reason: string): 'end_turn' | 'cancelled' | 'max_turn_requests' | 'refusal' {
  const value = reason.toLowerCase()
  if (value.includes('cancel') || value.includes('abort')) return 'cancelled'
  if (value.includes('max') && value.includes('step')) return 'max_turn_requests'
  return 'end_turn'
}

export function isFailureReason(reason: string): boolean {
  const value = reason.toLowerCase()
  return value.includes('error') || value === 'host-restart' || value === 'tool-loop-detected'
}
