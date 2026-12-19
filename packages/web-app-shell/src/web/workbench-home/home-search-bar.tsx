import {
  memo,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react'
import { useI18n } from '@biu/public-i18n/react'
import {
  MagnifyingGlassIcon,
  PlusIcon,
  Squares2X2Icon,
  XMarkIcon,
} from '@heroicons/react/24/outline'
import {
  SEARCH_SCOPES,
  SearchHitRow,
  executeSearchHitOpen,
  useGlobalSearch,
  type SearchHit,
  type SearchKind,
  type SessionHint,
} from '../shell-search.tsx'
import type { WorkbenchTabMeta } from '../workbench-stage-pane.tsx'
import type { EnrichedOffer, UnifiedSearchEntry } from './types.ts'

/**
 * 独立隔离的首页全局搜索框与结果浮层：
 * 输入、hover 高亮、切换范围或收起浮层仅重渲染本组件，不再触发下方所有首页小组件与 DndContext 重绘。
 */
export const HomeSearchBar = memo(function HomeSearchBar({
  sessions,
  enrichedOffers,
  creatingPage,
  onNavigate,
  onOpenOffer,
  onCreatePage,
}: {
  sessions: SessionHint[]
  enrichedOffers: EnrichedOffer[]
  creatingPage: boolean
  onNavigate?: (to: string, opts?: { replace?: boolean }) => void
  onOpenOffer: (item: WorkbenchTabMeta, opts?: { newTab?: boolean; split?: 'right' }) => void
  onCreatePage: (title?: string, onCreated?: () => void) => Promise<void>
}) {
  const { t } = useI18n('shell')
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<'all' | SearchKind>('all')
  const [activeIndex, setActiveIndex] = useState(0)
  const [resultsDismissed, setResultsDismissed] = useState(false)

  const searchWrapRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const resultsRef = useRef<HTMLDivElement>(null)

  const trimmedQuery = query.trim()
  const isSearching = Boolean(trimmedQuery) || scope !== 'all'
  const showResults = isSearching && !resultsDismissed

  useEffect(() => {
    if (!showResults) return
    const onPointerDown = (event: PointerEvent) => {
      const wrap = searchWrapRef.current
      if (!wrap) return
      if (event.target instanceof Node && wrap.contains(event.target)) return
      setResultsDismissed(true)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [showResults])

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

  const clearSearch = useCallback(() => {
    setQuery('')
    setScope('all')
    setActiveIndex(0)
    setResultsDismissed(false)
  }, [])

  const handleSelectHit = useCallback(
    (hit: SearchHit, side: 'right' | 'left') => {
      executeSearchHitOpen(hit, side, {
        navigate: onNavigate ? (to) => onNavigate(to) : undefined,
      })
    },
    [onNavigate],
  )

  const handleShortcutClick = useCallback(
    (event: MouseEvent, item: WorkbenchTabMeta) => {
      onOpenOffer(item, event.metaKey || event.ctrlKey ? { newTab: true } : undefined)
    },
    [onOpenOffer],
  )

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      if (trimmedQuery || scope !== 'all') {
        event.preventDefault()
        clearSearch()
      }
      return
    }
    if (!isSearching) return
    if (event.key === 'ArrowDown' && unifiedEntries.length) {
      event.preventDefault()
      setActiveIndex((prev) => Math.min(prev + 1, unifiedEntries.length - 1))
      return
    }
    if (event.key === 'ArrowUp' && unifiedEntries.length) {
      event.preventDefault()
      setActiveIndex((prev) => Math.max(prev - 1, 0))
      return
    }
    if (event.key === 'Enter') {
      const current = unifiedEntries[clampedActive]
      if (!current) return
      event.preventDefault()
      if (current.kind === 'catalog') {
        onOpenOffer(
          current.offer.item,
          event.metaKey || event.ctrlKey ? { newTab: true } : undefined,
        )
      } else {
        handleSelectHit(current.hit, event.shiftKey ? 'left' : 'right')
      }
    }
  }

  const indexedRemoteGroups = useMemo(() => {
    const out: Array<{ group: (typeof remoteGroups)[number]; entries: Array<{ item: SearchHit; idx: number }> }> = []
    let cursor = matchingCatalogOffers.length
    for (const group of remoteGroups) {
      const entries: Array<{ item: SearchHit; idx: number }> = []
      for (const item of group.items) {
        entries.push({ item, idx: cursor })
        cursor += 1
      }
      out.push({ group, entries })
    }
    return out
  }, [matchingCatalogOffers.length, remoteGroups])

  return (
    <div ref={searchWrapRef} className="workbench-home-search-wrap">
      <div className={`workbench-home-search${showResults ? ' is-active' : ''}`}>
        <button
          type="button"
          className="workbench-home-search-icon"
          aria-label={t('workbench.home.globalSearch')}
          aria-busy={busy}
          onClick={() => {
            setResultsDismissed(false)
            inputRef.current?.focus()
          }}
        >
          <MagnifyingGlassIcon className="size-4 shrink-0" />
        </button>
        <input
          ref={inputRef}
          type="text"
          className="workbench-home-search-input"
          value={query}
          placeholder={t('workbench.home.searchPlaceholder')}
          aria-label={t('workbench.home.globalSearch')}
          data-testid="workbench-home-search-input"
          onFocus={() => setResultsDismissed(false)}
          onChange={(event) => {
            setQuery(event.target.value)
            setActiveIndex(0)
            setResultsDismissed(false)
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              setResultsDismissed(false)
            }
            handleSearchKeyDown(event)
          }}
        />
        {busy ? (
          <span className="workbench-home-search-status" aria-live="polite">
            {t('workbench.home.searching')}
          </span>
        ) : null}
        {trimmedQuery || scope !== 'all' ? (
          <button
            type="button"
            className="workbench-home-search-clear"
            title={t('workbench.home.clearSearchTitle')}
            aria-label={t('workbench.home.clearSearchAria')}
            data-testid="workbench-home-search-clear"
            onClick={() => {
              clearSearch()
              inputRef.current?.focus()
            }}
          >
            <XMarkIcon className="size-4 shrink-0" aria-hidden />
          </button>
        ) : (
          <button
            type="button"
            className="workbench-home-new-btn"
            disabled={creatingPage}
            aria-label={t('workbench.home.newPage')}
            title={t('workbench.home.newPage')}
            data-testid="workbench-home-new-page"
            onClick={() => void onCreatePage()}
          >
            <PlusIcon className="size-4 shrink-0" aria-hidden />
          </button>
        )}
      </div>

      {showResults ? (
        <section
          ref={resultsRef}
          className="workbench-home-results"
          aria-label={t('workbench.home.resultsAria')}
          aria-busy={busy}
          data-testid="workbench-home-results"
        >
          <div className="workbench-home-scope-bar" role="tablist" aria-label={t('search.scopesAria')}>
            <button
              type="button"
              role="tab"
              aria-selected={scope === 'all'}
              className={`workbench-home-scope-tab${scope === 'all' ? ' is-active' : ''}`}
              onClick={() => {
                startTransition(() => {
                  setScope('all')
                  setActiveIndex(0)
                })
              }}
            >
              {t('search.scope.all')}
            </button>
            {SEARCH_SCOPES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={scope === item.id}
                className={`workbench-home-scope-tab${scope === item.id ? ' is-active' : ''}`}
                onClick={() => {
                  startTransition(() => {
                    setScope(item.id)
                    setActiveIndex(0)
                  })
                }}
              >
                {t(item.labelKey)}
              </button>
            ))}
          </div>

          <div className="workbench-home-results-body">
            {matchingCatalogOffers.length ? (
              <section className="shell-search-group">
                <h3 className="shell-search-group-title">{t('workbench.home.quickShortcuts')}</h3>
                {matchingCatalogOffers.map((offer, idx) => {
                  const isActive = idx === clampedActive
                  const Icon = offer.item.Icon ?? Squares2X2Icon
                  return (
                    <div
                      key={offer.item.id}
                      role="option"
                      aria-selected={isActive}
                      data-home-hit={idx}
                      data-testid={`workbench-home-catalog-hit-${offer.item.id}`}
                      className={`shell-search-hit${isActive ? ' is-active' : ''}`}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={(event) => handleShortcutClick(event, offer.item)}
                    >
                      <span className="shell-search-hit-icon" aria-hidden>
                        <Icon className="size-4 shrink-0" />
                      </span>
                      <span className="shell-search-hit-title">
                        <span className="shell-search-hit-title-text">{offer.item.label}</span>
                      </span>
                      <span className="workbench-home-hit-muted">{offer.group}</span>
                    </div>
                  )
                })}
              </section>
            ) : null}

            {indexedRemoteGroups.map(({ group, entries }) => (
              <section key={group.kind} className="shell-search-group">
                {scope === 'all' ? (
                  <h3 className="shell-search-group-title">{group.label}</h3>
                ) : null}
                {entries.map(({ item, idx }) => (
                  <div key={`${item.kind}:${item.id}`} data-home-hit={idx}>
                    <SearchHitRow
                      item={item}
                      index={idx}
                      active={idx === clampedActive}
                      onHover={setActiveIndex}
                      onSelect={handleSelectHit}
                    />
                  </div>
                ))}
              </section>
            ))}

            {!busy && !unifiedEntries.length ? (
              <div className="workbench-home-empty">
                <p className="workbench-home-empty-text">
                  {trimmedQuery ? t('workbench.home.noMatch', { query: trimmedQuery }) : t('workbench.home.emptySearchHint')}
                </p>
              </div>
            ) : null}

            {trimmedQuery ? (
              <button
                type="button"
                className="workbench-home-create-row"
                disabled={creatingPage}
                data-testid="workbench-home-create-from-query"
                onClick={() => void onCreatePage(trimmedQuery, clearSearch)}
              >
                <PlusIcon className="size-4 shrink-0" />
                <span>{t('workbench.home.createPageWithTitle', { title: trimmedQuery })}</span>
              </button>
            ) : null}
          </div>

          <div className="workbench-home-results-foot">
            <span>{t('workbench.home.footSelect')}</span>
            <span>{t('workbench.home.footOpen')}</span>
            <span>{t('workbench.home.footOpenLeft')}</span>
            <span>{t('workbench.home.footClear')}</span>
          </div>
        </section>
      ) : null}
    </div>
  )
})
