import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from 'react'
import { CircleStackIcon, XMarkIcon } from '@heroicons/react/16/solid'
import { useLocale, useT } from '@biu/public-i18n/react'
import { emitAppEvent } from '@biu/web-client/app-events'
import { RecordIconView } from '@biu/biu-ui/record-icon'
import type { SlotProps } from '@biu/types/slots'
import { FSDB_CHANGE_EVENT, fsdbChangeHitsPane, parseFsdbChange, type CollectionInfo, type DbRecord } from '@biu/type-file-system'
import { FSDB_CRUMB_LABELS_EVENT, INSPECTOR_CAPTION_EVENT, onFsdbEvent } from './fsdb-events.ts'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import { parseAppPath } from '@biu/web-session-view'
import { buildCrumbs, crumbHotkeyPane, crumbParentHotkey, parentCrumbTarget, pathForCrumbTarget, type Crumb, type CrumbTarget } from './sidebar-nav.ts'
import { CrumbTrail } from './crumb-trail.tsx'
import { defaultViewId, loadRecords, loadViews, peekRecord, peekViewEmoji, rememberRecords, subscribeCrumbs, viewForPath } from './view-storage.ts'
import { readJson } from './db-client.ts'
import { displayNameForView, stampRecordId, stampRowOpenTarget } from '../catalog-views.ts'
import { DATA_COLLECTION_PATH, DATA_MODULE, DATA_MODULE_ID, databaseAllViewPath, databaseRecordPath, databaseViewPath } from './database-path.ts'
import { setViaDataCrumbs, subscribeViaDataCrumbs, viaDataCrumbsOn, viaDataViewId } from './data-chrome.ts'
import {
  getInspectorDbPath,
  isInspectorAgentWorking,
  isInspectorPaneAbandoned,
  setInspectorDbPath,
  showInInspector,
  subscribeInspectorAgentWorking,
  subscribeInspectorDbPath,
} from './inspector-db-route.ts'
import { useCordisService } from '@biu/web-slots'
import { useDatabaseUi } from './database-ui.ts'
import { CrumbItemGlyph, TableGlyph } from './nav-glyphs.tsx'
import { paintCollectionViews, viewsForRegisteredCollection } from './collection-nav.ts'
import { ensureFsdbStyle } from './fsdb-style.ts'
import { FS_NAMESPACE, fsT } from './locales/index.ts'

const CollectionBrowser = lazy(() => import('./browser.tsx').then((m) => ({ default: m.CollectionBrowser })))
const DataOverview = lazy(() => import('./data-overview.tsx').then((m) => ({ default: m.DataOverview })))

if (typeof window !== 'undefined') ensureFsdbStyle()

const tabIcons = new Map<string, ComponentType<{ className?: string }>>()
const hydratedTabRecords = new Set<string>()

export function collectionTabIcon(icon?: string) {
  const key = icon ?? ''
  const cached = tabIcons.get(key)
  if (cached) return cached
  function Icon({ className }: { className?: string }) {
    return <TableGlyph icon={icon} className={className ?? 'size-4'} />
  }
  tabIcons.set(key, Icon)
  return Icon
}

const EMPTY_CHROME: CollectionChrome = {}
const EMPTY_FILTERS: Record<string, string> = {}
const EMPTY_COLLECTIONS: CollectionInfo[] = []

type InspectorSnapshot = {
  subscribe: (fn: () => void) => () => void
  get: () => { collections?: CollectionInfo[] }
}

let snapshotRef: InspectorSnapshot | undefined

export function bindInspectorSnapshot(source: InspectorSnapshot | undefined) {
  snapshotRef = source
}

function useInspectorCollections() {
  const scoped = useCordisService<InspectorSnapshot>('snapshot')
  const source = scoped ?? snapshotRef
  const subscribe = useCallback(
    (fn: () => void) => (source ? source.subscribe(fn) : () => undefined),
    [source],
  )
  const getSnapshot = useCallback(
    () => ((source?.get().collections ?? EMPTY_COLLECTIONS) as CollectionInfo[]),
    [source],
  )
  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_COLLECTIONS)
}

let viewTick = 0

type ViewTickSub = {
  collectionPath: string
  recordId: string
  notify: () => void
}

const viewTickSubs = new Set<ViewTickSub>()
let uninstallViewTickHub: (() => void) | null = null

function dispatchViewTick(event?: Event) {
  const change = event && event.type === FSDB_CHANGE_EVENT ? parseFsdbChange(event) : null
  let bumped = false
  for (const sub of viewTickSubs) {
    if (change && !fsdbChangeHitsPane(change, sub.collectionPath, sub.recordId)) continue
    if (!bumped) {
      viewTick += 1
      bumped = true
    }
    sub.notify()
  }
}

function ensureViewTickHub() {
  if (uninstallViewTickHub || typeof window === 'undefined') return
  const onEvent = (event: Event) => dispatchViewTick(event)
  const onCrumb = () => dispatchViewTick()
  window.addEventListener(FSDB_CHANGE_EVENT, onEvent)
  const stopCrumbEvent = onFsdbEvent(FSDB_CRUMB_LABELS_EVENT, (_detail, event) => dispatchViewTick(event))
  window.addEventListener('storage', onEvent)
  const stopCrumbs = subscribeCrumbs(onCrumb)
  uninstallViewTickHub = () => {
    window.removeEventListener(FSDB_CHANGE_EVENT, onEvent)
    stopCrumbEvent()
    window.removeEventListener('storage', onEvent)
    stopCrumbs()
    uninstallViewTickHub = null
  }
}

function tableLabel(table: CollectionInfo) {
  return table.view?.title ?? table.label ?? table.path.replace(/^\//, '')
}

const readViewTick = () => viewTick
const zeroViewTick = () => 0

function useViewTick(collectionPath = '', recordId = '') {
  const subscribe = useCallback(
    (fn: () => void) => {
      const sub: ViewTickSub = { collectionPath, recordId, notify: fn }
      viewTickSubs.add(sub)
      ensureViewTickHub()
      return () => {
        viewTickSubs.delete(sub)
        if (!viewTickSubs.size) uninstallViewTickHub?.()
      }
    },
    [collectionPath, recordId],
  )
  return useSyncExternalStore(subscribe, readViewTick, zeroViewTick)
}

function useInspectorDbPath(paneId: string) {
  return useSyncExternalStore(
    subscribeInspectorDbPath,
    () => getInspectorDbPath(paneId),
    () => '',
  )
}

function defaultInspectorDbPath(tables: CollectionInfo[], seedCollection?: string) {
  const seeded = seedCollection ? tables.find((item) => item.path === seedCollection) : undefined
  const first = seeded ?? tables[0]
  if (!first?.path) return ''
  return databaseViewPath(first.path, defaultViewId(first.path))
}

function useBindInspectorDbPath(paneId: string, tables: CollectionInfo[], seedCollection?: string) {
  const inspectorPath = useInspectorDbPath(paneId)
  useEffect(() => {
    if (inspectorPath) return
    if (isInspectorPaneAbandoned(paneId)) return
    const fallback = defaultInspectorDbPath(tables, seedCollection)
    if (fallback) setInspectorDbPath(paneId, fallback)
  }, [inspectorPath, paneId, seedCollection, tables])
  if (isInspectorPaneAbandoned(paneId)) return inspectorPath
  return inspectorPath || defaultInspectorDbPath(tables, seedCollection)
}

function useInspectorAgentWorking(collection: string) {
  return useSyncExternalStore(
    subscribeInspectorAgentWorking,
    () => isInspectorAgentWorking(collection),
    () => false,
  )
}

function paneOf(props: { paneId?: unknown }) {
  return String(props.paneId || 'database')
}

function seedOf(props: { seedCollection?: unknown }) {
  return typeof props.seedCollection === 'string' ? props.seedCollection : ''
}

function splitHref(href: string) {
  const cut = href.indexOf('?')
  if (cut < 0) return { pathname: href, search: '' }
  return { pathname: href.slice(0, cut), search: href.slice(cut) }
}

function hrefForInspectorCrumb(target: CrumbTarget, useViaData = false) {
  if (target.kind === 'record' && useViaData) {
    const stamp = stampRowOpenTarget({ id: target.recordId, tablePath: target.collection })
    if (stamp) return databaseRecordPath(stamp.collection, stamp.recordId)
  }
  return pathForCrumbTarget(target)
}

function parseInspectorRoute(
  href: string,
  viaData = false,
): { collection: string; viewId?: string; recordId?: string; viaData: boolean } {
  const pathname = href.split('?')[0] || href
  const parsed = parseAppPath(pathname, [DATA_MODULE])
  const collection = parsed.kind === 'collection-view' || parsed.kind === 'record' ? parsed.collection : ''
  const urlViewId =
    parsed.kind === 'collection-view' || parsed.kind === 'record' ? parsed.viewId : undefined
  const recordId = parsed.kind === 'record' ? parsed.recordId : undefined
  // 视图外直接打开的记录（URL 不带 view/<viewId>）不归属任何视图，不回退到上次活跃视图。
  const detachedRecord = Boolean(recordId && !urlViewId)
  const resolvedView = collection && !detachedRecord ? viewForPath(collection, urlViewId) : null
  const activeViewId = detachedRecord ? undefined : (resolvedView?.id ?? urlViewId)
  // 只有从「全部数据」打开的无 viewId 记录 URL 才沿用「全部数据」面包屑；
  // 明确带 view/<viewId> 的记录（如从「攻击数据」打开）或集合列表页本身不受全局 viaData 标志影响。
  const effectiveViaData = Boolean(
    viaData && collection && collection !== DATA_COLLECTION_PATH && recordId && !urlViewId,
  )
  return { collection, viewId: activeViewId, recordId, viaData: effectiveViaData }
}

function crumbsForRoute(
  href: string,
  tables: CollectionInfo[],
  viaData = false,
  lightweight = false,
  _cacheVersion = 0,
): { crumbs: Crumb[]; collection: string; viewId?: string; recordId?: string; viaData: boolean } {
  const pathname = href.split('?')[0] || href
  const parsed = parseAppPath(pathname, [DATA_MODULE])
  const collection = parsed.kind === 'collection-view' || parsed.kind === 'record' ? parsed.collection : ''
  const table = tables.find((item) => item.path === collection)
  const urlViewId =
    parsed.kind === 'collection-view' || parsed.kind === 'record' ? parsed.viewId : undefined
  const recordId = parsed.kind === 'record' ? parsed.recordId : undefined
  // 视图外直接打开的记录（URL 不带 view/<viewId>）不归属任何视图，不回退到上次活跃视图。
  const detachedRecord = Boolean(recordId && !urlViewId)
  const resolvedView = collection && !detachedRecord ? viewForPath(collection, urlViewId) : null
  const activeViewId = detachedRecord ? undefined : (resolvedView?.id ?? urlViewId)
  // 只有从「全部数据」打开的无 viewId 记录 URL 才沿用「全部数据」面包屑；
  // 明确带 view/<viewId> 的记录（如从「攻击数据」打开）或集合列表页本身不受全局 viaData 标志影响。
  const effectiveViaData = Boolean(
    viaData && collection && collection !== DATA_COLLECTION_PATH && recordId && !urlViewId,
  )
  if (lightweight) {
    const recordHit = recordId
      ? peekRecord(collection, recordId) ?? loadRecords(collection, activeViewId).find((row) => row.id === recordId)
      : undefined
    const dataLabel = fsT('inspector.dataLabel')
    const crumbs = buildCrumbs({
      collection: effectiveViaData ? DATA_COLLECTION_PATH : collection,
      collectionLabel: effectiveViaData
        ? dataLabel
        : table
          ? tableLabel(table)
          : collection,
      tables: table ? [{ path: table.path, label: tableLabel(table), icon: table.view?.icon }] : [],
      viewId: effectiveViaData
        ? viaDataViewId()
        : collection
          ? activeViewId
          : undefined,
      viewName: effectiveViaData
        ? displayNameForView(
            viaDataViewId(),
            { path: DATA_COLLECTION_PATH, label: dataLabel, view: { title: dataLabel } },
            viewForPath(DATA_COLLECTION_PATH, viaDataViewId())?.name,
          )
        : resolvedView?.name,
      views: resolvedView
        ? [
            {
              id: resolvedView.id,
              name: resolvedView.name,
              mode: resolvedView.mode,
              emoji: resolvedView.emoji || peekViewEmoji(collection, resolvedView.id),
            },
          ]
        : [],
      recordId: effectiveViaData && recordId
        ? stampRecordId(collection, recordId)
        : recordId,
      recordLabel: recordHit?.label,
      records: recordHit ? [recordHit] : [],
    })
    return { crumbs, collection, viewId: activeViewId, recordId, viaData: effectiveViaData }
  }
  const stored = collection ? loadViews(collection) : []
  const views = collection ? paintCollectionViews(collection, tables, stored) : []
  const listed = collection ? loadRecords(collection, activeViewId) : []
  const recordHit =
    recordId ? listed.find((row) => row.id === recordId) ?? peekRecord(collection, recordId) : undefined
  const records =
    recordId && recordHit && !listed.some((row) => row.id === recordId) ? [...listed, recordHit] : listed
  const dataLabel = fsT('inspector.dataLabel')
  const crumbs = effectiveViaData && recordId
    ? buildCrumbs({
        collection: DATA_COLLECTION_PATH,
        collectionLabel: dataLabel,
        tables: tables.map((item) => ({ path: item.path, label: tableLabel(item), icon: item.view?.icon })),
        viewId: viaDataViewId(),
        viewName: displayNameForView(
          viaDataViewId(),
          { path: DATA_COLLECTION_PATH, label: dataLabel, view: { title: dataLabel } },
          viewForPath(DATA_COLLECTION_PATH, viaDataViewId())?.name,
        ),
        views: paintCollectionViews(DATA_COLLECTION_PATH, tables, loadViews(DATA_COLLECTION_PATH)).map((item) => ({
          id: item.id,
          name: item.name,
          mode: item.mode,
          emoji: item.emoji || peekViewEmoji(DATA_COLLECTION_PATH, item.id),
        })),
        recordId: stampRecordId(collection, recordId),
        recordLabel: recordHit?.label,
        records: loadRecords(DATA_COLLECTION_PATH, viaDataViewId()),
      })
    : buildCrumbs({
        collection,
        collectionLabel: table ? tableLabel(table) : collection,
        tables: tables.map((item) => ({ path: item.path, label: tableLabel(item), icon: item.view?.icon })),
        viewId: collection ? activeViewId : undefined,
        viewName: resolvedView?.name,
        views: views.map((item) => ({
          id: item.id,
          name: item.name,
          mode: item.mode,
          emoji: item.emoji || peekViewEmoji(collection, item.id),
        })),
        recordId,
        recordLabel: recordHit?.label,
        records,
      })
  return { crumbs, collection, viewId: activeViewId, recordId, viaData: effectiveViaData }
}

function goInspector(paneId: string, target: CrumbTarget, useViaData = false) {
  if (
    (target.kind === 'view' || target.kind === 'collection') &&
    target.collection !== DATA_COLLECTION_PATH
  ) {
    setViaDataCrumbs(false)
  }
  setInspectorDbPath(paneId, hrefForInspectorCrumb(target, useViaData))
}

const preloadInspectorBrowserChunks = () => {
  void import('./browser.tsx')
  void import('./data-overview.tsx')
}

export const DatabaseInspectorTab = memo(function DatabaseInspectorTab({
  active,
  pinned = false,
  onActivate,
  onClose,
  paneId,
  seedCollection,
}: {
  active?: boolean
  pinned?: boolean
  onActivate?: () => void
  onClose?: () => void
  paneId?: string
  seedCollection?: string
}) {
  const t = useT(FS_NAMESPACE)
  const locale = useLocale()
  const id = paneOf({ paneId })
  const collections = useInspectorCollections()
  const tables = useMemo(
    () => collections.filter((row) => row.path && row.path !== '/'),
    [collections],
  )
  const inspectorPath = useBindInspectorDbPath(id, tables, seedCollection)
  const viaData = useSyncExternalStore(subscribeViaDataCrumbs, viaDataCrumbsOn, () => false)
  const parsedRoute = useMemo(() => {
    const pathname = inspectorPath.split('?')[0] || inspectorPath
    const parsed = parseAppPath(pathname, [DATA_MODULE])
    return {
      collection: parsed.kind === 'collection-view' || parsed.kind === 'record' ? parsed.collection : '',
      recordId: parsed.kind === 'record' ? parsed.recordId : '',
    }
  }, [inspectorPath])
  const agentWorking = useInspectorAgentWorking(parsedRoute.collection || seedCollection || '')
  const crumbRef = useRef<HTMLElement>(null)
  const tabRef = useRef<HTMLDivElement>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  useEffect(() => {
    if (!active) setMenuOpen(false)
  }, [active])
  const tick = useViewTick(parsedRoute.collection, parsedRoute.recordId)
  // 未激活的 Inspector 标签页在点击前不会挂载正文编辑器；若其记录标题尚未进缓存，主动拉一次轻量元数据补齐面包屑名称。
  useEffect(() => {
    const col = parsedRoute.collection
    const rid = parsedRoute.recordId
    if (!col || !rid) return
    if (peekRecord(col, rid)?.label) return
    const key = `${col}/${rid}`
    if (hydratedTabRecords.has(key)) return
    hydratedTabRecords.add(key)
    void readJson<{ value?: DbRecord }>(`/api/db/read?path=${encodeURIComponent(key)}`)
      .then((data) => {
        const row = data?.value
        if (!row) {
          hydratedTabRecords.delete(key)
          return
        }
        const label = String(row.title ?? row.name ?? '').trim()
        const emoji = typeof row.emoji === 'string' ? row.emoji : undefined
        const mascot = row.mascot
        if (label || emoji || mascot != null) {
          rememberRecords(col, [{ id: rid, label, ...(emoji ? { emoji } : {}), ...(mascot != null ? { mascot } : {}) }])
        }
      })
      .catch(() => {
        hydratedTabRecords.delete(key)
      })
  }, [parsedRoute.collection, parsedRoute.recordId, tick])
  const fullCrumbs = Boolean(active && menuOpen)
  const { crumbs, viaData: effectiveViaData } = useMemo(
    () => (locale ? crumbsForRoute(inspectorPath, tables, viaData, !fullCrumbs, tick) : { crumbs: [], viaData }),
    [fullCrumbs, inspectorPath, locale, tables, tick, viaData],
  )
  const leaf = crumbs.at(-1)
  const leafChoice = leaf?.choices.find((item) => item.id === leaf.id)
  const rootChoice = crumbs[0]?.choices.find((item) => item.id === crumbs[0].id)
  const crumbsRef = useRef(crumbs)
  useLayoutEffect(() => {
    crumbsRef.current = crumbs
  })
  useEffect(() => {
    if (!active) return
    const onCrumbBack = (event: KeyboardEvent) => {
      if (!crumbParentHotkey(event)) return
      if (crumbHotkeyPane(event.target) !== 'inspector') return
      const parent = parentCrumbTarget(crumbsRef.current)
      if (!parent) return
      event.preventDefault()
      event.stopPropagation()
      onActivate?.()
      goInspector(id, parent, effectiveViaData)
    }
    window.addEventListener('keydown', onCrumbBack, true)
    return () => window.removeEventListener('keydown', onCrumbBack, true)
  }, [active, effectiveViaData, id, onActivate])
  useEffect(() => {
    emitAppEvent(INSPECTOR_CAPTION_EVENT, {
      id,
      label: leaf?.label ?? t('inspector.dataLabel'),
      kind: leaf?.kind,
      mode: leafChoice?.mode,
      icon: leafChoice?.icon ?? leaf?.icon,
      emoji: leafChoice?.emoji ?? leaf?.emoji,
      active,
      path: inspectorPath,
      collection: parsedRoute.collection || undefined,
      recordId: parsedRoute.recordId || undefined,
      collectionLabel: rootChoice?.label || undefined,
    })
  }, [
    active,
    id,
    inspectorPath,
    leaf?.emoji,
    leaf?.icon,
    leaf?.id,
    leaf?.kind,
    leaf?.label,
    leafChoice?.emoji,
    leafChoice?.icon,
    leafChoice?.mode,
    parsedRoute.collection,
    parsedRoute.recordId,
    rootChoice?.label,
    t,
  ])

  if (pinned) {
    const pinnedTitle = leaf?.label || t('inspector.dataLabel')
    const pinnedEmoji = leaf?.kind === 'record' ? (leafChoice?.emoji ?? leaf?.emoji) : (leafChoice?.emoji ?? leaf?.emoji ?? rootChoice?.emoji)
    const pinnedIcon = pinnedEmoji ? (
      <RecordIconView value={pinnedEmoji} className="fsdb-record-emoji" />
    ) : leaf && (leaf.kind === 'record' || leaf.kind === 'scope') ? (
      <CrumbItemGlyph
        kind={leaf.kind}
        icon={leaf.icon ?? leafChoice?.icon ?? rootChoice?.icon}
        avatar={leaf.avatar ?? leafChoice?.avatar}
        avatarSeed={leaf.avatarSeed ?? leafChoice?.avatarSeed}
        mode={leafChoice?.mode}
        mascot={leafChoice?.mascot ?? leaf.mascot}
        collection={leaf.kind === 'record' && leaf.target.kind === 'record' ? leaf.target.collection : undefined}
        recordId={leaf.kind === 'record' && leaf.target.kind === 'record' ? leaf.target.recordId : undefined}
      />
    ) : leafChoice?.icon ?? leaf?.icon ? (
      <TableGlyph icon={leafChoice?.icon ?? leaf?.icon} className="size-4" />
    ) : rootChoice?.icon ? (
      <TableGlyph icon={rootChoice.icon} className="size-4" />
    ) : (
      <CircleStackIcon aria-hidden className="size-4" />
    )
    return (
      <div
        ref={tabRef}
        className={`inspector-tab inspector-crumb-tab is-pinned${active ? ' is-active' : ''}${agentWorking ? ' is-agent-working' : ''}`}
        role="tab"
        aria-selected={Boolean(active)}
        aria-label={pinnedTitle}
        title={pinnedTitle}
        data-testid="inspector-tab-database"
        data-pane={id}
        data-pinned="true"
        onClick={() => onActivate?.()}
      >
        <span className="inspector-tab-main">{pinnedIcon}</span>
      </div>
    )
  }

  return (
    <div
      ref={tabRef}
      className={`inspector-tab inspector-crumb-tab${active ? ' is-active' : ''}${agentWorking ? ' is-agent-working' : ''}`}
      role="tab"
      aria-selected={Boolean(active)}
      data-testid="inspector-tab-database"
      data-pane={id}
      onClick={() => onActivate?.()}
    >
      {crumbs.length ? (
        <CrumbTrail
          crumbs={crumbs}
          onActivate={onActivate}
          allowMenu={Boolean(active)}
          onMenuOpenChange={setMenuOpen}
          lockRootCrumb
          onPick={(target) => {
            onActivate?.()
            goInspector(id, target, effectiveViaData)
          }}
          navRef={crumbRef}
          className="inspector-crumb-full fsdb-crumbs"
          label={t('inspector.dbLocationAria')}
        />
      ) : (
        <span className="inspector-crumb-leaf">
          <CircleStackIcon aria-hidden className="chat-view-project-icon" />
          <span className="chat-view-project-name">{t('inspector.dataLabel')}</span>
        </span>
      )}
      <span className="inspector-crumb-actions">
        {onClose ? (
          <button
            type="button"
            className="inspector-crumb-close"
            title={t('inspector.close')}
            aria-label={t('inspector.closePaneAria')}
            data-testid="inspector-tab-close"
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              onClose()
            }}
          >
            <XMarkIcon aria-hidden className="size-4" />
          </button>
        ) : null}
      </span>
    </div>
  )
})

export const DatabaseInspectorBrowse = memo(function DatabaseInspectorBrowse(props: SlotProps) {
  const t = useT(FS_NAMESPACE)
  const extra = props as SlotProps & { paneId?: unknown; seedCollection?: unknown }
  const id = paneOf(extra)
  const ui = useDatabaseUi()
  const collections = useInspectorCollections()
  const tables = useMemo(
    () => collections.filter((row) => row.path && row.path !== '/'),
    [collections],
  )
  const inspectorPath = useBindInspectorDbPath(id, tables, seedOf(extra))
  const agentWorking = useInspectorAgentWorking(seedOf(extra) || '')
  const { pathname, search } = splitHref(inspectorPath)
  const viaData = useSyncExternalStore(subscribeViaDataCrumbs, viaDataCrumbsOn, () => false)
  const { collection, viewId, recordId, viaData: effectiveViaData } = useMemo(
    () => parseInspectorRoute(pathname, viaData),
    [pathname, viaData],
  )
  const currentPath = collection
  useViewTick(currentPath, recordId ?? '')
  const chrome = useSyncExternalStore(
    (fn) => (ui ? ui.subscribe(fn) : () => undefined),
    () => (currentPath ? ui?.chrome(currentPath) ?? EMPTY_CHROME : EMPTY_CHROME),
    () => (currentPath ? ui?.chrome(currentPath) ?? EMPTY_CHROME : EMPTY_CHROME),
  )
  const lockedFilters = useMemo(
    () => chrome.lockedFiltersFromSearch?.(search) ?? EMPTY_FILTERS,
    [chrome, search],
  )
  const table = useMemo(() => tables.find((item) => item.path === currentPath), [tables, currentPath])
  const title = table ? tableLabel(table) : t('inspector.dataLabel')
  const liveWorking = useInspectorAgentWorking(currentPath)
  useEffect(() => {
    ensureFsdbStyle()
    preloadInspectorBrowserChunks()
  }, [])

  const handleOverviewOpenTable = useCallback(
    (path: string, nextViewId?: string, opts?: { newTab?: boolean; split?: 'right' }) => {
      const href = databaseViewPath(path, nextViewId ?? defaultViewId(path))
      if (opts?.split === 'right') {
        showInInspector(path, href, { newTab: true, split: 'right', sourcePaneId: id })
        return
      }
      if (opts?.newTab) {
        showInInspector(path, href, { newTab: true, sourcePaneId: id })
        return
      }
      setInspectorDbPath(id, href)
    },
    [id],
  )
  const handleOverviewOpenView = useCallback(
    (nextViewId: string) => setInspectorDbPath(id, databaseViewPath(DATA_COLLECTION_PATH, nextViewId)),
    [id],
  )
  const handleOverviewOpenRecord = useCallback(
    (path: string, view: { id: string }, recordIdNext: string) => {
      setInspectorDbPath(id, databaseRecordPath(path, recordIdNext, view.id))
    },
    [id],
  )
  const handleOverviewCrumbTarget = useCallback(
    (target: CrumbTarget) => goInspector(id, target),
    [id],
  )

  const handleBrowserOpenTable = useCallback(
    (path: string, nextViewId?: string, opts?: { newTab?: boolean; split?: 'right' }) => {
      if (path !== DATA_COLLECTION_PATH) setViaDataCrumbs(false)
      const href = databaseViewPath(path, nextViewId ?? defaultViewId(path))
      if (opts?.split === 'right') {
        showInInspector(path, href, { newTab: true, split: 'right', sourcePaneId: id })
        return
      }
      if (opts?.newTab) {
        showInInspector(path, href, { newTab: true, sourcePaneId: id })
        return
      }
      setInspectorDbPath(id, href)
    },
    [id],
  )
  const handleBrowserOpenView = useCallback(
    (nextViewId: string) => {
      if (currentPath !== DATA_COLLECTION_PATH) setViaDataCrumbs(false)
      setInspectorDbPath(id, databaseViewPath(currentPath, nextViewId))
    },
    [currentPath, id],
  )
  const handleBrowserOpenRecord = useCallback(
    (recordIdNext: string, nextViewId?: string | null, nextCollection?: string) => {
      setInspectorDbPath(
        id,
        databaseRecordPath(nextCollection ?? currentPath, recordIdNext, nextViewId ?? viewId),
      )
    },
    [currentPath, id, viewId],
  )
  const handleResolveViews = useCallback(
    (path: string, user: Parameters<typeof viewsForRegisteredCollection>[2]) =>
      viewsForRegisteredCollection(path, tables, user),
    [tables],
  )
  const handleCloseRecord = useCallback(() => {
    if (effectiveViaData) {
      const dataViewId = viaDataViewId()
      setInspectorDbPath(id, databaseViewPath(DATA_COLLECTION_PATH, dataViewId))
      return
    }
    setInspectorDbPath(
      id,
      viewId ? databaseViewPath(currentPath, viewId) : databaseAllViewPath(currentPath),
    )
  }, [currentPath, effectiveViaData, id, viewId])
  const handleBrowserCrumbTarget = useCallback(
    (target: CrumbTarget) => goInspector(id, target, effectiveViaData),
    [effectiveViaData, id],
  )

  if (!currentPath) {
    return <p className="fsdb-inspector-empty">{t('inspector.noTables')}</p>
  }

  return (
    <div
      key={id}
      className={`fsdb-agent-follow${liveWorking || agentWorking ? ' is-working' : ''}`}
      data-testid="fsdb-agent-follow"
      aria-busy={liveWorking || agentWorking}
    >
    <Suspense fallback={null}>
    {currentPath === DATA_COLLECTION_PATH && !recordId ? (
    <DataOverview
      embed
      inspectorPaneId={id}
      tables={tables}
      routeViewId={viewId}
      routeRecordId={recordId ?? null}
      onOpenTable={handleOverviewOpenTable}
      onOpenView={handleOverviewOpenView}
      onOpenRecord={handleOverviewOpenRecord}
      onCrumbTarget={handleOverviewCrumbTarget}
    />
    ) : (
    <CollectionBrowser
      embed
      moduleId={DATA_MODULE_ID}
      collectionPath={currentPath}
      title={title}
      blurb={table?.view?.blurb ?? ''}
      chrome={chrome}
      tables={tables}
      lockedFilters={lockedFilters}
      routeRecordId={recordId ?? null}
      routeViewId={viewId}
      crumbFromData={effectiveViaData}
      onOpenTable={handleBrowserOpenTable}
      onOpenView={handleBrowserOpenView}
      onOpenRecord={handleBrowserOpenRecord}
      resolveViews={handleResolveViews}
      onCloseRecord={handleCloseRecord}
      onCrumbTarget={handleBrowserCrumbTarget}
      inspectorPaneId={id}
    />
    )}
    </Suspense>
    </div>
  )
}, (prev, next) => {
  const p = prev as SlotProps & { paneId?: unknown; seedCollection?: unknown }
  const n = next as SlotProps & { paneId?: unknown; seedCollection?: unknown }
  return p.paneId === n.paneId && p.seedCollection === n.seedCollection
})
