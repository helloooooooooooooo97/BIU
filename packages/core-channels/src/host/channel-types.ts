import { createHash, randomBytes } from 'node:crypto'
import { extname } from 'node:path'
import type { LlmClient } from '@biu/host-llm'
import type { SessionGoalStatus, SessionMascot } from '@biu/types/session'
import {
  workspaceDefaultChannelId,
  type ChannelAgentContextMode,
  type ChannelAttachment,
  type ChannelMention,
  type ChannelMessageMeta,
  type ChannelRunEvent,
  type ChannelRunStatus,
  type ChannelSenderType,
} from '../shared/channel-types.ts'

export const MAX_CHANNEL_HANDOFF_HOPS = 3
export const MAX_CHANNEL_UPLOAD_BYTES = 25 * 1024 * 1024
export const MAX_CHANNEL_TOOL_STEPS = 8
export const MAX_CHANNEL_HISTORY_MESSAGES = 30
export const MAX_CHANNEL_QUEUE_PER_AGENT = 12
export const MAX_TOOL_DETAIL_CHARS = 8_000
export const MAX_CHANNEL_LLM_IMAGES = 8
export const MAX_CHANNEL_LLM_IMAGE_BYTES = 8 * 1024 * 1024

export type ChannelConfigJson = {
  forumTags?: string[]
  workspaceDefault?: boolean
}

export type ChannelRow = {
  id: string
  workspace_id: string
  kind?: string
  dm_key?: string
  name: string
  topic: string
  access_mode: string
  config_json?: string
  created_by: string
  created_at: number
  updated_at: number
}

export type MemberRow = {
  channel_id: string
  member_type: string
  member_id: string
  role: string
  context_mode?: string
  last_read_seq?: number
  muted?: number
  pinned?: number
  hidden_at?: number
  added_by: string
  added_at: number
}

export type MessageRow = {
  id: string
  channel_id: string
  seq: number
  sender_type: string
  sender_id: string
  reply_to_id: string
  thread_root_id?: string
  text: string
  mentions_json: string
  attachments_json?: string
  trace_id: string
  ephemeral_to: string
  meta_json: string
  pinned_at?: number
  pinned_by?: string
  edited_at?: number
  deleted_at?: number
  created_at: number
}

export type RunRow = {
  id: string
  channel_id: string
  agent_id: string
  agent_owner_id: string
  invoker_id: string
  origin_message_id: string
  reply_message_id: string
  status: string
  events_json: string
  error: string
  created_at: number
  finished_at: number
}

export type WebhookRow = {
  id: string
  channel_id: string
  workspace_id: string
  name: string
  token: string
  enabled: number
  auto_trigger_agent_id: string
  created_by: string
  last_used_at: number
  created_at: number
  updated_at: number
}

export type QueuedJob = {
  runId: string
  channelId: string
  workspaceId: string
  agentId: string
  agentOwnerId: string
  invokerId: string
  originMessageId: string
  threadRootId?: string
  hopCount: number
  visitedAgents: Set<string>
  messages: Array<{ id: string; senderName: string; text: string }>
  abort: AbortController
}

export type AgentQueueState = {
  active: QueuedJob | null
  queue: QueuedJob[]
  status: ChannelRunStatus
  stepLabel: string
  events: ChannelRunEvent[]
}

export type ChannelLlmResolver = (agentId: string, ownerAccountId: string, invokerAccountId: string) => LlmClient

export type ApprovalsLike = {
  onNotify?: (
    fn: (payload: {
      id: string
      name: string
      args: Record<string, unknown>
      accountId?: string
      workspaceId?: string
      channelId?: string
      runId?: string
      agentId?: string
      invokerId?: string
    }) => void,
  ) => () => void
  onDecide?: (
    fn: (payload: { id: string; allow: boolean; channelId?: string; runId?: string; accountId: string }) => void,
  ) => () => void
}

export type AccountStoreLike = {
  activeWorkspaceId?: () => string | null
  tenantForRecord?: (collection: string, id: string) => { accountId: string; workspaceId: string } | null
  activeWorkspaceIdAsync?: () => Promise<string | null>
  tenantForRecordAsync?: (collection: string, recordId: string) => Promise<{ workspaceId?: string; accountId?: string } | null>
  workspacePerson?: (
    accountId: string,
  ) => { accountId: string; workspaceId: string; name: string; avatar?: string } | null
  workspacePersonAsync?: (
    accountId: string,
  ) => Promise<{ accountId: string; workspaceId: string; name: string; avatar?: string } | null>
  publicMemberProfile?: (
    workspaceId: string,
    accountId: string,
  ) => { accountId: string; name: string; avatar: string } | null
  publicMemberProfileAsync?: (
    workspaceId: string,
    accountId: string,
  ) => Promise<{ accountId: string; name: string; avatar: string } | null>
  members?: (
    accountId: string,
    workspaceId: string,
  ) => Array<{ id: string; name?: string; email?: string; avatar?: string; role?: string; member_kind?: string }>
  isMember?: (accountId: string, workspaceId: string) => boolean
  isMemberAsync?: (accountId: string, workspaceId: string) => Promise<boolean>
  cleanupChannelGrants?: (workspaceId: string, channelId: string) => number
  cleanupChannelGrantsAsync?: (workspaceId: string, channelId: string) => Promise<number>
  authorization?: {
    membership?: (accountId: string, workspaceId: string) => string | null
    membershipAsync?: (accountId: string, workspaceId: string) => Promise<string | null>
    membershipKind?: (accountId: string, workspaceId: string) => string
    membershipKindAsync?: (accountId: string, workspaceId: string) => Promise<string>
    invalidateAll?: () => void
  }
}

export type ChannelProfile = { name: string; avatar?: string }

export type AgentMeta = {
  name: string
  mascot?: SessionMascot
  ownerAccountId: string
  systemPrompt: string
  model: string
  projectName: string
  projectPath: string
}

export type StoredUpload = { name: string; mime: string; data: Uint8Array }

/** 按魔数识别视觉模型支持的图像格式，防止伪扩展名或 SVG 触发视觉模型拒收。 */
export function sniffChannelVisionMime(data: Uint8Array): string | null {
  if (!data || data.byteLength < 12 || data.byteLength > MAX_CHANNEL_LLM_IMAGE_BYTES) return null
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png'
  if (data[0] === 0xff && data[1] === 0xd8) return 'image/jpeg'
  if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) return 'image/gif'
  if (
    data[0] === 0x52 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x46 &&
    data[8] === 0x57 &&
    data[9] === 0x45 &&
    data[10] === 0x42 &&
    data[11] === 0x50
  ) {
    return 'image/webp'
  }
  return null
}

export function channelImageDataUrl(data: Uint8Array): string | null {
  const mime = sniffChannelVisionMime(data)
  if (!mime) return null
  return `data:${mime};base64,${Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64')}`
}

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.zip': 'application/zip',
}

export function guessMime(name: string, rawMime?: string): string {
  const clean = String(rawMime ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (clean && clean !== 'application/octet-stream') return clean
  const ext = extname(name).toLowerCase()
  return MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

export function deriveForumPostTitle(rawTitle: unknown, text: string, attachments: ChannelAttachment[]): string {
  const explicit = String(rawTitle ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
  if (explicit) return explicit
  const firstLine = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/[#>*`[\]()]/g, ' ').replace(/\s+/g, ' ').trim())
    .find(Boolean)
  if (firstLine) return firstLine.slice(0, 80)
  if (attachments[0]?.name) return attachments[0].name.slice(0, 80)
  return '未命名帖子'
}

export function generateWebhookToken(): string {
  return `wh_${randomBytes(24).toString('base64url')}`
}

export function webhookPathForToken(token: string): string {
  return `/api/webhooks/channels/${encodeURIComponent(token)}`
}

/** 兼容 Slack `{ text }`、Discord `{ content, username }`、通用 `{ title, message }` 与原始 JSON 载荷。 */
export function formatIncomingWebhookText(payload: {
  text?: unknown
  content?: unknown
  message?: unknown
  title?: unknown
  rawBody?: unknown
}): string {
  const pickStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  const title = pickStr(payload.title)
  const body = pickStr(payload.text) || pickStr(payload.content) || pickStr(payload.message)
  let combined = ''
  if (title && body) {
    combined = `**${title}**\n\n${body}`
  } else if (body) {
    combined = body
  } else if (title) {
    combined = `**${title}**`
  } else if (payload.rawBody && typeof payload.rawBody === 'object' && !Array.isArray(payload.rawBody)) {
    const entries = Object.keys(payload.rawBody as Record<string, unknown>)
    if (entries.length > 0) {
      let jsonStr = ''
      try {
        jsonStr = JSON.stringify(payload.rawBody, null, 2)
      } catch {
        jsonStr = String(payload.rawBody)
      }
      if (jsonStr && jsonStr !== '{}') {
        const clipped = jsonStr.length > 4000 ? `${jsonStr.slice(0, 4000)}\n…` : jsonStr
        combined = `\`\`\`json\n${clipped}\n\`\`\``
      }
    }
  }
  return combined.length > 16_000 ? `${combined.slice(0, 15_990)}\n…（内容过长已截断）` : combined
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

const MAX_BOUNDED_SERIALIZE_DEPTH = 6

export function truncateText(text: string, limit = MAX_TOOL_DETAIL_CHARS) {
  if (text.length <= limit) return text
  const half = Math.floor(limit / 2)
  return `${text.slice(0, half)}\n…（已截断 ${text.length - limit} 字符）…\n${text.slice(-half)}`
}

function boundValueForSerialize(
  value: unknown,
  maxStringChars: number,
  budget: { remaining: number },
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (typeof value === 'string') {
    const clipped = value.length > maxStringChars ? truncateText(value, maxStringChars) : value
    budget.remaining -= clipped.length
    return clipped
  }
  if (value == null || typeof value !== 'object') {
    budget.remaining -= 8
    return typeof value === 'bigint' ? `${value.toString()}n` : value
  }
  if (seen.has(value)) return '[Circular]'
  if (value instanceof Uint8Array) {
    budget.remaining -= 32
    return `[Uint8Array(${value.byteLength})]`
  }
  if (value instanceof Error) {
    const msg = truncateText(value.stack || value.message || String(value), maxStringChars)
    budget.remaining -= msg.length
    return msg
  }
  if (depth >= MAX_BOUNDED_SERIALIZE_DEPTH) {
    budget.remaining -= 16
    return Array.isArray(value) ? `[Array(${value.length})]` : '[Object]'
  }
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      let changed = false
      const out: unknown[] = []
      for (let i = 0; i < value.length; i += 1) {
        if (budget.remaining <= 0) {
          out.push(`…[${value.length - i} more items]`)
          changed = true
          break
        }
        const item = value[i]
        const next = boundValueForSerialize(item, maxStringChars, budget, seen, depth + 1)
        if (next !== item) changed = true
        out.push(next)
      }
      return changed ? out : value
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== null && proto !== Object.prototype) {
      if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
        return boundValueForSerialize((value as { toJSON: () => unknown }).toJSON(), maxStringChars, budget, seen, depth + 1)
      }
      const str = truncateText(String(value), maxStringChars)
      budget.remaining -= str.length
      return str
    }
    const record = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    let changed = false
    for (const k in record) {
      if (!Object.prototype.hasOwnProperty.call(record, k)) continue
      if (budget.remaining <= 0) {
        out.__truncated__ = 'more keys clipped'
        changed = true
        break
      }
      budget.remaining -= k.length + 4
      const v = record[k]
      const next = boundValueForSerialize(v, maxStringChars, budget, seen, depth + 1)
      if (next !== v) changed = true
      out[k] = next
    }
    return changed ? out : value
  } finally {
    seen.delete(value)
  }
}

export function serializeToolDetailBounded(value: unknown, limit = MAX_TOOL_DETAIL_CHARS): string {
  if (typeof value === 'string') return truncateText(value, limit)
  try {
    const budget = { remaining: limit * 2 }
    const bounded = boundValueForSerialize(value, limit, budget, new WeakSet<object>(), 0)
    const serialized = JSON.stringify(bounded)
    if (serialized === undefined) return truncateText(String(value), limit)
    return truncateText(serialized, limit)
  } catch {
    return truncateText(String(value), limit)
  }
}

export function normalizeAgentContextMode(value: unknown): ChannelAgentContextMode {
  return value === 'isolated' ? 'isolated' : 'summary'
}

export function isWorkspaceDefaultRow(row: ChannelRow): boolean {
  if (row.id === workspaceDefaultChannelId(row.workspace_id)) return true
  const cfg = safeJsonParse<ChannelConfigJson>(row.config_json, {})
  return Boolean(cfg.workspaceDefault)
}

/** 将较大的 Base64 头像转为可长期缓存的 /api/account/avatar/:id?ws=...&v=...，消除频道 JSON 重复内联膨胀。 */
export function toAvatarUrl(rawAvatar: string | undefined, accountId: string, workspaceId?: string): string | undefined {
  const trimmed = String(rawAvatar ?? '').trim()
  if (!trimmed) return undefined
  const id = String(accountId ?? '').trim()
  if (
    !id ||
    trimmed.length <= 256 ||
    !/^data:image\/(?:png|jpeg|jpg|webp|gif|avif|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed)
  ) {
    return trimmed
  }
  const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 12)
  const ws = String(workspaceId ?? '').trim()
  const qs = ws ? `ws=${encodeURIComponent(ws)}&v=${hash}` : `v=${hash}`
  return `/api/account/avatar/${encodeURIComponent(id)}?${qs}`
}

export function channelQueueKey(channelId: string, agentId: string): string {
  return `${channelId}\0${agentId}`
}

/**
 * 从 Agent 的 1v1 主工作台提炼单向只读的工作背景摘要（项目目录 + 近期工作要点），
 * 仅用于群聊只读投影，不暴露冗长原文，也绝不反写主工作台。
 */
export function buildReadonlySessionContextSummary(session: {
  title?: string
  project?: { name?: string; path?: string }
  goal?: { objective?: string; status?: SessionGoalStatus }
  events?: Array<{ type?: string; text?: string; content?: string }>
}): string {
  const lines: string[] = []
  if (session.project?.name || session.project?.path) {
    const label = [session.project.name, session.project.path].filter(Boolean).join(' · ')
    lines.push(`绑定项目：${label}`)
  }
  if (session.goal?.objective && session.goal.status !== 'achieved') {
    lines.push(`当前工作目标：${session.goal.objective.slice(0, 200)}`)
  }
  const events = Array.isArray(session.events) ? session.events : []
  if (events.length > 0) {
    const turns: Array<{ user?: string; assistant?: string }> = []
    let current: { user?: string; assistant?: string } | null = null
    for (const ev of events) {
      if (ev.type === 'user/message') {
        const text = String(ev.text ?? '').replace(/\s+/g, ' ').trim()
        if (!text) continue
        if (current) turns.push(current)
        current = { user: text.slice(0, 140) }
      } else if (ev.type === 'assistant/message' || ev.type === 'assistant/chunk') {
        const text = String(ev.text ?? ev.content ?? '').replace(/\s+/g, ' ').trim()
        if (!text) continue
        if (!current) current = {}
        current.assistant = `${current.assistant ?? ''}${current.assistant && ev.type === 'assistant/message' ? ' ' : ''}${text}`.slice(0, 220)
      }
    }
    if (current) turns.push(current)
    const recent = turns.slice(-5)
    if (recent.length > 0) {
      lines.push('主工作台近期进展要点（单向只读摘要）：')
      for (const turn of recent) {
        if (turn.user) lines.push(`- 归属人任务：${turn.user}`)
        if (turn.assistant) lines.push(`  阶段结论：${turn.assistant}`)
      }
    }
  }
  const combined = lines.join('\n').trim()
  return combined.length > 1600 ? `${combined.slice(0, 1599)}…` : combined
}

/** 从消息文本与显式 mentions 中解析本次触发的 Agent ID 列表（严格 Slack 模式：仅显式 @ 才触发），同时补全被 @ 的人类成员。 */
export function resolveMentionedAgents(
  text: string,
  explicitMentions: ChannelMention[],
  channelAgents: Array<{ id: string; name: string }>,
  channelHumans: Array<{ id: string; name: string }> = [],
): { agentIds: string[]; mentions: ChannelMention[] } {
  const hasAt = text.includes('@')
  if (!hasAt && explicitMentions.length === 0) {
    return { agentIds: [], mentions: [] }
  }
  const agentById = explicitMentions.length > 0 ? new Map(channelAgents.map((a) => [a.id, a])) : null
  const humanById = explicitMentions.length > 0 ? new Map(channelHumans.map((h) => [h.id, h])) : null
  const picked = new Map<string, ChannelMention>()
  const pickedHumans = new Set<string>()
  const normalizedMentions: ChannelMention[] = []
  let broadcastAll = false

  for (const m of explicitMentions) {
    if (!m || typeof m !== 'object') continue
    if (m.kind === 'everyone') {
      broadcastAll = true
      normalizedMentions.push({ kind: 'everyone', id: 'everyone', label: m.label || '所有人' })
    } else if (m.kind === 'agent' && agentById?.has(m.id)) {
      const target = agentById.get(m.id)!
      const item: ChannelMention = { kind: 'agent', id: target.id, label: target.name }
      picked.set(target.id, item)
      normalizedMentions.push(item)
    } else if (m.kind === 'account' && m.id) {
      const target = humanById?.get(m.id)
      if (!pickedHumans.has(m.id)) {
        pickedHumans.add(m.id)
        normalizedMentions.push({ kind: 'account', id: m.id, label: target?.name || m.label || m.id })
      }
    }
  }

  // Fast path: skip all regex compilation and sorting when message text contains no '@'
  if (hasAt) {
    // 解析文本中的 @everyone / @所有人
    if (/(?:^|\s)@(?:everyone|all|所有人)(?=$|\s|[，。！？,.!?:：])/i.test(text)) {
      if (!broadcastAll) {
        broadcastAll = true
        normalizedMentions.push({ kind: 'everyone', id: 'everyone', label: '所有人' })
      }
    }

    const lowerText = text.toLowerCase()

    // 解析文本中的 @AgentName（按名称长度降序匹配，避免前缀碰撞）
    if (channelAgents.length > 0) {
      const candidateAgents = channelAgents.filter((agent) => {
        const clean = agent.name.trim()
        return Boolean(clean && !picked.has(agent.id) && lowerText.includes(`@${clean.toLowerCase()}`))
      })
      candidateAgents.sort((a, b) => b.name.length - a.name.length)
      for (const agent of candidateAgents) {
        const clean = agent.name.trim()
        const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const re = new RegExp(`(?:^|\\s)@${escaped}(?=$|\\s|[，。！？,.!?:：])`, 'i')
        if (re.test(text) && !picked.has(agent.id)) {
          const item: ChannelMention = { kind: 'agent', id: agent.id, label: clean }
          picked.set(agent.id, item)
          normalizedMentions.push(item)
        }
      }
    }

    // 解析文本中的 @人类成员名（用于 @通知 与 高亮）
    if (channelHumans.length > 0) {
      const candidateHumans = channelHumans.filter((human) => {
        const clean = human.name.trim()
        return Boolean(clean && !pickedHumans.has(human.id) && lowerText.includes(`@${clean.toLowerCase()}`))
      })
      candidateHumans.sort((a, b) => b.name.length - a.name.length)
      for (const human of candidateHumans) {
        const clean = human.name.trim()
        const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const re = new RegExp(`(?:^|\\s)@${escaped}(?=$|\\s|[，。！？,.!?:：])`, 'i')
        if (re.test(text)) {
          pickedHumans.add(human.id)
          normalizedMentions.push({ kind: 'account', id: human.id, label: clean })
        }
      }
    }
  }

  if (broadcastAll) {
    return {
      agentIds: channelAgents.map((a) => a.id),
      mentions: normalizedMentions,
    }
  }
  return {
    agentIds: [...picked.keys()],
    mentions: normalizedMentions,
  }
}

/** 按观看者身份分层脱敏单条群消息的执行轨迹（Owner 全量 / Invoker 脱敏 / 普通成员仅摘要）。 */
export function redactChannelRunEvents(
  events: ChannelRunEvent[],
  viewerRole: 'owner' | 'invoker' | 'member',
): ChannelRunEvent[] {
  if (viewerRole === 'owner') return events
  if (viewerRole === 'invoker') {
    const out: ChannelRunEvent[] = []
    for (const ev of events) {
      if (ev.kind === 'approval') {
        out.push({ ts: ev.ts, kind: 'status', text: '正在等待 Agent 归属人审批敏感操作…' })
      } else if (ev.kind === 'tool_call') {
        out.push({ ts: ev.ts, kind: 'tool_call', step: ev.step, callId: ev.callId, toolName: ev.toolName })
      } else if (ev.kind === 'tool_result') {
        out.push({
          ts: ev.ts,
          kind: 'tool_result',
          step: ev.step,
          callId: ev.callId,
          toolName: ev.toolName,
          ok: ev.ok,
          detail: ev.ok ? '已完成' : '执行未通过或权限受限',
        })
      } else if (ev.kind !== 'thinking') {
        out.push(ev)
      }
    }
    return out
  }
  // 普通吃瓜群成员：只看极简阶段摘要，不暴露工具入参、报错路径与中间思考
  const summary: ChannelRunEvent[] = []
  for (const ev of events) {
    if (ev.kind === 'tool_call' && ev.toolName) {
      summary.push({
        ts: ev.ts,
        kind: 'status',
        step: ev.step,
        text: `使用了工具 ${ev.toolName}`,
      })
    } else if (ev.kind === 'done' || ev.kind === 'cancelled') {
      summary.push({ ts: ev.ts, kind: ev.kind, text: ev.kind === 'done' ? '已生成回复' : '已中止' })
    } else if (ev.kind === 'error') {
      summary.push({ ts: ev.ts, kind: 'error', text: '执行失败' })
    }
  }
  return summary
}

export type InsertMessageInput = {
  channelId: string
  senderType: ChannelSenderType
  senderId: string
  replyToId?: string
  threadRootId?: string
  text: string
  mentions?: ChannelMention[]
  attachments?: ChannelAttachment[]
  traceId?: string
  ephemeralTo?: string
  meta?: ChannelMessageMeta
}

export type EnqueueAgentRunInput = {
  channelId: string
  workspaceId: string
  agentId: string
  invokerId: string
  originMessageId: string
  threadRootId?: string
  senderName: string
  text: string
  hopCount: number
  visitedAgents: Set<string>
}

/**
 * Converts a user search string into a safe SQLite FTS5 `trigram` MATCH expression.
 * Uses FTS5 double-quote escaping (`"` -> `""`) so punctuation, quotes, CJK, and ASCII
 * substrings all match safely. Returns `null` when any token has fewer than 3 codepoints
 * (FTS5 trigram minimum) or contains NUL bytes, signaling callers to fall back to `LIKE`.
 */
export function buildChannelFtsMatchQuery(raw: string): string | null {
  if (!raw || raw.includes('\0')) return null
  const tokens = raw
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0)
  if (tokens.length === 0) return null
  if (tokens.some((t) => [...t].length < 3)) return null
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ')
}
