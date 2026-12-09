import { useEffect, useMemo, useRef, useState } from 'react'
import { ListBulletIcon, RectangleStackIcon } from '@heroicons/react/16/solid'
import { useT } from '@biu/public-i18n/react'
import type { CollectionInfo } from '@biu/type-file-system'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import { CollectionBrowser } from './browser.tsx'
import { stampRowOpenTarget } from '../catalog-views.ts'
import { DATA_COLLECTION_PATH } from './database-path.ts'
import { loadRootCollections, peekRootCollections } from './db-client.ts'
import { TAG_DETAIL_TAB_EVENT, onFsdbEvent } from './fsdb-events.ts'
import { FS_NAMESPACE } from './locales/index.ts'
import { loadTags, subscribeTags } from './tag-catalog.ts'
import { TagFieldsTable } from './tag-fields-table.tsx'

type TagBoardTab = 'fields' | 'collect'

function loadCollectTables(): Promise<CollectionInfo[]> {
  return loadRootCollections()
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
  const lockedFilters = useMemo(() => ({ tag: tagId }), [tagId])
  const [tab, setTab] = useState<TagBoardTab>('fields')
  const [focusTarget, setFocusTarget] = useState<{ key: string; seq: number } | null>(null)
  const [catalog, setCatalog] = useState(() => loadTags())
  const [tables, setTables] = useState<CollectionInfo[]>(() => peekRootCollections() ?? [])
  const boardRef = useRef<HTMLDivElement>(null)

  useEffect(() => subscribeTags(undefined, () => setCatalog(loadTags())), [])

  useEffect(() => {
    setFocusTarget(null)
  }, [tagId])

  useEffect(() => {
    return onFsdbEvent(TAG_DETAIL_TAB_EVENT, (detail) => {
      if (!detail || detail.tagId !== tagId) return
      setTab(detail.tab)
      if (detail.fieldKey) {
        setFocusTarget({ key: detail.fieldKey, seq: Date.now() })
      }
      boardRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' })
    })
  }, [tagId])

  useEffect(() => {
    if (tab !== 'collect') return
    const cached = peekRootCollections()
    if (cached) {
      setTables(cached)
      return
    }
    let alive = true
    void loadCollectTables().then((listed) => {
      if (alive && listed.length) setTables(listed)
    })
    return () => {
      alive = false
    }
  }, [tab])

  if (!tagId || tagId.includes('::')) return null

  const liveTag = catalog.find((item) => item.id === tagId)
  const fieldCount = liveTag
    ? liveTag.fields.filter((field) => !field.deleted).length
    : Number(record.fieldCount ?? 0) || 0
  const stampCount = Number(record.stampCount ?? 0) || 0

  return (
    <div ref={boardRef} className="fsdb-tag-collect" data-testid="fsdb-tag-collect">
      <div className="fsdb-tag-board-tabs-wrap">
        <div className="fsdb-tag-board-tabs" role="tablist" aria-label={t('tag.collect.tabsAria')}>
          <button
            type="button"
            role="tab"
            id="fsdb-tag-tab-fields"
            aria-selected={tab === 'fields'}
            aria-controls="fsdb-tag-panel-fields"
            className={`fsdb-tag-board-tab${tab === 'fields' ? ' is-on' : ''}`}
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
            aria-selected={tab === 'collect'}
            aria-controls="fsdb-tag-panel-collect"
            className={`fsdb-tag-board-tab${tab === 'collect' ? ' is-on' : ''}`}
            data-testid="fsdb-tag-tab-collect"
            onClick={() => setTab('collect')}
          >
            <RectangleStackIcon aria-hidden className="size-3.5" />
            <span>{t('tag.collect.tabReferences')}</span>
            <span className="fsdb-tag-board-tab-count">{stampCount}</span>
          </button>
        </div>
      </div>

      {tab === 'fields' ? (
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
      ) : (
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
      )}
    </div>
  )
}
