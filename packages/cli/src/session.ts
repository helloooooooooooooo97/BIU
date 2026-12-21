import type { AgentSummary, BiuClient, EventStream } from './client.ts'
import {
  agentStateFromFrame,
  firstLine,
  isAgentStateActive,
  sessionEventFromFrame,
  summarizeToolArgs,
  TurnTracker,
  type SessionEvent,
  type TurnUpdate,
} from './events.ts'
import { USER_BAND_DARK, USER_BAND_LIGHT, type CliWritable, type Palette, type TerminalThemeMode } from './io.ts'
import { displayWidth, formatElapsed } from './tui/card.ts'
import { looksLikeDiff, renderDiffLine, StreamingMarkdownWriter, wrapAnsiLine } from './tui/markdown.ts'
import { StatusSpinner } from './tui/spinner.ts'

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
    let prevRevision: number | null = null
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
      const snapshot = agentStateFromFrame(frame)
      if (snapshot && snapshot.agentId === agentId) {
        if (prevRevision !== null && snapshot.revision <= prevRevision) return
        prevRevision = snapshot.revision
        if (!isAgentStateActive(snapshot.state) && tracker.started && !tracker.done) {
          if (idleTimer) clearTimeout(idleTimer)
          const fallbackReason =
            snapshot.state === 'error'
              ? snapshot.errorReason || snapshot.lastTurnEndReason || 'error'
              : snapshot.lastTurnEndReason || 'complete'
          idleTimer = setTimeout(() => emit(tracker.finishFromIdle(fallbackReason)), options.idleGraceMs ?? 400)
        } else if (isAgentStateActive(snapshot.state) && idleTimer) {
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

export interface TurnRendererOptions {
  /** Interactive terminal: enables spinner, collapsed reasoning, tool timings and diff previews. */
  tty?: boolean
  /** Collapse reasoning into a spinner + `✻ Thought for …` line (default: same as `tty`). */
  collapseReasoning?: boolean
  /** Render assistant text as markdown (default: false). */
  renderMarkdown?: boolean
  /** Max diff lines previewed under a tool result (default 6). */
  maxToolLines?: number
  /** Terminal columns, used for the full-width user band and table layout (default 80). */
  width?: number
  /** Delegate spinner / activity display (e.g. to `TerminalDock`); `label === null` means idle. Replaces the internal spinner. */
  onActivity?: (label: string | null, detail?: string) => void
  /** Allow ANSI background highlight (default: `tty` and the palette actually styles text). */
  color?: boolean
  /** Terminal background polarity used to pick high-contrast user message bands (default: `'dark'`). */
  theme?: TerminalThemeMode
}

/** Incremental terminal renderer for session updates (reasoning dimmed, tool calls as `⏺ name(args)`). */
export class TurnRenderer {
  private readonly out: CliWritable
  private readonly pal: Palette
  private readonly tty: boolean
  private readonly markdownEnabled: boolean
  private readonly collapseReasoning: boolean
  private readonly maxToolLines: number
  private readonly spinner: StatusSpinner
  private readonly markdown: StreamingMarkdownWriter
  private channel: 'text' | 'reasoning' | null = null
  private lineOpen = false
  private thoughtBuffer = ''
  private thoughtStartedAt = 0
  private lastThought = ''
  private lastToolDetail: { name: string; detail: string } | null = null
  private width: number
  private readonly color: boolean
  private theme: TerminalThemeMode
  private readonly onActivity?: (label: string | null, detail?: string) => void
  private activityOn = false
  private turnStartedAt = 0
  private turnHadActivity = false
  private readonly toolStarts = new Map<string, { name: string; startedAt: number; args: string }>()

  constructor(out: CliWritable, pal: Palette, options: TurnRendererOptions = {}) {
    this.out = out
    this.pal = pal
    this.tty = options.tty === true
    this.markdownEnabled = options.renderMarkdown === true
    this.collapseReasoning = options.collapseReasoning ?? this.tty
    this.maxToolLines = Math.max(0, options.maxToolLines ?? 6)
    this.width = Math.max(20, Math.floor(options.width ?? 80))
    this.color = options.color ?? (this.tty && pal.bold('x') !== 'x')
    this.theme = options.theme ?? 'dark'
    this.onActivity = options.onActivity
    this.spinner = new StatusSpinner(out, pal, this.tty && !this.onActivity)
    this.markdown = new StreamingMarkdownWriter(
      out,
      pal,
      options.renderMarkdown === true,
      this.width,
      this.tty && options.renderMarkdown === true
        ? { firstPrefix: `${pal.bold('●')} `, indent: '  ', rightMargin: 2 }
        : undefined,
    )
  }

  /** Update the terminal width after a resize. */
  setWidth(cols: number): void {
    if (!Number.isFinite(cols) || cols < 1) return
    this.width = Math.max(20, Math.floor(cols))
    this.markdown.setMaxWidth(this.width)
  }

  /** Update the active terminal background polarity (e.g. when the host toggles light/dark mode). */
  setTheme(theme: TerminalThemeMode): void {
    this.theme = theme
  }

  private activityStart(label: string, detail = ''): void {
    if (this.onActivity) {
      this.activityOn = true
      this.onActivity(label, detail || undefined)
    } else this.spinner.start(label, detail)
  }

  private activityUpdate(label: string, detail = ''): void {
    if (this.onActivity) {
      this.activityOn = true
      this.onActivity(label, detail || undefined)
    } else this.spinner.update(label, detail)
  }

  private activityStop(): void {
    if (this.onActivity) {
      if (!this.activityOn) return
      this.activityOn = false
      this.onActivity(null)
    } else this.spinner.stop()
  }

  getLastThought(): string {
    return this.lastThought
  }

  getLastToolDetail(): { name: string; detail: string } | null {
    return this.lastToolDetail
  }

  stopSpinner(): void {
    this.activityStop()
  }

  breakLine() {
    this.activityStop()
    this.markdown.flush()
    this.markdown.reset()
    if (this.lineOpen) this.out.write('\n')
    this.lineOpen = false
    this.channel = null
  }

  /** Print a user prompt; `source: 'web'` marks messages typed outside the CLI. */
  renderUser(text: string, source: 'web' | 'cli' = 'cli') {
    this.finishThought()
    this.breakLine()
    if (this.tty) {
      this.turnHadActivity = false
      const tag = source === 'web' ? '[Web] ' : ''
      const maxBandContent = Math.max(16, this.width - 4)
      const rows = `${tag}${text}`.split('\n').flatMap((raw) => wrapAnsiLine(raw, maxBandContent))
      const bandOpen = this.theme === 'light' ? USER_BAND_LIGHT : USER_BAND_DARK
      const band = (index: number, row: string) => {
        const content = `${index === 0 ? ' ❯ ' : '   '}${row}`
        if (!this.color) return index === 0 ? `❯ ${row}` : `  ${row}`
        const pad = Math.max(0, this.width - displayWidth(content))
        return `${bandOpen}${content}${' '.repeat(pad)}\x1b[0m`
      }
      this.out.write(`\n${rows.map((row, index) => band(index, row)).join('\n')}\n\n`)
      return
    }
    const tag = source === 'web' ? `${this.pal.dim('[Web]')} ` : ''
    this.out.write(`${this.pal.bold(this.pal.cyan('›'))} ${tag}${text}\n`)
  }

  /** Emit the collapsed `✻ Thought for …` line if a reasoning block is pending. */
  private finishThought() {
    if (this.channel !== 'reasoning' || !this.collapseReasoning) return
    this.activityStop()
    const elapsed = formatElapsed(Date.now() - this.thoughtStartedAt)
    this.lastThought = this.thoughtBuffer.trim()
    this.thoughtBuffer = ''
    this.turnHadActivity = true
    const thoughtLine = this.pal.dim(`✻ Thought for ${elapsed} (Ctrl+O to expand)`)
    this.out.write(`${this.tty ? '  ' : ''}${thoughtLine}\n`)
    this.channel = null
    this.lineOpen = false
  }

  private renderTurnEnd(reason: string) {
    const startedAt = this.turnStartedAt
    this.turnStartedAt = 0
    this.turnHadActivity = false
    const cancelled = /cancel|abort/i.test(reason)
    if (this.tty && startedAt > 0 && (!reason || reason === 'complete' || cancelled)) {
      const elapsed = formatElapsed(Date.now() - startedAt)
      const now = new Date()
      const clock = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
      this.out.write(cancelled ? `\n${this.pal.yellow(`* Interrupted (${elapsed}) · ${clock}`)}\n` : `\n${this.pal.dim(`* Done in ${elapsed} · ${clock}`)}\n`)
      return
    }
    if (reason && reason !== 'complete') this.out.write(this.pal.yellow(`(turn ended: ${reason})\n`))
  }

  render(update: TurnUpdate) {
    if (update.kind !== 'text' || update.channel !== 'reasoning') this.finishThought()
    if (!this.turnStartedAt && (update.kind === 'text' || update.kind === 'tool_call')) this.turnStartedAt = Date.now()
    switch (update.kind) {
      case 'user':
        this.renderUser(update.text, (update as { source?: 'web' | 'cli' }).source ?? 'cli')
        return
      case 'text': {
        if (update.channel === 'reasoning' && this.collapseReasoning) {
          if (this.channel !== 'reasoning') {
            this.breakLine()
            this.channel = 'reasoning'
            this.thoughtBuffer = ''
            this.thoughtStartedAt = Date.now()
          }
          this.thoughtBuffer += update.text
          const preview =
            this.thoughtBuffer
              .split('\n')
              .map((line) => line.trim())
              .filter(Boolean)
              .pop() ?? ''
          this.activityUpdate('Thinking…', preview)
          return
        }
        if (this.channel !== update.channel) {
          this.breakLine()
          this.channel = update.channel
          if (update.channel === 'reasoning') this.out.write(this.pal.dim('✻ '))
          else if (this.tty) {
            if (this.turnHadActivity) this.out.write('\n')
            if (!this.markdownEnabled) this.out.write(`${this.pal.bold('●')} `)
          }
        }
        this.activityStop()
        if (update.channel === 'reasoning') this.out.write(this.pal.dim(update.text))
        else this.markdown.write(update.text)
        this.lineOpen = !update.text.endsWith('\n')
        return
      }
      case 'tool_call': {
        if (update.partial) return
        const hadPrior = this.turnHadActivity || this.channel === 'text'
        this.breakLine()
        this.turnHadActivity = true
        const args = summarizeToolArgs(update.args)
        if (this.tty) {
          if (hadPrior) this.out.write('\n')
          const callBody = `${this.pal.bold(update.name)}${args ? this.pal.dim(`(${args})`) : ''}`
          const wrapped = wrapAnsiLine(callBody, Math.max(20, this.width - 2), `${this.pal.green('●')} `, '  ')
          this.out.write(`${wrapped.join('\n')}\n`)
          this.toolStarts.set(update.id, { name: update.name, startedAt: Date.now(), args })
          this.activityStart(`Running ${update.name}…`)
        } else {
          this.out.write(`${this.pal.magenta('⏺')} ${this.pal.bold(update.name)}${args ? this.pal.dim(`(${args})`) : ''}\n`)
        }
        return
      }
      case 'tool_result': {
        this.breakLine()
        const formatted = formatToolResultDetail(update.name, update.detail)
        const body = formatted.body
        const unpacked = body !== update.detail
        this.lastToolDetail = { name: update.name, detail: body }
        const failedExit = typeof formatted.exitCode === 'number' && formatted.exitCode !== 0
        const mark = update.ok && !failedExit ? this.pal.green('✓') : this.pal.red('✗')
        const isDiff = this.tty && looksLikeDiff(body)
        const lines = body.split('\n')
        const diffStart = isDiff ? lines.findIndex((line) => /^(@@|diff |--- |\+\+\+ )/.test(line)) : -1
        const detail = diffStart === 0 ? '' : unpacked ? formatted.summary : firstLine(body, 140)
        const started = this.toolStarts.get(update.id)
        this.toolStarts.delete(update.id)
        const timing = this.tty && started ? this.pal.dim(` (${formatElapsed(Date.now() - started.startedAt)})`) : ''
        if (this.tty) {
          const timingPlain = started ? ` (${formatElapsed(Date.now() - started.startedAt)})` : ''
          const rawText = `${detail || update.name}${timingPlain}`
          const wrapped = wrapAnsiLine(rawText, Math.max(20, this.width - 7))
          for (let i = 0; i < wrapped.length; i++) {
            const prefix = i === 0 ? `  ${this.pal.dim('⎿')}  ${mark} ` : '       '
            this.out.write(`${prefix}${this.pal.dim(wrapped[i]!)}\n`)
          }
        } else {
          this.out.write(`  ${this.pal.dim('⎿')} ${mark} ${this.pal.dim(detail || update.name)}${timing}\n`)
        }
        if (isDiff && diffStart >= 0 && this.maxToolLines > 0) {
          const diffLines = lines.slice(diffStart)
          for (const line of diffLines.slice(0, this.maxToolLines)) this.out.write(`     ${renderDiffLine(line, this.pal)}\n`)
          const rest = diffLines.length - this.maxToolLines
          if (rest > 0) this.out.write(`     ${this.pal.dim(`… +${rest} more lines (Ctrl+O to expand)`)}\n`)
        } else if (unpacked && this.tty && this.maxToolLines > 0 && lines.length > 1) {
          const preview = lines.slice(1).filter((line, index, all) => line.trim() || index < all.length - 1)
          for (const line of preview.slice(0, this.maxToolLines)) {
            const wrapped = wrapAnsiLine(this.pal.dim(line), Math.max(20, this.width - 2), '     ', '     ')
            this.out.write(`${wrapped.join('\n')}\n`)
          }
          const rest = preview.length - this.maxToolLines
          if (rest > 0) this.out.write(`     ${this.pal.dim(`… +${rest} more lines (Ctrl+O to expand)`)}\n`)
        }
        const running = [...this.toolStarts.values()].pop()
        if (running) this.activityStart(`Running ${running.name}…`)
        return
      }
      case 'turn_end':
        this.breakLine()
        this.toolStarts.clear()
        this.renderTurnEnd(update.reason)
        return
    }
  }
}

/** Plain-text lines of a (possibly non-string) JSON value for tool output bodies. */
function jsonValueText(value: unknown): string {
  if (value == null) return ''
  if (typeof value === 'string') return value
  return JSON.stringify(value)
}

/**
 * Unpack structured tool output (`{"code":0,"stdout":"…","stderr":"…"}`, `{"error":…}`, `{"items":[…]}`) into a
 * readable body (real newlines) plus a crisp one-line summary. Anything else is returned unchanged.
 */
export function formatToolResultDetail(_name: string, detail: string): { summary: string; body: string; exitCode?: number } {
  const plain = { summary: firstLine(detail, 140), body: detail }
  const trimmed = detail.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return plain
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return plain
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return plain
  const obj = parsed as Record<string, unknown>
  const summarize = (body: string, suffix = '') => {
    const lines = body.split('\n').filter((line) => line.trim())
    const more = lines.length > 1 ? ` (+${lines.length - 1} lines)` : ''
    return `${firstLine(body, 120)}${more}${suffix}`
  }

  if ('stdout' in obj || 'stderr' in obj) {
    const stdout = jsonValueText(obj.stdout).replace(/\s+$/, '')
    const stderr = jsonValueText(obj.stderr).replace(/\s+$/, '')
    const code = typeof obj.code === 'number' ? obj.code : typeof obj.exitCode === 'number' ? obj.exitCode : undefined
    const body = [stdout, stderr].filter(Boolean).join('\n')
    const exit = code !== undefined && code !== 0 ? ` (exit ${code})` : ''
    const summary = body ? summarize(body, exit) : exit ? exit.trim() : '(no output)'
    return { summary, body, ...(code !== undefined ? { exitCode: code } : {}) }
  }
  if (typeof obj.error === 'string' || typeof obj.message === 'string') {
    const error = jsonValueText(obj.error).trim()
    const message = jsonValueText(obj.message).trim()
    const body = [error, message && message !== error ? message : ''].filter(Boolean).join('\n')
    return { summary: summarize(body), body }
  }
  if (Array.isArray(obj.items)) {
    const body = obj.items.map((item) => jsonValueText(item)).join('\n')
    const count = obj.items.length
    return { summary: `${count} ${count === 1 ? 'item' : 'items'}`, body }
  }
  return plain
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
