import { useEffect, useRef, useState } from 'react'
import { useLocale, useT } from '@biu/public-i18n/react'
import { runWithFinally } from '@biu/web-client/async-utils'
import { copyTextToClipboard } from '@biu/biu-ui/clipboard'
import {
  applyBatchPermissions,
  createGuestInvite,
  decideAccessRequest,
  grantRecordAccess,
  patchRecordAccess,
  resolveMemberView,
  revokeRecordAccess,
  type AccessRequestItem,
  type AccessRequestRole,
} from '../authz-api.ts'
import { FSDB_SHARES_CHANGE_EVENT, emitFsdbEvent } from '../fsdb-events.ts'
import { FS_NAMESPACE } from '../locales/index.ts'
import { notifyViewShareChanged } from '../share-controls.tsx'
import {
  buildEffectiveMemberDefaultRoleOptions,
  buildEffectiveRoleOptions,
  buildInheritedEntries,
  filterMatchingTargets,
  type MemberDefaultRole,
  type SelectedInviteTarget,
} from './types-and-helpers.ts'
import { useWorkspaceAccessData } from './use-workspace-access-data.ts'

export function useWorkspaceAccessController(collection: string, recordId: string) {
  const locale = useLocale()
  const t = useT(FS_NAMESPACE)
  const data = useWorkspaceAccessData(collection, recordId)

  const [email, setEmail] = useState('')
  const [statusNotice, setStatusNotice] = useState('')
  const [memberQuery, setMemberQuery] = useState('')
  const [selectedTarget, setSelectedTarget] = useState<SelectedInviteTarget | null>(null)
  const [memberPickerOpen, setMemberPickerOpen] = useState(false)
  const [guestUrl, setGuestUrl] = useState('')
  const [guestCopied, setGuestCopied] = useState(false)
  const [inheritanceBusy, setInheritanceBusy] = useState(false)
  const [requestBusyId, setRequestBusyId] = useState('')
  const [error, setError] = useState('')
  const guestCopiedTimerRef = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (guestCopiedTimerRef.current != null) window.clearTimeout(guestCopiedTimerRef.current)
    },
    [],
  )

  function grant(
    input: { email?: string; memberViewId?: string; channelId?: string },
    collaboratorKind: 'internal' | 'external' = 'internal',
    nextRole?: string,
  ) {
    setError('')
    setStatusNotice('')
    return grantRecordAccess({
      collection,
      recordId,
      role: nextRole ?? data.role,
      ...(input.email ? { collaboratorKind } : {}),
      ...input,
    })
      .then(() => {
        if (!nextRole) {
          setEmail('')
          setMemberQuery('')
          setSelectedTarget(null)
          setMemberPickerOpen(false)
        }
        emitFsdbEvent(FSDB_SHARES_CHANGE_EVENT)
        notifyViewShareChanged(collection, recordId)
        return data.load()
      })
      .catch((err) => setError(err instanceof Error ? err.message : t('share.access.grantFailed')))
  }

  async function grantUnlockedMemberViewSnapshot(viewId: string, viewName: string) {
    setError('')
    setStatusNotice('')
    await resolveMemberView<{ id: string; name?: string }>(viewId)
      .then(async (resolved) => {
        const matched = (resolved.members ?? []).filter(
          (m) => m.id && m.id !== data.ownerId && m.id !== data.currentAccountId,
        )
        if (!matched.length) {
          setError(t('share.access.viewNoOtherMembers', { name: viewName }))
          return
        }
        await applyBatchPermissions({
          collection,
          recordIds: [recordId],
          mode: 'grant',
          role: data.role,
          subjects: matched.map((m) => ({ type: 'account', id: m.id })),
        })
        setMemberQuery('')
        setSelectedTarget(null)
        setMemberPickerOpen(false)
        setStatusNotice(t('share.access.viewExpandedNotice', { name: viewName, count: matched.length }))
        emitFsdbEvent(FSDB_SHARES_CHANGE_EVENT)
        notifyViewShareChanged(collection, recordId)
        await data.load()
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : t('share.access.expandFailed'))
      })
  }

  async function revoke(subjectType: 'account' | 'member_view' | 'channel', subjectId: string) {
    setError('')
    setStatusNotice('')
    await revokeRecordAccess({
      collection,
      recordId,
      subjectType,
      subjectId,
    })
      .then(async () => {
        emitFsdbEvent(FSDB_SHARES_CHANGE_EVENT)
        notifyViewShareChanged(collection, recordId)
        await data.load()
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : t('share.access.revokeFailed'))
      })
  }

  async function updateGeneralAccess(
    nextAccessMode: 'private' | 'members',
    nextMemberDefaultRole?: MemberDefaultRole,
  ) {
    if (!recordId) return
    const wasInheriting = data.inheritance.mode === 'inherit'
    setError('')
    setStatusNotice('')
    setInheritanceBusy(true)
    await runWithFinally(
      () =>
        patchRecordAccess({
          collection,
          recordId,
          accessMode: nextAccessMode,
          ...(nextAccessMode === 'members'
            ? { memberDefaultRole: nextMemberDefaultRole ?? data.memberDefaultRole }
            : {}),
        })
          .then(async () => {
            if (wasInheriting) {
              setStatusNotice(t('share.access.generalAccessSwitchedNotice'))
            }
            emitFsdbEvent(FSDB_SHARES_CHANGE_EVENT)
            notifyViewShareChanged(collection, recordId)
            await data.load()
          })
          .catch((err) => {
            setError(err instanceof Error ? err.message : t('share.access.generalAccessFailed'))
          }),
      () => setInheritanceBusy(false),
    )
  }

  async function toggleInheritance(on: boolean) {
    if (!recordId) return
    setError('')
    setInheritanceBusy(true)
    await runWithFinally(
      () =>
        patchRecordAccess({
          collection,
          recordId,
          inheritanceMode: on ? 'inherit' : 'custom',
        })
          .then(async () => {
            emitFsdbEvent(FSDB_SHARES_CHANGE_EVENT)
            notifyViewShareChanged(collection, recordId)
            await data.load()
          })
          .catch((err) => {
            setError(err instanceof Error ? err.message : t('share.popover.toggleInheritFailed'))
          }),
      () => setInheritanceBusy(false),
    )
  }

  async function createGuestLink() {
    setError('')
    await createGuestInvite({
      collection,
      recordId,
      role: data.role === 'editor' ? 'editor' : 'viewer',
      expiresInHours: 24,
    })
      .then(async (invite) => {
        const url = invite.url ? String(invite.url) : new URL(invite.path, window.location.origin).toString()
        setGuestUrl(url)
        const ok = await copyTextToClipboard(url)
        if (ok) {
          setGuestCopied(true)
          if (guestCopiedTimerRef.current != null) window.clearTimeout(guestCopiedTimerRef.current)
          guestCopiedTimerRef.current = window.setTimeout(() => {
            guestCopiedTimerRef.current = null
            setGuestCopied(false)
          }, 1600)
        }
        emitFsdbEvent(FSDB_SHARES_CHANGE_EVENT)
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : t('share.access.guestLinkFailed'))
      })
  }

  function changeRequestRole(requestId: string, nextRole: AccessRequestRole) {
    data.setRequestRoles((prev) => ({ ...prev, [requestId]: nextRole }))
  }

  async function approveRequest(req: AccessRequestItem, grantedRole: AccessRequestRole) {
    setRequestBusyId(req.id)
    setError('')
    await runWithFinally(
      async () => {
        try {
          await decideAccessRequest(req.id, { decision: 'approve', grantedRole })
          data.setPendingRequests((prev) => prev.filter((item) => item.id !== req.id))
          setStatusNotice(t('share.access.approveNotice', { name: req.requesterName }))
          emitFsdbEvent(FSDB_SHARES_CHANGE_EVENT)
          await data.load()
        } catch (err) {
          setError(err instanceof Error ? err.message : t('share.access.decisionFailed'))
        }
      },
      () => setRequestBusyId(''),
    )
  }

  async function rejectRequest(req: AccessRequestItem) {
    setRequestBusyId(req.id)
    setError('')
    await runWithFinally(
      async () => {
        try {
          await decideAccessRequest(req.id, { decision: 'reject' })
          data.setPendingRequests((prev) => prev.filter((item) => item.id !== req.id))
          setStatusNotice(t('share.access.rejectNotice', { name: req.requesterName }))
        } catch (err) {
          setError(err instanceof Error ? err.message : t('share.access.decisionFailed'))
        }
      },
      () => setRequestBusyId(''),
    )
  }

  const effectiveRoleOptions = buildEffectiveRoleOptions(
    data.isAgentCollection,
    data.resourceRoleKeys,
    data.policy,
    t,
  )
  const effectiveMemberDefaultRoleOptions = buildEffectiveMemberDefaultRoleOptions(
    data.isAgentCollection,
    data.resourceRoleKeys,
    data.policy,
    t,
  )
  const internalPeople = data.people.filter((row) => row.memberKind === 'member')
  const externalPeople = data.people.filter((row) => row.memberKind === 'external' || row.memberKind === 'guest')
  const { matchingChannels, matchingMemberViews, matchingMembers } = filterMatchingTargets({
    memberQuery,
    locale,
    ownerId: data.ownerId,
    people: data.people,
    memberViews: data.memberViews,
    channels: data.channels,
    availableChannels: data.availableChannels,
    availableMemberViews: data.availableMemberViews,
    workspaceMembers: data.workspaceMembers,
  })
  const isMembersOpen = data.accessMode === 'members' || (data.accessMode === 'inherit' && data.scope === 'workspace')
  const inheritedEntries = buildInheritedEntries(data.inheritance, t)

  return {
    email,
    setEmail,
    scope: data.scope,
    hasExternalCollaborator: data.hasExternalCollaborator,
    memberDefaultRole: data.memberDefaultRole,
    currentAccountId: data.currentAccountId,
    canManage: data.canManage,
    statusNotice,
    memberViews: data.memberViews,
    channels: data.channels,
    memberQuery,
    setMemberQuery,
    selectedTarget,
    setSelectedTarget,
    memberPickerOpen,
    setMemberPickerOpen,
    isAgentCollection: data.isAgentCollection,
    resourceRoleKind: data.resourceRoleKind,
    resourceRoleKeys: data.resourceRoleKeys,
    policy: data.policy,
    role: data.role,
    setRole: data.setRole,
    externalRole: data.externalRole,
    setExternalRole: data.setExternalRole,
    guestUrl,
    guestCopied,
    inheritance: data.inheritance,
    inheritanceBusy,
    pendingRequests: data.pendingRequests,
    requestRoles: data.requestRoles,
    requestBusyId,
    error,
    effectiveRoleOptions,
    effectiveMemberDefaultRoleOptions,
    internalPeople,
    externalPeople,
    matchingChannels,
    matchingMemberViews,
    matchingMembers,
    isMembersOpen,
    inheritedEntries,
    grant,
    grantUnlockedMemberViewSnapshot,
    revoke,
    updateGeneralAccess,
    toggleInheritance,
    createGuestLink,
    changeRequestRole,
    approveRequest,
    rejectRequest,
  }
}
