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
})
