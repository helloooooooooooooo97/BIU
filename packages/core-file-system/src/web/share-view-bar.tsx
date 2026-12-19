import { useRef, useState } from 'react'
import {
  AdjustmentsHorizontalIcon,
  ArrowPathIcon,
  ArrowsUpDownIcon,
  Bars3BottomLeftIcon,
  EllipsisHorizontalIcon,
  EyeIcon,
  FunnelIcon,
  MagnifyingGlassIcon,
} from '@heroicons/react/24/outline'
import { HeadlessDismiss, HEADLESS_DISMISS_IGNORE } from '@biu/biu-ui/headless-dismiss'
import { useT } from '@biu/public-i18n/react'
import type { CollectionSchema, CollectionSchemaPack, DbRecord, FieldType } from '@biu/type-file-system'
import { countFilterRules, isCustomSorts, parseTagFlatColumnKey } from '../query-logic.ts'
import { defaultColumnKeys, filterFieldValueOptions, flattenTagColumns, resolveFieldType, tagColumnTitle } from './fields.ts'
import { FS_NAMESPACE } from './locales/index.ts'
import { loadTags } from './tag-catalog.ts'
import { FieldGlyph, ModeGlyph, VIEW_MODES } from './fsdb-cells.tsx'
import { CheckRow } from './controls.tsx'
import { FlyoutEmpty, SearchableFlyout, flyoutQueryMatch } from './flyout-search.tsx'
import { FilterQueryMenu, QueryFlyout, SortQueryMenu, type QueryField } from './query-menus.tsx'
import { shareTableColumns } from './share-table.tsx'
import type { ShareQueryState } from './share-query.ts'

const QUERY_NEST_IGNORE = `${HEADLESS_DISMISS_IGNORE}, .db-search-menu, .fsdb-cellselect-menu, .fsdb-query-drag-overlay, [data-fsdb-sort-overlay]`

function queryFieldsOf(schema: CollectionSchema, tags: CollectionSchemaPack[] = []): QueryField[] {
  const body = schema.contentField
  const schemaFields = Object.entries(schema.fields)
    .filter(([key, field]) => key !== body && resolveFieldType(field) !== 'file' && resolveFieldType(field) !== 'action')
    .map(([key, field]) => ({ key, field, kind: resolveFieldType(field) as FieldType }))
  const tagFields = flattenTagColumns(tags).map((col) => ({
    key: col.key,
    field: { ...col.field, label: tagColumnTitle(col) },
    kind: col.kind as FieldType,
  }))
  return [...schemaFields, ...tagFields]
}

function allColumnKeys(schema: CollectionSchema, tags: CollectionSchemaPack[] = []) {
  return shareTableColumns(
    schema,
    { columns: [...defaultColumnKeys(schema, Object.keys(schema.fields)), ...flattenTagColumns(tags).map((col) => col.key)] },
    undefined,
    tags,
  ).map((item) => item.key)
}

export function ShareViewQueryBar({
  schema,
  records,
  state,
  onChange,
  onRefresh,
  refreshing = false,
  tags = [],
}: {
  schema: CollectionSchema
  records: DbRecord[]
  state: ShareQueryState
  onChange: (next: ShareQueryState) => void
  onRefresh?: () => void
  refreshing?: boolean
  tags?: CollectionSchemaPack[]
}) {
  const t = useT(FS_NAMESPACE)
  const fields = queryFieldsOf(schema, tags)
  const sortFields = fields.filter((item) => item.field.sortable !== false)
  const filterActive = countFilterRules(state.filterTree) > 0
  const sortCustom = isCustomSorts(state.sorts, schema.labelField)
  const defaults = allColumnKeys(schema, tags)
  const visible = (state.columns.length ? state.columns : defaults).filter((key) => schema.fields[key] || parseTagFlatColumnKey(key))
  const searchRef = useRef<HTMLDivElement>(null)
  const modeRef = useRef<HTMLDivElement>(null)
  const sortRef = useRef<HTMLDivElement>(null)
  const filterRef = useRef<HTMLDivElement>(null)
  const columnRef = useRef<HTMLDivElement>(null)
  const configRef = useRef<HTMLDivElement>(null)
  const [searchOpen, setSearchOpen] = useState(Boolean(state.q))
  const [modeOpen, setModeOpen] = useState(false)
  const [sortOpen, setSortOpen] = useState(false)
  const [filterOpen, setFilterOpen] = useState(false)
  const [columnOpen, setColumnOpen] = useState(false)
  const [configOpen, setConfigOpen] = useState(false)
  const searchExpanded = searchOpen || Boolean(state.q)

  function valueOptions(item: QueryField) {
    return filterFieldValueOptions(records, item.key, item.field, tags.length ? tags : loadTags())
  }

  function toggleColumn(key: string) {
    if (key === schema.labelField) return
    const current = visible.includes(key) ? visible.filter((item) => item !== key) : pinVisible([...visible, key])
    onChange({ ...state, columns: current })
  }

  function pinVisible(keys: string[]) {
    const label = schema.labelField
    if (!label || keys.includes(label)) return keys
    return [label, ...keys]
  }

  return (
    <div
      className="tasks-toolbar"
      data-testid="fsdb-share-query"
      onMouseDown={(event) => {
        const target = event.target as HTMLElement
        if (target.closest('input,textarea,select,[contenteditable="true"]')) return
        if (target.closest('button,[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"]')) {
          event.preventDefault()
        }
      }}
    >
      <div className="tasks-toolbar-left" />
      <div className={`tasks-toolbar-right${searchExpanded ? ' is-searching' : ''}`}>
        <HeadlessDismiss
          enabled={searchExpanded}
          onDismiss={() => {
            if (!state.q) setSearchOpen(false)
          }}
        >
          <div className={`tasks-search-wrap${searchExpanded ? ' is-open' : ''}`} ref={searchRef}>
            <button
              type="button"
              className={`tasks-sort-btn${searchExpanded ? ' is-active' : ''}`}
              aria-label={t('share.viewBar.search')}
              aria-expanded={searchExpanded}
              title={t('share.viewBar.search')}
              onClick={() => setSearchOpen((open) => (searchExpanded && !state.q ? false : true))}
            >
              <MagnifyingGlassIcon aria-hidden className="size-[14px]" />
            </button>
            {searchExpanded ? (
              <input
                className="tasks-search"
                value={state.q}
                placeholder={t('share.viewBar.search')}
                aria-label={t('share.viewBar.search')}
                data-testid="fsdb-share-search"
                onChange={(event) => onChange({ ...state, q: event.target.value })}
              />
            ) : null}
          </div>
        </HeadlessDismiss>
        {!searchExpanded ? (
        <>
        <div className="tasks-sort-wrap" ref={modeRef}>
          <button
            type="button"
            className={`tasks-sort-btn${modeOpen ? ' is-active' : ''}`}
            aria-label={t('share.viewBar.viewModeAria')}
            title={t('share.viewBar.modeTableTitle')}
            onClick={() => setModeOpen((open) => !open)}
          >
            <ModeGlyph id="table" />
          </button>
          {modeOpen ? (
            <HeadlessDismiss onDismiss={() => setModeOpen(false)} insideRef={modeRef}>
              <SearchableFlyout className="tasks-sort-menu">
                {(q) => {
                  const modes = VIEW_MODES.filter((opt) => flyoutQueryMatch(opt.label, q))
                  return (
                    <>
                {modes.map((opt) => (
                  <CheckRow
                    key={opt.id}
                    icon={<ModeGlyph id={opt.id} />}
                    label={opt.label}
                    on={opt.id === 'table'}
                    locked={opt.id === 'table'}
                    onToggle={() => setModeOpen(false)}
                  />
                ))}
                {q.trim() && !modes.length ? <FlyoutEmpty /> : null}
                    </>
                  )
                }}
              </SearchableFlyout>
            </HeadlessDismiss>
          ) : null}
        </div>
        <div className="tasks-sort-wrap" ref={sortRef}>
          <button
            type="button"
            className={`tasks-sort-btn${sortOpen ? ' is-active' : ''}${sortCustom ? ' is-custom' : ''}`}
            aria-label={t('share.viewBar.sort')}
            title={sortCustom ? t('share.viewBar.sortCount', { count: state.sorts.length }) : t('share.viewBar.sort')}
            onClick={() => setSortOpen((open) => !open)}
          >
            <ArrowsUpDownIcon aria-hidden className="size-[14px]" />
            {sortCustom ? <span className="tasks-sort-dot" aria-hidden /> : null}
          </button>
          {sortOpen ? (
            <QueryFlyout
              anchorRef={sortRef}
              onClose={() => setSortOpen(false)}
              ignoreSelector={QUERY_NEST_IGNORE}
              inside={(node) => node instanceof Element && Boolean(node.closest('.db-search-menu, .fsdb-cellselect-menu, .fsdb-query-drag-overlay, [data-fsdb-sort-overlay]'))}
            >
              <SortQueryMenu sorts={state.sorts} fields={sortFields} onChange={(sorts) => onChange({ ...state, sorts })} />
            </QueryFlyout>
          ) : null}
        </div>
        <div className="tasks-filter-btn-wrap" ref={filterRef}>
          <button
            type="button"
            className={`tasks-refresh tasks-rbar-btn${filterOpen || filterActive ? ' is-active' : ''}`}
            aria-label={t('share.viewBar.filter')}
            title={filterActive ? t('share.viewBar.filterCount', { count: countFilterRules(state.filterTree) }) : t('share.viewBar.filter')}
            onClick={() => setFilterOpen((open) => !open)}
          >
            <FunnelIcon aria-hidden className="size-[14px]" />
            {filterActive ? <span className="tasks-filter-dot" aria-hidden /> : null}
          </button>
          {filterOpen ? (
            <QueryFlyout
              anchorRef={filterRef}
              onClose={() => setFilterOpen(false)}
              ignoreSelector={QUERY_NEST_IGNORE}
              inside={(node) => node instanceof Element && Boolean(node.closest('.db-search-menu, .fsdb-cellselect-menu, .fsdb-query-drag-overlay, [data-fsdb-sort-overlay]'))}
            >
              <FilterQueryMenu
                tree={state.filterTree}
                fields={fields}
                valueOptions={valueOptions}
                onChange={(filterTree) => onChange({ ...state, filterTree })}
              />
            </QueryFlyout>
          ) : null}
        </div>
        <div className="tasks-sort-wrap" ref={columnRef}>
          <button
            type="button"
            className={`tasks-sort-btn${columnOpen ? ' is-active' : ''}`}
            aria-label={t('share.viewBar.visibleColumns')}
            title={t('share.viewBar.visibleColumns')}
            onClick={() => setColumnOpen((open) => !open)}
          >
            <EyeIcon aria-hidden className="size-[14px]" />
          </button>
          {columnOpen ? (
            <HeadlessDismiss onDismiss={() => setColumnOpen(false)} insideRef={columnRef}>
              <SearchableFlyout className="tasks-sort-menu fsdb-col-menu">
                {(q) => {
                  const hits = fields.filter((item) => flyoutQueryMatch(item.field.label ?? item.key, q))
                  return (
                <div className="fsdb-col-menu-list">
                  {hits.map((item) => (
                    <CheckRow
                      key={item.key}
                      icon={<FieldGlyph kind={item.kind} />}
                      label={item.field.label ?? item.key}
                      on={visible.includes(item.key)}
                      locked={item.key === schema.labelField}
                      onToggle={() => toggleColumn(item.key)}
                    />
                  ))}
                  {q.trim() && !hits.length ? <FlyoutEmpty /> : null}
                </div>
                  )
                }}
              </SearchableFlyout>
            </HeadlessDismiss>
          ) : null}
        </div>
        <div className="tasks-filter-btn-wrap" ref={configRef}>
          <button
            type="button"
            className={`tasks-refresh tasks-rbar-btn${configOpen ? ' is-active' : ''}`}
            aria-label={t('share.viewBar.tableConfigAria')}
            title={t('share.viewBar.tableDisplayTitle')}
            onClick={() => setConfigOpen((open) => !open)}
          >
            <AdjustmentsHorizontalIcon aria-hidden className="size-[14px]" />
          </button>
          {configOpen ? (
            <HeadlessDismiss onDismiss={() => setConfigOpen(false)} insideRef={configRef}>
              <SearchableFlyout className="tasks-filter-menu">
                {(q) => {
                  const wrapLabel = t('share.viewBar.wrapCell')
                  const truncLabel = t('share.viewBar.truncateText')
                  const wrap = flyoutQueryMatch(wrapLabel, q)
                  const trunc = flyoutQueryMatch(truncLabel, q)
                  return (
                    <>
                {wrap ? (
                <CheckRow
                  icon={<Bars3BottomLeftIcon aria-hidden className="size-[14px]" />}
                  label={wrapLabel}
                  on={state.wrap}
                  onToggle={() => onChange({ ...state, wrap: !state.wrap })}
                />
                ) : null}
                {trunc ? (
                <CheckRow
                  icon={<EllipsisHorizontalIcon aria-hidden className="size-[14px]" />}
                  label={truncLabel}
                  on={state.truncate}
                  onToggle={() => onChange({ ...state, truncate: !state.truncate })}
                />
                ) : null}
                {q.trim() && !wrap && !trunc ? <FlyoutEmpty /> : null}
                    </>
                  )
                }}
              </SearchableFlyout>
            </HeadlessDismiss>
          ) : null}
        </div>
        <div className="fsdb-refresh-wrap">
          <button
            type="button"
            className={`tasks-refresh${refreshing ? ' is-spinning' : ''}`}
            aria-label={t('share.viewBar.refresh')}
            title={t('share.viewBar.refresh')}
            disabled={refreshing}
            onClick={() => onRefresh?.()}
          >
            <ArrowPathIcon aria-hidden className={`size-[14px]${refreshing ? ' fsdb-spin' : ''}`} />
          </button>
        </div>
        </>
        ) : null}
      </div>
    </div>
  )
}
