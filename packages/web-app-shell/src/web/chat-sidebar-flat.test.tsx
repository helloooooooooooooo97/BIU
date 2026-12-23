import assert from 'node:assert/strict'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import {
  useSidebarCollapseStore,
  type AgentActivityState,
  type SessionListItem,
  type SessionViewService,
} from '@biu/web-session-view'
import {
  applyHostAgentState,
  applyHostAgentStateBatch,
  clearAgentStatusesForTests,
} from '@biu/web-client/agent-status'
import {
  ChatSidebar,
  FLAT_SIDEBAR_STORAGE_KEY,
  flattenSidebarSectionNodes,
} from './chat-sidebar.tsx'
import { groupSessionsForSidebar } from './chat-sidebar-helpers.ts'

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
      return this.getAttribute('data-chat-scroll') != null ? 400 : 33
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
  useSidebarCollapseStore.setState({ collapsed: {} })
  window.localStorage.removeItem(FLAT_SIDEBAR_STORAGE_KEY)
  window.localStorage.removeItem('biu.sidebar.agents.view')
  vi.unstubAllGlobals()
})

function makeGroupedSessions(projectCount: number, sessionsPerWorktree: number): SessionListItem[] {
  const out: SessionListItem[] = []
  let ts = 10_000
  for (let p = 0; p < projectCount; p += 1) {
    const repoRoot = `/Users/dev/repo-${p}`
    // Main repo session
    out.push({
      id: `p${p}-main`,
      title: `Main ${p}`,
      eventCount: 2,
      updatedAt: ts--,
      project: { name: `repo-${p}`, path: repoRoot, repoRoot, isWorktree: false, branch: 'main', boundAt: 1 },
    })
    // Regular worktree
    const wtPath = `${repoRoot}/.worktrees/feat-${p}`
    for (let s = 0; s < sessionsPerWorktree; s += 1) {
      out.push({
        id: `p${p}-wt-${s}`,
        title: `WT ${p}-${s}`,
        eventCount: 2,
        updatedAt: ts--,
        project: {
          name: `feat-${p}`,
          path: wtPath,
          repoRoot,
          isWorktree: true,
          worktreeName: `feat-${p}`,
          branch: `feat/work-${p}`,
          boundAt: 2,
        },
      })
    }
    // Pipeline worktree on first repo
    if (p === 0) {
      const pipePath = `${repoRoot}/.worktrees/pipeline-ship`
      const pipeProj = {
        name: 'pipeline-ship',
        path: pipePath,
        repoRoot,
        isWorktree: true,
        worktreeName: 'pipeline-ship',
        branch: 'pipeline/ship',
        boundAt: 3,
      }
      out.push({
        id: 'pipe-step-1',
        title: 'Build',
        eventCount: 2,
        updatedAt: ts--,
        project: pipeProj,
        pipelineTitle: 'Ship Pipeline',
        lastTurnEndReason: 'complete',
      })
      out.push({
        id: 'pipe-step-2',
        title: 'Deploy',
        eventCount: 1,
        updatedAt: ts--,
        project: pipeProj,
        dependsOn: ['pipe-step-1'],
      })
    }
  }
  return out
}

test('flattenSidebarSectionNodes covers group-header, worktree-header, pipeline-header, pipeline-step-row, session-row, and load-more', () => {
  const sessions = makeGroupedSessions(3, 3)
  const sections = groupSessionsForSidebar(sessions, { groupBy: 'project', orderBy: 'updated' })
  assert.equal(sections.length, 1)

  const nodes = flattenSidebarSectionNodes(sections[0]!, {
    collapsedProjects: {},
    sortMode: 'updated',
    perGroupLimit: 2,
  })
  const kinds = new Set(nodes.map((n) => n.kind))
  assert.equal(kinds.has('group-header'), true)
  assert.equal(kinds.has('worktree-header'), true)
  assert.equal(kinds.has('pipeline-header'), true)
  assert.equal(kinds.has('pipeline-step-row'), true)
  assert.equal(kinds.has('session-row'), true)
  assert.equal(kinds.has('load-more'), true)

  // Collapsing repo-0 removes its child worktrees, pipeline, and session rows from the flat list
  const collapsedNodes = flattenSidebarSectionNodes(sections[0]!, {
    collapsedProjects: { '/Users/dev/repo-0': true },
    sortMode: 'updated',
  })
  assert.equal(collapsedNodes.some((n) => n.kind === 'pipeline-header'), false)
  assert.equal(collapsedNodes.some((n) => n.kind === 'session-row' && n.session.id === 'p0-main'), false)
  assert.equal(collapsedNodes.some((n) => n.kind === 'group-header' && n.group.key === '/Users/dev/repo-0'), true)
})

test('PERF-11: ChatSidebar renders >40 grouped project/worktree/pipeline nodes in ONE flat virtualizer and supports biu:perf:flatSidebar=0 rollback', async () => {
  const sessions = makeGroupedSessions(7, 5) // 44 sessions + 7 repo headers + 8 worktree/pipeline headers = 59 flat nodes
  const state = { sessions, agentId: 'p0-main', agentStates: {} as Record<string, AgentActivityState> }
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

  const view = render(
    <MemoryRouter>
      <ChatSidebar routeAgentId="p0-main" useSessionView={useSessionView} sessionView={sessionView} />
    </MemoryRouter>,
  )

  // Single unified flat virtualizer mounts for the entire grouped section
  const flatWindows = view.container.querySelectorAll('[data-session-window-flat="true"]')
  assert.equal(flatWindows.length, 1)
  const totalFlatCount = Number(flatWindows[0]!.getAttribute('data-session-window-count'))
  assert.ok(totalFlatCount > 55, `expected >55 flattened nodes, got ${totalFlatCount}`)

  // Only a windowed slice is painted in DOM (viewport 400px / 33px + overscan 6 => ~25 nodes)
  const paintedNodes = flatWindows[0]!.querySelectorAll('[data-flat-node-kind]').length
  assert.ok(paintedNodes > 0)
  assert.ok(paintedNodes < 40, `flat virtualizer must window grouped nodes, painted ${paintedNodes}`)

  // Collapsing the first visible project group dynamically shrinks total flat count
  const firstGroupToggle = flatWindows[0]!.querySelector('[data-sidebar-group-key] [role="button"]')!
  assert.ok(firstGroupToggle)
  await act(async () => {
    fireEvent.click(firstGroupToggle)
  })
  const countAfterCollapse = Number(flatWindows[0]!.getAttribute('data-session-window-count'))
  assert.ok(countAfterCollapse < totalFlatCount, 'collapsing group must remove descendant nodes from flat virtual list')

  view.unmount()

  // Rollback flag `biu:perf:flatSidebar === '0'` disables unified flat virtualization cleanly
  useSidebarCollapseStore.setState({ collapsed: {} })
  window.localStorage.setItem(FLAT_SIDEBAR_STORAGE_KEY, '0')
  const legacyView = render(
    <MemoryRouter>
      <ChatSidebar routeAgentId="p0-main" useSessionView={useSessionView} sessionView={sessionView} />
    </MemoryRouter>,
  )
  assert.equal(legacyView.container.querySelectorAll('[data-session-window-flat="true"]').length, 0)
  assert.equal(legacyView.container.querySelectorAll('[data-sidebar-group-key]').length, 7)
}, 15_000)

test('PERF-11: SessionRow subscribes atomically via useAgentCoarseState so sibling rows do not re-render on status batch updates', async () => {
  let trackSiblingTitleReads = false
  let siblingTitleReads = 0

  const sessions: SessionListItem[] = [
    { id: 'ag-target', title: 'Target Agent', eventCount: 1, updatedAt: 200 },
    {
      id: 'ag-sibling',
      get title() {
        if (trackSiblingTitleReads) siblingTitleReads += 1
        return 'Sibling Agent'
      },
      eventCount: 1,
      updatedAt: 100,
    },
  ]

  applyHostAgentState({
    agentId: 'ag-target',
    revision: 1,
    state: 'waiting',
    waitingCount: 1,
    engine: { kind: 'native' },
    updatedAt: 100,
  })
  applyHostAgentState({
    agentId: 'ag-sibling',
    revision: 1,
    state: 'idle',
    engine: { kind: 'native' },
    updatedAt: 100,
  })

  const state = {
    sessions,
    agentId: 'ag-sibling',
    agentStates: { 'ag-target': 'waiting' } as Record<string, AgentActivityState>,
  }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    subscribe: () => () => undefined,
    newSession: async () => 'x',
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
  } as unknown as SessionViewService

  const view = render(
    <MemoryRouter>
      <ChatSidebar routeAgentId="ag-sibling" useSessionView={useSessionView} sessionView={sessionView} />
    </MemoryRouter>,
  )

  trackSiblingTitleReads = true
  siblingTitleReads = 0

  // Update waitingCount on ag-target via agent/state-batch -> ONLY ag-target row re-renders
  await act(async () => {
    applyHostAgentStateBatch([{ agentId: 'ag-target', revision: 2, state: 'waiting', waitingCount: 4 }])
  })

  assert.equal(siblingTitleReads, 0, 'unaffected sibling SessionRow must not re-render')
  const targetHint = view.container.querySelector('[data-biu-id="ag-target"] [data-testid="sidebar-session-status-hint"]')
  assert.equal(targetHint?.getAttribute('title'), 'Waiting for 4 approvals')
})
