import { createHash } from 'node:crypto'
import { readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { SessionConfig, SessionEvent } from '@biu/types/session'
import { BIU_TERMINAL_HANDOFF_MARKER } from '../../shared/index.ts'

// ───────────────────────── Public contracts ─────────────────────────

export const SILENCE_FALLBACK_MS = 2_500
export const DEFAULT_STALE_TURN_TIMEOUT_MS = 25_000

export type CliSyncProvider = 'claude' | 'codex' | 'gemini' | 'agy'

/** 把终端 cliId 归一为同步 provider id；不支持的返回 undefined。 */
export function normalizeSyncCliId(cliId: string | undefined): CliSyncProvider | undefined {
  const raw = String(cliId ?? '').trim().toLowerCase()
  if (raw === 'claude' || raw === 'claude-code') return 'claude'
  if (raw === 'codex') return 'codex'
  if (raw === 'gemini') return 'gemini'
  if (raw === 'agy' || raw === 'antigravity' || raw === 'antigravity-cli') return 'agy'
  return undefined
}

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
  /** True when the terminal was launched with an initial prompt (e.g. BIU handoff). */
  hasInitialPrompt?: boolean
  /** When true, drivers without per-cwd isolation (e.g. agy) wait for a user submit / initial prompt before scanning global dirs. */
  requireInputBeforeDiscovery?: boolean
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

// ───────────────────────── Cursor & parse context ─────────────────────────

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

export interface GeminiCursor {
  mtimeMs: number
  size: number
  messageCount: number
}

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

export function createParseContext(maxToolDetailChars = 8000): TranscriptParseContext {
  return { toolNames: new Map(), maxToolDetailChars }
}

// ───────────────────────── Driver contract ─────────────────────────

export interface DriverScanContext {
  homeDir: string
  cwd: string
  startedAt: number
}

export interface DriverDiscoverContext extends DriverScanContext {
  baseline: ReadonlySet<string>
  filePath?: string
  terminalSessionId: string
  claimedFiles: ReadonlyMap<string, string>
  now: number
  lastUserSubmitAt?: number
  requireInputBeforeDiscovery?: boolean
}

export interface SnapshotReadResult {
  events: CliSyncSessionEventInput[]
  fileSize?: number
  sessionId?: string
  commit: () => void
}

export interface CliSyncDriver {
  readonly provider: CliSyncProvider
  readonly isJsonSnapshot?: boolean
  readonly allowUntouchedSeedFork: boolean
  readonly resetParseContextOnAdopt?: boolean
  readonly adoptParsedSessionId?: boolean
  readonly supportsBackgroundWorkers?: boolean
  persistedCliKey?(cliId: string): string
  snapshotBaseline(ctx: DriverScanContext, excludeNewerThanStart?: boolean): Set<string>
  locateSessionFile(ctx: DriverScanContext, sid: string): string | undefined
  discoverNewFile(ctx: DriverDiscoverContext): string | undefined
  sessionIdFromFile(file: string): string | undefined
  parseLine?(line: string, parse: TranscriptParseContext, remoteSessionId?: string): CliSyncSessionEventInput[]
  flushPending?(parse: TranscriptParseContext): CliSyncSessionEventInput[]
  readSnapshot?(
    file: string,
    gemini: GeminiCursor,
    parse: TranscriptParseContext,
    applyCommit: (nextGemini: GeminiCursor, nextCursor: JsonlCursor) => void,
  ): Promise<SnapshotReadResult>
}

// ───────────────────────── Common parsing & fs helpers ─────────────────────────

const TRUNCATED_SUFFIX = '… (truncated)'

export function isBiuHandoffText(text: string): boolean {
  return text.trimStart().startsWith(BIU_TERMINAL_HANDOFF_MARKER)
}

export function capDetail(text: string, max: number): string {
  if (max > 0 && text.length > max) return text.slice(0, max) + TRUNCATED_SUFFIX
  return text
}

export function sha(text: string): string {
  return createHash('sha1').update(text).digest('hex').slice(0, 16)
}

export function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

export function asString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

export function asNonNegNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined
}

export function buildUsage(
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

export function stringifyArgs(v: unknown): string {
  if (typeof v === 'string') return v
  try {
    return JSON.stringify(v ?? {})
  } catch {
    return '{}'
  }
}

export function blocksToText(content: unknown): string {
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

export function parseJsonLine(line: unknown): Record<string, unknown> | undefined {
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

export function cwdCandidates(cwd: string): string[] {
  const set = new Set<string>([cwd])
  try {
    set.add(realpathSync(cwd))
  } catch {
    /* ignore */
  }
  return [...set]
}

export function listJsonlFiles(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => join(dir, f))
  } catch {
    return []
  }
}
