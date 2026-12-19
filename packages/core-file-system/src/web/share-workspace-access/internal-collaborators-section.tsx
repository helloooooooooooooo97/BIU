import { useEffect, useRef } from 'react'
import { useLocale, useT } from '@biu/public-i18n/react'
import { ChatBubbleLeftRightIcon, LockClosedIcon, UserGroupIcon, XMarkIcon } from '@heroicons/react/24/outline'
import { localizeDefaultRecordTitle, localizeSeededViewName } from '../../shared/locales/index.ts'
import type { AuthzChannelSummary } from '../authz-api.ts'
import { WORKSPACE_MEMBERS_COLLECTION_PATH } from '../database-path.ts'
import { FS_NAMESPACE } from '../locales/index.ts'
import {
  ShareSelect,
  localizedRoleActionLabel,
  renderShareAvatar,
  type ShareRole,
  type ShareSelectOption,
} from '../share-controls.tsx'
import type {
  AccessChannel,
  AccessMemberView,
  AccessPerson,
  AvailableMemberView,
  SelectedInviteTarget,
  WorkspaceMemberOption,
} from './types-and-helpers.ts'

export function InternalCollaboratorsSection({
  internalPeople,
  memberViews,
  channels,
  currentAccountId,
  canManage,
  effectiveRoleOptions,
  role,
  onRoleChange,
  memberQuery,
  onMemberQueryChange,
  selectedTarget,
  onSelectedTargetChange,
  memberPickerOpen,
  onMemberPickerOpenChange,
  matchingChannels,
  matchingMemberViews,
  matchingMembers,
  onGrant,
  onGrantUnlockedMemberViewSnapshot,
  onRevoke,
}: {
  internalPeople: AccessPerson[]
  memberViews: AccessMemberView[]
  channels: AccessChannel[]
  currentAccountId: string
  canManage: boolean
  effectiveRoleOptions: ReadonlyArray<ShareSelectOption<ShareRole>>
  role: ShareRole
  onRoleChange: (next: ShareRole) => void
  memberQuery: string
  onMemberQueryChange: (next: string) => void
  selectedTarget: SelectedInviteTarget | null
  onSelectedTargetChange: (next: SelectedInviteTarget | null) => void
  memberPickerOpen: boolean
  onMemberPickerOpenChange: (open: boolean) => void
  matchingChannels: AuthzChannelSummary[]
  matchingMemberViews: AvailableMemberView[]
  matchingMembers: WorkspaceMemberOption[]
  onGrant: (
    input: { email?: string; memberViewId?: string; channelId?: string },
    collaboratorKind?: 'internal' | 'external',
    nextRole?: string,
  ) => void
  onGrantUnlockedMemberViewSnapshot: (viewId: string, viewName: string) => void
  onRevoke: (subjectType: 'account' | 'member_view' | 'channel', subjectId: string) => void
}) {
  const locale = useLocale()
  const t = useT(FS_NAMESPACE)
  const memberPickerBlurTimerRef = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (memberPickerBlurTimerRef.current != null) window.clearTimeout(memberPickerBlurTimerRef.current)
    },
    [],
  )

  const internalCount = internalPeople.length + memberViews.length + channels.length

  return (
    <section className="fsdb-share-collab-section">
      <div className="fsdb-share-section-head">
        <h3>{t('share.access.internalSectionTitle')}</h3>
        {internalCount > 0 ? <span className="fsdb-share-section-count">{internalCount}</span> : null}
      </div>
      <ul className="fsdb-share-collaborators">
        {internalPeople.map((row) => {
          const isSelf = Boolean(currentAccountId && row.id === currentAccountId)
          const canEdit = Boolean(row.email && row.role !== 'owner' && !isSelf && row.canEdit !== false)
          const canRevoke = Boolean(row.role !== 'owner' && !isSelf && row.canRevoke !== false)
          return (
            <li key={row.id}>
              {renderShareAvatar(row.id || row.name, row.avatar)}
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
                    if (next !== row.role) {
                      onGrant({ email: row.email }, 'internal', next)
                    }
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
        {memberViews.map((row) => {
          const canEdit = canManage && row.canEdit !== false
          const canRevoke = canManage && row.canRevoke !== false
          const displayName = localizeSeededViewName(row.name, WORKSPACE_MEMBERS_COLLECTION_PATH, row.id, locale)
          return (
            <li key={`member_view:${row.id}`}>
              <span className="fsdb-share-avatar is-view" aria-hidden>
                <LockClosedIcon className="size-3.5" />
              </span>
              <span className="fsdb-share-collaborator-copy">
                <strong>{displayName}</strong>
                <em>{t('share.access.lockedViewMeta')}</em>
              </span>
              {canEdit ? (
                <ShareSelect
                  inline
                  value={(row.role || 'editor') as ShareRole}
                  options={effectiveRoleOptions}
                  ariaLabel={t('share.access.adjustRoleAria', { name: displayName })}
                  placement="bottom-end"
                  minMenuWidth={208}
                  onChange={(next) => {
                    if (next !== row.role) {
                      onGrant({ memberViewId: row.id }, 'internal', next)
                    }
                  }}
                />
              ) : (
                <span className="fsdb-share-collaborator-role">{localizedRoleActionLabel(row.role, t)}</span>
              )}
              {canRevoke ? (
                <button
                  type="button"
                  className="fsdb-share-remove"
                  title={t('share.access.removeViewTitle')}
                  aria-label={t('share.access.removeSubjectAria', { name: displayName })}
                  onClick={() => onRevoke('member_view', row.id)}
                >
                  <XMarkIcon aria-hidden className="size-3.5" />
                </button>
              ) : null}
            </li>
          )
        })}
        {channels.map((row) => {
          const canEdit = canManage && row.canEdit !== false
          const canRevoke = canManage && row.canRevoke !== false
          const displayName = localizeDefaultRecordTitle(row.name, locale)
          return (
            <li key={`channel:${row.id}`}>
              <span className="fsdb-share-avatar is-view" aria-hidden>
                <ChatBubbleLeftRightIcon className="size-3.5" />
              </span>
              <span className="fsdb-share-collaborator-copy">
                <strong>{displayName}</strong>
                <em>{t('share.access.channelMeta')}</em>
              </span>
              {canEdit ? (
                <ShareSelect
                  inline
                  value={(row.role || 'editor') as ShareRole}
                  options={effectiveRoleOptions}
                  ariaLabel={t('share.access.adjustRoleAria', { name: displayName })}
                  placement="bottom-end"
                  minMenuWidth={208}
                  onChange={(next) => {
                    if (next !== row.role) {
                      onGrant({ channelId: row.id }, 'internal', next)
                    }
                  }}
                />
              ) : (
                <span className="fsdb-share-collaborator-role">{localizedRoleActionLabel(row.role, t)}</span>
              )}
              {canRevoke ? (
                <button
                  type="button"
                  className="fsdb-share-remove"
                  title={t('share.access.removeChannelTitle')}
                  aria-label={t('share.access.removeSubjectAria', { name: displayName })}
                  onClick={() => onRevoke('channel', row.id)}
                >
                  <XMarkIcon aria-hidden className="size-3.5" />
                </button>
              ) : null}
            </li>
          )
        })}
        {!internalCount ? <li className="is-empty">{t('share.access.internalEmpty')}</li> : null}
      </ul>
      {canManage ? (
        <div className="fsdb-share-invite-row">
          <div className="fsdb-share-member-picker">
            <input
              className="fsdb-share-link-field"
              type="search"
              role="combobox"
              aria-label={t('share.access.searchPlaceholder')}
              aria-expanded={memberPickerOpen}
              aria-controls="fsdb-share-member-options"
              autoComplete="off"
              value={memberQuery}
              placeholder={t('share.access.searchPlaceholder')}
              data-testid="fsdb-share-member-search"
              onFocus={() => onMemberPickerOpenChange(true)}
              onBlur={() => {
                if (memberPickerBlurTimerRef.current != null) window.clearTimeout(memberPickerBlurTimerRef.current)
                memberPickerBlurTimerRef.current = window.setTimeout(() => {
                  memberPickerBlurTimerRef.current = null
                  onMemberPickerOpenChange(false)
                }, 120)
              }}
              onChange={(event) => {
                onMemberQueryChange(event.target.value)
                onSelectedTargetChange(null)
                onMemberPickerOpenChange(true)
              }}
            />
            {memberPickerOpen ? (
              <div className="fsdb-share-member-options" id="fsdb-share-member-options" role="listbox">
                {matchingChannels.map((row) => {
                  const displayName = localizeDefaultRecordTitle(row.name, locale)
                  return (
                    <button
                      type="button"
                      role="option"
                      aria-selected={selectedTarget?.kind === 'channel' && selectedTarget.id === row.id}
                      data-testid="fsdb-share-channel-option"
                      key={`channel:${row.id}`}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        onSelectedTargetChange({
                          kind: 'channel',
                          id: row.id,
                          name: displayName,
                          memberCount: row.memberCount,
                        })
                        onMemberQueryChange(displayName)
                        onMemberPickerOpenChange(false)
                      }}
                    >
                      <span className="fsdb-share-avatar is-view is-sm" aria-hidden>
                        <ChatBubbleLeftRightIcon className="size-3.5" />
                      </span>
                      <span className="fsdb-share-member-option-copy">
                        <strong>{displayName}</strong>
                        <em>{t('share.access.channelOptionMeta', { count: row.memberCount })}</em>
                      </span>
                    </button>
                  )
                })}
                {matchingMemberViews.map((row) => {
                  const displayName = localizeSeededViewName(row.name, WORKSPACE_MEMBERS_COLLECTION_PATH, row.id, locale)
                  return (
                    <button
                      type="button"
                      role="option"
                      aria-selected={selectedTarget?.kind === 'member_view' && selectedTarget.id === row.id}
                      data-testid="fsdb-share-member-view-option"
                      key={`member_view:${row.id}`}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        onSelectedTargetChange({
                          kind: 'member_view',
                          id: row.id,
                          name: displayName,
                          isLocked: row.isLocked,
                          memberCount: row.memberCount,
                        })
                        onMemberQueryChange(displayName)
                        onMemberPickerOpenChange(false)
                      }}
                    >
                      <span className="fsdb-share-avatar is-view is-sm" aria-hidden>
                        {row.isLocked ? <LockClosedIcon className="size-3.5" /> : <UserGroupIcon className="size-3.5" />}
                      </span>
                      <span className="fsdb-share-member-option-copy">
                        <strong>{displayName}</strong>
                        <em>
                          {row.isLocked
                            ? t('share.access.lockedViewOptionMeta', { count: row.memberCount })
                            : t('share.access.unlockedViewOptionMeta', { count: row.memberCount })}
                        </em>
                      </span>
                    </button>
                  )
                })}
                {matchingMembers.map((row) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={selectedTarget?.kind === 'member' && selectedTarget.id === row.id}
                    key={`member:${row.id}`}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      onSelectedTargetChange({ kind: 'member', id: row.id, email: row.email, name: row.name })
                      onMemberQueryChange(row.name)
                      onMemberPickerOpenChange(false)
                    }}
                  >
                    {renderShareAvatar(row.id || row.name, row.avatar, { extraClass: 'is-sm', size: 26 })}
                    <span className="fsdb-share-member-option-copy">
                      <strong>{row.name}</strong>
                      <em>{row.email}</em>
                    </span>
                  </button>
                ))}
                {!matchingChannels.length && !matchingMemberViews.length && !matchingMembers.length ? (
                  <p>{t('share.access.noSearchMatches')}</p>
                ) : null}
              </div>
            ) : null}
          </div>
          <ShareSelect
            value={role}
            options={effectiveRoleOptions}
            ariaLabel={t('share.access.roleAria')}
            placement="bottom-end"
            minMenuWidth={208}
            onChange={onRoleChange}
          />
          <button
            type="button"
            className="fsdb-share-publish"
            disabled={!selectedTarget}
            data-testid="fsdb-share-member-add"
            onClick={() => {
              if (!selectedTarget) return
              if (selectedTarget.kind === 'channel') {
                onGrant({ channelId: selectedTarget.id }, 'internal')
              } else if (selectedTarget.kind === 'member_view') {
                if (selectedTarget.isLocked) onGrant({ memberViewId: selectedTarget.id }, 'internal')
                else onGrantUnlockedMemberViewSnapshot(selectedTarget.id, selectedTarget.name)
              } else {
                onGrant({ email: selectedTarget.email }, 'internal')
              }
            }}
          >
            {t('share.access.add')}
          </button>
        </div>
      ) : null}
    </section>
  )
}
