/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { onAppEvent, type OpenTerminalTabEventDetail } from '@biu/web-client/app-events'
import type { SessionListItem, SessionViewService } from '@biu/web-session-view'
import { ChatSidebar } from './chat-sidebar.tsx'
import { SessionRow } from './chat-sidebar-session-row.tsx'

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

describe('agent sidebar fold for trajectory & usage with in-place breadcrumb', () => {
  it('toggles trajectory and usage links under an agent row and links to ?view=trajectory / ?view=usage', () => {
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

    // Collapsed by default so unexpanded sessions do not render extra sub-rows
    assert.equal(view.queryByTestId('sidebar-session-subviews-s-1'), null)

    // Clicking the fold button expands 轨迹 and 用量 under that agent
    const foldBtn = view.getByTestId('sidebar-session-fold-s-1')
    assert.equal(foldBtn.getAttribute('aria-expanded'), 'false')
    fireEvent.click(foldBtn)
    assert.equal(foldBtn.getAttribute('aria-expanded'), 'true')

    const trajLink = view.getByTestId('sidebar-session-trajectory-s-1')
    assert.equal(trajLink.getAttribute('href'), '/agents/s-1?view=trajectory')

    // Clicking again collapses it cleanly
    fireEvent.click(foldBtn)
    assert.equal(view.queryByTestId('sidebar-session-subviews-s-1'), null)
  })

  it('auto-expands the active agent when ?view=trajectory is active and highlights active agent and trajectory sub-item', () => {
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

    const trajLink = view.getByTestId('sidebar-session-trajectory-s-1')
    assert.ok(trajLink.closest('.chat-session-row')?.classList.contains('is-active'))
    const parentRow = view.container.querySelector('[data-biu-kind="agent"][data-biu-id="s-1"]')
    assert.equal(parentRow?.classList.contains('is-active'), true)
    assert.equal(parentRow?.getAttribute('data-biu-path'), '/agents/s-1')
    const inactiveRow = view.container.querySelector('[data-biu-kind="agent"][data-biu-id="s-2"]')
    assert.equal(inactiveRow?.classList.contains('is-active'), false)
    assert.equal(view.queryByTestId('sidebar-session-subviews-s-2'), null)
  })

  it('renders only a single trajectory sub-row without usage sub-row when expanded', () => {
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

    fireEvent.click(view.getByTestId('sidebar-session-fold-s-1'))
    const subviews = view.getByTestId('sidebar-session-subviews-s-1')
    const subRows = subviews.querySelectorAll('.chat-session-row')
    assert.equal(subRows.length, 1, 'expanded agent subviews should contain only the single trajectory row')
    assert.ok(view.getByTestId('sidebar-session-trajectory-s-1'))
    assert.equal(view.queryByTestId('sidebar-session-usage-s-1'), null)
    assert.equal(subviews.classList.contains('pl-[11px]'), false, 'sub-row wrapper must not shift row background pill right')
  })

  it('remeasures virtual row offsets when expanding and collapsing trajectory sub-row without blank gaps', () => {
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

    const secondRowSlot = () => view.container.querySelector<HTMLElement>('[data-session-window] > [data-index="1"]')
    assert.equal(secondRowSlot()?.style.transform, 'translateY(33px)')

    const foldBtn = view.getByTestId('sidebar-session-fold-s-1')
    fireEvent.click(foldBtn)
    assert.equal(secondRowSlot()?.style.transform, 'translateY(66px)')

    fireEvent.click(foldBtn)
    assert.equal(secondRowSlot()?.style.transform, 'translateY(33px)')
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
    assert.ok(badge.classList.contains('ml-1.5'))
    assert.ok(badge.classList.contains('size-4'))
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
    assert.ok(badge.classList.contains('ml-1.5'))
    assert.ok(badge.classList.contains('size-4'))
    assert.equal(svg?.getAttribute('data-biu-official-avatar'), 'brand-mark')
    assert.equal(svg?.getAttribute('width'), '14')
    assert.equal(svg?.getAttribute('height'), '14')
  })

  it('opens the matching CLI terminal in workbench when clicking the right-most runtime badge without opening the row', () => {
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

      fireEvent.click(view.getByTestId('sidebar-session-acp-badge'))
      fireEvent.click(view.getByTestId('sidebar-session-native-badge'))

      assert.equal(onOpen.mock.calls.length, 0)
      assert.deepEqual(received, [
        {
          cliId: 'claude-code',
          mode: 'interactive',
          cwd: '/Users/a97/Documents/ChatGPT/cordis-web',
          title: '架构问题排查',
          agentId: 'acp-cli-1',
        },
        {
          cliId: 'biu',
          mode: 'interactive',
          cwd: '/Users/a97/Documents/ChatGPT/cordis-web',
          title: '测试6',
          initialCommand: 'biu attach native-cli-1',
          agentId: 'native-cli-1',
        },
      ])
    } finally {
      off()
    }
  })
})
