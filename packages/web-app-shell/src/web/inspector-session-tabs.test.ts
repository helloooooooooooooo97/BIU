import assert from 'node:assert/strict'
import { createElement } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import { clearAgentStatusesForTests } from '@biu/web-client/agent-status'
import { flushDeferredStorageWrites } from '@biu/web-client/client-storage'
import { bindSessionView, type AgentActivityState, type SessionListItem, type SessionViewService } from '@biu/web-session-view'
import type { SlotsService } from '@biu/web-slots'
import { ChatHeaderBreadcrumb } from './chat-session-title.tsx'
import { inspectorPanelMatches } from './inspector-panels.ts'
import { Workbench } from './workbench.tsx'
import { resetWorkbenchStoreForTests, setWorkbenchMode } from './workbench-store.ts'

afterEach(() => {
  cleanup()
  clearAgentStatusesForTests()
  flushDeferredStorageWrites()
  localStorage.clear()
  resetWorkbenchStoreForTests()
})

test('requiresSession tabs hide when no session is selected', () => {
  assert.equal(inspectorPanelMatches({ requiresSession: true }, null), false)
  assert.equal(inspectorPanelMatches({ requiresSession: true, centerKinds: ['session'] }, 'abc'), true)
})

test('inspector mascot reflects live agentStates rather than stale session metadata', () => {
  setWorkbenchMode('follow')

  const makeFixture = (opts: { liveBusy: boolean }) => {
    const session: SessionListItem = {
      id: 's-1',
      title: '研发助手',
      eventCount: 2,
      updatedAt: 1700000001000,
    }
    const state = {
      agentId: 's-1',
      sessions: [session],
      agentStates: opts.liveBusy ? ({ 's-1': 'working' } as Record<string, AgentActivityState>) : ({} as Record<string, AgentActivityState>),
      focusCallId: null,
      inspectorReady: true,
      sessionInspector: { tab: 'catalog', opened: ['catalog'] },
    }
    const source = {
      subscribe: () => () => {},
      get: () => state,
      patchInspector: async () => undefined,
      clearInspectCall() {},
      ensureTrajectory() {},
      releaseTrajectory() {},
    } as unknown as SessionViewService
    const slots = {
      subscribe: () => () => {},
      getVersion: () => 1,
      list: () => [],
    } as unknown as SlotsService
    return { source, slots, useSessionView: bindSessionView(source) }
  }

  // Case 1: live agentStates['s-1'] = 'working' -> mascot must be busy
  const f1 = makeFixture({ liveBusy: true })
  const v1 = render(
    createElement(Workbench, {
      open: true,
      width: 480,
      onWidthChange: () => {},
      useSessionView: f1.useSessionView,
      sessionView: f1.source,
      slots: f1.slots,
      renderSlot: () => null,
    }),
  )
  const mascot1 = v1.getByTestId('workbench-switcher-trigger').querySelector('.sidebar-mascot')
  assert.ok(mascot1, 'follow mode renders session mascot')
  assert.equal(mascot1.getAttribute('data-busy'), 'true')
  assert.equal(mascot1.classList.contains('is-busy'), true)
  v1.unmount()

  // Case 2: live agentStates = {} -> mascot must NOT be busy
  const f2 = makeFixture({ liveBusy: false })
  const v2 = render(
    createElement(Workbench, {
      open: true,
      width: 480,
      onWidthChange: () => {},
      useSessionView: f2.useSessionView,
      sessionView: f2.source,
      slots: f2.slots,
      renderSlot: () => null,
    }),
  )
  const mascot2 = v2.getByTestId('workbench-switcher-trigger').querySelector('.sidebar-mascot')
  assert.ok(mascot2)
  assert.equal(mascot2.getAttribute('data-busy'), null)
  assert.equal(mascot2.classList.contains('is-busy'), false)
})

test('ChatHeaderBreadcrumb trigger and popover agent mascots subscribe to live busy state', () => {
  const listeners = new Set<() => void>()
  let state = {
    agentId: 'a-1',
    sessions: [
      { id: 'a-1', title: '架构排查', eventCount: 2, updatedAt: 1700000002000 },
      { id: 'a-2', title: '测试6', eventCount: 1, updatedAt: 1700000001000 },
    ] as SessionListItem[],
    agentStates: { 'a-1': 'working' } as Record<string, AgentActivityState>,
  }
  const source = {
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    get: () => state,
    setSessionTitle: async () => undefined,
    newSession: async () => undefined,
  } as unknown as SessionViewService
  const useSessionView = bindSessionView(source)

  const view = render(
    createElement(ChatHeaderBreadcrumb, {
      useSessionView,
      sessionView: source,
    }),
  )

  const crumbBtn = view.getByTestId('chat-crumb-agent')
  const triggerMascot = () => crumbBtn.querySelector('.sidebar-mascot')
  assert.equal(triggerMascot()?.classList.contains('is-busy'), true)
  assert.ok(triggerMascot()?.querySelector('.sidebar-mascot-status'))

  fireEvent.click(crumbBtn)

  const opt1Mascot = () => view.getByTestId('chat-crumb-option-a-1').querySelector('.sidebar-mascot')
  const opt2Mascot = () => view.getByTestId('chat-crumb-option-a-2').querySelector('.sidebar-mascot')
  assert.equal(opt1Mascot()?.classList.contains('is-busy'), true)
  assert.ok(opt1Mascot()?.querySelector('.sidebar-mascot-status'))
  assert.equal(opt2Mascot()?.classList.contains('is-busy'), false)
  assert.equal(opt2Mascot()?.querySelector('.sidebar-mascot-status'), null)
  assert.ok(view.getByTestId('chat-crumb-option-engine-a-1'))
  assert.ok(view.getByTestId('chat-crumb-option-engine-a-2'))

  act(() => {
    state = { ...state, agentStates: { 'a-2': 'working' } }
    for (const fn of listeners) fn()
  })

  assert.equal(triggerMascot()?.classList.contains('is-busy'), false)
  assert.equal(opt1Mascot()?.classList.contains('is-busy'), false)
  assert.equal(opt2Mascot()?.classList.contains('is-busy'), true)
  assert.ok(opt2Mascot()?.querySelector('.sidebar-mascot-status'))
})
