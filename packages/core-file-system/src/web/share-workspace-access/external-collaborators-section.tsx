import { useT } from '@biu/public-i18n/react'
import { LinkIcon, XMarkIcon } from '@heroicons/react/24/outline'
import { FS_NAMESPACE } from '../locales/index.ts'
import {
  ShareSelect,
  localizedRoleActionLabel,
  renderShareAvatar,
  type ShareRole,
  type ShareSelectOption,
} from '../share-controls.tsx'
import type { AccessPerson, AccessPolicy } from './types-and-helpers.ts'

export function ExternalCollaboratorsSection({
  externalPeople,
  canManage,
  policy,
  effectiveRoleOptions,
  email,
  onEmailChange,
  externalRole,
  onExternalRoleChange,
  guestUrl,
  guestCopied,
  onGrant,
  onRevoke,
  onCreateGuestLink,
}: {
  externalPeople: AccessPerson[]
  canManage: boolean
  policy: AccessPolicy
  effectiveRoleOptions: ReadonlyArray<ShareSelectOption<ShareRole>>
  email: string
  onEmailChange: (next: string) => void
  externalRole: ShareRole
  onExternalRoleChange: (next: ShareRole) => void
  guestUrl: string
  guestCopied: boolean
  onGrant: (
    input: { email?: string; memberViewId?: string; channelId?: string },
    collaboratorKind?: 'internal' | 'external',
    nextRole?: string,
  ) => void
  onRevoke: (subjectType: 'account' | 'member_view' | 'channel', subjectId: string) => void
  onCreateGuestLink: () => void
}) {
  const t = useT(FS_NAMESPACE)
  const externalCount = externalPeople.length

  return (
    <section className="fsdb-share-collab-section is-external">
      <div className="fsdb-share-section-head">
        <h3>{t('share.access.externalSectionTitle')}</h3>
        {externalCount > 0 ? <span className="fsdb-share-section-count">{externalCount}</span> : null}
      </div>
      <ul className="fsdb-share-collaborators">
        {externalPeople.map((row) => {
          const canEdit = Boolean(row.email && row.canEdit !== false)
          const canRevoke = row.canRevoke !== false
          return (
            <li key={row.id}>
              {renderShareAvatar(row.id || row.name, row.avatar, { extraClass: 'is-external' })}
              <span className="fsdb-share-collaborator-copy">
                <strong>{row.name}</strong>
                {row.email ? <em>{row.email}</em> : null}
              </span>
              {canEdit ? (
                <ShareSelect
                  inline
                  value={row.role as ShareRole}
                  options={effectiveRoleOptions}
                  ariaLabel={t('share.access.adjustRoleAria', { name: row.name })}
                  placement="bottom-end"
                  minMenuWidth={208}
                  onChange={(next) => {
                    if (next !== row.role) onGrant({ email: row.email }, 'external', next)
                  }}
                />
              ) : (
                <span className="fsdb-share-collaborator-role">{localizedRoleActionLabel(row.role, t)}</span>
              )}
              {canRevoke ? (
                <button
                  type="button"
                  className="fsdb-share-remove"
                  title={t('share.access.removeCollaboratorTitle')}
                  aria-label={t('share.access.removeSubjectAria', { name: row.name })}
                  onClick={() => onRevoke('account', row.id)}
                >
                  <XMarkIcon aria-hidden className="size-3.5" />
                </button>
              ) : null}
            </li>
          )
        })}
        {!externalCount ? <li className="is-empty">{t('share.access.externalEmpty')}</li> : null}
      </ul>
      {canManage ? (
        policy.allowExternalShare ? (
          <>
            <div className="fsdb-share-invite-row">
              <input
                className="fsdb-share-link-field"
                type="email"
                value={email}
                placeholder={t('share.access.externalEmailPlaceholder')}
                data-testid="fsdb-share-member-email"
                onChange={(event) => onEmailChange(event.target.value)}
              />
              <ShareSelect
                value={externalRole}
                options={effectiveRoleOptions}
                ariaLabel={t('share.access.externalRoleAria')}
                placement="bottom-end"
                minMenuWidth={208}
                onChange={onExternalRoleChange}
              />
              <button
                type="button"
                className="fsdb-share-publish"
                disabled={!email.trim()}
                onClick={() => onGrant({ email: email.trim() }, 'external', externalRole)}
              >
                {t('share.access.add')}
              </button>
            </div>
            <div className="fsdb-share-guest-row" data-testid="fsdb-share-guest">
              <span className="fsdb-share-guest-info">
                <span className="fsdb-share-guest-icon" aria-hidden>
                  <LinkIcon className="size-3.5" />
                </span>
                <span>
                  <strong>{t('share.access.guestTitle')}</strong>
                  <em>{guestUrl ? t('share.access.guestExpires') : t('share.access.guestDesc')}</em>
                </span>
              </span>
              <button type="button" onClick={onCreateGuestLink}>
                {guestCopied
                  ? t('share.popover.copied')
                  : guestUrl
                    ? t('share.access.guestRegenerate')
                    : t('share.access.guestGenerate')}
              </button>
            </div>
          </>
        ) : (
          <p className="fsdb-share-copy-note" data-testid="fsdb-share-external-disabled">
            {t('share.access.externalDisabled')}
          </p>
        )
      ) : null}
    </section>
  )
}
