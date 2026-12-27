import { afterEach, beforeEach, test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import {
  pipelineGroupKey,
  raceGroupKey,
  useSidebarCollapseStore,
  worktreeGroupKey,
  type AgentActivityState,
  type SessionListItem,
  type SessionViewService,
} from '@biu/web-session-view'
import { onAppEvent } from '@biu/web-client/app-events'
import { resetI18nForTesting, setLocalePreference } from '@biu/public-i18n'
import { applyHostAgentState, clearAgentStatusesForTests } from '@biu/web-client/agent-status'
import { ChatSidebar, resolveSidebarGroupProjectPath } from './chat-sidebar.tsx'

function makeSessions(count: number): SessionListItem[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `sess-${i}`,
    title: `会话 ${i}`,
    eventCount: 1,
    updatedAt: count - i,
  }))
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
        this.cb(
          [{ target: el, contentRect: rect } as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        )
      }
      unobserve() {}
      disconnect() {}
    },
  )
  const size = {
    configurable: true,
    get(this: HTMLElement) {
      return this.getAttribute('data-chat-scroll') != null ? 400 : 29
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
  clearAgentStatusesForTests()
  vi.unstubAllGlobals()
})

test('1000 sessions only paint a window of rows', async () => {
  const sessions = makeSessions(1000)
  const state = { sessions, agentId: 'sess-0', busyAgents: {} as Record<string, true> }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    newSession: async () => 'x',
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
  } as unknown as SessionViewService

  const result = render(
    <MemoryRouter>
      <ChatSidebar routeAgentId="sess-0" useSessionView={useSessionView} sessionView={sessionView} />
    </MemoryRouter>,
  )

  const windowEl = result.container.querySelector('[data-session-window]')
  assert.ok(windowEl)
  assert.equal(windowEl.getAttribute('data-session-window-count'), '1000')
  const painted = windowEl.querySelectorAll('.chat-session-row').length
  assert.ok(painted > 0, 'at least the viewport rows paint')
  assert.ok(painted < 80, `virtualizer must not paint 1000 rows, painted ${painted}`)

  const scroller = result.container.querySelector('[data-chat-scroll]') as HTMLElement
  assert.ok(scroller)
  await act(async () => {
    scroller.scrollTop = 29 * 400
    fireEvent.scroll(scroller)
  })
  const afterScroll = windowEl.querySelectorAll('.chat-session-row').length
  assert.ok(afterScroll > 0)
  assert.ok(afterScroll < 80, `scroll must stay windowed, painted ${afterScroll}`)
  const start = Number(windowEl.getAttribute('data-session-window-start'))
  assert.ok(start > 0, 'scrolling down must move the virtual window')
})

test('iconRail flattens pinned and regular sessions into one deduplicated window without section gaps', () => {
  const sessions: SessionListItem[] = [
    { id: 'pin-1', title: '收藏一', eventCount: 1, updatedAt: 10, pinned: true },
    { id: 'reg-1', title: '普通一', eventCount: 1, updatedAt: 9 },
    { id: 'pin-2', title: '收藏二', eventCount: 1, updatedAt: 8, pinned: true },
    { id: 'reg-2', title: '普通二', eventCount: 1, updatedAt: 7 },
  ]
  const state = { sessions, agentId: 'pin-1', busyAgents: {} as Record<string, true> }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    newSession: async () => 'x',
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
  } as unknown as SessionViewService

  const result = render(
    <MemoryRouter>
      <ChatSidebar routeAgentId="pin-1" useSessionView={useSessionView} sessionView={sessionView} iconRail />
    </MemoryRouter>,
  )

  const windows = result.container.querySelectorAll('[data-session-window]')
  assert.equal(windows.length, 1)
  assert.equal(windows[0]!.getAttribute('data-session-window-count'), '4')
  assert.equal(result.container.querySelectorAll('section').length, 0)
  const rows = result.container.querySelectorAll('.chat-session-row')
  assert.equal(rows.length, 4)
})

test('resolveSidebarGroupProjectPath maps legacy host paths into /workspace in cloud spaces', () => {
  assert.equal(
    resolveSidebarGroupProjectPath({ kind: 'project', label: 'hello', path: '/workspace/hello' }, true),
    '/workspace/hello',
  )
  assert.equal(
    resolveSidebarGroupProjectPath({ kind: 'project', label: 'hello', path: '/Users/a97/hello' }, true),
    '/workspace/hello',
  )
  assert.equal(
    resolveSidebarGroupProjectPath({ kind: 'project', label: 'hello', path: '/Users/a97/hello' }, false),
    '/Users/a97/hello',
  )
  assert.equal(
    resolveSidebarGroupProjectPath({ kind: 'ungrouped', label: '未分组' }, true),
    undefined,
  )
})

test('agents sidebar defaults to ungrouped, renders plus button, and hides empty ungrouped when grouped by project', async () => {
  window.localStorage.removeItem('biu.sidebar.agents.view')
  const created: Array<Record<string, unknown>> = []
  const sessions: SessionListItem[] = [
    {
      id: 'sess-proj',
      title: '项目助手',
      eventCount: 1,
      updatedAt: 100,
      project: { name: 'hello', path: '/workspace/hello', boundAt: 1 },
    },
  ]
  const state = { sessions, agentId: 'sess-proj', busyAgents: {} as Record<string, true> }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    newSession: async (opts?: Record<string, unknown>) => {
      created.push(opts ?? {})
      return 'sess-new'
    },
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
  } as unknown as SessionViewService

  const view = render(
    <MemoryRouter>
      <ChatSidebar routeAgentId="sess-proj" useSessionView={useSessionView} sessionView={sessionView} />
    </MemoryRouter>,
  )

  // 默认不分组：直接展示代理，不展示项目分组头或「未分组」
  assert.ok(view.queryByText('项目助手'))
  assert.equal(view.queryByText('hello'), null)
  assert.equal(view.queryByText('未分组'), null)

  // 代理标题右侧展示 + 号按钮并触发新建 Agent
  const plusBtn = view.getByTestId('sidebar-create-agent')
  await act(async () => {
    fireEvent.click(plusBtn)
  })
  assert.deepEqual(created, [{}])

  // 手动切换为按项目分组时，展示项目组并隐藏空「未分组」
  view.unmount()
  window.localStorage.setItem(
    'biu.sidebar.agents.view',
    JSON.stringify({ groupBy: 'project', orderBy: 'updated', status: 'all', starred: 'all', showTime: true }),
  )
  try {
    const groupedView = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="sess-proj" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )
    assert.equal(groupedView.queryByText('未分组'), null)
    assert.ok(groupedView.queryByText('hello'))

    // Collapsing a project group unmounts its WindowedSessionList virtualizer
    assert.equal(groupedView.container.querySelectorAll('[data-session-window]').length, 1)
    const groupToggle = groupedView.getByText('hello').closest('[role="button"]')!
    await act(async () => {
      fireEvent.click(groupToggle)
    })
    assert.equal(groupedView.container.querySelectorAll('[data-session-window]').length, 0)
    await act(async () => {
      fireEvent.click(groupToggle)
    })
    assert.equal(groupedView.container.querySelectorAll('[data-session-window]').length, 1)
  } finally {
    window.localStorage.removeItem('biu.sidebar.agents.view')
  }
})

test('ChatSidebar renders 5-state orbital rings, waiting/error row hints, and clickable attention filter pills', async () => {
  window.localStorage.removeItem('biu.sidebar.agents.view')
  const sessions: SessionListItem[] = [
    { id: 'ag-wait', title: '审批代理', eventCount: 1, updatedAt: Date.now() - 10_000 },
    { id: 'ag-err', title: '异常代理', eventCount: 1, updatedAt: Date.now() - 20_000 },
    { id: 'ag-rev', title: '待看代理', eventCount: 1, updatedAt: Date.now() - 30_000 },
    { id: 'ag-work', title: '运行代理', eventCount: 1, updatedAt: Date.now() - 40_000 },
    { id: 'ag-idle', title: '空闲代理', eventCount: 1, updatedAt: Date.now() - 50_000 },
  ]
  const agentStates: Record<string, AgentActivityState> = {
    'ag-wait': 'waiting',
    'ag-err': 'error',
    'ag-rev': 'review',
    'ag-work': 'working',
  }
  applyHostAgentState({
    agentId: 'ag-wait',
    revision: 1,
    state: 'waiting',
    waitingCount: 2,
    engine: { kind: 'native' },
    updatedAt: 100,
  })
  applyHostAgentState({
    agentId: 'ag-err',
    revision: 1,
    state: 'error',
    errorReason: 'timeout',
    engine: { kind: 'native' },
    updatedAt: 100,
  })
  applyHostAgentState({
    agentId: 'ag-rev',
    revision: 1,
    state: 'idle',
    lastCompletedRevision: 1,
    lastTurnEndedAt: 100,
    lastTurnEndReason: 'complete',
    engine: { kind: 'native' },
    updatedAt: 100,
  })
  applyHostAgentState({
    agentId: 'ag-work',
    revision: 1,
    state: 'working',
    engine: { kind: 'native' },
    updatedAt: 100,
  })
  const state = {
    sessions,
    agentId: 'ag-idle',
    agentStates,
  }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    newSession: async () => 'x',
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
  } as unknown as SessionViewService

  const view = render(
    <MemoryRouter>
      <ChatSidebar routeAgentId="ag-idle" useSessionView={useSessionView} sessionView={sessionView} />
    </MemoryRouter>,
  )

  // Each agent row displays the matching orbital ring status
  const waitRow = view.container.querySelector('[data-biu-id="ag-wait"]')!
  const errRow = view.container.querySelector('[data-biu-id="ag-err"]')!
  const revRow = view.container.querySelector('[data-biu-id="ag-rev"]')!
  const workRow = view.container.querySelector('[data-biu-id="ag-work"]')!
  const idleRow = view.container.querySelector('[data-biu-id="ag-idle"]')!

  assert.ok(waitRow.querySelector('.agent-status-ring.is-waiting'))
  assert.ok(errRow.querySelector('.agent-status-ring.is-error'))
  assert.ok(revRow.querySelector('.agent-status-ring.is-review'))
  assert.ok(workRow.querySelector('.agent-status-ring.is-working'))
  assert.equal(idleRow.querySelector('.agent-status-ring'), null)

  // Waiting and error rows replace the time slot with status-tinted hint + summary tooltip
  const waitHint = waitRow.querySelector('[data-testid="sidebar-session-status-hint"]')
  assert.ok(waitHint)
  assert.equal(waitHint.getAttribute('data-agent-status'), 'waiting')
  assert.equal(waitHint.getAttribute('title'), 'Waiting for 2 approvals')
  const errHint = errRow.querySelector('[data-testid="sidebar-session-status-hint"]')
  assert.ok(errHint)
  assert.equal(errHint.getAttribute('data-agent-status'), 'error')
  assert.equal(errHint.getAttribute('title'), 'Stopped (timeout)')
  // Working/review/idle keep normal timestamps
  assert.ok(workRow.querySelector('[data-testid="sidebar-session-time"]'))
  assert.ok(revRow.querySelector('[data-testid="sidebar-session-time"]'))
  assert.ok(idleRow.querySelector('[data-testid="sidebar-session-time"]'))

  // Section header shows compact count pills for waiting, error, review, and working
  const pills = view.getByTestId('sidebar-agent-status-pills')
  assert.equal(pills.querySelector('[data-status-pill="waiting"]')?.textContent, '1')
  assert.equal(pills.querySelector('[data-status-pill="error"]')?.textContent, '1')
  assert.equal(pills.querySelector('[data-status-pill="review"]')?.textContent, '1')
  assert.equal(pills.querySelector('[data-status-pill="working"]')?.textContent, '1')

  // Clicking attention filter narrows to waiting/error/review agents
  const attentionBtn = view.getByTestId('sidebar-attention-filter')
  await act(async () => {
    fireEvent.click(attentionBtn)
  })
  assert.equal(attentionBtn.getAttribute('aria-pressed'), 'true')
  assert.ok(view.queryByText('审批代理'))
  assert.ok(view.queryByText('异常代理'))
  assert.ok(view.queryByText('待看代理'))
  assert.equal(view.queryByText('运行代理'), null)
  assert.equal(view.queryByText('空闲代理'), null)

  // Clicking again clears the filter
  await act(async () => {
    fireEvent.click(attentionBtn)
  })
  assert.equal(attentionBtn.getAttribute('aria-pressed'), 'false')
  assert.ok(view.queryByText('空闲代理'))

  // Clicking working filter narrows to working agents only
  const workingBtn = view.getByTestId('sidebar-working-filter')
  await act(async () => {
    fireEvent.click(workingBtn)
  })
  assert.ok(view.queryByText('运行代理'))
  assert.equal(view.queryByText('空闲代理'), null)
  assert.equal(view.queryByText('审批代理'), null)

  // Import button is removed from the Agents section header
  assert.equal(view.queryByTestId('sidebar-import-biu'), null)

  // Clicking non-idle filter clears working quick filter, activates non-idle, keeps all non-idle states and hides idle
  const nonIdleBtn = view.getByTestId('sidebar-non-idle-filter')
  assert.equal(nonIdleBtn.getAttribute('aria-pressed'), 'false')
  assert.equal(nonIdleBtn.getAttribute('data-active'), 'false')
  await act(async () => {
    fireEvent.click(nonIdleBtn)
  })
  assert.equal(nonIdleBtn.getAttribute('aria-pressed'), 'true')
  assert.equal(nonIdleBtn.getAttribute('data-active'), 'true')
  assert.ok(nonIdleBtn.classList.contains('is-active'))
  assert.equal(workingBtn.getAttribute('aria-pressed'), 'false')
  assert.ok(view.queryByText('审批代理'))
  assert.ok(view.queryByText('异常代理'))
  assert.ok(view.queryByText('待看代理'))
  assert.ok(view.queryByText('运行代理'))
  assert.equal(view.queryByText('空闲代理'), null)
  // Synced with sidebar filter menu persisted prefs (status: 'nonIdle')
  assert.equal(JSON.parse(window.localStorage.getItem('biu.sidebar.agents.view') ?? '{}').status, 'nonIdle')

  // Switching to attention quick filter while non-idle is active stays mutually exclusive and resets status pref to 'all'
  await act(async () => {
    fireEvent.click(attentionBtn)
  })
  assert.equal(attentionBtn.getAttribute('aria-pressed'), 'true')
  assert.equal(nonIdleBtn.getAttribute('aria-pressed'), 'false')
  assert.equal(JSON.parse(window.localStorage.getItem('biu.sidebar.agents.view') ?? '{}').status, 'all')
  assert.equal(view.queryByText('运行代理'), null)
  assert.equal(view.queryByText('空闲代理'), null)

  // Toggling non-idle on and then off restores all agents
  await act(async () => {
    fireEvent.click(nonIdleBtn)
  })
  assert.equal(nonIdleBtn.getAttribute('aria-pressed'), 'true')
  assert.equal(view.queryByText('空闲代理'), null)
  await act(async () => {
    fireEvent.click(nonIdleBtn)
  })
  assert.equal(nonIdleBtn.getAttribute('aria-pressed'), 'false')
  assert.equal(nonIdleBtn.getAttribute('data-active'), 'false')
  assert.equal(JSON.parse(window.localStorage.getItem('biu.sidebar.agents.view') ?? '{}').status, 'all')
  assert.ok(view.queryByText('空闲代理'))
  assert.ok(view.queryByText('审批代理'))
  assert.ok(view.queryByText('异常代理'))
  assert.ok(view.queryByText('待看代理'))
  assert.ok(view.queryByText('运行代理'))
  window.localStorage.removeItem('biu.sidebar.agents.view')
})

test('ChatSidebar hides section status pills when all agents are idle', () => {
  const sessions: SessionListItem[] = [
    { id: 'idle-1', title: '空闲一', eventCount: 1, updatedAt: 10 },
  ]
  const state = {
    sessions,
    agentId: 'idle-1',
    busyAgents: {} as Record<string, true>,
    agentStates: {} as Record<string, AgentActivityState>,
  }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    newSession: async () => 'x',
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
  } as unknown as SessionViewService

  const view = render(
    <MemoryRouter>
      <ChatSidebar routeAgentId="idle-1" useSessionView={useSessionView} sessionView={sessionView} />
    </MemoryRouter>,
  )
  assert.equal(view.queryByTestId('sidebar-agent-status-pills'), null)
  assert.equal(view.queryByTestId('sidebar-import-biu'), null)
  assert.ok(view.queryByTestId('sidebar-non-idle-filter'))
})

test('P1 #12: ChatSidebar keeps agentStates and WindowedSessionList memoized when agentStatusSnapshots only updates title or non-attention summary', async () => {
  window.localStorage.removeItem('biu.sidebar.agents.view')
  let trackIdReads = false
  let idReads = 0
  const watchedSession: SessionListItem = {
    get id() {
      if (trackIdReads) idReads += 1
      return 'ag-work'
    },
    title: '运行代理',
    eventCount: 1,
    updatedAt: Date.now() - 10_000,
  }
  const waitingSession: SessionListItem = {
    id: 'ag-wait',
    title: '审批代理',
    eventCount: 1,
    updatedAt: Date.now() - 5_000,
  }
  const sessions: SessionListItem[] = [watchedSession, waitingSession]
  applyHostAgentState(
    {
      agentId: 'ag-work',
      revision: 1,
      state: 'working',
      engine: { kind: 'native' },
      updatedAt: 100,
    },
    { title: '运行代理' },
  )
  applyHostAgentState(
    {
      agentId: 'ag-wait',
      revision: 1,
      state: 'waiting',
      waitingCount: 1,
      engine: { kind: 'native' },
      updatedAt: 100,
    },
    { title: '审批代理' },
  )
  const state = {
    sessions,
    agentId: 'ag-work',
    agentStates: {
      'ag-work': 'working',
      'ag-wait': 'waiting',
    } as Record<string, AgentActivityState>,
  }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    newSession: async () => 'x',
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
  } as unknown as SessionViewService

  const view = render(
    <MemoryRouter>
      <ChatSidebar routeAgentId="ag-work" useSessionView={useSessionView} sessionView={sessionView} />
    </MemoryRouter>,
  )

  // Start tracking after initial paint
  trackIdReads = true
  idReads = 0

  // Updating title and working-agent step must NOT rebuild agentStates or re-render WindowedSessionList
  await act(async () => {
    applyHostAgentState(
      {
        agentId: 'ag-work',
        revision: 2,
        state: 'working',
        step: 2,
        engine: { kind: 'native' },
        updatedAt: 200,
      },
      { title: '运行代理 (更新)' },
    )
    applyHostAgentState(
      {
        agentId: 'ag-wait',
        revision: 1,
        state: 'waiting',
        waitingCount: 1,
        engine: { kind: 'native' },
        updatedAt: 200,
      },
      { title: '审批代理 (更新)' },
    )
  })
  assert.equal(idReads, 0, 'WindowedSessionList and status memos must stay memoized on title/working-summary updates')

  // Updating waiting-agent summary SHOULD update the waiting hint tooltip while still leaving agentStates untouched
  await act(async () => {
    applyHostAgentState(
      {
        agentId: 'ag-wait',
        revision: 2,
        state: 'waiting',
        waitingCount: 2,
        engine: { kind: 'native' },
        updatedAt: 300,
      },
      { title: '审批代理 (更新)' },
    )
  })
  const waitHint = view.container.querySelector('[data-biu-id="ag-wait"] [data-testid="sidebar-session-status-hint"]')
  assert.equal(waitHint?.getAttribute('title'), 'Waiting for 2 approvals')
})

test('ChatSidebar renders a 3-level repo -> worktree -> single-line agent tree with independent collapse persistence', async () => {
  useSidebarCollapseStore.setState({ collapsed: {} })
  const created: Array<Record<string, unknown>> = []
  const sessions: SessionListItem[] = [
    {
      id: 's-main',
      title: '主仓调试',
      eventCount: 2,
      updatedAt: 300,
      project: {
        name: 'biu',
        path: '/Users/me/biu',
        repoRoot: '/Users/me/biu',
        isWorktree: false,
        branch: 'main',
        boundAt: 1,
      },
    },
    {
      id: 's-wt-1a',
      title: '修复滚动',
      eventCount: 2,
      updatedAt: 260,
      project: {
        name: 'fix-agent-scroll',
        path: '/Users/me/biu/.worktrees/fix-agent-scroll',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'fix-agent-scroll',
        branch: 'fix/agent-scroll',
        boundAt: 2,
      },
    },
    {
      id: 's-wt-1b',
      title: '滚动单测补齐',
      eventCount: 1,
      updatedAt: 240,
      project: {
        name: 'fix-agent-scroll',
        path: '/Users/me/biu/.worktrees/fix-agent-scroll',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'fix-agent-scroll',
        branch: 'fix/agent-scroll',
        boundAt: 3,
      },
    },
    {
      id: 's-wt-2',
      title: '同级目录任务',
      eventCount: 2,
      updatedAt: 200,
      project: {
        name: 'biu-perf',
        path: '/Users/me/biu-perf',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'biu-perf',
        boundAt: 4,
      },
    },
    {
      id: 's-plain',
      title: '普通文档',
      eventCount: 1,
      updatedAt: 100,
      project: {
        name: 'notes',
        path: '/Users/me/notes',
        boundAt: 5,
      },
    },
  ]
  const state = { sessions, agentId: 's-main', agentStates: {} as Record<string, AgentActivityState> }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    newSession: async (opts?: Record<string, unknown>) => {
      created.push(opts ?? {})
      return 's-new'
    },
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
  } as unknown as SessionViewService

  window.localStorage.setItem(
    'biu.sidebar.agents.view',
    JSON.stringify({ groupBy: 'project', orderBy: 'updated', status: 'all', starred: 'all', showTime: true }),
  )
  try {
    const view = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="s-main" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )

    // Level 1: 2 top-level repo/project groups: biu (4 total sessions) and notes (1 session)
    const repoGroups = Array.from(view.container.querySelectorAll('[data-sidebar-group-key]'))
    assert.equal(repoGroups.length, 2)
    const biuHead = repoGroups[0]!.querySelector(':scope > .sidebar-group-head')!
    const notesHead = repoGroups[1]!.querySelector(':scope > .sidebar-group-head')!
    assert.ok(biuHead.textContent?.includes('biu'))
    assert.ok(biuHead.textContent?.includes('4'))
    assert.ok(notesHead.textContent?.includes('notes'))
    assert.equal(repoGroups[1]!.querySelectorAll('[data-testid="sidebar-worktree-group"]').length, 0)

    // Level 2: 2 worktree sub-groups under biu: fix/agent-scroll (2 sessions) and biu-perf (1 session)
    const wtGroups = Array.from(repoGroups[0]!.querySelectorAll('[data-testid="sidebar-worktree-group"]'))
    assert.equal(wtGroups.length, 2)
    const wt1Toggle = wtGroups[0]!.querySelector('[data-testid="sidebar-worktree-toggle"]')!
    const wt2Toggle = wtGroups[1]!.querySelector('[data-testid="sidebar-worktree-toggle"]')!
    assert.equal(wt1Toggle.textContent, 'fix/agent-scroll')
    assert.equal(
      wt1Toggle.getAttribute('title'),
      'fix/agent-scroll (fix-agent-scroll) · /Users/me/biu/.worktrees/fix-agent-scroll',
    )
    assert.ok(wtGroups[0]!.querySelector('.sidebar-chat-count')?.textContent?.includes('2'))
    assert.equal(wt2Toggle.textContent, 'biu-perf')
    assert.equal(wt2Toggle.getAttribute('title'), 'biu-perf · /Users/me/biu-perf')
    assert.ok(wtGroups[1]!.querySelector('.sidebar-chat-count')?.textContent?.includes('1'))

    // Level 3 & main repo rows: ALL rows render uniformly as single-line rows (no inline worktree subtitle)
    assert.equal(view.container.querySelectorAll('[data-has-worktree]').length, 0)
    assert.equal(view.container.querySelectorAll('[data-testid="sidebar-session-worktree"]').length, 0)
    assert.ok(view.container.querySelector('[data-biu-id="s-main"]'))
    assert.ok(wtGroups[0]!.querySelector('[data-biu-id="s-wt-1a"]'))
    assert.ok(wtGroups[0]!.querySelector('[data-biu-id="s-wt-1b"]'))
    assert.ok(wtGroups[1]!.querySelector('[data-biu-id="s-wt-2"]'))

    // Clicking + on Level 1 repo uses repoRoot; clicking + on Level 2 worktree uses that worktree's path
    await act(async () => {
      fireEvent.click(biuHead.querySelector('.sidebar-add') as HTMLButtonElement)
      fireEvent.click(wtGroups[0]!.querySelector('[data-testid="sidebar-worktree-add"]') as HTMLButtonElement)
    })
    assert.deepEqual(created, [
      { projectPath: '/Users/me/biu', createProject: false },
      { projectPath: '/Users/me/biu/.worktrees/fix-agent-scroll', createProject: false },
    ])

    // Collapsing a Level 2 worktree hides only its child sessions and persists under worktree:<repo>:<wt>
    const wt1Key = worktreeGroupKey('/Users/me/biu', '/Users/me/biu/.worktrees/fix-agent-scroll')
    await act(async () => {
      fireEvent.click(wt1Toggle)
    })
    assert.equal(useSidebarCollapseStore.getState().collapsed[wt1Key], true)
    assert.equal(Boolean(useSidebarCollapseStore.getState().collapsed['/Users/me/biu']), false)
    assert.equal(wtGroups[0]!.querySelector('[data-biu-id="s-wt-1a"]'), null)
    assert.ok(view.container.querySelector('[data-biu-id="s-main"]'))
    assert.ok(wtGroups[1]!.querySelector('[data-biu-id="s-wt-2"]'))

    // Collapsing parent Level 1 biu hides both main-repo sessions and all Level 2 worktree groups
    const biuToggle = biuHead.querySelector('[role="button"]')!
    await act(async () => {
      fireEvent.click(biuToggle)
    })
    assert.equal(useSidebarCollapseStore.getState().collapsed['/Users/me/biu'], true)
    assert.equal(repoGroups[0]!.querySelector('[data-biu-id="s-main"]'), null)
    assert.equal(repoGroups[0]!.querySelectorAll('[data-testid="sidebar-worktree-group"]').length, 0)

    // Re-expanding parent biu restores main-repo session while preserving wt1's collapsed state
    await act(async () => {
      fireEvent.click(biuToggle)
    })
    assert.ok(repoGroups[0]!.querySelector('[data-biu-id="s-main"]'))
    const wtGroupsAfter = Array.from(repoGroups[0]!.querySelectorAll('[data-testid="sidebar-worktree-group"]'))
    assert.equal(wtGroupsAfter.length, 2)
    assert.equal(wtGroupsAfter[0]!.querySelector('[data-biu-id="s-wt-1a"]'), null)
    assert.ok(wtGroupsAfter[1]!.querySelector('[data-biu-id="s-wt-2"]'))

    // Navigating to a session inside a collapsed worktree auto-expands that worktree
    view.rerender(
      <MemoryRouter>
        <ChatSidebar routeAgentId="s-wt-1a" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )
    assert.equal(useSidebarCollapseStore.getState().collapsed[wt1Key], false)
    assert.ok(repoGroups[0]!.querySelector('[data-biu-id="s-wt-1a"]'))

    // orderBy='name' sorts Level 2 worktrees alphabetically (biu-perf before fix/agent-scroll)
    view.unmount()
    window.localStorage.setItem(
      'biu.sidebar.agents.view',
      JSON.stringify({ groupBy: 'project', orderBy: 'name', status: 'all', starred: 'all', showTime: true }),
    )
    const nameView = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="s-main" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )
    const nameWtLabels = Array.from(nameView.container.querySelectorAll('[data-testid="sidebar-worktree-toggle"]')).map(
      (el) => el.textContent,
    )
    assert.deepEqual(nameWtLabels, ['biu-perf', 'fix/agent-scroll'])
    nameView.unmount()

    // iconRail flattens main-repo + all worktree sessions into one deduplicated window
    window.localStorage.setItem(
      'biu.sidebar.agents.view',
      JSON.stringify({ groupBy: 'project', orderBy: 'updated', status: 'all', starred: 'all', showTime: true }),
    )
    const railView = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="s-main" useSessionView={useSessionView} sessionView={sessionView} iconRail />
      </MemoryRouter>,
    )
    assert.equal(railView.container.querySelector('[data-session-window]')?.getAttribute('data-session-window-count'), '5')
    railView.unmount()

    // Switching to groupBy='none' keeps flat single-line list intact
    window.localStorage.setItem(
      'biu.sidebar.agents.view',
      JSON.stringify({ groupBy: 'none', orderBy: 'updated', status: 'all', starred: 'all', showTime: true }),
    )
    const flatView = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="s-main" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )
    assert.equal(flatView.container.querySelectorAll('.sidebar-group-head').length, 0)
    assert.equal(flatView.container.querySelectorAll('[data-testid="sidebar-worktree-group"]').length, 0)
    assert.equal(flatView.container.querySelectorAll('.chat-session-row').length, 5)
  } finally {
    useSidebarCollapseStore.setState({ collapsed: {} })
    window.localStorage.removeItem('biu.sidebar.agents.view')
  }
})

test('ChatSidebar renders 4-level Racing tree coexisting with 3-level regular worktrees, preserves full branch names, aggregates status, and persists independent collapse', async () => {
  useSidebarCollapseStore.setState({ collapsed: {} })
  const created: Array<Record<string, unknown>> = []
  const sessions: SessionListItem[] = [
    {
      id: 's-ctrl',
      title: '控制中心',
      eventCount: 2,
      updatedAt: 600,
      project: {
        name: 'biu',
        path: '/Users/me/biu',
        repoRoot: '/Users/me/biu',
        isWorktree: false,
        branch: 'main',
        boundAt: 1,
      },
    },
    {
      id: 's-neon-code',
      title: '编码 · Neon',
      eventCount: 2,
      updatedAt: 520,
      project: {
        name: 'race-notices-ui-neon',
        path: '/Users/me/biu/.worktrees/race-notices-ui-neon',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'race-notices-ui-neon',
        branch: 'race/notices-ui/neon',
        boundAt: 2,
      },
    },
    {
      id: 's-neon-review',
      title: 'Review · Opus',
      eventCount: 2,
      updatedAt: 500,
      project: {
        name: 'race-notices-ui-neon',
        path: '/Users/me/biu/.worktrees/race-notices-ui-neon',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'race-notices-ui-neon',
        branch: 'race/notices-ui/neon',
        boundAt: 3,
      },
    },
    {
      id: 's-helium-code',
      title: '编码 · Helium',
      eventCount: 2,
      updatedAt: 460,
      project: {
        name: 'race-notices-ui-helium',
        path: '/Users/me/biu/.worktrees/race-notices-ui-helium',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'race-notices-ui-helium',
        branch: 'race/notices-ui/helium',
        boundAt: 4,
      },
    },
    {
      id: 's-helium-review',
      title: 'Review · Opus',
      eventCount: 1,
      updatedAt: 440,
      project: {
        name: 'race-notices-ui-helium',
        path: '/Users/me/biu/.worktrees/race-notices-ui-helium',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'race-notices-ui-helium',
        branch: 'race/notices-ui/helium',
        boundAt: 5,
      },
    },
    {
      id: 's-regular',
      title: '聊天与代理更多菜单补齐四项',
      eventCount: 2,
      updatedAt: 300,
      project: {
        name: 'feat-chat-more-prefs',
        path: '/Users/me/biu/.worktrees/feat-chat-more-prefs',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'feat-chat-more-prefs',
        branch: 'feat/chat-more-prefs',
        boundAt: 6,
      },
    },
  ]

  const listeners = new Set<() => void>()
  let state = {
    sessions,
    agentId: 's-ctrl',
    agentStates: {
      's-neon-review': 'review',
      's-helium-code': 'working',
      's-regular': 'working',
    } as Record<string, AgentActivityState>,
  }
  const updateState = (next: typeof state) => {
    state = next
    for (const listener of listeners) listener()
  }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    newSession: async (opts?: Record<string, unknown>) => {
      created.push(opts ?? {})
      return 's-new'
    },
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
  } as unknown as SessionViewService

  window.localStorage.setItem(
    'biu.sidebar.agents.view',
    JSON.stringify({ groupBy: 'project', orderBy: 'updated', status: 'all', starred: 'all', showTime: true }),
  )
  try {
    const view = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="s-ctrl" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )

    // Level 1: biu shows total count 6 (1 main + 4 race + 1 regular worktree)
    const repoGroups = Array.from(view.container.querySelectorAll('[data-sidebar-group-key]'))
    assert.equal(repoGroups.length, 1)
    const biuHead = repoGroups[0]!.querySelector(':scope > .sidebar-group-head')!
    assert.ok(biuHead.textContent?.includes('biu'))
    assert.ok(biuHead.querySelector('.sidebar-chat-count')?.textContent?.includes('6'))

    // Level 2: 1 race group `notices-ui` (count 4, aggregated status = working > review > idle)
    const raceGroups = Array.from(repoGroups[0]!.querySelectorAll('[data-testid="sidebar-race-group"]'))
    assert.equal(raceGroups.length, 1)
    const raceEl = raceGroups[0]!
    const raceKey = raceGroupKey('/Users/me/biu', 'notices-ui')
    assert.equal(raceEl.getAttribute('data-race-key'), raceKey)
    assert.equal(raceEl.getAttribute('data-race-status'), 'working')
    const raceToggle = raceEl.querySelector('[data-testid="sidebar-race-toggle"]')!
    assert.equal(raceToggle.textContent, 'notices-ui')
    assert.equal(raceEl.querySelector(':scope > .sidebar-race-head .sidebar-chat-count')?.textContent, '4')
    assert.equal(raceEl.querySelector('[data-testid="sidebar-race-status"]')?.getAttribute('data-race-status'), 'working')

    // Level 3 inside race: FULL worktree branch names preserved (never trimmed!)
    const raceWts = Array.from(raceEl.querySelectorAll('[data-testid="sidebar-worktree-group"]'))
    assert.equal(raceWts.length, 2)
    assert.equal(raceWts[0]!.getAttribute('data-tree-depth'), '3')
    assert.equal(raceWts[1]!.getAttribute('data-tree-depth'), '3')
    assert.equal(raceWts[0]!.querySelector('[data-testid="sidebar-worktree-toggle"]')?.textContent, 'race/notices-ui/neon')
    assert.equal(raceWts[1]!.querySelector('[data-testid="sidebar-worktree-toggle"]')?.textContent, 'race/notices-ui/helium')
    assert.equal(raceWts[0]!.querySelector('.sidebar-chat-count')?.textContent, '2')
    assert.equal(raceWts[1]!.querySelector('.sidebar-chat-count')?.textContent, '2')
    // Level 4 agent rows inside each race worktree
    assert.ok(raceWts[0]!.querySelector('[data-biu-id="s-neon-code"]'))
    assert.ok(raceWts[0]!.querySelector('[data-biu-id="s-neon-review"]'))
    assert.ok(raceWts[1]!.querySelector('[data-biu-id="s-helium-code"]'))
    assert.ok(raceWts[1]!.querySelector('[data-biu-id="s-helium-review"]'))

    // Regular worktree stays at Level 2 (depth=2) outside the race group
    const allWts = Array.from(repoGroups[0]!.querySelectorAll('[data-testid="sidebar-worktree-group"]'))
    const regularWt = allWts.find((el) => el.getAttribute('data-tree-depth') === '2')
    assert.ok(regularWt)
    assert.equal(regularWt.querySelector('[data-testid="sidebar-worktree-toggle"]')?.textContent, 'feat/chat-more-prefs')
    assert.equal(regularWt.querySelector('.sidebar-chat-count')?.textContent, '1')
    assert.ok(regularWt.querySelector('[data-biu-id="s-regular"]'))

    // + buttons on Level 3 race worktrees carry their own worktree projectPath
    await act(async () => {
      fireEvent.click(raceWts[0]!.querySelector('[data-testid="sidebar-worktree-add"]') as HTMLButtonElement)
      fireEvent.click(raceWts[1]!.querySelector('[data-testid="sidebar-worktree-add"]') as HTMLButtonElement)
      fireEvent.click(regularWt.querySelector('[data-testid="sidebar-worktree-add"]') as HTMLButtonElement)
    })
    assert.deepEqual(created, [
      { projectPath: '/Users/me/biu/.worktrees/race-notices-ui-neon', createProject: false },
      { projectPath: '/Users/me/biu/.worktrees/race-notices-ui-helium', createProject: false },
      { projectPath: '/Users/me/biu/.worktrees/feat-chat-more-prefs', createProject: false },
    ])

    // Status priority escalation on race group: waiting > error > working > review > idle
    await act(async () => {
      updateState({
        ...state,
        agentStates: { ...state.agentStates, 's-neon-code': 'waiting', 's-helium-review': 'error' },
      })
    })
    assert.equal(
      view.container.querySelector('[data-testid="sidebar-race-group"]')?.getAttribute('data-race-status'),
      'waiting',
    )

    // Collapsing a Level 3 worktree hides only its agents
    const neonWtKey = worktreeGroupKey('/Users/me/biu', '/Users/me/biu/.worktrees/race-notices-ui-neon')
    await act(async () => {
      fireEvent.click(raceWts[0]!.querySelector('[data-testid="sidebar-worktree-toggle"]')!)
    })
    assert.equal(useSidebarCollapseStore.getState().collapsed[neonWtKey], true)
    assert.equal(view.container.querySelector('[data-biu-id="s-neon-code"]'), null)
    assert.ok(view.container.querySelector('[data-biu-id="s-helium-code"]'))

    // Collapsing Level 2 race group hides all worktrees & agents inside the race, keeping main & regular worktree visible
    await act(async () => {
      fireEvent.click(raceToggle)
    })
    assert.equal(useSidebarCollapseStore.getState().collapsed[raceKey], true)
    assert.equal(view.container.querySelector('[data-biu-id="s-helium-code"]'), null)
    assert.equal(
      view.container.querySelectorAll('[data-testid="sidebar-race-group"] [data-testid="sidebar-worktree-group"]').length,
      0,
    )
    assert.ok(view.container.querySelector('[data-biu-id="s-ctrl"]'))
    assert.ok(view.container.querySelector('[data-biu-id="s-regular"]'))

    // Refreshing sessions while staying on the same routeAgentId must NOT reopen manually collapsed race group
    await act(async () => {
      updateState({ ...state, sessions: [...sessions] })
    })
    assert.equal(useSidebarCollapseStore.getState().collapsed[raceKey], true)

    // Collapsing parent repo hides everything, then navigating to an agent inside collapsed repo + race + worktree expands all 3 levels
    const biuToggle = biuHead.querySelector('[role="button"]')!
    await act(async () => {
      fireEvent.click(biuToggle)
    })
    assert.equal(useSidebarCollapseStore.getState().collapsed['/Users/me/biu'], true)
    assert.equal(view.container.querySelector('[data-testid="sidebar-race-group"]'), null)

    view.rerender(
      <MemoryRouter>
        <ChatSidebar routeAgentId="s-neon-code" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )
    assert.equal(useSidebarCollapseStore.getState().collapsed['/Users/me/biu'], false)
    assert.equal(useSidebarCollapseStore.getState().collapsed[raceKey], false)
    assert.equal(useSidebarCollapseStore.getState().collapsed[neonWtKey], false)
    assert.ok(view.container.querySelector('[data-biu-id="s-neon-code"]'))

    // orderBy='name' sorts worktrees alphabetically inside race group (helium before neon)
    view.unmount()
    window.localStorage.setItem(
      'biu.sidebar.agents.view',
      JSON.stringify({ groupBy: 'project', orderBy: 'name', status: 'all', starred: 'all', showTime: true }),
    )
    const nameView = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="s-ctrl" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )
    const raceWtLabels = Array.from(
      nameView.container.querySelectorAll('[data-testid="sidebar-race-group"] [data-testid="sidebar-worktree-toggle"]'),
    ).map((el) => el.textContent)
    assert.deepEqual(raceWtLabels, ['race/notices-ui/helium', 'race/notices-ui/neon'])
    nameView.unmount()

    // iconRail flattens main + race worktree agents + regular worktree agents into 1 deduplicated window
    window.localStorage.setItem(
      'biu.sidebar.agents.view',
      JSON.stringify({ groupBy: 'project', orderBy: 'updated', status: 'all', starred: 'all', showTime: true }),
    )
    const railView = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="s-ctrl" useSessionView={useSessionView} sessionView={sessionView} iconRail />
      </MemoryRouter>,
    )
    assert.equal(railView.container.querySelector('[data-session-window]')?.getAttribute('data-session-window-count'), '6')
    railView.unmount()

    // groupBy='none' remains flat with no race or worktree headers
    window.localStorage.setItem(
      'biu.sidebar.agents.view',
      JSON.stringify({ groupBy: 'none', orderBy: 'updated', status: 'all', starred: 'all', showTime: true }),
    )
    const flatView = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="s-ctrl" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )
    assert.equal(flatView.container.querySelectorAll('[data-testid="sidebar-race-group"]').length, 0)
    assert.equal(flatView.container.querySelectorAll('[data-testid="sidebar-worktree-group"]').length, 0)
    assert.equal(flatView.container.querySelectorAll('.chat-session-row').length, 6)
  } finally {
    useSidebarCollapseStore.setState({ collapsed: {} })
    window.localStorage.removeItem('biu.sidebar.agents.view')
  }
})

test('ChatSidebar promotes worktrees with same-worktree dependsOn (pipeline/ and feat/*) to 3-level flat pipelines, keeps plain worktrees untouched, and renders blocked prereq hints', async () => {
  useSidebarCollapseStore.setState({ collapsed: {} })
  const wtPipe = {
    name: 'pipeline-release',
    path: '/Users/me/biu/.worktrees/pipeline-release',
    repoRoot: '/Users/me/biu',
    isWorktree: true,
    worktreeName: 'pipeline-release',
    branch: 'pipeline/release',
    boundAt: 1,
  }
  const wtFeatPipe = {
    name: 'feat-agent-templates',
    path: '/Users/me/biu/.worktrees/feat-agent-templates',
    repoRoot: '/Users/me/biu',
    isWorktree: true,
    worktreeName: 'feat-agent-templates',
    branch: 'feat/agent-templates',
    boundAt: 1,
  }
  const wtFeatPlain = {
    name: 'feat-plain',
    path: '/Users/me/biu/.worktrees/feat-plain',
    repoRoot: '/Users/me/biu',
    isWorktree: true,
    worktreeName: 'feat-plain',
    branch: 'feat/plain',
    boundAt: 1,
  }
  const sessions: SessionListItem[] = [
    {
      id: 'p-1',
      title: '需求拆解',
      eventCount: 4,
      updatedAt: 450,
      project: wtPipe,
      pipelineTitle: '上线流水线',
      lastTurnEndReason: 'complete',
    },
    {
      id: 'p-2a',
      title: '后端开发',
      eventCount: 2,
      updatedAt: 460,
      project: wtPipe,
      dependsOn: ['p-1'],
      lastTurnEndReason: 'complete',
    },
    {
      id: 'p-2b',
      title: '前端开发',
      eventCount: 2,
      updatedAt: 470,
      project: wtPipe,
      dependsOn: ['p-1'],
    },
    {
      id: 'p-3',
      title: '联调验收',
      eventCount: 1,
      updatedAt: 480,
      project: wtPipe,
      dependsOn: ['p-2a', 'p-2b'],
    },
    {
      id: 'solo-pipe',
      title: '临时排查',
      eventCount: 1,
      updatedAt: 400,
      project: wtPipe,
    },
    // Ordinary feat/* branch WITH same-worktree dependsOn promotes to pipeline worktree
    {
      id: 'fp-1',
      title: '模板设计',
      eventCount: 1,
      updatedAt: 370,
      project: wtFeatPipe,
      lastTurnEndReason: 'complete',
    },
    {
      id: 'fp-2',
      title: '模板实现',
      eventCount: 1,
      updatedAt: 380,
      project: wtFeatPipe,
      dependsOn: ['fp-1'],
    },
    // Plain feat/* branch WITHOUT dependsOn / loopRunId stays a plain worktree
    {
      id: 'feat-1',
      title: '普通甲',
      eventCount: 1,
      updatedAt: 350,
      project: wtFeatPlain,
    },
    {
      id: 'feat-2',
      title: '普通乙',
      eventCount: 1,
      updatedAt: 360,
      project: wtFeatPlain,
    },
  ]

  const state = {
    sessions,
    agentId: 'solo-pipe',
    agentStates: {
      'p-1': 'idle',
      'p-2a': 'idle',
      'p-2b': 'working',
      // Blocked downstream `p-3` has stale error state — must NOT pollute UI or header status!
      'p-3': 'error',
    } as Record<string, AgentActivityState>,
  }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    subscribe: () => () => undefined,
    newSession: async () => 's-new',
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
  } as unknown as SessionViewService

  const openedTabs: Array<Record<string, unknown>> = []
  const openedAgents: Array<Record<string, unknown>> = []
  const offPipe = onAppEvent('biu:open-pipeline-tab', (d) => openedTabs.push(d as unknown as Record<string, unknown>))
  const offAgent = onAppEvent('biu:open-agent', (d) => openedAgents.push(d as unknown as Record<string, unknown>))

  window.localStorage.setItem(
    'biu.sidebar.agents.view',
    JSON.stringify({ groupBy: 'project', orderBy: 'updated', status: 'all', starred: 'all', showTime: true }),
  )

  try {
    const view = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="solo-pipe" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )

    // Both pipeline/release and feat/agent-templates (with dependsOn) are promoted to flat pipeline rows
    const expectedWtKey = worktreeGroupKey('/Users/me/biu', '/Users/me/biu/.worktrees/pipeline-release')
    const expectedFeatPipeKey = worktreeGroupKey('/Users/me/biu', '/Users/me/biu/.worktrees/feat-agent-templates')
    const pipeWtEl = view.container.querySelector(`[data-worktree-key="${expectedWtKey}"][data-pipeline-branch="true"]`)!
    const featPipeWtEl = view.container.querySelector(`[data-worktree-key="${expectedFeatPipeKey}"][data-pipeline-branch="true"]`)!
    assert.ok(pipeWtEl)
    assert.ok(featPipeWtEl)
    assert.equal(view.container.querySelectorAll('[data-pipeline-branch="true"]').length, 2)
    assert.equal(view.container.querySelector('[data-testid="sidebar-pipeline-group"]'), null)
    assert.equal(pipeWtEl.getAttribute('data-worktree-key'), expectedWtKey)
    assert.equal(pipeWtEl.getAttribute('data-pipeline-status'), 'working')
    assert.equal(pipeWtEl.querySelector('[data-testid="sidebar-pipeline-toggle"]')?.textContent, 'pipeline/release')
    assert.equal(featPipeWtEl.getAttribute('data-tree-depth'), '2')
    assert.equal(featPipeWtEl.querySelector('[data-testid="sidebar-pipeline-toggle"]')?.textContent, 'feat/agent-templates')
    assert.deepEqual(
      Array.from(featPipeWtEl.querySelectorAll('[data-testid="sidebar-pipeline-steps"] [data-biu-kind="agent"]')).map((el) =>
        el.getAttribute('data-biu-id'),
      ),
      ['fp-1', 'fp-2'],
    )
    // Right count column strictly renders a single plain integer (5 total agents in branch)
    const pipeCountText = pipeWtEl.querySelector(':scope > .sidebar-group-head .sidebar-chat-count')?.textContent?.trim()
    assert.equal(pipeCountText, '5')
    assert.match(pipeCountText!, /^\d+$/)

    // Plain feat/plain worktree (no dependsOn / loopRunId) remains a plain worktree with zero pipeline step badges
    const featWtEl = view.container.querySelector(
      `[data-worktree-key="${worktreeGroupKey('/Users/me/biu', '/Users/me/biu/.worktrees/feat-plain')}"]`,
    )!
    assert.ok(featWtEl)
    assert.equal(featWtEl.getAttribute('data-pipeline-branch'), null)
    assert.equal(featWtEl.querySelector('[data-testid="sidebar-pipeline-step-badge"]'), null)

    // All 4 steps rendered directly inside pipeline/release (3 levels: repo -> pipeline/release -> steps)
    const stepContainers = pipeWtEl.querySelectorAll('[data-testid="sidebar-pipeline-steps"]')
    assert.equal(stepContainers.length, 1)
    const stepRows = Array.from(stepContainers[0]!.querySelectorAll('[data-biu-kind="agent"]'))
    assert.deepEqual(
      stepRows.map((row) => ({
        id: row.getAttribute('data-biu-id'),
        layer: row.getAttribute('data-pipeline-layer'),
        completed: row.getAttribute('data-pipeline-completed'),
        blocked: row.getAttribute('data-pipeline-blocked'),
      })),
      [
        { id: 'p-1', layer: '1', completed: 'true', blocked: null },
        { id: 'p-2a', layer: '2', completed: 'true', blocked: null },
        { id: 'p-2b', layer: '2', completed: null, blocked: null },
        { id: 'p-3', layer: '3', completed: null, blocked: 'true' },
      ],
    )

    // Pipeline branch header uses workflow-box SVG (rects, not worktree circles)
    const pipeHeadFaceSvg = pipeWtEl.querySelector('[data-testid="sidebar-pipeline-toggle"] .sidebar-group-fold-face svg')
    assert.ok(pipeHeadFaceSvg)
    assert.equal(pipeHeadFaceSvg.querySelectorAll('rect').length, 2)
    assert.equal(pipeHeadFaceSvg.querySelectorAll('circle').length, 0)

    // Blocked fan-in step p-3 moves `待前置 (1/2)` to the step badge tooltip and renders no inline text or error badge
    const p3Row = stepRows[3]!
    assert.equal(p3Row.getAttribute('data-agent-status'), 'idle')
    assert.equal(p3Row.querySelector('[data-testid="sidebar-pipeline-blocked"]'), null)
    assert.equal(p3Row.querySelector('[data-testid="sidebar-session-status-hint"]'), null)
    assert.ok(
      p3Row.querySelector('[data-testid="sidebar-pipeline-step-badge"]')?.getAttribute('title')?.includes('待前置 (1/2)'),
    )

    const badges = stepRows.map((row) => {
      const mainEl = row.querySelector('.chat-session-row-main')!
      assert.ok(mainEl.querySelector('.sidebar-mascot'), 'pipeline step row must render Mascot on left')
      assert.equal(mainEl.querySelector('[data-testid="sidebar-pipeline-step-badge"]'), null)
      const badge = row.querySelector('[data-testid="sidebar-pipeline-step-badge"]')!
      assert.ok(badge)
      assert.equal(badge.querySelector('svg'), null)
      const engineBtn = row.querySelector('[data-testid="sidebar-session-native-badge"], [data-testid="sidebar-session-acp-badge"]')
      assert.equal(badge.nextElementSibling, engineBtn)
      return badge.textContent
    })
    assert.deepEqual(badges, ['1', '2', '2', '3'])

    // Clicking topology details button opens right workbench DAG tab without switching left main chat
    const dagBtn = pipeWtEl.querySelector('[data-testid="sidebar-pipeline-open-dag"]') as HTMLButtonElement
    assert.ok(dagBtn)
    await act(async () => {
      fireEvent.click(dagBtn)
    })
    assert.equal(openedTabs.length, 1)
    assert.equal(openedTabs[0]!.rootAgentId, 'p-1')
    assert.equal(openedTabs[0]!.pipelineKey, pipelineGroupKey('/Users/me/biu/.worktrees/pipeline-release', 'p-1'))
    assert.equal(openedAgents.length, 0, 'opening topology tab must not switch left chat')

    // Collapsing pipeline/release hides its steps & standalone session
    await act(async () => {
      fireEvent.click(pipeWtEl.querySelector('[data-testid="sidebar-pipeline-toggle"]')!)
    })
    assert.equal(useSidebarCollapseStore.getState().collapsed[expectedWtKey], true)
    assert.equal(view.container.querySelector('[data-biu-id="p-1"]'), null)

    // Navigating to a step inside the collapsed pipeline branch auto-expands it
    view.rerender(
      <MemoryRouter>
        <ChatSidebar routeAgentId="p-3" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )
    assert.equal(useSidebarCollapseStore.getState().collapsed[expectedWtKey], false)
    assert.ok(view.container.querySelector('[data-biu-id="p-3"]'))
  } finally {
    offPipe()
    offAgent()
    useSidebarCollapseStore.setState({ collapsed: {} })
    window.localStorage.removeItem('biu.sidebar.agents.view')
  }
})

test('ChatSidebar distinguishes downstream manual/auto handoffMode badges, keeps completed auto icon, summarizes header tooltip, and toggles via PATCH without switching chat', async () => {
  useSidebarCollapseStore.setState({ collapsed: {} })
  setLocalePreference('zh-CN')
  const wt = {
    name: 'pipeline-mode',
    path: '/Users/me/biu/.worktrees/pipeline-mode',
    repoRoot: '/Users/me/biu',
    isWorktree: true,
    worktreeName: 'pipeline-mode',
    branch: 'pipeline/mode',
    boundAt: 1,
  }
  const sessions: SessionListItem[] = [
    {
      id: 'm-1',
      title: '根节点',
      eventCount: 2,
      updatedAt: 500,
      project: wt,
      pipelineTitle: '发布流',
      handoffMode: 'auto', // root must NOT display auto badge/zap even if persisted
      lastTurnEndReason: 'complete',
    },
    {
      id: 'm-2a',
      title: '自动已完成',
      eventCount: 2,
      updatedAt: 510,
      project: wt,
      dependsOn: ['m-1'],
      handoffMode: 'auto',
      lastTurnEndReason: 'complete',
    },
    {
      id: 'm-2b',
      title: '半自动待做',
      eventCount: 1,
      updatedAt: 520,
      project: wt,
      dependsOn: ['m-1'],
      handoffMode: 'manual',
    },
    {
      id: 'm-3',
      title: '自动待前置',
      eventCount: 1,
      updatedAt: 530,
      project: wt,
      dependsOn: ['m-2a', 'm-2b'],
      handoffMode: 'auto',
    },
  ]

  const state = {
    sessions,
    agentId: 'm-1',
    agentStates: {
      'm-1': 'idle',
      'm-2a': 'idle',
      'm-2b': 'idle',
      'm-3': 'idle',
    } as Record<string, AgentActivityState>,
  }
  const listeners = new Set<() => void>()
  const patchCalls: Array<{ url: string; method?: string; body?: unknown }> = []
  let nextPatchOk = true
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/api/agents/') && url.endsWith('/config')) {
      const body = init?.body ? JSON.parse(String(init.body)) : null
      patchCalls.push({ url, method: init?.method, body })
      if (!nextPatchOk) {
        return new Response(JSON.stringify({ error: 'failed' }), { status: 500 })
      }
      const match = /\/api\/agents\/([^/]+)\/config/.exec(url)
      const id = match ? decodeURIComponent(match[1]!) : ''
      state.sessions = state.sessions.map((s) =>
        s.id === id ? { ...s, handoffMode: body?.handoffMode } : s,
      )
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    return new Response(JSON.stringify({}), { status: 200 })
  })

  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    refreshSessions: async () => {
      for (const fn of listeners) fn()
    },
    newSession: async () => 's-new',
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
  } as unknown as SessionViewService

  const openedAgents: Array<Record<string, unknown>> = []
  const offAgent = onAppEvent('biu:open-agent', (d) => openedAgents.push(d as unknown as Record<string, unknown>))

  window.localStorage.setItem(
    'biu.sidebar.agents.view',
    JSON.stringify({ groupBy: 'project', orderBy: 'updated', status: 'all', starred: 'all', showTime: true }),
  )

  try {
    const view = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="m-1" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )

    const pipeEl = view.container.querySelector('[data-pipeline-branch="true"]')!
    assert.ok(pipeEl)
    const toggleHead = pipeEl.querySelector('[data-testid="sidebar-pipeline-toggle"]')!
    assert.equal(toggleHead.getAttribute('title'), '流水线 pipeline/mode · 2/4 · 2 自动 · 1 半自动')

    const badgeOf = (id: string) =>
      pipeEl.querySelector(`[data-biu-id="${id}"] [data-testid="sidebar-pipeline-step-badge"]`)!

    // Root node: no auto styling, no zap icon, non-button span, layer-only tooltip
    const b1 = badgeOf('m-1')
    assert.equal(b1.tagName, 'SPAN')
    assert.equal(b1.classList.contains('is-auto'), false)
    assert.equal(b1.getAttribute('data-handoff-mode'), null)
    assert.equal(b1.querySelector('svg.sidebar-pipeline-step-zap'), null)
    assert.equal(b1.getAttribute('title'), '第 1 层')
    assert.equal(b1.textContent, '1')

    // Completed auto downstream node: keeps is-completed AND is-auto without any zap icon
    const b2a = badgeOf('m-2a')
    assert.equal(b2a.tagName, 'BUTTON')
    assert.equal(b2a.classList.contains('is-completed'), true)
    assert.equal(b2a.classList.contains('is-auto'), true)
    assert.equal(b2a.getAttribute('data-handoff-mode'), 'auto')
    assert.equal(b2a.getAttribute('aria-pressed'), 'true')
    assert.equal(b2a.querySelector('svg'), null)
    assert.equal(b2a.getAttribute('title'), '第 2 层 · 全自动：上游完成后自动接棒')
    assert.equal(b2a.textContent, '2')

    // Manual downstream node: neutral circle, no icon, manual tooltip
    const b2b = badgeOf('m-2b')
    assert.equal(b2b.tagName, 'BUTTON')
    assert.equal(b2b.classList.contains('is-auto'), false)
    assert.equal(b2b.getAttribute('data-handoff-mode'), 'manual')
    assert.equal(b2b.getAttribute('aria-pressed'), 'false')
    assert.equal(b2b.querySelector('svg'), null)
    assert.equal(b2b.getAttribute('title'), '第 2 层 · 半自动：上游完成后需确认启动')
    assert.equal(b2b.textContent, '2')

    // Blocked auto downstream node: keeps is-blocked AND is-auto without icon; tooltip includes waiting count
    const b3 = badgeOf('m-3')
    assert.equal(b3.classList.contains('is-blocked'), true)
    assert.equal(b3.classList.contains('is-auto'), true)
    assert.equal(b3.querySelector('svg'), null)
    assert.equal(b3.getAttribute('title'), '第 3 层 · 全自动：上游完成后自动接棒 · 待前置 (1/2)')

    // Mascot remains on the left; circular step badge sits immediately before engine icon on every row
    for (const id of ['m-1', 'm-2a', 'm-2b', 'm-3']) {
      const row = pipeEl.querySelector(`[data-biu-id="${id}"]`)!
      const mainEl = row.querySelector('.chat-session-row-main')!
      const badge = badgeOf(id)
      const engineBtn = row.querySelector('[data-testid="sidebar-session-native-badge"], [data-testid="sidebar-session-acp-badge"]')
      assert.ok(mainEl.querySelector('.sidebar-mascot'))
      assert.equal(badge.nextElementSibling, engineBtn)
    }

    // Check en-US tooltips and header summary (en-US namespace is lazy-loaded)
    await act(async () => {
      setLocalePreference('en-US')
    })
    await waitFor(() => {
      assert.equal(toggleHead.getAttribute('title'), 'Pipeline pipeline/mode · 2/4 · 2 auto · 1 manual')
    })
    assert.equal(b1.getAttribute('title'), 'Layer 1')
    assert.equal(b2a.getAttribute('title'), 'Layer 2 · Auto: starts automatically after upstream completes')
    assert.equal(b2b.getAttribute('title'), 'Layer 2 · Manual: confirm to start after upstream completes')

    // Clicking manual downstream badge toggles to auto via PATCH without switching main chat
    await act(async () => {
      setLocalePreference('zh-CN')
    })
    await act(async () => {
      fireEvent.click(b2b)
    })
    assert.equal(patchCalls.length, 1)
    assert.ok(patchCalls[0]!.url.endsWith('/api/agents/m-2b/config'))
    assert.equal(patchCalls[0]!.method, 'PATCH')
    assert.deepEqual(patchCalls[0]!.body, { handoffMode: 'auto' })
    assert.equal(openedAgents.length, 0, 'toggling handoffMode must not switch main chat')
    view.rerender(
      <MemoryRouter>
        <ChatSidebar routeAgentId="m-1" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )
    assert.equal(badgeOf('m-2b').classList.contains('is-auto'), true)
    assert.equal(toggleHead.getAttribute('title'), '流水线 pipeline/mode · 2/4 · 3 自动 · 0 半自动')

    // Failed PATCH rolls back optimistic toggle
    nextPatchOk = false
    await act(async () => {
      fireEvent.click(badgeOf('m-2b'))
    })
    assert.equal(patchCalls.length, 2)
    assert.equal(badgeOf('m-2b').classList.contains('is-auto'), true)
    assert.equal(toggleHead.getAttribute('title'), '流水线 pipeline/mode · 2/4 · 3 自动 · 0 半自动')
  } finally {
    fetchSpy.mockRestore()
    offAgent()
    setLocalePreference('zh-CN')
    resetI18nForTesting()
    useSidebarCollapseStore.setState({ collapsed: {} })
    window.localStorage.removeItem('biu.sidebar.agents.view')
    window.localStorage.removeItem('biu.locale')
  }
})

test('ChatSidebar direct-renders small grouped lists without attaching redundant virtualizers and toggles is-scrolling on [data-chat-scroll]', async () => {
  useSidebarCollapseStore.setState({ collapsed: {} })
  let observedScrollTargets = 0
  vi.stubGlobal(
    'ResizeObserver',
    class {
      cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb
      }
      observe(el: Element) {
        if (el.hasAttribute('data-chat-scroll')) observedScrollTargets += 1
        const rect = el.getBoundingClientRect()
        this.cb(
          [{ target: el, contentRect: rect } as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        )
      }
      unobserve() {}
      disconnect() {}
    },
  )

  const sessions: SessionListItem[] = [
    {
      id: 'ctrl',
      title: '控制中心',
      eventCount: 2,
      updatedAt: 500,
      runtime: 'acp',
      acp: { preset: 'agy', command: 'agy' },
      project: { name: 'biu', path: '/Users/me/biu', repoRoot: '/Users/me/biu', isWorktree: false, branch: 'main', boundAt: 1 },
    },
    ...['a', 'b', 'c', 'd'].map((lane, idx) => ({
      id: `race-${lane}`,
      title: `赛马选手 ${lane.toUpperCase()}`,
      eventCount: 2,
      updatedAt: 400 - idx,
      runtime: 'acp' as const,
      acp: { preset: 'agy', command: 'agy' },
      project: {
        name: `race-demo-${lane}`,
        path: `/Users/me/biu/.worktrees/race-demo-${lane}`,
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: `race-demo-${lane}`,
        branch: `race/demo/${lane}`,
        boundAt: 2 + idx,
      },
    })),
  ]

  const state = { sessions, agentId: 'ctrl', agentStates: {} as Record<string, AgentActivityState> }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    subscribe: () => () => undefined,
    newSession: async () => 'x',
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
  } as unknown as SessionViewService

  window.localStorage.setItem(
    'biu.sidebar.agents.view',
    JSON.stringify({ groupBy: 'project', orderBy: 'updated', status: 'all', starred: 'all', showTime: true }),
  )
  try {
    const view = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="ctrl" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )

    // All 5 small sub-lists use direct rendering mode (0 per-group Virtualizer ResizeObservers on [data-chat-scroll])
    const windows = Array.from(view.container.querySelectorAll('[data-session-window]'))
    assert.equal(windows.length, 5)
    assert.ok(windows.every((w) => w.getAttribute('data-session-window-mode') === 'direct'))
    assert.equal(observedScrollTargets, 0)

    // No SVG Gaussian blur filters exist in the sidebar rows (all agy icons use pure radial gradients)
    assert.equal(view.container.querySelectorAll('feGaussianBlur').length, 0)
    assert.equal(view.container.querySelectorAll('svg[data-acp-icon="agy"]').length, 5)

    // Scrolling [data-chat-scroll] toggles .is-scrolling directly on the DOM node and clears on scrollend
    const scroller = view.container.querySelector('[data-chat-scroll]') as HTMLElement
    assert.ok(scroller)
    assert.equal(scroller.classList.contains('is-scrolling'), false)
    fireEvent.scroll(scroller)
    assert.equal(scroller.classList.contains('is-scrolling'), true)
    fireEvent(scroller, new Event('scrollend'))
    assert.equal(scroller.classList.contains('is-scrolling'), false)
  } finally {
    useSidebarCollapseStore.setState({ collapsed: {} })
    window.localStorage.removeItem('biu.sidebar.agents.view')
  }
})

test('status filter offers 非空闲 option between 全部 and 运行中, keeping waiting/working/error/review and updating group counts', async () => {
  window.localStorage.setItem(
    'biu.sidebar.agents.view',
    JSON.stringify({ groupBy: 'project', orderBy: 'updated', status: 'all', starred: 'all', showTime: true }),
  )
  const proj = { name: 'biu', path: '/repo/biu', boundAt: 1 }
  const sessions: SessionListItem[] = [
    { id: 's-wait', title: '等待审批', eventCount: 1, updatedAt: 600, project: proj },
    { id: 's-work', title: '正在执行', eventCount: 1, updatedAt: 500, project: proj },
    { id: 's-err', title: '执行出错', eventCount: 1, updatedAt: 400, project: proj },
    { id: 's-rev', title: '等待查看', eventCount: 1, updatedAt: 300, project: proj },
    { id: 's-idle', title: '空闲代理', eventCount: 1, updatedAt: 200, project: proj },
    { id: 's-none', title: '默认空闲', eventCount: 1, updatedAt: 100, project: proj },
  ]
  const agentStates: Record<string, AgentActivityState> = {
    's-wait': 'waiting',
    's-work': 'working',
    's-err': 'error',
    's-rev': 'review',
    's-idle': 'idle',
  }
  const state = {
    sessions,
    agentId: 's-work',
    agentStates,
  }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    newSession: async () => 'x',
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
  } as unknown as SessionViewService

  try {
    const view = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="s-work" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )

    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-agents-filter-trigger'))
    })
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-agents-filter-row-status'))
    })

    const optIds = ['all', 'nonIdle', 'busy', 'idle']
    const optLabels = optIds.map(
      (id) => view.getByTestId(`sidebar-agents-filter-opt-status-${id}`).textContent?.trim(),
    )
    assert.deepEqual(optLabels, ['全部', '非空闲', '运行中', '空闲'])

    // Verify option DOM order matches 全部 / 非空闲 / 运行中 / 空闲
    const sublist = view.getByTestId('sidebar-agents-filter-opt-status-all').parentElement!
    assert.deepEqual(
      Array.from(sublist.children).map((el) => el.getAttribute('data-testid')),
      optIds.map((id) => `sidebar-agents-filter-opt-status-${id}`),
    )

    // Initially all 6 sessions are visible in the project group
    const groupCount = () =>
      view.container.querySelector('.sidebar-group-head .sidebar-chat-count-num')?.textContent
    assert.equal(groupCount(), '6')

    // Selecting 非空闲 keeps waiting, working, error, review and hides idle / undefined
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-agents-filter-opt-status-nonIdle'))
    })
    assert.ok(view.queryByText('等待审批'))
    assert.ok(view.queryByText('正在执行'))
    assert.ok(view.queryByText('执行出错'))
    assert.ok(view.queryByText('等待查看'))
    assert.equal(view.queryByText('空闲代理'), null)
    assert.equal(view.queryByText('默认空闲'), null)
    assert.equal(groupCount(), '4')

    // Switching to 运行中 narrows to working + waiting (existing busy behavior)
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-agents-filter-opt-status-busy'))
    })
    assert.ok(view.queryByText('等待审批'))
    assert.ok(view.queryByText('正在执行'))
    assert.equal(view.queryByText('执行出错'), null)
    assert.equal(view.queryByText('等待查看'), null)
    assert.equal(view.queryByText('空闲代理'), null)
    assert.equal(groupCount(), '2')
  } finally {
    useSidebarCollapseStore.setState({ collapsed: {} })
    window.localStorage.removeItem('biu.sidebar.agents.view')
  }
})

test('Display menu toggles optional tree guides (default off) and persists in localStorage', async () => {
  window.localStorage.removeItem('biu.sidebar.agents.view')
  const proj = { name: 'biu', path: '/repo/biu', boundAt: 1 }
  const sessions: SessionListItem[] = [
    { id: 'g-1', title: '主代理', eventCount: 1, updatedAt: 200, project: proj },
  ]
  const state = {
    sessions,
    agentId: 'g-1',
    agentStates: {} as Record<string, AgentActivityState>,
  }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    newSession: async () => 'x',
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
  } as unknown as SessionViewService

  try {
    const view = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="g-1" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )

    const scroller = view.container.querySelector('[data-chat-scroll]') as HTMLElement
    assert.ok(scroller)
    assert.equal(scroller.getAttribute('data-tree-guides'), 'false')
    assert.equal(scroller.classList.contains('has-tree-guides'), false)

    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-agents-filter-trigger'))
    })
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-agents-filter-row-shows'))
    })
    const toggle = view.getByTestId('sidebar-agents-filter-show-showTreeGuides')
    assert.equal(toggle.textContent?.trim(), '层级引导线')
    assert.equal(toggle.getAttribute('aria-checked'), 'false')

    await act(async () => {
      fireEvent.click(toggle)
    })
    assert.equal(toggle.getAttribute('aria-checked'), 'true')
    assert.equal(scroller.getAttribute('data-tree-guides'), 'true')
    assert.equal(scroller.classList.contains('has-tree-guides'), true)

    const saved = JSON.parse(window.localStorage.getItem('biu.sidebar.agents.view') ?? '{}') as Record<string, unknown>
    assert.equal(saved.showTreeGuides, true)

    // Remounting preserves the persisted preference
    view.unmount()
    const remounted = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="g-1" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )
    const remountedScroller = remounted.container.querySelector('[data-chat-scroll]') as HTMLElement
    assert.equal(remountedScroller.getAttribute('data-tree-guides'), 'true')
    assert.equal(remountedScroller.classList.contains('has-tree-guides'), true)

    // Toggling off hides guides and persists false
    await act(async () => {
      fireEvent.click(remounted.getByTestId('sidebar-agents-filter-trigger'))
    })
    await act(async () => {
      fireEvent.click(remounted.getByTestId('sidebar-agents-filter-row-shows'))
    })
    await act(async () => {
      fireEvent.click(remounted.getByTestId('sidebar-agents-filter-show-showTreeGuides'))
    })
    assert.equal(remountedScroller.getAttribute('data-tree-guides'), 'false')
    assert.equal(remountedScroller.classList.contains('has-tree-guides'), false)
    const afterOff = JSON.parse(window.localStorage.getItem('biu.sidebar.agents.view') ?? '{}') as Record<string, unknown>
    assert.equal(afterOff.showTreeGuides, false)
  } finally {
    useSidebarCollapseStore.setState({ collapsed: {} })
    window.localStorage.removeItem('biu.sidebar.agents.view')
  }
})

test('ChatSidebar renders 4-level Loop branch (repo -> pipeline/<name> -> round folds -> steps), expands only latest round by default, and enforces single plain integer right counts', async () => {
  useSidebarCollapseStore.setState({ collapsed: {} })
  setLocalePreference('zh-CN')
  const wtLoop = {
    name: 'pipeline-dag-loop',
    path: '/Users/me/biu/.worktrees/pipeline-dag-loop',
    repoRoot: '/Users/me/biu',
    isWorktree: true,
    worktreeName: 'pipeline-dag-loop',
    branch: 'pipeline/dag-loop',
    boundAt: 1,
  }
  const loopMeta = {
    loopRunId: 'loop-42',
    iteration: 2,
    maxIterations: 5,
    loopMode: 'manual' as const,
    status: 'running' as const,
    currentIteration: 2,
  }
  const sessions: SessionListItem[] = [
    {
      id: 'l-r1-1',
      title: '架构规划',
      eventCount: 2,
      updatedAt: 100,
      project: wtLoop,
      loopRunId: 'loop-42',
      loopIteration: 1,
      loopMeta: { ...loopMeta, iteration: 1 },
      lastTurnEndReason: 'complete',
    },
    {
      id: 'l-r1-2',
      title: '编码实现',
      eventCount: 2,
      updatedAt: 110,
      project: wtLoop,
      dependsOn: ['l-r1-1'],
      loopRunId: 'loop-42',
      loopIteration: 1,
      loopMeta: { ...loopMeta, iteration: 1 },
      lastTurnEndReason: 'complete',
    },
    {
      id: 'l-r2-1',
      title: '架构规划',
      eventCount: 2,
      updatedAt: 200,
      project: wtLoop,
      loopRunId: 'loop-42',
      loopIteration: 2,
      loopMeta,
      lastTurnEndReason: 'complete',
    },
    {
      id: 'l-r2-2',
      title: '编码实现',
      eventCount: 2,
      updatedAt: 210,
      project: wtLoop,
      dependsOn: ['l-r2-1'],
      loopRunId: 'loop-42',
      loopIteration: 2,
      loopMeta,
    },
  ]

  const state = {
    sessions,
    agentId: 'l-r2-2',
    agentStates: {
      'l-r1-1': 'idle',
      'l-r1-2': 'idle',
      'l-r2-1': 'idle',
      'l-r2-2': 'working',
    } as Record<string, AgentActivityState>,
  }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    subscribe: () => () => undefined,
    newSession: async () => 's-new',
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
  } as unknown as SessionViewService

  window.localStorage.setItem(
    'biu.sidebar.agents.view',
    JSON.stringify({ groupBy: 'project', orderBy: 'updated', status: 'all', starred: 'all', showTime: true }),
  )

  try {
    const view = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="l-r2-2" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )

    // 4-level structure: repo -> pipeline/dag-loop (no redundant pipelineTitle layer) -> round folds -> steps
    const branchEl = view.container.querySelector('[data-pipeline-branch="true"][data-loop-run-id="loop-42"]')!
    assert.ok(branchEl)
    assert.equal(branchEl.querySelector('[data-testid="sidebar-pipeline-toggle"]')?.textContent, 'pipeline/dag-loop')

    const iters = Array.from(branchEl.querySelectorAll('[data-testid="sidebar-pipeline-loop-iter"]'))
    assert.equal(iters.length, 2)
    // Latest round 2 on top (expanded by default), historical round 1 below (collapsed by default)
    assert.equal(iters[0]!.getAttribute('data-loop-iteration'), '2')
    assert.equal(iters[0]!.getAttribute('data-loop-latest'), 'true')
    assert.equal(iters[0]!.querySelector('[data-testid="sidebar-pipeline-loop-iter-toggle"]')?.getAttribute('aria-expanded'), 'true')
    assert.ok(iters[0]!.querySelector('[data-biu-id="l-r2-1"]'))
    assert.ok(iters[0]!.querySelector('[data-biu-id="l-r2-2"]'))

    assert.equal(iters[1]!.getAttribute('data-loop-iteration'), '1')
    assert.equal(iters[1]!.getAttribute('data-loop-latest'), 'false')
    assert.equal(iters[1]!.querySelector('[data-testid="sidebar-pipeline-loop-iter-toggle"]')?.getAttribute('aria-expanded'), 'false')
    assert.equal(iters[1]!.querySelector('[data-biu-id="l-r1-1"]'), null, 'historical round 1 must be collapsed by default')

    // HARD CONSTRAINT: every right-side .sidebar-chat-count on branch head and iteration heads is strictly a single plain integer
    const branchCount = branchEl.querySelector(':scope > .sidebar-group-head .sidebar-chat-count')?.textContent?.trim() ?? ''
    assert.equal(branchCount, '4')
    assert.match(branchCount, /^\d+$/)
    for (const iterEl of iters) {
      const iterCount = iterEl.querySelector(':scope > .sidebar-group-head .sidebar-chat-count')?.textContent?.trim() ?? ''
      assert.equal(iterCount, '2')
      assert.match(iterCount, /^\d+$/)
      assert.ok(!iterCount.includes('/'))
      assert.ok(!iterCount.includes('['))
      assert.ok(!iterCount.includes('✓'))
    }

    // Clicking historical round 1 expands it manually
    await act(async () => {
      fireEvent.click(iters[1]!.querySelector('[data-testid="sidebar-pipeline-loop-iter-toggle"]')!)
    })
    assert.ok(iters[1]!.querySelector('[data-biu-id="l-r1-1"]'))

    // Collapse round 1 again, then navigate routeAgentId into round 1 -> auto-expands round 1
    await act(async () => {
      fireEvent.click(iters[1]!.querySelector('[data-testid="sidebar-pipeline-loop-iter-toggle"]')!)
    })
    assert.equal(iters[1]!.querySelector('[data-biu-id="l-r1-1"]'), null)
    view.rerender(
      <MemoryRouter>
        <ChatSidebar routeAgentId="l-r1-1" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )
    assert.ok(iters[1]!.querySelector('[data-biu-id="l-r1-1"]'))
  } finally {
    setLocalePreference('zh-CN')
    resetI18nForTesting()
    useSidebarCollapseStore.setState({ collapsed: {} })
    window.localStorage.removeItem('biu.sidebar.agents.view')
  }
})

test('ChatSidebar renders orthogonal race/<topic>/<variant> nesting with inner pipeline (depth 3) and inner Loop (depth 4) without double-indentation', async () => {
  useSidebarCollapseStore.setState({ collapsed: {} })
  setLocalePreference('zh-CN')
  const wtRacePipe = {
    name: 'race-ui-alpha',
    path: '/Users/me/biu/.worktrees/race-ui-alpha',
    repoRoot: '/Users/me/biu',
    isWorktree: true,
    worktreeName: 'race-ui-alpha',
    branch: 'race/ui/alpha',
    boundAt: 1,
  }
  const wtRaceLoop = {
    name: 'race-ui-beta',
    path: '/Users/me/biu/.worktrees/race-ui-beta',
    repoRoot: '/Users/me/biu',
    isWorktree: true,
    worktreeName: 'race-ui-beta',
    branch: 'race/ui/beta',
    boundAt: 2,
  }
  const loopMeta = {
    loopRunId: 'race-loop-99',
    iteration: 2,
    maxIterations: 4,
    loopMode: 'auto' as const,
    status: 'running' as const,
    currentIteration: 2,
  }
  const sessions: SessionListItem[] = [
    {
      id: 'rp-1',
      title: '设计',
      eventCount: 2,
      updatedAt: 500,
      project: wtRacePipe,
      lastTurnEndReason: 'complete',
    },
    {
      id: 'rp-2',
      title: '编码',
      eventCount: 2,
      updatedAt: 510,
      project: wtRacePipe,
      dependsOn: ['rp-1'],
    },
    {
      id: 'rl-r1-1',
      title: '规划R1',
      eventCount: 2,
      updatedAt: 400,
      project: wtRaceLoop,
      loopRunId: 'race-loop-99',
      loopIteration: 1,
      loopMeta: { ...loopMeta, iteration: 1 },
      lastTurnEndReason: 'complete',
    },
    {
      id: 'rl-r1-2',
      title: '编码R1',
      eventCount: 2,
      updatedAt: 410,
      project: wtRaceLoop,
      dependsOn: ['rl-r1-1'],
      loopRunId: 'race-loop-99',
      loopIteration: 1,
      loopMeta: { ...loopMeta, iteration: 1 },
      lastTurnEndReason: 'complete',
    },
    {
      id: 'rl-r2-1',
      title: '规划R2',
      eventCount: 2,
      updatedAt: 520,
      project: wtRaceLoop,
      loopRunId: 'race-loop-99',
      loopIteration: 2,
      loopMeta,
      lastTurnEndReason: 'complete',
    },
    {
      id: 'rl-r2-2',
      title: '编码R2',
      eventCount: 2,
      updatedAt: 530,
      project: wtRaceLoop,
      dependsOn: ['rl-r2-1'],
      loopRunId: 'race-loop-99',
      loopIteration: 2,
      loopMeta,
    },
  ]

  const state = {
    sessions,
    agentId: 'rl-r2-2',
    agentStates: {
      'rp-1': 'idle',
      'rp-2': 'working',
      'rl-r2-1': 'idle',
      'rl-r2-2': 'working',
    } as Record<string, AgentActivityState>,
  }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    subscribe: () => () => undefined,
    newSession: async () => 's-new',
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
  } as unknown as SessionViewService

  window.localStorage.setItem(
    'biu.sidebar.agents.view',
    JSON.stringify({ groupBy: 'project', orderBy: 'updated', status: 'all', starred: 'all', showTime: true }),
  )

  try {
    const view = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="rl-r2-2" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )

    const raceEl = view.container.querySelector('[data-testid="sidebar-race-group"][data-race-topic="ui"]')!
    assert.ok(raceEl)
    assert.equal(raceEl.getAttribute('data-race-status'), 'working')
    assert.equal(raceEl.querySelector(':scope > .sidebar-race-head .sidebar-chat-count')?.textContent?.trim(), '6')

    // Race children fold is depth-2
    const raceFold = raceEl.querySelector(':scope > .sidebar-tree-branch')!
    assert.ok(raceFold.classList.contains('is-depth-2'))

    // Inner pipeline variant (race/ui/alpha) sits at depth-3 -> steps inside .is-depth-3 (48px)
    const alphaKey = worktreeGroupKey('/Users/me/biu', '/Users/me/biu/.worktrees/race-ui-alpha')
    const alphaEl = raceEl.querySelector(`[data-worktree-key="${alphaKey}"][data-pipeline-branch="true"]`)!
    assert.ok(alphaEl)
    assert.equal(alphaEl.getAttribute('data-tree-depth'), '3')
    assert.ok(alphaEl.querySelector(':scope > .sidebar-tree-branch')?.classList.contains('is-depth-3'))
    assert.deepEqual(
      Array.from(alphaEl.querySelectorAll('[data-testid="sidebar-pipeline-steps"] [data-biu-kind="agent"]')).map((el) =>
        el.getAttribute('data-biu-id'),
      ),
      ['rp-1', 'rp-2'],
    )

    // Inner Loop variant (race/ui/beta) sits at depth-3 -> iterations at depth-4 -> steps inside .is-depth-4 (64px)
    const betaKey = worktreeGroupKey('/Users/me/biu', '/Users/me/biu/.worktrees/race-ui-beta')
    const betaEl = raceEl.querySelector(`[data-worktree-key="${betaKey}"][data-pipeline-branch="true"][data-loop-run-id="race-loop-99"]`)!
    assert.ok(betaEl)
    assert.equal(betaEl.getAttribute('data-tree-depth'), '3')
    assert.ok(betaEl.querySelector(':scope > .sidebar-tree-branch')?.classList.contains('is-depth-3'))

    const betaIters = Array.from(betaEl.querySelectorAll('[data-testid="sidebar-pipeline-loop-iter"]'))
    assert.equal(betaIters.length, 2)
    assert.equal(betaIters[0]!.getAttribute('data-loop-iteration'), '2')
    assert.equal(betaIters[0]!.getAttribute('data-tree-depth'), '4')
    assert.ok(betaIters[0]!.querySelector(':scope > .sidebar-tree-branch')?.classList.contains('is-depth-4'))
    assert.ok(betaIters[0]!.querySelector('[data-biu-id="rl-r2-2"]'))
    assert.equal(betaIters[1]!.getAttribute('data-loop-iteration'), '1')
    assert.equal(betaIters[1]!.getAttribute('data-tree-depth'), '4')
    assert.equal(betaIters[1]!.querySelector('[data-biu-id="rl-r1-1"]'), null, 'historical round starts collapsed')

    // Navigating routeAgentId into historical round 1 inside race/ui/beta auto-expands it
    view.rerender(
      <MemoryRouter>
        <ChatSidebar routeAgentId="rl-r1-1" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )
    assert.ok(betaIters[1]!.querySelector('[data-biu-id="rl-r1-1"]'))
  } finally {
    setLocalePreference('zh-CN')
    resetI18nForTesting()
    useSidebarCollapseStore.setState({ collapsed: {} })
    window.localStorage.removeItem('biu.sidebar.agents.view')
  }
})

test('ChatSidebar renders restrained inline worktree delivery indicator, rich hover tooltip (zh-CN & en-US), and context/more menu actions', async () => {
  useSidebarCollapseStore.setState({ collapsed: {} })
  resetI18nForTesting()
  setLocalePreference('zh-CN')

  const sessions: SessionListItem[] = [
    {
      id: 's-unmerged',
      title: 'Unmerged task',
      eventCount: 2,
      updatedAt: 500,
      project: {
        name: 'feat-status',
        path: '/Users/me/biu/.worktrees/feat-status',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'feat-status',
        branch: 'feat/worktree-merge-status',
        worktreeStatus: 'unmerged',
        targetBranch: 'origin/main',
        aheadCount: 2,
        boundAt: 1,
      },
    },
    {
      id: 's-merged',
      title: 'Merged task',
      eventCount: 2,
      updatedAt: 400,
      project: {
        name: 'fix-done',
        path: '/Users/me/biu/.worktrees/fix-done',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'fix-done',
        branch: 'fix/already-merged',
        worktreeStatus: 'merged',
        targetBranch: 'origin/main',
        boundAt: 2,
      },
    },
    {
      id: 's-dirty',
      title: 'Dirty task',
      eventCount: 1,
      updatedAt: 300,
      project: {
        name: 'feat-wip',
        path: '/Users/me/biu/.worktrees/feat-wip',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'feat-wip',
        branch: 'feat/wip',
        worktreeStatus: 'dirty',
        targetBranch: 'origin/main',
        boundAt: 3,
      },
    },
    {
      id: 's-clean',
      title: 'Clean task',
      eventCount: 1,
      updatedAt: 200,
      project: {
        name: 'feat-clean',
        path: '/Users/me/biu/.worktrees/feat-clean',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'feat-clean',
        branch: 'feat/clean',
        worktreeStatus: 'clean',
        targetBranch: 'origin/main',
        boundAt: 4,
      },
    },
    {
      id: 's-removed',
      title: 'Removed task',
      eventCount: 1,
      updatedAt: 100,
      project: {
        name: 'feat-gone',
        path: '/Users/me/biu/.worktrees/feat-gone',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'feat-gone',
        branch: 'feat/gone',
        worktreeStatus: 'removed',
        boundAt: 5,
      },
    },
  ]

  let refreshCount = 0
  const state = { sessions, agentId: 's-unmerged', agentStates: {} as Record<string, AgentActivityState> }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    newSession: async () => 's-new',
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
    refreshSessions: async () => {
      refreshCount += 1
    },
  } as unknown as SessionViewService

  const prevFetch = globalThis.fetch
  const apiCalls: Array<{ url: string; method: string; body?: unknown }> = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    apiCalls.push({ url, method, body })
    if (url.includes('/api/worktrees/branches')) {
      return new Response(
        JSON.stringify({
          ok: true,
          branches: ['origin/main', 'main', 'release/v2'],
          currentTarget: 'origin/main',
        }),
        { status: 200 },
      )
    }
    if (url.includes('/api/worktrees/base')) {
      return new Response(
        JSON.stringify({
          ok: true,
          worktreePath: '/Users/me/biu/.worktrees/feat-status',
          branch: 'feat/worktree-merge-status',
          targetBranch: 'release/v2',
          worktreeStatus: 'merged',
        }),
        { status: 200 },
      )
    }
    if (url.includes('/api/worktrees/refresh')) {
      return new Response(
        JSON.stringify({
          ok: true,
          worktreePath: '/Users/me/biu/.worktrees/feat-wip',
          branch: 'feat/wip',
          targetBranch: 'origin/main',
          worktreeStatus: 'clean',
        }),
        { status: 200 },
      )
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as typeof fetch

  window.localStorage.setItem(
    'biu.sidebar.agents.view',
    JSON.stringify({ groupBy: 'project', orderBy: 'updated', status: 'all', starred: 'all', showTime: true }),
  )

  try {
    const view = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="s-unmerged" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )

    const wtGroups = Array.from(view.container.querySelectorAll('[data-testid="sidebar-worktree-group"]'))
    assert.equal(wtGroups.length, 5)

    // Inline row stays strictly minimal: indicator has zero inline text and branch name is never squeezed
    const unmergedWt = wtGroups.find((el) => el.getAttribute('data-worktree-status') === 'unmerged')!
    assert.equal(
      unmergedWt.querySelector('[data-testid="sidebar-worktree-toggle"]')?.textContent,
      'feat/worktree-merge-status',
    )
    const unmergedBadge = unmergedWt.querySelector('[data-testid="sidebar-worktree-status"]') as HTMLButtonElement
    assert.ok(unmergedBadge)
    const unmergedHeadEl = unmergedWt.querySelector(':scope > .sidebar-worktree-head')!
    const unmergedCount = unmergedHeadEl.querySelector('.sidebar-chat-count')!
    const unmergedMore = unmergedHeadEl.querySelector('[data-testid="sidebar-worktree-more"]')!
    const unmergedAdd = unmergedHeadEl.querySelector('[data-testid="sidebar-worktree-add"]')!
    assert.ok(unmergedCount && unmergedMore && unmergedAdd)
    assert.ok(
      Boolean(unmergedCount.compareDocumentPosition(unmergedMore) & Node.DOCUMENT_POSITION_FOLLOWING),
      'chat count must appear before the worktree more button',
    )
    assert.ok(
      Boolean(unmergedMore.compareDocumentPosition(unmergedAdd) & Node.DOCUMENT_POSITION_FOLLOWING),
      'worktree more button must appear before the add button',
    )
    assert.ok(
      Boolean(unmergedAdd.compareDocumentPosition(unmergedBadge) & Node.DOCUMENT_POSITION_FOLLOWING),
      'worktree status indicator must stay rightmost after hover action buttons',
    )
    assert.equal(
      unmergedHeadEl.lastElementChild,
      unmergedBadge,
      'worktree status indicator must be the last element in the worktree group head',
    )
    assert.equal(unmergedBadge.querySelector('svg')?.getAttribute('viewBox'), '0 0 16 16')
    assert.equal(unmergedBadge.textContent?.trim(), '', 'inline indicator must stay icon-only without verbose text')
    assert.equal(unmergedBadge.getAttribute('data-ahead-count'), '2')
    assert.equal(unmergedBadge.getAttribute('aria-label'), '相对 origin/main · 待合并 (+2)')

    // Hovering indicator reveals rich tooltip popover with status, branch -> target, and hint
    fireEvent.mouseEnter(unmergedBadge)
    const popoverZh = document.body.querySelector('[data-testid="sidebar-worktree-status-popover"]')!
    assert.ok(popoverZh)
    assert.ok(popoverZh.textContent?.includes('相对 origin/main · 待合并 (+2)'))
    assert.ok(popoverZh.textContent?.includes('feat/worktree-merge-status → origin/main'))
    assert.ok(popoverZh.textContent?.includes('右键或点击更多可设置目标分支 / 刷新'))

    // Escape dismisses hover tooltip (WCAG 1.4.13)
    fireEvent.keyDown(window, { key: 'Escape' })
    assert.equal(document.body.querySelector('[data-testid="sidebar-worktree-status-popover"]'), null)

    // Verify merged / dirty / clean / removed labels in zh-CN
    const mergedBadge = wtGroups
      .find((el) => el.getAttribute('data-worktree-status') === 'merged')!
      .querySelector('[data-testid="sidebar-worktree-status"]')!
    const dirtyBadge = wtGroups
      .find((el) => el.getAttribute('data-worktree-status') === 'dirty')!
      .querySelector('[data-testid="sidebar-worktree-status"]')!
    const cleanBadge = wtGroups
      .find((el) => el.getAttribute('data-worktree-status') === 'clean')!
      .querySelector('[data-testid="sidebar-worktree-status"]')!
    const removedBadge = wtGroups
      .find((el) => el.getAttribute('data-worktree-status') === 'removed')!
      .querySelector('[data-testid="sidebar-worktree-status"]')!
    assert.equal(mergedBadge.getAttribute('aria-label'), '已合并至 origin/main')
    assert.equal(dirtyBadge.getAttribute('aria-label'), '工作区有未提交改动 · 目标 origin/main')
    assert.equal(cleanBadge.getAttribute('aria-label'), '相对 origin/main · 无新增改动')
    assert.equal(removedBadge.getAttribute('aria-label'), 'Worktree 目录已移除')

    // Switch locale to en-US and verify English hover tooltip copy
    await act(async () => {
      setLocalePreference('en-US')
    })
    assert.equal(unmergedBadge.getAttribute('aria-label'), 'vs origin/main · Unmerged (+2)')
    assert.equal(mergedBadge.getAttribute('aria-label'), 'Merged into origin/main')
    assert.equal(dirtyBadge.getAttribute('aria-label'), 'Uncommitted changes · target origin/main')
    assert.equal(cleanBadge.getAttribute('aria-label'), 'vs origin/main · Clean')
    assert.equal(removedBadge.getAttribute('aria-label'), 'Worktree directory removed')

    // Right-click on worktree row opens context menu -> Set target branch -> pick `release/v2`
    const unmergedHead = unmergedWt.querySelector(':scope > .sidebar-worktree-head')!
    await act(async () => {
      fireEvent.contextMenu(unmergedHead, { clientX: 120, clientY: 140 })
    })
    const ctxMenu = document.body.querySelector('[data-testid="sidebar-worktree-menu"]')!
    assert.ok(ctxMenu)
    await act(async () => {
      fireEvent.click(ctxMenu.querySelector('[data-testid="worktree-menu-set-base"]') as HTMLButtonElement)
    })
    const picker = document.body.querySelector('[data-testid="worktree-base-picker"]')!
    assert.ok(picker)
    const releaseOption = picker.querySelector('[data-testid="worktree-base-option"][data-branch="release/v2"]') as HTMLButtonElement
    assert.ok(releaseOption)
    await act(async () => {
      fireEvent.click(releaseOption)
    })
    assert.ok(
      apiCalls.some(
        (c) =>
          c.url.includes('/api/worktrees/base') &&
          c.method === 'POST' &&
          (c.body as { targetBranch?: string })?.targetBranch === 'release/v2',
      ),
    )
    assert.equal(refreshCount, 1)

    // Clicking `···` more button on dirty worktree -> Refresh status
    const dirtyWt = wtGroups.find((el) => el.getAttribute('data-worktree-status') === 'dirty')!
    await act(async () => {
      fireEvent.click(dirtyWt.querySelector('[data-testid="sidebar-worktree-more"]') as HTMLButtonElement)
    })
    const moreMenu = document.body.querySelector('[data-testid="sidebar-worktree-menu"]')!
    assert.ok(moreMenu)
    await act(async () => {
      fireEvent.click(moreMenu.querySelector('[data-testid="worktree-menu-refresh"]') as HTMLButtonElement)
    })
    assert.ok(
      apiCalls.some(
        (c) =>
          c.url.includes('/api/worktrees/refresh') &&
          c.method === 'POST' &&
          (c.body as { worktreePath?: string })?.worktreePath === '/Users/me/biu/.worktrees/feat-wip',
      ),
    )
    assert.equal(refreshCount, 2)
  } finally {
    globalThis.fetch = prevFetch
    setLocalePreference('zh-CN')
    resetI18nForTesting()
    useSidebarCollapseStore.setState({ collapsed: {} })
    window.localStorage.removeItem('biu.sidebar.agents.view')
  }
})

test('ChatSidebar renders indented collapsible spawned-agent tree via left-icon fold button without inline branch pills, auto-expands active child, and falls back when parent is filtered out', () => {
  const mainProj = { name: 'biu', path: '/Users/me/biu', repoRoot: '/Users/me/biu', isWorktree: false, branch: 'main', boundAt: 1 }
  const sessions: SessionListItem[] = [
    { id: 'lead', title: '总控代理', project: mainProj, eventCount: 3, updatedAt: 10 },
    {
      id: 'worker-1',
      title: '子代理 A',
      project: mainProj,
      eventCount: 2,
      updatedAt: 50,
      spawnedBy: 'lead',
      createdByAgent: { kind: 'agent', agentId: 'lead', name: '总控代理' },
    },
    {
      id: 'grand-1',
      title: '孙代理 B',
      project: mainProj,
      eventCount: 1,
      updatedAt: 60,
      spawnedBy: 'worker-1',
      createdByAgent: { kind: 'agent', agentId: 'worker-1', name: '子代理 A' },
    },
    {
      id: 'orphan-1',
      title: '孤儿代理',
      project: mainProj,
      eventCount: 1,
      updatedAt: 20,
      spawnedBy: 'deleted-parent',
    },
  ]
  const state = {
    sessions,
    agentId: 'lead',
    agentStates: { 'worker-1': 'working' } as Record<string, AgentActivityState>,
  }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    subscribe: () => () => undefined,
    newSession: async () => 's-new',
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
  } as unknown as SessionViewService

  window.localStorage.setItem(
    'biu.sidebar.agents.view',
    JSON.stringify({ groupBy: 'none', orderBy: 'updated', status: 'all', starred: 'all', showTime: true }),
  )

  try {
    const view = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="lead" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )

    // Root lead has 2 descendants (worker-1 + grand-1), rendered nested inside .sidebar-spawn-node
    const leadNode = view.container.querySelector('[data-testid="sidebar-spawn-node"][data-spawn-agent-id="lead"]')!
    assert.ok(leadNode)
    // Toggle lives on the LEFT mascot icon inside .chat-session-row-main (no right-side "⌄ N" count button)
    const leadMain = leadNode.querySelector(':scope > .min-w-0 .chat-session-row > .chat-session-row-main')!
    const leadToggle = leadMain.querySelector('[data-testid="sidebar-spawn-toggle"][data-spawn-toggle-for="lead"]') as HTMLButtonElement
    assert.ok(leadToggle)
    assert.ok(leadToggle.querySelector('.sidebar-group-fold-face .sidebar-mascot'))
    assert.ok(leadToggle.querySelector('.sidebar-group-fold-chevron .sidebar-chevron.is-open'))
    assert.equal(leadToggle.getAttribute('aria-expanded'), 'true')
    assert.equal(leadNode.querySelector('.sidebar-spawn-toggle'), null)

    // Inline branch pills are completely removed
    assert.equal(view.container.querySelector('[data-testid="sidebar-spawn-worktree-badge"]'), null)

    const workerRow = view.container.querySelector('[data-biu-kind="agent"][data-biu-id="worker-1"]')!
    assert.ok(workerRow)
    assert.equal(workerRow.getAttribute('data-spawn-depth'), '1')
    assert.equal(workerRow.getAttribute('data-spawn-parent'), 'lead')

    const grandRow = view.container.querySelector('[data-biu-kind="agent"][data-biu-id="grand-1"]')!
    assert.ok(grandRow)
    assert.equal(grandRow.getAttribute('data-spawn-depth'), '2')
    assert.equal(grandRow.getAttribute('data-spawn-parent'), 'worker-1')

    // Orphan renders as normal top-level row
    const orphanRow = view.container.querySelector('[data-biu-kind="agent"][data-biu-id="orphan-1"]')!
    assert.ok(orphanRow)
    assert.equal(orphanRow.getAttribute('data-spawn-depth'), null)

    // Clicking left-icon toggle collapses lead's children and flips chevron + collapsed state
    fireEvent.click(leadToggle)
    assert.equal(leadToggle.getAttribute('aria-expanded'), 'false')
    assert.equal(leadToggle.getAttribute('data-spawn-collapsed'), 'true')
    assert.equal(leadToggle.getAttribute('data-spawn-status'), 'working')
    assert.equal(leadToggle.querySelector('.sidebar-chevron.is-open'), null)
    assert.equal(view.container.querySelector('[data-biu-id="worker-1"]'), null)
    assert.equal(view.container.querySelector('[data-biu-id="grand-1"]'), null)

    // Navigating routeAgentId to grand-1 auto-expands lead so grand-1 becomes visible
    view.rerender(
      <MemoryRouter>
        <ChatSidebar routeAgentId="grand-1" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )
    assert.ok(view.container.querySelector('[data-biu-id="grand-1"]'))
    assert.equal(leadToggle.getAttribute('aria-expanded'), 'true')

    // Quick-filtering to working hides idle lead -> worker-1 degrades gracefully to top-level row (never lost)
    const workingFilterBtn = view.container.querySelector('[data-testid="sidebar-working-filter"]') as HTMLButtonElement
    assert.ok(workingFilterBtn)
    fireEvent.click(workingFilterBtn)
    assert.equal(view.container.querySelector('[data-biu-id="lead"]'), null)
    const filteredWorker = view.container.querySelector('[data-biu-kind="agent"][data-biu-id="worker-1"]')!
    assert.ok(filteredWorker)
    assert.equal(filteredWorker.getAttribute('data-spawn-depth'), null)
  } finally {
    setLocalePreference('zh-CN')
    resetI18nForTesting()
    useSidebarCollapseStore.setState({ collapsed: {} })
    window.localStorage.removeItem('biu.sidebar.agents.view')
  }
})

test('ChatSidebar project mode indents complete worktree, pipeline, and race groups under their spawning parent without merging branch and agent into one row', () => {
  const mainProj = { name: 'biu', path: '/Users/me/biu', repoRoot: '/Users/me/biu', isWorktree: false, branch: 'main', boundAt: 1 }
  const childWtProj = {
    name: 'feat-indent',
    path: '/Users/me/biu/.worktrees/feat-indent',
    repoRoot: '/Users/me/biu',
    isWorktree: true,
    worktreeName: 'feat-indent',
    branch: 'feat/sidebar-indent',
    worktreeStatus: 'unmerged' as const,
    targetBranch: 'origin/main',
    aheadCount: 2,
    boundAt: 2,
  }
  const pipeWtProj = {
    name: 'pipe-release',
    path: '/Users/me/biu/.worktrees/pipe-release',
    repoRoot: '/Users/me/biu',
    isWorktree: true,
    worktreeName: 'pipe-release',
    branch: 'pipeline/release',
    worktreeStatus: 'merged' as const,
    targetBranch: 'origin/main',
    boundAt: 3,
  }
  const sessions: SessionListItem[] = [
    { id: 'lead', title: 'BIU控制中心', project: mainProj, eventCount: 2, updatedAt: 10 },
    { id: 'same-dir', title: '同目录子代理', project: mainProj, eventCount: 1, updatedAt: 20, spawnedBy: 'lead' },
    { id: 'child-wt', title: '分支子代理', project: childWtProj, eventCount: 2, updatedAt: 40, spawnedBy: 'lead' },
    { id: 'pipe-1', title: '流水线步骤 1', project: pipeWtProj, eventCount: 2, updatedAt: 30, spawnedBy: 'lead' },
    { id: 'pipe-2', title: '流水线步骤 2', project: pipeWtProj, eventCount: 2, updatedAt: 35, dependsOn: ['pipe-1'], spawnedBy: 'lead' },
  ]
  const state = {
    sessions,
    agentId: 'lead',
    agentStates: { 'child-wt': 'working' } as Record<string, AgentActivityState>,
  }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    subscribe: () => () => undefined,
    newSession: async () => 's-new',
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
  } as unknown as SessionViewService

  window.localStorage.setItem(
    'biu.sidebar.agents.view',
    JSON.stringify({ groupBy: 'project', orderBy: 'updated', status: 'all', starred: 'all', showTime: true }),
  )

  try {
    const view = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="lead" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )

    // No inline branch pill anywhere
    assert.equal(view.container.querySelector('[data-testid="sidebar-spawn-worktree-badge"]'), null)

    const leadNode = view.container.querySelector('[data-testid="sidebar-spawn-node"][data-spawn-agent-id="lead"]')!
    assert.ok(leadNode)

    // 1) Same-dir child renders indented directly under lead
    const sameDirRow = leadNode.querySelector('[data-biu-kind="agent"][data-biu-id="same-dir"]')!
    assert.ok(sameDirRow)
    assert.equal(sameDirRow.getAttribute('data-spawn-depth'), '1')

    // 2) Linked worktrees render as COMPLETE sidebar-worktree-group components inside leadNode (at depth 3: repo->lead->wt->agent)
    const nestedWts = [...leadNode.querySelectorAll<HTMLElement>('[data-testid="sidebar-worktree-group"]')]
    assert.equal(nestedWts.length, 2)
    // No duplicate top-level worktrees outside leadNode
    assert.equal(view.container.querySelectorAll('[data-testid="sidebar-worktree-group"]').length, 2)

    const featWt = nestedWts.find((el) => el.textContent?.includes('feat/sidebar-indent'))!
    assert.ok(featWt)
    assert.equal(featWt.getAttribute('data-tree-depth'), '3')
    assert.equal(featWt.getAttribute('data-worktree-status'), 'unmerged')
    const featHead = featWt.querySelector(':scope > .sidebar-worktree-head')!
    const featCount = featHead.querySelector('.sidebar-chat-count')!
    const featMore = featHead.querySelector('[data-testid="sidebar-worktree-more"]')!
    const featAdd = featHead.querySelector('[data-testid="sidebar-worktree-add"]')!
    const featStatus = featHead.querySelector('[data-testid="sidebar-worktree-status"]')!
    assert.ok(featCount && featMore && featAdd && featStatus)
    assert.ok(
      Boolean(featCount.compareDocumentPosition(featMore) & Node.DOCUMENT_POSITION_FOLLOWING),
      'regular worktree group must render count before more button',
    )
    assert.ok(
      Boolean(featMore.compareDocumentPosition(featAdd) & Node.DOCUMENT_POSITION_FOLLOWING),
      'regular worktree group must render more button before add button',
    )
    assert.ok(
      Boolean(featAdd.compareDocumentPosition(featStatus) & Node.DOCUMENT_POSITION_FOLLOWING),
      'regular worktree group must render status indicator after add button',
    )
    assert.equal(
      featHead.lastElementChild,
      featStatus,
      'regular worktree group status indicator must stay rightmost as the last element',
    )
    assert.equal(featWt.querySelectorAll('[data-biu-kind="agent"][data-biu-id="child-wt"]').length, 1)

    // 3) Shared pipeline worktree renders ONCE under lead with both steps 1 -> 2 and DAG button
    const pipeWt = nestedWts.find((el) => el.textContent?.includes('pipeline/release'))!
    assert.ok(pipeWt)
    assert.equal(pipeWt.getAttribute('data-pipeline-branch'), 'true')
    assert.equal(pipeWt.getAttribute('data-worktree-status'), 'merged')
    const pipeHead = pipeWt.querySelector(':scope > .sidebar-pipeline-head')!
    const pipeCount = pipeHead.querySelector('.sidebar-chat-count')!
    const pipeMore = pipeHead.querySelector('[data-testid="sidebar-worktree-more"]')!
    const pipeDag = pipeHead.querySelector('[data-testid="sidebar-pipeline-open-dag"]')!
    const pipeStatus = pipeHead.querySelector('[data-testid="sidebar-worktree-status"]')!
    assert.ok(pipeCount && pipeMore && pipeDag && pipeStatus)
    assert.ok(
      Boolean(pipeCount.compareDocumentPosition(pipeMore) & Node.DOCUMENT_POSITION_FOLLOWING),
      'pipeline worktree group must render count before more button',
    )
    assert.ok(
      Boolean(pipeMore.compareDocumentPosition(pipeDag) & Node.DOCUMENT_POSITION_FOLLOWING),
      'pipeline worktree group must render more button before open-dag button',
    )
    assert.ok(
      Boolean(pipeDag.compareDocumentPosition(pipeStatus) & Node.DOCUMENT_POSITION_FOLLOWING),
      'pipeline worktree group must render status indicator after open-dag button',
    )
    assert.equal(
      pipeHead.lastElementChild,
      pipeStatus,
      'pipeline worktree group status indicator must stay rightmost as the last element',
    )
    const pipeDot = pipeHead.querySelector('[data-testid="sidebar-pipeline-status"]')
    if (pipeDot) {
      assert.ok(
        Boolean(pipeDot.compareDocumentPosition(pipeCount) & Node.DOCUMENT_POSITION_FOLLOWING),
        'pipeline live status dot must stay before chat count',
      )
    }
    assert.ok(pipeWt.querySelector('[data-biu-id="pipe-1"]'))
    assert.ok(pipeWt.querySelector('[data-biu-id="pipe-2"]'))

    // 4) Collapsing lead via its left-icon toggle hides same-dir child AND both nested worktree groups
    const leadToggle = leadNode.querySelector('[data-testid="sidebar-spawn-toggle"][data-spawn-toggle-for="lead"]') as HTMLButtonElement
    fireEvent.click(leadToggle)
    assert.equal(view.container.querySelector('[data-biu-id="same-dir"]'), null)
    assert.equal(view.container.querySelector('[data-testid="sidebar-worktree-group"]'), null)

    // 5) Navigating to pipe-2 auto-expands lead and reveals pipeline/release -> pipe-2
    view.rerender(
      <MemoryRouter>
        <ChatSidebar routeAgentId="pipe-2" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )
    assert.ok(view.container.querySelector('[data-biu-id="pipe-2"]'))

    // 6) Filtering to working hides idle lead -> feat/sidebar-indent falls back cleanly to repo top-level (depth 2)
    fireEvent.click(view.container.querySelector('[data-testid="sidebar-working-filter"]') as HTMLButtonElement)
    assert.equal(view.container.querySelector('[data-biu-id="lead"]'), null)
    const fallbackWt = view.container.querySelector<HTMLElement>('[data-testid="sidebar-worktree-group"]')!
    assert.ok(fallbackWt)
    assert.equal(fallbackWt.getAttribute('data-tree-depth'), '2')
    assert.ok(fallbackWt.querySelector('[data-biu-id="child-wt"]'))
  } finally {
    setLocalePreference('zh-CN')
    resetI18nForTesting()
    useSidebarCollapseStore.setState({ collapsed: {} })
    window.localStorage.removeItem('biu.sidebar.agents.view')
  }
})

test('web/sidebar.css aligns right-side 24px action columns across section head, group head, and agent rows, and defines left-icon spawn fold swap', () => {
  const css = readFileSync(resolve(process.cwd(), 'web/sidebar.css'), 'utf8')
  // Inline branch pill & right-side spawn count pill are removed
  assert.doesNotMatch(css, /\.sidebar-spawn-worktree-badge/)
  assert.doesNotMatch(css, /button\.sidebar-spawn-toggle/)
  // Left-icon hover/focus fold swap for parent agents
  assert.match(css, /\.chat-session-row:hover \.sidebar-spawn-fold \.sidebar-group-fold-face/)
  assert.match(css, /\.chat-session-row:hover \.sidebar-spawn-fold \.sidebar-group-fold-chevron/)
  // Indentation rules for worktree/race headers nested directly inside spawn branches
  assert.match(css, /\.sidebar-spawn-branch\.is-spawn-guide-2 > \.sidebar-fold-inner > \.min-w-0 > \.sidebar-group-head > \[role='button'\]\s*\{\s*padding-left:\s*32px;/s)
  assert.match(css, /\.sidebar-spawn-branch\.is-spawn-guide-3 > \.sidebar-fold-inner > \.min-w-0 > \.sidebar-group-head > \[role='button'\]\s*\{\s*padding-left:\s*48px;/s)
  // Right-column alignment: section head / group head / runtime badge share 0 gap, 8px right padding, and 24px icon slots with 0 margin
  assert.match(css, /\.sidebar-section-head\s*\{[^}]*gap:\s*0;[^}]*padding:\s*0 8px;/s)
  assert.match(css, /\.sidebar-non-idle-btn\s*\{[^}]*width:\s*24px;[^}]*height:\s*24px;[^}]*margin:\s*0;/s)
  // Non-idle active state highlights only the icon with emphasis color, matching .sidebar-filter-menu-trigger.is-active
  const nonIdleActiveMatch = css.match(/\.sidebar-non-idle-btn\.is-active[^{]*\{([^}]*)\}/s)
  assert.ok(nonIdleActiveMatch)
  assert.match(nonIdleActiveMatch[1], /color:\s*var\(--biu-color-emphasis\);/)
  assert.doesNotMatch(nonIdleActiveMatch[1], /(?:^|\s)(?:background|border-color):/)
  assert.match(css, /\.sidebar-non-idle-btn\.is-active:hover[^{]*\{[^}]*color:\s*var\(--biu-color-emphasis\);/s)
  assert.match(css, /\.sidebar-group-head\s*\{[^}]*gap:\s*0;[^}]*padding:\s*0 8px;/s)
  assert.match(css, /\.sidebar-runtime-badge\s*\{[^}]*width:\s*24px;[^}]*height:\s*24px;[^}]*margin:\s*0;/s)
  assert.match(
    css,
    /\.sidebar-worktree-status-indicator\s*\{[^}]*width:\s*24px;[^}]*height:\s*24px;[^}]*margin:\s*0;[^}]*border-radius:\s*6px;/s,
  )
  assert.match(css, /\.sidebar-worktree-status-svg\s*\{[^}]*width:\s*16px;[^}]*height:\s*16px;/s)
  assert.match(
    css,
    /\.sidebar-worktree-status-popover-ico \.sidebar-worktree-status-svg\s*\{[^}]*width:\s*14px;[^}]*height:\s*14px;/s,
  )
  assert.doesNotMatch(css, /\.sidebar-group-head:hover:has\(> \.sidebar-add\) \.sidebar-chat-count[^}]*margin-right:\s*2px/s)
  assert.match(
    css,
    /\.sidebar-pipeline-step-badge,\s*\nbutton\.sidebar-pipeline-step-badge\s*\{[^}]*box-sizing:\s*border-box;[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*justify-content:\s*center;[^}]*min-width:\s*16px;[^}]*height:\s*16px;[^}]*margin:\s*0 4px;[^}]*padding:\s*0;[^}]*border:\s*1\.5px solid [^;]+;[^}]*border-radius:\s*9999px;[^}]*background:\s*color-mix\(in srgb, currentColor 12%, transparent\);[^}]*font-family:\s*inherit;[^}]*font-size:\s*10px;[^}]*font-weight:\s*var\(--biu-font-weight-semibold, 600\);[^}]*line-height:\s*1;/s,
  )
  assert.doesNotMatch(css, /\.sidebar-pipeline-step-zap\s*\{/)
})

test('ChatSidebar keeps optimistic worktreeStatusOverride when refreshSessions returns sessions without worktreeStatus', async () => {
  const wtPath = '/Users/me/biu/.worktrees/feat-keep-override'
  const sessions: SessionListItem[] = [
    {
      id: 'wt-ov-1',
      title: 'Override Agent',
      eventCount: 1,
      updatedAt: 100,
      project: {
        name: 'feat-keep-override',
        path: wtPath,
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'feat-keep-override',
        branch: 'feat/keep-override',
        boundAt: 1,
      },
    },
  ]
  const state = {
    sessions,
    agentId: 'wt-ov-1',
    agentStates: {} as Record<string, AgentActivityState>,
  }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const refreshSessions = vi.fn(async () => undefined)
  const sessionView = {
    get: () => state,
    subscribe: () => () => undefined,
    newSession: async () => 's-new',
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
    refreshSessions,
  } as unknown as SessionViewService

  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/worktrees/refresh')) {
      return new Response(
        JSON.stringify({
          ok: true,
          worktreePath: wtPath,
          worktreeStatus: 'merged',
          targetBranch: 'origin/main',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  window.localStorage.setItem(
    'biu.sidebar.agents.view',
    JSON.stringify({ groupBy: 'project', orderBy: 'updated', status: 'all', starred: 'all', showTime: true }),
  )

  try {
    const view = render(
      <MemoryRouter>
        <ChatSidebar routeAgentId="wt-ov-1" useSessionView={useSessionView} sessionView={sessionView} />
      </MemoryRouter>,
    )

    // Initially no status badge because session lacks worktreeStatus
    assert.equal(view.container.querySelector('[data-testid="sidebar-worktree-status"]'), null)

    // Open worktree more menu and click Refresh status
    const moreBtn = view.container.querySelector('[data-testid="sidebar-worktree-more"]') as HTMLButtonElement
    assert.ok(moreBtn)
    fireEvent.click(moreBtn)
    const refreshBtn = await waitFor(() => {
      const btn = document.body.querySelector('[data-testid="worktree-menu-refresh"]') as HTMLButtonElement | null
      assert.ok(btn)
      return btn
    })
    fireEvent.click(refreshBtn)

    // Even after refreshSessions finishes with sessions still missing worktreeStatus, the badge stays visible
    await waitFor(() => {
      assert.equal(refreshSessions.mock.calls.length, 1)
      const badge = view.container.querySelector('[data-testid="sidebar-worktree-status"]')
      assert.ok(badge)
      assert.equal(badge.getAttribute('data-worktree-status'), 'merged')
    })
  } finally {
    globalThis.fetch = origFetch
    setLocalePreference('zh-CN')
    resetI18nForTesting()
    useSidebarCollapseStore.setState({ collapsed: {} })
    window.localStorage.removeItem('biu.sidebar.agents.view')
  }
})
