import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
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
  type SplitBranchNode,
  type SplitDirection,
  type SplitDividerLayout,
  type SplitLeafNode,
  type SplitNode,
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
  const [anchor, setAnchor] = useState<{ right: number; top: number } | null>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (btnRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    const onResize = () => setOpen(false)
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onResize)
    }
  }, [open])

  const toggle = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    if (open) {
      setOpen(false)
      return
    }
    const el = btnRef.current ?? event.currentTarget
    if (el) {
      const rect = el.getBoundingClientRect()
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
      const vh = typeof window !== 'undefined' ? window.innerHeight : 800
      setAnchor({
        right: Math.max(8, vw - rect.right),
        top: Math.max(8, Math.min(rect.bottom + 6, vh - 230)),
      })
    }
    setOpen(true)
  }

  return (
    <div className="inspector-pane-more-wrap">
      <button
        ref={btnRef}
        type="button"
        className={`chat-view-header-expand inspector-split-btn${open ? ' is-active' : ''}`}
        title="更多操作"
        aria-label="更多操作"
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid={isSplit ? `inspector-pane-more-${leafId}` : 'inspector-pane-more'}
        onClick={toggle}
      >
        <EllipsisHorizontalIcon aria-hidden className={compact ? 'size-3.5' : 'size-4'} />
      </button>
      {open ? (
        <div
          ref={menuRef}
          role="menu"
          aria-label="分栏与更多操作"
          className="inspector-tab-context-menu inspector-pane-more-menu"
          data-testid={isSplit ? `inspector-pane-more-menu-${leafId}` : 'inspector-pane-more-menu'}
          style={anchor ? { right: anchor.right, top: anchor.top } : { right: 8, top: 44 }}
          onClick={(event) => event.stopPropagation()}
        >
          {onExpandChat ? (
            <>
              <button
                type="button"
                role="menuitem"
                className="inspector-tab-context-item"
                data-testid="chat-pane-expand"
                onClick={() => {
                  setOpen(false)
                  onExpandChat()
                }}
              >
                <ChatBubbleLeftRightIcon aria-hidden className="size-3.5" />
                <span>打开会话区</span>
              </button>
              <div className="inspector-tab-context-sep" />
            </>
          ) : null}
          <button
            type="button"
            role="menuitem"
            className="inspector-tab-context-item"
            data-testid={isSplit ? `inspector-pane-split-right-${leafId}` : 'inspector-split-right'}
            onClick={() => {
              setOpen(false)
              onSplitRight()
            }}
          >
            <SplitRightIcon className="size-3.5" />
            <span>{isSplit ? '向右拆分此分栏' : '向右拆分'}</span>
            <kbd className="inspector-tab-context-kbd">⌘\</kbd>
          </button>
          <button
            type="button"
            role="menuitem"
            className="inspector-tab-context-item"
            data-testid={isSplit ? `inspector-pane-split-down-${leafId}` : 'inspector-split-down'}
            onClick={() => {
              setOpen(false)
              onSplitDown()
            }}
          >
            <SplitDownIcon className="size-3.5" />
            <span>{isSplit ? '向下拆分此分栏' : '向下拆分'}</span>
            <kbd className="inspector-tab-context-kbd">⌘⇧\</kbd>
          </button>
          {isSplit && (onCloseLeaf || onCollapseAll) ? (
            <>
              <div className="inspector-tab-context-sep" />
              {onCloseLeaf ? (
                <button
                  type="button"
                  role="menuitem"
                  className="inspector-tab-context-item"
                  data-testid={`inspector-pane-close-${leafId}`}
                  onClick={() => {
                    setOpen(false)
                    onCloseLeaf()
                  }}
                >
                  <XMarkIcon className="size-3.5" />
                  <span>关闭此分栏</span>
                </button>
              ) : null}
              {onCollapseAll ? (
                <button
                  type="button"
                  role="menuitem"
                  className="inspector-tab-context-item"
                  data-testid={`inspector-pane-collapse-${leafId}`}
                  onClick={() => {
                    setOpen(false)
                    onCollapseAll()
                  }}
                >
                  <MergePanesIcon className="size-3.5" />
                  <span>合并为单栏</span>
                </button>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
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
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!menu) return
    const onPointerDown = (event: PointerEvent) => {
      if (ref.current?.contains(event.target as Node | null)) return
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [menu, onClose])

  if (!menu) return null

  const left = typeof window !== 'undefined' ? Math.min(menu.x, window.innerWidth - 216) : menu.x
  const top = typeof window !== 'undefined' ? Math.min(menu.y, window.innerHeight - 360) : menu.y

  return (
    <div
      ref={ref}
      role="menu"
      aria-label="标签页操作"
      className="inspector-tab-context-menu"
      data-testid="inspector-tab-context-menu"
      style={{ left: Math.max(8, left), top: Math.max(8, top) }}
      onContextMenu={(event) => event.preventDefault()}
    >
      <button
        type="button"
        role="menuitem"
        className="inspector-tab-context-item"
        data-testid="inspector-ctx-pin"
        onClick={() => {
          onTogglePin(menu.leafId, menu.tabId)
          onClose()
        }}
      >
        {menu.isPinned ? <UnpinTabIcon className="size-3.5" /> : <PinTabIcon className="size-3.5" />}
        <span>{menu.isPinned ? '取消固定标签页' : '固定标签页'}</span>
      </button>
      {menu.canDuplicate ? (
        <button
          type="button"
          role="menuitem"
          className="inspector-tab-context-item"
          data-testid="inspector-ctx-duplicate"
          onClick={() => {
            onDuplicateTab(menu.leafId, menu.tabId)
            onClose()
          }}
        >
          <DuplicateTabIcon className="size-3.5" />
          <span>复制标签页</span>
        </button>
      ) : null}
      <div className="inspector-tab-context-sep" />
      <button
        type="button"
        role="menuitem"
        className="inspector-tab-context-item"
        data-testid="inspector-ctx-split-right"
        onClick={() => {
          onSplitDuplicate(menu.leafId, menu.tabId, 'row')
          onClose()
        }}
      >
        <SplitRightIcon className="size-3.5" />
        <span>向右拆分（复制对照）</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="inspector-tab-context-item"
        data-testid="inspector-ctx-split-down"
        onClick={() => {
          onSplitDuplicate(menu.leafId, menu.tabId, 'column')
          onClose()
        }}
      >
        <SplitDownIcon className="size-3.5" />
        <span>向下拆分（复制对照）</span>
      </button>
      {menu.canMoveSplit ? (
        <>
          <div className="inspector-tab-context-sep" />
          <button
            type="button"
            role="menuitem"
            className="inspector-tab-context-item"
            data-testid="inspector-ctx-move-right"
            onClick={() => {
              onSplitMove(menu.leafId, menu.tabId, 'row')
              onClose()
            }}
          >
            <SplitRightIcon className="size-3.5" />
            <span>向右移动分栏</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="inspector-tab-context-item"
            data-testid="inspector-ctx-move-down"
            onClick={() => {
              onSplitMove(menu.leafId, menu.tabId, 'column')
              onClose()
            }}
          >
            <SplitDownIcon className="size-3.5" />
            <span>向下移动分栏</span>
          </button>
        </>
      ) : null}
      {menu.canCloseTab || menu.canCloseOthers || menu.canCloseRight || menu.isSplit ? (
        <div className="inspector-tab-context-sep" />
      ) : null}
      {menu.canCloseTab ? (
        <button
          type="button"
          role="menuitem"
          className="inspector-tab-context-item"
          data-testid="inspector-ctx-close-tab"
          onClick={() => {
            onCloseTab(menu.tabId)
            onClose()
          }}
        >
          <XMarkIcon className="size-3.5" />
          <span>关闭标签页</span>
        </button>
      ) : null}
      {menu.canCloseOthers ? (
        <button
          type="button"
          role="menuitem"
          className="inspector-tab-context-item"
          data-testid="inspector-ctx-close-others"
          onClick={() => {
            onCloseOtherTabs(menu.leafId, menu.tabId)
            onClose()
          }}
        >
          <span>关闭其他标签页</span>
        </button>
      ) : null}
      {menu.canCloseRight ? (
        <button
          type="button"
          role="menuitem"
          className="inspector-tab-context-item"
          data-testid="inspector-ctx-close-right"
          onClick={() => {
            onCloseTabsToRight(menu.leafId, menu.tabId)
            onClose()
          }}
        >
          <span>关闭右侧标签页</span>
        </button>
      ) : null}
      {menu.isSplit ? (
        <>
          <button
            type="button"
            role="menuitem"
            className="inspector-tab-context-item"
            data-testid="inspector-ctx-close-pane"
            onClick={() => {
              onCloseLeaf(menu.leafId)
              onClose()
            }}
          >
            <XMarkIcon className="size-3.5" />
            <span>关闭此分栏</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="inspector-tab-context-item"
            data-testid="inspector-ctx-collapse-all"
            onClick={() => {
              onCollapseAll()
              onClose()
            }}
          >
            <MergePanesIcon className="size-3.5" />
            <span>合并为单栏</span>
          </button>
        </>
      ) : null}
    </div>
  )
}

export function WorkbenchSplitTreeRenderer({
  node,
  onRatioChange,
  renderLeaf,
}: {
  node: SplitNode
  onRatioChange: (branchId: string, ratio: number) => void
  renderLeaf: (leaf: SplitLeafNode) => ReactNode
}) {
  if (node.kind === 'leaf') {
    return <>{renderLeaf(node)}</>
  }
  return (
    <SplitBranchContainer
      branch={node}
      onRatioChange={onRatioChange}
      renderLeaf={renderLeaf}
    />
  )
}

function SplitBranchContainer({
  branch,
  onRatioChange,
  renderLeaf,
}: {
  branch: SplitBranchNode
  onRatioChange: (branchId: string, ratio: number) => void
  renderLeaf: (leaf: SplitLeafNode) => ReactNode
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const isRow = branch.direction === 'row'
  const firstPct = `${(branch.ratio * 100).toFixed(3)}%`
  const secondPct = `${((1 - branch.ratio) * 100).toFixed(3)}%`

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    const el = containerRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const total = isRow ? rect.width : rect.height
    if (total <= 0) return

    document.body.style.cursor = isRow ? 'col-resize' : 'row-resize'
    document.body.style.userSelect = 'none'

    let raf = 0
    let lastRatio = branch.ratio
    let hasMoved = false
    const apply = () => {
      raf = 0
      onRatioChange(branch.id, lastRatio)
    }
    const onMove = (moveEvent: PointerEvent) => {
      const pos = isRow ? moveEvent.clientX - rect.left : moveEvent.clientY - rect.top
      lastRatio = clampSplitRatio(pos / total)
      hasMoved = true
      if (typeof requestAnimationFrame !== 'function') {
        apply()
      } else if (!raf) {
        raf = requestAnimationFrame(apply)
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
      if (hasMoved) onRatioChange(branch.id, lastRatio)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  return (
    <div
      ref={containerRef}
      className={`inspector-split-branch is-${branch.direction}`}
      data-testid={`inspector-split-branch-${branch.direction}`}
      data-split-id={branch.id}
    >
      <div
        className="inspector-split-child"
        style={isRow ? { width: firstPct } : { height: firstPct }}
      >
        <WorkbenchSplitTreeRenderer
          node={branch.first}
          onRatioChange={onRatioChange}
          renderLeaf={renderLeaf}
        />
      </div>
      <div
        role="separator"
        aria-orientation={isRow ? 'vertical' : 'horizontal'}
        aria-label={isRow ? '拖动调整左右分栏宽度' : '拖动调整上下分栏高度'}
        title="拖动调整比例 · 双击均分 50/50"
        className={`inspector-split-sash is-${branch.direction}`}
        data-testid={`inspector-split-sash-${branch.id}`}
        onPointerDown={startResize}
        onDoubleClick={() => onRatioChange(branch.id, DEFAULT_SPLIT_RATIO)}
      />
      <div
        className="inspector-split-child"
        style={isRow ? { width: secondPct } : { height: secondPct }}
      >
        <WorkbenchSplitTreeRenderer
          node={branch.second}
          onRatioChange={onRatioChange}
          renderLeaf={renderLeaf}
        />
      </div>
    </div>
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
