import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { emitAppEvent, onAppEvents } from '@biu/web-client/app-events'
import { getSidebarPersist, setSidebarPersist, SIDEBAR_PERSIST } from '@biu/web-session-view'
import {
  allocateShellColumns,
  clampSidebarWidth,
  INSPECTOR_DEFAULT,
  INSPECTOR_MAX,
  INSPECTOR_MIN,
  INSPECTOR_OVERLAY_FULL_BELOW,
  publishShellLayout,
  requestInspectorClose,
  SIDEBAR_DEFAULT,
  SIDEBAR_LABEL_AT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  sidebarColumnWidth,
} from './chat-overlay.ts'
import { ShellLayoutEngine } from './shell-layout-engine.ts'

function readInitialSidebarWidth(): number {
  const n = Number(getSidebarPersist(SIDEBAR_PERSIST.width))
  if (Number.isFinite(n) && n >= SIDEBAR_MIN && n <= SIDEBAR_MAX) return n
  return SIDEBAR_DEFAULT
}

function readInitialInspectorWidth(): number {
  const n = Number(getSidebarPersist(SIDEBAR_PERSIST.inspectorWidth))
  if (Number.isFinite(n) && n >= INSPECTOR_MIN && n <= INSPECTOR_MAX) return n
  return INSPECTOR_DEFAULT
}

export function useShellLayout({
  leftPane,
  locationPathname,
  settingsOpen,
  searchOpen,
  configOpen,
  inspectorOpen,
  chatCollapsed = false,
  onSetInspectorOpen,
  applyChatCollapsed,
}: {
  leftPane: boolean
  locationPathname: string
  settingsOpen: boolean
  searchOpen: boolean
  configOpen: boolean
  inspectorOpen: boolean
  chatCollapsed?: boolean
  onSetInspectorOpen: (next: boolean) => void
  applyChatCollapsed: (next: boolean) => void
}) {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => getSidebarPersist(SIDEBAR_PERSIST.collapsed) === '1',
  )
  const [leftDrawerOpen, setLeftDrawerOpen] = useState(false)
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window === 'undefined' ? 1440 : window.innerWidth,
  )

  const shellRef = useRef<HTMLDivElement>(null)
  const engineRef = useRef<ShellLayoutEngine | null>(null)
  if (!engineRef.current) {
    engineRef.current = new ShellLayoutEngine({
      initialState: {
        viewportWidth,
        leftPane,
        sidebarWidth: readInitialSidebarWidth(),
        sidebarCollapsed,
        inspectorOpen,
        inspectorWidth: readInitialInspectorWidth(),
        chatCollapsed,
      },
    })
  }
  const engine = engineRef.current

  const lastWideSidebar = useRef(
    engine.getState().sidebarWidth >= SIDEBAR_LABEL_AT ? engine.getState().sidebarWidth : SIDEBAR_MAX,
  )
  const sidebarCollapsedRef = useRef(sidebarCollapsed)
  const leftDrawerOpenRef = useRef(leftDrawerOpen)
  const leftCanDockRef = useRef(true)
  const inspectorOverlayRef = useRef(false)
  const inspectorOpenRef = useRef(inspectorOpen)
  const applyInspectorRef = useRef<(next: boolean, opts?: { resetChat?: boolean }) => void>(() => {})
  const lastPublishedLayoutRef = useRef<{ left: number; inspector: number } | null>(null)

  useLayoutEffect(() => {
    sidebarCollapsedRef.current = sidebarCollapsed
    leftDrawerOpenRef.current = leftDrawerOpen
    inspectorOpenRef.current = inspectorOpen
  })

  const persistSidebarStorage = useCallback((width: number, collapsed: boolean) => {
    if (collapsed) {
      setSidebarCollapsed(true)
      setSidebarPersist(SIDEBAR_PERSIST.collapsed, '1')
      return
    }
    const next = clampSidebarWidth(width)
    if (next === 0) {
      setSidebarCollapsed(true)
      setSidebarPersist(SIDEBAR_PERSIST.collapsed, '1')
      return
    }
    if (next >= SIDEBAR_LABEL_AT) lastWideSidebar.current = next
    setSidebarCollapsed(false)
    setSidebarPersist(SIDEBAR_PERSIST.width, String(next))
    setSidebarPersist(SIDEBAR_PERSIST.collapsed, '0')
  }, [])

  const persistInspectorStorage = useCallback((width: number) => {
    const next = Math.min(INSPECTOR_MAX, Math.max(INSPECTOR_MIN, Math.round(width)))
    setSidebarPersist(SIDEBAR_PERSIST.inspectorWidth, String(next))
  }, [])

  useLayoutEffect(() => {
    engine.setCallbacks({
      onSidebarCollapsedChange: (collapsed) => {
        sidebarCollapsedRef.current = collapsed
        setSidebarCollapsed(collapsed)
      },
      onPersistSidebar: persistSidebarStorage,
      onPersistInspectorWidth: persistInspectorStorage,
      onStructuralBreakpointChange: (nextViewportWidth) => {
        setViewportWidth((prev) => (prev === nextViewportWidth ? prev : nextViewportWidth))
      },
    })
  }, [engine, persistInspectorStorage, persistSidebarStorage])

  const closeLeftDrawer = useCallback(() => {
    setLeftDrawerOpen(false)
  }, [])

  const persistSidebar = useCallback(
    (width: number, collapsed: boolean) => {
      if (collapsed) {
        const cols = engine.paintImmediate({ sidebarCollapsed: true }, { publish: true })
        lastPublishedLayoutRef.current = { left: cols.left, inspector: cols.inspector }
        persistSidebarStorage(width, true)
        return
      }
      const next = clampSidebarWidth(width)
      if (next === 0) {
        const cols = engine.paintImmediate({ sidebarCollapsed: true }, { publish: true })
        lastPublishedLayoutRef.current = { left: cols.left, inspector: cols.inspector }
        persistSidebarStorage(width, true)
        return
      }
      const wasCollapsed = sidebarCollapsedRef.current
      const prevWidth = engine.getState().sidebarWidth
      const cols = engine.paintImmediate(
        { sidebarCollapsed: false, sidebarWidth: next },
        { publish: true, scheduleSettle: !wasCollapsed && prevWidth !== next },
      )
      lastPublishedLayoutRef.current = { left: cols.left, inspector: cols.inspector }
      persistSidebarStorage(next, false)
    },
    [engine, persistSidebarStorage],
  )

  const collapseSidebar = useCallback(() => {
    if (leftDrawerOpenRef.current) {
      setLeftDrawerOpen(false)
      return
    }
    const cols = engine.paintImmediate({ sidebarCollapsed: true }, { publish: true })
    lastPublishedLayoutRef.current = { left: cols.left, inspector: cols.inspector }
    setSidebarCollapsed(true)
    setSidebarPersist(SIDEBAR_PERSIST.collapsed, '1')
  }, [engine])

  const expandSidebar = useCallback(() => {
    if (!leftCanDockRef.current) {
      if (inspectorOverlayRef.current) {
        applyInspectorRef.current(false)
        requestInspectorClose()
      }
      setLeftDrawerOpen(true)
      return
    }
    setLeftDrawerOpen(false)
    persistSidebar(
      Math.max(SIDEBAR_LABEL_AT, lastWideSidebar.current, engine.getState().sidebarWidth),
      false,
    )
  }, [engine, persistSidebar])

  const onSidebarWidthLive = useCallback(
    (width: number) => engine.updateColumnDrag({ sidebar: width }),
    [engine],
  )

  const onSidebarWidthChange = useCallback(
    (width: number) => {
      engine.endColumnDrag({ sidebar: width })
    },
    [engine],
  )

  const applyInspector = useCallback(
    (next: boolean) => {
      if (next && !leftCanDockRef.current) setLeftDrawerOpen(false)
      if (!next) applyChatCollapsed(false)
      inspectorOpenRef.current = next
      const cols = engine.paintImmediate({ inspectorOpen: next }, { publish: true })
      lastPublishedLayoutRef.current = { left: cols.left, inspector: cols.inspector }
      onSetInspectorOpen(next)
      setSidebarPersist(SIDEBAR_PERSIST.inspectorOpen, next ? '1' : '0')
    },
    [applyChatCollapsed, engine, onSetInspectorOpen],
  )

  useLayoutEffect(() => {
    applyInspectorRef.current = applyInspector
  })

  const closeWorkbench = useCallback(() => {
    applyInspector(false)
    requestInspectorClose()
  }, [applyInspector])

  const toggleInspector = useCallback(() => {
    const next = !inspectorOpenRef.current
    applyInspector(next)
    if (!next) requestInspectorClose()
  }, [applyInspector])

  const onInspectorWidthLive = useCallback(
    (width: number) => engine.updateColumnDrag({ inspector: width }),
    [engine],
  )

  const onInspectorWidthChange = useCallback(
    (width: number) => {
      engine.endColumnDrag({ inspector: width })
    },
    [engine],
  )

  useEffect(() => {
    return onAppEvents(['biu:inspector-width', 'biu:workbench-width'], (_type, detail) => {
      if (typeof detail === 'number' && Number.isFinite(detail)) {
        const next = engine.setInspectorWidth(detail)
        persistInspectorStorage(next)
      }
    })
  }, [engine, persistInspectorStorage])

  useEffect(() => {
    const persist = (next: boolean) => applyInspector(next)
    return onAppEvents(
      [
        'biu:inspector-open',
        'biu:workbench-open',
        'biu:inspector-close',
        'biu:workbench-close',
        'biu:inspector-toggle',
        'biu:workbench-toggle',
      ],
      (type) => {
        if (type === 'biu:inspector-open' || type === 'biu:workbench-open') {
          persist(true)
        } else if (type === 'biu:inspector-close' || type === 'biu:workbench-close') {
          persist(false)
        } else {
          const next = !inspectorOpenRef.current
          persist(next)
          if (!next) queueMicrotask(() => requestInspectorClose())
        }
      },
    )
  }, [applyInspector])

  useEffect(() => {
    const unbind = engine.bindWindowListeners()
    return () => {
      unbind()
      engine.dispose()
    }
  }, [engine])

  const engineState = engine.getState()
  const liveViewportWidth = engineState.viewportWidth || viewportWidth
  const sidebarCol = sidebarColumnWidth(sidebarCollapsed, engineState.sidebarWidth)
  const inspectorVisible = inspectorOpen
  const shellColumns = allocateShellColumns({
    viewportWidth: liveViewportWidth,
    leftPane,
    leftWidth: leftPane ? sidebarCol : undefined,
    inspectorOpen: inspectorVisible,
    inspectorWidth: engineState.inspectorWidth,
    chatCollapsed,
  })
  const sidebarNarrow = shellColumns.leftMode === 'rail'
  const leftHidden = shellColumns.leftMode === 'hidden' || shellColumns.leftMode === 'none'
  const inspectorOverlay = inspectorVisible && shellColumns.inspectorMode === 'overlay'
  const inspectorFullOverlay = inspectorOverlay && liveViewportWidth < INSPECTOR_OVERLAY_FULL_BELOW

  const prevPanelVisibilityRef = useRef<{
    leftHidden: boolean
    inspectorVisible: boolean
    chatCollapsed: boolean
    leftPane: boolean
  } | null>(null)

  useLayoutEffect(() => {
    leftCanDockRef.current = shellColumns.leftCanDock
    inspectorOverlayRef.current = inspectorOverlay
    engine.attach(shellRef.current)
    engine.syncFromReact({
      leftPane,
      inspectorOpen: inspectorVisible,
      chatCollapsed,
      sidebarCollapsed,
      viewportWidth: liveViewportWidth,
    })

    const prev = prevPanelVisibilityRef.current
    prevPanelVisibilityRef.current = {
      leftHidden,
      inspectorVisible,
      chatCollapsed,
      leftPane,
    }
    if (
      prev &&
      !engine.isDragging() &&
      (prev.leftHidden !== leftHidden ||
        prev.inspectorVisible !== inspectorVisible ||
        prev.chatCollapsed !== chatCollapsed ||
        prev.leftPane !== leftPane)
    ) {
      engine.scheduleLayoutSettled()
    }
  })

  useEffect(() => {
    if (shellColumns.leftCanDock && leftDrawerOpen) setLeftDrawerOpen(false)
  }, [shellColumns.leftCanDock, leftDrawerOpen])

  useEffect(() => {
    if (leftDrawerOpenRef.current && shellColumns.leftMode === 'hidden') setLeftDrawerOpen(false)
  }, [locationPathname, shellColumns.leftMode])

  useEffect(() => {
    if (!leftDrawerOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || settingsOpen || searchOpen || configOpen) return
      if (leftDrawerOpenRef.current) {
        event.preventDefault()
        setLeftDrawerOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [leftDrawerOpen, settingsOpen, searchOpen, configOpen])

  useEffect(() => {
    const prev = lastPublishedLayoutRef.current
    if (prev && prev.left === shellColumns.left && prev.inspector === shellColumns.inspector) {
      return
    }
    lastPublishedLayoutRef.current = { left: shellColumns.left, inspector: shellColumns.inspector }
    emitAppEvent('biu:shell-sidebar-width', shellColumns.left)
    publishShellLayout({ left: shellColumns.left, inspector: shellColumns.inspector })
  }, [shellColumns.left, shellColumns.inspector])

  useEffect(() => {
    const toggle = () => {
      if (!leftCanDockRef.current) {
        if (leftDrawerOpenRef.current) setLeftDrawerOpen(false)
        else expandSidebar()
        return
      }
      if (sidebarCollapsedRef.current || engine.getState().sidebarWidth < SIDEBAR_LABEL_AT) expandSidebar()
      else collapseSidebar()
    }
    return onAppEvents(
      ['biu:toggle-shell-sidebar', 'biu:collapse-shell-sidebar', 'biu:expand-shell-sidebar'],
      (type) => {
        if (type === 'biu:toggle-shell-sidebar') toggle()
        else if (type === 'biu:collapse-shell-sidebar') collapseSidebar()
        else expandSidebar()
      },
    )
  }, [collapseSidebar, engine, expandSidebar])

  return {
    shellRef,
    sidebarWidth: engineState.sidebarWidth,
    leftDrawerOpen,
    inspectorWidth: engineState.inspectorWidth,
    shellColumns,
    sidebarNarrow,
    leftHidden,
    inspectorVisible,
    inspectorOverlay,
    inspectorFullOverlay,
    closeLeftDrawer,
    collapseSidebar,
    expandSidebar,
    onSidebarWidthChange,
    onSidebarWidthLive,
    closeWorkbench,
    toggleInspector,
    onInspectorWidthChange,
    onInspectorWidthLive,
  }
}
