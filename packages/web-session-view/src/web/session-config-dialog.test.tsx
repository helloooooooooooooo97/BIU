/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, describe, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { Context } from 'cordis'
import * as sessionView from './index.ts'
import { bindSessionView, type SessionViewService } from './index.ts'
import { SessionConfigDialog } from './session-config-dialog.tsx'

function setVisibilityState(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  })
}

describe('SessionConfigDialog polling visibility', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    setVisibilityState('visible')
  })

  it('pauses 5s inspector polling while document is hidden and refreshes immediately on visible', async () => {
    vi.useFakeTimers()
    setVisibilityState('visible')
    const prevFetch = globalThis.fetch
    let inspectorHits = 0
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/agents/s-poll/inspector') {
        inspectorHits += 1
        return new Response(
          JSON.stringify({
            sessionId: 's-poll',
            agentMode: 'standard',
            extraTools: [],
            sources: [],
            tools: [],
          }),
          { status: 200 },
        )
      }
      if (url === '/api/agents') {
        return new Response(JSON.stringify({ sessions: [{ id: 's-poll', title: 'Poll' }] }), { status: 200 })
      }
      if (url === '/api/approvals') {
        return new Response(JSON.stringify({ mode: 'auto', pending: [] }), { status: 200 })
      }
      if (url === '/api/db/tags') {
        return new Response(JSON.stringify({ tags: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as typeof globalThis.fetch

    const ctx = new Context()
    const fiber = await ctx.plugin(sessionView)
    const view = ctx.sessionView as SessionViewService
    view.ingest('s-poll', { type: 'session/open', version: 1, seq: 0, ts: 1 })
    const useSessionView = bindSessionView(view)

    try {
      await act(async () => {
        render(
          <SessionConfigDialog
            open
            onClose={() => undefined}
            useSessionView={useSessionView}
            sessionView={view}
          />,
        )
        await Promise.resolve()
      })
      assert.equal(inspectorHits, 1)

      // While visible, 5s interval triggers another inspector fetch
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      assert.equal(inspectorHits, 2)

      // Hide tab: polling pauses completely
      await act(async () => {
        setVisibilityState('hidden')
        document.dispatchEvent(new Event('visibilitychange'))
        await vi.advanceTimersByTimeAsync(15000)
      })
      assert.equal(inspectorHits, 2)

      // Return to visible: immediate refresh + resumes 5s polling
      await act(async () => {
        setVisibilityState('visible')
        document.dispatchEvent(new Event('visibilitychange'))
        await Promise.resolve()
      })
      assert.equal(inspectorHits, 3)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      assert.equal(inspectorHits, 4)
    } finally {
      await fiber.dispose()
      globalThis.fetch = prevFetch
    }
  })
})
