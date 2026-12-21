import { afterEach, beforeEach, test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import type { AgentActivityState, SessionListItem, SessionViewService } from '@biu/web-session-view'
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

test('ChatSidebar groups git worktrees under their parent repo in project mode and shows compact branch sub-labels', async () => {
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
      id: 's-wt-1',
      title: '修复滚动',
      eventCount: 2,
      updatedAt: 250,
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
        boundAt: 3,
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
        boundAt: 4,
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

    // Only 2 top-level groups: biu (3 sessions) and notes (1 session)
    const groupHeads = Array.from(view.container.querySelectorAll('.sidebar-group-head'))
    assert.equal(groupHeads.length, 2)
    assert.ok(groupHeads[0]!.textContent?.includes('biu'))
    assert.ok(groupHeads[0]!.textContent?.includes('3'))
    assert.ok(groupHeads[1]!.textContent?.includes('notes'))

    // Main repo row has no worktree sub-label; worktree rows show branch or fallback worktreeName
    const mainRow = view.container.querySelector('[data-biu-id="s-main"]')!
    const wt1Row = view.container.querySelector('[data-biu-id="s-wt-1"]')!
    const wt2Row = view.container.querySelector('[data-biu-id="s-wt-2"]')!

    assert.equal(mainRow.getAttribute('data-has-worktree'), null)
    assert.equal(mainRow.querySelector('[data-testid="sidebar-session-worktree"]'), null)

    assert.equal(wt1Row.getAttribute('data-has-worktree'), 'true')
    const wt1Sub = wt1Row.querySelector('[data-testid="sidebar-session-worktree"]')!
    assert.equal(wt1Sub.textContent, 'fix/agent-scroll')
    assert.ok(wt1Sub.getAttribute('title')?.includes('/Users/me/biu/.worktrees/fix-agent-scroll'))

    assert.equal(wt2Row.getAttribute('data-has-worktree'), 'true')
    const wt2Sub = wt2Row.querySelector('[data-testid="sidebar-session-worktree"]')!
    assert.equal(wt2Sub.textContent, 'biu-perf')

    // Clicking + on the repo group creates a session bound to repoRoot (/Users/me/biu)
    const addInRepoBtn = groupHeads[0]!.querySelector('.sidebar-add') as HTMLButtonElement
    assert.ok(addInRepoBtn)
    await act(async () => {
      fireEvent.click(addInRepoBtn)
    })
    assert.deepEqual(created, [{ projectPath: '/Users/me/biu', createProject: false }])

    // Switching to groupBy='none' hides worktree sub-labels and keeps flat list intact
    view.unmount()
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
    assert.equal(flatView.container.querySelectorAll('[data-testid="sidebar-session-worktree"]').length, 0)
    assert.equal(flatView.container.querySelectorAll('.chat-session-row').length, 4)
  } finally {
    window.localStorage.removeItem('biu.sidebar.agents.view')
  }
})
