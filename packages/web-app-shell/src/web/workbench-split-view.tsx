import { useEffect, useRef, useState, type RefObject } from 'react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { getPagePrefs, LayoutPrefsMenu } from './data-bridge.ts'
import {
  ArrowsPointingInIcon,
  BookmarkIcon,
  BookmarkSlashIcon,
  ChatBubbleLeftRightIcon,
  EllipsisHorizontalIcon,
  Square2StackIcon,
  ViewColumnsIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import {
  clampSplitRatio,
  DEFAULT_SPLIT_RATIO,
  type PaneDropZone,
  type SplitDirection,
  type SplitDividerLayout,
} from './workbench-split-tree.ts'

export function SplitRightIcon({ className = 'size-4' }: { className?: string }) {
  return <ViewColumnsIcon aria-hidden className={className} />
}

export function SplitDownIcon({ className = 'size-4' }: { className?: string }) {
  return <ViewColumnsIcon aria-hidden className={`${className} rotate-90`} />
}

export function MergePanesIcon({ className = 'size-4' }: { className?: string }) {
  return <ArrowsPointingInIcon aria-hidden className={className} />
}

export function WorkbenchPaneMoreMenu({
  leafId,
  isSplit,
  compact = false,
  onExpandChat,
  onSplitRight,
  onSplitDown,
  onCloseLeaf,
  onCollapseAll,
}: {
  leafId: string
  isSplit: boolean
  compact?: boolean
  onExpandChat?: () => void
  onSplitRight: () => void
  onSplitDown: () => void
  onCloseLeaf?: () => void
  onCollapseAll?: () => void
}) {
  const [open, setOpen] = useState(false)
  const pointerToggleRef = useRef(false)

  // Bridge window-dispatched Escape events (Radix DismissableLayer listens on ownerDocument).
  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && event.target === event.currentTarget) {
        setOpen(false)
      }
    }
    window.addEventListener('keydown', onWindowKeyDown, true)
    return () => window.removeEventListener('keydown', onWindowKeyDown, true)
  }, [open])

  return (
    <div className="inspector-pane-more-wrap">
      <DropdownMenu.Root open={open} onOpenChange={setOpen} modal={false}>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className={`chat-view-header-expand inspector-split-btn${open ? ' is-active' : ''}`}
            title="更多操作"
            aria-label="更多操作"
            data-testid={isSplit ? `inspector-pane-more-${leafId}` : 'inspector-pane-more'}
            onPointerDown={(event) => {
              event.stopPropagation()
              if (event.button === 0 && !event.ctrlKey) {
                pointerToggleRef.current = true
              }
            }}
            onClick={(event) => {
              event.stopPropagation()
              if (pointerToggleRef.current) {
                pointerToggleRef.current = false
                return
              }
              setOpen((prev) => !prev)
            }}
          >
            <EllipsisHorizontalIcon aria-hidden className={compact ? 'size-3.5' : 'size-4'} />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal container={overlayPortalRoot() ?? undefined}>
          <DropdownMenu.Content
            align="end"
            sideOffset={6}
            collisionPadding={8}
            aria-label="分栏与更多操作"
            className="inspector-tab-context-menu inspector-pane-more-menu"
            data-testid={isSplit ? `inspector-pane-more-menu-${leafId}` : 'inspector-pane-more-menu'}
            style={{ zIndex: overlayZ(340) }}
            onClick={(event) => event.stopPropagation()}
            onCloseAutoFocus={(event) => event.preventDefault()}
          >
            {onExpandChat ? (
              <>
                <DropdownMenu.Item
                  className="inspector-tab-context-item"
                  data-testid="chat-pane-expand"
                  onSelect={() => onExpandChat()}
                >
                  <ChatBubbleLeftRightIcon aria-hidden className="size-3.5" />
                  <span>打开会话区</span>
                </DropdownMenu.Item>
                <DropdownMenu.Separator className="inspector-tab-context-sep" />
              </>
            ) : null}
            <DropdownMenu.Item
              className="inspector-tab-context-item"
              data-testid={isSplit ? `inspector-pane-split-right-${leafId}` : 'inspector-split-right'}
              onSelect={() => onSplitRight()}
            >
              <SplitRightIcon className="size-3.5" />
              <span>{isSplit ? '向右拆分此分栏' : '向右拆分'}</span>
              <kbd className="inspector-tab-context-kbd">⌘\</kbd>
            </DropdownMenu.Item>
            <DropdownMenu.Item
              className="inspector-tab-context-item"
              data-testid={isSplit ? `inspector-pane-split-down-${leafId}` : 'inspector-split-down'}
              onSelect={() => onSplitDown()}
            >
              <SplitDownIcon className="size-3.5" />
              <span>{isSplit ? '向下拆分此分栏' : '向下拆分'}</span>
              <kbd className="inspector-tab-context-kbd">⌘⇧\</kbd>
            </DropdownMenu.Item>
            {isSplit && (onCloseLeaf || onCollapseAll) ? (
              <>
                <DropdownMenu.Separator className="inspector-tab-context-sep" />
                {onCloseLeaf ? (
                  <DropdownMenu.Item
                    className="inspector-tab-context-item"
                    data-testid={`inspector-pane-close-${leafId}`}
                    onSelect={() => onCloseLeaf()}
                  >
                    <XMarkIcon className="size-3.5" />
                    <span>关闭此分栏</span>
                  </DropdownMenu.Item>
                ) : null}
                {onCollapseAll ? (
                  <DropdownMenu.Item
                    className="inspector-tab-context-item"
                    data-testid={`inspector-pane-collapse-${leafId}`}
                    onSelect={() => onCollapseAll()}
                  >
                    <MergePanesIcon className="size-3.5" />
                    <span>合并为单栏</span>
                  </DropdownMenu.Item>
                ) : null}
              </>
            ) : null}
            <DropdownMenu.Separator className="inspector-tab-context-sep" />
            <div className="inspector-pane-layout-prefs" data-testid="inspector-pane-layout-prefs">
              <LayoutPrefsMenu prefs={getPagePrefs()} className="is-anchored" />
            </div>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  )
}

const DROP_ZONE_LABEL: Record<PaneDropZone, string> = {
  left: '向左拆分',
  right: '向右拆分',
  top: '向上拆分',
  bottom: '向下拆分',
  center: '移入此分栏',
}

export function WorkbenchDropOverlay({ zone }: { zone: PaneDropZone | null }) {
  if (!zone) return null
  return (
    <div
      className={`inspector-split-drop-overlay is-${zone}`}
      data-testid={`inspector-split-drop-${zone}`}
      aria-hidden
    >
      <span className="inspector-split-drop-pill">{DROP_ZONE_LABEL[zone]}</span>
    </div>
  )
}

export function PinTabIcon({ className = 'size-3.5' }: { className?: string }) {
  return <BookmarkIcon aria-hidden className={className} />
}

export function UnpinTabIcon({ className = 'size-3.5' }: { className?: string }) {
  return <BookmarkSlashIcon aria-hidden className={className} />
}

export function DuplicateTabIcon({ className = 'size-3.5' }: { className?: string }) {
  return <Square2StackIcon aria-hidden className={className} />
}

export type TabContextMenuState = {
  x: number
  y: number
  leafId: string
  tabId: string
  canMoveSplit: boolean
  isSplit: boolean
  isPinned: boolean
  canDuplicate: boolean
  canCloseTab: boolean
  canCloseOthers: boolean
  canCloseRight: boolean
}

export function WorkbenchTabContextMenu({
  menu,
  onClose,
  onTogglePin,
  onDuplicateTab,
  onSplitDuplicate,
  onSplitMove,
  onCloseTab,
  onCloseOtherTabs,
  onCloseTabsToRight,
  onCloseLeaf,
  onCollapseAll,
}: {
  menu: TabContextMenuState | null
  onClose: () => void
  onTogglePin: (leafId: string, tabId: string) => void
  onDuplicateTab: (leafId: string, tabId: string) => void
  onSplitDuplicate: (leafId: string, tabId: string, direction: SplitDirection) => void
  onSplitMove: (leafId: string, tabId: string, direction: SplitDirection) => void
  onCloseTab: (tabId: string) => void
  onCloseOtherTabs: (leafId: string, tabId: string) => void
  onCloseTabsToRight: (leafId: string, tabId: string) => void
  onCloseLeaf: (leafId: string) => void
  onCollapseAll: () => void
}) {
  useEffect(() => {
    if (!menu || typeof window === 'undefined') return
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && event.target === event.currentTarget) {
        onClose()
      }
    }
    window.addEventListener('keydown', onWindowKeyDown, true)
    return () => window.removeEventListener('keydown', onWindowKeyDown, true)
  }, [menu, onClose])

  if (!menu) return null

  return (
    <DropdownMenu.Root
      key={`${menu.leafId}:${menu.tabId}:${menu.x}:${menu.y}`}
      open
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
      modal={false}
    >
      <DropdownMenu.Trigger asChild>
        <span
          aria-hidden
          style={{
            position: 'fixed',
            left: menu.x,
            top: menu.y,
            width: 0,
            height: 0,
            pointerEvents: 'none',
          }}
        />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal container={overlayPortalRoot() ?? undefined}>
        <DropdownMenu.Content
          align="start"
          side="bottom"
          collisionPadding={8}
          aria-label="标签页操作"
          className="inspector-tab-context-menu"
          data-testid="inspector-tab-context-menu"
          style={{ zIndex: overlayZ(340) }}
          onContextMenu={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          <DropdownMenu.Item
            className="inspector-tab-context-item"
            data-testid="inspector-ctx-pin"
            onSelect={() => {
              onTogglePin(menu.leafId, menu.tabId)
              onClose()
            }}
          >
            {menu.isPinned ? <UnpinTabIcon className="size-3.5" /> : <PinTabIcon className="size-3.5" />}
            <span>{menu.isPinned ? '取消固定标签页' : '固定标签页'}</span>
          </DropdownMenu.Item>
          {menu.canDuplicate ? (
            <DropdownMenu.Item
              className="inspector-tab-context-item"
              data-testid="inspector-ctx-duplicate"
              onSelect={() => {
                onDuplicateTab(menu.leafId, menu.tabId)
                onClose()
              }}
            >
              <DuplicateTabIcon className="size-3.5" />
              <span>复制标签页</span>
            </DropdownMenu.Item>
          ) : null}
          <DropdownMenu.Separator className="inspector-tab-context-sep" />
          <DropdownMenu.Item
            className="inspector-tab-context-item"
            data-testid="inspector-ctx-split-right"
            onSelect={() => {
              onSplitDuplicate(menu.leafId, menu.tabId, 'row')
              onClose()
            }}
          >
            <SplitRightIcon className="size-3.5" />
            <span>向右拆分（复制对照）</span>
          </DropdownMenu.Item>
          <DropdownMenu.Item
            className="inspector-tab-context-item"
            data-testid="inspector-ctx-split-down"
            onSelect={() => {
              onSplitDuplicate(menu.leafId, menu.tabId, 'column')
              onClose()
            }}
          >
            <SplitDownIcon className="size-3.5" />
            <span>向下拆分（复制对照）</span>
          </DropdownMenu.Item>
          {menu.canMoveSplit ? (
            <>
              <DropdownMenu.Separator className="inspector-tab-context-sep" />
              <DropdownMenu.Item
                className="inspector-tab-context-item"
                data-testid="inspector-ctx-move-right"
                onSelect={() => {
                  onSplitMove(menu.leafId, menu.tabId, 'row')
                  onClose()
                }}
              >
                <SplitRightIcon className="size-3.5" />
                <span>向右移动分栏</span>
              </DropdownMenu.Item>
              <DropdownMenu.Item
                className="inspector-tab-context-item"
                data-testid="inspector-ctx-move-down"
                onSelect={() => {
                  onSplitMove(menu.leafId, menu.tabId, 'column')
                  onClose()
                }}
              >
                <SplitDownIcon className="size-3.5" />
                <span>向下移动分栏</span>
              </DropdownMenu.Item>
            </>
          ) : null}
          {menu.canCloseTab || menu.canCloseOthers || menu.canCloseRight || menu.isSplit ? (
            <DropdownMenu.Separator className="inspector-tab-context-sep" />
          ) : null}
          {menu.canCloseTab ? (
            <DropdownMenu.Item
              className="inspector-tab-context-item"
              data-testid="inspector-ctx-close-tab"
              onSelect={() => {
                onCloseTab(menu.tabId)
                onClose()
              }}
            >
              <XMarkIcon className="size-3.5" />
              <span>关闭标签页</span>
            </DropdownMenu.Item>
          ) : null}
          {menu.canCloseOthers ? (
            <DropdownMenu.Item
              className="inspector-tab-context-item"
              data-testid="inspector-ctx-close-others"
              onSelect={() => {
                onCloseOtherTabs(menu.leafId, menu.tabId)
                onClose()
              }}
            >
              <span>关闭其他标签页</span>
            </DropdownMenu.Item>
          ) : null}
          {menu.canCloseRight ? (
            <DropdownMenu.Item
              className="inspector-tab-context-item"
              data-testid="inspector-ctx-close-right"
              onSelect={() => {
                onCloseTabsToRight(menu.leafId, menu.tabId)
                onClose()
              }}
            >
              <span>关闭右侧标签页</span>
            </DropdownMenu.Item>
          ) : null}
          {menu.isSplit ? (
            <>
              <DropdownMenu.Item
                className="inspector-tab-context-item"
                data-testid="inspector-ctx-close-pane"
                onSelect={() => {
                  onCloseLeaf(menu.leafId)
                  onClose()
                }}
              >
                <XMarkIcon className="size-3.5" />
                <span>关闭此分栏</span>
              </DropdownMenu.Item>
              <DropdownMenu.Item
                className="inspector-tab-context-item"
                data-testid="inspector-ctx-collapse-all"
                onSelect={() => {
                  onCollapseAll()
                  onClose()
                }}
              >
                <MergePanesIcon className="size-3.5" />
                <span>合并为单栏</span>
              </DropdownMenu.Item>
            </>
          ) : null}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}

export function WorkbenchSplitDividers({
  dividers,
  stageRef,
  onRatioChange,
  onRatioLive,
  onResizeStart,
  onResizeEnd,
}: {
  dividers: SplitDividerLayout[]
  stageRef: RefObject<HTMLDivElement | null>
  onRatioChange: (branchId: string, ratio: number) => void
  onRatioLive?: (branchId: string, ratio: number) => void
  onResizeStart?: () => void
  onResizeEnd?: (branchId?: string, ratio?: number) => void
}) {
  const startResize = (divider: SplitDividerLayout) => (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    const el = stageRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const isRow = divider.direction === 'row'
    const branchStart = isRow
      ? rect.left + divider.branchRect.left * rect.width
      : rect.top + divider.branchRect.top * rect.height
    const branchTotal = isRow
      ? divider.branchRect.width * rect.width
      : divider.branchRect.height * rect.height
    if (branchTotal <= 0) return

    document.body.style.cursor = isRow ? 'col-resize' : 'row-resize'
    document.body.style.userSelect = 'none'
    onResizeStart?.()

    let raf = 0
    let lastRatio = DEFAULT_SPLIT_RATIO
    let hasMoved = false
    const applyLive = () => {
      raf = 0
      if (onRatioLive) onRatioLive(divider.branchId, lastRatio)
      else onRatioChange(divider.branchId, lastRatio)
    }
    const onMove = (moveEvent: PointerEvent) => {
      const pos = (isRow ? moveEvent.clientX : moveEvent.clientY) - branchStart
      lastRatio = clampSplitRatio(pos / branchTotal)
      hasMoved = true
      if (typeof requestAnimationFrame !== 'function') {
        applyLive()
      } else if (!raf) {
        raf = requestAnimationFrame(applyLive)
      }
    }
    const onUp = () => {
      if (raf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(raf)
        raf = 0
      }
      document.body.style.removeProperty('cursor')
      document.body.style.removeProperty('user-select')
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      if (hasMoved) {
        if (onResizeEnd) onResizeEnd(divider.branchId, lastRatio)
        else onRatioChange(divider.branchId, lastRatio)
      } else {
        onResizeEnd?.()
      }
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  return (
    <>
      {dividers.map((divider) => {
        const isRow = divider.direction === 'row'
        const style = isRow
          ? {
              left: `${(divider.position * 100).toFixed(4)}%`,
              top: `${(divider.branchRect.top * 100).toFixed(4)}%`,
              height: `${(divider.branchRect.height * 100).toFixed(4)}%`,
            }
          : {
              top: `${(divider.position * 100).toFixed(4)}%`,
              left: `${(divider.branchRect.left * 100).toFixed(4)}%`,
              width: `${(divider.branchRect.width * 100).toFixed(4)}%`,
            }
        return (
          <div
            key={divider.branchId}
            role="separator"
            aria-orientation={isRow ? 'vertical' : 'horizontal'}
            aria-label={isRow ? '拖动调整左右分栏宽度' : '拖动调整上下分栏高度'}
            title="拖动调整比例 · 双击均分 50/50"
            className={`inspector-split-sash is-flat is-${divider.direction}`}
            style={style}
            data-testid={`inspector-split-branch-${divider.direction}`}
            data-split-id={divider.branchId}
            data-sash-id={`inspector-split-sash-${divider.branchId}`}
            onPointerDown={startResize(divider)}
            onDoubleClick={() => onRatioChange(divider.branchId, DEFAULT_SPLIT_RATIO)}
          />
        )
      })}
    </>
  )
}
