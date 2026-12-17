import {
  AccessSummaryHeader,
  GeneralAccessRow,
  InheritanceToggleRow,
  InheritedCollaboratorsSection,
} from './share-workspace-access/access-overview-controls.tsx'
import { ExternalCollaboratorsSection } from './share-workspace-access/external-collaborators-section.tsx'
import { InternalCollaboratorsSection } from './share-workspace-access/internal-collaborators-section.tsx'
import { PendingRequestsCard } from './share-workspace-access/pending-requests-card.tsx'
import { useWorkspaceAccessController } from './share-workspace-access/use-workspace-access-controller.ts'

export function WorkspaceAccess({
  collection,
  recordId,
}: {
  collection: string
  recordId: string
}) {
  const ctrl = useWorkspaceAccessController(collection, recordId)

  return (
    <div className="fsdb-share-link-section" data-testid="fsdb-share-members">
      <AccessSummaryHeader
        scope={ctrl.scope}
        hasExternalCollaborator={ctrl.hasExternalCollaborator}
        isAgentCollection={ctrl.isAgentCollection}
        resourceRoleKind={ctrl.resourceRoleKind}
        resourceRoleKeys={ctrl.resourceRoleKeys}
        statusNotice={ctrl.statusNotice}
      />
      {ctrl.canManage ? (
        <PendingRequestsCard
          pendingRequests={ctrl.pendingRequests}
          requestRoles={ctrl.requestRoles}
          requestBusyId={ctrl.requestBusyId}
          effectiveRoleOptions={ctrl.effectiveRoleOptions}
          onChangeRequestRole={ctrl.changeRequestRole}
          onApprove={ctrl.approveRequest}
          onReject={ctrl.rejectRequest}
        />
      ) : null}
      {ctrl.canManage ? (
        <GeneralAccessRow
          isMembersOpen={ctrl.isMembersOpen}
          isAgentCollection={ctrl.isAgentCollection}
          policy={ctrl.policy}
          memberDefaultRole={ctrl.memberDefaultRole}
          effectiveMemberDefaultRoleOptions={ctrl.effectiveMemberDefaultRoleOptions}
          onUpdateGeneralAccess={(nextMode, nextRole) => void ctrl.updateGeneralAccess(nextMode, nextRole)}
        />
      ) : null}
      <InheritanceToggleRow
        inheritance={ctrl.inheritance}
        inheritanceBusy={ctrl.inheritanceBusy}
        onToggleInheritance={(on) => void ctrl.toggleInheritance(on)}
      />
      <InheritedCollaboratorsSection inheritedEntries={ctrl.inheritedEntries} />
      <InternalCollaboratorsSection
        internalPeople={ctrl.internalPeople}
        memberViews={ctrl.memberViews}
        channels={ctrl.channels}
        currentAccountId={ctrl.currentAccountId}
        canManage={ctrl.canManage}
        effectiveRoleOptions={ctrl.effectiveRoleOptions}
        role={ctrl.role}
        onRoleChange={ctrl.setRole}
        memberQuery={ctrl.memberQuery}
        onMemberQueryChange={ctrl.setMemberQuery}
        selectedTarget={ctrl.selectedTarget}
        onSelectedTargetChange={ctrl.setSelectedTarget}
        memberPickerOpen={ctrl.memberPickerOpen}
        onMemberPickerOpenChange={ctrl.setMemberPickerOpen}
        matchingChannels={ctrl.matchingChannels}
        matchingMemberViews={ctrl.matchingMemberViews}
        matchingMembers={ctrl.matchingMembers}
        onGrant={(input, kind, nextRole) => void ctrl.grant(input, kind, nextRole)}
        onGrantUnlockedMemberViewSnapshot={(id, name) => void ctrl.grantUnlockedMemberViewSnapshot(id, name)}
        onRevoke={(subjectType, subjectId) => void ctrl.revoke(subjectType, subjectId)}
      />
      <ExternalCollaboratorsSection
        externalPeople={ctrl.externalPeople}
        canManage={ctrl.canManage}
        policy={ctrl.policy}
        effectiveRoleOptions={ctrl.effectiveRoleOptions}
        email={ctrl.email}
        onEmailChange={ctrl.setEmail}
        externalRole={ctrl.externalRole}
        onExternalRoleChange={ctrl.setExternalRole}
        guestUrl={ctrl.guestUrl}
        guestCopied={ctrl.guestCopied}
        onGrant={(input, kind, nextRole) => void ctrl.grant(input, kind, nextRole)}
        onRevoke={(subjectType, subjectId) => void ctrl.revoke(subjectType, subjectId)}
        onCreateGuestLink={() => void ctrl.createGuestLink()}
      />
      {ctrl.error ? <p className="fsdb-share-error is-inline">{ctrl.error}</p> : null}
    </div>
  )
}
