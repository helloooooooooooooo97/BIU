import { Service, type Context } from 'cordis'
import { getAccountService } from '@biu/host-account'
import { cloudUserWorkRoot, resolveCloudFolderPhysical } from '@biu/host-plugin-loader/cloud-folders'
import { getRuntimePolicy } from '@biu/host-plugin-loader/runtime'
import { basename, isAbsolute, resolve } from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { platform } from 'node:os'
import { assistantContentForApi, isVisionImageUrl, stampMessageSeqs, type LlmMessage } from '@biu/host-llm'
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
  type SessionConfig,
  type MessageSender,
  nameFromSessionMascot,
  mergeSessionConfig,
  normalizeSessionConfig,
  isSessionCompactPoint,
  sessionCompactSummaryText,
  mergeContentEditFiles,
} from '@biu/type-session'
import {
  ensureSessionMascot,
  isSessionMascot,
  mascotFromSessionId,
  pickSessionMascot,
  type SessionMascot as AssignedMascot,
} from './session-mascot.ts'
import { rebuildHealedEvents } from './session-heal.ts'
import {
  formatUserMessagesForTitle,
  lastUserMessages,
  sanitizeGeneratedTitle,
  sessionsCollection,
  TITLE_FROM_USER_PROMPT,
} from './sessions-collection.ts'
import type { AuthorizationService } from '@biu/host-account/authorization'

export type { SessionEvent, SessionEventBody, SessionProject, SessionRecord, SessionMascot, SessionConfig }
export { SESSION_FORMAT_VERSION, normalizeSessionConfig, mergeSessionConfig }
export {
  findOpenTurnStep,
  healInterruptedTurnBodies,
  rebuildHealedEvents,
} from './session-heal.ts'

function pushDerived(messages: LlmMessage[], message: LlmMessage, seq: number) {
  messages.push(stampMessageSeqs(message, [seq]))
}

export function deriveMessages(events: SessionEvent[], omitImageSeqs?: Iterable<number>): LlmMessage[] {
  const omit = new Set(omitImageSeqs)
  let system = ''
  const messages: LlmMessage[] = []
  /** 当前 assistant.tool_calls 的声明顺序（接口要求 role:tool 必须按此顺序紧跟） */
  let pendingOrder: string[] = []
  const pendingNames = new Map<string, string>()
  const readyDetail = new Map<string, { detail: string; seq: number }>()
  /** 只有 partial、没有最终 result 时，用最后一片 detail 配平 */
  const partialToolDetail = new Map<string, string>()

  const emitReadyTools = () => {
    while (pendingOrder.length && readyDetail.has(pendingOrder[0]!)) {
      const id = pendingOrder.shift()!
      const ready = readyDetail.get(id)!
      pushDerived(messages, { role: 'tool', tool_call_id: id, content: ready.detail }, ready.seq)
      readyDetail.delete(id)
      pendingNames.delete(id)
      partialToolDetail.delete(id)
    }
  }

  const flushOrphanTools = () => {
    if (!pendingOrder.length) return
    for (const id of pendingOrder) {
      const name = pendingNames.get(id) || id
      const content =
        readyDetail.get(id)?.detail ||
        partialToolDetail.get(id) ||
        `interrupted: missing tool result for ${name}`
      pushDerived(messages, { role: 'tool', tool_call_id: id, content }, readyDetail.get(id)?.seq ?? 0)
    }
    pendingOrder = []
    pendingNames.clear()
    readyDetail.clear()
    partialToolDetail.clear()
  }

  for (const event of events) {
    // 压缩点：sessions 的 compact/clear（含旧独立工具名）。从此处重起，摘要取调用参数。
    if (isSessionCompactPoint(event)) {
      messages.length = 0
      pendingOrder = []
      pendingNames.clear()
      readyDetail.clear()
      partialToolDetail.clear()
      const text = sessionCompactSummaryText(event)
      if (text) {
        pushDerived(messages, { role: 'system', content: `[已压缩的历史摘要] ${text}` }, event.seq)
      }
    } else if (event.type === 'system/prompt') {
      system = event.text
    } else if (event.type === 'user/message') {
      flushOrphanTools()
      const images = omit.has(event.seq)
        ? []
        : event.images?.filter((item) => item?.url && isVisionImageUrl(item.url)) ?? []
      if (images.length) {
        pushDerived(
          messages,
          {
            role: 'user',
            content: [
              ...(event.text.trim() ? [{ type: 'text' as const, text: event.text }] : []),
              ...images.map((item) => ({ type: 'image_url' as const, image_url: { url: item.url } })),
            ],
          },
          event.seq,
        )
      } else {
        pushDerived(messages, { role: 'user', content: event.text }, event.seq)
      }
    } else if (event.type === 'assistant/message') {
      flushOrphanTools()
      const hasToolCalls = Boolean(event.tool_calls?.length)
      pushDerived(
        messages,
        {
          role: 'assistant',
          content: assistantContentForApi(event.text, hasToolCalls),
          ...(hasToolCalls
            ? {
                tool_calls: event.tool_calls!.map((call) => ({
                  id: call.id,
                  type: 'function',
                  function: { name: call.name, arguments: call.arguments },
                })),
              }
            : {}),
        },
        event.seq,
      )
      if (hasToolCalls) {
        pendingOrder = event.tool_calls!.map((call) => call.id)
        for (const call of event.tool_calls!) pendingNames.set(call.id, call.name)
      }
    } else if (event.type === 'tool/result') {
      // 错位/重复的 tool/result 不能进 LLM（否则报 tool 必须跟在 tool_calls 后）
      if (!pendingNames.has(event.id)) continue
      if (event.partial) {
        partialToolDetail.set(event.id, event.detail)
        continue
      }
      readyDetail.set(event.id, { detail: event.detail, seq: event.seq })
      emitReadyTools()
    }
  }
  flushOrphanTools()
  if (!system) return messages
  return [stampMessageSeqs({ role: 'system', content: system }, [0]), ...messages]
}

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

  for (const event of events) {
    if (isCompact(event)) {
      // 压缩点：从点之后重算，丢弃点前历史（与 deriveMessages 一致）
      openTurn = null
      systemChars = 0
      byTurn.clear()
      continue
    }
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
  let ascii = 0
  let cjk = 0
  for (const ch of text) {
    const c = ch.charCodeAt(0)
    if ((c >= 0x2e80 && c <= 0x9fff) || c >= 0x20000) cjk++
    else ascii++
  }
  return Math.ceil(ascii / 4 + cjk / 1.5)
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

/** 摘要用的标题：优先用户起的名字，否则用形象名，最后退回 id 前缀。 */
function sessionTitleOf(record: SessionRecord): string {
  const named = record.config?.title?.trim()
  if (named) return named.slice(0, 80)
  if (record.mascot) return nameFromSessionMascot(record.mascot)
  return record.id.slice(0, 8)
}

function forkSessionTitle(source: SessionRecord): string {
  const base = sessionTitleOf(source).trim()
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
  if (record.mascot && current === nameFromSessionMascot(record.mascot)) return true
  return false
}

const MAX_SESSION_CACHE = 64
const STREAM_PERSIST_MS = process.env.VITEST ? 80 : 400

function findLastBeforeEnd<T>(items: T[], predicate: (item: T) => boolean): T | undefined {
  for (let i = items.length - 2; i >= 0; i -= 1) {
    const item = items[i]
    if (item !== undefined && predicate(item)) return item
  }
  return undefined
}

export class SessionsService extends Service {
  private cache = new Map<string, SessionRecord>()
  private defaultSessionPromise: Promise<string> | null = null
  private autoRenaming = new Set<string>()
  /** 视图授权能不能看见这条会话。由数据库在启动时接上。 */
  viewAccess: (id: string, record?: { id?: unknown }) => boolean = () => false

  private setCache(id: string, record: SessionRecord) {
    if (this.cache.has(id)) {
      this.cache.delete(id)
    } else if (this.cache.size >= MAX_SESSION_CACHE) {
      for (const candidate of this.cache.keys()) {
        if (this.persistTimers.has(candidate)) continue
        try {
          if (this.ctx.agents?.isBusy?.(candidate)) continue
        } catch {
          /* agents service optional */
        }
        this.cache.delete(candidate)
        if (this.cache.size < MAX_SESSION_CACHE) break
      }
    }
    this.cache.set(id, record)
  }

  constructor(ctx: Context) {
    super(ctx, 'sessions')
    ctx.inject(['database'], (inner) => {
      inner.database.register(
        sessionsCollection({
          listSummaries: () => this.listSummaries(),
          peekSummary: (id) => this.peekSummary(id),
          rename: (id, title) => this.rename(id, title),
          patchConfig: (id, patch) => this.patchConfig(id, patch),
          delete: (id) => this.delete(id),
          create: (opts) => this.create(opts?.id, opts),
          require: (id) => this.require(id),
          setProject: (id, project) => this.setProject(id, project),
          isBusy: (id) => {
            try {
              return Boolean(this.ctx.agents?.isBusy(id))
            } catch {
              return false
            }
          },
          inboxPending: (id) => {
            try {
              return Number(this.ctx.agents?.inboxPending(id) ?? 0)
            } catch {
              return 0
            }
          },
          suggestTitle: (id, messages) => this.suggestTitleFromUserMessages(id, messages),
          sendMessage: (id, text, opts) => this.sendMessage(id, text, opts),
          fork: (id) => this.fork(id),
        }),
      )
    })
  }

  async create(
    id: string = allocateRecordId(),
    opts: { title?: string; config?: SessionConfig } = {},
  ) {
    const used = await this.collectUsedMascots()
    const mascot = pickSessionMascot(id, used)
    const title = opts.title?.trim() || nameFromSessionMascot(mascot)
    const now = Date.now()
    const seeded = normalizeSessionConfig({
      ...(opts.config ?? {}),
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
    this.attachSession(record.id)
    const database = this.ctx.get('database') as { touchActor?: (collection: string, recordId: string) => Promise<void> } | undefined
    await database?.touchActor?.('/agents', record.id)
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

  /** 同步读缓存（Agent 工具解析会话项目根时用）。 */
  peek(id: string) {
    return this.cache.get(id)
  }

  async get(id: string) {
    const hit = this.cache.get(id)
    if (hit) {
      this.setCache(id, hit)
      return hit
    }
    const loaded = await this.ctx.sessionStore.load(id)
    if (!loaded) return loaded
    const healed = await this.healOpenTurnsOnLoad(loaded)
    this.setCache(id, healed)
    this.attachSession(id)
    return healed
  }

  /** 精确读取单条历史事件：命中缓存走内存，未命中直接按索引查单行 SQLite，避免全量解析整条会话。 */
  async getEvent(id: string, seq: number): Promise<SessionEvent | undefined> {
    const hit = this.cache.get(id)
    if (hit) {
      return hit.events.find((event) => event.seq === seq)
    }
    if (typeof this.ctx.sessionStore.loadEvent === 'function') {
      return this.ctx.sessionStore.loadEvent(id, seq)
    }
    const loaded = await this.get(id)
    return loaded?.events.find((event) => event.seq === seq)
  }

  /** 用来自受信任同步端的完整记录替换本地缓存与持久化副本。 */
  async replace(record: SessionRecord) {
    this.clearPersistTimer(record.id)
    await this.persist(record)
    this.attachSession(record.id)
    const database = this.ctx.get('database') as { touchActor?: (collection: string, recordId: string) => Promise<void> } | undefined
    await database?.touchActor?.('/agents', record.id)
    return record
  }

  /** 启动时把磁盘上崩溃残留的 partial / 未闭合 turn 一次修完并写回。 */
  async healPersistedLogs() {
    let ids: string[] = []
    try {
      ids = await this.list()
    } catch {
      return
    }
    for (const id of ids) {
      // 让出事件循环，登录和第一次打开会话不用等全部日志修完。
      await new Promise((resolve) => setImmediate(resolve))
      const wasCached = this.cache.has(id)
      try {
        await this.get(id)
      } catch {
        /* 单条坏日志不挡启动 */
      } finally {
        // 启动修复不应把全库历史会话常驻堆内存，未处于活跃态的会话立即释放
        if (!wasCached && !this.persistTimers.has(id)) {
          let busy = false
          try {
            busy = Boolean(this.ctx.agents?.isBusy?.(id))
          } catch {
            busy = false
          }
          if (!busy) this.cache.delete(id)
        }
      }
    }
  }

  /**
   * 从磁盘拉起时：强行闭合未结束的 step/turn。
   * 重启后进程内 agent 已空，但日志若仍开着 turn，UI/Live 会一直显示 running，再发消息也会叠 turn。
   */
  private async healOpenTurnsOnLoad(record: SessionRecord): Promise<SessionRecord> {
    const rebuilt = rebuildHealedEvents(record.events)
    if (!rebuilt) return record
    record.events = rebuilt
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

  /** 对外注入：向指定 session 的 agent 注入一条待处理消息（不立即 start；忙时进 inbox）。 */
  async injectMessage(id: string, text: string, opts?: { sender?: MessageSender }): Promise<void> {
    const handle = await this.agentHandle(id)
    handle.inject(text, opts as AgentSendOptions | undefined)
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
    patch: Omit<SessionConfig, 'title' | 'systemPrompt' | 'inspector' | 'goal'> & {
      title?: string | null
      systemPrompt?: string | null
      inspector?: SessionConfig['inspector'] | null
      goal?: SessionConfig['goal'] | null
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
  async autoRenameOnFirstReply(id: string): Promise<string | null> {
    if (this.autoRenaming.has(id)) return null
    const record = await this.get(id)
    if (!record) return null
    const completedTurns = record.events.filter(
      (event) => event.type === 'turn/end' && event.reason === 'complete',
    ).length
    if (completedTurns !== 1) return null
    if (!hasDefaultSessionTitle(record)) return null
    const userMessages = lastUserMessages(record.events)
    if (!userMessages.length) return null

    this.autoRenaming.add(id)
    try {
      const database = this.ctx.get('database') as
        | {
            action?: (
              path: string,
              actionId: string,
              args?: Record<string, unknown>,
            ) => Promise<{ result?: { title?: string; skipped?: boolean } }>
          }
        | undefined
      if (database?.action) {
        const res = await database.action(`/agents/${id}`, 'rename', { onlyIfUnchanged: true })
        const title = String(res?.result?.title ?? '').trim()
        return res?.result?.skipped ? null : (title || null)
      }
      const initialTitle = record.config?.title?.trim() ?? ''
      const title = sanitizeGeneratedTitle(await this.suggestTitleFromUserMessages(id, userMessages))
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
  }

  async suggestTitleFromUserMessages(id: string, messages: Array<{ text: string; ts: number }>) {
    const chat = this.ctx.get('chat') as
      | { resolveLlm?: (sessionId?: string | null) => { apiKey?: string; model?: string; provider?: string; baseUrl?: string; thinking?: string } }
      | undefined
    const llm = this.ctx.get('llm') as
      | {
          forConfig: (config: {
            provider: string
            apiKey: string
            model: string
            baseUrl?: string
            thinking?: 'enabled' | 'disabled'
          }) => { chat: (messages: LlmMessage[], tools?: unknown[]) => Promise<{ content?: string | null }> }
        }
      | undefined
    if (!chat?.resolveLlm || !llm?.forConfig) throw new Error('模型未就绪')
    const config = chat.resolveLlm(id)
    if (!String(config.apiKey ?? '').trim()) throw new Error('未配置模型 API Key')
    const numbered = formatUserMessagesForTitle(messages)
    const reply = await llm
      .forConfig({
        ...config,
        provider: config.provider ?? '',
        apiKey: config.apiKey ?? '',
        model: config.model ?? '',
        thinking: 'disabled',
      })
      .chat(
      [
        { role: 'system', content: TITLE_FROM_USER_PROMPT },
        { role: 'user', content: numbered },
      ],
      [],
    )
    const title = sanitizeGeneratedTitle(String(reply.content ?? ''))
    if (!title) throw new Error('模型没有给出标题')
    return title
  }

  async append(id: string, body: SessionEventBody) {
    const record = await this.require(id)
    const event: SessionEvent = { ...body, seq: record.events.length, ts: Date.now() }
    record.events.push(event)
    this.setCache(id, record)
    // chunk / 进行中的 tool/call：先内存追加并广播，落盘合并到下一帧，避免把事件循环卡死
    if (body.type === 'assistant/chunk') {
      this.schedulePersist(id)
    } else if (body.type === 'content/edits') {
      const existing = findLastBeforeEnd(record.events, (item) => item.type === 'content/edits' && item.turn === body.turn)
      if (existing && existing.type === 'content/edits') {
        existing.files = mergeContentEditFiles(existing.files, body.files)
        existing.ts = event.ts
        record.events.pop()
        this.schedulePersist(id)
        this.ctx.emit('session/event', { sessionId: id, event: existing })
        return existing
      }
      this.schedulePersist(id)
    } else if (body.type === 'tool/call') {
      const existing = findLastBeforeEnd(record.events, (item) => item.type === 'tool/call' && item.id === body.id)
      if (existing && existing.type === 'tool/call') {
        const prevArgs = existing.arguments
        existing.name = body.name || existing.name
        existing.arguments = body.arguments
        existing.ts = event.ts
        if (body.partial) existing.partial = true
        else delete existing.partial
        record.events.pop()
        this.schedulePersist(id)
        const wireEvent: SessionEvent =
          body.partial && prevArgs.length > 0 && body.arguments.startsWith(prevArgs)
            ? { ...existing, arguments: '', argumentsDelta: body.arguments.slice(prevArgs.length) }
            : existing
        this.ctx.emit('session/event', { sessionId: id, event: wireEvent })
        return existing
      }
      this.schedulePersist(id)
    } else if (body.type === 'tool/result') {
      const existing = findLastBeforeEnd(record.events, (item) => item.type === 'tool/result' && item.id === body.id)
      if (existing && existing.type === 'tool/result') {
        const prevDetail = existing.detail
        existing.name = body.name || existing.name
        existing.ok = body.ok
        existing.detail = body.detail
        existing.ts = event.ts
        if (body.partial) existing.partial = true
        else delete existing.partial
        record.events.pop()
        if (body.partial) this.schedulePersist(id)
        else {
          this.clearPersistTimer(id)
          await this.persist(record)
        }
        const wireEvent: SessionEvent =
          body.partial && prevDetail.length > 0 && body.detail.startsWith(prevDetail)
            ? { ...existing, detail: '', detailDelta: body.detail.slice(prevDetail.length) }
            : existing
        this.ctx.emit('session/event', { sessionId: id, event: wireEvent })
        return existing
      }
      if (body.partial) this.schedulePersist(id)
      else {
        this.clearPersistTimer(id)
        await this.persist(record)
      }
      this.ctx.emit('session/event', { sessionId: id, event })
      return event
    } else {
      this.ctx.emit('session/event', { sessionId: id, event })
      this.clearPersistTimer(id)
      await this.persist(record)
      return event
    }
    this.ctx.emit('session/event', { sessionId: id, event })
    return event
  }

  deriveMessages(id: string) {
    const record = this.cache.get(id)
    if (!record) throw new Error(`unknown session: ${id}`)
    const omit = record.config?.omitImageSeqs
    if (record.config?.skipLlmImages) {
      const all = record.events.map((event) => event.seq)
      return deriveMessages(record.events, all)
    }
    return deriveMessages(record.events, omit)
  }

  /** 供应商拒图后：从日志拿掉已贴图，下一轮 derive 不再带上，会话能继续打字。 */
  async dropUserImages(id: string) {
    const record = await this.require(id)
    let dropped = 0
    for (const event of record.events) {
      if (event.type === 'user/message' && event.images?.length) {
        delete event.images
        dropped += 1
      }
    }
    if (dropped) await this.persist(record)
    return dropped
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
  async healOpenLog(id: string) {
    const record = await this.require(id)
    const rebuilt = rebuildHealedEvents(record.events)
    if (!rebuilt) return false
    record.events = rebuilt
    await this.persist(record)
    return true
  }

  /** 统计当前事件日志的输入构成（历史/本次 turn 占比），与 deriveMessages 一致从压缩点后算。 */
  statInputComposition(id: string) {
    const record = this.cache.get(id)
    if (!record) throw new Error(`unknown session: ${id}`)
    return statInputComposition(record.events)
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
    this.attachSession(record.id)
    const database = this.ctx.get('database') as { touchActor?: (collection: string, recordId: string) => Promise<void> } | undefined
    await database?.touchActor?.('/agents', record.id)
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

  /**
   * 同步读一条会话的轻量摘要：只碰内存缓存，没有就按 id 单行查。
   * 页面表格的创建人/编辑人列靠它拿 title + mascot，
   * 绝不能走 require()/get() —— 那会把这条会话的整个 events 读出来。
   */
  peekSummary(id: string): SessionSummary | null {
    const cached = this.cache.get(id)
    if (cached) {
      return {
        id: cached.id,
        version: cached.version,
        eventCount: cached.events.length,
        title: sessionTitleOf(cached),
        updatedAt: cached.events.at(-1)?.ts ?? 0,
        ...(cached.project ? { project: cached.project } : {}),
        ...(cached.mascot ? { mascot: cached.mascot } : {}),
        ...(cached.config ? { config: cached.config } : {}),
      }
    }
    return this.ctx.sessionStore.peekSummary?.(id) ?? null
  }

  async listSummaries() {
    const items = (await this.ctx.sessionStore.listSummaries()).filter((item) => this.inWorkspace(item.id, item))
    const out = []
    for (const item of items) {
      let next = item
      if (!item.mascot || !isSessionMascot(item.mascot)) {
        // Legacy sessions: pin a stable mascot once and persist.
        const record = await this.require(item.id)
        if (!record.mascot || !isSessionMascot(record.mascot)) {
          record.mascot = mascotFromSessionId(record.id)
          await this.persist(record)
        } else {
          const ensured = ensureSessionMascot(record.id, record.mascot)
          if (ensured.eye !== record.mascot.eye) {
            record.mascot = ensured
            await this.persist(record)
          }
        }
        next = { ...next, mascot: record.mascot }
      } else {
        const ensured = ensureSessionMascot(item.id, item.mascot)
        if (ensured.eye !== item.mascot.eye) {
          const record = await this.require(item.id)
          record.mascot = ensured
          await this.persist(record)
          next = { ...next, mascot: ensured }
        }
      }
      if (next.mascot && next.title === item.id.slice(0, 8)) {
        next = { ...next, title: nameFromSessionMascot(next.mascot) }
      }
      out.push(next)
    }
    return out
  }

  private async collectUsedMascots(): Promise<AssignedMascot[]> {
    const items = await this.ctx.sessionStore.listSummaries()
    const used: AssignedMascot[] = []
    for (const item of items) {
      if (item.mascot && isSessionMascot(item.mascot)) used.push(item.mascot)
    }
    return used
  }

  async delete(id: string) {
    this.clearPersistTimer(id)
    this.cache.delete(id)
    return this.ctx.sessionStore.delete(id)
  }

  private collabStore() {
    return getAccountService(this.ctx)?.store
  }

  private authorization() {
    return getAccountService(this.ctx)?.authorization
  }

  private attachSession(id: string) {
    const store = this.collabStore()
    const workspaceId = store?.activeWorkspaceId()
    if (!store || !workspaceId) return
    store.attach(workspaceId, '/agents', id)
  }

  private persistTimers = new Map<string, ReturnType<typeof setTimeout>>()

  private schedulePersist(id: string) {
    if (this.persistTimers.has(id)) return
    this.persistTimers.set(
      id,
      setTimeout(() => {
        this.persistTimers.delete(id)
        const record = this.cache.get(id)
        if (record) void this.persist(record)
      }, STREAM_PERSIST_MS),
    )
  }

  private clearPersistTimer(id: string) {
    const timer = this.persistTimers.get(id)
    if (timer == null) return
    clearTimeout(timer)
    this.persistTimers.delete(id)
  }

  private async persist(record: SessionRecord) {
    this.setCache(record.id, record)
    await this.ctx.sessionStore.save(record)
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

export { sessionsCollection } from './sessions-collection.ts'
export { lastUsageBeforeCompact, retrieveHistory } from './session-compact.ts'
export { liftToolImages, MAX_TOOL_IMAGES } from './tool-images.ts'

export const name = 'sessions'
export const inject = ['sessionStore']

export function apply(ctx: Context) {
  const sessions = new SessionsService(ctx)
  void sessions.healPersistedLogs()
}
