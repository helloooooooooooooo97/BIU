import { describe, expect, it, vi } from 'vitest'
import {
  dispatchAppEvent,
  emitAppEvent,
  emitAppEventCoalesced,
  onAppEvent,
  onAppEvents,
  type AppEventDetailMap,
  type AppEventMap,
  type AppEventName,
  type WorkspaceProfileEventDetail,
} from './app-events.ts'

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

  it('supports typed AppEventDetailMap payloads for ws/reconnect, inspector-reveal, and fsdb:change', () => {
    const reconnects: Array<AppEventDetailMap['ws/reconnect']> = []
    const reveals: Array<AppEventMap['biu:inspector-reveal']> = []
    const changes: Array<AppEventDetailMap['fsdb:change']> = []
    const key: AppEventName = 'ws/reconnect'

    const offReconnect = onAppEvent(key, (detail) => reconnects.push(detail))
    const offReveal = onAppEvent('biu:inspector-reveal', (detail) => reveals.push(detail))
    const offChange = onAppEvent('fsdb:change', (detail) => changes.push(detail))

    emitAppEvent('ws/reconnect', { reason: 'reconnect', workspaceId: 'ws-1', afterSeq: 42 })
    emitAppEvent('biu:inspector-reveal', { collection: '/pages', recordId: 'p-1', unique: true })
    emitAppEvent('fsdb:change', { scope: 'records', path: '/pages' })

    expect(reconnects).toEqual([{ reason: 'reconnect', workspaceId: 'ws-1', afterSeq: 42 }])
    expect(reveals).toEqual([{ collection: '/pages', recordId: 'p-1', unique: true }])
    expect(changes).toEqual([{ scope: 'records', path: '/pages' }])

    offReconnect()
    offReveal()
    offChange()
  })

  it('coalesces repeated emitAppEventCoalesced calls within the same frame', async () => {
    const seen: number[] = []
    const off = onAppEvent('biu:notices-change', () => seen.push(1))
    try {
      emitAppEventCoalesced('biu:notices-change')
      emitAppEventCoalesced('biu:notices-change')
      emitAppEventCoalesced('biu:notices-change')
      await new Promise((r) => setTimeout(r, 30))
      expect(seen).toHaveLength(1)
    } finally {
      off()
    }
  })

  it('supports typed biu:workspace-profile via dispatchAppEvent, emitAppEvent, and onAppEvent', () => {
    const received: Array<WorkspaceProfileEventDetail | undefined> = []
    const off = onAppEvent('biu:workspace-profile', (detail) => {
      received.push(detail)
    })
    try {
      emitAppEvent('biu:workspace-profile')
      dispatchAppEvent('biu:workspace-profile', { name: 'Ada', accountId: 'acc-1', hydrated: true })
      expect(received).toEqual([null, { name: 'Ada', accountId: 'acc-1', hydrated: true }])
    } finally {
      off()
    }
    dispatchAppEvent('biu:workspace-profile', { name: 'Ignored' })
    expect(received).toHaveLength(2)
  })
})
