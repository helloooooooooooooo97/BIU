/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { act, fireEvent, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { Context } from 'cordis'
import { SlotsService } from '@biu/web-slots'
import { Workbench } from '../../packages/web-app-shell/src/web/workbench.tsx'
import {
  WORKBENCH_CATALOG_TAB_ID,
  createWorkbenchLayoutStore,
} from '../../packages/web-app-shell/src/web/workbench-layout-store.ts'
import {
  resetWorkbenchStoreForTests,
  setWorkbenchMode,
} from '../../packages/web-app-shell/src/web/workbench-store.ts'
import { listLeaves } from '../../packages/web-app-shell/src/web/workbench-split-tree.ts'
import {
  cleanupSmokeDom,
  createSmokeRuntimeGuard,
  installFetchMock,
  installJsdomPolyfills,
  jsonResponse,
  renderSmoke,
  type SmokeFetchMock,
  type SmokeRuntimeGuard,
} from './smoke-helpers.ts'

function makeSessionViewStub(sessionId: string | null) {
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

describe('Workbench layout & split-pane end-to-end smoke flow', () => {
  let guard: SmokeRuntimeGuard
  let fetchMock: SmokeFetchMock

  beforeEach(() => {
    installJsdomPolyfills()
    resetWorkbenchStoreForTests()
    guard = createSmokeRuntimeGuard()
    fetchMock = installFetchMock(() => jsonResponse({}))
  })

  afterEach(() => {
    cleanupSmokeDom()
    resetWorkbenchStoreForTests()
    fetchMock.restore()
    guard.dispose()
  })

  test('opens tabs, switches active tab, splits panes right & down, and closes panes cleanly without remounting', async () => {
    const ctx = new Context()
    const slotSvc = new SlotsService(ctx as never)
    slotSvc.fill('root', () => null, {
      children: {
        'workbench-tabs': { kind: 'list' },
        'inspector-panels': { kind: 'list' },
      },
    })

    let alphaMounts = 0
    let alphaUnmounts = 0

    function AlphaTab(props: Record<string, unknown>) {
      useEffect(() => {
        alphaMounts += 1
        return () => {
          alphaUnmounts += 1
        }
      }, [])
      return (
        <div data-testid="smoke-tab-alpha" data-active={String(Boolean(props.active))}>
          Alpha Workspace Pane
        </div>
      )
    }

    function BetaTab(props: Record<string, unknown>) {
      return (
        <div data-testid="smoke-tab-beta" data-active={String(Boolean(props.active))}>
          Beta Workspace Pane
        </div>
      )
    }

    function GammaTab(props: Record<string, unknown>) {
      return (
        <div data-testid="smoke-tab-gamma" data-active={String(Boolean(props.active))}>
          Gamma Workspace Pane
        </div>
      )
    }

    slotSvc.place('workbench-tabs', AlphaTab, {
      key: 'plugin:alpha',
      props: () => ({ tabId: 'plugin:alpha', tabLabel: 'Alpha', requiresSession: false }),
    })
    slotSvc.place('workbench-tabs', BetaTab, {
      key: 'plugin:beta',
      props: () => ({ tabId: 'plugin:beta', tabLabel: 'Beta', requiresSession: false }),
    })
    slotSvc.place('workbench-tabs', GammaTab, {
      key: 'plugin:gamma',
      props: () => ({ tabId: 'plugin:gamma', tabLabel: 'Gamma', requiresSession: false }),
    })

    setWorkbenchMode('independent')
    const { useSessionView, sessionView } = makeSessionViewStub(null)

    const view = renderSmoke(
      <Workbench
        open
        width={960}
        onWidthChange={() => undefined}
        useSessionView={useSessionView as never}
        sessionView={sessionView as never}
        slots={slotSvc}
        renderSlot={() => null}
      />,
      'workbench-smoke',
    )

    // 1. Open Alpha tab and verify it mounts as active
    act(() => {
      window.dispatchEvent(new CustomEvent('biu:workbench-tab', { detail: 'plugin:alpha' }))
    })
    await waitFor(() => {
      expect(view.getByTestId('smoke-tab-alpha').getAttribute('data-active')).toBe('true')
    })
    expect(alphaMounts).toBe(1)
    expect(alphaUnmounts).toBe(0)

    // 2. Open Beta tab -> Alpha becomes inactive, Beta becomes active
    act(() => {
      window.dispatchEvent(new CustomEvent('biu:workbench-tab', { detail: 'plugin:beta' }))
    })
    await waitFor(() => {
      expect(view.getByTestId('smoke-tab-beta').getAttribute('data-active')).toBe('true')
      expect(view.getByTestId('smoke-tab-alpha').getAttribute('data-active')).toBe('false')
    })

    // 3. Click Alpha tab button in tab bar to switch back to Alpha
    const alphaTabBtn = view
      .getByTestId('inspector-tab-plugin:alpha')
      .querySelector<HTMLButtonElement>('button.inspector-tab-main')!
    fireEvent.click(alphaTabBtn)
    await waitFor(() => {
      expect(view.getByTestId('smoke-tab-alpha').getAttribute('data-active')).toBe('true')
    })

    // 4. Split right (1 -> 2 panes)
    fireEvent.click(view.getByTestId('inspector-pane-more'))
    fireEvent.click(view.getByTestId('inspector-split-right'))
    await waitFor(() => {
      const moreButtons = view.container.querySelectorAll('[data-testid^="inspector-pane-more-"]')
      expect(moreButtons.length).toBe(2)
    })
    expect(alphaMounts).toBe(1)
    expect(alphaUnmounts).toBe(0)

    // 5. Split the second pane down (2 -> 3 panes)
    const secondMoreBtn = view.container.querySelectorAll<HTMLButtonElement>('[data-testid^="inspector-pane-more-"]')[1]!
    const secondLeafId = secondMoreBtn.getAttribute('data-testid')!.replace('inspector-pane-more-', '')
    fireEvent.click(secondMoreBtn)
    fireEvent.click(view.getByTestId(`inspector-pane-split-down-${secondLeafId}`))
    await waitFor(() => {
      const moreButtons = view.container.querySelectorAll('[data-testid^="inspector-pane-more-"]')
      expect(moreButtons.length).toBe(3)
    })

    // 6. Open Gamma tab in the newly focused pane
    act(() => {
      window.dispatchEvent(new CustomEvent('biu:workbench-tab', { detail: 'plugin:gamma' }))
    })
    await waitFor(() => {
      expect(view.getByTestId('smoke-tab-gamma')).toBeTruthy()
    })

    // 7. Close one split pane via its pane more menu and verify clean collapse to 2 panes
    const thirdMoreBtn = view.container.querySelectorAll<HTMLButtonElement>('[data-testid^="inspector-pane-more-"]')[2]!
    const thirdLeafId = thirdMoreBtn.getAttribute('data-testid')!.replace('inspector-pane-more-', '')
    fireEvent.click(thirdMoreBtn)
    const closeLeafBtn = view.getByTestId(`inspector-pane-close-${thirdLeafId}`)
    fireEvent.click(closeLeafBtn)
    await waitFor(() => {
      const moreButtons = view.container.querySelectorAll('[data-testid^="inspector-pane-more-"]')
      expect(moreButtons.length).toBe(2)
    })

    // 8. Collapse all splits back to single pane
    const firstMoreBtn = view.container.querySelectorAll<HTMLButtonElement>('[data-testid^="inspector-pane-more-"]')[0]!
    const firstLeafId = firstMoreBtn.getAttribute('data-testid')!.replace('inspector-pane-more-', '')
    fireEvent.click(firstMoreBtn)
    const collapseBtn = view.getByTestId(`inspector-pane-collapse-${firstLeafId}`)
    fireEvent.click(collapseBtn)
    await waitFor(() => {
      expect(view.getByTestId('inspector-pane-more')).toBeTruthy()
      expect(view.container.querySelectorAll('[data-testid^="inspector-pane-more-"]').length).toBe(0)
    })

    guard.assertHealthy('workbench-split-pane-flow')
  })

  test('real createWorkbenchLayoutStore tracks multi-leaf split state transitions deterministically', () => {
    const store = createWorkbenchLayoutStore()
    const initial = store.getState()
    const initialLeaves = listLeaves(initial.splitTree)
    expect(initialLeaves).toHaveLength(1)
    expect(initialLeaves[0]!.activeTab).toBe('')

    const rootLeafId = initial.focusedLeafId
    store.getState().openOrActivateTab(rootLeafId, WORKBENCH_CATALOG_TAB_ID)
    expect(listLeaves(store.getState().splitTree)[0]!.activeTab).toBe(WORKBENCH_CATALOG_TAB_ID)
    store.getState().openOrActivateTab(rootLeafId, 'plugin:alpha')
    store.getState().openOrActivateTab(rootLeafId, 'plugin:beta')
    const splitSnap = store.getState().splitLeafWithClone(rootLeafId, 'row', 'plugin:gamma')
    expect(listLeaves(splitSnap.tree)).toHaveLength(2)

    const secondLeaf = listLeaves(splitSnap.tree).find((leaf) => leaf.id !== rootLeafId)!
    store.getState().setTabInLeaf(rootLeafId, 'plugin:alpha')
    expect(listLeaves(store.getState().splitTree).find((l) => l.id === rootLeafId)?.activeTab).toBe('plugin:alpha')

    const closed = store.getState().closeLeaf(secondLeaf.id)
    expect(listLeaves(closed.snapshot.tree)).toHaveLength(1)
    guard.assertHealthy('workbench-layout-store')
  })
})
