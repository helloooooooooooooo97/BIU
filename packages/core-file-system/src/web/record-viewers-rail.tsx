import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { EyeIcon } from '@heroicons/react/16/solid'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { apiFetch } from '@biu/biu-ui/api-client'
import { onAppEvents } from '@biu/biu-ui/app-events'
import { readStorageString } from '@biu/biu-ui/client-storage'
import { useWorkspaceProfile } from '@biu/biu-ui/use-workspace-profile'
import { resolveAssetUrl } from '@biu/biu-ui/workspace-transport'
import { normalizeCollectionPath } from '../paths.ts'

export type RecordViewer = {
  accountId: string
  name: string
  avatar?: string
  collection?: string
  recordId?: string
  seenAt: number
}

const ACCOUNT_TOKEN_KEY = 'biu.account.token'
const HEARTBEAT_MS = 12_000
const MAX_RAIL_VIEWERS = 6
const RAIL_SLOT_PX = 24
const RAIL_HUMAN_PX = 22

let mountedViewersCount = 0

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
        style={{ width: size, height: size }}
        className="shrink-0 rounded-full object-cover"
        onError={() => setImgFailed(true)}
      />
    )
  }
  return <AiAvatar seed={seed || 'biu-user'} size={size} className="shrink-0 rounded-full" />
}

export const RecordViewersRail = memo(function RecordViewersRail({
  collectionPath,
  recordId,
  localOnly = false,
}: {
  collectionPath?: string
  recordId: string
  localOnly?: boolean
}) {
  const normalizedCollection = collectionPath ? normalizeCollectionPath(collectionPath) : ''
  const profile = useWorkspaceProfile()
  const mark = useRef<HTMLSpanElement>(null)
  const closeTimerRef = useRef<number | null>(null)
  const [host, setHost] = useState<HTMLElement | null>(null)
  const [viewers, setViewers] = useState<RecordViewer[]>([])
  const [open, setOpen] = useState(false)

  const enabled = Boolean(!localOnly && normalizedCollection && recordId)

  useLayoutEffect(() => {
    if (!enabled) {
      setHost(null)
      return
    }
    const stage = mark.current?.closest('.fsdb-detail-stage')
    const main = stage?.querySelector('.fsdb-detail-main')
    const root =
      (main instanceof HTMLElement
        ? main.closest('.fsdb-right') ?? main.closest('.fsdb-right-body')
        : null) ?? stage
    const nextHost = root instanceof HTMLElement ? root : null
    setHost((prev) => (prev === nextHost ? prev : nextHost))
  }, [enabled, normalizedCollection, recordId])

  useEffect(() => {
    if (!enabled) {
      setViewers([])
      return
    }
    const token = readStorageString(ACCOUNT_TOKEN_KEY) ?? ''
    if (!token) {
      setViewers([])
      return
    }

    let cancelled = false
    mountedViewersCount += 1

    const pulse = async () => {
      if (cancelled) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      const curToken = readStorageString(ACCOUNT_TOKEN_KEY) ?? ''
      if (!curToken) {
        if (!cancelled) setViewers([])
        return
      }
      try {
        const res = await apiFetch('/api/account/presence', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${curToken}`,
          },
          body: JSON.stringify({
            collection: normalizedCollection,
            recordId,
          }),
        })
        if (!res.ok) {
          if (!cancelled) setViewers([])
          return
        }
        const data = (await res.json().catch(() => null)) as { presence?: RecordViewer[] } | null
        if (cancelled) return
        const rows = Array.isArray(data?.presence) ? data.presence : []
        const seen = new Set<string>()
        const matched: RecordViewer[] = []
        for (const row of rows) {
          const id = String(row?.accountId ?? '').trim()
          if (!id || seen.has(id)) continue
          const rowCol = row.collection ? normalizeCollectionPath(String(row.collection)) : ''
          if (rowCol !== normalizedCollection || String(row.recordId ?? '') !== recordId) continue
          seen.add(id)
          matched.push({
            accountId: id,
            name: String(row.name ?? '').trim() || '成员',
            avatar: typeof row.avatar === 'string' ? row.avatar.trim() : '',
            collection: rowCol,
            recordId: String(row.recordId ?? ''),
            seenAt: Number(row.seenAt ?? 0),
          })
        }
        setViewers(matched)
      } catch {
        if (!cancelled) setViewers([])
      }
    }

    void pulse()
    const timer = window.setInterval(() => {
      void pulse()
    }, HEARTBEAT_MS)

    const onVisibility = () => {
      if (document.visibilityState === 'visible') void pulse()
    }
    document.addEventListener('visibilitychange', onVisibility)
    const offApp = onAppEvents(['biu:account-token', 'biu:workspace-profile'], () => {
      void pulse()
    })

    return () => {
      cancelled = true
      mountedViewersCount = Math.max(0, mountedViewersCount - 1)
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
      offApp()
      if (mountedViewersCount === 0) {
        const curToken = readStorageString(ACCOUNT_TOKEN_KEY) ?? ''
        if (curToken) {
          void apiFetch('/api/account/presence', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${curToken}`,
            },
            body: JSON.stringify({ collection: '', recordId: '' }),
          }).catch(() => undefined)
        }
      }
    }
  }, [enabled, normalizedCollection, recordId])

  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current)
    },
    [],
  )

  const resolvedViewers = useMemo(() => {
    const myId = profile.accountId?.trim() || ''
    return viewers
      .map((v) => {
        const isSelf = Boolean(myId && v.accountId === myId)
        const liveAvatar = isSelf && profile.hydrated ? profile.avatar?.trim() || '' : v.avatar || ''
        const liveName = isSelf && profile.hydrated && profile.name?.trim() ? profile.name.trim() : v.name
        return { ...v, name: liveName, avatar: liveAvatar, isSelf }
      })
      .sort((a, b) => {
        if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1
        return b.seenAt - a.seenAt
      })
  }, [profile.accountId, profile.avatar, profile.hydrated, profile.name, viewers])

  if (!enabled) return null

  const visible = resolvedViewers.slice(0, MAX_RAIL_VIEWERS)
  const overflow = Math.max(0, resolvedViewers.length - MAX_RAIL_VIEWERS)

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

  const rail =
    resolvedViewers.length > 0 ? (
      <aside
        className="fsdb-viewers-host"
        data-testid="record-viewers-rail"
        data-open={open ? 'true' : 'false'}
        aria-label="正在观看的成员"
        data-biu-ignore
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
      >
        {open ? (
          <div
            className="pointer-events-auto flex max-h-full w-[228px] flex-col overflow-hidden rounded-[14px] border border-(--biu-color-border-popover) bg-(--biu-color-bg-popover)/95 shadow-(--biu-shadow-popover) backdrop-blur-xl"
            data-testid="record-viewers-panel"
          >
            <div className="flex shrink-0 items-center justify-between gap-2 px-3 pt-2.5 pb-2">
              <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-(--biu-color-text)">
                <EyeIcon className="size-3.5 text-(--biu-color-icon)" aria-hidden />
                <span>正在观看</span>
              </span>
              <span className="text-[11px] font-medium text-(--biu-color-text-subtle) tabular-nums">
                {resolvedViewers.length} 人
              </span>
            </div>
            <div className="max-h-[260px] space-y-0.5 overflow-y-auto px-1.5 pb-2">
              {resolvedViewers.map((viewer) => (
                <div
                  key={viewer.accountId}
                  className="flex items-center gap-2 rounded-[8px] px-2 py-1.5"
                  data-testid={`record-viewer-item-${viewer.accountId}`}
                >
                  <span className="relative flex size-6 shrink-0 items-center justify-center">
                    <ViewerAvatar avatar={viewer.avatar} seed={viewer.accountId} size={22} />
                    <span className="absolute right-0 bottom-0 size-2 rounded-full bg-emerald-500 ring-[1.5px] ring-(--biu-color-bg-popover)" />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-(--biu-color-text)">
                    {viewer.name}
                  </span>
                  {viewer.isSelf ? (
                    <span className="shrink-0 rounded bg-(--biu-color-bg-muted) px-1.5 py-0.5 text-[10px] text-(--biu-color-text-subtle)">
                      你
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        ) : (
          <button
            type="button"
            data-testid="record-viewers-capsule"
            title={`正在观看（${resolvedViewers.length} 人）`}
            aria-label={`正在观看（${resolvedViewers.length} 人）`}
            onClick={() => setOpen(true)}
            className="pointer-events-auto flex cursor-pointer flex-col items-center gap-2 rounded-full border border-(--biu-color-border-popover) bg-(--biu-color-bg-popover)/90 px-1.5 py-2 shadow-(--biu-shadow-popover) backdrop-blur-xl transition-all hover:bg-(--biu-color-bg-popover)"
          >
            {visible.map((viewer) => (
              <span
                key={viewer.accountId}
                data-testid={`record-viewer-avatar-${viewer.accountId}`}
                className="relative flex shrink-0 items-center justify-center"
                style={{ width: RAIL_SLOT_PX, height: RAIL_SLOT_PX }}
                title={`${viewer.name} 正在观看`}
              >
                <ViewerAvatar avatar={viewer.avatar} seed={viewer.accountId} size={RAIL_HUMAN_PX} />
                <span className="absolute right-0 bottom-0 size-2 rounded-full bg-emerald-500 ring-[1.5px] ring-(--biu-color-bg-popover)" />
              </span>
            ))}
            {overflow > 0 ? (
              <span className="text-[10px] font-medium text-(--biu-color-text-subtle) tabular-nums">
                +{overflow}
              </span>
            ) : null}
          </button>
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
