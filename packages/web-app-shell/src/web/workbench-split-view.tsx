import { useEffect, useRef, useState, type ReactNode } from 'react'
import { EllipsisHorizontalIcon, XMarkIcon } from '@heroicons/react/16/solid'
import {
  clampSplitRatio,
  DEFAULT_SPLIT_RATIO,
  type PaneDropZone,
  type SplitBranchNode,
  type SplitDirection,
  type SplitLeafNode,
  type SplitNode,
} from './workbench-split-tree.ts'

export function SplitRightIcon({ className = 'size-4' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.35" />
      <path d="M8.5 2.5v11" stroke="currentColor" strokeWidth="1.35" />
      <rect x="10" y="4.5" width="2.2" height="7" rx="0.8" fill="currentColor" opacity="0.35" />
    </svg>
  )
}

export function SplitDownIcon({ className = 'size-4' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.35" />
      <path d="M2 8.5h12" stroke="currentColor" strokeWidth="1.35" />
      <rect x="4" y="10" width="8" height="2" rx="0.8" fill="currentColor" opacity="0.35" />
    </svg>
  )
}

export function MergePanesIcon({ className = 'size-4' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.35" />
      <rect x="4" y="4.5" width="8" height="7" rx="1" fill="currentColor" opacity="0.18" />
    </svg>
  )
}

export function WorkbenchPaneMoreMenu({
  leafId,
  isSplit,
  compact = false,
  onSplitRight,
  onSplitDown,
  onCloseLeaf,
  onCollapseAll,
}: {
  leafId: string
  isSplit: boolean
  compact?: boolean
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
        top: Math.max(8, Math.min(rect.bottom + 6, vh - 190)),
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
        title="更多操作（分栏）"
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
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden className={className}>
      <path d="M9.828 2.172a1 1 0 0 1 1.414 0l2.586 2.586a1 1 0 0 1-.278 1.61l-2.36 1.049-.626 2.502a.75.75 0 0 1-1.258.348L7.26 8.22 3.78 11.7a.75.75 0 0 1-1.06-1.06L6.2 7.16 4.153 5.114a.75.75 0 0 1 .348-1.258l2.502-.626 1.05-2.36a1 1 0 0 1 1.775-.698Z" />
    </svg>
  )
}

export function DuplicateTabIcon({ className = 'size-3.5' }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden className={className}>
      <rect x="5" y="5" width="8.5" height="8.5" rx="1.6" />
      <path d="M3.5 11H3a1.5 1.5 0 0 1-1.5-1.5V3A1.5 1.5 0 0 1 3 1.5h6.5A1.5 1.5 0 0 1 11 3v.5" />
    </svg>
  )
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
        <PinTabIcon className="size-3.5" />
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

    const onMove = (moveEvent: PointerEvent) => {
      const pos = isRow ? moveEvent.clientX - rect.left : moveEvent.clientY - rect.top
      onRatioChange(branch.id, clampSplitRatio(pos / total))
    }
    const onUp = () => {
      document.body.style.removeProperty('cursor')
      document.body.style.removeProperty('user-select')
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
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
