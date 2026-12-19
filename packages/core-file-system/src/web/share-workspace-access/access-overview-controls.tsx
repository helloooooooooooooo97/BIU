import { useT } from '@biu/public-i18n/react'
import { ChatBubbleLeftRightIcon, LockClosedIcon, UserGroupIcon } from '@heroicons/react/24/outline'
import { FS_NAMESPACE } from '../locales/index.ts'
import {
  ShareSelect,
  ShareToggle,
  localizedRoleActionLabel,
  renderShareAvatar,
  type ShareSelectOption,
} from '../share-controls.tsx'
import { ScopeMark } from '../share-scope-label.tsx'
import type {
  AccessPolicy,
  AccessScope,
  InheritanceState,
  InheritedRow,
  MemberDefaultRole,
  ResourceRoleKeySet,
  ResourceRoleKind,
} from './types-and-helpers.ts'

export function AccessSummaryHeader({
  scope,
  hasExternalCollaborator,
  isAgentCollection,
  resourceRoleKind,
  resourceRoleKeys,
  statusNotice,
}: {
  scope: AccessScope
  hasExternalCollaborator: boolean
  isAgentCollection: boolean
  resourceRoleKind: ResourceRoleKind | null
  resourceRoleKeys: ResourceRoleKeySet | null
  statusNotice: string
}) {
  const t = useT(FS_NAMESPACE)
  return (
    <>
      <div className="fsdb-share-collab-summary">
        <span>{t('share.access.visibilityScope')}</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <strong className={`fsdb-share-scope is-${scope}`} data-testid="fsdb-share-scope">
            <ScopeMark scope={scope} />
          </strong>
          {hasExternalCollaborator ? (
            <span
              data-testid="fsdb-share-external-pill"
              style={{
                fontSize: 11,
                padding: '1px 6px',
                borderRadius: 999,
                border: 'var(--biu-stroke-width) solid var(--biu-color-border)',
                color: 'var(--biu-color-text-muted)',
              }}
            >
              {t('share.access.hasExternalPill')}
            </span>
          ) : null}
        </div>
      </div>
      {isAgentCollection ? (
        <div
          style={{ fontSize: 12, color: 'var(--biu-color-text-muted)', marginTop: 4, lineHeight: 1.5 }}
          data-testid="fsdb-share-agent-roles-hint"
        >
          {t('share.access.agentRolesLead')}
          <strong>{t('share.role.viewer')}</strong>
          {t('share.access.agentRolesViewer')}
          <strong>{t('share.role.editor')}</strong>
          {t('share.access.agentRolesEditor')}
        </div>
      ) : null}
      {resourceRoleKind && resourceRoleKeys ? (
        <div
          style={{ fontSize: 12, color: 'var(--biu-color-text-muted)', marginTop: 4, lineHeight: 1.5 }}
          data-testid={`fsdb-share-${resourceRoleKind}-roles-hint`}
        >
          {t(resourceRoleKeys.rolesLead)}
          <strong>{t('share.role.viewer')}</strong>
          {t(resourceRoleKeys.rolesViewer)}
          <strong>{t('share.role.editor')}</strong>
          {t(resourceRoleKeys.rolesEditor)}
          <strong>{t('share.role.manager')}</strong>
          {t(resourceRoleKeys.rolesManager)}
        </div>
      ) : null}
      {statusNotice ? (
        <div
          style={{ fontSize: 12, color: 'var(--biu-color-emphasis)', marginTop: 4 }}
          data-testid="fsdb-share-status-notice"
        >
          {statusNotice}
        </div>
      ) : null}
    </>
  )
}

export function GeneralAccessRow({
  isMembersOpen,
  isAgentCollection,
  policy,
  memberDefaultRole,
  effectiveMemberDefaultRoleOptions,
  onUpdateGeneralAccess,
}: {
  isMembersOpen: boolean
  isAgentCollection: boolean
  policy: AccessPolicy
  memberDefaultRole: MemberDefaultRole
  effectiveMemberDefaultRoleOptions: ReadonlyArray<ShareSelectOption<MemberDefaultRole>>
  onUpdateGeneralAccess: (nextAccessMode: 'private' | 'members', nextMemberDefaultRole?: MemberDefaultRole) => void
}) {
  const t = useT(FS_NAMESPACE)
  return (
    <div className="fsdb-share-inherit-row" data-testid="fsdb-share-general-access">
      <span>
        <strong>{t('share.access.generalAccessTitle')}</strong>
        <em>
          {isMembersOpen
            ? t('share.access.generalAccessMembersDesc')
            : t('share.access.generalAccessPrivateDesc')}
        </em>
      </span>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <ShareSelect
          inline
          value={isMembersOpen ? 'members' : 'private'}
          options={[
            {
              value: 'private',
              label: t('share.access.generalAccessPrivateLabel'),
              hint: t('share.access.generalAccessPrivateHint'),
            },
            {
              value: 'members',
              label: t('share.access.generalAccessMembersLabel'),
              hint: t('share.access.generalAccessMembersHint'),
            },
          ]}
          ariaLabel={t('share.access.generalAccessScopeAria')}
          placement="bottom-end"
          minMenuWidth={180}
          onChange={(next) => {
            if (next === 'members' || next === 'private') {
              onUpdateGeneralAccess(next)
            }
          }}
        />
        {isMembersOpen ? (
          <ShareSelect
            inline
            value={isAgentCollection && !policy.allowAgentEditShare ? 'viewer' : memberDefaultRole}
            options={effectiveMemberDefaultRoleOptions}
            ariaLabel={t('share.access.generalAccessDefaultRoleAria')}
            placement="bottom-end"
            minMenuWidth={190}
            onChange={(next) => {
              if (next === 'viewer' || next === 'editor') {
                onUpdateGeneralAccess('members', next)
              }
            }}
          />
        ) : null}
      </div>
    </div>
  )
}

export function InheritanceToggleRow({
  inheritance,
  inheritanceBusy,
  onToggleInheritance,
}: {
  inheritance: InheritanceState
  inheritanceBusy: boolean
  onToggleInheritance: (on: boolean) => void
}) {
  const t = useT(FS_NAMESPACE)
  if (!inheritance.hasParent) return null
  return (
    <div className="fsdb-share-inherit-row" data-testid="fsdb-share-inherit">
      <span>
        <strong>{t('share.popover.inheritTitle')}</strong>
        <em>
          {inheritance.mode === 'inherit'
            ? inheritance.parentTitle
              ? t('share.access.inheritActiveWithParent', { parent: inheritance.parentTitle })
              : t('share.access.inheritActiveFallback')
            : t('share.access.inheritBroken')}
        </em>
      </span>
      <ShareToggle
        on={inheritance.mode === 'inherit'}
        disabled={inheritanceBusy}
        label={t('share.popover.inheritTitle')}
        testId="fsdb-share-inherit-toggle"
        onChange={onToggleInheritance}
      />
    </div>
  )
}

export function InheritedCollaboratorsSection({ inheritedEntries }: { inheritedEntries: InheritedRow[] }) {
  const t = useT(FS_NAMESPACE)
  if (!inheritedEntries.length) return null
  return (
    <section className="fsdb-share-collab-section is-inherited" data-testid="fsdb-share-inherited">
      <div className="fsdb-share-section-head">
        <h3>{t('share.access.inheritedSectionTitle')}</h3>
        <span className="fsdb-share-section-count">{inheritedEntries.length}</span>
      </div>
      <ul className="fsdb-share-collaborators">
        {inheritedEntries.map((row) => (
          <li key={row.key} className="is-inherited">
            {row.kind === 'workspace_members' ? (
              <span className="fsdb-share-avatar is-view" aria-hidden>
                <UserGroupIcon className="size-3.5" />
              </span>
            ) : row.kind === 'member_view' ? (
              <span className="fsdb-share-avatar is-view" aria-hidden>
                <LockClosedIcon className="size-3.5" />
              </span>
            ) : row.kind === 'channel' ? (
              <span className="fsdb-share-avatar is-view" aria-hidden>
                <ChatBubbleLeftRightIcon className="size-3.5" />
              </span>
            ) : (
              renderShareAvatar(row.id || row.name, row.avatar, {
                extraClass: row.memberKind !== 'member' ? 'is-external' : '',
              })
            )}
            <span className="fsdb-share-collaborator-copy">
              <strong>{row.name}</strong>
              <em>
                {row.kind === 'workspace_members'
                  ? t('share.access.inheritedWorkspaceSource', { source: row.sourceTitle })
                  : row.kind === 'member_view'
                    ? t('share.access.inheritedViewSource', { source: row.sourceTitle })
                    : row.kind === 'channel'
                      ? t('share.access.inheritedChannelSource', { source: row.sourceTitle })
                      : row.memberKind === 'member'
                        ? t('share.access.inheritedMemberSource', { source: row.sourceTitle })
                        : t('share.access.inheritedExternalSource', { source: row.sourceTitle })}
              </em>
            </span>
            <span className="fsdb-share-collaborator-role">{localizedRoleActionLabel(row.role, t)}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}
