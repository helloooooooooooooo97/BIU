import { createInterface } from 'node:readline'
import { ArgError, flagBool, flagInt, flagString } from '../args.ts'
import { EventStream, type AgentSummary, type InboxItem } from '../client.ts'
import {
  formatTable,
  printJson,
  relativeTime,
  type CommandContext,
} from '../context.ts'
import {
  agentStatusFromFrame,
  inboxFromFrame,
  isFailureReason,
  sessionEventFromFrame,
  TurnTracker,
  type SessionEvent,
  type TurnUpdate,
} from '../events.ts'
import { readAll, writeLine, type CliWritable, type Palette } from '../io.ts'
import {
  historyUpdates,
  mostRecentAgentId,
  runLiveTurn,
  sortAgentsByRecent,
  titleFromPrompt,
  TurnRenderer,
} from '../session.ts'
import { renderSessionCard } from '../tui/card.ts'
import { TerminalDock } from '../tui/dock.ts'
import { filterItems, interactiveSelect, type PickerItem } from '../tui/picker.ts'

export const OUTPUT_FORMATS = ['text', 'json', 'stream-json'] as const
export type OutputFormat = (typeof OUTPUT_FORMATS)[number]

/** Prompt that makes the BIU agent compact its own context (compaction points are agent-issued `db_action compact` calls). */
export function compactPrompt(agentId: string, focus = ''): string {
  const extra = focus.trim() ? `\n压缩时重点保留：${focus.trim()}` : ''
  return `/compact 请压缩本会话上下文：先调用 db_action path=/agents/${agentId} action=compact 获取摘要指南，再按指南写好摘要并带 args.text 再调用一次提交压缩点。完成后只回复「已压缩」。${extra}`
}

/** `biu agents` → `GET /api/agents`. */
export async function cmdAgents(ctx: CommandContext): Promise<number> {
  const agents = sortAgentsByRecent(await ctx.client.listAgents())
  if (flagBool(ctx.args, 'json')) {
    printJson(ctx.io, agents)
    return 0
  }
  if (!agents.length) {
    writeLine(ctx.io.stderr, ctx.pal.dim('(no agents)'))
    return 0
  }
  const rows = agents.map((agent) => [
    agent.id,
    String(agent.title ?? ''),
    agent.busy ? 'running' : 'idle',
    agent.runtime === 'acp' ? String((agent.acp as { preset?: string } | undefined)?.preset ?? 'acp') : 'biu',
    relativeTime(agent.lastMessageAt ?? agent.updatedAt),
  ])
  for (const line of formatTable(rows, ['ID', 'TITLE', 'STATUS', 'ENGINE', 'ACTIVE'], ctx.pal)) writeLine(ctx.io.stdout, line)
  return 0
}

async function resolvePromptText(ctx: CommandContext, inline: string): Promise<string> {
  let stdinText = ''
  if (ctx.io.stdinIsPiped) stdinText = (await readAll(ctx.io.stdin)).replace(/\s+$/, '')
  if (inline && stdinText) return `${inline}\n\n${stdinText}`
  return inline || stdinText
}

async function resolveTargetAgent(ctx: CommandContext, prompt: string): Promise<{ id: string; created: boolean }> {
  const explicit = flagString(ctx.args, 'agent')
  if (explicit) return { id: explicit, created: false }
  if (flagBool(ctx.args, 'continue')) {
    const recent = await mostRecentAgentId(ctx.client)
    if (recent) return { id: recent, created: false }
  }
  const created = await ctx.client.createAgent({ title: titleFromPrompt(prompt), runtime: 'native' })
  return { id: created.id, created: true }
}

/** `biu -p <prompt>`: one-shot headless turn against a BIU agent. */
export async function cmdPrompt(ctx: CommandContext, inlinePrompt: string): Promise<number> {
  const format = (flagString(ctx.args, 'output-format') ?? 'text') as OutputFormat
  if (!OUTPUT_FORMATS.includes(format)) throw new ArgError(`--output-format must be one of ${OUTPUT_FORMATS.join(', ')}`)
  const prompt = (await resolvePromptText(ctx, inlinePrompt)).trim()
  if (!prompt) throw new ArgError('empty prompt: pass `biu -p "<prompt>"` or pipe text on stdin')

  const startedAt = Date.now()
  const target = await resolveTargetAgent(ctx, prompt)
  const agentId = target.id
  const model = flagString(ctx.args, 'model')
  if (model) await ctx.client.patchAgentConfig(agentId, { model })

  const emitLine = (value: unknown) => writeLine(ctx.io.stdout, JSON.stringify(value))
  if (format === 'stream-json') emitLine({ type: 'init', agentId, created: target.created, host: ctx.client.host })

  const stream = new EventStream(ctx.client)
  let streaming = true
  try {
    await stream.connect()
  } catch (error) {
    if (format === 'stream-json') throw error
    streaming = false
    writeLine(ctx.io.stderr, ctx.pal.dim(`(live stream unavailable, waiting for the full reply: ${(error as Error).message})`))
  }

  let interrupts = 0
  const disposeInterrupt = ctx.io.onInterrupt?.(() => {
    interrupts++
    if (interrupts > 1) process.exit(130)
    writeLine(ctx.io.stderr, ctx.pal.yellow('\ncancelling… (Ctrl+C again to force quit)'))
    void ctx.client.cancelAgent(agentId).catch(() => undefined)
  })

  let reason = 'complete'
  let text = ''
  let toolCalls: Array<{ id: string; name: string; ok?: boolean }> = []
  try {
    if (streaming) {
      const result = await runLiveTurn({
        client: ctx.client,
        stream,
        agentId,
        text: prompt,
        onEvent: format === 'stream-json' ? (event: SessionEvent) => emitLine({ type: 'event', agentId, event }) : undefined,
      })
      reason = result.reason
      text = result.text
      toolCalls = result.toolCalls
    } else {
      const res = await ctx.client.sendMessage(agentId, { text: prompt, wait: true })
      if (res?.error) throw new Error(res.error)
      text = String(res?.text ?? '')
    }
  } finally {
    disposeInterrupt?.()
    stream.close()
  }

  const durationMs = Date.now() - startedAt
  if (format === 'text') {
    if (text) ctx.io.stdout.write(text.endsWith('\n') ? text : `${text}\n`)
  } else {
    const result = { type: 'result', agentId, text, reason, durationMs, toolCalls, isError: isFailureReason(reason) }
    if (format === 'json') printJson(ctx.io, result)
    else emitLine(result)
  }
  if (reason.includes('cancel')) return 130
  return isFailureReason(reason) ? 1 : 0
}

/** Slash commands of the attach REPL: [usage, description]. The first word of `usage` is the command name. */
export const SLASH_COMMANDS: ReadonlyArray<readonly [string, string]> = [
  ['/help', 'show this help'],
  ['/status', 'show agent status'],
  ['/compact [focus]', 'ask the agent to compact its context'],
  ['/clear', 'clear the screen'],
  ['/new [title]', 'start a fresh BIU agent and attach to it'],
  ['/agents', 'list agents'],
  ['/switch [id]', 'attach to another agent (no id: interactive picker)'],
  ['/resume [query]', 'pick a recent agent with the fuzzy picker'],
  ['/model [name]', 'show or set the agent model'],
  ['/thought', 'print the last collapsed thought (Ctrl+O)'],
  ['/expand', 'print the last collapsed thought / tool output (Ctrl+O)'],
  ['/cancel', 'stop the running turn (Esc)'],
  ['/inbox', 'show queued messages waiting for the agent'],
  ['/flush', 'interrupt now and send queued messages (alias /now; empty Enter)'],
  ['/drop [n|all]', 'drop a queued message (default: the last one)'],
  ['!<message>', 'interrupt the running turn and send <message> right now'],
  ['/exit', 'leave (also Ctrl+D, Ctrl+C twice)'],
]

const ATTACH_HELP = [
  ...SLASH_COMMANDS.map(([usage, description]) => `${usage.padEnd(18)} ${description}`),
  `${'PgUp/PgDn'.padEnd(18)} scroll the transcript (also mouse wheel, Shift+↑/↓)`,
]

const SLASH_NAMES = SLASH_COMMANDS.map(([usage]) => usage.split(' ')[0]!).filter((name) => name.startsWith('/'))

/** Readline completer for slash commands (first word only). */
export function slashCompleter(line: string): [string[], string] {
  if (!line.startsWith('/') || /\s/.test(line)) return [[], line]
  const hits = SLASH_NAMES.filter((name) => name.startsWith(line))
  return [hits.length ? hits : SLASH_NAMES, line]
}

const MAX_EXPAND_LINES = 120
const DOUBLE_CTRL_C_MS = 1500

function engineOf(agent: { runtime?: unknown; acp?: unknown }): string {
  return agent.runtime === 'acp' ? String((agent.acp as { preset?: string } | undefined)?.preset ?? 'acp') : 'biu'
}

/** Picker rows for `biu resume` / `/switch`: status dot, title, engine · relative time · id. */
export function agentPickerItems(agents: AgentSummary[], currentId: string, pal: Palette, now = Date.now()): Array<PickerItem<string>> {
  return sortAgentsByRecent(agents).map((agent) => {
    const when = relativeTime(agent.lastMessageAt ?? agent.updatedAt, now)
    const parts = [engineOf(agent), when, agent.id].filter(Boolean)
    const current = agent.id === currentId ? ' (current)' : ''
    return {
      value: agent.id,
      label: `${String(agent.title ?? '').trim() || 'Untitled'}${current}`,
      detail: parts.join(' · '),
      marker: agent.busy ? pal.yellow('●') : pal.dim('○'),
    }
  })
}

export interface AttachOptions {
  /** CLI version shown in the welcome card. */
  version?: string
}

/** `biu resume [query|agentId]`: fuzzy-pick a recent agent (TTY) and attach to it. */
export async function cmdResume(ctx: CommandContext, query = '', options: AttachOptions = {}): Promise<number> {
  const { io, client, pal } = ctx
  const target = query.trim()
  const agents = sortAgentsByRecent(await client.listAgents())
  const exact = target ? agents.find((agent) => agent.id === target) : undefined
  if (exact) return cmdAttach(ctx, exact.id, options)
  if (!agents.length) {
    writeLine(io.stderr, pal.dim('(no agents yet — starting a new session)'))
    return cmdAttach(ctx, undefined, options)
  }
  const items = agentPickerItems(agents, '', pal)
  const interactive = io.stdinIsTTY && io.stdoutIsTTY
  if (!interactive) {
    const matches = target ? filterItems(items, target) : []
    if (matches.length === 1) return cmdAttach(ctx, matches[0]!.value, options)
    writeLine(io.stderr, `biu: resume needs an interactive terminal${target ? ` (${matches.length ? 'ambiguous' : 'no'} match for "${target}")` : ''}; use \`biu attach <agentId>\``)
    for (const line of formatTable(agents.slice(0, 20).map((agent) => [agent.id, String(agent.title ?? '')]), ['ID', 'TITLE'], pal)) writeLine(io.stderr, line)
    return 2
  }
  const picked = await interactiveSelect({ title: 'Resume a session', items, stdin: io.stdin, stdout: io.stdout, pal, initialQuery: target })
  if (!picked) {
    writeLine(io.stderr, pal.dim('(cancelled)'))
    return 0
  }
  return cmdAttach(ctx, picked, options)
}

/** `biu attach [agentId]`: interactive REPL bound to a live BIU agent over `/ws`. */
export async function cmdAttach(ctx: CommandContext, agentIdArg?: string, options: AttachOptions = {}): Promise<number> {
  const { io, client, pal } = ctx
  let agentId = agentIdArg || flagString(ctx.args, 'agent') || (await mostRecentAgentId(client))
  if (!agentId) agentId = (await client.createAgent({ title: 'BIU CLI', runtime: 'native' })).id
  const turns = flagInt(ctx.args, 'turns') ?? 3
  const interactive = io.stdinIsTTY && io.stdoutIsTTY
  const columns = () => Number((io.stdout as { columns?: number }).columns) || 80

  let busy = false
  let closing = false
  let finished = false
  let inbox: InboxItem[] = []
  let localInboxSeq = 0
  let lastExpandable: 'thought' | 'tool' | null = null
  let armedAt = 0

  // Interactive terminals get the fixed bottom composer; piped / scripted stdin keeps plain readline.
  const dock: TerminalDock | null = interactive
    ? new TerminalDock({
        stdin: io.stdin,
        stdout: io.stdout,
        pal,
        completer: slashCompleter,
        getColumns: columns,
        getRows: () => (io.stdout as { rows?: number }).rows || 24,
        onSubmit: (line) => submit(line),
        onEscape: () => onEscape(),
        onSigint: (currentLine) => onSigint(currentLine),
        onEof: () => {
          closing = true
          closeInput()
        },
        onExpand: () => dock?.writeLines(expandLines()),
      })
    : null
  /** Everything the agent prints goes through here so it lands above the dock instead of under the cursor. */
  const sink: CliWritable = dock ? dock.output : io.stdout
  const say = (text = '') => writeLine(sink, text)
  const renderer = new TurnRenderer(
    sink,
    pal,
    dock
      ? { tty: true, collapseReasoning: true, renderMarkdown: true, width: columns(), onActivity: (label, detail) => dock.setActivity(label, detail) }
      : { tty: interactive, collapseReasoning: interactive, renderMarkdown: interactive },
  )
  /** stderr shares the terminal with the dock when it is a TTY, so route it through the dock too. */
  const stderrShared = Boolean((io.stderr as { isTTY?: boolean }).isTTY)
  const notify = (lines: string[], target: 'out' | 'err' = 'out') => {
    if (dock && (target === 'out' || stderrShared)) {
      dock.writeLines(lines)
      return
    }
    renderer.stopSpinner()
    const out = target === 'out' ? io.stdout : io.stderr
    for (const line of lines) writeLine(out, line)
  }

  type AgentDetail = Awaited<ReturnType<typeof client.getAgent>>
  let currentDetail: AgentDetail | null = null

  const updateFooter = () => {
    if (!dock) return
    const model = (currentDetail?.config as { model?: unknown } | undefined)?.model
    const where = /^(https?:\/\/)?(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(String(client.host)) ? 'local' : 'cloud'
    dock.setFooter(`● ${where} · ${typeof model === 'string' && model ? model : 'default'} · Esc interrupt · Ctrl+O expand · /help`)
  }

  const setInbox = (items: InboxItem[]) => {
    inbox = items
    dock?.setInbox(inbox)
  }
  const syncInbox = async (id = agentId) => {
    const items = await client.listInbox(id).catch(() => [] as InboxItem[])
    if (id === agentId) setInbox(items)
  }

  const printBanner = (detail: AgentDetail) => {
    const config = (detail.config ?? {}) as { title?: unknown; model?: unknown; reasoningEffort?: unknown; effort?: unknown }
    const title = String(config.title ?? detail.title ?? '')
    if (!interactive) {
      say(`${pal.bold('BIU CLI')} ${pal.dim('·')} ${title || agentId} ${pal.dim(`(${agentId}) · ${client.host}`)}`)
      return
    }
    const effort = config.reasoningEffort ?? config.effort
    say(
      renderSessionCard(
        {
          version: options.version ?? '0.0.0',
          title,
          agentId,
          host: client.host,
          workspaceId: client.workspaceId || undefined,
          model: typeof config.model === 'string' ? config.model : undefined,
          effort: typeof effort === 'string' ? effort : undefined,
          engine: engineOf(detail as { runtime?: unknown; acp?: unknown }),
          projectPath: detail.project?.path,
          busy: Boolean(detail.busy),
          width: Math.min(80, Math.max(28, columns() - 2)),
        },
        pal,
      ),
    )
  }

  const printHeader = async (id = agentId, beforePrint?: () => void, prefetched?: AgentDetail) => {
    const detail = prefetched ?? (await client.getAgent(id, { turns }))
    beforePrint?.()
    agentId = id
    currentDetail = detail
    updateFooter()
    await syncInbox(id)
    printBanner(detail)
    const history = historyUpdates(Array.isArray(detail.events) ? detail.events : [])
    if (history.length) {
      say(pal.dim('─── recent turns ───'))
      for (const update of history) {
        if (update.kind === 'turn_end' && update.reason === 'complete') continue
        renderer.render(update)
      }
      renderer.breakLine()
      say(pal.dim('────────────────────'))
    }
    if (detail.busy) say(pal.yellow('(agent is running a turn…)'))
    dock?.setActivity(detail.busy ? 'Working…' : null)
    if (!interactive) say(pal.dim('Type a message and press Enter. /help for commands, /exit to quit.'))
    return detail
  }

  const initialDetail = await client.getAgent(agentId, { turns })
  const stream = new EventStream(client)
  await stream.connect({ autoReconnect: interactive })
  // Enter Alt-Screen BEFORE printing the session card & recent turns so they render inside the viewport instead of being hidden on the main screen.
  dock?.start()
  const detail = await printHeader(agentId, undefined, initialDetail)
  busy = Boolean(detail.busy)

  // Keep the markdown / user-band width in sync with the terminal.
  const stdoutEvents = io.stdout as { on?: (event: string, fn: () => void) => unknown; removeListener?: (event: string, fn: () => void) => unknown }
  const onResize = () => renderer.setWidth(columns())
  if (dock && typeof stdoutEvents.on === 'function') stdoutEvents.on('resize', onResize)

  // Live rendering of everything this agent does (including turns started from the web UI).
  let liveTracker = new TurnTracker({ gate: false })
  /** Messages typed here; `rendered` = already printed as a user band (queued ones print when they start). */
  const echoed: Array<{ text: string; rendered: boolean }> = []
  const waiters = new Set<{ tracker: TurnTracker; text: string; resolve: () => void }>()
  const outstanding: Array<Promise<void>> = []
  let rl: ReturnType<typeof createInterface> | null = null

  const renderUpdate = (update: TurnUpdate) => {
    if (update.kind === 'text' && update.channel === 'reasoning') lastExpandable = 'thought'
    else if (update.kind === 'tool_result') lastExpandable = 'tool'
    renderer.render(update)
  }

  const releaseWaiters = () => {
    for (const waiter of [...waiters]) {
      if (waiter.tracker.started) {
        waiters.delete(waiter)
        waiter.resolve()
      }
    }
  }

  stream.on((frame) => {
    if (frame.type === 'ws/reconnecting') {
      const { attempt, delayMs } = (frame.payload ?? {}) as { attempt?: number; delayMs?: number }
      renderer.breakLine()
      notify([pal.dim(`⟳ connection to BIU host lost — reconnecting (attempt ${attempt ?? '?'}, in ${((delayMs ?? 0) / 1000).toFixed(1)}s)…`)], 'err')
      return
    }
    if (frame.type === 'ws/reconnected') {
      renderer.breakLine()
      notify([pal.dim('✓ reconnected to BIU host')], 'err')
      // Frames may have been missed while offline: re-sync the busy flag and inbox so waiters / the prompt cannot hang.
      void syncInbox()
      void client
        .getAgent(agentId, { turns: 0 })
        .then((fresh) => {
          busy = Boolean(fresh.busy)
          if (currentDetail) currentDetail = { ...currentDetail, config: fresh.config ?? currentDetail.config }
          updateFooter()
          if (!busy) {
            liveTracker = new TurnTracker({ gate: false })
            dock?.setActivity(null)
            releaseWaiters()
          }
        })
        .catch(() => undefined)
      return
    }
    if (frame.type === 'ws/closed') {
      renderer.breakLine()
      notify([pal.red('lost connection to BIU host')], 'err')
      for (const waiter of waiters) waiter.resolve()
      waiters.clear()
      closeInput()
      return
    }
    const inboxFrame = inboxFromFrame(frame)
    if (inboxFrame) {
      if (inboxFrame.agentId === agentId) setInbox(inboxFrame.inbox)
      return
    }
    const status = agentStatusFromFrame(frame)
    if (status && status.agentId === agentId) {
      busy = status.status !== 'idle'
      if (busy) dock?.setActivity('Working…')
      else {
        dock?.setActivity(null)
        releaseWaiters()
      }
      return
    }
    const parsed = sessionEventFromFrame(frame)
    if (!parsed || parsed.agentId !== agentId) return
    for (const waiter of [...waiters]) {
      waiter.tracker.feed(parsed.event)
      if (waiter.tracker.done) {
        waiters.delete(waiter)
        waiter.resolve()
      }
    }
    for (const update of liveTracker.feed(parsed.event)) {
      if (update.kind === 'user') {
        const index = echoed.findIndex((entry) => entry.text === update.text.trim())
        if (index >= 0) {
          const [entry] = echoed.splice(index, 1)
          // A message that was queued behind a running turn is shown once the agent actually picks it up.
          if (entry && !entry.rendered) renderer.renderUser(update.text, 'cli')
          continue
        }
        // Not typed here: the message came from the Web UI (or another client) — make the sync visible.
        renderer.renderUser(update.text, 'web')
        continue
      }
      renderUpdate(update)
      if (update.kind === 'turn_end') liveTracker = new TurnTracker({ gate: false })
    }
  })

  /** Post a message without blocking the prompt; the turn's completion is tracked so EOF can wait for it. */
  const send = async (text: string, sendOptions: { echo?: boolean } = {}): Promise<{ wasBusy: boolean }> => {
    const tracker = new TurnTracker({ promptText: text })
    const waiter = { tracker, text: text.trim(), resolve: () => {} }
    outstanding.push(new Promise<void>((resolve) => (waiter.resolve = resolve)))
    waiters.add(waiter)
    const wasBusy = busy
    const entry = { text: text.trim(), rendered: !interactive || sendOptions.echo === false }
    if (!entry.rendered && !wasBusy) {
      renderer.renderUser(text, 'cli')
      entry.rendered = true
    }
    echoed.push(entry)
    busy = true
    if (dock && !wasBusy) dock.setActivity('Working…')
    try {
      const res = await client.sendMessage(agentId, { text, wait: false })
      if (res?.error) throw new Error(res.error)
      if (wasBusy) {
        if (!dock) writeLine(io.stdout, pal.dim('(queued — the agent will pick it up after the current turn)'))
        // The WS `inbox` frame is the source of truth; show the item right away until it arrives.
        if (Array.isArray(res?.inbox)) setInbox(res.inbox as InboxItem[])
        else setInbox([...inbox, { id: `local-${++localInboxSeq}`, kind: 'wake', text }])
      } else if (Array.isArray(res?.inbox) && res.inbox.length) {
        setInbox(res.inbox as InboxItem[])
      }
    } catch (error) {
      waiters.delete(waiter)
      waiter.resolve()
      const at = echoed.indexOf(entry)
      if (at >= 0) echoed.splice(at, 1)
      busy = wasBusy
      if (dock && !wasBusy) dock.setActivity(null)
      throw error
    }
    return { wasBusy }
  }

  /** Interrupt the running turn and immediately run everything queued in the inbox. */
  const flushNow = async (flushOptions: { quiet?: boolean } = {}): Promise<boolean> => {
    const res = await client.flushInbox(agentId)
    setInbox(Array.isArray(res?.inbox) ? res.inbox : [])
    if (res?.flushed === false) {
      if (!flushOptions.quiet) say(pal.dim('(inbox is empty)'))
      return false
    }
    say(pal.dim('⚡ flushing queued message(s)…'))
    return true
  }

  /** Forget a dropped inbox item so its echo / waiter cannot linger. */
  const forgetItem = (item: InboxItem) => {
    const text = item.text.trim()
    const echoIndex = echoed.findIndex((entry) => entry.text === text && !entry.rendered)
    if (echoIndex >= 0) echoed.splice(echoIndex, 1)
    for (const waiter of [...waiters]) {
      if (waiter.text === text && !waiter.tracker.started) {
        waiters.delete(waiter)
        waiter.resolve()
        break
      }
    }
  }

  const strandedNotice = (): string[] =>
    inbox.length
      ? [pal.yellow(`⏹ interrupted — ${inbox.length} queued message(s) waiting (press Enter to send now, or /drop all to clear)`)]
      : []

  const interrupt = () => {
    dock?.setActivity('Interrupting…')
    void client.cancelAgent(agentId).catch(() => undefined)
    const notice = strandedNotice()
    if (notice.length) notify(notice)
  }

  function onEscape() {
    if (busy) {
      interrupt()
      return
    }
    if (dock && dock.getLine().length > 0) dock.clearLine()
  }

  function onSigint(currentLine: string) {
    if (currentLine.length > 0) {
      armedAt = 0
      dock?.clearLine()
      return
    }
    if (busy) {
      notify([pal.yellow('cancelling… (Ctrl+C again to exit)')])
      armedAt = Date.now()
      interrupt()
      return
    }
    if (armedAt && Date.now() - armedAt < DOUBLE_CTRL_C_MS) {
      closing = true
      closeInput()
      return
    }
    armedAt = Date.now()
    notify([pal.dim('(press Ctrl+C again to exit)')])
  }

  const switchTo = async (nextId: string) => {
    const previous = agentId
    renderer.breakLine()
    const prevTracker = liveTracker
    liveTracker = new TurnTracker({ gate: false })
    try {
      // Start from a clean transcript so the new agent's card + recent turns replace the previous one's.
      // (Fetched first inside printHeader would be nicer, but a failed switch must keep the old transcript.)
      const next = await printHeader(nextId, () => dock?.clearScreen())
      busy = Boolean(next.busy)
      lastExpandable = null
    } catch (error) {
      agentId = previous
      liveTracker = prevTracker
      throw error
    }
  }

  const pickAgent = async (query: string) => {
    const agents = await client.listAgents()
    if (!agents.length) {
      say(pal.dim('(no agents)'))
      return
    }
    const items = agentPickerItems(agents, agentId, pal)
    // The picker owns raw mode + the keyboard while it is open.
    dock?.suspend()
    let picked: string | null = null
    try {
      picked = await interactiveSelect({ title: 'Switch session', items, stdin: io.stdin, stdout: io.stdout, pal, initialQuery: query })
    } finally {
      dock?.resume()
    }
    if (!picked) return
    if (picked === agentId) {
      say(pal.dim('(already attached to this agent)'))
      return
    }
    await switchTo(picked)
  }

  const showThought = () => {
    const thought = renderer.getLastThought()
    if (!thought) return [pal.dim('(no collapsed thought yet)')]
    return [pal.dim('✻ Thought'), ...thought.split('\n').map((line) => pal.dim(`  ${line}`))]
  }
  const showToolDetail = () => {
    const tool = renderer.getLastToolDetail()
    if (!tool) return [pal.dim('(no tool output yet)')]
    const lines = tool.detail.replace(/\s+$/, '').split('\n')
    const shown = lines.slice(0, MAX_EXPAND_LINES).map((line) => `  ${pal.dim(line)}`)
    if (lines.length > MAX_EXPAND_LINES) shown.push(pal.dim(`  … +${lines.length - MAX_EXPAND_LINES} more lines`))
    return [`${pal.magenta('⏺')} ${pal.bold(tool.name)}`, ...shown]
  }
  function expandLines(): string[] {
    if (lastExpandable === 'tool') return showToolDetail()
    if (lastExpandable === 'thought') return showThought()
    const thought = renderer.getLastThought()
    return thought ? showThought() : renderer.getLastToolDetail() ? showToolDetail() : [pal.dim('(nothing to expand yet)')]
  }

  const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

  const dropFromInbox = async (arg: string) => {
    if (!inbox.length) {
      say(pal.dim('(inbox is empty)'))
      return
    }
    const choice = arg.trim().toLowerCase()
    let targets: InboxItem[]
    if (choice === 'all') targets = [...inbox]
    else if (!choice) targets = [inbox[inbox.length - 1]!]
    else {
      const index = Number(choice)
      if (!Number.isInteger(index) || index < 1 || index > inbox.length) {
        say(pal.yellow(`usage: /drop [1-${inbox.length}|all]`))
        return
      }
      targets = [inbox[index - 1]!]
    }
    for (const item of targets) {
      const res = await client.dropInbox(agentId, item.id)
      forgetItem(item)
      setInbox(Array.isArray(res?.inbox) ? res.inbox : inbox.filter((other) => other.id !== item.id))
    }
    say(pal.dim(`dropped ${targets.length} queued message(s)${inbox.length ? ` — ${inbox.length} still queued` : ''}`))
  }

  const pending: Array<Promise<void>> = []
  const handleLine = async (line: string) => {
    const input = line.trim()
    if (!input) {
      // Empty Enter with something queued = interrupt the running turn and send it now.
      if (inbox.length > 0) await flushNow()
      return
    }
    if (input === '/') {
      for (const helpLine of ATTACH_HELP) say(pal.dim(helpLine))
      return
    }
    if (input.startsWith('!') && input.slice(1).trim()) {
      const message = input.slice(1).trim()
      const hadQueue = inbox.length > 0
      const { wasBusy } = await send(message)
      // Interrupt & send in one shot: drop whatever the agent is doing and run the queue (incl. this message) now.
      if (wasBusy || hadQueue) await flushNow({ quiet: true })
      return
    }
    if (input.startsWith('/')) {
      const [command = '', ...rest] = input.split(/\s+/)
      const argText = rest.join(' ')
      switch (command) {
        case '/exit':
        case '/quit':
          closing = true
          closeInput()
          return
        case '/help':
          for (const helpLine of ATTACH_HELP) say(pal.dim(helpLine))
          return
        case '/clear':
          // The dock owns the alt-screen transcript: clear its buffer instead of writing raw escapes around it.
          if (dock) dock.clearScreen()
          else if (io.stdoutIsTTY) io.stdout.write('\x1b[2J\x1b[3J\x1b[H')
          if (interactive && currentDetail) printBanner({ ...currentDetail, busy })
          else say(`${pal.bold('BIU CLI')} ${pal.dim('·')} ${agentId} ${pal.dim(`· ${client.host}`)}`)
          return
        case '/status': {
          const agents = await client.listAgents()
          const current = agents.find((agent) => agent.id === agentId)
          say(`${pal.dim('agent    ')} ${agentId}${current?.title ? ` · ${current.title}` : ''}`)
          say(`${pal.dim('status   ')} ${(current?.busy ?? busy) ? 'running' : 'idle'}`)
          say(`${pal.dim('engine   ')} ${current?.runtime === 'acp' ? 'acp' : 'BIU CLI (native)'}`)
          if (current?.project?.path) say(`${pal.dim('project  ')} ${current.project.path}`)
          if (typeof current?.eventCount === 'number') say(`${pal.dim('events   ')} ${current.eventCount}`)
          say(`${pal.dim('host     ')} ${client.host}${client.workspaceId ? ` · workspace ${client.workspaceId}` : ''}`)
          return
        }
        case '/compact':
          say(pal.dim('asking the agent to compact its context…'))
          await send(compactPrompt(agentId, argText), { echo: false })
          return
        case '/cancel':
          await client.cancelAgent(agentId)
          say(pal.dim('(cancel requested)'))
          for (const notice of strandedNotice()) say(notice)
          return
        case '/inbox':
          if (!inbox.length) say(pal.dim('(inbox is empty)'))
          else inbox.forEach((item, index) => say(`${pal.dim(`${index + 1}.`)} ${pal.dim(`[${item.kind}]`)} ${oneLine(item.text)}`))
          return
        case '/flush':
        case '/now':
          await flushNow()
          return
        case '/drop':
          await dropFromInbox(argText)
          return
        case '/new': {
          const created = await client.createAgent({ title: argText || 'BIU CLI', runtime: 'native' })
          await switchTo(created.id)
          return
        }
        case '/agents': {
          const agents = sortAgentsByRecent(await client.listAgents()).slice(0, 20)
          const rows = agents.map((agent) => [agent.id === agentId ? `* ${agent.id}` : `  ${agent.id}`, String(agent.title ?? ''), agent.busy ? 'running' : 'idle'])
          for (const tableLine of formatTable(rows, ['  ID', 'TITLE', 'STATUS'], pal)) say(tableLine)
          return
        }
        case '/switch':
        case '/resume':
          if (command === '/switch' && argText) {
            await switchTo(argText)
            return
          }
          if (!interactive) {
            if (argText) await switchTo(argText)
            else say(pal.yellow(`usage: ${command} <agentId>`))
            return
          }
          await pickAgent(argText)
          return
        case '/model': {
          if (!argText) {
            const fresh = await client.getAgent(agentId, { turns: 0 })
            const model = (fresh.config as { model?: unknown } | undefined)?.model
            say(`${pal.dim('model    ')} ${typeof model === 'string' && model ? model : pal.dim('(default)')}`)
            return
          }
          await client.patchAgentConfig(agentId, { model: argText })
          if (currentDetail) currentDetail = { ...currentDetail, config: { ...(currentDetail.config ?? {}), model: argText } }
          updateFooter()
          say(`${pal.dim('model    ')} ${pal.green(argText)}`)
          return
        }
        case '/thought':
          for (const out of showThought()) say(out)
          return
        case '/expand':
          for (const out of expandLines()) say(out)
          return
        default:
          break // unknown slash text goes to the agent as-is
      }
    }
    await send(input)
  }

  let chain = Promise.resolve()
  const submit = (line: string) => {
    chain = chain.then(() => {
      const task = handleLine(line).catch((error: unknown) => {
        renderer.breakLine()
        notify([pal.red(`error: ${error instanceof Error ? error.message : String(error)}`)], 'err')
      })
      pending.push(task)
      return task.then(() => undefined)
    })
  }

  let disposeInterrupt: (() => void) | undefined
  let disposeSignals: (() => void) | undefined
  let resolveDone: (code: number) => void = () => {}
  const done = new Promise<number>((resolve) => (resolveDone = resolve))

  /** Shut the UI down once: drain queued lines and any turn we started (EOF on piped stdin waits for the reply). */
  const finish = () => {
    if (finished) return
    finished = true
    void chain
      .then(() => Promise.all(pending))
      .then(async () => {
        if (!closing) await Promise.all(outstanding)
      })
      .finally(() => {
        disposeInterrupt?.()
        disposeSignals?.()
        renderer.breakLine()
        if (dock) {
          stdoutEvents.removeListener?.('resize', onResize)
          dock.close()
        }
        stream.close()
        resolveDone(0)
      })
  }
  function closeInput() {
    if (!dock && rl) rl.close()
    else finish()
  }

  // Never leave the terminal stuck in the alt-screen / mouse tracking when killed (real process only).
  if (dock && io.stdout === process.stdout) {
    const signals: NodeJS.Signals[] = ['SIGTERM', 'SIGHUP']
    const handlers = signals.map((signal) => {
      const handler = () => {
        disposeSignals?.()
        dock.close()
        process.kill(process.pid, signal) // re-raise with the default disposition
      }
      process.on(signal, handler)
      return [signal, handler] as const
    })
    disposeSignals = () => {
      for (const [signal, handler] of handlers) process.off(signal, handler)
    }
  }

  if (!dock) {
    rl = createInterface({ input: io.stdin, output: undefined, terminal: false })
    rl.on('line', submit)
    disposeInterrupt = io.onInterrupt?.(() => rl?.close())
    rl.on('close', finish)
  }
  return done
}
