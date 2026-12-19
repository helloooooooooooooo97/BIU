import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  AtSymbolIcon,
  CheckIcon,
  ChevronDownIcon,
  DocumentTextIcon,
  ListBulletIcon,
  RectangleStackIcon,
} from '@heroicons/react/16/solid'
import { useT } from '@biu/public-i18n/react'
import type { CollectionInfo } from '@biu/type-file-system'
import type { CollectionChrome } from '@biu/type-file-system/ui'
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
import { FOCUS_RECORD_CONTENT, TAG_DETAIL_TAB_EVENT, onFsdbEvent } from './fsdb-events.ts'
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
  const [compactTabs, setCompactTabs] = useState(false)
  const [tabMenuOpen, setTabMenuOpen] = useState(false)
  const tabsWrapRef = useRef<HTMLDivElement | null>(null)
  const tabMenuWrapRef = useRef<HTMLDivElement | null>(null)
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

  const tabCount = hasDetail ? 4 : 3
  const compactThreshold = tabCount * 92

  useEffect(() => {
    const el = tabsWrapRef.current
    if (!el) return
    const update = (width: number) => {
      if (!(width > 0)) return
      setCompactTabs((prev) => {
        const next = width < compactThreshold
        return prev === next ? prev : next
      })
    }
    update(el.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? el.getBoundingClientRect().width
      update(width)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [compactThreshold])

  useEffect(() => {
    if (!compactTabs) setTabMenuOpen(false)
  }, [compactTabs])

  useEffect(() => {
    if (!tabMenuOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (tabMenuWrapRef.current && event.target instanceof Node && tabMenuWrapRef.current.contains(event.target)) {
        return
      }
      setTabMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setTabMenuOpen(false)
    }
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [tabMenuOpen])

  if (!isRealTag) return hasDetail ? <>{children}</> : null

  const liveTag = catalog.find((item) => item.id === tagId)
  const fieldCount = liveTag
    ? liveTag.fields.filter((field) => !field.deleted).length
    : Number(record.fieldCount ?? 0) || 0
  const stampCount = Number(record.stampCount ?? 0) || 0
  const mentionsCount = backlinks.counts.mentions

  const tabItems: Array<{
    id: TagBoardTab
    label: string
    Icon: typeof DocumentTextIcon
    count?: number
  }> = [
    ...(hasDetail ? [{ id: 'detail' as const, label: t('tag.collect.tabDetail'), Icon: DocumentTextIcon }] : []),
    { id: 'fields', label: t('tag.collect.tabFields'), Icon: ListBulletIcon, count: fieldCount },
    { id: 'collect', label: t('tag.collect.tabReferences'), Icon: RectangleStackIcon, count: stampCount },
    { id: 'mentions', label: t('tag.collect.tabMentions'), Icon: AtSymbolIcon, count: mentionsCount },
  ]
  const activeTabItem = tabItems.find((item) => item.id === activeTab) ?? tabItems[0]!

  const tabsBar = (
    <div className="fsdb-tag-board-tabs-wrap">
      <div
        ref={tabsWrapRef}
        className={`fsdb-tag-board-tabs${compactTabs ? ' is-compact' : ''}`}
        role={compactTabs ? undefined : 'tablist'}
        aria-label={t('tag.collect.tabsAria')}
      >
        {compactTabs ? (
          <div ref={tabMenuWrapRef} className="fsdb-tag-board-dd-wrap">
            <button
              type="button"
              id={`fsdb-tag-tab-${activeTabItem.id}`}
              className={`fsdb-tag-board-tab is-on fsdb-tag-board-dd-trigger${tabMenuOpen ? ' is-open' : ''}`}
              aria-haspopup="menu"
              aria-expanded={tabMenuOpen}
              aria-label={t('tag.collect.tabsAria')}
              data-testid="fsdb-tag-tab-dropdown"
              onClick={() => setTabMenuOpen((prev) => !prev)}
            >
              <activeTabItem.Icon aria-hidden className="size-3.5" />
              <span>{activeTabItem.label}</span>
              {activeTabItem.count !== undefined ? (
                <span className="fsdb-tag-board-tab-count">{activeTabItem.count}</span>
              ) : null}
              <ChevronDownIcon aria-hidden className="size-3.5 fsdb-tag-board-dd-caret" />
            </button>
            {tabMenuOpen ? (
              <div
                className="fsdb-tag-board-dd-menu"
                role="menu"
                aria-label={t('tag.collect.tabsAria')}
                data-testid="fsdb-tag-tab-menu"
              >
                {tabItems.map((item) => {
                  const selected = item.id === activeTab
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      className={`fsdb-tag-board-dd-item${selected ? ' is-on' : ''}`}
                      data-testid={`fsdb-tag-tab-menu-${item.id}`}
                      onClick={() => {
                        setTab(item.id)
                        setTabMenuOpen(false)
                      }}
                    >
                      <item.Icon aria-hidden className="fsdb-tag-board-dd-icon" />
                      <span className="fsdb-tag-board-dd-label">{item.label}</span>
                      {item.count !== undefined ? (
                        <span className="fsdb-tag-board-tab-count">{item.count}</span>
                      ) : null}
                      {selected ? <CheckIcon aria-hidden className="fsdb-tag-board-dd-check" /> : null}
                    </button>
                  )
                })}
              </div>
            ) : null}
          </div>
        ) : (
          tabItems.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={`fsdb-tag-tab-${item.id}`}
              aria-selected={activeTab === item.id}
              aria-controls={`fsdb-tag-panel-${item.id}`}
              className={`fsdb-tag-board-tab${activeTab === item.id ? ' is-on' : ''}`}
              data-testid={`fsdb-tag-tab-${item.id}`}
              onClick={() => setTab(item.id)}
            >
              <item.Icon aria-hidden className="size-3.5" />
              <span>{item.label}</span>
              {item.count !== undefined ? (
                <span className="fsdb-tag-board-tab-count">{item.count}</span>
              ) : null}
            </button>
          ))
        )}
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
