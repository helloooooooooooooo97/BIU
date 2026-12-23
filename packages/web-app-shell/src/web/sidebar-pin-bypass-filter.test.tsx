/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import type { SessionListItem, SessionViewService } from '@biu/web-session-view'
import type { AgentActivityState } from '@biu/public-mascot'
import { ChatSidebar } from './chat-sidebar.tsx'
import { ChatHeaderMoreMenu } from './chat-session-title.tsx'
import { LEGACY_NAV_PINNED_AGENTS_STORAGE_KEY } from './chat-sidebar-helpers.ts'
import { ShellLeftSidebarPane } from './shell-dock-pins.tsx'

function makeSession(id: string, title: string, extra?: Partial<SessionListItem>): SessionListItem {
  return { id, title, eventCount: 2, updatedAt: Date.now(), ...extra }
}

function createMockSessionView(
  initialSessions: SessionListItem[],
  activeId: string,
  agentStates: Record<string, AgentActivityState> = {},
) {
  const state = {
    sessions: initialSessions,
    agentId: activeId,
    agentStates,
    busyAgents: {} as Record<string, true>,
  }
  const pinCalls: Array<{ id: string; pinned: boolean }> = []
  const listeners = new Set<() => void>()

  const emit = () => {
    for (const listener of listeners) listener()
  }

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
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async (id: string, pinned: boolean) => {
      pinCalls.push({ id, pinned })
      state.sessions = state.sessions.map((item) => (item.id === id ? { ...item, pinned } : item))
      emit()
    },
    setSessionTitle: async () => undefined,
    refreshSessions: async () => undefined,
    ensureTrajectory: async () => undefined,
  } as unknown as SessionViewService

  return { state, useSessionView, sessionView, pinCalls, emit }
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

describe('unified agent pin stays in Agents section and bypasses filters', () => {
  it('does not render any pinned agents block below Settings in top navigation', async () => {
    const sessions = [
      makeSession('ctrl-1', '主控 Agent', { pinned: true }),
      makeSession('worker-2', '工作 Agent', { pinned: false }),
    ]
    const mock = createMockSessionView(sessions, 'ctrl-1', { 'ctrl-1': 'working' })

    const view = render(
      <MemoryRouter initialEntries={['/agents/ctrl-1']}>
        <ShellLeftSidebarPane
          visible
          narrow={false}
          drawerOpen={false}
          onCollapse={() => undefined}
          onExpand={() => undefined}
          onDrawerClose={() => undefined}
          onWidthChange={() => undefined}
          onWidthLive={() => undefined}
          showChatSidebar
          visitedChatSidebar
          routeAgentId="ctrl-1"
          routeChannelId={null}
          useSessionView={mock.useSessionView}
          sessionView={mock.sessionView}
          sidebarIconRail={false}
          channelsHeader={null}
          onSettings={() => undefined}
          onSearch={() => undefined}
          searchOpen={false}
          inspectorOpen={false}
          renderSlot={() => null}
        />
      </MemoryRouter>,
    )

    assert.equal(view.queryByTestId('shell-nav-pinned'), null)
    assert.equal(view.queryByTestId('shell-nav-pinned-item'), null)
    // Settings nav exists without any nav-pinned list under it
    assert.ok(view.getByTestId('shell-side-places'))
  })

  it('removes redundant Pin menu items and unifies on Star button (row) + Star item (chat header more menu)', async () => {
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
        <ChatHeaderMoreMenu
          useSessionView={mock.useSessionView}
          sessionView={mock.sessionView}
          localOnly={false}
          onStartRename={() => undefined}
          onOpenConfig={() => undefined}
        />
      </MemoryRouter>,
    )

    // Sidebar row more menu no longer shows any redundant Pin ("置顶") item
    const rowB = view.container.querySelector<HTMLElement>('[data-biu-kind="agent"][data-biu-id="agent-b"]')!
    fireEvent.click(rowB.querySelector<HTMLButtonElement>('[data-testid="sidebar-row-more"]')!)
    assert.equal(view.queryByTestId('sidebar-row-menu-nav-pin'), null)
    assert.equal(view.queryByTestId('sidebar-row-menu-pin'), null)
    assert.equal(view.getByTestId('sidebar-row-menu').textContent?.includes('置顶'), false)

    // Starring agent-b via the row's Star (★) button calls setSessionPinned(id, true)
    await act(async () => {
      fireEvent.click(rowB.querySelector<HTMLButtonElement>('.chat-session-row-star')!)
    })
    assert.deepEqual(mock.pinCalls, [{ id: 'agent-b', pinned: true }])

    // Unstarring agent-b via the row's Star (★) button calls setSessionPinned(id, false)
    const updatedRowB = view.container.querySelector<HTMLElement>('[data-biu-kind="agent"][data-biu-id="agent-b"]')!
    await act(async () => {
      fireEvent.click(updatedRowB.querySelector<HTMLButtonElement>('.chat-session-row-star')!)
    })
    assert.deepEqual(mock.pinCalls, [
      { id: 'agent-b', pinned: true },
      { id: 'agent-b', pinned: false },
    ])

    // Chat header more menu uses unified chat-more-star ("取消收藏" / "收藏") with no Pin entry
    fireEvent.pointerDown(view.getByTestId('chat-header-more'), { button: 0, ctrlKey: false })
    assert.equal(view.queryByTestId('chat-more-nav-pin'), null)
    assert.equal(view.queryByTestId('chat-more-pin'), null)
    const headerStarBtn = await view.findByTestId('chat-more-star')
    assert.equal(headerStarBtn.textContent?.includes('取消收藏'), true)
    assert.equal(headerStarBtn.textContent?.includes('置顶'), false)
    await act(async () => {
      fireEvent.click(headerStarBtn)
    })
    assert.deepEqual(mock.pinCalls.at(-1), { id: 'agent-a', pinned: false })
  })

  it('keeps pinned agents visible under status, starred, and quick filters, and restores filtering after unpinning', async () => {
    localStorage.setItem(
      'biu.sidebar.agents.view',
      JSON.stringify({
        groupBy: 'none',
        orderBy: 'updated',
        status: 'busy',
        starred: 'all',
        showTime: true,
        showTreeGuides: false,
      }),
    )

    const sessions = [
      makeSession('pinned-idle', '空闲主控代理', { pinned: true, updatedAt: 100 }),
      makeSession('working-1', '运行中代理', { pinned: false, updatedAt: 300 }),
      makeSession('waiting-1', '待确认代理', { pinned: false, updatedAt: 250 }),
      makeSession('regular-idle', '普通空闲代理', { pinned: false, updatedAt: 400 }),
    ]
    const mock = createMockSessionView(sessions, 'working-1', {
      'pinned-idle': 'idle',
      'working-1': 'working',
      'waiting-1': 'waiting',
      'regular-idle': 'idle',
    })

    const view = render(
      <MemoryRouter initialEntries={['/agents/working-1']}>
        <ChatSidebar
          routeAgentId="working-1"
          useSessionView={mock.useSessionView}
          sessionView={mock.sessionView}
        />
      </MemoryRouter>,
    )

    const visibleIds = () =>
      [...view.container.querySelectorAll<HTMLElement>('[data-biu-kind="agent"]')].map((el) =>
        el.getAttribute('data-biu-id'),
      )

    // Under status='busy', idle pinned agent stays visible and sorted first; unpinned idle is filtered out
    assert.deepEqual(visibleIds(), ['pinned-idle', 'working-1', 'waiting-1'])

    // Pinned row uses standard SessionRow with full actions (more button, star button, hover preview attrs)
    const pinnedRow = view.container.querySelector<HTMLElement>('[data-biu-id="pinned-idle"]')!
    assert.ok(pinnedRow.classList.contains('is-pinned'))
    assert.ok(pinnedRow.querySelector('[data-testid="sidebar-row-more"]'))
    assert.ok(pinnedRow.querySelector('.chat-session-row-star.is-on'))

    // Quick filter "working" still preserves the idle pinned agent while hiding waiting-1
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-working-filter'))
    })
    assert.deepEqual(visibleIds(), ['pinned-idle', 'working-1'])

    // Quick filter "attention" still preserves the idle pinned agent while hiding working-1
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-attention-filter'))
    })
    assert.deepEqual(visibleIds(), ['pinned-idle', 'waiting-1'])

    // Header quick filter "non-idle" preserves the idle pinned agent and all non-idle agents while hiding regular-idle
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-non-idle-filter'))
    })
    assert.equal(view.getByTestId('sidebar-non-idle-filter').getAttribute('aria-pressed'), 'true')
    assert.deepEqual(visibleIds(), ['pinned-idle', 'working-1', 'waiting-1'])

    // Clicking "non-idle" again restores regular-idle (sorted by pinned desc, updatedAt desc)
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-non-idle-filter'))
    })
    assert.equal(view.getByTestId('sidebar-non-idle-filter').getAttribute('aria-pressed'), 'false')
    assert.deepEqual(visibleIds(), ['pinned-idle', 'regular-idle', 'working-1', 'waiting-1'])

    // Re-enable "non-idle" and unpin pinned-idle -> it is now filtered out immediately
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-non-idle-filter'))
    })
    await act(async () => {
      fireEvent.click(pinnedRow.querySelector<HTMLButtonElement>('.chat-session-row-star')!)
    })
    assert.deepEqual(mock.pinCalls, [{ id: 'pinned-idle', pinned: false }])
    assert.deepEqual(visibleIds(), ['working-1', 'waiting-1'])
  })

  it('renders pinned agents directly below the Agents header and above project groups without duplication, even under filters', async () => {
    localStorage.setItem(
      'biu.sidebar.agents.view',
      JSON.stringify({
        groupBy: 'project',
        orderBy: 'updated',
        status: 'busy',
        starred: 'all',
        showTime: true,
        showTreeGuides: false,
      }),
    )

    const sessions = [
      makeSession('pin-biu-idle', 'BIU 主控（空闲）', {
        pinned: true,
        updatedAt: 100,
        project: { name: 'biu', path: '/repo/biu', boundAt: 1 },
      }),
      makeSession('biu-work', 'BIU 运行中', {
        pinned: false,
        updatedAt: 300,
        project: { name: 'biu', path: '/repo/biu', boundAt: 1 },
      }),
      makeSession('biu-idle', 'BIU 普通空闲', {
        pinned: false,
        updatedAt: 250,
        project: { name: 'biu', path: '/repo/biu', boundAt: 1 },
      }),
      makeSession('pin-only-proj', '独立项目置顶', {
        pinned: true,
        updatedAt: 200,
        project: { name: 'solo', path: '/repo/solo', boundAt: 1 },
      }),
    ]
    const mock = createMockSessionView(sessions, 'biu-work', {
      'pin-biu-idle': 'idle',
      'biu-work': 'working',
      'biu-idle': 'idle',
      'pin-only-proj': 'idle',
    })

    const view = render(
      <MemoryRouter initialEntries={['/agents/biu-work']}>
        <ChatSidebar
          routeAgentId="biu-work"
          useSessionView={mock.useSessionView}
          sessionView={mock.sessionView}
        />
      </MemoryRouter>,
    )

    const sectionHead = view.container.querySelector('.sidebar-section-head')!
    const pinnedBlock = view.getByTestId('sidebar-pinned-agents')
    const biuGroup = view.container.querySelector<HTMLElement>('[data-sidebar-group-key="/repo/biu"]')!

    // DOM order: 「代理」 header < pinned agents block < 📁 biu project group
    assert.ok(sectionHead.compareDocumentPosition(pinnedBlock) & Node.DOCUMENT_POSITION_FOLLOWING)
    assert.ok(pinnedBlock.compareDocumentPosition(biuGroup) & Node.DOCUMENT_POSITION_FOLLOWING)

    // Pinned agents live in pinnedBlock and are NOT duplicated inside 📁 biu or an empty 📁 solo group
    const pinnedIds = [...pinnedBlock.querySelectorAll<HTMLElement>('[data-biu-kind="agent"]')].map((el) =>
      el.getAttribute('data-biu-id'),
    )
    assert.deepEqual(pinnedIds, ['pin-only-proj', 'pin-biu-idle'])
    assert.equal(view.container.querySelectorAll('[data-biu-id="pin-biu-idle"]').length, 1)
    assert.equal(view.container.querySelectorAll('[data-biu-id="pin-only-proj"]').length, 1)
    assert.equal(view.container.querySelector('[data-sidebar-group-key="/repo/solo"]'), null)

    // Inside 📁 biu, only the matching unpinned session ('biu-work') appears (not 'pin-biu-idle' and not filtered 'biu-idle')
    const biuIds = [...biuGroup.querySelectorAll<HTMLElement>('[data-biu-kind="agent"]')].map((el) =>
      el.getAttribute('data-biu-id'),
    )
    assert.deepEqual(biuIds, ['biu-work'])

    // Section total count includes both pinned (2) + grouped (1) = 3
    assert.equal(sectionHead.querySelector('.sidebar-chat-count-num')?.textContent, '3')

    // Unpinning pin-biu-idle removes it from pinnedBlock and hides it under active status='busy' filter
    const pinBiuRow = pinnedBlock.querySelector<HTMLElement>('[data-biu-id="pin-biu-idle"]')!
    await act(async () => {
      fireEvent.click(pinBiuRow.querySelector<HTMLButtonElement>('.chat-session-row-star')!)
    })
    assert.equal(view.container.querySelector('[data-biu-id="pin-biu-idle"]'), null)
    assert.equal(sectionHead.querySelector('.sidebar-chat-count-num')?.textContent, '2')
  })

  it('keeps pinned agents directly below Agents header under combined starred + status filters without empty project folders', () => {
    localStorage.setItem(
      'biu.sidebar.agents.view',
      JSON.stringify({
        groupBy: 'project',
        orderBy: 'updated',
        status: 'nonIdle',
        starred: 'starred',
        showTime: true,
        showTreeGuides: false,
      }),
    )

    const sessions = [
      makeSession('pin-idle-proj', '项目置顶空闲', {
        pinned: true,
        updatedAt: 100,
        project: { name: 'alpha', path: '/repo/alpha', boundAt: 1 },
      }),
      makeSession('reg-work-proj', '项目普通运行', {
        pinned: false,
        updatedAt: 200,
        project: { name: 'beta', path: '/repo/beta', boundAt: 1 },
      }),
    ]
    const mock = createMockSessionView(sessions, 'pin-idle-proj', {
      'pin-idle-proj': 'idle',
      'reg-work-proj': 'working',
    })

    const view = render(
      <MemoryRouter initialEntries={['/agents/pin-idle-proj']}>
        <ChatSidebar
          routeAgentId="pin-idle-proj"
          useSessionView={mock.useSessionView}
          sessionView={mock.sessionView}
        />
      </MemoryRouter>,
    )

    const pinnedBlock = view.getByTestId('sidebar-pinned-agents')
    const ids = [...pinnedBlock.querySelectorAll<HTMLElement>('[data-biu-kind="agent"]')].map((el) =>
      el.getAttribute('data-biu-id'),
    )
    assert.deepEqual(ids, ['pin-idle-proj'])
    // Neither an empty alpha folder nor filtered beta folder is shown
    assert.equal(view.container.querySelectorAll('[data-sidebar-group-key]').length, 0)
  })

  it('renders starred agents as compact shortcuts directly below Agents header AND preserves them inside project groups with intact spawn trees', async () => {
    localStorage.setItem(
      'biu.sidebar.agents.view',
      JSON.stringify({
        groupBy: 'project',
        orderBy: 'updated',
        status: 'all',
        starred: 'all',
        showTime: true,
        showTreeGuides: false,
      }),
    )

    const mainProj = { name: 'biu', path: '/repo/biu', repoRoot: '/repo/biu', isWorktree: false, branch: 'main', boundAt: 1 }
    const wtProj = {
      name: 'fix-tree',
      path: '/repo/biu/.worktrees/fix-tree',
      repoRoot: '/repo/biu',
      isWorktree: true,
      worktreeName: 'fix-tree',
      branch: 'fix/tree-indent',
      worktreeStatus: 'unmerged' as const,
      targetBranch: 'origin/main',
      aheadCount: 1,
      boundAt: 2,
    }
    const sessions = [
      makeSession('ctrl-biu', 'BIU 总控', {
        pinned: true,
        updatedAt: 100,
        project: mainProj,
      }),
      makeSession('ctrl-child-wt', '子代理修复', {
        pinned: false,
        updatedAt: 300,
        project: wtProj,
        spawnedBy: 'ctrl-biu',
      }),
      makeSession('biu-other', 'BIU 普通代理', {
        pinned: false,
        updatedAt: 250,
        project: mainProj,
      }),
    ]
    const mock = createMockSessionView(sessions, 'ctrl-biu', {
      'ctrl-biu': 'idle',
      'ctrl-child-wt': 'working',
      'biu-other': 'idle',
    })

    const view = render(
      <MemoryRouter initialEntries={['/agents/ctrl-biu']}>
        <ChatSidebar
          routeAgentId="ctrl-biu"
          useSessionView={mock.useSessionView}
          sessionView={mock.sessionView}
        />
      </MemoryRouter>,
    )

    const sectionHead = view.container.querySelector('.sidebar-section-head')!
    const pinnedBlock = view.getByTestId('sidebar-pinned-agents')
    const biuGroup = view.container.querySelector<HTMLElement>('[data-sidebar-group-key="/repo/biu"]')!

    // Top starred shortcut area renders a single compact row (no spawned children or worktree headers lifted into top bar)
    assert.deepEqual(
      [...pinnedBlock.querySelectorAll<HTMLElement>('[data-biu-kind="agent"]')].map((el) => el.getAttribute('data-biu-id')),
      ['ctrl-biu'],
    )
    assert.equal(pinnedBlock.querySelector('[data-testid="sidebar-worktree-group"]'), null)
    assert.equal(pinnedBlock.querySelector('[data-testid="sidebar-spawn-node"]'), null)

    // Bottom 📁 biu group STILL preserves ctrl-biu AND nests its spawned worktree group cleanly underneath it
    const spawnNodeInBiu = biuGroup.querySelector<HTMLElement>('[data-testid="sidebar-spawn-node"][data-spawn-agent-id="ctrl-biu"]')!
    assert.ok(spawnNodeInBiu)
    const nestedWt = spawnNodeInBiu.querySelector<HTMLElement>('[data-testid="sidebar-worktree-group"]')!
    assert.ok(nestedWt)
    assert.ok(nestedWt.textContent?.includes('fix/tree-indent'))
    assert.ok(nestedWt.querySelector('[data-biu-id="ctrl-child-wt"]'))

    // Section total count deduplicates ctrl-biu (3 unique agents, NOT 4)
    assert.equal(sectionHead.querySelector('.sidebar-chat-count-num')?.textContent, '3')

    // Inline rename triggered on top shortcut row stays isolated to top shortcut row and does not collide with bottom row
    const topCtrlRow = pinnedBlock.querySelector<HTMLElement>('[data-biu-id="ctrl-biu"]')!
    fireEvent.click(topCtrlRow.querySelector<HTMLButtonElement>('[data-testid="sidebar-row-more"]')!)
    fireEvent.click(view.getByTestId('sidebar-row-menu-rename'))
    assert.equal(pinnedBlock.querySelectorAll('[data-testid="sidebar-session-rename-input"]').length, 1)
    assert.equal(biuGroup.querySelectorAll('[data-testid="sidebar-session-rename-input"]').length, 0)
  })

  it('renders starred agents directly below Agents header above time buckets while preserving them inside time buckets', () => {
    localStorage.setItem(
      'biu.sidebar.agents.view',
      JSON.stringify({
        groupBy: 'updated',
        orderBy: 'updated',
        status: 'all',
        starred: 'all',
        showTime: true,
        showTreeGuides: false,
      }),
    )

    const now = Date.now()
    const sessions = [
      makeSession('pin-time', '收藏时间测试', { pinned: true, updatedAt: now - 1000 }),
      makeSession('reg-time', '普通时间测试', { pinned: false, updatedAt: now - 2000 }),
    ]
    const mock = createMockSessionView(sessions, 'pin-time')

    const view = render(
      <MemoryRouter initialEntries={['/agents/pin-time']}>
        <ChatSidebar
          routeAgentId="pin-time"
          useSessionView={mock.useSessionView}
          sessionView={mock.sessionView}
        />
      </MemoryRouter>,
    )

    const sectionHead = view.container.querySelector('.sidebar-section-head')!
    const pinnedBlock = view.getByTestId('sidebar-pinned-agents')
    const timeGroup = view.container.querySelector<HTMLElement>('[data-sidebar-group-key^="time:"]')!
    assert.ok(pinnedBlock.compareDocumentPosition(timeGroup) & Node.DOCUMENT_POSITION_FOLLOWING)
    assert.ok(pinnedBlock.querySelector('[data-biu-id="pin-time"]'))
    assert.ok(timeGroup.querySelector('[data-biu-id="pin-time"]'))
    assert.ok(timeGroup.querySelector('[data-biu-id="reg-time"]'))
    // Section count deduplicates unique sessions (2, not 3)
    assert.equal(sectionHead.querySelector('.sidebar-chat-count-num')?.textContent, '2')
  })

  it('migrates legacy localStorage navPinnedAgents once into unified session pinned state and clears the legacy key', async () => {
    localStorage.setItem(
      LEGACY_NAV_PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify(['legacy-1', 'already-pinned', 'deleted-ghost']),
    )

    const sessions = [
      makeSession('legacy-1', '历史导航置顶', { pinned: false }),
      makeSession('already-pinned', '已置顶', { pinned: true }),
    ]
    const mock = createMockSessionView(sessions, 'legacy-1')

    await act(async () => {
      render(
        <MemoryRouter initialEntries={['/agents/legacy-1']}>
          <ChatSidebar
            routeAgentId="legacy-1"
            useSessionView={mock.useSessionView}
            sessionView={mock.sessionView}
          />
        </MemoryRouter>,
      )
    })

    assert.deepEqual(mock.pinCalls, [{ id: 'legacy-1', pinned: true }])
    assert.equal(localStorage.getItem(LEGACY_NAV_PINNED_AGENTS_STORAGE_KEY), null)
  })

  it('does not render a bottom divider or extra bottom spacing under pinned agents in web/sidebar.css', () => {
    const sidebarCss = readFileSync(resolve(import.meta.dirname, '../../../../web/sidebar.css'), 'utf8')
    const blocks = sidebarCss.match(/\.sidebar-pinned-sessions[^{]*\{[^}]*\}/g) ?? []
    for (const block of blocks) {
      assert.doesNotMatch(block, /border-bottom\s*:/)
      assert.doesNotMatch(block, /padding-bottom\s*:/)
      assert.doesNotMatch(block, /margin-bottom\s*:/)
    }
  })
})
