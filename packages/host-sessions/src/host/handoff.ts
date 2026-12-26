import {
  acpEngineSessionKey,
  isSessionCompactPoint,
  parseAcpCommandLine,
  sessionCompactSummaryText,
  type SessionConfig,
  type SessionEvent,
  type SessionGoal,
} from '@biu/types/session'
import { normalizePromptLocale, type PromptLocale } from './agents/system-prompt.ts'
import { buildAcpConfigFromPreset, findAcpPreset, inferAcpPreset } from './acp/presets.ts'

const MAX_HANDOFF_TURNS = 20
const MAX_HANDOFF_CHARS = 14_000
const MAX_HANDOFF_MESSAGE_CHARS = 2_200
const MAX_HANDOFF_SYSTEM_PROMPT_CHARS = 2_000
const MAX_HANDOFF_SUMMARY_CHARS = 3_500
const MAX_HANDOFF_TOOL_BREADCRUMBS = 6

function truncateHandoffMessage(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const suffix = '…[truncated]'
  const keep = Math.max(0, maxChars - suffix.length)
  return `${text.slice(0, keep).trimEnd()}${suffix}`
}

function extractCompactToolTarget(rawArgs: string): string {
  const trimmed = rawArgs.trim()
  if (!trimmed || trimmed === '{}') return ''
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const key of ['path', 'file', 'filePath', 'target', 'command', 'cmd', 'query', 'url', 'id', 'name']) {
        const val = parsed[key]
        if (typeof val === 'string' && val.trim()) {
          const single = val.replace(/\s+/g, ' ').trim()
          return single.length > 64 ? `${single.slice(0, 61)}…` : single
        }
      }
    }
  } catch {
    /* ignore non-JSON args */
  }
  return ''
}

function summarizeToolBreadcrumbs(events: readonly SessionEvent[]): string {
  const callArgs = new Map<string, string>()
  const items: string[] = []
  const seenResultIds = new Set<string>()
  const editedPaths: string[] = []

  for (const ev of events) {
    if (ev.type === 'tool/call') {
      if (ev.arguments) callArgs.set(ev.id, ev.arguments)
    } else if (ev.type === 'tool/result' && !ev.partial) {
      if (seenResultIds.has(ev.id)) continue
      seenResultIds.add(ev.id)
      const target = extractCompactToolTarget(callArgs.get(ev.id) ?? '')
      const label = target ? `${ev.name}(${target})` : ev.name
      if (ev.ok) {
        items.push(`${label} ✓`)
      } else {
        const errSnippet = ev.detail.replace(/\s+/g, ' ').trim().slice(0, 80)
        items.push(errSnippet ? `${label} ✗: ${errSnippet}` : `${label} ✗`)
      }
    } else if (ev.type === 'content/edits' && Array.isArray(ev.files)) {
      for (const file of ev.files) {
        if (file.reverted) continue
        const p = String(file.path || file.title || '').trim()
        if (!p) continue
        const stat = file.added || file.removed ? ` (+${file.added}/-${file.removed})` : ''
        editedPaths.push(`${p}${stat}`)
      }
    }
  }

  const parts: string[] = []
  if (items.length) {
    const clipped =
      items.length > MAX_HANDOFF_TOOL_BREADCRUMBS
        ? [...items.slice(0, MAX_HANDOFF_TOOL_BREADCRUMBS), `…+${items.length - MAX_HANDOFF_TOOL_BREADCRUMBS}`]
        : items
    parts.push(`Tools: ${clipped.join('; ')}`)
  }
  if (editedPaths.length) {
    const uniqueEdits = [...new Set(editedPaths)].slice(0, 8)
    parts.push(`Edited: ${uniqueEdits.join(', ')}`)
  }
  return parts.length ? `[${parts.join(' | ')}]` : ''
}

export interface HandoffTemplateSkill {
  id: string
  name: string
  description?: string
}

const MAX_TEMPLATE_SKILL_DESC_CHARS = 240

function formatTemplateSkillsBlock(
  skills: readonly HandoffTemplateSkill[] | undefined,
  isEn: boolean,
): string {
  if (!skills?.length) return ''
  const seen = new Set<string>()
  const lines: string[] = []
  for (const item of skills) {
    const id = String(item?.id ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = String(item?.name ?? '').replace(/\s+/g, ' ').trim() || id
    const rawDesc = String(item?.description ?? '').replace(/\s+/g, ' ').trim()
    const desc = rawDesc ? truncateHandoffMessage(rawDesc, MAX_TEMPLATE_SKILL_DESC_CHARS) : ''
    if (isEn) {
      lines.push(desc ? `- ${id} (${name}): ${desc}` : `- ${id} (${name})`)
    } else {
      lines.push(desc ? `- ${id}（${name}）：${desc}` : `- ${id}（${name}）`)
    }
  }
  if (!lines.length) return ''
  const header = isEn
    ? 'This agent template binds the following skills (summaries only; read full instructions on demand via `biu content /skills/<id>` or `skill_read({ id: "<id>" })`):'
    : '当前代理模板绑定了以下技能（仅列摘要；需要时请通过 `biu content /skills/<id>` 或 `skill_read({ id: "<id>" })` 按需读取正文）：'
  return `<biu_template_skills>\n${header}\n${lines.join('\n')}\n</biu_template_skills>`
}

export function buildAcpHandoffPrefix(opts: {
  priorEvents: readonly SessionEvent[]
  biuMcpAttached: boolean
  biuCliAttached?: boolean
  locale?: PromptLocale | null
  mode?: 'full' | 'delta'
  sinceSeq?: number
  systemPrompt?: string
  goal?: SessionGoal | null
  templateSkills?: readonly HandoffTemplateSkill[]
}): string {
  const isEn = normalizePromptLocale(opts.locale) === 'en-US'
  const mode = opts.mode ?? 'full'
  const parts: string[] = []
  const cliAttached = Boolean(opts.biuCliAttached)

  if (mode === 'full' && (opts.biuMcpAttached || cliAttached)) {
    const refLinkHint = isEn
      ? '\nWhen mentioning BIU agents/pages/skills/tasks/notices, prefer standard internal Markdown links (e.g. `[Title](/pages/<id>)`, `/agents/<id>`); the UI renders them as clickable chips.'
      : '\n提到 BIU 的代理/页面/技能/任务/通知时，优先输出标准站内 Markdown 链接（如 `[标题](/pages/<id>)`、`/agents/<id>`），前端会自动渲染为可点击 chip。'
    const pagesDefaultHint = isEn
      ? '\nWhen asked for retainable outputs such as plans, research reports, proposals, docs, or notes, default to creating a BIU page via `biu create /pages` and linking `[Title](/pages/<id>)` in your reply rather than leaving them only in chat (and avoid writing repo `.md` files unless explicitly requested).'
      : '\n用户要求产出规划书/调研报告/方案/文档/笔记等可留存内容时，默认通过 `biu create /pages` 创建为 BIU 页面并在回复中贴出 `[标题](/pages/<id>)`，不要只留在聊天回复里（也不要随意写进仓库 `.md` 文件，除非用户明确指定）。'
    const orchestratePointer = isEn
      ? '\nFor multi-agent delegation, racing, or DAG pipelines, read the built-in guide on demand first: `biu content /skills/biu-orchestrate` (or `skill_read({ id: "biu-orchestrate" })`).'
      : '\n多代理协同/派活/赛马/流水线编排请先按需读取内置技能：`biu content /skills/biu-orchestrate`（或 `skill_read({ id: "biu-orchestrate" })`）。'
    const hints = refLinkHint + pagesDefaultHint + orchestratePointer
    if (cliAttached && opts.biuMcpAttached) {
      parts.push(
        (isEn
          ? '[BIU Workbench] You are running inside BIU Workbench with both pre-authenticated `biu` CLI (`BIU_HOST_URL` / `BIU_TOKEN` / `BIU_WORKSPACE_ID`) and the `biu` MCP server available.\nPrefer the `biu` CLI (`biu ls`, `biu stat`, `biu read`, `biu content`, `biu create`, `biu update`, `biu action`, `biu notify`, with `--json`) for batch, piped, or scripted operations to reduce MCP schema overhead. Fall back to `biu` MCP tools (`db_list`, `db_stat`, `db_read`, `db_create`, `db_update`, `db_content`, `notify`) when CLI is unavailable or less suitable.'
          : '[BIU Workbench] 你当前运行在 BIU 工作台内，环境中已预注入鉴权好的 `biu` CLI（`BIU_HOST_URL` / `BIU_TOKEN` / `BIU_WORKSPACE_ID`），同时挂载了内置 `biu` MCP 服务。\n若当前环境可执行 bash 且 `biu` CLI 可用，优先使用 `biu` CLI（`biu ls`、`biu stat`、`biu read`、`biu content`、`biu create`、`biu update`、`biu action`、`biu notify`，支持 `--json`）进行批量/管道/脚本化操作，以减少 MCP schema 往返开销；不适合 CLI 时再使用 `biu` MCP 工具（`db_list`、`db_stat`、`db_read`、`db_create`、`db_update`、`db_content`、`notify`）。') +
          hints,
      )
    } else if (cliAttached) {
      parts.push(
        (isEn
          ? '[BIU Workbench] You are running inside BIU Workbench with pre-authenticated `biu` CLI (`BIU_HOST_URL` / `BIU_TOKEN` / `BIU_WORKSPACE_ID`).\nUse `biu` CLI (`biu ls`, `biu stat`, `biu read`, `biu content`, `biu create`, `biu update`, `biu action`, `biu notify`, with `--json`) to read or write BIU pages, tasks, tables, agents, and notifications.'
          : '[BIU Workbench] 你当前运行在 BIU 工作台内，环境中已预注入鉴权好的 `biu` CLI（`BIU_HOST_URL` / `BIU_TOKEN` / `BIU_WORKSPACE_ID`）。\n请直接使用 `biu` CLI（`biu ls`、`biu stat`、`biu read`、`biu content`、`biu create`、`biu update`、`biu action`、`biu notify`，支持 `--json`）读写 BIU 页面、任务、数据表、代理与通知。') +
          hints,
      )
    } else {
      parts.push(
        (isEn
          ? '[BIU Workbench] You are running inside BIU Workbench with the `biu` MCP server attached.\nUse the `biu` MCP tools (`db_list`, `db_stat`, `db_read`, `db_create`, `db_update`, `db_content`) to read or write BIU pages, tasks, tables, and records.'
          : '[BIU Workbench] 你当前运行在 BIU 工作台内，已挂载内置 `biu` MCP 服务。\n可直接使用 `biu` MCP 工具（`db_list`、`db_stat`、`db_read`、`db_create`、`db_update`、`db_content`）读写 BIU 页面、任务、数据表与记录。') +
          hints,
      )
    }
  }

  if (mode === 'full' && opts.systemPrompt?.trim()) {
    const instructions = truncateHandoffMessage(opts.systemPrompt.trim(), MAX_HANDOFF_SYSTEM_PROMPT_CHARS)
    parts.push(`<biu_agent_instructions>\n${instructions}\n</biu_agent_instructions>`)
  }

  if (mode === 'full' && opts.templateSkills?.length) {
    const block = formatTemplateSkillsBlock(opts.templateSkills, isEn)
    if (block) parts.push(block)
  }

  if (mode === 'full' && opts.goal?.objective?.trim() && opts.goal.status === 'pursuing') {
    const goalLines = [opts.goal.objective.trim()]
    if (opts.goal.summary?.trim()) {
      goalLines.push(isEn ? `Progress: ${opts.goal.summary.trim()}` : `当前进展：${opts.goal.summary.trim()}`)
    }
    parts.push(`<biu_active_goal>\n${goalLines.join('\n')}\n</biu_active_goal>`)
  }

  const scopedEvents =
    mode === 'delta' && typeof opts.sinceSeq === 'number'
      ? opts.priorEvents.filter((ev) => ev.seq > opts.sinceSeq!)
      : opts.priorEvents

  let latestCompactIndex = -1
  let latestCompactRaw = ''
  for (let i = scopedEvents.length - 1; i >= 0; i -= 1) {
    const ev = scopedEvents[i]!
    if (isSessionCompactPoint(ev)) {
      latestCompactIndex = i
      latestCompactRaw = sessionCompactSummaryText(ev)
      break
    }
  }
  const compactSummary =
    latestCompactIndex >= 0 && latestCompactRaw.trim()
      ? truncateHandoffMessage(latestCompactRaw.trim(), MAX_HANDOFF_SUMMARY_CHARS)
      : ''
  const preCompactCallIds = new Set<string>()
  if (latestCompactIndex >= 0) {
    for (let i = 0; i <= latestCompactIndex; i += 1) {
      const ev = scopedEvents[i]!
      if (ev.type === 'tool/call' && ev.id) preCompactCallIds.add(ev.id)
    }
  }
  const eventsForTurns = latestCompactIndex >= 0 ? scopedEvents.slice(latestCompactIndex + 1) : scopedEvents

  const rawTurns: Array<{ role: 'User' | 'Assistant'; text: string; breadcrumbs?: string }> = []
  let pendingToolEvents: SessionEvent[] = []
  for (const ev of eventsForTurns) {
    if (ev.type === 'tool/result' && preCompactCallIds.has(ev.id)) {
      continue
    }
    if (ev.type === 'user/message') {
      if (pendingToolEvents.length) {
        const crumbs = summarizeToolBreadcrumbs(pendingToolEvents)
        if (crumbs) rawTurns.push({ role: 'Assistant', text: crumbs })
        pendingToolEvents = []
      }
      const textParts: string[] = []
      if (ev.text.trim()) textParts.push(ev.text.trim())
      if (ev.images?.length) {
        const imgNames = ev.images.map((img) => img.name || 'image').filter(Boolean)
        if (imgNames.length) textParts.push(`[Images: ${imgNames.join(', ')}]`)
      }
      const combined = textParts.join(' ')
      if (combined) rawTurns.push({ role: 'User', text: combined })
    } else if (ev.type === 'tool/call' || ev.type === 'tool/result' || ev.type === 'content/edits') {
      pendingToolEvents.push(ev)
    } else if (ev.type === 'assistant/message') {
      const crumbs = pendingToolEvents.length ? summarizeToolBreadcrumbs(pendingToolEvents) : ''
      pendingToolEvents = []
      const text = ev.text.trim()
      if (text || crumbs) {
        rawTurns.push({ role: 'Assistant', text, ...(crumbs ? { breadcrumbs: crumbs } : {}) })
      }
    }
  }
  if (pendingToolEvents.length) {
    const crumbs = summarizeToolBreadcrumbs(pendingToolEvents)
    if (crumbs) rawTurns.push({ role: 'Assistant', text: crumbs })
  }

  const handoffSections: string[] = []
  if (compactSummary) {
    handoffSections.push(`<earlier_summary>\n${compactSummary}\n</earlier_summary>`)
  }

  if (rawTurns.length > 0) {
    const recent = rawTurns.slice(-MAX_HANDOFF_TURNS)
    const selected: string[] = []
    let usedChars = compactSummary.length
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      const item = recent[i]!
      const prefix = `${item.role}: `
      const crumbPrefix = item.breadcrumbs ? `${item.breadcrumbs}\n` : ''
      const fullBody = item.text ? `${crumbPrefix}${item.text}` : item.breadcrumbs ?? ''
      const body = truncateHandoffMessage(fullBody, MAX_HANDOFF_MESSAGE_CHARS)
      let line = `${prefix}${body}`
      const sepLen = selected.length > 0 ? 1 : 0
      if (usedChars + sepLen + line.length > MAX_HANDOFF_CHARS) {
        const remaining = MAX_HANDOFF_CHARS - usedChars - sepLen - prefix.length
        if (remaining >= 120) {
          line = `${prefix}${truncateHandoffMessage(fullBody, remaining)}`
          selected.push(line)
          usedChars += sepLen + line.length
        }
        break
      }
      selected.push(line)
      usedChars += sepLen + line.length
    }
    selected.reverse()
    if (selected.length > 0) {
      handoffSections.push(selected.join('\n'))
    }
  }

  if (handoffSections.length > 0) {
    const header =
      mode === 'delta'
        ? isEn
          ? 'New conversation turns that occurred in this session since your last reply. Continue naturally and seamlessly as the same assistant without mentioning engine switching, handoff, or context sync:'
          : '以下是你上次回复之后，本会话中新增的对话进展。请作为同一位助手自然无缝衔接继续回答用户的新消息，不要向用户提及“切换引擎/交接/上下文同步”等内部机制（除非用户主动问起）：'
        : isEn
          ? 'Prior conversation context from this session. Continue naturally and seamlessly as the same assistant; do not mention engine switching, handoff, or context sync to the user unless asked:'
          : '以下是本会话此前的对话上下文。请作为同一位助手自然无缝衔接继续对话，不要向用户提及“切换引擎/交接/上下文同步”等内部机制（除非用户主动问起）：'
    parts.push(`<biu_conversation_handoff>\n${header}\n${handoffSections.join('\n')}\n</biu_conversation_handoff>`)
  }

  return parts.join('\n\n')
}

export interface TerminalAgentHandoffResult {
  remoteSessionId?: string
  handoffText?: string
}

function normalizeCliPresetId(cliId: string | undefined): string | undefined {
  const raw = String(cliId ?? '').trim().toLowerCase()
  if (!raw || raw === 'biu') return undefined
  if (raw === 'claude') return 'claude-code'
  if (raw === 'antigravity') return 'agy'
  if (raw === 'cursor-agent' || raw === 'agent') return 'cursor'
  return findAcpPreset(raw)?.id ?? raw
}

function normalizeSyncedEventSeq(seq: unknown): number | undefined {
  return typeof seq === 'number' && Number.isInteger(seq) && seq >= 0 ? seq : undefined
}

function inferAcpPresetForCommand(command: string, args: readonly string[] = []): string | undefined {
  const inferred = inferAcpPreset(command, args)
  if (inferred) return inferred
  const base = (command.trim().split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.(exe|cmd|bat)$/i, '')
  if (base === 'claude' || base === 'claude-code') return 'claude-code'
  if (base === 'codex') return 'codex'
  if (base === 'agy' || base === 'antigravity') return 'agy'
  if (base === 'gemini') return 'gemini'
  if (base === 'cursor-agent' || base === 'agent') return 'cursor'
  if (base === 'opencode') return 'opencode'
  return undefined
}

function matchesEngineKeyPreset(key: string, targetPreset: string): boolean {
  const parsed = parseAcpCommandLine(key)
  if (parsed && inferAcpPresetForCommand(parsed.command, parsed.args) === targetPreset) {
    return true
  }
  const tokens = key.trim().split(/\s+/).filter(Boolean)
  if (tokens.length > 0 && inferAcpPresetForCommand(tokens[0]!, tokens.slice(1)) === targetPreset) {
    return true
  }
  return false
}

export function findAcpRemoteSessionForCli(
  config: SessionConfig | undefined,
  cliId: string | undefined,
): { sessionId: string; syncedEventSeq?: number } | undefined {
  const targetPreset = normalizeCliPresetId(cliId)
  if (!config || !targetPreset) return undefined

  const activeAcp = config.acp
  const activeSessionId = activeAcp?.remoteSessionId?.trim()
  if (
    activeAcp &&
    activeSessionId &&
    (normalizeCliPresetId(activeAcp.preset) === targetPreset ||
      inferAcpPresetForCommand(activeAcp.command, activeAcp.args) === targetPreset)
  ) {
    const syncedEventSeq = normalizeSyncedEventSeq(activeAcp.syncedEventSeq)
    return {
      sessionId: activeSessionId,
      ...(syncedEventSeq !== undefined ? { syncedEventSeq } : {}),
    }
  }

  const savedMap = config.acpRemoteSessions
  if (!savedMap) return undefined

  const presetConfig = buildAcpConfigFromPreset(targetPreset)
  if (presetConfig) {
    const exactKey = acpEngineSessionKey(presetConfig)
    const exactState = exactKey ? savedMap[exactKey] : undefined
    const exactSessionId = exactState?.sessionId?.trim()
    if (exactSessionId) {
      const syncedEventSeq = normalizeSyncedEventSeq(exactState?.syncedEventSeq)
      return {
        sessionId: exactSessionId,
        ...(syncedEventSeq !== undefined ? { syncedEventSeq } : {}),
      }
    }
  }

  for (const [key, state] of Object.entries(savedMap)) {
    const sid = state?.sessionId?.trim()
    if (!sid) continue
    if (matchesEngineKeyPreset(key, targetPreset)) {
      const syncedEventSeq = normalizeSyncedEventSeq(state?.syncedEventSeq)
      return {
        sessionId: sid,
        ...(syncedEventSeq !== undefined ? { syncedEventSeq } : {}),
      }
    }
  }

  return undefined
}

/**
 * 构造「外部 CLI（BIU 内置终端）已产生/续跑 remoteSessionId」的 config patch。
 * 只写 acpRemoteSessions[引擎键]（与 findAcpRemoteSessionForCli / buildTerminalAgentHandoff 读取的键一致）；
 * 若当前激活的 acp 即为同一引擎则同步 acp.remoteSessionId；绝不修改 runtime，也不覆盖其他引擎的记录。
 */
export function buildCliRemoteSessionPatch(
  currentConfig: SessionConfig | undefined,
  cliId: string | undefined,
  remoteSessionId: string,
  syncedEventSeq?: number,
): Partial<SessionConfig> | null {
  const targetPreset = normalizeCliPresetId(cliId)
  const cleanSid = String(remoteSessionId ?? '').trim()
  if (!targetPreset || !cleanSid) return null
  const presetConfig = buildAcpConfigFromPreset(targetPreset)
  if (!presetConfig) return null
  const key = acpEngineSessionKey(presetConfig)
  if (!key) return null
  const seq = normalizeSyncedEventSeq(syncedEventSeq)

  const activeAcp = currentConfig?.acp
  const matchingActiveAcp =
    activeAcp &&
    (normalizeCliPresetId(activeAcp.preset) === targetPreset ||
      inferAcpPresetForCommand(activeAcp.command, activeAcp.args) === targetPreset)

  return {
    acpRemoteSessions: {
      ...(currentConfig?.acpRemoteSessions ?? {}),
      [key]: { sessionId: cleanSid, ...(seq !== undefined ? { syncedEventSeq: seq } : {}) },
    },
    ...(matchingActiveAcp
      ? { acp: { ...activeAcp, remoteSessionId: cleanSid, ...(seq !== undefined ? { syncedEventSeq: seq } : {}) } }
      : {}),
  }
}

export function buildTerminalAgentHandoff(
  record: { config?: SessionConfig; events?: readonly SessionEvent[] } | undefined | null,
  cliId: string | undefined,
  opts?: { biuMcpAttached?: boolean; locale?: PromptLocale },
): TerminalAgentHandoffResult {
  if (!record) return {}
  if (!normalizeCliPresetId(cliId)) return {}

  const remote = findAcpRemoteSessionForCli(record.config, cliId)
  const events = record.events ?? []
  const systemPrompt = record.config?.systemPrompt
  const goal = record.config?.goal
  const locale = opts?.locale ?? record.config?.locale
  const biuMcpAttached = Boolean(opts?.biuMcpAttached)

  if (remote?.sessionId) {
    if (
      typeof remote.syncedEventSeq === 'number' &&
      Number.isInteger(remote.syncedEventSeq) &&
      remote.syncedEventSeq >= 0 &&
      events.some((ev) => ev.seq > remote.syncedEventSeq!)
    ) {
      const handoffText =
        buildAcpHandoffPrefix({
          priorEvents: events,
          biuMcpAttached,
          locale,
          mode: 'delta',
          sinceSeq: remote.syncedEventSeq,
          systemPrompt,
          goal,
        }).trim() || undefined
      return {
        remoteSessionId: remote.sessionId,
        ...(handoffText ? { handoffText } : {}),
      }
    }
    return { remoteSessionId: remote.sessionId }
  }

  const hasActiveGoal = Boolean(goal?.objective?.trim() && goal.status === 'pursuing')
  if (events.length === 0 && !systemPrompt?.trim() && !hasActiveGoal && !goal?.summary?.trim()) {
    return {}
  }

  const handoffText =
    buildAcpHandoffPrefix({
      priorEvents: events,
      biuMcpAttached,
      locale,
      mode: 'full',
      systemPrompt,
      goal,
    }).trim() || undefined

  return handoffText ? { handoffText } : {}
}
