import './shell-search.css'
import './locales/index.ts'
import { useT } from '@biu/public-i18n/react'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { MagnifyingGlassIcon } from '@heroicons/react/24/outline'
import { TagChip, TagChips } from '@biu/biu-ui'
import {
  PER_KIND,
  SEARCH_SCOPES,
  type SearchHit,
  type SearchHitGroup,
  type SearchHitKind,
  type SearchKind,
  type SearchScopeDef,
  type SessionHint,
} from './shell-search/types.ts'
import {
  executeSearchHitOpen,
  matchActionWhen,
  openSearchHit,
  pickRecentHits,
  placedRowActions,
  pluginRecordEnabled,
  recordUpdatedAt,
  searchCollection,
  searchHref,
  tagsFromRecord,
  visibleRowActions,
} from './shell-search/record-utils.ts'
import { useGlobalSearch } from './shell-search/use-global-search.ts'
import { KindGlyph, SearchHitRow } from './shell-search/hit-row.tsx'

export type { SearchHit, SearchHitGroup, SearchHitKind, SearchKind, SearchScopeDef, SessionHint }
export {
  SEARCH_SCOPES,
  tagsFromRecord,
  pluginRecordEnabled,
  recordUpdatedAt,
  pickRecentHits,
  matchActionWhen,
  visibleRowActions,
  placedRowActions,
  searchCollection,
  openSearchHit,
  searchHref,
  executeSearchHitOpen,
  useGlobalSearch,
  KindGlyph,
  SearchHitRow,
}

export function ShellSearchPanel({
  sessions,
  onClose,
  focusSeq = 0,
  workspaceId,
  isSuperAdmin = false,
}: {
  sessions: SessionHint[]
  onClose: () => void
  focusSeq?: number
  workspaceId?: string
  isSuperAdmin?: boolean
}) {
  const t = useT('shell')
  const navigate = useNavigate()
  const inputRef = useRef<HTMLInputElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<'all' | SearchKind>('all')
  const [active, setActive] = useState(0)

  useLayoutEffect(() => {
    const node = inputRef.current
    if (!node) return
    node.focus()
  }, [focusSeq])

  const { needle, grouped, flat, busy } = useGlobalSearch({
    sessions,
    query,
    scope,
    enabled: true,
    workspaceId,
    isSuperAdmin,
  })

  const current = flat[Math.min(active, Math.max(0, flat.length - 1))]

  useLayoutEffect(() => {
    const root = bodyRef.current
    if (!root) return
    const node = root.querySelector<HTMLElement>(`[data-search-hit="${active}"]`)
    if (typeof node?.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
  }, [active, flat.length])

  const openHit = (hit: SearchHit, side: 'right' | 'left') => {
    executeSearchHitOpen(hit, side, { navigate, onDone: onClose })
  }

  const indexedGroups = useMemo(() => {
    const out: Array<{ group: (typeof grouped)[number]; entries: Array<{ item: SearchHit; index: number }> }> = []
    let idx = 0
    for (const group of grouped) {
      const entries: Array<{ item: SearchHit; index: number }> = []
      for (const item of group.items) {
        entries.push({ item, index: idx })
        idx += 1
      }
      out.push({ group, entries })
    }
    return out
  }, [grouped])

  return (
    <div
      className="shell-search-overlay"
      data-testid="shell-search-overlay"
      onClick={onClose}
    >
      <div
        className="shell-search-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('search.dialogAria')}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="shell-search-field">
          <button
            type="button"
            className="shell-search-go"
            title={t('search.search')}
            aria-label={t('search.search')}
            aria-busy={busy}
            onClick={() => inputRef.current?.focus()}
          >
            <MagnifyingGlassIcon className="size-4 shrink-0" />
          </button>
          <input
            ref={inputRef}
            className="shell-search-input"
            autoFocus
            placeholder={
              scope === 'all'
                ? t('search.placeholderAll')
                : t('search.placeholderScope', {
                    label: (() => {
                      const def = SEARCH_SCOPES.find((item) => item.id === scope)
                      return def ? t(def.labelKey) : ''
                    })(),
                  })
            }
            value={query}
            data-testid="shell-search-input"
            onChange={(event) => {
              setQuery(event.target.value)
              setActive(0)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                onClose()
                return
              }
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                setActive((prev) => Math.min(prev + 1, Math.max(0, flat.length - 1)))
                return
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault()
                setActive((prev) => Math.max(prev - 1, 0))
                return
              }
              if (event.key === 'Enter' && current) {
                event.preventDefault()
                openHit(current, event.shiftKey ? 'left' : 'right')
              }
            }}
          />
        </div>
        <div className="shell-search-scopes" role="tablist" aria-label={t('search.scopesAria')}>
          <TagChips>
            <TagChip
              id="all"
              label={t('search.scope.all')}
              active={scope === 'all'}
              icon={<KindGlyph kind="all" compact />}
              onClick={() => setScope('all')}
            />
            {SEARCH_SCOPES.map((item) => (
              <TagChip
                key={item.id}
                id={item.id}
                label={t(item.labelKey)}
                active={scope === item.id}
                icon={<KindGlyph kind={item.id} compact />}
                onClick={() => setScope(item.id)}
              />
            ))}
          </TagChips>
        </div>
        <div ref={bodyRef} className="shell-search-body" aria-busy={busy}>
          {!needle && scope === 'all' && !flat.length && !busy ? (
            <p className="shell-search-hint">
              {t('search.emptyHint', { count: PER_KIND })}
            </p>
          ) : null}
          {indexedGroups.map(({ group, entries }) => (
            <section key={group.kind} className="shell-search-group">
              {scope === 'all' ? <h3 className="shell-search-group-title">{group.label}</h3> : null}
              {entries.map(({ item, index }) => (
                <SearchHitRow
                  key={`${item.kind}:${item.id}`}
                  item={item}
                  index={index}
                  active={index === active}
                  onHover={setActive}
                  onSelect={openHit}
                />
              ))}
            </section>
          ))}
          {!busy && needle && !flat.length ? (
            <p className="shell-search-hint">{t('search.noResults', { query: query.trim() })}</p>
          ) : null}
        </div>
        <div className="shell-search-foot">
          <span>{t('search.footSearch')}</span>
          <span>{t('search.footSelect')}</span>
          <span>{t('search.footRight')}</span>
          <span>{t('search.footLeft')}</span>
          <span>{t('search.footClose')}</span>
        </div>
      </div>
    </div>
  )
}
