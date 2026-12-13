import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { parseFsdbChange } from '@biu/type-file-system'
import { getSidebarPersist, setSidebarPersist, SIDEBAR_PERSIST } from '@biu/web-session-view'
import type { DataScope } from '../catalog-views.ts'
import { savedViewRecordPath } from '../paths.ts'
import { PAGES_COLLECTION_PATH } from './database-path.ts'
import { readJson } from './db-client.ts'
import {
  FSDB_CHANGE_EVENT,
  FSDB_LIST_READY_EVENT,
  INSPECTOR_CLOSE_EVENT,
  INSPECTOR_OPEN_EVENT,
  PICK_MODE_EVENT,
  SHELL_LAYOUT_EVENT,
  SHELL_SIDEBAR_WIDTH_EVENT,
  TOGGLE_SHELL_SIDEBAR_EVENT,
  emitFsdbEvent,
} from './fsdb-events.ts'
import { isElementInInactivePane, observePaneActive } from './inspector-pane-cost.ts'
import { getWorkspaceProfile } from './page-width.ts'
import { markPaintedListReady, normalizeRecordEmoji } from './sidebar-preview.ts'
import type { StaticCollectionSource } from './static-collection.ts'
import { loadTags, pullTags, subscribeTags } from './tag-catalog.ts'
import { rememberViewEmoji } from './view-storage.ts'
import { registerWorkspaceCache } from './workspace-client-store.ts'

let cachedLocalData: boolean | null = null
registerWorkspaceCache('browser-local-data', () => {
  cachedLocalData = null
})

export interface UseBrowserShellChromeOptions {
  moduleId?: string
  collectionPath: string
  nested: boolean
  sheet: boolean
  routeScope: DataScope | null
  routeRecordId: string | null
  staticSource?: StaticCollectionSource
  staticSourceRef: RefObject<StaticCollectionSource | undefined>
  activeViewId: string | null
  activeViewName?: string
  activeViewEmoji?: string
  title: string
  searchOpen: boolean
  searchInputRef: RefObject<HTMLInputElement | null>
  pickedIdsLength: number
  setBulkMenuOpen: Dispatch<SetStateAction<boolean>>
  setPickMode: Dispatch<SetStateAction<boolean>>
  setNotice: (notice: string) => void
  pageRef: RefObject<HTMLDivElement | null>
  listReadySent: RefObject<boolean>
  detailId: string | null
  onViewCaptionChange?: (caption: { label: string; emoji?: string }) => void
}

/**
 * 无头外壳与视图外观控制器：
 * 管理侧栏/检查器联动状态、本地/云端数据位置、标签目录订阅、pick 模式、
 * 视图封面/emoji 与标题同步、历史弹窗与 toast 通知。
 */
export function useBrowserShellChrome(opts: UseBrowserShellChromeOptions) {
  const {
    moduleId,
    collectionPath,
    nested,
    sheet,
    routeScope,
    routeRecordId,
    staticSource,
    staticSourceRef,
    activeViewId,
    activeViewName,
    activeViewEmoji,
    title,
    searchOpen,
    searchInputRef,
    pickedIdsLength,
    setBulkMenuOpen,
    setPickMode,
    setNotice,
    pageRef,
    listReadySent,
    detailId,
    onViewCaptionChange,
  } = opts

  const [localData, setLocalData] = useState(() => cachedLocalData === true)
  const [localKnown, setLocalKnown] = useState(() => cachedLocalData != null)
  const [createScope, setCreateScope] = useState<'personal' | 'workspace' | 'shared' | 'local'>(
    routeScope === 'workspace' ? 'workspace' : routeScope === 'shared' ? 'shared' : 'personal',
  )
  const [createTypePath, setCreateTypePath] = useState(PAGES_COLLECTION_PATH)
  const [tagCatalog, setTagCatalog] = useState(() => loadTags())
  const [viewsOpen, setViewsOpen] = useState(
    () => getSidebarPersist(SIDEBAR_PERSIST.viewsOpen(moduleId || collectionPath)) !== '0',
  )
  const [sidebarGone, setSidebarGone] = useState(false)
  const [inspectorOpen, setInspectorOpen] = useState(() => getSidebarPersist(SIDEBAR_PERSIST.inspectorOpen) === '1')
  const [viewBanner, setViewBanner] = useState<unknown>(null)
  const [viewEmoji, setViewEmoji] = useState<string>('')
  const [historyOpen, setHistoryOpen] = useState(false)
  const noticeTimer = useRef<number>(0)

  useEffect(() => {
    if (staticSourceRef.current) return
    let live = true
    void getWorkspaceProfile()
      .then((body) => {
        if (!live) return
        const device = body?.dataLocation === 'device' || body?.localData === true
        cachedLocalData = device
        setLocalKnown(true)
        setLocalData(device)
        if (device) setCreateScope((current) => (current === 'shared' ? 'shared' : 'personal'))
        else setCreateScope((current) => (current === 'local' ? 'personal' : current))
      })
      .catch(() => {
        if (live) setLocalKnown(true)
      })
    return () => {
      live = false
    }
  }, [staticSourceRef])

  function toggleViewsOpen() {
    if (!nested) {
      emitAppEvent(TOGGLE_SHELL_SIDEBAR_EVENT)
      return
    }
    setViewsOpen((prev) => {
      const next = !prev
      setSidebarPersist(SIDEBAR_PERSIST.viewsOpen(moduleId || collectionPath), next ? '1' : '0')
      return next
    })
  }

  useEffect(() => {
    if (nested) return
    function applyLayout(left: number, inspector: number) {
      setViewsOpen(left > 0)
      setSidebarGone(left <= 0)
      setInspectorOpen(inspector > 0)
    }
    const offLayout = onAppEvent(SHELL_LAYOUT_EVENT, (detail) => {
      const left = Number((detail as { left?: unknown } | undefined)?.left)
      const inspector = Number((detail as { inspector?: unknown } | undefined)?.inspector)
      if (!Number.isFinite(left) || !Number.isFinite(inspector)) return
      applyLayout(left, inspector)
    })
    const offWidth = onAppEvent(SHELL_SIDEBAR_WIDTH_EVENT, (detail) => {
      if (typeof detail !== 'number' || !Number.isFinite(detail)) return
      setViewsOpen(detail > 0)
      setSidebarGone(detail <= 0)
    })
    const offOpen = onAppEvent(INSPECTOR_OPEN_EVENT, () => setInspectorOpen(true))
    const offClose = onAppEvent(INSPECTOR_CLOSE_EVENT, () => setInspectorOpen(false))
    const shell = document.querySelector('[data-testid="app-shell"]')
    if (shell instanceof HTMLElement) {
      const styles = getComputedStyle(shell)
      const left = Number.parseFloat(styles.getPropertyValue('--sidebar-col'))
      const inspector = Number.parseFloat(styles.getPropertyValue('--inspector-width'))
      if (Number.isFinite(left) && Number.isFinite(inspector)) applyLayout(left, inspector)
    }
    return () => {
      offLayout()
      offWidth()
      offOpen()
      offClose()
    }
  }, [nested])

  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus({ preventScroll: true })
  }, [searchInputRef, searchOpen])

  useEffect(() => {
    if (!pickedIdsLength) setBulkMenuOpen(false)
  }, [pickedIdsLength, setBulkMenuOpen])

  useEffect(() => {
    if (routeRecordId || staticSource) return
    void pullTags()
  }, [collectionPath, routeRecordId, staticSource])

  useEffect(() => subscribeTags(undefined, () => setTagCatalog(loadTags())), [])

  useEffect(
    () =>
      onAppEvent(PICK_MODE_EVENT, (detail) => {
        setPickMode(Boolean((detail as { picking?: boolean } | undefined)?.picking))
      }),
    [setPickMode],
  )

  useLayoutEffect(() => {
    if (!listReadySent.current) return
    const page = pageRef.current
    if (!page || page.getAttribute('data-list-ready') === '1') return
    page.setAttribute('data-list-ready', '1')
    markPaintedListReady()
    emitFsdbEvent(FSDB_LIST_READY_EVENT)
  })

  useEffect(() => {
    if (sheet || !activeViewId) {
      setViewBanner(null)
      setViewEmoji('')
      return
    }
    const path = savedViewRecordPath(collectionPath, activeViewId)
    if (!path) {
      setViewBanner(null)
      setViewEmoji('')
      return
    }
    let cancelled = false
    const load = (clear = false) => {
      if (clear) {
        setViewBanner(null)
        setViewEmoji('')
      }
      void readJson<{ value?: { banner?: unknown; emoji?: unknown } }>(
        `/api/db/read?path=${encodeURIComponent(path)}&columns=banner,emoji&includeSchema=0`,
        undefined,
        { fresh: true },
      )
        .then((data) => {
          if (cancelled) return
          const loadedEmoji = normalizeRecordEmoji(data.value?.emoji)
          setViewBanner(data.value?.banner ?? null)
          setViewEmoji(loadedEmoji)
          rememberViewEmoji(collectionPath, activeViewId, loadedEmoji)
        })
        .catch(() => {
          if (cancelled || !clear) return
          setViewBanner(null)
          setViewEmoji('')
        })
    }
    load(true)
    let dirtyWhileHidden = false
    const offChange = onAppEvent(FSDB_CHANGE_EVENT, (_detail, event) => {
      const change = parseFsdbChange(event)
      if (change.scope !== 'content' || (change.path && change.path !== path)) return
      if (isElementInInactivePane(pageRef.current)) {
        dirtyWhileHidden = true
        return
      }
      load(false)
    })
    const stopPaneActive = observePaneActive(pageRef.current, () => {
      if (!dirtyWhileHidden) return
      dirtyWhileHidden = false
      load(false)
    })
    return () => {
      cancelled = true
      stopPaneActive()
      offChange()
    }
  }, [activeViewId, collectionPath, pageRef, sheet])

  const liveViewLabel = activeViewName?.trim() || title
  const liveViewEmoji = viewEmoji || activeViewEmoji || ''
  useEffect(() => {
    onViewCaptionChange?.({ label: liveViewLabel, emoji: liveViewEmoji || undefined })
  }, [liveViewEmoji, liveViewLabel, onViewCaptionChange])

  useEffect(() => {
    setHistoryOpen(false)
  }, [collectionPath, detailId])

  useEffect(() => () => window.clearTimeout(noticeTimer.current), [])

  const flashNotice = (message: string, durationMs = 2400) => {
    if (!message) return
    setNotice(message)
    window.clearTimeout(noticeTimer.current)
    noticeTimer.current = window.setTimeout(() => setNotice(''), durationMs)
  }

  return {
    localData,
    localKnown,
    createScope,
    setCreateScope,
    createTypePath,
    setCreateTypePath,
    tagCatalog,
    viewsOpen,
    sidebarGone,
    inspectorOpen,
    toggleViewsOpen,
    viewBanner,
    setViewBanner,
    viewEmoji,
    setViewEmoji,
    historyOpen,
    setHistoryOpen,
    flashNotice,
  }
}
