import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from 'react'
import {
  CheckIcon,
  DocumentTextIcon,
  HomeIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  Squares2X2Icon,
  TableCellsIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import { RecordIconView, normalizeRecordIconValue } from '@biu/biu-ui'
import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { HeadlessPopover } from '@biu/biu-ui/headless-popover'
import { callApiResult } from '@biu/web-client/typed-api'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { FSDB_CONTRACTS } from '@biu/types/api-contracts'
import { inspectorCollectionMeta } from './inspector-panels.ts'
import {
  recordUpdatedAt,
  useGlobalSearch,
  type SearchKind,
  type SessionHint,
} from './shell-search.tsx'
import type { WorkbenchTabMeta } from './workbench-stage-pane.tsx'
import './workbench-home.css'

export const COLLECTION_STAR_VIEW_ID = '__collection__'

type HomeAddTab = 'all' | 'pages' | 'views' | 'agents' | 'catalog'

const HOME_ADD_TABS: Array<{ id: HomeAddTab; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'pages', label: '页面' },
  { id: 'views', label: '视图' },
  { id: 'agents', label: '代理' },
  { id: 'catalog', label: '目录' },
]

export type HomeSection = 'home' | 'catalog'

const HOME_RAIL_ITEMS: Array<{
  id: HomeSection
  label: string
  title: string
  Icon: typeof HomeIcon
}> = [
  { id: 'home', label: '主页', title: 'Notion 风格工作台主页', Icon: HomeIcon },
  { id: 'catalog', label: '目录', title: '完整数据目录表格', Icon: TableCellsIcon },
]

export type StarredViewItem = { path: string; viewId: string; name?: string }
export type StarredRecordItem = { path: string; recordId: string; label?: string; emoji?: string }

export type NavRailRecentPage = {
  id: string
  title: string
  emoji?: string
  updatedAt: number
}

export type NavRailRecentView = {
  id: string
  title: string
  tablePath: string
  viewId: string
  updatedAt: number
}

type HomeAddCandidate =
  | {
      key: string
      kind: 'record'
      path: string
      recordId: string
      title: string
      subtitle: string
      emoji?: string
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

export function normalizeHomeStarredViews(raw: unknown): StarredViewItem[] {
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

export function normalizeHomeStarredRecords(raw: unknown): StarredRecordItem[] {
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

export function normalizePinnedAgents(raw: unknown): string[] {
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

function rowTitle(row: Record<string, unknown>, fallback = '未命名') {
  const raw = String(row.title ?? row.name ?? row.label ?? '').trim()
  return raw || fallback
}

async function fetchNavRailStarred(signal: AbortSignal): Promise<{
  starredViews?: StarredViewItem[]
  starredRecords?: StarredRecordItem[]
  pinnedAgents?: string[]
} | null> {
  try {
    const res = await apiFetch('/api/account/starred', { signal })
    if (!res.ok || signal.aborted) return null
    const body = (await res.json()) as Record<string, unknown>
    if (!body || typeof body !== 'object') return null
    return {
      ...(Array.isArray(body.starredViews) ? { starredViews: normalizeHomeStarredViews(body.starredViews) } : {}),
      ...(Array.isArray(body.starredRecords) ? { starredRecords: normalizeHomeStarredRecords(body.starredRecords) } : {}),
      ...(Array.isArray(body.pinnedAgents) ? { pinnedAgents: normalizePinnedAgents(body.pinnedAgents) } : {}),
    }
  } catch {
    return null
  }
}

async function fetchNavRailRecentCandidates(signal: AbortSignal): Promise<{
  recentPages?: NavRailRecentPage[]
  recentViews?: NavRailRecentView[]
} | null> {
  try {
    const [pagesRes, viewsRes] = await Promise.all([
      callApiResult(FSDB_CONTRACTS.list, {
        query: {
          path: '/pages',
          limit: 8,
          offset: 0,
          q: '',
          sort: 'updatedAt',
          dir: 'desc',
          filter: '{}',
          columns: 'id,title,emoji,updatedAt,createdAt',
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
          columns: 'id,title,tablePath,viewId,updatedAt,createdAt',
        },
        signal,
      }),
    ])
    if (signal.aborted) return null
    const out: { recentPages?: NavRailRecentPage[]; recentViews?: NavRailRecentView[] } = {}
    if (pagesRes.ok) {
      const rows = Array.isArray((pagesRes.data as { items?: unknown }).items)
        ? (pagesRes.data as { items: Array<Record<string, unknown>> }).items
        : []
      out.recentPages = rows.flatMap((row) => {
        const id = String(row.id ?? '').trim()
        if (!id) return []
        return [
          {
            id,
            title: rowTitle(row, '未命名页面'),
            emoji: normalizeRecordIconValue(row.emoji) || undefined,
            updatedAt: recordUpdatedAt(row),
          },
        ]
      })
    }
    if (viewsRes.ok) {
      const rows = Array.isArray((viewsRes.data as { items?: unknown }).items)
        ? (viewsRes.data as { items: Array<Record<string, unknown>> }).items
        : []
      out.recentViews = rows.flatMap((row) => {
        const id = String(row.id ?? '').trim()
        const tablePath = String(row.tablePath ?? '').trim()
        const viewId = String(row.viewId ?? '').trim()
        if (!id || !tablePath || !viewId || tablePath === '/_inspector-catalog') return []
        return [
          {
            id,
            title: rowTitle(row, '未命名视图'),
            tablePath,
            viewId,
            updatedAt: recordUpdatedAt(row),
          },
        ]
      })
    }
    return out
  } catch {
    return null
  }
}

export interface WorkbenchNavRailProps {
  leafId: string
  activeSection: 'home' | 'catalog' | 'other'
  activeCollectionPath?: string | null
  homeOffers: WorkbenchTabMeta[]
  sessions: SessionHint[]
  onOpenHome?: (opts: { newTab?: boolean } | undefined, leafId: string) => void
  onOpenDirectory?: (opts: { newTab?: boolean; split?: 'right' } | undefined, leafId: string) => void
  onPickOffer: (
    item: WorkbenchTabMeta,
    opts: { newTab?: boolean; split?: 'right' } | undefined,
    leafId: string,
  ) => void
  onResetHome?: () => void
  recentPages?: NavRailRecentPage[]
  recentViews?: NavRailRecentView[]
}

export const WorkbenchNavRail = memo(function WorkbenchNavRail({
  leafId,
  activeSection,
  activeCollectionPath,
  homeOffers,
  sessions,
  onOpenHome,
  onOpenDirectory,
  onPickOffer,
  onResetHome,
  recentPages: externalRecentPages,
  recentViews: externalRecentViews,
}: WorkbenchNavRailProps) {
  const [starredViews, setStarredViews] = useState<StarredViewItem[]>([])
  const [starredRecords, setStarredRecords] = useState<StarredRecordItem[]>([])
  const [pinnedAgents, setPinnedAgents] = useState<string[]>([])
  const [loadedRecentPages, setLoadedRecentPages] = useState<NavRailRecentPage[]>([])
  const [loadedRecentViews, setLoadedRecentViews] = useState<NavRailRecentView[]>([])
  const [reloadTick, setReloadTick] = useState(0)

  const [addOpen, setAddOpen] = useState(false)
  const [addQuery, setAddQuery] = useState('')
  const [addTab, setAddTab] = useState<HomeAddTab>('all')
  const addBtnRef = useRef<HTMLButtonElement>(null)
  const addSearchInputRef = useRef<HTMLInputElement>(null)

  const recentPages = externalRecentPages ?? loadedRecentPages
  const recentViews = externalRecentViews ?? loadedRecentViews

  useEffect(() => {
    const offWorkspace = onAppEvent('biu:workspace-switch', () => setReloadTick((tick) => tick + 1))
    const offStarred = onAppEvent('biu:starred-change', (detail) => {
      if (!detail || detail.source === 'workbench-nav-rail') return
      if (Array.isArray(detail.starredViews)) setStarredViews(normalizeHomeStarredViews(detail.starredViews))
      if (Array.isArray(detail.starredRecords)) setStarredRecords(normalizeHomeStarredRecords(detail.starredRecords))
      if (Array.isArray(detail.pinnedAgents)) setPinnedAgents(normalizePinnedAgents(detail.pinnedAgents))
    })
    return () => {
      offWorkspace()
      offStarred()
    }
  }, [])

  useEffect(() => {
    const ac = new AbortController()
    void fetchNavRailStarred(ac.signal).then((snap) => {
      if (!snap || ac.signal.aborted) return
      if (snap.starredViews) setStarredViews(snap.starredViews)
      if (snap.starredRecords) setStarredRecords(snap.starredRecords)
      if (snap.pinnedAgents) setPinnedAgents(snap.pinnedAgents)
    })
    return () => ac.abort()
  }, [reloadTick])

  useEffect(() => {
    if (!addOpen || (externalRecentPages !== undefined && externalRecentViews !== undefined)) return
    const ac = new AbortController()
    void fetchNavRailRecentCandidates(ac.signal).then((snap) => {
      if (!snap || ac.signal.aborted) return
      if (snap.recentPages) setLoadedRecentPages(snap.recentPages)
      if (snap.recentViews) setLoadedRecentViews(snap.recentViews)
    })
    return () => ac.abort()
  }, [addOpen, externalRecentPages, externalRecentViews, reloadTick])

  const enrichedOffers = useMemo(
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
        emitAppEvent('biu:starred-change', { starredRecords: next, source: 'workbench-nav-rail' })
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
        emitAppEvent('biu:starred-change', { starredViews: next, source: 'workbench-nav-rail' })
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
      emitAppEvent('biu:starred-change', { pinnedAgents: next, source: 'workbench-nav-rail' })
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
            subtitle:
              collectionLabelByPath.get(path) ||
              (hit.kind === 'plugin' ? '插件' : hit.kind === 'tag' ? '标签' : '页面'),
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

  const handleSelectSection = useCallback(
    (next: HomeSection, event?: MouseEvent) => {
      const newTab = Boolean(event?.metaKey || event?.ctrlKey)
      if (next === 'catalog') {
        onOpenDirectory?.(newTab ? { newTab: true } : undefined, leafId)
        return
      }
      if (activeSection === 'home' && !newTab) {
        onResetHome?.()
        return
      }
      onOpenHome?.(newTab ? { newTab: true } : undefined, leafId)
    },
    [activeSection, leafId, onOpenDirectory, onOpenHome, onResetHome],
  )

  return (
    <div className="workbench-home-rail-dock" data-testid="workbench-home-rail-dock">
      <nav
        className="workbench-home-rail"
        aria-label="主页内容导航"
        data-testid="workbench-home-rail"
      >
        {HOME_RAIL_ITEMS.map((navItem) => {
          const NavIcon = navItem.Icon
          const active = activeSection === navItem.id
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
              const isDirActive = activeSection === 'other' && activeCollectionPath === dir.path
              return (
                <button
                  key={dir.path}
                  type="button"
                  className={`workbench-home-rail-btn${isDirActive ? ' is-active' : ''}`}
                  aria-current={isDirActive ? 'page' : undefined}
                  aria-label={dir.title}
                  title={dir.title}
                  data-testid={`workbench-home-rail-dir-${dir.path.replace(/^\/+/, '')}`}
                  onClick={(event) => {
                    const newTab = event.metaKey || event.ctrlKey
                    if (dir.offer) {
                      onPickOffer(dir.offer, newTab ? { newTab: true } : undefined, leafId)
                    } else {
                      emitAppEvent('biu:inspector-reveal', { collection: dir.path, unique: true })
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
          aria-label="添加内容到主页"
          aria-haspopup="dialog"
          aria-expanded={addOpen}
          title="添加页面、视图、代理或目录到主页"
          data-testid="workbench-home-rail-add"
          onClick={() => {
            const next = !addOpen
            setAddOpen(next)
            if (next) {
              setAddQuery('')
              setAddTab('all')
            }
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
            aria-label="添加到主页"
            data-testid="workbench-home-add-popover"
          >
            <div className="workbench-home-add-head">
              <span className="workbench-home-add-title">添加到主页</span>
              <button
                type="button"
                className="workbench-home-add-close"
                aria-label="关闭添加到主页"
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
                aria-label="搜索可添加到主页的内容"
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
  )
})
