import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { emitAppEvent, onAppEvents } from '@biu/web-client/app-events'
import { getSidebarPersist, setSidebarPersist, SIDEBAR_PERSIST } from '@biu/web-session-view'
import {
  allocateShellColumns,
  applyShellColumnCssVars,
  clampSidebarWidth,
  commitShellLayoutSnap,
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
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => getSidebarPersist(SIDEBAR_PERSIST.collapsed) === '1')
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const n = Number(getSidebarPersist(SIDEBAR_PERSIST.width))
    if (Number.isFinite(n) && n >= SIDEBAR_MIN && n <= SIDEBAR_MAX) return n
    return SIDEBAR_DEFAULT
  })
  const lastWideSidebar = useRef(sidebarWidth >= SIDEBAR_LABEL_AT ? sidebarWidth : SIDEBAR_MAX)
  const sidebarCollapsedRef = useRef(sidebarCollapsed)
  const sidebarWidthRef = useRef(sidebarWidth)
  const [leftDrawerOpen, setLeftDrawerOpen] = useState(false)
  const leftDrawerOpenRef = useRef(leftDrawerOpen)
  const leftCanDockRef = useRef(true)
  const inspectorOverlayRef = useRef(false)
  const endColumnResizeRef = useRef<(patch?: { sidebar?: number; inspector?: number }) => void>(() => {})
  const applyInspectorRef = useRef<(next: boolean, opts?: { resetChat?: boolean }) => void>(() => {})
  const paintLiveLayoutRef = useRef<
    (patch: { inspectorOpen?: boolean; sidebarCollapsed?: boolean; sidebarWidth?: number }) => void
  >(() => {})

  useLayoutEffect(() => {
    sidebarCollapsedRef.current = sidebarCollapsed
    sidebarWidthRef.current = sidebarWidth
    leftDrawerOpenRef.current = leftDrawerOpen
  })

  const closeLeftDrawer = useCallback(() => {
    setLeftDrawerOpen(false)
  }, [])

  const persistSidebar = useCallback((width: number, collapsed: boolean) => {
    if (collapsed) {
      paintLiveLayoutRef.current({ sidebarCollapsed: true })
      setSidebarCollapsed(true)
      setSidebarPersist(SIDEBAR_PERSIST.collapsed, '1')
      return
    }
    const next = clampSidebarWidth(width)
    if (next === 0) {
      paintLiveLayoutRef.current({ sidebarCollapsed: true })
      setSidebarCollapsed(true)
      setSidebarPersist(SIDEBAR_PERSIST.collapsed, '1')
      return
    }
    setSidebarWidth(next)
    setSidebarCollapsed(false)
    paintLiveLayoutRef.current({ sidebarCollapsed: false, sidebarWidth: next })
    if (next >= SIDEBAR_LABEL_AT) lastWideSidebar.current = next
    setSidebarPersist(SIDEBAR_PERSIST.width, String(next))
    setSidebarPersist(SIDEBAR_PERSIST.collapsed, '0')
  }, [])

  const collapseSidebar = useCallback(() => {
    if (leftDrawerOpenRef.current) {
      setLeftDrawerOpen(false)
      return
    }
    paintLiveLayoutRef.current({ sidebarCollapsed: true })
    setSidebarCollapsed(true)
    setSidebarPersist(SIDEBAR_PERSIST.collapsed, '1')
  }, [])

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
    persistSidebar(Math.max(SIDEBAR_LABEL_AT, lastWideSidebar.current, sidebarWidthRef.current), false)
  }, [persistSidebar])

  const onSidebarWidthChange = useCallback((width: number) => {
    endColumnResizeRef.current({ sidebar: width })
  }, [])

  const [inspectorWidth, setInspectorWidth] = useState(() => {
    const n = Number(getSidebarPersist(SIDEBAR_PERSIST.inspectorWidth))
    if (Number.isFinite(n) && n >= INSPECTOR_MIN && n <= INSPECTOR_MAX) return n
    return INSPECTOR_DEFAULT
  })
  const layoutSnap = useRef({
    leftPane: true,
    inspectorVisible: inspectorOpen,
    inspectorWidth,
    sidebarWidth,
    sidebarCollapsed,
  })
  const [columnResizing, setColumnResizing] = useState(false)
  const [windowResizing, setWindowResizing] = useState(false)
  const shellRef = useRef<HTMLDivElement>(null)
  const columnResizingRef = useRef(false)
  const columnDragAxisRef = useRef<'sidebar' | 'inspector' | null>(null)
  const inspectorOpenRef = useRef(inspectorOpen)

  useLayoutEffect(() => {
    inspectorOpenRef.current = inspectorOpen
  })

  const applyInspector = useCallback(
    (next: boolean) => {
      if (next && !leftCanDockRef.current) setLeftDrawerOpen(false)
      if (!next) applyChatCollapsed(false)
      inspectorOpenRef.current = next
      paintLiveLayoutRef.current({ inspectorOpen: next })
      onSetInspectorOpen(next)
      setSidebarPersist(SIDEBAR_PERSIST.inspectorOpen, next ? '1' : '0')
    },
    [applyChatCollapsed, onSetInspectorOpen],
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

  const persistInspectorWidth = useCallback((width: number) => {
    const next = Math.min(INSPECTOR_MAX, Math.max(INSPECTOR_MIN, Math.round(width)))
    layoutSnap.current = commitShellLayoutSnap(layoutSnap.current, { inspectorWidth: next })
    setInspectorWidth(next)
    setSidebarPersist(SIDEBAR_PERSIST.inspectorWidth, String(next))
  }, [])

  const onInspectorWidthChange = useCallback((width: number) => {
    endColumnResizeRef.current({ inspector: width })
  }, [])

  useEffect(() => {
    return onAppEvents(['biu:inspector-width', 'biu:workbench-width'], (_type, detail) => {
      if (typeof detail === 'number' && Number.isFinite(detail)) persistInspectorWidth(detail)
    })
  }, [persistInspectorWidth])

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

  const sidebarCol = sidebarColumnWidth(sidebarCollapsed, sidebarWidth)
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window === 'undefined' ? 1440 : window.innerWidth,
  )

  useEffect(() => {
    let timer = 0
    let raf = 0
    const applyWidth = () => {
      raf = 0
      const next = window.innerWidth
      setViewportWidth((prev) => (prev === next ? prev : next))
    }
    const sync = () => {
      shellRef.current?.classList.add('is-window-resizing')
      setWindowResizing((prev) => prev || true)
      if (!raf) raf = window.requestAnimationFrame(applyWidth)
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        shellRef.current?.classList.remove('is-window-resizing')
        setWindowResizing(false)
      }, 160)
    }
    applyWidth()
    window.addEventListener('resize', sync)
    return () => {
      window.clearTimeout(timer)
      if (raf) window.cancelAnimationFrame(raf)
      window.removeEventListener('resize', sync)
    }
  }, [])

  const inspectorVisible = inspectorOpen
  const chatCollapsedRef = useRef(chatCollapsed)
  const shellColumns = allocateShellColumns({
    viewportWidth,
    leftPane,
    leftWidth: leftPane ? sidebarCol : undefined,
    inspectorOpen: inspectorVisible,
    inspectorWidth,
    chatCollapsed,
  })
  const sidebarNarrow = shellColumns.leftMode === 'rail'
  const leftHidden = shellColumns.leftMode === 'hidden' || shellColumns.leftMode === 'none'
  const inspectorOverlay = inspectorVisible && shellColumns.inspectorMode === 'overlay'
  const inspectorFullOverlay = inspectorOverlay && viewportWidth < INSPECTOR_OVERLAY_FULL_BELOW
  const paintedCols = useRef({ left: shellColumns.left, inspector: shellColumns.inspector, center: shellColumns.center })

  useLayoutEffect(() => {
    chatCollapsedRef.current = chatCollapsed
    leftCanDockRef.current = shellColumns.leftCanDock
    inspectorOverlayRef.current = inspectorOverlay
    layoutSnap.current.leftPane = leftPane
    if (!columnResizing) {
      paintedCols.current = { left: shellColumns.left, inspector: shellColumns.inspector, center: shellColumns.center }
    } else {
      applyShellColumnCssVars(shellRef.current, paintedCols.current)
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

  const dragPaintRaf = useRef(0)
  const dragPaintPending = useRef<{ sidebar?: number; inspector?: number }>({})
  const applyPendingColumnDrag = useCallback((patch?: { sidebar?: number; inspector?: number }) => {
    if (patch) Object.assign(dragPaintPending.current, patch)
    const pending = dragPaintPending.current
    const hasPending = pending.sidebar != null || pending.inspector != null
    dragPaintPending.current = {}
    if (!hasPending) return paintedCols.current
    const snap = layoutSnap.current
    const cols = allocateShellColumns({
      viewportWidth: window.innerWidth,
      leftPane: snap.leftPane,
      leftWidth: snap.leftPane
        ? (pending.sidebar ?? sidebarColumnWidth(snap.sidebarCollapsed, snap.sidebarWidth))
        : undefined,
      inspectorOpen: snap.inspectorVisible,
      inspectorWidth: pending.inspector ?? snap.inspectorWidth,
      chatCollapsed: chatCollapsedRef.current,
    })
    paintedCols.current = { left: cols.left, inspector: cols.inspector, center: cols.center }
    applyShellColumnCssVars(shellRef.current, cols)
    if (pending.sidebar != null) {
      const wantCollapsed = !cols.leftAutoCollapsed && cols.left <= 0
      if (wantCollapsed !== sidebarCollapsedRef.current) {
        sidebarCollapsedRef.current = wantCollapsed
        layoutSnap.current.sidebarCollapsed = wantCollapsed
        setSidebarCollapsed(wantCollapsed)
      }
    }
    return paintedCols.current
  }, [])

  const flushColumnDrag = useCallback(
    (patch?: { sidebar?: number; inspector?: number }) => {
      if (dragPaintRaf.current) {
        window.cancelAnimationFrame(dragPaintRaf.current)
        dragPaintRaf.current = 0
      }
      return applyPendingColumnDrag(patch)
    },
    [applyPendingColumnDrag],
  )

  const endColumnResize = useCallback(
    (patch?: { sidebar?: number; inspector?: number }) => {
      const axis = columnDragAxisRef.current
      const cols = flushColumnDrag(patch)
      if (patch?.sidebar != null || axis === 'sidebar') {
        persistSidebar(
          cols.left < SIDEBAR_MIN ? sidebarWidthRef.current : cols.left,
          cols.left < SIDEBAR_MIN,
        )
      }
      if (patch?.inspector != null || axis === 'inspector') {
        persistInspectorWidth(cols.inspector)
      }
      columnDragAxisRef.current = null
      columnResizingRef.current = false
      shellRef.current?.classList.remove('is-resizing')
      setColumnResizing(false)
      emitAppEvent('biu:split-resize-end')
    },
    [flushColumnDrag, persistInspectorWidth, persistSidebar],
  )

  useLayoutEffect(() => {
    endColumnResizeRef.current = endColumnResize
  })

  const paintLiveLayout = useCallback(
    (patch: { inspectorOpen?: boolean; sidebarCollapsed?: boolean; sidebarWidth?: number }) => {
      const snap = commitShellLayoutSnap(layoutSnap.current, patch)
      layoutSnap.current = snap
      const cols = allocateShellColumns({
        viewportWidth: window.innerWidth,
        leftPane: snap.leftPane,
        leftWidth: snap.leftPane ? sidebarColumnWidth(snap.sidebarCollapsed, snap.sidebarWidth) : undefined,
        inspectorOpen: snap.inspectorVisible,
        inspectorWidth: snap.inspectorWidth,
        chatCollapsed: chatCollapsedRef.current,
      })
      paintedCols.current = { left: cols.left, inspector: cols.inspector, center: cols.center }
      applyShellColumnCssVars(shellRef.current, cols)
      publishShellLayout(cols)
    },
    [],
  )

  useLayoutEffect(() => {
    paintLiveLayoutRef.current = paintLiveLayout
  })

  const paintColumnDrag = useCallback(
    (patch: { sidebar?: number; inspector?: number }) => {
      Object.assign(dragPaintPending.current, patch)
      if (dragPaintRaf.current) return
      dragPaintRaf.current = window.requestAnimationFrame(() => {
        dragPaintRaf.current = 0
        applyPendingColumnDrag()
      })
    },
    [applyPendingColumnDrag],
  )

  useEffect(() => {
    const onDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (target.closest('.sidebar-resize')) {
        if (target.closest('.app-side-bar.is-narrow')) return
        columnDragAxisRef.current = 'sidebar'
        columnResizingRef.current = true
        shellRef.current?.classList.add('is-resizing')
        setColumnResizing(true)
        return
      }
      if (target.closest('.inspector-resize')) {
        columnDragAxisRef.current = 'inspector'
        columnResizingRef.current = true
        shellRef.current?.classList.add('is-resizing')
        setColumnResizing(true)
      }
    }
    const onUp = () => {
      if (!columnResizingRef.current && !columnDragAxisRef.current) return
      endColumnResizeRef.current()
    }
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [])

  const onSidebarWidthLive = useCallback((width: number) => paintColumnDrag({ sidebar: width }), [paintColumnDrag])
  const onInspectorWidthLive = useCallback((width: number) => paintColumnDrag({ inspector: width }), [paintColumnDrag])

  useEffect(() => {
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
      if (sidebarCollapsedRef.current || sidebarWidthRef.current < SIDEBAR_LABEL_AT) expandSidebar()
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
  }, [collapseSidebar, expandSidebar])

  return {
    shellRef,
    sidebarWidth,
    leftDrawerOpen,
    inspectorWidth,
    columnResizing,
    windowResizing,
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
