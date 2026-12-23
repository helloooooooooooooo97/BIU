import { isSessionCompactPoint, sessionCompactSummaryText, type SessionAcpConfig } from '@biu/types/session'
import type { PostStepReq } from '@biu/types/agent-loop'
import type { LlmClient } from '@biu/host-llm'
import { inferAcpPreset } from '../acp/presets.ts'
import { COMPACT_GUIDE } from '../session-compact.ts'

export const DEFAULT_CONTEXT_WINDOW_TOKENS = 200_000
export const ACP_LARGE_CONTEXT_WINDOW_TOKENS = 1_000_000
/** ACP 协议 usage_update.size 合法下限，过滤明显异常的极小值避免误触发压缩。 */
const MIN_REPORTED_ACP_CONTEXT_WINDOW_TOKENS = 16_000
/** 未显式配置时，输入 token 达到上下文窗口的该比例即主动压缩，给下一步的输出与工具结果预留余量。 */
export const DEFAULT_AUTO_COMPACT_RATIO = 0.8
/** LLM 结构化摘要的超时；超时/失败/取消一律回落到机械摘要。 */
export const DEFAULT_STRUCTURED_COMPACT_TIMEOUT_MS = 60_000
/** 送给摘要模型的对话转写上限（取尾部），避免摘要请求本身再次撑爆上下文。 */
export const STRUCTURED_COMPACT_TRANSCRIPT_CHARS = 60_000
/** 摘要结果上限。 */
export const STRUCTURED_COMPACT_MAX_CHARS = 12_000
/** ACP 本地自动压缩摘要上限（与 handoff 摘要窗口保持一致）。 */
export const ACP_AUTO_COMPACT_SUMMARY_MAX_CHARS = 3_500

/** 模型上下文窗口转 token。没有 1m 开关时按 200k。 */
export function contextWindowTokens(label?: string): number {
  return label === '1m' ? 1_000_000 : DEFAULT_CONTEXT_WINDOW_TOKENS
}

/**
 * 解析 ACP 会话对应的上下文窗口上限：
 * 1. 若 ACP CLI 在 `usage_update.size` 显式上报了合法窗口（>= 16k），优先信任其真实上报；
 * 2. 否则按模型 ID / 预设推断（Gemini / Antigravity / 含 1m 标识的模型按 1,000,000；其余按 200,000 兜底）。
 */
export function resolveAcpContextWindowTokens(
  acp?: SessionAcpConfig | null,
  opts?: { currentModelId?: string; reportedWindowTokens?: number },
): number {
  const reported = opts?.reportedWindowTokens
  if (typeof reported === 'number' && Number.isFinite(reported) && reported >= MIN_REPORTED_ACP_CONTEXT_WINDOW_TOKENS) {
    return Math.floor(reported)
  }
  const modelId = (
    acp?.configOptions?.model?.trim() ||
    acp?.model?.trim() ||
    opts?.currentModelId?.trim() ||
    ''
  ).toLowerCase()
  if (modelId) {
    if (/(?:^|[\s\-_[\(/])1m(?:$|[\s\-_\]\)/])/i.test(modelId) || modelId.includes('gemini')) {
      return ACP_LARGE_CONTEXT_WINDOW_TOKENS
    }
    return DEFAULT_CONTEXT_WINDOW_TOKENS
  }
  const preset = (
    acp?.preset?.trim().toLowerCase() ||
    (acp?.command ? inferAcpPreset(acp.command, acp.args) : undefined) ||
    ''
  ).toLowerCase()
  if (preset === 'gemini' || preset === 'agy') {
    return ACP_LARGE_CONTEXT_WINDOW_TOKENS
  }
  return DEFAULT_CONTEXT_WINDOW_TOKENS
}

/**
 * 自动压缩关不掉。未配置按上下文窗口的 80% 主动触发；配了则夹在 1..上下文。
 */
export function resolveAutoCompactThreshold(configured: unknown, contextTokens?: number): number {
  const cap = Math.max(1, Math.floor(contextTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS))
  const n = typeof configured === 'number' ? configured : Number(configured)
  if (!Number.isFinite(n) || n <= 0) return Math.max(1, Math.floor(cap * DEFAULT_AUTO_COMPACT_RATIO))
  return Math.min(Math.max(1, Math.floor(n)), cap)
}

/** 这一步已经自己提交了压缩点时，不再自动补一刀。 */
export function shouldAutoCompact(req: Pick<PostStepReq, 'inputTokens' | 'contextWindowTokens' | 'config' | 'toolCalls'>): boolean {
  const threshold = resolveAutoCompactThreshold(req.config?.autoCompactInputTokens, req.contextWindowTokens)
  const tokens = req.inputTokens
  if (tokens == null || !Number.isFinite(tokens) || tokens <= threshold) return false
  return !req.toolCalls.some((call) => isSessionCompactPoint({ type: 'tool/call', ...call }))
}

type CompactEvent = {
  type?: string
  text?: string
  name?: string
  detail?: string
  arguments?: string
  partial?: boolean
  files?: ReadonlyArray<{ path?: string; title?: string; added?: number; removed?: number; reverted?: boolean }>
}

/** 用压缩点之后的近期对话做一段短摘要，作为新前缀。不往助手正文里插提示。 */
export function mechanicalCompactText(events: CompactEvent[]): string {
  const lines: string[] = []
  for (const event of events) {
    if (isSessionCompactPoint(event)) {
      lines.length = 0
      continue
    }
    if (event.type === 'user/message' && event.text?.trim()) lines.push(`用户: ${event.text.trim().slice(0, 400)}`)
    else if (event.type === 'assistant/message' && event.text?.trim() && !event.text.includes('[自动压缩]')) {
      lines.push(`助手: ${event.text.trim().slice(0, 400)}`)
    } else if (event.type === 'tool/result' && event.detail?.trim()) {
      lines.push(`工具 ${event.name || ''}: ${event.detail.trim().slice(0, 200)}`)
    }
  }
  const body = lines.slice(-12).join('\n').slice(0, 4000)
  return body || '此前上下文已超过上限。旧内容可用检索找回。'
}

/**
 * 为 ACP / 无原生 LLM 客户端场景生成本地紧凑交接摘要：
 * - 不依赖任何外部 API Key，永不失败；
 * - 保留上一压缩点摘要（若上一压缩点为 clear 则不带旧摘要）+ 近期对话与工具结果 + 修改文件列表；
 * - 总长度控制在 ACP handoff 摘要预算内，便于下一轮无缝走 session/new + handoff 接续。
 */
export function buildAcpCompactSummary(
  events: readonly CompactEvent[],
  maxChars = ACP_AUTO_COMPACT_SUMMARY_MAX_CHARS,
): string {
  let lastCompactIdx = -1
  let previousSummary = ''
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!
    if (isSessionCompactPoint(ev)) {
      lastCompactIdx = i
      previousSummary = sessionCompactSummaryText(ev)
      break
    }
  }
  const recent = lastCompactIdx >= 0 ? events.slice(lastCompactIdx + 1) : events
  const lines: string[] = []
  const editedFiles: string[] = []
  for (const event of recent) {
    if (event.partial) continue
    if (event.type === 'user/message' && event.text?.trim()) {
      lines.push(`用户: ${event.text.trim().slice(0, 400)}`)
    } else if (event.type === 'assistant/message' && event.text?.trim() && !event.text.includes('[自动压缩]')) {
      lines.push(`助手: ${event.text.trim().slice(0, 400)}`)
    } else if (event.type === 'tool/result' && event.detail?.trim()) {
      lines.push(`工具 ${event.name || ''}: ${event.detail.trim().slice(0, 180)}`)
    } else if (event.type === 'content/edits' && Array.isArray(event.files)) {
      for (const file of event.files) {
        if (file?.reverted) continue
        const p = String(file?.path || file?.title || '').trim()
        if (!p) continue
        const stat = file.added || file.removed ? ` (+${file.added ?? 0}/-${file.removed ?? 0})` : ''
        editedFiles.push(`${p}${stat}`)
      }
    }
  }

  const sections: string[] = []
  const prevTrimmed = previousSummary.trim()
  if (prevTrimmed) {
    const prevCap = Math.max(400, Math.floor(maxChars * 0.35))
    const prevClipped = prevTrimmed.length > prevCap ? `${prevTrimmed.slice(0, prevCap).trimEnd()}…` : prevTrimmed
    sections.push(`【此前摘要】\n${prevClipped}`)
  }
  const recentBody = lines.slice(-12).join('\n')
  if (recentBody) {
    sections.push(prevTrimmed ? `【近期进展】\n${recentBody}` : recentBody)
  }
  if (editedFiles.length) {
    const uniqueEdits = [...new Set(editedFiles)].slice(0, 12)
    sections.push(`【已修改文件】\n${uniqueEdits.join(', ')}`)
  }
  const combined = sections.join('\n\n').trim()
  if (!combined) return '此前上下文已超过上限。旧内容可用检索找回。'
  if (combined.length <= maxChars) return combined
  return `${combined.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
}

/** 当前（最后一个 turn/start 之后）回合里用户的原始请求，回合中途压缩时拼进摘要，避免下一步丢失任务目标。 */
export function currentTurnUserRequest(events: CompactEvent[], maxChars = 4_000): string {
  let start = 0
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type === 'turn/start') {
      start = i
      break
    }
  }
  const texts = events
    .slice(start)
    .filter((event) => event.type === 'user/message' && event.text?.trim())
    .map((event) => event.text!.trim())
  const joined = texts.join('\n---\n')
  if (joined.length <= maxChars) return joined
  return `${joined.slice(0, maxChars >> 1)}\n…\n${joined.slice(-(maxChars >> 1))}`
}

/** 把压缩点之后的事件转写为送给摘要模型的纯文本（含上一段摘要），只保留尾部 `maxChars`。 */
export function compactTranscript(events: CompactEvent[], maxChars = STRUCTURED_COMPACT_TRANSCRIPT_CHARS): string {
  let previousSummary = ''
  let lines: string[] = []
  for (const event of events) {
    if (isSessionCompactPoint(event)) {
      previousSummary = sessionCompactSummaryText(event)
      lines = []
      continue
    }
    if (event.partial) continue
    const text = event.text?.trim()
    if (event.type === 'user/message' && text) lines.push(`[用户] ${text.slice(0, 4_000)}`)
    else if (event.type === 'assistant/message' && text && !text.includes('[自动压缩]')) lines.push(`[助手] ${text.slice(0, 4_000)}`)
    else if (event.type === 'tool/call' && event.name) lines.push(`[调用 ${event.name}] ${(event.arguments ?? '').slice(0, 400)}`)
    else if (event.type === 'tool/result' && event.detail?.trim()) lines.push(`[结果 ${event.name || ''}] ${event.detail.trim().slice(0, 1_200)}`)
  }
  let body = lines.join('\n')
  if (body.length > maxChars) body = `…（更早内容已省略）\n${body.slice(-maxChars)}`
  return previousSummary ? `【此前摘要】\n${previousSummary.slice(0, 8_000)}\n\n【之后的对话】\n${body}` : body
}

/**
 * 让模型按 COMPACT_GUIDE 产出结构化交接摘要；调用失败、超时、被取消或返回空时回落到 `mechanicalCompactText`。
 * 摘要请求不带工具、不推流，只发送有界转写，避免摘要本身再次溢出上下文。
 */
export async function buildStructuredCompactText(
  llm: Pick<LlmClient, 'chat'>,
  events: CompactEvent[],
  signal?: AbortSignal,
  opts: { timeoutMs?: number; maxTranscriptChars?: number } = {},
): Promise<string> {
  const fallback = () => mechanicalCompactText(events)
  if (signal?.aborted) return fallback()
  const transcript = compactTranscript(events, opts.maxTranscriptChars)
  if (!transcript.trim()) return fallback()
  const timeoutMs = opts.timeoutMs ?? DEFAULT_STRUCTURED_COMPACT_TIMEOUT_MS
  const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
  const combined = signal && timeoutSignal ? AbortSignal.any([signal, timeoutSignal]) : (signal ?? timeoutSignal)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const call = llm.chat(
      [
        {
          role: 'system',
          content: `${COMPACT_GUIDE}\n只输出摘要正文本身，不要调用工具，不要寒暄。`,
        },
        { role: 'user', content: `以下是需要压缩的对话转写：\n\n${transcript}` },
      ],
      [],
      combined,
      { maxRetries: 1 },
    )
    void call.catch(() => undefined) // deadline 先到时吞掉迟到的拒绝，避免 unhandled rejection
    // 即便客户端忽略 AbortSignal，也保证按时回落。
    const deadline = timeoutMs > 0
      ? new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`compact summary timeout after ${timeoutMs}ms`)), timeoutMs)
        timer.unref?.()
      })
      : undefined
    const reply = deadline ? await Promise.race([call, deadline]) : await call
    const text = reply.content?.trim()
    if (!text || signal?.aborted) return fallback()
    return text.length > STRUCTURED_COMPACT_MAX_CHARS ? `${text.slice(0, STRUCTURED_COMPACT_MAX_CHARS)}…` : text
  } catch {
    return fallback()
  } finally {
    if (timer) clearTimeout(timer)
  }
}
