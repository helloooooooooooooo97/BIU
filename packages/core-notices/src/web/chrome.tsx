import { useState } from 'react'
import { useT } from '@biu/public-i18n/react'
import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent } from '@biu/web-client/app-events'
import type { FsContentProps } from '@biu/type-file-system/ui'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import { NOTICES_I18N_NS, tNotices } from './locales/index.ts'

export type NoticeFileCard = {
  name: string
  href: string
  image: boolean
}

export type AccessRequestNoticePayload = {
  type: 'access-request'
  requestId: string
  collection: string
  recordId: string
  recordTitle: string
  requesterId: string
  requesterName: string
  requesterEmail: string
  requesterMemberKind?: 'member' | 'external' | 'guest'
  requestedRole: 'viewer' | 'commenter' | 'editor' | 'manager'
  note: string
  status: 'pending' | 'approved' | 'rejected' | 'cancelled'
  grantedRole?: 'viewer' | 'commenter' | 'editor' | 'manager'
  handledByName?: string
  decisionNote?: string
}

const ROLE_LABEL_KEYS: Record<string, string> = {
  viewer: 'role.viewer',
  commenter: 'role.commenter',
  editor: 'role.editor',
  manager: 'role.manager',
}

export function noticeFiles(value: unknown): NoticeFileCard[] {
  if (!Array.isArray(value)) return []
  const files: NoticeFileCard[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const name = String(row.name ?? '').trim()
    const href = String(row.href ?? '').trim()
    if (!name || !href) continue
    files.push({ name, href, image: row.image === true })
  }
  return files
}

export function parseAccessRequestNotice(value: unknown): AccessRequestNoticePayload | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  if (row.type !== 'access-request') return null
  const requestId = String(row.requestId ?? '').trim()
  const collection = String(row.collection ?? '').trim()
  const recordId = String(row.recordId ?? '').trim()
  if (!requestId || !collection || !recordId) return null
  const requestedRole =
    row.requestedRole === 'manager' || row.requestedRole === 'editor' || row.requestedRole === 'commenter'
      ? row.requestedRole
      : 'viewer'
  const status =
    row.status === 'approved' || row.status === 'rejected' || row.status === 'cancelled' ? row.status : 'pending'
  const grantedRole =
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
    requesterName: String(row.requesterName ?? '').trim() || tNotices('fallback.member'),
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

async function postNoticeAccessDecision(
  requestId: string,
  decision: 'approve' | 'reject',
  role: 'viewer' | 'commenter' | 'editor' | 'manager',
): Promise<
  | {
      ok: true
      request?: {
        status?: 'approved' | 'rejected'
        grantedRole?: 'viewer' | 'commenter' | 'editor' | 'manager'
        handledByName?: string
      }
    }
  | { ok: false; error: string }
> {
  try {
    const res = await apiFetch(`/api/account/access-requests/${encodeURIComponent(requestId)}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        decision,
        ...(decision === 'approve' ? { grantedRole: role } : {}),
      }),
    })
    const data = (await res.json().catch(() => ({}))) as {
      error?: string
      request?: {
        status?: 'approved' | 'rejected'
        grantedRole?: 'viewer' | 'commenter' | 'editor' | 'manager'
        handledByName?: string
      }
    }
    if (!res.ok) return { ok: false, error: data.error || tNotices('error.decideFailed') }
    return { ok: true, request: data.request }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : tNotices('error.decideFailed') }
  }
}

function AccessRequestNoticeCard({ payload }: { payload: AccessRequestNoticePayload }) {
  const t = useT(NOTICES_I18N_NS)
  const [role, setRole] = useState<'viewer' | 'commenter' | 'editor' | 'manager'>(payload.requestedRole)
  const [status, setStatus] = useState(payload.status)
  const [grantedRole, setGrantedRole] = useState(payload.grantedRole)
  const [handledByName, setHandledByName] = useState(payload.handledByName)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const roleChoices: Array<'viewer' | 'commenter' | 'editor' | 'manager'> =
    payload.collection === '/agents' ? ['viewer', 'editor', 'manager'] : ['viewer', 'commenter', 'editor', 'manager']
  const roleLabel = (key: string) => (ROLE_LABEL_KEYS[key] ? t(ROLE_LABEL_KEYS[key]) : key)

  async function decide(decision: 'approve' | 'reject') {
    if (busy) return
    setBusy(true)
    setError('')
    const result = await postNoticeAccessDecision(payload.requestId, decision, role)
    if (result.ok) {
      setStatus(result.request?.status ?? (decision === 'approve' ? 'approved' : 'rejected'))
      if (result.request?.grantedRole) setGrantedRole(result.request.grantedRole)
      if (result.request?.handledByName) setHandledByName(result.request.handledByName)
      emitAppEvent('fsdb:change')
      emitAppEvent('biu:notices-change')
    } else {
      setError(result.error)
    }
    setBusy(false)
  }

  return (
    <div
      data-testid="notice-access-request-card"
      style={{
        display: 'grid',
        gap: 10,
        padding: 14,
        borderRadius: 10,
        border: 'var(--biu-stroke-width) solid var(--biu-color-border)',
        background: 'var(--biu-color-surface)',
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, fontSize: 13 }}>
        <strong>{payload.requesterName}</strong>
        {payload.requesterEmail ? (
          <span style={{ color: 'var(--biu-color-text-muted)' }}>({payload.requesterEmail})</span>
        ) : null}
        {payload.requesterMemberKind && payload.requesterMemberKind !== 'member' ? (
          <span style={{ fontSize: 11, padding: '1px 6px', borderRadius: 999, border: 'var(--biu-stroke-width) solid var(--biu-color-border)' }}>
            {payload.requesterMemberKind === 'guest' ? t('memberKind.guest') : t('memberKind.external')}
          </span>
        ) : null}
        <span>{t('accessRequest.requesting')}</span>
        <strong>{t('accessRequest.titleQuote', { title: payload.recordTitle })}</strong>
        <span>{t('accessRequest.permissionSuffix', { role: roleLabel(payload.requestedRole) })}</span>
      </div>
      {payload.note ? (
        <div style={{ fontSize: 12, color: 'var(--biu-color-text-muted)', lineHeight: 1.5 }}>
          {t('accessRequest.note', { note: payload.note })}
        </div>
      ) : null}
      {status === 'pending' ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          <select
            aria-label={t('accessRequest.grantRoleAria')}
            value={role}
            disabled={busy}
            onChange={(e) => setRole(e.target.value as 'viewer' | 'commenter' | 'editor' | 'manager')}
            style={{
              height: 30,
              padding: '0 8px',
              borderRadius: 6,
              border: 'var(--biu-stroke-width) solid var(--biu-color-border)',
              background: 'var(--biu-color-bg)',
              color: 'inherit',
              fontSize: 12,
            }}
          >
            {roleChoices.map((opt) => (
              <option key={opt} value={opt}>
                {roleLabel(opt)}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={busy}
            data-testid="notice-access-request-approve"
            onClick={() => void decide('approve')}
            style={{
              height: 30,
              padding: '0 12px',
              borderRadius: 6,
              border: 'none',
              background: 'var(--biu-color-emphasis)',
              color: '#fff',
              fontSize: 12,
              cursor: busy ? 'wait' : 'pointer',
            }}
          >
            {t('accessRequest.approve')}
          </button>
          <button
            type="button"
            disabled={busy}
            data-testid="notice-access-request-reject"
            onClick={() => void decide('reject')}
            style={{
              height: 30,
              padding: '0 12px',
              borderRadius: 6,
              border: 'var(--biu-stroke-width) solid var(--biu-color-border)',
              background: 'transparent',
              color: 'inherit',
              fontSize: 12,
              cursor: busy ? 'wait' : 'pointer',
            }}
          >
            {t('accessRequest.reject')}
          </button>
        </div>
      ) : (
        <div data-testid="notice-access-request-status" style={{ fontSize: 12, color: 'var(--biu-color-text-muted)' }}>
          {status === 'approved'
            ? t('accessRequest.statusApproved', { role: roleLabel(grantedRole ?? payload.requestedRole) })
            : status === 'rejected'
              ? t('accessRequest.statusRejected')
              : t('accessRequest.statusCancelled')}
          {handledByName ? t('accessRequest.handledBy', { name: handledByName }) : ''}
        </div>
      )}
      {error ? <div style={{ fontSize: 12, color: 'var(--biu-color-danger)' }}>{error}</div> : null}
    </div>
  )
}

function NoticeContent({ value }: FsContentProps) {
  const accessReq = parseAccessRequestNotice(value)
  if (accessReq) return <AccessRequestNoticeCard key={`${accessReq.requestId}:${accessReq.status}`} payload={accessReq} />
  const files = noticeFiles(value)
  if (!files.length) return null
  return (
    <ul className="notice-files" data-testid="notice-files">
      {files.map((file) => (
        <li key={file.href} className="notice-file">
          {file.image ? <img className="notice-file-img" src={file.href} alt="" /> : null}
          <a className="notice-file-name" href={file.href} target="_blank" rel="noreferrer">
            {file.name}
          </a>
        </li>
      ))}
    </ul>
  )
}

export const noticesChrome: CollectionChrome = {
  Content: NoticeContent,
}
