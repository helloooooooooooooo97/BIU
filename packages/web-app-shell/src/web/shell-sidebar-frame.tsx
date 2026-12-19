import { memo, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react'
import * as Tooltip from '@radix-ui/react-tooltip'
import { useT } from '@biu/public-i18n/react'
import { TOOLTIP_OVERLAY_Z, overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import './locales/index.ts'
import { ChevronDoubleLeftIcon, ChevronDoubleRightIcon, CloudIcon, ComputerDesktopIcon } from '@heroicons/react/24/outline'
import { chromeIcon } from './chrome-icon.ts'
import { useActiveWorkspaceLocation } from './shell-auth-gate.tsx'
import { ShellSidePlaces, ShellSidebarAccount } from './shell-notices.tsx'
import { ShellWorkspaceSwitcher } from './shell-workspace-switcher.tsx'
import {
  isSidebarFlyoutKeepTarget,
  isSidebarFlyoutIgnoreTarget,
  SIDEBAR_FLYOUT_HIDE_MS,
  shouldKeepSidebarFlyout,
} from './sidebar-flyout.ts'
import { shellColumnStartWidth } from './chat-overlay.ts'
import { subscribeTheme } from './theme.ts'

export type ShellSidebarFrameProps = {
  visible: boolean
  narrow?: boolean
  drawerOpen?: boolean
  onCollapse?: () => void
  onExpand?: () => void
  onDrawerClose?: () => void
  onWidthChange?: (width: number) => void
  onWidthLive?: (width: number) => void
  testId?: string
  onSettings?: (tab?: string) => void
  onSearch?: () => void
  searchOpen?: boolean
  inspectorOpen?: boolean
  children: ReactNode
}

/** 聊天与数据库共用的左侧栏外框：品牌头、收起/展开、拖宽、窄窗浮层抽屉。 */
export const ShellSidebarFrame = memo(function ShellSidebarFrame({
  visible,
  narrow = false,
  drawerOpen = false,
  onCollapse,
  onExpand,
  onDrawerClose,
  onWidthChange,
  onWidthLive,
  testId = 'shell-sidebar',
  onSettings,
  onSearch,
  searchOpen = false,
  inspectorOpen = true,
  children,
}: ShellSidebarFrameProps) {
  const t = useT('shell')
  const effectiveNarrow = narrow && !drawerOpen
  const effectiveVisible = visible || drawerOpen
  const dragRef = useRef<{ startX: number; startWidth: number; last: number } | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const onWidthChangeRef = useRef(onWidthChange)
  const onWidthLiveRef = useRef(onWidthLive)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const peekRef = useRef(false)
  const hideRef = useRef<number | null>(null)
  const [peek, setPeek] = useState(false)
  const prevVisibleRef = useRef(visible)
  const [entering, setEntering] = useState(false)

  useLayoutEffect(() => {
    onWidthChangeRef.current = onWidthChange
    onWidthLiveRef.current = onWidthLive
  })

  useLayoutEffect(() => {
    const wasVisible = prevVisibleRef.current
    prevVisibleRef.current = visible
    if (!wasVisible && visible) {
      setEntering(true)
      const timer = window.setTimeout(() => setEntering(false), 220)
      return () => window.clearTimeout(timer)
    }
    if (!visible) setEntering(false)
  }, [visible])

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  const startResizeDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    dragCleanupRef.current?.()
    const visual = shellColumnStartWidth(event.currentTarget, 'left', 0)
    dragRef.current = { startX: event.clientX, startWidth: visual, last: visual }
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    const onMove = (moveEvent: PointerEvent) => {
      const drag = dragRef.current
      if (!drag) return
      const next = drag.startWidth + (moveEvent.clientX - drag.startX)
      drag.last = next
      if (onWidthLiveRef.current) onWidthLiveRef.current(next)
      else onWidthChangeRef.current?.(next)
    }
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      dragCleanupRef.current = null
      document.body.style.removeProperty('cursor')
      document.body.style.removeProperty('user-select')
    }
    const onUp = () => {
      const drag = dragRef.current
      dragRef.current = null
      cleanup()
      if (drag && onWidthLiveRef.current) onWidthChangeRef.current?.(drag.last)
    }
    dragCleanupRef.current = cleanup
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  useEffect(() => {
    if (visible || drawerOpen) {
      peekRef.current = false
      setPeek(false)
      if (hideRef.current != null) {
        clearTimeout(hideRef.current)
        hideRef.current = null
      }
      return
    }

    const readFlyoutWidth = () => {
      const shell = hostRef.current?.parentElement
      const raw = shell ? getComputedStyle(shell).getPropertyValue('--sidebar-flyout-width') : ''
      return Number.parseFloat(raw) || 240
    }
    let flyoutWidth = readFlyoutWidth()
    const refreshFlyoutWidth = () => {
      flyoutWidth = readFlyoutWidth()
    }
    const unsubTheme = subscribeTheme(refreshFlyoutWidth)
    window.addEventListener('resize', refreshFlyoutWidth)

    const openPeek = () => {
      if (hideRef.current != null) {
        clearTimeout(hideRef.current)
        hideRef.current = null
      }
      peekRef.current = true
      setPeek(true)
    }
    const scheduleHide = () => {
      if (hideRef.current != null) return
      hideRef.current = window.setTimeout(() => {
        hideRef.current = null
        peekRef.current = false
        setPeek(false)
      }, SIDEBAR_FLYOUT_HIDE_MS)
    }
    const onPointer = (event: PointerEvent) => {
      const host = hostRef.current
      if (isSidebarFlyoutIgnoreTarget(event.target)) {
        if (peekRef.current) scheduleHide()
        return
      }
      if (
        isSidebarFlyoutKeepTarget(event.target, host) ||
        shouldKeepSidebarFlyout(event.clientX, event.clientY, peekRef.current, flyoutWidth, window.innerWidth, window.innerHeight)
      ) {
        openPeek()
        return
      }
      if (peekRef.current) scheduleHide()
    }
    window.addEventListener('pointermove', onPointer)
    window.addEventListener('pointerdown', onPointer)
    return () => {
      unsubTheme()
      window.removeEventListener('resize', refreshFlyoutWidth)
      window.removeEventListener('pointermove', onPointer)
      window.removeEventListener('pointerdown', onPointer)
      if (hideRef.current != null) {
        clearTimeout(hideRef.current)
        hideRef.current = null
      }
    }
  }, [visible, drawerOpen])

  return (
    <div
      ref={hostRef}
      className={`sidebar-flyout-host${visible ? '' : ' is-collapsed'}${!visible && !drawerOpen && peek ? ' is-flyout-open' : ''}${drawerOpen ? ' is-drawer-open' : ''}`}
      data-testid="sidebar-flyout-host"
    >
      {drawerOpen ? (
        <div
          className="shell-drawer-backdrop"
          data-testid="sidebar-drawer-backdrop"
          aria-hidden
          onClick={onDrawerClose ?? onCollapse}
        />
      ) : null}
      {visible || drawerOpen ? null : <div className="sidebar-edge-hot" data-testid="sidebar-edge-hot" aria-hidden />}
      {effectiveNarrow ? <RailHoverTip hostRef={hostRef} /> : null}
    <aside
      className={`app-side-bar min-h-0 flex-col border-r border-(--biu-color-border) bg-(--biu-color-bg-subtle)${effectiveNarrow ? ' is-narrow overflow-visible' : ' overflow-hidden'}${drawerOpen ? ' is-drawer flex' : visible ? (entering ? ' flex is-entering' : ' flex') : ' is-closed flex'}`}
      aria-hidden={!effectiveVisible}
      data-testid={testId}
      onAnimationEnd={() => setEntering(false)}
    >
      {onWidthChange && !narrow && !drawerOpen && visible ? (
        <div
          className="sidebar-resize"
          data-biu-ignore
          data-testid="sidebar-resize"
          title={t('shell.resizeWidth')}
          onPointerDown={startResizeDrag}
        />
      ) : null}
      {visible && narrow && !drawerOpen ? (
        <ShellRailHead onExpand={onExpand} />
      ) : (
        <div className="app-side-bar-head app-side-bar-head-brand" data-biu-ignore>
          <div className="shell-workspace-head">
            <ShellWorkspaceSwitcher onWorkspaceSettings={() => onSettings?.('workspace')} />
          </div>
          {!effectiveVisible ? (
            <button
              type="button"
              className="chat-view-header-expand"
              title={t('shell.expandLeftSidebar')}
              aria-label={t('shell.expandLeftSidebar')}
              data-testid="sidebar-expand"
              onClick={onExpand}
            >
              <ChevronDoubleRightIcon {...chromeIcon} />
            </button>
          ) : (
            <button
              type="button"
              className="chat-view-header-expand"
              title={t('shell.collapseLeftSidebar')}
              aria-label={t('shell.collapseLeftSidebar')}
              data-testid="sidebar-collapse"
              onClick={drawerOpen ? (onDrawerClose ?? onCollapse) : onCollapse}
            >
              <ChevronDoubleLeftIcon {...chromeIcon} />
            </button>
          )}
        </div>
      )}
      {onSettings ? (
        <div className="shrink-0 px-2" data-biu-ignore>
          <ShellSidePlaces
            onSettings={() => onSettings()}
            onSearch={onSearch}
            searchOpen={searchOpen}
            inspectorOpen={inspectorOpen}
            onExplore={drawerOpen ? onDrawerClose : undefined}
          />
        </div>
      ) : null}
      {children}
      <ShellSidebarAccount
        narrow={effectiveNarrow}
        onOpenAccount={onSettings ? () => onSettings('account') : undefined}
      />
    </aside>
    </div>
  )
})

function RailHoverTip({ hostRef }: { hostRef: RefObject<HTMLDivElement | null> }) {
  const [tip, setTip] = useState<{
    text: string
    anchor: HTMLElement
    rect: { left: number; top: number; width: number; height: number }
  } | null>(null)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const read = (node: EventTarget | null) => {
      if (!(node instanceof Element)) return null
      const el = node.closest('[data-dock-tip]')
      if (!(el instanceof HTMLElement) || !host.contains(el) || el.closest('.shell-rail-expand')) return null
      const text = el.getAttribute('data-dock-tip')?.trim()
      if (!text) return null
      const r = el.getBoundingClientRect()
      return { text, anchor: el, rect: { left: r.left, top: r.top, width: r.width, height: r.height } }
    }
    const onOver = (event: PointerEvent) => setTip(read(event.target))
    const onOut = (event: PointerEvent) => setTip(read(event.relatedTarget))
    const onFocusIn = (event: FocusEvent) => setTip(read(event.target))
    const onFocusOut = (event: FocusEvent) => setTip(read(event.relatedTarget))
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setTip(null)
    }
    const clear = () => setTip(null)
    host.addEventListener('pointerover', onOver)
    host.addEventListener('pointerout', onOut)
    host.addEventListener('focusin', onFocusIn)
    host.addEventListener('focusout', onFocusOut)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('scroll', clear, true)
    window.addEventListener('pointerdown', clear, true)
    return () => {
      host.removeEventListener('pointerover', onOver)
      host.removeEventListener('pointerout', onOut)
      host.removeEventListener('focusin', onFocusIn)
      host.removeEventListener('focusout', onFocusOut)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('scroll', clear, true)
      window.removeEventListener('pointerdown', clear, true)
    }
  }, [hostRef])

  if (!tip || !tip.anchor.isConnected || typeof document === 'undefined') return null
  return (
    <Tooltip.Provider delayDuration={0} disableHoverableContent>
      <Tooltip.Root
        key={`${tip.text}:${tip.rect.left}:${tip.rect.top}`}
        open
        onOpenChange={(next) => {
          if (!next) setTip(null)
        }}
      >
        <Tooltip.Trigger asChild>
          <span
            aria-hidden
            style={{
              position: 'fixed',
              left: tip.rect.left,
              top: tip.rect.top,
              width: tip.rect.width,
              height: tip.rect.height,
              pointerEvents: 'none',
            }}
          />
        </Tooltip.Trigger>
        <Tooltip.Portal container={overlayPortalRoot(tip.anchor) ?? document.body}>
          <Tooltip.Content
            side="right"
            sideOffset={8}
            collisionPadding={8}
            className="shell-rail-tip"
            data-testid="shell-rail-tip"
            style={{
              position: 'static',
              transform: 'none',
              zIndex: overlayZ(TOOLTIP_OVERLAY_Z, tip.anchor),
            }}
          >
            {tip.text}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  )
}

function ShellRailHead({ onExpand }: { onExpand?: () => void }) {
  const t = useT('shell')
  const workspaceLocation = useActiveWorkspaceLocation()
  return (
    <div className="shell-rail-head" data-biu-ignore>
      <button
        type="button"
        className="shell-rail-expand"
        aria-label={t('shell.expandLeftSidebar')}
        data-testid="sidebar-expand"
        onClick={onExpand}
      >
        <span className="shell-rail-expand-mark" aria-hidden>
          {workspaceLocation === 'cloud' ? (
            <CloudIcon {...chromeIcon} className="shell-workspace-switch-icon" data-location="cloud" />
          ) : (
            <ComputerDesktopIcon {...chromeIcon} className="shell-workspace-switch-icon" data-location="device" />
          )}
        </span>
        <span className="shell-rail-expand-chevron" aria-hidden>
          <ChevronDoubleRightIcon {...chromeIcon} />
        </span>
      </button>
    </div>
  )
}
