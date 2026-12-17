import { useT } from '@biu/public-i18n/react'
import type { AccessRequestItem, AccessRequestRole } from '../authz-api.ts'
import { FS_NAMESPACE } from '../locales/index.ts'
import {
  ShareSelect,
  localizedRoleActionLabel,
  renderShareAvatar,
  type ShareRole,
  type ShareSelectOption,
} from '../share-controls.tsx'

export function PendingRequestsCard({
  pendingRequests,
  requestRoles,
  requestBusyId,
  effectiveRoleOptions,
  onChangeRequestRole,
  onApprove,
  onReject,
}: {
  pendingRequests: AccessRequestItem[]
  requestRoles: Record<string, AccessRequestRole>
  requestBusyId: string
  effectiveRoleOptions: ReadonlyArray<ShareSelectOption<ShareRole>>
  onChangeRequestRole: (requestId: string, role: AccessRequestRole) => void
  onApprove: (req: AccessRequestItem, grantedRole: AccessRequestRole) => Promise<void>
  onReject: (req: AccessRequestItem) => Promise<void>
}) {
  const t = useT(FS_NAMESPACE)
  if (!pendingRequests.length) return null

  const roleOpts = effectiveRoleOptions.filter(
    (opt): opt is { value: AccessRequestRole; label: string; hint?: string } =>
      opt.value === 'viewer' || opt.value === 'commenter' || opt.value === 'editor' || opt.value === 'manager',
  )

  return (
    <div
      data-testid="fsdb-share-pending-requests"
      style={{
        display: 'grid',
        gap: 8,
        marginTop: 8,
        padding: 10,
        borderRadius: 8,
        border: 'var(--biu-stroke-width) solid var(--biu-color-border)',
        background: 'var(--biu-color-surface)',
      }}
    >
      <div style={{ fontSize: 12, fontWeight: 600 }}>
        {t('share.access.pendingRequestsTitle', { count: pendingRequests.length })}
      </div>
      {pendingRequests.map((req) => {
        const chosenRole = requestRoles[req.id] ?? req.requestedRole
        const busy = requestBusyId === req.id
        return (
          <div
            key={req.id}
            data-testid="fsdb-share-pending-request-row"
            style={{ display: 'grid', gap: 6, fontSize: 12 }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                {renderShareAvatar(req.requesterId || req.requesterName, req.requesterAvatar, {
                  extraClass: 'is-sm',
                  size: 22,
                })}
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  <strong>{req.requesterName}</strong>
                  {t('share.access.requestedRoleSuffix', { role: localizedRoleActionLabel(req.requestedRole, t) })}
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                <ShareSelect
                  inline
                  value={chosenRole}
                  options={roleOpts}
                  ariaLabel={t('share.access.adjustRequestRoleAria', { name: req.requesterName })}
                  placement="bottom-end"
                  minMenuWidth={170}
                  onChange={(next) => {
                    if (next === 'viewer' || next === 'commenter' || next === 'editor' || next === 'manager') {
                      onChangeRequestRole(req.id, next)
                    }
                  }}
                />
                <button
                  type="button"
                  disabled={busy}
                  data-testid="fsdb-share-request-approve"
                  onClick={() => void onApprove(req, chosenRole)}
                  style={{
                    height: 24,
                    padding: '0 8px',
                    borderRadius: 6,
                    border: 'none',
                    background: 'var(--biu-color-emphasis)',
                    color: '#fff',
                    fontSize: 11,
                    cursor: busy ? 'wait' : 'pointer',
                  }}
                >
                  {t('share.access.approve')}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  data-testid="fsdb-share-request-reject"
                  onClick={() => void onReject(req)}
                  style={{
                    height: 24,
                    padding: '0 8px',
                    borderRadius: 6,
                    border: 'var(--biu-stroke-width) solid var(--biu-color-border)',
                    background: 'transparent',
                    color: 'inherit',
                    fontSize: 11,
                    cursor: busy ? 'wait' : 'pointer',
                  }}
                >
                  {t('share.access.reject')}
                </button>
              </div>
            </div>
            {req.note ? (
              <div style={{ color: 'var(--biu-color-text-muted)', paddingLeft: 28 }}>
                {t('share.access.requestNote', { note: req.note })}
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
