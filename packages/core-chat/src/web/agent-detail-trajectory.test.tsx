/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import {
  bindSessionView,
  TRAJECTORY_TAIL_TURNS,
  type SessionViewService,
  type SessionViewState,
  type TrajectoryRow,
} from '@biu/web-session-view'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sessionsChrome, SessionRecordTrajectory } from './sessions-chrome.tsx'
import { TrajectoryView } from './trajectory.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeToolRows(prefix: string, baseSeq: number, toolName: string): TrajectoryRow[] {
  const t0 = 1_700_000_000_000 + baseSeq * 1000
  return [
    { id: `${prefix}-1`, seq: baseSeq, ts: t0, turn: 1, step: null, depth: 0, type: 'turn/start', summary: 'turn/start' },
    { id: `${prefix}-2`, seq: baseSeq + 1, ts: t0 + 10, turn: 1, step: 0, depth: 1, type: 'step/start', summary: 'step 0' },
    {
      id: `${prefix}-3`,
      seq: baseSeq + 2,
      ts: t0 + 50,
      turn: 1,
      step: 0,
      depth: 2,
      type: 'tool/call',
      callId: `${prefix}-call`,
      summary: `${toolName}(arg)`,
    },
    {
      id: `${prefix}-4`,
      seq: baseSeq + 3,
      ts: t0 + 250,
      turn: 1,
      step: 0,
      depth: 2,
      type: 'tool/result',
      callId: `${prefix}-call`,
      ok: true,
      summary: `${toolName} → ok`,
    },
    { id: `${prefix}-5`, seq: baseSeq + 4, ts: t0 + 300, turn: 1, step: 0, depth: 1, type: 'step/end', summary: 'step 0' },
    { id: `${prefix}-6`, seq: baseSeq + 5, ts: t0 + 310, turn: 1, step: null, depth: 0, type: 'turn/end', summary: 'end · complete' },
  ]
}

describe('Agent detail trajectory tab isolation', () => {
  it('loads record.id trajectory independently with refresh, loadOlder, and event detail without reading or mutating main sessionView', async () => {
    const mainRows = makeToolRows('main', 100, 'main_only_tool')
    const detailInitialRows = makeToolRows('detail', 20, 'detail_only_tool')
    const detailOlderRows = makeToolRows('detail-old', 1, 'detail_older_tool')
    const detailRefreshedRows = [
      ...detailInitialRows,
      {
        id: 'detail-fresh-llm',
        seq: 30,
        ts: 1_700_000_030_000,
        turn: 2,
        step: 0,
        depth: 2,
        type: 'assistant/message' as const,
        summary: 'refreshed_summary_reply',
      },
    ]

    let detailTailFetches = 0
    const fetchedUrls: Array<{ url: string; cache?: RequestCache }> = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      fetchedUrls.push({ url, cache: init?.cache })

      if (url === `/api/agents/detail-agent/trajectory?turns=${TRAJECTORY_TAIL_TURNS}`) {
        detailTailFetches += 1
        const rows = detailTailFetches === 1 ? detailInitialRows : detailRefreshedRows
        return new Response(JSON.stringify({ rows, hasMore: true, totalTurns: 2 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === `/api/agents/detail-agent/trajectory?beforeSeq=20&turns=${TRAJECTORY_TAIL_TURNS}`) {
        return new Response(JSON.stringify({ rows: detailOlderRows, hasMore: false, totalTurns: 3 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === '/api/agents/detail-agent/events/22') {
        return new Response(
          JSON.stringify({
            event: {
              seq: 22,
              ts: 1_700_000_020_050,
              type: 'tool/call',
              id: 'detail-call',
              name: 'detail_only_tool',
              arguments: '{"scope":"detail-agent-only"}',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    })

    const ensureTrajectorySpy = vi.fn()
    const loadOlderTrajectorySpy = vi.fn()
    const refreshTrajectoryIndexSpy = vi.fn()
    const fetchEventDetailSpy = vi.fn()
    const fetchEventRequestSpy = vi.fn()

    const mainState = {
      agentId: 'main-agent',
      sessions: [],
      nodes: [],
      trajectory: mainRows,
      focusCallId: null,
      trajectoryHasMore: true,
      trajectoryLoading: false,
    } as unknown as SessionViewState

    const mainSessionView = {
      subscribe: () => () => undefined,
      get: () => mainState,
      ensureTrajectory: ensureTrajectorySpy,
      loadOlderTrajectory: loadOlderTrajectorySpy,
      refreshTrajectoryIndex: refreshTrajectoryIndexSpy,
      fetchEventDetail: fetchEventDetailSpy,
      fetchEventRequest: fetchEventRequestSpy,
    } as unknown as SessionViewService

    const chrome = sessionsChrome()
    const DetailTrajectoryPanel = chrome.detailTabs![0]!.Panel

    const view = render(
      createElement(
        'div',
        null,
        createElement(
          'div',
          { 'data-testid': 'main-traj-host' },
          createElement(TrajectoryView, {
            sessionView: mainSessionView,
            useSessionView: bindSessionView(mainSessionView),
            renderSlot: () => null,
          }),
        ),
        createElement(
          'div',
          { 'data-testid': 'detail-traj-host' },
          createElement(DetailTrajectoryPanel, {
            record: { id: 'detail-agent' },
            collectionPath: '/agents',
            active: true,
          }),
        ),
      ),
    )

    const mainHost = within(view.getByTestId('main-traj-host'))
    const detailHost = within(view.getByTestId('detail-traj-host'))

    // Main panel displays main-agent's tool only
    expect(mainHost.getByTestId('traj-span-span-tool-main-call').textContent).toContain('main_only_tool')
    expect(mainHost.queryByTestId('traj-span-span-tool-detail-call')).toBeNull()

    // Detail panel fetches & renders detail-agent's tool only
    await waitFor(() => {
      expect(detailHost.getByTestId('traj-span-span-tool-detail-call').textContent).toContain('detail_only_tool')
    })
    expect(detailHost.queryByTestId('traj-span-span-tool-main-call')).toBeNull()
    assert.ok(
      fetchedUrls.some(
        (req) =>
          req.url === `/api/agents/detail-agent/trajectory?turns=${TRAJECTORY_TAIL_TURNS}` &&
          req.cache === 'no-store',
      ),
    )

    // Clicking detail span fetches detail-agent's event detail directly (never mainSessionView.fetchEventDetail)
    fireEvent.click(detailHost.getByTestId('traj-span-span-tool-detail-call'))
    await waitFor(() => {
      expect(detailHost.getByTestId('traj-detail-pane').textContent).toContain('detail-agent-only')
    })
    expect(fetchEventDetailSpy).not.toHaveBeenCalled()

    // Clicking load-older in detail panel fetches beforeSeq=20 for detail-agent only
    const loadOlderBtn = detailHost.getByRole('button', { name: /更早|Load earlier/i })
    fireEvent.click(loadOlderBtn)
    await waitFor(() => {
      expect(detailHost.getByTestId('traj-span-span-tool-detail-old-call').textContent).toContain('detail_older_tool')
    })
    expect(loadOlderTrajectorySpy).not.toHaveBeenCalled()

    // Clicking refresh in detail panel fetches latest tail for detail-agent only
    fireEvent.click(detailHost.getByTestId('traj-refresh'))
    await waitFor(() => {
      expect(detailHost.getByTestId('traj-span-span-llm-30').textContent).toContain('refreshed_summary_reply')
    })
    expect(refreshTrajectoryIndexSpy).not.toHaveBeenCalled()
    expect(ensureTrajectorySpy).not.toHaveBeenCalled()
    expect(fetchEventRequestSpy).not.toHaveBeenCalled()

    // Main sessionView state & main TrajectoryView remain completely intact
    assert.equal(mainSessionView.get().trajectory, mainRows)
    expect(mainHost.getByTestId('traj-span-span-tool-main-call').textContent).toContain('main_only_tool')
    expect(mainHost.queryByTestId('traj-span-span-tool-detail-call')).toBeNull()
  })

  it('aborts and discards stale responses when switching record.id so old agent rows never leak into the new agent', async () => {
    const reqA = deferred<Response>()
    const reqB = deferred<Response>()
    const reqBOlder = deferred<Response>()
    const reqC = deferred<Response>()
    const signals = new Map<string, AbortSignal | undefined>()

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.startsWith('/api/agents/agent-a/trajectory')) {
        signals.set('agent-a', init?.signal ?? undefined)
        return reqA.promise
      }
      if (url === `/api/agents/agent-b/trajectory?turns=${TRAJECTORY_TAIL_TURNS}`) {
        signals.set('agent-b', init?.signal ?? undefined)
        return reqB.promise
      }
      if (url === `/api/agents/agent-b/trajectory?beforeSeq=50&turns=${TRAJECTORY_TAIL_TURNS}`) {
        signals.set('agent-b-older', init?.signal ?? undefined)
        return reqBOlder.promise
      }
      if (url.startsWith('/api/agents/agent-c/trajectory')) {
        signals.set('agent-c', init?.signal ?? undefined)
        return reqC.promise
      }
      if (url === '/api/agents/agent-b/events/52') {
        return new Response(
          JSON.stringify({
            event: { seq: 52, ts: 1_700_000_050_050, type: 'tool/call', id: 'b-call', name: 'tool_b', arguments: '{"b":1}' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const view = render(
      createElement(SessionRecordTrajectory, {
        record: { id: 'agent-a' },
        collectionPath: '/agents',
        active: true,
      }),
    )

    // Wait for lazy ScopedTrajectoryView to mount and kick off agent-a request
    await waitFor(() => {
      assert.ok(signals.has('agent-a'))
    })

    // Switch immediately to agent-b while agent-a is still in-flight
    view.rerender(
      createElement(SessionRecordTrajectory, {
        record: { id: 'agent-b' },
        collectionPath: '/agents',
        active: true,
      }),
    )

    await waitFor(() => {
      assert.equal(signals.get('agent-a')?.aborted, true)
      assert.ok(signals.has('agent-b'))
    })

    // Resolve agent-b first
    await act(async () => {
      reqB.resolve(
        new Response(JSON.stringify({ rows: makeToolRows('b', 50, 'tool_b'), hasMore: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
    })

    await waitFor(() => {
      expect(view.getByTestId('traj-span-span-tool-b-call').textContent).toContain('tool_b')
    })

    // Now resolve stale agent-a response even though its signal was aborted -> MUST be ignored
    await act(async () => {
      reqA.resolve(
        new Response(JSON.stringify({ rows: makeToolRows('a', 10, 'tool_a_stale'), hasMore: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
    })
    expect(view.queryByTestId('traj-span-span-tool-a-call')).toBeNull()
    expect(view.getByTestId('traj-span-span-tool-b-call').textContent).toContain('tool_b')

    // Open event detail on agent-b AND start loadOlder on agent-b
    fireEvent.click(view.getByTestId('traj-span-span-tool-b-call'))
    await waitFor(() => {
      expect(view.getByTestId('traj-detail-pane').textContent).toContain('b-call')
    })
    fireEvent.click(view.getByRole('button', { name: /更早|Load earlier/i }))
    await waitFor(() => {
      assert.ok(signals.has('agent-b-older'))
    })

    // Switch to agent-c while agent-b loadOlder is still pending
    view.rerender(
      createElement(SessionRecordTrajectory, {
        record: { id: 'agent-c' },
        collectionPath: '/agents',
        active: true,
      }),
    )

    // Immediately clears agent-b rows & detail pane (no cross-agent flash)
    expect(view.queryByTestId('traj-span-span-tool-b-call')).toBeNull()
    expect(view.queryByTestId('traj-detail-pane')).toBeNull()
    await waitFor(() => {
      assert.equal(signals.get('agent-b-older')?.aborted, true)
      assert.ok(signals.has('agent-c'))
    })

    // Resolve stale agent-b loadOlder -> must NOT leak into agent-c
    await act(async () => {
      reqBOlder.resolve(
        new Response(JSON.stringify({ rows: makeToolRows('b-old', 1, 'tool_b_old_stale'), hasMore: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
    })
    expect(view.queryByTestId('traj-span-span-tool-b-old-call')).toBeNull()

    // Resolve agent-c -> shows only agent-c data
    await act(async () => {
      reqC.resolve(
        new Response(JSON.stringify({ rows: makeToolRows('c', 80, 'tool_c_fresh'), hasMore: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
    })
    await waitFor(() => {
      expect(view.getByTestId('traj-span-span-tool-c-call').textContent).toContain('tool_c_fresh')
    })
    expect(view.queryByTestId('traj-span-span-tool-b-call')).toBeNull()
    expect(view.queryByTestId('traj-span-span-tool-a-call')).toBeNull()
  })

  it('skips fetching when inactive, supports TrajectoryView targetAgentId directly, and filters snapshot updates by agentId', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const trajCalls: string[] = []
      let trajCount = 0
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input)
        if (url === '/api/chat/config') {
          return new Response(JSON.stringify({ configured: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        trajCalls.push(url)
        trajCount += 1
        const rows =
          trajCount === 1
            ? makeToolRows('x', 1, 'tool_x_v1')
            : makeToolRows('x', 1, 'tool_x_v2')
        return new Response(JSON.stringify({ rows, hasMore: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      })

      // Inactive tab does not fetch
      const inactiveView = render(
        createElement(SessionRecordTrajectory, {
          record: { id: 'agent-inactive' },
          collectionPath: '/agents',
          active: false,
        }),
      )
      expect(inactiveView.container.firstChild).toBeNull()
      expect(trajCalls).toEqual([])
      inactiveView.unmount()

      // Direct TrajectoryView with targetAgentId + snapshot bus
      const handlers = new Map<string, Set<(payload: unknown) => void>>()
      const snapshot = {
        onMessage: (type: string, fn: (payload: unknown) => void) => {
          let set = handlers.get(type)
          if (!set) {
            set = new Set()
            handlers.set(type, set)
          }
          set.add(fn)
          return () => {
            set?.delete(fn)
          }
        },
      }

      const directView = render(
        createElement(TrajectoryView, {
          targetAgentId: 'agent-x',
          snapshot,
          renderSlot: () => null,
        }),
      )

      await waitFor(() => {
        expect(directView.getByTestId('traj-span-span-tool-x-call').textContent).toContain('tool_x_v1')
      })
      expect(trajCalls).toEqual([`/api/agents/agent-x/trajectory?turns=${TRAJECTORY_TAIL_TURNS}`])

      // Event for another agent must NOT trigger refresh
      act(() => {
        for (const fn of handlers.get('session') ?? []) {
          fn({ agentId: 'other-agent', event: { type: 'tool/result' } })
        }
        vi.advanceTimersByTime(400)
      })
      assert.equal(trajCalls.length, 1)

      // Event for target agent triggers debounced silent refresh
      act(() => {
        for (const fn of handlers.get('session') ?? []) {
          fn({ agentId: 'agent-x', event: { type: 'tool/result' } })
        }
        vi.advanceTimersByTime(300)
      })

      await waitFor(() => {
        expect(directView.getByTestId('traj-span-span-tool-x-call').textContent).toContain('tool_x_v2')
      })
      assert.equal(trajCalls.length, 2)
    } finally {
      vi.useRealTimers()
    }
  })
})
