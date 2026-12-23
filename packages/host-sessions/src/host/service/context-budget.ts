import type { LlmMessage } from '@biu/host-llm'
import {
  type SessionEvent,
  type SessionRecord,
  isAutoSessionMascotName,
  isSessionCompactPoint,
  sessionDisplayTitle,
} from '@biu/types/session'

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
    const e = events[i]!
    if (e.type === 'turn/start') started.push(e.turn)
    else if (e.type === 'turn/end') ended.add(e.turn)
  }
  // 本次 turn = 进行中的最新 turn；若无进行中，取最后一个开始的 turn。
  let curTurn: number | null = null
  for (const t of started) {
    if (!ended.has(t) && (curTurn == null || t > curTurn)) curTurn = t
  }
  if (curTurn == null && started.length > 0) {
    curTurn = started[started.length - 1]!
  }

  // —— 第二遍：按归属 turn 累计输入字数 ——
  let openTurn: number | null = null
  let systemChars = 0
  if (lastCompactIdx >= 0) {
    const compactEvent = events[lastCompactIdx]!
    if (compactEvent.type === 'system/compact') {
      systemChars += len(compactEvent.text)
    }
  }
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
      if (
        have >= need &&
        rest.slice(from + tail.length, from + tail.length + need).every((item) => item.role === 'tool')
      ) {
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

export function forkSessionTitle(source: SessionRecord): string {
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
