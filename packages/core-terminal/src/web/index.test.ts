/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest'
import { onAppEvent } from '@biu/web-client/app-events'
import { openTerminalWorkbenchTab } from './index.tsx'
import { getTerminalPaneMeta, removeTerminalPaneMeta } from './terminal-store.ts'

describe('core-terminal openTerminalWorkbenchTab 4-direction split & callback support', () => {
  const createdPanes: string[] = []
  const disposers: Array<() => void> = []

  afterEach(() => {
    while (disposers.length) disposers.pop()?.()
    while (createdPanes.length) {
      const id = createdPanes.pop()!
      removeTerminalPaneMeta(id)
    }
    window.localStorage.clear()
  })

  it('forwards 4-direction split (right/left/top/bottom + legacy up/down), ratio, focus, pin, and invokes onOpened with paneId', () => {
    const events: Array<Record<string, unknown>> = []
    disposers.push(
      onAppEvent('biu:workbench-tab', (detail) => {
        if (detail && typeof detail === 'object') {
          events.push(detail as Record<string, unknown>)
        }
      }),
    )

    const openedIds: string[] = []
    const directions = [
      { input: 'right' as const, expected: 'right', ratio: 0.4 },
      { input: 'left' as const, expected: 'left', ratio: 0.35 },
      { input: 'top' as const, expected: 'top', ratio: 0.3 },
      { input: 'bottom' as const, expected: 'bottom', ratio: 0.45 },
      { input: 'up' as const, expected: 'top', ratio: 0.25 },
      { input: 'down' as const, expected: 'bottom', ratio: 0.5 },
    ]

    for (const dir of directions) {
      const paneId = openTerminalWorkbenchTab({
        split: dir.input,
        ratio: dir.ratio,
        cwd: '/tmp/project',
        focus: false,
        pin: true,
        sourcePaneId: 'database:/pages::1',
        onOpened: (id) => openedIds.push(id),
      })
      createdPanes.push(paneId)
      expect(paneId.startsWith('terminal::')).toBe(true)
      expect(getTerminalPaneMeta(paneId)?.cwd).toBe('/tmp/project')
    }

    expect(openedIds).toEqual(createdPanes)
    expect(events).toHaveLength(directions.length)
    for (let i = 0; i < directions.length; i++) {
      expect(events[i]!.tabId).toBe(createdPanes[i])
      expect(events[i]!.split).toBe(directions[i]!.expected)
      expect(events[i]!.ratio).toBe(directions[i]!.ratio)
      expect(events[i]!.focus).toBe(false)
      expect(events[i]!.pin).toBe(true)
      expect(events[i]!.sourcePaneId).toBe('database:/pages::1')
    }
  })

  it('honors explicit terminalId when creating a targeted terminal pane', () => {
    let callbackId = ''
    const paneId = openTerminalWorkbenchTab({
      terminalId: 'ops-term-1',
      split: 'bottom',
      ratio: 0.35,
      onOpened: (id) => {
        callbackId = id
      },
    })
    createdPanes.push(paneId)
    expect(paneId).toBe('terminal::ops-term-1')
    expect(callbackId).toBe('terminal::ops-term-1')
    expect(getTerminalPaneMeta(paneId)?.sessionId).toBe('ops-term-1')
  })
})
