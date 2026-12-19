import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ChatBubbleLeftRightIcon,
  CheckIcon,
  LockClosedIcon,
  ShieldCheckIcon,
  UserGroupIcon,
  XMarkIcon,
} from '@heroicons/react/24/outline'
import { runWithFinally } from '@biu/web-client/async-utils'
import { useT } from '@biu/public-i18n/react'
import { HeadlessDismiss } from '@biu/biu-ui/headless-dismiss'
import { OVERLAY_Z, overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { emitFsdbChange } from '@biu/type-file-system'
import {
  applyBatchPermissions,
  fetchMemberViews,
  previewBatchPermissions,
  resolveMemberView,
  type AuthzChannelSummary,
} from './authz-api.ts'
import { WORKSPACE_MEMBERS_COLLECTION_PATH } from './database-path.ts'
import { listCollection } from './db-client.ts'
import { FSDB_SHARES_CHANGE_EVENT, emitFsdbEvent } from './fsdb-events.ts'
import { FS_NAMESPACE } from './locales/index.ts'
import {
  ShareSelect,
  getMemberDefaultRoleOptions,
  getRoleOptions,
  renderShareAvatar,
  type ShareRole,
} from './share-controls.tsx'
import { registerWorkspaceCache } from './workspace-client-store.ts'

export type BatchShareRole = ShareRole

export type BatchShareTarget = {
  collectionPath: string
  collectionLabel?: string
  /** 选中行批量模式时传入；缺省时按当前视图筛选全量命中。 */
  recordIds?: string[]
  viewId?: string
  viewName?: string
  filter?: Record<string, unknown>
  q?: string
}

type MemberOption = {
  id: string
  name: string
  email?: string
  avatar?: string
  memberKind?: string
}

type MemberViewOption = {
  id: string
  name: string
  protection: 'public' | 'locked' | 'personal'
  isLocked: boolean
  memberCount: number
  grantCount: number
}

type SelectedSubject =
  | { type: 'account'; id: string; label: string; avatar?: string }
  | { type: 'member_view'; id: string; label: string; memberCount: number }
  | { type: 'channel'; id: string; label: string; memberCount: number }

type PreviewResult = {
  totalCount: number
  manageableCount: number
  skippedCount: number
}

let cachedBatchMembers: MemberOption[] | null = null
let cachedBatchMemberViews: MemberViewOption[] | null = null
let cachedBatchChannels: AuthzChannelSummary[] | null = null

registerWorkspaceCache('batch-share-dialog', () => {
  cachedBatchMembers = null
  cachedBatchMemberViews = null
  cachedBatchChannels = null
})

export function BatchShareDialog({
  open,
  target,
  onClose,
  onApplied,
}: {
  open: boolean
  target: BatchShareTarget
  onClose: () => void
  onApplied?: (result: { updatedCount: number; skippedCount: number }) => void
}) {
  const t = useT(FS_NAMESPACE)
  const [mode, setMode] = useState<'grant' | 'revoke' | 'access_mode'>('grant')
  const [role, setRole] = useState<BatchShareRole>('viewer')
  const [accessMode, setAccessMode] = useState<'private' | 'members'>('members')
  const [memberDefaultRole, setMemberDefaultRole] = useState<'viewer' | 'editor'>('viewer')
  const [members, setMembers] = useState<MemberOption[]>(() => cachedBatchMembers ?? [])
  const [memberViews, setMemberViews] = useState<MemberViewOption[]>(() => cachedBatchMemberViews ?? [])
  const [channels, setChannels] = useState<AuthzChannelSummary[]>(() => cachedBatchChannels ?? [])
  const [selected, setSelected] = useState<SelectedSubject[]>([])
  const [search, setSearch] = useState('')
  const [preview, setPreview] = useState<PreviewResult | null>(null)
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [expandingViewId, setExpandingViewId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [doneNotice, setDoneNotice] = useState('')

  const isSelectionMode = Array.isArray(target.recordIds) && target.recordIds.length > 0

  const scopePayload = useMemo(() => {
    if (isSelectionMode) {
      return { collection: target.collectionPath, recordIds: target.recordIds }
    }
    return {
      collection: target.collectionPath,
      ...(target.viewId ? { viewId: target.viewId } : {}),
      ...(target.filter ? { filter: target.filter } : {}),
      ...(target.q ? { q: target.q } : {}),
    }
  }, [isSelectionMode, target.collectionPath, target.filter, target.q, target.recordIds, target.viewId])
  const scopePayloadJson = JSON.stringify(scopePayload)

  // 1. 独立拉取预览计数（不阻塞在成员目录/成员视图接口上，且按内容序列化去重避免重复触发）
  useEffect(() => {
    if (!open) return
    let alive = true
    setError('')
    setDoneNotice('')
    setLoadingPreview(true)
    void previewBatchPermissions(scopePayloadJson)
      .then((previewRes) => {
        if (!alive) return
        const p = previewRes as PreviewResult
        setPreview({
          totalCount: Number(p?.totalCount ?? 0),
          manageableCount: Number(p?.manageableCount ?? 0),
          skippedCount: Number(p?.skippedCount ?? 0),
        })
      })
      .catch((err) => {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (alive) setLoadingPreview(false)
      })
    return () => {
      alive = false
    }
  }, [open, scopePayloadJson])

  // 2. 独立拉取成员视图/聊天组列表与空间成员列表（各自返回即渲染，不互相阻塞，并用工作区级内存缓存实现二次秒开）
  useEffect(() => {
    if (!open) return
    let alive = true
    if (cachedBatchMemberViews) setMemberViews(cachedBatchMemberViews)
    if (cachedBatchChannels) setChannels(cachedBatchChannels)
    if (cachedBatchMembers) setMembers(cachedBatchMembers)

    void fetchMemberViews()
      .catch(() => null)
      .then((viewsRes) => {
        if (!alive || !viewsRes) return
        const rawViews = Array.isArray(viewsRes.views)
          ? (viewsRes.views as MemberViewOption[])
          : []
        const rawChannels = Array.isArray(viewsRes.channels)
          ? viewsRes.channels
          : []
        cachedBatchMemberViews = rawViews
        cachedBatchChannels = rawChannels
        setMemberViews(rawViews)
        setChannels(rawChannels)
      })

    void listCollection({
      path: WORKSPACE_MEMBERS_COLLECTION_PATH,
      limit: 500,
      columns: ['title', 'name', 'avatar', 'email', 'role', 'membershipKind'],
    })
      .then((page) => {
        if (!alive) return
        const nextMembers: MemberOption[] = page.items.flatMap((row) => {
          const id = String(row.id ?? '').trim()
          if (!id) return []
          const email = typeof row.email === 'string' && row.email.trim() ? row.email.trim() : undefined
          const name = String(row.title ?? '').trim() || String(row.name ?? '').trim() || email || id
          const avatar = typeof row.avatar === 'string' && row.avatar.trim() ? row.avatar.trim() : undefined
          const memberKind = typeof row.membershipKind === 'string' && row.membershipKind.trim() ? row.membershipKind.trim() : undefined
          return [{ id, name, ...(email ? { email } : {}), ...(avatar ? { avatar } : {}), ...(memberKind ? { memberKind } : {}) }]
        })
        cachedBatchMembers = nextMembers
        setMembers(nextMembers)
      })
      .catch(() => {
        /* ignore transient member directory failure */
      })

    return () => {
      alive = false
    }
  }, [open])

  const selectedKeySet = useMemo(() => new Set(selected.map((s) => `${s.type}:${s.id}`)), [selected])

  const filteredMembers = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return members
    return members.filter(
      (m) => m.name.toLowerCase().includes(q) || (m.email ?? '').toLowerCase().includes(q),
    )
  }, [members, search])

  const filteredViews = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return memberViews
    return memberViews.filter((v) => v.name.toLowerCase().includes(q))
  }, [memberViews, search])

  const filteredChannels = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return channels
    return channels.filter((c) => c.name.toLowerCase().includes(q))
  }, [channels, search])

  const toggleMember = (m: MemberOption) => {
    const key = `account:${m.id}`
    setSelected((prev) =>
      prev.some((s) => `${s.type}:${s.id}` === key)
        ? prev.filter((s) => `${s.type}:${s.id}` !== key)
        : [...prev, { type: 'account', id: m.id, label: m.name, avatar: m.avatar }],
    )
  }

  const toggleLockedView = (v: MemberViewOption) => {
    const key = `member_view:${v.id}`
    setSelected((prev) =>
      prev.some((s) => `${s.type}:${s.id}` === key)
        ? prev.filter((s) => `${s.type}:${s.id}` !== key)
        : [...prev, { type: 'member_view', id: v.id, label: v.name, memberCount: v.memberCount }],
    )
  }

  const toggleChannel = (c: AuthzChannelSummary) => {
    const key = `channel:${c.id}`
    setSelected((prev) =>
      prev.some((s) => `${s.type}:${s.id}` === key)
        ? prev.filter((s) => `${s.type}:${s.id}` !== key)
        : [...prev, { type: 'channel', id: c.id, label: c.name, memberCount: c.memberCount }],
    )
  }

  const expandUnlockedView = async (v: MemberViewOption) => {
    setExpandingViewId(v.id)
    setError('')
    await runWithFinally(
      () =>
        resolveMemberView<MemberOption>(v.id)
          .then((data) => {
            const resolved = Array.isArray(data.members) ? data.members : []
            if (!resolved.length) {
              setError(t('share.batch.viewNoMatchingMembers', { name: v.name }))
              return
            }
            setSelected((prev) => {
              const existing = new Set(prev.map((s) => `${s.type}:${s.id}`))
              const added: SelectedSubject[] = []
              for (const m of resolved) {
                if (!m.id || existing.has(`account:${m.id}`)) continue
                existing.add(`account:${m.id}`)
                added.push({ type: 'account', id: m.id, label: m.name || m.email || m.id, avatar: m.avatar })
              }
              return [...prev, ...added]
            })
          })
          .catch((err) => {
            setError(err instanceof Error ? err.message : String(err))
          }),
      () => setExpandingViewId(null),
    )
  }

  const canSubmit = useMemo(() => {
    if (submitting || loadingPreview || !preview || preview.manageableCount <= 0) return false
    if (mode === 'access_mode') return true
    return selected.length > 0
  }, [loadingPreview, mode, preview, selected.length, submitting])

  const handleApply = async () => {
    if (!canSubmit) return
    setSubmitting(true)
    setError('')
    setDoneNotice('')
    const payload = {
      ...scopePayload,
      mode,
      ...(mode === 'access_mode'
        ? { accessMode, ...(accessMode === 'members' ? { memberDefaultRole } : {}) }
        : {
            subjects: selected.map((s) => ({ type: s.type, id: s.id })),
            ...(mode === 'grant' ? { role } : {}),
          }),
    }
    await runWithFinally(
      () =>
        applyBatchPermissions(payload)
          .then((data) => {
            const updatedCount = Number(data.updatedCount ?? 0)
            const skippedCount = Number(data.skippedCount ?? 0)
            setDoneNotice(
              skippedCount > 0
                ? t('share.batch.doneWithSkipped', { updated: updatedCount, skipped: skippedCount })
                : t('share.batch.done', { updated: updatedCount }),
            )
            emitFsdbEvent(FSDB_SHARES_CHANGE_EVENT)
            emitFsdbChange({ scope: 'records', path: target.collectionPath })
            onApplied?.({ updatedCount, skippedCount })
          })
          .catch((err) => {
            setError(err instanceof Error ? err.message : String(err))
          }),
      () => setSubmitting(false),
    )
  }

  if (!open) return null

  const roleOptions = getRoleOptions(t)
  const memberDefaultRoleOptions = getMemberDefaultRoleOptions(t)

  const scopeLabel = isSelectionMode
    ? t('share.batch.scopeSelected', { count: target.recordIds!.length })
    : target.viewName
      ? t('share.batch.scopeView', { viewName: target.viewName })
      : t('share.batch.scopeCollection', { label: target.collectionLabel || target.collectionPath })

  const content = (
    <div
      className="biu-float-overlay"
      style={{ zIndex: OVERLAY_Z.modal }}
      data-testid="fsdb-batch-share-dialog"
      onClick={onClose}
    >
      <div
        className="fsdb-batch-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('share.batch.title')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="fsdb-batch-head">
          <div className="fsdb-batch-head-copy">
            <h2 className="fsdb-batch-title">{t('share.batch.title')}</h2>
            <div className="fsdb-batch-sub">{scopeLabel}</div>
          </div>
          <button
            type="button"
            className="biu-float-close"
            onClick={onClose}
            aria-label={t('share.batch.close')}
          >
            <XMarkIcon className="size-4" />
          </button>
        </div>

        <div className="fsdb-batch-body">
          <div className="fsdb-batch-preview" data-testid="fsdb-batch-share-preview">
            {loadingPreview ? (
              <span>{t('share.batch.loadingPreview')}</span>
            ) : preview ? (
              <>
                <span>{t('share.batch.previewMatched', { count: preview.totalCount })}</span>
                <span>·</span>
                <span>{t('share.batch.previewManageable', { count: preview.manageableCount })}</span>
                {preview.skippedCount > 0 ? (
                  <>
                    <span>·</span>
                    <span className="fsdb-batch-preview-warn">
                      {t('share.batch.previewSkipped', { count: preview.skippedCount })}
                    </span>
                  </>
                ) : null}
              </>
            ) : (
              <span>{t('share.batch.previewEmpty')}</span>
            )}
          </div>

          <div role="tablist" className="fsdb-batch-tabs">
            {([
              { id: 'grant', label: t('share.batch.tabGrant') },
              { id: 'revoke', label: t('share.batch.tabRevoke') },
              { id: 'access_mode', label: t('share.batch.tabAccessMode') },
            ] as const).map((tab) => {
              const active = mode === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`fsdb-batch-mode-${tab.id}`}
                  className={`fsdb-batch-tab${active ? ' is-on' : ''}`}
                  onClick={() => {
                    setMode(tab.id)
                    setDoneNotice('')
                  }}
                >
                  {tab.label}
                </button>
              )
            })}
          </div>

          {mode === 'access_mode' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="fsdb-batch-access-note">{t('share.batch.accessNote')}</div>
              <div className="fsdb-batch-access-grid">
                <button
                  type="button"
                  data-testid="fsdb-batch-access-members"
                  className={`fsdb-batch-access-card${accessMode === 'members' ? ' is-on' : ''}`}
                  onClick={() => setAccessMode('members')}
                >
                  <strong>{t('share.batch.accessMembersTitle')}</strong>
                  <span>{t('share.batch.accessMembersDesc')}</span>
                </button>
                <button
                  type="button"
                  data-testid="fsdb-batch-access-private"
                  className={`fsdb-batch-access-card${accessMode === 'private' ? ' is-on' : ''}`}
                  onClick={() => setAccessMode('private')}
                >
                  <strong>{t('share.batch.accessPrivateTitle')}</strong>
                  <span>{t('share.batch.accessPrivateDesc')}</span>
                </button>
              </div>
              {accessMode === 'members' ? (
                <div className="fsdb-batch-default-row">
                  <span>{t('share.batch.defaultRoleLabel')}</span>
                  <ShareSelect
                    ariaLabel={t('share.batch.defaultRoleLabel')}
                    className="fsdb-batch-role-select"
                    value={memberDefaultRole}
                    options={memberDefaultRoleOptions}
                    onChange={(next) => setMemberDefaultRole(next)}
                  />
                </div>
              ) : null}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minHeight: 0, flex: 1 }}>
              <div className="fsdb-batch-search-row">
                <input
                  type="text"
                  className="fsdb-batch-search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t('share.batch.searchPlaceholder')}
                />
                {mode === 'grant' ? (
                  <ShareSelect
                    ariaLabel={t('share.batch.grantRoleAria')}
                    className="fsdb-batch-role-select"
                    value={role}
                    options={roleOptions}
                    onChange={(next) => setRole(next)}
                  />
                ) : null}
              </div>

              {selected.length > 0 ? (
                <div className="fsdb-batch-chips">
                  {selected.map((s) => (
                    <span key={`${s.type}:${s.id}`} className="fsdb-batch-chip">
                      {s.type === 'member_view' ? (
                        <LockClosedIcon className="size-3" />
                      ) : s.type === 'channel' ? (
                        <ChatBubbleLeftRightIcon className="size-3" />
                      ) : null}
                      <span>{s.label}</span>
                      <button
                        type="button"
                        aria-label={t('share.batch.removeSubjectAria', { label: s.label })}
                        onClick={() => setSelected((prev) => prev.filter((item) => !(item.type === s.type && item.id === s.id)))}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}

              <div className="fsdb-batch-list">
                {filteredChannels.length > 0 ? (
                  <div>
                    <div className="fsdb-batch-section-title">{t('share.batch.channelsHeading')}</div>
                    <div className="fsdb-batch-rows">
                      {filteredChannels.map((c) => {
                        const picked = selectedKeySet.has(`channel:${c.id}`)
                        return (
                          <button
                            key={c.id}
                            type="button"
                            data-testid={`fsdb-batch-channel-${c.id}`}
                            className={`fsdb-batch-row${picked ? ' is-picked' : ''}`}
                            onClick={() => toggleChannel(c)}
                          >
                            <span className="fsdb-batch-row-main">
                              <ChatBubbleLeftRightIcon className="fsdb-batch-row-icon size-3.5" />
                              <span className="fsdb-batch-row-name">{c.name}</span>
                              <span className="fsdb-batch-row-meta">
                                {t('share.batch.dynamicChannelMeta', { count: c.memberCount })}
                              </span>
                            </span>
                            <span className="fsdb-batch-row-action">
                              {picked ? <CheckIcon className="size-3.5" /> : t('share.batch.select')}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                ) : null}

                {filteredViews.length > 0 ? (
                  <div>
                    <div className="fsdb-batch-section-title">{t('share.batch.memberViewsHeading')}</div>
                    <div className="fsdb-batch-rows">
                      {filteredViews.map((v) => {
                        const picked = selectedKeySet.has(`member_view:${v.id}`)
                        return (
                          <button
                            key={v.id}
                            type="button"
                            disabled={expandingViewId === v.id}
                            className={`fsdb-batch-row${picked ? ' is-picked' : ''}`}
                            onClick={() => (v.isLocked ? toggleLockedView(v) : void expandUnlockedView(v))}
                          >
                            <span className="fsdb-batch-row-main">
                              {v.isLocked ? (
                                <LockClosedIcon className="fsdb-batch-row-icon size-3.5" />
                              ) : (
                                <UserGroupIcon className="fsdb-batch-row-icon size-3.5" />
                              )}
                              <span className="fsdb-batch-row-name">{v.name}</span>
                              <span className="fsdb-batch-row-meta">
                                {v.isLocked
                                  ? t('share.batch.dynamicViewMeta', { count: v.memberCount })
                                  : t('share.batch.snapshotViewMeta', { count: v.memberCount })}
                              </span>
                            </span>
                            <span className="fsdb-batch-row-action">
                              {v.isLocked ? (
                                picked ? <CheckIcon className="size-3.5" /> : t('share.batch.select')
                              ) : expandingViewId === v.id ? (
                                t('share.batch.expanding')
                              ) : (
                                t('share.batch.expand')
                              )}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                ) : null}

                <div>
                  <div className="fsdb-batch-section-title">
                    {t('share.batch.workspaceMembersHeading', { count: filteredMembers.length })}
                  </div>
                  <div className="fsdb-batch-rows">
                    {filteredMembers.map((m) => {
                      const picked = selectedKeySet.has(`account:${m.id}`)
                      return (
                        <button
                          key={m.id}
                          type="button"
                          className={`fsdb-batch-row${picked ? ' is-picked' : ''}`}
                          onClick={() => toggleMember(m)}
                        >
                          <span className="fsdb-batch-row-main">
                            {renderShareAvatar(m.id, m.avatar, { mini: true })}
                            <span className="fsdb-batch-row-name">{m.name}</span>
                            {m.memberKind === 'external' || m.memberKind === 'guest' ? (
                              <span className="fsdb-batch-row-tag">{t('share.batch.externalTag')}</span>
                            ) : null}
                          </span>
                          <span className="fsdb-batch-row-action">
                            {picked ? <CheckIcon className="size-3.5" /> : t('share.batch.select')}
                          </span>
                        </button>
                      )
                    })}
                    {filteredMembers.length === 0 ? (
                      <div className="fsdb-batch-empty">{t('share.batch.noMatchingMembers')}</div>
                    ) : null}
                  </div>
                </div>
              </div>
            </div>
          )}

          {error ? (
            <div className="fsdb-batch-error" role="alert">
              {error}
            </div>
          ) : null}
          {doneNotice ? (
            <div className="fsdb-batch-done" data-testid="fsdb-batch-share-done">
              {doneNotice}
            </div>
          ) : null}
        </div>

        <div className="fsdb-batch-foot">
          <button type="button" className="fsdb-batch-cancel" onClick={onClose}>
            {t('share.batch.close')}
          </button>
          <button
            type="button"
            disabled={!canSubmit}
            data-testid="fsdb-batch-share-submit"
            className="fsdb-batch-submit"
            onClick={() => void handleApply()}
          >
            <ShieldCheckIcon className="size-3.5" aria-hidden />
            <span>
              {submitting
                ? t('share.batch.submitting')
                : mode === 'grant'
                  ? t('share.batch.applyGrant')
                  : mode === 'revoke'
                    ? t('share.batch.applyRevoke')
                    : t('share.batch.applyAccessMode')}
            </span>
          </button>
        </div>
      </div>
    </div>
  )

  const portalRoot = overlayPortalRoot()
  return portalRoot ? createPortal(content, portalRoot) : null
}
