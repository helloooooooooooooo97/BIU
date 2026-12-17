import type { Locale, TranslateFn } from '@biu/public-i18n'
import { localizeDefaultRecordTitle, localizeSeededViewName } from '../../shared/locales/index.ts'
import type { AuthzChannelSummary } from '../authz-api.ts'
import { WORKSPACE_MEMBERS_COLLECTION_PATH } from '../database-path.ts'
import {
  getMemberDefaultRoleOptions,
  getRoleOptions,
  type ShareRole,
  type ShareSelectOption,
} from '../share-controls.tsx'

export type AccessPerson = {
  id: string
  name: string
  avatar?: string
  email: string
  role: string
  memberKind: 'member' | 'external' | 'guest'
  canEdit?: boolean
  canRevoke?: boolean
}

export type AccessMemberView = {
  id: string
  name: string
  role: string
  canEdit?: boolean
  canRevoke?: boolean
}

export type AccessChannel = {
  id: string
  name: string
  role: string
  memberCount?: number
  canEdit?: boolean
  canRevoke?: boolean
}

export type InheritedAncestor = {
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

export type InheritedRow = {
  key: string
  kind: 'workspace_members' | 'account' | 'member_view' | 'channel'
  id: string
  name: string
  avatar?: string
  memberKind?: 'member' | 'external' | 'guest'
  role: string
  sourceTitle: string
}

export type AccessScope = 'personal' | 'workspace' | 'shared'
export type AccessMode = 'inherit' | 'private' | 'members'
export type MemberDefaultRole = 'viewer' | 'editor'

export type AccessPolicy = {
  allowExternalShare: boolean
  allowAgentEditShare: boolean
}

export type InheritanceState = {
  mode: 'inherit' | 'custom'
  hasParent: boolean
  parentTitle?: string
  ancestors: InheritedAncestor[]
}

export type AvailableMemberView = {
  id: string
  name: string
  isLocked: boolean
  memberCount: number
}

export type WorkspaceMemberOption = {
  id: string
  name: string
  avatar?: string
  email: string
  role: string
}

export type SelectedInviteTarget =
  | { kind: 'member'; id: string; email: string; name: string }
  | { kind: 'member_view'; id: string; name: string; isLocked: boolean; memberCount: number }
  | { kind: 'channel'; id: string; name: string; memberCount: number }

export type RecordAccessResponse = {
  scope?: AccessScope
  hasExternalCollaborator?: boolean
  accessMode?: AccessMode
  memberDefaultRole?: MemberDefaultRole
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
}

export const RESOURCE_ROLE_KEYS = {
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

export type ResourceRoleKind = keyof typeof RESOURCE_ROLE_KEYS
export type ResourceRoleKeySet = (typeof RESOURCE_ROLE_KEYS)[ResourceRoleKind]

export function resourceRoleKindForCollection(collection: string): ResourceRoleKind | null {
  if (collection === '/plugins') return 'plugin'
  if (collection === '/mcp') return 'mcp'
  if (collection === '/skills') return 'skill'
  return null
}

export function buildEffectiveRoleOptions(
  isAgentCollection: boolean,
  resourceRoleKeys: ResourceRoleKeySet | null,
  policy: AccessPolicy,
  t: TranslateFn,
): ReadonlyArray<ShareSelectOption<ShareRole>> {
  if (isAgentCollection) {
    return [
      { value: 'viewer', label: t('share.role.viewer'), hint: t('share.access.agentViewerHint') },
      ...(policy.allowAgentEditShare
        ? [{ value: 'editor' as ShareRole, label: t('share.role.editor'), hint: t('share.access.agentEditorHint') }]
        : []),
    ]
  }
  if (resourceRoleKeys) {
    return [
      { value: 'viewer', label: t('share.role.viewer'), hint: t(resourceRoleKeys.viewer) },
      { value: 'commenter', label: t('share.role.commenter'), hint: t(resourceRoleKeys.commenter) },
      { value: 'editor', label: t('share.role.editor'), hint: t(resourceRoleKeys.editor) },
      { value: 'manager', label: t('share.role.manager'), hint: t(resourceRoleKeys.manager) },
    ]
  }
  return getRoleOptions(t)
}

export function buildEffectiveMemberDefaultRoleOptions(
  isAgentCollection: boolean,
  resourceRoleKeys: ResourceRoleKeySet | null,
  policy: AccessPolicy,
  t: TranslateFn,
): ReadonlyArray<ShareSelectOption<MemberDefaultRole>> {
  if (isAgentCollection) {
    return [
      { value: 'viewer', label: t('share.role.viewer'), hint: t('share.access.agentViewerHint') },
      ...(policy.allowAgentEditShare
        ? [{ value: 'editor' as const, label: t('share.role.editor'), hint: t('share.access.agentEditorHint') }]
        : []),
    ]
  }
  if (resourceRoleKeys) {
    return [
      { value: 'viewer', label: t('share.role.viewer'), hint: t(resourceRoleKeys.defaultViewer) },
      { value: 'editor', label: t('share.role.editor'), hint: t(resourceRoleKeys.defaultEditor) },
    ]
  }
  return getMemberDefaultRoleOptions(t)
}

function roleRank(role: string): number {
  if (role === 'owner') return 5
  if (role === 'manager') return 4
  if (role === 'editor') return 3
  if (role === 'commenter') return 2
  return 1
}

export function buildInheritedEntries(inheritance: InheritanceState, t: TranslateFn): InheritedRow[] {
  if (inheritance.mode !== 'inherit' || !inheritance.ancestors.length) return []
  const byKey = new Map<string, InheritedRow>()
  const upsert = (row: InheritedRow) => {
    const prev = byKey.get(row.key)
    if (!prev || roleRank(row.role) > roleRank(prev.role)) {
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
}

export function filterMatchingTargets({
  memberQuery,
  locale,
  ownerId,
  people,
  memberViews,
  channels,
  availableChannels,
  availableMemberViews,
  workspaceMembers,
}: {
  memberQuery: string
  locale: Locale
  ownerId: string
  people: AccessPerson[]
  memberViews: AccessMemberView[]
  channels: AccessChannel[]
  availableChannels: AuthzChannelSummary[]
  availableMemberViews: AvailableMemberView[]
  workspaceMembers: WorkspaceMemberOption[]
}) {
  const grantedAccountIds = new Set(people.map((row) => row.id))
  const grantedViewIds = new Set(memberViews.map((row) => row.id))
  const grantedChannelIds = new Set(channels.map((row) => row.id))
  const normalizedMemberQuery = memberQuery.trim().toLowerCase()

  const matchingChannels = availableChannels
    .filter((row) => !grantedChannelIds.has(row.id))
    .filter(
      (row) =>
        !normalizedMemberQuery ||
        `${row.name} ${localizeDefaultRecordTitle(row.name, locale)} 聊天组 群聊 动态组 chat group channel dynamic`
          .toLowerCase()
          .includes(normalizedMemberQuery),
    )
    .slice(0, 6)

  const matchingMemberViews = availableMemberViews
    .filter((row) => !(row.isLocked && grantedViewIds.has(row.id)))
    .filter(
      (row) =>
        !normalizedMemberQuery ||
        `${row.name} ${localizeSeededViewName(row.name, WORKSPACE_MEMBERS_COLLECTION_PATH, row.id, locale)} 成员视图 动态组 快捷名单 member view dynamic group list`
          .toLowerCase()
          .includes(normalizedMemberQuery),
    )
    .slice(0, 6)

  const matchingMembers = workspaceMembers
    .filter((row) => row.id !== ownerId && !grantedAccountIds.has(row.id))
    .filter((row) => !normalizedMemberQuery || `${row.name} ${row.email}`.toLowerCase().includes(normalizedMemberQuery))
    .slice(0, 8)

  return { matchingChannels, matchingMemberViews, matchingMembers }
}
