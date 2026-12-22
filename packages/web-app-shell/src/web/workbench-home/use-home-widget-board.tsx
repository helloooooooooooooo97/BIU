import {
  memo,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  KeyboardSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from '@dnd-kit/core'
import { sortableKeyboardCoordinates } from '@dnd-kit/sortable'
import { useI18n } from '@biu/public-i18n/react'
import {
  ArrowUpCircleIcon,
  BellIcon,
  CalendarDaysIcon,
  ClockIcon,
  DocumentTextIcon,
  EyeIcon,
  FireIcon,
  HeartIcon,
  PencilSquareIcon,
  SparklesIcon,
  Squares2X2Icon,
  StarIcon,
} from '@heroicons/react/16/solid'
import { onAppEvent } from '@biu/web-client/app-events'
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
  type HomeWidgetContext,
  type HomeWidgetDefinition,
  type HomeWidgetDragPayload,
  type HomeWidgetLayoutItem,
  type HomeWidgetSpan,
} from '../home-widgets.ts'
import { HomeWidgetPointerSensor } from '../home-widget-library.tsx'
import {
  HomeActivityHeatmapWidget,
  HomeClockWidget,
  HomeQuickNoteWidget,
} from '../home-builtin-widgets.tsx'
import {
  HomeMoveWidget,
  HomePomodoroWidget,
  HomeStandWidget,
  HomeWaterWidget,
  WaterDropIcon,
} from '../home-wellness/widgets.tsx'
import { STAND_WIDGET_ID, WATER_WIDGET_ID } from '../home-wellness/state.ts'
import {
  loadHomeBackdrop,
  resolveHomeBackdrop,
  saveHomeBackdrop,
  type HomeBackdropConfig,
} from '../home-backdrop.ts'
import type { SessionHint } from '../shell-search.tsx'
import { preloadCachedImage } from './image-cache.ts'
import { FavoritesWidget, RecentVisitsWidget, RecentlyVisitedWidget } from './recent-and-favorites-widgets.tsx'
import { slotEntryToHomeWidget, useOptionalHomeSlotEntries } from './slot-widgets.tsx'
import {
  ActiveAgentsWidget,
  ActivityWidget,
  QuickAccessWidget,
  RecentPagesWidget,
} from './workspace-widgets.tsx'
import type { HomeDataState } from './use-home-data.ts'

const MemoClockWidget = memo(HomeClockWidget)
const MemoHeatmapWidget = memo(HomeActivityHeatmapWidget)
const MemoPomodoroWidget = memo(HomePomodoroWidget)
const MemoWaterWidget = memo(HomeWaterWidget)
const MemoStandWidget = memo(HomeStandWidget)
const MemoMoveWidget = memo(HomeMoveWidget)
const MemoQuickNoteWidget = memo(HomeQuickNoteWidget)

export interface UseHomeWidgetBoardOptions {
  leafId: string
  sessions: SessionHint[]
  onOpenDirectory?: (opts: { newTab?: boolean; split?: 'right' } | undefined, leafId: string) => void
  data: HomeDataState
}

export function useHomeWidgetBoard({
  leafId,
  sessions,
  onOpenDirectory,
  data,
}: UseHomeWidgetBoardOptions) {
  const { t, locale } = useI18n('shell')
  const externalWidgets = useRegisteredHomeWidgets()
  const slotEntries = useOptionalHomeSlotEntries()
  const [libraryOpen, setLibraryOpen] = useState(false)
  const [activeDrag, setActiveDrag] = useState<HomeWidgetDragPayload | null>(null)
  const [libraryOverTargetId, setLibraryOverTargetId] = useState<string | null>(null)
  const dndSensors = useSensors(
    useSensor(HomeWidgetPointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )

  const slotWidgets = useMemo<HomeWidgetDefinition[]>(
    () => slotEntries.map((entry) => slotEntryToHomeWidget(entry)),
    [slotEntries],
  )

  const {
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
  } = data

  const renderRecentVisitsWidget = useCallback(
    () => (
      <RecentVisitsWidget
        recentVisits={recentVisitCards}
        starredRecordKeys={starredRecordKeys}
        pinnedAgentSet={pinnedAgentSet}
        onOpenCard={handleOpenRecentVisitCard}
        onToggleStar={handleToggleRecentVisitStar}
        onClear={handleClearRecentVisits}
      />
    ),
    [
      handleClearRecentVisits,
      handleOpenRecentVisitCard,
      handleToggleRecentVisitStar,
      pinnedAgentSet,
      recentVisitCards,
      starredRecordKeys,
    ],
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
        unreadNoticeCount={unreadNoticeCount}
        recentViews={recentViews}
        onOpenNotice={handleOpenNotice}
        onOpenCollection={openCollectionByPath}
      />
    ),
    [handleOpenNotice, openCollectionByPath, recentNotices, recentViews, unreadNoticeCount],
  )

  const renderActiveAgentsWidget = useCallback(
    () => <ActiveAgentsWidget sessions={sessions} onOpenCollection={openCollectionByPath} />,
    [openCollectionByPath, sessions],
  )

  const builtinWidgets = useMemo<HomeWidgetDefinition[]>(
    () => [
      {
        id: 'recent-visits',
        title: t('workbench.home.recentVisits'),
        description: t('workbench.home.widgets.descRecentVisits'),
        category: 'workspace',
        icon: EyeIcon,
        tone: 'emphasis',
        defaultSpan: 2,
        resizable: true,
        defaultVisible: true,
        framed: false,
        order: 5,
        render: renderRecentVisitsWidget,
      },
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
        category: 'wellness',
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
        id: WATER_WIDGET_ID,
        title: t('workbench.home.widgets.waterTitle'),
        description: t('workbench.home.widgets.descWater'),
        category: 'wellness',
        icon: WaterDropIcon,
        tone: 'blue',
        defaultSpan: 1,
        resizable: true,
        defaultVisible: false,
        framed: false,
        order: 66,
        render: () => <MemoWaterWidget />,
      },
      {
        id: STAND_WIDGET_ID,
        title: t('workbench.home.widgets.standTitle'),
        description: t('workbench.home.widgets.descStand'),
        category: 'wellness',
        icon: ArrowUpCircleIcon,
        tone: 'green',
        defaultSpan: 1,
        resizable: true,
        defaultVisible: false,
        framed: false,
        order: 67,
        render: () => <MemoStandWidget />,
      },
      {
        id: 'move-stretch',
        title: t('workbench.home.widgets.moveTitle'),
        description: t('workbench.home.widgets.descMove'),
        category: 'wellness',
        icon: HeartIcon,
        tone: 'pink',
        defaultSpan: 1,
        resizable: true,
        defaultVisible: false,
        framed: false,
        order: 68,
        render: () => <MemoMoveWidget />,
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
      renderRecentVisitsWidget,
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
      const nextBackdrop = loadHomeBackdrop()
      const nextResolved = resolveHomeBackdrop(nextBackdrop)
      if (nextResolved.imageUrl) void preloadCachedImage(nextResolved.imageUrl)
      startTransition(() => {
        setStoredLayout(loadHomeWidgetLayout(allWidgetDefsRef.current))
        setBackdropConfig(nextBackdrop)
      })
    })
    return () => offWorkspace()
  }, [])

  const handleChangeBackdrop = useCallback((next: HomeBackdropConfig) => {
    saveHomeBackdrop(next)
    const nextResolved = resolveHomeBackdrop(next)
    if (nextResolved.imageUrl) void preloadCachedImage(nextResolved.imageUrl)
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

  return {
    allWidgetDefs,
    effectiveLayout,
    backdropConfig,
    resolvedBackdrop,
    libraryOpen,
    activeDrag,
    libraryOverTargetId,
    dndSensors,
    widgetContext,
    defsById,
    visibleLayoutItems,
    visibleWidgetIds,
    activeDragDef,
    activeDragSpan,
    handleChangeBackdrop,
    handleToggleWidgetSpan,
    handleHideWidget,
    handleAddWidget,
    handleResetLayout,
    handleToggleLibrary,
    handleOpenLibrary,
    handleCloseLibrary,
    handleDndStart,
    handleDndOver,
    handleDndCancel,
    handleDndEnd,
  }
}
