import type { AgentSummary, BiuClient, EventStream } from './client.ts'
import {
  agentStatusFromFrame,
  firstLine,
  sessionEventFromFrame,
  summarizeToolArgs,
  TurnTracker,
  type SessionEvent,
  type TurnUpdate,
} from './events.ts'
import type { CliWritable, Palette } from './io.ts'

export function sortAgentsByRecent(agents: AgentSummary[]): AgentSummary[] {
  const key = (agent: AgentSummary) => Number(agent.lastMessageAt ?? agent.updatedAt ?? 0) || 0
  return [...agents].sort((a, b) => key(b) - key(a))
}

export async function mostRecentAgentId(client: BiuClient): Promise<string> {
  const agents = sortAgentsByRecent(await client.listAgents())
  return agents[0]?.id ?? ''
}

export function titleFromPrompt(prompt: string, max = 48): string {
  const line = firstLine(prompt, max)
  return line || 'BIU CLI'
}

export interface LiveTurnOptions {
  client: BiuClient
  stream: EventStream
  agentId: string
  text: string
  onUpdate?: (update: TurnUpdate) => void
  /** Every raw session event of this agent once our turn has started. */
  onEvent?: (event: SessionEvent) => void
  /** Grace period after an `idle` status before treating the turn as finished without `turn/end`. */
  idleGraceMs?: number
}

export interface LiveTurnResult {
  reason: string
  text: string
  toolCalls: Array<{ id: string; name: string; ok?: boolean }>
}

/** Send one prompt with `wait:false` and follow its turn over the already-connected `/ws` stream. */
export function runLiveTurn(options: LiveTurnOptions): Promise<LiveTurnResult> {
  const { client, stream, agentId, text } = options
  const tracker = new TurnTracker({ promptText: text })
  return new Promise<LiveTurnResult>((resolve, reject) => {
    let finished = false
    let idleTimer: ReturnType<typeof setTimeout> | null = null
    const finish = (error?: Error) => {
      if (finished) return
      finished = true
      if (idleTimer) clearTimeout(idleTimer)
      off()
      if (error) reject(error)
      else resolve({ reason: tracker.reason || 'complete', text: tracker.finalText(), toolCalls: tracker.toolCalls })
    }
    const emit = (updates: TurnUpdate[]) => {
      for (const update of updates) options.onUpdate?.(update)
      if (tracker.done) finish()
    }
    const off = stream.on((frame) => {
      if (frame.type === 'ws/closed') {
        finish(new Error('lost /ws connection to BIU host while waiting for the turn to finish'))
        return
      }
      const status = agentStatusFromFrame(frame)
      if (status && status.agentId === agentId) {
        if (status.status === 'idle' && tracker.started && !tracker.done) {
          if (idleTimer) clearTimeout(idleTimer)
          idleTimer = setTimeout(() => emit(tracker.finishFromIdle()), options.idleGraceMs ?? 400)
        } else if (status.status !== 'idle' && idleTimer) {
          clearTimeout(idleTimer)
          idleTimer = null
        }
        return
      }
      const parsed = sessionEventFromFrame(frame)
      if (!parsed || parsed.agentId !== agentId) return
      const updates = tracker.feed(parsed.event)
      if (tracker.started) options.onEvent?.(parsed.event)
      emit(updates)
    })
    client
      .sendMessage(agentId, { text, wait: false })
      .then((res) => {
        if (res && typeof res.error === 'string' && res.error) finish(new Error(res.error))
      })
      .catch((error: unknown) => finish(error instanceof Error ? error : new Error(String(error))))
  })
}

/** Incremental terminal renderer for session updates (reasoning dimmed, tool calls as `⏺ name(args)`). */
export class TurnRenderer {
  private readonly out: CliWritable
  private readonly pal: Palette
  private channel: 'text' | 'reasoning' | null = null
  private lineOpen = false

  constructor(out: CliWritable, pal: Palette) {
    this.out = out
    this.pal = pal
  }

  breakLine() {
    if (this.lineOpen) this.out.write('\n')
    this.lineOpen = false
    this.channel = null
  }

  render(update: TurnUpdate) {
    switch (update.kind) {
      case 'user':
        this.breakLine()
        this.out.write(`${this.pal.bold(this.pal.cyan('›'))} ${update.text}\n`)
        return
      case 'text': {
        if (this.channel !== update.channel) {
          this.breakLine()
          this.channel = update.channel
          if (update.channel === 'reasoning') this.out.write(this.pal.dim('✻ '))
        }
        const text = update.channel === 'reasoning' ? this.pal.dim(update.text) : update.text
        this.out.write(text)
        this.lineOpen = !update.text.endsWith('\n')
        return
      }
      case 'tool_call': {
        if (update.partial) return
        this.breakLine()
        const args = summarizeToolArgs(update.args)
        this.out.write(`${this.pal.magenta('⏺')} ${this.pal.bold(update.name)}${args ? this.pal.dim(`(${args})`) : ''}\n`)
        return
      }
      case 'tool_result': {
        this.breakLine()
        const mark = update.ok ? this.pal.green('✓') : this.pal.red('✗')
        const detail = firstLine(update.detail, 140)
        this.out.write(`  ${this.pal.dim('⎿')} ${mark} ${this.pal.dim(detail || update.name)}\n`)
        return
      }
      case 'turn_end':
        this.breakLine()
        if (update.reason && update.reason !== 'complete') this.out.write(this.pal.yellow(`(turn ended: ${update.reason})\n`))
        return
    }
  }
}

/** Replay persisted history (from `GET /api/agents/:id`) as renderable updates; streaming chunks are skipped in favour of final messages. */
export function historyUpdates(events: Array<Record<string, unknown>>): TurnUpdate[] {
  const out: TurnUpdate[] = []
  const seenTools = new Set<string>()
  for (const raw of events) {
    const event = raw as SessionEvent
    switch (event.type) {
      case 'user/message':
        out.push({ kind: 'user', text: String(event.text ?? '') })
        break
      case 'assistant/message': {
        const text = String(event.text ?? '')
        if (text.trim()) out.push({ kind: 'text', text, channel: 'text' })
        break
      }
      case 'tool/call': {
        const id = String(event.id ?? '')
        if (event.partial === true || !id || seenTools.has(id)) break
        seenTools.add(id)
        out.push({ kind: 'tool_call', id, name: String(event.name ?? ''), args: String(event.arguments ?? ''), partial: false, first: true })
        break
      }
      case 'tool/result':
        if (event.partial === true) break
        out.push({
          kind: 'tool_result',
          id: String(event.id ?? ''),
          name: String(event.name ?? ''),
          ok: event.ok !== false,
          detail: String(event.detail ?? ''),
        })
        break
      case 'turn/end':
        out.push({ kind: 'turn_end', reason: String(event.reason ?? 'complete') })
        break
    }
  }
  return out
}
