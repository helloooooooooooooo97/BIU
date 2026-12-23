/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { useEffect, useState } from 'react'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { Context } from 'cordis'
import * as slots from '@biu/web-slots'
import type { SlotsService } from '@biu/web-slots'
import { onAppEvent, type OpenTerminalTabEventDetail } from '@biu/web-client/app-events'
import { resetI18nForTesting, setLocalePreference } from '@biu/public-i18n'
import type { SessionListItem, SessionViewService } from '@biu/web-session-view'
import { ChatSidebar } from './chat-sidebar.tsx'
import { SessionRow } from './chat-sidebar-session-row.tsx'
import { ChatHeaderMoreMenu } from './chat-session-title.tsx'
import { registerShellDataBridge } from './data-bridge.ts'
import { Workbench } from './workbench.tsx'

function makeSession(id: string, title: string): SessionListItem {
  return { id, title, eventCount: 3, updatedAt: Date.now() }
}

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb
      }
      observe(el: Element) {
        const rect = el.getBoundingClientRect()
        this.cb([{ target: el, contentRect: rect } as ResizeObserverEntry], this as unknown as ResizeObserver)
      }
      unobserve() {}
      disconnect() {}
    },
  )
  const size = {
    configurable: true,
    get(this: HTMLElement) {
      return this.getAttribute('data-chat-scroll') != null ? 480 : 33
    },
  }
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', size)
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', size)
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get() {
      return 240
    },
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function openMoreMenu(view: ReturnType<typeof render>) {
  const trigger = view.getByTestId('chat-header-more')
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false })
}

describe('agent sidebar keeps single-line rows and moves trajectory action into the more menu', () => {
  it('does not render nested trajectory sub-rows or fold chevrons under agent rows', () => {
    const sessions = [makeSession('s-1', '研发助手'), makeSession('s-2', '代码评审')]
    const state = { sessions, agentId: 's-1', busyAgents: {} as Record<string, true> }
    const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
    const sessionView = {
      get: () => state,
      newSession: async () => 'x',
      load: async () => undefined,
      deleteSession: async () => undefined,
      setSessionPinned: async () => undefined,
    } as unknown as SessionViewService

    const view = render(
      <MemoryRouter initialEntries={['/agents/s-1']}>
        <ChatSidebar routeAgentId="s-1" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )

    assert.equal(view.queryByTestId('sidebar-session-fold-s-1'), null)
    assert.equal(view.queryByTestId('sidebar-session-subviews-s-1'), null)
    assert.equal(view.queryByTestId('sidebar-session-trajectory-s-1'), null)
    const secondRowSlot = view.container.querySelector<HTMLElement>('[data-session-window] > [data-index="1"]')
    assert.equal(secondRowSlot?.style.transform, 'translateY(33px)')
  })

  it('does not auto-expand a nested trajectory row even when ?view=trajectory is in the URL', () => {
    const sessions = [makeSession('s-1', '研发助手'), makeSession('s-2', '代码评审')]
    const state = { sessions, agentId: 's-1', busyAgents: {} as Record<string, true> }
    const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
    const sessionView = {
      get: () => state,
      newSession: async () => 'x',
      load: async () => undefined,
      deleteSession: async () => undefined,
      setSessionPinned: async () => undefined,
    } as unknown as SessionViewService

    const view = render(
      <MemoryRouter initialEntries={['/agents/s-1?view=trajectory']}>
        <ChatSidebar routeAgentId="s-1" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )

    assert.equal(view.queryByTestId('sidebar-session-fold-s-1'), null)
    assert.equal(view.queryByTestId('sidebar-session-subviews-s-1'), null)
    assert.equal(view.queryByTestId('sidebar-session-trajectory-s-1'), null)
    const parentRow = view.container.querySelector('[data-biu-kind="agent"][data-biu-id="s-1"]')
    assert.equal(parentRow?.classList.contains('is-active'), true)
    assert.equal(parentRow?.getAttribute('data-biu-path'), '/agents/s-1')
  })

  it('hides the trajectory item in the more menu when no agent is selected', async () => {
    const state = { sessions: [], agentId: null as string | null }
    const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
    const sessionView = {
      get: () => state,
      ensureTrajectory: vi.fn(async () => undefined),
    } as unknown as SessionViewService

    const view = render(
      <ChatHeaderMoreMenu
        useSessionView={useSessionView}
        sessionView={sessionView}
        localOnly={false}
        onStartRename={() => undefined}
        onOpenConfig={() => undefined}
      />,
    )
    openMoreMenu(view)
    await waitFor(() => {
      assert.ok(view.getByTestId('chat-header-more-menu'))
    })
    assert.equal(view.queryByTestId('chat-more-trajectory'), null)
    assert.ok(view.getByTestId('chat-more-config'))
  })

  it('renders the trajectory item in the more menu bottom group and clicking it closes the menu, expands workbench, and focuses trajectory', async () => {
    const state = { sessions: [makeSession('s-1', '研发助手')], agentId: 's-1' }
    const ensureTrajectory = vi.fn(async () => undefined)
    const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
    const sessionView = {
      get: () => state,
      ensureTrajectory,
    } as unknown as SessionViewService

    const events: Array<{ type: string; detail: unknown }> = []
    const offOpen = onAppEvent('biu:workbench-open', (detail) => {
      events.push({ type: 'biu:workbench-open', detail })
    })
    const offTab = onAppEvent('biu:workbench-tab', (detail) => {
      events.push({ type: 'biu:workbench-tab', detail })
    })
    try {
      const view = render(
        <ChatHeaderMoreMenu
          useSessionView={useSessionView}
          sessionView={sessionView}
          localOnly={false}
          onStartRename={() => undefined}
          onOpenConfig={() => undefined}
        />,
      )
      assert.equal(view.queryByTestId('chat-header-trajectory'), null)

      openMoreMenu(view)
      const menu = await view.findByTestId('chat-header-more-menu')
      const item = view.getByTestId('chat-more-trajectory')
      const shareItem = view.getByTestId('chat-more-share')
      const configItem = view.getByTestId('chat-more-config')
      const sep = menu.querySelector('.inspector-tab-context-sep')
      assert.ok(sep)
      assert.equal(item.classList.contains('inspector-tab-context-item'), true)
      assert.equal(item.textContent?.trim(), '轨迹')
      assert.ok(item.querySelector('svg'))
      const children = [...menu.children]
      assert.ok(children.indexOf(sep) < children.indexOf(item))
      assert.ok(children.indexOf(item) < children.indexOf(shareItem))
      assert.ok(children.indexOf(shareItem) < children.indexOf(configItem))

      fireEvent.click(item)

      await waitFor(() => {
        assert.equal(view.queryByTestId('chat-header-more-menu'), null)
      })
      assert.equal(ensureTrajectory.mock.calls.length, 1)
      assert.deepEqual(events, [
        { type: 'biu:workbench-open', detail: null },
        { type: 'biu:workbench-tab', detail: { tabId: 'trajectory', focus: true } },
      ])
    } finally {
      offOpen()
      offTab()
    }
  })

  it('removes the standalone trajectory button from the chat header right toolbar', () => {
    const shellSource = readFileSync(resolve(import.meta.dirname, './index.tsx'), 'utf8')
    const match = shellSource.match(/<div className="chat-view-header-right">([\s\S]*?)<\/div>/)
    assert.ok(match, 'expected chat-view-header-right toolbar')
    assert.doesNotMatch(match[1]!, /<ChatHeaderTrajectoryButton\b/)
    assert.match(match[1]!, /<ChatHeaderMoreMenu\b/)
  })

  it('opens a collapsed Workbench and activates the trajectory tab when clicking trajectory in the more menu', async () => {
    const ctx = new Context()
    await ctx.plugin(slots)
    ctx.slots.fill('root', () => null, {
      children: {
        'workbench-tabs': { kind: 'list' },
        'inspector-panels': { kind: 'list' },
      },
    })
    const slotSvc = ctx.get('slots') as SlotsService
    slotSvc.place('workbench-tabs', () => <div data-testid="trajectory-tab-content">Trajectory Content</div>, {
      key: 'trajectory',
      order: 20,
      props: () => ({
        tabId: 'trajectory',
        tabLabel: '轨迹',
        centerKinds: ['session'],
        requiresSession: true,
        ensureTrajectory: true,
        focusOnCall: true,
      }),
    })

    const state = {
      sessions: [makeSession('s-1', '研发助手')],
      agentId: 's-1',
      busyAgents: {},
      focusCallId: null,
      inspectorReady: true,
      sessionInspector: undefined,
    }
    const ensureTrajectory = vi.fn(async () => undefined)
    const releaseTrajectory = vi.fn()
    const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
    const sessionView = {
      get: () => state,
      patchInspector: async () => undefined,
      ensureTrajectory,
      releaseTrajectory,
      clearInspectCall: () => undefined,
    } as unknown as SessionViewService

    let openFired = 0
    function Harness() {
      const [open, setOpen] = useState(false)
      useEffect(() => {
        return onAppEvent('biu:workbench-open', () => {
          openFired += 1
          setOpen(true)
        })
      }, [])
      return (
        <>
          <ChatHeaderMoreMenu
            useSessionView={useSessionView}
            sessionView={sessionView}
            localOnly={false}
            onStartRename={() => undefined}
            onOpenConfig={() => undefined}
          />
          <Workbench
            open={open}
            width={520}
            onWidthChange={() => undefined}
            useSessionView={useSessionView}
            sessionView={sessionView}
            slots={slotSvc}
            renderSlot={() => null}
          />
        </>
      )
    }

    const view = render(<Harness />)
    assert.equal(
      view.getByTestId('session-inspector').classList.contains('is-closed'),
      true,
      'workbench starts collapsed',
    )

    openMoreMenu(view)
    const trajectoryItem = await view.findByTestId('chat-more-trajectory')
    await act(async () => {
      fireEvent.click(trajectoryItem)
    })

    assert.equal(openFired, 1)
    assert.ok(ensureTrajectory.mock.calls.length >= 1)
    await waitFor(() => {
      assert.equal(view.queryByTestId('chat-header-more-menu'), null)
      assert.equal(view.getByTestId('session-inspector').classList.contains('is-closed'), false)
      const pane = view.getByTestId('inspector-trajectory')
      assert.equal(pane.classList.contains('is-active'), true)
      assert.ok(view.getByTestId('trajectory-tab-content'))
    })
  })
})

describe('sidebar ACP session row layout', () => {
  const rowMainProps = {
    draggable: false as const,
    onDragStart: () => undefined,
    className: 'chat-session-row-main flex h-full min-w-0 flex-1 items-center gap-1.5',
    'data-dock-tip-at': 'e' as const,
  }

  it('pins the borderless 14px ACP icon in endTrail after star and more buttons with clean spacing and 16px mascot', () => {
    const item: SessionListItem = {
      id: 'acp-1',
      title: '玫蛋暖',
      eventCount: 1,
      updatedAt: Date.now(),
      runtime: 'acp',
      acp: { preset: 'agy', command: 'agy' },
    }
    const view = render(
      <MemoryRouter initialEntries={['/agents/acp-1']}>
        <SessionRow
          item={item}
          active
          busy={false}
          dancing={false}
          creator={{ id: 'u-1', name: 'Alice' }}
          rowMainProps={rowMainProps}
          onDelete={() => undefined}
          onPin={() => undefined}
        />
      </MemoryRouter>,
    )

    const row = view.container.querySelector('.chat-session-row')!
    const children = [...row.children]
    const creator = view.getByTestId('sidebar-session-creator-avatar')
    const starBtn = row.querySelector<HTMLButtonElement>('.chat-session-row-star')!
    const moreBtn = view.getByTestId('sidebar-row-more')
    const badge = view.getByTestId('sidebar-session-acp-badge')
    const timeEl = view.getByTestId('sidebar-session-time')
    const mascotSvg = row.querySelector('svg[width="16"][height="16"]')
    const acpSvg = badge.querySelector('svg')

    assert.ok(mascotSvg, 'expected session mascot to render at 16px')
    assert.ok(timeEl.classList.contains('sidebar-session-time'))
    assert.ok(creator.classList.contains('ml-1.5'))
    assert.ok(badge.classList.contains('sidebar-runtime-badge'))
    assert.equal(badge.classList.contains('ml-0.5'), false)
    assert.ok(badge.classList.contains('m-0'))
    assert.ok(badge.classList.contains('size-6'))
    assert.equal(badge.textContent, '')
    assert.equal(acpSvg?.getAttribute('width'), '14')
    assert.equal(acpSvg?.getAttribute('height'), '14')
    assert.equal(acpSvg?.getAttribute('data-acp-icon'), 'agy')
    assert.ok(children.indexOf(creator) < children.indexOf(starBtn))
    assert.ok(children.indexOf(starBtn) < children.indexOf(moreBtn))
    assert.ok(children.indexOf(moreBtn) < children.indexOf(badge))
    assert.equal(children.at(-1), badge)

    const sidebarCss = readFileSync(resolve(import.meta.dirname, '../../../../web/sidebar.css'), 'utf8')
    assert.match(
      sidebarCss,
      /\.chat-session-row:has\(> \.chat-session-row-star, > \.chat-session-row-more\):is\(:hover, \.is-menu-open\)\s+\.sidebar-session-time/,
    )
  })

  it('renders compact relative time with full local tooltip, tabular-nums, and keeps pipeline step badge aligned', () => {
    vi.useFakeTimers()
    const base = new Date(2026, 11, 22, 14, 30, 0).getTime()
    vi.setSystemTime(base)
    setLocalePreference('zh-CN')
    try {
      const updatedAt = base - 2 * 60 * 60_000 - 15_000
      const item: SessionListItem = {
        id: 'rel-1',
        title: '侧栏时间戳测试',
        eventCount: 2,
        updatedAt,
      }
      const view = render(
        <MemoryRouter initialEntries={['/agents/rel-1']}>
          <SessionRow
            item={item}
            active={false}
            busy={false}
            dancing={false}
            pipelineStep={{ layer: 2, completed: true, blocked: false, prereqCompleted: 1, prereqTotal: 1 }}
            rowMainProps={rowMainProps}
            onDelete={() => undefined}
            onPin={() => undefined}
          />
        </MemoryRouter>,
      )

      const timeEl = view.getByTestId('sidebar-session-time')
      assert.equal(timeEl.textContent, '2小时')
      assert.ok(timeEl.classList.contains('tabular-nums'))
      assert.ok(timeEl.classList.contains('shrink-0'))
      assert.ok(timeEl.classList.contains('whitespace-nowrap'))
      const title = timeEl.getAttribute('title') ?? ''
      assert.ok(title.includes('2026'))
      assert.ok(title.includes('12:29:45'))

      // Circular pipeline step badge sits in endTrail right before the runtime icon; mascot stays intact
      const row = view.container.querySelector('.chat-session-row')!
      const mainEl = row.querySelector('.chat-session-row-main')!
      const stepBadge = view.getByTestId('sidebar-pipeline-step-badge')
      const runtimeBadge = view.getByTestId('sidebar-session-native-badge')
      assert.ok(mainEl.contains(timeEl))
      assert.ok(mainEl.querySelector('.sidebar-mascot'))
      assert.equal(mainEl.contains(stepBadge), false)
      const children = [...row.children]
      assert.equal(children.indexOf(stepBadge) + 1, children.indexOf(runtimeBadge))
      assert.equal(children.at(-1), runtimeBadge)

      // Switching locale updates the compact label
      act(() => {
        setLocalePreference('en-US')
      })
      assert.equal(timeEl.textContent, '2h')
    } finally {
      resetI18nForTesting()
      vi.useRealTimers()
    }
  })

  it('ticks minute-by-minute while visible and pauses while document is hidden', () => {
    vi.useFakeTimers()
    const base = new Date(2026, 11, 22, 14, 30, 0).getTime()
    vi.setSystemTime(base)
    setLocalePreference('zh-CN')
    const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    let visibility: DocumentVisibilityState = 'visible'
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    })
    try {
      const item: SessionListItem = {
        id: 'tick-1',
        title: '刚刚更新',
        eventCount: 1,
        updatedAt: base,
      }
      const view = render(
        <MemoryRouter initialEntries={['/agents/tick-1']}>
          <SessionRow
            item={item}
            active={false}
            busy={false}
            dancing={false}
            rowMainProps={rowMainProps}
            onDelete={() => undefined}
            onPin={() => undefined}
          />
        </MemoryRouter>,
      )

      const timeEl = view.getByTestId('sidebar-session-time')
      assert.equal(timeEl.textContent, '刚刚')

      act(() => {
        vi.advanceTimersByTime(60_000)
      })
      assert.equal(timeEl.textContent, '1分钟')

      act(() => {
        vi.advanceTimersByTime(60_000)
      })
      assert.equal(timeEl.textContent, '2分钟')

      // Hidden tab does not trigger re-renders / label jumps
      visibility = 'hidden'
      act(() => {
        vi.advanceTimersByTime(3 * 60_000)
      })
      assert.equal(timeEl.textContent, '2分钟')

      // Becoming visible again immediately catches up
      visibility = 'visible'
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      assert.equal(timeEl.textContent, '5分钟')
    } finally {
      if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility)
      else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
      resetI18nForTesting()
      vi.useRealTimers()
    }
  })

  it('hides the ACP badge in iconRail mode and uses an 18px mascot', () => {
    const item: SessionListItem = {
      id: 'acp-2',
      title: '玫蛋暖',
      eventCount: 1,
      updatedAt: Date.now(),
      runtime: 'acp',
      acp: { preset: 'agy', command: 'agy' },
    }
    const view = render(
      <MemoryRouter initialEntries={['/agents/acp-2']}>
        <SessionRow
          item={item}
          active={false}
          iconRail
          busy={false}
          dancing={false}
          rowMainProps={rowMainProps}
          onDelete={() => undefined}
          onPin={() => undefined}
        />
      </MemoryRouter>,
    )

    assert.equal(view.queryByTestId('sidebar-session-acp-badge'), null)
    assert.equal(view.queryByTestId('sidebar-session-native-badge'), null)
    assert.ok(view.container.querySelector('svg[width="18"][height="18"]'))
  })

  it('pins the 14px BIU official round blue logo in endTrail for native BIU sessions', () => {
    const item: SessionListItem = {
      id: 'native-1',
      title: '测试10',
      eventCount: 1,
      updatedAt: Date.now(),
    }
    const view = render(
      <MemoryRouter initialEntries={['/agents/native-1']}>
        <SessionRow
          item={item}
          active={false}
          busy={false}
          dancing={false}
          rowMainProps={rowMainProps}
          onDelete={() => undefined}
          onPin={() => undefined}
        />
      </MemoryRouter>,
    )

    const row = view.container.querySelector('.chat-session-row')!
    const badge = view.getByTestId('sidebar-session-native-badge')
    const svg = badge.querySelector('svg')
    assert.equal([...row.children].at(-1), badge)
    assert.ok(badge.classList.contains('sidebar-runtime-badge'))
    assert.equal(badge.classList.contains('ml-0.5'), false)
    assert.ok(badge.classList.contains('m-0'))
    assert.ok(badge.classList.contains('size-6'))
    assert.equal(svg?.getAttribute('data-biu-official-avatar'), 'brand-mark')
    assert.equal(svg?.getAttribute('width'), '14')
    assert.equal(svg?.getAttribute('height'), '14')
  })

  it('renders the right-most runtime badge as a static span with engine-name tooltip and does not open a terminal tab on click', () => {
    const received: Array<OpenTerminalTabEventDetail | undefined> = []
    const off = onAppEvent('biu:open-terminal-tab', (detail) => {
      received.push(detail)
    })
    try {
      const onOpen = vi.fn()
      const acpItem: SessionListItem = {
        id: 'acp-cli-1',
        title: '架构问题排查',
        eventCount: 2,
        updatedAt: Date.now(),
        project: { name: 'cordis-web', path: '/Users/a97/Documents/ChatGPT/cordis-web', boundAt: 1 },
        runtime: 'acp',
        acp: { preset: 'claude-code', command: 'claude' },
      }
      const nativeItem: SessionListItem = {
        id: 'native-cli-1',
        title: '测试6',
        eventCount: 2,
        updatedAt: Date.now(),
        project: { name: 'cordis-web', path: '/Users/a97/Documents/ChatGPT/cordis-web', boundAt: 1 },
      }

      const view = render(
        <MemoryRouter initialEntries={['/w/default']}>
          <SessionRow
            item={acpItem}
            active={false}
            busy={false}
            dancing={false}
            rowMainProps={rowMainProps}
            onDelete={() => undefined}
            onPin={() => undefined}
            onOpen={onOpen}
          />
          <SessionRow
            item={nativeItem}
            active={false}
            busy={false}
            dancing={false}
            rowMainProps={rowMainProps}
            onDelete={() => undefined}
            onPin={() => undefined}
            onOpen={onOpen}
          />
        </MemoryRouter>,
      )

      const acpBadge = view.getByTestId('sidebar-session-acp-badge')
      const nativeBadge = view.getByTestId('sidebar-session-native-badge')

      assert.equal(acpBadge.tagName, 'SPAN')
      assert.equal(nativeBadge.tagName, 'SPAN')
      assert.equal(acpBadge.classList.contains('cursor-pointer'), false)
      assert.equal(acpBadge.classList.contains('hover:scale-110'), false)
      assert.equal(nativeBadge.classList.contains('cursor-pointer'), false)
      assert.equal(nativeBadge.classList.contains('hover:scale-110'), false)
      assert.equal(acpBadge.getAttribute('title'), 'Claude')
      assert.equal(acpBadge.getAttribute('aria-label'), 'Claude')
      assert.equal(nativeBadge.getAttribute('title'), 'BIU CLI')
      assert.equal(nativeBadge.getAttribute('aria-label'), 'BIU CLI')

      fireEvent.click(acpBadge)
      fireEvent.click(nativeBadge)

      assert.equal(onOpen.mock.calls.length, 0)
      assert.deepEqual(received, [])
    } finally {
      off()
    }
  })
})

describe('chat header more menu embeds shared layout preferences', () => {
  it('renders anchored LayoutPrefsMenu with all 4 preferences and supports interactive toggling', async () => {
    const state = { sessions: [makeSession('s-1', '研发助手')], agentId: 's-1' }
    const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
    const sessionView = {
      get: () => state,
      setSessionTitle: async () => undefined,
      refreshSessions: async () => undefined,
    } as unknown as SessionViewService

    const toggles: string[] = []
    let mockPrefs = { wide: false, outlinePin: false, navPin: false }
    let mockTheme: 'light' | 'dark' = 'light'

    const unregister = registerShellDataBridge({
      getPagePrefs: () => ({ ...mockPrefs }),
      LayoutPrefsMenu: (props: Record<string, unknown>) => {
        const [theme, setTheme] = useState<'light' | 'dark'>(mockTheme)
        const [prefs, setPrefs] = useState(
          (props.prefs as typeof mockPrefs | undefined) ?? mockPrefs,
        )
        return (
          <div data-testid="mock-chat-layout-prefs-menu" className={String(props.className ?? '')}>
            <button
              type="button"
              data-testid="mock-theme-light"
              aria-pressed={theme === 'light'}
              onClick={() => {
                mockTheme = 'light'
                setTheme('light')
                toggles.push('theme:light')
              }}
            >
              日间
            </button>
            <button
              type="button"
              data-testid="mock-theme-dark"
              aria-pressed={theme === 'dark'}
              onClick={() => {
                mockTheme = 'dark'
                setTheme('dark')
                toggles.push('theme:dark')
              }}
            >
              夜间
            </button>
            <button
              type="button"
              data-testid="mock-wide"
              aria-checked={prefs.wide}
              onClick={() => {
                mockPrefs = { ...mockPrefs, wide: !prefs.wide }
                setPrefs(mockPrefs)
                toggles.push(`wide:${mockPrefs.wide}`)
              }}
            >
              宽屏
            </button>
            <button
              type="button"
              data-testid="mock-outline-pin"
              aria-checked={prefs.outlinePin}
              onClick={() => {
                mockPrefs = { ...mockPrefs, outlinePin: !prefs.outlinePin }
                setPrefs(mockPrefs)
                toggles.push(`outlinePin:${mockPrefs.outlinePin}`)
              }}
            >
              目录常驻
            </button>
            <button
              type="button"
              data-testid="mock-nav-pin"
              aria-checked={prefs.navPin}
              onClick={() => {
                mockPrefs = { ...mockPrefs, navPin: !prefs.navPin }
                setPrefs(mockPrefs)
                toggles.push(`navPin:${mockPrefs.navPin}`)
              }}
            >
              翻页常驻
            </button>
          </div>
        )
      },
    })

    try {
      const view = render(
        <ChatHeaderMoreMenu
          useSessionView={useSessionView}
          sessionView={sessionView}
          localOnly={false}
          onStartRename={() => undefined}
          onOpenConfig={() => undefined}
        />,
      )
      const trigger = view.getByTestId('chat-header-more')
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false })
      fireEvent.click(trigger)

      const menu = await waitFor(() => view.getByTestId('chat-header-more-menu'))
      assert.equal(menu.classList.contains('inspector-pane-more-menu'), true)
      const wrap = view.getByTestId('chat-more-layout-prefs')
      assert.equal(wrap.classList.contains('inspector-pane-layout-prefs'), true)
      const prefsMenu = view.getByTestId('mock-chat-layout-prefs-menu')
      assert.equal(prefsMenu.classList.contains('is-anchored'), true)
      assert.match(prefsMenu.textContent ?? '', /日间/)
      assert.match(prefsMenu.textContent ?? '', /夜间/)
      assert.match(prefsMenu.textContent ?? '', /宽屏/)
      assert.match(prefsMenu.textContent ?? '', /目录常驻/)
      assert.match(prefsMenu.textContent ?? '', /翻页常驻/)

      // Toggling preferences keeps the menu open and updates each setting interactively.
      fireEvent.click(view.getByTestId('mock-theme-dark'))
      fireEvent.click(view.getByTestId('mock-theme-light'))
      fireEvent.click(view.getByTestId('mock-wide'))
      fireEvent.click(view.getByTestId('mock-outline-pin'))
      fireEvent.click(view.getByTestId('mock-nav-pin'))

      assert.deepEqual(toggles, [
        'theme:dark',
        'theme:light',
        'wide:true',
        'outlinePin:true',
        'navPin:true',
      ])
      assert.ok(view.queryByTestId('chat-header-more-menu'))
    } finally {
      unregister()
    }
  })

  it('applies wide-page preference to main chat max-width in style.css', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../../../../web/style.css'), 'utf8')
    assert.match(
      css,
      /html\[data-wide-page="1"\] \.app-shell-agent \[data-testid="agent-center"\] \.chat-pane\s*\{[^}]*--biu-chat-max-width:\s*none/s,
    )
  })
})
