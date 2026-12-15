import { Service, type Context } from 'cordis'
import { getAccountService } from '@biu/host-account'
import { isVitestRuntime } from '@biu/host-runtime/env'
import { cloudUserWorkRoot, resolveCloudFolderPhysical } from '@biu/host-runtime/cloud-folders'
import {
  currentAccountId,
  currentPromptLocale,
  currentRequestWorkspaceId,
  normalizePromptLocale,
} from '@biu/host-runtime/data-paths'
import {
  bindObservability,
  getChatPort,
  getDatabasePort,
  getLlmPort,
  getObservabilityPort,
  getRealtimePort,
} from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { basename, isAbsolute, resolve } from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { platform } from 'node:os'
import type { LlmMessage } from '@biu/host-llm'
import { allocateRecordId } from '@biu/type-file-system'
import type { AgentSendOptions, AgentHandle, AgentTurn } from '@biu/types/agent-loop'
import {
  SESSION_FORMAT_VERSION,
  type SessionEvent,
  type SessionEventBody,
  type SessionMascot,
  type SessionProject,
  type SessionRecord,
  type SessionSummary,
  type SessionSummaryFilter,
  type SessionConfig,
  type MessageSender,
  isAutoSessionMascotName,
  nameFromSessionMascot,
  mergeSessionConfig,
  normalizeSessionConfig,
  isSessionCompactPoint,
  mergeContentEditFiles,
  sessionDisplayTitle,
} from '@biu/types/session'
import { buildSessionSummary, recordToSessionSummary } from './session-summary.ts'
import {
  advanceDerivedState,
  createDerivedState,
  deriveMessages,
  finalizeDerivedMessages,
  type DerivedState,
} from './derive-messages.ts'
import {
  ensureSessionMascot,
  isSessionMascot,
  mascotFromSessionId,
  pickSessionMascot,
  type SessionMascot as AssignedMascot,
} from './session-mascot.ts'
import { rebuildHealedEvents, type RebuildHealedEventsOptions } from './session-heal.ts'
import {
  formatUserMessagesForTitle,
  lastUserMessages,
  queryAgentsListPageAsync,
  sanitizeGeneratedTitle,
  sessionsCollection,
  titlePromptForLocale,
} from './sessions-collection.ts'
import type { AuthorizationService } from '@biu/host-account/authorization'

export type { SessionEvent, SessionEventBody, SessionProject, SessionRecord, SessionMascot, SessionConfig }
export { SESSION_FORMAT_VERSION, normalizeSessionConfig, mergeSessionConfig, deriveMessages }
export {
  findOpenTurnStep,
  healInterruptedTurnBodies,
  rebuildHealedEvents,
  type RebuildHealedEventsOptions,
} from './session-heal.ts'

export interface InputComposition {
  totalChars: number
  histChars: number
  curChars: number
  histPct: number
}

/**
 * 统计发给 LLM 的输入中「历史 turn」与「本次 turn」的字数占比。
 * 独立纯函数，不改 deriveMessages 投影逻辑。
 * - 划分：turn/start..turn/end 为一个 turn。「本次(cur)」= 最近一次 turn
 *   （进行中优先；若无进行中即 session idle 则取最后一个已完成的 turn），
 *   system prompt 计入本次。「历史(hist)」= 本次之前更早的所有 turn。
 * - 角色归类：user/message、assistant/message(含 tool_calls 的 arguments)、
 *   assistant/chunk、tool/call、tool/result 按所在 turn 计入；system/prompt、system/compact 计入当前 turn。
 * - 压缩点语义与 deriveMessages 对齐：仅统计最后一个压缩点之后的事件。
 * - 字数用字符长度。total 为 0 时各 pct 返回 0。
 */
export function statInputComposition(events: SessionEvent[]): InputComposition {
  const len = (s: string | null | undefined) => (s ? s.length : 0)
  const isCompact = (e: SessionEvent) => isSessionCompactPoint(e)

  // —— 第一遍：定位「本次(最近一次) turn」。
  //     与 deriveMessages 一致：仅统计最后一个压缩点之后的事件（无压缩点则全量）。
  //     语义：优先取「当前进行中 turn」(有 turn/start 无 turn/end)；
  //     若无进行中 turn（session idle），则取最后一个已开始的 turn 作为本次，
  //     而非把历史全部计为历史（否则 idle 时 histPct≈99%，失真）。
  //     本次之前更早的 turn = 历史(hist)。system prompt 始终计入本次(cur)。 ——
  const lastCompactIdx = events.reduce((acc, e, i) => (isCompact(e) ? i : acc), -1)
  const started: number[] = []
  const ended = new Set<number>()
  for (let i = lastCompactIdx >= 0 ? lastCompactIdx + 1 : 0; i < events.length; i++) {
    const e = events[i]
    if (e.type === 'turn/start') started.push(e.turn)
    else if (e.type === 'turn/end') ended.add(e.turn)
  }
  // 本次 turn = 进行中的最新 turn；若无进行中，取最后一个开始的 turn。
  let curTurn: number | null = null
  for (const t of started) {
    if (!ended.has(t) && (curTurn == null || t > curTurn)) curTurn = t
  }
  if (curTurn == null && started.length > 0) {
    curTurn = started[started.length - 1]
  }

  // —— 第二遍：按归属 turn 累计输入字数 ——
  let openTurn: number | null = null
  let systemChars = 0
  const byTurn = new Map<number, number>()

  const add = (owner: number | null, n: number) => {
    const key = owner ?? -1 // -1 表示 turn 边界外的孤立内容（归历史）
    byTurn.set(key, (byTurn.get(key) ?? 0) + n)
  }

  for (let i = lastCompactIdx >= 0 ? lastCompactIdx + 1 : 0; i < events.length; i += 1) {
    const event = events[i]!
    if (event.type === 'turn/start') {
      openTurn = event.turn
      continue
    }
    if (event.type === 'turn/end') {
      openTurn = null
      continue
    }
    switch (event.type) {
      case 'system/prompt':
      case 'system/compact':
        systemChars += len(event.text)
        break
      case 'user/message':
        add(openTurn, len(event.text))
        break
      case 'assistant/message':
        add(openTurn, len(event.text))
        for (const call of event.tool_calls ?? []) add(openTurn, len(call.arguments))
        break
      case 'assistant/chunk':
        add(openTurn, len(event.text))
        break
      case 'tool/call':
        add(openTurn, len(event.arguments))
        break
      case 'tool/result':
        if (!event.partial) add(openTurn, len(event.detail))
        break
    }
  }

  // 历史 = 本次 turn 之前更早的 turn 内容（含 turn 边界外孤立内容的 -1 键）；
  // 本次 = 最近一次 turn（进行中或最后一个已结束）的内容 + system prompt。
  let histChars = 0
  for (const [turn, chars] of byTurn) {
    if (turn !== curTurn) histChars += chars
  }
  let curChars = systemChars
  if (curTurn != null) curChars += byTurn.get(curTurn) ?? 0

  const totalChars = histChars + curChars
  if (totalChars === 0) {
    return { totalChars: 0, histChars: 0, curChars: 0, histPct: 0 }
  }
  const histPct = histChars / totalChars
  return { totalChars, histChars, curChars, histPct }
}


/** 粗略估算一段文本的 token 数（英文 ~1/4 字符，中日韩 ~1/1.5 字符）。 */
export function estimateTokens(text: string): number {
  const len = text.length
  if (len === 0) return 0
  let ascii = 0
  let cjk = 0
  for (let i = 0; i < len; i += 1) {
    const c = text.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const cp = text.codePointAt(i)!
      if (cp >= 0x20000) cjk += 1
      else ascii += 1
      i += 1
    } else if (c >= 0x2e80 && c <= 0x9fff) {
      cjk += 1
    } else {
      ascii += 1
    }
  }
  return Math.ceil(ascii / 4 + cjk / 1.5)
}

/**
 * O(1) 严格上界：任意 UTF-16 字符最多贡献 1/1.5 token（CJK 最高 1/1.5，ASCII 1/4，代理对 2 码元 <= 1/1.5）。
 * 只要所有消息上界之和 <= budgetTokens，就一定不超过预算，无需逐码点扫描整段文本。
 */
function msgTokensUpperBound(m: LlmMessage): number {
  const toolOverhead = typeof m.tool_calls?.length === 'number' ? m.tool_calls.length * 6 : 0
  if (Array.isArray(m.content)) {
    let n = 0
    for (const part of m.content) {
      if (part.type === 'text') n += Math.ceil(part.text.length / 1.5)
      else n += 1200
    }
    return n + toolOverhead
  }
  if (typeof m.content === 'string') {
    return Math.ceil(m.content.length / 1.5) + toolOverhead
  }
  const content = m.content == null ? '' : JSON.stringify(m.content)
  return Math.ceil(content.length / 1.5) + toolOverhead
}

function msgTokens(m: LlmMessage): number {
  if (Array.isArray(m.content)) {
    let n = 0
    for (const part of m.content) {
      if (part.type === 'text') n += estimateTokens(part.text)
      else n += 1200
    }
    return n + (typeof m.tool_calls?.length === 'number' ? m.tool_calls.length * 6 : 0)
  }
  const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')
  return estimateTokens(content) + (typeof m.tool_calls?.length === 'number' ? m.tool_calls.length * 6 : 0)
}

/**
 * 滑动窗口 + 预算：消息总量超过预算时，保留"开头稳定锚点 + 最近 N 条"，丢弃中间旧消息。
 * 开头保留使 system/前缀相对稳定（利于缓存命中）；最近保留当前上下文。不影响短会话（不超预算原样返回）。
 */
export function applyContextBudget(messages: LlmMessage[], budgetTokens: number, keepRecent = 14): LlmMessage[] {
  if (budgetTokens <= 0 || messages.length === 0) return messages
  let upperBound = 0
  for (let i = 0; i < messages.length; i += 1) {
    upperBound += msgTokensUpperBound(messages[i]!)
    if (upperBound > budgetTokens) break
  }
  if (upperBound <= budgetTokens) return messages
  const total = messages.reduce((s, m) => s + msgTokens(m), 0)
  if (total <= budgetTokens) return messages
  const head = Math.max(1, messages[0]?.role === 'system' ? 1 : 0)
  const start = messages.slice(0, head)
  const rest = messages.slice(head)
  let from = Math.max(0, rest.length - keepRecent)
  while (from > 0 && rest[from]?.role === 'tool') from -= 1
  let tail = rest.slice(from)
  while (tail.length && tail[0]?.role === 'tool') {
    if (from === 0) break
    from -= 1
    tail = rest.slice(from)
  }
  while (tail.length) {
    const last = tail[tail.length - 1]
    if (last?.role === 'assistant' && last.tool_calls?.length) {
      const need = last.tool_calls.length
      const have = rest.length - (from + tail.length)
      if (have >= need && rest.slice(from + tail.length, from + tail.length + need).every((item) => item.role === 'tool')) {
        tail = rest.slice(from, from + tail.length + need)
        break
      }
      tail = tail.slice(0, -1)
      continue
    }
    break
  }
  return [...start, ...tail]
}

function forkSessionTitle(source: SessionRecord): string {
  const base = sessionDisplayTitle(source).trim()
  if (!base) return '未命名副本'
  const suffix = '的副本'
  return `${base.slice(0, Math.max(1, 80 - suffix.length))}${suffix}`
}

/** 判断会话当前标题是否仍是默认占位名（空、id 前缀或形象名），避免覆盖用户显式命名。 */
export function hasDefaultSessionTitle(
  record: Pick<SessionRecord, 'id' | 'config' | 'mascot'>,
): boolean {
  const current = record.config?.title?.trim() ?? ''
  if (!current) return true
  if (current === record.id.slice(0, 8)) return true
  if (record.mascot && isAutoSessionMascotName(current, record.mascot)) return true
  return false
}

const DEFAULT_MAX_SESSION_CACHE = 256
const DEFAULT_MAX_SESSION_CACHE_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_SUMMARY_CACHE = 2048
const STREAM_PERSIST_MS = isVitestRuntime() ? 80 : 400
const SESSION_DIRTY_SEQS = Symbol.for('biu.session.dirtySeqs')
const SESSION_FORCE_REPLACE = Symbol.for('biu.session.forceReplace')
const DEFAULT_VIEW_ACCESS = (_id: string, _record?: { id?: unknown }) => false

function sessionCacheMaxEntries(): number {
  const raw = Number(process.env.BIU_SESSION_CACHE_MAX)
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_MAX_SESSION_CACHE
}

function sessionCacheMaxBytes(): number {
  const raw = Number(process.env.BIU_SESSION_CACHE_MAX_BYTES)
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_MAX_SESSION_CACHE_BYTES
}

function summaryCacheMaxEntries(): number {
  const raw = Number(process.env.BIU_SESSION_SUMMARY_CACHE_MAX)
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_MAX_SUMMARY_CACHE
}

function cloneSummary(summary: SessionSummary): SessionSummary {
  return {
    id: summary.id,
    version: summary.version,
    eventCount: summary.eventCount,
    title: summary.title,
    updatedAt: summary.updatedAt,
    ...(summary.lastMessageAt ? { lastMessageAt: summary.lastMessageAt } : {}),
    ...(summary.project ? { project: { ...summary.project } } : {}),
    ...(summary.mascot ? { mascot: { ...summary.mascot } } : {}),
    ...(summary.config ? { config: { ...summary.config } } : {}),
  }
}

function markDirtySeq(record: SessionRecord, seq: number) {
  if (seq < 0) return
  const carrier = record as SessionRecord & { [SESSION_DIRTY_SEQS]?: Set<number> }
  let set = carrier[SESSION_DIRTY_SEQS]
  if (!set) {
    set = new Set<number>()
    carrier[SESSION_DIRTY_SEQS] = set
  }
  set.add(seq)
}

function markForceReplace(record: SessionRecord) {
  const carrier = record as SessionRecord & {
    [SESSION_DIRTY_SEQS]?: Set<number>
    [SESSION_FORCE_REPLACE]?: boolean
  }
  Object.defineProperty(carrier, SESSION_FORCE_REPLACE, {
    value: true,
    configurable: true,
    enumerable: false,
    writable: true,
  })
  carrier[SESSION_DIRTY_SEQS]?.clear()
}

function estimateEventBytes(event: SessionEvent): number {
  let bytes = 64
  switch (event.type) {
    case 'system/prompt':
    case 'system/compact':
    case 'assistant/chunk':
      bytes += event.text.length * 2
      break
    case 'user/message':
      bytes += event.text.length * 2
      if (event.images?.length) {
        for (const img of event.images) {
          bytes += (img.url?.length ?? 0) * 2 + (img.path?.length ?? 0) * 2 + 64
        }
      }
      break
    case 'assistant/message':
      bytes += event.text.length * 2
      if (event.tool_calls?.length) {
        for (const call of event.tool_calls) {
          bytes += (call.name.length + call.arguments.length + call.id.length) * 2 + 48
        }
      }
      break
    case 'tool/call':
      bytes += (event.name.length + event.arguments.length + event.id.length) * 2
      break
    case 'tool/result':
      bytes += (event.name.length + event.detail.length + event.id.length) * 2
      break
    case 'content/edits':
      bytes += event.files.length * 160
      break
  }
  return bytes
}

function estimateRecordBytes(record: SessionRecord): number {
  let bytes = 256
  for (let i = 0; i < record.events.length; i += 1) {
    bytes += estimateEventBytes(record.events[i]!)
  }
  return bytes
}

function nextPersistedSeq(events: SessionEvent[]): number {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const seq = events[i]!.seq
    if (seq >= 0) return seq + 1
  }
  return 0
}

function dropTrailingTransientTextChunks(record: SessionRecord): number {
  let droppedBytes = 0
  while (record.events.length > 0) {
    const tail = record.events[record.events.length - 1]!
    if (tail.seq < 0 && tail.type === 'assistant/chunk' && tail.channel !== 'reasoning') {
      droppedBytes += estimateEventBytes(tail)
      record.events.pop()
      continue
    }
    break
  }
  return droppedBytes
}

function promoteTrailingTransientChunks(record: SessionRecord) {
  let firstNeg = record.events.length
  while (firstNeg > 0 && record.events[firstNeg - 1]!.seq < 0) {
    firstNeg -= 1
  }
  if (firstNeg >= record.events.length) return
  let nextSeq = firstNeg > 0 ? Math.max(0, record.events[firstNeg - 1]!.seq + 1) : 0
  for (let i = firstNeg; i < record.events.length; i += 1) {
    record.events[i]!.seq = nextSeq
    nextSeq += 1
  }
}

function findLastBeforeEnd<T>(items: T[], predicate: (item: T) => boolean): T | undefined {
  for (let i = items.length - 2; i >= 0; i -= 1) {
    const item = items[i]
    if (item !== undefined && predicate(item)) return item
  }
  return undefined
}

export class SessionsService extends Service {
  private cache = new Map<string, SessionRecord>()
  private summaryCache = new Map<string, { scope: string; summary: SessionSummary }>()
  private derivedCache = new Map<
    string,
    {
      eventsRef: SessionEvent[]
      len: number
      lastSeq: number
      lastTs: number
      omitKey: string
      state: DerivedState
    }
  >()
  private compCache = new Map<
    string,
    { eventsRef: SessionEvent[]; len: number; lastSeq: number; lastTs: number; value: InputComposition }
  >()
  private cacheBytes = new Map<string, number>()
  private totalCacheBytes = 0
  private cacheHits = 0
  private cacheMisses = 0
  private summaryCacheHits = 0
  private summaryCacheMisses = 0
  private disposed = false
  private healInFlight: Promise<void> | null = null
  private transientSeq = -1_000_000
  private defaultSessionPromise: Promise<string> | null = null
  private autoRenaming = new Set<string>()
  private agents?: {
    isBusy(id: string): boolean
    inboxPending(id: string): number
    get?(id: string): { cancel(): void } | undefined
  }
  private _viewAccess: (id: string, record?: { id?: unknown }) => boolean = DEFAULT_VIEW_ACCESS
  private hasCustomViewAccess = false
  /** 视图授权能不能看见这条会话。由数据库在启动时接上。 */
  get viewAccess(): (id: string, record?: { id?: unknown }) => boolean {
    return this._viewAccess
  }
  set viewAccess(fn: (id: string, record?: { id?: unknown }) => boolean) {
    this._viewAccess = fn
    this.hasCustomViewAccess = fn !== DEFAULT_VIEW_ACCESS
  }

  private nextTransientSeq(): number {
    this.transientSeq -= 1
    return this.transientSeq
  }

  private summaryCacheScopeKey(): string {
    const reqWs = currentRequestWorkspaceId().trim()
    if (reqWs && getRuntimePolicy().authzMode === 'rbac') return reqWs
    const filter = this.workspaceSummaryFilter()
    const wsId = reqWs || filter?.workspaceId?.trim() || ''
    if (!wsId) return ''
    const includeUnclaimed =
      Boolean(filter?.includeUnclaimed) && (!reqWs || filter?.workspaceId?.trim() === reqWs)
    return includeUnclaimed ? `${wsId}\0+u` : wsId
  }

  private async summaryCacheScopeKeyAsync(): Promise<string> {
    const reqWs = currentRequestWorkspaceId().trim()
    if (reqWs && getRuntimePolicy().authzMode === 'rbac') return reqWs
    const filter = await this.workspaceSummaryFilterAsync()
    const wsId = reqWs || filter?.workspaceId?.trim() || ''
    if (!wsId) return ''
    const includeUnclaimed =
      Boolean(filter?.includeUnclaimed) && (!reqWs || filter?.workspaceId?.trim() === reqWs)
    return includeUnclaimed ? `${wsId}\0+u` : wsId
  }

  private getSummaryFromCache(id: string, explicitScope?: string): SessionSummary | undefined {
    const scope = explicitScope ?? this.summaryCacheScopeKey()
    const hit = this.summaryCache.get(id)
    if (!hit || hit.scope !== scope) return undefined
    this.summaryCache.delete(id)
    this.summaryCache.set(id, hit)
    return hit.summary
  }

  private setSummaryCache(id: string, summary: SessionSummary, explicitScope?: string) {
    const scope = explicitScope ?? this.summaryCacheScopeKey()
    const clean = cloneSummary(summary)
    if (this.summaryCache.has(id)) {
      this.summaryCache.delete(id)
    } else if (this.summaryCache.size >= summaryCacheMaxEntries()) {
      const oldest = this.summaryCache.keys().next().value
      if (oldest !== undefined) this.summaryCache.delete(oldest)
    }
    this.summaryCache.set(id, { scope, summary: clean })
  }

  private evictDerivedCaches(id: string) {
    this.derivedCache.delete(id)
    this.compCache.delete(id)
    this.summaryCache.delete(id)
  }

  private deleteCache(id: string) {
    this.evictDerivedCaches(id)
    if (!this.cache.has(id)) return
    this.cache.delete(id)
    const prev = this.cacheBytes.get(id) ?? 0
    this.cacheBytes.delete(id)
    this.totalCacheBytes = Math.max(0, this.totalCacheBytes - prev)
  }

  /**
   * Drop cached session record/summaries when another distributed pod (e.g. headless `cloud-worker`)
   * persisted newer turns/events to shared SQL storage.
   */
  invalidateCache(id: string) {
    if (!id) return
    if (this.persistTimers.has(id) || this.agents?.isBusy?.(id)) return
    this.deleteCache(id)
  }

  private updateCacheBytes(id: string, bytes: number) {
    const prev = this.cacheBytes.get(id) ?? 0
    this.cacheBytes.set(id, bytes)
    this.totalCacheBytes = Math.max(0, this.totalCacheBytes - prev + bytes)
  }

  private adjustCacheBytes(id: string, delta: number) {
    if (!this.cache.has(id) || delta === 0) return
    const prev = this.cacheBytes.get(id) ?? 0
    const next = Math.max(256, prev + delta)
    this.cacheBytes.set(id, next)
    this.totalCacheBytes = Math.max(0, this.totalCacheBytes - prev + next)
  }

  private evictCache(protectedId?: string) {
    const maxEntries = sessionCacheMaxEntries()
    const maxBytes = sessionCacheMaxBytes()
    if (this.cache.size <= maxEntries && this.totalCacheBytes <= maxBytes) return
    for (const candidate of this.cache.keys()) {
      if (candidate === protectedId) continue
      if (this.persistTimers.has(candidate)) continue
      if (this.agents?.isBusy?.(candidate)) continue
      const record = this.cache.get(candidate)
      const preservedSummary = this.summaryCache.get(candidate)
      this.deleteCache(candidate)
      if (preservedSummary) {
        this.setSummaryCache(candidate, preservedSummary.summary, preservedSummary.scope)
      } else if (record) {
        this.setSummaryCache(candidate, recordToSessionSummary(record))
      }
      if (this.cache.size <= maxEntries && this.totalCacheBytes <= maxBytes) break
    }
  }

  private setCache(id: string, record: SessionRecord, knownBytes?: number) {
    const isHit = this.cache.has(id)
    if (isHit) {
      this.cache.delete(id)
    }
    this.cache.set(id, record)
    if (knownBytes !== undefined) {
      this.updateCacheBytes(id, knownBytes)
    } else if (!isHit || !this.cacheBytes.has(id)) {
      this.updateCacheBytes(id, estimateRecordBytes(record))
    }
    this.evictCache(id)
  }

  constructor(ctx: Context) {
    super(ctx, 'sessions')
    ctx.inject(['agents'], (inner) => {
      const next = inner.agents as {
        isBusy(id: string): boolean
        inboxPending(id: string): number
        get?(id: string): { cancel(): void } | undefined
      }
      this.agents = next
      return () => {
        if (this.agents === next) this.agents = undefined
      }
    })
    ctx.sessionStore?.setWorkspaceFilterResolver?.(() => this.workspaceSummaryFilter())
    ctx.effect(() => {
      ctx.sessionStore?.setWorkspaceFilterResolver?.(() => this.workspaceSummaryFilter())
      const offStatus = ctx.on('agent/status', (payload) => {
        if (payload?.status === 'idle') {
          this.evictCache(payload.sessionId)
        }
      })
      const rt = getRealtimePort(ctx)
      const offRealtimeInvalidate =
        rt?.isDistributed === true
          ? rt.subscribe<{ sessionId?: string }>('biu:sessions:invalidate', (msg) => {
              if (msg.originNodeId && msg.originNodeId === rt.nodeId) return
              const sid = typeof msg.payload?.sessionId === 'string' ? msg.payload.sessionId.trim() : ''
              if (sid) this.invalidateCache(sid)
            })
          : null
      return () => {
        this.disposed = true
        offStatus()
        offRealtimeInvalidate?.()
        for (const [id, timer] of this.persistTimers) {
          clearTimeout(timer)
          const record = this.cache.get(id)
          if (record) {
            void this.runWithObs('sessions:persist', () => this.saveRecord(record)).catch(() => undefined)
          }
        }
        this.persistTimers.clear()
        ctx.sessionStore?.setWorkspaceFilterResolver?.(null)
      }
    }, 'sessions.persist-timers')
    ctx.inject(['database'], (inner) => {
      inner.database.register(
        sessionsCollection({
          listSummaries: () => this.listSummaries(),
          listPage: (query) => this.listPage(query),
          peekSummary: (id) => this.peekSummary(id),
          peekSummaryAsync: (id) => this.peekSummaryAsync(id),
          rename: (id, title) => this.rename(id, title),
          patchConfig: (id, patch) => this.patchConfig(id, patch),
          delete: (id) => this.delete(id),
          create: (opts) => this.create(opts?.id, opts),
          require: (id) => this.require(id),
          setProject: (id, project) => this.setProject(id, project),
          isBusy: (id) => Boolean(this.agents?.isBusy(id)),
          inboxPending: (id) => Number(this.agents?.inboxPending(id) ?? 0),
          suggestTitle: (id, messages, locale) => this.suggestTitleFromUserMessages(id, messages, locale),
          sendMessage: (id, text, opts) => this.sendMessage(id, text, opts),
          fork: (id) => this.fork(id),
          cancel: (id) => {
            const wasBusy = Boolean(this.agents?.isBusy(id))
            this.agents?.get?.(id)?.cancel()
            return wasBusy
          },
        }),
      )
    })

    bindObservability(ctx, 'sessions.observability', (obs) => [
      obs.registerGauge('sessions', () => ({
        cacheEntries: this.cache.size,
        cacheBytes: this.totalCacheBytes,
        summaryCacheEntries: this.summaryCache.size,
        persistTimers: this.persistTimers.size,
        derivedCacheSize: this.derivedCache.size,
      })),
      obs.registerCacheStat('sessions.cache', () => this.getCacheStats()),
      obs.registerCacheStat('sessions.summaryCache', () => this.getSummaryCacheStats()),
    ])
  }

  async create(
    id: string = allocateRecordId(),
    opts: { title?: string; config?: SessionConfig; locale?: string } = {},
  ) {
    const normalizedLocale =
      normalizePromptLocale(opts.locale) ??
      normalizePromptLocale(opts.config?.locale) ??
      currentPromptLocale()
    const used = await this.collectUsedMascots()
    const mascot = pickSessionMascot(id, used)
    const title = opts.title?.trim() || nameFromSessionMascot(mascot, normalizedLocale ?? opts.locale)
    const now = Date.now()
    const seeded = normalizeSessionConfig({
      ...(opts.config ?? {}),
      ...(normalizedLocale ? { locale: normalizedLocale } : {}),
      title,
      createdAt: Number(opts.config?.createdAt) > 0 ? opts.config?.createdAt : now,
    })
    const record: SessionRecord = {
      id,
      version: SESSION_FORMAT_VERSION,
      events: [{ type: 'session/open', version: SESSION_FORMAT_VERSION, seq: 0, ts: now }],
      mascot,
      ...(seeded ? { config: seeded } : {}),
    }
    await this.persist(record)
    await this.attachSessionAsync(record.id)
    await getDatabasePort(this.ctx)?.touchActor?.('/agents', record.id)
    return record
  }

  /** 会话列表为空时补一条；并发刷新共用同一次创建，避免首屏产生多个默认会话。 */
  async ensureDefaultSession() {
    if (!this.defaultSessionPromise) {
      this.defaultSessionPromise = (async () => {
        const existing = await this.ctx.sessionStore.list()
        if (existing[0]) return existing[0]
        return (await this.create()).id
      })()
    }
    const pending = this.defaultSessionPromise
    try {
      return await pending
    } finally {
      if (this.defaultSessionPromise === pending) this.defaultSessionPromise = null
    }
  }

  private runWithObs<T>(label: string, fn: () => T): T {
    const obs = getObservabilityPort(this.ctx)
    if (obs?.runWithObsContext) {
      return obs.runWithObsContext(label, fn)
    }
    return fn()
  }

  getCacheStats(): { size: number; maxSize: number; hits: number; misses: number } {
    return {
      size: this.cache.size,
      maxSize: sessionCacheMaxEntries(),
      hits: this.cacheHits,
      misses: this.cacheMisses,
    }
  }

  getSummaryCacheStats(): { size: number; maxSize: number; hits: number; misses: number } {
    return {
      size: this.summaryCache.size,
      maxSize: summaryCacheMaxEntries(),
      hits: this.summaryCacheHits,
      misses: this.summaryCacheMisses,
    }
  }

  /** 同步读缓存（Agent 工具解析会话项目根时用）。 */
  peek(id: string) {
    return this.cache.get(id)
  }

  async get(id: string) {
    const hit = this.cache.get(id)
    if (hit) {
      this.cacheHits += 1
      this.setCache(id, hit)
      return hit
    }
    this.cacheMisses += 1
    const loaded = await this.ctx.sessionStore.load(id)
    if (!loaded) return loaded
    loaded.mascot =
      loaded.mascot && isSessionMascot(loaded.mascot)
        ? ensureSessionMascot(loaded.id, loaded.mascot)
        : mascotFromSessionId(loaded.id)
    const healed = await this.healOpenTurnsOnLoad(loaded)
    this.setCache(id, healed)
    await this.attachSessionAsync(id)
    return healed
  }

  /** 精确读取单条历史事件：命中缓存走内存，未命中直接按索引查单行 SQLite，避免全量解析整条会话。 */
  async getEvent(id: string, seq: number): Promise<SessionEvent | undefined> {
    const hit = this.cache.get(id)
    if (hit) {
      this.cacheHits += 1
      return hit.events.find((event) => event.seq === seq)
    }
    if (typeof this.ctx.sessionStore.loadEvent === 'function') {
      this.cacheMisses += 1
      return this.ctx.sessionStore.loadEvent(id, seq)
    }
    const loaded = await this.get(id)
    return loaded?.events.find((event) => event.seq === seq)
  }

  /**
   * 增量拉取 `seq > afterSeq` 的事件切片 + 轻量元信息（不加载全部 100 轮历史）。
   * 命中内存缓存直接从尾部切片；未命中优先走 SQLite `(session_id, seq)` 索引范围扫描。
   */
  async getEventsAfter(
    id: string,
    afterSeq: number,
  ): Promise<
    | {
        meta: Omit<SessionRecord, 'events'>
        events: SessionEvent[]
        totalEvents: number
        latestSeq: number
      }
    | undefined
  > {
    const hit = this.cache.get(id)
    if (hit) {
      this.cacheHits += 1
      const { events, ...meta } = hit
      const filtered: SessionEvent[] = []
      let latestSeq = -1
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i]!
        if (ev.seq >= 0 && ev.seq > latestSeq) latestSeq = ev.seq
        if (ev.seq > afterSeq) {
          filtered.push(ev)
        } else if (ev.seq >= 0 && ev.seq <= afterSeq) {
          break
        }
      }
      filtered.reverse()
      return { meta, events: filtered, totalEvents: events.length, latestSeq }
    }
    if (typeof this.ctx.sessionStore.loadEventsAfter === 'function') {
      this.cacheMisses += 1
      return this.ctx.sessionStore.loadEventsAfter(id, afterSeq)
    }
    const loaded = await this.get(id)
    if (!loaded) return undefined
    const { events, ...meta } = loaded
    const filtered = events.filter((ev) => ev.seq > afterSeq)
    const latestSeq = events.reduce((max, ev) => (ev.seq >= 0 && ev.seq > max ? ev.seq : max), -1)
    return { meta, events: filtered, totalEvents: events.length, latestSeq }
  }

  /** 用来自受信任同步端的完整记录替换本地缓存与持久化副本。 */
  async replace(record: SessionRecord) {
    this.clearPersistTimer(record.id)
    markForceReplace(record)
    this.setCache(record.id, record, estimateRecordBytes(record))
    await this.saveRecord(record)
    const stamped = Number((record as { updatedAt?: number }).updatedAt)
    const updatedAt = Number.isFinite(stamped) && stamped > 0 ? stamped : Date.now()
    const scope = await this.summaryCacheScopeKeyAsync()
    this.setSummaryCache(record.id, recordToSessionSummary(record, updatedAt), scope)
    await this.attachSessionAsync(record.id)
    await getDatabasePort(this.ctx)?.touchActor?.('/agents', record.id)
    return record
  }

  /**
   * 启动时把磁盘上崩溃残留的 partial / 未闭合 turn 修完并写回。
   * 优先通过单次轻量索引扫描只捞取需要修复的候选会话，并以批量查询加载，
   * 避免启动时把全库空闲历史会话逐条加载并重放事件流。
   */
  async healPersistedLogs() {
    if (this.healInFlight) return this.healInFlight
    const task = this.runWithObs('boot:sessions', async () => {
      if (this.disposed) return
      // 让出事件循环，登录和第一次打开会话不用等启动扫描完成。
      await new Promise((resolve) => setImmediate(resolve))
      if (this.disposed) return

      let candidateIds: string[] | undefined
      if (typeof this.ctx.sessionStore.findHealCandidateIds === 'function') {
        try {
          candidateIds = await this.ctx.sessionStore.findHealCandidateIds()
        } catch {
          return
        }
      }

      if (candidateIds === undefined) {
        try {
          candidateIds = await this.list()
        } catch {
          return
        }
      }

      if (this.disposed || candidateIds.length === 0) return

      const healColdRecord = async (record: SessionRecord) => {
        if (this.disposed) return
        if (this.cache.has(record.id) || this.persistTimers.has(record.id) || this.agents?.isBusy?.(record.id)) {
          return
        }
        const rebuilt = rebuildHealedEvents(record.events)
        if (!rebuilt) return
        if (this.disposed || this.cache.has(record.id) || this.persistTimers.has(record.id) || this.agents?.isBusy?.(record.id)) {
          return
        }
        record.events = rebuilt
        markForceReplace(record)
        this.evictDerivedCaches(record.id)
        await this.saveRecord(record)
        this.ctx.logger('sessions').info(
          `healed interrupted session log session=${record.id} events=${rebuilt.length}`,
        )
      }

      const HEAL_BATCH_SIZE = 16
      for (let offset = 0; offset < candidateIds.length; offset += HEAL_BATCH_SIZE) {
        if (this.disposed) return
        if (offset > 0) {
          await new Promise((resolve) => setImmediate(resolve))
          if (this.disposed) return
        }
        const batchIds = candidateIds
          .slice(offset, offset + HEAL_BATCH_SIZE)
          .filter((id) => !this.cache.has(id) && !this.persistTimers.has(id) && !this.agents?.isBusy?.(id))
        if (batchIds.length === 0) continue

        if (typeof this.ctx.sessionStore.loadMany === 'function') {
          try {
            const loaded = await this.ctx.sessionStore.loadMany(batchIds)
            for (const record of loaded.values()) {
              try {
                await healColdRecord(record)
              } catch {
                /* 单条坏日志不挡启动 */
              }
            }
            continue
          } catch {
            /* 批量读取中存在单条坏记录时退回逐条容错加载 */
          }
        }

        for (const id of batchIds) {
          if (this.disposed) return
          if (this.cache.has(id) || this.persistTimers.has(id) || this.agents?.isBusy?.(id)) continue
          try {
            const record = await this.ctx.sessionStore.load(id)
            if (record) await healColdRecord(record)
          } catch {
            /* 单条坏日志不挡启动 */
          }
        }
      }
    }).finally(() => {
      if (this.healInFlight === task) this.healInFlight = null
    })
    this.healInFlight = task
    return task
  }

  /**
   * 从磁盘拉起时：强行闭合未结束的 step/turn。
   * 重启后进程内 agent 已空，但日志若仍开着 turn，UI/Live 会一直显示 running，再发消息也会叠 turn。
   */
  private async healOpenTurnsOnLoad(record: SessionRecord): Promise<SessionRecord> {
    const rebuilt = rebuildHealedEvents(record.events)
    if (!rebuilt) return record
    record.events = rebuilt
    markForceReplace(record)
    this.evictDerivedCaches(record.id)
    await this.persist(record)
    this.ctx.logger('sessions').info(
      `healed interrupted session log session=${record.id} events=${rebuilt.length}`,
    )
    return record
  }

  async require(id: string) {
    const record = await this.get(id)
    if (!record) throw new Error(`unknown session: ${id}`)
    return record
  }

  /**
   * 对外派工：向指定 session 的 agent 发送一条消息并启动回合。
   * 遵循封装原则——外部只依赖 Session，不直接操控 Agent。
   */
  async sendMessage(id: string, text: string, opts?: { wait?: boolean; sender?: MessageSender }): Promise<AgentTurn> {
    const handle = await this.agentHandle(id)
    return handle.send(text, opts as AgentSendOptions | undefined)
  }

  /** 内部：拿到某 session 的 AgentHandle（封装在 session 层面，外部不可见 Agent 细节）。 */
  private async agentHandle(id: string): Promise<AgentHandle> {
    if (this.agentFactory) return this.agentFactory(id)
    throw new Error('agent factory not installed: agents 插件未就绪')
  }

  /**
   * 由 agents 插件在启动时安装"按 session 取 AgentHandle"的工厂。
   * 通过回调解耦，避免 sessions ↔ agents 的循环依赖：agents 依赖 sessions（单向），
   * 反向能力由 agents 通过此方法注入。
   */
  installAgentFactory(factory: (id: string) => Promise<AgentHandle> | AgentHandle): void {
    this.agentFactory = factory
  }

  private agentFactory: ((id: string) => Promise<AgentHandle> | AgentHandle) | null = null

  /** 合并写入会话配置；传 null/空字符串可清除 title / systemPrompt。 */
  async patchConfig(
    id: string,
    patch: Omit<SessionConfig, 'title' | 'systemPrompt' | 'inspector' | 'goal' | 'maxSteps'> & {
      title?: string | null
      systemPrompt?: string | null
      inspector?: SessionConfig['inspector'] | null
      goal?: SessionConfig['goal'] | null
      maxSteps?: number | null
    },
  ) {
    const record = await this.require(id)
    const next = mergeSessionConfig(record.config, patch)
    if (next) record.config = next
    else delete record.config
    await this.persist(record)
    return record
  }

  async rename(id: string, title: string) {
    return this.patchConfig(id, { title })
  }

  /**
   * 首个完整回复结束后自动触发 `/agents/<id>` 的 `rename` 动作起名：
   * - 仅在首轮完成（completedTurns === 1）且标题仍为默认名时触发，不覆盖用户显式命名；
   * - 优先走 `database.action('/agents/<id>', 'rename', { onlyIfUnchanged: true })`，复用同一套命名逻辑并自动广播列表刷新；
   * - 失败静默忽略，绝不阻断或污染主对话。
   */
  async autoRenameOnFirstReply(id: string, locale?: string | null): Promise<string | null> {
    if (this.autoRenaming.has(id) || this.disposed) return null
    return this.runWithObs('sessions:auto-rename', async () => {
      let record: SessionRecord | undefined
      try {
        record = await this.get(id)
      } catch {
        return null
      }
      if (!record) return null
      const completedTurns = record.events.filter(
        (event) => event.type === 'turn/end' && event.reason === 'complete',
      ).length
      if (completedTurns !== 1) return null
      if (!hasDefaultSessionTitle(record)) return null
      const userMessages = lastUserMessages(record.events)
      if (!userMessages.length) return null

      const resolvedLocale =
        normalizePromptLocale(locale) ??
        currentPromptLocale() ??
        normalizePromptLocale(record.config?.locale)

      this.autoRenaming.add(id)
      try {
        const database = getDatabasePort(this.ctx)
        if (database?.action) {
          const res = await database.action(`/agents/${id}`, 'rename', {
            onlyIfUnchanged: true,
            ...(resolvedLocale ? { locale: resolvedLocale } : {}),
          })
          const title = String(res?.result?.title ?? '').trim()
          return res?.result?.skipped ? null : (title || null)
        }
        const initialTitle = record.config?.title?.trim() ?? ''
        const title = sanitizeGeneratedTitle(
          await this.suggestTitleFromUserMessages(id, userMessages, resolvedLocale),
        )
        if (!title) return null
        const latest = await this.get(id)
        if (!latest || (latest.config?.title?.trim() ?? '') !== initialTitle) return null
        await this.rename(id, title)
        return title
      } catch {
        return null
      } finally {
        this.autoRenaming.delete(id)
      }
    })
  }

  async suggestTitleFromUserMessages(
    id: string,
    messages: Array<{ text: string; ts: number }>,
    locale?: string | null,
  ) {
    const chat = getChatPort(this.ctx)
    const llm = getLlmPort(this.ctx)
    if (!chat?.resolveLlm || !llm?.forConfig) throw new Error('模型未就绪')
    const config = chat.resolveLlm<{
      apiKey?: string
      model?: string
      provider?: string
      baseUrl?: string
      thinking?: string
    }>(id)
    if (!String(config.apiKey ?? '').trim()) throw new Error('未配置模型 API Key')
    const numbered = formatUserMessagesForTitle(messages)
    const resolvedLocale =
      normalizePromptLocale(locale) ??
      currentPromptLocale() ??
      normalizePromptLocale(this.peek(id)?.config?.locale)
    const client = llm.forConfig<
      {
        provider: string
        apiKey: string
        model: string
        baseUrl?: string
        thinking?: 'enabled' | 'disabled'
      },
      { chat: (messages: LlmMessage[], tools?: unknown[]) => Promise<{ content?: string | null }> }
    >({
      ...config,
      provider: config.provider ?? '',
      apiKey: config.apiKey ?? '',
      model: config.model ?? '',
      thinking: 'disabled',
    })
    const reply = await client.chat(
      [
        { role: 'system', content: titlePromptForLocale(resolvedLocale) },
        { role: 'user', content: numbered },
      ],
      [],
    )
    const title = sanitizeGeneratedTitle(String(reply.content ?? ''))
    if (!title) throw new Error('模型没有给出标题')
    return title
  }

  private applyEventToRecord(
    id: string,
    record: SessionRecord,
    body: SessionEventBody,
    now: number,
  ): {
    storedEvent: SessionEvent
    wireEvent: SessionEvent | null
    persistMode: 'none' | 'schedule' | 'immediate'
  } {
    // 流式 assistant/chunk 仅驻留内存并走 WS 推送，绝不每 400ms 触发跨库同步 SQLite 写入；
    // 同通道连续 chunk 在内存中原地合并，正文的瞬态 chunk 在 assistant/message 落盘时自动回收。
    if (body.type === 'assistant/chunk') {
      const last = record.events.at(-1)
      if (body.channel === 'reasoning') {
        if (last?.type === 'assistant/chunk' && last.channel === 'reasoning') {
          last.text += body.text
          last.ts = now
          markDirtySeq(record, last.seq)
          this.adjustCacheBytes(id, body.text.length * 2)
          this.setCache(id, record)
          const wireEvent: SessionEvent = { ...body, seq: this.nextTransientSeq(), ts: now }
          return { storedEvent: last, wireEvent, persistMode: 'none' }
        }
        promoteTrailingTransientChunks(record)
        const event: SessionEvent = { ...body, seq: nextPersistedSeq(record.events), ts: now }
        record.events.push(event)
        this.adjustCacheBytes(id, estimateEventBytes(event))
        this.setCache(id, record)
        return { storedEvent: event, wireEvent: event, persistMode: 'none' }
      }
      if (last?.type === 'assistant/chunk' && last.channel !== 'reasoning' && last.seq < 0) {
        last.text += body.text
        last.ts = now
        this.adjustCacheBytes(id, body.text.length * 2)
        this.setCache(id, record)
        const wireEvent: SessionEvent = { ...body, seq: this.nextTransientSeq(), ts: now }
        return { storedEvent: last, wireEvent, persistMode: 'none' }
      }
      const event: SessionEvent = { ...body, seq: this.nextTransientSeq(), ts: now }
      record.events.push(event)
      this.adjustCacheBytes(id, estimateEventBytes(event))
      this.setCache(id, record)
      return { storedEvent: event, wireEvent: event, persistMode: 'none' }
    }

    if (body.type === 'assistant/message') {
      const dropped = dropTrailingTransientTextChunks(record)
      if (dropped > 0) {
        this.adjustCacheBytes(id, -dropped)
        this.evictDerivedCaches(id)
      }
    } else {
      promoteTrailingTransientChunks(record)
    }

    const event: SessionEvent = { ...body, seq: nextPersistedSeq(record.events), ts: now }
    record.events.push(event)
    this.adjustCacheBytes(id, estimateEventBytes(event))
    this.setCache(id, record)

    if (body.type === 'content/edits') {
      const existing = findLastBeforeEnd(record.events, (item) => item.type === 'content/edits' && item.turn === body.turn)
      if (existing && existing.type === 'content/edits') {
        const beforeBytes = estimateEventBytes(existing)
        existing.files = mergeContentEditFiles(existing.files, body.files)
        existing.ts = event.ts
        record.events.pop()
        markDirtySeq(record, existing.seq)
        this.compCache.delete(id)
        this.adjustCacheBytes(id, estimateEventBytes(existing) - beforeBytes - estimateEventBytes(event))
        return { storedEvent: existing, wireEvent: existing, persistMode: 'schedule' }
      }
      return { storedEvent: event, wireEvent: event, persistMode: 'schedule' }
    }
    if (body.type === 'tool/call') {
      const existing = findLastBeforeEnd(record.events, (item) => item.type === 'tool/call' && item.id === body.id)
      if (existing && existing.type === 'tool/call') {
        const prevArgs = existing.arguments
        const beforeBytes = estimateEventBytes(existing)
        existing.name = body.name || existing.name
        existing.arguments = body.arguments
        existing.ts = event.ts
        if (body.partial) existing.partial = true
        else delete existing.partial
        record.events.pop()
        markDirtySeq(record, existing.seq)
        this.compCache.delete(id)
        this.adjustCacheBytes(id, estimateEventBytes(existing) - beforeBytes - estimateEventBytes(event))
        const wireEvent: SessionEvent =
          body.partial && prevArgs.length > 0 && body.arguments.startsWith(prevArgs)
            ? { ...existing, arguments: '', argumentsDelta: body.arguments.slice(prevArgs.length) }
            : existing
        return { storedEvent: existing, wireEvent, persistMode: 'schedule' }
      }
      return { storedEvent: event, wireEvent: event, persistMode: 'schedule' }
    }
    if (body.type === 'tool/result') {
      const existing = findLastBeforeEnd(record.events, (item) => item.type === 'tool/result' && item.id === body.id)
      if (existing && existing.type === 'tool/result') {
        const prevDetail = existing.detail
        const beforeBytes = estimateEventBytes(existing)
        existing.name = body.name || existing.name
        existing.ok = body.ok
        existing.detail = body.detail
        existing.ts = event.ts
        if (body.partial) existing.partial = true
        else delete existing.partial
        record.events.pop()
        markDirtySeq(record, existing.seq)
        this.evictDerivedCaches(id)
        this.adjustCacheBytes(id, estimateEventBytes(existing) - beforeBytes - estimateEventBytes(event))
        const wireEvent: SessionEvent =
          body.partial && prevDetail.length > 0 && body.detail.startsWith(prevDetail)
            ? { ...existing, detail: '', detailDelta: body.detail.slice(prevDetail.length) }
            : existing
        return {
          storedEvent: existing,
          wireEvent,
          persistMode: body.partial ? 'schedule' : 'immediate',
        }
      }
      return {
        storedEvent: event,
        wireEvent: event,
        persistMode: body.partial ? 'schedule' : 'immediate',
      }
    }
    if (body.type === 'system/prompt') {
      // system/prompt 动辄 10–50KB+，聊天 UI 不渲染，轨迹/调试面板按需通过 GET /api/agents/:id/events/:seq 读取；
      // 仅持久化到事件日志，不经 WS 广播。
      return { storedEvent: event, wireEvent: null, persistMode: 'immediate' }
    }
    return { storedEvent: event, wireEvent: event, persistMode: 'immediate' }
  }

  async append(id: string, body: SessionEventBody) {
    const record = await this.require(id)
    const { storedEvent, wireEvent, persistMode } = this.applyEventToRecord(id, record, body, Date.now())
    if (persistMode === 'schedule') {
      this.schedulePersist(id)
      if (wireEvent) this.ctx.emit('session/event', { sessionId: id, event: wireEvent })
    } else if (persistMode === 'immediate') {
      if (body.type === 'tool/result') {
        this.clearPersistTimer(id)
        await this.persist(record)
        if (wireEvent) this.ctx.emit('session/event', { sessionId: id, event: wireEvent })
      } else {
        if (wireEvent) this.ctx.emit('session/event', { sessionId: id, event: wireEvent })
        this.clearPersistTimer(id)
        await this.persist(record)
      }
    } else if (wireEvent) {
      this.ctx.emit('session/event', { sessionId: id, event: wireEvent })
    }
    return storedEvent
  }

  /**
   * 批量追加多条事件并在单次 SQLite 事务内落盘（避免并行 tool/call、tool/result 或回合收尾时产生 N 次串行写库）。
   */
  async appendBatch(id: string, bodies: readonly SessionEventBody[]): Promise<SessionEvent[]> {
    if (bodies.length === 0) return []
    if (bodies.length === 1) return [await this.append(id, bodies[0]!)]
    const record = await this.require(id)
    const now = Date.now()
    const storedEvents: SessionEvent[] = []
    const wireEvents: SessionEvent[] = []
    let needsImmediate = false
    let needsSchedule = false
    for (const body of bodies) {
      const applied = this.applyEventToRecord(id, record, body, now)
      storedEvents.push(applied.storedEvent)
      if (applied.wireEvent) wireEvents.push(applied.wireEvent)
      if (applied.persistMode === 'immediate') needsImmediate = true
      else if (applied.persistMode === 'schedule') needsSchedule = true
    }
    if (needsImmediate) {
      this.clearPersistTimer(id)
      await this.persist(record)
    } else if (needsSchedule) {
      this.schedulePersist(id)
    }
    for (const wireEvent of wireEvents) {
      this.ctx.emit('session/event', { sessionId: id, event: wireEvent })
    }
    return storedEvents
  }

  deriveMessages(id: string) {
    const record = this.cache.get(id)
    if (!record) throw new Error(`unknown session: ${id}`)
    const events = record.events
    const skipAll = record.config?.skipLlmImages === true
    const omit = skipAll ? events.map((event) => event.seq) : record.config?.omitImageSeqs
    const omitKey = skipAll ? '*' : omit?.length ? omit.join(',') : ''
    const last = events[events.length - 1]
    const lastSeq = last?.seq ?? -1
    const lastTs = last?.ts ?? 0
    const cached = this.derivedCache.get(id)

    if (
      cached &&
      cached.eventsRef === events &&
      cached.len === events.length &&
      cached.lastSeq === lastSeq &&
      cached.lastTs === lastTs &&
      cached.omitKey === omitKey
    ) {
      return finalizeDerivedMessages(cached.state)
    }

    // 增量投影快路径：沿用完整状态机（含 pending tool_calls / system/prompt / compact），仅扫描新增切片 O(delta)
    if (
      cached &&
      cached.eventsRef === events &&
      cached.omitKey === omitKey &&
      events.length > cached.len &&
      !skipAll
    ) {
      const delta = events.slice(cached.len)
      advanceDerivedState(cached.state, delta, new Set(omit))
      cached.len = events.length
      cached.lastSeq = lastSeq
      cached.lastTs = lastTs
      return finalizeDerivedMessages(cached.state)
    }

    const state = createDerivedState()
    advanceDerivedState(state, events, new Set(omit))
    this.derivedCache.set(id, {
      eventsRef: events,
      len: events.length,
      lastSeq,
      lastTs,
      omitKey,
      state,
    })
    return finalizeDerivedMessages(state)
  }

  llmImagesBlocked(id: string) {
    const config = this.cache.get(id)?.config
    return config?.skipLlmImages === true || Boolean(config?.omitImageSeqs?.length)
  }

  /**
   * 只把被点名的事件 seq 从模型投影里拿掉图。没有 seq 才整段 skip。
   */
  async quarantineLlmImages(id: string, seqs: number[] = []) {
    const unique = [...new Set(seqs.filter((seq) => Number.isInteger(seq) && seq >= 0))]
    if (unique.length) {
      const prev = this.cache.get(id)?.config?.omitImageSeqs ?? []
      await this.patchConfig(id, { omitImageSeqs: [...new Set([...prev, ...unique])] })
      return
    }
    await this.patchConfig(id, { skipLlmImages: true })
  }

  async allowLlmImages(id: string) {
    const config = this.cache.get(id)?.config
    if (config?.skipLlmImages !== true) return
    await this.patchConfig(id, { skipLlmImages: false })
  }

  /** 进程内也修一次崩溃残留（缺 tool/result），不只等下次从磁盘 load。 */
  async healOpenLog(id: string, opts?: RebuildHealedEventsOptions) {
    const record = await this.require(id)
    const rebuilt = rebuildHealedEvents(record.events, Date.now(), opts)
    if (!rebuilt) return false
    record.events = rebuilt
    markForceReplace(record)
    this.evictDerivedCaches(id)
    this.setCache(id, record, estimateRecordBytes(record))
    await this.saveRecord(record)
    return true
  }

  /** 统计当前事件日志的输入构成（历史/本次 turn 占比），与 deriveMessages 一致从压缩点后算。 */
  statInputComposition(id: string) {
    const record = this.cache.get(id)
    if (!record) throw new Error(`unknown session: ${id}`)
    const events = record.events
    const last = events[events.length - 1]
    const lastSeq = last?.seq ?? -1
    const lastTs = last?.ts ?? 0
    const cached = this.compCache.get(id)
    if (
      cached &&
      cached.eventsRef === events &&
      cached.len === events.length &&
      cached.lastSeq === lastSeq &&
      cached.lastTs === lastTs
    ) {
      return cached.value
    }
    const value = statInputComposition(events)
    this.compCache.set(id, { eventsRef: events, len: events.length, lastSeq, lastTs, value })
    return value
  }

  async fork(
    sourceId: string,
    childId: string = allocateRecordId(),
    options?: { upToSeq?: number },
  ) {
    const source = await this.require(sourceId)
    const used = await this.collectUsedMascots()
    const mascot = pickSessionMascot(childId, used)
    const sourceConfig = { ...(source.config ?? {}) }
    delete sourceConfig.inspector
    const rawUpTo = options?.upToSeq
    const upToSeq =
      typeof rawUpTo === 'number' && Number.isFinite(rawUpTo) && rawUpTo >= 0
        ? Math.floor(rawUpTo)
        : null
    const sliced =
      upToSeq == null
        ? source.events
        : source.events.filter((event) => event.seq <= upToSeq)
    const events = sliced.map((event, seq) => ({ ...event, seq }))
    if (Array.isArray(sourceConfig.omitImageSeqs) && upToSeq != null) {
      const seqMap = new Map<number, number>()
      sliced.forEach((event, index) => seqMap.set(event.seq, index))
      sourceConfig.omitImageSeqs = sourceConfig.omitImageSeqs
        .map((seq) => seqMap.get(seq))
        .filter((seq): seq is number => seq !== undefined)
    }
    const record: SessionRecord = {
      id: childId,
      version: source.version,
      events,
      ...(source.project ? { project: { ...source.project } } : {}),
      mascot,
      config: normalizeSessionConfig({
        ...sourceConfig,
        title: forkSessionTitle(source),
        createdAt: Date.now(),
      }),
    }
    await this.persist(record)
    await this.attachSessionAsync(record.id)
    await getDatabasePort(this.ctx)?.touchActor?.('/agents', record.id)
    return record
  }

  async setProject(id: string, project: { path: string; create?: boolean } | null) {
    const record = await this.require(id)
    if (!project) {
      delete record.project
      await this.persist(record)
      return undefined
    }
    record.project = getRuntimePolicy().allowHostPathBinding
      ? await resolveHostProject(project.path)
      : await resolveCloudProject(project.path, { create: project.create })
    await this.persist(record)
    return record.project
  }

  list() {
    return this.ctx.sessionStore.list()
  }

  /** 没有协同账号时全部可见；有当前工作区时只留下本区会话，未认领的旧会话只在「本机」出现。 */
  inWorkspace(id: string, record?: { id?: unknown }) {
    const authorization = this.authorization()
    const actor = authorization?.currentActor()
    if (authorization && actor) {
      const allowed = authorization.authorize(actor, 'resource:read', {
        type: 'record',
        workspaceId: actor.workspaceId,
        collection: '/agents',
        recordId: id,
      }).allowed
      if (allowed) return true
      return this.viewAccess(id, record)
    }
    const rbac = getRuntimePolicy().authzMode === 'rbac'
    if (rbac && authorization && !actor) return false
    const store = this.collabStore()
    if (!store?.activeWorkspaceId()) return rbac ? false : true
    if (this.viewAccess(id, record)) return true
    const membership = store.membership()
    const key = `/agents\t${id}`
    if (membership.mine.has(key)) return this.recordReadable(id)
    if (membership.any.has(key)) return false
    if (membership.strict) return false
    if (membership.active !== membership.home) return false
    return this.recordReadable(id)
  }

  private recordReadable(id: string) {
    const store = this.collabStore()
    if (!store || typeof store.canReadRecord !== 'function') return true
    return store.canReadRecord('/agents', id)
  }

  private async recordReadableAsync(id: string): Promise<boolean> {
    const store = this.collabStore()
    if (!store) return true
    if (typeof store.canReadRecordAsync === 'function') {
      return store.canReadRecordAsync('/agents', id)
    }
    if (typeof store.canReadRecord !== 'function') return true
    return store.canReadRecord('/agents', id)
  }

  /** Native async workspace & RBAC visibility check via SqlDriverPort. */
  async inWorkspaceAsync(id: string, record?: { id?: unknown }): Promise<boolean> {
    const authorization = this.authorization()
    const actor =
      typeof authorization?.currentActorAsync === 'function'
        ? await authorization.currentActorAsync()
        : authorization?.currentActor?.()
    if (authorization && actor) {
      const resource = {
        type: 'record' as const,
        workspaceId: actor.workspaceId,
        collection: '/agents',
        recordId: id,
      }
      const allowed =
        typeof authorization.authorizeAsync === 'function'
          ? (await authorization.authorizeAsync(actor, 'resource:read', resource)).allowed
          : Boolean(authorization.authorize?.(actor, 'resource:read', resource).allowed)
      if (allowed) return true
      return this.viewAccess(id, record)
    }
    const rbac = getRuntimePolicy().authzMode === 'rbac'
    if (rbac && authorization && !actor) return false
    const store = this.collabStore()
    if (!store) return rbac ? false : true
    const activeWs =
      typeof store.activeWorkspaceIdAsync === 'function'
        ? await store.activeWorkspaceIdAsync()
        : store.activeWorkspaceId?.()
    if (!activeWs) return rbac ? false : true
    if (this.viewAccess(id, record)) return true
    const storeWithAsync = store as typeof store & {
      membershipAsync?: () => Promise<{
        active: string | null
        home: string | null
        strict?: boolean
        mine: Set<string>
        any: Set<string>
      }>
    }
    if (typeof storeWithAsync.membershipAsync === 'function') {
      const membership = await storeWithAsync.membershipAsync()
      const key = `/agents\t${id}`
      if (membership.mine.has(key)) return this.recordReadableAsync(id)
      if (membership.any.has(key)) return false
      if (membership.strict) return false
      if (membership.active !== membership.home) return false
      return this.recordReadableAsync(id)
    }
    if (
      typeof store.recordIdsAsync === 'function' &&
      typeof store.homeWorkspaceIdAsync === 'function' &&
      typeof store.isRecordTakenByOtherWorkspaceAsync === 'function'
    ) {
      const mine = await store.recordIdsAsync(activeWs, '/agents')
      if (mine.has(id)) return this.recordReadableAsync(id)
      if (currentAccountId()) return false
      const home = await store.homeWorkspaceIdAsync()
      if (activeWs !== home) return false
      if (await store.isRecordTakenByOtherWorkspaceAsync(activeWs, '/agents', id)) return false
      return this.recordReadableAsync(id)
    }
    const membership = store.membership?.()
    if (!membership) return this.recordReadableAsync(id)
    const key = `/agents\t${id}`
    if (membership.mine.has(key)) return this.recordReadableAsync(id)
    if (membership.any.has(key)) return false
    if (membership.strict) return false
    if (membership.active !== membership.home) return false
    return this.recordReadableAsync(id)
  }

  /**
   * 同步读一条会话的轻量摘要：优先走专用轻量 `summaryCache`，其次在役会话缓存，最后按 id 单行查并回填 `summaryCache`。
   * 页面表格的创建人/编辑人列靠它拿 title + mascot，
   * 绝不能走 require()/get() —— 那会把这条会话的整个 events 读出来，也不能把 miss 记到重型 `sessions.cache`。
   */
  peekSummary(id: string): SessionSummary | null {
    const summaryHit = this.getSummaryFromCache(id)
    if (summaryHit) {
      this.summaryCacheHits += 1
      return cloneSummary(summaryHit)
    }
    const cached = this.cache.get(id)
    if (cached) {
      this.summaryCacheHits += 1
      const summary = recordToSessionSummary(cached)
      this.setSummaryCache(id, summary)
      return cloneSummary(summary)
    }
    this.summaryCacheMisses += 1
    const loaded = this.ctx.sessionStore.peekSummary?.(id) ?? null
    if (loaded) {
      this.setSummaryCache(id, loaded)
      return cloneSummary(loaded)
    }
    return null
  }

  async peekSummaryAsync(id: string): Promise<SessionSummary | null> {
    const scope = await this.summaryCacheScopeKeyAsync()
    const summaryHit = this.getSummaryFromCache(id, scope)
    if (summaryHit) {
      this.summaryCacheHits += 1
      return cloneSummary(summaryHit)
    }
    const cached = this.cache.get(id)
    if (cached) {
      this.summaryCacheHits += 1
      const summary = recordToSessionSummary(cached)
      this.setSummaryCache(id, summary, scope)
      return cloneSummary(summary)
    }
    this.summaryCacheMisses += 1
    const store = this.ctx.sessionStore as { peekSummaryAsync?: (id: string) => Promise<SessionSummary | undefined> }
    const loaded =
      typeof store.peekSummaryAsync === 'function'
        ? (await store.peekSummaryAsync(id)) ?? null
        : this.ctx.sessionStore.peekSummary?.(id) ?? null
    if (loaded) {
      this.setSummaryCache(id, loaded, scope)
      return cloneSummary(loaded)
    }
    return null
  }

  async listPage(query: import('@biu/type-file-system').CollectionListPageQuery) {
    const store = this.ctx.sessionStore as {
      sqlDriverForWorkspace?: (ws?: string) => import('@biu/host-runtime/ports').SqlDriverPort | null
    }
    const driver = typeof store.sqlDriverForWorkspace === 'function' ? store.sqlDriverForWorkspace() : null
    if (!driver) return null
    return queryAgentsListPageAsync(driver, query)
  }

  private workspaceSummaryFilter(): SessionSummaryFilter | undefined {
    const authorization = this.authorization()
    const actor = authorization?.currentActor()
    if (authorization && actor?.workspaceId) {
      return { workspaceId: actor.workspaceId, includeUnclaimed: false }
    }
    const rbac = getRuntimePolicy().authzMode === 'rbac'
    if (rbac && authorization && !actor) return undefined
    const store = this.collabStore()
    const workspaceId = store?.activeWorkspaceId?.()
    if (!workspaceId) return undefined
    const membership = store?.membership?.()
    const includeUnclaimed = Boolean(membership && !membership.strict && membership.active === membership.home)
    return { workspaceId, includeUnclaimed }
  }

  private async workspaceSummaryFilterAsync(): Promise<SessionSummaryFilter | undefined> {
    const authorization = this.authorization()
    const actor =
      typeof authorization?.currentActorAsync === 'function'
        ? await authorization.currentActorAsync()
        : authorization?.currentActor?.()
    if (authorization && actor?.workspaceId) {
      return { workspaceId: actor.workspaceId, includeUnclaimed: false }
    }
    const rbac = getRuntimePolicy().authzMode === 'rbac'
    if (rbac && authorization && !actor) return undefined
    const store = this.collabStore()
    const workspaceId =
      typeof store?.activeWorkspaceIdAsync === 'function'
        ? await store.activeWorkspaceIdAsync()
        : store?.activeWorkspaceId?.()
    if (!workspaceId) return undefined
    const storeWithAsync = store as typeof store & {
      membershipAsync?: () => Promise<{ active: string | null; home: string | null; strict?: boolean }>
    }
    let includeUnclaimed = false
    if (typeof storeWithAsync?.membershipAsync === 'function') {
      const membership = await storeWithAsync.membershipAsync()
      includeUnclaimed = Boolean(membership && !membership.strict && membership.active === membership.home)
    } else if (typeof store?.homeWorkspaceIdAsync === 'function') {
      const home = await store.homeWorkspaceIdAsync()
      includeUnclaimed = Boolean(!currentAccountId() && workspaceId === home)
    } else {
      const membership = store?.membership?.()
      includeUnclaimed = Boolean(membership && !membership.strict && membership.active === membership.home)
    }
    return { workspaceId, includeUnclaimed }
  }

  async listSummaries() {
    const filter = !this.hasCustomViewAccess ? await this.workspaceSummaryFilterAsync() : undefined
    const authorization = this.authorization()
    const actor =
      typeof authorization?.currentActorAsync === 'function'
        ? await authorization.currentActorAsync()
        : authorization?.currentActor()
    const preloadedActor =
      authorization &&
      actor?.workspaceId &&
      (typeof authorization.preloadCollectionAsync === 'function' ||
        typeof authorization.preloadCollection === 'function')
        ? actor
        : null
    if (preloadedActor && authorization) {
      if (typeof authorization.preloadCollectionAsync === 'function') {
        await authorization.preloadCollectionAsync(preloadedActor.workspaceId, '/agents', preloadedActor.accountId)
      } else {
        authorization.preloadCollection(preloadedActor.workspaceId, '/agents', preloadedActor.accountId)
      }
    }
    let items: SessionSummary[]
    try {
      const listed = await this.ctx.sessionStore.listSummaries(filter)
      const visibility = await Promise.all(listed.map((item) => this.inWorkspaceAsync(item.id, item)))
      items = listed.filter((_item, idx) => visibility[idx])
    } finally {
      if (preloadedActor && authorization && typeof authorization.releaseCollection === 'function') {
        authorization.releaseCollection(preloadedActor.workspaceId, '/agents', preloadedActor.accountId)
      }
    }
    const scope = await this.summaryCacheScopeKeyAsync()
    const out: SessionSummary[] = []
    for (const item of items) {
      const cached = this.cache.get(item.id)
      const next = buildSessionSummary({
        ...item,
        mascot: item.mascot && isSessionMascot(item.mascot) ? item.mascot : cached?.mascot,
      })
      this.setSummaryCache(next.id, next, scope)
      out.push(next)
    }
    return out
  }

  private async collectUsedMascots(): Promise<AssignedMascot[]> {
    const items = await this.ctx.sessionStore.listSummaries(await this.workspaceSummaryFilterAsync())
    const used: AssignedMascot[] = []
    for (const item of items) {
      if (item.mascot && isSessionMascot(item.mascot)) used.push(item.mascot)
    }
    return used
  }

  async delete(id: string) {
    this.clearPersistTimer(id)
    this.deleteCache(id)
    return this.ctx.sessionStore.delete(id)
  }

  private collabStore() {
    return getAccountService(this.ctx)?.store
  }

  private authorization() {
    return getAccountService(this.ctx)?.authorization
  }

  private async attachSessionAsync(id: string) {
    const store = this.collabStore()
    const workspaceId =
      typeof store?.activeWorkspaceIdAsync === 'function'
        ? await store.activeWorkspaceIdAsync()
        : store?.activeWorkspaceId?.()
    if (!store || !workspaceId) return
    if (typeof store.attachAsync === 'function') {
      await store.attachAsync(workspaceId, '/agents', id)
      return
    }
    store.attach?.(workspaceId, '/agents', id)
  }

  private persistTimers = new Map<string, ReturnType<typeof setTimeout>>()

  private schedulePersist(id: string) {
    if (this.persistTimers.has(id) || this.disposed) return
    const timer = setTimeout(() => {
      this.persistTimers.delete(id)
      if (this.disposed) return
      const record = this.cache.get(id)
      if (record) {
        void this.runWithObs('sessions:persist', () => this.persist(record)).catch(() => undefined)
      }
    }, STREAM_PERSIST_MS)
    timer.unref?.()
    this.persistTimers.set(id, timer)
  }

  private clearPersistTimer(id: string) {
    const timer = this.persistTimers.get(id)
    if (timer == null) return
    clearTimeout(timer)
    this.persistTimers.delete(id)
  }

  private saveRecord(record: SessionRecord) {
    const hasTransient = record.events.some((event) => event.seq < 0)
    if (!hasTransient) return this.ctx.sessionStore.save(record)
    const clean: SessionRecord & { [SESSION_DIRTY_SEQS]?: Set<number> } = {
      ...record,
      events: record.events.filter((event) => event.seq >= 0),
    }
    const dirty = (record as SessionRecord & { [SESSION_DIRTY_SEQS]?: Set<number> })[SESSION_DIRTY_SEQS]
    if (dirty) clean[SESSION_DIRTY_SEQS] = dirty
    return this.ctx.sessionStore.save(clean)
  }

  private async persist(record: SessionRecord) {
    this.setCache(record.id, record)
    await this.saveRecord(record)
    const stamped = Number((record as { updatedAt?: number }).updatedAt)
    const updatedAt = Number.isFinite(stamped) && stamped > 0 ? stamped : Date.now()
    const scope = await this.summaryCacheScopeKeyAsync()
    this.setSummaryCache(record.id, recordToSessionSummary(record, updatedAt), scope)
    const rt = getRealtimePort(this.ctx)
    if (rt?.isDistributed === true) {
      try {
        const p = rt.publish('biu:sessions:invalidate', { sessionId: record.id })
        if (p && typeof (p as Promise<void>).catch === 'function') {
          ;(p as Promise<void>).catch(() => undefined)
        }
      } catch {
        /* ignore realtime invalidation errors */
      }
    }
  }
}

/**
 * 规范化磁盘路径字符串，使其能解析到实际存在的目录。
 *
 * macOS 的 APFS/HFS+ 以 NFD（Unicode 分解）形式存储文件名，而用户输入的
 * 中文等多字节路径往往是 NFC（预组合）形式。两者字节不同，`realpath`/`stat`
 * 对 NFC 字符串去解析 NFD 存储的目录会抛 ENOENT（即使目录确实存在），导致
 * “中文等目录无法绑定”。这里在 darwin 上把输入统一转成 NFD 再解析（NFD 与
 * NFC 对无分解字符的路径无差别，因此安全）。非 macOS 直接透传。
 */
function normalizePathForFs(input: string): string {
  return platform() === 'darwin' ? input.normalize('NFD') : input
}

async function resolveCloudProject(input: string, opts: { create?: boolean } = {}): Promise<SessionProject> {
  const userRoot = cloudUserWorkRoot()
  const resolved = await resolveCloudFolderPhysical(userRoot, input, { create: opts.create })
  return { name: resolved.name, path: resolved.logical, boundAt: Date.now() }
}

async function resolveHostProject(input: string): Promise<SessionProject> {
  const raw = String(input || '').trim()
  if (!raw) throw new Error('project path is required')
  const abs = resolve(normalizePathForFs(raw))
  if (!isAbsolute(abs)) throw new Error('project path must be absolute')
  let real: string
  try {
    real = await realpath(abs)
  } catch {
    throw new Error(`project path does not exist: ${abs}`)
  }
  const info = await stat(real)
  if (!info.isDirectory()) throw new Error(`project path is not a directory: ${real}`)
  return { name: basename(real) || real, path: real, boundAt: Date.now() }
}

export {
  sessionsCollection,
  TITLE_FROM_USER_PROMPT,
  TITLE_FROM_USER_PROMPT_EN,
  titlePromptForLocale,
} from './sessions-collection.ts'
export { lastUsageBeforeCompact, retrieveHistory } from './session-compact.ts'
export { liftToolImages, MAX_TOOL_IMAGES } from './tool-images.ts'

export const name = 'sessions'
export const inject = ['sessionStore']

export function apply(ctx: Context) {
  const run = () => {
    const sessions = new SessionsService(ctx)
    void sessions.healPersistedLogs()
  }
  const obs = getObservabilityPort(ctx)
  if (obs?.runWithObsContext) {
    obs.runWithObsContext('boot:sessions', run)
  } else {
    run()
  }
}
