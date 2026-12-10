import {
  memo,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
} from 'react'
import { createPortal } from 'react-dom'
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  MeasuringStrategy,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from '@dnd-kit/core'
import { sortableKeyboardCoordinates } from '@dnd-kit/sortable'
import { t as i18nT } from '@biu/public-i18n'
import { useI18n } from '@biu/public-i18n/react'
import './locales/index.ts'
import {
  AdjustmentsHorizontalIcon,
  BellIcon,
  CalendarDaysIcon,
  CheckIcon,
  ClockIcon,
  DocumentTextIcon,
  FireIcon,
  MagnifyingGlassIcon,
  PencilSquareIcon,
  PlusIcon,
  SparklesIcon,
  Squares2X2Icon,
  StarIcon,
  TableCellsIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import { RecordIconView, normalizeRecordIconValue } from '@biu/biu-ui'
import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { formatRelativeTime } from '@biu/biu-ui/time-format'
import { callApiResult } from '@biu/web-client/typed-api'
import { useWorkspaceProfile } from '@biu/biu-ui/use-workspace-profile'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { FSDB_CONTRACTS } from '@biu/types/api-contracts'
import {
  SlotEvent,
  useOptionalCordisContext,
  type SlotEntry,
  type SlotsService,
} from '@biu/web-slots'
import {
  InspectorHomeCatalog,
  getPagePrefs,
  subscribePageWidth,
  type ShellInspectorCatalogItem,
} from './data-bridge.ts'
import { inspectorCollectionMeta, localizeBuiltinViewTitle } from './inspector-panels.ts'
import { localizeSessionMascotTitle } from '@biu/types/session'
import {
  HOME_CANVAS_DROPPABLE_ID,
  addHomeWidgetToLayout,
  buildDefaultHomeWidgetLayout,
  loadHomeWidgetLayout,
  moveHomeWidgetInLayout,
  parseHomeWidgetDndId,
  reconcileHomeWidgetLayout,
  saveHomeWidgetLayout,
  setHomeWidgetVisible,
  toggleHomeWidgetSpan,
  useRegisteredHomeWidgets,
  type HomeWidgetCategory,
  type HomeWidgetContext,
  type HomeWidgetDefinition,
  type HomeWidgetDragPayload,
  type HomeWidgetLayoutItem,
  type HomeWidgetSpan,
  type HomeWidgetTone,
} from './home-widgets.ts'
import {
  HomeWidgetCanvas,
  HomeWidgetDragPreview,
  HomeWidgetLibraryDrawer,
  HomeWidgetPointerSensor,
  HomeWidgetSlot,
  homeWidgetCollisionDetection,
} from './home-widget-library.tsx'
import {
  HomeActivityHeatmapWidget,
  HomeClockWidget,
  HomePomodoroWidget,
  HomeQuickNoteWidget,
} from './home-builtin-widgets.tsx'
import {
  loadHomeBackdrop,
  resolveHomeBackdrop,
  saveHomeBackdrop,
  type HomeBackdropConfig,
  type ResolvedHomeBackdrop,
} from './home-backdrop.ts'
import {
  SEARCH_SCOPES,
  SearchHitRow,
  executeSearchHitOpen,
  recordUpdatedAt,
  useGlobalSearch,
  type SearchHit,
  type SearchKind,
  type SessionHint,
} from './shell-search.tsx'
import {
  COLLECTION_STAR_VIEW_ID,
  normalizeHomeStarredRecords,
  normalizeHomeStarredViews,
  normalizePinnedAgents,
  type HomeSection,
  type StarredRecordItem,
  type StarredViewItem,
} from './workbench-nav-rail.tsx'
import type { WorkbenchTabMeta } from './workbench-stage-pane.tsx'
import './workbench-home.css'

export type { HomeSection }

type RecentCardBanner =
  | { kind: 'image'; url: string; positionY: number; fallbackBg?: string }
  | { kind: 'html' | 'htmlframe'; html: string }

type RecentPageRow = {
  id: string
  title: string
  emoji?: string
  banner?: RecentCardBanner
  updatedAt: number
  record: Record<string, unknown>
}

type RecentViewRow = {
  id: string
  title: string
  tablePath: string
  viewId: string
  banner?: RecentCardBanner
  updatedAt: number
  record: Record<string, unknown>
}

type RecentNoticeRow = {
  id: string
  title: string
  read: boolean
  href?: string
  updatedAt: number
  record: Record<string, unknown>
}

type RecentVisitedCard =
  | {
      key: string
      kind: 'page'
      id: string
      title: string
      emoji?: string
      banner?: RecentCardBanner
      updatedAt: number
      record: Record<string, unknown>
    }
  | {
      key: string
      kind: 'view'
      id: string
      title: string
      tablePath: string
      viewId: string
      banner?: RecentCardBanner
      updatedAt: number
      record: Record<string, unknown>
    }
  | {
      key: string
      kind: 'session'
      id: string
      title: string
      mascot?: { shape: string; color: string; eye?: number }
      banner?: RecentCardBanner
      updatedAt: number
    }

type FavoriteCard =
  | {
      key: string
      kind: 'record'
      path: string
      recordId: string
      title: string
      emoji?: string
      banner?: RecentCardBanner
      collectionLabel: string
    }
  | {
      key: string
      kind: 'view'
      path: string
      viewId: string
      title: string
      banner?: RecentCardBanner
      collectionLabel: string
    }
  | {
      key: string
      kind: 'agent'
      id: string
      title: string
      mascot?: { shape: string; color: string; eye?: number }
      banner?: RecentCardBanner
    }

type EnrichedOffer = {
  item: WorkbenchTabMeta
  path: string
  group: string
  groupTone: 'overview' | 'core' | 'public' | 'system' | 'custom'
  description: string
}

const EMPTY_SLOT_ENTRIES: readonly SlotEntry[] = []

function useOptionalHomeSlotEntries(): readonly SlotEntry[] {
  const cordis = useOptionalCordisContext() as { slots?: SlotsService } | null
  const slots = cordis?.slots
  const subscribe = useCallback(
    (fn: () => void) => (slots ? slots.subscribe('home-widgets', SlotEvent.Entries, fn) : () => {}),
    [slots],
  )
  const getVersion = useCallback(
    () => (slots ? slots.getVersion('home-widgets') : -1),
    [slots],
  )
  const version = useSyncExternalStore(subscribe, getVersion, getVersion)
  if (!slots || version < 0) return EMPTY_SLOT_ENTRIES
  return typeof slots.snapshot === 'function' ? slots.snapshot('home-widgets') : slots.list('home-widgets')
}

function slotEntryToHomeWidget(entry: SlotEntry): HomeWidgetDefinition {
  const meta = (entry.props?.() ?? {}) as Record<string, unknown>
  const Component = entry.Component
  const title =
    typeof meta.title === 'string' || typeof meta.title === 'function'
      ? (meta.title as string | (() => string))
      : entry.id
  const description =
    typeof meta.description === 'string' || typeof meta.description === 'function'
      ? (meta.description as string | (() => string))
      : undefined
  const category =
    meta.category === 'workspace' ||
    meta.category === 'activity' ||
    meta.category === 'navigation' ||
    meta.category === 'plugin'
      ? (meta.category as HomeWidgetCategory)
      : 'plugin'
  const tone =
    meta.tone === 'blue' ||
    meta.tone === 'purple' ||
    meta.tone === 'green' ||
    meta.tone === 'orange' ||
    meta.tone === 'pink' ||
    meta.tone === 'red' ||
    meta.tone === 'emphasis'
      ? (meta.tone as HomeWidgetTone)
      : 'emphasis'
  return {
    id: `slot:${entry.id}`,
    title,
    description,
    category,
    tone,
    defaultSpan: meta.defaultSpan === 2 ? 2 : 1,
    resizable: meta.resizable !== false,
    defaultVisible: meta.defaultVisible !== false,
    framed: meta.framed !== false,
    order: entry.order,
    render: (widgetCtx, opts) => (
      <Component
        {...meta}
        widgetCtx={widgetCtx}
        span={opts.span}
        renderSlot={() => null}
      />
    ),
  }
}

type UnifiedSearchEntry =
  | { kind: 'catalog'; offer: EnrichedOffer }
  | { kind: 'hit'; hit: SearchHit }

function greetingKeyForHour(hour: number) {
  if (hour >= 5 && hour < 11) return 'workbench.home.greeting.morning'
  if (hour >= 11 && hour < 14) return 'workbench.home.greeting.noon'
  if (hour >= 14 && hour < 18) return 'workbench.home.greeting.afternoon'
  return 'workbench.home.greeting.evening'
}

function rowTitle(row: Record<string, unknown>, fallback = i18nT('shell:workbench.home.unnamed')) {
  const raw = String(row.title ?? row.name ?? row.label ?? '').trim()
  return raw || fallback
}

function isSafeBannerImageUrl(raw: string): boolean {
  const url = raw.trim()
  if (!url) return false
  if (url.startsWith('/api/')) return true
  if (url.startsWith('data:image/')) return true
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function clampBannerPositionY(value: unknown, fallback = 50): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10))
}

function parseRecentBanner(raw: unknown): RecentCardBanner | null {
  if (raw == null || raw === false || raw === '') return null
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return null
    if (isSafeBannerImageUrl(text) && !text.startsWith('<')) {
      return { kind: 'image', url: text, positionY: 50 }
    }
    return { kind: 'html', html: text }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (rec.kind === 'image' || (typeof rec.url === 'string' && !rec.html && !rec.source)) {
    const url = typeof rec.url === 'string' ? rec.url.trim() : ''
    if (!isSafeBannerImageUrl(url)) return null
    const fallbackBg = typeof rec.fallbackBg === 'string' && rec.fallbackBg.trim() ? rec.fallbackBg.trim() : undefined
    return {
      kind: 'image',
      url,
      positionY: clampBannerPositionY(rec.positionY, 50),
      ...(fallbackBg ? { fallbackBg } : {}),
    }
  }
  const html = typeof rec.html === 'string' ? rec.html : typeof rec.source === 'string' ? rec.source : ''
  if (!html.trim()) return null
  return { kind: rec.kind === 'htmlframe' ? 'htmlframe' : 'html', html }
}

function recentBannerSrcDoc(html: string): string {
  const trimmed = html.trim()
  if (/^\s*<(!doctype|html[\s>])/i.test(trimmed)) return trimmed
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;height:100%;max-height:100%;overflow:hidden;background:transparent}*{box-sizing:border-box}</style></head><body>${html}</body></html>`
}

const RecentCardCover = memo(function RecentCardCover({
  kind,
  banner,
}: {
  kind: 'page' | 'view' | 'session'
  banner?: RecentCardBanner
}) {
  const [imgBroken, setImgBroken] = useState(false)
  const imageUrl = banner?.kind === 'image' ? banner.url : ''
  useEffect(() => {
    setImgBroken(false)
  }, [imageUrl])

  if (!banner) {
    return <div className={`workbench-home-recent-cover is-${kind}`} aria-hidden />
  }
  if (banner.kind === 'image') {
    return (
      <div
        className={`workbench-home-recent-cover is-${kind} has-banner`}
        style={banner.fallbackBg ? { background: banner.fallbackBg } : undefined}
        aria-hidden
      >
        {!imgBroken ? (
          <img
            className="workbench-home-recent-cover-img"
            src={banner.url}
            alt=""
            draggable={false}
            loading="lazy"
            referrerPolicy="no-referrer"
            style={{ objectPosition: `50% ${banner.positionY}%` }}
            onError={() => setImgBroken(true)}
          />
        ) : null}
      </div>
    )
  }
  return (
    <div className={`workbench-home-recent-cover is-${kind} has-banner`} aria-hidden>
      <iframe
        className="workbench-home-recent-cover-frame"
        title=""
        srcDoc={recentBannerSrcDoc(banner.html)}
        sandbox={banner.kind === 'htmlframe' ? 'allow-scripts' : ''}
        tabIndex={-1}
        aria-hidden="true"
      />
    </div>
  )
})

function parsePageRow(row: Record<string, unknown>): RecentPageRow | null {
  const id = String(row.id ?? '').trim()
  if (!id) return null
  const banner = parseRecentBanner(row.banner) ?? undefined
  return {
    id,
    title: rowTitle(row, i18nT('shell:workbench.home.unnamedPage')),
    emoji: normalizeRecordIconValue(row.emoji) || undefined,
    ...(banner ? { banner } : {}),
    updatedAt: recordUpdatedAt(row),
    record: row,
  }
}

function parseViewRow(row: Record<string, unknown>): RecentViewRow | null {
  const id = String(row.id ?? '').trim()
  const tablePath = String(row.tablePath ?? '').trim()
  const viewId = String(row.viewId ?? '').trim()
  if (!id || !tablePath || !viewId) return null
  const banner = parseRecentBanner(row.banner) ?? undefined
  return {
    id,
    title: rowTitle(row, i18nT('shell:workbench.home.unnamedView')),
    tablePath,
    viewId,
    ...(banner ? { banner } : {}),
    updatedAt: recordUpdatedAt(row),
    record: row,
  }
}

function parseNoticeRow(row: Record<string, unknown>): RecentNoticeRow | null {
  const id = String(row.id ?? '').trim()
  if (!id) return null
  const read = row.read === true || row.read === 'true'
  return {
    id,
    title: rowTitle(row, String(row.body ?? i18nT('shell:workbench.home.newNotice')).slice(0, 60)),
    read,
    href: typeof row.href === 'string' ? row.href.trim() : undefined,
    updatedAt: recordUpdatedAt(row),
    record: row,
  }
}

export function extractCreatedId(data: Record<string, unknown> | undefined): string {
  if (!data) return ''
  const items = data.items
  if (Array.isArray(items) && items.length) {
    const first = items[0]
    if (first && typeof first === 'object' && !Array.isArray(first)) {
      const rec = first as { id?: unknown; path?: unknown; value?: unknown }
      if (rec.value && typeof rec.value === 'object' && !Array.isArray(rec.value)) {
        const vid = (rec.value as { id?: unknown }).id
        if (typeof vid === 'string' && vid.trim()) return vid.trim()
      }
      if (typeof rec.id === 'string' && rec.id.trim()) return rec.id.trim()
      if (typeof rec.path === 'string' && rec.path.trim()) {
        const seg = rec.path.trim().split('/').filter(Boolean).pop()
        if (seg) return seg
      }
    }
  }
  const ids = data.ids
  if (Array.isArray(ids) && typeof ids[0] === 'string' && ids[0].trim()) return ids[0].trim()
  if (typeof data.id === 'string' && data.id.trim()) return data.id.trim()
  const record = data.record
  if (record && typeof record === 'object' && !Array.isArray(record)) {
    const rid = (record as { id?: unknown }).id
    if (typeof rid === 'string' && rid.trim()) return rid.trim()
  }
  return ''
}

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
  onOpenDirectory?: (opts: { newTab?: boolean; split?: 'right' } | undefined, leafId: string) => void
  hideNavRail?: boolean
}

export const WorkbenchDirectoryView = memo(function WorkbenchDirectoryView({
  leafId,
  homeOffers,
  homeCatalogItems,
  onPickOffer,
}: {
  leafId: string
  homeOffers: WorkbenchTabMeta[]
  homeCatalogItems: ShellInspectorCatalogItem[]
  onPickOffer: (
    item: WorkbenchTabMeta,
    opts: { newTab?: boolean; split?: 'right' } | undefined,
    leafId: string,
  ) => void
}) {
  const { t, locale } = useI18n('shell')
  const enrichedOffers = useMemo<EnrichedOffer[]>(
    () =>
      locale
        ? homeOffers.map((item) => {
            const meta = inspectorCollectionMeta(item.id, item.label, item.description, locale)
            return {
              item: { ...item, label: meta.label },
              path: meta.path,
              group: meta.group,
              groupTone: meta.groupTone,
              description: meta.description,
            }
          })
        : [],
    [homeOffers, locale],
  )

  const handlePick = useCallback(
    (id: string, opts?: { newTab?: boolean; split?: 'right' }) => {
      const hit = homeOffers.find((item) => item.id === id)
      if (hit) onPickOffer(hit, opts, leafId)
    },
    [homeOffers, leafId, onPickOffer],
  )

  const fallbackTable = useMemo(
    () => (
      <div className="inspector-empty-table-wrap">
        <table className="inspector-empty-table" aria-label={t('workbench.tabs.directory')}>
          <thead>
            <tr>
              <th scope="col">{t('workbench.home.tableCol.item')}</th>
              <th scope="col">{t('workbench.home.tableCol.group')}</th>
              <th scope="col">{t('workbench.home.tableCol.desc')}</th>
            </tr>
          </thead>
          <tbody>
            {enrichedOffers.map((offer) => {
              const Icon = offer.item.Icon ?? Squares2X2Icon
              return (
                <tr
                  key={offer.item.id}
                  className="inspector-empty-row"
                  onClick={(event) => {
                    const newTab = event.metaKey || event.ctrlKey
                    onPickOffer(offer.item, newTab ? { newTab: true } : undefined, leafId)
                  }}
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
    ),
    [enrichedOffers, leafId, onPickOffer, t],
  )

  return (
    <div className="workbench-home-catalog-stage" data-testid="workbench-directory-stage">
      <InspectorHomeCatalog
        items={homeCatalogItems}
        onPick={handlePick}
        fallback={fallbackTable}
      />
    </div>
  )
})

type HomeFeedSnapshot = {
  recentPages?: RecentPageRow[]
  recentViews?: RecentViewRow[]
  recentNotices?: RecentNoticeRow[]
  agentBanners?: Record<string, RecentCardBanner>
  starredViews?: ReturnType<typeof normalizeHomeStarredViews>
  starredRecords?: ReturnType<typeof normalizeHomeStarredRecords>
  pinnedAgents?: string[]
}

async function fetchHomeFeedSnapshot(signal: AbortSignal): Promise<HomeFeedSnapshot | null> {
  try {
    const [pagesRes, viewsRes, noticesRes, agentsRes, starredRes] = await Promise.all([
      callApiResult(FSDB_CONTRACTS.list, {
        query: {
          path: '/pages',
          limit: 8,
          offset: 0,
          q: '',
          sort: 'updatedAt',
          dir: 'desc',
          filter: '{}',
          columns: 'id,title,emoji,banner,updatedAt,createdAt',
        },
        signal,
      }),
      callApiResult(FSDB_CONTRACTS.list, {
        query: {
          path: '/views',
          limit: 6,
          offset: 0,
          q: '',
          sort: 'updatedAt',
          dir: 'desc',
          filter: '{}',
          columns: 'id,title,tablePath,viewId,banner,updatedAt,createdAt',
        },
        signal,
      }),
      callApiResult(FSDB_CONTRACTS.list, {
        query: { path: '/notices', limit: 5, offset: 0, q: '', sort: 'updatedAt', dir: 'desc', filter: '{}' },
        signal,
      }),
      callApiResult(FSDB_CONTRACTS.list, {
        query: {
          path: '/agents',
          limit: 12,
          offset: 0,
          q: '',
          sort: 'updatedAt',
          dir: 'desc',
          filter: '{}',
          columns: 'id,banner',
        },
        signal,
      }),
      apiFetch('/api/account/starred', { signal })
        .then(async (res) => (res.ok ? ((await res.json()) as Record<string, unknown>) : null))
        .catch(() => null),
    ])
    if (signal.aborted) return null

    const out: HomeFeedSnapshot = {}
    if (pagesRes.ok) {
      const rows = Array.isArray((pagesRes.data as { items?: unknown }).items)
        ? ((pagesRes.data as { items: Array<Record<string, unknown>> }).items)
        : []
      out.recentPages = rows.map(parsePageRow).filter((row): row is RecentPageRow => Boolean(row))
    }
    if (viewsRes.ok) {
      const rows = Array.isArray((viewsRes.data as { items?: unknown }).items)
        ? ((viewsRes.data as { items: Array<Record<string, unknown>> }).items)
        : []
      out.recentViews = rows
        .map(parseViewRow)
        .filter((row): row is RecentViewRow => Boolean(row && row.tablePath !== '/_inspector-catalog'))
    }
    if (noticesRes.ok) {
      const rows = Array.isArray((noticesRes.data as { items?: unknown }).items)
        ? ((noticesRes.data as { items: Array<Record<string, unknown>> }).items)
        : []
      out.recentNotices = rows.map(parseNoticeRow).filter((row): row is RecentNoticeRow => Boolean(row))
    }
    if (agentsRes.ok) {
      const rows = Array.isArray((agentsRes.data as { items?: unknown }).items)
        ? ((agentsRes.data as { items: Array<Record<string, unknown>> }).items)
        : []
      const nextBanners: Record<string, RecentCardBanner> = {}
      for (const row of rows) {
        const id = String(row.id ?? '').trim()
        const parsed = id ? parseRecentBanner(row.banner) : null
        if (id && parsed) nextBanners[id] = parsed
      }
      out.agentBanners = nextBanners
    }
    if (starredRes && typeof starredRes === 'object') {
      if (Array.isArray(starredRes.starredViews)) {
        out.starredViews = normalizeHomeStarredViews(starredRes.starredViews)
      }
      if (Array.isArray(starredRes.starredRecords)) {
        out.starredRecords = normalizeHomeStarredRecords(starredRes.starredRecords)
      }
      if (Array.isArray(starredRes.pinnedAgents)) {
        out.pinnedAgents = normalizePinnedAgents(starredRes.pinnedAgents)
      }
    }
    return out
  } catch {
    // Silent fallback when offline or in isolated unit tests
    return null
  }
}

async function fetchStarredRecordMeta(
  byPath: Map<string, string[]>,
  signal: AbortSignal,
): Promise<Record<string, { title?: string; emoji?: string; banner?: RecentCardBanner }>> {
  const nextMeta: Record<string, { title?: string; emoji?: string; banner?: RecentCardBanner }> = {}
  await Promise.all(
    [...byPath.entries()].map(async ([colPath, ids]) => {
      try {
        const res = await callApiResult(FSDB_CONTRACTS.list, {
          query: {
            path: colPath,
            limit: Math.min(ids.length, 30),
            offset: 0,
            q: '',
            filter: JSON.stringify({ $ids: ids }),
            columns: 'id,title,emoji,banner',
          },
          signal,
        })
        if (!res.ok || signal.aborted) return
        const rows = Array.isArray((res.data as { items?: unknown }).items)
          ? ((res.data as { items: Array<Record<string, unknown>> }).items)
          : []
        for (const row of rows) {
          const id = String(row.id ?? '').trim()
          if (!id) continue
          const banner = parseRecentBanner(row.banner) ?? undefined
          const emoji = normalizeRecordIconValue(row.emoji) || undefined
          const title = String(row.title ?? row.name ?? row.label ?? '').trim() || undefined
          nextMeta[`${colPath}::${id}`] = {
            ...(title ? { title } : {}),
            ...(emoji ? { emoji } : {}),
            ...(banner ? { banner } : {}),
          }
        }
      } catch {
        // ignore individual collection lookup errors
      }
    }),
  )
  return nextMeta
}

async function createHomePageRequest(title?: string): Promise<{ ok: boolean; createdId: string | null }> {
  const cleanTitle = (title ?? '').trim() || i18nT('shell:workbench.home.unnamedPage')
  const res = await callApiResult(FSDB_CONTRACTS.create, {
    body: { path: '/pages', records: [{ title: cleanTitle }] },
  })
  if (!res.ok) return { ok: false, createdId: null }
  return { ok: true, createdId: extractCreatedId(res.data as Record<string, unknown>) || null }
}

const HomeBackdropLayer = memo(function HomeBackdropLayer({ backdrop }: { backdrop: ResolvedHomeBackdrop }) {
  const [imgBroken, setImgBroken] = useState(false)
  const imageUrl = backdrop.imageUrl ?? ''
  useEffect(() => {
    setImgBroken(false)
  }, [imageUrl])

  if (!backdrop.isActive) return null

  return (
    <div
      className={`workbench-home-backdrop is-kind-${backdrop.kind} is-mode-${backdrop.mode}`}
      data-testid="workbench-home-backdrop"
      data-backdrop-preset={backdrop.presetId}
      data-backdrop-mode={backdrop.mode}
      aria-hidden
    >
      {backdrop.kind === 'mesh' ? (
        <div className="workbench-home-backdrop-mesh" />
      ) : (
        <div
          className="workbench-home-backdrop-media"
          style={backdrop.fallbackBg ? { background: backdrop.fallbackBg } : undefined}
        >
          {backdrop.imageUrl && !imgBroken ? (
            <img
              className="workbench-home-backdrop-img"
              src={backdrop.imageUrl}
              alt=""
              draggable={false}
              referrerPolicy="no-referrer"
              style={{ objectPosition: `50% ${backdrop.positionY}%` }}
              onError={() => setImgBroken(true)}
            />
          ) : null}
        </div>
      )}
      <div className="workbench-home-backdrop-scrim" />
    </div>
  )
})

const MemoClockWidget = memo(HomeClockWidget)
const MemoHeatmapWidget = memo(HomeActivityHeatmapWidget)
const MemoPomodoroWidget = memo(HomePomodoroWidget)
const MemoQuickNoteWidget = memo(HomeQuickNoteWidget)

const DND_MEASURING_IDLE = { droppable: { strategy: MeasuringStrategy.BeforeDragging } } as const
const DND_MEASURING_EDIT = { droppable: { strategy: MeasuringStrategy.Always } } as const

type OfferGroup = { id: string; label: string; tone: string; offers: EnrichedOffer[] }

/**
 * 独立隔离的首页全局搜索框与结果浮层：
 * 输入、hover 高亮、切换范围或收起浮层仅重渲染本组件，不再触发下方所有首页小组件与 DndContext 重绘。
 */
const HomeSearchBar = memo(function HomeSearchBar({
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

const RecentlyVisitedWidget = memo(function RecentlyVisitedWidget({
  recentVisited,
  starredRecordKeys,
  starredViewKeys,
  pinnedAgentSet,
  creatingPage,
  onOpenCard,
  onToggleStar,
  onCreatePage,
}: {
  recentVisited: RecentVisitedCard[]
  starredRecordKeys: ReadonlySet<string>
  starredViewKeys: ReadonlySet<string>
  pinnedAgentSet: ReadonlySet<string>
  creatingPage: boolean
  onOpenCard: (card: RecentVisitedCard) => void
  onToggleStar: (card: RecentVisitedCard) => void
  onCreatePage: () => void
}) {
  const { t, locale } = useI18n('shell')
  return (
    <section
      className="workbench-home-section"
      aria-label={t('workbench.home.recentlyVisited')}
      data-testid="workbench-home-recent"
    >
      <div className="workbench-home-section-head">
        <span className="workbench-home-section-label">
          <ClockIcon className="size-3.5 shrink-0" />
          <span>{t('workbench.home.recentlyVisited')}</span>
        </span>
      </div>
      <div className="workbench-home-recent-rail">
        {recentVisited.map((card) => {
          const kindLabel =
            card.kind === 'page'
              ? t('search.scope.page')
              : card.kind === 'view'
                ? t('search.scope.view')
                : t('search.scope.session')
          const timeText = card.updatedAt && locale ? formatRelativeTime(card.updatedAt) : ''
          const starred =
            card.kind === 'page'
              ? starredRecordKeys.has(`/pages\0${card.id}`)
              : card.kind === 'view'
                ? starredViewKeys.has(`${card.tablePath}\0${card.viewId}`)
                : pinnedAgentSet.has(card.id) || starredRecordKeys.has(`/agents\0${card.id}`)
          return (
            <div
              key={card.key}
              role="button"
              tabIndex={0}
              className="workbench-home-recent-card workbench-home-fav-card"
              data-testid={`workbench-home-recent-${card.kind}-${card.id}`}
              onClick={() => onOpenCard(card)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  onOpenCard(card)
                }
              }}
            >
              <RecentCardCover kind={card.kind} banner={card.banner} />
              <button
                type="button"
                className={`workbench-home-card-star${starred ? ' is-starred' : ''}`}
                aria-pressed={starred}
                title={starred ? t('workbench.home.unstar') : t('workbench.home.star')}
                aria-label={
                  starred
                    ? t('workbench.home.unstarItem', { title: card.title })
                    : t('workbench.home.starItem', { title: card.title })
                }
                data-testid={`workbench-home-recent-star-${card.kind}-${card.id}`}
                onClick={(event) => {
                  event.stopPropagation()
                  onToggleStar(card)
                }}
              >
                <StarIcon className="size-3.5 shrink-0" />
              </button>
              <div className="workbench-home-recent-body">
                <span className="workbench-home-recent-icon" aria-hidden>
                  {card.kind === 'page' ? (
                    card.emoji ? (
                      <RecordIconView value={card.emoji} className="workbench-home-recent-emoji" />
                    ) : (
                      <DocumentTextIcon className="size-4 shrink-0" />
                    )
                  ) : card.kind === 'view' ? (
                    <TableCellsIcon className="size-4 shrink-0" />
                  ) : (
                    <SidebarMascot
                      size={20}
                      sessionId={card.id}
                      identity={resolveSessionMascot(card.id, card.mascot)}
                      animate={false}
                      title=""
                    />
                  )}
                </span>
                <span className="workbench-home-recent-title">{card.title}</span>
                <span className="workbench-home-recent-meta">
                  {timeText ? `${kindLabel} · ${timeText}` : kindLabel}
                </span>
              </div>
            </div>
          )
        })}
        <button
          type="button"
          className="workbench-home-recent-card is-new"
          disabled={creatingPage}
          onClick={onCreatePage}
        >
          <PlusIcon className="size-5 shrink-0" />
          <span>{t('workbench.home.newPage')}</span>
        </button>
      </div>
    </section>
  )
})

const FavoritesWidget = memo(function FavoritesWidget({
  favoriteCards,
  onOpenCard,
  onUnstarCard,
}: {
  favoriteCards: FavoriteCard[]
  onOpenCard: (card: FavoriteCard) => void
  onUnstarCard: (card: FavoriteCard) => void
}) {
  const { t } = useI18n('shell')
  return (
    <section
      className="workbench-home-section"
      aria-label={t('workbench.home.myFavorites')}
      data-testid="workbench-home-favorites"
    >
      <div className="workbench-home-section-head">
        <span className="workbench-home-section-label">
          <StarIcon className="size-3.5 shrink-0 workbench-home-fav-head-star" />
          <span>{t('workbench.home.myFavorites')}</span>
          {favoriteCards.length ? (
            <span className="workbench-home-section-count">{favoriteCards.length}</span>
          ) : null}
        </span>
      </div>
      {favoriteCards.length ? (
        <div className="workbench-home-recent-rail">
          {favoriteCards.map((card) => {
            const coverKind: 'page' | 'view' | 'session' =
              card.kind === 'view'
                ? 'view'
                : card.kind === 'agent' || (card.kind === 'record' && card.path === '/agents')
                  ? 'session'
                  : 'page'
            const metaText =
              card.kind === 'record'
                ? card.collectionLabel
                : card.kind === 'view'
                  ? card.viewId === COLLECTION_STAR_VIEW_ID
                    ? t('workbench.home.directory')
                    : t('workbench.navRail.subView', { collection: card.collectionLabel })
                  : t('search.scope.session')
            return (
              <div
                key={card.key}
                role="button"
                tabIndex={0}
                className="workbench-home-recent-card workbench-home-fav-card"
                data-testid={
                  card.kind === 'record'
                    ? `workbench-home-fav-record-${card.recordId}`
                    : card.kind === 'view'
                      ? `workbench-home-fav-view-${card.viewId}`
                      : `workbench-home-fav-agent-${card.id}`
                }
                onClick={() => onOpenCard(card)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    onOpenCard(card)
                  }
                }}
              >
                <RecentCardCover kind={coverKind} banner={card.banner} />
                <button
                  type="button"
                  className="workbench-home-fav-unstar"
                  title={t('workbench.home.unstar')}
                  aria-label={t('workbench.home.unstarItem', { title: card.title })}
                  onClick={(event) => {
                    event.stopPropagation()
                    onUnstarCard(card)
                  }}
                >
                  <StarIcon className="size-3.5 shrink-0" />
                </button>
                <div className="workbench-home-recent-body">
                  <span className="workbench-home-recent-icon" aria-hidden>
                    {card.kind === 'record' ? (
                      card.emoji ? (
                        <RecordIconView value={card.emoji} className="workbench-home-recent-emoji" />
                      ) : (
                        <DocumentTextIcon className="size-4 shrink-0" />
                      )
                    ) : card.kind === 'view' ? (
                      <TableCellsIcon className="size-4 shrink-0" />
                    ) : (
                      <SidebarMascot
                        size={20}
                        sessionId={card.id}
                        identity={resolveSessionMascot(card.id, card.mascot)}
                        animate={false}
                        title=""
                      />
                    )}
                  </span>
                  <span className="workbench-home-recent-title">{card.title}</span>
                  <span className="workbench-home-recent-meta">{metaText}</span>
                </div>
              </div>
            )
          })}
        </div>
      ) : (
        <div className="workbench-home-fav-empty" data-testid="workbench-home-favorites-empty">
          <span>{t('workbench.home.favoritesEmpty')}</span>
        </div>
      )}
    </section>
  )
})

const QuickAccessWidget = memo(function QuickAccessWidget({
  groupedOffers,
  onOpenOffer,
  onOpenDirectoryClick,
}: {
  groupedOffers: OfferGroup[]
  onOpenOffer: (item: WorkbenchTabMeta, opts?: { newTab?: boolean; split?: 'right' }) => void
  onOpenDirectoryClick: (event: MouseEvent) => void
}) {
  const { t } = useI18n('shell')
  return (
    <section className="workbench-home-section" aria-label={t('workbench.home.quickShortcuts')}>
      <div className="workbench-home-section-head">
        <span className="workbench-home-section-label">
          <Squares2X2Icon className="size-3.5 shrink-0" />
          <span>{t('workbench.home.quickShortcuts')}</span>
        </span>
        <button
          type="button"
          className="workbench-home-subtle-btn"
          title={t('workbench.home.tableDirectoryTitle')}
          data-testid="workbench-home-view-table"
          onClick={onOpenDirectoryClick}
        >
          <TableCellsIcon className="size-3.5 shrink-0" />
          <span>{t('workbench.home.tableDirectory')}</span>
        </button>
      </div>
      <div className="workbench-home-shortcut-groups" data-testid="workbench-home-grid">
        <div className="workbench-home-shortcut-groups-row">
          {groupedOffers.map((group) => {
            const cols = Math.max(2, Math.min(4, Math.ceil(group.offers.length / 2)))
            return (
              <div
                key={group.id}
                className="workbench-home-shortcut-group"
                data-group-tone={group.tone}
                style={{ '--quick-group-cols': cols } as CSSProperties}
              >
                <div className="workbench-home-shortcut-group-head">
                  <span className="workbench-home-shortcut-group-title">
                    <span className={`workbench-home-shortcut-group-dot is-tone-${group.tone}`} aria-hidden />
                    <span>{group.label}</span>
                  </span>
                  <span className="workbench-home-shortcut-group-count">{group.offers.length}</span>
                </div>
                <div className="workbench-home-shortcuts">
                  {group.offers.map((offer) => {
                    const Icon = offer.item.Icon ?? Squares2X2Icon
                    return (
                      <div
                        key={offer.item.id}
                        className={`workbench-home-shortcut is-tone-${offer.groupTone}`}
                        role="button"
                        tabIndex={0}
                        title={offer.description}
                        data-testid={`inspector-empty-${offer.item.id}`}
                        data-collection-path={offer.path}
                        onClick={(event) =>
                          onOpenOffer(offer.item, event.metaKey || event.ctrlKey ? { newTab: true } : undefined)
                        }
                        onAuxClick={(event) => {
                          if (event.button === 1) {
                            event.preventDefault()
                            onOpenOffer(offer.item, { newTab: true })
                          }
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault()
                            onOpenOffer(
                              offer.item,
                              event.metaKey || event.ctrlKey ? { newTab: true } : undefined,
                            )
                          }
                        }}
                      >
                        <span className={`workbench-home-shortcut-icon is-tone-${offer.groupTone}`} aria-hidden>
                          <Icon className="size-3.5 shrink-0" />
                        </span>
                        <span className="workbench-home-shortcut-label">{offer.item.label}</span>
                      </div>
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </section>
  )
})

const RecentPagesWidget = memo(function RecentPagesWidget({
  recentPages,
  creatingPage,
  onCreatePage,
  onOpenCollection,
}: {
  recentPages: RecentPageRow[]
  creatingPage: boolean
  onCreatePage: () => void
  onOpenCollection: (path: string) => void
}) {
  const { t, locale } = useI18n('shell')
  return (
    <div className="workbench-home-widget" data-testid="workbench-home-pages-widget">
      <div className="workbench-home-widget-head">
        <span className="workbench-home-section-label">
          <DocumentTextIcon className="size-3.5 shrink-0" />
          <span>{t('workbench.home.recentPages')}</span>
        </span>
        <div className="workbench-home-widget-actions">
          <button
            type="button"
            className="workbench-home-subtle-btn"
            disabled={creatingPage}
            onClick={onCreatePage}
          >
            <PlusIcon className="size-3.5 shrink-0" />
            <span>{t('workbench.home.new')}</span>
          </button>
          <button
            type="button"
            className="workbench-home-subtle-btn"
            onClick={() => onOpenCollection('/pages')}
          >
            {t('workbench.home.all')}
          </button>
        </div>
      </div>
      <div className="workbench-home-widget-list">
        {recentPages.length ? (
          recentPages.slice(0, 5).map((page) => (
            <button
              key={page.id}
              type="button"
              className="workbench-home-widget-row"
              onClick={() =>
                emitAppEvent('biu:inspector-reveal', {
                  collection: '/pages',
                  recordId: page.id,
                  unique: true,
                })
              }
            >
              <span className="workbench-home-widget-row-icon" aria-hidden>
                {page.emoji ? (
                  <RecordIconView value={page.emoji} className="fsdb-record-emoji" />
                ) : (
                  <DocumentTextIcon className="size-4 shrink-0" />
                )}
              </span>
              <span className="workbench-home-widget-row-title">
                {page.title === '未命名页面' ? t('workbench.home.unnamedPage') : page.title}
              </span>
              {page.updatedAt && locale ? (
                <span className="workbench-home-widget-row-time">
                  {formatRelativeTime(page.updatedAt)}
                </span>
              ) : null}
            </button>
          ))
        ) : (
          <div className="workbench-home-widget-empty">
            <span>{t('workbench.home.noRecentPages')}</span>
            <button
              type="button"
              className="workbench-home-subtle-btn"
              disabled={creatingPage}
              onClick={onCreatePage}
            >
              {t('workbench.home.createFirstPage')}
            </button>
          </div>
        )}
      </div>
    </div>
  )
})

/**
 * 局部持有通知/视图切换状态的活动小组件：点击 Tab 不再触发整个首页重渲染。
 */
const ActivityWidget = memo(function ActivityWidget({
  recentNotices,
  recentViews,
  onOpenNotice,
  onOpenCollection,
}: {
  recentNotices: RecentNoticeRow[]
  recentViews: RecentViewRow[]
  onOpenNotice: (notice: RecentNoticeRow) => void
  onOpenCollection: (path: string) => void
}) {
  const { t, locale } = useI18n('shell')
  const [rightCardTab, setRightCardTab] = useState<'notices' | 'views'>('notices')
  const unreadNoticeCount = useMemo(() => recentNotices.filter((item) => !item.read).length, [recentNotices])
  const effectiveRightTab =
    rightCardTab === 'notices' && !recentNotices.length && recentViews.length ? 'views' : rightCardTab

  return (
    <div className="workbench-home-widget" data-testid="workbench-home-activity-widget">
      <div className="workbench-home-widget-head">
        <div className="workbench-home-widget-tabs" role="tablist" aria-label={t('workbench.home.activityTabsAria')}>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveRightTab === 'notices'}
            className={`workbench-home-widget-tab${effectiveRightTab === 'notices' ? ' is-active' : ''}`}
            onClick={() => startTransition(() => setRightCardTab('notices'))}
          >
            <BellIcon className="size-3.5 shrink-0" />
            <span>{t('workbench.home.notices')}</span>
            {unreadNoticeCount > 0 ? (
              <span
                className="workbench-home-unread-dot"
                aria-label={t('workbench.home.unreadCount', { count: unreadNoticeCount })}
              >
                {unreadNoticeCount}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveRightTab === 'views'}
            className={`workbench-home-widget-tab${effectiveRightTab === 'views' ? ' is-active' : ''}`}
            onClick={() => startTransition(() => setRightCardTab('views'))}
          >
            <TableCellsIcon className="size-3.5 shrink-0" />
            <span>{t('workbench.home.views')}</span>
          </button>
        </div>
        <button
          type="button"
          className="workbench-home-subtle-btn"
          onClick={() => onOpenCollection(effectiveRightTab === 'notices' ? '/notices' : '/views')}
        >
          {t('workbench.home.all')}
        </button>
      </div>
      <div className="workbench-home-widget-list">
        {effectiveRightTab === 'notices' ? (
          recentNotices.length ? (
            recentNotices.slice(0, 5).map((notice) => (
              <button
                key={notice.id}
                type="button"
                className="workbench-home-widget-row"
                onClick={() => onOpenNotice(notice)}
              >
                <span
                  className={`workbench-home-notice-dot${notice.read ? '' : ' is-unread'}`}
                  aria-hidden
                />
                <span className="workbench-home-widget-row-title">{notice.title}</span>
                {notice.updatedAt && locale ? (
                  <span className="workbench-home-widget-row-time">
                    {formatRelativeTime(notice.updatedAt)}
                  </span>
                ) : null}
              </button>
            ))
          ) : (
            <div className="workbench-home-widget-empty">
              <span>{t('workbench.home.noNotices')}</span>
            </div>
          )
        ) : recentViews.length ? (
          recentViews.slice(0, 5).map((view) => (
            <button
              key={view.id}
              type="button"
              className="workbench-home-widget-row"
              onClick={() =>
                emitAppEvent('biu:inspector-reveal', {
                  collection: view.tablePath,
                  viewId: view.viewId,
                  unique: true,
                })
              }
            >
              <span className="workbench-home-widget-row-icon" aria-hidden>
                <TableCellsIcon className="size-4 shrink-0" />
              </span>
              <span className="workbench-home-widget-row-title">
                {localizeBuiltinViewTitle(view.title, view.tablePath, view.viewId, locale)}
              </span>
              {view.updatedAt && locale ? (
                <span className="workbench-home-widget-row-time">
                  {formatRelativeTime(view.updatedAt)}
                </span>
              ) : null}
            </button>
          ))
        ) : (
          <div className="workbench-home-widget-empty">
            <span>{t('workbench.home.noViews')}</span>
          </div>
        )}
      </div>
    </div>
  )
})

const ActiveAgentsWidget = memo(function ActiveAgentsWidget({
  sessions,
  onOpenCollection,
}: {
  sessions: SessionHint[]
  onOpenCollection: (path: string) => void
}) {
  const { t, locale } = useI18n('shell')
  return (
    <div className="workbench-home-widget" data-testid="workbench-home-agents-widget">
      <div className="workbench-home-widget-head">
        <span className="workbench-home-section-label">
          <SparklesIcon className="size-3.5 shrink-0" />
          <span>{t('workbench.home.widgets.activeAgentsTitle')}</span>
        </span>
        <button
          type="button"
          className="workbench-home-subtle-btn"
          onClick={() => onOpenCollection('/agents')}
        >
          {t('workbench.home.all')}
        </button>
      </div>
      <div className="workbench-home-widget-list">
        {sessions.length ? (
          sessions.slice(0, 5).map((session) => {
            const title =
              localizeSessionMascotTitle(session.title, session.mascot, locale) ||
              session.title ||
              session.id
            return (
              <button
                key={session.id}
                type="button"
                className="workbench-home-widget-row"
                onClick={() => {
                  emitAppEvent('biu:inspector-reveal', {
                    collection: '/agents',
                    recordId: session.id,
                    unique: true,
                  })
                }}
              >
                <span className="workbench-home-widget-row-icon" aria-hidden>
                  <SidebarMascot
                    size={16}
                    sessionId={session.id}
                    identity={resolveSessionMascot(session.id, session.mascot)}
                    animate={false}
                    title=""
                  />
                </span>
                <span className="workbench-home-widget-row-title">{title}</span>
                {session.updatedAt && locale ? (
                  <span className="workbench-home-widget-row-time">
                    {formatRelativeTime(session.updatedAt)}
                  </span>
                ) : null}
              </button>
            )
          })
        ) : (
          <div className="workbench-home-widget-empty">
            <span>{t('workbench.home.widgets.noAgents')}</span>
          </div>
        )}
      </div>
    </div>
  )
})

export const WorkbenchHome = memo(function WorkbenchHome({
  leafId,
  homeOffers,
  sessions,
  onNavigate,
  onPickOffer,
  onOpenDirectory,
}: WorkbenchHomeProps) {
  const { t, locale } = useI18n('shell')
  const workspaceProfile = useWorkspaceProfile()
  const isFullWidth = useSyncExternalStore(
    subscribePageWidth,
    () => Boolean(getPagePrefs().wide),
    () => false,
  )
  const creatingPageRef = useRef(false)
  const [creatingPage, setCreatingPage] = useState(false)
  const [recentPages, setRecentPages] = useState<RecentPageRow[]>([])
  const [recentViews, setRecentViews] = useState<RecentViewRow[]>([])
  const [recentNotices, setRecentNotices] = useState<RecentNoticeRow[]>([])
  const [agentBanners, setAgentBanners] = useState<Record<string, RecentCardBanner>>({})
  const [starredViews, setStarredViews] = useState<StarredViewItem[]>([])
  const [starredRecords, setStarredRecords] = useState<StarredRecordItem[]>([])
  const [pinnedAgents, setPinnedAgents] = useState<string[]>([])
  const [starredMeta, setStarredMeta] = useState<
    Record<string, { title?: string; emoji?: string; banner?: RecentCardBanner }>
  >({})
  const [reloadTick, setReloadTick] = useState(0)

  const scrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const offFsdb = onAppEvent('fsdb:change', () => startTransition(() => setReloadTick((tick) => tick + 1)))
    const offWorkspace = onAppEvent('biu:workspace-switch', () =>
      startTransition(() => setReloadTick((tick) => tick + 1)),
    )
    const offStarred = onAppEvent('biu:starred-change', (detail) => {
      if (!detail || detail.source === 'workbench-home') return
      startTransition(() => {
        if (Array.isArray(detail.starredViews)) setStarredViews(normalizeHomeStarredViews(detail.starredViews))
        if (Array.isArray(detail.starredRecords)) setStarredRecords(normalizeHomeStarredRecords(detail.starredRecords))
        if (Array.isArray(detail.pinnedAgents)) setPinnedAgents(normalizePinnedAgents(detail.pinnedAgents))
      })
    })
    return () => {
      offFsdb()
      offWorkspace()
      offStarred()
    }
  }, [])

  useEffect(() => {
    const ac = new AbortController()
    void fetchHomeFeedSnapshot(ac.signal).then((snap) => {
      if (!snap || ac.signal.aborted) return
      startTransition(() => {
        if (snap.recentPages) setRecentPages(snap.recentPages)
        if (snap.recentViews) setRecentViews(snap.recentViews)
        if (snap.recentNotices) setRecentNotices(snap.recentNotices)
        if (snap.agentBanners) setAgentBanners(snap.agentBanners)
        if (snap.starredViews) setStarredViews(snap.starredViews)
        if (snap.starredRecords) setStarredRecords(snap.starredRecords)
        if (snap.pinnedAgents) setPinnedAgents(snap.pinnedAgents)
      })
    })
    return () => {
      ac.abort()
    }
  }, [reloadTick])

  // Hydrate title, emoji, and banner for starred records not already in recentPages
  const starredRecordsSig = useMemo(
    () => starredRecords.map((item) => `${item.path}\0${item.recordId}`).join('\n'),
    [starredRecords],
  )
  useEffect(() => {
    if (!starredRecords.length) return
    const byPath = new Map<string, string[]>()
    for (const item of starredRecords) {
      const ids = byPath.get(item.path) ?? []
      ids.push(item.recordId)
      byPath.set(item.path, ids)
    }
    const ac = new AbortController()
    void fetchStarredRecordMeta(byPath, ac.signal).then((nextMeta) => {
      if (!ac.signal.aborted && Object.keys(nextMeta).length) {
        startTransition(() => {
          setStarredMeta((prev) => ({ ...prev, ...nextMeta }))
        })
      }
    })
    return () => ac.abort()
  }, [starredRecords, starredRecordsSig, reloadTick])

  const enrichedOffers = useMemo<EnrichedOffer[]>(
    () =>
      locale
        ? homeOffers.map((item) => {
            const meta = inspectorCollectionMeta(item.id, item.label, item.description, locale)
            return {
              item: { ...item, label: meta.label },
              path: meta.path,
              group: meta.group,
              groupTone: meta.groupTone,
              description: meta.description,
            }
          })
        : [],
    [homeOffers, locale],
  )

  const collectionLabelByPath = useMemo(() => {
    const map = new Map<string, string>()
    for (const offer of enrichedOffers) {
      map.set(offer.path, offer.item.label)
    }
    return map
  }, [enrichedOffers])

  const favoriteCards = useMemo<FavoriteCard[]>(() => {
    const pageById = new Map(recentPages.map((page) => [page.id, page]))
    const viewByKey = new Map(recentViews.map((view) => [`${view.tablePath}::${view.viewId}`, view]))
    const sessionById = new Map(sessions.map((session) => [session.id, session]))
    const cards: FavoriteCard[] = []
    const starredAgentIds = new Set<string>()

    for (const item of starredRecords) {
      const meta = starredMeta[`${item.path}::${item.recordId}`]
      const pageHit = item.path === '/pages' ? pageById.get(item.recordId) : undefined
      const sessionHit = item.path === '/agents' ? sessionById.get(item.recordId) : undefined
      if (item.path === '/agents') starredAgentIds.add(item.recordId)
      const rawTitle =
        meta?.title ||
        pageHit?.title ||
        sessionHit?.title ||
        item.label ||
        item.recordId
      const title =
        item.path === '/agents' && sessionHit
          ? localizeSessionMascotTitle(rawTitle, sessionHit.mascot, locale) || rawTitle
          : rawTitle
      const emoji =
        meta?.emoji ||
        pageHit?.emoji ||
        normalizeRecordIconValue(item.emoji) ||
        undefined
      const banner =
        meta?.banner ||
        pageHit?.banner ||
        (item.path === '/agents' ? agentBanners[item.recordId] : undefined)
      cards.push({
        key: `fav-rec:${item.path}:${item.recordId}`,
        kind: 'record',
        path: item.path,
        recordId: item.recordId,
        title,
        ...(emoji ? { emoji } : {}),
        ...(banner ? { banner } : {}),
        collectionLabel: collectionLabelByPath.get(item.path) || item.path.replace(/^\/+/, '') || t('workbench.home.recordFallback'),
      })
    }

    for (const item of starredViews) {
      if (item.path === '/_inspector-catalog' || item.viewId === COLLECTION_STAR_VIEW_ID) continue
      const viewHit = viewByKey.get(`${item.path}::${item.viewId}`)
      const colLabel = collectionLabelByPath.get(item.path) || item.path.replace(/^\/+/, '') || t('workbench.home.viewFallback')
      cards.push({
        key: `fav-view:${item.path}:${item.viewId}`,
        kind: 'view',
        path: item.path,
        viewId: item.viewId,
        title: localizeBuiltinViewTitle(viewHit?.title || item.name || item.viewId, item.path, item.viewId, locale),
        ...(viewHit?.banner ? { banner: viewHit.banner } : {}),
        collectionLabel: colLabel,
      })
    }

    for (const agentId of pinnedAgents) {
      if (starredAgentIds.has(agentId)) continue
      const sessionHit = sessionById.get(agentId)
      cards.push({
        key: `fav-agent:${agentId}`,
        kind: 'agent',
        id: agentId,
        title: (sessionHit ? localizeSessionMascotTitle(sessionHit.title, sessionHit.mascot, locale) : '') || sessionHit?.title || agentId,
        mascot: sessionHit?.mascot,
        ...(agentBanners[agentId] ? { banner: agentBanners[agentId] } : {}),
      })
    }

    return cards
  }, [agentBanners, collectionLabelByPath, locale, pinnedAgents, recentPages, recentViews, sessions, starredMeta, starredRecords, starredViews, t])

  const handleOpenFavoriteCard = useCallback(
    (card: FavoriteCard) => {
      if (card.kind === 'record') {
        emitAppEvent('biu:inspector-reveal', { collection: card.path, recordId: card.recordId, unique: true })
        return
      }
      if (card.kind === 'view') {
        if (card.viewId === COLLECTION_STAR_VIEW_ID) {
          const hit = homeOffers.find(
            (item) => inspectorCollectionMeta(item.id, item.label, item.description).path === card.path,
          )
          if (hit) {
            onPickOffer(hit, undefined, leafId)
          } else {
            emitAppEvent('biu:inspector-reveal', { collection: card.path, unique: true })
          }
          return
        }
        emitAppEvent('biu:inspector-reveal', { collection: card.path, viewId: card.viewId, unique: true })
        return
      }
      emitAppEvent('biu:inspector-reveal', { collection: '/agents', recordId: card.id, unique: true })
    },
    [homeOffers, leafId, onPickOffer],
  )

  const handleUnstarFavoriteCard = useCallback(
    (card: FavoriteCard) => {
      if (card.kind === 'record') {
        const next = starredRecords.filter((item) => item.path !== card.path || item.recordId !== card.recordId)
        setStarredRecords(next)
        emitAppEvent('biu:starred-change', { starredRecords: next, source: 'workbench-home' })
        void apiFetch('/api/account/starred', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ starredRecords: next }),
        }).catch(() => undefined)
        return
      }
      if (card.kind === 'view') {
        const next = starredViews.filter((item) => item.path !== card.path || item.viewId !== card.viewId)
        setStarredViews(next)
        emitAppEvent('biu:starred-change', { starredViews: next, source: 'workbench-home' })
        void apiFetch('/api/account/starred', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ starredViews: next }),
        }).catch(() => undefined)
        return
      }
      const next = pinnedAgents.filter((id) => id !== card.id)
      setPinnedAgents(next)
      emitAppEvent('biu:starred-change', { pinnedAgents: next, source: 'workbench-home' })
      void apiFetch(`/api/agents/${encodeURIComponent(card.id)}/pin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pinned: false }),
      }).catch(() => undefined)
    },
    [pinnedAgents, starredRecords, starredViews],
  )

  const starredRecordKeys = useMemo(
    () => new Set(starredRecords.map((item) => `${item.path}\0${item.recordId}`)),
    [starredRecords],
  )
  const starredViewKeys = useMemo(
    () => new Set(starredViews.map((item) => `${item.path}\0${item.viewId}`)),
    [starredViews],
  )
  const pinnedAgentSet = useMemo(() => new Set(pinnedAgents), [pinnedAgents])

  const handleToggleRecentCardStar = useCallback(
    (card: RecentVisitedCard) => {
      if (card.kind === 'page') {
        const exists = starredRecords.some((item) => item.path === '/pages' && item.recordId === card.id)
        const next = exists
          ? starredRecords.filter((item) => item.path !== '/pages' || item.recordId !== card.id)
          : [
              {
                path: '/pages',
                recordId: card.id,
                label: card.title,
                ...(card.emoji ? { emoji: card.emoji } : {}),
              },
              ...starredRecords,
            ]
        setStarredRecords(next)
        emitAppEvent('biu:starred-change', { starredRecords: next, source: 'workbench-home' })
        void apiFetch('/api/account/starred', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ starredRecords: next }),
        }).catch(() => undefined)
        return
      }
      if (card.kind === 'view') {
        const exists = starredViews.some((item) => item.path === card.tablePath && item.viewId === card.viewId)
        const next = exists
          ? starredViews.filter((item) => item.path !== card.tablePath || item.viewId !== card.viewId)
          : [{ path: card.tablePath, viewId: card.viewId, name: card.title }, ...starredViews]
        setStarredViews(next)
        emitAppEvent('biu:starred-change', { starredViews: next, source: 'workbench-home' })
        void apiFetch('/api/account/starred', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ starredViews: next }),
        }).catch(() => undefined)
        return
      }
      const isPinned = pinnedAgents.includes(card.id)
      const isStarredAgentRecord = starredRecords.some(
        (item) => item.path === '/agents' && item.recordId === card.id,
      )
      if (!isPinned && isStarredAgentRecord) {
        const nextRecords = starredRecords.filter(
          (item) => item.path !== '/agents' || item.recordId !== card.id,
        )
        setStarredRecords(nextRecords)
        emitAppEvent('biu:starred-change', { starredRecords: nextRecords, source: 'workbench-home' })
        void apiFetch('/api/account/starred', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ starredRecords: nextRecords }),
        }).catch(() => undefined)
        return
      }
      const next = isPinned ? pinnedAgents.filter((id) => id !== card.id) : [card.id, ...pinnedAgents]
      setPinnedAgents(next)
      emitAppEvent('biu:starred-change', { pinnedAgents: next, source: 'workbench-home' })
      void apiFetch(`/api/agents/${encodeURIComponent(card.id)}/pin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pinned: !isPinned }),
      }).catch(() => undefined)
    },
    [pinnedAgents, starredRecords, starredViews],
  )

  const recentVisited = useMemo<RecentVisitedCard[]>(() => {
    const cards: RecentVisitedCard[] = [
      ...recentPages.map((page) => ({
        key: `page:${page.id}`,
        kind: 'page' as const,
        id: page.id,
        title: page.title === '未命名页面' ? t('workbench.home.unnamedPage') : page.title,
        emoji: page.emoji,
        banner: page.banner,
        updatedAt: page.updatedAt,
        record: page.record,
      })),
      ...recentViews.map((view) => ({
        key: `view:${view.id}`,
        kind: 'view' as const,
        id: view.id,
        title: localizeBuiltinViewTitle(view.title, view.tablePath, view.viewId, locale),
        tablePath: view.tablePath,
        viewId: view.viewId,
        banner: view.banner,
        updatedAt: view.updatedAt,
        record: view.record,
      })),
      ...sessions.slice(0, 6).map((session) => ({
        key: `session:${session.id}`,
        kind: 'session' as const,
        id: session.id,
        title: localizeSessionMascotTitle(session.title, session.mascot, locale) || session.title || session.id,
        mascot: session.mascot,
        banner: agentBanners[session.id],
        updatedAt: session.updatedAt ?? 0,
      })),
    ]
    return cards
      .sort((a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key))
      .slice(0, 10)
  }, [agentBanners, locale, recentPages, recentViews, sessions, t])

  const handleOpenDirectoryClick = useCallback(
    (event: MouseEvent) => {
      const newTab = Boolean(event.metaKey || event.ctrlKey)
      onOpenDirectory?.(newTab ? { newTab: true } : undefined, leafId)
    },
    [leafId, onOpenDirectory],
  )

  const openOffer = useCallback(
    (item: WorkbenchTabMeta, opts?: { newTab?: boolean; split?: 'right' }) => {
      onPickOffer(item, opts, leafId)
    },
    [leafId, onPickOffer],
  )

  const openCollectionByPath = useCallback(
    (path: string) => {
      const hit = homeOffers.find((item) => inspectorCollectionMeta(item.id, item.label, item.description).path === path)
      if (hit) {
        openOffer(hit)
      } else {
        emitAppEvent('biu:inspector-reveal', { collection: path, unique: true })
      }
    },
    [homeOffers, openOffer],
  )

  const handleCreatePage = useCallback(
    async (title?: string, onCreated?: () => void) => {
      if (creatingPageRef.current) return
      creatingPageRef.current = true
      setCreatingPage(true)
      let result: { ok: boolean; createdId: string | null }
      try {
        result = await createHomePageRequest(title)
      } catch (err) {
        creatingPageRef.current = false
        setCreatingPage(false)
        throw err
      }
      creatingPageRef.current = false
      setCreatingPage(false)
      if (result.ok) {
        emitAppEvent('fsdb:change')
        if (result.createdId) {
          emitAppEvent('biu:inspector-reveal', {
            collection: '/pages',
            recordId: result.createdId,
            unique: true,
          })
          onCreated?.()
          return
        }
      }
      openCollectionByPath('/pages')
    },
    [openCollectionByPath],
  )

  const handleCreateBlankPage = useCallback(() => {
    void handleCreatePage()
  }, [handleCreatePage])

  const handleOpenRecentCard = useCallback((card: RecentVisitedCard) => {
    if (card.kind === 'page') {
      emitAppEvent('biu:inspector-reveal', { collection: '/pages', recordId: card.id, unique: true })
      return
    }
    if (card.kind === 'view') {
      emitAppEvent('biu:inspector-reveal', {
        collection: card.tablePath,
        viewId: card.viewId,
        unique: true,
      })
      return
    }
    emitAppEvent('biu:inspector-reveal', { collection: '/agents', recordId: card.id, unique: true })
  }, [])

  const handleOpenNotice = useCallback(
    (notice: RecentNoticeRow) => {
      if (notice.href && onNavigate) {
        onNavigate(notice.href)
        return
      }
      emitAppEvent('biu:inspector-reveal', { collection: '/notices', recordId: notice.id, unique: true })
    },
    [onNavigate],
  )

  const greetingName = (workspaceProfile.name || workspaceProfile.fallbackName || '').trim()
  const greetingBase = t(greetingKeyForHour(new Date().getHours()))
  const greetingText = greetingName
    ? t('workbench.home.greetingWithName', { greeting: greetingBase, name: greetingName })
    : greetingBase

  const externalWidgets = useRegisteredHomeWidgets()
  const slotEntries = useOptionalHomeSlotEntries()
  const [libraryOpen, setLibraryOpen] = useState(false)
  const [activeDrag, setActiveDrag] = useState<HomeWidgetDragPayload | null>(null)
  const [libraryOverTargetId, setLibraryOverTargetId] = useState<string | null>(null)
  const dndSensors = useSensors(
    useSensor(HomeWidgetPointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )

  const groupedOffers = useMemo(() => {
    const core = enrichedOffers.filter(
      (offer) => offer.groupTone === 'overview' || offer.groupTone === 'core',
    )
    const shared = enrichedOffers.filter(
      (offer) => offer.groupTone === 'public' || offer.groupTone === 'custom',
    )
    const system = enrichedOffers.filter((offer) => offer.groupTone === 'system')
    const groups: Array<{ id: string; label: string; tone: string; offers: EnrichedOffer[] }> = []
    if (core.length) {
      groups.push({
        id: 'core',
        label: t('workbench.home.quickGroupCore'),
        tone: 'core',
        offers: core,
      })
    }
    if (shared.length) {
      groups.push({
        id: 'shared',
        label: t('workbench.home.quickGroupShared'),
        tone: 'public',
        offers: shared,
      })
    }
    if (system.length) {
      groups.push({
        id: 'system',
        label: t('workbench.home.quickGroupSystem'),
        tone: 'system',
        offers: system,
      })
    }
    return groups
  }, [enrichedOffers, t])

  const slotWidgets = useMemo<HomeWidgetDefinition[]>(
    () => slotEntries.map((entry) => slotEntryToHomeWidget(entry)),
    [slotEntries],
  )

  const renderRecentlyVisitedWidget = useCallback(
    () => (
      <RecentlyVisitedWidget
        recentVisited={recentVisited}
        starredRecordKeys={starredRecordKeys}
        starredViewKeys={starredViewKeys}
        pinnedAgentSet={pinnedAgentSet}
        creatingPage={creatingPage}
        onOpenCard={handleOpenRecentCard}
        onToggleStar={handleToggleRecentCardStar}
        onCreatePage={handleCreateBlankPage}
      />
    ),
    [
      creatingPage,
      handleCreateBlankPage,
      handleOpenRecentCard,
      handleToggleRecentCardStar,
      pinnedAgentSet,
      recentVisited,
      starredRecordKeys,
      starredViewKeys,
    ],
  )

  const renderFavoritesWidget = useCallback(
    () => (
      <FavoritesWidget
        favoriteCards={favoriteCards}
        onOpenCard={handleOpenFavoriteCard}
        onUnstarCard={handleUnstarFavoriteCard}
      />
    ),
    [favoriteCards, handleOpenFavoriteCard, handleUnstarFavoriteCard],
  )

  const renderQuickAccessWidget = useCallback(
    () => (
      <QuickAccessWidget
        groupedOffers={groupedOffers}
        onOpenOffer={openOffer}
        onOpenDirectoryClick={handleOpenDirectoryClick}
      />
    ),
    [groupedOffers, handleOpenDirectoryClick, openOffer],
  )

  const renderRecentPagesWidget = useCallback(
    () => (
      <RecentPagesWidget
        recentPages={recentPages}
        creatingPage={creatingPage}
        onCreatePage={handleCreateBlankPage}
        onOpenCollection={openCollectionByPath}
      />
    ),
    [creatingPage, handleCreateBlankPage, openCollectionByPath, recentPages],
  )

  const renderActivityWidget = useCallback(
    () => (
      <ActivityWidget
        recentNotices={recentNotices}
        recentViews={recentViews}
        onOpenNotice={handleOpenNotice}
        onOpenCollection={openCollectionByPath}
      />
    ),
    [handleOpenNotice, openCollectionByPath, recentNotices, recentViews],
  )

  const renderActiveAgentsWidget = useCallback(
    () => <ActiveAgentsWidget sessions={sessions} onOpenCollection={openCollectionByPath} />,
    [openCollectionByPath, sessions],
  )

  const builtinWidgets = useMemo<HomeWidgetDefinition[]>(
    () => [
      {
        id: 'recently-visited',
        title: t('workbench.home.recentlyVisited'),
        description: t('workbench.home.widgets.descRecent'),
        category: 'workspace',
        icon: ClockIcon,
        tone: 'blue',
        defaultSpan: 2,
        resizable: true,
        defaultVisible: true,
        framed: false,
        order: 10,
        render: renderRecentlyVisitedWidget,
      },
      {
        id: 'favorites',
        title: t('workbench.home.myFavorites'),
        description: t('workbench.home.widgets.descFavorites'),
        category: 'workspace',
        icon: StarIcon,
        tone: 'orange',
        defaultSpan: 2,
        resizable: true,
        defaultVisible: true,
        framed: false,
        order: 20,
        render: renderFavoritesWidget,
      },
      {
        id: 'quick-access',
        title: t('workbench.home.quickShortcuts'),
        description: t('workbench.home.widgets.descQuickAccess'),
        category: 'navigation',
        icon: Squares2X2Icon,
        tone: 'purple',
        defaultSpan: 2,
        resizable: true,
        defaultVisible: true,
        framed: false,
        order: 30,
        render: renderQuickAccessWidget,
      },
      {
        id: 'recent-pages',
        title: t('workbench.home.recentPages'),
        description: t('workbench.home.widgets.descRecentPages'),
        category: 'workspace',
        icon: DocumentTextIcon,
        tone: 'green',
        defaultSpan: 1,
        resizable: true,
        defaultVisible: true,
        framed: false,
        order: 40,
        render: renderRecentPagesWidget,
      },
      {
        id: 'activity',
        title: `${t('workbench.home.notices')} / ${t('workbench.home.views')}`,
        description: t('workbench.home.widgets.descActivity'),
        category: 'activity',
        icon: BellIcon,
        tone: 'pink',
        defaultSpan: 1,
        resizable: true,
        defaultVisible: true,
        framed: false,
        order: 50,
        render: renderActivityWidget,
      },
      {
        id: 'clock',
        title: t('workbench.home.widgets.clockTitle'),
        description: t('workbench.home.widgets.descClock'),
        category: 'workspace',
        icon: ClockIcon,
        tone: 'emphasis',
        defaultSpan: 1,
        resizable: true,
        defaultVisible: true,
        framed: false,
        order: 55,
        render: (_ctx, { span }) => <MemoClockWidget span={span} />,
      },
      {
        id: 'activity-heatmap',
        title: t('workbench.home.widgets.heatmapTitle'),
        description: t('workbench.home.widgets.descHeatmap'),
        category: 'activity',
        icon: CalendarDaysIcon,
        tone: 'green',
        defaultSpan: 1,
        resizable: true,
        defaultVisible: true,
        framed: false,
        order: 56,
        render: (ctx, { span }) => <MemoHeatmapWidget ctx={ctx} span={span} />,
      },
      {
        id: 'active-agents',
        title: t('workbench.home.widgets.activeAgentsTitle'),
        description: t('workbench.home.widgets.descActiveAgents'),
        category: 'activity',
        icon: SparklesIcon,
        tone: 'emphasis',
        defaultSpan: 1,
        resizable: true,
        defaultVisible: false,
        framed: false,
        order: 60,
        render: renderActiveAgentsWidget,
      },
      {
        id: 'pomodoro',
        title: t('workbench.home.widgets.pomodoroTitle'),
        description: t('workbench.home.widgets.descPomodoro'),
        category: 'workspace',
        icon: FireIcon,
        tone: 'orange',
        defaultSpan: 1,
        resizable: true,
        defaultVisible: false,
        framed: false,
        order: 65,
        render: () => <MemoPomodoroWidget />,
      },
      {
        id: 'quick-note',
        title: t('workbench.home.widgets.quickNoteTitle'),
        description: t('workbench.home.widgets.descQuickNote'),
        category: 'workspace',
        icon: PencilSquareIcon,
        tone: 'blue',
        defaultSpan: 1,
        resizable: true,
        defaultVisible: false,
        framed: false,
        order: 70,
        render: (ctx) => <MemoQuickNoteWidget ctx={ctx} />,
      },
    ],
    [
      renderActiveAgentsWidget,
      renderActivityWidget,
      renderFavoritesWidget,
      renderQuickAccessWidget,
      renderRecentPagesWidget,
      renderRecentlyVisitedWidget,
      t,
    ],
  )

  const allWidgetDefs = useMemo<HomeWidgetDefinition[]>(
    () => [...builtinWidgets, ...externalWidgets, ...slotWidgets],
    [builtinWidgets, externalWidgets, slotWidgets],
  )

  const [storedLayout, setStoredLayout] = useState<HomeWidgetLayoutItem[]>(() =>
    loadHomeWidgetLayout(allWidgetDefs),
  )
  const [backdropConfig, setBackdropConfig] = useState<HomeBackdropConfig>(() => loadHomeBackdrop())

  const effectiveLayout = useMemo(
    () => reconcileHomeWidgetLayout(allWidgetDefs, storedLayout),
    [allWidgetDefs, storedLayout],
  )
  const resolvedBackdrop = useMemo(() => resolveHomeBackdrop(backdropConfig), [backdropConfig])

  const allWidgetDefsRef = useRef(allWidgetDefs)
  const effectiveLayoutRef = useRef(effectiveLayout)
  useLayoutEffect(() => {
    allWidgetDefsRef.current = allWidgetDefs
    effectiveLayoutRef.current = effectiveLayout
  })

  useEffect(() => {
    const offWorkspace = onAppEvent('biu:workspace-switch', () => {
      startTransition(() => {
        setStoredLayout(loadHomeWidgetLayout(allWidgetDefsRef.current))
        setBackdropConfig(loadHomeBackdrop())
      })
    })
    return () => offWorkspace()
  }, [])

  const handleChangeBackdrop = useCallback((next: HomeBackdropConfig) => {
    saveHomeBackdrop(next)
    startTransition(() => {
      setBackdropConfig(next)
    })
  }, [])

  const commitLayout = useCallback((next: HomeWidgetLayoutItem[]) => {
    saveHomeWidgetLayout(next)
    startTransition(() => {
      setStoredLayout(next)
    })
  }, [])

  const handleToggleWidgetSpan = useCallback(
    (id: string) => {
      commitLayout(toggleHomeWidgetSpan(effectiveLayoutRef.current, allWidgetDefsRef.current, id))
    },
    [commitLayout],
  )

  const handleHideWidget = useCallback(
    (id: string) => {
      commitLayout(setHomeWidgetVisible(effectiveLayoutRef.current, id, false))
    },
    [commitLayout],
  )

  const handleAddWidget = useCallback(
    (id: string) => {
      commitLayout(addHomeWidgetToLayout(effectiveLayoutRef.current, allWidgetDefsRef.current, id))
    },
    [commitLayout],
  )

  const handleResetLayout = useCallback(() => {
    commitLayout(buildDefaultHomeWidgetLayout(allWidgetDefsRef.current))
  }, [commitLayout])

  const handleToggleLibrary = useCallback(() => {
    startTransition(() => {
      setLibraryOpen((open) => !open)
    })
  }, [])

  const handleOpenLibrary = useCallback(() => {
    startTransition(() => {
      setLibraryOpen(true)
    })
  }, [])

  const handleCloseLibrary = useCallback(() => {
    startTransition(() => {
      setLibraryOpen(false)
    })
  }, [])

  const handleDndStart = useCallback((event: DragStartEvent) => {
    const parsed = parseHomeWidgetDndId(String(event.active.id))
    setActiveDrag(parsed)
    setLibraryOverTargetId(null)
  }, [])

  const handleDndOver = useCallback((event: DragOverEvent) => {
    const parsed = parseHomeWidgetDndId(String(event.active.id))
    if (!parsed || parsed.origin !== 'library') return
    const overId = event.over ? String(event.over.id) : null
    const nextTarget =
      overId && overId !== HOME_CANVAS_DROPPABLE_ID && overId !== parsed.id ? overId : null
    setLibraryOverTargetId((prev) => (prev === nextTarget ? prev : nextTarget))
  }, [])

  const handleDndCancel = useCallback(() => {
    setActiveDrag(null)
    setLibraryOverTargetId(null)
  }, [])

  const handleDndEnd = useCallback(
    (event: DragEndEvent) => {
      const payload = parseHomeWidgetDndId(String(event.active.id))
      const overId = event.over ? String(event.over.id) : null
      if (payload && overId) {
        if (payload.origin === 'library') {
          const targetWidgetId = overId === HOME_CANVAS_DROPPABLE_ID ? undefined : overId
          commitLayout(
            addHomeWidgetToLayout(
              effectiveLayoutRef.current,
              allWidgetDefsRef.current,
              payload.id,
              targetWidgetId,
              'before',
            ),
          )
        } else if (overId !== HOME_CANVAS_DROPPABLE_ID && overId !== payload.id) {
          commitLayout(moveHomeWidgetInLayout(effectiveLayoutRef.current, payload.id, overId))
        }
      }
      setActiveDrag(null)
      setLibraryOverTargetId(null)
    },
    [commitLayout],
  )

  const openDirectoryForWidget = useCallback(
    (opts?: { newTab?: boolean }) => onOpenDirectory?.(opts, leafId),
    [leafId, onOpenDirectory],
  )

  const widgetContext = useMemo<HomeWidgetContext>(
    () => ({
      locale,
      leafId,
      sessions,
      recentPages,
      recentViews,
      recentNotices,
      enrichedOffers,
      creatingPage,
      openCollectionByPath,
      openOffer,
      openDirectory: openDirectoryForWidget,
      createPage: handleCreatePage,
    }),
    [
      creatingPage,
      enrichedOffers,
      handleCreatePage,
      leafId,
      locale,
      openCollectionByPath,
      openDirectoryForWidget,
      openOffer,
      recentNotices,
      recentPages,
      recentViews,
      sessions,
    ],
  )

  const defsById = useMemo(() => {
    const map = new Map<string, HomeWidgetDefinition>()
    for (const def of allWidgetDefs) map.set(def.id, def)
    return map
  }, [allWidgetDefs])

  const visibleLayoutItems = useMemo(
    () => effectiveLayout.filter((item) => item.visible && defsById.has(item.id)),
    [defsById, effectiveLayout],
  )
  const visibleWidgetIds = useMemo(() => visibleLayoutItems.map((item) => item.id), [visibleLayoutItems])
  const activeDragDef = activeDrag ? defsById.get(activeDrag.id) : undefined
  const activeDragSpan: HomeWidgetSpan = activeDragDef
    ? (effectiveLayout.find((item) => item.id === activeDragDef.id)?.span ?? activeDragDef.defaultSpan ?? 1) === 2
      ? 2
      : 1
    : 1

  const dragOverlayNode = (
    <DragOverlay dropAnimation={null} zIndex={260}>
      {activeDragDef ? <HomeWidgetDragPreview def={activeDragDef} span={activeDragSpan} /> : null}
    </DragOverlay>
  )

  return (
    <DndContext
      sensors={dndSensors}
      collisionDetection={homeWidgetCollisionDetection}
      measuring={libraryOpen ? DND_MEASURING_EDIT : DND_MEASURING_IDLE}
      onDragStart={handleDndStart}
      onDragOver={handleDndOver}
      onDragEnd={handleDndEnd}
      onDragCancel={handleDndCancel}
    >
      <div
        className={`workbench-home${isFullWidth ? ' is-full-width' : ''}${libraryOpen ? ' is-library-open is-edit-mode' : ''}${activeDrag ? ' is-dnd-active' : ''}${resolvedBackdrop.isActive ? ' has-backdrop' : ''}${resolvedBackdrop.isImage ? ' has-backdrop-image' : ''}${resolvedBackdrop.isActive && resolvedBackdrop.mode === 'full' ? ' is-backdrop-full' : ''}`}
        data-testid="workbench-home"
      >
        <HomeBackdropLayer backdrop={resolvedBackdrop} />
        <div className="workbench-home-scroll" ref={scrollRef}>
          <div className="workbench-home-inner">
            {/* Fixed Skeleton: Greeting + Unified Search Bar + Customize trigger */}
            <header className="workbench-home-hero" data-testid="workbench-home-skeleton">
              <div className="workbench-home-hero-bar">
                <button
                  type="button"
                  className={`workbench-home-widgets-btn${libraryOpen ? ' is-active' : ''}`}
                  aria-expanded={libraryOpen}
                  data-testid="workbench-home-widgets-toggle"
                  onClick={handleToggleLibrary}
                >
                  {libraryOpen ? (
                    <CheckIcon className="size-3.5 shrink-0" />
                  ) : (
                    <AdjustmentsHorizontalIcon className="size-3.5 shrink-0" />
                  )}
                  <span>
                    {libraryOpen
                      ? t('workbench.home.widgets.done')
                      : t('workbench.home.widgets.customize')}
                  </span>
                </button>
              </div>
              <h1 className="workbench-home-greeting" data-testid="workbench-home-greeting">
                {greetingText}
              </h1>
              <HomeSearchBar
                sessions={sessions}
                enrichedOffers={enrichedOffers}
                creatingPage={creatingPage}
                onNavigate={onNavigate}
                onOpenOffer={openOffer}
                onCreatePage={handleCreatePage}
              />
            </header>

            {/* Modular @dnd-kit Sortable Home Widgets Canvas (strictly editable in Edit Mode) */}
            <HomeWidgetCanvas
              visibleIds={visibleWidgetIds}
              isLibraryDragActive={activeDrag?.origin === 'library'}
            >
              {visibleLayoutItems.length ? (
                visibleLayoutItems.map((item) => {
                  const def = defsById.get(item.id)
                  if (!def) return null
                  const span: HomeWidgetSpan = item.span === 2 ? 2 : 1
                  return (
                    <HomeWidgetSlot
                      key={def.id}
                      def={def}
                      span={span}
                      editMode={libraryOpen}
                      isLibraryOver={activeDrag?.origin === 'library' && libraryOverTargetId === def.id}
                      onToggleSpan={handleToggleWidgetSpan}
                      onHide={handleHideWidget}
                    >
                      {def.render(widgetContext, { span })}
                    </HomeWidgetSlot>
                  )
                })
              ) : (
                <div className="workbench-home-canvas-empty" data-testid="workbench-home-canvas-empty">
                  <p>{t('workbench.home.widgets.emptyCanvas')}</p>
                  <button
                    type="button"
                    className="workbench-home-widgets-btn"
                    onClick={handleOpenLibrary}
                  >
                    <PlusIcon className="size-3.5 shrink-0" />
                    <span>{t('workbench.home.widgets.openLibrary')}</span>
                  </button>
                </div>
              )}
            </HomeWidgetCanvas>
          </div>
        </div>

        {libraryOpen ? (
          <HomeWidgetLibraryDrawer
            open
            defs={allWidgetDefs}
            layout={effectiveLayout}
            backdrop={backdropConfig}
            onChangeBackdrop={handleChangeBackdrop}
            onClose={handleCloseLibrary}
            onAddWidget={handleAddWidget}
            onRemoveWidget={handleHideWidget}
            onResetLayout={handleResetLayout}
          />
        ) : null}
      </div>
      {typeof document !== 'undefined' ? createPortal(dragOverlayNode, document.body) : dragOverlayNode}
    </DndContext>
  )
})
