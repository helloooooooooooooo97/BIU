import type { SqlTx } from '@biu/host-runtime/ports'

export type RecordAccessDeps = {
  cleanupExternalMembershipAsync: (workspaceId: string, accountId: string, tx?: SqlTx) => Promise<void>
}

export type AccessPersonRow = {
  id: string
  name: string
  avatar: string
  email: string
  role: string
  memberKind: 'member' | 'external' | 'guest'
}

export type AccessMemberViewRow = {
  id: string
  name: string
  role: string
}

export type AccessChannelRow = {
  id: string
  name: string
  role: string
  memberCount: number
}

export type AccessRowsResult = {
  private: boolean
  scope: 'workspace' | 'shared' | 'personal'
  hasExternalCollaborator: boolean
  accessMode: 'inherit' | 'private' | 'members'
  memberDefaultRole: 'viewer' | 'editor'
  ownerId: string
  people: AccessPersonRow[]
  memberViews: AccessMemberViewRow[]
  channels: AccessChannelRow[]
}

export type GrantableChannelSummary = {
  id: string
  name: string
  memberCount: number
  accessMode: 'private' | 'workspace'
  grantCount: number
}
