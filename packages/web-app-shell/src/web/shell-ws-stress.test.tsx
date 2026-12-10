/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createRef } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { Context } from 'cordis'
import { afterEach, describe, it, vi } from 'vitest'
import { setRenderBoundaryErrorReporter } from '@biu/biu-ui/render-boundary'
import { resetClientLogs } from '@biu/web-client/event-log'
import { getPerfSnapshot, resetPerfRum } from '@biu/web-client/perf-rum'
import { SlotsService } from '@biu/web-slots'
import { SlotEvent } from '@biu/types/slots'
import { SnapshotService } from './snapshot/index.ts'
import { WorkbenchStagePane } from './workbench-stage-pane.tsx'
import { WorkbenchSplitDividers } from './workbench-split-view.tsx'

const mockSockets: Array<{
  onopen: (() => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: ((ev: { code: number }) => void) | null
  close: ReturnType<typeof vi.fn>
  reconnect: ReturnType<typeof vi.fn>
}> = []

vi.mock('partysocket/ws', () => {
  return {
    default: class MockReconnectingWebSocket {
      onopen: (() => void) | null = null
      onmessage: ((ev: { data: unknown }) => void) | null = null
      onclose: ((ev: { code: number }) => void) | null = null
      close = vi.fn()
      reconnect = vi.fn()
      constructor() {
        mockSockets.push(this)
      }
    },
  }
})

afterEach(() => {
  cleanup()
  mockSockets.length = 0
  setRenderBoundaryErrorReporter(null)
  resetClientLogs()
  resetPerfRum()
  vi.restoreAllMocks()
})

describe('web-app-shell & web-slots stress & resilience', () => {
  it('SnapshotService survives corrupt WS frames, handles 10k-event flood, cleans up onMessage keys, and tracks reconnect storms', async () => {
    const origFetch = globalThis.fetch
    const origWs = globalThis.WebSocket
    localStorage.setItem('biu.account.token', 'test-token')
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ seq: 1, plugins: [] }), { status: 200 })) as typeof globalThis.fetch
    globalThis.WebSocket = class FakeWs {} as unknown as typeof WebSocket

    const ctx = new Context()
    const fork = ctx.plugin(SnapshotService)
    await fork
    const snap = ctx.get('snapshot') as SnapshotService
    try {
      const ws = mockSockets.at(-1)
      assert.ok(ws, 'expected SnapshotService to open a socket')

      // Throwing subscriber must not break sibling subscribers
      let healthyHits = 0
      snap.subscribe(() => {
        throw new Error('bad subscriber')
      })
      snap.subscribe(() => {
        healthyHits += 1
      })

      // Corrupt JSON and malformed typed payloads must never throw or corrupt plugins array
      const corruptFrames = [
        '{broken-json',
        'null',
        '123',
        '"just-a-string"',
        '[]',
        JSON.stringify({ type: 'session', payload: null }),
        JSON.stringify({ type: 'agent', payload: null }),
        JSON.stringify({ type: 'inbox', payload: null }),
        JSON.stringify({ type: 'approval', payload: null }),
        JSON.stringify({ type: 'snapshot', payload: null }),
        JSON.stringify({ type: 'snapshot', payload: { seq: 2, plugins: 'corrupt-not-array' } }),
      ]
      for (const frame of corruptFrames) {
        assert.doesNotThrow(() => ws.onmessage?.({ data: frame }))
      }
      assert.ok(Array.isArray(snap.get().plugins))
      assert.ok(healthyHits >= 1)

      // 10,000 WS message flood
      let floodCount = 0
      const offFlood = snap.onMessage('flood/tick', () => {
        floodCount += 1
      })
      const start = performance.now()
      for (let i = 0; i < 10_000; i += 1) {
        ws.onmessage?.({ data: JSON.stringify({ type: 'flood/tick', seq: i + 10, payload: i }) })
      }
      const elapsed = performance.now() - start
      offFlood()
      assert.equal(floodCount, 10_000)
      assert.ok(elapsed < 500, `10k WS flood took ${elapsed.toFixed(1)}ms`)

      // Dynamic subscribe/unsubscribe churn must not leak map keys
      for (let i = 0; i < 2_000; i += 1) {
        const off = snap.onMessage(`ephemeral-${i}`, () => {})
        off()
      }
      const handlersMap = (snap as unknown as { messageHandlers: Map<string, Set<unknown>> }).messageHandlers
      assert.equal(handlersMap.size, 0)

      // Reconnect storm records ws.reconnect RUM mark
      ws.onopen?.()
      for (let r = 0; r < 4; r += 1) {
        ws.onclose?.({ code: 1006 })
        ws.onopen?.()
      }
      assert.ok((getPerfSnapshot().marks['ws.reconnect']?.count ?? 0) >= 4)
    } finally {
      await fork.dispose()
      localStorage.removeItem('biu.account.token')
      globalThis.fetch = origFetch
      globalThis.WebSocket = origWs
    }
  })

  it('WorkbenchStagePane isolates crashing pane components with RenderBoundary and reports error', () => {
    const reported: Array<{ source: string; message: string }> = []
    setRenderBoundaryErrorReporter(({ source, error }) => {
      reported.push({ source, message: error.message })
    })
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const CrashPane = () => {
      throw new Error('pane-exploded')
    }
    try {
      const { getByTestId } = render(
        <WorkbenchStagePane paneId="crash-tab" active component={CrashPane} />,
      )
      const fallback = getByTestId('render-boundary-fallback')
      assert.ok(fallback.textContent?.includes('pane-exploded'))
      assert.equal(reported.length, 1)
      assert.equal(reported[0]?.source, 'workbench/crash-tab')
    } finally {
      errSpy.mockRestore()
    }
  })

  it('WorkbenchSplitDividers cleans up window drag listeners and body styles if unmounted mid-drag', () => {
    const stageEl = document.createElement('div')
    stageEl.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 1000, height: 600, right: 1000, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    const stageRef = createRef<HTMLDivElement>()
    ;(stageRef as { current: HTMLDivElement | null }).current = stageEl

    const onRatioChange = vi.fn()
    const { getByTestId, unmount } = render(
      <WorkbenchSplitDividers
        dividers={[
          {
            branchId: 'b-1',
            direction: 'row',
            position: 0.5,
            ratio: 0.5,
            branchRect: { left: 0, top: 0, width: 1, height: 1 },
          },
        ]}
        stageRef={stageRef}
        onRatioChange={onRatioChange}
      />,
    )

    const sash = getByTestId('inspector-split-branch-row')
    fireEvent.pointerDown(sash, { clientX: 500, clientY: 100 })
    assert.equal(document.body.style.cursor, 'col-resize')
    assert.equal(document.body.style.userSelect, 'none')

    // Unmount mid-drag without pointerup
    act(() => {
      unmount()
    })
    assert.equal(document.body.style.cursor, '')
    assert.equal(document.body.style.userSelect, '')

    // Further window pointermove events must not invoke callbacks
    window.dispatchEvent(new Event('pointermove'))
    assert.equal(onRatioChange.mock.calls.length, 0)
  })

  it('SlotsService cleans up empty listener maps on unsubscribe and isolates throwing subscribers', async () => {
    const ctx = new Context()
    const fork = ctx.plugin(SlotsService)
    await fork
    const slots = ctx.get('slots') as SlotsService
    try {
      for (let i = 0; i < 2_000; i += 1) {
        const off = slots.subscribe(`dyn-slot-${i}`, SlotEvent.Entries, () => {})
        off()
      }
      const listenersMap = (slots as unknown as { listeners: Map<string, unknown> }).listeners
      assert.equal(listenersMap.size, 0)

      let healthyCalls = 0
      slots.subscribe('root', SlotEvent.Entries, () => {
        throw new Error('slot subscriber boom')
      })
      slots.subscribe('root', SlotEvent.Entries, () => {
        healthyCalls += 1
      })
      const FakeComp = () => null
      const stop = slots.fill('root', FakeComp, { key: 'k1' })
      assert.equal(healthyCalls, 1)
      stop()
      assert.equal(healthyCalls, 2)
    } finally {
      await fork.dispose()
    }
  })
})
