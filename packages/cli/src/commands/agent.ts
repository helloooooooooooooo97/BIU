import { createInterface } from 'node:readline'
import { ArgError, flagBool, flagInt, flagString } from '../args.ts'
import { EventStream, type AgentSummary } from '../client.ts'
import {
  formatTable,
  printJson,
  relativeTime,
  type CommandContext,
} from '../context.ts'
import {
  agentStatusFromFrame,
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
  ['/exit', 'leave (also Ctrl+D, Ctrl+C twice)'],
]

const ATTACH_HELP = SLASH_COMMANDS.map(([usage, description]) => `${usage.padEnd(18)} ${description}`)

const SLASH_NAMES = SLASH_COMMANDS.map(([usage]) => usage.split(' ')[0]!)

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
  const renderer = new TurnRenderer(io.stdout, pal, { tty: interactive, collapseReasoning: interactive, renderMarkdown: interactive })
  const columns = () => Number((io.stdout as { columns?: number }).columns) || 80

  type AgentDetail = Awaited<ReturnType<typeof client.getAgent>>
  let currentDetail: AgentDetail | null = null

  const printBanner = (detail: AgentDetail) => {
    const config = (detail.config ?? {}) as { title?: unknown; model?: unknown; reasoningEffort?: unknown; effort?: unknown }
    const title = String(config.title ?? detail.title ?? '')
    if (!interactive) {
      writeLine(io.stdout, `${pal.bold('BIU CLI')} ${pal.dim('·')} ${title || agentId} ${pal.dim(`(${agentId}) · ${client.host}`)}`)
      return
    }
    const effort = config.reasoningEffort ?? config.effort
    writeLine(
      io.stdout,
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
          width: Math.min(80, Math.max(40, columns())),
        },
        pal,
      ),
    )
  }

  const printHeader = async (id = agentId) => {
    const detail = await client.getAgent(id, { turns })
    agentId = id
    currentDetail = detail
    printBanner(detail)
    const history = historyUpdates(Array.isArray(detail.events) ? detail.events : [])
    if (history.length) {
      writeLine(io.stdout, pal.dim('─── recent turns ───'))
      for (const update of history) {
        if (update.kind === 'turn_end' && update.reason === 'complete') continue
        renderer.render(update)
      }
      renderer.breakLine()
      writeLine(io.stdout, pal.dim('────────────────────'))
    }
    if (detail.busy) writeLine(io.stdout, pal.yellow('(agent is running a turn…)'))
    if (!interactive) writeLine(io.stdout, pal.dim('Type a message and press Enter. /help for commands, /exit to quit.'))
    return detail
  }

  const detail = await printHeader()
  let busy = Boolean(detail.busy)

  const stream = new EventStream(client)
  await stream.connect({ autoReconnect: interactive })

  // Live rendering of everything this agent does (including turns started from the web UI).
  let liveTracker = new TurnTracker({ gate: false })
  const echoed: string[] = []
  const waiters = new Set<{ tracker: TurnTracker; resolve: () => void }>()
  const outstanding: Array<Promise<void>> = []
  let rl: ReturnType<typeof createInterface> | null = null
  let lastExpandable: 'thought' | 'tool' | null = null
  const reprompt = () => {
    if (interactive && rl) rl.prompt(true)
  }
  /** Print lines above the (idle) prompt without leaving it garbled. */
  const printAbovePrompt = (lines: string[], out: CliWritable = io.stdout) => {
    renderer.stopSpinner()
    if (interactive) out.write('\r\x1b[2K')
    for (const line of lines) writeLine(out, line)
    if (!busy) reprompt()
  }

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
      printAbovePrompt([pal.dim(`⟳ connection to BIU host lost — reconnecting (attempt ${attempt ?? '?'}, in ${((delayMs ?? 0) / 1000).toFixed(1)}s)…`)], io.stderr)
      return
    }
    if (frame.type === 'ws/reconnected') {
      renderer.breakLine()
      printAbovePrompt([pal.dim('✓ reconnected to BIU host')], io.stderr)
      // Frames may have been missed while offline: re-sync the busy flag so waiters / the prompt cannot hang.
      void client
        .getAgent(agentId, { turns: 0 })
        .then((fresh) => {
          busy = Boolean(fresh.busy)
          if (!busy) {
            liveTracker = new TurnTracker({ gate: false })
            releaseWaiters()
            reprompt()
          }
        })
        .catch(() => undefined)
      return
    }
    if (frame.type === 'ws/closed') {
      renderer.breakLine()
      writeLine(io.stderr, pal.red('lost connection to BIU host'))
      for (const waiter of waiters) waiter.resolve()
      waiters.clear()
      rl?.close()
      return
    }
    const status = agentStatusFromFrame(frame)
    if (status && status.agentId === agentId) {
      busy = status.status !== 'idle'
      if (!busy) releaseWaiters()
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
        const index = echoed.indexOf(update.text.trim())
        if (index >= 0) {
          echoed.splice(index, 1)
          continue
        }
        // Not typed here: the message came from the Web UI (or another client) — make the sync visible.
        renderer.renderUser(update.text, 'web')
        continue
      }
      renderUpdate(update)
      if (update.kind === 'turn_end') {
        liveTracker = new TurnTracker({ gate: false })
        reprompt()
      }
    }
  })

  /** Post a message without blocking the prompt; the turn's completion is tracked so EOF can wait for it. */
  const send = async (text: string): Promise<void> => {
    const tracker = new TurnTracker({ promptText: text })
    const waiter = { tracker, resolve: () => {} }
    outstanding.push(new Promise<void>((resolve) => (waiter.resolve = resolve)))
    waiters.add(waiter)
    echoed.push(text.trim())
    const wasBusy = busy
    busy = true
    try {
      const res = await client.sendMessage(agentId, { text, wait: false })
      if (res?.error) throw new Error(res.error)
      if (wasBusy) writeLine(io.stdout, pal.dim('(queued — the agent will pick it up after the current turn)'))
    } catch (error) {
      waiters.delete(waiter)
      waiter.resolve()
      echoed.pop()
      busy = wasBusy
      throw error
    }
  }

  const switchTo = async (nextId: string) => {
    const previous = agentId
    renderer.breakLine()
    const prevTracker = liveTracker
    liveTracker = new TurnTracker({ gate: false })
    try {
      const next = await printHeader(nextId)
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
      writeLine(io.stdout, pal.dim('(no agents)'))
      return
    }
    const items = agentPickerItems(agents, agentId, pal)
    const picked = await interactiveSelect({ title: 'Switch session', items, stdin: io.stdin, stdout: io.stdout, pal, initialQuery: query })
    if (!picked) return
    if (picked === agentId) {
      writeLine(io.stdout, pal.dim('(already attached to this agent)'))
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
  const expandLines = (): string[] => {
    if (lastExpandable === 'tool') return showToolDetail()
    if (lastExpandable === 'thought') return showThought()
    const thought = renderer.getLastThought()
    return thought ? showThought() : renderer.getLastToolDetail() ? showToolDetail() : [pal.dim('(nothing to expand yet)')]
  }

  const pending: Array<Promise<void>> = []
  let closing = false
  const handleLine = async (line: string) => {
    const input = line.trim()
    if (!input) return
    if (input === '/') {
      for (const helpLine of ATTACH_HELP) writeLine(io.stdout, pal.dim(helpLine))
      return
    }
    if (input.startsWith('/')) {
      const [command = '', ...rest] = input.split(/\s+/)
      const argText = rest.join(' ')
      switch (command) {
        case '/exit':
        case '/quit':
          closing = true
          rl?.close()
          return
        case '/help':
          for (const helpLine of ATTACH_HELP) writeLine(io.stdout, pal.dim(helpLine))
          return
        case '/clear':
          if (io.stdoutIsTTY) io.stdout.write('\x1b[2J\x1b[3J\x1b[H')
          if (interactive && currentDetail) printBanner({ ...currentDetail, busy })
          else writeLine(io.stdout, `${pal.bold('BIU CLI')} ${pal.dim('·')} ${agentId} ${pal.dim(`· ${client.host}`)}`)
          return
        case '/status': {
          const agents = await client.listAgents()
          const current = agents.find((agent) => agent.id === agentId)
          writeLine(io.stdout, `${pal.dim('agent    ')} ${agentId}${current?.title ? ` · ${current.title}` : ''}`)
          writeLine(io.stdout, `${pal.dim('status   ')} ${(current?.busy ?? busy) ? 'running' : 'idle'}`)
          writeLine(io.stdout, `${pal.dim('engine   ')} ${current?.runtime === 'acp' ? 'acp' : 'BIU CLI (native)'}`)
          if (current?.project?.path) writeLine(io.stdout, `${pal.dim('project  ')} ${current.project.path}`)
          if (typeof current?.eventCount === 'number') writeLine(io.stdout, `${pal.dim('events   ')} ${current.eventCount}`)
          writeLine(io.stdout, `${pal.dim('host     ')} ${client.host}${client.workspaceId ? ` · workspace ${client.workspaceId}` : ''}`)
          return
        }
        case '/compact':
          writeLine(io.stdout, pal.dim('asking the agent to compact its context…'))
          await send(compactPrompt(agentId, argText))
          return
        case '/cancel':
          await client.cancelAgent(agentId)
          writeLine(io.stdout, pal.dim('(cancel requested)'))
          return
        case '/new': {
          const created = await client.createAgent({ title: argText || 'BIU CLI', runtime: 'native' })
          await switchTo(created.id)
          return
        }
        case '/agents': {
          const agents = sortAgentsByRecent(await client.listAgents()).slice(0, 20)
          const rows = agents.map((agent) => [agent.id === agentId ? `* ${agent.id}` : `  ${agent.id}`, String(agent.title ?? ''), agent.busy ? 'running' : 'idle'])
          for (const tableLine of formatTable(rows, ['  ID', 'TITLE', 'STATUS'], pal)) writeLine(io.stdout, tableLine)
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
            else writeLine(io.stdout, pal.yellow(`usage: ${command} <agentId>`))
            return
          }
          await pickAgent(argText)
          return
        case '/model': {
          if (!argText) {
            const fresh = await client.getAgent(agentId, { turns: 0 })
            const model = (fresh.config as { model?: unknown } | undefined)?.model
            writeLine(io.stdout, `${pal.dim('model    ')} ${typeof model === 'string' && model ? model : pal.dim('(default)')}`)
            return
          }
          await client.patchAgentConfig(agentId, { model: argText })
          if (currentDetail) currentDetail = { ...currentDetail, config: { ...(currentDetail.config ?? {}), model: argText } }
          writeLine(io.stdout, `${pal.dim('model    ')} ${pal.green(argText)}`)
          return
        }
        case '/thought':
          for (const out of showThought()) writeLine(io.stdout, out)
          return
        case '/expand':
          for (const out of expandLines()) writeLine(io.stdout, out)
          return
        default:
          break // unknown slash text goes to the agent as-is
      }
    }
    await send(input)
  }

  return new Promise<number>((resolve) => {
    rl = createInterface({
      input: io.stdin,
      output: interactive ? (io.stdout as NodeJS.WritableStream) : undefined,
      terminal: interactive,
      completer: interactive ? slashCompleter : undefined,
      escapeCodeTimeout: 50,
    })
    rl.setPrompt(pal.cyan('› '))
    reprompt()
    let chain = Promise.resolve()
    rl.on('line', (line) => {
      chain = chain
        .then(() => {
          const task = handleLine(line).catch((error: unknown) => {
            renderer.breakLine()
            writeLine(io.stderr, pal.red(`error: ${error instanceof Error ? error.message : String(error)}`))
          })
          pending.push(task)
          return task.then(() => undefined)
        })
        .then(() => {
          // While a turn streams, the prompt returns on `turn/end` instead of fighting the output.
          if (!closing && !(interactive && busy)) reprompt()
        })
    })

    let disposeInterrupt: (() => void) | undefined
    let removeKeys: (() => void) | undefined
    if (interactive) {
      let armedAt = 0
      rl.on('SIGINT', () => {
        const active = rl!
        if (active.line.length > 0) {
          armedAt = 0
          // Clear the pending input (readline exposes no public "kill line" call).
          const editable = active as unknown as { line: string; cursor: number }
          editable.line = ''
          editable.cursor = 0
          active.prompt(true)
          return
        }
        if (busy) {
          armedAt = 0
          printAbovePrompt([pal.yellow('cancelling… (Ctrl+C again to exit)')])
          armedAt = Date.now()
          void client.cancelAgent(agentId).catch(() => undefined)
          return
        }
        if (armedAt && Date.now() - armedAt < DOUBLE_CTRL_C_MS) {
          closing = true
          active.close()
          return
        }
        armedAt = Date.now()
        printAbovePrompt([pal.dim('(press Ctrl+C again to exit)')])
      })
      const onKeypress = (_str: string | undefined, key: { name?: string; ctrl?: boolean; meta?: boolean } | undefined) => {
        if (!key) return
        // A lone Esc arrives as `{ name: 'escape', meta: true }` in Node's keypress decoder.
        if (key.name === 'escape' && !key.ctrl) {
          if (!busy) return
          printAbovePrompt([pal.yellow('interrupting…')])
          void client.cancelAgent(agentId).catch(() => undefined)
          return
        }
        if (key.ctrl && key.name === 'o') printAbovePrompt(expandLines())
      }
      io.stdin.on('keypress', onKeypress)
      removeKeys = () => io.stdin.removeListener('keypress', onKeypress)
    } else {
      disposeInterrupt = io.onInterrupt?.(() => rl?.close())
    }
    rl.on('close', () => {
      // Drain queued lines and any turn we started (EOF on piped stdin waits for the reply).
      void chain
        .then(() => Promise.all(pending))
        .then(async () => {
          if (!closing) await Promise.all(outstanding)
        })
        .finally(() => {
          removeKeys?.()
          disposeInterrupt?.()
          renderer.breakLine()
          stream.close()
          resolve(0)
        })
    })
  })
}
