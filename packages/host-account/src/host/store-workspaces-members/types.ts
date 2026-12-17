import type { SqlTx } from '@biu/host-runtime/ports'

export type WorkspaceMemberDeps = {
  revokeMcpForMemberAsync: (accountId: string, workspaceId: string, now?: number, tx?: SqlTx) => Promise<void>
  flushLastSeenUpdatesAsync?: () => Promise<number>
}

export type StarredViewItem = {
  path: string
  viewId: string
  name?: string
}

export type StarredRecordItem = {
  path: string
  recordId: string
  label?: string
  emoji?: string
}

export type WorkspacePrefsPatch = {
  starredViews?: unknown
  starredRecords?: unknown
  pinnedAgents?: unknown
  viewOrder?: unknown
  theme?: unknown
  accent?: unknown
  pagePrefs?: unknown
}
