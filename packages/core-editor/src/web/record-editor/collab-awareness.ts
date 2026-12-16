import type { FsContentProps } from '@biu/type-file-system/ui'
import type { WorkspaceProfile } from '@biu/web-client/workspace-profile'
import { tEditor } from '../locales/index.ts'

const COLLAB_CURSOR_PALETTE = [
  '#2563eb',
  '#d97706',
  '#059669',
  '#dc2626',
  '#7c3aed',
  '#0891b2',
  '#db2777',
  '#ea580c',
] as const

function pickCollabCursorColor(seed: string): string {
  let hash = 2166136261
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return COLLAB_CURSOR_PALETTE[(hash >>> 0) % COLLAB_CURSOR_PALETTE.length]!
}

const ROLE_CURSOR_COLOR = {
  owner: 'var(--biu-color-ink-gold, #dea20c)',
  manager: 'var(--biu-color-ink-purple, #4227c9)',
  editor: 'var(--biu-color-ink-green, #118a1e)',
  commenter: 'var(--biu-color-ink-blue, #1a54c4)',
  viewer: 'var(--biu-color-ink-gray, #7f8283)',
} as const

export function extractRecordCreatorAccountId(record: FsContentProps['record'] | undefined): string {
  if (!record) return ''
  const raw = record.createdBy
  if (typeof raw === 'string') return raw.trim()
  if (raw && typeof raw === 'object') {
    const obj = raw as { accountId?: unknown; id?: unknown }
    if (typeof obj.accountId === 'string' && obj.accountId.trim()) return obj.accountId.trim()
    if (typeof obj.id === 'string' && obj.id.trim()) return obj.id.trim()
  }
  return ''
}

function resolveCollabRecordRole(
  record: FsContentProps['record'] | undefined,
  profile: WorkspaceProfile,
): keyof typeof ROLE_CURSOR_COLOR | null {
  if (!record) return null
  const myAccountId = profile.accountId?.trim() || ''
  const creatorId = extractRecordCreatorAccountId(record)
  if (myAccountId && creatorId && myAccountId === creatorId) return 'owner'

  const rawRole = typeof record.shareRole === 'string' ? record.shareRole.trim().toLowerCase() : ''
  if (rawRole === 'owner' || rawRole === '创建者' || rawRole === '所有者') return 'owner'
  if (rawRole === 'manager' || rawRole === '管理' || rawRole === '管理员') return 'manager'
  if (rawRole === 'editor' || rawRole === '编辑') return 'editor'
  if (rawRole === 'commenter' || rawRole === '评论') return 'commenter'
  if (rawRole === 'viewer' || rawRole === '查看' || rawRole === '阅读') return 'viewer'
  return null
}

export function resolveCollabAwarenessUser(
  profile: WorkspaceProfile,
  clientId: number,
  record?: FsContentProps['record'],
): { name: string; color: string } {
  const name = profile.name.trim() || profile.fallbackName?.trim() || tEditor('collab.collaboratorFallback')
  const role = resolveCollabRecordRole(record, profile)
  const colorSeed = profile.accountId?.trim() || name || `client:${clientId}`
  return {
    name,
    color: role ? ROLE_CURSOR_COLOR[role] : pickCollabCursorColor(colorSeed),
  }
}
