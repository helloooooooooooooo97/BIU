import { memo, useSyncExternalStore } from 'react'
import { TagIcon } from '@heroicons/react/16/solid'
import { RecordIconView, tagTone } from '@biu/biu-ui'
import type { DbRecord } from '@biu/type-file-system'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import { resolveSessionMascot, SidebarMascot } from '@biu/public-mascot'
import {
  getAgentStatusesSnapshot,
  isAgentStateActive,
  subscribeAgentStatuses,
} from '@biu/web-client/agent-status'
import { AGENTS_COLLECTION_PATH, TAGS_COLLECTION_PATH } from './database-path.ts'
import { TableGlyph } from './table-glyph.tsx'
import { recordPreviewEmoji } from './sidebar-preview.ts'

export function recordPreviewMascot(row: Pick<DbRecord, 'id'> & Record<string, unknown> | DbRecord) {
  const raw = row.mascot
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const mascot = raw as { shape?: unknown; color?: unknown; eye?: unknown }
  if (typeof mascot.shape !== 'string' || typeof mascot.color !== 'string') return undefined
  return {
    shape: mascot.shape,
    color: mascot.color,
    ...(typeof mascot.eye === 'number' ? { eye: mascot.eye } : {}),
  }
}

export function recordMarkStub(row: { id: string; tablePath?: string; emoji?: string; mascot?: unknown }): DbRecord {
  const stub: DbRecord = { id: row.id }
  if (row.tablePath) stub.tablePath = row.tablePath
  const emoji = recordPreviewEmoji(row as DbRecord)
  if (emoji) stub.emoji = emoji
  const mascot = recordPreviewMascot(row as DbRecord)
  if (mascot) stub.mascot = mascot
  return stub
}

const AgentRecordMascot = memo(function AgentRecordMascot({
  agentId,
  mascotShape,
  mascotColor,
  mascotEye,
  size,
}: {
  agentId: string
  mascotShape?: string
  mascotColor?: string
  mascotEye?: number
  size: 'sm' | 'lg'
}) {
  const snap = useSyncExternalStore(
    subscribeAgentStatuses,
    () => getAgentStatusesSnapshot().get(agentId),
    () => undefined,
  )
  const busy = isAgentStateActive(snap?.state)
  const mascot =
    mascotShape && mascotColor
      ? { shape: mascotShape, color: mascotColor, ...(mascotEye !== undefined ? { eye: mascotEye } : {}) }
      : undefined
  return (
    <span className={`fsdb-record-mark is-${size}`}>
      <SidebarMascot
        size={size === 'lg' ? 32 : 16}
        agentId={agentId}
        identity={resolveSessionMascot(agentId, mascot)}
        status={snap?.state}
        busy={busy}
        animate={false}
        title=""
      />
    </span>
  )
})

/** 记录的独立图标属性：有 emoji 用 emoji，否则用集合 Icon（代理头像），再否则表 glyph。 */
export function RecordMark({
  record,
  emoji,
  tableIcon,
  Icon,
  className,
  size = 'sm',
}: {
  record?: DbRecord
  emoji?: string
  tableIcon?: string
  Icon?: CollectionChrome['Icon']
  className?: string
  size?: 'sm' | 'lg'
}) {
  const mascot = record ? recordPreviewMascot(record) : undefined
  const agentId = String(record?.sourceId || record?.id || '')
  const agent = record?.tablePath === AGENTS_COLLECTION_PATH || Boolean(mascot)
  if (record && agentId && agent) {
    return (
      <AgentRecordMascot
        agentId={agentId}
        mascotShape={mascot?.shape}
        mascotColor={mascot?.color}
        mascotEye={mascot?.eye}
        size={size}
      />
    )
  }
  const mark = (emoji ?? (record ? recordPreviewEmoji(record) : '')).trim()
  if (mark) return <RecordIconView value={mark} className="fsdb-record-emoji" />
  const tagId = String(record?.sourceId || record?.id || '')
  if (record?.tablePath === TAGS_COLLECTION_PATH && tagId) {
    const px = size === 'lg' ? 32 : 16
    return (
      <span className={`fsdb-record-mark is-${size}`}>
        <TagIcon aria-hidden style={{ width: px, height: px, color: tagTone(tagId) }} />
      </span>
    )
  }
  if (Icon && record) {
    return (
      <span className={`fsdb-record-mark is-${size}`}>
        <Icon record={record} size={size === 'lg' ? 32 : 16} />
      </span>
    )
  }
  return (
    <span className={`fsdb-record-mark is-${size}`}>
      <TableGlyph icon={tableIcon} className={className ?? (size === 'lg' ? 'size-8' : 'size-4')} />
    </span>
  )
}
