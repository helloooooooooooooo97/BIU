import { lazy, Suspense, useEffect, useState, type ComponentProps } from 'react'
import { AtSymbolIcon, ListBulletIcon, RectangleStackIcon, TagIcon } from '@heroicons/react/16/solid'
import { tagTone } from '@biu/biu-ui'
import type { DbRecord } from '@biu/type-file-system'
import type { CollectionChrome, FsDetailTabProps } from '@biu/type-file-system/ui'
import { useRecordBacklinks } from './backlinks-panel.tsx'
import { TAGS_COLLECTION_PATH } from './database-path.ts'
import { fsT } from './locales/index.ts'
import { loadTags, subscribeTags } from './tag-catalog.ts'

const TagCollectBoardLazy = lazy(() => import('./tag-collect.tsx').then((m) => ({ default: m.TagCollectBoard })))
const TagFieldsPanelLazy = lazy(() => import('./tag-collect.tsx').then((m) => ({ default: m.TagFieldsPanel })))
const TagCollectPanelLazy = lazy(() => import('./tag-collect.tsx').then((m) => ({ default: m.TagCollectPanel })))
const TagMentionsPanelLazy = lazy(() => import('./tag-collect.tsx').then((m) => ({ default: m.TagMentionsPanel })))

export function TagCollectBoard(props: ComponentProps<typeof TagCollectBoardLazy>) {
  return (
    <Suspense fallback={props.children ?? null}>
      <TagCollectBoardLazy {...props} />
    </Suspense>
  )
}

function TagFieldsTabPanel(props: FsDetailTabProps) {
  return (
    <Suspense fallback={null}>
      <TagFieldsPanelLazy {...props} />
    </Suspense>
  )
}

function TagCollectTabPanel(props: FsDetailTabProps) {
  return (
    <Suspense fallback={null}>
      <TagCollectPanelLazy {...props} />
    </Suspense>
  )
}

function TagMentionsTabPanel(props: FsDetailTabProps) {
  return (
    <Suspense fallback={null}>
      <TagMentionsPanelLazy {...props} />
    </Suspense>
  )
}

export function TagFieldsCountBadge({ record }: { record: DbRecord }) {
  const tagId = String(record.id ?? '').trim()
  const [catalog, setCatalog] = useState(() => loadTags())
  useEffect(() => subscribeTags(undefined, () => setCatalog(loadTags())), [])
  const liveTag = catalog.find((item) => item.id === tagId)
  const fieldCount = liveTag
    ? liveTag.fields.filter((field) => !field.deleted).length
    : Number(record.fieldCount ?? 0) || 0
  return <span className="fsdb-tag-board-tab-count">{fieldCount}</span>
}

export function TagCollectCountBadge({ record }: { record: DbRecord }) {
  const stampCount = Number(record.stampCount ?? 0) || 0
  return <span className="fsdb-tag-board-tab-count">{stampCount}</span>
}

export function TagMentionsCountBadge({ record }: { record: DbRecord }) {
  const tagId = String(record.id ?? '').trim()
  const isRealTag = Boolean(tagId && !tagId.includes('::'))
  const backlinks = useRecordBacklinks(isRealTag ? `${TAGS_COLLECTION_PATH}/${tagId}` : null)
  return <span className="fsdb-tag-board-tab-count">{backlinks.counts.mentions}</span>
}

function TagRecordIcon({ record, size = 16 }: { record: DbRecord; size?: number }) {
  return (
    <TagIcon
      aria-hidden
      style={{ width: size, height: size, color: tagTone(record.id) }}
    />
  )
}

const isRealTagRecord = (record: DbRecord) => {
  const id = String(record.id ?? '').trim()
  return Boolean(id && !id.includes('::'))
}

export const tagsChrome: CollectionChrome = {
  Icon: TagRecordIcon,
  detailTabs: [
    {
      id: 'fields',
      label: () => fsT('tag.collect.tabFields'),
      Icon: ListBulletIcon,
      Badge: TagFieldsCountBadge,
      when: isRealTagRecord,
      kind: 'browser',
      Panel: TagFieldsTabPanel,
    },
    {
      id: 'collect',
      label: () => fsT('tag.collect.tabReferences'),
      Icon: RectangleStackIcon,
      Badge: TagCollectCountBadge,
      when: isRealTagRecord,
      kind: 'browser',
      Panel: TagCollectTabPanel,
    },
    {
      id: 'mentions',
      label: () => fsT('tag.collect.tabMentions'),
      Icon: AtSymbolIcon,
      Badge: TagMentionsCountBadge,
      when: isRealTagRecord,
      kind: 'browser',
      Panel: TagMentionsTabPanel,
    },
  ],
}
