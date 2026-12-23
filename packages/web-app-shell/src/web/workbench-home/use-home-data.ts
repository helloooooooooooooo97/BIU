import { startTransition, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent } from 'react'
import { useI18n } from '@biu/public-i18n/react'
import { normalizeRecordIconValue } from '@biu/biu-ui'
import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent, onAppEvent, type FsdbChangeEventDetail } from '@biu/web-client/app-events'
import { localizeSessionMascotTitle } from '@biu/types/session'
import { inspectorCollectionMeta, localizeBuiltinViewTitle } from '../inspector-panels.ts'
import type { SessionHint } from '../shell-search.tsx'
import {
  COLLECTION_STAR_VIEW_ID,
  normalizeHomeStarredRecords,
  normalizeHomeStarredViews,
  normalizePinnedAgents,
  type StarredRecordItem,
  type StarredViewItem,
} from '../workbench-nav-rail.tsx'
import type { WorkbenchTabMeta } from '../workbench-stage-pane.tsx'
import { getNoticesUnreadCount, subscribeNoticesUnreadCount } from '../notice-open.ts'
import {
  clearRecentVisits,
  getRecentVisitsSnapshot,
  recordRecentVisit,
  subscribeRecentVisits,
  type RecentVisitedEntry,
} from '../recent-visits.ts'
import {
  createHomePageRequest,
  fetchHomeFeedSnapshot,
  fetchHomeNoticesSummary,
  fetchStarredRecordMeta,
  normalizeRecentCollectionPath,
} from './helpers.ts'
import type {
  EnrichedOffer,
  FavoriteCard,
  OfferGroup,
  RecentCardBanner,
  RecentDataRow,
  RecentNoticeRow,
  RecentPageRow,
  RecentViewRow,
  RecentVisitCard,
  RecentVisitedCard,
  StarredRecordMeta,
} from './types.ts'

const EMPTY_RECENT_VISITS: readonly RecentVisitedEntry[] = []
export const HOME_FSDB_DEBOUNCE_MS = 1000

/**
 * Ignore high-frequency `/agents` record/status churn so active agent turns never
 * trigger full `/api/home-feed` reloads on WorkbenchHome.
 */
export function shouldIgnoreHomeFsdbChange(detail?: FsdbChangeEventDetail): boolean {
  if (!detail || typeof detail !== 'object') return false
  if (detail.source === 'session-realtime') return true
  const path = typeof detail.path === 'string' ? detail.path.trim() : ''
  const scope = typeof detail.scope === 'string' ? detail.scope.trim() : ''
  if (path === '/agents' || path.startsWith('/agents/')) {
    return scope !== 'views' && scope !== 'schema'
  }
  return false
}

function isHomeDocumentVisible(): boolean {
  return typeof document === 'undefined' || !document.hidden
}

export interface UseHomeDataOptions {
  leafId: string
  active?: boolean
  homeOffers: WorkbenchTabMeta[]
  sessions: SessionHint[]
  onNavigate?: (to: string, opts?: { replace?: boolean }) => void
  onPickOffer: (
    item: WorkbenchTabMeta,
    opts: { newTab?: boolean; split?: 'right' } | undefined,
    leafId: string,
  ) => void
  onOpenDirectory?: (opts: { newTab?: boolean; split?: 'right' } | undefined, leafId: string) => void
}

export function useHomeData({
  leafId,
  active = true,
  homeOffers,
  sessions,
  onNavigate,
  onPickOffer,
  onOpenDirectory,
}: UseHomeDataOptions) {
  const { t, locale } = useI18n('shell')
  const creatingPageRef = useRef(false)
  const activeRef = useRef(active)
  activeRef.current = active
  const pendingRefreshRef = useRef(false)
  const [creatingPage, setCreatingPage] = useState(false)
  const [recentData, setRecentData] = useState<RecentDataRow[]>([])
  const [recentPages, setRecentPages] = useState<RecentPageRow[]>([])
  const [recentViews, setRecentViews] = useState<RecentViewRow[]>([])
  const [recentNotices, setRecentNotices] = useState<RecentNoticeRow[]>([])
  const [fetchedUnreadNoticeCount, setFetchedUnreadNoticeCount] = useState<number | null>(null)
  const [sharedUnreadNoticeCount, setSharedUnreadNoticeCount] = useState<number | null>(() => getNoticesUnreadCount())
  const [agentBanners, setAgentBanners] = useState<Record<string, RecentCardBanner>>({})
  const [starredViews, setStarredViews] = useState<StarredViewItem[]>([])
  const [starredRecords, setStarredRecords] = useState<StarredRecordItem[]>([])
  const [pinnedAgents, setPinnedAgents] = useState<string[]>([])
  const [starredMeta, setStarredMeta] = useState<Record<string, StarredRecordMeta>>({})
  const [recentVisitMeta, setRecentVisitMeta] = useState<Record<string, StarredRecordMeta>>({})
  const [reloadTick, setReloadTick] = useState(0)

  const recentVisitEntries = useSyncExternalStore(
    subscribeRecentVisits,
    getRecentVisitsSnapshot,
    () => EMPTY_RECENT_VISITS,
  )

  useEffect(() => subscribeNoticesUnreadCount(setSharedUnreadNoticeCount), [])

  useEffect(() => {
    let fsdbTimer: ReturnType<typeof setTimeout> | null = null
    let noticeTimer = 0
    let noticeAc: AbortController | null = null

    const clearFsdbTimer = () => {
      if (fsdbTimer !== null) {
        clearTimeout(fsdbTimer)
        fsdbTimer = null
      }
    }

    const flushPendingIfVisible = () => {
      if (!pendingRefreshRef.current) return
      if (!activeRef.current || !isHomeDocumentVisible()) return
      pendingRefreshRef.current = false
      clearFsdbTimer()
      startTransition(() => setReloadTick((tick) => tick + 1))
    }

    const offFsdb = onAppEvent('fsdb:change', (detail) => {
      if (shouldIgnoreHomeFsdbChange(detail)) return
      if (!activeRef.current || !isHomeDocumentVisible()) {
        pendingRefreshRef.current = true
        clearFsdbTimer()
        return
      }
      clearFsdbTimer()
      fsdbTimer = setTimeout(() => {
        fsdbTimer = null
        if (!activeRef.current || !isHomeDocumentVisible()) {
          pendingRefreshRef.current = true
          return
        }
        startTransition(() => setReloadTick((tick) => tick + 1))
      }, HOME_FSDB_DEBOUNCE_MS)
    })

    const onVisibilityChange = () => {
      if (isHomeDocumentVisible()) {
        flushPendingIfVisible()
      }
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    const offWorkspace = onAppEvent('biu:workspace-switch', () =>
      startTransition(() => {
        clearFsdbTimer()
        pendingRefreshRef.current = false
        setFetchedUnreadNoticeCount(null)
        setSharedUnreadNoticeCount(getNoticesUnreadCount())
        setReloadTick((tick) => tick + 1)
      }),
    )
    const offNotices = onAppEvent('biu:notices-change', () => {
      if (!activeRef.current || !isHomeDocumentVisible()) {
        pendingRefreshRef.current = true
        return
      }
      window.clearTimeout(noticeTimer)
      noticeTimer = window.setTimeout(() => {
        if (!activeRef.current || !isHomeDocumentVisible()) {
          pendingRefreshRef.current = true
          return
        }
        noticeAc?.abort()
        const ac = new AbortController()
        noticeAc = ac
        void fetchHomeNoticesSummary(ac.signal).then((summary) => {
          if (!summary || ac.signal.aborted) return
          startTransition(() => {
            if (summary.recentNotices) setRecentNotices(summary.recentNotices)
            if (summary.unreadNoticeCount !== undefined) setFetchedUnreadNoticeCount(summary.unreadNoticeCount)
          })
        })
      }, 200)
    })
    const offStarred = onAppEvent('biu:starred-change', (detail) => {
      if (!detail || detail.source === 'workbench-home') return
      startTransition(() => {
        if (Array.isArray(detail.starredViews)) setStarredViews(normalizeHomeStarredViews(detail.starredViews))
        if (Array.isArray(detail.starredRecords)) setStarredRecords(normalizeHomeStarredRecords(detail.starredRecords))
        if (Array.isArray(detail.pinnedAgents)) setPinnedAgents(normalizePinnedAgents(detail.pinnedAgents))
      })
    })
    return () => {
      clearFsdbTimer()
      window.clearTimeout(noticeTimer)
      noticeAc?.abort()
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      offFsdb()
      offWorkspace()
      offNotices()
      offStarred()
    }
  }, [])

  useEffect(() => {
    if (active && pendingRefreshRef.current && isHomeDocumentVisible()) {
      pendingRefreshRef.current = false
      startTransition(() => setReloadTick((tick) => tick + 1))
    }
  }, [active])

  useEffect(() => {
    if (!activeRef.current || !isHomeDocumentVisible()) {
      pendingRefreshRef.current = true
      return
    }
    const ac = new AbortController()
    void fetchHomeFeedSnapshot(ac.signal).then((snap) => {
      if (!snap || ac.signal.aborted) return
      startTransition(() => {
        if (snap.recentData) setRecentData(snap.recentData)
        if (snap.recentPages) setRecentPages(snap.recentPages)
        if (snap.recentViews) setRecentViews(snap.recentViews)
        if (snap.recentNotices) setRecentNotices(snap.recentNotices)
        if (snap.unreadNoticeCount !== undefined) setFetchedUnreadNoticeCount(snap.unreadNoticeCount)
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

  const unreadNoticeCount =
    sharedUnreadNoticeCount ??
    fetchedUnreadNoticeCount ??
    recentNotices.filter((item) => !item.read).length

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

  // Hydrate title, emoji, and banner for recently visited records not already in feed/starred cache
  const missingVisitEntries = useMemo(() => {
    if (!recentVisitEntries.length) return []
    const pageIds = new Set(recentPages.map((page) => page.id))
    const dataKeys = new Set(recentData.map((row) => `${row.collection}::${row.id}`))
    const out: Array<{ collection: string; recordId: string }> = []
    const seen = new Set<string>()
    for (const entry of recentVisitEntries) {
      const col = normalizeRecentCollectionPath(entry.collection) || entry.collection.trim()
      if (!col || !entry.recordId) continue
      const metaKey = `${col}::${entry.recordId}`
      if (seen.has(metaKey)) continue
      if (dataKeys.has(metaKey)) continue
      if (col === '/pages' && pageIds.has(entry.recordId)) continue
      if (col === '/agents' && agentBanners[entry.recordId]) continue
      if (starredMeta[metaKey]) continue
      seen.add(metaKey)
      out.push({ collection: col, recordId: entry.recordId })
    }
    return out
  }, [agentBanners, recentData, recentPages, recentVisitEntries, starredMeta])

  const missingVisitSig = useMemo(
    () => missingVisitEntries.map((item) => `${item.collection}\0${item.recordId}`).join('\n'),
    [missingVisitEntries],
  )
  useEffect(() => {
    if (!missingVisitEntries.length) return
    const byPath = new Map<string, string[]>()
    for (const item of missingVisitEntries) {
      const ids = byPath.get(item.collection) ?? []
      ids.push(item.recordId)
      byPath.set(item.collection, ids)
    }
    const ac = new AbortController()
    void fetchStarredRecordMeta(byPath, ac.signal).then((nextMeta) => {
      if (!ac.signal.aborted && Object.keys(nextMeta).length) {
        startTransition(() => {
          setRecentVisitMeta((prev) => ({ ...prev, ...nextMeta }))
        })
      }
    })
    return () => ac.abort()
  }, [missingVisitEntries, missingVisitSig, reloadTick])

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

  const groupedOffers = useMemo<OfferGroup[]>(() => {
    const core = enrichedOffers.filter(
      (offer) => offer.groupTone === 'overview' || offer.groupTone === 'core',
    )
    const shared = enrichedOffers.filter(
      (offer) => offer.groupTone === 'public' || offer.groupTone === 'custom',
    )
    const system = enrichedOffers.filter((offer) => offer.groupTone === 'system')
    const groups: OfferGroup[] = []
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
        collectionLabel:
          collectionLabelByPath.get(item.path) ||
          item.path.replace(/^\/+/, '') ||
          t('workbench.home.recordFallback'),
      })
    }

    for (const item of starredViews) {
      if (item.path === '/_inspector-catalog' || item.viewId === COLLECTION_STAR_VIEW_ID) continue
      const viewHit = viewByKey.get(`${item.path}::${item.viewId}`)
      const colLabel =
        collectionLabelByPath.get(item.path) ||
        item.path.replace(/^\/+/, '') ||
        t('workbench.home.viewFallback')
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
        title:
          (sessionHit ? localizeSessionMascotTitle(sessionHit.title, sessionHit.mascot, locale) : '') ||
          sessionHit?.title ||
          agentId,
        mascot: sessionHit?.mascot,
        ...(agentBanners[agentId] ? { banner: agentBanners[agentId] } : {}),
      })
    }

    return cards
  }, [
    agentBanners,
    collectionLabelByPath,
    locale,
    pinnedAgents,
    recentPages,
    recentViews,
    sessions,
    starredMeta,
    starredRecords,
    starredViews,
    t,
  ])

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

  const toggleRecordOrAgentStar = useCallback(
    (input: { collection: string; recordId: string; title: string; emoji?: string }) => {
      const col = normalizeRecentCollectionPath(input.collection) || input.collection.trim()
      if (col === '/agents') {
        const isPinned = pinnedAgents.includes(input.recordId)
        const isStarredAgentRecord = starredRecords.some(
          (item) => item.path === '/agents' && item.recordId === input.recordId,
        )
        if (!isPinned && isStarredAgentRecord) {
          const nextRecords = starredRecords.filter(
            (item) => item.path !== '/agents' || item.recordId !== input.recordId,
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
        const next = isPinned
          ? pinnedAgents.filter((id) => id !== input.recordId)
          : [input.recordId, ...pinnedAgents]
        setPinnedAgents(next)
        emitAppEvent('biu:starred-change', { pinnedAgents: next, source: 'workbench-home' })
        void apiFetch(`/api/agents/${encodeURIComponent(input.recordId)}/pin`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pinned: !isPinned }),
        }).catch(() => undefined)
        return
      }
      const exists = starredRecords.some(
        (item) => item.path === col && item.recordId === input.recordId,
      )
      const next = exists
        ? starredRecords.filter((item) => item.path !== col || item.recordId !== input.recordId)
        : [
            {
              path: col,
              recordId: input.recordId,
              label: input.title,
              ...(input.emoji ? { emoji: input.emoji } : {}),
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
    },
    [pinnedAgents, starredRecords],
  )

  const handleToggleRecentCardStar = useCallback(
    (card: RecentVisitedCard) => {
      if (card.kind === 'page' || card.kind === 'record') {
        toggleRecordOrAgentStar({
          collection: card.kind === 'page' ? '/pages' : card.collection,
          recordId: card.id,
          title: card.title,
          emoji: card.emoji,
        })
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
      toggleRecordOrAgentStar({
        collection: '/agents',
        recordId: card.id,
        title: card.title,
      })
    },
    [starredViews, toggleRecordOrAgentStar],
  )

  const handleToggleRecentVisitStar = useCallback(
    (card: RecentVisitCard) => {
      toggleRecordOrAgentStar({
        collection: card.collection,
        recordId: card.recordId,
        title: card.title,
        emoji: card.emoji,
      })
    },
    [toggleRecordOrAgentStar],
  )

  const recentVisitCards = useMemo<RecentVisitCard[]>(() => {
    if (!recentVisitEntries.length) return []
    const pageById = new Map(recentPages.map((page) => [page.id, page]))
    const dataByKey = new Map(recentData.map((row) => [`${row.collection}::${row.id}`, row]))
    const sessionById = new Map(sessions.map((session) => [session.id, session]))
    const out: RecentVisitCard[] = []
    for (const entry of recentVisitEntries) {
      const col = normalizeRecentCollectionPath(entry.collection) || entry.collection.trim()
      if (!col || !entry.recordId) continue
      const metaKey = `${col}::${entry.recordId}`
      const meta = recentVisitMeta[metaKey] ?? starredMeta[metaKey]
      const dataHit = dataByKey.get(metaKey)
      const pageHit = col === '/pages' ? pageById.get(entry.recordId) : undefined
      const sessionHit = col === '/agents' ? sessionById.get(entry.recordId) : undefined
      const rawTitle =
        meta?.title ||
        pageHit?.title ||
        dataHit?.title ||
        sessionHit?.title ||
        entry.title
      const title =
        col === '/agents' && sessionHit
          ? localizeSessionMascotTitle(rawTitle, sessionHit.mascot, locale) || rawTitle
          : rawTitle === '未命名页面'
            ? t('workbench.home.unnamedPage')
            : rawTitle === '未命名'
              ? t('workbench.home.unnamed')
              : rawTitle
      const emoji =
        meta?.emoji ||
        pageHit?.emoji ||
        dataHit?.emoji ||
        normalizeRecordIconValue(entry.emoji) ||
        undefined
      const banner =
        meta?.banner ||
        pageHit?.banner ||
        dataHit?.banner ||
        (col === '/agents' ? agentBanners[entry.recordId] : undefined)
      out.push({
        key: `${col}/${entry.recordId}`,
        kind: col === '/pages' ? 'page' : 'record',
        collection: col,
        collectionLabel:
          collectionLabelByPath.get(col) ||
          entry.collectionLabel ||
          dataHit?.collectionLabel ||
          col.replace(/^\/+/, '') ||
          t('workbench.home.recordFallback'),
        recordId: entry.recordId,
        title,
        ...(emoji ? { emoji } : {}),
        ...(banner ? { banner } : {}),
        ...(sessionHit?.mascot ? { mascot: sessionHit.mascot } : {}),
        visitedAt: entry.visitedAt,
      })
    }
    return out
      .sort((a, b) => b.visitedAt - a.visitedAt || a.key.localeCompare(b.key))
      .slice(0, 12)
  }, [
    agentBanners,
    collectionLabelByPath,
    locale,
    recentData,
    recentPages,
    recentVisitEntries,
    recentVisitMeta,
    sessions,
    starredMeta,
    t,
  ])

  // 最近更新收录全空间记录（排除 agent / member / channel 等集合）；当 /data 不可用时回退到页面列表。
  const recentVisited = useMemo<RecentVisitedCard[]>(() => {
    const cards: RecentVisitedCard[] = []
    const seen = new Set<string>()
    if (recentData.length > 0) {
      for (const row of recentData) {
        const dedupeKey = `${row.collection}\0${row.id}`
        if (seen.has(dedupeKey)) continue
        seen.add(dedupeKey)
        if (row.collection === '/pages') {
          cards.push({
            key: `page:${row.id}`,
            kind: 'page',
            id: row.id,
            title: row.title === '未命名页面' ? t('workbench.home.unnamedPage') : row.title,
            emoji: row.emoji,
            banner: row.banner,
            updatedAt: row.updatedAt,
            record: row.record,
          })
          continue
        }
        cards.push({
          key: `record:${row.collection}:${row.id}`,
          kind: 'record',
          collection: row.collection,
          collectionLabel:
            collectionLabelByPath.get(row.collection) ||
            row.collectionLabel ||
            row.collection.replace(/^\/+/, '') ||
            t('workbench.home.recordFallback'),
          id: row.id,
          title: row.title === '未命名' ? t('workbench.home.unnamed') : row.title,
          emoji: row.emoji,
          banner: row.banner,
          updatedAt: row.updatedAt,
          record: row.record,
        })
      }
    } else {
      for (const page of recentPages) {
        cards.push({
          key: `page:${page.id}`,
          kind: 'page',
          id: page.id,
          title: page.title === '未命名页面' ? t('workbench.home.unnamedPage') : page.title,
          emoji: page.emoji,
          banner: page.banner,
          updatedAt: page.updatedAt,
          record: page.record,
        })
      }
    }
    return cards
      .sort((a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key))
      .slice(0, 12)
  }, [collectionLabelByPath, recentData, recentPages, t])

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

  const handleOpenRecentVisitCard = useCallback((card: RecentVisitCard) => {
    recordRecentVisit({
      collection: card.collection,
      recordId: card.recordId,
      title: card.title,
      emoji: card.emoji,
      collectionLabel: card.collectionLabel,
    })
    emitAppEvent('biu:inspector-reveal', {
      collection: card.collection,
      recordId: card.recordId,
      unique: true,
    })
  }, [])

  const handleClearRecentVisits = useCallback(() => {
    clearRecentVisits()
  }, [])

  const handleOpenRecentCard = useCallback((card: RecentVisitedCard) => {
    if (card.kind === 'page') {
      emitAppEvent('biu:inspector-reveal', { collection: '/pages', recordId: card.id, unique: true })
      return
    }
    if (card.kind === 'record') {
      emitAppEvent('biu:inspector-reveal', { collection: card.collection, recordId: card.id, unique: true })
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

  return {
    creatingPage,
    recentPages,
    recentViews,
    recentNotices,
    unreadNoticeCount,
    enrichedOffers,
    groupedOffers,
    favoriteCards,
    recentVisitCards,
    recentVisited,
    starredRecordKeys,
    starredViewKeys,
    pinnedAgentSet,
    openOffer,
    openCollectionByPath,
    handleOpenDirectoryClick,
    handleCreatePage,
    handleCreateBlankPage,
    handleOpenFavoriteCard,
    handleUnstarFavoriteCard,
    handleToggleRecentVisitStar,
    handleClearRecentVisits,
    handleOpenRecentVisitCard,
    handleToggleRecentCardStar,
    handleOpenRecentCard,
    handleOpenNotice,
  }
}

export type HomeDataState = ReturnType<typeof useHomeData>
