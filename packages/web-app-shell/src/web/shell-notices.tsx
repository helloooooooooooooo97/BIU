import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from 'react'
import { createPortal } from 'react-dom'
import { useLocation, useNavigate } from 'react-router-dom'
import { emitAppEvent, onAppEvent, onAppEvents } from '@biu/biu-ui/app-events'
import { apiFetch } from '@biu/biu-ui/api-client'
import { BellIcon, CheckIcon, Cog6ToothIcon, MagnifyingGlassIcon } from '@heroicons/react/16/solid'
import { AnchorMenu } from '@biu/biu-ui/anchor-menu'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { hydrateWorkspaceProfile, resetWorkspaceProfileHydrate } from '@biu/biu-ui/workspace-profile'
import { useWorkspaceProfile } from '@biu/biu-ui/use-workspace-profile'
import { chromeIcon } from './chrome-icon.ts'
import { applyNoticeClick, isActionableApprovalNotice, markAllNoticesRead, noticeIdOf } from './notice-open.ts'
import { NoticeApprovalModal } from './notice-approval-modal.tsx'
import { getAccountMe, isLandingPreview, readAccountToken } from './shell-account-api.ts'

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

function sessionIdFromPath(path: string) {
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
  const sessionId = sessionIdFromPath(pathname)
  if (sessionId && (targetPath === `/agents/${sessionId}` || targetPath === `/agents/${encodeURIComponent(sessionId)}`)) {
    return true
  }
  const channelId = channelIdFromPath(pathname)
  if (channelId && (targetPath === `/channels/${channelId}` || targetPath === `/channels/${encodeURIComponent(channelId)}`)) {
    return true
  }
  return false
}

function formatNoticeTime(ts?: number, now = Date.now()) {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return ''
  const d = new Date(ts)
  const cur = new Date(now)
  const pad = (n: number) => String(n).padStart(2, '0')
  if (
    d.getFullYear() === cur.getFullYear() &&
    d.getMonth() === cur.getMonth() &&
    d.getDate() === cur.getDate()
  ) {
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
  const yest = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() - 1)
  if (
    d.getFullYear() === yest.getFullYear() &&
    d.getMonth() === yest.getMonth() &&
    d.getDate() === yest.getDate()
  ) {
    return '昨天'
  }
  if (d.getFullYear() === cur.getFullYear()) return `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`
}

function NoticeBody({ body }: { body: string }) {
  const lines = body.split('\n').map((line) => line.trim()).filter(Boolean)
  return (
    <span className="shell-notify-body">
      {lines.map((line, index) => {
        const image = line.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/)
        if (image) {
          return <img key={index} className="shell-notify-asset" src={image[2]} alt={image[1] || '附件'} />
        }
        const link = line.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/)
        if (link) {
          return (
            <span key={index} className="shell-notify-file">
              {link[1]}
            </span>
          )
        }
        return <span key={index}>{line}</span>
      })}
    </span>
  )
}

function noticeKindLabel(kind?: string) {
  if (kind === 'channel') return '聊天'
  if (kind === 'system') return '系统'
  if (kind === 'approval') return '审批'
  if (kind === 'task') return '任务'
  if (kind === 'session') return '代理'
  return ''
}

function NoticeBell({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const navigate = useNavigate()
  const location = useLocation()
  const [rows, setRows] = useState<NoticeRow[]>([])

  const load = useCallback(() => {
    void apiFetch('/api/db/list?path=/notices&sort=updatedAt&dir=desc&limit=40&columns=id,title,body,kind,read,href,sourceKey,createdAt,updatedAt')
      .then((res) => res.json() as Promise<{ items?: Array<Record<string, unknown>> }>)
      .then((data) => {
        const items = Array.isArray(data.items) ? data.items : []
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
    void apiFetch('/api/db/update', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: `/notices/${row.id}`, content: { read: true } }),
    })
      .then(() => load())
      .catch(() => load())
    onOpenChange(false)
    if (!href) return
    navigate(href)
  }

  return (
    <div className="shell-side-pop-wrap">
      <SideAction
        title="通知"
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
          minWidth={320}
          zIndex={80}
          className="shell-side-pop shell-notify-pop"
          role="dialog"
          aria-label="通知"
          data-sidebar-flyout-keep=""
          data-testid="chrome-notify-pop"
        >
          <div className="shell-notify-head">
            <span className="shell-notify-head-title">通知</span>
            <div className="shell-notify-head-actions">
              {inbox.length ? (
                <button
                  type="button"
                  className="shell-notify-clear"
                  data-testid="chrome-notify-clear"
                  title="全部标为已读"
                  aria-label="全部标为已读"
                  onClick={() => markAllRead()}
                >
                  <CheckIcon className="size-3.5" aria-hidden />
                </button>
              ) : null}
              <button
                type="button"
                className="shell-notify-all"
                data-testid="chrome-notify-all"
                onClick={() => {
                  onOpenChange(false)
                  emitAppEvent('biu:inspector-reveal', { collection: '/notices', unique: true })
                }}
              >
                查看全部
              </button>
            </div>
          </div>
          {inbox.length ? (
            <ul className="shell-notify-list">
              {inbox.map((row) => {
                const kind = noticeKindLabel(row.kind)
                const time = formatNoticeTime(row.updatedAt || row.createdAt)
                return (
                  <li key={row.id}>
                    <button
                      type="button"
                      className={`shell-notify-item${row.read === true ? '' : ' is-unread'}`}
                      data-testid="chrome-notify-item"
                      onClick={() => openRow(row)}
                    >
                      {kind || time ? (
                        <span className="shell-notify-meta">
                          {kind ? <span className="shell-notify-kind">{kind}</span> : null}
                          {time ? <span className="shell-notify-time">{time}</span> : null}
                        </span>
                      ) : null}
                      <span className="shell-notify-title">{row.title || '通知'}</span>
                      {row.body ? <NoticeBody body={row.body} /> : null}
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : (
            <p className="shell-chrome-pop-empty">暂无通知</p>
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
    </div>
  )
}

/** 公共入口：聊天与数据侧栏共用。 */
export function ShellSidePlaces({
  onSettings,
  onSearch,
  searchOpen = false,
}: {
  onSettings: () => void
  onSearch?: () => void
  searchOpen?: boolean
}) {
  const [notifyOpen, setNotifyOpen] = useState(false)

  return (
    <div className="app-side-actions shell-side-places" role="navigation" aria-label="面板" data-testid="shell-side-places">
      <SideAction
        title="搜索"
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
        title="设置"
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
  const displayName = workspaceProfile.name || workspaceProfile.fallbackName || account.name || account.email || '账户'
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
        aria-label={`个人账户：${displayName}`}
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

