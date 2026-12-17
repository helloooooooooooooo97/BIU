import type { DbRecord } from '@biu/type-file-system'
import type { PickRef } from '@biu/core-pick/web'
import { tPage } from '../locales/index.ts'

export const CHAT_MESSAGE_EMBED_SLOT = 'channel-message-embed'

export type ChatEmbedSlotProps = {
  pick?: PickRef
  channelId?: string
  messageId?: string
  isDm?: boolean
  peerAccountId?: string
  peerName?: string
  channelName?: string
  compact?: boolean
}

export type GrantRole = 'viewer' | 'commenter' | 'editor' | 'manager'

export const GRANT_ROLE_OPTIONS: Array<{ role: GrantRole; label: string; desc: string }> = [
  {
    role: 'editor',
    get label() {
      return tPage('role.editor')
    },
    get desc() {
      return tPage('role.editorDesc')
    },
  },
  {
    role: 'manager',
    get label() {
      return tPage('role.manager')
    },
    get desc() {
      return tPage('role.managerDesc')
    },
  },
  {
    role: 'commenter',
    get label() {
      return tPage('role.commenter')
    },
    get desc() {
      return tPage('role.commenterDesc')
    },
  },
  {
    role: 'viewer',
    get label() {
      return tPage('role.viewer')
    },
    get desc() {
      return tPage('role.viewerDesc')
    },
  },
]

export function grantRoleLabel(role: GrantRole): string {
  return GRANT_ROLE_OPTIONS.find((item) => item.role === role)?.label ?? tPage('role.editor')
}

export type PreviewFetchResult<T> =
  | { status: 'ok'; record: DbRecord; content: T; pageTitle?: string; schemaFields?: Record<string, { label?: string }> }
  | { status: 'forbidden' }
  | { status: 'deleted' }
  | { status: 'removed'; sourcePageAlive: true }
  | { status: 'error'; message: string }

export type PageMetaFetchResult =
  | { status: 'ok'; record: DbRecord; schemaFields?: Record<string, { label?: string }> }
  | { status: 'forbidden' }
  | { status: 'deleted' }
  | { status: 'error'; message: string }

export type RecordTagSummary = {
  props: Array<{ key: string; label: string; value: string }>
}
