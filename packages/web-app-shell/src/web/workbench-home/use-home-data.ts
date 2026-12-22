import { startTransition, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { useI18n } from '@biu/public-i18n/react'
import { normalizeRecordIconValue } from '@biu/biu-ui'
import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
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
  createHomePageRequest,
  fetchHomeFeedSnapshot,
  fetchHomeNoticesSummary,
  fetchStarredRecordMeta,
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
  RecentVisitedCard,
  StarredRecordMeta,
} from './types.ts'

export interface UseHomeDataOptions {
  leafId: string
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
  homeOffers,
  sessions,
  onNavigate,
  onPickOffer,
  onOpenDirectory,
}: UseHomeDataOptions) {
  const { t, locale } = useI18n('shell')
  const creatingPageRef = useRef(false)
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
  const [reloadTick, setReloadTick] = useState(0)

  useEffect(() => subscribeNoticesUnreadCount(setSharedUnreadNoticeCount), [])

  useEffect(() => {
    let noticeTimer = 0
    let noticeAc: AbortController | null = null
    const offFsdb = onAppEvent('fsdb:change', () => startTransition(() => setReloadTick((tick) => tick + 1)))
    const offWorkspace = onAppEvent('biu:workspace-switch', () =>
      startTransition(() => {
        setFetchedUnreadNoticeCount(null)
        setSharedUnreadNoticeCount(getNoticesUnreadCount())
        setReloadTick((tick) => tick + 1)
      }),
    )
    const offNotices = onAppEvent('biu:notices-change', () => {
      window.clearTimeout(noticeTimer)
      noticeTimer = window.setTimeout(() => {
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
      window.clearTimeout(noticeTimer)
      noticeAc?.abort()
      offFsdb()
      offWorkspace()
      offNotices()
      offStarred()
    }
  }, [])

  useEffect(() => {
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

  const handleToggleRecentCardStar = useCallback(
    (card: RecentVisitedCard) => {
      if (card.kind === 'page' || card.kind === 'record') {
        const collectionPath = card.kind === 'page' ? '/pages' : card.collection
        const exists = starredRecords.some(
          (item) => item.path === collectionPath && item.recordId === card.id,
        )
        const next = exists
          ? starredRecords.filter((item) => item.path !== collectionPath || item.recordId !== card.id)
          : [
              {
                path: collectionPath,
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
    handleToggleRecentCardStar,
    handleOpenRecentCard,
    handleOpenNotice,
  }
}

export type HomeDataState = ReturnType<typeof useHomeData>
