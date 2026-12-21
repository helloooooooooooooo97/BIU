import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { bindHotkeys } from '@biu/biu-ui/hotkeys'
import type { SessionViewService } from '@biu/web-session-view'
import { emitAppEvent } from '@biu/web-client/app-events'
import { requestInspectorAction, shellColumnStartWidth } from '../chat-overlay.ts'
import {
  isInspectorPaneAbandoned,
  restoreInspectorDbPaths,
  snapshotInspectorDbPaths,
} from '../data-bridge.ts'
import { nextRepeatableTabId, slotTabId } from '../inspector-panels.ts'
import { sharedLayoutPhaseController } from '../shell-layout-engine.ts'
import { readLayout } from '../theme.ts'
import {
  WORKBENCH_CATALOG_TAB_ID,
  WORKBENCH_DIRECTORY_TAB_ID,
  paintLiveSplitLayout,
  writeStoredSplitTree,
  type WorkbenchLayoutStore,
} from '../workbench-layout-store.ts'
import {
  findLeaf,
  findLeafByTab,
  isSplitTree,
  listLeaves,
  setLeafActiveTab,
  setSplitRatio,
  updateLeaf,
  type SplitDirection,
  type SplitNode,
} from '../workbench-split-tree.ts'
import type { WorkbenchTabMeta } from '../workbench-stage-pane.tsx'

export interface UseWorkbenchActionsParams {
  open: boolean
  width: number
  onWidthChange: (width: number) => void
  onWidthLive?: (width: number) => void
  splitTree: SplitNode
  layoutStore: WorkbenchLayoutStore
  displayTabs: WorkbenchTabMeta[]
  focusTabId: string | undefined
  sessionView: SessionViewService
  pinnedRef: MutableRefObject<string[]>
  contextKeyRef: MutableRefObject<string>
}

export function useWorkbenchActions({
  open,
  width,
  onWidthChange,
  onWidthLive,
  splitTree,
  layoutStore,
  displayTabs,
  focusTabId,
  sessionView,
  pinnedRef,
  contextKeyRef,
}: UseWorkbenchActionsParams) {
  const dragRef = useRef<{ startX: number; startWidth: number; last: number } | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const onWidthChangeRef = useRef(onWidthChange)
  const onWidthLiveRef = useRef(onWidthLive)

  useLayoutEffect(() => {
    onWidthChangeRef.current = onWidthChange
    onWidthLiveRef.current = onWidthLive
  })

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  const startResizeDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault()
      dragCleanupRef.current?.()
      const visual = shellColumnStartWidth(event.currentTarget, 'inspector', width)
      dragRef.current = { startX: event.clientX, startWidth: visual, last: visual }
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
      const onMove = (moveEvent: PointerEvent) => {
        const drag = dragRef.current
        if (!drag) return
        const delta = readLayout() === 'default' ? drag.startX - moveEvent.clientX : moveEvent.clientX - drag.startX
        const next = drag.startWidth + delta
        drag.last = next
        if (onWidthLiveRef.current) onWidthLiveRef.current(next)
        else onWidthChangeRef.current(next)
      }
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp, true)
        window.removeEventListener('pointercancel', onUp, true)
        dragCleanupRef.current = null
        document.body.style.removeProperty('cursor')
        document.body.style.removeProperty('user-select')
      }
      const onUp = () => {
        const drag = dragRef.current
        if (!drag) return
        dragRef.current = null
        cleanup()
        if (onWidthLiveRef.current) onWidthChangeRef.current(drag.last)
      }
      dragCleanupRef.current = cleanup
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp, true)
      window.addEventListener('pointercancel', onUp, true)
    },
    [width],
  )

  const tabActionsRef = useRef<{ setTab: (id: string) => void; close: (id: string) => void }>({
    setTab: () => undefined,
    close: () => undefined,
  })
  const tabHandlersRef = useRef(new Map<string, { onActivate: () => void; onClose: () => void }>())
  const getTabHandlers = useCallback((id: string) => {
    let hit = tabHandlersRef.current.get(id)
    if (!hit) {
      hit = {
        onActivate: () => tabActionsRef.current.setTab(id),
        onClose: () => tabActionsRef.current.close(id),
      }
      tabHandlersRef.current.set(id, hit)
    }
    return hit
  }, [])

  const addCatalogTab = useCallback(
    (targetLeafId?: string) => {
      const leafId = targetLeafId ?? layoutStore.getState().focusedLeafId
      const instanceId = nextRepeatableTabId(WORKBENCH_CATALOG_TAB_ID)
      layoutStore.getState().addCatalogTab(leafId, instanceId, isInspectorPaneAbandoned, WORKBENCH_CATALOG_TAB_ID)
    },
    [layoutStore],
  )

  const openDirectory = useCallback(
    (opts?: { newTab?: boolean; split?: 'right' }, targetLeafId?: string) => {
      const curState = layoutStore.getState()
      const resolvedLeafId = targetLeafId ?? curState.focusedLeafId
      const targetLeaf = findLeaf(curState.splitTree, resolvedLeafId) ?? listLeaves(curState.splitTree)[0]!

      if (opts?.split === 'right') {
        const nextId = nextRepeatableTabId(WORKBENCH_DIRECTORY_TAB_ID)
        curState.openOrActivateTab(targetLeaf.id, nextId, 'right', WORKBENCH_CATALOG_TAB_ID)
        return
      }

      if (!opts?.newTab) {
        const existingDir = targetLeaf.opened.find((id) => slotTabId(id) === WORKBENCH_DIRECTORY_TAB_ID)
        if (existingDir) {
          curState.setTabInLeaf(targetLeaf.id, existingDir)
          return
        }
      }

      const nextId = nextRepeatableTabId(WORKBENCH_DIRECTORY_TAB_ID)
      // 打开数据目录时绝不关闭或替换主页标签页，始终保留主页并新增激活数据目录标签
      const liveLeafOpened = targetLeaf.opened.filter((id) => !isInspectorPaneAbandoned(id))
      const baseOpened =
        liveLeafOpened.length === 0 && !isSplitTree(curState.splitTree) ? [WORKBENCH_CATALOG_TAB_ID] : liveLeafOpened
      const nextTree = updateLeaf(curState.splitTree, targetLeaf.id, (leaf) => ({
        ...leaf,
        opened: baseOpened.includes(nextId) ? baseOpened : [...baseOpened, nextId],
        activeTab: nextId,
      }))
      curState.commitTree(nextTree, targetLeaf.id)
    },
    [layoutStore],
  )

  const pickOffer = useCallback(
    (item: WorkbenchTabMeta, opts?: { newTab?: boolean; split?: 'right' }, targetLeafId?: string) => {
      if (item.action) {
        requestInspectorAction(item.action)
        return
      }
      const curState = layoutStore.getState()
      const resolvedLeafId = targetLeafId ?? curState.focusedLeafId
      const targetLeaf = findLeaf(curState.splitTree, resolvedLeafId) ?? listLeaves(curState.splitTree)[0]!
      const activeDirectoryId =
        slotTabId(targetLeaf.activeTab) === WORKBENCH_DIRECTORY_TAB_ID ? targetLeaf.activeTab : ''
      const activeDirectoryPinned = Boolean(activeDirectoryId && curState.pinned.includes(activeDirectoryId))
      const nextId = item.repeatable ? nextRepeatableTabId(item.id) : item.id

      if (opts?.split === 'right') {
        curState.openOrActivateTab(targetLeaf.id, nextId, 'right', WORKBENCH_CATALOG_TAB_ID)
        return
      }

      // 打开其他标签页时绝不关闭或替换首页；仅当当前停留在未固定的数据目录页且非新标签打开时才允许原地替换目录页
      if (opts?.newTab || !activeDirectoryId || activeDirectoryPinned) {
        const existingOwner = findLeafByTab(curState.splitTree, nextId)
        if (existingOwner) {
          curState.setTabInLeaf(existingOwner.id, nextId)
          return
        }
        const liveLeafOpened = targetLeaf.opened.filter((id) => !isInspectorPaneAbandoned(id))
        const baseOpened =
          liveLeafOpened.length === 0 && !isSplitTree(curState.splitTree) ? [WORKBENCH_CATALOG_TAB_ID] : liveLeafOpened
        const nextTree = updateLeaf(curState.splitTree, targetLeaf.id, (leaf) => ({
          ...leaf,
          opened: baseOpened.includes(nextId) ? baseOpened : [...baseOpened, nextId],
          activeTab: nextId,
        }))
        curState.commitTree(nextTree, targetLeaf.id)
        return
      }

      const existingOwner = findLeafByTab(curState.splitTree, nextId)
      if (existingOwner) {
        let nextTree = setLeafActiveTab(curState.splitTree, existingOwner.id, nextId)
        if (targetLeaf.opened.includes(activeDirectoryId)) {
          const closed = curState.closeTab(activeDirectoryId, { silent: true })
          if (closed) {
            nextTree = setLeafActiveTab(closed.snapshot.tree, existingOwner.id, nextId)
          }
        }
        curState.commitTree(nextTree, existingOwner.id)
        return
      }

      if (targetLeaf.opened.includes(activeDirectoryId)) {
        curState.replaceTabInLeaf(targetLeaf.id, activeDirectoryId, nextId)
      } else {
        curState.openOrActivateTab(targetLeaf.id, nextId, undefined, WORKBENCH_CATALOG_TAB_ID, {
          preserveEmptyHome: true,
        })
      }
    },
    [layoutStore],
  )

  const cloneTabForSplit = useCallback(
    (sourceTabId: string): string => {
      if (!sourceTabId || slotTabId(sourceTabId) === WORKBENCH_CATALOG_TAB_ID) {
        return nextRepeatableTabId(WORKBENCH_CATALOG_TAB_ID)
      }
      if (slotTabId(sourceTabId) === WORKBENCH_DIRECTORY_TAB_ID) {
        return nextRepeatableTabId(WORKBENCH_DIRECTORY_TAB_ID)
      }
      const baseId = slotTabId(sourceTabId)
      const meta = displayTabs.find((item) => item.id === baseId)
      if (meta?.repeatable) {
        const cloneId = nextRepeatableTabId(baseId)
        const paths = snapshotInspectorDbPaths()
        const currentPath = paths[sourceTabId]
        if (currentPath) {
          restoreInspectorDbPaths({ ...paths, [cloneId]: currentPath })
        }
        return cloneId
      }
      return nextRepeatableTabId(WORKBENCH_CATALOG_TAB_ID)
    },
    [displayTabs],
  )

  const splitLeafDuplicate = useCallback(
    (leafId: string, direction: SplitDirection, explicitTabId?: string) => {
      const curState = layoutStore.getState()
      const leaf = findLeaf(curState.splitTree, leafId) ?? listLeaves(curState.splitTree)[0]!
      const cloneId = cloneTabForSplit(explicitTabId ?? leaf.activeTab)
      curState.splitLeafWithClone(leaf.id, direction, cloneId, WORKBENCH_CATALOG_TAB_ID)
    },
    [cloneTabForSplit, layoutStore],
  )

  const notifyClosedTabs = useCallback(
    (removed: string[], emitWorkbenchEvent = false) => {
      for (const id of removed) {
        if (slotTabId(id) === focusTabId) sessionView.clearInspectCall()
        tabHandlersRef.current.delete(id)
        queueMicrotask(() => {
          emitAppEvent('biu:inspector-pane-closed', id)
          if (emitWorkbenchEvent) emitAppEvent('biu:workbench-pane-closed', id)
        })
      }
    },
    [focusTabId, sessionView],
  )

  const closeOpenedTab = useCallback(
    (id: string) => {
      if (pinnedRef.current.includes(id)) return
      const res = layoutStore.getState().closeTab(id)
      if (res) notifyClosedTabs(res.removed, true)
    },
    [layoutStore, notifyClosedTabs, pinnedRef],
  )

  const closeOtherTabsInLeaf = useCallback(
    (leafId: string, keepTabId: string) => {
      const res = layoutStore.getState().closeOtherTabsInLeaf(leafId, keepTabId)
      if (res) notifyClosedTabs(res.removed)
    },
    [layoutStore, notifyClosedTabs],
  )

  const closeTabsToRightInLeaf = useCallback(
    (leafId: string, pivotTabId: string) => {
      const res = layoutStore.getState().closeTabsToRightInLeaf(leafId, pivotTabId)
      if (res) notifyClosedTabs(res.removed)
    },
    [layoutStore, notifyClosedTabs],
  )

  const closeSplitLeaf = useCallback(
    (leafId: string) => {
      const result = layoutStore.getState().closeLeaf(leafId)
      notifyClosedTabs(result.removedTabs)
    },
    [layoutStore, notifyClosedTabs],
  )

  const duplicateTabInLeaf = useCallback(
    (leafId: string, tabId: string) => {
      layoutStore.getState().duplicateTabInLeaf(leafId, tabId, cloneTabForSplit(tabId))
    },
    [cloneTabForSplit, layoutStore],
  )

  useLayoutEffect(() => {
    tabActionsRef.current.setTab = (id) => layoutStore.getState().setTab(id)
    tabActionsRef.current.close = closeOpenedTab
  }, [closeOpenedTab, layoutStore])

  const splitStageRef = useRef<HTMLDivElement>(null)
  const liveSplitTreeRef = useRef<SplitNode>(splitTree)

  useEffect(() => {
    return () => {
      if (sharedLayoutPhaseController.isKindActive('split')) {
        sharedLayoutPhaseController.end('split', splitStageRef.current)
      }
    }
  }, [])

  const handleSplitRatioChange = useCallback(
    (branchId: string, ratio: number) => {
      const nextTree = layoutStore.getState().setSplitRatio(branchId, ratio)
      if (!nextTree) return
      layoutStore.getState().commitTree(nextTree, layoutStore.getState().focusedLeafId, {
        emitOpened: false,
        persist: true,
      })
      sharedLayoutPhaseController.scheduleLayoutSettled()
    },
    [layoutStore],
  )

  const handleSplitResizeStart = useCallback(() => {
    liveSplitTreeRef.current = layoutStore.getState().splitTree
    sharedLayoutPhaseController.begin('split', splitStageRef.current)
  }, [layoutStore])

  const handleSplitRatioLive = useCallback((branchId: string, ratio: number) => {
    const nextTree = setSplitRatio(liveSplitTreeRef.current, branchId, ratio)
    if (nextTree === liveSplitTreeRef.current) return
    liveSplitTreeRef.current = nextTree
    paintLiveSplitLayout(splitStageRef.current, nextTree)
  }, [])

  const handleSplitResizeEnd = useCallback(
    (branchId?: string, ratio?: number) => {
      let nextTree = liveSplitTreeRef.current
      if (branchId && typeof ratio === 'number' && Number.isFinite(ratio)) {
        nextTree = setSplitRatio(nextTree, branchId, ratio)
        liveSplitTreeRef.current = nextTree
      }
      layoutStore.getState().commitTree(nextTree, layoutStore.getState().focusedLeafId, {
        emitOpened: false,
        persist: true,
      })
      writeStoredSplitTree(contextKeyRef.current, nextTree)
      if (!sharedLayoutPhaseController.end('split', splitStageRef.current)) {
        sharedLayoutPhaseController.scheduleLayoutSettled()
      }
    },
    [contextKeyRef, layoutStore],
  )

  // 快捷键：Cmd+\ 向右拆分，Cmd+Shift+\ 向下拆分
  useEffect(() => {
    if (!open) return
    const splitColumn = (event: KeyboardEvent) => {
      event.preventDefault()
      splitLeafDuplicate(layoutStore.getState().focusedLeafId, 'column')
    }
    return bindHotkeys(
      window,
      {
        'Mod+\\': (event) => {
          event.preventDefault()
          splitLeafDuplicate(layoutStore.getState().focusedLeafId, 'row')
        },
        'Mod+Shift+\\': splitColumn,
        'Mod+Shift+|': splitColumn,
      },
      { ignoreRepeat: false },
    )
  }, [layoutStore, open, splitLeafDuplicate])

  return {
    splitStageRef,
    startResizeDrag,
    getTabHandlers,
    addCatalogTab,
    openDirectory,
    pickOffer,
    splitLeafDuplicate,
    closeOpenedTab,
    closeOtherTabsInLeaf,
    closeTabsToRightInLeaf,
    closeSplitLeaf,
    duplicateTabInLeaf,
    notifyClosedTabs,
    handleSplitRatioChange,
    handleSplitResizeStart,
    handleSplitRatioLive,
    handleSplitResizeEnd,
  }
}
