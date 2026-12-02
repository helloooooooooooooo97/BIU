/** @vitest-environment jsdom */
import { afterEach, expect, test } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { Context } from 'cordis'
import * as slots from '@biu/web-slots'
import type { SlotsService } from '@biu/web-slots'
import { Workbench } from './session-inspector.tsx'
import { resetWorkbenchStoreForTests, setWorkbenchMode } from './workbench-store.ts'

function makeFakeSessionView(sessionId: string | null) {
  const state = {
    sessionId,
    sessions: [],
    busySessions: {},
    focusCallId: null,
    inspectorReady: true,
    sessionInspector: undefined,
  }
  const useSessionView = <T,>(selector: (s: typeof state) => T): T => selector(state)
  const sessionView = {
    patchInspector: async () => undefined,
    ensureTrajectory: async () => undefined,
    releaseTrajectory: () => undefined,
    clearInspectCall: () => undefined,
  }
  return { useSessionView, sessionView }
}

afterEach(() => {
  cleanup()
  resetWorkbenchStoreForTests()
  window.localStorage.clear()
  window.sessionStorage.clear()
})

test('Workbench opens session-independent workbench-tabs plugins, toggles active prop, and supports fullscreen toggle', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  ctx.slots.fill('root', () => null, {
    children: {
      'workbench-tabs': { kind: 'list' },
      'inspector-panels': { kind: 'list' },
    },
  })
  const slotSvc = ctx.get('slots') as SlotsService
  const activeStates: boolean[] = []

  function DemoPluginTab(props: Record<string, unknown>) {
    const active = Boolean(props.active)
    activeStates.push(active)
    return <div data-testid="demo-plugin-body" data-active={String(active)}>Demo Plugin</div>
  }

  function SecondTab() {
    return <div data-testid="second-tab-body">Second</div>
  }

  slotSvc.place('workbench-tabs', DemoPluginTab, {
    key: 'plugin:demo-app',
    props: () => ({ tabId: 'plugin:demo-app', tabLabel: '演示插件', requiresSession: false }),
  })
  slotSvc.place('workbench-tabs', SecondTab, {
    key: 'plugin:second-app',
    props: () => ({ tabId: 'plugin:second-app', tabLabel: '第二页', requiresSession: false }),
  })

  setWorkbenchMode('independent')
  const { useSessionView, sessionView } = makeFakeSessionView(null)

  const view = render(
    <Workbench
      open
      width={600}
      onWidthChange={() => undefined}
      useSessionView={useSessionView as never}
      sessionView={sessionView as never}
      slots={slotSvc}
      renderSlot={() => null}
    />,
  )

  // Open plugin tab in independent workbench with sessionId === null
  act(() => {
    window.dispatchEvent(new CustomEvent('biu:workbench-tab', { detail: 'plugin:demo-app' }))
  })
  await waitFor(() => {
    const body = view.getByTestId('demo-plugin-body')
    expect(body.getAttribute('data-active')).toBe('true')
  })

  // Switching to another tab sets active=false on the hidden plugin tab
  act(() => {
    window.dispatchEvent(new CustomEvent('biu:workbench-tab', { detail: 'plugin:second-app' }))
  })
  await waitFor(() => {
    expect(view.getByTestId('demo-plugin-body').getAttribute('data-active')).toBe('false')
    expect(view.getByTestId('second-tab-body')).toBeTruthy()
  })
  expect(activeStates).toContain(true)
  expect(activeStates).toContain(false)

  // Toggle workbench fullscreen via pane more menu, and exit via Escape
  fireEvent.click(view.getByTestId('inspector-pane-more'))
  fireEvent.click(view.getByTestId('workbench-fullscreen'))
  expect(view.getByTestId('session-inspector').getAttribute('data-fullscreen')).toBe('true')

  fireEvent.keyDown(window, { key: 'Escape' })
  await waitFor(() => {
    expect(view.getByTestId('session-inspector').getAttribute('data-fullscreen')).toBeNull()
  })
})
