import { memo, useEffect, useRef, useState, type RefObject } from 'react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { useT } from '@biu/public-i18n/react'
import { overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import './locales/index.ts'
import { getPagePrefs, LayoutPrefsMenu } from './data-bridge.ts'
import {
  BookmarkIcon,
  BookmarkSlashIcon,
  ChatBubbleLeftRightIcon,
  EllipsisHorizontalIcon,
  PencilIcon,
  Square2StackIcon,
  ViewColumnsIcon,
  WindowIcon,
  XCircleIcon,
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
  return <WindowIcon aria-hidden className={className} />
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
  const t = useT('shell')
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
            title={t('workbench.paneMenu.more')}
            aria-label={t('workbench.paneMenu.more')}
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
            aria-label={t('workbench.paneMenu.aria')}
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
                  <span>{t('workbench.paneMenu.openChat')}</span>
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
              <span>{isSplit ? t('workbench.paneMenu.splitThisRight') : t('workbench.tabMenu.splitRight')}</span>
              <kbd className="inspector-tab-context-kbd">⌘\</kbd>
            </DropdownMenu.Item>
            <DropdownMenu.Item
              className="inspector-tab-context-item"
              data-testid={isSplit ? `inspector-pane-split-down-${leafId}` : 'inspector-split-down'}
              onSelect={() => onSplitDown()}
            >
              <SplitDownIcon className="size-3.5" />
              <span>{isSplit ? t('workbench.paneMenu.splitThisDown') : t('workbench.tabMenu.splitDown')}</span>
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
                    <XCircleIcon className="size-3.5" />
                    <span>{t('workbench.tabMenu.closePane')}</span>
                  </DropdownMenu.Item>
                ) : null}
                {onCollapseAll ? (
                  <DropdownMenu.Item
                    className="inspector-tab-context-item"
                    data-testid={`inspector-pane-collapse-${leafId}`}
                    onSelect={() => onCollapseAll()}
                  >
                    <MergePanesIcon className="size-3.5" />
                    <span>{t('workbench.tabMenu.collapseAll')}</span>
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

const DROP_ZONE_LABEL_KEY: Record<PaneDropZone, string> = {
  left: 'workbench.drop.left',
  right: 'workbench.drop.right',
  top: 'workbench.drop.top',
  bottom: 'workbench.drop.bottom',
  center: 'workbench.drop.center',
}

export function WorkbenchDropOverlay({ zone }: { zone: PaneDropZone | null }) {
  const t = useT('shell')
  if (!zone) return null
  return (
    <div
      className={`inspector-split-drop-overlay is-${zone}`}
      data-testid={`inspector-split-drop-${zone}`}
      aria-hidden
    >
      <span className="inspector-split-drop-pill">{t(DROP_ZONE_LABEL_KEY[zone])}</span>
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
  canRename?: boolean
  canDuplicate: boolean
  canCloseTab: boolean
  canCloseOthers: boolean
  canCloseRight: boolean
}

export function WorkbenchTabContextMenu({
  menu,
  onClose,
  onTogglePin,
  onRenameTab,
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
  onRenameTab?: (leafId: string, tabId: string) => void
  onDuplicateTab: (leafId: string, tabId: string) => void
  onSplitDuplicate: (leafId: string, tabId: string, direction: SplitDirection) => void
  onSplitMove: (leafId: string, tabId: string, direction: SplitDirection) => void
  onCloseTab: (tabId: string) => void
  onCloseOtherTabs: (leafId: string, tabId: string) => void
  onCloseTabsToRight: (leafId: string, tabId: string) => void
  onCloseLeaf: (leafId: string) => void
  onCollapseAll: () => void
}) {
  const t = useT('shell')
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
          aria-label={t('workbench.tabMenu.aria')}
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
            <span>{menu.isPinned ? t('workbench.tabMenu.unpin') : t('workbench.tabMenu.pin')}</span>
          </DropdownMenu.Item>
          {menu.canRename && onRenameTab ? (
            <DropdownMenu.Item
              className="inspector-tab-context-item"
              data-testid="inspector-ctx-rename"
              onSelect={() => {
                onRenameTab(menu.leafId, menu.tabId)
                onClose()
              }}
            >
              <PencilIcon className="size-3.5" />
              <span>{t('workbench.tabMenu.rename')}</span>
            </DropdownMenu.Item>
          ) : null}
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
              <span>{t('workbench.tabMenu.duplicate')}</span>
            </DropdownMenu.Item>
          ) : null}
          {menu.canDuplicate ? (
            <>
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
                <span>{t('workbench.tabMenu.splitRightCopy')}</span>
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
                <span>{t('workbench.tabMenu.splitDownCopy')}</span>
              </DropdownMenu.Item>
            </>
          ) : null}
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
                <span>{t('workbench.tabMenu.moveRight')}</span>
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
                <span>{t('workbench.tabMenu.moveDown')}</span>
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
              <XCircleIcon className="size-3.5" />
              <span>{t('workbench.tabMenu.closeTab')}</span>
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
              <span>{t('workbench.tabMenu.closeOthers')}</span>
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
              <span>{t('workbench.tabMenu.closeRight')}</span>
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
                <XCircleIcon className="size-3.5" />
                <span>{t('workbench.tabMenu.closePane')}</span>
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
                <span>{t('workbench.tabMenu.collapseAll')}</span>
              </DropdownMenu.Item>
            </>
          ) : null}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}

export const WorkbenchSplitDividers = memo(function WorkbenchSplitDividers({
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
  const t = useT('shell')
  const activeResizeCleanupRef = useRef<(() => void) | null>(null)
  useEffect(() => () => {
    activeResizeCleanupRef.current?.()
  }, [])
  const startResize = (divider: SplitDividerLayout) => (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    const el = stageRef.current
    if (!el) return
    activeResizeCleanupRef.current?.()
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
    let cleaned = false
    const applyLive = () => {
      raf = 0
      if (cleaned) return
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
    const teardown = () => {
      if (cleaned) return
      cleaned = true
      if (activeResizeCleanupRef.current === teardown) activeResizeCleanupRef.current = null
      if (raf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(raf)
        raf = 0
      }
      document.body.style.removeProperty('cursor')
      document.body.style.removeProperty('user-select')
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
    const onUp = () => {
      teardown()
      if (hasMoved) {
        if (onResizeEnd) onResizeEnd(divider.branchId, lastRatio)
        else onRatioChange(divider.branchId, lastRatio)
      } else {
        onResizeEnd?.()
      }
    }
    activeResizeCleanupRef.current = teardown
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
            aria-label={isRow ? t('workbench.sash.resizeHorizontal') : t('workbench.sash.resizeVertical')}
            title={t('workbench.sash.title')}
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
})
