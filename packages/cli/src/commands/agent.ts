import { createInterface } from 'node:readline'
import { ArgError, flagBool, flagInt, flagString } from '../args.ts'
import { EventStream } from '../client.ts'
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
} from '../events.ts'
import { readAll, writeLine } from '../io.ts'
import {
  historyUpdates,
  mostRecentAgentId,
  runLiveTurn,
  sortAgentsByRecent,
  titleFromPrompt,
  TurnRenderer,
} from '../session.ts'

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

const ATTACH_HELP = [
  '/status            show agent status',
  '/compact [focus]   ask the agent to compact its context',
  '/clear             clear the screen',
  '/new               start a fresh BIU agent and attach to it',
  '/agents            list agents',
  '/switch <id>       attach to another agent',
  '/cancel            stop the running turn',
  '/exit              leave (also Ctrl+D)',
]

/** `biu attach [agentId]`: interactive REPL bound to a live BIU agent over `/ws`. */
export async function cmdAttach(ctx: CommandContext, agentIdArg?: string): Promise<number> {
  const { io, client, pal } = ctx
  let agentId = agentIdArg || flagString(ctx.args, 'agent') || (await mostRecentAgentId(client))
  if (!agentId) agentId = (await client.createAgent({ title: 'BIU CLI', runtime: 'native' })).id
  const turns = flagInt(ctx.args, 'turns') ?? 3
  const interactive = io.stdinIsTTY && io.stdoutIsTTY
  const renderer = new TurnRenderer(io.stdout, pal)

  const printHeader = async () => {
    const detail = await client.getAgent(agentId, { turns })
    const title = String((detail.config as { title?: unknown } | undefined)?.title ?? detail.title ?? '')
    writeLine(io.stdout, `${pal.bold('BIU CLI')} ${pal.dim('·')} ${title || agentId} ${pal.dim(`(${agentId}) · ${client.host}`)}`)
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
    writeLine(io.stdout, pal.dim('Type a message and press Enter. /help for commands, /exit to quit.'))
    return detail
  }

  const detail = await printHeader()
  let busy = Boolean(detail.busy)

  const stream = new EventStream(client)
  await stream.connect()

  // Live rendering of everything this agent does (including turns started from the web UI).
  let liveTracker = new TurnTracker({ gate: false })
  const echoed: string[] = []
  const waiters = new Set<{ tracker: TurnTracker; resolve: () => void }>()
  const outstanding: Array<Promise<void>> = []
  let rl: ReturnType<typeof createInterface> | null = null
  const reprompt = () => {
    if (interactive && rl) rl.prompt(true)
  }

  stream.on((frame) => {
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
      if (!busy) {
        for (const waiter of [...waiters]) {
          if (waiter.tracker.started) {
            waiters.delete(waiter)
            waiter.resolve()
          }
        }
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
        const index = echoed.indexOf(update.text.trim())
        if (index >= 0) {
          echoed.splice(index, 1)
          continue
        }
      }
      renderer.render(update)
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
      throw error
    }
  }

  const switchTo = async (nextId: string) => {
    agentId = nextId
    liveTracker = new TurnTracker({ gate: false })
    renderer.breakLine()
    const next = await printHeader()
    busy = Boolean(next.busy)
  }

  const pending: Array<Promise<void>> = []
  let closing = false
  const handleLine = async (line: string) => {
    const input = line.trim()
    if (!input) return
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
          writeLine(io.stdout, `${pal.bold('BIU CLI')} ${pal.dim('·')} ${agentId} ${pal.dim(`· ${client.host}`)}`)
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
          if (!argText) {
            writeLine(io.stdout, pal.yellow('usage: /switch <agentId>'))
            return
          }
          await switchTo(argText)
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
          if (!closing) reprompt()
        })
    })
    rl.on('SIGINT', () => {
      if (busy) {
        writeLine(io.stdout, pal.yellow('\ncancelling…'))
        void client.cancelAgent(agentId).catch(() => undefined)
      } else {
        closing = true
        rl?.close()
      }
    })
    const disposeInterrupt = interactive ? undefined : io.onInterrupt?.(() => rl?.close())
    rl.on('close', () => {
      // Drain queued lines and any turn we started (EOF on piped stdin waits for the reply).
      void chain
        .then(() => Promise.all(pending))
        .then(async () => {
          if (!closing) await Promise.all(outstanding)
        })
        .finally(() => {
          disposeInterrupt?.()
          renderer.breakLine()
          stream.close()
          resolve(0)
        })
    })
  })
}
