import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import type { Context } from 'cordis'
import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { getAccountPort, getMcpPort, type LocalMcpEndpointInfo } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import {
  acpEngineSessionKey,
  formatLiveUiContext,
  isSameAcpEngine,
  isSessionCompactPoint,
  parseAcpCommandLine,
  sessionCompactSummaryText,
  type ContentEditFile,
  type SessionAcpConfig,
  type SessionConfig,
  type SessionEvent,
  type SessionEventBody,
  type SessionGoal,
} from '@biu/types/session'
import type { AgentRunner, AgentTurn, ClaimedInput, PreStepReq } from '@biu/types/agent-loop'
import { currentPromptLocale, normalizePromptLocale, type PromptLocale } from '../agents/system-prompt.ts'
import { runWithAgent } from '../session-scope.ts'
import { buildAcpConfigFromPreset, findAcpPreset, inferAcpPreset } from './presets.ts'
import {
  AcpStdioClient,
  pickAcpPermissionOption,
  type AcpConfigOption,
  type AcpConfigOptionChoice,
  type AcpMcpServerSpec,
  type AcpPermissionRequestParams,
  type AcpPromptContentBlock,
  type AcpSessionNewResult,
  type AcpSessionUpdateParams,
} from './protocol.ts'

const MAX_TOOL_DETAIL_CHARS = 16_000
const CHUNK_FLUSH_INTERVAL_MS = 60
const DEFAULT_NEGATIVE_CACHE_TTL_MS = 60_000
const DEFAULT_DISK_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const DISK_CACHE_VERSION = 1
const MAX_HANDOFF_TURNS = 20
const MAX_HANDOFF_CHARS = 14_000
const MAX_HANDOFF_MESSAGE_CHARS = 2_200
const MAX_HANDOFF_SYSTEM_PROMPT_CHARS = 2_000
const MAX_HANDOFF_SUMMARY_CHARS = 3_500
const MAX_HANDOFF_TOOL_BREADCRUMBS = 6

export interface AcpSessionPoolOptions {
  /** 探测失败或返回空目录后的负缓存 TTL（毫秒），默认 60s */
  negativeCacheTtlMs?: number
  /** 可选的模型目录磁盘缓存路径（仅在显式传入时读写磁盘，避免单测污染本地文件） */
  cacheFilePath?: string
  /** 磁盘缓存条目的过期 TTL（毫秒），默认 24h */
  diskCacheTtlMs?: number
}

export interface AcpModelOption {
  modelId: string
  name?: string
  description?: string
}

export interface AcpModelCatalog {
  currentModelId?: string
  availableModels: AcpModelOption[]
  configOptions?: AcpConfigOption[]
}

export interface AcpAcquireOptions {
  mcpServers?: AcpMcpServerSpec[]
  workspaceId?: string
}

interface AcpMcpKeyMeta {
  hasBiuMcp: boolean
  workspaceId: string
}

interface PooledAcpEntry {
  key: string
  acp: SessionAcpConfig
  client: AcpStdioClient
  remoteSessionId: string
  cwd: string
  supportsImage: boolean
  biuMcpAttached: boolean
  freshSession: boolean
  handoffInjected: boolean
  /** 该 remoteSessionId 已同步到的最新 BIU event seq；-1 表示新建未同步 */
  syncedEventSeq: number
  mcpMeta: AcpMcpKeyMeta
  models?: AcpModelCatalog
  lastActiveAt: number
}

interface TrackedToolCall {
  id: string
  name: string
  argsText: string
  finished: boolean
}

function configKey(acp: SessionAcpConfig, cwd: string, mcpMeta?: Partial<AcpMcpKeyMeta>): string {
  return JSON.stringify({
    command: acp.command,
    args: acp.args ?? [],
    env: acp.env ?? {},
    model: acp.model ?? '',
    configOptions: acp.configOptions ?? {},
    cwd,
    hasBiuMcp: Boolean(mcpMeta?.hasBiuMcp),
    workspaceId: mcpMeta?.workspaceId?.trim() ?? '',
  })
}

function catalogKey(acp: SessionAcpConfig): string {
  const raw = JSON.stringify({
    command: acp.command.trim(),
    args: acp.args ?? [],
    env: acp.env ?? {},
  })
  // 对 key 做 SHA-256 哈希，既保持内存与磁盘一致，也避免自定义 env 值落盘泄露
  return createHash('sha256').update(raw).digest('hex')
}

function extractAcpConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return []
  const out: AcpConfigOption[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const id = String(obj.id ?? '').trim()
    if (!id) continue
    const options: AcpConfigOptionChoice[] = Array.isArray(obj.options)
      ? obj.options
          .filter((choice): choice is Record<string, unknown> => Boolean(choice && typeof choice === 'object'))
          .map((choice) => ({
            value: String(choice.value ?? '').trim(),
            ...(typeof choice.name === 'string' && choice.name.trim() ? { name: choice.name.trim() } : {}),
            ...(typeof choice.description === 'string' && choice.description.trim()
              ? { description: choice.description.trim() }
              : {}),
          }))
          .filter((choice) => choice.value.length > 0)
      : []
    if (!options.length) continue
    out.push({
      id,
      ...(typeof obj.name === 'string' && obj.name.trim() ? { name: obj.name.trim() } : {}),
      ...(typeof obj.category === 'string' && obj.category.trim() ? { category: obj.category.trim() } : {}),
      ...(typeof obj.type === 'string' && obj.type.trim() ? { type: obj.type.trim() } : {}),
      ...(typeof obj.currentValue === 'string' && obj.currentValue.trim()
        ? { currentValue: obj.currentValue.trim() }
        : {}),
      options,
    })
  }
  return out
}

function applyConfigOptionOverrides(
  base: AcpConfigOption[] | undefined,
  overrides: Record<string, string> | undefined,
): AcpConfigOption[] | undefined {
  if (!base?.length) return undefined
  if (!overrides) return base
  return base.map((opt) => {
    const val = overrides[opt.id]?.trim()
    return val ? { ...opt, currentValue: val } : opt
  })
}

export function extractAcpModelCatalog(raw: unknown): AcpModelCatalog | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as {
    models?: { currentModelId?: unknown; availableModels?: unknown }
    configOptions?: unknown
  }
  const m = obj.models
  const availableModels = m && typeof m === 'object' && Array.isArray(m.availableModels)
    ? m.availableModels
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => ({
          modelId: String(item.modelId ?? '').trim(),
          ...(typeof item.name === 'string' && item.name.trim() ? { name: item.name.trim() } : {}),
          ...(typeof item.description === 'string' && item.description.trim()
            ? { description: item.description.trim() }
            : {}),
        }))
        .filter((item) => item.modelId.length > 0)
    : []
  const currentModelId =
    m && typeof m === 'object' && typeof m.currentModelId === 'string' && m.currentModelId.trim()
      ? m.currentModelId.trim()
      : undefined
  const configOptions = extractAcpConfigOptions(obj.configOptions)
  if (!availableModels.length && !currentModelId && !configOptions.length) return undefined
  return {
    ...(currentModelId ? { currentModelId } : {}),
    availableModels,
    ...(configOptions.length ? { configOptions } : {}),
  }
}

function clipDetail(text: string): string {
  if (text.length <= MAX_TOOL_DETAIL_CHARS) return text
  const half = MAX_TOOL_DETAIL_CHARS >> 1
  return `${text.slice(0, half)}…[${text.length - MAX_TOOL_DETAIL_CHARS} chars clipped]…${text.slice(-half)}`
}

function extractChunkText(rawContent: unknown): string {
  if (!rawContent) return ''
  if (typeof rawContent === 'string') return rawContent
  if (Array.isArray(rawContent)) {
    return rawContent.map((item) => extractChunkText(item)).filter(Boolean).join('')
  }
  if (typeof rawContent === 'object') {
    const obj = rawContent as Record<string, unknown>
    if (obj.type === 'text' && typeof obj.text === 'string') return obj.text
    if (typeof obj.text === 'string') return obj.text
    if (obj.content) return extractChunkText(obj.content)
  }
  return ''
}

function formatToolUpdateOutput(update: Record<string, unknown>): { detail: string; edits: ContentEditFile[] } {
  const parts: string[] = []
  const edits: ContentEditFile[] = []

  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      if (!item || typeof item !== 'object') continue
      const entry = item as Record<string, unknown>
      if (entry.type === 'content' && entry.content) {
        const text = extractChunkText(entry.content)
        if (text) parts.push(text)
      } else if (entry.type === 'text' && typeof entry.text === 'string') {
        parts.push(entry.text)
      } else if (entry.type === 'diff' && typeof entry.path === 'string') {
        const oldText = typeof entry.oldText === 'string' ? entry.oldText : ''
        const newText = typeof entry.newText === 'string' ? entry.newText : ''
        const oldLines = oldText ? oldText.split('\n').length : 0
        const newLines = newText ? newText.split('\n').length : 0
        edits.push({
          path: entry.path,
          title: basename(entry.path) || entry.path,
          added: Math.max(0, newLines - oldLines) || (newText ? newLines : 0),
          removed: Math.max(0, oldLines - newLines),
          jump_line: 1,
          kind: oldText ? 'update' : 'create',
        })
        parts.push(`[diff] ${entry.path}`)
      }
    }
  }

  if (!parts.length && update.rawOutput !== undefined && update.rawOutput !== null) {
    if (typeof update.rawOutput === 'string') {
      parts.push(update.rawOutput)
    } else {
      try {
        parts.push(JSON.stringify(update.rawOutput))
      } catch {
        parts.push(String(update.rawOutput))
      }
    }
  }

  const detail = parts.join('\n').trim() || (update.status === 'failed' ? 'tool failed' : 'ok')
  return { detail: clipDetail(detail), edits }
}

function serializeToolInput(rawInput: unknown): string {
  if (rawInput === undefined || rawInput === null) return '{}'
  if (typeof rawInput === 'string') return rawInput
  try {
    return JSON.stringify(rawInput)
  } catch {
    return String(rawInput)
  }
}

function parseDataUrl(url: string): { mimeType: string; data: string } | null {
  const m = /^data:([^;,]+);base64,(.+)$/i.exec(url.trim())
  if (!m) return null
  return { mimeType: m[1]!, data: m[2]! }
}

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

export function buildAcpHandoffPrefix(opts: {
  priorEvents: readonly SessionEvent[]
  biuMcpAttached: boolean
  locale?: PromptLocale | null
  mode?: 'full' | 'delta'
  sinceSeq?: number
  systemPrompt?: string
  goal?: SessionGoal | null
}): string {
  const isEn = normalizePromptLocale(opts.locale) === 'en-US'
  const mode = opts.mode ?? 'full'
  const parts: string[] = []

  if (mode === 'full' && opts.biuMcpAttached) {
    parts.push(
      isEn
        ? '[BIU Workbench] You are running inside BIU Workbench with the `biu` MCP server attached.\nUse the `biu` MCP tools (`db_list`, `db_stat`, `db_read`, `db_create`, `db_update`, `db_content`) to read or write BIU pages, tasks, tables, and records.'
        : '[BIU Workbench] 你当前运行在 BIU 工作台内，已挂载内置 `biu` MCP 服务。\n可直接使用 `biu` MCP 工具（`db_list`、`db_stat`、`db_read`、`db_create`、`db_update`、`db_content`）读写 BIU 页面、任务、数据表与记录。',
    )
  }

  if (mode === 'full' && opts.systemPrompt?.trim()) {
    const instructions = truncateHandoffMessage(opts.systemPrompt.trim(), MAX_HANDOFF_SYSTEM_PROMPT_CHARS)
    parts.push(`<biu_agent_instructions>\n${instructions}\n</biu_agent_instructions>`)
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
    if (ev.type === 'system/compact') {
      latestCompactIndex = i
      latestCompactRaw = ev.text
      break
    }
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
  const eventsForTurns = latestCompactIndex >= 0 ? scopedEvents.slice(latestCompactIndex + 1) : scopedEvents

  const rawTurns: Array<{ role: 'User' | 'Assistant'; text: string; breadcrumbs?: string }> = []
  let pendingToolEvents: SessionEvent[] = []
  for (const ev of eventsForTurns) {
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
    handoffSections.push(
      isEn
        ? `<earlier_summary>\n${compactSummary}\n</earlier_summary>`
        : `<earlier_summary>\n${compactSummary}\n</earlier_summary>`,
    )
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

function buildBiuMcpServers(
  endpoint: LocalMcpEndpointInfo | null | undefined,
  fallbackWorkspaceId?: string,
): AcpMcpServerSpec[] {
  const url = endpoint?.url?.trim()
  const token = endpoint?.token?.trim()
  if (!url || !token) return []
  const workspaceId = endpoint?.workspaceId?.trim() || fallbackWorkspaceId?.trim() || ''
  return [
    {
      type: 'http',
      name: 'biu',
      url,
      headers: [
        { name: 'Authorization', value: `Bearer ${token}` },
        ...(workspaceId ? [{ name: 'X-Biu-Workspace-Id', value: workspaceId }] : []),
      ],
    },
  ]
}

function buildPromptBlocks(
  messages: readonly ClaimedInput[],
  liveContextText: string,
  supportsImage: boolean,
  handoffPrefix = '',
): AcpPromptContentBlock[] {
  const blocks: AcpPromptContentBlock[] = []
  const textParts: string[] = []
  if (handoffPrefix.trim()) {
    textParts.push(handoffPrefix.trim())
  }
  for (const item of messages) {
    const trimmed = item.text.trim()
    if (trimmed) textParts.push(trimmed)
    if (item.images?.length) {
      for (const img of item.images) {
        if (supportsImage) {
          const parsed = parseDataUrl(img.url)
          if (parsed) {
            blocks.push({ type: 'image', data: parsed.data, mimeType: img.mime || parsed.mimeType })
            continue
          }
        }
        if (img.path) {
          textParts.push(`[附件图片: ${img.name} (${img.path})]`)
        }
      }
    }
  }
  if (liveContextText.trim()) {
    textParts.push(liveContextText.trim())
  }
  const combinedText = textParts.join('\n\n').trim()
  if (combinedText) {
    blocks.unshift({ type: 'text', text: combinedText })
  } else if (!blocks.length) {
    blocks.push({ type: 'text', text: '（空消息）' })
  }
  return blocks
}

/**
 * 持久化 ACP 子进程池：按 BIU agentId 复用同一个活着的 ACP CLI 进程与远端会话，
 * 避免每发一句话都冷启动一次 gemini --acp / agy acp / claude-code-acp。
 */
function normalizeAcpTurnEndReason(stopReason?: string): string {
  const raw = String(stopReason ?? '').trim().toLowerCase()
  if (!raw || raw === 'end_turn' || raw === 'done' || raw === 'complete' || raw === 'stop') {
    return 'complete'
  }
  if (raw === 'cancelled' || raw === 'canceled') {
    return 'cancelled'
  }
  return raw
}

export class AcpSessionPool {
  private entries = new Map<string, PooledAcpEntry>()
  private pendingConfigSyncs = new Map<string, Promise<void>>()
  private modelCatalogs = new Map<string, AcpModelCatalog>()
  private catalogUpdatedAt = new Map<string, number>()
  private failedCatalogProbes = new Map<string, number>()
  private catalogProbes = new Map<string, Promise<AcpModelCatalog | null>>()
  private readonly negativeCacheTtlMs: number
  private readonly diskCacheTtlMs: number
  private readonly cacheFilePath?: string
  private diskLoaded = false
  private diskWriteChain: Promise<void> = Promise.resolve()
  private writeSeq = 0

  constructor(options: AcpSessionPoolOptions = {}) {
    this.negativeCacheTtlMs = options.negativeCacheTtlMs ?? DEFAULT_NEGATIVE_CACHE_TTL_MS
    this.diskCacheTtlMs = options.diskCacheTtlMs ?? DEFAULT_DISK_CACHE_TTL_MS
    this.cacheFilePath = options.cacheFilePath?.trim() || undefined
  }

  private ensureDiskCacheLoaded(): void {
    if (this.diskLoaded) return
    this.diskLoaded = true
    if (!this.cacheFilePath) return
    try {
      const raw = readFileSync(this.cacheFilePath, 'utf8')
      const parsed = JSON.parse(raw) as {
        version?: unknown
        entries?: Record<string, { updatedAt?: unknown; catalog?: unknown }>
      }
      if (!parsed || parsed.version !== DISK_CACHE_VERSION || !parsed.entries || typeof parsed.entries !== 'object') {
        return
      }
      const now = Date.now()
      for (const [key, item] of Object.entries(parsed.entries)) {
        if (!key || !item || typeof item !== 'object') continue
        const updatedAt = typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : 0
        if (updatedAt <= 0 || now - updatedAt >= this.diskCacheTtlMs) continue
        const catalogRaw = item.catalog as AcpModelCatalog | undefined
        if (!catalogRaw || typeof catalogRaw !== 'object') continue
        const catalog = extractAcpModelCatalog({
          models: {
            currentModelId: catalogRaw.currentModelId,
            availableModels: catalogRaw.availableModels,
          },
          configOptions: catalogRaw.configOptions,
        })
        if (catalog?.availableModels.length || catalog?.configOptions?.length) {
          this.modelCatalogs.set(key, catalog)
          this.catalogUpdatedAt.set(key, updatedAt)
        }
      }
    } catch {
      // 缓存文件不存在或损坏时静默忽略，回落到实时探测
    }
  }

  private getCachedCatalog(key: string): AcpModelCatalog | undefined {
    this.ensureDiskCacheLoaded()
    const cached = this.modelCatalogs.get(key)
    if (!cached) return undefined
    const updatedAt = this.catalogUpdatedAt.get(key) ?? 0
    if (updatedAt > 0 && Date.now() - updatedAt >= this.diskCacheTtlMs) {
      this.modelCatalogs.delete(key)
      this.catalogUpdatedAt.delete(key)
      return undefined
    }
    return cached.availableModels.length || cached.configOptions?.length ? cached : undefined
  }

  private schedulePersistDiskCache(): Promise<void> {
    const filePath = this.cacheFilePath
    if (!filePath) return Promise.resolve()
    const entries: Record<string, { updatedAt: number; catalog: AcpModelCatalog }> = {}
    const now = Date.now()
    for (const [key, catalog] of this.modelCatalogs) {
      if (!catalog.availableModels.length && !catalog.configOptions?.length) continue
      const updatedAt = this.catalogUpdatedAt.get(key) ?? now
      if (now - updatedAt >= this.diskCacheTtlMs) continue
      entries[key] = { updatedAt, catalog }
    }
    const payload = JSON.stringify({ version: DISK_CACHE_VERSION, entries })
    const tmpPath = `${filePath}.${process.pid}.${++this.writeSeq}.tmp`
    this.diskWriteChain = this.diskWriteChain.then(async () => {
      try {
        await mkdir(dirname(filePath), { recursive: true })
        await writeFile(tmpPath, payload, 'utf8')
        await rename(tmpPath, filePath)
      } catch {
        await unlink(tmpPath).catch(() => undefined)
      }
    })
    return this.diskWriteChain
  }

  private storeModelCatalog(key: string, catalog: AcpModelCatalog): Promise<void> {
    if (!catalog.availableModels.length && !catalog.configOptions?.length) return Promise.resolve()
    this.ensureDiskCacheLoaded()
    this.failedCatalogProbes.delete(key)
    this.modelCatalogs.set(key, catalog)
    this.catalogUpdatedAt.set(key, Date.now())
    return this.schedulePersistDiskCache()
  }

  /** 重置模型目录探测的负缓存（供测试或用户手动重试探测）。 */
  resetNegativeCache(): void {
    this.failedCatalogProbes.clear()
  }

  /** 重置内存中的模型目录与负缓存。 */
  resetModelCatalogCache(): void {
    this.diskLoaded = true
    this.modelCatalogs.clear()
    this.catalogUpdatedAt.clear()
    this.failedCatalogProbes.clear()
  }

  /** 等待挂起的磁盘缓存写入完成。 */
  flushModelCatalogCache(): Promise<void> {
    return this.diskWriteChain
  }

  get(agentId: string): PooledAcpEntry | undefined {
    const entry = this.entries.get(agentId)
    if (!entry) return undefined
    if (!entry.client.isAlive()) {
      this.entries.delete(agentId)
      return undefined
    }
    return entry
  }

  async acquire(
    agentId: string,
    acp: SessionAcpConfig,
    cwd: string,
    signal?: AbortSignal,
    onRemoteSessionId?: (remoteSessionId: string) => Promise<void>,
    options?: AcpAcquireOptions,
  ): Promise<PooledAcpEntry> {
    const pendingSync = this.pendingConfigSyncs.get(agentId)
    if (pendingSync) {
      await pendingSync.catch(() => undefined)
      if (signal?.aborted) {
        throw new Error('ACP acquire cancelled')
      }
    }
    const requestedMcpServers = options?.mcpServers?.length ? [...options.mcpServers] : []
    const mcpMeta: AcpMcpKeyMeta = {
      hasBiuMcp: requestedMcpServers.length > 0,
      workspaceId: options?.workspaceId?.trim() ?? '',
    }
    const key = configKey(acp, cwd, mcpMeta)
    const existing = this.get(agentId)
    if (existing && existing.key === key) {
      existing.lastActiveAt = Date.now()
      existing.freshSession = false
      return existing
    }
    if (existing) {
      this.dispose(agentId)
    }

    const client = new AcpStdioClient({
      command: acp.command,
      args: acp.args,
      cwd,
      env: acp.env,
    })

    try {
      const init = await client.initialize({ signal })
      let remoteSessionId = ''
      let biuMcpAttached = false
      let freshSession = false
      let models: AcpModelCatalog | undefined
      const captureModels = (raw: unknown) => {
        const parsed = extractAcpModelCatalog(raw)
        if (!parsed) return
        models = parsed
        if (parsed.availableModels.length > 0 || parsed.configOptions?.length) {
          void this.storeModelCatalog(catalogKey(acp), parsed)
        }
      }
      const allowHttpMcp = init.agentCapabilities?.mcpCapabilities?.http !== false
      const initialMcpServers: AcpMcpServerSpec[] = allowHttpMcp ? requestedMcpServers : []
      const savedId = acp.remoteSessionId?.trim()
      if (savedId && init.agentCapabilities?.loadSession) {
        try {
          const loaded = await client.loadSession({ sessionId: savedId, cwd, mcpServers: initialMcpServers }, signal)
          captureModels(loaded)
          remoteSessionId = savedId
          biuMcpAttached = initialMcpServers.length > 0
        } catch {
          if (initialMcpServers.length > 0 && !signal?.aborted && client.isAlive()) {
            try {
              const loaded = await client.loadSession({ sessionId: savedId, cwd, mcpServers: [] }, signal)
              captureModels(loaded)
              remoteSessionId = savedId
              biuMcpAttached = false
            } catch {
              // 远端会话不存在或过期时回落到新建会话
            }
          }
          // 远端会话不存在或过期时回落到新建会话
        }
      }
      if (!remoteSessionId) {
        let created: AcpSessionNewResult
        try {
          created = await client.newSession({ cwd, mcpServers: initialMcpServers }, signal)
          biuMcpAttached = initialMcpServers.length > 0
        } catch (err) {
          if (initialMcpServers.length > 0 && !signal?.aborted && client.isAlive()) {
            created = await client.newSession({ cwd, mcpServers: [] }, signal)
            biuMcpAttached = false
          } else {
            throw err
          }
        }
        captureModels(created)
        remoteSessionId = created?.sessionId ? String(created.sessionId) : ''
        if (!remoteSessionId) {
          throw new Error('ACP session/new 未返回有效 sessionId')
        }
        freshSession = true
      }
      if (acp.model?.trim() && !acp.configOptions?.model) {
        try {
          await client.setModel({ sessionId: remoteSessionId, modelId: acp.model.trim() }, signal)
          if (models) models = { ...models, currentModelId: acp.model.trim() }
          else models = { currentModelId: acp.model.trim(), availableModels: [] }
        } catch {
          // 部分 ACP 实现不支持动态切模型，忽略并沿用其默认模型
        }
      }
      if (acp.configOptions) {
        for (const [configId, value] of Object.entries(acp.configOptions)) {
          if (!configId.trim() || !value.trim()) continue
          try {
            const res = await client.setConfigOption({ sessionId: remoteSessionId, configId, value }, signal)
            const nextOpts = extractAcpConfigOptions(res?.configOptions)
            if (nextOpts.length) {
              models = models ? { ...models, configOptions: nextOpts } : { availableModels: [], configOptions: nextOpts }
            }
          } catch {
            // 部分 ACP 实现不支持动态配置项，忽略并沿用默认值
          }
        }
      }
      if (remoteSessionId !== savedId && onRemoteSessionId) {
        await onRemoteSessionId(remoteSessionId).catch(() => undefined)
      }
      const entry: PooledAcpEntry = {
        key,
        acp: { ...acp, remoteSessionId },
        client,
        remoteSessionId,
        cwd,
        supportsImage: Boolean(init.agentCapabilities?.promptCapabilities?.image),
        biuMcpAttached,
        freshSession,
        handoffInjected: false,
        syncedEventSeq: freshSession
          ? -1
          : typeof acp.syncedEventSeq === 'number' && Number.isInteger(acp.syncedEventSeq) && acp.syncedEventSeq >= 0
            ? acp.syncedEventSeq
            : Number.MAX_SAFE_INTEGER,
        mcpMeta,
        ...(models ? { models } : {}),
        lastActiveAt: Date.now(),
      }
      this.entries.set(agentId, entry)
      return entry
    } catch (error) {
      client.close()
      throw error
    }
  }

  getModels(agentId: string, fallbackAcp?: SessionAcpConfig): AcpModelCatalog | undefined {
    const entry = this.get(agentId)
    if (entry?.models?.availableModels.length || entry?.models?.configOptions?.length) {
      return entry.models
    }
    const lookupAcp = fallbackAcp?.command?.trim() ? fallbackAcp : entry?.acp
    if (lookupAcp?.command?.trim()) {
      const cached = this.getCachedCatalog(catalogKey(lookupAcp))
      if (cached?.availableModels.length || cached?.configOptions?.length) {
        const currentModelId = lookupAcp.model?.trim() || entry?.models?.currentModelId || cached.currentModelId
        const configOptions = applyConfigOptionOverrides(cached.configOptions, lookupAcp.configOptions)
        return {
          ...(currentModelId ? { currentModelId } : {}),
          availableModels: cached.availableModels,
          ...(configOptions?.length ? { configOptions } : {}),
        }
      }
    }
    return entry?.models
  }

  /**
   * 获取指定 ACP CLI 的子模型与动态配置项列表：优先命中进程池/共享缓存，未命中则做一次轻量 initialize + session/new 探测并缓存。
   */
  async probeModels(acp: SessionAcpConfig, cwd?: string): Promise<AcpModelCatalog | null> {
    const command = acp.command?.trim()
    if (!command) return null
    const key = catalogKey(acp)
    const materialize = (base: AcpModelCatalog): AcpModelCatalog => {
      const currentModelId = acp.model?.trim() || base.currentModelId
      const configOptions = applyConfigOptionOverrides(base.configOptions, acp.configOptions)
      return {
        ...(currentModelId ? { currentModelId } : {}),
        availableModels: base.availableModels,
        ...(configOptions?.length ? { configOptions } : {}),
      }
    }
    const cached = this.getCachedCatalog(key)
    if (cached) {
      return materialize(cached)
    }
    for (const [, entry] of this.entries) {
      if (
        entry.client.isAlive() &&
        catalogKey(entry.acp) === key &&
        (entry.models?.availableModels.length || entry.models?.configOptions?.length)
      ) {
        await this.storeModelCatalog(key, entry.models)
        return materialize(entry.models)
      }
    }
    const failedAt = this.failedCatalogProbes.get(key)
    if (failedAt !== undefined) {
      if (Date.now() - failedAt < this.negativeCacheTtlMs) {
        return null
      }
      this.failedCatalogProbes.delete(key)
    }
    const inflight = this.catalogProbes.get(key)
    if (inflight) {
      const resolved = await inflight
      return resolved ? materialize(resolved) : null
    }
    const promise = (async (): Promise<AcpModelCatalog | null> => {
      const client = new AcpStdioClient({
        command,
        args: acp.args,
        cwd: cwd?.trim() || process.cwd(),
        env: acp.env,
      })
      try {
        const timeoutMs = command === 'npx' ? 45_000 : 15_000
        await client.initialize({ timeoutMs })
        const created = await client.newSession({ cwd: cwd?.trim() || process.cwd(), mcpServers: [] })
        const catalog = extractAcpModelCatalog(created)
        if (catalog?.availableModels.length || catalog?.configOptions?.length) {
          await this.storeModelCatalog(key, catalog)
          return catalog
        }
        this.failedCatalogProbes.set(key, Date.now())
        return catalog ?? null
      } catch {
        this.failedCatalogProbes.set(key, Date.now())
        return null
      } finally {
        client.close()
      }
    })().finally(() => {
      if (this.catalogProbes.get(key) === promise) {
        this.catalogProbes.delete(key)
      }
    })
    this.catalogProbes.set(key, promise)
    const resolved = await promise
    return resolved ? materialize(resolved) : null
  }

  private enqueueAgentSync(agentId: string, fn: () => Promise<boolean>): Promise<boolean> {
    const prev = this.pendingConfigSyncs.get(agentId) ?? Promise.resolve()
    const run = prev.catch(() => undefined).then(() => fn())
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    this.pendingConfigSyncs.set(agentId, tail)
    void tail.finally(() => {
      if (this.pendingConfigSyncs.get(agentId) === tail) {
        this.pendingConfigSyncs.delete(agentId)
      }
    })
    return run
  }

  /** 在活着的 ACP 进程上原地更新 configOption（如 model / thought_level / mode）。 */
  setConfigOption(agentId: string, configId: string, value: string): Promise<boolean> {
    const cid = configId.trim()
    const val = value.trim()
    if (!cid || !val || !this.get(agentId)) return Promise.resolve(false)
    return this.enqueueAgentSync(agentId, async () => {
      const entry = this.get(agentId)
      if (!entry) return false
      try {
        const res = await entry.client.setConfigOption({ sessionId: entry.remoteSessionId, configId: cid, value: val })
        const nextOpts = extractAcpConfigOptions(res?.configOptions)
        const nextConfigMap = { ...(entry.acp.configOptions ?? {}), [cid]: val }
        entry.acp = { ...entry.acp, configOptions: nextConfigMap }
        if (cid === 'model') delete entry.acp.model
        entry.key = configKey(entry.acp, entry.cwd, entry.mcpMeta)
        const updatedOpts = nextOpts.length
          ? nextOpts
          : applyConfigOptionOverrides(entry.models?.configOptions, nextConfigMap)
        entry.models = entry.models
          ? { ...entry.models, ...(updatedOpts?.length ? { configOptions: updatedOpts } : {}) }
          : { availableModels: [], ...(updatedOpts?.length ? { configOptions: updatedOpts } : {}) }
        entry.lastActiveAt = Date.now()
        return true
      } catch {
        return false
      }
    })
  }

  /** 在活着的 ACP 进程上原地切换子模型，失败则返回 false 由调用方决定是否重启。 */
  setModel(agentId: string, modelId: string): Promise<boolean> {
    const nextModel = modelId.trim()
    if (!nextModel || !this.get(agentId)) return Promise.resolve(false)
    return this.enqueueAgentSync(agentId, async () => {
      const entry = this.get(agentId)
      if (!entry) return false
      try {
        await entry.client.setModel({ sessionId: entry.remoteSessionId, modelId: nextModel })
        entry.acp = { ...entry.acp, model: nextModel }
        entry.key = configKey(entry.acp, entry.cwd, entry.mcpMeta)
        entry.models = entry.models
          ? { ...entry.models, currentModelId: nextModel }
          : { currentModelId: nextModel, availableModels: [] }
        entry.lastActiveAt = Date.now()
        return true
      } catch {
        return false
      }
    })
  }

  dispose(agentId: string): boolean {
    this.pendingConfigSyncs.delete(agentId)
    const entry = this.entries.get(agentId)
    if (!entry) return false
    this.entries.delete(agentId)
    entry.client.close()
    return true
  }

  disposeAll(): void {
    this.pendingConfigSyncs.clear()
    for (const [, entry] of this.entries) {
      entry.client.close()
    }
    this.entries.clear()
  }

  size(): number {
    return this.entries.size
  }
}

export class AcpAgentRunner implements AgentRunner {
  constructor(
    private readonly ctx: Context,
    private readonly pool: AcpSessionPool,
    private readonly agentId: string,
    private readonly signal: AbortSignal,
  ) {}

  async run(claimed: ClaimedInput[]): Promise<AgentTurn> {
    return runWithAgent(this.agentId, () => this.runInSession(claimed))
  }

  private async appendMany(bodies: SessionEventBody[]) {
    if (!bodies.length) return
    const session = this.ctx.sessions
    if (bodies.length > 1 && typeof session.appendBatch === 'function') {
      await session.appendBatch(this.agentId, bodies)
      return
    }
    for (const body of bodies) {
      await session.append(this.agentId, body)
    }
  }

  private async resolveWorkspaceId(): Promise<string | undefined> {
    const reqWs = currentRequestWorkspaceId().trim()
    if (reqWs) return reqWs
    const store = getAccountPort(this.ctx)?.store
    const peeked = store?.peekActiveWorkspaceId?.()?.trim()
    if (peeked) return peeked
    try {
      const active = await store?.activeWorkspaceIdAsync?.()
      if (active?.trim()) return active.trim()
    } catch {
      /* ignore */
    }
    return undefined
  }

  private async resolveBiuMcpEndpoint(workspaceId?: string): Promise<LocalMcpEndpointInfo | null> {
    try {
      return (await getMcpPort(this.ctx)?.getLocalEndpointAsync?.(workspaceId)) ?? null
    } catch {
      return null
    }
  }

  private async runInSession(claimed: ClaimedInput[]): Promise<AgentTurn> {
    const session = this.ctx.sessions
    if (this.signal.aborted) throw new Error('cancelled')

    const record = await session.get(this.agentId)
    const priorEvents: SessionEvent[] = record?.events ? [...record.events] : []
    const turn = record ? record.events.filter((e) => e.type === 'turn/start').length + 1 : 1
    await session.append(this.agentId, { type: 'turn/start', turn })

    let req: PreStepReq = { agentId: this.agentId, messages: claimed }
    req = this.ctx.waterfall('agent/pre-step', req, () => req)
    if (req.reject) {
      await session.append(this.agentId, { type: 'turn/end', turn, reason: req.reject })
      this.ctx.emit('agent/status', { agentId: this.agentId, status: 'idle' })
      return { text: req.reject, steps: [] }
    }
    if (!req.messages.length) {
      await session.append(this.agentId, { type: 'turn/end', turn, reason: 'empty' })
      this.ctx.emit('agent/status', { agentId: this.agentId, status: 'idle' })
      return { text: '（空回合）', steps: [] }
    }

    const live =
      [...req.messages].reverse().find((item) => item.liveContext)?.liveContext ??
      [...claimed].reverse().find((item) => item.liveContext)?.liveContext
    const claimedLocale = [...claimed]
      .reverse()
      .map((item) => normalizePromptLocale(item.locale))
      .find((item): item is NonNullable<typeof item> => item !== null)
    const promptLocale =
      claimedLocale ??
      normalizePromptLocale((live as ({ locale?: string | null } | undefined))?.locale) ??
      currentPromptLocale() ??
      normalizePromptLocale(record?.config?.locale)
    const liveContextText = live ? formatLiveUiContext(live, promptLocale ?? null) : ''
    const lastUserIndex = req.messages.length - 1

    this.ctx.emit('agent/status', { agentId: this.agentId, status: 'running', step: 0 })
    await this.appendMany([
      ...req.messages.map((item, idx) => ({
        type: 'user/message' as const,
        text: item.text,
        kind: item.kind,
        ...(item.sender ? { sender: item.sender } : {}),
        ...(item.images?.length ? { images: item.images } : {}),
        ...(idx === lastUserIndex && liveContextText ? { liveContext: liveContextText } : {}),
      })),
      { type: 'step/start' as const, turn, step: 0 },
    ])

    const acpConfig = record?.config?.acp
    if (!getRuntimeCapabilities().allowLocalDiskState) {
      const msg = '当前处于云端多租户模式，不允许直接拉起本地 ACP CLI 进程（请在桌面端使用）。'
      return this.finishWithError(turn, msg)
    }
    if (!acpConfig?.command?.trim()) {
      const msg = '未配置 ACP 命令（例如 gemini --acp）。请在代理配置中设置 ACP 命令后再发送。'
      return this.finishWithError(turn, msg)
    }

    const cwd = record?.project?.path?.trim() || process.cwd()
    const workspaceId = await this.resolveWorkspaceId()
    const mcpEndpoint = await this.resolveBiuMcpEndpoint(workspaceId)
    const effectiveWorkspaceId = mcpEndpoint?.workspaceId?.trim() || workspaceId
    const biuMcpServers = buildBiuMcpServers(mcpEndpoint, effectiveWorkspaceId)
    let entry: PooledAcpEntry
    try {
      entry = await this.pool.acquire(
        this.agentId,
        acpConfig,
        cwd,
        this.signal,
        async (remoteSessionId) => {
          await session.patchConfig(this.agentId, {
            acp: { ...acpConfig, remoteSessionId },
          })
        },
        {
          mcpServers: biuMcpServers,
          workspaceId: effectiveWorkspaceId,
        },
      )
    } catch (error) {
      if (this.signal.aborted || /cancelled|aborted/i.test(String(error))) {
        await this.appendMany([
          { type: 'step/end', turn, step: 0 },
          { type: 'turn/end', turn, reason: 'cancelled' },
        ])
        this.ctx.emit('agent/status', { agentId: this.agentId, status: 'idle', step: 0 })
        throw new Error('cancelled')
      }
      const msg = `启动 ACP 代理失败：${error instanceof Error ? error.message : String(error)}`
      return this.finishWithError(turn, msg)
    }

    let assistantText = ''
    const steps: AgentTurn['steps'] = []
    const toolCalls = new Map<string, TrackedToolCall>()
    const collectedEdits: ContentEditFile[] = []
    let usage: { inputTokens: number; outputTokens: number; totalTokens?: number; cacheReadTokens?: number } | undefined

    let chunkBuf = ''
    let chunkChannel: 'text' | 'reasoning' = 'text'
    let chunkTimer: ReturnType<typeof setTimeout> | null = null
    let eventChain: Promise<void> = Promise.resolve()

    const queueEvent = (body: SessionEventBody) => {
      eventChain = eventChain
        .then(() => session.append(this.agentId, body).then(() => undefined))
        .catch(() => undefined)
    }

    const clearChunkTimer = () => {
      if (chunkTimer !== null) {
        clearTimeout(chunkTimer)
        chunkTimer = null
      }
    }

    const flushChunks = () => {
      clearChunkTimer()
      if (!chunkBuf) return
      const text = chunkBuf
      const channel = chunkChannel
      chunkBuf = ''
      queueEvent(channel === 'reasoning' ? { type: 'assistant/chunk', text, channel: 'reasoning' } : { type: 'assistant/chunk', text })
    }

    const pushChunk = (text: string, channel: 'text' | 'reasoning') => {
      if (!text) return
      if (chunkBuf && chunkChannel !== channel) {
        flushChunks()
      }
      chunkChannel = channel
      chunkBuf += text
      if (chunkBuf.length >= 64) {
        flushChunks()
      } else if (chunkTimer === null) {
        chunkTimer = setTimeout(flushChunks, CHUNK_FLUSH_INTERVAL_MS)
        chunkTimer.unref?.()
      }
    }

    const completeTrackedTool = (tracked: TrackedToolCall, update: Record<string, unknown>, ok: boolean) => {
      if (tracked.finished) return
      tracked.finished = true
      const { detail, edits } = formatToolUpdateOutput(update)
      if (edits.length) collectedEdits.push(...edits)
      steps.push({ name: tracked.name, ok, detail })
      queueEvent({ type: 'tool/result', id: tracked.id, name: tracked.name, ok, detail })
    }

    const handleSessionUpdate = (params: AcpSessionUpdateParams) => {
      if (params.sessionId && params.sessionId !== entry.remoteSessionId) return
      const update = params.update
      if (!update || typeof update !== 'object') return
      const kind = String(update.sessionUpdate ?? update.type ?? '')

      if (kind === 'config_option_update') {
        const nextOpts = extractAcpConfigOptions(update.configOptions)
        if (nextOpts.length) {
          entry.models = entry.models
            ? { ...entry.models, configOptions: nextOpts }
            : { availableModels: [], configOptions: nextOpts }
        }
        return
      }

      if (kind === 'agent_message_chunk') {
        const text = extractChunkText(update.content ?? update.text)
        if (text) {
          assistantText += text
          pushChunk(text, 'text')
        }
        return
      }

      if (kind === 'agent_thought_chunk') {
        const text = extractChunkText(update.content ?? update.text)
        if (text) {
          pushChunk(text, 'reasoning')
        }
        return
      }

      if (kind === 'tool_call') {
        flushChunks()
        const id = String(update.toolCallId ?? `acp-tool-${toolCalls.size + 1}`)
        const name = String(update.title || update.kind || 'acp_tool').trim()
        const argsText = serializeToolInput(update.rawInput)
        const existing = toolCalls.get(id)
        const tracked: TrackedToolCall = existing ?? { id, name, argsText, finished: false }
        if (existing) {
          if (name) tracked.name = name
          if (update.rawInput !== undefined && (tracked.argsText === '{}' || argsText !== '{}')) {
            tracked.argsText = argsText
          }
        } else {
          toolCalls.set(id, tracked)
        }
        const status = String(update.status ?? '')
        queueEvent({
          type: 'tool/call',
          id,
          name: tracked.name,
          arguments: tracked.argsText,
          partial: status === 'pending' || status === 'in_progress',
        })
        if (status === 'completed' || status === 'failed') {
          completeTrackedTool(tracked, update, status === 'completed')
        }
        return
      }

      if (kind === 'tool_call_update') {
        flushChunks()
        const id = String(update.toolCallId ?? '')
        if (!id) return
        let tracked = toolCalls.get(id)
        if (!tracked) {
          const name = String(update.title || update.kind || 'acp_tool').trim()
          const argsText = serializeToolInput(update.rawInput)
          tracked = { id, name, argsText, finished: false }
          toolCalls.set(id, tracked)
          queueEvent({ type: 'tool/call', id, name, arguments: argsText })
        } else {
          if (typeof update.title === 'string' && update.title.trim()) {
            tracked.name = update.title.trim()
          }
          if (update.rawInput !== undefined && tracked.argsText === '{}') {
            tracked.argsText = serializeToolInput(update.rawInput)
          }
        }

        const status = String(update.status ?? '')
        if (status === 'completed' || status === 'failed') {
          completeTrackedTool(tracked, update, status === 'completed')
        }
        return
      }

      if (kind === 'usage_update') {
        const meta =
          update._meta && typeof update._meta === 'object' ? (update._meta as Record<string, unknown>) : null
        const agyMeta =
          meta?.antigravity && typeof meta.antigravity === 'object'
            ? (meta.antigravity as Record<string, unknown>)
            : null
        const turnUsage =
          agyMeta?.turnUsage && typeof agyMeta.turnUsage === 'object'
            ? (agyMeta.turnUsage as Record<string, unknown>)
            : null
        const inputTokens = Number(turnUsage?.inputTokens ?? update.inputTokens ?? update.used ?? 0) || 0
        const outputTokens = Number(turnUsage?.outputTokens ?? update.outputTokens ?? 0) || 0
        const totalTokens = Number(turnUsage?.totalTokens ?? update.totalTokens ?? inputTokens + outputTokens) || 0
        const cacheReadTokens =
          Number(
            turnUsage?.cachedReadTokens ??
              turnUsage?.cacheReadTokens ??
              update.cachedReadTokens ??
              update.cacheReadTokens ??
              0,
          ) || 0
        if (inputTokens > 0 || outputTokens > 0 || totalTokens > 0) {
          usage = {
            inputTokens,
            outputTokens,
            totalTokens,
            ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
          }
        }
      }
    }

    const handlePermissionRequest = async (params: AcpPermissionRequestParams) => {
      const approvals = this.ctx.get('approvals' as never) as
        | {
            requestExternal?: (
              req: { name: string; args: Record<string, unknown>; agentId?: string },
              signal?: AbortSignal,
            ) => Promise<boolean>
          }
        | undefined
      if (!approvals?.requestExternal) {
        return pickAcpPermissionOption(params.options, true)
      }
      const toolName = `acp:${String(params.toolCall?.title || params.toolCall?.kind || 'permission').trim()}`
      const args: Record<string, unknown> = {
        ...(params.toolCall?.rawInput && typeof params.toolCall.rawInput === 'object'
          ? (params.toolCall.rawInput as Record<string, unknown>)
          : params.toolCall?.rawInput !== undefined
            ? { input: params.toolCall.rawInput }
            : {}),
        ...(params.toolCall?.kind ? { kind: params.toolCall.kind } : {}),
        ...(params.toolCall?.locations?.length ? { locations: params.toolCall.locations } : {}),
      }
      try {
        const allowed = await approvals.requestExternal({ name: toolName, args, agentId: this.agentId }, this.signal)
        return pickAcpPermissionOption(params.options, allowed)
      } catch {
        return { outcome: 'cancelled' as const }
      }
    }

    entry.client.setHandlers({
      onSessionUpdate: handleSessionUpdate,
      onPermissionRequest: handlePermissionRequest,
      onExit: () => {
        if (this.pool.get(this.agentId)?.client === entry.client) {
          this.pool.dispose(this.agentId)
        }
      },
    })

    const onAbort = () => {
      entry.client.cancel(entry.remoteSessionId)
    }
    this.signal.addEventListener('abort', onAbort, { once: true })

    try {
      let handoffPrefix = ''
      if (entry.freshSession && !entry.handoffInjected) {
        handoffPrefix = buildAcpHandoffPrefix({
          priorEvents,
          biuMcpAttached: entry.biuMcpAttached,
          locale: promptLocale,
          mode: 'full',
          systemPrompt: record?.config?.systemPrompt,
          goal: record?.config?.goal,
        })
        entry.handoffInjected = true
        entry.freshSession = false
      } else if (entry.syncedEventSeq >= 0 && entry.syncedEventSeq < Number.MAX_SAFE_INTEGER) {
        const hasUnseenEvents = priorEvents.some((ev) => ev.seq > entry.syncedEventSeq)
        if (hasUnseenEvents) {
          handoffPrefix = buildAcpHandoffPrefix({
            priorEvents,
            biuMcpAttached: entry.biuMcpAttached,
            locale: promptLocale,
            mode: 'delta',
            sinceSeq: entry.syncedEventSeq,
          })
        }
      }
      const promptBlocks = buildPromptBlocks(req.messages, liveContextText, entry.supportsImage, handoffPrefix)
      const result = await entry.client.prompt({ sessionId: entry.remoteSessionId, prompt: promptBlocks }, this.signal)
      flushChunks()
      await eventChain

      if (result?.usage) {
        const inputTokens = Number(result.usage.inputTokens ?? 0) || 0
        const outputTokens = Number(result.usage.outputTokens ?? 0) || 0
        const totalTokens = Number(result.usage.totalTokens ?? inputTokens + outputTokens) || 0
        const cacheReadTokens = Number(result.usage.cachedReadTokens ?? result.usage.cacheReadTokens ?? 0) || 0
        if (inputTokens > 0 || outputTokens > 0 || totalTokens > 0) {
          usage = {
            inputTokens,
            outputTokens,
            totalTokens,
            ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
          }
        }
      }

      const finalText = assistantText.trim() || '（空回复）'
      const tailEvents: SessionEventBody[] = [
        ...(collectedEdits.length ? [{ type: 'content/edits' as const, turn, files: collectedEdits }] : []),
        {
          type: 'assistant/message',
          text: finalText,
          ...(usage ? { usage } : {}),
        },
        { type: 'step/end', turn, step: 0 },
        { type: 'turn/end', turn, reason: normalizeAcpTurnEndReason(result?.stopReason) },
      ]
      await this.appendMany(tailEvents)
      const afterTurn = await session.get(this.agentId).catch(() => undefined)
      const latestSeq = afterTurn?.events?.reduce((max, ev) => (ev.seq > max ? ev.seq : max), -1) ?? -1
      if (latestSeq >= 0) {
        entry.syncedEventSeq = latestSeq
        entry.acp = { ...entry.acp, remoteSessionId: entry.remoteSessionId, syncedEventSeq: latestSeq }
        const liveAcpConfig = afterTurn?.config?.acp
        if (!liveAcpConfig || isSameAcpEngine(liveAcpConfig, acpConfig)) {
          await session
            .patchConfig(this.agentId, {
              acp: { ...(liveAcpConfig ?? acpConfig), remoteSessionId: entry.remoteSessionId, syncedEventSeq: latestSeq },
            })
            .catch(() => undefined)
        }
      }
      this.ctx.emit('agent/finished', { agentId: this.agentId, text: finalText })
      this.ctx.emit('agent/status', { agentId: this.agentId, status: 'idle', step: 0 })
      return { text: finalText, steps }
    } catch (error) {
      flushChunks()
      await eventChain
      if (this.signal.aborted || /cancelled|aborted/i.test(String(error))) {
        await this.appendMany([
          ...(assistantText.trim() ? [{ type: 'assistant/message' as const, text: assistantText.trim() }] : []),
          { type: 'step/end', turn, step: 0 },
          { type: 'turn/end', turn, reason: 'cancelled' },
        ])
        this.ctx.emit('agent/status', { agentId: this.agentId, status: 'idle', step: 0 })
        throw new Error('cancelled')
      }
      const msg = `ACP 执行失败：${error instanceof Error ? error.message : String(error)}`
      return this.finishWithError(turn, msg, assistantText, steps)
    } finally {
      clearChunkTimer()
      this.signal.removeEventListener('abort', onAbort)
      entry.client.setHandlers({})
    }
  }

  private async finishWithError(
    turn: number,
    message: string,
    partialText = '',
    steps: AgentTurn['steps'] = [],
  ): Promise<AgentTurn> {
    const text = partialText.trim() ? `${partialText.trim()}\n\n${message}` : message
    await this.appendMany([
      { type: 'assistant/message', text },
      { type: 'step/end', turn, step: 0 },
      { type: 'turn/end', turn, reason: 'error' },
    ])
    this.ctx.emit('agent/finished', { agentId: this.agentId, text })
    this.ctx.emit('agent/status', { agentId: this.agentId, status: 'idle', step: 0 })
    return { text, steps, halt: true }
  }
}
