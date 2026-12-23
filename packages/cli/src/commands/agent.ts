import { createInterface } from 'node:readline'
import { ArgError, flagBool, flagInt, flagString } from '../args.ts'
import {
  EventStream,
  type AcpModelCatalog,
  type AcpPresetInfo,
  type AgentSummary,
  type ChatConfigSummary,
  type CliMessageImage,
  type InboxItem,
} from '../client.ts'
import { extractInlineImagePaths, readClipboardImage, readImageFile } from '../clipboard.ts'
import {
  formatTable,
  printJson,
  relativeTime,
  type CommandContext,
} from '../context.ts'
import {
  agentStateFromFrame,
  inboxFromFrame,
  isAgentStateActive,
  isFailureReason,
  sessionEventFromFrame,
  TurnTracker,
  type HostAgentState,
  type HostAgentStateSnapshot,
  type SessionEvent,
  type TurnUpdate,
} from '../events.ts'
import {
  detectTerminalTheme,
  readAll,
  writeLine,
  type CliWritable,
  type Palette,
  type TerminalThemeMode,
} from '../io.ts'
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
    agent.agentState?.state ?? 'idle',
    engineOf(agent),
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
  ['/clear-context', 'clear the agent context and reset remote session'],
  ['/clear', 'clear the screen'],
  ['/new [title]', 'start a fresh BIU agent and attach to it'],
  ['/agents', 'list agents'],
  ['/switch [id]', 'attach to another agent (no id: interactive picker)'],
  ['/resume [query]', 'pick a recent agent with the fuzzy picker'],
  ['/model [name]', 'pick or set the agent model / engine'],
  ['/thought', 'print the last collapsed thought (Ctrl+O)'],
  ['/expand', 'print the last collapsed thought / tool output (Ctrl+O)'],
  ['/paste', 'attach an image from the OS clipboard (Ctrl+V)'],
  ['/image <path>', 'attach a local image file (png/jpg/gif/webp)'],
  ['/clear-images', 'remove pending attached image(s)'],
  ['/cancel', 'stop the running turn (Esc)'],
  ['/inbox', 'show queued messages waiting for the agent'],
  ['/flush', 'interrupt now and send queued messages (alias /now; empty Enter)'],
  ['/drop [n|all]', 'drop a queued message (default: the last one)'],
  ['!<message>', 'interrupt the running turn and send <message> right now'],
  ['/exit', 'leave (also Ctrl+D, Ctrl+C twice)'],
]

const ATTACH_HELP = [
  ...SLASH_COMMANDS.map(([usage, description]) => `${usage.padEnd(18)} ${description}`),
  `${'Ctrl+V'.padEnd(18)} paste an image from clipboard (or drag/paste image path)`,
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

function engineOf(agent: {
  runtime?: unknown
  acp?: unknown
  config?: Record<string, unknown>
  agentState?: HostAgentStateSnapshot
}): string {
  const engine = agent.agentState?.engine
  if (engine) {
    if (engine.kind === 'terminal-cli') return engine.terminal?.cliId || 'terminal-cli'
    if (engine.kind === 'acp') {
      const acp = engine.acp as { preset?: string; command?: string } | undefined
      return String(acp?.preset || acp?.command || 'acp')
    }
    return 'biu'
  }
  const cfg = (agent.config ?? {}) as { runtime?: unknown; acp?: unknown }
  const runtime = cfg.runtime ?? agent.runtime
  const acp = (cfg.acp ?? agent.acp) as { preset?: string; command?: string } | undefined
  if (runtime === 'acp') return String(acp?.preset || acp?.command || 'acp')
  return 'biu'
}

function activityLabelForState(snapshot?: HostAgentStateSnapshot | null, fallbackState?: HostAgentState): string | null {
  const state = snapshot?.state ?? fallbackState
  if (state === 'working') return 'Working…'
  if (state === 'waiting') {
    if (snapshot?.waitingSource === 'approval') return 'Waiting for approval…'
    if (snapshot?.waitingSource === 'terminal-prompt') return 'Waiting for input…'
    return 'Waiting…'
  }
  return null
}

function stateMarker(state: HostAgentState | undefined, pal: Palette): string {
  if (state === 'working') return pal.yellow('●')
  if (state === 'waiting') return pal.cyan('●')
  if (state === 'error') return pal.red('●')
  return pal.dim('○')
}

export type ModelChoice =
  | {
      kind: 'native'
      model: string
      provider?: string
      endpointId?: string
      label: string
    }
  | {
      kind: 'acp-model'
      preset: string
      command: string
      args: string[]
      modelId: string
      configOptionId?: string
      label: string
    }
  | {
      kind: 'acp-engine'
      preset: string
      command: string
      args: string[]
      label: string
    }

interface AgentConfigView {
  runtime?: unknown
  model?: unknown
  provider?: unknown
  acp?: {
    preset?: string
    command?: string
    args?: string[]
    model?: string
    configOptions?: Record<string, string>
  }
}

function providerDisplayName(provider: string): string {
  if (provider === 'deepseek') return 'DeepSeek'
  if (provider === 'anthropic') return 'Anthropic'
  if (provider === 'openai') return 'OpenAI'
  return provider
}

export function resolveActiveModelSummary(
  detail: { config?: Record<string, unknown>; runtime?: unknown; acp?: unknown } | null | undefined,
  chatConfig?: ChatConfigSummary | null,
): { runtime: 'native' | 'acp'; engine: string; model?: string; label: string } {
  const cfg = (detail?.config ?? {}) as AgentConfigView
  const runtime = (cfg.runtime ?? detail?.runtime) === 'acp' ? 'acp' : 'native'
  const acp = (cfg.acp ?? (detail?.acp as AgentConfigView['acp'] | undefined))
  if (runtime === 'acp' && acp) {
    const engine = String(acp.preset || acp.command || 'acp').trim() || 'acp'
    const subModel = String(acp.configOptions?.model || acp.model || '').trim() || undefined
    return {
      runtime: 'acp',
      engine,
      model: subModel,
      label: subModel ? `${engine} · ${subModel}` : engine,
    }
  }
  const explicitModel = typeof cfg.model === 'string' && cfg.model.trim() ? cfg.model.trim() : undefined
  const fallbackModel = typeof chatConfig?.model === 'string' && chatConfig.model.trim() ? chatConfig.model.trim() : undefined
  const model = explicitModel ?? fallbackModel
  return {
    runtime: 'native',
    engine: 'biu',
    model,
    label: model ?? 'default',
  }
}

/** Build interactive picker rows for `/model`: current ACP sub-models, configured BIU native models, and local ACP engines. */
export function modelPickerItems(options: {
  chatConfig?: ChatConfigSummary | null
  acpPresets?: AcpPresetInfo[] | null
  acpCatalog?: AcpModelCatalog | null
  agentConfig?: Record<string, unknown> | null
  pal: Palette
}): { items: Array<PickerItem<ModelChoice>>; currentIndex: number } {
  const { chatConfig, acpPresets, acpCatalog, agentConfig, pal } = options
  const cfg = (agentConfig ?? {}) as AgentConfigView
  const isAcp = cfg.runtime === 'acp' && Boolean(cfg.acp?.command)
  const activeAcp = isAcp ? cfg.acp : undefined
  const activePreset = String(activeAcp?.preset || activeAcp?.command || '').trim().toLowerCase()
  const activeAcpModel = String(activeAcp?.configOptions?.model || activeAcp?.model || acpCatalog?.currentModelId || '').trim()
  const activeNativeModel = String(cfg.model || chatConfig?.model || '').trim()
  const activeNativeProvider = String(cfg.provider || chatConfig?.provider || '').trim()

  const items: Array<PickerItem<ModelChoice>> = []
  let currentIndex = -1
  const push = (item: PickerItem<ModelChoice>, isCurrent: boolean) => {
    if (isCurrent && currentIndex < 0) currentIndex = items.length
    items.push(item)
  }

  // 1. If currently on an ACP engine, put its sub-models at the top.
  let shownAcpSubModels = false
  if (isAcp && activeAcp?.command && acpCatalog) {
    const engineTag = activeAcp.preset || activeAcp.command
    const args = Array.isArray(activeAcp.args) ? activeAcp.args : []
    const modelOpt = (acpCatalog.configOptions ?? []).find(
      (opt) => (opt.category === 'model' || opt.id === 'model') && Array.isArray(opt.options) && opt.options.length > 0,
    )
    if (modelOpt?.options?.length) {
      shownAcpSubModels = true
      const currentVal = activeAcp.configOptions?.[modelOpt.id] || modelOpt.currentValue || activeAcpModel
      for (const opt of modelOpt.options) {
        const value = String(opt.value ?? '').trim()
        if (!value) continue
        const name = String(opt.name ?? '').trim() || value
        const isCurrent = Boolean(currentVal) && value === currentVal
        const detailParts = [`[${engineTag}]`, value !== name ? value : '', opt.description?.trim() ?? ''].filter(Boolean)
        push(
          {
            value: {
              kind: 'acp-model',
              preset: engineTag,
              command: activeAcp.command,
              args,
              modelId: value,
              configOptionId: modelOpt.id,
              label: name,
            },
            label: `${name}${isCurrent ? ' (current)' : ''}`,
            detail: detailParts.join(' · '),
            marker: isCurrent ? pal.green('✓') : pal.dim('○'),
            searchText: `acp ${engineTag} ${value} ${name}`,
          },
          isCurrent,
        )
      }
    } else if (Array.isArray(acpCatalog.availableModels) && acpCatalog.availableModels.length > 0) {
      shownAcpSubModels = true
      for (const opt of acpCatalog.availableModels) {
        const modelId = String(opt.modelId ?? '').trim()
        if (!modelId) continue
        const name = String(opt.name ?? '').trim() || modelId
        const isCurrent = Boolean(activeAcpModel) && modelId === activeAcpModel
        const detailParts = [`[${engineTag}]`, modelId !== name ? modelId : '', opt.description?.trim() ?? ''].filter(Boolean)
        push(
          {
            value: {
              kind: 'acp-model',
              preset: engineTag,
              command: activeAcp.command,
              args,
              modelId,
              label: name,
            },
            label: `${name}${isCurrent ? ' (current)' : ''}`,
            detail: detailParts.join(' · '),
            marker: isCurrent ? pal.green('✓') : pal.dim('○'),
            searchText: `acp ${engineTag} ${modelId} ${name}`,
          },
          isCurrent,
        )
      }
    }
  }

  // 2. Configured BIU Native models from GET /api/chat/config.
  const endpointLabels = new Map<string, string>()
  for (const ep of chatConfig?.endpoints ?? []) {
    if (ep?.id && ep.label) endpointLabels.set(ep.id, ep.label)
  }
  const rawCatalog = Array.isArray(chatConfig?.modelCatalog) ? chatConfig.modelCatalog : []
  const configuredCatalog = rawCatalog.filter((m) => m.endpointConfigured !== false)
  const nativeCatalog = configuredCatalog.length > 0 ? configuredCatalog : rawCatalog
  const seenNative = new Set<string>()
  for (const entry of nativeCatalog) {
    const model = String(entry.model ?? '').trim()
    if (!model) continue
    const provider = String(entry.provider ?? '').trim()
    const endpointId = String(entry.endpointId ?? provider).trim()
    const dedupKey = `${endpointId}::${model}`
    if (seenNative.has(dedupKey)) continue
    seenNative.add(dedupKey)
    const label = String(entry.label ?? '').trim() || model
    const providerLabel = endpointLabels.get(endpointId) || providerDisplayName(provider || endpointId)
    const isCurrent =
      !isAcp &&
      Boolean(activeNativeModel) &&
      model === activeNativeModel &&
      (!activeNativeProvider || !provider || provider === activeNativeProvider)
    const detailParts = [providerLabel, model !== label ? model : '', entry.note?.trim() ?? ''].filter(Boolean)
    push(
      {
        value: {
          kind: 'native',
          model,
          ...(provider ? { provider } : {}),
          ...(endpointId ? { endpointId } : {}),
          label,
        },
        label: `${label}${isCurrent ? ' (current)' : ''}`,
        detail: detailParts.join(' · '),
        marker: isCurrent ? pal.green('✓') : pal.dim('○'),
        searchText: `biu native ${entry.id ?? ''} ${model} ${provider} ${endpointId} ${providerLabel}`,
      },
      isCurrent,
    )
  }

  // 3. Available local ACP engines (switching engine directly from /model).
  const presets = (acpPresets ?? []).filter((preset) => preset && preset.command && preset.available !== false)
  for (const preset of presets) {
    const presetId = String(preset.id ?? '').trim()
    const isCurrentEngine =
      isAcp &&
      Boolean(activePreset) &&
      (presetId.toLowerCase() === activePreset || preset.command.trim().toLowerCase() === activePreset)
    if (isCurrentEngine && shownAcpSubModels) continue
    const label = String(preset.label || preset.shortLabel || presetId).trim()
    const args = Array.isArray(preset.args) ? preset.args : []
    const cmdLine = preset.commandLine || [preset.command, ...args].join(' ')
    push(
      {
        value: {
          kind: 'acp-engine',
          preset: presetId || preset.command,
          command: preset.command,
          args,
          label,
        },
        label: `${label}${isCurrentEngine ? ' (current)' : ''}`,
        detail: `ACP engine · ${cmdLine}`,
        marker: isCurrentEngine ? pal.green('✓') : pal.cyan('⚡'),
        searchText: `acp engine ${presetId} ${preset.shortLabel ?? ''} ${preset.command} ${label}`,
      },
      isCurrentEngine,
    )
  }

  return { items, currentIndex: currentIndex >= 0 ? currentIndex : 0 }
}

function findExactModelChoice(items: Array<PickerItem<ModelChoice>>, query: string): ModelChoice | undefined {
  const needle = query.trim().toLowerCase()
  if (!needle) return undefined
  for (const item of items) {
    const v = item.value
    if (v.kind === 'native') {
      if (v.model.toLowerCase() === needle || v.label.toLowerCase() === needle) return v
    } else if (v.kind === 'acp-model') {
      if (v.modelId.toLowerCase() === needle || v.label.toLowerCase() === needle) return v
    } else if (v.kind === 'acp-engine') {
      if (v.preset.toLowerCase() === needle || v.label.toLowerCase() === needle) return v
    }
  }
  return undefined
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
      marker: stateMarker(agent.agentState?.state, pal),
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

  let currentAgentState: HostAgentStateSnapshot | null = null
  let currentAgentStateRevision: number | null = null
  let optimisticActive = false
  let closing = false
  let finished = false
  let inbox: InboxItem[] = []
  let pendingImages: CliMessageImage[] = []
  let localInboxSeq = 0
  let lastExpandable: 'thought' | 'tool' | null = null
  let armedAt = 0

  let terminalTheme: TerminalThemeMode = detectTerminalTheme(io.env)
  let rendererRef: TurnRenderer | null = null
  const applyTerminalTheme = (nextTheme: TerminalThemeMode) => {
    if (nextTheme === terminalTheme) return
    terminalTheme = nextTheme
    rendererRef?.setTheme(nextTheme)
    dock?.rethemeTranscript(nextTheme)
  }

  const effectiveState = (): HostAgentState => {
    if (optimisticActive) return 'working'
    return currentAgentState?.state ?? 'idle'
  }
  const isActive = (): boolean => isAgentStateActive(effectiveState())
  const resetAgentState = (snapshot?: HostAgentStateSnapshot | null) => {
    currentAgentState = snapshot ?? null
    currentAgentStateRevision = snapshot ? snapshot.revision : null
    optimisticActive = false
  }
  const applyAgentState = (snapshot: HostAgentStateSnapshot, opts: { allowEqual?: boolean } = {}): boolean => {
    if (
      currentAgentStateRevision !== null &&
      (opts.allowEqual ? snapshot.revision < currentAgentStateRevision : snapshot.revision <= currentAgentStateRevision)
    ) {
      return false
    }
    currentAgentStateRevision = snapshot.revision
    currentAgentState = snapshot
    optimisticActive = false
    return true
  }

  let submitImpl: ((line: string) => void) | null = null
  const earlyLines: string[] = []
  // Interactive terminals get the fixed bottom composer; piped / scripted stdin keeps plain readline.
  const dock: TerminalDock | null = interactive
    ? new TerminalDock({
        stdin: io.stdin,
        stdout: io.stdout,
        pal,
        completer: slashCompleter,
        getColumns: columns,
        getRows: () => (io.stdout as { rows?: number }).rows || 24,
        onSubmit: (line) => {
          if (submitImpl) submitImpl(line)
          else earlyLines.push(line)
        },
        onEscape: () => onEscape(),
        onSigint: (currentLine) => onSigint(currentLine),
        onEof: () => {
          closing = true
          closeInput()
        },
        onExpand: () => dock?.writeLines(expandLines()),
        onPasteImage: () => pasteClipboardImage(),
        onDropLastAttachment: () => {
          if (pendingImages.length > 0) setPendingImages(pendingImages.slice(0, -1))
        },
        onThemeChange: applyTerminalTheme,
      })
    : null
  /** Everything the agent prints goes through here so it lands above the dock instead of under the cursor. */
  const sink: CliWritable = dock ? dock.output : io.stdout
  const say = (text = '') => writeLine(sink, text)
  const renderer = new TurnRenderer(
    sink,
    pal,
    dock
      ? { tty: true, collapseReasoning: true, renderMarkdown: true, width: columns(), theme: terminalTheme, onActivity: (label, detail) => dock.setActivity(label, detail) }
      : { tty: interactive, collapseReasoning: interactive, renderMarkdown: interactive, theme: terminalTheme },
  )
  rendererRef = renderer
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
  let cachedChatConfig: ChatConfigSummary | null = null

  const updateFooter = () => {
    if (!dock) return
    const active = resolveActiveModelSummary(currentDetail, cachedChatConfig)
    const where = /^(https?:\/\/)?(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(String(client.host)) ? 'local' : 'cloud'
    dock.setFooter(`● ${where} · ${active.label} · Esc interrupt · Ctrl+O expand · /help`)
  }

  const setInbox = (items: InboxItem[]) => {
    inbox = items
    dock?.setInbox(inbox)
  }
  const setPendingImages = (next: CliMessageImage[]) => {
    pendingImages = next
    dock?.setAttachments(next.map((img) => img.name))
  }
  const pasteClipboardImage = () => {
    const img = readClipboardImage()
    if (!img) {
      notify([pal.dim('(no image found in clipboard)')], 'err')
      return
    }
    setPendingImages([...pendingImages, img])
  }
  const syncInbox = async (id = agentId) => {
    const items = await client.listInbox(id).catch(() => [] as InboxItem[])
    if (id === agentId) setInbox(items)
  }

  const printBanner = (detail: AgentDetail, stateOverride?: HostAgentState) => {
    const config = (detail.config ?? {}) as { title?: unknown; model?: unknown; reasoningEffort?: unknown; effort?: unknown }
    const title = String(config.title ?? detail.title ?? '')
    if (!interactive) {
      say(`${pal.bold('BIU CLI')} ${pal.dim('·')} ${title || agentId} ${pal.dim(`(${agentId}) · ${client.host}`)}`)
      return
    }
    const effort = config.reasoningEffort ?? config.effort
    const active = resolveActiveModelSummary(detail, cachedChatConfig)
    say(
      renderSessionCard(
        {
          version: options.version ?? '0.0.0',
          title,
          agentId,
          host: client.host,
          workspaceId: client.workspaceId || undefined,
          model: active.model,
          effort: typeof effort === 'string' ? effort : undefined,
          engine: active.engine,
          projectPath: detail.project?.path,
          agentState: stateOverride ?? detail.agentState?.state,
          width: Math.min(80, Math.max(28, columns() - 2)),
        },
        pal,
      ),
    )
  }

  const printHeader = async (id = agentId, beforePrint?: () => void, prefetched?: AgentDetail) => {
    const [detail, chatCfg] = await Promise.all([
      prefetched ? Promise.resolve(prefetched) : client.getAgent(id, { turns }),
      cachedChatConfig ? Promise.resolve(cachedChatConfig) : client.getChatConfig().catch(() => null),
    ])
    if (chatCfg) cachedChatConfig = chatCfg
    beforePrint?.()
    agentId = id
    currentDetail = detail
    resetAgentState(detail.agentState)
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
    const state = detail.agentState?.state
    if (state === 'working') say(pal.yellow('(agent is running a turn…)'))
    else if (state === 'waiting') say(pal.yellow(`(agent is ${activityLabelForState(detail.agentState)?.toLowerCase() ?? 'waiting…'})`))
    else if (state === 'error') say(pal.red(`(agent error${detail.agentState?.errorReason ? `: ${detail.agentState.errorReason}` : ''})`))
    dock?.setActivity(activityLabelForState(detail.agentState))
    if (!interactive) say(pal.dim('Type a message and press Enter. /help for commands, /exit to quit.'))
    return detail
  }

  const initialDetail = await client.getAgent(agentId, { turns })
  const stream = new EventStream(client)
  await stream.connect({ autoReconnect: interactive })
  // Enter Alt-Screen BEFORE printing the session card & recent turns so they render inside the viewport instead of being hidden on the main screen.
  dock?.start()
  await printHeader(agentId, undefined, initialDetail)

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
      // Frames may have been missed while offline: re-sync agentState and inbox so waiters / the prompt cannot hang.
      void syncInbox()
      void client
        .getAgent(agentId, { turns: 0 })
        .then((fresh) => {
          if (fresh.agentState) applyAgentState(fresh.agentState, { allowEqual: true })
          else optimisticActive = false
          if (currentDetail) {
            currentDetail = {
              ...currentDetail,
              config: fresh.config ?? currentDetail.config,
              agentState: fresh.agentState ?? currentDetail.agentState,
            }
          }
          updateFooter()
          if (!isActive()) {
            liveTracker = new TurnTracker({ gate: false })
            dock?.setActivity(null)
            releaseWaiters()
          } else {
            dock?.setActivity(activityLabelForState(currentAgentState, effectiveState()))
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
    const snapshot = agentStateFromFrame(frame)
    if (snapshot && snapshot.agentId === agentId) {
      if (!applyAgentState(snapshot)) return
      if (isAgentStateActive(snapshot.state)) {
        dock?.setActivity(activityLabelForState(snapshot))
      } else {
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
      if (update.kind === 'turn_end') {
        liveTracker = new TurnTracker({ gate: false })
        if (optimisticActive) {
          optimisticActive = false
          if (!isActive()) dock?.setActivity(null)
        }
      }
    }
  })

  /** Post a message without blocking the prompt; the turn's completion is tracked so EOF can wait for it. */
  const send = async (
    text: string,
    sendOptions: { echo?: boolean; images?: CliMessageImage[] } = {},
  ): Promise<{ wasBusy: boolean }> => {
    const images = sendOptions.images ?? []
    const displayTag = images.length ? images.map((img, i) => `[Image #${i + 1}: ${img.name}]`).join(' ') : ''
    const displayText = [text, displayTag].filter(Boolean).join(' ')
    const tracker = new TurnTracker({ promptText: text || displayTag })
    const waiter = { tracker, text: (text || displayTag).trim(), resolve: () => {} }
    outstanding.push(new Promise<void>((resolve) => (waiter.resolve = resolve)))
    waiters.add(waiter)
    const wasBusy = isActive()
    const prevOptimistic = optimisticActive
    const entry = { text: text.trim(), rendered: !interactive || sendOptions.echo === false }
    if (!entry.rendered && !wasBusy) {
      renderer.renderUser(displayText || text, 'cli')
      entry.rendered = true
    }
    echoed.push(entry)
    optimisticActive = true
    if (dock && !wasBusy) dock.setActivity('Working…')
    try {
      const res = await client.sendMessage(agentId, {
        text,
        wait: false,
        ...(images.length ? { images } : {}),
      })
      if (res?.error) throw new Error(res.error)
      if (res?.agentState) applyAgentState(res.agentState)
      if (wasBusy) {
        if (!dock) writeLine(io.stdout, pal.dim('(queued — the agent will pick it up after the current turn)'))
        // The WS `inbox` frame is the source of truth; show the item right away until it arrives.
        if (Array.isArray(res?.inbox)) setInbox(res.inbox as InboxItem[])
        else setInbox([...inbox, { id: `local-${++localInboxSeq}`, kind: 'wake', text: displayText || text }])
      } else if (Array.isArray(res?.inbox) && res.inbox.length) {
        setInbox(res.inbox as InboxItem[])
      }
    } catch (error) {
      waiters.delete(waiter)
      waiter.resolve()
      const at = echoed.indexOf(entry)
      if (at >= 0) echoed.splice(at, 1)
      optimisticActive = prevOptimistic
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
    if (isActive()) {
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
    if (isActive()) {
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
      await printHeader(nextId, () => dock?.clearScreen())
      lastExpandable = null
    } catch (error) {
      agentId = previous
      liveTracker = prevTracker
      throw error
    }
  }

  const applyModelChoice = async (choice: ModelChoice, freshConfig?: Record<string, unknown>) => {
    const baseConfig = (freshConfig ?? currentDetail?.config ?? {}) as AgentConfigView
    const wasAcp = baseConfig.runtime === 'acp'
    let patch: Record<string, unknown>
    let summary: string
    if (choice.kind === 'native') {
      patch = {
        model: choice.model,
        ...(choice.provider ? { provider: choice.provider } : {}),
        ...(wasAcp ? { runtime: 'native' } : {}),
      }
      const suffix = choice.label && choice.label !== choice.model ? ` ${pal.dim(`(${choice.model})`)}` : ''
      summary = `${pal.dim('model    ')} ${pal.green(choice.label || choice.model)}${suffix}`
    } else if (choice.kind === 'acp-model') {
      const baseAcp = baseConfig.acp ?? { preset: choice.preset, command: choice.command, args: choice.args }
      const nextAcp: Record<string, unknown> = {
        ...baseAcp,
        preset: baseAcp.preset || choice.preset,
        command: baseAcp.command || choice.command,
        args: Array.isArray(baseAcp.args) ? baseAcp.args : choice.args,
      }
      if (choice.configOptionId) {
        nextAcp.configOptions = { ...(baseAcp.configOptions ?? {}), [choice.configOptionId]: choice.modelId }
        if (choice.configOptionId === 'model') delete nextAcp.model
      } else {
        nextAcp.model = choice.modelId
      }
      patch = { runtime: 'acp', acp: nextAcp }
      summary = `${pal.dim('model    ')} ${pal.green(choice.label)} ${pal.dim(`[${choice.preset}]`)}`
    } else {
      patch = {
        runtime: 'acp',
        acp: { preset: choice.preset, command: choice.command, args: choice.args },
      }
      summary = `${pal.dim('engine   ')} ${pal.green(choice.label)} ${pal.dim('(acp)')}`
    }
    const patched = await client.patchAgentConfig(agentId, patch)
    const nextConfig =
      patched?.config && typeof patched.config === 'object'
        ? (patched.config as Record<string, unknown>)
        : { ...(currentDetail?.config ?? {}), ...patch }
    if (currentDetail) currentDetail = { ...currentDetail, config: nextConfig }
    updateFooter()
    say(summary)
  }

  const handleModelCommand = async (query: string) => {
    const [fresh, chatCfg, presetsRes] = await Promise.all([
      client.getAgent(agentId, { turns: 0 }),
      client.getChatConfig().catch(() => null),
      client.listAcpPresets().catch(() => null),
    ])
    if (chatCfg) cachedChatConfig = chatCfg
    const freshConfig = (fresh.config ?? {}) as AgentConfigView
    const acpCatalog =
      freshConfig.runtime === 'acp' && freshConfig.acp?.command
        ? await client
            .probeAcpModels({
              preset: freshConfig.acp.preset,
              command: freshConfig.acp.command,
              args: freshConfig.acp.args,
              model: freshConfig.acp.model,
              cwd: fresh.project?.path,
            })
            .catch(() => null)
        : null

    const { items, currentIndex } = modelPickerItems({
      chatConfig: chatCfg,
      acpPresets: presetsRes?.supported ? presetsRes.presets : null,
      acpCatalog,
      agentConfig: fresh.config,
      pal,
    })

    const target = query.trim()
    if (!target) {
      if (interactive && items.length > 0) {
        dock?.suspend()
        let picked: ModelChoice | null = null
        try {
          picked = await interactiveSelect({
            title: 'Select model',
            items,
            stdin: io.stdin,
            stdout: io.stdout,
            pal,
            initialCursor: currentIndex,
            hint: '↑/↓ move · type to filter · Enter select · Esc cancel',
          })
        } finally {
          dock?.resume()
        }
        if (picked) await applyModelChoice(picked, fresh.config)
        return
      }
      const active = resolveActiveModelSummary(fresh, chatCfg)
      const shown = active.runtime === 'acp' ? active.label : active.model ? active.model : pal.dim('(default)')
      say(`${pal.dim('model    ')} ${shown}`)
      if (items.length > 0) {
        for (const item of items) {
          say(`  ${item.marker ?? ' '} ${item.label}${item.detail ? `  ${pal.dim(item.detail)}` : ''}`)
        }
      }
      return
    }

    const exact = findExactModelChoice(items, target)
    if (exact) {
      await applyModelChoice(exact, fresh.config)
      return
    }

    if (interactive && items.length > 0) {
      const matches = filterItems(items, target)
      if (matches.length === 1) {
        await applyModelChoice(matches[0]!.value, fresh.config)
        return
      }
      if (matches.length > 1) {
        dock?.suspend()
        let picked: ModelChoice | null = null
        try {
          picked = await interactiveSelect({
            title: 'Select model',
            items,
            stdin: io.stdin,
            stdout: io.stdout,
            pal,
            initialQuery: target,
            hint: '↑/↓ move · type to filter · Enter select · Esc cancel',
          })
        } finally {
          dock?.resume()
        }
        if (picked) await applyModelChoice(picked, fresh.config)
        return
      }
    }

    // Fallback: patch arbitrary/custom model ID directly (preserves scripted CLI usage).
    if (freshConfig.runtime === 'acp' && freshConfig.acp?.command) {
      await applyModelChoice(
        {
          kind: 'acp-model',
          preset: freshConfig.acp.preset || freshConfig.acp.command,
          command: freshConfig.acp.command,
          args: Array.isArray(freshConfig.acp.args) ? freshConfig.acp.args : [],
          modelId: target,
          label: target,
        },
        fresh.config,
      )
      return
    }
    await client.patchAgentConfig(agentId, { model: target })
    if (currentDetail) currentDetail = { ...currentDetail, config: { ...(currentDetail.config ?? {}), model: target } }
    updateFooter()
    say(`${pal.dim('model    ')} ${pal.green(target)}`)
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
      if (pendingImages.length > 0) {
        const imgs = pendingImages
        setPendingImages([])
        await send('', { images: imgs })
        return
      }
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
          if (interactive && currentDetail) printBanner(currentDetail, effectiveState())
          else say(`${pal.bold('BIU CLI')} ${pal.dim('·')} ${agentId} ${pal.dim(`· ${client.host}`)}`)
          return
        case '/status': {
          const agents = await client.listAgents()
          const current = agents.find((agent) => agent.id === agentId)
          const state = current?.agentState?.state ?? effectiveState()
          const engineKind = current?.agentState?.engine?.kind ?? (current?.runtime === 'acp' ? 'acp' : 'native')
          const engineLabel =
            engineKind === 'terminal-cli'
              ? `terminal-cli (${current?.agentState?.engine?.terminal?.cliId ?? 'cli'})`
              : engineKind === 'acp'
                ? 'acp'
                : 'BIU CLI (native)'
          say(`${pal.dim('agent    ')} ${agentId}${current?.title ? ` · ${current.title}` : ''}`)
          say(`${pal.dim('status   ')} ${state}`)
          say(`${pal.dim('engine   ')} ${engineLabel}`)
          if (current?.project?.path) say(`${pal.dim('project  ')} ${current.project.path}`)
          if (typeof current?.eventCount === 'number') say(`${pal.dim('events   ')} ${current.eventCount}`)
          say(`${pal.dim('host     ')} ${client.host}${client.workspaceId ? ` · workspace ${client.workspaceId}` : ''}`)
          return
        }
        case '/compact':
          say(pal.dim('asking the agent to compact its context…'))
          await send(compactPrompt(agentId, argText), { echo: false })
          return
        case '/clear-context':
          await client.dbAction(`/agents/${agentId}`, 'clear')
          say(pal.dim('context cleared (next turn starts fresh)'))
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
          const rows = agents.map((agent) => [
            agent.id === agentId ? `* ${agent.id}` : `  ${agent.id}`,
            String(agent.title ?? ''),
            agent.agentState?.state ?? 'idle',
          ])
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
        case '/model':
          await handleModelCommand(argText)
          return
        case '/thought':
          for (const out of showThought()) say(out)
          return
        case '/expand':
          for (const out of expandLines()) say(out)
          return
        case '/paste':
          pasteClipboardImage()
          return
        case '/image': {
          if (!argText.trim()) {
            say(pal.yellow('usage: /image <path>'))
            return
          }
          const img = readImageFile(argText)
          if (!img) {
            say(pal.red(`could not read image: ${argText.trim()}`))
            return
          }
          setPendingImages([...pendingImages, img])
          say(pal.dim(`attached image: ${img.name} (${pendingImages.length} pending)`))
          return
        }
        case '/clear-images':
          if (!pendingImages.length) say(pal.dim('(no attached images)'))
          else {
            const count = pendingImages.length
            setPendingImages([])
            say(pal.dim(`cleared ${count} attached image(s)`))
          }
          return
        default:
          break // unknown slash text goes to the agent as-is
      }
    }
    const extracted = extractInlineImagePaths(input)
    const images = [...pendingImages, ...extracted.images]
    if (pendingImages.length) setPendingImages([])
    await send(extracted.text, images.length ? { images } : undefined)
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
  submitImpl = submit
  for (const earlyLine of earlyLines.splice(0)) submit(earlyLine)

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
