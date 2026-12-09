import { formatDateTimeIntl, getLocale, type Locale } from '@biu/public-i18n'
import type {
  ChannelAgentActivity,
  ChannelMemberView,
  ChannelMention,
  ChannelMessageView,
} from '../shared/channel-types.ts'
import {
  loadChannelThread,
  recallChannelMessage,
  renameChannel,
  saveChannelContentAsPage,
} from './channel-store.ts'
import { tChannels } from './locales/index.ts'

export const EMPTY_MESSAGES: ChannelMessageView[] = []
export const EMPTY_MEMBERS: ChannelMemberView[] = []
export const EMPTY_ACTIVITIES: ChannelAgentActivity[] = []

/** 首帧仅挂载最新若干条消息填满视口，其余历史消息按帧渐进补挂，避免长频道首屏卡顿。 */
export const CHANNEL_FIRST_PAINT_MESSAGES = 24
export const CHANNEL_REVEAL_BATCH = 30
/** 嵌入记录详情页时采用按需窗口懒加载：首屏仅挂最近若干条，上滑接近顶部时分批展开并拉取更早消息。 */
export const EMBED_INITIAL_MESSAGES = 12
export const EMBED_REVEAL_BATCH = 16

export type ChannelSummaryState = {
  loading: boolean
  summary: string
  messageCount: number
  scopeLabel: string
  unreadOnly?: boolean
  error: string
}

export const INITIAL_SUMMARY_STATE: ChannelSummaryState = {
  loading: false,
  summary: '',
  messageCount: 0,
  scopeLabel: '',
  unreadOnly: false,
  error: '',
}

export async function saveChannelMessageAsPageSafe(
  channelName: string | undefined,
  channelId: string,
  msg: ChannelMessageView,
): Promise<{ ok: true; created: Awaited<ReturnType<typeof saveChannelContentAsPage>> } | { ok: false; error: string }> {
  try {
    const chTitle = channelName || tChannels('common.channel')
    const title = tChannels('savePage.messageTitle', { channel: chTitle, sender: msg.senderName })
    let md = tChannels('savePage.sourceHeader', {
      channel: chTitle,
      sender: msg.senderName,
      text: msg.text,
    })
    if (msg.threadSummary && msg.threadSummary.replyCount > 0) {
      const thread = await loadChannelThread(channelId, msg.id)
      if (thread?.replies.length) {
        md += tChannels('savePage.threadSection', { count: thread.replies.length })
        for (const r of thread.replies) {
          if (r.deletedAt) continue
          md += tChannels('savePage.threadReplyLine', { sender: r.senderName, text: r.text })
        }
      }
    }
    const created = await saveChannelContentAsPage(title, md)
    return { ok: true, created }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function runAsyncWithFinally<T>(
  task: () => Promise<T>,
  onFinally: () => void,
  onError?: (err: unknown) => void,
): Promise<T | undefined> {
  try {
    return await task()
  } catch (err) {
    if (onError) onError(err)
    else throw err
    return undefined
  } finally {
    onFinally()
  }
}

export async function recallChannelMessageSafe(
  channelId: string,
  messageId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await recallChannelMessage(channelId, messageId)
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function renameChannelSafe(channelId: string, name: string): Promise<void> {
  try {
    await renameChannel(channelId, name)
  } catch {
    /* ignore */
  }
}

export { formatShortDateTime as formatSentAt } from '@biu/biu-ui/time-format'

export function calendarDayKey(ts: number): string {
  if (!ts) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

export function formatDayDivider(ts: number, locale: Locale = getLocale()): string {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  const now = new Date()
  const todayKey = calendarDayKey(now.getTime())
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  const targetKey = calendarDayKey(ts)
  if (targetKey === todayKey) return tChannels('time.today', undefined, { locale })
  if (targetKey === calendarDayKey(yesterday.getTime())) return tChannels('time.yesterday', undefined, { locale })
  if (d.getFullYear() === now.getFullYear()) {
    return formatDateTimeIntl(d, { month: 'short', day: 'numeric' }, locale)
  }
  return formatDateTimeIntl(d, { year: 'numeric', month: 'short', day: 'numeric' }, locale)
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function escapeHtmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**
 * 将群聊正文预处理为富文本 Markdown：
 * - 在代码块外保留单换行（Shift+Enter）；
 * - 将显式 @提及（及 @所有人）渲染为醒目的行内胶囊标签。
 */
export function formatChannelMessageMarkdown(text: string, mentions: ChannelMention[] = []): string {
  if (!text) return ''
  const labels = [...new Set(mentions.map((m) => m.label.trim()).filter(Boolean))].sort((a, b) => b.length - a.length)
  const segments = text.split(/(```[\s\S]*?```)/g)
  return segments
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg // fenced code block untouched
      const inlineParts = seg.split(/(`[^`\n]+`)/g)
      return inlineParts
        .map((part, pIdx) => {
          if (pIdx % 2 === 1) return part // inline code untouched
          let out = part
          if (labels.length > 0) {
            const pattern = labels.map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
            const re = new RegExp(`(^|[\\s(（])@(${pattern})(?=$|[\\s)），。！？,.!?:：])`, 'g')
            out = out.replace(
              re,
              (_m, lead: string, label: string) =>
                `${lead}<span class="inline-block rounded bg-(--biu-color-bg-muted) px-1 py-0.5 text-[0.92em] font-medium text-(--biu-color-text)">@${escapeHtmlText(label)}</span>`,
            )
          }
          // Preserve single newlines inside paragraphs while leaving blank lines intact
          return out.replace(/([^\n])\n(?!\n)/g, '$1  \n')
        })
        .join('')
    })
    .join('')
}
