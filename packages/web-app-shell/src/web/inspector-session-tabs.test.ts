import assert from 'node:assert/strict'
import { createElement } from 'react'
import { cleanup, render } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import { flushDeferredStorageWrites } from '@biu/web-client/client-storage'
import { bindSessionView, type SessionListItem, type SessionViewService } from '@biu/web-session-view'
import type { SlotsService } from '@biu/web-slots'
import { inspectorPanelMatches } from './inspector-panels.ts'
import { Workbench } from './workbench.tsx'
import { resetWorkbenchStoreForTests, setWorkbenchMode } from './workbench-store.ts'

afterEach(() => {
  cleanup()
  flushDeferredStorageWrites()
  localStorage.clear()
  resetWorkbenchStoreForTests()
})

test('requiresSession tabs hide when no session is selected', () => {
  assert.equal(inspectorPanelMatches({ requiresSession: true }, null), false)
  assert.equal(inspectorPanelMatches({ requiresSession: true, centerKinds: ['session'] }, 'abc'), true)
})

test('inspector mascot reflects live busySessions rather than stale session list busy flag', () => {
  setWorkbenchMode('follow')

  const makeFixture = (opts: { listBusy: boolean; liveBusy: boolean }) => {
    const session: SessionListItem & { busy?: boolean } = {
      id: 's-1',
      title: '研发助手',
      eventCount: 2,
      updatedAt: 1700000001000,
      busy: opts.listBusy,
    }
    const state = {
      sessionId: 's-1',
      sessions: [session],
      busySessions: opts.liveBusy ? ({ 's-1': true } as Record<string, true>) : ({} as Record<string, true>),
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

  // Case 1: live busySessions['s-1'] = true while stale list item busy = false -> mascot must be busy
  const f1 = makeFixture({ listBusy: false, liveBusy: true })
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
  const mascot1 = v1.getByTestId('inspector-mode-toggle').querySelector('.sidebar-mascot')
  assert.ok(mascot1, 'follow mode renders session mascot')
  assert.equal(mascot1.getAttribute('data-busy'), 'true')
  assert.equal(mascot1.classList.contains('is-busy'), true)
  v1.unmount()

  // Case 2: live busySessions = {} while stale list item busy = true -> mascot must NOT be busy
  const f2 = makeFixture({ listBusy: true, liveBusy: false })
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
  const mascot2 = v2.getByTestId('inspector-mode-toggle').querySelector('.sidebar-mascot')
  assert.ok(mascot2)
  assert.equal(mascot2.getAttribute('data-busy'), null)
  assert.equal(mascot2.classList.contains('is-busy'), false)
})
