import { useEffect, useState } from 'react'
import {
  fetchAccessRequests,
  fetchMemberViews,
  fetchRecordAccess,
  type AccessRequestItem,
  type AccessRequestRole,
  type AuthzChannelSummary,
} from '../authz-api.ts'
import { WORKSPACE_MEMBERS_COLLECTION_PATH } from '../database-path.ts'
import { listCollection } from '../db-client.ts'
import type { ShareRole } from '../share-controls.tsx'
import {
  RESOURCE_ROLE_KEYS,
  resourceRoleKindForCollection,
  type AccessChannel,
  type AccessMemberView,
  type AccessMode,
  type AccessPerson,
  type AccessPolicy,
  type AccessScope,
  type AvailableMemberView,
  type InheritanceState,
  type MemberDefaultRole,
  type RecordAccessResponse,
  type WorkspaceMemberOption,
} from './types-and-helpers.ts'

export function useWorkspaceAccessData(collection: string, recordId: string) {
  const [scope, setScope] = useState<AccessScope>('personal')
  const [hasExternalCollaborator, setHasExternalCollaborator] = useState(false)
  const [accessMode, setAccessMode] = useState<AccessMode>('private')
  const [memberDefaultRole, setMemberDefaultRole] = useState<MemberDefaultRole>('viewer')
  const [ownerId, setOwnerId] = useState('')
  const [currentAccountId, setCurrentAccountId] = useState('')
  const [canManage, setCanManage] = useState(true)
  const [people, setPeople] = useState<AccessPerson[]>([])
  const [memberViews, setMemberViews] = useState<AccessMemberView[]>([])
  const [channels, setChannels] = useState<AccessChannel[]>([])
  const [availableMemberViews, setAvailableMemberViews] = useState<AvailableMemberView[]>([])
  const [availableChannels, setAvailableChannels] = useState<AuthzChannelSummary[]>([])
  const [workspaceMembers, setWorkspaceMembers] = useState<WorkspaceMemberOption[]>([])

  const isAgentCollection = collection === '/agents'
  const resourceRoleKind = resourceRoleKindForCollection(collection)
  const resourceRoleKeys = resourceRoleKind ? RESOURCE_ROLE_KEYS[resourceRoleKind] : null

  const [policy, setPolicy] = useState<AccessPolicy>({
    allowExternalShare: true,
    allowAgentEditShare: true,
  })
  const [role, setRole] = useState<ShareRole>(isAgentCollection ? 'viewer' : 'editor')
  const [externalRole, setExternalRole] = useState<ShareRole>(isAgentCollection ? 'viewer' : 'editor')
  const [inheritance, setInheritance] = useState<InheritanceState>({
    mode: 'custom',
    hasParent: false,
    ancestors: [],
  })
  const [pendingRequests, setPendingRequests] = useState<AccessRequestItem[]>([])
  const [requestRoles, setRequestRoles] = useState<Record<string, AccessRequestRole>>({})

  async function load(isCancelled?: () => boolean) {
    const data = await fetchRecordAccess<RecordAccessResponse>(collection, recordId)
    if (isCancelled?.()) return
    setScope(data.scope ?? 'personal')
    setHasExternalCollaborator(Boolean(data.hasExternalCollaborator))
    setAccessMode(data.accessMode ?? (data.scope === 'workspace' ? 'members' : 'private'))
    setMemberDefaultRole(data.memberDefaultRole === 'editor' ? 'editor' : 'viewer')
    setOwnerId(data.ownerId ?? '')
    setCurrentAccountId(data.currentAccountId ?? '')
    setCanManage(data.canManage !== false)
    setPeople(data.people ?? [])
    setMemberViews(data.memberViews ?? [])
    setChannels(data.channels ?? [])
    if (data.canManage !== false) {
      void fetchAccessRequests({ scope: 'inbox', status: 'pending', collection, recordId })
        .then((res) => {
          if (isCancelled?.()) return
          const items = res.items ?? []
          setPendingRequests(items)
          setRequestRoles((prev) => {
            const next = { ...prev }
            for (const item of items) {
              if (!next[item.id]) next[item.id] = item.requestedRole
            }
            return next
          })
        })
        .catch(() => {
          if (!isCancelled?.()) setPendingRequests([])
        })
    } else {
      setPendingRequests([])
    }
    if (data.policy) {
      const nextPolicy = {
        allowExternalShare: data.policy.allowExternalShare !== false,
        allowAgentEditShare: data.policy.allowAgentEditShare !== false,
      }
      setPolicy(nextPolicy)
      if (isAgentCollection) {
        setRole((prev) =>
          prev === 'editor' && !nextPolicy.allowAgentEditShare ? 'viewer' : prev === 'manager' ? 'viewer' : prev,
        )
        setExternalRole((prev) =>
          prev === 'editor' && !nextPolicy.allowAgentEditShare ? 'viewer' : prev === 'manager' ? 'viewer' : prev,
        )
      }
    }
    setInheritance({
      mode: data.inheritance?.mode === 'inherit' ? 'inherit' : 'custom',
      hasParent: Boolean(data.inheritance?.hasParent),
      parentTitle: data.inheritance?.parent?.title,
      ancestors: Array.isArray(data.inheritance?.ancestors) ? data.inheritance!.ancestors : [],
    })
  }

  useEffect(() => {
    let cancelled = false
    const isCancelled = () => cancelled
    void load(isCancelled).catch((err) => {
      if (cancelled) return
      console.warn('[share-popover] load grants failed', collection, err)
      setPeople([])
    })
    void fetchMemberViews()
      .then((res) => {
        if (cancelled) return
        setAvailableMemberViews(Array.isArray(res.views) ? res.views : [])
        setAvailableChannels(Array.isArray(res.channels) ? res.channels : [])
      })
      .catch((err) => {
        if (cancelled) return
        console.warn('[share-popover] load member views failed', err)
        setAvailableMemberViews([])
        setAvailableChannels([])
      })
    void listCollection({
      path: WORKSPACE_MEMBERS_COLLECTION_PATH,
      limit: 200,
      columns: ['title', 'name', 'avatar', 'email', 'role', 'membershipKind'],
    })
      .then((page) => {
        if (cancelled) return
        setWorkspaceMembers(
          page.items.flatMap((row) => {
            const id = String(row.id ?? '').trim()
            const rowEmail = String(row.email ?? '').trim()
            if (!id || !rowEmail || row.membershipKind !== 'member') return []
            const avatar = typeof row.avatar === 'string' ? row.avatar.trim() : ''
            return [
              {
                id,
                email: rowEmail,
                name: String(row.title ?? '').trim() || String(row.name ?? '').trim() || rowEmail,
                ...(avatar ? { avatar } : {}),
                role: String(row.role ?? ''),
              },
            ]
          }),
        )
      })
      .catch((err) => {
        if (cancelled) return
        console.warn('[share-popover] load workspace members failed', err)
        setWorkspaceMembers([])
      })
    return () => {
      cancelled = true
    }
  }, [collection, recordId])

  return {
    scope,
    hasExternalCollaborator,
    accessMode,
    memberDefaultRole,
    ownerId,
    currentAccountId,
    canManage,
    people,
    memberViews,
    channels,
    availableMemberViews,
    availableChannels,
    workspaceMembers,
    isAgentCollection,
    resourceRoleKind,
    resourceRoleKeys,
    policy,
    role,
    setRole,
    externalRole,
    setExternalRole,
    inheritance,
    pendingRequests,
    setPendingRequests,
    requestRoles,
    setRequestRoles,
    load,
  }
}
