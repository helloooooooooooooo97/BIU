/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import type { SessionListItem, SessionViewService } from '@biu/web-session-view'
import type { AgentActivityState } from '@biu/public-mascot'
import { ChatSidebar } from './chat-sidebar.tsx'
import { ShellSidebarFrame } from './shell-sidebar-frame.tsx'
import { ShellNavPinnedAgents } from './shell-nav-pinned-agents.tsx'
import {
  getNavPinnedAgentIds,
  setAgentNavPinned,
} from './sidebar-nav-pins.tsx'
import { ChatHeaderMoreMenu } from './chat-session-title.tsx'

function makeSession(id: string, title: string, extra?: Partial<SessionListItem>): SessionListItem {
  return { id, title, eventCount: 2, updatedAt: Date.now(), ...extra }
}

function createMockSessionView(
  sessions: SessionListItem[],
  activeId: string,
  agentStates: Record<string, AgentActivityState> = {},
) {
  const state = {
    sessions,
    agentId: activeId,
    agentStates,
    busyAgents: {} as Record<string, true>,
  }
  const loadCalls: string[] = []
  const listeners = new Set<() => void>()

  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    subscribe: (cb: () => void) => {
      listeners.add(cb)
      return () => {
        listeners.delete(cb)
      }
    },
    newSession: async () => 'new-id',
    load: async (id: string) => {
      loadCalls.push(id)
    },
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
    setSessionTitle: async () => undefined,
    refreshSessions: async () => undefined,
    ensureTrajectory: async () => undefined,
  } as unknown as SessionViewService

  const emit = () => {
    for (const listener of listeners) listener()
  }

  return { state, useSessionView, sessionView, loadCalls, emit }
}

function LocationProbe() {
  const loc = useLocation()
  return <div data-testid="location-probe">{loc.pathname}</div>
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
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
  localStorage.clear()
  sessionStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('pin agent to sidebar navigation below settings', () => {
  it('toggles nav pin via agent row more menu without touching star/pinned state', () => {
    const sessions = [
      makeSession('agent-a', 'BIU控制中心', { pinned: true }),
      makeSession('agent-b', '分析助手', { pinned: false }),
    ]
    const mock = createMockSessionView(sessions, 'agent-a')

    const view = render(
      <MemoryRouter initialEntries={['/agents/agent-a']}>
        <ChatSidebar
          routeAgentId="agent-a"
          useSessionView={mock.useSessionView}
          sessionView={mock.sessionView}
        />
      </MemoryRouter>,
    )

    const rowB = view.container.querySelector<HTMLElement>('[data-biu-kind="agent"][data-biu-id="agent-b"]')!
    fireEvent.click(rowB.querySelector<HTMLButtonElement>('[data-testid="sidebar-row-more"]')!)
    const pinItem = view.getByTestId('sidebar-row-menu-nav-pin')
    assert.equal(pinItem.textContent?.includes('固定到导航'), true)

    // Menu ordering: config < rename < auto-name < nav-pin < separator < delete
    const menu = view.getByTestId('sidebar-row-menu')
    const children = [...menu.children]
    const autoNameItem = view.getByTestId('sidebar-row-menu-auto-name')
    const sep = menu.querySelector('[role="separator"]')!
    const deleteItem = view.getByTestId('sidebar-row-menu-delete')
    assert.ok(children.indexOf(autoNameItem) < children.indexOf(pinItem))
    assert.ok(children.indexOf(pinItem) < children.indexOf(sep))
    assert.ok(children.indexOf(sep) < children.indexOf(deleteItem))

    fireEvent.click(pinItem)
    assert.deepEqual([...getNavPinnedAgentIds()], ['agent-b'])
    // Existing star/pinned flag untouched
    assert.equal(sessions[0]!.pinned, true)
    assert.equal(sessions[1]!.pinned, false)

    // Re-open menu shows "从导航取消固定"
    fireEvent.click(rowB.querySelector<HTMLButtonElement>('[data-testid="sidebar-row-more"]')!)
    const unpinItem = view.getByTestId('sidebar-row-menu-nav-pin')
    assert.equal(unpinItem.textContent?.includes('从导航取消固定'), true)
    fireEvent.click(unpinItem)
    assert.deepEqual([...getNavPinnedAgentIds()], [])
  })

  it('renders nothing when no agents are pinned, and renders directly below Settings and above Channels when pinned', () => {
    const sessions = [
      makeSession('ctrl-1', '主控 Agent'),
      makeSession('worker-2', '工作 Agent'),
    ]
    const mock = createMockSessionView(sessions, 'ctrl-1', { 'ctrl-1': 'working' })

    const view = render(
      <MemoryRouter initialEntries={['/agents/ctrl-1']}>
        <ShellSidebarFrame
          visible
          onSettings={() => undefined}
          navPinnedSlot={
            <ShellNavPinnedAgents
              routeAgentId="ctrl-1"
              useSessionView={mock.useSessionView}
              sessionView={mock.sessionView}
            />
          }
        >
          <ChatSidebar
            routeAgentId="ctrl-1"
            useSessionView={mock.useSessionView}
            sessionView={mock.sessionView}
            channelsHeader={<div data-testid="mock-channels-header">频道</div>}
          />
        </ShellSidebarFrame>
        <LocationProbe />
      </MemoryRouter>,
    )

    // Empty state takes zero space
    assert.equal(view.queryByTestId('shell-nav-pinned'), null)

    // Pin two agents in specific order
    act(() => {
      setAgentNavPinned('worker-2', true)
      setAgentNavPinned('ctrl-1', true)
    })

    const places = view.getByTestId('shell-side-places')
    const pinnedNav = view.getByTestId('shell-nav-pinned')
    const channels = view.getByTestId('mock-channels-header')

    // DOM order: settings (inside shell-side-places) < shell-nav-pinned < channels
    assert.ok(places.compareDocumentPosition(pinnedNav) & Node.DOCUMENT_POSITION_FOLLOWING)
    assert.ok(pinnedNav.compareDocumentPosition(channels) & Node.DOCUMENT_POSITION_FOLLOWING)

    // Order matches pin order (worker-2 then ctrl-1)
    const items = view.getAllByTestId('shell-nav-pinned-item')
    assert.deepEqual(
      items.map((el) => el.getAttribute('data-biu-id')),
      ['worker-2', 'ctrl-1'],
    )
    // Active highlight on current agent
    assert.equal(items[0]!.classList.contains('is-active'), false)
    assert.equal(items[1]!.classList.contains('is-active'), true)
    // Status dot only for non-idle agent
    assert.equal(items[0]!.querySelector('[data-testid="shell-nav-pinned-status"]'), null)
    assert.equal(
      items[1]!.querySelector('[data-testid="shell-nav-pinned-status"]')?.getAttribute('data-agent-status'),
      'working',
    )

    // Clicking navigates and calls sessionView.load
    const link = items[0]!.querySelector('a')!
    fireEvent.click(link)
    assert.deepEqual(mock.loadCalls, ['worker-2'])
    assert.equal(view.getByTestId('location-probe').textContent, '/agents/worker-2')

    // Unpin button removes from nav
    fireEvent.click(items[0]!.querySelector<HTMLButtonElement>('[data-testid="shell-nav-pinned-unpin"]')!)
    assert.deepEqual([...getNavPinnedAgentIds()], ['ctrl-1'])
    assert.equal(view.getAllByTestId('shell-nav-pinned-item').length, 1)
  })

  it('safely filters deleted or missing pinned agents without throwing', () => {
    setAgentNavPinned('deleted-agent', true)
    setAgentNavPinned('alive-agent', true)

    const mock = createMockSessionView([makeSession('alive-agent', '存活代理')], 'alive-agent')
    const view = render(
      <MemoryRouter initialEntries={['/agents/alive-agent']}>
        <ShellNavPinnedAgents
          routeAgentId="alive-agent"
          useSessionView={mock.useSessionView}
          sessionView={mock.sessionView}
        />
      </MemoryRouter>,
    )

    const items = view.getAllByTestId('shell-nav-pinned-item')
    assert.deepEqual(
      items.map((el) => el.getAttribute('data-biu-id')),
      ['alive-agent'],
    )
  })

  it('returns null when all pinned agents are missing', () => {
    setAgentNavPinned('ghost-1', true)
    const mock = createMockSessionView([makeSession('other-1', '其他代理')], 'other-1')
    const view = render(
      <MemoryRouter initialEntries={['/agents/other-1']}>
        <ShellNavPinnedAgents
          routeAgentId="other-1"
          useSessionView={mock.useSessionView}
          sessionView={mock.sessionView}
        />
      </MemoryRouter>,
    )
    assert.equal(view.queryByTestId('shell-nav-pinned'), null)
  })

  it('supports pin/unpin toggle from chat header more menu', async () => {
    const mock = createMockSessionView([makeSession('hdr-1', 'Header Agent')], 'hdr-1')
    const view = render(
      <MemoryRouter initialEntries={['/agents/hdr-1']}>
        <ChatHeaderMoreMenu
          useSessionView={mock.useSessionView}
          sessionView={mock.sessionView}
          localOnly={false}
          onStartRename={() => undefined}
          onOpenConfig={() => undefined}
        />
      </MemoryRouter>,
    )

    fireEvent.pointerDown(view.getByTestId('chat-header-more'), { button: 0, ctrlKey: false })
    const pinBtn = await view.findByTestId('chat-more-nav-pin')
    assert.equal(pinBtn.textContent?.includes('固定到导航'), true)
    fireEvent.click(pinBtn)
    assert.deepEqual([...getNavPinnedAgentIds()], ['hdr-1'])
  })

  it('isolates pinned agents per workspaceId in storage', () => {
    sessionStorage.setItem('biu.workspaceId', 'ws-one')
    setAgentNavPinned('a1', true)
    assert.deepEqual([...getNavPinnedAgentIds()], ['a1'])

    sessionStorage.setItem('biu.workspaceId', 'ws-two')
    assert.deepEqual([...getNavPinnedAgentIds()], [])
    setAgentNavPinned('b1', true)
    assert.deepEqual([...getNavPinnedAgentIds()], ['b1'])

    sessionStorage.setItem('biu.workspaceId', 'ws-one')
    assert.deepEqual([...getNavPinnedAgentIds()], ['a1'])
  })

  it('keeps nav-pinned agents visible regardless of agent section status/starred/quick filters, and still filters deleted agents', () => {
    localStorage.setItem(
      'biu.sidebar.agents.view',
      JSON.stringify({
        groupBy: 'none',
        orderBy: 'updated',
        status: 'busy',
        starred: 'starred',
        showTime: true,
        showTreeGuides: false,
      }),
    )

    const idleUnstarredPinned = makeSession('pinned-idle', '空闲主控代理', { pinned: false })
    const workingStarred = makeSession('working-1', '运行中代理', { pinned: true })
    const mock = createMockSessionView(
      [idleUnstarredPinned, workingStarred],
      'working-1',
      { 'pinned-idle': 'idle', 'working-1': 'working' },
    )

    act(() => {
      setAgentNavPinned('pinned-idle', true)
    })

    const view = render(
      <MemoryRouter initialEntries={['/agents/working-1']}>
        <ShellSidebarFrame
          visible
          onSettings={() => undefined}
          navPinnedSlot={
            <ShellNavPinnedAgents
              routeAgentId="working-1"
              useSessionView={mock.useSessionView}
              sessionView={mock.sessionView}
            />
          }
        >
          <ChatSidebar
            routeAgentId="working-1"
            useSessionView={mock.useSessionView}
            sessionView={mock.sessionView}
          />
        </ShellSidebarFrame>
      </MemoryRouter>,
    )

    // Pinned idle unstarred agent stays visible below Settings
    const pinnedNav = view.getByTestId('shell-nav-pinned')
    assert.deepEqual(
      [...pinnedNav.querySelectorAll('[data-testid="shell-nav-pinned-item"]')].map((el) =>
        el.getAttribute('data-biu-id'),
      ),
      ['pinned-idle'],
    )

    // Meanwhile, it IS hidden inside the filtered Agents section
    const scrollArea = view.container.querySelector('[data-chat-scroll]')!
    assert.equal(scrollArea.querySelector('[data-biu-id="pinned-idle"]'), null)
    assert.ok(scrollArea.querySelector('[data-biu-id="working-1"]'))

    // Clicking the working quick-filter pill keeps the idle pinned agent visible in nav
    fireEvent.click(view.getByTestId('sidebar-working-filter'))
    assert.deepEqual(
      [...view.getByTestId('shell-nav-pinned').querySelectorAll('[data-testid="shell-nav-pinned-item"]')].map((el) =>
        el.getAttribute('data-biu-id'),
      ),
      ['pinned-idle'],
    )
    assert.equal(scrollArea.querySelector('[data-biu-id="pinned-idle"]'), null)

    // Deleting the pinned agent safely removes it from the nav section without throwing
    act(() => {
      mock.state.sessions = [workingStarred]
      mock.emit()
    })
    assert.equal(view.queryByTestId('shell-nav-pinned'), null)
  })
})
