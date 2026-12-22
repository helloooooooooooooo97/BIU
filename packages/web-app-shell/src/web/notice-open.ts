import { emitAppEvent } from '@biu/web-client/app-events'

export type NoticeClickRow = {
  id: string
  kind?: string
  sourceKey?: string
  href?: string
  path?: string
}

const NON_COLLECTION_SHORT_PREFIXES = new Set([
  '/database',
  '/agents',
  '/channels',
  '/settings',
  '/auth',
  '/api',
  '/invite',
  '/share',
])

/** 仅待审批的申请通知需要弹出审批窗口；审批结果通知（access-request-result:*）点击直接标为已读并跳转。 */
export function isActionableApprovalNotice(row: { kind?: string; sourceKey?: string }) {
  if (String(row.kind ?? '').trim() !== 'approval') return false
  const sourceKey = String(row.sourceKey ?? '').trim()
  if (sourceKey.startsWith('access-request-result:')) return false
  return true
}

export type NoticeClickPlan = {
  noticeId: string
  sessionHref: string
  record: { collection: string; recordId: string } | null
}

export function noticeIdOf(row: { id?: string; path?: string }) {
  const id = String(row.id ?? '').trim()
  if (id) return id
  const path = String(row.path ?? '').trim()
  return path.split('/').filter(Boolean).pop() || ''
}

export function noticeClickPlan(row: NoticeClickRow): NoticeClickPlan {
  const href = String(row.href ?? '').trim()
  const sessionHref = href.startsWith('/agents/') || href.startsWith('/channels/') ? href : ''
  const dbRecord = href.match(/^\/database(\/[^/]+)\/record\/([^/?#]+)/)
  const shortRecord = !sessionHref && !dbRecord ? href.match(/^(\/[^/]+)\/([^/?#]+)$/) : null
  const record =
    dbRecord ?? (shortRecord && !NON_COLLECTION_SHORT_PREFIXES.has(shortRecord[1]!) ? shortRecord : null)
  return {
    noticeId: noticeIdOf(row),
    sessionHref,
    record: record
      ? { collection: record[1]!, recordId: decodeURIComponent(record[2]!) }
      : null,
  }
}

export function noticeOpenHref(row: NoticeClickRow) {
  const plan = noticeClickPlan(row)
  if (plan.sessionHref) return plan.sessionHref
  if (plan.record) {
    return `/database${plan.record.collection}/record/${encodeURIComponent(plan.record.recordId)}`
  }
  if (plan.noticeId) return `/database/notices/record/${encodeURIComponent(plan.noticeId)}`
  return ''
}

export function revealInspectorRecord(collection: string, recordId: string) {
  emitAppEvent('biu:inspector-reveal', { collection, recordId, unique: true })
}

/** 会话/频道通知跳转到主区；记录与通知详情统一在右侧检查器打开（独立数据页已下线）。 */
export function applyNoticeClick(row: NoticeClickRow) {
  const plan = noticeClickPlan(row)
  if (plan.sessionHref) return plan.sessionHref
  if (plan.record) {
    revealInspectorRecord(plan.record.collection, plan.record.recordId)
    return ''
  }
  if (plan.noticeId) {
    revealInspectorRecord('/notices', plan.noticeId)
    return ''
  }
  return ''
}

/** 全部标为已读：优先调用批量端点，若旧版后端尚未提供该路由（如 404），自动降级逐条 `/api/db/update`。 */
export async function markAllNoticesRead(
  unreadIds: string[],
  fetcher: (input: string, init?: RequestInit) => Promise<{ ok: boolean; status?: number }>,
): Promise<boolean> {
  try {
    const res = await fetcher('/api/db/notices/read-all', { method: 'POST' })
    if (res.ok) return true
  } catch {
    /* 降级到逐条更新 */
  }
  const ids = [...new Set(unreadIds.map((id) => id.trim()).filter(Boolean))]
  if (!ids.length) return false
  const results = await Promise.allSettled(
    ids.map((id) =>
      fetcher('/api/db/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: `/notices/${id}`, content: { read: true } }),
      }),
    ),
  )
  return results.some((item) => item.status === 'fulfilled' && item.value.ok)
}

let currentNoticesUnreadCount: number | null = null
const unreadCountListeners = new Set<(count: number | null) => void>()

export function formatUnreadNoticeBadge(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return ''
  return count > 99 ? '99+' : String(Math.floor(count))
}

export function getNoticesUnreadCount(): number | null {
  return currentNoticesUnreadCount
}

export function setNoticesUnreadCount(count: number | null): void {
  const normalized =
    typeof count === 'number' && Number.isFinite(count) && count >= 0 ? Math.floor(count) : null
  if (normalized === currentNoticesUnreadCount) return
  currentNoticesUnreadCount = normalized
  for (const listener of unreadCountListeners) listener(normalized)
}

export function subscribeNoticesUnreadCount(listener: (count: number | null) => void): () => void {
  unreadCountListeners.add(listener)
  return () => {
    unreadCountListeners.delete(listener)
  }
}
