import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  CheckCircleIcon,
  DocumentTextIcon,
  ShieldCheckIcon,
  XCircleIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import { emitAppEvent } from '@biu/biu-ui/app-events'
import { apiFetch } from '@biu/biu-ui/api-client'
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

const ROLE_OPTIONS: Array<{ value: ApprovalRole; label: string; desc: string }> = [
  { value: 'editor', label: '可编辑', desc: '默认 · 查看、评论并修改正文' },
  { value: 'manager', label: '可管理', desc: '查看、编辑并管理分享与权限' },
  { value: 'commenter', label: '可评论', desc: '可查看并发表评论' },
  { value: 'viewer', label: '可查看', desc: '仅可浏览内容' },
]

const ROLE_LABEL: Record<ApprovalRole, string> = {
  manager: '可管理',
  editor: '可编辑',
  commenter: '可评论',
  viewer: '可查看',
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
    requesterName: String(row.requesterName ?? '').trim() || '成员',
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
      request?: {
        status?: ApprovalStatus
        grantedRole?: ApprovalRole
        handledByName?: string
      }
    }
    if (!res.ok) return { ok: false, error: data.error || '审批提交失败' }
    return { ok: true, request: data.request }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '审批提交失败' }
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
        if (!res.ok) throw new Error('无法读取审批详情')
        const body = (await res.json()) as { value?: unknown }
        const parsed = parseApprovalNoticePayload(body.value)
        if (!parsed) {
          // 非审批申请负载（例如历史审批结果通知）点击后自动标为已读，避免一直卡在未读收件箱
          void markNoticeRead(noticeId).then(() => {
            emitAppEvent('biu:notices-change')
            onResolved?.()
          })
          throw new Error('该通知暂不支持弹窗审批')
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
        setLoadError(err instanceof Error ? err.message : '加载审批通知失败')
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [noticeId])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [busy, onClose])

  const roleChoices =
    payload?.collection === '/agents'
      ? ROLE_OPTIONS.filter((opt) => opt.value !== 'commenter')
      : ROLE_OPTIONS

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

  const content = (
    <div
      data-testid="notice-approval-modal-backdrop"
      className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="权限审批"
        data-testid="notice-approval-modal"
        className="flex w-full max-w-[440px] flex-col overflow-hidden rounded-2xl border border-(--biu-color-border) bg-(--biu-color-bg-popover) shadow-2xl"
      >
        <header className="flex items-center justify-between gap-2 border-b border-(--biu-color-border) px-4 py-3">
          <div className="flex items-center gap-2">
            <ShieldCheckIcon className="size-4 text-(--biu-color-icon)" aria-hidden />
            <h2 className="m-0 text-[14px] font-semibold text-(--biu-color-text)">权限审批</h2>
          </div>
          <button
            type="button"
            disabled={busy}
            aria-label="关闭审批弹窗"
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
              正在加载审批信息…
            </div>
          ) : loadError || !payload ? (
            <div className="flex flex-col gap-2 py-2 text-[13px]">
              {noticeTitle ? (
                <div className="font-medium text-(--biu-color-text)">{noticeTitle}</div>
              ) : null}
              {noticeBody ? (
                <div className="text-(--biu-color-text-muted)">{noticeBody}</div>
              ) : null}
              <div className="text-[12px] text-(--biu-color-danger)">{loadError || '无法解析审批内容'}</div>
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
                      {payload.requesterMemberKind === 'guest' ? '访客' : '外部协作者'}
                    </span>
                  ) : null}
                </div>

                <div className="flex items-center justify-between gap-2 text-[12.5px] text-(--biu-color-text-muted)">
                  <span className="truncate">
                    申请「<strong className="font-medium text-(--biu-color-text)">{payload.recordTitle}</strong>」的{' '}
                    <span className="font-medium text-(--biu-color-text)">
                      {ROLE_LABEL[payload.requestedRole]}
                    </span>{' '}
                    权限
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
                    查看原页
                  </button>
                </div>

                {payload.note ? (
                  <div className="border-t border-(--biu-color-border) pt-2 text-[12px] text-(--biu-color-text-muted)">
                    申请留言：{payload.note}
                  </div>
                ) : null}
              </div>

              {status === 'pending' ? (
                <>
                  <div className="flex flex-col gap-1.5">
                    <div className="text-[12px] font-medium text-(--biu-color-text-muted)">授予权限级别</div>
                    <div className="grid grid-cols-2 gap-1.5" role="radiogroup" aria-label="授予权限级别">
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
                    placeholder="审批备注（可选）"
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
                      ? `已同意申请（授予${ROLE_LABEL[grantedRole ?? payload.requestedRole]}权限）`
                      : status === 'rejected'
                        ? '已拒绝该权限申请'
                        : '申请人已撤回'}
                    {handledByName ? ` · 处理人：${handledByName}` : ''}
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
                拒绝
              </button>
              <button
                type="button"
                disabled={busy}
                data-testid="notice-approval-approve"
                className="h-8 cursor-pointer rounded-lg border-0 bg-(--biu-color-emphasis) px-3.5 text-[12.5px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                onClick={() => void submitDecision('approve')}
              >
                {busy ? '处理中…' : `同意（${ROLE_LABEL[role]}）`}
              </button>
            </>
          ) : (
            <button
              type="button"
              data-testid="notice-approval-done"
              className="h-8 cursor-pointer rounded-lg border border-(--biu-color-border) bg-(--biu-color-bg-muted) px-3.5 text-[12.5px] font-medium text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-hover)"
              onClick={onClose}
            >
              关闭
            </button>
          )}
        </footer>
      </div>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content
}
