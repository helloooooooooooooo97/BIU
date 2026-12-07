import { describe, expect, it, vi } from 'vitest'
import { emitAppEvent, onAppEvent, onAppEvents } from './app-events.ts'

describe('app-events typed bus', () => {
  it('dispatches typed payloads with full CustomEvent wire compatibility', () => {
    const seen: Array<{ sessionId: string; keepUrl?: boolean }> = []
    const off = onAppEvent('biu:open-session', (detail) => {
      seen.push(detail)
    })

    emitAppEvent('biu:open-session', { sessionId: 's-1', keepUrl: true })
    // External plugins using raw CustomEvent remain compatible
    window.dispatchEvent(new CustomEvent('biu:open-session', { detail: { sessionId: 's-2' } }))

    expect(seen).toEqual([
      { sessionId: 's-1', keepUrl: true },
      { sessionId: 's-2' },
    ])
    off()
    emitAppEvent('biu:open-session', { sessionId: 's-3' })
    expect(seen).toHaveLength(2)
  })

  it('supports multi-event subscription with single cleanup', () => {
    const fn = vi.fn()
    const off = onAppEvents(['biu:inspector-open', 'biu:workbench-open'], (type) => fn(type))
    emitAppEvent('biu:inspector-open')
    emitAppEvent('biu:workbench-open')
    expect(fn).toHaveBeenCalledTimes(2)
    expect(fn).toHaveBeenNthCalledWith(1, 'biu:inspector-open')
    expect(fn).toHaveBeenNthCalledWith(2, 'biu:workbench-open')
    off()
    emitAppEvent('biu:inspector-open')
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('supports extended editor, plugin, and fsdb events with synchronous detail handshake', () => {
    const jumps: Array<unknown> = []
    const offJump = onAppEvent('biu:content-jump', (detail) => jumps.push(detail))
    const offTitle = onAppEvent('biu:focus-record-title', (detail) => {
      if (detail && 'rejected' in detail) detail.rejected = true
    })
    const offTab = onAppEvent('biu:plugin-tab-open', (detail) => jumps.push(detail))
    const offSaved = onAppEvent('fsdb:saved-view', (detail) => jumps.push(detail))
    const offSandbox = onAppEvent('biu:sandbox-active', () => jumps.push('sandbox-active'))

    emitAppEvent('biu:content-jump', { path: '/pages/p1', start_line: 3, end_line: 5, navigate: true })
    emitAppEvent('biu:plugin-tab-open', { plugin: 'demo-plugin' })
    emitAppEvent('fsdb:saved-view', { collection: '/tasks', view: { id: 'v1' } })
    emitAppEvent('biu:sandbox-active')

    const handshake = { recordId: 'r1', appendText: 'hello', rejected: false }
    emitAppEvent('biu:focus-record-title', handshake)
    expect(handshake.rejected).toBe(true)

    expect(jumps).toEqual([
      { path: '/pages/p1', start_line: 3, end_line: 5, navigate: true },
      { plugin: 'demo-plugin' },
      { collection: '/tasks', view: { id: 'v1' } },
      'sandbox-active',
    ])

    offJump()
    offTitle()
    offTab()
    offSaved()
    offSandbox()
  })
})
