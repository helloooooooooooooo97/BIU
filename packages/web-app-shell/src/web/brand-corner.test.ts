/** @vitest-environment jsdom */
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, test, vi } from 'vitest'
import assert from 'node:assert/strict'
import {
  BrandAgentMenu,
  BrandCornerMascot,
  BrandMascot,
  CORNER_TAP_DANCE_MS,
  SidebarBrandLockup,
} from '@biu/public-mascot'
import { bindSessionView, type SessionViewService, type SessionViewState } from '@biu/web-session-view'
import { isAgentPagePath, isChatPagePath } from './chat-overlay.ts'
import { isAgentSwitchHotkey, parseLegacyDatabaseReveal } from './shell-route-utils.ts'
import { ChatSessionTitle } from './chat-session-title.tsx'
import { DockSessionMascot, ShellDockPins } from './shell-dock-pins.tsx'
import { ShellSidebarFrame } from './shell-sidebar-frame.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const cssDir = resolve(import.meta.dirname, '../../../../web')
const css =
  readFileSync(resolve(cssDir, 'style.css'), 'utf8') +
  readFileSync(resolve(cssDir, 'sidebar.css'), 'utf8') +
  readFileSync(resolve(import.meta.dirname, './workbench.css'), 'utf8') +
  readFileSync(resolve(import.meta.dirname, './overlay-chat.css'), 'utf8') +
  readFileSync(resolve(import.meta.dirname, '../../../public-mascot/src/web/brand-corner.css'), 'utf8') +
  readFileSync(resolve(import.meta.dirname, '../../../core-chat/src/web/chat-dock.css'), 'utf8')

test('brand mascot lives at the corner; sidebar head is workspace switcher plus collapse', async () => {
  // 1. BrandMascot / SidebarBrandLockup / BrandAgentMenu / BrandCornerMascot behavioral checks
  const mascotView = render(createElement(BrandMascot))
  assert.ok(screen.getByTestId('brand-mascot'))
  assert.equal(mascotView.container.textContent?.includes('Biu Agent OS'), false)
  cleanup()

  render(createElement(SidebarBrandLockup))
  assert.ok(screen.getByTestId('sidebar-brand-lockup'))
  cleanup()

  const selected: string[] = []
  render(
    createElement(BrandAgentMenu, {
      agents: [
        { id: 'a1', title: 'Agent One', updatedAt: 10 },
        { id: 'a2', title: 'Agent Two', updatedAt: 20 },
      ],
      activeId: 'a2',
      busyIds: { a2: true },
      onSelect: (id: string) => selected.push(id),
    }),
  )
  assert.ok(screen.getByTestId('brand-agent-menu'))
  const btnA2 = screen.getByTestId('brand-agent-a2')
  assert.ok(btnA2.classList.contains('is-active'))
  fireEvent.click(screen.getByTestId('brand-agent-a1'))
  assert.deepEqual(selected, ['a1'])
  cleanup()

  assert.ok(CORNER_TAP_DANCE_MS > 0)
  const toggled: number[] = []
  const cornerView = render(
    createElement(BrandCornerMascot, {
      agents: [{ id: 's-corner', title: 'Corner Agent' }],
      activeId: 's-corner',
      busy: true,
      tapToDance: false,
      onSelect: () => undefined,
      onToggle: () => toggled.push(1),
    }),
  )
  assert.equal(cornerView.container.querySelector('[data-plugin-tray]'), null)
  assert.ok(cornerView.container.querySelector('[data-agent-id="s-corner"]'))
  const cornerBtn = screen.getByTestId('brand-corner-mascot-toggle')
  fireEvent.click(cornerBtn)
  assert.equal(toggled.length, 1)
  cleanup()

  // 2. ChatSessionTitle uses SparklesIcon magic rename button (no BrandCornerMascot / chat-session-title-pop)
  const posted: Array<{ url: string; body: unknown }> = []
  const prevFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    posted.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null })
    return new Response(JSON.stringify({ title: 'Auto Named' }), { status: 200 })
  }) as typeof fetch
  try {
    const state = {
      agentId: 's-title',
      sessions: [{ id: 's-title', title: 'Old Name' }],
    } as unknown as SessionViewState
    const sessionView = {
      subscribe: () => () => undefined,
      get: () => state,
      setSessionTitle: async () => undefined,
      refreshSessions: async () => undefined,
    } as unknown as SessionViewService

    const titleView = render(
      createElement(ChatSessionTitle, {
        sessionView,
        useSessionView: bindSessionView(sessionView),
      }),
    )
    assert.equal(titleView.container.querySelector('.brand-corner-cluster'), null)
    assert.equal(titleView.container.querySelector('.chat-session-title-pop'), null)
    const magicBtn = titleView.container.querySelector<HTMLButtonElement>('.chat-view-session-title-magic')
    assert.ok(magicBtn)
    assert.ok(magicBtn.querySelector('svg'))
    fireEvent.click(magicBtn)
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(posted.length, 1)
    assert.deepEqual(posted[0]?.body, { path: '/agents/s-title', action: 'rename' })
  } finally {
    globalThis.fetch = prevFetch
  }
  cleanup()

  // 3. ShellSidebarFrame head shows workspace switcher + collapse (not SidebarBrandLockup)
  const frameView = render(
    createElement(ShellSidebarFrame, {
      visible: true,
      onCollapse: () => undefined,
      children: createElement('div', null, 'list'),
    }),
  )
  assert.ok(frameView.container.querySelector('.app-side-bar-head-brand'))
  assert.ok(screen.getByTestId('sidebar-collapse'))
  assert.equal(frameView.container.querySelector('.sidebar-brand-lockup'), null)
  cleanup()

  // 4. Route & hotkey helpers
  assert.equal(isAgentPagePath('/'), true)
  assert.equal(isAgentPagePath('/agents/abc'), true)
  assert.equal(isAgentPagePath('/channels/c1'), false)
  assert.equal(isChatPagePath('/channels/c1'), true)
  assert.equal(typeof isAgentSwitchHotkey, 'function')
  assert.equal(typeof parseLegacyDatabaseReveal, 'function')

  // 5. CSS layout & color token invariants
  assert.match(css, /brand-corner-tap-dance/)
  assert.doesNotMatch(css, /brand-corner-data-icon/)
  assert.match(css, /\.sidebar-brand-lockup\s*\{/)
  assert.match(css, /\.sidebar-brand-name\s*\{/)
  assert.match(css, /\.brand-corner-mascot-btn\.is-active[\s\S]*?background:\s*transparent/)
  assert.match(css, /--brand-corner-clearance:\s*var\(--biu-space-5\)/)
  assert.match(css, /\.session-inspector\s*\{[^}]*padding-bottom:\s*var\(--brand-corner-clearance\)/s)
  assert.match(css, /\.brand-agent-menu\s*\{[^}]*width:\s*320px/s)
  assert.match(css, /\.brand-agent-menu\s*\{[^}]*border:\s*var\(--biu-stroke-width\)/s)
  assert.match(css, /\.chat-sidebar-popover\s*\{/)
  assert.match(
    css,
    /\.chat-sidebar-popover \.chat-session-row\.is-active::before\s*\{[^}]*background:\s*[^;]+;/s,
  )
  assert.doesNotMatch(css, /\.os-dock-tile svg\s*\{/)
  assert.doesNotMatch(css, /\.brand-agent-menu svg[\s\S]{0,80}unset/)
  assert.doesNotMatch(css, /\.os-dock\s*\{/)
  assert.doesNotMatch(css, /\.os-dock-shelf-row/)
  assert.match(css, /\.chat-session-row-star svg\s*\{[^}]*width:\s*16px/s)
  assert.match(css, /\.brand-corner-cluster\s*\{[^}]*right:\s*16px/s)
  assert.match(css, /\.brand-corner-cluster\s*\{[^}]*bottom:\s*16px/s)
  assert.match(css, /\.brand-corner-mascot-btn\s*\{[^}]*width:\s*26px[^}]*height:\s*26px/s)
  assert.match(css, /\.chat-view-session-title-wrap \.brand-corner-cluster\s*\{[^}]*position:\s*relative/s)
  assert.match(css, /\.brand-corner-cluster\s*\{[^}]*z-index:\s*var\(--biu-z-corner\)/s)
  assert.match(css, /\.chat-overlay-panel\s*\{[^}]*z-index:\s*var\(--biu-z-corner\)/s)
  assert.match(css, /:root \{[^}]*--biu-z-corner: 400/)
  assert.match(css, /\.session-inspector > \.brand-corner-cluster\s*\{[^}]*position:\s*absolute/s)
  assert.doesNotMatch(css, /\.os-dock \.brand-corner-cluster/)
  assert.match(css, /\.chat-view-header-expand\s*\{[^}]*color:\s*var\(--biu-color-icon-active\)/s)
  assert.match(css, /\.chat-view-header-expand:hover\s*\{[^}]*color:\s*var\(--biu-color-icon-active\)/s)
  assert.match(css, /\.chat-view-header-expand\.is-active\s*\{[^}]*color:\s*var\(--biu-color-icon-active\)/s)
  assert.match(css, /\.chat-view-project\s*\{[^}]*color:\s*var\(--biu-color-text-muted\)/s)
  assert.match(css, /\.chat-view-project-icon\s*\{[^}]*color:\s*var\(--biu-color-icon-active\)/s)
  assert.match(css, /\.chat-view-session-title\s*\{[^}]*color:\s*var\(--biu-color-text\)/s)
  assert.match(css, /\.chat-view-session-title\s*\{[^}]*font-weight:\s*var\(--biu-font-weight-medium\)/s)
  assert.match(css, /\.chat-view-session-title-magic\s*\{/)
  assert.match(css, /\.inspector-tab\s*\{[^}]*color:\s*var\(--biu-color-text-muted\)/s)
  assert.match(css, /\.inspector-tab\.is-active[\s\S]*?color:\s*var\(--biu-color-text\)/)
  assert.match(css, /\.chat-overlay-panel \.chat-view-header\s*\{[^}]*color:\s*var\(--biu-color-text\)/s)
})

test('shell columns stay three tracks without animating on window resize and collapsed frame exposes flyout host', () => {
  const collapsedView = render(
    createElement(ShellSidebarFrame, { visible: false, children: createElement('div', null, 'list') }),
  )
  const host = screen.getByTestId('sidebar-flyout-host')
  assert.ok(host.classList.contains('is-collapsed'))
  assert.ok(screen.getByTestId('sidebar-edge-hot'))
  const aside = collapsedView.container.querySelector('aside.app-side-bar')
  assert.ok(aside?.classList.contains('is-closed'))
  assert.ok(aside?.classList.contains('flex'))

  assert.doesNotMatch(css, /\.app-shell-agent\s*\{[^}]*transition:\s*grid-template-columns/s)
  assert.doesNotMatch(css, /\.app-shell-module\s*\{[^}]*transition:\s*grid-template-columns/s)
  assert.match(
    css,
    /\.app-shell-agent\s*\{[^}]*grid-template-columns:\s*var\(--sidebar-col, 0px\) minmax\(0, 1fr\) var\(--inspector-width, 0px\)/s,
  )
  assert.match(
    css,
    /\.app-shell-agent\.is-inspector-open\s*\{[^}]*grid-template-columns:\s*var\(--sidebar-col, 0px\) minmax\(var\(--biu-center-min\), var\(--center-col, 1fr\)\) minmax\(var\(--biu-inspector-min\), 1fr\)/s,
  )
  assert.match(
    css,
    /\.app-shell-module\.is-inspector-open\s*\{[^}]*grid-template-columns:\s*minmax\(var\(--biu-center-min\), var\(--center-col, 1fr\)\) minmax\(var\(--biu-inspector-min\), 1fr\)/s,
  )
  assert.match(css, /\.app-shell-agent\.is-window-resizing\s*\{[^}]*transition:\s*none/s)
  assert.match(css, /\.app-shell-module\.is-window-resizing\s*\{[^}]*transition:\s*none/s)
  assert.doesNotMatch(css, /\.app-shell-agent\.is-sidebar-collapsed\s*\{/)
  assert.match(css, /\.sidebar-flyout-host\.is-collapsed \.app-side-bar\.is-closed\s*\{[^}]*top:\s*60px/s)
  assert.match(css, /\.sidebar-flyout-host\.is-collapsed \.app-side-bar\.is-closed\s*\{[^}]*bottom:\s*60px/s)
  assert.match(css, /\.sidebar-flyout-host\.is-collapsed\s*\{[^}]*width:\s*0/s)
  assert.match(css, /\.sidebar-flyout-host\.is-collapsed\s*\{[^}]*position:\s*relative/s)
  assert.doesNotMatch(css, /\.sidebar-flyout-host\.is-collapsed\s*\{[^}]*position:\s*fixed/s)
  assert.match(css, /\.app-shell-agent\s*>\s*main\s*\{[^}]*grid-column:\s*2/s)
  assert.match(css, /\.app-shell-agent\s*>\s*main\s*\{[^}]*z-index:\s*0/s)
  assert.match(css, /\.app-shell-agent\s*>\s*\.session-inspector\s*\{[^}]*grid-column:\s*3/s)
  assert.match(css, /\.sidebar-edge-hot\s*\{[^}]*width:\s*20px/s)
  assert.match(css, /\.sidebar-edge-hot\s*\{[^}]*top:\s*22vh/s)
  assert.match(css, /\.sidebar-edge-hot\s*\{[^}]*height:\s*20vh/s)
  assert.match(css, /\.sidebar-flyout-host\.is-collapsed\.is-flyout-open \.sidebar-edge-hot\s*\{[^}]*width:\s*var\(--sidebar-flyout-width/s)
  assert.match(css, /\.sidebar-flyout-host\.is-collapsed \.app-side-bar\.is-closed\s*\{[^}]*z-index:\s*81/s)
  assert.match(
    css,
    /\.sidebar-flyout-host\.is-collapsed \.app-side-bar\.is-closed\s*\{[^}]*transition:\s*none;/s,
  )
  assert.match(
    css,
    /\.sidebar-flyout-host\.is-collapsed\.is-flyout-open \.app-side-bar\.is-closed\s*\{[^}]*transition:\s*transform 120ms cubic-bezier\(0\.22, 1, 0\.36, 1\), opacity 100ms ease;/s,
  )
  assert.doesNotMatch(css, /\.sidebar-flyout-host\.is-collapsed:focus-within/)
  assert.doesNotMatch(css, /\.sidebar-flyout-host\.is-collapsed:hover\s*\{[^}]*width:\s*var\(--sidebar-flyout-width/)
  assert.match(css, /\.app-side-bar\s*\{[^}]*min-width:\s*0/s)
  assert.doesNotMatch(css, /\.app-side-bar\s*\{[^}]*min-width:\s*var\(--biu-sidebar-min\)/s)
  assert.match(css, /\.app-side-bar\.is-closed,\s*\.session-inspector\.is-closed\s*\{[^}]*min-width:\s*0/s)
})

test('workbench no longer mounts bottom-right brand-corner-mascot via ShellDockPins or DockSessionMascot', () => {
  const state = {
    agentId: 's-corner',
    sessions: [{ id: 's-corner', title: 'Corner Agent' }],
    agentStates: {},
  } as unknown as SessionViewState
  const sessionView = {
    subscribe: () => () => undefined,
    get: () => state,
  } as unknown as SessionViewService
  const useSessionView = bindSessionView(sessionView)

  render(createElement(ShellDockPins, { useSessionView, inline: true }))
  assert.equal(screen.queryByTestId('brand-corner-mascot'), null)
  assert.equal(screen.queryByTestId('brand-corner-mascot-toggle'), null)
  cleanup()

  render(createElement(ShellDockPins, { useSessionView }))
  assert.equal(screen.queryByTestId('brand-corner-mascot'), null)
  assert.equal(screen.queryByTestId('brand-corner-mascot-toggle'), null)
  cleanup()

  render(createElement(DockSessionMascot, { useSessionView }))
  assert.equal(screen.queryByTestId('brand-corner-mascot'), null)
  assert.equal(screen.queryByTestId('brand-corner-mascot-toggle'), null)
  cleanup()

  const shellSource = readFileSync(resolve(import.meta.dirname, './index.tsx'), 'utf8')
  assert.doesNotMatch(shellSource, /<ShellDockPins\b/)
  assert.match(shellSource, /data-agent-id=\{effectiveGlobalAgentId \|\| undefined\}/)
})
