import { useEffect, useRef, useState } from 'react'
import { useLocale, useT } from '@biu/public-i18n/react'
import { localizeDefaultRecordTitle, localizeSeededViewName } from '../shared/locales/index.ts'
import { runWithFinally } from '@biu/web-client/async-utils'
import { copyTextToClipboard } from '@biu/biu-ui/clipboard'
import { ChatBubbleLeftRightIcon, LinkIcon, LockClosedIcon, UserGroupIcon, XMarkIcon } from '@heroicons/react/16/solid'
import {
  applyBatchPermissions,
  createGuestInvite,
  decideAccessRequest,
  fetchAccessRequests,
  fetchMemberViews,
  fetchRecordAccess,
  grantRecordAccess,
  patchRecordAccess,
  resolveMemberView,
  revokeRecordAccess,
  type AccessRequestItem,
  type AccessRequestRole,
  type AuthzChannelSummary,
} from './authz-api.ts'
import { WORKSPACE_MEMBERS_COLLECTION_PATH } from './database-path.ts'
import { listCollection } from './db-client.ts'
import { FSDB_SHARES_CHANGE_EVENT, emitFsdbEvent } from './fsdb-events.ts'
import { FS_NAMESPACE } from './locales/index.ts'
import {
  ShareSelect,
  ShareToggle,
  getMemberDefaultRoleOptions,
  getRoleOptions,
  localizedRoleActionLabel,
  notifyViewShareChanged,
  renderShareAvatar,
  type ShareRole,
} from './share-controls.tsx'
import { ScopeMark } from './share-scope-label.tsx'

type AccessPerson = {
  id: string
  name: string
  avatar?: string
  email: string
  role: string
  memberKind: 'member' | 'external' | 'guest'
  canEdit?: boolean
  canRevoke?: boolean
}

type AccessMemberView = {
  id: string
  name: string
  role: string
  canEdit?: boolean
  canRevoke?: boolean
}

type AccessChannel = {
  id: string
  name: string
  role: string
  memberCount?: number
  canEdit?: boolean
  canRevoke?: boolean
}

type InheritedAncestor = {
  collection: string
  recordId: string
  title?: string
  scope?: 'personal' | 'workspace' | 'shared'
  memberDefaultRole?: 'viewer' | 'editor'
  ownerId?: string
  people?: Array<Omit<AccessPerson, 'canEdit' | 'canRevoke'>>
  memberViews?: Array<Omit<AccessMemberView, 'canEdit' | 'canRevoke'>>
  channels?: Array<Omit<AccessChannel, 'canEdit' | 'canRevoke'>>
}

const RESOURCE_ROLE_KEYS = {
  plugin: {
    viewer: 'share.access.pluginViewerHint',
    commenter: 'share.access.pluginCommenterHint',
    editor: 'share.access.pluginEditorHint',
    manager: 'share.access.pluginManagerHint',
    defaultViewer: 'share.access.pluginDefaultViewerHint',
    defaultEditor: 'share.access.pluginDefaultEditorHint',
    rolesLead: 'share.access.pluginRolesLead',
    rolesViewer: 'share.access.pluginRolesViewer',
    rolesEditor: 'share.access.pluginRolesEditor',
    rolesManager: 'share.access.pluginRolesManager',
  },
  mcp: {
    viewer: 'share.access.mcpViewerHint',
    commenter: 'share.access.mcpCommenterHint',
    editor: 'share.access.mcpEditorHint',
    manager: 'share.access.mcpManagerHint',
    defaultViewer: 'share.access.mcpDefaultViewerHint',
    defaultEditor: 'share.access.mcpDefaultEditorHint',
    rolesLead: 'share.access.mcpRolesLead',
    rolesViewer: 'share.access.mcpRolesViewer',
    rolesEditor: 'share.access.mcpRolesEditor',
    rolesManager: 'share.access.mcpRolesManager',
  },
  skill: {
    viewer: 'share.access.skillViewerHint',
    commenter: 'share.access.skillCommenterHint',
    editor: 'share.access.skillEditorHint',
    manager: 'share.access.skillManagerHint',
    defaultViewer: 'share.access.skillDefaultViewerHint',
    defaultEditor: 'share.access.skillDefaultEditorHint',
    rolesLead: 'share.access.skillRolesLead',
    rolesViewer: 'share.access.skillRolesViewer',
    rolesEditor: 'share.access.skillRolesEditor',
    rolesManager: 'share.access.skillRolesManager',
  },
} as const

type ResourceRoleKind = keyof typeof RESOURCE_ROLE_KEYS

function resourceRoleKindForCollection(collection: string): ResourceRoleKind | null {
  if (collection === '/plugins') return 'plugin'
  if (collection === '/mcp') return 'mcp'
  if (collection === '/skills') return 'skill'
  return null
}

export function WorkspaceAccess({
  collection,
  recordId,
}: {
  collection: string
  recordId: string
}) {
  const locale = useLocale()
  const t = useT(FS_NAMESPACE)
  const [email, setEmail] = useState('')
  const [scope, setScope] = useState<'personal' | 'workspace' | 'shared'>('personal')
  const [hasExternalCollaborator, setHasExternalCollaborator] = useState(false)
  const [accessMode, setAccessMode] = useState<'inherit' | 'private' | 'members'>('private')
  const [memberDefaultRole, setMemberDefaultRole] = useState<'viewer' | 'editor'>('viewer')
  const [ownerId, setOwnerId] = useState('')
  const [currentAccountId, setCurrentAccountId] = useState('')
  const [canManage, setCanManage] = useState(true)
  const [statusNotice, setStatusNotice] = useState('')
  const [people, setPeople] = useState<AccessPerson[]>([])
  const [memberViews, setMemberViews] = useState<AccessMemberView[]>([])
  const [channels, setChannels] = useState<AccessChannel[]>([])
  const [availableMemberViews, setAvailableMemberViews] = useState<Array<{
    id: string
    name: string
    isLocked: boolean
    memberCount: number
  }>>([])
  const [availableChannels, setAvailableChannels] = useState<AuthzChannelSummary[]>([])
  const [workspaceMembers, setWorkspaceMembers] = useState<Array<{
    id: string
    name: string
    avatar?: string
    email: string
    role: string
  }>>([])
  const [memberQuery, setMemberQuery] = useState('')
  const [selectedTarget, setSelectedTarget] = useState<
    | { kind: 'member'; id: string; email: string; name: string }
    | { kind: 'member_view'; id: string; name: string; isLocked: boolean; memberCount: number }
    | { kind: 'channel'; id: string; name: string; memberCount: number }
    | null
  >(null)
  const [memberPickerOpen, setMemberPickerOpen] = useState(false)
  const isAgentCollection = collection === '/agents'
  const resourceRoleKind = resourceRoleKindForCollection(collection)
  const resourceRoleKeys = resourceRoleKind ? RESOURCE_ROLE_KEYS[resourceRoleKind] : null
  const [policy, setPolicy] = useState<{
    allowExternalShare: boolean
    allowAgentEditShare: boolean
  }>({
    allowExternalShare: true,
    allowAgentEditShare: true,
  })
  const agentRoleOptions: ReadonlyArray<{ value: ShareRole; label: string; hint: string }> = [
    { value: 'viewer', label: t('share.role.viewer'), hint: t('share.access.agentViewerHint') },
    ...(policy.allowAgentEditShare
      ? [{ value: 'editor' as ShareRole, label: t('share.role.editor'), hint: t('share.access.agentEditorHint') }]
      : []),
  ]
  const effectiveRoleOptions: ReadonlyArray<{ value: ShareRole; label: string; hint?: string }> = isAgentCollection
    ? agentRoleOptions
    : resourceRoleKeys
      ? [
          { value: 'viewer', label: t('share.role.viewer'), hint: t(resourceRoleKeys.viewer) },
          { value: 'commenter', label: t('share.role.commenter'), hint: t(resourceRoleKeys.commenter) },
          { value: 'editor', label: t('share.role.editor'), hint: t(resourceRoleKeys.editor) },
          { value: 'manager', label: t('share.role.manager'), hint: t(resourceRoleKeys.manager) },
        ]
      : getRoleOptions(t)
  const effectiveMemberDefaultRoleOptions = isAgentCollection
    ? [
        { value: 'viewer' as const, label: t('share.role.viewer'), hint: t('share.access.agentViewerHint') },
        ...(policy.allowAgentEditShare
          ? [{ value: 'editor' as const, label: t('share.role.editor'), hint: t('share.access.agentEditorHint') }]
          : []),
      ]
    : resourceRoleKeys
      ? [
          { value: 'viewer' as const, label: t('share.role.viewer'), hint: t(resourceRoleKeys.defaultViewer) },
          { value: 'editor' as const, label: t('share.role.editor'), hint: t(resourceRoleKeys.defaultEditor) },
        ]
      : getMemberDefaultRoleOptions(t)
  const [role, setRole] = useState<ShareRole>(isAgentCollection ? 'viewer' : 'editor')
  const [externalRole, setExternalRole] = useState<ShareRole>(isAgentCollection ? 'viewer' : 'editor')
  const [guestUrl, setGuestUrl] = useState('')
  const [guestCopied, setGuestCopied] = useState(false)
  const [inheritance, setInheritance] = useState<{
    mode: 'inherit' | 'custom'
    hasParent: boolean
    parentTitle?: string
    ancestors: InheritedAncestor[]
  }>({ mode: 'custom', hasParent: false, ancestors: [] })
  const [inheritanceBusy, setInheritanceBusy] = useState(false)
  const [pendingRequests, setPendingRequests] = useState<AccessRequestItem[]>([])
  const [requestRoles, setRequestRoles] = useState<Record<string, AccessRequestRole>>({})
  const [requestBusyId, setRequestBusyId] = useState('')
  const [error, setError] = useState('')
  const guestCopiedTimerRef = useRef<number | null>(null)
  const memberPickerBlurTimerRef = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (guestCopiedTimerRef.current != null) window.clearTimeout(guestCopiedTimerRef.current)
      if (memberPickerBlurTimerRef.current != null) window.clearTimeout(memberPickerBlurTimerRef.current)
    },
    [],
  )

  async function load(isCancelled?: () => boolean) {
    const data = await fetchRecordAccess<{
      scope?: 'personal' | 'workspace' | 'shared'
      hasExternalCollaborator?: boolean
      accessMode?: 'inherit' | 'private' | 'members'
      memberDefaultRole?: 'viewer' | 'editor'
      ownerId?: string
      currentAccountId?: string
      canManage?: boolean
      people?: AccessPerson[]
      memberViews?: AccessMemberView[]
      channels?: AccessChannel[]
      policy?: {
        allowExternalShare?: boolean
        allowAgentEditShare?: boolean
      }
      inheritance?: {
        mode?: 'inherit' | 'custom'
        hasParent?: boolean
        parent?: { collection: string; recordId: string; title?: string } | null
        ancestors?: InheritedAncestor[]
      }
    }>(collection, recordId)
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
        setRole((prev) => (prev === 'editor' && !nextPolicy.allowAgentEditShare ? 'viewer' : prev === 'manager' ? 'viewer' : prev))
        setExternalRole((prev) => (prev === 'editor' && !nextPolicy.allowAgentEditShare ? 'viewer' : prev === 'manager' ? 'viewer' : prev))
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
    void load(isCancelled).catch((error) => {
      if (cancelled) return
      console.warn('[share-popover] load grants failed', collection, error)
      setPeople([])
    })
    void fetchMemberViews()
      .then((res) => {
        if (cancelled) return
        setAvailableMemberViews(Array.isArray(res.views) ? res.views : [])
        setAvailableChannels(Array.isArray(res.channels) ? res.channels : [])
      })
      .catch((error) => {
        if (cancelled) return
        console.warn('[share-popover] load member views failed', error)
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
        setWorkspaceMembers(page.items.flatMap((row) => {
          const id = String(row.id ?? '').trim()
          const email = String(row.email ?? '').trim()
          if (!id || !email || row.membershipKind !== 'member') return []
          const avatar = typeof row.avatar === 'string' ? row.avatar.trim() : ''
          return [{
            id,
            email,
            name: String(row.title ?? '').trim() || String(row.name ?? '').trim() || email,
            ...(avatar ? { avatar } : {}),
            role: String(row.role ?? ''),
          }]
        }))
      })
      .catch((error) => {
        if (cancelled) return
        console.warn('[share-popover] load workspace members failed', error)
        setWorkspaceMembers([])
      })
    return () => {
      cancelled = true
    }
  }, [collection, recordId])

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
      role: nextRole ?? role,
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
        return load()
      })
      .catch((err) => setError(err instanceof Error ? err.message : t('share.access.grantFailed')))
  }

  async function grantUnlockedMemberViewSnapshot(viewId: string, viewName: string) {
    setError('')
    setStatusNotice('')
    await resolveMemberView<{ id: string; name?: string }>(viewId)
      .then(async (resolved) => {
        const matched = (resolved.members ?? []).filter(
          (m) => m.id && m.id !== ownerId && m.id !== currentAccountId,
        )
        if (!matched.length) {
          setError(t('share.access.viewNoOtherMembers', { name: viewName }))
          return
        }
        await applyBatchPermissions({
          collection,
          recordIds: [recordId],
          mode: 'grant',
          role,
          subjects: matched.map((m) => ({ type: 'account', id: m.id })),
        })
        setMemberQuery('')
        setSelectedTarget(null)
        setMemberPickerOpen(false)
        setStatusNotice(t('share.access.viewExpandedNotice', { name: viewName, count: matched.length }))
        emitFsdbEvent(FSDB_SHARES_CHANGE_EVENT)
        notifyViewShareChanged(collection, recordId)
        await load()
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
        await load()
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : t('share.access.revokeFailed'))
      })
  }

  async function updateGeneralAccess(nextAccessMode: 'private' | 'members', nextMemberDefaultRole?: 'viewer' | 'editor') {
    if (!recordId) return
    const wasInheriting = inheritance.mode === 'inherit'
    setError('')
    setStatusNotice('')
    setInheritanceBusy(true)
    await runWithFinally(
      () =>
        patchRecordAccess({
          collection,
          recordId,
          accessMode: nextAccessMode,
          ...(nextAccessMode === 'members' ? { memberDefaultRole: nextMemberDefaultRole ?? memberDefaultRole } : {}),
        })
          .then(async () => {
            if (wasInheriting) {
              setStatusNotice(t('share.access.generalAccessSwitchedNotice'))
            }
            emitFsdbEvent(FSDB_SHARES_CHANGE_EVENT)
            notifyViewShareChanged(collection, recordId)
            await load()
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
            await load()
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
      role: role === 'editor' ? 'editor' : 'viewer',
      expiresInHours: 24,
    })
      .then(async (data) => {
        const url = data.url ? String(data.url) : new URL(data.path, window.location.origin).toString()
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

  const internalPeople = people.filter((row) => row.memberKind === 'member')
  const externalPeople = people.filter((row) => row.memberKind === 'external' || row.memberKind === 'guest')
  const grantedAccountIds = new Set(people.map((row) => row.id))
  const grantedViewIds = new Set(memberViews.map((row) => row.id))
  const grantedChannelIds = new Set(channels.map((row) => row.id))
  const normalizedMemberQuery = memberQuery.trim().toLowerCase()
  const matchingChannels = availableChannels
    .filter((row) => !grantedChannelIds.has(row.id))
    .filter((row) => !normalizedMemberQuery || `${row.name} ${localizeDefaultRecordTitle(row.name, locale)} 聊天组 群聊 动态组 chat group channel dynamic`.toLowerCase().includes(normalizedMemberQuery))
    .slice(0, 6)
  const matchingMemberViews = availableMemberViews
    .filter((row) => !(row.isLocked && grantedViewIds.has(row.id)))
    .filter((row) => !normalizedMemberQuery || `${row.name} ${localizeSeededViewName(row.name, WORKSPACE_MEMBERS_COLLECTION_PATH, row.id, locale)} 成员视图 动态组 快捷名单 member view dynamic group list`.toLowerCase().includes(normalizedMemberQuery))
    .slice(0, 6)
  const matchingMembers = workspaceMembers
    .filter((row) => row.id !== ownerId && !grantedAccountIds.has(row.id))
    .filter((row) => !normalizedMemberQuery || `${row.name} ${row.email}`.toLowerCase().includes(normalizedMemberQuery))
    .slice(0, 8)

  const roleSelect = (
    <ShareSelect
      value={role}
      options={effectiveRoleOptions}
      ariaLabel={t('share.access.roleAria')}
      placement="bottom-end"
      minMenuWidth={208}
      onChange={(next) => setRole(next)}
    />
  )

  const externalRoleSelect = (
    <ShareSelect
      value={externalRole}
      options={effectiveRoleOptions}
      ariaLabel={t('share.access.externalRoleAria')}
      placement="bottom-end"
      minMenuWidth={208}
      onChange={(next) => setExternalRole(next)}
    />
  )

  const internalCount = internalPeople.length + memberViews.length + channels.length
  const externalCount = externalPeople.length

  const isMembersOpen = accessMode === 'members' || (accessMode === 'inherit' && scope === 'workspace')
  const inheritedEntries = (() => {
    if (inheritance.mode !== 'inherit' || !inheritance.ancestors.length) return []
    const rank = (r: string) =>
      r === 'owner' ? 5 : r === 'manager' ? 4 : r === 'editor' ? 3 : r === 'commenter' ? 2 : 1
    type InheritedRow = {
      key: string
      kind: 'workspace_members' | 'account' | 'member_view' | 'channel'
      id: string
      name: string
      avatar?: string
      memberKind?: 'member' | 'external' | 'guest'
      role: string
      sourceTitle: string
    }
    const byKey = new Map<string, InheritedRow>()
    const upsert = (row: InheritedRow) => {
      const prev = byKey.get(row.key)
      if (!prev || rank(row.role) > rank(prev.role)) {
        byKey.set(row.key, row)
      }
    }
    for (const anc of inheritance.ancestors) {
      const sourceTitle = anc.title?.trim() || t('share.access.parentFallback')
      if (anc.scope === 'workspace') {
        upsert({
          key: 'workspace_members',
          kind: 'workspace_members',
          id: 'workspace_members',
          name: t('share.access.allWorkspaceMembers'),
          role: anc.memberDefaultRole === 'editor' ? 'editor' : 'viewer',
          sourceTitle,
        })
      }
      for (const person of anc.people ?? []) {
        if (person.id === anc.ownerId) continue
        upsert({
          key: `account:${person.id}`,
          kind: 'account',
          id: person.id,
          name: person.name,
          avatar: person.avatar,
          memberKind: person.memberKind,
          role: person.role,
          sourceTitle,
        })
      }
      for (const mv of anc.memberViews ?? []) {
        upsert({
          key: `member_view:${mv.id}`,
          kind: 'member_view',
          id: mv.id,
          name: mv.name,
          role: mv.role,
          sourceTitle,
        })
      }
      for (const ch of anc.channels ?? []) {
        upsert({
          key: `channel:${ch.id}`,
          kind: 'channel',
          id: ch.id,
          name: ch.name,
          role: ch.role,
          sourceTitle,
        })
      }
    }
    return [...byKey.values()]
  })()

  return (
    <div className="fsdb-share-link-section" data-testid="fsdb-share-members">
      <div className="fsdb-share-collab-summary">
        <span>{t('share.access.visibilityScope')}</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <strong className={`fsdb-share-scope is-${scope}`} data-testid="fsdb-share-scope"><ScopeMark scope={scope} /></strong>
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
        <div style={{ fontSize: 12, color: 'var(--biu-color-emphasis)', marginTop: 4 }} data-testid="fsdb-share-status-notice">
          {statusNotice}
        </div>
      ) : null}
      {canManage && pendingRequests.length > 0 ? (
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
            const roleOpts = effectiveRoleOptions.filter(
              (opt): opt is { value: AccessRequestRole; label: string; hint?: string } =>
                opt.value === 'viewer' || opt.value === 'commenter' || opt.value === 'editor' || opt.value === 'manager',
            )
            return (
              <div
                key={req.id}
                data-testid="fsdb-share-pending-request-row"
                style={{ display: 'grid', gap: 6, fontSize: 12 }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                    {renderShareAvatar(req.requesterId || req.requesterName, req.requesterAvatar, { extraClass: 'is-sm', size: 22 })}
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
                          setRequestRoles((prev) => ({ ...prev, [req.id]: next }))
                        }
                      }}
                    />
                    <button
                      type="button"
                      disabled={busy}
                      data-testid="fsdb-share-request-approve"
                      onClick={async () => {
                        setRequestBusyId(req.id)
                        setError('')
                        await runWithFinally(
                          async () => {
                            try {
                              await decideAccessRequest(req.id, { decision: 'approve', grantedRole: chosenRole })
                              setPendingRequests((prev) => prev.filter((item) => item.id !== req.id))
                              setStatusNotice(t('share.access.approveNotice', { name: req.requesterName }))
                              emitFsdbEvent(FSDB_SHARES_CHANGE_EVENT)
                              await load()
                            } catch (err) {
                              setError(err instanceof Error ? err.message : t('share.access.decisionFailed'))
                            }
                          },
                          () => setRequestBusyId(''),
                        )
                      }}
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
                      onClick={async () => {
                        setRequestBusyId(req.id)
                        setError('')
                        await runWithFinally(
                          async () => {
                            try {
                              await decideAccessRequest(req.id, { decision: 'reject' })
                              setPendingRequests((prev) => prev.filter((item) => item.id !== req.id))
                              setStatusNotice(t('share.access.rejectNotice', { name: req.requesterName }))
                            } catch (err) {
                              setError(err instanceof Error ? err.message : t('share.access.decisionFailed'))
                            }
                          },
                          () => setRequestBusyId(''),
                        )
                      }}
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
      ) : null}
      {canManage ? (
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
                  void updateGeneralAccess(next)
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
                    void updateGeneralAccess('members', next)
                  }
                }}
              />
            ) : null}
          </div>
        </div>
      ) : null}
      {inheritance.hasParent ? (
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
            onChange={(on) => void toggleInheritance(on)}
          />
        </div>
      ) : null}

      {inheritedEntries.length > 0 ? (
        <section className="fsdb-share-collab-section is-inherited" data-testid="fsdb-share-inherited">
          <div className="fsdb-share-section-head">
            <h3>{t('share.access.inheritedSectionTitle')}</h3>
            <span className="fsdb-share-section-count">{inheritedEntries.length}</span>
          </div>
          <ul className="fsdb-share-collaborators">
            {inheritedEntries.map((row) => (
              <li key={row.key} className="is-inherited">
                {row.kind === 'workspace_members' ? (
                  <span className="fsdb-share-avatar is-view" aria-hidden><UserGroupIcon className="size-3.5" /></span>
                ) : row.kind === 'member_view' ? (
                  <span className="fsdb-share-avatar is-view" aria-hidden><LockClosedIcon className="size-3.5" /></span>
                ) : row.kind === 'channel' ? (
                  <span className="fsdb-share-avatar is-view" aria-hidden><ChatBubbleLeftRightIcon className="size-3.5" /></span>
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
      ) : null}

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
                <span className="fsdb-share-collaborator-copy"><strong>{row.name}</strong>{row.email ? <em>{row.email}</em> : null}</span>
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
                        void grant({ email: row.email }, 'internal', next)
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
                    onClick={() => void revoke('account', row.id)}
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
                <span className="fsdb-share-avatar is-view" aria-hidden><LockClosedIcon className="size-3.5" /></span>
                <span className="fsdb-share-collaborator-copy"><strong>{displayName}</strong><em>{t('share.access.lockedViewMeta')}</em></span>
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
                        void grant({ memberViewId: row.id }, 'internal', next)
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
                    onClick={() => void revoke('member_view', row.id)}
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
                <span className="fsdb-share-avatar is-view" aria-hidden><ChatBubbleLeftRightIcon className="size-3.5" /></span>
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
                        void grant({ channelId: row.id }, 'internal', next)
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
                    onClick={() => void revoke('channel', row.id)}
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
                onFocus={() => setMemberPickerOpen(true)}
                onBlur={() => {
                  if (memberPickerBlurTimerRef.current != null) window.clearTimeout(memberPickerBlurTimerRef.current)
                  memberPickerBlurTimerRef.current = window.setTimeout(() => {
                    memberPickerBlurTimerRef.current = null
                    setMemberPickerOpen(false)
                  }, 120)
                }}
                onChange={(event) => {
                  setMemberQuery(event.target.value)
                  setSelectedTarget(null)
                  setMemberPickerOpen(true)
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
                        setSelectedTarget({ kind: 'channel', id: row.id, name: displayName, memberCount: row.memberCount })
                        setMemberQuery(displayName)
                        setMemberPickerOpen(false)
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
                        setSelectedTarget({ kind: 'member_view', id: row.id, name: displayName, isLocked: row.isLocked, memberCount: row.memberCount })
                        setMemberQuery(displayName)
                        setMemberPickerOpen(false)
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
                        setSelectedTarget({ kind: 'member', id: row.id, email: row.email, name: row.name })
                        setMemberQuery(row.name)
                        setMemberPickerOpen(false)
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
            {roleSelect}
            <button type="button" className="fsdb-share-publish" disabled={!selectedTarget} data-testid="fsdb-share-member-add" onClick={() => {
              if (!selectedTarget) return
              if (selectedTarget.kind === 'channel') {
                void grant({ channelId: selectedTarget.id }, 'internal')
              } else if (selectedTarget.kind === 'member_view') {
                if (selectedTarget.isLocked) void grant({ memberViewId: selectedTarget.id }, 'internal')
                else void grantUnlockedMemberViewSnapshot(selectedTarget.id, selectedTarget.name)
              } else {
                void grant({ email: selectedTarget.email }, 'internal')
              }
            }}>{t('share.access.add')}</button>
          </div>
        ) : null}
      </section>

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
                <span className="fsdb-share-collaborator-copy"><strong>{row.name}</strong>{row.email ? <em>{row.email}</em> : null}</span>
                {canEdit ? (
                  <ShareSelect
                    inline
                    value={row.role as ShareRole}
                    options={effectiveRoleOptions}
                    ariaLabel={t('share.access.adjustRoleAria', { name: row.name })}
                    placement="bottom-end"
                    minMenuWidth={208}
                    onChange={(next) => {
                      if (next !== row.role) void grant({ email: row.email }, 'external', next)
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
                    onClick={() => void revoke('account', row.id)}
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
                  onChange={(event) => setEmail(event.target.value)}
                />
                {externalRoleSelect}
                <button
                  type="button"
                  className="fsdb-share-publish"
                  disabled={!email.trim()}
                  onClick={() => void grant({ email: email.trim() }, 'external', externalRole)}
                >
                  {t('share.access.add')}
                </button>
              </div>
              <div className="fsdb-share-guest-row" data-testid="fsdb-share-guest">
                <span className="fsdb-share-guest-info">
                  <span className="fsdb-share-guest-icon" aria-hidden><LinkIcon className="size-3.5" /></span>
                  <span>
                    <strong>{t('share.access.guestTitle')}</strong>
                    <em>{guestUrl ? t('share.access.guestExpires') : t('share.access.guestDesc')}</em>
                  </span>
                </span>
                <button type="button" onClick={() => void createGuestLink()}>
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
      {error ? <p className="fsdb-share-error is-inline">{error}</p> : null}
    </div>
  )
}
