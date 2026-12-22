import { useEffect, useState } from 'react'
import {
  CheckCircleIcon,
  DocumentTextIcon,
  ShieldCheckIcon,
  XCircleIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import { emitAppEvent } from '@biu/web-client/app-events'
import { apiFetch, translateApiError } from '@biu/web-client/api-client'
import { t as i18nT } from '@biu/public-i18n'
import { useT } from '@biu/public-i18n/react'
import { HeadlessDialog } from '@biu/biu-ui/headless-dialog'
import './locales/index.ts'
import { revealInspectorRecord } from './notice-open.ts'

export type ApprovalRole = 'viewer' | 'commenter' | 'editor' | 'manager'
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'cancelled'

export type ApprovalNoticePayload = {
  type: 'access-request'
  requestId: string
  collection: string
  recordId: string
  recordTitle: string
  requesterId: string
  requesterName: string
  requesterEmail: string
  requesterMemberKind?: 'member' | 'external' | 'guest'
  requestedRole: ApprovalRole
  note: string
  status: ApprovalStatus
  grantedRole?: ApprovalRole
  handledByName?: string
  decisionNote?: string
}

export function parseApprovalNoticePayload(value: unknown): ApprovalNoticePayload | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  if (row.type !== 'access-request') return null
  const requestId = String(row.requestId ?? '').trim()
  const collection = String(row.collection ?? '').trim()
  const recordId = String(row.recordId ?? '').trim()
  if (!requestId || !collection || !recordId) return null
  const requestedRole: ApprovalRole =
    row.requestedRole === 'viewer' ||
    row.requestedRole === 'commenter' ||
    row.requestedRole === 'editor' ||
    row.requestedRole === 'manager'
      ? row.requestedRole
      : 'editor'
  const status: ApprovalStatus =
    row.status === 'approved' || row.status === 'rejected' || row.status === 'cancelled' ? row.status : 'pending'
  const grantedRole: ApprovalRole | undefined =
    row.grantedRole === 'viewer' ||
    row.grantedRole === 'commenter' ||
    row.grantedRole === 'editor' ||
    row.grantedRole === 'manager'
      ? row.grantedRole
      : undefined
  return {
    type: 'access-request',
    requestId,
    collection,
    recordId,
    recordTitle: String(row.recordTitle ?? '').trim() || `${collection}/${recordId}`,
    requesterId: String(row.requesterId ?? '').trim(),
    requesterName: String(row.requesterName ?? '').trim() || i18nT('shell:notices.approval.requesterFallback'),
    requesterEmail: String(row.requesterEmail ?? '').trim(),
    requesterMemberKind:
      row.requesterMemberKind === 'external' || row.requesterMemberKind === 'guest'
        ? row.requesterMemberKind
        : 'member',
    requestedRole,
    note: String(row.note ?? '').trim(),
    status,
    ...(grantedRole ? { grantedRole } : {}),
    ...(row.handledByName ? { handledByName: String(row.handledByName).trim() } : {}),
    ...(row.decisionNote ? { decisionNote: String(row.decisionNote).trim() } : {}),
  }
}

async function markNoticeRead(noticeId: string) {
  try {
    await apiFetch('/api/db/update', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: `/notices/${noticeId}`, content: { read: true } }),
    })
  } catch {
    /* ignore */
  }
}

async function postAccessRequestDecision(params: {
  requestId: string
  decision: 'approve' | 'reject'
  role: ApprovalRole
  decisionNote: string
}): Promise<
  | {
      ok: true
      request?: {
        status?: ApprovalStatus
        grantedRole?: ApprovalRole
        handledByName?: string
      }
    }
  | { ok: false; error: string }
> {
  try {
    const res = await apiFetch(
      `/api/account/access-requests/${encodeURIComponent(params.requestId)}/decide`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision: params.decision,
          ...(params.decision === 'approve' ? { grantedRole: params.role } : {}),
          ...(params.decisionNote.trim() ? { decisionNote: params.decisionNote.trim() } : {}),
        }),
      },
    )
    const data = (await res.json().catch(() => ({}))) as {
      error?: string
      code?: string
      request?: {
        status?: ApprovalStatus
        grantedRole?: ApprovalRole
        handledByName?: string
      }
    }
    if (!res.ok) return { ok: false, error: translateApiError({ status: res.status, body: data }, i18nT('shell:notices.approval.submitFailed')) }
    return { ok: true, request: data.request }
  } catch (err) {
    return { ok: false, error: translateApiError(err, i18nT('shell:notices.approval.submitFailed')) }
  }
}

export function NoticeApprovalModal({
  noticeId,
  noticeTitle,
  noticeBody,
  onClose,
  onResolved,
}: {
  noticeId: string
  noticeTitle?: string
  noticeBody?: string
  onClose: () => void
  onResolved?: () => void
}) {
  const t = useT('shell')
  const roleOptions: Array<{ value: ApprovalRole; label: string; desc: string }> = [
    { value: 'editor', label: t('notices.approval.role.editor'), desc: t('notices.approval.role.editorDesc') },
    { value: 'manager', label: t('notices.approval.role.manager'), desc: t('notices.approval.role.managerDesc') },
    { value: 'commenter', label: t('notices.approval.role.commenter'), desc: t('notices.approval.role.commenterDesc') },
    { value: 'viewer', label: t('notices.approval.role.viewer'), desc: t('notices.approval.role.viewerDesc') },
  ]
  const roleLabels: Record<ApprovalRole, string> = {
    manager: t('notices.approval.role.manager'),
    editor: t('notices.approval.role.editor'),
    commenter: t('notices.approval.role.commenter'),
    viewer: t('notices.approval.role.viewer'),
  }
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [payload, setPayload] = useState<ApprovalNoticePayload | null>(null)
  const [role, setRole] = useState<ApprovalRole>('editor')
  const [decisionNote, setDecisionNote] = useState('')
  const [status, setStatus] = useState<ApprovalStatus>('pending')
  const [grantedRole, setGrantedRole] = useState<ApprovalRole | undefined>(undefined)
  const [handledByName, setHandledByName] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    setLoading(true)
    setLoadError('')
    setError('')
    void apiFetch(`/api/db/content?path=${encodeURIComponent(`/notices/${noticeId}`)}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(t('notices.approval.loadFailed'))
        const body = (await res.json()) as { value?: unknown }
        const parsed = parseApprovalNoticePayload(body.value)
        if (!parsed) {
          // 非审批申请负载（例如历史审批结果通知）点击后自动标为已读，避免一直卡在未读收件箱
          void markNoticeRead(noticeId).then(() => {
            emitAppEvent('biu:notices-change')
            onResolved?.()
          })
          throw new Error(t('notices.approval.unsupported'))
        }
        if (!alive) return
        setPayload(parsed)
        setRole(parsed.requestedRole)
        setStatus(parsed.status)
        setGrantedRole(parsed.grantedRole)
        setHandledByName(parsed.handledByName)
        if (parsed.status !== 'pending') {
          void markNoticeRead(noticeId).then(() => {
            emitAppEvent('biu:notices-change')
            onResolved?.()
          })
        }
      })
      .catch((err) => {
        if (!alive) return
        setLoadError(err instanceof Error ? err.message : t('notices.approval.fetchFailed'))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [noticeId, t])

  const roleChoices =
    payload?.collection === '/agents'
      ? roleOptions.filter((opt) => opt.value !== 'commenter')
      : roleOptions

  const submitDecision = async (decision: 'approve' | 'reject') => {
    if (!payload || busy) return
    setBusy(true)
    setError('')
    const result = await postAccessRequestDecision({
      requestId: payload.requestId,
      decision,
      role,
      decisionNote,
    })
    if (result.ok) {
      const nextStatus: ApprovalStatus =
        result.request?.status ?? (decision === 'approve' ? 'approved' : 'rejected')
      setStatus(nextStatus)
      setGrantedRole(result.request?.grantedRole ?? (decision === 'approve' ? role : undefined))
      if (result.request?.handledByName) setHandledByName(result.request.handledByName)
      await markNoticeRead(noticeId)
      emitAppEvent('fsdb:change')
      emitAppEvent('biu:notices-change')
      onResolved?.()
    } else {
      setError(result.error)
    }
    setBusy(false)
  }

  return (
    <HeadlessDialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose()
      }}
      closeOnEscape={!busy}
      closeOnOutside={!busy}
      overlayClassName="fixed inset-0 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      contentClassName="flex w-full max-w-[440px] flex-col overflow-hidden rounded-2xl border border-(--biu-color-border) bg-(--biu-color-bg-popover) shadow-2xl"
      zIndex={1000}
      aria-label={t('notices.approval.title')}
      data-testid="notice-approval-modal"
    >
      <header className="flex items-center justify-between gap-2 border-b border-(--biu-color-border) px-4 py-3">
          <div className="flex items-center gap-2">
            <ShieldCheckIcon className="size-4 text-(--biu-color-icon)" aria-hidden />
            <h2 className="m-0 text-[14px] font-semibold text-(--biu-color-text)">{t('notices.approval.title')}</h2>
          </div>
          <button
            type="button"
            disabled={busy}
            aria-label={t('notices.approval.closeAria')}
            data-testid="notice-approval-close"
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
            onClick={onClose}
          >
            <XMarkIcon className="size-4" />
          </button>
        </header>

        <div className="flex flex-col gap-3.5 px-4 py-4">
          {loading ? (
            <div className="py-6 text-center text-[13px] text-(--biu-color-text-subtle)">
              {t('notices.approval.loading')}
            </div>
          ) : loadError || !payload ? (
            <div className="flex flex-col gap-2 py-2 text-[13px]">
              {noticeTitle ? (
                <div className="font-medium text-(--biu-color-text)">{noticeTitle}</div>
              ) : null}
              {noticeBody ? (
                <div className="break-words [overflow-wrap:anywhere] text-(--biu-color-text-muted)">{noticeBody}</div>
              ) : null}
              <div className="text-[12px] text-(--biu-color-danger)">{loadError || t('notices.approval.parseFailed')}</div>
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-2 rounded-xl border border-(--biu-color-border) bg-(--biu-color-bg-subtle) p-3">
                <div className="flex flex-wrap items-center gap-1.5 text-[13px] text-(--biu-color-text)">
                  <strong className="font-semibold">{payload.requesterName}</strong>
                  {payload.requesterEmail ? (
                    <span className="text-[12px] text-(--biu-color-text-subtle)">
                      ({payload.requesterEmail})
                    </span>
                  ) : null}
                  {payload.requesterMemberKind && payload.requesterMemberKind !== 'member' ? (
                    <span className="rounded-full border border-(--biu-color-border) px-1.5 py-0.5 text-[10.5px] text-(--biu-color-text-muted)">
                      {payload.requesterMemberKind === 'guest' ? t('notices.approval.guest') : t('notices.approval.external')}
                    </span>
                  ) : null}
                </div>

                <div className="flex items-center justify-between gap-2 text-[12.5px] text-(--biu-color-text-muted)">
                  <span className="truncate">
                    {t('notices.approval.requestPrefix')}
                    <strong className="font-medium text-(--biu-color-text)">{payload.recordTitle}</strong>
                    {t('notices.approval.requestMiddle')}
                    <span className="font-medium text-(--biu-color-text)">
                      {roleLabels[payload.requestedRole]}
                    </span>
                    {t('notices.approval.requestSuffix')}
                  </span>
                  <button
                    type="button"
                    data-testid="notice-approval-open-record"
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-(--biu-color-border) bg-(--biu-color-bg-muted) px-2 py-0.5 text-[11px] font-medium text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-hover)"
                    onClick={() => {
                      revealInspectorRecord(payload.collection, payload.recordId)
                    }}
                  >
                    <DocumentTextIcon className="size-3" />
                    {t('notices.approval.openRecord')}
                  </button>
                </div>

                {payload.note ? (
                  <div className="border-t border-(--biu-color-border) pt-2 text-[12px] break-words [overflow-wrap:anywhere] text-(--biu-color-text-muted)">
                    {t('notices.approval.note', { note: payload.note })}
                  </div>
                ) : null}
              </div>

              {status === 'pending' ? (
                <>
                  <div className="flex flex-col gap-1.5">
                    <div className="text-[12px] font-medium text-(--biu-color-text-muted)">{t('notices.approval.grantLevel')}</div>
                    <div className="grid grid-cols-2 gap-1.5" role="radiogroup" aria-label={t('notices.approval.grantLevel')}>
                      {roleChoices.map((opt) => {
                        const active = role === opt.value
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            disabled={busy}
                            data-testid={`notice-approval-role-${opt.value}`}
                            className={`flex cursor-pointer flex-col items-start rounded-lg border px-2.5 py-2 text-left transition-colors ${
                              active
                                ? 'border-(--biu-color-text) bg-(--biu-color-bg-hover) text-(--biu-color-text)'
                                : 'border-(--biu-color-border) bg-(--biu-color-bg-subtle) text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-hover)'
                            }`}
                            onClick={() => setRole(opt.value)}
                          >
                            <span className="text-[12.5px] font-medium text-(--biu-color-text)">{opt.label}</span>
                            <span className="mt-0.5 text-[10.5px] leading-tight text-(--biu-color-text-subtle)">
                              {opt.desc}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  </div>

                  <input
                    type="text"
                    value={decisionNote}
                    disabled={busy}
                    placeholder={t('notices.approval.decisionNotePlaceholder')}
                    data-testid="notice-approval-note"
                    onChange={(e) => setDecisionNote(e.target.value)}
                    className="h-8 w-full rounded-lg border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-2.5 text-[12.5px] text-(--biu-color-text) outline-none placeholder:text-(--biu-color-text-subtle) focus:border-(--biu-color-text-muted)"
                  />
                </>
              ) : (
                <div
                  data-testid="notice-approval-result"
                  className="flex items-center gap-2 rounded-xl border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-3 py-2.5 text-[12.5px] text-(--biu-color-text)"
                >
                  {status === 'approved' ? (
                    <CheckCircleIcon className="size-4 shrink-0 text-emerald-500" />
                  ) : (
                    <XCircleIcon className="size-4 shrink-0 text-(--biu-color-text-subtle)" />
                  )}
                  <span>
                    {status === 'approved'
                      ? t('notices.approval.approvedResult', { role: roleLabels[grantedRole ?? payload.requestedRole] })
                      : status === 'rejected'
                        ? t('notices.approval.rejectedResult')
                        : t('notices.approval.cancelledResult')}
                    {handledByName ? t('notices.approval.handledBy', { name: handledByName }) : ''}
                  </span>
                </div>
              )}

              {error ? (
                <div data-testid="notice-approval-error" className="text-[12px] text-(--biu-color-danger)">
                  {error}
                </div>
              ) : null}
            </>
          )}
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-(--biu-color-border) px-4 py-3">
          {!loading && payload && status === 'pending' ? (
            <>
              <button
                type="button"
                disabled={busy}
                data-testid="notice-approval-reject"
                className="h-8 cursor-pointer rounded-lg border border-(--biu-color-border) bg-transparent px-3 text-[12.5px] font-medium text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-hover) disabled:opacity-50"
                onClick={() => void submitDecision('reject')}
              >
                {t('notices.approval.reject')}
              </button>
              <button
                type="button"
                disabled={busy}
                data-testid="notice-approval-approve"
                className="h-8 cursor-pointer rounded-lg border-0 bg-(--biu-color-emphasis) px-3.5 text-[12.5px] font-medium text-(--biu-color-on-emphasis) transition-opacity hover:opacity-90 disabled:opacity-50"
                onClick={() => void submitDecision('approve')}
              >
                {busy ? t('notices.approval.processing') : t('notices.approval.approveWithRole', { role: roleLabels[role] })}
              </button>
            </>
          ) : (
            <button
              type="button"
              data-testid="notice-approval-done"
              className="h-8 cursor-pointer rounded-lg border border-(--biu-color-border) bg-(--biu-color-bg-muted) px-3.5 text-[12.5px] font-medium text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-hover)"
              onClick={onClose}
            >
              {t('notices.approval.close')}
            </button>
          )}
        </footer>
    </HeadlessDialog>
  )
}
