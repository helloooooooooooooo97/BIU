/**
 * Sidecar 增量转录同步：把 BIU 内置终端里运行的外部 CLI（Claude Code / Codex CLI / Gemini CLI / Antigravity CLI `agy`）
 * 产生的本机 transcript（.jsonl / .json）增量回写到绑定的 BIU Agent 时间线，
 * 并同步 `acpRemoteSessions[key] = { sessionId, syncedEventSeq }`。
 * 这样关闭终端标签不会丢任何 turn，重新打开 CLI 只需纯 `--resume <remoteSessionId>`。
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readSync, openSync, closeSync, realpathSync, statSync } from 'node:fs'
import { open, stat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { buildCliRemoteSessionPatch, findAcpRemoteSessionForCli } from '@biu/host-sessions/acp'
import type { SessionConfig, SessionEvent } from '@biu/types/session'
import { BIU_TERMINAL_HANDOFF_MARKER } from '../shared/index.ts'
import type { PtySignalEvent, PtySignalSource, PtySignalState } from './pty-pool.ts'

// ───────────────────────── Public contracts ─────────────────────────

export const SILENCE_FALLBACK_MS = 2_500
export const DEFAULT_STALE_TURN_TIMEOUT_MS = 25_000

export interface CliSyncUsage {
  inputTokens: number
  outputTokens: number
  totalTokens?: number
  cacheReadTokens?: number
}

export interface CliSyncSessionEventInput {
  type:
    | 'turn/start'
    | 'step/start'
    | 'step/end'
    | 'user/message'
    | 'assistant/chunk'
    | 'assistant/message'
    | 'tool/call'
    | 'tool/result'
    | 'turn/end'
  turn?: number
  step?: number
  kind?: 'wake'
  channel?: 'reasoning'
  text?: string
  id?: string
  name?: string
  arguments?: string
  ok?: boolean
  detail?: string
  reason?: string
  usage?: CliSyncUsage
  tool_calls?: Array<{ id: string; name: string; arguments: string }>
  externalId?: string
}

export interface CliSyncContext {
  accountId?: string
  workspaceId?: string
}

export interface CliTranscriptSyncSink {
  getSession(
    agentId: string,
    ctx: CliSyncContext,
  ): Promise<{ config?: SessionConfig; events?: readonly SessionEvent[] } | null | undefined>
  appendEvent(agentId: string, event: CliSyncSessionEventInput, ctx: CliSyncContext): Promise<{ seq?: number } | void>
  patchConfig(agentId: string, patch: Partial<SessionConfig>, ctx: CliSyncContext): Promise<void>
  emitAgentStatus?(
    agentId: string,
    status: 'idle' | 'running',
    ctx: CliSyncContext,
    step?: number,
  ): void
}

export interface RegisterTerminalSyncInput {
  terminalSessionId: string
  agentId: string
  cliId: string
  cwd: string
  workspaceId?: string
  accountId?: string
  initialRemoteSessionId?: string
  /** Optional session start timestamp (e.g. reconnecting to an already-running daemon PTY after Host restart). */
  startedAt?: number
  /** Previously synced transcript path saved in biu-pty-daemon before Host restart. */
  initialFilePath?: string
  /** Previously synced byte offset saved in biu-pty-daemon before Host restart (never replays from 0 without it). */
  initialByteOffset?: number
  /** Previously synced file inode saved in biu-pty-daemon so file rotation resets cleanly to byte 0. */
  initialIno?: number
  /** Previously synced Gemini message count saved in biu-pty-daemon before Host restart. */
  initialMessageCount?: number
  /** @deprecated Prefer initialFilePath + initialByteOffset; kept for compatibility, never replays from 0 without saved offset. */
  catchUpExisting?: boolean
}

export interface IngestCliHookInput {
  agentId?: string
  terminalSessionId?: string
  cliId?: string
  remoteSessionId?: string
  transcriptPath?: string
  cwd?: string
  event?: string
  workspaceId?: string
  accountId?: string
}

export interface IngestCliHookResult {
  ok: boolean
  agentId?: string
  remoteSessionId?: string
  syncedCount: number
}

export interface CommittedCursorInfo {
  filePath: string
  byteOffset: number
  ino?: number
  messageCount?: number
  remoteSessionId?: string
}

export interface TerminalCliSyncManagerOptions {
  pollIntervalMs?: number
  homeDir?: string
  maxToolDetailChars?: number
  /** Maximum number of dedup externalIds retained per agent (default 10000). */
  maxSeenPerAgent?: number
  /** Idle TTL in ms before evicting unregistered hook-only states (default 10 minutes). */
  unregisteredHookTtlMs?: number
  /** Orca-style silence fallback window (ms) before debounced PTY idle closes a stuck openTurn (default 2500). */
  silenceFallbackMs?: number
  /** L3 stale watchdog timeout (ms) with zero PTY output, zero transcript growth, and no spinner (default 25000; 0 disables). */
  staleTurnTimeoutMs?: number
  /** Optional clock override for deterministic unit tests (default Date.now). */
  now?: () => number
  /** Optional callback invoked after cursor commits so biu-pty-daemon can persist the exact synced cursor across Host restarts. */
  onCursorCommitted?: (terminalSessionId: string, info: CommittedCursorInfo) => void
}

// ───────────────────────── Incremental JSONL reader ─────────────────────────

export interface JsonlCursor {
  byteOffset: number
  ino?: number
}

export interface IncrementalJsonlResult {
  /** 完整（以 \n 结尾）且非空的原始行。 */
  lines: string[]
  /** 只推进到最后一个 \n 之后；半行留待下次。 */
  cursor: JsonlCursor
  /** 因 truncation / inode 变化而从 0 重读。 */
  reset: boolean
  exists: boolean
}

const MAX_READ_BYTES = 32 * 1024 * 1024

export async function readIncrementalJsonl(
  path: string,
  cursor: JsonlCursor,
  opts?: { endOffset?: number },
): Promise<IncrementalJsonlResult> {
  let st
  try {
    st = await stat(path)
  } catch {
    return { lines: [], cursor: { ...cursor }, reset: false, exists: false }
  }
  let offset = Math.max(0, cursor.byteOffset)
  let reset = false
  if (st.size < offset || (cursor.ino !== undefined && st.ino !== 0 && st.ino !== cursor.ino)) {
    offset = 0
    reset = true
  }
  const ino = st.ino || cursor.ino
  const limit = typeof opts?.endOffset === 'number' ? Math.min(st.size, opts.endOffset) : st.size
  const want = Math.min(Math.max(0, limit - offset), MAX_READ_BYTES)
  if (want <= 0) {
    return { lines: [], cursor: { byteOffset: offset, ...(ino !== undefined ? { ino } : {}) }, reset, exists: true }
  }
  const buf = Buffer.alloc(want)
  const fh = await open(path, 'r')
  let got = 0
  try {
    while (got < want) {
      const { bytesRead } = await fh.read(buf, got, want - got, offset + got)
      if (bytesRead <= 0) break
      got += bytesRead
    }
  } finally {
    await fh.close()
  }
  const lastNl = buf.subarray(0, got).lastIndexOf(0x0a)
  if (lastNl < 0) {
    return { lines: [], cursor: { byteOffset: offset, ...(ino !== undefined ? { ino } : {}) }, reset, exists: true }
  }
  const text = buf.subarray(0, lastNl + 1).toString('utf8')
  const lines = text
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l.trim().length > 0)
  return {
    lines,
    cursor: { byteOffset: offset + lastNl + 1, ...(ino !== undefined ? { ino } : {}) },
    reset,
    exists: true,
  }
}

// ───────────────────────── Parsing helpers ─────────────────────────

export interface TranscriptParseContext {
  toolNames: Map<string, string>
  maxToolDetailChars: number
  sessionId?: string
  /** Codex：上一条已产出的 message 指纹，用于抑制 response_item / event_msg 的成对重复。 */
  lastMessageKey?: string
  /** Codex：最近一次 token_count 产出的待挂载用量，挂在下一条 assistant/message 上。 */
  codexPendingUsage?: CliSyncUsage
  /** Claude：待确认的 turn/end（若紧随同 message 的 tool_use 则取消）。 */
  pendingTurnEnd?: { externalId: string; messageId?: string }
  /** Claude：已计入 usage 的 message.id，避免同 message 拆行重复累加。 */
  countedUsageMessageIds?: Set<string>
  /** agy：已发出 tool/call、尚未配对 tool/result 的队列（按出现顺序配对）。 */
  agyPendingTools?: Array<{ id: string; name: string }>
  /** agy：每个 step_index 在当前文件里出现的次数（处理重复 step_index 避免 externalId 碰撞）。 */
  agyStepOccurrence?: Map<number, number>
  /** 正在抑制内部 `[BIU Handoff]` 跨引擎握手回合（避免污染 Web 时间线，仍保留 remoteSessionId 落盘）。 */
  suppressHandoffTurn?: boolean
  /** Gemini：已抑制的握手回复 message.id，防止尾部重扫时被重新放出。 */
  suppressedHandoffMessageIds?: Set<string>
}

function isBiuHandoffText(text: string): boolean {
  return text.trimStart().startsWith(BIU_TERMINAL_HANDOFF_MARKER)
}

export function createParseContext(maxToolDetailChars = 8000): TranscriptParseContext {
  return { toolNames: new Map(), maxToolDetailChars }
}

const TRUNCATED_SUFFIX = '… (truncated)'

function capDetail(text: string, max: number): string {
  if (max > 0 && text.length > max) return text.slice(0, max) + TRUNCATED_SUFFIX
  return text
}

function sha(text: string): string {
  return createHash('sha1').update(text).digest('hex').slice(0, 16)
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

function asNonNegNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined
}

function buildUsage(
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens = 0,
  totalTokens?: number,
): CliSyncUsage | undefined {
  if (inputTokens <= 0 && outputTokens <= 0) return undefined
  const total = totalTokens && totalTokens > 0 ? totalTokens : inputTokens + outputTokens
  return {
    inputTokens,
    outputTokens,
    totalTokens: total,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
  }
}

function stringifyArgs(v: unknown): string {
  if (typeof v === 'string') return v
  try {
    return JSON.stringify(v ?? {})
  } catch {
    return '{}'
  }
}

function blocksToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const b of content) {
    if (typeof b === 'string') {
      parts.push(b)
      continue
    }
    const r = asRecord(b)
    if (!r) continue
    const t = asString(r.text)
    if (t && (r.type === undefined || r.type === 'text' || r.type === 'input_text' || r.type === 'output_text')) parts.push(t)
  }
  return parts.join('\n')
}

function parseJsonLine(line: unknown): Record<string, unknown> | undefined {
  if (typeof line === 'string') {
    const trimmed = line.trim()
    if (!trimmed) return undefined
    try {
      return asRecord(JSON.parse(trimmed))
    } catch {
      return undefined
    }
  }
  return asRecord(line)
}

/** Claude Code 的项目目录编码：所有非字母数字字符替换为 `-`。 */
export function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-')
}

const CLAUDE_NOISE_PREFIXES = ['<command-name>', '<command-message>', '<local-command-', '<system-reminder>', 'Caveat: The messages below']
const CLAUDE_INTERRUPT_RE = /^\[Request interrupted by user\b/i
const CLAUDE_TERMINAL_STOP_REASONS = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal'])

function isClaudeNoiseText(text: string): boolean {
  const t = text.trimStart()
  return CLAUDE_NOISE_PREFIXES.some((p) => t.startsWith(p))
}

function isClaudeInterruptText(text: string): boolean {
  return CLAUDE_INTERRUPT_RE.test(text.trim())
}

function toolResultDetail(content: unknown, max: number): string {
  let text = ''
  if (typeof content === 'string') text = content
  else if (Array.isArray(content)) {
    text = content
      .map((b) => {
        const r = asRecord(b)
        if (r && typeof r.text === 'string') return r.text
        if (typeof b === 'string') return b
        return r ? stringifyArgs(r) : ''
      })
      .filter(Boolean)
      .join('\n')
  } else if (content != null) text = stringifyArgs(content)
  return capDetail(text, max)
}

/** 解析一行 Claude Code transcript（.jsonl）；无 ctx 时为无状态，turn/end 立即产出。 */
export function parseClaudeTranscriptLine(line: unknown, ctx?: TranscriptParseContext): CliSyncSessionEventInput[] {
  const rec = parseJsonLine(line)
  const stateful = Boolean(ctx)
  const c = ctx ?? createParseContext()
  const out: CliSyncSessionEventInput[] = []
  if (!rec) return out

  const type = asString(rec.type)
  const sid = asString(rec.sessionId)
  if (sid && !c.sessionId) c.sessionId = sid
  if (type !== 'user' && type !== 'assistant') return out
  if (rec.isSidechain === true) return out

  const message = asRecord(rec.message)
  const uuid = asString(rec.uuid) ?? `h${sha(typeof line === 'string' ? line : JSON.stringify(rec))}`
  const messageId = asString(message?.id)
  const content = message?.content

  // 先结算上一条待确认的 turn/end
  const continuesSameMessage =
    type === 'assistant' &&
    !!c.pendingTurnEnd?.messageId &&
    c.pendingTurnEnd.messageId === messageId &&
    Array.isArray(content) &&
    content.some((b) => asRecord(b)?.type === 'tool_use')
  if (c.pendingTurnEnd) {
    if (!continuesSameMessage) out.push({ type: 'turn/end', reason: 'end_turn', externalId: c.pendingTurnEnd.externalId })
    c.pendingTurnEnd = undefined
  }

  if (type === 'user') {
    if (rec.isMeta === true) return out
    if (typeof content === 'string') {
      if (isClaudeInterruptText(content)) {
        out.push({ type: 'turn/end', reason: 'cancelled', externalId: `claude:interrupted:${uuid}:0` })
        return out
      }
      if (content.trim() && !isClaudeNoiseText(content)) out.push({ type: 'user/message', text: content, externalId: `claude:${uuid}:0` })
      return out
    }
    if (!Array.isArray(content)) return out
    let sawInterrupt = false
    let sawUserText = false
    let interruptIdx = -1
    content.forEach((b, i) => {
      const block = asRecord(b)
      if (!block) return
      if (block.type === 'text') {
        const t = asString(block.text)
        if (t && isClaudeInterruptText(t)) {
          sawInterrupt = true
          if (interruptIdx < 0) interruptIdx = i
        } else if (t && t.trim() && !isClaudeNoiseText(t)) {
          sawUserText = true
          out.push({ type: 'user/message', text: t, externalId: `claude:${uuid}:${i}` })
        }
      } else if (block.type === 'tool_result') {
        const id = asString(block.tool_use_id) ?? `${uuid}:${i}`
        const detail = toolResultDetail(block.content, c.maxToolDetailChars)
        out.push({
          type: 'tool/result',
          id,
          name: c.toolNames.get(id) ?? 'tool',
          ok: block.is_error !== true,
          detail,
          externalId: `claude:tool_result:${id}`,
        })
        if (block.is_error === true && isClaudeInterruptText(detail)) {
          sawInterrupt = true
          if (interruptIdx < 0) interruptIdx = i
        }
      }
    })
    if (sawInterrupt && !sawUserText) {
      out.push({ type: 'turn/end', reason: 'cancelled', externalId: `claude:interrupted:${uuid}:${interruptIdx}` })
    }
    return out
  }

  // assistant
  const rawUsage = asRecord(message?.usage)
  const claudeUsage = rawUsage
    ? (() => {
        const rawInput = asNonNegNumber(rawUsage.input_tokens) ?? 0
        const cacheRead = asNonNegNumber(rawUsage.cache_read_input_tokens) ?? 0
        const cacheCreate = asNonNegNumber(rawUsage.cache_creation_input_tokens) ?? 0
        const output = asNonNegNumber(rawUsage.output_tokens) ?? 0
        return buildUsage(rawInput + cacheRead + cacheCreate, output, cacheRead)
      })()
    : undefined
  const takeClaudeUsage = (): CliSyncUsage | undefined => {
    if (!claudeUsage) return undefined
    if (messageId) {
      const counted = (c.countedUsageMessageIds ??= new Set())
      if (counted.has(messageId)) return undefined
      counted.add(messageId)
    }
    return claudeUsage
  }

  if (!Array.isArray(content)) {
    const t = asString(content)
    if (t && t.trim()) {
      const usage = takeClaudeUsage()
      out.push({ type: 'assistant/message', text: t, ...(usage ? { usage } : {}), externalId: `claude:${uuid}:0` })
    }
    return out
  }
  let lastAssistantIdx = -1
  let hasToolUse = false
  const toolCalls: Array<{ id: string; name: string; arguments: string }> = []
  content.forEach((b, i) => {
    const block = asRecord(b)
    if (!block) return
    if (block.type === 'thinking') {
      const t = asString(block.thinking) ?? asString(block.text)
      if (t && t.trim()) {
        out.push({ type: 'assistant/chunk', channel: 'reasoning', text: t.trim(), externalId: `claude:${uuid}:${i}:think` })
      }
    } else if (block.type === 'text') {
      const t = asString(block.text)
      if (t && t.trim()) {
        lastAssistantIdx = out.length
        out.push({ type: 'assistant/message', text: t, externalId: `claude:${uuid}:${i}` })
      }
    } else if (block.type === 'tool_use') {
      hasToolUse = true
      const id = asString(block.id) ?? `${uuid}:${i}`
      const name = asString(block.name) ?? 'tool'
      const args = stringifyArgs(block.input)
      c.toolNames.set(id, name)
      toolCalls.push({ id, name, arguments: args })
      out.push({ type: 'tool/call', id, name, arguments: args, externalId: `claude:tool_use:${id}` })
    }
  })
  const hasText = lastAssistantIdx >= 0
  if (hasText) {
    const usage = takeClaudeUsage()
    if (usage) out[lastAssistantIdx] = { ...out[lastAssistantIdx]!, usage }
  } else if (hasToolUse) {
    const usage = takeClaudeUsage()
    if (usage) {
      out.push({ type: 'assistant/message', text: '', tool_calls: toolCalls, usage, externalId: `claude:${uuid}:usage` })
    }
  }
  const stopReason = asString(message?.stop_reason)
  if (hasText && !hasToolUse && stopReason !== 'tool_use') {
    const externalId = `claude:turnend:${uuid}`
    if (!stateful || (stopReason && CLAUDE_TERMINAL_STOP_REASONS.has(stopReason))) {
      out.push({ type: 'turn/end', reason: 'end_turn', externalId })
    } else {
      c.pendingTurnEnd = { externalId, ...(messageId ? { messageId } : {}) }
    }
  }
  return out
}

/** 强制结算 Claude 待确认的 turn/end（空闲 / Stop hook / 关闭终端时）。 */
export function flushPendingTurnEnd(ctx: TranscriptParseContext): CliSyncSessionEventInput[] {
  if (!ctx.pendingTurnEnd) return []
  const ev: CliSyncSessionEventInput = { type: 'turn/end', reason: 'end_turn', externalId: ctx.pendingTurnEnd.externalId }
  ctx.pendingTurnEnd = undefined
  return [ev]
}

const CODEX_NOISE_PREFIXES = ['<environment_context>', '<user_instructions>', '<INSTRUCTIONS>', '# AGENTS.md', '<user_action>']

function isCodexNoiseText(text: string): boolean {
  const t = text.trimStart()
  return CODEX_NOISE_PREFIXES.some((p) => t.startsWith(p))
}

function isCodexTurnAbortedText(text: string): boolean {
  return text.trimStart().startsWith('<turn_aborted>')
}

function codexOutputText(output: unknown, max: number): { detail: string; ok: boolean } {
  let ok = true
  let text = ''
  if (typeof output === 'string') {
    text = output
    const t = output.trim()
    if (t.startsWith('{')) {
      try {
        const obj = asRecord(JSON.parse(t))
        if (obj && typeof obj.output === 'string') {
          text = obj.output
          const meta = asRecord(obj.metadata)
          if (typeof meta?.exit_code === 'number') ok = meta.exit_code === 0
        }
      } catch {
        /* keep raw */
      }
    }
  } else if (output != null) {
    const r = asRecord(output)
    text = typeof r?.content === 'string' ? r.content : stringifyArgs(output)
    if (r?.success === false) ok = false
  }
  return { detail: capDetail(text, max), ok }
}

/** 解析一行 Codex CLI rollout（.jsonl）。 */
export function parseCodexTranscriptLine(line: unknown, ctx?: TranscriptParseContext): CliSyncSessionEventInput[] {
  const rec = parseJsonLine(line)
  const c = ctx ?? createParseContext()
  const out: CliSyncSessionEventInput[] = []
  if (!rec) return out
  const type = asString(rec.type)
  const payload = asRecord(rec.payload)
  const ts = asString(rec.timestamp) ?? ''
  if (!payload) return out

  const pushMessage = (role: 'user' | 'assistant', text: string) => {
    if (!text.trim()) return
    if (role === 'user' && isCodexTurnAbortedText(text)) {
      if (c.suppressHandoffTurn) {
        c.suppressHandoffTurn = false
        c.codexPendingUsage = undefined
        return
      }
      c.codexPendingUsage = undefined
      out.push({ type: 'turn/end', reason: 'cancelled', externalId: `codex:aborted:${ts}:${sha(text)}` })
      return
    }
    if (role === 'user' && isCodexNoiseText(text)) return
    if (role === 'user') {
      if (isBiuHandoffText(text)) {
        c.suppressHandoffTurn = true
        return
      }
      c.suppressHandoffTurn = false
    } else if (c.suppressHandoffTurn) {
      c.codexPendingUsage = undefined
      return
    }
    const key = `${role}:${text}`
    if (c.lastMessageKey === key) return
    c.lastMessageKey = key
    const usage = role === 'assistant' ? c.codexPendingUsage : undefined
    if (role === 'assistant') c.codexPendingUsage = undefined
    out.push({
      type: role === 'user' ? 'user/message' : 'assistant/message',
      text,
      ...(usage ? { usage } : {}),
      externalId: `codex:${role}:${ts}:${sha(text)}`,
    })
  }

  if (type === 'session_meta') {
    const id = asString(payload.id)
    if (id && !c.sessionId) c.sessionId = id
    return out
  }

  if (type === 'response_item') {
    const itemType = asString(payload.type)
    if (itemType === 'message') {
      const role = asString(payload.role)
      if (role === 'user' || role === 'assistant') pushMessage(role, blocksToText(payload.content))
    } else if (c.suppressHandoffTurn) {
      return out
    } else if (itemType === 'reasoning') {
      const summary = Array.isArray(payload.summary) ? (payload.summary as unknown[]) : []
      const text = summary
        .map((s) => asString(asRecord(s)?.text) ?? '')
        .filter(Boolean)
        .join('\n')
        .trim()
      if (text) out.push({ type: 'assistant/chunk', channel: 'reasoning', text, externalId: `codex:think:${ts}:${sha(text)}` })
    } else if (itemType === 'function_call' || itemType === 'custom_tool_call') {
      const id = asString(payload.call_id) ?? asString(payload.id) ?? `${ts}:${sha(stringifyArgs(payload))}`
      const name = asString(payload.name) ?? 'tool'
      const args = stringifyArgs(payload.arguments ?? payload.input)
      c.toolNames.set(id, name)
      const usage = c.codexPendingUsage
      c.codexPendingUsage = undefined
      out.push({
        type: 'assistant/message',
        text: '',
        tool_calls: [{ id, name, arguments: args }],
        ...(usage ? { usage } : {}),
        externalId: `codex:callmsg:${id}`,
      })
      out.push({
        type: 'tool/call',
        id,
        name,
        arguments: args,
        externalId: `codex:call:${id}`,
      })
    } else if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
      const id = asString(payload.call_id) ?? asString(payload.id) ?? `${ts}:${sha(stringifyArgs(payload))}`
      const { detail, ok } = codexOutputText(payload.output, c.maxToolDetailChars)
      out.push({ type: 'tool/result', id, name: c.toolNames.get(id) ?? 'tool', ok, detail, externalId: `codex:out:${id}` })
    }
    return out
  }

  if (type === 'event_msg') {
    const evType = asString(payload.type)
    if (evType === 'user_message') pushMessage('user', asString(payload.message) ?? '')
    else if (evType === 'agent_message') pushMessage('assistant', asString(payload.message) ?? '')
    else if (evType === 'token_count') {
      const info = asRecord(payload.info)
      const u = asRecord(info?.last_token_usage)
      if (u) {
        const input = asNonNegNumber(u.input_tokens) ?? 0
        const cacheRead = asNonNegNumber(u.cached_input_tokens) ?? 0
        const output = asNonNegNumber(u.output_tokens) ?? 0
        const total = asNonNegNumber(u.total_tokens)
        c.codexPendingUsage = buildUsage(input, output, cacheRead, total)
      }
    } else if (evType === 'task_complete') {
      if (c.suppressHandoffTurn) {
        c.suppressHandoffTurn = false
        c.codexPendingUsage = undefined
        return out
      }
      const turnId = asString(payload.turn_id) ?? ts
      out.push({ type: 'turn/end', reason: 'end_turn', externalId: `codex:turnend:${turnId}` })
    } else if (evType === 'turn_aborted') {
      if (c.suppressHandoffTurn) {
        c.suppressHandoffTurn = false
        c.codexPendingUsage = undefined
        return out
      }
      c.codexPendingUsage = undefined
      const turnId = asString(payload.turn_id) ?? ts
      out.push({ type: 'turn/end', reason: 'cancelled', externalId: `codex:turnaborted:${turnId}` })
    }
  }
  return out
}

/** 解析 Gemini CLI chat JSON（整份文件）中 messages[from..]。 */
export function parseGeminiTranscript(
  json: unknown,
  fromIndex: number,
  ctx?: TranscriptParseContext,
): { events: CliSyncSessionEventInput[]; messageCount: number; sessionId?: string } {
  const c = ctx ?? createParseContext()
  const root = asRecord(json)
  const messages = Array.isArray(root?.messages) ? (root!.messages as unknown[]) : []
  const sessionId = asString(root?.sessionId)
  const events: CliSyncSessionEventInput[] = []
  for (let i = Math.max(0, fromIndex); i < messages.length; i++) {
    const m = asRecord(messages[i])
    if (!m) continue
    const mid = asString(m.id) ?? `idx${i}:${sha(JSON.stringify(m))}`
    const kind = asString(m.type) ?? asString(m.role)
    const text = blocksToText(m.content) || (typeof m.displayContent === 'string' ? m.displayContent : '')
    if (kind === 'user') {
      if (text.trim()) {
        if (isBiuHandoffText(text)) {
          c.suppressHandoffTurn = true
        } else {
          c.suppressHandoffTurn = false
          events.push({ type: 'user/message', text, externalId: `gemini:${mid}` })
        }
      }
    } else if (kind === 'gemini' || kind === 'assistant' || kind === 'model') {
      const calls = Array.isArray(m.toolCalls) ? (m.toolCalls as unknown[]) : []
      if (c.suppressedHandoffMessageIds?.has(mid)) {
        continue
      }
      if (c.suppressHandoffTurn) {
        ;(c.suppressedHandoffMessageIds ??= new Set()).add(mid)
        if (text.trim() && calls.length === 0) c.suppressHandoffTurn = false
        continue
      }
      const thoughts = Array.isArray(m.thoughts) ? (m.thoughts as unknown[]) : []
      const thoughtText = thoughts
        .map((th) => {
          const r = asRecord(th)
          if (!r) return typeof th === 'string' ? th : ''
          const subj = asString(r.subject)?.trim()
          const desc = asString(r.description)?.trim()
          return subj && desc ? `${subj}\n${desc}` : (desc || subj || '')
        })
        .filter(Boolean)
        .join('\n\n')
      if (thoughtText) {
        events.push({ type: 'assistant/chunk', channel: 'reasoning', text: thoughtText, externalId: `gemini:${mid}:think` })
      }
      const rawTok = asRecord(m.tokens)
      const geminiUsage = rawTok
        ? buildUsage(
            asNonNegNumber(rawTok.input) ?? 0,
            asNonNegNumber(rawTok.output) ?? 0,
            asNonNegNumber(rawTok.cached) ?? 0,
            asNonNegNumber(rawTok.total),
          )
        : undefined
      const mappedCalls: Array<{ id: string; name: string; arguments: string }> = []
      const toolEvents: CliSyncSessionEventInput[] = []
      for (const call of calls) {
        const cr = asRecord(call)
        if (!cr) continue
        const id = asString(cr.id) ?? `${mid}:${sha(JSON.stringify(cr))}`
        const name = asString(cr.name) ?? 'tool'
        const args = stringifyArgs(cr.args)
        c.toolNames.set(id, name)
        mappedCalls.push({ id, name, arguments: args })
        toolEvents.push({ type: 'tool/call', id, name, arguments: args, externalId: `gemini:call:${id}` })
        if (cr.result !== undefined || cr.status !== undefined) {
          const status = asString(cr.status)
          if (cr.result !== undefined || status === 'error' || status === 'cancelled' || status === 'success') {
            toolEvents.push({
              type: 'tool/result',
              id,
              name,
              ok: status !== 'error' && status !== 'cancelled',
              detail: geminiResultDetail(cr, c.maxToolDetailChars),
              externalId: `gemini:out:${id}`,
            })
          }
        }
      }
      if (text.trim() || mappedCalls.length > 0) {
        events.push({
          type: 'assistant/message',
          text: text.trim() ? text : '',
          ...(mappedCalls.length > 0 ? { tool_calls: mappedCalls } : {}),
          ...(geminiUsage ? { usage: geminiUsage } : {}),
          externalId: text.trim() ? `gemini:${mid}` : `gemini:${mid}:tools`,
        })
      }
      events.push(...toolEvents)
      if (text.trim() && calls.length === 0) events.push({ type: 'turn/end', reason: 'end_turn', externalId: `gemini:turnend:${mid}` })
    }
  }
  return { events, messageCount: messages.length, ...(sessionId ? { sessionId } : {}) }
}

function geminiResultDetail(call: Record<string, unknown>, max: number): string {
  const pieces: string[] = []
  const results = Array.isArray(call.result) ? (call.result as unknown[]) : call.result != null ? [call.result] : []
  for (const r of results) {
    const fr = asRecord(asRecord(r)?.functionResponse)
    const resp = asRecord(fr?.response)
    if (resp) pieces.push(typeof resp.output === 'string' ? resp.output : stringifyArgs(resp))
    else if (typeof r === 'string') pieces.push(r)
  }
  if (pieces.length === 0 && typeof call.resultDisplay === 'string') pieces.push(call.resultDisplay)
  return capDetail(pieces.join('\n'), max)
}

// ───────────────────────── Antigravity CLI (agy) ─────────────────────────

const AGY_USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/
const AGY_BIU_HEADER_RE = /^\[BIU Workbench\][\s\S]*?\n[ \t]*\n/
const AGY_LIVE_CONTEXT_MARKERS = ['\n\n当前界面（发送时的动态画面', '\n\nCurrent UI']
const AGY_META_LINE_RE = /^(?:[ \t]*(?:Created At|Completed At):[^\n]*(?:\n|$))+/

/** 清理 BIU 自己的包装（头部 `[BIU Workbench] …` 段 + 尾部实时界面上下文），还原用户真实 prompt。 */
export function cleanAgyUserText(raw: string): string {
  let text = raw
  const m = AGY_USER_REQUEST_RE.exec(text)
  text = m ? m[1]! : text
  text = text.trim()
  if (text.startsWith('[BIU Workbench]')) {
    const stripped = text.replace(AGY_BIU_HEADER_RE, '')
    // 整段都是头部（没有空行分隔）时保持原样，避免吞掉用户文本
    if (stripped !== text) text = stripped
  }
  let cut = -1
  for (const marker of AGY_LIVE_CONTEXT_MARKERS) {
    const idx = text.indexOf(marker)
    if (idx >= 0 && (cut < 0 || idx < cut)) cut = idx
  }
  if (cut >= 0) text = text.slice(0, cut)
  return text.trim()
}

const AGY_IN_FLIGHT_STATUSES = new Set(['RUNNING', 'PENDING', 'GENERATING', 'IN_PROGRESS', 'STARTED'])
const AGY_CANCELLED_STATUSES = new Set(['CANCELED', 'CANCELLED', 'INTERRUPTED', 'ABORTED'])
const AGY_ERROR_STATUSES = new Set(['ERROR', 'FAILED'])
const AGY_LOCAL_SLASH_COMMANDS = new Set([
  '/config',
  '/help',
  '/clear',
  '/model',
  '/exit',
  '/permissions',
  '/status',
  '/settings',
])

export function isAgyLocalSlashCommand(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return false
  const cmd = trimmed.split(/\s+/)[0]?.toLowerCase() ?? ''
  return AGY_LOCAL_SLASH_COMMANDS.has(cmd)
}

function agyTerminalCloseReason(status?: string): 'cancelled' | 'error' | null {
  if (!status) return null
  const upper = status.trim().toUpperCase()
  if (AGY_CANCELLED_STATUSES.has(upper)) return 'cancelled'
  if (AGY_ERROR_STATUSES.has(upper)) return 'error'
  return null
}

/** 解析一行 Antigravity CLI（agy）`.system_generated/logs/transcript.jsonl`。sessionId 取自 ctx.sessionId。 */
export function parseAgyTranscriptLine(line: unknown, ctx?: TranscriptParseContext): CliSyncSessionEventInput[] {
  const rec = parseJsonLine(line)
  const c = ctx ?? createParseContext()
  const out: CliSyncSessionEventInput[] = []
  if (!rec) return out
  const type = asString(rec.type)
  const source = asString(rec.source)
  const status = asString(rec.status)
  const upperStatus = status?.toUpperCase()
  if (upperStatus && AGY_IN_FLIGHT_STATUSES.has(upperStatus)) return out
  const terminalCloseReason = agyTerminalCloseReason(status)
  const stepRaw = rec.step_index
  const step = typeof stepRaw === 'number' ? stepRaw : Number(stepRaw)
  if (!Number.isFinite(step)) return out
  const sid = c.sessionId ?? 'unknown'
  const occMap = (c.agyStepOccurrence ??= new Map<number, number>())
  const occ = (occMap.get(step) ?? 0) + 1
  occMap.set(step, occ)
  const prefix = occ > 1 ? `agy:${sid}:${step}:dup${occ}` : `agy:${sid}:${step}`

  if (type === 'ERROR_MESSAGE') {
    if (c.suppressHandoffTurn) {
      c.suppressHandoffTurn = false
      return out
    }
    out.push({ type: 'turn/end', reason: 'error', externalId: `${prefix}:err-end` })
    return out
  }
  if (type === 'SYSTEM_MESSAGE' || source === 'SYSTEM') return out
  const content = asString(rec.content)
  const pending = (c.agyPendingTools ??= [])

  if (type === 'USER_INPUT') {
    if (terminalCloseReason) {
      if (c.suppressHandoffTurn) {
        c.suppressHandoffTurn = false
        return out
      }
      out.push({ type: 'turn/end', reason: terminalCloseReason, externalId: `${prefix}:end` })
      return out
    }
    if (content === undefined) return out
    const text = cleanAgyUserText(content)
    if (text) {
      if (isAgyLocalSlashCommand(text)) return out
      if (isBiuHandoffText(text)) {
        c.suppressHandoffTurn = true
      } else {
        c.suppressHandoffTurn = false
        out.push({ type: 'user/message', text, externalId: `${prefix}:user` })
      }
    }
    return out
  }

  if (type === 'PLANNER_RESPONSE') {
    const calls = Array.isArray(rec.tool_calls) ? (rec.tool_calls as unknown[]) : []
    const isCancelled = Boolean(upperStatus && AGY_CANCELLED_STATUSES.has(upperStatus))
    const isError = Boolean(upperStatus && AGY_ERROR_STATUSES.has(upperStatus))
    if (c.suppressHandoffTurn) {
      if (terminalCloseReason || (calls.length === 0 && content && content.trim())) {
        c.suppressHandoffTurn = false
      }
      return out
    }
    const thinking = asString(rec.thinking)?.trim()
    if (thinking) {
      out.push({ type: 'assistant/chunk', channel: 'reasoning', text: thinking, externalId: `${prefix}:think` })
    }
    if (isCancelled) {
      if (content && content.trim()) {
        out.push({ type: 'assistant/message', text: content, externalId: `${prefix}:assistant` })
      }
      out.push({ type: 'turn/end', reason: 'cancelled', externalId: `${prefix}:end` })
      return out
    }
    if (isError) {
      if (content && content.trim()) {
        out.push({ type: 'assistant/message', text: content, externalId: `${prefix}:assistant` })
      }
      out.push({ type: 'turn/end', reason: 'error', externalId: `${prefix}:end` })
      return out
    }
    const rawInput = asNonNegNumber(rec.input_tokens) ?? 0
    const cacheRead = asNonNegNumber(rec.cache_read_tokens) ?? 0
    const output = asNonNegNumber(rec.output_tokens) ?? 0
    const usage = buildUsage(rawInput + cacheRead, output, cacheRead)

    const mappedCalls: Array<{ id: string; name: string; arguments: string }> = []
    calls.forEach((call, i) => {
      const cr = asRecord(call)
      if (!cr) return
      const id = `agy-${step}-${i}`
      const name = asString(cr.name) ?? 'tool'
      const args = JSON.stringify(cr.args ?? {})
      pending.push({ id, name })
      mappedCalls.push({ id, name, arguments: args })
      out.push({ type: 'tool/call', id, name, arguments: args, externalId: `${prefix}:tc:${i}` })
    })
    if (content && content.trim()) {
      out.push({ type: 'assistant/message', text: content, ...(usage ? { usage } : {}), externalId: `${prefix}:assistant` })
    } else if (mappedCalls.length > 0 && usage) {
      out.push({ type: 'assistant/message', text: '', tool_calls: mappedCalls, usage, externalId: `${prefix}:usage` })
    }
    if (terminalCloseReason) {
      out.push({ type: 'turn/end', reason: terminalCloseReason, externalId: `${prefix}:end` })
    } else {
      const hasSwarmWait = mappedCalls.some((tc) => tc.name === 'swarm_wait')
      if (!hasSwarmWait && calls.length === 0) {
        out.push({ type: 'turn/end', reason: 'complete', externalId: `${prefix}:end` })
      }
    }
    return out
  }

  if (type === 'GENERIC' && source !== 'USER_EXPLICIT') {
    if (c.suppressHandoffTurn) {
      if (terminalCloseReason) c.suppressHandoffTurn = false
      return out
    }
    const body = (content ?? '').replace(AGY_META_LINE_RE, '').replace(/^\s*\n/, '')
    const next = pending.shift()
    const exit = rec.exit_code
    const statusFailed = Boolean(
      terminalCloseReason || upperStatus === 'INVALID',
    )
    if (next || body.trim() || !terminalCloseReason) {
      out.push({
        type: 'tool/result',
        id: next?.id ?? `agy-res-${step}`,
        name: next?.name ?? 'tool',
        ok: !statusFailed && (exit === undefined || exit === null || exit === 0),
        detail: capDetail(body, c.maxToolDetailChars),
        externalId: `${prefix}:tr`,
      })
    }
    if (terminalCloseReason) {
      out.push({ type: 'turn/end', reason: terminalCloseReason, externalId: `${prefix}:end` })
    }
    return out
  }

  if (terminalCloseReason) {
    if (c.suppressHandoffTurn) {
      c.suppressHandoffTurn = false
      return out
    }
    out.push({ type: 'turn/end', reason: terminalCloseReason, externalId: `${prefix}:end` })
  }
  return out
}

// ───────────────────────── Manager ─────────────────────────

type Provider = 'claude' | 'codex' | 'gemini' | 'agy'

/** 把终端 cliId 归一为同步 provider id；不支持的返回 undefined。 */
export function normalizeSyncCliId(cliId: string | undefined): Provider | undefined {
  const raw = String(cliId ?? '').trim().toLowerCase()
  if (raw === 'claude' || raw === 'claude-code') return 'claude'
  if (raw === 'codex') return 'codex'
  if (raw === 'gemini') return 'gemini'
  if (raw === 'agy' || raw === 'antigravity' || raw === 'antigravity-cli') return 'agy'
  return undefined
}

function providerForCli(cliId: string | undefined): Provider | undefined {
  return normalizeSyncCliId(cliId)
}

const AGY_DIR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const AGY_TRANSCRIPT_REL = ['.system_generated', 'logs', 'transcript.jsonl']

const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i
const DEFAULT_POLL_MS = 1200
const DEFAULT_MAX_SEEN_PER_AGENT = 10_000
const DEFAULT_UNREGISTERED_HOOK_TTL_MS = 10 * 60 * 1000
const STOP_EVENTS = new Set(['stop', 'sessionend', 'subagentstop', 'agent-turn-complete', 'agentturncomplete'])

/** Coalesce adjacent tool-only assistant/message + tool/call pairs in a batch so parallel tool calls share one assistant/message. */
function coalesceBatchToolCalls(events: CliSyncSessionEventInput[]): {
  events: CliSyncSessionEventInput[]
  mergedExternalIds: Map<CliSyncSessionEventInput, string[]>
} {
  const out: CliSyncSessionEventInput[] = []
  const mergedExternalIds = new Map<CliSyncSessionEventInput, string[]>()
  let i = 0
  while (i < events.length) {
    const cur = events[i]!
    if (cur.type === 'assistant/message' && !cur.text && cur.tool_calls && cur.tool_calls.length > 0) {
      const combinedToolCalls = [...cur.tool_calls]
      const extraIds: string[] = []
      let usage = cur.usage
      const collectedCalls: CliSyncSessionEventInput[] = []
      let j = i + 1
      while (j < events.length) {
        const next = events[j]!
        if (next.type === 'tool/call') {
          collectedCalls.push(next)
          j++
          continue
        }
        if (next.type === 'assistant/message' && !next.text && next.tool_calls && next.tool_calls.length > 0) {
          combinedToolCalls.push(...next.tool_calls)
          if (next.externalId) extraIds.push(next.externalId)
          if (next.usage && !usage) usage = next.usage
          j++
          continue
        }
        break
      }
      if (extraIds.length > 0) {
        const merged: CliSyncSessionEventInput = {
          ...cur,
          tool_calls: combinedToolCalls,
          ...(usage ? { usage } : {}),
        }
        mergedExternalIds.set(merged, extraIds)
        out.push(merged, ...collectedCalls)
        i = j
        continue
      }
    }
    out.push(cur)
    i++
  }
  return { events: out, mergedExternalIds }
}

interface GeminiCursor {
  mtimeMs: number
  size: number
  messageCount: number
}

interface OpenTurnState {
  turn: number
  step: number
  stepOpen: boolean
  sawToolResultInStep: boolean
}

interface SyncState {
  terminalSessionId: string
  agentId: string
  cliId: string
  provider: Provider | undefined
  cwd: string
  ctx: CliSyncContext
  startedAt: number
  lastActivityAt: number
  lastTranscriptEventAt: number
  lastTranscriptFileSize?: number
  registered: boolean
  remoteSessionId?: string
  filePath?: string
  cursor: JsonlCursor
  gemini: GeminiCursor
  baseline: Set<string>
  parse: TranscriptParseContext
  seededOffset: number
  needsPrescan: boolean
  persistedSid?: string
  persistedSeq?: number
  lastSeq?: number
  lastAppendedType?: string
  openTurn?: OpenTurnState
  turnCounter?: number
  ptySignalState?: PtySignalState
  ptySignalAt?: number
  ptySignalSource?: PtySignalSource
  lastPtyOutputAt: number
  lastPtyInterruptAt: number
  ptyHasActiveSpinner: boolean
  ptyHasActiveBackgroundWorkers: boolean
  backgroundBusyHold: boolean
  deferredBackgroundTurnEnd?: { reason: string; externalId?: string }
  lastCommittedCursor?: CommittedCursorInfo
  timer?: ReturnType<typeof setInterval>
  silenceFallbackTimer?: ReturnType<typeof setTimeout>
  chain: Promise<unknown>
  inflight: number
}

export class TerminalCliSyncManager {
  private readonly sink: CliTranscriptSyncSink
  private readonly pollIntervalMs: number
  private readonly homeDir: string
  private readonly maxToolDetailChars: number
  private readonly maxSeenPerAgent: number
  private readonly unregisteredHookTtlMs: number
  private readonly silenceFallbackMs: number
  private readonly staleTurnTimeoutMs: number
  private readonly now: () => number
  private readonly onCursorCommitted?: TerminalCliSyncManagerOptions['onCursorCommitted']
  private readonly states = new Map<string, SyncState>()
  private readonly seenByAgent = new Map<string, Set<string>>()
  private readonly seededAgents = new Set<string>()
  private readonly claimedFiles = new Map<string, string>()

  constructor(sink: CliTranscriptSyncSink, options?: TerminalCliSyncManagerOptions) {
    this.sink = sink
    this.pollIntervalMs = Math.max(250, options?.pollIntervalMs ?? DEFAULT_POLL_MS)
    this.homeDir = options?.homeDir ?? homedir()
    this.maxToolDetailChars = options?.maxToolDetailChars ?? 8000
    this.maxSeenPerAgent = Math.max(1, options?.maxSeenPerAgent ?? DEFAULT_MAX_SEEN_PER_AGENT)
    this.unregisteredHookTtlMs = Math.max(1, options?.unregisteredHookTtlMs ?? DEFAULT_UNREGISTERED_HOOK_TTL_MS)
    this.silenceFallbackMs = Math.max(0, options?.silenceFallbackMs ?? SILENCE_FALLBACK_MS)
    this.staleTurnTimeoutMs = Math.max(0, options?.staleTurnTimeoutMs ?? DEFAULT_STALE_TURN_TIMEOUT_MS)
    this.now = options?.now ?? Date.now
    this.onCursorCommitted = options?.onCursorCommitted
  }

  registerTerminal(input: RegisterTerminalSyncInput): void {
    const existing = this.states.get(input.terminalSessionId)
    if (existing) this.dropState(existing)
    const provider = providerForCli(input.cliId)
    const state = this.newState({
      terminalSessionId: input.terminalSessionId,
      agentId: input.agentId,
      cliId: input.cliId,
      provider,
      cwd: input.cwd,
      ctx: { accountId: input.accountId, workspaceId: input.workspaceId },
      registered: true,
      startedAt: input.startedAt,
    })
    this.states.set(input.terminalSessionId, state)
    if (!provider) return

    try {
      // Always snapshot pre-existing transcript files so an idle reattached terminal never hijacks
      // unrelated brain directories modified after `startedAt`.
      state.baseline = this.snapshotFiles(state, false)
    } catch {
      /* ignore */
    }
    const sid = input.initialRemoteSessionId?.trim()
    const explicitFile = input.initialFilePath?.trim()
    const savedOffset =
      typeof input.initialByteOffset === 'number' &&
      Number.isFinite(input.initialByteOffset) &&
      input.initialByteOffset >= 0
        ? Math.floor(input.initialByteOffset)
        : undefined
    const savedIno =
      typeof input.initialIno === 'number' && Number.isFinite(input.initialIno) && input.initialIno > 0
        ? Math.floor(input.initialIno)
        : undefined
    const savedMessageCount =
      typeof input.initialMessageCount === 'number' &&
      Number.isFinite(input.initialMessageCount) &&
      input.initialMessageCount >= 0
        ? Math.floor(input.initialMessageCount)
        : undefined
    const targetFile =
      (explicitFile && existsSync(explicitFile) ? explicitFile : undefined) ??
      (sid ? this.locateSessionFile(state, sid) : undefined)
    if (sid) {
      state.remoteSessionId = sid
      state.persistedSid = sid
    }
    if (targetFile) {
      try {
        const st = statSync(targetFile)
        state.filePath = targetFile
        state.lastTranscriptFileSize = st.size
        if (!state.remoteSessionId) {
          const derivedSid = this.sessionIdFromFile(provider, targetFile)
          if (derivedSid) {
            state.remoteSessionId = derivedSid
            state.persistedSid = derivedSid
          }
        }
        if (provider === 'gemini') {
          state.cursor = { byteOffset: st.size, ...(st.ino ? { ino: st.ino } : {}) }
          state.gemini = { mtimeMs: 0, size: 0, messageCount: savedMessageCount ?? 0 }
          state.seededOffset = 0
          state.needsPrescan = false
        } else {
          // If a saved cursor exists for this exact file and the file rotated (ino changed) or shrank
          // (size < savedOffset), reset to byte 0 instead of skipping the new file at st.size!
          // If no saved cursor exists at all (fresh --resume), start at st.size to avoid replaying old turns.
          let resumeOffset: number
          if (savedOffset !== undefined && (!explicitFile || explicitFile === targetFile)) {
            const rotated = savedIno !== undefined && st.ino !== 0 && st.ino !== savedIno
            const shrank = st.size < savedOffset
            resumeOffset = rotated || shrank ? 0 : savedOffset
          } else {
            resumeOffset = st.size
          }
          state.cursor = { byteOffset: resumeOffset, ...(st.ino ? { ino: st.ino } : {}) }
          state.seededOffset = resumeOffset
          state.needsPrescan = resumeOffset > 0 && resumeOffset <= 64 * 1024 * 1024
        }
        this.claimedFiles.set(targetFile, state.terminalSessionId)
        this.notifyCursorCommittedIfChanged(state)
      } catch {
        /* ignore */
      }
    }
    state.timer = setInterval(() => {
      if (state.inflight > 0) return
      void this.syncTerminal(state.terminalSessionId).catch(() => undefined)
    }, this.pollIntervalMs)
    state.timer.unref?.()
  }

  /**
   * Feeds PTY telemetry / OSC 7501 / OSC title / background worker / debounced prompt signals
   * into the multi-facet status tracker (L2 silence fallback + agy swarm worker hold).
   */
  reportPtySignal(signal: PtySignalEvent): void {
    const state = this.states.get(signal.sessionId)
    if (!state) return
    const prevBg = state.ptyHasActiveBackgroundWorkers
    state.ptySignalState = signal.state
    state.ptySignalAt = signal.timestamp
    state.ptySignalSource = signal.source
    state.lastPtyOutputAt = Math.max(state.lastPtyOutputAt, signal.lastOutputAt)
    state.lastPtyInterruptAt = Math.max(state.lastPtyInterruptAt, signal.lastInterruptAt)
    state.ptyHasActiveSpinner = signal.hasActiveSpinner
    state.ptyHasActiveBackgroundWorkers = Boolean(signal.hasActiveBackgroundWorkers)

    if (state.provider === 'agy') {
      if (state.ptyHasActiveBackgroundWorkers) {
        if (!state.backgroundBusyHold) {
          const wasBusy = this.isAgentBusy(state.agentId)
          state.backgroundBusyHold = true
          if (!wasBusy) {
            this.emitAgentStatusSafe(state.agentId, 'running', state.ctx, state.openTurn?.step ?? 0)
          }
        }
        return
      }
      if (prevBg && !state.ptyHasActiveBackgroundWorkers && signal.state === 'idle') {
        void this.syncTerminal(signal.sessionId).catch(() => undefined)
        return
      }
    }

    if (
      signal.state === 'idle' &&
      !state.ptyHasActiveSpinner &&
      !state.ptyHasActiveBackgroundWorkers &&
      (state.openTurn || state.backgroundBusyHold || state.deferredBackgroundTurnEnd)
    ) {
      if (state.silenceFallbackTimer) {
        clearTimeout(state.silenceFallbackTimer)
        state.silenceFallbackTimer = undefined
      }
      const remaining = this.silenceFallbackMs - (this.now() - state.lastTranscriptEventAt)
      if (
        signal.source !== 'interrupt_prompt' &&
        remaining > 0 &&
        state.openTurn &&
        !state.deferredBackgroundTurnEnd
      ) {
        state.silenceFallbackTimer = setTimeout(() => {
          state.silenceFallbackTimer = undefined
          void this.syncTerminal(signal.sessionId).catch(() => undefined)
        }, remaining + 5)
        state.silenceFallbackTimer.unref?.()
      } else {
        void this.syncTerminal(signal.sessionId).catch(() => undefined)
      }
    }
  }

  syncTerminal(terminalSessionId: string): Promise<IngestCliHookResult> {
    const state = this.states.get(terminalSessionId)
    if (!state) return Promise.resolve({ ok: false, syncedCount: 0 })
    return this.enqueue(state, {})
  }

  async ingestHook(input: IngestCliHookInput): Promise<IngestCliHookResult> {
    this.pruneIdleHookStates()
    let state = input.terminalSessionId ? this.states.get(input.terminalSessionId) : undefined
    if (!state && input.agentId) {
      const provider = providerForCli(input.cliId)
      for (const s of this.states.values()) {
        if (s.agentId === input.agentId && (!provider || s.provider === provider)) {
          state = s
          break
        }
      }
    }
    if (!state) {
      if (!input.agentId || !providerForCli(input.cliId)) return { ok: false, syncedCount: 0 }
      const key = `hook:${input.agentId}:${providerForCli(input.cliId)}:${input.remoteSessionId ?? input.transcriptPath ?? ''}`
      state = this.states.get(key)
      if (!state) {
        state = this.newState({
          terminalSessionId: key,
          agentId: input.agentId,
          cliId: input.cliId!,
          provider: providerForCli(input.cliId),
          cwd: input.cwd ?? process.cwd(),
          ctx: { accountId: input.accountId, workspaceId: input.workspaceId },
          registered: false,
        })
        this.states.set(key, state)
      }
    }
    state.lastActivityAt = Date.now()
    if (input.workspaceId) state.ctx.workspaceId = input.workspaceId
    if (input.accountId) state.ctx.accountId = input.accountId
    if (input.cwd && !state.cwd) state.cwd = input.cwd
    const isStop = STOP_EVENTS.has(String(input.event ?? '').trim().toLowerCase())
    try {
      return await this.enqueue(state, {
        remoteSessionId: input.remoteSessionId?.trim() || undefined,
        transcriptPath: input.transcriptPath?.trim() || undefined,
        stop: isStop,
      })
    } finally {
      if (!state.registered && isStop && state.inflight === 0) {
        this.dropState(state)
      }
    }
  }

  isAgentBusy(agentId: string): boolean {
    const clean = agentId?.trim()
    if (!clean) return false
    for (const s of this.states.values()) {
      if (s.agentId === clean && (s.openTurn || s.backgroundBusyHold)) return true
    }
    return false
  }

  getBusyAgentIds(): string[] {
    const ids = new Set<string>()
    for (const s of this.states.values()) {
      if (s.openTurn || s.backgroundBusyHold) ids.add(s.agentId)
    }
    return [...ids]
  }

  async flushAndUnregister(terminalSessionId: string): Promise<IngestCliHookResult> {
    const state = this.states.get(terminalSessionId)
    if (!state) return { ok: false, syncedCount: 0 }
    if (state.timer) clearInterval(state.timer)
    state.timer = undefined
    try {
      return await this.enqueue(state, { stop: true, closing: true })
    } finally {
      this.dropState(state)
    }
  }

  disposeAll(): void {
    const busyToIdle = new Map<string, CliSyncContext>()
    for (const s of this.states.values()) {
      if (s.timer) clearInterval(s.timer)
      s.timer = undefined
      if (s.silenceFallbackTimer) clearTimeout(s.silenceFallbackTimer)
      s.silenceFallbackTimer = undefined
      if (s.openTurn || s.backgroundBusyHold) {
        if (!busyToIdle.has(s.agentId)) busyToIdle.set(s.agentId, s.ctx)
        s.openTurn = undefined
        s.backgroundBusyHold = false
        s.deferredBackgroundTurnEnd = undefined
      }
    }
    this.states.clear()
    this.claimedFiles.clear()
    this.seenByAgent.clear()
    this.seededAgents.clear()
    for (const [agentId, ctx] of busyToIdle) {
      this.emitAgentStatusSafe(agentId, 'idle', ctx)
    }
  }

  // ───────────── internals ─────────────

  private notifyCursorCommittedIfChanged(state: SyncState): void {
    if (!state.filePath || !this.onCursorCommitted) return
    const next: CommittedCursorInfo = {
      filePath: state.filePath,
      byteOffset: state.provider === 'gemini' ? state.gemini.size : state.cursor.byteOffset,
      ...(state.cursor.ino !== undefined ? { ino: state.cursor.ino } : {}),
      ...(state.provider === 'gemini' ? { messageCount: state.gemini.messageCount } : {}),
      ...(state.remoteSessionId ? { remoteSessionId: state.remoteSessionId } : {}),
    }
    const prev = state.lastCommittedCursor
    if (
      prev &&
      prev.filePath === next.filePath &&
      prev.byteOffset === next.byteOffset &&
      prev.ino === next.ino &&
      prev.messageCount === next.messageCount &&
      prev.remoteSessionId === next.remoteSessionId
    ) {
      return
    }
    state.lastCommittedCursor = next
    try {
      this.onCursorCommitted(state.terminalSessionId, next)
    } catch {
      /* best-effort cursor persistence */
    }
  }

  private emitAgentStatusSafe(
    agentId: string,
    status: 'idle' | 'running',
    ctx: CliSyncContext,
    step?: number,
  ): void {
    try {
      this.sink.emitAgentStatus?.(agentId, status, ctx, step)
    } catch {
      /* best-effort status callback */
    }
  }

  private cleanupAgentCachesIfUnused(agentId: string): void {
    for (const s of this.states.values()) {
      if (s.agentId === agentId) return
    }
    this.seenByAgent.delete(agentId)
    this.seededAgents.delete(agentId)
  }

  private newState(
    p: Pick<SyncState, 'terminalSessionId' | 'agentId' | 'cliId' | 'provider' | 'cwd' | 'ctx' | 'registered'> & {
      startedAt?: number
    },
  ): SyncState {
    const now = this.now()
    return {
      ...p,
      startedAt: typeof p.startedAt === 'number' && Number.isFinite(p.startedAt) ? p.startedAt : now,
      lastActivityAt: now,
      lastTranscriptEventAt: now,
      cursor: { byteOffset: 0 },
      gemini: { mtimeMs: 0, size: 0, messageCount: 0 },
      baseline: new Set(),
      parse: createParseContext(this.maxToolDetailChars),
      seededOffset: 0,
      needsPrescan: false,
      lastPtyOutputAt: 0,
      lastPtyInterruptAt: 0,
      ptyHasActiveSpinner: false,
      ptyHasActiveBackgroundWorkers: false,
      backgroundBusyHold: false,
      chain: Promise.resolve(),
      inflight: 0,
    }
  }

  private pruneIdleHookStates(now = this.now()): void {
    for (const s of this.states.values()) {
      if (!s.registered && s.inflight === 0 && now - s.lastActivityAt > this.unregisteredHookTtlMs) {
        this.dropState(s)
      }
    }
  }

  private dropState(state: SyncState): void {
    if (state.timer) clearInterval(state.timer)
    state.timer = undefined
    if (state.silenceFallbackTimer) clearTimeout(state.silenceFallbackTimer)
    state.silenceFallbackTimer = undefined
    const wasBusy = Boolean(state.openTurn || state.backgroundBusyHold)
    state.openTurn = undefined
    state.backgroundBusyHold = false
    state.deferredBackgroundTurnEnd = undefined
    if (this.states.get(state.terminalSessionId) === state) this.states.delete(state.terminalSessionId)
    for (const [file, tid] of this.claimedFiles) if (tid === state.terminalSessionId) this.claimedFiles.delete(file)
    if (wasBusy && !this.isAgentBusy(state.agentId)) {
      this.emitAgentStatusSafe(state.agentId, 'idle', state.ctx)
    }
    this.cleanupAgentCachesIfUnused(state.agentId)
  }

  private enqueue(
    state: SyncState,
    opts: { remoteSessionId?: string; transcriptPath?: string; stop?: boolean; closing?: boolean },
  ): Promise<IngestCliHookResult> {
    state.inflight++
    const run = state.chain.then(() => this.syncNow(state, opts))
    state.chain = run.catch(() => undefined).finally(() => {
      state.inflight--
    })
    return run.catch(() => ({ ok: false, agentId: state.agentId, remoteSessionId: state.remoteSessionId, syncedCount: 0 }))
  }

  private claudeProjectsDir(): string {
    return join(this.homeDir, '.claude', 'projects')
  }

  private codexSessionsDir(): string {
    const envHome = process.env.CODEX_HOME?.trim()
    return join(this.homeDir === homedir() && envHome ? envHome : join(this.homeDir, '.codex'), 'sessions')
  }

  private cwdCandidates(cwd: string): string[] {
    const set = new Set<string>([cwd])
    try {
      set.add(realpathSync(cwd))
    } catch {
      /* ignore */
    }
    return [...set]
  }

  private claudeDirs(state: SyncState): string[] {
    return this.cwdCandidates(state.cwd).map((c) => join(this.claudeProjectsDir(), encodeClaudeProjectDir(c)))
  }

  private codexDateDirs(times: number[]): string[] {
    const set = new Set<string>()
    for (const t of times) {
      const d = new Date(t)
      const yyyy = String(d.getFullYear())
      const mm = String(d.getMonth() + 1).padStart(2, '0')
      const dd = String(d.getDate()).padStart(2, '0')
      set.add(join(this.codexSessionsDir(), yyyy, mm, dd))
    }
    return [...set]
  }

  private listJsonl(dir: string): string[] {
    try {
      return readdirSync(dir)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => join(dir, f))
    } catch {
      return []
    }
  }

  private scanDirs(state: SyncState, now: number): string[] {
    if (state.provider === 'claude') return this.claudeDirs(state)
    if (state.provider === 'codex') return this.codexDateDirs([state.startedAt, now])
    return []
  }

  private agyBrainDirs(): string[] {
    return [join(this.homeDir, '.gemini', 'antigravity-cli', 'brain'), join(this.homeDir, '.gemini', 'antigravity', 'brain')]
  }

  private agyTranscriptCandidates(sid: string): string[] {
    return this.agyBrainDirs().map((d) => join(d, sid, ...AGY_TRANSCRIPT_REL))
  }

  private snapshotFiles(state: SyncState, excludeNewerThanStart = false): Set<string> {
    const files = new Set<string>()
    const cutoff = state.startedAt - 2000
    if (state.provider === 'agy') {
      // agy：baseline 记录 brain 目录下已有的会话目录名
      for (const dir of this.agyBrainDirs()) {
        try {
          for (const name of readdirSync(dir)) {
            if (excludeNewerThanStart) {
              try {
                const st = statSync(join(dir, name, ...AGY_TRANSCRIPT_REL))
                if (st.mtimeMs >= cutoff) continue
              } catch {
                continue
              }
            }
            files.add(name)
          }
        } catch {
          /* ignore */
        }
      }
      return files
    }
    for (const dir of this.scanDirs(state, state.startedAt)) {
      for (const f of this.listJsonl(dir)) {
        if (excludeNewerThanStart) {
          try {
            if (statSync(f).mtimeMs >= cutoff) continue
          } catch {
            continue
          }
        }
        files.add(f)
      }
    }
    return files
  }

  private locateSessionFile(state: SyncState, sid: string): string | undefined {
    if (state.provider === 'claude') {
      for (const dir of this.claudeDirs(state)) {
        const p = join(dir, `${sid}.jsonl`)
        if (existsSync(p)) return p
      }
      try {
        for (const d of readdirSync(this.claudeProjectsDir())) {
          const p = join(this.claudeProjectsDir(), d, `${sid}.jsonl`)
          if (existsSync(p)) return p
        }
      } catch {
        /* ignore */
      }
      return undefined
    }
    if (state.provider === 'agy') {
      return this.agyTranscriptCandidates(sid).find((p) => existsSync(p))
    }
    if (state.provider === 'codex') {
      const suffix = `-${sid}.jsonl`
      for (const dir of this.codexDateDirs([Date.now(), state.startedAt])) {
        const hit = this.listJsonl(dir).find((f) => f.endsWith(suffix))
        if (hit) return hit
      }
      return this.walkFind(this.codexSessionsDir(), suffix, 0)
    }
    return undefined
  }

  private walkFind(dir: string, suffix: string, depth: number): string | undefined {
    if (depth > 4) return undefined
    let entries: string[]
    try {
      entries = readdirSync(dir).sort().reverse()
    } catch {
      return undefined
    }
    for (const e of entries) {
      const p = join(dir, e)
      if (e.endsWith(suffix)) return p
      if (!e.includes('.')) {
        const hit = this.walkFind(p, suffix, depth + 1)
        if (hit) return hit
      }
    }
    return undefined
  }

  private sessionIdFromFile(provider: Provider, file: string): string | undefined {
    if (provider === 'claude') return basename(file, '.jsonl')
    if (provider === 'codex') return UUID_RE.exec(basename(file))?.[1]
    if (provider === 'agy') {
      const dir = dirname(dirname(dirname(file)))
      const name = basename(dir)
      return basename(file) === 'transcript.jsonl' && name ? name : undefined
    }
    return undefined
  }

  private codexFileCwdMatches(state: SyncState, file: string): boolean {
    let fd: number | undefined
    try {
      fd = openSync(file, 'r')
      const buf = Buffer.alloc(64 * 1024)
      const n = readSync(fd, buf, 0, buf.length, 0)
      const nl = buf.subarray(0, n).indexOf(0x0a)
      if (nl < 0) return false // 首行还没写完，下次再判断
      const rec = parseJsonLine(buf.subarray(0, nl).toString('utf8'))
      const payload = asRecord(rec?.payload)
      const fileCwd = asString(payload?.cwd)
      if (!fileCwd) return true
      return this.cwdCandidates(state.cwd).some((c) => c === fileCwd) || this.cwdCandidates(fileCwd).some((c) => c === state.cwd)
    } catch {
      return false
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          /* ignore */
        }
      }
    }
  }

  /** 无 initialRemoteSessionId 或 CLI fork 出新会话时，发现本终端启动后新建的 transcript。 */
  private discoverNewFile(state: SyncState): string | undefined {
    if (!state.provider || state.provider === 'gemini') return undefined
    if (state.provider === 'agy') return this.discoverNewAgyFile(state)
    const now = Date.now()
    let best: { file: string; mtime: number } | undefined
    for (const dir of this.scanDirs(state, now)) {
      for (const file of this.listJsonl(dir)) {
        if (state.baseline.has(file) || file === state.filePath) continue
        const claimedBy = this.claimedFiles.get(file)
        if (claimedBy && claimedBy !== state.terminalSessionId) continue
        let mtime: number
        try {
          mtime = statSync(file).mtimeMs
        } catch {
          continue
        }
        if (mtime < state.startedAt - 2000) continue
        if (state.provider === 'codex' && !this.codexFileCwdMatches(state, file)) continue
        if (!best || mtime < best.mtime) best = { file, mtime }
      }
    }
    return best?.file
  }

  /** Subagent / swarm worker agy sessions always begin with `SYSTEM_MESSAGE` (`source: 'SYSTEM'`), whereas interactive CLI terminals start with `USER_INPUT`. Skip system-originated transcripts so idle terminals never hijack background worker sessions. */
  private agyFileIsInteractive(file: string): boolean {
    let fd: number | undefined
    try {
      fd = openSync(file, 'r')
      const buf = Buffer.alloc(64 * 1024)
      const n = readSync(fd, buf, 0, buf.length, 0)
      const nl = buf.subarray(0, n).indexOf(0x0a)
      if (nl < 0) return false
      const rec = parseJsonLine(buf.subarray(0, nl).toString('utf8'))
      if (!rec) return false
      const type = asString(rec.type)
      const source = asString(rec.source)
      if (type === 'SYSTEM_MESSAGE' || source === 'SYSTEM') return false
      return true
    } catch {
      return false
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          /* ignore */
        }
      }
    }
  }

  private discoverNewAgyFile(state: SyncState): string | undefined {
    let best: { file: string; mtime: number } | undefined
    for (const brain of this.agyBrainDirs()) {
      let names: string[]
      try {
        names = readdirSync(brain)
      } catch {
        continue
      }
      for (const name of names) {
        if (name === 'tempmediaStorage' || !AGY_DIR_RE.test(name) || state.baseline.has(name)) continue
        const file = join(brain, name, ...AGY_TRANSCRIPT_REL)
        if (file === state.filePath) continue
        const claimedBy = this.claimedFiles.get(file)
        if (claimedBy && claimedBy !== state.terminalSessionId) continue
        let mtime: number
        try {
          mtime = statSync(file).mtimeMs
        } catch {
          continue
        }
        if (mtime < state.startedAt - 2000) continue
        if (!this.agyFileIsInteractive(file)) continue
        if (!best || mtime < best.mtime) best = { file, mtime }
      }
    }
    return best?.file
  }

  private adoptFile(state: SyncState, file: string, sid?: string): void {
    if (state.filePath) this.claimedFiles.delete(state.filePath)
    state.filePath = file
    state.cursor = { byteOffset: 0 }
    state.seededOffset = 0
    state.needsPrescan = false
    this.claimedFiles.set(file, state.terminalSessionId)
    const id = sid ?? (state.provider ? this.sessionIdFromFile(state.provider, file) : undefined)
    if (id) state.remoteSessionId = id
    if (state.provider === 'agy') {
      state.parse = createParseContext(this.maxToolDetailChars)
    }
  }

  private seenSet(agentId: string): Set<string> {
    let seen = this.seenByAgent.get(agentId)
    if (!seen) {
      seen = new Set()
      this.seenByAgent.set(agentId, seen)
    }
    return seen
  }

  private rememberSeen(seen: Set<string>, externalId: string): void {
    if (!externalId || seen.has(externalId)) return
    seen.add(externalId)
    while (seen.size > this.maxSeenPerAgent) {
      const oldest = seen.values().next().value
      if (oldest === undefined) break
      seen.delete(oldest)
    }
  }

  /** 首次写入前，把时间线里已有事件的 externalId 灌入去重集合。 */
  private async ensureAgentSeeded(state: SyncState): Promise<void> {
    if (this.seededAgents.has(state.agentId)) return
    const record = await this.sink.getSession(state.agentId, state.ctx)
    const seen = this.seenSet(state.agentId)
    for (const ev of record?.events ?? []) {
      const ext = (ev as { externalId?: unknown }).externalId
      if (typeof ext === 'string' && ext) {
        this.rememberSeen(seen, ext)
        if (ev.type === 'assistant/message' && ext.startsWith('codex:callmsg:') && Array.isArray(ev.tool_calls)) {
          for (const tc of ev.tool_calls) {
            if (tc?.id) this.rememberSeen(seen, `codex:callmsg:${tc.id}`)
          }
        }
      }
    }
    this.seededAgents.add(state.agentId)
  }

  /** 查询会话已有最大轮次号及未闭合轮次（不修改 state，避免写入失败后重试跳号）。 */
  private async sessionTurnInfo(state: SyncState): Promise<{ maxTurn: number; openTurn: number | null }> {
    let maxTurn = state.turnCounter ?? 0
    let openTurn: number | null = null
    const record = await this.sink.getSession(state.agentId, state.ctx)
    let turnStarts = 0
    for (const ev of record?.events ?? []) {
      if (ev.type === 'turn/start') {
        turnStarts++
        const n = (ev as { turn?: unknown }).turn
        if (typeof n === 'number' && Number.isFinite(n)) {
          maxTurn = Math.max(maxTurn, n)
          openTurn = n
        } else {
          openTurn = Math.max(maxTurn, turnStarts)
        }
      } else if (ev.type === 'turn/end') {
        openTurn = null
      }
    }
    return { maxTurn: Math.max(maxTurn, turnStarts), openTurn }
  }

  /** 将解析出的裸事件补齐 turn/start、step/start、step/end、turn/end 生命周期，使 Web 端展示完整轮次统计。 */
  private async expandWithTurnEnvelope(
    state: SyncState,
    fresh: CliSyncSessionEventInput[],
    seen: Set<string>,
    opts: { stop?: boolean; closing?: boolean },
  ): Promise<{ events: CliSyncSessionEventInput[]; resumedOpenTurn?: number }> {
    const out: CliSyncSessionEventInput[] = []
    let open = state.openTurn ? { ...state.openTurn } : undefined
    let resumedOpenTurn: number | undefined
    let lastContentType = state.lastAppendedType
    let cachedTurnInfo: { maxTurn: number; openTurn: number | null } | undefined

    const getTurnInfo = async (): Promise<{ maxTurn: number; openTurn: number | null }> => {
      if (!cachedTurnInfo) cachedTurnInfo = await this.sessionTurnInfo(state)
      return cachedTurnInfo
    }

    const allocateTurn = async (): Promise<number> => {
      const info = await getTurnInfo()
      info.maxTurn += 1
      info.openTurn = null
      return info.maxTurn
    }

    const resolveTurnForUnopenedEnd = async (): Promise<number> => {
      const info = await getTurnInfo()
      if (info.openTurn !== null) {
        const turn = info.openTurn
        info.openTurn = null
        return turn
      }
      return allocateTurn()
    }

    const hasTrailingTurnEnd = (startIndex: number): boolean => {
      for (let j = startIndex + 1; j < fresh.length; j++) {
        const next = fresh[j]!
        if (next.type === 'user/message') return false
        if (next.type === 'turn/end') return true
      }
      return false
    }

    const shouldOpenTurnForActivity = (ev: CliSyncSessionEventInput, index: number): boolean => {
      if (ev.type === 'tool/call' || ev.type === 'tool/result' || ev.type === 'assistant/chunk') return true
      if (ev.type === 'assistant/message') {
        if (ev.tool_calls && ev.tool_calls.length > 0) return true
        if (opts.stop || hasTrailingTurnEnd(index)) return false
        return true
      }
      return false
    }

    const ensureOpenTurn = async (ev: CliSyncSessionEventInput): Promise<void> => {
      if (open) return
      const info = await getTurnInfo()
      if (info.openTurn !== null) {
        // Session already has an unclosed turn/start (e.g. host restarted or resumed mid-turn):
        // adopt it without emitting a duplicate turn/start.
        open = { turn: info.openTurn, step: 0, stepOpen: true, sawToolResultInStep: false }
        resumedOpenTurn = info.openTurn
        info.openTurn = null
        return
      }
      const turn = await allocateTurn()
      const turnStartExt = ev.externalId ? `${ev.externalId}:turn-start` : undefined
      out.push({
        type: 'turn/start',
        turn,
        ...(turnStartExt ? { externalId: turnStartExt } : {}),
      })
      out.push({
        type: 'step/start',
        turn,
        step: 0,
        ...(ev.externalId ? { externalId: `${ev.externalId}:step-start` } : {}),
      })
      open = { turn, step: 0, stepOpen: true, sawToolResultInStep: false }
    }

    const closeOpenTurn = (reason: string, externalId?: string) => {
      if (!open) return
      if (open.stepOpen) {
        out.push({
          type: 'step/end',
          turn: open.turn,
          step: open.step,
          ...(externalId ? { externalId: `${externalId}:step-end` } : {}),
        })
      }
      out.push({
        type: 'turn/end',
        turn: open.turn,
        reason,
        ...(externalId ? { externalId } : {}),
      })
      open = undefined
      lastContentType = 'turn/end'
    }

    for (let i = 0; i < fresh.length; i++) {
      const ev = fresh[i]!
      if (ev.type === 'user/message') {
        const turnStartExt = ev.externalId ? `${ev.externalId}:turn-start` : undefined
        const resumingSameTurn = Boolean(turnStartExt && seen.has(turnStartExt) && open)
        if (!resumingSameTurn) {
          if (open) {
            closeOpenTurn('interrupted', ev.externalId ? `${ev.externalId}:prev-end` : undefined)
          }
          const turn = await allocateTurn()
          out.push({
            type: 'turn/start',
            turn,
            ...(turnStartExt ? { externalId: turnStartExt } : {}),
          })
          open = { turn, step: 0, stepOpen: false, sawToolResultInStep: false }
        }
        out.push({ ...ev, kind: ev.kind ?? 'wake' })
        if (!open!.stepOpen) {
          out.push({
            type: 'step/start',
            turn: open!.turn,
            step: 0,
            ...(ev.externalId ? { externalId: `${ev.externalId}:step-start` } : {}),
          })
          open = { turn: open!.turn, step: 0, stepOpen: true, sawToolResultInStep: false }
        }
        lastContentType = 'user/message'
        continue
      }

      if (ev.type === 'assistant/chunk' || ev.type === 'assistant/message' || ev.type === 'tool/call') {
        if (!open && shouldOpenTurnForActivity(ev, i)) {
          await ensureOpenTurn(ev)
        }
        if (open && open.sawToolResultInStep) {
          if (open.stepOpen) {
            out.push({
              type: 'step/end',
              turn: open.turn,
              step: open.step,
              ...(ev.externalId ? { externalId: `${ev.externalId}:prev-step-end` } : {}),
            })
          }
          open = { turn: open.turn, step: open.step + 1, stepOpen: true, sawToolResultInStep: false }
          out.push({
            type: 'step/start',
            turn: open.turn,
            step: open.step,
            ...(ev.externalId ? { externalId: `${ev.externalId}:step-start` } : {}),
          })
        }
        out.push(ev)
        lastContentType = ev.type
        continue
      }

      if (ev.type === 'tool/result') {
        if (!open && shouldOpenTurnForActivity(ev, i)) {
          await ensureOpenTurn(ev)
        }
        out.push(ev)
        if (open) open.sawToolResultInStep = true
        lastContentType = ev.type
        continue
      }

      if (ev.type === 'turn/end') {
        if (open) {
          closeOpenTurn(ev.reason ?? 'end_turn', ev.externalId)
        } else if (typeof ev.turn === 'number' && Number.isFinite(ev.turn)) {
          out.push(ev)
          lastContentType = 'turn/end'
        } else {
          const info = await getTurnInfo()
          if (info.openTurn !== null) {
            const turn = info.openTurn
            info.openTurn = null
            out.push({ ...ev, turn, reason: ev.reason ?? 'end_turn' })
            lastContentType = 'turn/end'
          } else if (lastContentType && lastContentType !== 'turn/end') {
            const turn = await allocateTurn()
            out.push({ ...ev, turn, reason: ev.reason ?? 'end_turn' })
            lastContentType = 'turn/end'
          }
          // Skip orphaned turn/end when no turn is open and no content preceded it
        }
        continue
      }

      out.push(ev)
      lastContentType = ev.type
    }

    if (opts.stop && lastContentType === 'assistant/message') {
      const ext = `stop:${state.remoteSessionId ?? state.terminalSessionId}:${state.lastSeq ?? 0}`
      if (open) closeOpenTurn('end_turn', ext)
      else {
        const turn = await resolveTurnForUnopenedEnd()
        out.push({ type: 'turn/end', turn, reason: 'end_turn', externalId: ext })
      }
    } else if (opts.closing && open) {
      const closeReason =
        lastContentType === 'assistant/message' ||
        lastContentType === 'assistant/chunk' ||
        lastContentType === 'tool/call' ||
        lastContentType === 'tool/result'
          ? 'end_turn'
          : 'stopped'
      closeOpenTurn(closeReason, `close:${state.remoteSessionId ?? state.terminalSessionId}:${open.turn}:${state.lastSeq ?? 0}`)
    }
    return { events: out, ...(resumedOpenTurn !== undefined ? { resumedOpenTurn } : {}) }
  }

  private async appendSyntheticTurnClose(
    state: SyncState,
    seen: Set<string>,
    reason: string,
    externalId: string,
  ): Promise<number> {
    const open = state.openTurn
    if (!open) return 0
    let count = 0
    const events: CliSyncSessionEventInput[] = []
    if (open.stepOpen) {
      events.push({
        type: 'step/end',
        turn: open.turn,
        step: open.step,
        externalId: `${externalId}:step-end`,
      })
    }
    events.push({
      type: 'turn/end',
      turn: open.turn,
      reason,
      externalId,
    })
    for (const ev of events) {
      if (ev.externalId && seen.has(ev.externalId)) continue
      const res = await this.sink.appendEvent(state.agentId, ev, state.ctx)
      if (ev.externalId) this.rememberSeen(seen, ev.externalId)
      count++
      const seq = res && typeof res === 'object' ? res.seq : undefined
      if (typeof seq === 'number') state.lastSeq = Math.max(state.lastSeq ?? 0, seq)
    }
    state.turnCounter = Math.max(state.turnCounter ?? 0, open.turn)
    state.openTurn = undefined
    state.backgroundBusyHold = false
    state.deferredBackgroundTurnEnd = undefined
    state.lastAppendedType = 'turn/end'
    if (!this.isAgentBusy(state.agentId)) {
      this.emitAgentStatusSafe(state.agentId, 'idle', state.ctx)
    }
    return count
  }

  private async settlePtyAndWatchdogState(
    state: SyncState,
    seen: Set<string>,
    opts: { closing?: boolean },
  ): Promise<number> {
    if (opts.closing) return 0
    const currentNow = this.now()

    // 1. agy background workers cleared & PTY settled on idle
    if (!state.ptyHasActiveBackgroundWorkers && state.ptySignalState === 'idle' && !state.ptyHasActiveSpinner) {
      if (state.deferredBackgroundTurnEnd && state.openTurn) {
        const deferred = state.deferredBackgroundTurnEnd
        const ext = deferred.externalId ?? `bg-idle:${state.terminalSessionId}:${state.openTurn.turn}`
        return this.appendSyntheticTurnClose(state, seen, deferred.reason, ext)
      }
      if (state.backgroundBusyHold && !state.openTurn) {
        state.backgroundBusyHold = false
        state.deferredBackgroundTurnEnd = undefined
        if (!this.isAgentBusy(state.agentId)) {
          this.emitAgentStatusSafe(state.agentId, 'idle', state.ctx)
        }
        return 0
      }
    }

    if (!state.openTurn) return 0
    if (state.ptyHasActiveBackgroundWorkers) return 0

    const transcriptQuietMs = currentNow - state.lastTranscriptEventAt

    // 2. L2 Orca-style Silence Fallback (or immediate explicit `interrupt_prompt` confirmation)
    const immediateInterrupt =
      state.ptySignalSource === 'interrupt_prompt' &&
      state.ptySignalState === 'idle' &&
      !state.ptyHasActiveSpinner &&
      (state.ptySignalAt ?? 0) >= state.lastTranscriptEventAt
    if (
      immediateInterrupt ||
      (state.ptySignalState === 'idle' &&
        !state.ptyHasActiveSpinner &&
        (state.ptySignalAt ?? 0) >= state.lastTranscriptEventAt &&
        transcriptQuietMs >= this.silenceFallbackMs)
    ) {
      const interrupted =
        immediateInterrupt ||
        (state.lastPtyInterruptAt > 0 && state.lastPtyInterruptAt >= state.lastTranscriptEventAt - 2_000)
      const reason =
        immediateInterrupt
          ? 'cancelled'
          : (state.deferredBackgroundTurnEnd?.reason ?? (interrupted ? 'cancelled' : 'end_turn'))
      const ext =
        state.deferredBackgroundTurnEnd?.externalId ??
        `pty-idle:${state.terminalSessionId}:${state.openTurn.turn}`
      return this.appendSyntheticTurnClose(state, seen, reason, ext)
    }

    // 3. L3 Stale Watchdog: zero PTY output AND zero transcript growth AND no active spinner for staleTurnTimeoutMs
    if (
      this.staleTurnTimeoutMs > 0 &&
      !state.ptyHasActiveSpinner &&
      state.ptySignalState !== 'waiting'
    ) {
      const lastActivity = Math.max(state.lastTranscriptEventAt, state.lastPtyOutputAt)
      if (currentNow - lastActivity >= this.staleTurnTimeoutMs) {
        const interrupted =
          state.lastPtyInterruptAt > 0 && state.lastPtyInterruptAt >= state.lastTranscriptEventAt - 2_000
        const reason = interrupted ? 'cancelled' : 'end_turn'
        const ext = `stale-watchdog:${state.terminalSessionId}:${state.openTurn.turn}`
        return this.appendSyntheticTurnClose(state, seen, reason, ext)
      }
    }

    return 0
  }

  private async syncNow(
    state: SyncState,
    opts: { remoteSessionId?: string; transcriptPath?: string; stop?: boolean; closing?: boolean },
  ): Promise<IngestCliHookResult> {
    const fail = (): IngestCliHookResult => ({ ok: false, agentId: state.agentId, remoteSessionId: state.remoteSessionId, syncedCount: 0 })
    if (!state.provider) return fail()

    if (opts.closing) {
      state.ptyHasActiveBackgroundWorkers = false
      state.backgroundBusyHold = false
    }

    // 1. hook 提供的 sid / transcriptPath
    if (opts.transcriptPath && opts.transcriptPath !== state.filePath) {
      const sid = opts.remoteSessionId ?? this.sessionIdFromFile(state.provider, opts.transcriptPath)
      this.adoptFile(state, opts.transcriptPath, sid)
      state.gemini = { mtimeMs: 0, size: 0, messageCount: 0 }
    } else if (opts.remoteSessionId && opts.remoteSessionId !== state.remoteSessionId) {
      state.remoteSessionId = opts.remoteSessionId
      if (!state.filePath) {
        const file = this.locateSessionFile(state, opts.remoteSessionId)
        if (file) this.adoptFile(state, file, opts.remoteSessionId)
      }
    }

    // 2. 发现新文件（fresh session / fork）
    if (state.provider !== 'gemini' && state.registered) {
      const found = this.discoverNewFile(state)
      // 尚未追踪任何文件 ⇒ fresh session；或 --resume 种子文件至今没有任何增长而出现新文件 ⇒ CLI fork 了新会话，
      // 改追新文件（其中回放的历史靠 externalId 去重）。
      // 注意：agy 的 brain 目录全局共享且 `--resume` 永远续写原目录，禁止空闲已绑定的 agy 终端借 untouchedSeed 抢占其他终端新建的会话。
      const untouchedSeed =
        state.provider !== 'agy' && state.seededOffset > 0 && state.cursor.byteOffset === state.seededOffset
      if (found && (!state.filePath || untouchedSeed)) this.adoptFile(state, found)
    }

    const seen = this.seenSet(state.agentId)
    if (!state.filePath) {
      const settled = await this.settlePtyAndWatchdogState(state, seen, opts)
      return { ok: true, agentId: state.agentId, remoteSessionId: state.remoteSessionId, syncedCount: settled }
    }

    // 3. 读取
    const toAppend: CliSyncSessionEventInput[] = []
    let commit: () => void = () => undefined
    let observedFileSize: number | undefined

    if (state.provider === 'gemini' || state.filePath.endsWith('.json')) {
      const r = await this.readGemini(state)
      toAppend.push(...r.events)
      observedFileSize = r.fileSize
      commit = r.commit
    } else {
      if (state.needsPrescan) {
        state.needsPrescan = false
        const pre = await readIncrementalJsonl(state.filePath, { byteOffset: 0 }, { endOffset: state.seededOffset })
        for (const line of pre.lines) {
          for (const ev of this.parseLine(state, line)) if (ev.externalId) this.rememberSeen(seen, ev.externalId)
        }
        // Preserve unresolved pendingTurnEnd across mid-turn restart prescan so a Claude turn
        // that ended right before Host restart is never left stuck in `working`.
        const unresolvedPendingTurnEnd = state.parse.pendingTurnEnd
        state.parse.lastMessageKey = undefined
        state.parse.codexPendingUsage = undefined
        state.parse.countedUsageMessageIds = undefined
        state.parse.agyPendingTools = undefined
        state.parse.suppressHandoffTurn = undefined
        state.parse.pendingTurnEnd =
          unresolvedPendingTurnEnd && !seen.has(unresolvedPendingTurnEnd.externalId)
            ? unresolvedPendingTurnEnd
            : undefined
      }
      const r = await readIncrementalJsonl(state.filePath, state.cursor)
      if (r.reset) {
        state.parse = createParseContext(this.maxToolDetailChars)
        state.seededOffset = 0
      }
      if (r.exists) {
        observedFileSize = r.cursor.byteOffset
      }
      for (const line of r.lines) toAppend.push(...this.parseLine(state, line))
      if (r.lines.length === 0 || opts.stop) toAppend.push(...flushPendingTurnEnd(state.parse))
      if (state.parse.sessionId && state.provider === 'codex' && !state.remoteSessionId) state.remoteSessionId = state.parse.sessionId
      commit = () => {
        state.cursor = r.cursor
      }
    }

    if (
      observedFileSize !== undefined &&
      state.lastTranscriptFileSize !== undefined &&
      observedFileSize > state.lastTranscriptFileSize
    ) {
      state.lastTranscriptEventAt = this.now()
    }
    if (observedFileSize !== undefined) {
      state.lastTranscriptFileSize = observedFileSize
    }

    // 4. 去重（需先灌入时间线已有的 externalId）并补齐 turn/step 生命周期
    if (toAppend.length > 0 || opts.stop) await this.ensureAgentSeeded(state)
    const fresh = toAppend.filter((ev) => {
      if (ev.externalId && seen.has(ev.externalId)) return false
      // Defense-in-depth: never emit an orphaned historical reasoning chunk whose sibling
      // assistant/message or turn/end from the same step was already synced in an earlier run.
      if (ev.type === 'assistant/chunk' && ev.channel === 'reasoning' && ev.externalId?.endsWith(':think')) {
        const prefix = ev.externalId.slice(0, -':think'.length)
        if (seen.has(`${prefix}:assistant`) || seen.has(`${prefix}:end`)) return false
      }
      return true
    })
    const { events: coalesced, mergedExternalIds } = coalesceBatchToolCalls(fresh)
    const { events: rawDeliver, resumedOpenTurn } = await this.expandWithTurnEnvelope(state, coalesced, seen, opts)

    // Hold interim agy coordinator turn/end while PTY footer reports active background swarm/subagent workers
    let toDeliver = rawDeliver
    if (state.provider === 'agy' && state.ptyHasActiveBackgroundWorkers && !opts.closing) {
      const filtered: CliSyncSessionEventInput[] = []
      for (let i = 0; i < rawDeliver.length; i++) {
        const ev = rawDeliver[i]!
        const next = rawDeliver[i + 1]
        if (
          ev.type === 'step/end' &&
          next?.type === 'turn/end' &&
          next.reason !== 'cancelled' &&
          next.reason !== 'error'
        ) {
          continue
        }
        if (ev.type === 'turn/end' && ev.reason !== 'cancelled' && ev.reason !== 'error') {
          state.deferredBackgroundTurnEnd = {
            reason: ev.reason ?? 'complete',
            ...(ev.externalId ? { externalId: ev.externalId } : {}),
          }
          continue
        }
        filtered.push(ev)
      }
      toDeliver = filtered
    }

    // 5. 追加（失败则不提交 cursor，下次重读靠 externalId 去重，openTurn 随真实写入同步推进）
    let synced = 0
    let resumedActive = false
    for (const ev of toDeliver) {
      if (ev.externalId && seen.has(ev.externalId)) continue
      const res = await this.sink.appendEvent(state.agentId, ev, state.ctx)
      if (ev.externalId) this.rememberSeen(seen, ev.externalId)
      const mergedIds = mergedExternalIds.get(ev)
      if (mergedIds) {
        for (const extraId of mergedIds) this.rememberSeen(seen, extraId)
      }
      synced++
      if (
        !state.openTurn &&
        !resumedActive &&
        resumedOpenTurn !== undefined &&
        (ev.type === 'assistant/chunk' ||
          ev.type === 'assistant/message' ||
          ev.type === 'tool/call' ||
          ev.type === 'tool/result')
      ) {
        resumedActive = true
        state.openTurn = {
          turn: resumedOpenTurn,
          step: 0,
          stepOpen: true,
          sawToolResultInStep: ev.type === 'tool/result',
        }
        state.turnCounter = Math.max(state.turnCounter ?? 0, resumedOpenTurn)
        this.emitAgentStatusSafe(state.agentId, 'running', state.ctx, 0)
      }
      if (ev.type === 'turn/start' && typeof ev.turn === 'number') {
        state.openTurn = { turn: ev.turn, step: 0, stepOpen: false, sawToolResultInStep: false }
        state.turnCounter = Math.max(state.turnCounter ?? 0, ev.turn)
        this.emitAgentStatusSafe(state.agentId, 'running', state.ctx, 0)
      } else if (ev.type === 'step/start') {
        if (state.openTurn) {
          state.openTurn.step = ev.step ?? state.openTurn.step
          state.openTurn.stepOpen = true
          state.openTurn.sawToolResultInStep = false
          if (state.openTurn.step > 0) {
            this.emitAgentStatusSafe(state.agentId, 'running', state.ctx, state.openTurn.step)
          }
        }
      } else if (ev.type === 'tool/result') {
        if (state.openTurn) state.openTurn.sawToolResultInStep = true
      } else if (ev.type === 'step/end') {
        if (state.openTurn) state.openTurn.stepOpen = false
      } else if (ev.type === 'turn/end') {
        const hadOpenTurn = Boolean(state.openTurn || state.backgroundBusyHold)
        if (typeof ev.turn === 'number' && Number.isFinite(ev.turn)) {
          state.turnCounter = Math.max(state.turnCounter ?? 0, ev.turn)
        }
        state.openTurn = undefined
        state.deferredBackgroundTurnEnd = undefined
        if (!state.ptyHasActiveBackgroundWorkers) {
          state.backgroundBusyHold = false
        }
        if (hadOpenTurn && !this.isAgentBusy(state.agentId)) {
          this.emitAgentStatusSafe(state.agentId, 'idle', state.ctx)
        }
      }
      if (ev.type !== 'turn/start' && ev.type !== 'step/start' && ev.type !== 'step/end') {
        state.lastAppendedType = ev.type
      }
      const seq = res && typeof res === 'object' ? res.seq : undefined
      if (typeof seq === 'number') state.lastSeq = Math.max(state.lastSeq ?? 0, seq)
    }
    if (synced > 0) {
      state.lastTranscriptEventAt = this.now()
    }
    commit()
    this.notifyCursorCommittedIfChanged(state)

    // 5b. L2 silence fallback / agy background worker settle / L3 stale watchdog
    const settled = await this.settlePtyAndWatchdogState(state, seen, opts)
    synced += settled

    // 6. 持久化 remoteSessionId + syncedEventSeq
    const sid = state.remoteSessionId
    if (sid && state.cliId && (synced > 0 || sid !== state.persistedSid)) {
      const current = await this.sink.getSession(state.agentId, state.ctx)
      const cliKey = state.provider === 'agy' ? 'agy' : state.cliId
      const existingSeq = findAcpRemoteSessionForCli(current?.config, cliKey)?.syncedEventSeq ?? state.persistedSeq
      let latest: number | undefined
      if (synced > 0) {
        latest = state.lastSeq
        if (latest === undefined) {
          for (const ev of current?.events ?? []) latest = Math.max(latest ?? 0, ev.seq)
          if (latest !== undefined) state.lastSeq = latest
        }
      } else {
        // Never seed syncedEventSeq from pre-existing Web events when synced === 0; preserve prior high-water mark.
        latest = existingSeq
      }
      if (sid !== state.persistedSid || (synced > 0 && latest !== state.persistedSeq)) {
        const patch = buildCliRemoteSessionPatch(current?.config, cliKey, sid, latest)
        if (patch) {
          await this.sink.patchConfig(state.agentId, patch, state.ctx)
          state.persistedSid = sid
          state.persistedSeq = latest
        }
      }
    }
    state.lastActivityAt = this.now()
    return { ok: true, agentId: state.agentId, ...(sid ? { remoteSessionId: sid } : {}), syncedCount: synced }
  }

  private parseLine(state: SyncState, line: string): CliSyncSessionEventInput[] {
    if (state.provider === 'agy') {
      if (state.remoteSessionId) state.parse.sessionId = state.remoteSessionId
      return parseAgyTranscriptLine(line, state.parse)
    }
    return state.provider === 'codex' ? parseCodexTranscriptLine(line, state.parse) : parseClaudeTranscriptLine(line, state.parse)
  }

  private async readGemini(
    state: SyncState,
  ): Promise<{ events: CliSyncSessionEventInput[]; fileSize?: number; commit: () => void }> {
    const file = state.filePath!
    let st
    try {
      st = await stat(file)
    } catch {
      return { events: [], commit: () => undefined }
    }
    if (st.mtimeMs === state.gemini.mtimeMs && st.size === state.gemini.size) {
      return { events: [], fileSize: st.size, commit: () => undefined }
    }
    let json: unknown
    try {
      json = JSON.parse(await readFile(file, 'utf8'))
    } catch {
      return { events: [], fileSize: st.size, commit: () => undefined } // 正在写入的半份 JSON：下次再读
    }
    const rescanFrom = Math.max(0, state.gemini.messageCount - 1)
    let parsed = parseGeminiTranscript(json, rescanFrom, state.parse)
    if (parsed.messageCount < state.gemini.messageCount) {
      state.parse.suppressHandoffTurn = undefined
      state.parse.suppressedHandoffMessageIds = undefined
      parsed = parseGeminiTranscript(json, 0, state.parse)
    }
    if (parsed.sessionId && !state.remoteSessionId) state.remoteSessionId = parsed.sessionId
    return {
      events: parsed.events,
      fileSize: st.size,
      commit: () => {
        state.gemini = { mtimeMs: st.mtimeMs, size: st.size, messageCount: parsed.messageCount }
        state.cursor = { byteOffset: st.size, ...(st.ino ? { ino: st.ino } : {}) }
      },
    }
  }
}
