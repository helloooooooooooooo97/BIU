import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  AtSymbolIcon,
  DocumentTextIcon,
  ListBulletIcon,
  RectangleStackIcon,
} from '@heroicons/react/16/solid'
import { useT } from '@biu/public-i18n/react'
import type { CollectionInfo } from '@biu/type-file-system'
import type { CollectionChrome, FsDetailTabProps } from '@biu/type-file-system/ui'
import { CollectionBrowser } from './browser.tsx'
import { useRecordBacklinks } from './backlinks-panel.tsx'
import { stampRowOpenTarget } from '../catalog-views.ts'
import { normalizeCollectionPath } from '../paths.ts'
import {
  DATA_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
  TRASH_COLLECTION_PATH,
  WORKSPACE_MEMBERS_COLLECTION_PATH,
} from './database-path.ts'
import { loadRootCollections, peekRootCollections } from './db-client.ts'
import {
  FOCUS_RECORD_CONTENT,
  TAG_DETAIL_TAB_EVENT,
  getDetailTabFieldFocus,
  onFsdbEvent,
  subscribeDetailTabFieldFocus,
} from './fsdb-events.ts'
import { FS_NAMESPACE } from './locales/index.ts'
import { loadTags, subscribeTags } from './tag-catalog.ts'
import { TagFieldsTable } from './tag-fields-table.tsx'
import { TagMentionsTable } from './tag-mentions-table.tsx'

type TagBoardTab = 'detail' | 'fields' | 'collect' | 'mentions'

const EXCLUDED_COLLECT_PATHS = new Set<string>([
  DATA_COLLECTION_PATH,
  TRASH_COLLECTION_PATH,
  WORKSPACE_MEMBERS_COLLECTION_PATH,
])

function filterCollectTables(list: CollectionInfo[]): CollectionInfo[] {
  return list.filter((item) => {
    const normalized = normalizeCollectionPath(item.path)
    return Boolean(normalized && normalized !== '/' && !EXCLUDED_COLLECT_PATHS.has(normalized))
  })
}

function sameTablePaths(a: CollectionInfo[], b: CollectionInfo[]): boolean {
  return a.length === b.length && a.every((item, idx) => item.path === b[idx]?.path)
}

function loadCollectTables(): Promise<CollectionInfo[]> {
  return loadRootCollections().then(filterCollectTables)
}

function collectOpenRow(row: { id?: unknown; tablePath?: unknown; sourceId?: unknown }) {
  const stamp = stampRowOpenTarget(row)
  if (!stamp) return false
  return { kind: 'record' as const, recordId: stamp.recordId, collection: stamp.collection }
}

const collectChrome: CollectionChrome = {
  openRow: collectOpenRow,
}

export function TagFieldsPanel({ record }: FsDetailTabProps) {
  const tagId = String(record.id ?? '').trim()
  const tagTitle = String(record.title ?? tagId)
  const [focusTarget, setFocusTarget] = useState(() => getDetailTabFieldFocus(tagId))

  useEffect(() => {
    setFocusTarget(getDetailTabFieldFocus(tagId))
    return subscribeDetailTabFieldFocus(tagId, setFocusTarget)
  }, [tagId])

  return (
    <TagFieldsTable
      tagId={tagId}
      tagTitle={tagTitle}
      focusFieldKey={focusTarget?.key ?? null}
      focusSeq={focusTarget?.seq ?? 0}
    />
  )
}

export function TagCollectPanel({ record, openRecord }: FsDetailTabProps) {
  const tagId = String(record.id ?? '').trim()
  const tagTitle = String(record.title ?? tagId)
  const lockedFilters = useMemo(() => ({ tag: tagId }), [tagId])
  const [tables, setTables] = useState<CollectionInfo[]>(() => filterCollectTables(peekRootCollections() ?? []))

  useEffect(() => {
    const cached = peekRootCollections()
    if (cached) {
      const filtered = filterCollectTables(cached)
      setTables((prev) => (sameTablePaths(prev, filtered) ? prev : filtered))
      return
    }
    let alive = true
    void loadCollectTables().then((listed) => {
      if (alive && listed.length) {
        setTables((prev) => (sameTablePaths(prev, listed) ? prev : listed))
      }
    })
    return () => {
      alive = false
    }
  }, [])

  return (
    <CollectionBrowser
      embed
      sheet
      chrome={collectChrome}
      collectionPath={DATA_COLLECTION_PATH}
      title={tagTitle}
      blurb=""
      tables={tables}
      lockedFilters={lockedFilters}
      onOpenRecord={(recordId, _viewId, collection) => openRecord?.(recordId, collection)}
      onOpenRow={(row) => {
        const stamp = stampRowOpenTarget(row)
        if (stamp) openRecord?.(stamp.recordId, stamp.collection)
        return true
      }}
    />
  )
}

export function TagMentionsPanel({ record, openRecord }: FsDetailTabProps) {
  const tagId = String(record.id ?? '').trim()
  const tagTitle = String(record.title ?? tagId)
  const isRealTag = Boolean(tagId && !tagId.includes('::'))
  const backlinks = useRecordBacklinks(isRealTag ? `${TAGS_COLLECTION_PATH}/${tagId}` : null)

  return (
    <TagMentionsTable
      tagId={tagId}
      tagTitle={tagTitle}
      items={backlinks.mentions}
      highlightId={`tag/${tagId}`}
      onOpenRecord={openRecord}
    />
  )
}

export function TagCollectBoard({
  record,
  openRecord,
  children,
}: {
  record: { id: string; title?: unknown; fieldCount?: unknown; stampCount?: unknown }
  openRecord?: (recordId: string, collection?: string) => void
  children?: ReactNode
}) {
  const t = useT(FS_NAMESPACE)
  const tagId = String(record.id ?? '').trim()
  const tagTitle = String(record.title ?? tagId)
  const isRealTag = Boolean(tagId && !tagId.includes('::'))
  const hasDetail = children !== undefined && children !== null
  const lockedFilters = useMemo(() => ({ tag: tagId }), [tagId])
  const [tab, setTab] = useState<TagBoardTab>(() => (hasDetail ? 'detail' : 'fields'))
  const [focusTarget, setFocusTarget] = useState<{ key: string; seq: number } | null>(null)
  const [catalog, setCatalog] = useState(() => loadTags())
  const [tables, setTables] = useState<CollectionInfo[]>(() => filterCollectTables(peekRootCollections() ?? []))
  const backlinks = useRecordBacklinks(isRealTag ? `${TAGS_COLLECTION_PATH}/${tagId}` : null)

  const activeTab: TagBoardTab = !hasDetail && tab === 'detail' ? 'fields' : tab

  useEffect(() => subscribeTags(undefined, () => setCatalog(loadTags())), [])

  useEffect(() => {
    setFocusTarget(null)
  }, [tagId])

  useEffect(() => {
    return onFsdbEvent(TAG_DETAIL_TAB_EVENT, (detail) => {
      if (!detail || detail.tagId !== tagId) return
      const nextTab = !hasDetail && detail.tab === 'detail' ? 'fields' : detail.tab
      setTab(nextTab)
      if (detail.fieldKey) {
        setFocusTarget({ key: detail.fieldKey, seq: Date.now() })
      }
    })
  }, [tagId, hasDetail])

  useEffect(() => {
    if (!hasDetail) return
    const onFocusContent = (event: Event) => {
      const detail = (event as CustomEvent<{ recordId?: string } | undefined>).detail
      if (detail?.recordId && detail.recordId !== tagId) return
      setTab('detail')
    }
    window.addEventListener(FOCUS_RECORD_CONTENT, onFocusContent)
    return () => window.removeEventListener(FOCUS_RECORD_CONTENT, onFocusContent)
  }, [tagId, hasDetail])

  useEffect(() => {
    if (activeTab !== 'collect') return
    const cached = peekRootCollections()
    if (cached) {
      const filtered = filterCollectTables(cached)
      setTables((prev) => (sameTablePaths(prev, filtered) ? prev : filtered))
      return
    }
    let alive = true
    void loadCollectTables().then((listed) => {
      if (alive && listed.length) {
        setTables((prev) => (sameTablePaths(prev, listed) ? prev : listed))
      }
    })
    return () => {
      alive = false
    }
  }, [activeTab])

  if (!isRealTag) return hasDetail ? <>{children}</> : null

  const liveTag = catalog.find((item) => item.id === tagId)
  const fieldCount = liveTag
    ? liveTag.fields.filter((field) => !field.deleted).length
    : Number(record.fieldCount ?? 0) || 0
  const stampCount = Number(record.stampCount ?? 0) || 0
  const mentionsCount = backlinks.counts.mentions

  const tabsBar = (
    <div className="fsdb-tag-board-tabs-wrap">
      <div className="fsdb-tag-board-tabs" role="tablist" aria-label={t('tag.collect.tabsAria')}>
        {hasDetail ? (
          <button
            type="button"
            role="tab"
            id="fsdb-tag-tab-detail"
            aria-selected={activeTab === 'detail'}
            aria-controls="fsdb-tag-panel-detail"
            className={`fsdb-tag-board-tab${activeTab === 'detail' ? ' is-on' : ''}`}
            data-testid="fsdb-tag-tab-detail"
            onClick={() => setTab('detail')}
          >
            <DocumentTextIcon aria-hidden className="size-3.5" />
            <span>{t('tag.collect.tabDetail')}</span>
          </button>
        ) : null}
        <button
          type="button"
          role="tab"
          id="fsdb-tag-tab-fields"
          aria-selected={activeTab === 'fields'}
          aria-controls="fsdb-tag-panel-fields"
          className={`fsdb-tag-board-tab${activeTab === 'fields' ? ' is-on' : ''}`}
          data-testid="fsdb-tag-tab-fields"
          onClick={() => setTab('fields')}
        >
          <ListBulletIcon aria-hidden className="size-3.5" />
          <span>{t('tag.collect.tabFields')}</span>
          <span className="fsdb-tag-board-tab-count">{fieldCount}</span>
        </button>
        <button
          type="button"
          role="tab"
          id="fsdb-tag-tab-collect"
          aria-selected={activeTab === 'collect'}
          aria-controls="fsdb-tag-panel-collect"
          className={`fsdb-tag-board-tab${activeTab === 'collect' ? ' is-on' : ''}`}
          data-testid="fsdb-tag-tab-collect"
          onClick={() => setTab('collect')}
        >
          <RectangleStackIcon aria-hidden className="size-3.5" />
          <span>{t('tag.collect.tabReferences')}</span>
          <span className="fsdb-tag-board-tab-count">{stampCount}</span>
        </button>
        <button
          type="button"
          role="tab"
          id="fsdb-tag-tab-mentions"
          aria-selected={activeTab === 'mentions'}
          aria-controls="fsdb-tag-panel-mentions"
          className={`fsdb-tag-board-tab${activeTab === 'mentions' ? ' is-on' : ''}`}
          data-testid="fsdb-tag-tab-mentions"
          onClick={() => setTab('mentions')}
        >
          <AtSymbolIcon aria-hidden className="size-3.5" />
          <span>{t('tag.collect.tabMentions')}</span>
          <span className="fsdb-tag-board-tab-count">{mentionsCount}</span>
        </button>
      </div>
    </div>
  )

  if (activeTab === 'detail' && hasDetail) {
    return (
      <>
        <div
          className="fsdb-tag-collect is-tabs-only"
          data-testid="fsdb-tag-collect"
          data-active-tab="detail"
        >
          {tabsBar}
        </div>
        {children}
      </>
    )
  }

  return (
    <div
      className="fsdb-tag-collect"
      data-testid="fsdb-tag-collect"
      data-active-tab={activeTab}
    >
      {tabsBar}
      {activeTab === 'fields' ? (
        <div
          id="fsdb-tag-panel-fields"
          role="tabpanel"
          aria-labelledby="fsdb-tag-tab-fields"
          className="fsdb-tag-board-panel is-browser"
        >
          <TagFieldsTable
            tagId={tagId}
            tagTitle={tagTitle}
            focusFieldKey={focusTarget?.key ?? null}
            focusSeq={focusTarget?.seq ?? 0}
          />
        </div>
      ) : activeTab === 'collect' ? (
        <div
          id="fsdb-tag-panel-collect"
          role="tabpanel"
          aria-labelledby="fsdb-tag-tab-collect"
          className="fsdb-tag-board-panel is-browser is-collect"
        >
          <CollectionBrowser
            embed
            sheet
            chrome={collectChrome}
            collectionPath={DATA_COLLECTION_PATH}
            title={tagTitle}
            blurb=""
            tables={tables}
            lockedFilters={lockedFilters}
            onOpenRecord={(recordId, _viewId, collection) => openRecord?.(recordId, collection)}
            onOpenRow={(row) => {
              const stamp = stampRowOpenTarget(row)
              if (stamp) openRecord?.(stamp.recordId, stamp.collection)
              return true
            }}
          />
        </div>
      ) : (
        <div
          id="fsdb-tag-panel-mentions"
          role="tabpanel"
          aria-labelledby="fsdb-tag-tab-mentions"
          className="fsdb-tag-board-panel is-browser is-mentions"
        >
          <TagMentionsTable
            tagId={tagId}
            tagTitle={tagTitle}
            items={backlinks.mentions}
            highlightId={`tag/${tagId}`}
            onOpenRecord={openRecord}
          />
        </div>
      )}
    </div>
  )
}
