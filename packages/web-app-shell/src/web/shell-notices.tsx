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
import { BellIcon, CheckIcon, Cog6ToothIcon, HomeIcon, MagnifyingGlassIcon, XMarkIcon } from '@heroicons/react/16/solid'
import { AnchorMenu } from '@biu/biu-ui/anchor-menu'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { hydrateWorkspaceProfile, resetWorkspaceProfileHydrate } from '@biu/web-client/workspace-profile'
import { useWorkspaceProfile } from '@biu/biu-ui/use-workspace-profile'
import { formatRelativeTime as formatNoticeTime } from '@biu/biu-ui/time-format'
import { chromeIcon } from './chrome-icon.ts'
import { applyNoticeClick, isActionableApprovalNotice, markAllNoticesRead, noticeIdOf } from './notice-open.ts'
import { NoticeApprovalModal } from './notice-approval-modal.tsx'
import { getAccountMe, isLandingPreview, readAccountToken } from './shell-account-api.ts'
import { openDefaultWorkbench, useWorkbenchState } from './workbench-store.ts'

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

type NoticeRow = {
  id: string
  title?: string
  body?: string
  kind?: string
  read?: boolean
  href?: string
  sourceKey?: string
  createdAt?: number
  updatedAt?: number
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

export function formatNoticePreviewText(text: string): string {
  if (!text) return ''
  return text
    .replace(INLINE_MARKDOWN_LINK_RE, '$1')
    .replace(RAW_URL_RE, (match) => compactUrlForPreview(match))
    .replace(/\s+/g, ' ')
    .trim()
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

function noticeKindLabel(kind: string | undefined, t: (key: string) => string) {
  if (kind === 'channel') return t('notices.kind.channel')
  if (kind === 'system') return t('notices.kind.system')
  if (kind === 'approval') return t('notices.kind.approval')
  if (kind === 'task') return t('notices.kind.task')
  if (kind === 'session') return t('notices.kind.session')
  return ''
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

  const load = useCallback(() => {
    void callApi(FSDB_CONTRACTS.list, {
      query: {
        path: '/notices',
        sort: 'updatedAt',
        dir: 'desc',
        limit: 40,
        columns: 'id,title,body,kind,read,href,sourceKey,createdAt,updatedAt',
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
            return [{
              id,
              title: String(item.title ?? ''),
              body: String(item.body ?? ''),
              kind: String(item.kind ?? ''),
              read: item.read === true,
              href: String(item.href ?? ''),
              sourceKey: String(item.sourceKey ?? ''),
              ...(createdAt > 0 ? { createdAt } : {}),
              ...(updatedAt > 0 ? { updatedAt } : {}),
            }]
          }),
        )
      })
      .catch(() => setRows([]))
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
  const badge = unread.length > 99 ? '99+' : unread.length ? String(unread.length) : ''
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
                const kind = noticeKindLabel(row.kind, t)
                const time = formatNoticeTime(row.updatedAt || row.createdAt)
                const parsed = parsedBodies.get(row.id) ?? null
                const expandable = Boolean(parsed && isNoticeBodyExpandable(parsed))
                const expanded = Boolean(expandedIds[row.id])
                const isUnread = row.read !== true
                return (
                  <li key={row.id} className="shell-notify-row">
                    <div
                      className={`shell-notify-card${isUnread ? ' is-unread' : ''}${expanded ? ' is-expanded' : ''}${expandable ? ' has-expand' : ''}`}
                    >
                      <button
                        type="button"
                        className={`shell-notify-item${isUnread ? ' is-unread' : ''}`}
                        data-testid="chrome-notify-item"
                        onClick={() => openRow(row)}
                      >
                        {isUnread || kind || time ? (
                          <span className="shell-notify-meta">
                            <span className="shell-notify-meta-left">
                              {isUnread ? <span className="shell-notify-dot" aria-hidden /> : null}
                              {kind ? (
                                <span className="shell-notify-kind" data-kind={row.kind || undefined}>
                                  {kind}
                                </span>
                              ) : null}
                            </span>
                            {time ? <span className="shell-notify-time">{time}</span> : null}
                          </span>
                        ) : null}
                        <span className="shell-notify-title">{row.title || t('notices.title')}</span>
                        {parsed ? <NoticeBody parsed={parsed} expanded={expanded} /> : null}
                      </button>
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
  const [notifyOpen, setNotifyOpen] = useState(false)
  const workbenchState = useWorkbenchState()
  const exploreActive = inspectorOpen && workbenchState.mode === 'independent'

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

