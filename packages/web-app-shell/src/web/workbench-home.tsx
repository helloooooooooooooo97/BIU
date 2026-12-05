import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import {
  MagnifyingGlassIcon,
  Squares2X2Icon,
  TableCellsIcon,
  ViewColumnsIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import { TagChip, TagChips } from '@biu/biu-ui'
import { InspectorHomeCatalog, type ShellInspectorCatalogItem } from './data-bridge.ts'
import { inspectorCollectionMeta } from './inspector-panels.ts'
import {
  KindGlyph,
  SEARCH_SCOPES,
  SearchHitRow,
  executeSearchHitOpen,
  useGlobalSearch,
  type SearchHit,
  type SearchKind,
  type SessionHint,
} from './shell-search.tsx'
import type { WorkbenchTabMeta } from './workbench-stage-pane.tsx'
import './workbench-home.css'

const HOME_VIEW_MODE_STORAGE_KEY = 'biu:workbench-home-view'

type HomeViewMode = 'grid' | 'table'

type AccentTone = 'blue' | 'purple' | 'green' | 'orange' | 'pink' | 'gold' | 'brown' | 'gray'

const COLLECTION_ACCENT_BY_PATH: Record<string, AccentTone> = {
  '/data': 'blue',
  '/pages': 'blue',
  '/agents': 'purple',
  '/channels': 'green',
  '/tags': 'orange',
  '/plugins': 'pink',
  '/skills': 'gold',
  '/mcp': 'brown',
  '/workspace-members': 'green',
  '/views': 'purple',
  '/notices': 'orange',
  '/comments': 'blue',
  '/editor-blocks': 'pink',
  '/trash': 'gray',
}

function readHomeViewMode(): HomeViewMode {
  if (typeof window === 'undefined') return 'grid'
  try {
    return window.localStorage.getItem(HOME_VIEW_MODE_STORAGE_KEY) === 'table' ? 'table' : 'grid'
  } catch {
    return 'grid'
  }
}

function writeHomeViewMode(mode: HomeViewMode) {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(HOME_VIEW_MODE_STORAGE_KEY, mode)
  } catch {
    // ignore storage errors
  }
}

function collectionAccent(path: string, groupTone: string): AccentTone {
  if (path && COLLECTION_ACCENT_BY_PATH[path]) return COLLECTION_ACCENT_BY_PATH[path]!
  if (groupTone === 'overview') return 'blue'
  if (groupTone === 'core') return 'purple'
  if (groupTone === 'public') return 'orange'
  if (groupTone === 'custom') return 'pink'
  return 'gray'
}

type EnrichedOffer = {
  item: WorkbenchTabMeta
  path: string
  group: string
  groupTone: string
  description: string
  accent: AccentTone
}

type UnifiedSearchEntry =
  | { kind: 'catalog'; offer: EnrichedOffer }
  | { kind: 'hit'; hit: SearchHit }

export interface WorkbenchHomeProps {
  leafId: string
  homeOffers: WorkbenchTabMeta[]
  homeCatalogItems: ShellInspectorCatalogItem[]
  sessions: SessionHint[]
  onNavigate?: (to: string, opts?: { replace?: boolean }) => void
  onPickOffer: (
    item: WorkbenchTabMeta,
    opts: { newTab?: boolean; split?: 'right' } | undefined,
    leafId: string,
  ) => void
}

export const WorkbenchHome = memo(function WorkbenchHome({
  leafId,
  homeOffers,
  homeCatalogItems,
  sessions,
  onNavigate,
  onPickOffer,
}: WorkbenchHomeProps) {
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<'all' | SearchKind>('all')
  const [activeIndex, setActiveIndex] = useState(0)
  const [viewMode, setViewMode] = useState<HomeViewMode>(readHomeViewMode)
  const inputRef = useRef<HTMLInputElement>(null)
  const resultsRef = useRef<HTMLDivElement>(null)

  const trimmedQuery = query.trim()
  const isSearching = Boolean(trimmedQuery) || scope !== 'all'

  const enrichedOffers = useMemo<EnrichedOffer[]>(
    () =>
      homeOffers.map((item) => {
        const meta = inspectorCollectionMeta(item.id, item.label, item.description)
        return {
          item,
          path: meta.path,
          group: meta.group,
          groupTone: meta.groupTone,
          description: meta.description,
          accent: collectionAccent(meta.path, meta.groupTone),
        }
      }),
    [homeOffers],
  )

  const groupedOffers = useMemo(() => {
    const map = new Map<string, { group: string; tone: string; items: EnrichedOffer[] }>()
    for (const offer of enrichedOffers) {
      let bucket = map.get(offer.group)
      if (!bucket) {
        bucket = { group: offer.group, tone: offer.groupTone, items: [] }
        map.set(offer.group, bucket)
      }
      bucket.items.push(offer)
    }
    return [...map.values()]
  }, [enrichedOffers])

  const { needle, grouped: remoteGroups, flat: remoteFlat, busy } = useGlobalSearch({
    sessions,
    query,
    scope,
    enabled: isSearching,
  })

  const matchingCatalogOffers = useMemo(() => {
    if (!needle || scope !== 'all') return []
    return enrichedOffers.filter((offer) => {
      const haystack = `${offer.item.label}\0${offer.path}\0${offer.group}\0${offer.description}`.toLowerCase()
      return haystack.includes(needle)
    })
  }, [enrichedOffers, needle, scope])

  const unifiedEntries = useMemo<UnifiedSearchEntry[]>(() => {
    const catalogEntries: UnifiedSearchEntry[] = matchingCatalogOffers.map((offer) => ({
      kind: 'catalog',
      offer,
    }))
    const hitEntries: UnifiedSearchEntry[] = remoteFlat.map((hit) => ({
      kind: 'hit',
      hit,
    }))
    return [...catalogEntries, ...hitEntries]
  }, [matchingCatalogOffers, remoteFlat])

  const clampedActive = unifiedEntries.length
    ? Math.min(activeIndex, unifiedEntries.length - 1)
    : 0

  useLayoutEffect(() => {
    if (!isSearching) return
    const root = resultsRef.current
    if (!root) return
    const node = root.querySelector<HTMLElement>(`[data-home-hit="${clampedActive}"]`)
    if (typeof node?.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
  }, [clampedActive, isSearching, unifiedEntries.length])

  const handleSetViewMode = useCallback((next: HomeViewMode) => {
    setViewMode(next)
    writeHomeViewMode(next)
  }, [])

  const clearSearch = useCallback(() => {
    setQuery('')
    setScope('all')
    setActiveIndex(0)
  }, [])

  const openOffer = useCallback(
    (item: WorkbenchTabMeta, opts?: { newTab?: boolean; split?: 'right' }) => {
      onPickOffer(item, opts, leafId)
    },
    [leafId, onPickOffer],
  )

  const handleSelectHit = useCallback(
    (hit: SearchHit, side: 'right' | 'left') => {
      executeSearchHitOpen(hit, side, {
        navigate: onNavigate ? (to) => onNavigate(to) : undefined,
      })
    },
    [onNavigate],
  )

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      if (isSearching) {
        event.preventDefault()
        clearSearch()
      }
      return
    }
    if (!isSearching || !unifiedEntries.length) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex((prev) => Math.min(prev + 1, unifiedEntries.length - 1))
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex((prev) => Math.max(prev - 1, 0))
      return
    }
    if (event.key === 'Enter') {
      const current = unifiedEntries[clampedActive]
      if (!current) return
      event.preventDefault()
      if (current.kind === 'catalog') {
        openOffer(
          current.offer.item,
          event.metaKey || event.ctrlKey ? { newTab: true } : undefined,
        )
      } else {
        handleSelectHit(current.hit, event.shiftKey ? 'left' : 'right')
      }
    }
  }

  const handleCardClick = (event: MouseEvent, item: WorkbenchTabMeta) => {
    openOffer(item, event.metaKey || event.ctrlKey ? { newTab: true } : undefined)
  }

  const handleCardAuxClick = (event: MouseEvent, item: WorkbenchTabMeta) => {
    if (event.button === 1) {
      event.preventDefault()
      openOffer(item, { newTab: true })
    }
  }

  const activeScopeLabel =
    scope === 'all' ? '' : (SEARCH_SCOPES.find((item) => item.id === scope)?.label ?? '')

  let hitCursor = -1

  return (
    <div className="workbench-home" data-testid="workbench-home">
      <div className={`workbench-home-inner${viewMode === 'table' && !isSearching ? ' is-table-mode' : ''}`}>
        <header className="workbench-home-hero">
          <div className="workbench-home-search-wrap">
            <div className={`workbench-home-search${isSearching ? ' is-active' : ''}`}>
              <button
                type="button"
                className="workbench-home-search-icon"
                aria-label="全局搜索"
                aria-busy={busy}
                onClick={() => inputRef.current?.focus()}
              >
                <MagnifyingGlassIcon className="size-4 shrink-0" />
              </button>
              <input
                ref={inputRef}
                type="text"
                className="workbench-home-search-input"
                value={query}
                placeholder={
                  scope === 'all'
                    ? '全局搜索页面、视图、代理、标签、插件、聊天记录或数据目录…'
                    : `搜索${activeScopeLabel}…`
                }
                aria-label="全局搜索"
                data-testid="workbench-home-search-input"
                onChange={(event) => {
                  setQuery(event.target.value)
                  setActiveIndex(0)
                }}
                onKeyDown={handleSearchKeyDown}
              />
              {busy ? (
                <span className="workbench-home-search-status" aria-live="polite">
                  搜索中…
                </span>
              ) : null}
              {isSearching ? (
                <button
                  type="button"
                  className="workbench-home-search-clear"
                  title="清空搜索 (Esc)"
                  aria-label="清空搜索"
                  data-testid="workbench-home-search-clear"
                  onClick={() => {
                    clearSearch()
                    inputRef.current?.focus()
                  }}
                >
                  <XMarkIcon className="size-3.5 shrink-0" />
                </button>
              ) : (
                <span className="workbench-home-search-kbd" aria-hidden>
                  ⌘F
                </span>
              )}
            </div>
            <div className="workbench-home-scopes" role="tablist" aria-label="搜索范围">
              <TagChips>
                <TagChip
                  id="all"
                  label="全部"
                  active={scope === 'all'}
                  icon={<KindGlyph kind="all" compact />}
                  onClick={() => {
                    setScope('all')
                    setActiveIndex(0)
                  }}
                />
                {SEARCH_SCOPES.map((item) => (
                  <TagChip
                    key={item.id}
                    id={item.id}
                    label={item.label}
                    active={scope === item.id}
                    icon={<KindGlyph kind={item.id} compact />}
                    onClick={() => {
                      setScope(item.id)
                      setActiveIndex(0)
                    }}
                  />
                ))}
              </TagChips>
            </div>
          </div>
        </header>

        {isSearching ? (
          <section
            ref={resultsRef}
            className="workbench-home-results"
            aria-label="全局搜索结果"
            aria-busy={busy}
            data-testid="workbench-home-results"
          >
            <div className="workbench-home-results-body">
              {matchingCatalogOffers.length ? (
                <section className="shell-search-group">
                  <h3 className="shell-search-group-title">数据目录</h3>
                  {matchingCatalogOffers.map((offer) => {
                    hitCursor += 1
                    const idx = hitCursor
                    const isActive = idx === clampedActive
                    const Icon = offer.item.Icon ?? Squares2X2Icon
                    return (
                      <div
                        key={offer.item.id}
                        role="option"
                        aria-selected={isActive}
                        data-home-hit={idx}
                        data-testid={`workbench-home-catalog-hit-${offer.item.id}`}
                        className={`shell-search-hit workbench-home-catalog-hit${isActive ? ' is-active' : ''}`}
                        onMouseEnter={() => setActiveIndex(idx)}
                        onClick={(event) => handleCardClick(event, offer.item)}
                      >
                        <span
                          className={`workbench-home-mini-badge is-${offer.accent}`}
                          aria-hidden
                        >
                          <Icon className="size-3.5 shrink-0" />
                        </span>
                        <span className="shell-search-hit-title">
                          <span className="shell-search-hit-title-text">{offer.item.label}</span>
                          {offer.path ? (
                            <span className="workbench-home-hit-path">{offer.path}</span>
                          ) : null}
                        </span>
                        <span className="workbench-home-hit-group">{offer.group}</span>
                      </div>
                    )
                  })}
                </section>
              ) : null}

              {remoteGroups.map((group) => (
                <section key={group.kind} className="shell-search-group">
                  {scope === 'all' ? (
                    <h3 className="shell-search-group-title">{group.label}</h3>
                  ) : null}
                  {group.items.map((item) => {
                    hitCursor += 1
                    const idx = hitCursor
                    return (
                      <div key={`${item.kind}:${item.id}`} data-home-hit={idx}>
                        <SearchHitRow
                          item={item}
                          index={idx}
                          active={idx === clampedActive}
                          onHover={setActiveIndex}
                          onSelect={handleSelectHit}
                        />
                      </div>
                    )
                  })}
                </section>
              ))}

              {!busy && !unifiedEntries.length ? (
                <div className="workbench-home-empty">
                  <p className="workbench-home-empty-text">
                    {trimmedQuery
                      ? `没有匹配「${trimmedQuery}」的结果`
                      : `暂无${activeScopeLabel}记录`}
                  </p>
                  <button
                    type="button"
                    className="workbench-home-empty-reset"
                    onClick={() => {
                      clearSearch()
                      inputRef.current?.focus()
                    }}
                  >
                    返回数据目录
                  </button>
                </div>
              ) : null}
            </div>
            <div className="workbench-home-results-foot">
              <span>↑↓ 选择</span>
              <span>↵ 打开</span>
              <span>⇧↵ 左侧打开</span>
              <span>Esc 返回目录</span>
            </div>
          </section>
        ) : (
          <section className="workbench-home-directory" aria-label="数据目录">
            <div className="workbench-home-dir-bar">
              <div className="workbench-home-dir-heading">
                <span className="workbench-home-dir-title">数据目录</span>
                <span className="workbench-home-dir-count">{enrichedOffers.length}</span>
              </div>
              <div className="workbench-home-view-switch" role="group" aria-label="展示方式">
                <button
                  type="button"
                  className={`workbench-home-view-btn${viewMode === 'grid' ? ' is-active' : ''}`}
                  aria-pressed={viewMode === 'grid'}
                  title="卡片视图"
                  data-testid="workbench-home-view-grid"
                  onClick={() => handleSetViewMode('grid')}
                >
                  <Squares2X2Icon className="size-3.5 shrink-0" />
                  <span>卡片</span>
                </button>
                <button
                  type="button"
                  className={`workbench-home-view-btn${viewMode === 'table' ? ' is-active' : ''}`}
                  aria-pressed={viewMode === 'table'}
                  title="表格目录视图"
                  data-testid="workbench-home-view-table"
                  onClick={() => handleSetViewMode('table')}
                >
                  <TableCellsIcon className="size-3.5 shrink-0" />
                  <span>表格</span>
                </button>
              </div>
            </div>

            {viewMode === 'table' ? (
              <div className="workbench-home-table-host" data-testid="workbench-home-table-host">
                <InspectorHomeCatalog
                  items={homeCatalogItems}
                  onPick={(id, opts) => {
                    const hit = homeOffers.find((item) => item.id === id)
                    if (hit) openOffer(hit, opts)
                  }}
                  fallback={
                    <div className="inspector-empty-table-wrap">
                      <table className="inspector-empty-table" aria-label="数据目录">
                        <thead>
                          <tr>
                            <th scope="col">数据项</th>
                            <th scope="col">分类</th>
                            <th scope="col">作用与说明</th>
                          </tr>
                        </thead>
                        <tbody>
                          {enrichedOffers.map((offer) => {
                            const Icon = offer.item.Icon ?? Squares2X2Icon
                            return (
                              <tr
                                key={offer.item.id}
                                className="inspector-empty-row"
                                onClick={(event) => handleCardClick(event, offer.item)}
                                data-testid={`inspector-empty-${offer.item.id}`}
                              >
                                <td className="inspector-empty-name">
                                  <span className="inspector-empty-name-in">
                                    <Icon className="size-4 shrink-0" />
                                    <span>{offer.item.label}</span>
                                  </span>
                                </td>
                                <td className="inspector-empty-group">{offer.group}</td>
                                <td className="inspector-empty-desc">{offer.description}</td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                  }
                />
              </div>
            ) : (
              <div className="workbench-home-groups" data-testid="workbench-home-grid">
                {groupedOffers.map((section) => (
                  <div key={section.group} className="workbench-home-group">
                    <h2 className="workbench-home-group-title">{section.group}</h2>
                    <div className="workbench-home-grid">
                      {section.items.map((offer) => {
                        const Icon = offer.item.Icon ?? Squares2X2Icon
                        return (
                          <div
                            key={offer.item.id}
                            className="workbench-home-card"
                            role="button"
                            tabIndex={0}
                            data-testid={`inspector-empty-${offer.item.id}`}
                            data-collection-path={offer.path}
                            onClick={(event) => handleCardClick(event, offer.item)}
                            onAuxClick={(event) => handleCardAuxClick(event, offer.item)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault()
                                openOffer(
                                  offer.item,
                                  event.metaKey || event.ctrlKey ? { newTab: true } : undefined,
                                )
                              }
                            }}
                          >
                            <div className="workbench-home-card-top">
                              <span className={`workbench-home-card-icon is-${offer.accent}`} aria-hidden>
                                <Icon className="size-5 shrink-0" />
                              </span>
                              <button
                                type="button"
                                className="workbench-home-card-split"
                                title="在右侧分栏打开"
                                aria-label={`在右侧分栏打开 ${offer.item.label}`}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  openOffer(offer.item, { split: 'right' })
                                }}
                              >
                                <ViewColumnsIcon className="size-3.5 shrink-0" />
                              </button>
                            </div>
                            <div className="workbench-home-card-meta">
                              <span className="workbench-home-card-title">{offer.item.label}</span>
                              {offer.path ? (
                                <span className="workbench-home-card-path">{offer.path}</span>
                              ) : null}
                            </div>
                            <p className="workbench-home-card-desc" title={offer.description}>
                              {offer.description}
                            </p>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  )
})
