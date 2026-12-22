import { randomUUID } from 'node:crypto'
import type { Context } from 'cordis'
import type { NoticeKind } from './notices-store.ts'
import type { NoticesService, NoticeToastLevel } from './notices-service.ts'

export const NOTICE_TOAST_LEVELS = ['info', 'success', 'warning', 'error'] as const
export const NOTICE_CHANNELS = ['toast', 'inbox', 'both'] as const
export type NoticeChannel = (typeof NOTICE_CHANNELS)[number]

const AGENT_NOTICE_KINDS: readonly NoticeKind[] = ['system', 'task', 'session', 'channel']
const MAX_TITLE_LEN = 160
const MAX_BODY_LEN = 1000
const MIN_DURATION_MS = 1500
const MAX_DURATION_MS = 15000
const DEFAULT_DURATION_MS = 4500

function normalizeSafeInternalHref(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  // Only allow safe app-internal absolute paths (reject protocol-relative `//` or external/javascript URLs).
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return ''
  return trimmed
}

function asLevel(raw: unknown): NoticeToastLevel {
  return typeof raw === 'string' && (NOTICE_TOAST_LEVELS as readonly string[]).includes(raw)
    ? (raw as NoticeToastLevel)
    : 'info'
}

function asChannel(raw: unknown): NoticeChannel {
  return typeof raw === 'string' && (NOTICE_CHANNELS as readonly string[]).includes(raw)
    ? (raw as NoticeChannel)
    : 'both'
}

function asKind(raw: unknown): NoticeKind {
  return typeof raw === 'string' && (AGENT_NOTICE_KINDS as readonly string[]).includes(raw)
    ? (raw as NoticeKind)
    : 'system'
}

function asDurationMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_DURATION_MS
  return Math.max(MIN_DURATION_MS, Math.min(MAX_DURATION_MS, Math.round(raw)))
}

export async function dispatchNotice(
  service: NoticesService,
  args: Record<string, unknown>,
): Promise<{ ok: true; id: string; channel: NoticeChannel; level: NoticeToastLevel; noticeId?: string }> {
  const rawTitle = typeof args.title === 'string' ? args.title.trim() : ''
  if (!rawTitle) {
    throw new Error('notify requires a non-empty title')
  }
  const title = rawTitle.slice(0, MAX_TITLE_LEN)
  const body = typeof args.body === 'string' ? args.body.trim().slice(0, MAX_BODY_LEN) : ''
  const level = asLevel(args.level)
  const channel = asChannel(args.channel)
  const kind = asKind(args.kind)
  const href = normalizeSafeInternalHref(args.href)
  const durationMs = asDurationMs(args.durationMs)
  const id = `toast-${randomUUID().slice(0, 12)}`

  let noticeId: string | undefined
  if (channel === 'inbox' || channel === 'both') {
    const row = await service.pushAsync({
      title,
      ...(body ? { body } : {}),
      kind,
      level,
      ...(href ? { href } : {}),
      sourceKey: `agent-notify:${id}`,
    })
    noticeId = row?.id
  }

  if (channel === 'toast' || channel === 'both') {
    service.emitToast({
      id: noticeId ?? id,
      title,
      ...(body ? { body } : {}),
      level,
      ...(href ? { href } : {}),
      durationMs,
      createdAt: Date.now(),
    })
  }

  return {
    ok: true,
    id: noticeId ?? id,
    channel,
    level,
    ...(noticeId ? { noticeId } : {}),
  }
}

export function registerNoticeTools(ctx: Context, service: NoticesService) {
  ctx.tools.register({
    name: 'notify',
    description:
      '向当前用户发送系统通知或界面轻提示（toast）。默认同时弹出轻提示并写入通知收件箱（channel="both"），也可指定仅弹轻提示（"toast"）或仅入收件箱（"inbox"）。切勿对 /notices 调用 db_create。',
    execution: 'parallel',
    annotations: { readOnly: false, destructive: false, idempotent: false },
    parameters: {
      type: 'object',
      required: ['title'],
      properties: {
        title: {
          type: 'string',
          description: '必填；通知标题或简短提示内容（最多 160 字）。',
        },
        body: {
          type: 'string',
          description: '可选；补充说明正文（最多 1000 字）。',
        },
        level: {
          type: 'string',
          enum: [...NOTICE_TOAST_LEVELS],
          description: '可选；提示级别：info（默认）、success、warning、error。',
        },
        channel: {
          type: 'string',
          enum: [...NOTICE_CHANNELS],
          description: '可选；发送渠道：both（默认，弹 toast 且写入通知收件箱）、toast（仅弹轻提示）、inbox（仅写入通知收件箱）。',
        },
        kind: {
          type: 'string',
          enum: [...AGENT_NOTICE_KINDS],
          description: '可选；写入通知收件箱的分类：system（默认）、task、session、channel。',
        },
        href: {
          type: 'string',
          description: '可选；点击通知后跳转的站内路径（如 "/pages/<id>"、"/agents/<id>"）。',
        },
        durationMs: {
          type: 'number',
          description: '可选；toast 自动消失时长（毫秒，1500–15000，默认 4500）。',
        },
      },
    },
    execute: async (args) => dispatchNotice(service, args),
  })
}
