import assert from 'node:assert/strict'
import { act } from 'react'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, it } from 'vitest'
import { flushDeferredStorageWrites } from '@biu/web-client/client-storage'
import { bindSessionView, type SessionListItem, type SessionViewService } from '@biu/web-session-view'
import type { SlotsService } from '@biu/web-slots'
import type { SlotEntry, SlotProps } from '@biu/types/slots'
import { ChatSidebar } from './chat-sidebar.tsx'
import { ShellSidePlaces } from './shell-notices.tsx'
import { Workbench as SessionInspector } from './workbench.tsx'
import {
  DEFAULT_CUSTOM_WORKBENCH_ID,
  getWorkbenchState,
  reorderOpenedTabs,
  resetWorkbenchStoreForTests,
} from './workbench-store.ts'

function makeSession(id: string, title: string): SessionListItem {
  return {
    id,
    title,
    eventCount: 2,
    updatedAt: 1700000001000,
  }
}

function Pane({ paneId }: SlotProps) {
  return <article data-pane={String(paneId ?? '')}>Pane {String(paneId ?? '')}</article>
}

function makeSlotEntry(id: string, label: string): SlotEntry {
  return {
    id,
    name: 'inspector',
    order: 1,
    Component: Pane,
    props: () => ({
      tabId: id,
      tabLabel: label,
      centerKinds: ['session'],
      requiresSession: true,
    }),
    children: [],
  }
}

function makeInspectorFixture() {
  const listeners = new Set<() => void>()
  const patched: Array<{ id: string; bind: { tab?: string; opened?: string[] } }> = []
  const bySession: Record<string, { tab: string; opened: string[] }> = {
    's-1': { tab: 'database:/pages', opened: ['database:/pages'] },
    's-2': { tab: 'database:/agents', opened: ['database:/agents'] },
  }
  const state = {
    agentId: 's-1',
    sessions: [makeSession('s-1', '研发助手'), makeSession('s-2', '产品助手')],
    busyAgents: {} as Record<string, true>,
    focusCallId: null,
    inspectorReady: true,
    sessionInspector: bySession['s-1'],
  }
  const source = {
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    get: () => state,
    async patchInspector(id: string, bind: { tab?: string; opened?: string[] }) {
      patched.push({ id, bind })
      bySession[id] = { tab: bind.tab ?? '', opened: bind.opened ?? [] }
    },
    clearInspectCall() {},
    ensureTrajectory() {},
    releaseTrajectory() {},
    newSession: async () => 'x',
    load: async () => undefined,
    deleteSession: async () => undefined,
    setSessionPinned: async () => undefined,
  }
  const slots = {
    subscribe: () => () => {},
    getVersion: () => 1,
    list: () => [
      makeSlotEntry('database:/pages', '页面'),
      makeSlotEntry('database:/agents', '代理'),
      makeSlotEntry('database:/skills', '技能'),
      makeSlotEntry('database:/plugins', '插件'),
    ],
  }
  const useSessionView = bindSessionView(source as unknown as SessionViewService)
  return { patched, source, slots, useSessionView }
}

describe('sidebar 主页 action (replaces 浏览 section) and default workbench interactions', () => {
  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    flushDeferredStorageWrites()
    localStorage.clear()
    resetWorkbenchStoreForTests()
  })

  afterEach(() => {
    cleanup()
    flushDeferredStorageWrites()
    localStorage.clear()
    resetWorkbenchStoreForTests()
  })

  it('removes 浏览 from ChatSidebar and places 主页 right above 设置 in ShellSidePlaces to open the single default workbench', async () => {
    const { patched, source, slots, useSessionView } = makeInspectorFixture()
    let openEvents = 0
    const onOpen = () => {
      openEvents += 1
    }
    window.addEventListener('biu:inspector-open', onOpen)

    try {
      const view = render(
        <MemoryRouter initialEntries={['/agents/s-1']}>
          <ShellSidePlaces onSettings={() => {}} onSearch={() => {}} inspectorOpen />
          <ChatSidebar
            routeAgentId="s-1"
            useSessionView={useSessionView}
            sessionView={source as unknown as SessionViewService}
          />
          <SessionInspector
            open
            width={480}
            onWidthChange={() => {}}
            useSessionView={useSessionView}
            sessionView={source as unknown as SessionViewService}
            slots={slots as unknown as SlotsService}
            renderSlot={() => null}
          />
        </MemoryRouter>,
      )

      // 浏览 section is removed from ChatSidebar
      assert.equal(view.queryByTestId('sidebar-browse-section'), null)
      assert.equal(view.queryByTestId('sidebar-create-workbench'), null)

      // 主页 -> 设置 order in ShellSidePlaces (批注 entry removed from sidebar)
      const places = view.getByTestId('shell-side-places')
      const buttons = Array.from(places.querySelectorAll('button.app-side-actions-item'))
      const exploreBtn = view.getByTestId('chrome-explore')
      const settingsBtn = view.getByTestId('chrome-settings')
      assert.equal(exploreBtn.textContent, '主页')
      assert.equal(view.queryByTestId('chrome-comments-row'), null)
      assert.equal(view.queryByTestId('chrome-comments'), null)
      assert.equal(view.queryByTestId('chrome-annotator-toggle'), null)
      assert.equal(view.queryByTestId('chrome-annotator-pins-toggle'), null)
      assert.equal(buttons.indexOf(exploreBtn) + 1, buttons.indexOf(settingsBtn))

      // Clicking 主页 opens the single default independent workbench and keeps its default tab labeled 主页
      await act(async () => {
        fireEvent.click(exploreBtn)
        await Promise.resolve()
      })
      assert.ok(openEvents >= 1)
      assert.equal(getWorkbenchState().mode, 'independent')
      assert.equal(getWorkbenchState().activeWorkbenchId, DEFAULT_CUSTOM_WORKBENCH_ID)
      assert.equal(getWorkbenchState().workbenches.length, 1)
      assert.equal(view.getByTestId('workbench-switcher-trigger').getAttribute('data-mode'), 'independent')
      assert.equal(exploreBtn.getAttribute('aria-pressed'), 'true')
      assert.ok(view.getByTestId('inspector-tab-catalog').textContent?.includes('主页'))

      // Opening tabs inside the default independent workbench does not patch the active agent session
      patched.length = 0
      await act(async () => {
        window.dispatchEvent(new CustomEvent('biu:inspector-tab', { detail: 'database:/skills' }))
        await Promise.resolve()
      })
      assert.ok(view.getByTestId('inspector-tab-catalog'))
      assert.ok(view.getByTestId('inspector-tab-database:/skills'))
      assert.equal(patched.length, 0)
    } finally {
      window.removeEventListener('biu:inspector-open', onOpen)
    }
  })

  it('reorders tabs via drag-and-drop inside the default independent workbench', async () => {
    assert.deepEqual(reorderOpenedTabs(['a', 'b', 'c'], 'c', 'a', 'before'), ['c', 'a', 'b'])
    assert.deepEqual(reorderOpenedTabs(['a', 'b', 'c'], 'a', 'c', 'after'), ['b', 'c', 'a'])

    const { source, slots, useSessionView } = makeInspectorFixture()
    const view = render(
      <MemoryRouter initialEntries={['/agents/s-1']}>
        <ShellSidePlaces onSettings={() => {}} onSearch={() => {}} inspectorOpen />
        <SessionInspector
          open
          width={480}
          onWidthChange={() => {}}
          useSessionView={useSessionView}
          sessionView={source as unknown as SessionViewService}
          slots={slots as unknown as SlotsService}
          renderSlot={() => null}
        />
      </MemoryRouter>,
    )

    await act(async () => {
      fireEvent.click(view.getByTestId('chrome-explore'))
      await Promise.resolve()
    })
    for (const tabId of ['database:/pages', 'database:/skills', 'database:/plugins']) {
      await act(async () => {
        window.dispatchEvent(new CustomEvent('biu:inspector-tab', { detail: tabId }))
        await Promise.resolve()
      })
    }

    const readHeaderSlotOrder = () =>
      Array.from(view.container.querySelectorAll('[data-testid^="inspector-tab-slot-"]')).map((el) =>
        el.getAttribute('data-testid')!.replace('inspector-tab-slot-', ''),
      )

    assert.deepEqual(readHeaderSlotOrder(), ['catalog', 'database:/pages', 'database:/skills', 'database:/plugins'])

    // Drag /plugins before /pages
    const sourceSlot = view.getByTestId('inspector-tab-slot-database:/plugins')
    const targetSlot = view.getByTestId('inspector-tab-slot-database:/pages')
    targetSlot.getBoundingClientRect = () =>
      ({ left: 100, width: 100, right: 200, top: 0, bottom: 32, height: 32, x: 100, y: 0, toJSON: () => ({}) }) as DOMRect

    await act(async () => {
      fireEvent.dragStart(sourceSlot)
      fireEvent(targetSlot, new MouseEvent('dragover', { bubbles: true, cancelable: true, clientX: 110 }))
      fireEvent(targetSlot, new MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 110 }))
      fireEvent.dragEnd(sourceSlot)
      await Promise.resolve()
    })

    assert.deepEqual(readHeaderSlotOrder(), ['catalog', 'database:/plugins', 'database:/pages', 'database:/skills'])
  })

  it('pins workbench tabs from header context menu in single and split views, rendering icon only without name or close button', async () => {
    const { source, slots, useSessionView } = makeInspectorFixture()
    const view = render(
      <MemoryRouter initialEntries={['/agents/s-1']}>
        <ShellSidePlaces onSettings={() => {}} onSearch={() => {}} inspectorOpen />
        <SessionInspector
          open
          width={480}
          onWidthChange={() => {}}
          useSessionView={useSessionView}
          sessionView={source as unknown as SessionViewService}
          slots={slots as unknown as SlotsService}
          renderSlot={() => null}
        />
      </MemoryRouter>,
    )

    await act(async () => {
      fireEvent.click(view.getByTestId('chrome-explore'))
      await Promise.resolve()
    })
    for (const tabId of ['database:/pages', 'database:/skills']) {
      await act(async () => {
        window.dispatchEvent(new CustomEvent('biu:inspector-tab', { detail: tabId }))
        await Promise.resolve()
      })
    }

    await act(async () => {
      fireEvent.contextMenu(view.getByTestId('inspector-tab-slot-database:/skills'), { clientX: 160, clientY: 80 })
      await Promise.resolve()
    })
    await act(async () => {
      fireEvent.click(view.getByTestId('inspector-ctx-pin'))
      await Promise.resolve()
    })

    const pinnedHeaderTab = view.getByTestId('inspector-tab-database:/skills')
    assert.equal(pinnedHeaderTab.getAttribute('data-pinned'), 'true')
    assert.ok(pinnedHeaderTab.classList.contains('is-pinned'))
    assert.equal(pinnedHeaderTab.querySelector('.inspector-tab-label'), null)
    assert.equal(pinnedHeaderTab.querySelector('.inspector-crumb-close'), null)
    assert.equal(view.queryByTestId('inspector-tab-close-database:/skills'), null)
    assert.equal(pinnedHeaderTab.textContent, '')

    // Split right via context menu and pin /pages while split is active
    await act(async () => {
      fireEvent.contextMenu(view.getByTestId('inspector-tab-slot-database:/pages'), { clientX: 200, clientY: 80 })
      await Promise.resolve()
    })
    await act(async () => {
      fireEvent.click(view.getByTestId('inspector-ctx-move-right'))
      await Promise.resolve()
    })
    assert.equal(view.getByTestId('session-inspector').getAttribute('data-split-count'), '2')

    await act(async () => {
      fireEvent.contextMenu(view.getByTestId('inspector-tab-slot-database:/pages'), { clientX: 300, clientY: 80 })
      await Promise.resolve()
    })
    await act(async () => {
      fireEvent.click(view.getByTestId('inspector-ctx-pin'))
      await Promise.resolve()
    })

    const pinnedPagesTab = view.getByTestId('inspector-tab-database:/pages')
    assert.equal(pinnedPagesTab.getAttribute('data-pinned'), 'true')
    assert.equal(pinnedPagesTab.querySelector('.inspector-tab-label'), null)
    assert.equal(pinnedPagesTab.querySelector('.inspector-crumb-close'), null)
    assert.equal(pinnedPagesTab.textContent, '')
  })
})
