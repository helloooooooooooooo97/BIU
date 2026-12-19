import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AtSymbolIcon,
  ChevronRightIcon,
  ListBulletIcon,
  RectangleStackIcon,
} from '@heroicons/react/24/outline'
import { useT } from '@biu/public-i18n/react'
import type { CollectionInfo } from '@biu/type-file-system'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import { CollectionBrowser } from './browser.tsx'
import { BacklinksMentionsList, useRecordBacklinks } from './backlinks-panel.tsx'
import { stampRowOpenTarget } from '../catalog-views.ts'
import { normalizeCollectionPath } from '../paths.ts'
import {
  DATA_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
  TRASH_COLLECTION_PATH,
  WORKSPACE_MEMBERS_COLLECTION_PATH,
} from './database-path.ts'
import { loadRootCollections, peekRootCollections } from './db-client.ts'
import { TAG_DETAIL_TAB_EVENT, onFsdbEvent } from './fsdb-events.ts'
import { FS_NAMESPACE } from './locales/index.ts'
import { loadTags, subscribeTags } from './tag-catalog.ts'
import { TagFieldsTable } from './tag-fields-table.tsx'

type TagBoardTab = 'fields' | 'collect' | 'mentions'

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

export function TagCollectBoard({
  record,
  openRecord,
}: {
  record: { id: string; title?: unknown; fieldCount?: unknown; stampCount?: unknown }
  openRecord?: (recordId: string, collection?: string) => void
}) {
  const t = useT(FS_NAMESPACE)
  const tagId = String(record.id ?? '').trim()
  const tagTitle = String(record.title ?? tagId)
  const isRealTag = Boolean(tagId && !tagId.includes('::'))
  const lockedFilters = useMemo(() => ({ tag: tagId }), [tagId])
  const [tab, setTab] = useState<TagBoardTab>('fields')
  const [expanded, setExpanded] = useState(true)
  const [focusTarget, setFocusTarget] = useState<{ key: string; seq: number } | null>(null)
  const [catalog, setCatalog] = useState(() => loadTags())
  const [tables, setTables] = useState<CollectionInfo[]>(() => filterCollectTables(peekRootCollections() ?? []))
  const boardRef = useRef<HTMLDivElement>(null)
  const backlinks = useRecordBacklinks(isRealTag ? `${TAGS_COLLECTION_PATH}/${tagId}` : null)

  useEffect(() => subscribeTags(undefined, () => setCatalog(loadTags())), [])

  useEffect(() => {
    setFocusTarget(null)
  }, [tagId])

  useEffect(() => {
    return onFsdbEvent(TAG_DETAIL_TAB_EVENT, (detail) => {
      if (!detail || detail.tagId !== tagId) return
      setTab(detail.tab)
      setExpanded(true)
      if (detail.fieldKey) {
        setFocusTarget({ key: detail.fieldKey, seq: Date.now() })
      }
      boardRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' })
    })
  }, [tagId])

  useEffect(() => {
    if (!expanded || tab !== 'collect') return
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
  }, [expanded, tab])

  if (!isRealTag) return null

  const liveTag = catalog.find((item) => item.id === tagId)
  const fieldCount = liveTag
    ? liveTag.fields.filter((field) => !field.deleted).length
    : Number(record.fieldCount ?? 0) || 0
  const stampCount = Number(record.stampCount ?? 0) || 0
  const mentionsCount = backlinks.counts.mentions

  const handleTabClick = (next: TagBoardTab) => {
    if (expanded && tab === next) {
      setExpanded(false)
      return
    }
    setTab(next)
    setExpanded(true)
  }

  return (
    <div
      ref={boardRef}
      className={`fsdb-tag-collect${expanded ? '' : ' is-collapsed'}`}
      data-testid="fsdb-tag-collect"
      data-collapsed={expanded ? 'false' : 'true'}
    >
      <div className="fsdb-tag-board-tabs-wrap">
        <div className="fsdb-tag-board-tabs" role="tablist" aria-label={t('tag.collect.tabsAria')}>
          <button
            type="button"
            className={`fsdb-tag-board-toggle${expanded ? ' is-open' : ''}`}
            aria-expanded={expanded}
            aria-label={expanded ? t('tag.collect.collapseAria') : t('tag.collect.expandAria')}
            title={expanded ? t('tag.collect.collapseAria') : t('tag.collect.expandAria')}
            data-testid="fsdb-tag-board-toggle"
            onClick={() => setExpanded((prev) => !prev)}
          >
            <ChevronRightIcon aria-hidden className="size-3.5" />
          </button>
          <button
            type="button"
            role="tab"
            id="fsdb-tag-tab-fields"
            aria-selected={expanded && tab === 'fields'}
            aria-controls="fsdb-tag-panel-fields"
            className={`fsdb-tag-board-tab${expanded && tab === 'fields' ? ' is-on' : ''}`}
            data-testid="fsdb-tag-tab-fields"
            onClick={() => handleTabClick('fields')}
          >
            <ListBulletIcon aria-hidden className="size-3.5" />
            <span>{t('tag.collect.tabFields')}</span>
            <span className="fsdb-tag-board-tab-count">{fieldCount}</span>
          </button>
          <button
            type="button"
            role="tab"
            id="fsdb-tag-tab-collect"
            aria-selected={expanded && tab === 'collect'}
            aria-controls="fsdb-tag-panel-collect"
            className={`fsdb-tag-board-tab${expanded && tab === 'collect' ? ' is-on' : ''}`}
            data-testid="fsdb-tag-tab-collect"
            onClick={() => handleTabClick('collect')}
          >
            <RectangleStackIcon aria-hidden className="size-3.5" />
            <span>{t('tag.collect.tabReferences')}</span>
            <span className="fsdb-tag-board-tab-count">{stampCount}</span>
          </button>
          <button
            type="button"
            role="tab"
            id="fsdb-tag-tab-mentions"
            aria-selected={expanded && tab === 'mentions'}
            aria-controls="fsdb-tag-panel-mentions"
            className={`fsdb-tag-board-tab${expanded && tab === 'mentions' ? ' is-on' : ''}`}
            data-testid="fsdb-tag-tab-mentions"
            onClick={() => handleTabClick('mentions')}
          >
            <AtSymbolIcon aria-hidden className="size-3.5" />
            <span>{t('tag.collect.tabMentions')}</span>
            <span className="fsdb-tag-board-tab-count">{mentionsCount}</span>
          </button>
        </div>
      </div>

      {expanded ? (
        tab === 'fields' ? (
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
        ) : tab === 'collect' ? (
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
            className="fsdb-tag-board-panel is-backlinks"
            data-testid="fsdb-tag-mentions-panel"
          >
            <div className="fsdb-tag-board-tabs-wrap">
              <BacklinksMentionsList
                items={backlinks.mentions}
                highlightId={`tag/${tagId}`}
                loading={backlinks.loading}
                onOpenRecord={openRecord}
              />
            </div>
          </div>
        )
      ) : null}
    </div>
  )
}
