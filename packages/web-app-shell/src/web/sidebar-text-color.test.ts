/** @vitest-environment jsdom */
import { createElement } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSessionView, type SessionViewService, type SessionViewState } from '@biu/web-session-view'
import { SIDEBAR_LABEL_AT, SIDEBAR_MIN } from './chat-overlay.ts'
import { ShellSidebarFrame } from './shell-sidebar-frame.tsx'
import { ChatSidebar } from './chat-sidebar.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const cssDir = resolve(import.meta.dirname, '../../../../web')
const css = readFileSync(resolve(cssDir, 'style.css'), 'utf8') + readFileSync(resolve(cssDir, 'sidebar.css'), 'utf8')

describe('sidebar text colors', () => {
  it('keeps a separate active token for the sidebar foreground', () => {
    // 断言 token 存在并被正确引用，不锁死具体色值，否则换主题就会整片变红。
    expect(css).toMatch(/--biu-color-text-muted:\s*[^;]+;/)
    expect(css).toMatch(/--biu-color-text:\s*[^;]+;/)
    expect(css).toMatch(/--biu-color-icon:\s*[^;]+;/)
    expect(css).toMatch(/\.app-side-actions-icon\s*\{[^}]*color:\s*var\(--biu-color-icon\)/s)
    expect(css).toMatch(/\.app-side-bar\s*\{[^}]*color:\s*var\(--biu-color-text-muted\)/s)
    expect(css).toMatch(/--biu-color-bg-sidebar-hover:\s*#ececec/)
    expect(css).toMatch(/--biu-color-bg-sidebar-hover:\s*#2D2D2D/)
    expect(css).toMatch(/\.app-side-bar\s*\{[^}]*--biu-color-bg-hover:\s*var\(--biu-color-bg-sidebar-hover\)/s)
    expect(css).toMatch(/\.chat-session-row\.is-active[\s\S]{0,180}\.chat-session-row:focus-within[\s\S]{0,80}\{[^}]*color:\s*var\(--biu-color-text\)/s)
    expect(css).toMatch(/\.chat-session-row\s*\{[^}]*-webkit-user-drag:\s*none/s)
  })

  it('left-aligns the sidebar brand with the list below', () => {
    expect(css).toMatch(/\.app-side-bar-head-brand\s*\{[^}]*justify-content:\s*flex-start/s)
    expect(css).toMatch(/\.app-side-bar-head-brand\s*\{[^}]*padding-left:\s*8px/s)
    expect(css).not.toMatch(/\.app-side-bar\.is-narrow \.app-side-bar-head-brand/)
  })

  it('session rows do not start a native drag ghost', () => {
    const prevRect = HTMLElement.prototype.getBoundingClientRect
    const prevOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')
    const prevClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    const prevRO = globalThis.ResizeObserver
    HTMLElement.prototype.getBoundingClientRect = function () {
      return { x: 0, y: 0, top: 0, left: 0, right: 240, bottom: 600, width: 240, height: 600, toJSON: () => ({}) } as DOMRect
    }
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 600 })
    class FakeResizeObserver {
      private cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb
      }
      observe(target: Element) {
        this.cb(
          [
            {
              target,
              contentRect: { width: 240, height: 600, top: 0, left: 0, right: 240, bottom: 600, x: 0, y: 0, toJSON: () => ({}) },
              borderBoxSize: [{ inlineSize: 240, blockSize: 600 }],
              contentBoxSize: [{ inlineSize: 240, blockSize: 600 }],
              devicePixelContentBoxSize: [{ inlineSize: 240, blockSize: 600 }],
            } as unknown as ResizeObserverEntry,
          ],
          this as unknown as ResizeObserver,
        )
      }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
    const state = {
      agentId: 's-1',
      sessions: [{ id: 's-1', title: 'Alpha Agent', updatedAt: Date.now() }],
      nodes: [],
      trajectory: [],
      inbox: [],
      pending: false,
      switchingSession: false,
      hasMoreOlder: false,
      loadingOlder: false,
      busyAgents: {},
    } as unknown as SessionViewState
    const sessionView = {
      subscribe: () => () => undefined,
      get: () => state,
      load: async () => undefined,
      removeSession: async () => undefined,
      togglePin: async () => undefined,
    } as unknown as SessionViewService

    try {
      const view = render(
        createElement(
          MemoryRouter,
          { initialEntries: ['/agents/s-1'] },
          createElement(ChatSidebar, {
            routeAgentId: 's-1',
            routeChannelId: null,
            sessionView,
            useSessionView: bindSessionView(sessionView),
          }),
        ),
      )

      const link = view.container.querySelector<HTMLElement>('.chat-session-row a[draggable="false"]')
      expect(link).toBeTruthy()
      const dragEvent = new Event('dragstart', { bubbles: true, cancelable: true })
      link?.dispatchEvent(dragEvent)
      expect(dragEvent.defaultPrevented).toBe(true)
    } finally {
      HTMLElement.prototype.getBoundingClientRect = prevRect
      if (prevOffsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', prevOffsetHeight)
      if (prevClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', prevClientHeight)
      globalThis.ResizeObserver = prevRO
    }
  })

  it('hides labels until the chat sidebar is wide enough and supports live resize drag and rail hover tips', () => {
    expect(SIDEBAR_MIN).toBe(160)
    expect(SIDEBAR_LABEL_AT).toBe(SIDEBAR_MIN)
    expect(css).toMatch(/\.sidebar-label[\s\S]{0,120}\.app-side-actions-label\s*\{[^}]*font-size:\s*var\(--biu-font-size-4\)/s)
    expect(css).toMatch(/\.sidebar-chat-count-num\s*\{[^}]*font-size:\s*var\(--biu-font-size-2\)/s)
    expect(css).toMatch(/\.sidebar-section-head\s*\{[^}]*font-size:\s*var\(--biu-font-size-2\)/s)
    expect(css).toMatch(/\.sidebar-view-switch-btn\s*\{[^}]*color:\s*var\(--biu-color-icon\)/s)
    expect(css).not.toMatch(/is-wide/)
    expect(css).toMatch(/\.shell-rail-head\s*\{/)
    expect(css).toMatch(/\.shell-rail-expand:hover \.shell-rail-expand-chevron/)
    expect(css).toMatch(/\.shell-rail-tip\s*\{/)
    expect(css).toMatch(/\.app-side-bar\.is-narrow \.sidebar-resize\s*\{[^}]*pointer-events:\s*none/s)
    expect(css).toMatch(/--biu-sidebar-min:\s*160px/)
    expect(css).toMatch(/\.app-side-bar\s*\{[^}]*min-width:\s*0/s)
    const styleOnly = readFileSync(resolve(cssDir, 'style.css'), 'utf8')
    expect(styleOnly).toMatch(/@import\s+"\.\/sidebar\.css"/)
    expect(styleOnly).not.toMatch(/\.app-side-bar\s*\{/)
    expect(styleOnly).not.toMatch(/\.sidebar-label\s*\{/)

    // 1. Expanded ShellSidebarFrame renders resize handle and streams live width + commits on pointerup / pointercancel
    const liveWidths: number[] = []
    const committedWidths: number[] = []
    const shellEl = document.createElement('div')
    shellEl.className = 'app-shell app-shell-agent'
    shellEl.setAttribute('data-testid', 'app-shell')
    shellEl.style.setProperty('--sidebar-col', '240px')
    shellEl.style.setProperty('--inspector-width', '0px')
    document.body.appendChild(shellEl)
    try {
      render(
        createElement(ShellSidebarFrame, {
          visible: true,
          narrow: false,
          onWidthLive: (w: number) => liveWidths.push(w),
          onWidthChange: (w: number) => committedWidths.push(w),
          children: createElement('div', null, 'body'),
        }),
        { container: shellEl },
      )
      const handle = screen.getByTestId('sidebar-resize')
      fireEvent.pointerDown(handle, { clientX: 240 })
      act(() => {
        window.dispatchEvent(new MouseEvent('pointermove', { clientX: 280 }))
        window.dispatchEvent(new MouseEvent('pointercancel'))
      })
      expect(liveWidths).toContain(280)
      expect(committedWidths).toContain(280)
    } finally {
      shellEl.remove()
    }
    cleanup()

    // 2. Narrow rail mode renders ShellRailHead with sidebar-expand (cloud/device icon, no resize handle) and portals RailHoverTip
    const onExpand = vi.fn()
    const railView = render(
      createElement(ShellSidebarFrame, {
        visible: true,
        narrow: true,
        onExpand,
        onWidthChange: () => undefined,
        children: createElement('button', { type: 'button', 'data-dock-tip': '快捷入口', 'data-testid': 'rail-item' }, 'X'),
      }),
    )
    expect(screen.queryByTestId('sidebar-resize')).toBeNull()
    const expandBtn = screen.getByTestId('sidebar-expand')
    expect(expandBtn.getAttribute('data-dock-tip')).toBeNull()
    expect(expandBtn.getAttribute('title')).toBeNull()
    expect(railView.container.querySelector('.shell-workspace-switch-icon')).toBeTruthy()
    fireEvent.click(expandBtn)
    expect(onExpand).toHaveBeenCalledTimes(1)

    fireEvent.pointerOver(screen.getByTestId('rail-item'))
    const tip = screen.getByTestId('shell-rail-tip')
    expect(screen.getByRole('tooltip').textContent).toBe('快捷入口')
    expect(document.body.contains(tip)).toBe(true)
    expect(railView.container.contains(tip)).toBe(false)

    // Escape dismisses tooltip and keyboard focus re-opens it
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByTestId('shell-rail-tip')).toBeNull()
    fireEvent.focusIn(screen.getByTestId('rail-item'))
    expect(screen.getByRole('tooltip').textContent).toBe('快捷入口')
  })

  it('isolates [data-chat-scroll] onto a compositor layer without clipping row status rings', () => {
    const sidebarOnly = readFileSync(resolve(cssDir, 'sidebar.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    expect(sidebarOnly).toMatch(
      /\.app-side-bar \[data-chat-scroll\][\s\S]{0,80}\{[^}]*contain:\s*layout paint style;[^}]*will-change:\s*scroll-position;/s,
    )
    // Rows and mascots must NOT set contain: paint so outer orbital status rings are never clipped.
    expect(sidebarOnly).toMatch(/\.chat-session-row\s*\{[^}]*contain:\s*layout style;/s)
    expect(sidebarOnly).toMatch(/\.sidebar-mascot\s*\{[^}]*contain:\s*layout style;/s)
    expect(sidebarOnly).not.toMatch(/\.chat-session-row\s*\{[^}]*contain:[^;]*paint/s)
    expect(sidebarOnly).not.toMatch(/\.sidebar-mascot\s*\{[^}]*contain:[^;]*paint/s)
    // Scrolling freezes non-active row hover layout churn without disabling pointer-events.
    expect(sidebarOnly).toMatch(/\.app-side-bar \[data-chat-scroll\]\.is-scrolling/)
    expect(sidebarOnly).not.toMatch(/\[data-chat-scroll\]\.is-scrolling[^{]*\{[^}]*pointer-events:\s*none/s)
  })
})
