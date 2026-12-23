import './shell-notices.css'
import './locales/index.ts'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react'
import { createPortal } from 'react-dom'
import { useLocation, useNavigate } from 'react-router-dom'
import { useT } from '@biu/public-i18n/react'
import { emitAppEvent, onAppEvent, onAppEvents, type UiToastEventDetail } from '@biu/web-client/app-events'
import { apiFetch } from '@biu/web-client/api-client'
import { callApi, callApiResult } from '@biu/web-client/typed-api'
import { FSDB_CONTRACTS } from '@biu/types/api-contracts'
import {
  BellIcon,
  ChatBubbleLeftEllipsisIcon,
  CheckIcon,
  Cog6ToothIcon,
  HomeIcon,
  MagnifyingGlassIcon,
  MapPinIcon,
  ViewfinderCircleIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import { FSDB_CHANGE_EVENT, extractUiRoutePath } from '@biu/type-file-system'
import { AnchorMenu } from '@biu/biu-ui/anchor-menu'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { hydrateWorkspaceProfile, resetWorkspaceProfileHydrate } from '@biu/web-client/workspace-profile'
import { useWorkspaceProfile } from '@biu/biu-ui/use-workspace-profile'
import { formatDateTimeIntl, getLocale, type Locale } from '@biu/public-i18n'
import { chromeIcon } from './chrome-icon.ts'
import {
  applyNoticeClick,
  formatUnreadNoticeBadge,
  isActionableApprovalNotice,
  markAllNoticesRead,
  noticeIdOf,
  setNoticesUnreadCount,
} from './notice-open.ts'
import { NoticeApprovalModal } from './notice-approval-modal.tsx'
import { getAccountMe, isLandingPreview, readAccountToken } from './shell-account-api.ts'
import { openDefaultWorkbench, useWorkbenchState } from './workbench-store.ts'
import {
  groupUiCommentThreads,
  isUiCommentOnRoute,
  loadUiCommentsForRoute,
  toggleUiAnnotatorActive,
  toggleUiAnnotatorPinsVisible,
  useUiAnnotatorState,
} from './ui-annotator/store.ts'
import { openAllCommentsWorkbench } from './ui-annotator/ui-annotator-overlay.tsx'
import { ANNOTATOR_IGNORE_ATTR, isPersistentShellElement, locateUiAnchorElement } from './ui-annotator/dom-sampler.ts'

function SideAction({
  title,
  active,
  testId,
  onClick,
  icon,
  children,
  buttonRef,
}: {
  title: string
  active?: boolean
  testId: string
  onClick: () => void
  icon: ReactNode
  children?: ReactNode
  buttonRef?: Ref<HTMLButtonElement>
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      className={`app-side-actions-item${active ? ' is-active' : ''}`}
      title={title}
      aria-label={title}
      aria-pressed={active}
      data-dock-tip={title}
      data-dock-tip-at="e"
      data-testid={testId}
      onClick={onClick}
    >
      <span className="app-side-actions-icon" aria-hidden>
        {icon}
      </span>
      <span className="app-side-actions-label">{title}</span>
      {children}
    </button>
  )
}

export type NoticeTone = 'ok' | 'danger' | 'warn' | 'info'

type NoticeRow = {
  id: string
  title?: string
  body?: string
  kind?: string
  level?: string
  read?: boolean
  href?: string
  sourceKey?: string
  createdAt?: number
  updatedAt?: number
}

export function resolveNoticeTone(
  row: Pick<NoticeRow, 'level' | 'kind' | 'sourceKey' | 'title'>,
): NoticeTone {
  if (row.level === 'success') return 'ok'
  if (row.level === 'error') return 'danger'
  if (row.level === 'warning') return 'warn'
  if (row.level === 'info') return 'info'
  const src = String(row.sourceKey ?? '').trim()
  if (src) {
    if (/:idle$|:done$/i.test(src)) return 'ok'
    if (/:error$/i.test(src)) return 'danger'
    if (/:waiting:/i.test(src) || /^approval:/i.test(src)) return 'warn'
  }
  if (row.kind === 'approval') return 'warn'
  const title = String(row.title ?? '')
  if (/执行出错|失败|\berror\b|\bfailed\b/i.test(title)) return 'danger'
  if (/需要审批|等待审批|等待输入/i.test(title)) return 'warn'
  if (/已完成|已合并/i.test(title)) return 'ok'
  return 'info'
}

export function formatNoticeRelativeTime(
  ts?: number,
  now = Date.now(),
  locale: Locale = getLocale(),
): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return ''
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return ''
  const diffSec = Math.max(0, Math.round((now - date.getTime()) / 1000))
  const isZh = locale.toLowerCase().startsWith('zh')
  if (diffSec < 45) return isZh ? '刚刚' : 'Just now'
  const diffMin = Math.round(diffSec / 60)
  if (diffMin < 60) return isZh ? `${diffMin}分钟前` : `${diffMin}m ago`
  const diffHour = Math.round(diffMin / 60)
  if (diffHour < 24) return isZh ? `${diffHour}小时前` : `${diffHour}h ago`
  const diffDay = Math.round(diffHour / 24)
  if (diffDay < 30) return isZh ? `${diffDay}天前` : `${diffDay}d ago`
  return formatDateTimeIntl(date, { year: 'numeric', month: '2-digit', day: '2-digit' }, locale)
}

export function formatNoticeFullTime(ts?: number, locale: Locale = getLocale()): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return ''
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return ''
  return formatDateTimeIntl(
    date,
    {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    },
    locale,
  )
}

function agentIdFromPath(path: string) {
  const match = path.match(/^\/agents\/([^/?#]+)/)
  return match ? decodeURIComponent(match[1]!) : ''
}

function channelIdFromPath(path: string) {
  const match = path.match(/^\/channels\/([^/?#]+)/)
  return match ? decodeURIComponent(match[1]!) : ''
}

function noticeHref(row: NoticeRow) {
  return String(row.href ?? '').trim()
}

function noticePathname(row: NoticeRow) {
  const href = noticeHref(row)
  if (!href) return ''
  return href.split(/[?#]/, 1)[0] ?? ''
}

function noticeIsForActiveRoute(row: NoticeRow, pathname: string) {
  const targetPath = noticePathname(row)
  if (!targetPath) return false
  const agentId = agentIdFromPath(pathname)
  if (agentId && (targetPath === `/agents/${agentId}` || targetPath === `/agents/${encodeURIComponent(agentId)}`)) {
    return true
  }
  const channelId = channelIdFromPath(pathname)
  if (channelId && (targetPath === `/channels/${channelId}` || targetPath === `/channels/${encodeURIComponent(channelId)}`)) {
    return true
  }
  return false
}

const TRAILING_URL_PUNCTUATION_RE = /[),.;:!?\]}>，。；：！？）】》]+$/
const RAW_URL_RE = /https?:\/\/[^\s<>()"'「」『』【】（）]+/g
const INLINE_MARKDOWN_LINK_RE = /\[([^\]\n]+)\]\(([^)\s]+)\)/g

function compactUrlForPreview(rawUrl: string): string {
  const trailingMatch = rawUrl.match(TRAILING_URL_PUNCTUATION_RE)
  const trailing = trailingMatch ? trailingMatch[0] : ''
  const cleanUrl = trailing ? rawUrl.slice(0, -trailing.length) : rawUrl
  try {
    const parsed = new URL(cleanUrl)
    const host = parsed.hostname.replace(/^www\./i, '')
    const path = parsed.pathname.replace(/\/+$/, '')
    const hasQueryOrHash = Boolean(parsed.search || parsed.hash)
    if (!hasQueryOrHash && host.length + path.length <= 30) {
      return `${host}${path}${trailing}`
    }
    const segments = path.split('/').filter(Boolean)
    if (segments.length >= 2) {
      const tail2 = segments.slice(-2).join('/')
      if (host.length + tail2.length + 3 <= 38) {
        return `${host}/…/${tail2}${trailing}`
      }
    }
    if (segments.length >= 1) {
      const last = segments[segments.length - 1]!
      const shortLast = last.length > 18 ? `${last.slice(0, 16)}…` : last
      return `${host}/…/${shortLast}${trailing}`
    }
    return `${host}/…${trailing}`
  } catch {
    return rawUrl
  }
}

const LEGACY_ELAPSED_RE = /^本轮耗时\s*(\d+)\s*秒[，,]\s*可前往查看结果。?$/

export function formatNoticePreviewText(text: string): string {
  if (!text) return ''
  const normalized = text
    .replace(INLINE_MARKDOWN_LINK_RE, '$1')
    .replace(RAW_URL_RE, (match) => compactUrlForPreview(match))
    .replace(/\s+/g, ' ')
    .trim()
  return normalized.replace(LEGACY_ELAPSED_RE, '耗时 $1s')
}

export type ParsedNoticeBody = {
  previewText: string
  fullText: string
  lineCount: number
  images: Array<{ src: string; alt: string }>
  files: Array<{ name: string; href: string }>
}

export function parseNoticeBody(body: string): ParsedNoticeBody {
  const lines = body
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const textLines: string[] = []
  const images: Array<{ src: string; alt: string }> = []
  const files: Array<{ name: string; href: string }> = []

  for (const line of lines) {
    const image = line.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/)
    if (image) {
      images.push({ alt: image[1] ?? '', src: image[2]! })
      continue
    }
    const link = line.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/)
    if (link) {
      files.push({ name: link[1]!, href: link[2]! })
      continue
    }
    textLines.push(line)
  }

  const rawJoined = textLines.join('\n')
  const fullText = rawJoined.replace(INLINE_MARKDOWN_LINK_RE, '$1').trim()
  const previewText = formatNoticePreviewText(rawJoined)

  return {
    previewText,
    fullText,
    lineCount: textLines.length,
    images,
    files,
  }
}

export function isNoticeBodyExpandable(parsed: ParsedNoticeBody): boolean {
  if (!parsed.previewText) return false
  return parsed.previewText.length > 88 || parsed.lineCount > 2 || parsed.fullText.length > 110
}

function NoticeBody({ parsed, expanded }: { parsed: ParsedNoticeBody; expanded: boolean }) {
  const t = useT('shell')
  const displayText = expanded ? parsed.fullText : parsed.previewText
  if (!displayText && !parsed.images.length && !parsed.files.length) return null
  return (
    <span className="shell-notify-body">
      {displayText ? (
        <span className={`shell-notify-body-text${expanded ? ' is-expanded' : ''}`}>
          {displayText}
        </span>
      ) : null}
      {parsed.images.length ? (
        <span className="shell-notify-assets">
          {parsed.images.map((image, index) => (
            <img
              key={index}
              className="shell-notify-asset"
              src={image.src}
              alt={image.alt || t('notices.attachment')}
            />
          ))}
        </span>
      ) : null}
      {parsed.files.length ? (
        <span className="shell-notify-files">
          {parsed.files.map((file, index) => (
            <span key={index} className="shell-notify-file" title={file.name}>
              {file.name}
            </span>
          ))}
        </span>
      ) : null}
    </span>
  )
}

function NoticeBell({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const t = useT('shell')
  const navigate = useNavigate()
  const location = useLocation()
  const [rows, setRows] = useState<NoticeRow[]>([])
  const [loaded, setLoaded] = useState(false)

  const load = useCallback(() => {
    void callApi(FSDB_CONTRACTS.list, {
      query: {
        path: '/notices',
        sort: 'updatedAt',
        dir: 'desc',
        limit: 80,
        columns: 'id,title,body,kind,level,read,href,sourceKey,createdAt,updatedAt',
      },
    })
      .then((data) => {
        const items = Array.isArray(data.items) ? (data.items as Array<Record<string, unknown>>) : []
        setRows(
          items.flatMap((item) => {
            const id = noticeIdOf(item)
            if (!id) return []
            const createdAt = Number(item.createdAt) || 0
            const updatedAt = Number(item.updatedAt) || createdAt
            const level = typeof item.level === 'string' && item.level.trim() ? item.level.trim() : undefined
            return [{
              id,
              title: String(item.title ?? ''),
              body: String(item.body ?? ''),
              kind: String(item.kind ?? ''),
              ...(level ? { level } : {}),
              read: item.read === true,
              href: String(item.href ?? ''),
              sourceKey: String(item.sourceKey ?? ''),
              ...(createdAt > 0 ? { createdAt } : {}),
              ...(updatedAt > 0 ? { updatedAt } : {}),
            }]
          }),
        )
        setLoaded(true)
      })
      .catch(() => {
        setRows([])
        setLoaded(true)
      })
  }, [])

  // 首屏即拉取未读通知，切回或打开弹窗时同步刷新
  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    if (!open) return
    load()
  }, [load, open])

  // 实时通知推送（biu:notices-change）与账号/空间切换立即刷新
  useEffect(() => {
    let timer = 0
    const scheduleLoad = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(load, 200)
    }
    const onTenantChange = () => {
      setLoaded(false)
      setNoticesUnreadCount(null)
      setRows([])
      load()
    }
    const offNotices = onAppEvent('biu:notices-change', scheduleLoad)
    const offApp = onAppEvents(['biu:account-token', 'biu:workspace-profile'], onTenantChange)
    return () => {
      window.clearTimeout(timer)
      offNotices()
      offApp()
    }
  }, [load])

  const unread = rows.filter((row) => row.read !== true && !noticeIsForActiveRoute(row, location.pathname))
  const inbox = rows.filter((row) => row.read !== true)
  const badge = formatUnreadNoticeBadge(unread.length)

  useEffect(() => {
    if (!loaded) return
    setNoticesUnreadCount(unread.length)
  }, [loaded, unread.length])

  useEffect(() => {
    return () => {
      setNoticesUnreadCount(null)
    }
  }, [])
  const [triggerEl, setTriggerEl] = useState<HTMLButtonElement | null>(null)
  const [approvalNotice, setApprovalNotice] = useState<NoticeRow | null>(null)
  const [expandedIds, setExpandedIds] = useState<Record<string, true>>({})

  useEffect(() => {
    if (!open) setExpandedIds({})
  }, [open])

  const toggleExpanded = useCallback((id: string) => {
    setExpandedIds((prev) => {
      if (prev[id]) {
        const next = { ...prev }
        delete next[id]
        return next
      }
      return { ...prev, [id]: true }
    })
  }, [])

  const markOneRead = useCallback(
    (id: string) => {
      if (!id) return
      setRows((prev) => prev.map((item) => (item.id === id ? { ...item, read: true } : item)))
      void callApiResult(FSDB_CONTRACTS.update, {
        body: { path: `/notices/${id}`, content: { read: true } },
        allowEmptyResponse: true,
      })
        .then(() => load())
        .catch(() => load())
    },
    [load],
  )

  const markAllRead = () => {
    const targets = inbox.map((item) => item.id).filter(Boolean)
    setRows((prev) => prev.map((item) => ({ ...item, read: true })))
    void markAllNoticesRead(targets, apiFetch)
      .then(() => load())
      .catch(() => load())
  }

  const openRow = (row: NoticeRow) => {
    if (!row.id) return
    if (isActionableApprovalNotice(row)) {
      onOpenChange(false)
      setApprovalNotice(row)
      return
    }
    setRows((prev) => prev.map((item) => (item.id === row.id ? { ...item, read: true } : item)))
    const href = applyNoticeClick(row)
    void callApiResult(FSDB_CONTRACTS.update, {
      body: { path: `/notices/${row.id}`, content: { read: true } },
      allowEmptyResponse: true,
    })
      .then(() => load())
      .catch(() => load())
    onOpenChange(false)
    if (!href) return
    navigate(href)
  }

  const parsedBodies = useMemo(
    () => new Map(inbox.map((row) => [row.id, row.body ? parseNoticeBody(row.body) : null])),
    [inbox],
  )

  return (
    <div className="shell-side-pop-wrap">
      <SideAction
        title={t('notices.title')}
        active={open}
        testId="chrome-notify"
        icon={<BellIcon {...chromeIcon} />}
        buttonRef={setTriggerEl}
        onClick={() => onOpenChange(!open)}
      >
        {badge ? (
          <span className="shell-notify-badge" data-testid="chrome-notify-badge">
            {badge}
          </span>
        ) : null}
      </SideAction>
      {open ? (
        <AnchorMenu
          anchor={triggerEl}
          onClose={() => onOpenChange(false)}
          placement="right"
          minWidth={360}
          zIndex={80}
          style={{ overflow: 'hidden' }}
          className="shell-side-pop shell-notify-pop"
          role="dialog"
          aria-label={t('notices.title')}
          data-sidebar-flyout-keep=""
          data-testid="chrome-notify-pop"
        >
          <div className="shell-notify-head">
            <div className="shell-notify-head-left">
              <span className="shell-notify-head-title">{t('notices.title')}</span>
              {inbox.length ? (
                <span className="shell-notify-head-count" data-testid="chrome-notify-count">
                  {inbox.length > 99 ? '99+' : inbox.length}
                </span>
              ) : null}
            </div>
            <div className="shell-notify-head-actions">
              {inbox.length ? (
                <button
                  type="button"
                  className="shell-notify-clear"
                  data-testid="chrome-notify-clear"
                  title={t('notices.markAllRead')}
                  aria-label={t('notices.markAllRead')}
                  onClick={() => markAllRead()}
                >
                  <CheckIcon className="size-3.5" aria-hidden />
                </button>
              ) : null}
              <button
                type="button"
                className="shell-notify-all"
                data-testid="chrome-notify-all"
                title={t('notices.viewAll')}
                aria-label={t('notices.viewAll')}
                onClick={() => {
                  onOpenChange(false)
                  emitAppEvent('biu:inspector-reveal', { collection: '/notices', unique: true })
                }}
              >
                {t('notices.viewAll')}
              </button>
            </div>
          </div>
          {inbox.length ? (
            <ul className="shell-notify-list">
              {inbox.map((row) => {
                const ts = row.updatedAt || row.createdAt
                const time = formatNoticeRelativeTime(ts)
                const fullTime = formatNoticeFullTime(ts)
                const parsed = parsedBodies.get(row.id) ?? null
                const hasBody = Boolean(parsed && (parsed.previewText || parsed.images.length || parsed.files.length))
                const expandable = Boolean(parsed && isNoticeBodyExpandable(parsed))
                const expanded = Boolean(expandedIds[row.id])
                const isUnread = row.read !== true
                const tone = resolveNoticeTone(row)
                return (
                  <li key={row.id} className="shell-notify-row">
                    <div
                      className={`shell-notify-card${isUnread ? ' is-unread' : ' is-read'}${expanded ? ' is-expanded' : ''}${expandable ? ' has-expand' : ''}`}
                      data-tone={tone}
                    >
                      <button
                        type="button"
                        className={`shell-notify-item${isUnread ? ' is-unread' : ' is-read'}`}
                        data-testid="chrome-notify-item"
                        onClick={() => openRow(row)}
                      >
                        <span className="shell-notify-line1">
                          <span className="shell-notify-dot-slot" aria-hidden>
                            {isUnread ? (
                              <span
                                className="shell-notify-dot"
                                data-tone={tone}
                                data-testid="chrome-notify-dot"
                              />
                            ) : null}
                          </span>
                          <span className="shell-notify-title">{row.title || t('notices.title')}</span>
                        </span>
                        {hasBody && parsed ? <NoticeBody parsed={parsed} expanded={expanded} /> : null}
                      </button>
                      <div className="shell-notify-aside">
                        {time ? (
                          <span
                            className="shell-notify-time"
                            data-testid="chrome-notify-time"
                            title={fullTime || undefined}
                          >
                            {time}
                          </span>
                        ) : null}
                        {isUnread ? (
                          <button
                            type="button"
                            className="shell-notify-item-read"
                            data-testid="chrome-notify-item-read"
                            title={t('notices.markRead')}
                            aria-label={t('notices.markRead')}
                            onClick={() => markOneRead(row.id)}
                          >
                            <CheckIcon className="size-3.5" aria-hidden />
                          </button>
                        ) : null}
                      </div>
                      {expandable ? (
                        <div className="shell-notify-card-foot">
                          <button
                            type="button"
                            className="shell-notify-expand"
                            data-testid="chrome-notify-expand"
                            aria-expanded={expanded}
                            onClick={() => toggleExpanded(row.id)}
                          >
                            {expanded ? t('notices.collapse') : t('notices.expand')}
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </li>
                )
              })}
            </ul>
          ) : (
            <div className="shell-notify-empty">
              <BellIcon className="shell-notify-empty-icon size-5" aria-hidden />
              <p className="shell-chrome-pop-empty">{t('notices.empty')}</p>
            </div>
          )}
        </AnchorMenu>
      ) : null}
      {approvalNotice ? (
        <NoticeApprovalModal
          noticeId={approvalNotice.id}
          noticeTitle={approvalNotice.title}
          noticeBody={approvalNotice.body}
          onClose={() => setApprovalNotice(null)}
          onResolved={() => {
            setRows((prev) =>
              prev.map((item) => (item.id === approvalNotice.id ? { ...item, read: true } : item)),
            )
            load()
          }}
        />
      ) : null}
      <ShellToastViewport />
    </div>
  )
}

type ActiveToast = UiToastEventDetail & {
  level: 'info' | 'success' | 'warning' | 'error'
  durationMs: number
}

const MAX_ACTIVE_TOASTS = 4
const DEFAULT_TOAST_DURATION_MS = 4500

export function shouldSilenceToast(
  detail: Pick<UiToastEventDetail, 'agentId' | 'href' | 'silentIfFocused'>,
  pathname: string,
  visibilityState: string = typeof document !== 'undefined' ? document.visibilityState : 'hidden',
): boolean {
  if (!detail.silentIfFocused) return false
  if (visibilityState !== 'visible') return false
  const activeAgentId = agentIdFromPath(pathname)
  if (!activeAgentId) return false
  const targetAgentId = detail.agentId?.trim() || agentIdFromPath(detail.href?.trim() ?? '')
  return Boolean(targetAgentId && targetAgentId === activeAgentId)
}

function ShellToastViewport() {
  const t = useT('shell')
  const navigate = useNavigate()
  const location = useLocation()
  const pathnameRef = useRef(location.pathname)
  useEffect(() => {
    pathnameRef.current = location.pathname
  }, [location.pathname])
  const [toasts, setToasts] = useState<ActiveToast[]>([])
  const timersRef = useRef<Map<string, number>>(new Map())

  const dismiss = useCallback((id: string) => {
    const existing = timersRef.current.get(id)
    if (existing !== undefined) {
      window.clearTimeout(existing)
      timersRef.current.delete(id)
    }
    setToasts((prev) => prev.filter((item) => item.id !== id))
  }, [])

  const scheduleDismiss = useCallback(
    (id: string, durationMs: number) => {
      const existing = timersRef.current.get(id)
      if (existing !== undefined) window.clearTimeout(existing)
      const timer = window.setTimeout(() => {
        timersRef.current.delete(id)
        setToasts((prev) => prev.filter((item) => item.id !== id))
      }, durationMs)
      timersRef.current.set(id, timer)
    },
    [],
  )

  useEffect(() => {
    const off = onAppEvent('biu:toast', (detail) => {
      if (!detail?.title?.trim()) return
      if (shouldSilenceToast(detail, pathnameRef.current)) return
      const id = detail.id?.trim() || `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      const durationMs =
        typeof detail.durationMs === 'number' && Number.isFinite(detail.durationMs)
          ? Math.max(1500, Math.min(15000, Math.round(detail.durationMs)))
          : DEFAULT_TOAST_DURATION_MS
      const next: ActiveToast = {
        ...detail,
        id,
        title: detail.title.trim(),
        level:
          detail.level === 'success' || detail.level === 'warning' || detail.level === 'error'
            ? detail.level
            : 'info',
        durationMs,
      }
      setToasts((prev) => {
        const merged = [...prev.filter((item) => item.id !== id), next]
        if (merged.length > MAX_ACTIVE_TOASTS) {
          for (const dropped of merged.slice(0, merged.length - MAX_ACTIVE_TOASTS)) {
            const oldTimer = timersRef.current.get(dropped.id)
            if (oldTimer !== undefined) {
              window.clearTimeout(oldTimer)
              timersRef.current.delete(dropped.id)
            }
          }
          return merged.slice(-MAX_ACTIVE_TOASTS)
        }
        return merged
      })
      scheduleDismiss(id, durationMs)
    })
    return () => {
      off()
      for (const timer of timersRef.current.values()) window.clearTimeout(timer)
      timersRef.current.clear()
    }
  }, [scheduleDismiss])

  if (!toasts.length || typeof document === 'undefined') return null

  return createPortal(
    <div className="shell-toast-viewport" aria-live="polite" aria-atomic="false" data-testid="shell-toast-viewport">
      {toasts.map((item) => {
        const href = item.href?.trim()
        const clickable = Boolean(href && href.startsWith('/') && !href.startsWith('//'))
        const handleOpen = () => {
          if (!clickable || !href) return
          dismiss(item.id)
          navigate(href)
        }
        return (
          <div
            key={item.id}
            role={item.level === 'error' ? 'alert' : 'status'}
            className={`shell-toast is-${item.level}${clickable ? ' is-clickable' : ''}`}
            data-testid="shell-toast-item"
            data-toast-level={item.level}
            onMouseEnter={() => {
              const timer = timersRef.current.get(item.id)
              if (timer !== undefined) {
                window.clearTimeout(timer)
                timersRef.current.delete(item.id)
              }
            }}
            onMouseLeave={() => scheduleDismiss(item.id, Math.min(item.durationMs, 2500))}
            onClick={clickable ? handleOpen : undefined}
          >
            <span className="shell-toast-dot" aria-hidden />
            <div className="shell-toast-copy">
              <div className="shell-toast-title">{item.title}</div>
              {item.body ? (
                <div className="shell-toast-body">{formatNoticePreviewText(item.body)}</div>
              ) : null}
            </div>
            <button
              type="button"
              className="shell-toast-close"
              aria-label={t('settings.close')}
              onClick={(event) => {
                event.stopPropagation()
                dismiss(item.id)
              }}
            >
              <XMarkIcon className="size-3.5" aria-hidden />
            </button>
          </div>
        )
      })}
    </div>,
    document.body,
  )
}

/** 公共入口：聊天与数据侧栏共用。 */
export function ShellSidePlaces({
  onSettings,
  onSearch,
  searchOpen = false,
  inspectorOpen = true,
  onExplore,
}: {
  onSettings: () => void
  onSearch?: () => void
  searchOpen?: boolean
  inspectorOpen?: boolean
  onExplore?: () => void
}) {
  const t = useT('shell')
  const location = useLocation()
  const [notifyOpen, setNotifyOpen] = useState(false)
  const workbenchState = useWorkbenchState()
  const { active: annotating, pinsVisible, items: uiComments } = useUiAnnotatorState()
  const exploreActive = inspectorOpen && workbenchState.mode === 'independent'
  const currentRoutePath = extractUiRoutePath(location.pathname)

  useEffect(() => {
    if (isLandingPreview()) return
    const controller = new AbortController()
    void loadUiCommentsForRoute(currentRoutePath, { signal: controller.signal })
    return () => controller.abort()
  }, [currentRoutePath])

  useEffect(() => {
    if (isLandingPreview()) return
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<{ path?: string }>).detail
      const changed = String(detail?.path ?? '')
      if (!changed || changed === '/comments' || changed.startsWith('/comments/')) {
        void loadUiCommentsForRoute(currentRoutePath, { fresh: true })
      }
    }
    window.addEventListener(FSDB_CHANGE_EVENT, onChange)
    return () => window.removeEventListener(FSDB_CHANGE_EVENT, onChange)
  }, [currentRoutePath])

  const openUiCommentCount = useMemo(() => {
    let count = 0
    for (const thread of groupUiCommentThreads(uiComments)) {
      if (thread.root.status !== 'open' || thread.root.anchor.kind !== 'ui-element') continue
      if (isUiCommentOnRoute(thread.root, currentRoutePath)) {
        count += 1
        continue
      }
      const el = locateUiAnchorElement(thread.root.anchor)
      if (el && isPersistentShellElement(el)) count += 1
    }
    return count
  }, [currentRoutePath, uiComments])

  return (
    <div className="app-side-actions shell-side-places" role="navigation" aria-label={t('notices.sideNavAria')} data-testid="shell-side-places">
      <SideAction
        title={t('notices.search')}
        active={searchOpen}
        testId="chrome-search"
        icon={<MagnifyingGlassIcon {...chromeIcon} />}
        onClick={() => {
          setNotifyOpen(false)
          onSearch?.()
        }}
      />
      <NoticeBell
        open={notifyOpen}
        onOpenChange={setNotifyOpen}
      />
      <SideAction
        title={t('notices.home')}
        active={exploreActive}
        testId="chrome-explore"
        icon={<HomeIcon {...chromeIcon} />}
        onClick={() => {
          setNotifyOpen(false)
          openDefaultWorkbench()
          onExplore?.()
        }}
      />
      <div className="shell-side-action-row" data-testid="chrome-comments-row">
        <SideAction
          title={t('notices.comments')}
          testId="chrome-comments"
          icon={<ChatBubbleLeftEllipsisIcon {...chromeIcon} />}
          onClick={() => {
            setNotifyOpen(false)
            openAllCommentsWorkbench()
            onExplore?.()
          }}
        >
          {openUiCommentCount > 0 ? (
            <span
              className="shell-side-action-badge"
              data-testid="chrome-comments-open-badge"
              aria-label={t('notices.commentsOpenAria', { count: openUiCommentCount })}
            >
              {openUiCommentCount > 99 ? '99+' : openUiCommentCount}
            </span>
          ) : null}
        </SideAction>
        <div className="shell-side-action-tools" {...{ [ANNOTATOR_IGNORE_ATTR]: '1' }}>
          <button
            type="button"
            className={`shell-side-action-toggle${pinsVisible ? ' is-active' : ''}`}
            data-testid="chrome-annotator-pins-toggle"
            aria-pressed={pinsVisible}
            aria-label={pinsVisible ? t('notices.annotatorPinsHide') : t('notices.annotatorPinsShow')}
            title={pinsVisible ? t('notices.annotatorPinsHide') : t('notices.annotatorPinsShow')}
            onClick={(event) => {
              event.stopPropagation()
              setNotifyOpen(false)
              toggleUiAnnotatorPinsVisible()
            }}
          >
            <MapPinIcon {...chromeIcon} />
          </button>
          <button
            type="button"
            className={`shell-side-action-toggle${annotating ? ' is-active' : ''}`}
            data-testid="chrome-annotator-toggle"
            aria-pressed={annotating}
            aria-label={annotating ? t('notices.annotatorDisable') : t('notices.annotatorEnable')}
            title={annotating ? t('notices.annotatorDisable') : t('notices.annotatorEnable')}
            onClick={(event) => {
              event.stopPropagation()
              setNotifyOpen(false)
              toggleUiAnnotatorActive()
            }}
          >
            <ViewfinderCircleIcon {...chromeIcon} />
          </button>
        </div>
      </div>
      <SideAction
        title={t('notices.settings')}
        testId="chrome-settings"
        icon={<Cog6ToothIcon {...chromeIcon} />}
        onClick={onSettings}
      />
    </div>
  )
}

export function ShellSidebarAccount({
  narrow = false,
  onOpenAccount,
}: {
  narrow?: boolean
  onOpenAccount?: () => void
}) {
  const t = useT('shell')
  const workspaceProfile = useWorkspaceProfile()
  const [account, setAccount] = useState<{ id: string; name: string; email: string; avatar: string } | null>(null)

  useEffect(() => {
    if (isLandingPreview()) return
    let cancelled = false
    const load = () => {
      const token = readAccountToken()
      if (!token) {
        if (!cancelled) setAccount(null)
        return
      }
      resetWorkspaceProfileHydrate()
      void hydrateWorkspaceProfile()
      void getAccountMe(token)
        .then((body) => {
          if (cancelled) return
          const id = String(body.id ?? '')
          const name = String(body.name ?? body.email ?? '')
          const email = String(body.email ?? '')
          const avatar = String(body.avatar ?? '')
          if (!id && !name && !email) {
            setAccount(null)
            return
          }
          setAccount({ id, name, email, avatar })
        })
        .catch(() => undefined)
    }
    load()
    const off = onAppEvent('biu:account-token', load)
    return () => {
      cancelled = true
      off()
    }
  }, [])

  if (!account) return null
  const displayName = workspaceProfile.name || workspaceProfile.fallbackName || account.name || account.email || t('notices.accountFallback')
  const displayAvatar = workspaceProfile.hydrated ? workspaceProfile.avatar : (workspaceProfile.avatar || account.avatar)
  const displayEmail = workspaceProfile.email || account.email
  const displaySeed = workspaceProfile.accountId || account.id || displayName || 'biu-ai'
  const showEmail = Boolean(displayEmail && displayEmail !== displayName)

  return (
    <div className="shell-sidebar-account-wrap" data-biu-ignore>
      <button
        type="button"
        className="shell-sidebar-account"
        data-testid="shell-sidebar-account"
        data-dock-tip={narrow ? displayName : undefined}
        title={narrow ? undefined : (showEmail ? `${displayName} (${displayEmail})` : displayName)}
        aria-label={t('notices.personalAccountAria', { name: displayName })}
        onClick={onOpenAccount}
      >
        <span className="shell-sidebar-account-avatar" aria-hidden>
          {displayAvatar ? (
            <img src={displayAvatar} alt="" />
          ) : (
            <AiAvatar
              seed={displaySeed}
              className="shell-sidebar-account-ai-avatar"
            />
          )}
        </span>
        <span className="shell-sidebar-account-meta">
          <strong className="shell-sidebar-account-name">{displayName}</strong>
          {showEmail ? <small className="shell-sidebar-account-email">{displayEmail}</small> : null}
        </span>
      </button>
    </div>
  )
}

