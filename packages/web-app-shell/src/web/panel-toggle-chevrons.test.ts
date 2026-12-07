import assert from 'node:assert/strict'
import { createElement } from 'react'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { flushDeferredStorageWrites } from '@biu/web-client/client-storage'
import { bindSessionView, type SessionViewService } from '@biu/web-session-view'
import type { SlotsService } from '@biu/web-slots'
import { Workbench } from './workbench.tsx'
import { resetWorkbenchStoreForTests } from './workbench-store.ts'

afterEach(() => {
  cleanup()
  flushDeferredStorageWrites()
  localStorage.clear()
  resetWorkbenchStoreForTests()
})

function makeWorkbenchFixture() {
  const state = {
    sessionId: 's-1',
    sessions: [{ id: 's-1', title: '助手', eventCount: 1, updatedAt: 1700000001000 }],
    busySessions: {} as Record<string, true>,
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

describe('closable workbench (× next to ⋯) and sidebar expand controls', () => {
  it('renders workbench-close × button right next to ⋯ menu and invokes onCloseWorkbench', () => {
    const { source, slots, useSessionView } = makeWorkbenchFixture()
    let closed = 0
    const view = render(
      createElement(Workbench, {
        open: true,
        width: 480,
        onWidthChange: () => {},
        onCloseWorkbench: () => {
          closed += 1
        },
        useSessionView,
        sessionView: source,
        slots,
        renderSlot: () => null,
      }),
    )

    const closeBtn = view.getByTestId('workbench-close')
    assert.ok(closeBtn.querySelector('svg'))
    const headTools = closeBtn.closest('.inspector-head-tools')
    assert.ok(headTools, 'workbench-close must live in inspector-head-tools next to more menu')
    assert.equal(view.queryByTestId('chat-pane-expand'), null)

    fireEvent.click(closeBtn)
    expect(closed).toBe(1)
  })

  it('renders inspector-sidebar-expand only when leftHidden + onExpandSidebar are provided and invokes callback', () => {
    const { source, slots, useSessionView } = makeWorkbenchFixture()
    let expanded = 0
    const view = render(
      createElement(Workbench, {
        open: true,
        width: 480,
        leftHidden: false,
        onExpandSidebar: () => {
          expanded += 1
        },
        onWidthChange: () => {},
        useSessionView,
        sessionView: source,
        slots,
        renderSlot: () => null,
      }),
    )
    expect(view.queryByTestId('inspector-sidebar-expand')).toBeNull()

    view.rerender(
      createElement(Workbench, {
        open: true,
        width: 480,
        leftHidden: true,
        chatCollapsed: true,
        onExpandSidebar: () => {
          expanded += 1
        },
        onWidthChange: () => {},
        useSessionView,
        sessionView: source,
        slots,
        renderSlot: () => null,
      }),
    )
    const expandBtn = view.getByTestId('inspector-sidebar-expand')
    assert.ok(expandBtn.querySelector('svg'))
    expect(view.queryByTestId('inspector-resize')).toBeNull()
    expect(view.queryByTestId('chat-pane-expand')).toBeNull()

    fireEvent.click(expandBtn)
    expect(expanded).toBe(1)
  })
})
