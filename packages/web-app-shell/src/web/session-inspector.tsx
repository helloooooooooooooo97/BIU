import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  AcademicCapIcon,
  ChatBubbleLeftRightIcon,
  CheckCircleIcon,
  CircleStackIcon,
  LinkIcon,
  LinkSlashIcon,
  ListBulletIcon,
  EllipsisHorizontalIcon,
  PlusIcon,
  Squares2X2Icon,
  XMarkIcon,
  TableCellsIcon,
  ViewColumnsIcon,
  CursorArrowRaysIcon,
  DocumentIcon,
  PuzzlePieceIcon,
  RectangleGroupIcon,
  TagIcon,
  BoltIcon,
  ChevronDoubleLeftIcon,
  ChevronDoubleRightIcon,
  EyeIcon,
} from '@heroicons/react/16/solid'
import { chromeIcon } from './chrome-icon.ts'
import {
  bindSessionView,
  type SessionViewService,
} from '@biu/web-session-view'
import { useSlotEntries } from '@biu/web-slots'
import type { SlotsService } from '@biu/web-slots'
import { inspectorTabFromEvent, requestInspectorAction, shellColumnStartWidth } from './chat-overlay.ts'
import { getThemeVersion, readLayout, subscribeTheme } from './theme.ts'
import { getInspectorCaption, getInspectorCaptionVersion, subscribeInspectorCaptions } from './inspector-captions.ts'
import { inspectorCollectionMeta, inspectorHomeRank, inspectorPanelMatches, inspectorPlusPinRank, inspectorViewProps, isInspectorHomeOffer, nextRepeatableTabId, pruneOpenedForCollections, resolveInspectorTab, slotTabId, touchInspectorMountedPanes } from './inspector-panels.ts'
import { readStorageString, writeStorageString } from '@biu/biu-ui/client-storage'
import { RecordIconView } from '@biu/biu-ui/record-icon'
import { HeadlessDismiss } from '@biu/biu-ui/headless-dismiss'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import {
  InspectorHomeCatalog,
  bindInspectorPaneMenuDismiss,
  getInspectorPaneMenu,
  getInspectorPaneMenuVersion,
  isInspectorPaneAbandoned,
  restoreInspectorDbPaths,
  reuseInspectorOfferPane,
  snapshotInspectorDbPaths,
  subscribeInspectorDbPath,
  subscribeInspectorPaneMenu,
} from './data-bridge.ts'
import { mergeInspectorBind, normalizeInspectorBind, type SessionInspectorBind } from '@biu/type-session'

const LOCAL_INSPECTOR_BIND_KEY = 'biu.inspector.bind'
export const INDEPENDENT_INSPECTOR_BIND_KEY = 'biu.inspector.independent.bind'
export const INSPECTOR_MODE_STORAGE_KEY = 'biu.inspector.mode'

export type InspectorFollowMode = 'follow' | 'independent'

export function readInspectorMode(): InspectorFollowMode {
  try {
    const raw = readStorageString(INSPECTOR_MODE_STORAGE_KEY, { area: 'local', scope: 'global' })
    return raw === 'independent' ? 'independent' : 'follow'
  } catch {
    return 'follow'
  }
}

export function writeInspectorMode(mode: InspectorFollowMode) {
  try {
    writeStorageString(INSPECTOR_MODE_STORAGE_KEY, mode, { area: 'local', scope: 'global' })
  } catch {
    /* ignore */
  }
}

function readLocalInspectorBind(key = LOCAL_INSPECTOR_BIND_KEY): SessionInspectorBind | undefined {
  try {
    const raw = readStorageString(key)
    if (!raw) return undefined
    return normalizeInspectorBind(JSON.parse(raw))
  } catch {
    return undefined
  }
}

function writeLocalInspectorBind(bind: SessionInspectorBind, key = LOCAL_INSPECTOR_BIND_KEY) {
  try {
    writeStorageString(key, JSON.stringify(bind))
  } catch {
    /* ignore */
  }
}

function captionTableIcon(icon?: string) {
  const name = (icon ?? '').trim().toLowerCase()
  if (name === 'puzzle-piece' || name === 'puzzle') return PuzzlePieceIcon
  if (name === 'tag' || name === 'rectangle-stack' || name === 'collection') return TagIcon
  if (name === 'rectangle-group' || name === 'squares-2x2' || name === 'widgets') return RectangleGroupIcon
  if (name === 'check-circle' || name === 'check' || name === 'clipboard-document-list' || name === 'clipboard') return CheckCircleIcon
  if (name === 'chat-bubble' || name === 'chat-bubble-left-right') return ChatBubbleLeftRightIcon
  if (name === 'cursor' || name === 'cursor-arrow-rays') return CursorArrowRaysIcon
  if (name === 'document' || name === 'document-text' || name === 'page') return DocumentIcon
  if (name === 'academic-cap' || name === 'skill' || name === 'skills') return AcademicCapIcon
  if (name === 'link' || name === 'mcp') return LinkIcon
  if (name === 'bolt') return BoltIcon
  if (name === 'eye') return EyeIcon
  if (name === 'circle-stack' || name === 'data' || name === 'database') return CircleStackIcon
  return TableCellsIcon
}

function PaneLeafIcon({
  kind,
  mode,
  icon,
  emoji,
  Fallback,
}: {
  kind?: string
  mode?: string
  icon?: string
  emoji?: string
  Fallback?: ComponentType<{ className?: string }>
}) {
  if (kind === 'record' && emoji) {
    return <RecordIconView value={emoji} className="fsdb-record-emoji" />
  }
  if (kind === 'record' || kind === 'collection') {
    const Glyph = captionTableIcon(icon)
    return <Glyph {...chromeIcon} />
  }
  if (kind === 'view') {
    if (mode === 'queue') return <ListBulletIcon {...chromeIcon} />
    if (mode === 'board') return <ViewColumnsIcon {...chromeIcon} />
    if (mode === 'cards') return <Squares2X2Icon {...chromeIcon} />
    return <TableCellsIcon {...chromeIcon} />
  }
  if (Fallback) return <Fallback {...chromeIcon} />
  return <Squares2X2Icon {...chromeIcon} />
}

export const InspectorStagePane = memo(function InspectorStagePane({
  paneId,
  active,
  paintRef,
}: {
  paneId: string
  active: boolean
  paintRef: { current: (paneId: string) => ReactNode }
}) {
  return (
    <div
      className={`inspector-stage-pane${active ? ' is-active' : ''}`}
      data-testid={`inspector-${paneId}`}
      aria-hidden={!active}
      inert={!active || undefined}
    >
      {paintRef.current(paneId)}
    </div>
  )
}, (prev, next) => prev.paneId === next.paneId && prev.active === next.active && prev.paintRef === next.paintRef)

export type SessionInspectorProps = {
  open: boolean
  width: number
  overlay?: boolean
  fullOverlay?: boolean
  onCloseOverlay?: () => void
  onWidthChange: (width: number) => void
  onWidthLive?: (width: number) => void
  useSessionView: ReturnType<typeof bindSessionView>
  sessionView: SessionViewService
  slots: SlotsService
  renderSlot: (name: string) => ReactNode
  collections?: Array<{ path: string }>
  leftHidden?: boolean
  onExpandSidebar?: () => void
  chatCollapsed?: boolean
  onExpandChat?: () => void
  cornerDock?: ReactNode
}

export const SessionInspector = memo(function SessionInspector({
  open,
  width,
  overlay = false,
  fullOverlay = false,
  onCloseOverlay,
  onWidthChange,
  onWidthLive,
  useSessionView,
  sessionView,
  slots,
  renderSlot,
  collections,
  leftHidden = false,
  onExpandSidebar,
  chatCollapsed = false,
  onExpandChat,
  cornerDock,
}: SessionInspectorProps) {
  const sessionId = useSessionView((state) => state.sessionId)
  const sessions = useSessionView((state) => state.sessions)
  const sessionBusy = useSessionView((state) => Boolean(state.sessionId && state.busySessions[state.sessionId]))
  const currentSession = sessions.find((item) => item.id === sessionId)
  const sessionIdentity = sessionId ? resolveSessionMascot(sessionId, currentSession?.mascot) : null
  const sessionLabel = (currentSession?.title || '').trim() || (sessionIdentity ? `${sessionIdentity.shape}` : '')
  const focusCallId = useSessionView((state) => state.focusCallId)
  const extras = useSlotEntries(slots, 'inspector-panels')
  const captionRev = useSyncExternalStore(subscribeInspectorCaptions, getInspectorCaptionVersion, () => 0)
  const paneMenuRev = useSyncExternalStore(subscribeInspectorPaneMenu, getInspectorPaneMenuVersion, () => 0)
  const extraTabs = useMemo(() => {
    return [...extras]
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
      .flatMap((entry) => {
        const extra = entry.props?.() ?? {}
        if (!inspectorPanelMatches(extra, sessionId)) return []
        return [{
          entry,
          id: String(extra.tabId ?? entry.id),
          label: String(extra.tabLabel ?? '插件'),
          Icon: extra.tabIcon as ComponentType<{ className?: string }> | undefined,
          iconName: typeof extra.tabIconName === 'string' ? extra.tabIconName : '',
          description: typeof extra.tabDescription === 'string' ? extra.tabDescription : '',
          Tab: extra.Tab as ComponentType<Record<string, unknown>> | undefined,
          ensureTrajectory: Boolean(extra.ensureTrajectory),
          focusOnCall: Boolean(extra.focusOnCall),
          common: Boolean(extra.common),
          repeatable: Boolean(extra.repeatable),
          action: typeof extra.action === 'string' ? extra.action : '',
        }]
      })
  }, [extras, sessionId])
  const allowedTabs = useMemo(() => extraTabs.map((item) => item.id), [extraTabs])
  const displayTabs = extraTabs.filter((item) => !item.action)
  const toolTabs = extraTabs.filter((item) => item.action)

  const [inspectorMode, setInspectorMode] = useState<InspectorFollowMode>(() => readInspectorMode())
  const inspectorModeRef = useRef<InspectorFollowMode>(inspectorMode)
  inspectorModeRef.current = inspectorMode
  const prevModeRef = useRef<InspectorFollowMode>(inspectorMode)
  const independentHydratedRef = useRef(false)
  const [tab, setTabState] = useState('')
  const [opened, setOpened] = useState<string[]>([])
  const inspectorReady = useSessionView((state) => state.inspectorReady)
  const sessionInspector = useSessionView((state) => state.sessionInspector)
  const [plusOpen, setPlusOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const plusRef = useRef<HTMLDivElement>(null)
  const moreRef = useRef<HTMLDivElement>(null)
  const moreMenuRef = useRef<HTMLDivElement>(null)
  const [morePos, setMorePos] = useState<{ right: number; top: number } | null>(null)
  const plusMenuRef = useRef<HTMLDivElement>(null)
  const [plusPos, setPlusPos] = useState<{ right: number; top: number } | null>(null)
  const tabsRef = useRef<HTMLDivElement>(null)
  const hydratingRef = useRef(false)
  const hydrateSeqRef = useRef(0)
  const persistForRef = useRef<string | null>(inspectorMode === 'follow' ? sessionId : null)
  const persistReadyRef = useRef(false)
  const pendingPushRef = useRef<{ sessionId: string | null; ready: boolean } | null>(null)
  const tabRef = useRef(tab)
  const openedRef = useRef(opened)
  tabRef.current = tab
  openedRef.current = opened
  const captureBind = useCallback((): SessionInspectorBind => {
    return {
      tab: tabRef.current,
      opened: openedRef.current,
      dbPaths: snapshotInspectorDbPaths(),
    }
  }, [])
  const flushPush = useCallback(() => {
    const req = pendingPushRef.current
    pendingPushRef.current = null
    if (!req || hydratingRef.current) return
    const next = captureBind()
    if (inspectorModeRef.current === 'independent') {
      writeLocalInspectorBind(next, INDEPENDENT_INSPECTOR_BIND_KEY)
      return
    }
    writeLocalInspectorBind(next)
    if (!req.sessionId || !req.ready) return
    void sessionView.patchInspector(req.sessionId, next)
  }, [captureBind, sessionView])
  const pushInspector = useCallback(
    (partial?: SessionInspectorBind) => {
      if (hydratingRef.current) return
      if (partial?.tab !== undefined) tabRef.current = partial.tab
      if (partial?.opened !== undefined) openedRef.current = partial.opened
      const next = mergeInspectorBind(captureBind(), partial ?? {}) ?? captureBind()
      if (inspectorModeRef.current === 'independent') {
        writeLocalInspectorBind(next, INDEPENDENT_INSPECTOR_BIND_KEY)
        return
      }
      writeLocalInspectorBind(next)
      if (!sessionId || !inspectorReady) return
      const alreadyQueued = pendingPushRef.current !== null
      pendingPushRef.current = { sessionId, ready: inspectorReady }
      if (!alreadyQueued) queueMicrotask(flushPush)
    },
    [captureBind, flushPush, inspectorReady, sessionId],
  )
  const toggleInspectorMode = useCallback(() => {
    const current = inspectorModeRef.current
    if (current === 'follow') {
      // 切到独立桌面之前，先把当前主代理的桌面状态保存回主代理
      pendingPushRef.current = null
      if (persistForRef.current && persistReadyRef.current) {
        hydratingRef.current = false
        void sessionView.patchInspector(persistForRef.current, captureBind())
      }
      writeInspectorMode('independent')
      inspectorModeRef.current = 'independent'
      setInspectorMode('independent')
    } else {
      // 切回跟随模式之前，先把独立桌面当前状态存入独立桌面存储
      writeLocalInspectorBind(captureBind(), INDEPENDENT_INSPECTOR_BIND_KEY)
      writeInspectorMode('follow')
      inspectorModeRef.current = 'follow'
      setInspectorMode('follow')
    }
  }, [captureBind, sessionView])
  const setTab = useCallback(
    (next: string) => {
      tabRef.current = next
      setTabState(next)
      pushInspector({ tab: next })
    },
    [pushInspector],
  )
  const persistOpened = useCallback(
    (next: string[]) => {
      openedRef.current = next
      setOpened(next)
      const scopedSessionId = inspectorModeRef.current === 'follow' ? sessionId : null
      window.dispatchEvent(new CustomEvent('biu:inspector-opened', { detail: { sessionId: scopedSessionId, opened: next } }))
      pushInspector({ opened: next })
    },
    [pushInspector, sessionId],
  )

  useEffect(() => {
    const next = pruneOpenedForCollections(opened, collections)
    if (next.length === opened.length) return
    persistOpened(next)
  }, [collections, opened, persistOpened])
  const dragRef = useRef<{ startX: number; startWidth: number; last: number } | null>(null)

  useLayoutEffect(() => {
    const modeChanged = prevModeRef.current !== inspectorMode
    prevModeRef.current = inspectorMode
    const retired = new Set(['traj', 'usage', 'channel-run'])

    if (inspectorMode === 'independent') {
      // 独立模式下切换主代理：完全保持当前独立桌面内容，不切换、不写回任何代理
      if (!modeChanged && independentHydratedRef.current) return
      const seq = ++hydrateSeqRef.current
      independentHydratedRef.current = true
      persistForRef.current = null
      persistReadyRef.current = false
      pendingPushRef.current = null
      hydratingRef.current = true
      const bind = readLocalInspectorBind(INDEPENDENT_INSPECTOR_BIND_KEY)
      restoreInspectorDbPaths(bind?.dbPaths ?? {})
      const openedNext = (bind?.opened ?? []).filter(
        (id) => !retired.has(slotTabId(id)) && !isInspectorPaneAbandoned(id),
      )
      const rawTab =
        bind?.tab && !retired.has(slotTabId(bind.tab)) && !isInspectorPaneAbandoned(bind.tab)
          ? bind.tab
          : ''
      const tabNext = rawTab && openedNext.includes(rawTab) ? rawTab : rawTab || openedNext[0] || ''
      openedRef.current = openedNext
      tabRef.current = tabNext
      setOpened(openedNext)
      setTabState(tabNext)
      if (tabNext) {
        queueMicrotask(() => {
          if (hydrateSeqRef.current !== seq) return
          window.dispatchEvent(new CustomEvent('biu:inspector-tab', { detail: tabNext }))
          hydratingRef.current = false
        })
      } else {
        hydratingRef.current = false
      }
      return
    }

    // 跟随模式：每个主代理拥有独立桌面；切换主代理时保存旧代理并恢复新代理的桌面
    const seq = ++hydrateSeqRef.current
    const prev = persistForRef.current
    if (!modeChanged && prev && prev !== sessionId && persistReadyRef.current) {
      hydratingRef.current = false
      void sessionView.patchInspector(prev, captureBind())
    }
    persistForRef.current = sessionId
    persistReadyRef.current = Boolean(sessionId && inspectorReady)
    hydratingRef.current = true
    const bind = sessionId && inspectorReady ? sessionInspector : readLocalInspectorBind()
    restoreInspectorDbPaths(bind?.dbPaths ?? {})
    const openedNext = (bind?.opened ?? []).filter(
      (id) => !retired.has(slotTabId(id)) && !isInspectorPaneAbandoned(id),
    )
    const rawTab =
      bind?.tab && !retired.has(slotTabId(bind.tab)) && !isInspectorPaneAbandoned(bind.tab)
        ? bind.tab
        : ''
    const tabNext = rawTab && openedNext.includes(rawTab) ? rawTab : rawTab || openedNext[0] || ''
    openedRef.current = openedNext
    tabRef.current = tabNext
    setOpened(openedNext)
    setTabState(tabNext)
    if (tabNext) {
      queueMicrotask(() => {
        if (hydrateSeqRef.current !== seq) return
        window.dispatchEvent(new CustomEvent('biu:inspector-tab', { detail: tabNext }))
        hydratingRef.current = false
      })
    } else {
      hydratingRef.current = false
    }
  }, [captureBind, inspectorMode, inspectorReady, sessionId, sessionView])

  useEffect(() => {
    return subscribeInspectorDbPath(() => pushInspector({ dbPaths: snapshotInspectorDbPaths() }))
  }, [pushInspector])

  const focusTabId = extraTabs.find((item) => item.focusOnCall)?.id
  useEffect(() => {
    if (inspectorMode === 'independent') return
    if (!focusCallId || !focusTabId) return
    setOpened((prev) => {
      if (prev.includes(focusTabId)) return prev
      const next = [...prev, focusTabId]
      window.dispatchEvent(new CustomEvent('biu:inspector-opened', { detail: { sessionId, opened: next } }))
      pushInspector({ opened: next })
      return next
    })
    setTab(focusTabId)
  }, [focusCallId, focusTabId, inspectorMode, pushInspector, sessionId, setTab])

  useEffect(() => {
    if (focusCallId && focusTabId) return
    setTabState((current) => {
      if (current && (!collections || collections.length === 0) && slotTabId(current).startsWith('database:')) {
        return current
      }
      const next = resolveInspectorTab(current, allowedTabs, opened)
      if (next !== current) tabRef.current = next
      return next
    })
  }, [sessionId, focusCallId, focusTabId, allowedTabs.join('|'), opened, collections])

  useEffect(() => {
    const onTab = (event: Event) => {
      const next = inspectorTabFromEvent(event)
      if (!next) return
      const allowed = allowedTabs.includes(next) || allowedTabs.includes(slotTabId(next))
      if (!allowed) return
      if (isInspectorPaneAbandoned(next)) return
      const nextOpened = openedRef.current.includes(next) ? openedRef.current : [...openedRef.current, next]
      openedRef.current = nextOpened
      tabRef.current = next
      setOpened(nextOpened)
      setTabState(next)
      const scopedSessionId = inspectorModeRef.current === 'follow' ? sessionId : null
      window.dispatchEvent(new CustomEvent('biu:inspector-opened', { detail: { sessionId: scopedSessionId, opened: nextOpened } }))
      pushInspector({ opened: nextOpened, tab: next })
    }
    window.addEventListener('biu:inspector-tab', onTab)
    return () => window.removeEventListener('biu:inspector-tab', onTab)
  }, [allowedTabs.join('|'), pushInspector, sessionId])

  useLayoutEffect(() => {
    const onClosed = (event: Event) => {
      const id = (event as CustomEvent).detail
      if (typeof id !== 'string' || !openedRef.current.includes(id)) return
      const nextOpened = openedRef.current.filter((item) => item !== id)
      const nextTab = tabRef.current === id ? (nextOpened.at(-1) ?? '') : tabRef.current
      openedRef.current = nextOpened
      tabRef.current = nextTab
      setOpened(nextOpened)
      setTabState(nextTab)
      const scopedSessionId = inspectorModeRef.current === 'follow' ? sessionId : null
      window.dispatchEvent(new CustomEvent('biu:inspector-opened', { detail: { sessionId: scopedSessionId, opened: nextOpened } }))
      pushInspector({ opened: nextOpened, tab: nextTab })
    }
    window.addEventListener('biu:inspector-pane-closed', onClosed)
    return () => window.removeEventListener('biu:inspector-pane-closed', onClosed)
  }, [pushInspector, sessionId])

  useEffect(() => {
    if (!open) {
      sessionView.releaseTrajectory()
      return
    }
    const current = extraTabs.find((item) => item.id === tab)
    if (current?.ensureTrajectory) void sessionView.ensureTrajectory()
    else sessionView.releaseTrajectory()
  }, [open, tab, sessionId, sessionView, extraTabs])

  useLayoutEffect(() => {
    if (!plusOpen) {
      setPlusPos(null)
      return
    }
    const box = plusRef.current?.getBoundingClientRect()
    if (!box) return
    setPlusPos({
      right: Math.max(8, window.innerWidth - box.right),
      top: box.bottom + 4,
    })
  }, [plusOpen])

  useSyncExternalStore(subscribeTheme, getThemeVersion, () => 0)
  const inspectorOnLeft = readLayout() === 'inspector-left'

  useLayoutEffect(() => {
    if (!moreOpen) {
      setMorePos(null)
      return
    }
    const box = moreRef.current?.getBoundingClientRect()
    if (!box) return
    setMorePos({
      right: Math.max(8, window.innerWidth - box.right),
      top: box.bottom + 4,
    })
  }, [moreOpen])

  useEffect(() => {
    if (!moreOpen) return
    return bindInspectorPaneMenuDismiss(() => setMoreOpen(false))
  }, [moreOpen])

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const drag = dragRef.current
      if (!drag) return
      const delta = readLayout() === 'default' ? drag.startX - event.clientX : event.clientX - drag.startX
      const next = drag.startWidth + delta
      drag.last = next
      if (onWidthLive) onWidthLive(next)
      else onWidthChange(next)
    }
    const onUp = () => {
      const drag = dragRef.current
      dragRef.current = null
      document.body.style.removeProperty('cursor')
      document.body.style.removeProperty('user-select')
      if (drag && onWidthLive) onWidthChange(drag.last)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [onWidthChange, onWidthLive])

  useEffect(() => {
    const activeTab = tabsRef.current?.querySelector<HTMLElement>('.inspector-tab.is-active, .inspector-crumb-tab.is-active')
    activeTab?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  }, [tab])

  const headerTabs = useMemo(
    () =>
      opened.flatMap((openedId) => {
        if (isInspectorPaneAbandoned(openedId)) return []
        const item = displayTabs.find((tabItem) => tabItem.id === slotTabId(openedId))
        if (!item) return []
        return [{ ...item, id: openedId }]
      }),
    [displayTabs, opened],
  )
  const mountedRef = useRef<string[]>([])
  const mountedPanes = useMemo(() => {
    const next = touchInspectorMountedPanes(mountedRef.current, open ? tab : '', opened)
    mountedRef.current = next
    return next
  }, [open, tab, opened])
  const mountedSet = useMemo(() => new Set(mountedPanes), [mountedPanes])
  const extraActive = headerTabs.find((item) => item.id === tab)
  const homeOffers = useMemo(
    () =>
      displayTabs
        .filter((item) => isInspectorHomeOffer(item.id))
        .filter((item) => item.repeatable || !opened.some((id) => slotTabId(id) === item.id))
        .slice()
        .sort((a, b) => inspectorHomeRank(a.id) - inspectorHomeRank(b.id)),
    [displayTabs, opened],
  )
  const homeCatalogItems = useMemo(
    () =>
      homeOffers.map((item) => {
        const meta = inspectorCollectionMeta(item.id, item.label, item.description)
        return {
          id: item.id,
          label: item.label,
          path: meta.path,
          group: meta.group,
          description: meta.description,
          icon: item.iconName || undefined,
        }
      }),
    [homeOffers],
  )
  const tabActionsRef = useRef<{ setTab: (id: string) => void; close: (id: string) => void }>({
    setTab: () => undefined,
    close: () => undefined,
  })
  const tabHandlersRef = useRef(new Map<string, { onActivate: () => void; onClose: () => void }>())
  const getTabHandlers = (id: string) => {
    let hit = tabHandlersRef.current.get(id)
    if (!hit) {
      hit = {
        onActivate: () => tabActionsRef.current.setTab(id),
        onClose: () => tabActionsRef.current.close(id),
      }
      tabHandlersRef.current.set(id, hit)
    }
    return hit
  }
  const paintPaneRef = useRef<(paneId: string) => ReactNode>(() => null)
  paintPaneRef.current = (paneId) => {
    const item = headerTabs.find((tabItem) => tabItem.id === paneId)
    const Pane = item?.entry.Component
    if (!item || !Pane) return null
    return (
      <Pane
        {...inspectorViewProps((item.entry.props?.() ?? {}) as Record<string, unknown>)}
        paneId={item.id}
        renderSlot={renderSlot}
      />
    )
  }

  function pickOffer(item: (typeof extraTabs)[number]) {
    if (item.action) {
      requestInspectorAction(item.action)
      return
    }
    const liveOpened = openedRef.current.filter((id) => !isInspectorPaneAbandoned(id))
    if (item.repeatable) {
      const existing = reuseInspectorOfferPane(item.id, liveOpened)
      if (existing) {
        persistOpened(liveOpened.includes(existing) ? liveOpened : [...liveOpened, existing])
        setTab(existing)
        return
      }
      const instanceId = nextRepeatableTabId(item.id)
      persistOpened([...liveOpened, instanceId])
      setTab(instanceId)
      return
    }
    persistOpened(liveOpened.includes(item.id) ? liveOpened : [...liveOpened, item.id])
    setTab(item.id)
  }

  function closeOpenedTab(id: string) {
    if (slotTabId(id) === focusTabId) sessionView.clearInspectCall()
    const next = openedRef.current.filter((item) => item !== id && !isInspectorPaneAbandoned(item))
    persistOpened(next)
    if (tabRef.current === id) setTab(next.at(-1) ?? '')
    tabHandlersRef.current.delete(id)
    queueMicrotask(() => {
      window.dispatchEvent(new CustomEvent('biu:inspector-pane-closed', { detail: id }))
    })
  }
  tabActionsRef.current.setTab = setTab
  tabActionsRef.current.close = closeOpenedTab

  return (
    <>
      {open && overlay ? (
        <div
          className="shell-inspector-backdrop"
          data-testid="inspector-overlay-backdrop"
          aria-hidden
          onClick={onCloseOverlay}
        />
      ) : null}
    <aside
      className={`session-inspector relative flex min-h-0 min-w-0 flex-col bg-(--biu-color-bg) text-(--biu-color-text)${open ? '' : ' is-closed'}${open && overlay ? ' is-overlay' : ''}${open && overlay && fullOverlay ? ' is-overlay-full' : ''}`}
      data-testid="session-inspector"
      aria-label="代理工作台"
      aria-hidden={!open}
      inert={!open || undefined}
    >
      {(open && overlay && fullOverlay) || chatCollapsed ? null : (
        <div
          className="inspector-resize"
          data-biu-ignore
          data-testid="inspector-resize"
          title="拖动调整宽度"
          onPointerDown={(event) => {
            event.preventDefault()
            const visual = shellColumnStartWidth(event.currentTarget, 'inspector', width)
            dragRef.current = { startX: event.clientX, startWidth: visual, last: visual }
            document.body.style.cursor = 'col-resize'
            document.body.style.userSelect = 'none'
          }}
        />
      )}

      <div className="app-side-bar-head" data-biu-ignore>
        {leftHidden && chatCollapsed && onExpandSidebar ? (
          <button
            type="button"
            className="chat-view-header-expand shrink-0"
            title="展开左侧边栏"
            aria-label="展开左侧边栏"
            data-testid="inspector-sidebar-expand"
            onClick={onExpandSidebar}
          >
            <ChevronDoubleRightIcon {...chromeIcon} />
          </button>
        ) : null}
        <button
          type="button"
          className={`chat-view-header-expand shrink-0${inspectorMode === 'independent' ? ' is-active' : ''}`}
          title={
            inspectorMode === 'follow'
              ? `跟随模式（${sessionLabel || '当前代理'} 的工作台）· 切换主代理时同步切换 · 点击切为独立模式`
              : '独立模式（独立工作台）· 切换主代理时不切换，内容不关联主代理 · 点击切为跟随模式'
          }
          aria-label={inspectorMode === 'follow' ? '跟随模式，点击切换为独立模式' : '独立模式，点击切换为跟随模式'}
          aria-pressed={inspectorMode === 'independent'}
          data-testid="inspector-mode-toggle"
          data-mode={inspectorMode}
          onClick={toggleInspectorMode}
        >
          {inspectorMode === 'follow' ? (
            <LinkIcon {...chromeIcon} />
          ) : (
            <LinkSlashIcon {...chromeIcon} />
          )}
        </button>
        <div className="inspector-tabs" ref={tabsRef} role="tablist" aria-label="工作台分区">
          {headerTabs.map((item) => {
            const active = tab === item.id
            const Tab = item.Tab
            if (Tab) {
              const raw = (item.entry.props?.() ?? {}) as Record<string, unknown>
              const handlers = getTabHandlers(item.id)
              return (
                <Tab
                  key={item.id}
                  {...inspectorViewProps(raw)}
                  active={active}
                  onActivate={handlers.onActivate}
                  onClose={handlers.onClose}
                  paneId={item.id}
                />
              )
            }
            return (
              <div
                key={item.id}
                role="tab"
                aria-selected={active}
                className={`inspector-tab${active ? ' is-active' : ''}`}
                data-testid={`inspector-tab-${item.id}`}
              >
                <button
                  type="button"
                  className="inspector-tab-main"
                  onClick={() => setTab(item.id)}
                >
                  <span className="inspector-tab-indicator" aria-hidden />
                  {item.Icon ? <item.Icon {...chromeIcon} /> : <Squares2X2Icon {...chromeIcon} />}
                  {item.label}
                </button>
                <span className="inspector-crumb-actions">
                  <button
                    type="button"
                    className="inspector-crumb-close"
                    title="关闭"
                    aria-label="关闭此栏"
                    data-testid={`inspector-tab-close-${item.id}`}
                    onClick={(event) => {
                      event.preventDefault()
                      event.stopPropagation()
                      closeOpenedTab(item.id)
                    }}
                  >
                    <XMarkIcon {...chromeIcon} />
                  </button>
                </span>
              </div>
            )
          })}
        </div>
        <div className="inspector-head-tools">
        {tab && getInspectorPaneMenu(tab) ? (
        <div className="inspector-more" ref={moreRef}>
          <button
            type="button"
            className={`chat-view-header-expand${moreOpen ? ' is-active' : ''}`}
            title="更多"
            aria-label="更多"
            aria-expanded={moreOpen}
            aria-haspopup="menu"
            data-testid="inspector-more"
            onClick={() => {
              setPlusOpen(false)
              setMoreOpen((prev) => !prev)
            }}
          >
            <EllipsisHorizontalIcon {...chromeIcon} />
          </button>
          {moreOpen && morePos
            ? createPortal(
              <HeadlessDismiss
                onDismiss={() => setMoreOpen(false)}
                insideRef={moreRef}
                inside={(node) => node instanceof Element && Boolean(node.closest('.fsdb-detail-more-menu, .inspector-more-menu'))}
              >
                <div
                  ref={moreMenuRef}
                  className="inspector-more-menu is-fixed"
                  role="menu"
                  data-biu-ignore
                  data-testid="inspector-more-menu"
                  data-caption-rev={captionRev}
                  data-pane-menu-rev={paneMenuRev}
                  style={{ right: morePos.right, top: morePos.top }}
                >
                  {getInspectorPaneMenu(tab)}
                </div>
              </HeadlessDismiss>,
              document.body,
            )
            : null}
        </div>
        ) : null}
        <div className="inspector-add" ref={plusRef}>
          <button
            type="button"
            className={`chat-view-header-expand${plusOpen ? ' is-active' : ''}`}
            title="添加"
            aria-label="添加可展示的内容"
            aria-expanded={plusOpen}
            data-testid="inspector-add"
            onClick={() => {
              setMoreOpen(false)
              setPlusOpen((prev) => !prev)
            }}
          >
            <PlusIcon {...chromeIcon} />
          </button>
          {plusOpen && plusPos
            ? createPortal(
            <HeadlessDismiss onDismiss={() => setPlusOpen(false)} insideRef={plusRef}>
            <div
              ref={plusMenuRef}
              className="inspector-add-menu is-fixed"
              role="menu"
              data-biu-ignore
              data-testid="inspector-add-menu"
              data-caption-rev={captionRev}
              style={{ right: plusPos.right, top: plusPos.top }}
            >
              {sessionId && sessionIdentity ? (
                <div className={`inspector-add-owner${headerTabs.length ? ' has-open' : ''}`} data-testid="inspector-add-owner">
                  <SidebarMascot
                    size={22}
                    sessionId={sessionId}
                    identity={sessionIdentity}
                    busy={sessionBusy}
                    animate={false}
                    title={sessionLabel}
                  />
                  <span className="min-w-0 flex-1 truncate">{sessionLabel}</span>
                </div>
              ) : null}
              {headerTabs.map((item) => {
                const caption = getInspectorCaption(item.id)
                return (
                  <div key={item.id} className={`inspector-add-row${tab === item.id ? ' is-active' : ''}`}>
                    <button
                      type="button"
                      className="inspector-add-row-main"
                      role="menuitem"
                      onClick={() => setTab(item.id)}
                      data-testid={`inspector-offer-${item.id}`}
                    >
                      <PaneLeafIcon kind={caption?.kind} mode={caption?.mode} icon={caption?.icon} emoji={caption?.emoji} Fallback={item.Icon} />
                      <span className="min-w-0 flex-1 truncate">{caption?.label || item.label}</span>
                    </button>
                    <button
                      type="button"
                      className="inspector-add-close"
                      title="关闭"
                      aria-label="关闭此栏"
                      data-testid={`inspector-tab-remove-${item.id}`}
                      onClick={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        closeOpenedTab(item.id)
                      }}
                    >
                      <XMarkIcon {...chromeIcon} />
                    </button>
                  </div>
                )
              })}
              <div className="inspector-add-foot">
                {[
                  ...toolTabs,
                  ...displayTabs.filter((item) => item.repeatable || !opened.some((id) => slotTabId(id) === item.id)),
                ]
                  .sort((a, b) => inspectorPlusPinRank(a.id) - inspectorPlusPinRank(b.id))
                  .map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className="inspector-catalog-item"
                      role="menuitem"
                      onClick={() => pickOffer(item)}
                      data-testid={item.action ? `inspector-offer-${item.id}` : `inspector-offer-add-${item.id}`}
                    >
                      {item.Icon ? <item.Icon {...chromeIcon} /> : <Squares2X2Icon {...chromeIcon} />}
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    </button>
                  ))}
              </div>
            </div>
            </HeadlessDismiss>,
            document.body,
          )
          : null}
        </div>
        {chatCollapsed && onExpandChat ? (
          <button
            type="button"
            className="chat-view-header-expand"
            title="展开聊天"
            aria-label="展开聊天"
            data-testid="chat-pane-expand"
            onClick={onExpandChat}
          >
            <ChevronDoubleLeftIcon {...chromeIcon} />
          </button>
        ) : null}
        {open && overlay && onCloseOverlay ? (
          <button
            type="button"
            className="chat-view-header-expand"
            title="收起工作台"
            aria-label="收起工作台"
            data-testid="inspector-overlay-close"
            onClick={onCloseOverlay}
          >
            {inspectorOnLeft ? (
              <ChevronDoubleLeftIcon {...chromeIcon} />
            ) : (
              <ChevronDoubleRightIcon {...chromeIcon} />
            )}
          </button>
        ) : null}
        </div>
      </div>

      <div className="inspector-stage">
        {headerTabs.map((item) => (
          item.entry.Component && mountedSet.has(item.id)
            ? <InspectorStagePane key={item.id} paneId={item.id} active={item.id === tab} paintRef={paintPaneRef} />
            : null
        ))}
        <div
          className={`inspector-stage-pane inspector-empty${extraActive ? '' : ' is-active'}`}
          data-testid="inspector-catalog"
          aria-hidden={Boolean(extraActive)}
          inert={extraActive ? true : undefined}
        >
          {homeOffers.length ? (
            <InspectorHomeCatalog
              items={homeCatalogItems}
              onPick={(id) => {
                const hit = homeOffers.find((item) => item.id === id)
                if (hit) pickOffer(hit)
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
                      {homeOffers.map((item) => {
                        const meta = inspectorCollectionMeta(item.id, item.label, item.description)
                        return (
                          <tr
                            key={item.id}
                            className="inspector-empty-row"
                            onClick={() => pickOffer(item)}
                            data-testid={`inspector-empty-${item.id}`}
                          >
                            <td className="inspector-empty-name">
                              <span className="inspector-empty-name-in">
                                {item.Icon ? <item.Icon {...chromeIcon} /> : <Squares2X2Icon {...chromeIcon} />}
                                <span>{item.label}</span>
                              </span>
                            </td>
                            <td className="inspector-empty-group">{meta.group}</td>
                            <td className="inspector-empty-desc">{meta.description}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              }
            />
          ) : null}
        </div>
      </div>
      {cornerDock}
    </aside>
    </>
  )
})
