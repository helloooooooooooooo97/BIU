/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { bindSessionView, type SessionViewService, type SessionViewState } from '@biu/web-session-view'
import { afterEach, test, vi } from 'vitest'
import { TrajectoryView } from './trajectory.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

test('TrajectoryView falls back to session event API when sessionView is omitted and delegates loadOlderTrajectory when provided', async () => {
  const fetched: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    fetched.push(url)
    return new Response(
      JSON.stringify({
        event: {
          seq: 7,
          type: 'user/message',
          ts: 1700000000000,
          text: 'Fallback event payload',
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  })

  const state = {
    sessionId: 'sess-traj',
    sessions: [],
    nodes: [],
    trajectory: [
      {
        seq: 7,
        type: 'user/message',
        ts: 1700000000000,
        summary: 'User prompt #7',
      },
    ],
    focusCallId: null,
    trajectoryHasMore: true,
    trajectoryLoading: false,
  } as unknown as SessionViewState

  const baseSource = {
    subscribe: () => () => undefined,
    get: () => state,
  } as unknown as SessionViewService

  // Without sessionView prop: clicking a row falls back to /api/agents/:id/events/:seq
  const fallbackView = render(
    createElement(TrajectoryView, {
      useSessionView: bindSessionView(baseSource),
      renderSlot: () => null,
    }),
  )
  fireEvent.click(screen.getByText('User prompt #7'))
  await waitFor(() => {
    assert.ok(fetched.includes('/api/agents/sess-traj/events/7'))
  })
  await waitFor(() => {
    assert.match(fallbackView.container.textContent ?? '', /Fallback event payload/)
  })
  fallbackView.unmount()

  // With sessionView prop: load-older button delegates to sessionView.loadOlderTrajectory
  let loadOlderCalls = 0
  const fullService = {
    ...baseSource,
    loadOlderTrajectory: async () => {
      loadOlderCalls += 1
    },
  } as unknown as SessionViewService
  render(
    createElement(TrajectoryView, {
      sessionView: fullService,
      useSessionView: bindSessionView(fullService),
      renderSlot: () => null,
    }),
  )
  const loadOlderBtn = screen.getByRole('button', { name: /更早|加载/ })
  fireEvent.click(loadOlderBtn)
  assert.equal(loadOlderCalls, 1)
})
