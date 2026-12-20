import { afterEach, describe, test } from 'vitest'
import assert from 'node:assert/strict'
import {
  captureLiveUiContext,
  getWorkbenchClientId,
  registerWorkbenchLiveContextProvider,
  resetWorkbenchClientIdForTests,
} from './live-ui-context.ts'

describe('live-ui-context', () => {
  afterEach(() => {
    resetWorkbenchClientIdForTests()
  })

  test('captureLiveUiContext snapshots the main session with a stable per-tab clientId', () => {
    const id1 = getWorkbenchClientId()
    const id2 = getWorkbenchClientId()
    assert.ok(id1.startsWith('web-'))
    assert.equal(id1, id2)

    const live = captureLiveUiContext({
      get: () => ({
        agentId: 's1',
        sessions: [{ id: 's1', title: '配图讨论' }],
        sessionInspector: { tab: 'database:/pages' },
      }),
    })
    assert.equal(live?.agentId, 's1')
    assert.equal(live?.sessionTitle, '配图讨论')
    assert.equal(live?.inspectorTab, 'database:/pages')
    assert.equal(live?.clientId, id1)
  })

  test('captureLiveUiContext includes registered workbench mode, id, open state, and summary', () => {
    resetWorkbenchClientIdForTests('web-tab-42')
    const dispose = registerWorkbenchLiveContextProvider(() => ({
      workbenchMode: 'independent',
      workbenchId: 'wb-coding',
      workbenchOpen: true,
      workbenchSummary: '2 panes: [left* active="/pages/p1"] | [right active="terminal"]',
    }))
    try {
      const live = captureLiveUiContext({
        get: () => ({
          agentId: 's2',
          sessions: [{ id: 's2', title: '研发助手' }],
          sessionInspector: { tab: 'database:/pages::1' },
        }),
      })
      assert.equal(live?.clientId, 'web-tab-42')
      assert.equal(live?.workbenchMode, 'independent')
      assert.equal(live?.workbenchId, 'wb-coding')
      assert.equal(live?.workbenchOpen, true)
      assert.equal(live?.workbenchSummary, '2 panes: [left* active="/pages/p1"] | [right active="terminal"]')
    } finally {
      dispose()
    }

    const afterDispose = captureLiveUiContext({
      get: () => ({
        agentId: 's2',
        sessions: [{ id: 's2', title: '研发助手' }],
      }),
    })
    assert.equal(afterDispose?.workbenchMode, undefined)
    assert.equal(afterDispose?.workbenchSummary, undefined)
  })
})
