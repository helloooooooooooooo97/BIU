import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { EyeIcon } from '@heroicons/react/24/outline'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { apiFetch } from '@biu/web-client/api-client'
import { onAppEvents } from '@biu/web-client/app-events'
import { registerWorkspaceCache } from '@biu/web-client/cache'
import { readStorageString } from '@biu/web-client/client-storage'
import { useT } from '@biu/public-i18n/react'
import { useWorkspaceProfile } from '@biu/biu-ui/use-workspace-profile'
import { getWorkspaceEndpoint, resolveAssetUrl } from '@biu/web-client/workspace-transport'
import { normalizeCollectionPath } from '../paths.ts'
import {
  displayAccessLabel,
  normalizeAuthzRole,
  roleActionLabel,
  type AuthzRole,
} from '../shared/authz-labels.ts'
import { FS_NAMESPACE } from './locales/index.ts'

export type RecordViewer = {
  accountId: string
  name: string
  avatar?: string
  collection?: string
  recordId?: string
  role?: AuthzRole
  seenAt: number
}

function viewerRoleTone(role?: AuthzRole): 'owner' | 'manage' | 'edit' | 'comment' | 'read' | '' {
  if (role === 'owner') return 'owner'
  if (role === 'manager') return 'manage'
  if (role === 'editor') return 'edit'
  if (role === 'commenter') return 'comment'
  if (role === 'viewer') return 'read'
  return ''
}

function viewerRoleLabel(role?: AuthzRole): string {
  if (!role) return ''
  if (role === 'owner') return roleActionLabel('owner')
  return displayAccessLabel(role)
}

const ACCOUNT_TOKEN_KEY = 'biu.account.token'
const WORKSPACE_ID_KEY = 'biu.workspaceId'
const HEARTBEAT_MS = 12_000
const LEAVE_DEBOUNCE_MS = 350
const MAX_RAIL_VIEWERS = 6
const RAIL_SLOT_PX = 24
const RAIL_HUMAN_PX = RAIL_SLOT_PX

let activeRailCount = 0
let pendingLeaveTimer: number | null = null
let cachedActiveWorkspaceId = ''
let activeWorkspaceInflight: Promise<string> | null = null
const UNSUPPORTED_WORKSPACES_MAX = 128
const unsupportedPresenceWorkspaces = new Set<string>()

function presenceSupportKey(token: string, workspaceId: string): string {
  return `${token}\0${workspaceId || '__default__'}`
}

function isUnsupportedPresenceStatus(status: number): boolean {
  return status === 400 || status === 403 || status === 404
}

function rememberUnsupportedPresence(key: string): void {
  if (unsupportedPresenceWorkspaces.size >= UNSUPPORTED_WORKSPACES_MAX) {
    unsupportedPresenceWorkspaces.clear()
  }
  unsupportedPresenceWorkspaces.add(key)
}

registerWorkspaceCache('record-viewers-workspace-id', () => {
  cachedActiveWorkspaceId = ''
  activeWorkspaceInflight = null
  unsupportedPresenceWorkspaces.clear()
})

export function resetRecordViewersWorkspaceCache() {
  cachedActiveWorkspaceId = ''
  activeWorkspaceInflight = null
  unsupportedPresenceWorkspaces.clear()
  activeRailCount = 0
  if (pendingLeaveTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(pendingLeaveTimer)
    pendingLeaveTimer = null
  }
}

async function resolvePresenceWorkspaceId(token: string): Promise<string> {
  const fromEndpoint = getWorkspaceEndpoint().workspaceId?.trim() || ''
  if (fromEndpoint) return fromEndpoint
  const fromStorage =
    readStorageString(WORKSPACE_ID_KEY, 'session')?.trim() ||
    readStorageString(WORKSPACE_ID_KEY)?.trim() ||
    ''
  if (fromStorage) return fromStorage
  if (cachedActiveWorkspaceId) return cachedActiveWorkspaceId
  if (!activeWorkspaceInflight) {
    activeWorkspaceInflight = apiFetch('/api/account/active', {
      headers: { authorization: `Bearer ${token}` },
    })
      .then((res) => (res.ok ? (res.json().catch(() => null) as Promise<{ workspaceId?: string } | null>) : null))
      .then((data) => {
        const id = String(data?.workspaceId ?? '').trim()
        if (id) cachedActiveWorkspaceId = id
        return id
      })
      .catch(() => '')
      .finally(() => {
        activeWorkspaceInflight = null
      })
  }
  return activeWorkspaceInflight
}

function isElementInActivePane(el: HTMLElement | null): boolean {
  if (!el || !el.isConnected) return false
  if (el.closest('.inspector-stage-pane:not(.is-active), .app-stage-pane:not(.is-active)')) return false
  if (el.closest('[inert], [aria-hidden="true"]')) return false
  return true
}

function ViewerAvatar({ avatar, seed, size }: { avatar?: string; seed: string; size: number }) {
  const [imgFailed, setImgFailed] = useState(false)
  const resolved = avatar ? resolveAssetUrl(avatar) : ''
  useEffect(() => {
    setImgFailed(false)
  }, [resolved])
  if (resolved && !imgFailed) {
    return (
      <img
        src={resolved}
        alt=""
        width={size}
        height={size}
        style={{ display: 'block', width: size, height: size, borderRadius: '9999px', objectFit: 'cover', flexShrink: 0 }}
        onError={() => setImgFailed(true)}
      />
    )
  }
  return <AiAvatar seed={seed || 'biu-user'} size={size} className="block shrink-0 rounded-full" />
}

type PresenceFetchResult = {
  ok: boolean
  unsupported: boolean
  viewers: RecordViewer[] | null
}

async function fetchPresenceViewers(
  token: string,
  normalizedCollection: string,
  recordId: string,
  isCancelled: () => boolean,
): Promise<PresenceFetchResult> {
  const workspaceId = await resolvePresenceWorkspaceId(token)
  if (isCancelled()) return { ok: false, unsupported: false, viewers: null }
  const supportKey = presenceSupportKey(token, workspaceId)
  if (unsupportedPresenceWorkspaces.has(supportKey)) {
    return { ok: false, unsupported: true, viewers: [] }
  }
  const payload: Record<string, string> = {
    collection: normalizedCollection,
    recordId,
  }
  if (workspaceId) payload.workspaceId = workspaceId
  const res = await apiFetch('/api/account/presence', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  })
  const unsupportedStatus = isUnsupportedPresenceStatus(res.status)
  if (unsupportedStatus) rememberUnsupportedPresence(supportKey)
  if (isCancelled()) return { ok: false, unsupported: unsupportedStatus, viewers: null }
  if (!res.ok) return { ok: false, unsupported: unsupportedStatus, viewers: [] }
  const data = (await res.json().catch(() => null)) as { presence?: RecordViewer[]; local?: boolean } | null
  if (data?.local === true) {
    rememberUnsupportedPresence(supportKey)
    return { ok: false, unsupported: true, viewers: [] }
  }
  const rows = Array.isArray(data?.presence) ? data.presence : []
  const seen = new Set<string>()
  const matched: RecordViewer[] = []
  for (const row of rows) {
    const id = String(row?.accountId ?? '').trim()
    if (!id || seen.has(id)) continue
    const rowCol = row.collection ? normalizeCollectionPath(String(row.collection)) : ''
    if (rowCol !== normalizedCollection || String(row.recordId ?? '') !== recordId) continue
    const normalizedRole = normalizeAuthzRole((row as { role?: unknown }).role)
    seen.add(id)
    matched.push({
      accountId: id,
      name: String(row.name ?? '').trim(),
      avatar: typeof row.avatar === 'string' ? row.avatar.trim() : '',
      collection: rowCol,
      recordId: String(row.recordId ?? ''),
      ...(normalizedRole ? { role: normalizedRole } : {}),
      seenAt: Number(row.seenAt ?? 0),
    })
  }
  return { ok: true, unsupported: false, viewers: matched }
}

const HEADER_AVATAR_PX = 20

export const RecordViewersRail = memo(function RecordViewersRail({
  collectionPath,
  recordId,
  localOnly = false,
  viewMode = false,
}: {
  collectionPath?: string
  recordId: string
  localOnly?: boolean | null
  /** true 表示集合/视图页挂载：若嵌套在记录详情内部（如页内嵌表）则自动让位给外层详情页。 */
  viewMode?: boolean
}) {
  const t = useT(FS_NAMESPACE)
  const normalizedCollection = collectionPath ? normalizeCollectionPath(collectionPath) : ''
  const profile = useWorkspaceProfile()
  const mark = useRef<HTMLSpanElement>(null)
  const closeTimerRef = useRef<number | null>(null)
  const [host, setHost] = useState<HTMLElement | null>(null)
  const [inHeader, setInHeader] = useState(false)
  const [suppressed, setSuppressed] = useState(false)
  const [paneActive, setPaneActive] = useState(true)
  const [viewers, setViewers] = useState<RecordViewer[]>([])
  const [open, setOpen] = useState(false)

  // localOnly === null means workspace dataLocation is not hydrated yet (e.g. hard refresh);
  // wait until confirmed cloud (localOnly === false) before pulsing collaborative presence.
  const enabled = Boolean(localOnly === false && normalizedCollection && recordId && !suppressed)

  useLayoutEffect(() => {
    if (localOnly !== false || !normalizedCollection || !recordId) {
      setHost(null)
      setInHeader(false)
      setSuppressed(false)
      setPaneActive(false)
      return
    }
    const markEl = mark.current
    // 页内嵌套表格（处在某条记录详情的 .fsdb-detail-stage 内）不抢占外层记录的在线状态
    if (viewMode && markEl?.closest('.fsdb-detail-stage')) {
      setSuppressed(true)
      setHost(null)
      setInHeader(false)
      setPaneActive(false)
      return
    }
    setSuppressed(false)

    // 优先挂载到所在工作台分栏顶栏右上角（... 左侧），视图与详情共享同一位置且不遮挡正文
    const leafEl = markEl?.closest('.inspector-split-leaf')
    const headerSlot = leafEl?.querySelector('.inspector-pane-presence-slot')
    if (headerSlot instanceof HTMLElement) {
      setHost((prev) => (prev === headerSlot ? prev : headerSlot))
      setInHeader(true)
    } else {
      const stage = markEl?.closest('.fsdb-detail-stage')
      const main = stage?.querySelector('.fsdb-detail-main')
      const root =
        (main instanceof HTMLElement
          ? main.closest('.fsdb-right') ?? main.closest('.fsdb-right-body')
          : null) ??
        stage ??
        markEl?.closest('.fsdb-right')
      const nextHost = root instanceof HTMLElement ? root : null
      setHost((prev) => (prev === nextHost ? prev : nextHost))
      setInHeader(false)
    }

    const paneEl = markEl?.closest('.inspector-stage-pane, .app-stage-pane')
    const syncPane = () => {
      const target = (paneEl ?? markEl?.parentElement ?? null) as HTMLElement | null
      setPaneActive(isElementInActivePane(target))
    }
    syncPane()

    if (!paneEl || typeof MutationObserver === 'undefined') return
    const mo = new MutationObserver(syncPane)
    mo.observe(paneEl, { attributes: true, attributeFilter: ['class', 'aria-hidden', 'inert'] })
    return () => mo.disconnect()
  }, [localOnly, normalizedCollection, recordId, viewMode])

  useEffect(() => {
    if (!enabled || !paneActive) {
      if (!enabled) setViewers([])
      return
    }
    const token = readStorageString(ACCOUNT_TOKEN_KEY) ?? ''
    if (!token) {
      setViewers([])
      return
    }

    let cancelled = false
    let didPulseSuccess = false
    let presenceUnsupported = false
    if (pendingLeaveTimer !== null) {
      window.clearTimeout(pendingLeaveTimer)
      pendingLeaveTimer = null
    }
    activeRailCount += 1

    const pulse = async () => {
      if (cancelled || presenceUnsupported) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      const curToken = readStorageString(ACCOUNT_TOKEN_KEY) ?? ''
      if (!curToken) {
        if (!cancelled) setViewers([])
        return
      }
      await fetchPresenceViewers(curToken, normalizedCollection, recordId, () => cancelled)
        .then((result) => {
          if (result.unsupported) {
            presenceUnsupported = true
            window.clearInterval(timer)
          }
          if (result.ok) didPulseSuccess = true
          if (!cancelled && result.viewers !== null) setViewers(result.viewers)
        })
        .catch(() => {
          if (!cancelled) setViewers([])
        })
    }

    const timer = window.setInterval(() => {
      void pulse()
    }, HEARTBEAT_MS)
    void pulse()

    const onVisibility = () => {
      if (document.visibilityState === 'visible') void pulse()
    }
    document.addEventListener('visibilitychange', onVisibility)
    const offToken = onAppEvents(['biu:account-token'], () => {
      cachedActiveWorkspaceId = ''
      unsupportedPresenceWorkspaces.clear()
      presenceUnsupported = false
      void pulse()
    })
    const offProfile = onAppEvents(['biu:workspace-profile'], () => {
      cachedActiveWorkspaceId = ''
      void pulse()
    })

    return () => {
      cancelled = true
      activeRailCount = Math.max(0, activeRailCount - 1)
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
      offToken()
      offProfile()
      if (activeRailCount === 0 && didPulseSuccess && !presenceUnsupported) {
        if (pendingLeaveTimer !== null) window.clearTimeout(pendingLeaveTimer)
        pendingLeaveTimer = window.setTimeout(() => {
          pendingLeaveTimer = null
          if (activeRailCount > 0) return
          const curToken = readStorageString(ACCOUNT_TOKEN_KEY) ?? ''
          if (!curToken) return
          void resolvePresenceWorkspaceId(curToken).then((wsId) => {
            if (activeRailCount > 0) return
            return apiFetch('/api/account/presence', {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${curToken}`,
              },
              body: JSON.stringify({
                ...(wsId ? { workspaceId: wsId } : {}),
                collection: '',
                recordId: '',
              }),
            }).catch(() => undefined)
          })
        }, LEAVE_DEBOUNCE_MS)
      }
    }
  }, [enabled, paneActive, normalizedCollection, recordId])

  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current)
    },
    [],
  )

  const fallbackMemberName = t('viewers.fallbackMember')
  const resolvedViewers = useMemo(() => {
    const myId = profile.accountId?.trim() || ''
    return viewers
      .map((v) => {
        const isSelf = Boolean(myId && v.accountId === myId)
        const liveAvatar = isSelf && profile.hydrated ? profile.avatar?.trim() || '' : v.avatar || ''
        const liveName =
          isSelf && profile.hydrated && profile.name?.trim()
            ? profile.name.trim()
            : v.name || fallbackMemberName
        return { ...v, name: liveName, avatar: liveAvatar, isSelf }
      })
      .sort((a, b) => {
        if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1
        return b.seenAt - a.seenAt
      })
  }, [fallbackMemberName, profile.accountId, profile.avatar, profile.hydrated, profile.name, viewers])

  if (localOnly !== false || !normalizedCollection || !recordId || suppressed) return null

  const visible = resolvedViewers.slice(0, MAX_RAIL_VIEWERS)
  const overflow = Math.max(0, resolvedViewers.length - MAX_RAIL_VIEWERS)
  const avatarSlotPx = inHeader ? HEADER_AVATAR_PX : RAIL_SLOT_PX
  const avatarSizePx = inHeader ? HEADER_AVATAR_PX : RAIL_HUMAN_PX

  const handleMouseEnter = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
    setOpen(true)
  }

  const handleMouseLeave = () => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current)
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false)
      closeTimerRef.current = null
    }, 160)
  }

  const panelNode = (
    <div
      className={`fsdb-viewers-panel${inHeader ? ' is-header-pop' : ''}`}
      data-testid="record-viewers-panel"
    >
      <div className="fsdb-viewers-panel-head">
        <span className="fsdb-viewers-panel-title">
          <EyeIcon className="fsdb-viewers-panel-ico" aria-hidden />
          <span>{t('viewers.watching')}</span>
        </span>
        <span className="fsdb-viewers-panel-count">{t('viewers.count', { count: resolvedViewers.length })}</span>
      </div>
      <div className="fsdb-viewers-panel-list">
        {resolvedViewers.map((viewer) => {
          const roleTone = viewerRoleTone(viewer.role)
          const roleText = viewerRoleLabel(viewer.role)
          return (
            <div
              key={viewer.accountId}
              className="fsdb-viewers-panel-row"
              data-testid={`record-viewer-item-${viewer.accountId}`}
              data-role={roleTone || undefined}
            >
              <span
                className={`fsdb-viewers-avatar-slot${roleTone ? ` is-role-${roleTone}` : ''}`}
                style={{ width: RAIL_SLOT_PX, height: RAIL_SLOT_PX }}
              >
                <ViewerAvatar avatar={viewer.avatar} seed={viewer.accountId} size={RAIL_HUMAN_PX} />
              </span>
              <span className="fsdb-viewers-panel-identity">
                <span className="fsdb-viewers-panel-name">{viewer.name}</span>
                {viewer.isSelf ? <span className="fsdb-viewers-self-badge">{t('viewers.selfBadge')}</span> : null}
              </span>
              {roleText ? (
                <span
                  className={`fsdb-viewers-role-badge${roleTone ? ` is-role-${roleTone}` : ''}`}
                  data-testid={`record-viewer-role-${viewer.accountId}`}
                >
                  {roleText}
                </span>
              ) : null}
            </div>
          )
        })}
      </div>
    </div>
  )

  const capsuleLabel = t('viewers.capsuleLabel', { count: resolvedViewers.length })
  const capsuleNode = (
    <button
      type="button"
      data-testid="record-viewers-capsule"
      title={capsuleLabel}
      aria-label={capsuleLabel}
      onClick={() => setOpen((prev) => (inHeader ? !prev : true))}
      className={`fsdb-viewers-capsule${inHeader ? ' is-header-stack' : resolvedViewers.length === 1 ? ' is-single' : ''}`}
    >
      {visible.map((viewer) => {
        const roleTone = viewerRoleTone(viewer.role)
        const roleText = viewerRoleLabel(viewer.role)
        const baseTitle = t('viewers.memberWatching', { name: viewer.name })
        const fullTitle = roleText ? `${baseTitle} · ${roleText}` : baseTitle
        return (
          <span
            key={viewer.accountId}
            data-testid={`record-viewer-avatar-${viewer.accountId}`}
            data-role={roleTone || undefined}
            className={`fsdb-viewers-avatar-slot${roleTone ? ` is-role-${roleTone}` : ''}`}
            style={{ width: avatarSlotPx, height: avatarSlotPx }}
            title={fullTitle}
          >
            <ViewerAvatar avatar={viewer.avatar} seed={viewer.accountId} size={avatarSizePx} />
          </span>
        )
      })}
      {overflow > 0 ? <span className="fsdb-viewers-overflow">+{overflow}</span> : null}
    </button>
  )

  const rail =
    paneActive && resolvedViewers.length > 0 ? (
      <aside
        className={`fsdb-viewers-host${inHeader ? ' is-header' : ''}`}
        data-testid="record-viewers-rail"
        data-open={open ? 'true' : 'false'}
        data-placement={inHeader ? 'header' : 'rail'}
        aria-label={t('viewers.railAria')}
        data-biu-ignore
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
      >
        {inHeader ? (
          <>
            {capsuleNode}
            {open ? panelNode : null}
          </>
        ) : open ? (
          panelNode
        ) : (
          capsuleNode
        )}
      </aside>
    ) : null

  return (
    <>
      <span ref={mark} hidden aria-hidden="true" />
      {rail ? (host ? createPortal(rail, host) : rail) : null}
    </>
  )
})
