import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react'
import {
  BellIcon,
  CheckIcon,
  ClockIcon,
  DocumentTextIcon,
  HomeIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  Squares2X2Icon,
  StarIcon,
  TableCellsIcon,
  ViewColumnsIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import { RecordIconView, normalizeRecordIconValue } from '@biu/biu-ui'
import { apiFetch } from '@biu/biu-ui/api-client'
import { emitAppEvent, onAppEvent } from '@biu/biu-ui/app-events'
import { HeadlessPopover } from '@biu/biu-ui/headless-popover'
import { formatRelativeTime } from '@biu/biu-ui/time-format'
import { callApiResult } from '@biu/biu-ui/typed-api'
import { useWorkspaceProfile } from '@biu/biu-ui/use-workspace-profile'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { FSDB_CONTRACTS } from '@biu/types/api-contracts'
import { InspectorHomeCatalog, type ShellInspectorCatalogItem } from './data-bridge.ts'
import { inspectorCollectionMeta } from './inspector-panels.ts'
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
import type { WorkbenchTabMeta } from './workbench-stage-pane.tsx'
import './workbench-home.css'

const COLLECTION_STAR_VIEW_ID = '__collection__'

type HomeAddTab = 'all' | 'pages' | 'views' | 'agents' | 'catalog'

const HOME_ADD_TABS: Array<{ id: HomeAddTab; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'pages', label: '页面' },
  { id: 'views', label: '视图' },
  { id: 'agents', label: '代理' },
  { id: 'catalog', label: '目录' },
]

type HomeAddCandidate =
  | {
      key: string
      kind: 'record'
      path: string
      recordId: string
      title: string
      subtitle: string
      emoji?: string
      banner?: RecentCardBanner
      added: boolean
    }
  | {
      key: string
      kind: 'view'
      path: string
      viewId: string
      title: string
      subtitle: string
      added: boolean
    }
  | {
      key: string
      kind: 'agent'
      id: string
      title: string
      subtitle: string
      mascot?: SessionHint['mascot']
      added: boolean
    }
  | {
      key: string
      kind: 'collection'
      path: string
      title: string
      subtitle: string
      Icon?: WorkbenchTabMeta['Icon']
      added: boolean
    }

export type HomeSection = 'home' | 'catalog'

const HOME_RAIL_ITEMS: Array<{
  id: HomeSection
  label: string
  title: string
  Icon: typeof HomeIcon
}> = [
  { id: 'home', label: '首页', title: 'Notion 风格工作台首页', Icon: HomeIcon },
  { id: 'catalog', label: '目录', title: '完整数据目录表格', Icon: TableCellsIcon },
]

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

type StarredViewItem = { path: string; viewId: string; name?: string }
type StarredRecordItem = { path: string; recordId: string; label?: string; emoji?: string }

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

function normalizeHomeStarredViews(raw: unknown): StarredViewItem[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const rec = item as Record<string, unknown>
    const path = String(rec.path ?? '').trim()
    const viewId = String(rec.viewId ?? '').trim()
    const name = String(rec.name ?? '').trim()
    return path && viewId ? [{ path, viewId, ...(name ? { name } : {}) }] : []
  })
}

function normalizeHomeStarredRecords(raw: unknown): StarredRecordItem[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const rec = item as Record<string, unknown>
    const path = String(rec.path ?? '').trim()
    const recordId = String(rec.recordId ?? '').trim()
    if (!path || !recordId) return []
    const label = String(rec.label ?? '').trim()
    const emoji = String(rec.emoji ?? '').trim()
    return [{ path, recordId, ...(label ? { label } : {}), ...(emoji ? { emoji } : {}) }]
  })
}

function normalizePinnedAgents(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const id = String(item ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

type EnrichedOffer = {
  item: WorkbenchTabMeta
  path: string
  group: string
  description: string
}

type UnifiedSearchEntry =
  | { kind: 'catalog'; offer: EnrichedOffer }
  | { kind: 'hit'; hit: SearchHit }

function greetingForHour(hour: number) {
  if (hour >= 5 && hour < 11) return '早上好'
  if (hour >= 11 && hour < 14) return '中午好'
  if (hour >= 14 && hour < 18) return '下午好'
  return '晚上好'
}

function rowTitle(row: Record<string, unknown>, fallback = '未命名') {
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

function RecentCardCover({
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
}

function parsePageRow(row: Record<string, unknown>): RecentPageRow | null {
  const id = String(row.id ?? '').trim()
  if (!id) return null
  const banner = parseRecentBanner(row.banner) ?? undefined
  return {
    id,
    title: rowTitle(row, '未命名页面'),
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
    title: rowTitle(row, '未命名视图'),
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
    title: rowTitle(row, String(row.body ?? '新通知').slice(0, 60)),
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
  const enrichedOffers = useMemo<EnrichedOffer[]>(
    () =>
      homeOffers.map((item) => {
        const meta = inspectorCollectionMeta(item.id, item.label, item.description)
        return {
          item,
          path: meta.path,
          group: meta.group,
          description: meta.description,
        }
      }),
    [homeOffers],
  )

  return (
    <div className="workbench-home-catalog-stage" data-testid="workbench-directory-stage">
      <InspectorHomeCatalog
        items={homeCatalogItems}
        onPick={(id, opts) => {
          const hit = homeOffers.find((item) => item.id === id)
          if (hit) onPickOffer(hit, opts, leafId)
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
        }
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
  const cleanTitle = (title ?? '').trim() || '未命名页面'
  const res = await callApiResult(FSDB_CONTRACTS.create, {
    body: { path: '/pages', records: [{ title: cleanTitle }] },
  })
  if (!res.ok) return { ok: false, createdId: null }
  return { ok: true, createdId: extractCreatedId(res.data as Record<string, unknown>) || null }
}

export const WorkbenchHome = memo(function WorkbenchHome({
  leafId,
  homeOffers,
  sessions,
  onNavigate,
  onPickOffer,
  onOpenDirectory,
}: WorkbenchHomeProps) {
  const workspaceProfile = useWorkspaceProfile()
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<'all' | SearchKind>('all')
  const [activeIndex, setActiveIndex] = useState(0)
  const [rightCardTab, setRightCardTab] = useState<'notices' | 'views'>('notices')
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

  const [addOpen, setAddOpen] = useState(false)
  const [addQuery, setAddQuery] = useState('')
  const [addTab, setAddTab] = useState<HomeAddTab>('all')
  const addBtnRef = useRef<HTMLButtonElement>(null)
  const addSearchInputRef = useRef<HTMLInputElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const resultsRef = useRef<HTMLDivElement>(null)

  const trimmedQuery = query.trim()
  const isSearching = Boolean(trimmedQuery) || scope !== 'all'

  useEffect(() => {
    const offFsdb = onAppEvent('fsdb:change', () => setReloadTick((tick) => tick + 1))
    const offWorkspace = onAppEvent('biu:workspace-switch', () => setReloadTick((tick) => tick + 1))
    const offStarred = onAppEvent('biu:starred-change', (detail) => {
      if (!detail || detail.source === 'workbench-home') return
      if (Array.isArray(detail.starredViews)) setStarredViews(normalizeHomeStarredViews(detail.starredViews))
      if (Array.isArray(detail.starredRecords)) setStarredRecords(normalizeHomeStarredRecords(detail.starredRecords))
      if (Array.isArray(detail.pinnedAgents)) setPinnedAgents(normalizePinnedAgents(detail.pinnedAgents))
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
      if (snap.recentPages) setRecentPages(snap.recentPages)
      if (snap.recentViews) setRecentViews(snap.recentViews)
      if (snap.recentNotices) setRecentNotices(snap.recentNotices)
      if (snap.agentBanners) setAgentBanners(snap.agentBanners)
      if (snap.starredViews) setStarredViews(snap.starredViews)
      if (snap.starredRecords) setStarredRecords(snap.starredRecords)
      if (snap.pinnedAgents) setPinnedAgents(snap.pinnedAgents)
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
        setStarredMeta((prev) => ({ ...prev, ...nextMeta }))
      }
    })
    return () => ac.abort()
  }, [starredRecords, starredRecordsSig, reloadTick])

  const enrichedOffers = useMemo<EnrichedOffer[]>(
    () =>
      homeOffers.map((item) => {
        const meta = inspectorCollectionMeta(item.id, item.label, item.description)
        return {
          item,
          path: meta.path,
          group: meta.group,
          description: meta.description,
        }
      }),
    [homeOffers],
  )

  const collectionLabelByPath = useMemo(() => {
    const map = new Map<string, string>()
    for (const offer of enrichedOffers) {
      map.set(offer.path, offer.item.label)
    }
    return map
  }, [enrichedOffers])

  const pinnedDirectories = useMemo(() => {
    const offerByPath = new Map(enrichedOffers.map((offer) => [offer.path, offer]))
    return starredViews
      .filter((item) => item.viewId === COLLECTION_STAR_VIEW_ID && item.path && item.path !== '/_inspector-catalog')
      .map((item) => {
        const offer = offerByPath.get(item.path)
        return {
          path: item.path,
          title: offer?.item.label || item.name || item.path.replace(/^\/+/, ''),
          Icon: offer?.item.Icon ?? Squares2X2Icon,
          offer: offer?.item,
        }
      })
  }, [enrichedOffers, starredViews])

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
      const title =
        meta?.title ||
        pageHit?.title ||
        sessionHit?.title ||
        item.label ||
        item.recordId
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
        collectionLabel: collectionLabelByPath.get(item.path) || item.path.replace(/^\/+/, '') || '记录',
      })
    }

    for (const item of starredViews) {
      if (item.path === '/_inspector-catalog' || item.viewId === COLLECTION_STAR_VIEW_ID) continue
      const viewHit = viewByKey.get(`${item.path}::${item.viewId}`)
      const colLabel = collectionLabelByPath.get(item.path) || item.path.replace(/^\/+/, '') || '视图'
      cards.push({
        key: `fav-view:${item.path}:${item.viewId}`,
        kind: 'view',
        path: item.path,
        viewId: item.viewId,
        title: viewHit?.title || item.name || item.viewId,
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
        title: sessionHit?.title || agentId,
        mascot: sessionHit?.mascot,
        ...(agentBanners[agentId] ? { banner: agentBanners[agentId] } : {}),
      })
    }

    return cards
  }, [agentBanners, collectionLabelByPath, pinnedAgents, recentPages, recentViews, sessions, starredMeta, starredRecords, starredViews])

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

  const handleToggleAddCandidate = useCallback(
    (candidate: HomeAddCandidate) => {
      if (candidate.kind === 'record') {
        const exists = starredRecords.some(
          (item) => item.path === candidate.path && item.recordId === candidate.recordId,
        )
        const next = exists
          ? starredRecords.filter((item) => item.path !== candidate.path || item.recordId !== candidate.recordId)
          : [
              ...starredRecords,
              {
                path: candidate.path,
                recordId: candidate.recordId,
                label: candidate.title,
                ...(candidate.emoji ? { emoji: candidate.emoji } : {}),
              },
            ]
        setStarredRecords(next)
        if (!exists && (candidate.banner || candidate.emoji || candidate.title)) {
          const metaKey = `${candidate.path}::${candidate.recordId}`
          setStarredMeta((prev) => ({
            ...prev,
            [metaKey]: {
              title: candidate.title,
              ...(candidate.emoji ? { emoji: candidate.emoji } : {}),
              ...(candidate.banner ? { banner: candidate.banner } : {}),
            },
          }))
        }
        emitAppEvent('biu:starred-change', { starredRecords: next, source: 'workbench-home' })
        void apiFetch('/api/account/starred', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ starredRecords: next }),
        }).catch(() => undefined)
        return
      }
      if (candidate.kind === 'view' || candidate.kind === 'collection') {
        const viewId = candidate.kind === 'collection' ? COLLECTION_STAR_VIEW_ID : candidate.viewId
        const exists = starredViews.some((item) => item.path === candidate.path && item.viewId === viewId)
        const next = exists
          ? starredViews.filter((item) => item.path !== candidate.path || item.viewId !== viewId)
          : [...starredViews, { path: candidate.path, viewId, name: candidate.title }]
        setStarredViews(next)
        emitAppEvent('biu:starred-change', { starredViews: next, source: 'workbench-home' })
        void apiFetch('/api/account/starred', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ starredViews: next }),
        }).catch(() => undefined)
        return
      }
      const exists = pinnedAgents.includes(candidate.id)
      const next = exists ? pinnedAgents.filter((id) => id !== candidate.id) : [...pinnedAgents, candidate.id]
      setPinnedAgents(next)
      emitAppEvent('biu:starred-change', { pinnedAgents: next, source: 'workbench-home' })
      void apiFetch(`/api/agents/${encodeURIComponent(candidate.id)}/pin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pinned: !exists }),
      }).catch(() => undefined)
    },
    [pinnedAgents, starredRecords, starredViews],
  )

  const addSearchScope: SearchKind | 'all' =
    addTab === 'pages' ? 'page' : addTab === 'views' ? 'view' : addTab === 'agents' ? 'session' : 'all'
  const { flat: addRemoteFlat, busy: addSearchBusy } = useGlobalSearch({
    sessions,
    query: addQuery,
    scope: addSearchScope,
    enabled: addOpen && addTab !== 'catalog' && Boolean(addQuery.trim()),
  })

  const addCandidates = useMemo<HomeAddCandidate[]>(() => {
    const q = addQuery.trim().toLowerCase()
    const starredRecordKeys = new Set(starredRecords.map((item) => `${item.path}::${item.recordId}`))
    const starredViewKeys = new Set(starredViews.map((item) => `${item.path}::${item.viewId}`))
    const pinnedAgentSet = new Set(pinnedAgents)
    const out: HomeAddCandidate[] = []
    const seen = new Set<string>()

    const push = (item: HomeAddCandidate) => {
      if (seen.has(item.key)) return
      seen.add(item.key)
      out.push(item)
    }

    if (q && addTab !== 'catalog') {
      for (const hit of addRemoteFlat) {
        if (
          (hit.kind === 'page' || hit.kind === 'plugin' || hit.kind === 'tag') &&
          (addTab === 'all' || (addTab === 'pages' && hit.kind === 'page'))
        ) {
          const path = hit.kind === 'plugin' ? '/plugins' : hit.kind === 'tag' ? '/tags' : '/pages'
          push({
            key: `rec:${path}:${hit.id}`,
            kind: 'record',
            path,
            recordId: hit.id,
            title: hit.title,
            subtitle: collectionLabelByPath.get(path) || (hit.kind === 'plugin' ? '插件' : hit.kind === 'tag' ? '标签' : '页面'),
            ...(hit.emoji ? { emoji: hit.emoji } : {}),
            added: starredRecordKeys.has(`${path}::${hit.id}`),
          })
        } else if (hit.kind === 'view' && (addTab === 'all' || addTab === 'views')) {
          const tablePath = String(hit.record?.tablePath ?? '').trim()
          const viewId = String(hit.record?.viewId ?? '').trim()
          if (tablePath && viewId) {
            push({
              key: `view:${tablePath}:${viewId}`,
              kind: 'view',
              path: tablePath,
              viewId,
              title: hit.title,
              subtitle: `${collectionLabelByPath.get(tablePath) || tablePath} · 视图`,
              added: starredViewKeys.has(`${tablePath}::${viewId}`),
            })
          }
        } else if (hit.kind === 'session' && (addTab === 'all' || addTab === 'agents')) {
          push({
            key: `agent:${hit.id}`,
            kind: 'agent',
            id: hit.id,
            title: hit.title,
            subtitle: '代理',
            mascot: hit.mascot,
            added: pinnedAgentSet.has(hit.id) || starredRecordKeys.has(`/agents::${hit.id}`),
          })
        }
      }
    } else {
      if (addTab === 'all' || addTab === 'pages') {
        for (const page of recentPages) {
          push({
            key: `rec:/pages:${page.id}`,
            kind: 'record',
            path: '/pages',
            recordId: page.id,
            title: page.title,
            subtitle: '页面',
            ...(page.emoji ? { emoji: page.emoji } : {}),
            ...(page.banner ? { banner: page.banner } : {}),
            added: starredRecordKeys.has(`/pages::${page.id}`),
          })
        }
      }
      if (addTab === 'all' || addTab === 'views') {
        for (const view of recentViews) {
          push({
            key: `view:${view.tablePath}:${view.viewId}`,
            kind: 'view',
            path: view.tablePath,
            viewId: view.viewId,
            title: view.title,
            subtitle: `${collectionLabelByPath.get(view.tablePath) || view.tablePath} · 视图`,
            added: starredViewKeys.has(`${view.tablePath}::${view.viewId}`),
          })
        }
      }
      if (addTab === 'all' || addTab === 'agents') {
        for (const session of sessions.slice(0, 12)) {
          const title = session.title || session.id
          push({
            key: `agent:${session.id}`,
            kind: 'agent',
            id: session.id,
            title,
            subtitle: '代理',
            mascot: session.mascot,
            added: pinnedAgentSet.has(session.id) || starredRecordKeys.has(`/agents::${session.id}`),
          })
        }
      }
    }

    if (addTab === 'all' || addTab === 'catalog') {
      for (const offer of enrichedOffers) {
        if (!offer.path) continue
        if (q) {
          const hay = `${offer.item.label}\0${offer.path}\0${offer.group}\0${offer.description}`.toLowerCase()
          if (!hay.includes(q)) continue
        }
        push({
          key: `col:${offer.path}`,
          kind: 'collection',
          path: offer.path,
          title: offer.item.label,
          subtitle: `${offer.group} · 目录`,
          Icon: offer.item.Icon,
          added: starredViewKeys.has(`${offer.path}::${COLLECTION_STAR_VIEW_ID}`),
        })
      }
    }

    return out
  }, [
    addQuery,
    addRemoteFlat,
    addTab,
    collectionLabelByPath,
    enrichedOffers,
    pinnedAgents,
    recentPages,
    recentViews,
    sessions,
    starredRecords,
    starredViews,
  ])

  const recentVisited = useMemo<RecentVisitedCard[]>(() => {
    const cards: RecentVisitedCard[] = [
      ...recentPages.map((page) => ({
        key: `page:${page.id}`,
        kind: 'page' as const,
        id: page.id,
        title: page.title,
        emoji: page.emoji,
        banner: page.banner,
        updatedAt: page.updatedAt,
        record: page.record,
      })),
      ...recentViews.map((view) => ({
        key: `view:${view.id}`,
        kind: 'view' as const,
        id: view.id,
        title: view.title,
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
        title: session.title || session.id,
        mascot: session.mascot,
        banner: agentBanners[session.id],
        updatedAt: session.updatedAt ?? 0,
      })),
    ]
    return cards
      .sort((a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key))
      .slice(0, 10)
  }, [agentBanners, recentPages, recentViews, sessions])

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

  const handleSelectSection = useCallback(
    (next: HomeSection, event?: MouseEvent) => {
      if (next === 'catalog') {
        const newTab = Boolean(event?.metaKey || event?.ctrlKey)
        onOpenDirectory?.(newTab ? { newTab: true } : undefined, leafId)
        return
      }
      setActiveIndex(0)
      setScope('all')
      setQuery('')
      scrollRef.current?.scrollTo?.({ top: 0, behavior: 'smooth' })
    },
    [leafId, onOpenDirectory],
  )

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

  const handleSelectHit = useCallback(
    (hit: SearchHit, side: 'right' | 'left') => {
      executeSearchHitOpen(hit, side, {
        navigate: onNavigate ? (to) => onNavigate(to) : undefined,
      })
    },
    [onNavigate],
  )

  const handleCreatePage = useCallback(
    async (title?: string) => {
      if (creatingPage) return
      setCreatingPage(true)
      let result: { ok: boolean; createdId: string | null }
      try {
        result = await createHomePageRequest(title)
      } catch (err) {
        setCreatingPage(false)
        throw err
      }
      setCreatingPage(false)
      if (result.ok) {
        emitAppEvent('fsdb:change')
        if (result.createdId) {
          emitAppEvent('biu:inspector-reveal', {
            collection: '/pages',
            recordId: result.createdId,
            unique: true,
          })
          clearSearch()
          return
        }
      }
      openCollectionByPath('/pages')
    },
    [clearSearch, creatingPage, openCollectionByPath],
  )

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
        openOffer(
          current.offer.item,
          event.metaKey || event.ctrlKey ? { newTab: true } : undefined,
        )
      } else {
        handleSelectHit(current.hit, event.shiftKey ? 'left' : 'right')
      }
    }
  }

  const handleShortcutClick = (event: MouseEvent, item: WorkbenchTabMeta) => {
    openOffer(item, event.metaKey || event.ctrlKey ? { newTab: true } : undefined)
  }

  const handleShortcutAuxClick = (event: MouseEvent, item: WorkbenchTabMeta) => {
    if (event.button === 1) {
      event.preventDefault()
      openOffer(item, { newTab: true })
    }
  }

  const greetingName = (workspaceProfile.name || workspaceProfile.fallbackName || '').trim()
  const greetingText = `${greetingForHour(new Date().getHours())}${greetingName ? `，${greetingName}` : ''}`
  const unreadNoticeCount = recentNotices.filter((item) => !item.read).length
  const effectiveRightTab =
    rightCardTab === 'notices' && !recentNotices.length && recentViews.length ? 'views' : rightCardTab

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

  const renderSearchBarAndResults = () => (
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
          placeholder="搜索页面、视图、代理、标签、插件或数据目录…"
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
        {trimmedQuery || scope !== 'all' ? (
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
          <button
            type="button"
            className="workbench-home-new-btn"
            disabled={creatingPage}
            aria-label="新建页面"
            title="新建页面"
            data-testid="workbench-home-new-page"
            onClick={() => void handleCreatePage()}
          >
            <PlusIcon className="size-4 shrink-0" aria-hidden />
          </button>
        )}
      </div>

      {isSearching ? (
        <section
          ref={resultsRef}
          className="workbench-home-results"
          aria-label="全局搜索结果"
          aria-busy={busy}
          data-testid="workbench-home-results"
        >
          <div className="workbench-home-scope-bar" role="tablist" aria-label="搜索范围">
            <button
              type="button"
              role="tab"
              aria-selected={scope === 'all'}
              className={`workbench-home-scope-tab${scope === 'all' ? ' is-active' : ''}`}
              onClick={() => {
                setScope('all')
                setActiveIndex(0)
              }}
            >
              全部
            </button>
            {SEARCH_SCOPES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={scope === item.id}
                className={`workbench-home-scope-tab${scope === item.id ? ' is-active' : ''}`}
                onClick={() => {
                  setScope(item.id)
                  setActiveIndex(0)
                }}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="workbench-home-results-body">
            {matchingCatalogOffers.length ? (
              <section className="shell-search-group">
                <h3 className="shell-search-group-title">快捷入口</h3>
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
                  {trimmedQuery ? `没有匹配「${trimmedQuery}」的内容` : '输入关键词即可跨全库检索'}
                </p>
              </div>
            ) : null}

            {trimmedQuery ? (
              <button
                type="button"
                className="workbench-home-create-row"
                disabled={creatingPage}
                data-testid="workbench-home-create-from-query"
                onClick={() => void handleCreatePage(trimmedQuery)}
              >
                <PlusIcon className="size-4 shrink-0" />
                <span>新建页面「{trimmedQuery}」</span>
              </button>
            ) : null}
          </div>

          <div className="workbench-home-results-foot">
            <span>↑↓ 选择</span>
            <span>↵ 打开</span>
            <span>⇧↵ 左侧打开</span>
            <span>Esc 清空</span>
          </div>
        </section>
      ) : null}
    </div>
  )

  return (
    <div
      className="workbench-home"
      data-testid="workbench-home"
    >
      {/* Left Floating Navigation Rail (only on Home; pinned dirs sit right above + inside the same capsule) */}
      <div className="workbench-home-rail-dock" data-testid="workbench-home-rail-dock">
        <nav
          className="workbench-home-rail"
          aria-label="首页内容导航"
          data-testid="workbench-home-rail"
        >
          {HOME_RAIL_ITEMS.map((navItem) => {
            const NavIcon = navItem.Icon
            const active = navItem.id === 'home'
            return (
              <button
                key={navItem.id}
                type="button"
                className={`workbench-home-rail-btn${active ? ' is-active' : ''}`}
                aria-current={active ? 'page' : undefined}
                aria-label={navItem.label}
                title={navItem.title}
                data-testid={`workbench-home-nav-${navItem.id}`}
                onClick={(event) => handleSelectSection(navItem.id, event)}
              >
                <NavIcon className="size-4 shrink-0" aria-hidden />
              </button>
            )
          })}

          {pinnedDirectories.length ? (
            <>
              <span className="workbench-home-rail-sep" aria-hidden />
              {pinnedDirectories.map((dir) => {
                const DirIcon = dir.Icon
                return (
                  <button
                    key={dir.path}
                    type="button"
                    className="workbench-home-rail-btn"
                    aria-label={dir.title}
                    title={dir.title}
                    data-testid={`workbench-home-rail-dir-${dir.path.replace(/^\/+/, '')}`}
                    onClick={(event) => {
                      const newTab = event.metaKey || event.ctrlKey
                      if (dir.offer) {
                        openOffer(dir.offer, newTab ? { newTab: true } : undefined)
                      } else {
                        openCollectionByPath(dir.path)
                      }
                    }}
                  >
                    <DirIcon className="size-4 shrink-0" aria-hidden />
                  </button>
                )
              })}
            </>
          ) : null}

          <span className="workbench-home-rail-sep" aria-hidden />
          <button
            ref={addBtnRef}
            type="button"
            className={`workbench-home-rail-btn workbench-home-rail-add${addOpen ? ' is-active' : ''}`}
            aria-label="添加内容到首页"
            aria-haspopup="dialog"
            aria-expanded={addOpen}
            title="添加页面、视图、代理或目录到首页"
            data-testid="workbench-home-rail-add"
            onClick={() => {
              setAddOpen((prev) => {
                const next = !prev
                if (next) {
                  setAddQuery('')
                  setAddTab('all')
                }
                return next
              })
            }}
          >
            <PlusIcon className="size-4 shrink-0" aria-hidden />
          </button>
        </nav>

        {addOpen ? (
          <HeadlessPopover
            open
            anchorRef={addBtnRef}
            onOpenChange={(next) => {
              if (!next) setAddOpen(false)
            }}
            side="right"
            align="center"
            sideOffset={10}
            zIndex={220}
            inside={(node) => Boolean(node instanceof Node && addBtnRef.current?.contains(node))}
          >
            <div
              className="workbench-home-add-popover"
              role="dialog"
              aria-label="添加到首页"
              data-testid="workbench-home-add-popover"
            >
              <div className="workbench-home-add-head">
                <span className="workbench-home-add-title">添加到首页</span>
                <button
                  type="button"
                  className="workbench-home-add-close"
                  aria-label="关闭添加到首页"
                  onClick={() => setAddOpen(false)}
                >
                  <XMarkIcon className="size-3.5" aria-hidden />
                </button>
              </div>
              <div className="workbench-home-add-search">
                <MagnifyingGlassIcon className="size-3.5 shrink-0 workbench-home-add-search-ico" aria-hidden />
                <input
                  ref={addSearchInputRef}
                  type="text"
                  autoFocus
                  className="workbench-home-add-input"
                  value={addQuery}
                  onChange={(event) => setAddQuery(event.target.value)}
                  placeholder="搜索页面、视图、代理或目录..."
                  aria-label="搜索可添加到首页的内容"
                  data-testid="workbench-home-add-search"
                />
                {addQuery ? (
                  <button
                    type="button"
                    className="workbench-home-add-clear"
                    aria-label="清空搜索"
                    onClick={() => setAddQuery('')}
                  >
                    <XMarkIcon className="size-3" aria-hidden />
                  </button>
                ) : null}
              </div>
              <div className="workbench-home-add-tabs" role="tablist" aria-label="添加内容分类">
                {HOME_ADD_TABS.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={addTab === tab.id}
                    className={`workbench-home-add-tab${addTab === tab.id ? ' is-active' : ''}`}
                    data-testid={`workbench-home-add-tab-${tab.id}`}
                    onClick={() => setAddTab(tab.id)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              <div className="workbench-home-add-list">
                {addSearchBusy && !addCandidates.length ? (
                  <div className="workbench-home-add-empty">搜索中…</div>
                ) : addCandidates.length ? (
                  addCandidates.map((item) => {
                    const ColIcon = item.kind === 'collection' ? (item.Icon ?? Squares2X2Icon) : null
                    return (
                      <button
                        key={item.key}
                        type="button"
                        className={`workbench-home-add-row${item.added ? ' is-added' : ''}`}
                        data-testid={`workbench-home-add-item-${item.kind === 'record' ? item.recordId : item.kind === 'view' ? item.viewId : item.kind === 'agent' ? item.id : item.path.replace(/^\/+/, '')}`}
                        onClick={() => handleToggleAddCandidate(item)}
                      >
                        <span className="workbench-home-add-row-ico" aria-hidden>
                          {item.kind === 'record' ? (
                            item.emoji ? (
                              <RecordIconView value={item.emoji} className="size-4" />
                            ) : (
                              <DocumentTextIcon className="size-4 shrink-0" />
                            )
                          ) : item.kind === 'view' ? (
                            <TableCellsIcon className="size-4 shrink-0" />
                          ) : item.kind === 'collection' && ColIcon ? (
                            <ColIcon className="size-4 shrink-0" />
                          ) : (
                            <SidebarMascot
                              size={16}
                              sessionId={item.kind === 'agent' ? item.id : ''}
                              identity={resolveSessionMascot(
                                item.kind === 'agent' ? item.id : '',
                                item.kind === 'agent' ? item.mascot : undefined,
                              )}
                              animate={false}
                              title=""
                            />
                          )}
                        </span>
                        <span className="workbench-home-add-row-info">
                          <span className="workbench-home-add-row-title">{item.title}</span>
                          <span className="workbench-home-add-row-sub">{item.subtitle}</span>
                        </span>
                        <span className={`workbench-home-add-row-badge${item.added ? ' is-added' : ''}`}>
                          {item.added ? (
                            <>
                              <CheckIcon className="size-3 shrink-0" aria-hidden />
                              <span>已添加</span>
                            </>
                          ) : (
                            <>
                              <PlusIcon className="size-3 shrink-0" aria-hidden />
                              <span>添加</span>
                            </>
                          )}
                        </span>
                      </button>
                    )
                  })
                ) : (
                  <div className="workbench-home-add-empty">
                    {addQuery.trim() ? `未找到「${addQuery.trim()}」` : '暂无可添加内容'}
                  </div>
                )}
              </div>
              <div className="workbench-home-add-foot">
                <span>页面/视图/代理展示在「我的收藏」，目录添加到左侧导航栏</span>
              </div>
            </div>
          </HeadlessPopover>
        ) : null}
      </div>

      <div className="workbench-home-scroll" ref={scrollRef}>
          <div className="workbench-home-inner">
            {/* 1. Notion Home Hero: Greeting + Minimal Unified Search Bar */}
            <header className="workbench-home-hero">
              <h1 className="workbench-home-greeting" data-testid="workbench-home-greeting">
                {greetingText}
              </h1>
              {renderSearchBarAndResults()}
            </header>

                {/* 2. Recently Visited — Notion Home Signature Horizontal Mini Cards */}
                <section
                  className="workbench-home-section"
                  aria-label="最近访问"
                  data-testid="workbench-home-recent"
                >
                  <div className="workbench-home-section-head">
                    <span className="workbench-home-section-label">
                      <ClockIcon className="size-3.5 shrink-0" />
                      <span>最近访问</span>
                    </span>
                  </div>
                  <div className="workbench-home-recent-rail">
                    {recentVisited.map((card) => {
                      const kindLabel = card.kind === 'page' ? '页面' : card.kind === 'view' ? '视图' : '代理'
                      const timeText = card.updatedAt ? formatRelativeTime(card.updatedAt) : ''
                      return (
                        <button
                          key={card.key}
                          type="button"
                          className="workbench-home-recent-card"
                          data-testid={`workbench-home-recent-${card.kind}-${card.id}`}
                          onClick={() => handleOpenRecentCard(card)}
                        >
                          <RecentCardCover kind={card.kind} banner={card.banner} />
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
                        </button>
                      )
                    })}
                    <button
                      type="button"
                      className="workbench-home-recent-card is-new"
                      disabled={creatingPage}
                      onClick={() => void handleCreatePage()}
                    >
                      <PlusIcon className="size-5 shrink-0" />
                      <span>新建页面</span>
                    </button>
                  </div>
                </section>

                {/* 2.5. My Favorites — Account & Workspace Bound Starred Records / Views / Agents */}
                <section
                  className="workbench-home-section"
                  aria-label="我的收藏"
                  data-testid="workbench-home-favorites"
                >
                  <div className="workbench-home-section-head">
                    <span className="workbench-home-section-label">
                      <StarIcon className="size-3.5 shrink-0 workbench-home-fav-head-star" />
                      <span>我的收藏</span>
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
                                ? '目录'
                                : `${card.collectionLabel} · 视图`
                              : '代理'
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
                            onClick={() => handleOpenFavoriteCard(card)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault()
                                handleOpenFavoriteCard(card)
                              }
                            }}
                          >
                            <RecentCardCover kind={coverKind} banner={card.banner} />
                            <button
                              type="button"
                              className="workbench-home-fav-unstar"
                              title="取消收藏"
                              aria-label={`取消收藏 ${card.title}`}
                              onClick={(event) => {
                                event.stopPropagation()
                                handleUnstarFavoriteCard(card)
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
                      <span>点击页面或视图操作栏的星标，即可收藏到这里</span>
                    </div>
                  )}
                </section>

                {/* 3. Compact Shortcuts — Clean 2-Row Data Directory Launcher */}
                <section className="workbench-home-section" aria-label="快捷入口">
                  <div className="workbench-home-section-head">
                    <span className="workbench-home-section-label">
                      <Squares2X2Icon className="size-3.5 shrink-0" />
                      <span>快捷入口</span>
                    </span>
                    <button
                      type="button"
                      className="workbench-home-subtle-btn"
                      title="打开完整数据目录表格"
                      data-testid="workbench-home-view-table"
                      onClick={(event) => handleSelectSection('catalog', event)}
                    >
                      <TableCellsIcon className="size-3.5 shrink-0" />
                      <span>表格目录</span>
                    </button>
                  </div>
                  <div className="workbench-home-shortcuts" data-testid="workbench-home-grid">
                    {enrichedOffers.map((offer) => {
                      const Icon = offer.item.Icon ?? Squares2X2Icon
                      return (
                        <div
                          key={offer.item.id}
                          className="workbench-home-shortcut"
                          role="button"
                          tabIndex={0}
                          title={offer.description}
                          data-testid={`inspector-empty-${offer.item.id}`}
                          data-collection-path={offer.path}
                          onClick={(event) => handleShortcutClick(event, offer.item)}
                          onAuxClick={(event) => handleShortcutAuxClick(event, offer.item)}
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
                          <span className="workbench-home-shortcut-icon" aria-hidden>
                            <Icon className="size-4 shrink-0" />
                          </span>
                          <span className="workbench-home-shortcut-label">{offer.item.label}</span>
                          <button
                            type="button"
                            className="workbench-home-shortcut-split"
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
                      )
                    })}
                  </div>
                </section>

                {/* 4. Notion Home Bottom 2-Column Live Workspace Panels */}
                <section className="workbench-home-widgets" aria-label="工作台动态">
                  <div className="workbench-home-widget" data-testid="workbench-home-pages-widget">
                    <div className="workbench-home-widget-head">
                      <span className="workbench-home-section-label">
                        <DocumentTextIcon className="size-3.5 shrink-0" />
                        <span>最近页面</span>
                      </span>
                      <div className="workbench-home-widget-actions">
                        <button
                          type="button"
                          className="workbench-home-subtle-btn"
                          disabled={creatingPage}
                          onClick={() => void handleCreatePage()}
                        >
                          <PlusIcon className="size-3.5 shrink-0" />
                          <span>新建</span>
                        </button>
                        <button
                          type="button"
                          className="workbench-home-subtle-btn"
                          onClick={() => openCollectionByPath('/pages')}
                        >
                          全部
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
                            <span className="workbench-home-widget-row-title">{page.title}</span>
                            {page.updatedAt ? (
                              <span className="workbench-home-widget-row-time">
                                {formatRelativeTime(page.updatedAt)}
                              </span>
                            ) : null}
                          </button>
                        ))
                      ) : (
                        <div className="workbench-home-widget-empty">
                          <span>还没有最近编辑的页面</span>
                          <button
                            type="button"
                            className="workbench-home-subtle-btn"
                            disabled={creatingPage}
                            onClick={() => void handleCreatePage()}
                          >
                            新建第一篇页面
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="workbench-home-widget" data-testid="workbench-home-activity-widget">
                    <div className="workbench-home-widget-head">
                      <div className="workbench-home-widget-tabs" role="tablist" aria-label="动态切换">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={effectiveRightTab === 'notices'}
                          className={`workbench-home-widget-tab${effectiveRightTab === 'notices' ? ' is-active' : ''}`}
                          onClick={() => setRightCardTab('notices')}
                        >
                          <BellIcon className="size-3.5 shrink-0" />
                          <span>通知</span>
                          {unreadNoticeCount > 0 ? (
                            <span
                              className="workbench-home-unread-dot"
                              aria-label={`${unreadNoticeCount} 条未读`}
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
                          onClick={() => setRightCardTab('views')}
                        >
                          <TableCellsIcon className="size-3.5 shrink-0" />
                          <span>视图</span>
                        </button>
                      </div>
                      <button
                        type="button"
                        className="workbench-home-subtle-btn"
                        onClick={() => openCollectionByPath(effectiveRightTab === 'notices' ? '/notices' : '/views')}
                      >
                        全部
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
                              onClick={() => handleOpenNotice(notice)}
                            >
                              <span
                                className={`workbench-home-notice-dot${notice.read ? '' : ' is-unread'}`}
                                aria-hidden
                              />
                              <span className="workbench-home-widget-row-title">{notice.title}</span>
                              {notice.updatedAt ? (
                                <span className="workbench-home-widget-row-time">
                                  {formatRelativeTime(notice.updatedAt)}
                                </span>
                              ) : null}
                            </button>
                          ))
                        ) : (
                          <div className="workbench-home-widget-empty">
                            <span>暂无新通知</span>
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
                            <span className="workbench-home-widget-row-title">{view.title}</span>
                            {view.updatedAt ? (
                              <span className="workbench-home-widget-row-time">
                                {formatRelativeTime(view.updatedAt)}
                              </span>
                            ) : null}
                          </button>
                        ))
                      ) : (
                        <div className="workbench-home-widget-empty">
                          <span>还没有保存的视图</span>
                        </div>
                      )}
                    </div>
                  </div>
                </section>
          </div>
        </div>
    </div>
  )
})
