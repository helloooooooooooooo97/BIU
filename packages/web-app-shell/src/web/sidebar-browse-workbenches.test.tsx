import assert from 'node:assert/strict'
import { act } from 'react'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, it } from 'vitest'
import { flushDeferredStorageWrites } from '@biu/biu-ui/client-storage'
import { bindSessionView, type SessionListItem, type SessionViewService } from '@biu/web-session-view'
import type { SlotsService } from '@biu/web-slots'
import type { SlotEntry, SlotProps } from '@biu/types/slots'
import { ChatSidebar } from './chat-sidebar.tsx'
import { Workbench as SessionInspector } from './workbench.tsx'
import { reorderOpenedTabs, resetWorkbenchStoreForTests } from './workbench-store.ts'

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
    sessionId: 's-1',
    sessions: [makeSession('s-1', '研发助手'), makeSession('s-2', '产品助手')],
    busySessions: {} as Record<string, true>,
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

describe('sidebar 浏览 section, level-2 workbench tabs, and tab drag-and-drop', () => {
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

  it('renders non-collapsible 浏览 section with custom workbenches only (no auto-generated agent workbenches) and supports add/rename/delete', async () => {
    const sessions = [makeSession('s-1', '研发助手'), makeSession('s-2', '产品助手')]
    const state = { sessions, sessionId: 's-1', busySessions: {} as Record<string, true> }
    const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
    const sessionView = {
      get: () => state,
      newSession: async () => 'x',
      load: async () => undefined,
      deleteSession: async () => undefined,
      setSessionPinned: async () => undefined,
    } as unknown as SessionViewService

    let openEvents = 0
    const onOpen = () => {
      openEvents += 1
    }
    window.addEventListener('biu:inspector-open', onOpen)

    try {
      const view = render(
        <MemoryRouter initialEntries={['/agents/s-1']}>
          <ChatSidebar routeSessionId="s-1" useSessionView={useSessionView} sessionView={sessionView} />
        </MemoryRouter>,
      )

      // 浏览 section exists without a section-level collapse toggle, and does NOT show auto-generated agent workbenches
      assert.ok(view.getByTestId('sidebar-browse-section'))
      assert.equal(view.queryByTestId('sidebar-browse-toggle'), null)
      assert.ok(view.getByTestId('sidebar-workbench-custom-default'))
      assert.equal(view.queryByTestId('sidebar-workbench-agent-s-1'), null)
      assert.equal(view.queryByTestId('sidebar-workbench-agent-s-2'), null)

      // Clicking + creates a new custom workbench and opens the workbench pane
      await act(async () => {
        fireEvent.click(view.getByTestId('sidebar-create-workbench'))
      })
      assert.ok(openEvents >= 1)
      const customButtons = view.container.querySelectorAll('[data-testid^="sidebar-workbench-custom-"]')
      assert.equal(customButtons.length, 2)
      const createdId = customButtons[1]!.getAttribute('data-testid')!.replace('sidebar-workbench-custom-', '')

      // Inline rename custom workbench via row more menu
      const createdRow = view.getByTestId(`sidebar-workbench-custom-${createdId}`).closest('.chat-session-row')!
      await act(async () => {
        fireEvent.click(createdRow.querySelector('[data-testid="sidebar-row-more"]')!)
      })
      await act(async () => {
        fireEvent.click(view.getByTestId('sidebar-row-menu-rename'))
      })
      const input = view.getByTestId(`sidebar-workbench-rename-input-${createdId}`) as HTMLInputElement
      await act(async () => {
        fireEvent.change(input, { target: { value: '我的资料工作台' } })
        fireEvent.keyDown(input, { key: 'Enter' })
      })
      assert.equal(view.getByTestId(`sidebar-workbench-custom-${createdId}`).textContent, '我的资料工作台')

      // Delete custom workbench via row more menu
      const renamedRow = view.getByTestId(`sidebar-workbench-custom-${createdId}`).closest('.chat-session-row')!
      await act(async () => {
        fireEvent.click(renamedRow.querySelector('[data-testid="sidebar-row-more"]')!)
      })
      await act(async () => {
        fireEvent.click(view.getByTestId('sidebar-row-menu-delete'))
      })
      assert.equal(view.queryByTestId(`sidebar-workbench-custom-${createdId}`), null)
    } finally {
      window.removeEventListener('biu:inspector-open', onOpen)
    }
  })

  it('expands level-2 opened tabs under each custom workbench in 浏览 and switches directly to clicked tab', async () => {
    const { patched, source, slots, useSessionView } = makeInspectorFixture()

    const view = render(
      <MemoryRouter initialEntries={['/agents/s-1']}>
        <ChatSidebar
          routeSessionId="s-1"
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

    // Select built-in custom workbench and open two tabs: /skills and /plugins
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-workbench-custom-default'))
      await Promise.resolve()
    })
    assert.equal(view.getByTestId('inspector-mode-toggle').getAttribute('data-mode'), 'independent')
    patched.length = 0
    await act(async () => {
      window.dispatchEvent(new CustomEvent('biu:inspector-tab', { detail: 'database:/skills' }))
      await Promise.resolve()
    })
    await act(async () => {
      window.dispatchEvent(new CustomEvent('biu:inspector-tab', { detail: 'database:/plugins' }))
      await Promise.resolve()
    })
    assert.ok(view.getByTestId('inspector-tab-database:/skills'))
    assert.ok(view.getByTestId('inspector-tab-database:/plugins'))
    assert.equal(patched.length, 0)

    // Create a second custom workbench and open /agents
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-create-workbench'))
      await Promise.resolve()
    })
    const customButtons = view.container.querySelectorAll('[data-testid^="sidebar-workbench-custom-"]')
    const wb2Id = customButtons[1]!.getAttribute('data-testid')!.replace('sidebar-workbench-custom-', '')
    await act(async () => {
      window.dispatchEvent(new CustomEvent('biu:inspector-tab', { detail: 'database:/agents' }))
      await Promise.resolve()
    })
    assert.ok(view.getByTestId('inspector-tab-database:/agents'))

    // Expand default workbench in sidebar 浏览 -> level-2 tabs show /skills and /plugins
    const foldBtn = view.getByTestId('sidebar-workbench-fold-default')
    assert.equal(foldBtn.getAttribute('aria-expanded'), 'false')
    await act(async () => {
      fireEvent.click(foldBtn)
      await Promise.resolve()
    })
    assert.equal(foldBtn.getAttribute('aria-expanded'), 'true')
    const skillsSubTab = view.getByTestId('sidebar-workbench-tab-default-database:/skills')
    const pluginsSubTab = view.getByTestId('sidebar-workbench-tab-default-database:/plugins')
    assert.equal(skillsSubTab.textContent, '技能')
    assert.equal(pluginsSubTab.textContent, '插件')

    // Click level-2 tab /skills -> switches back to default workbench and activates /skills directly
    await act(async () => {
      fireEvent.click(skillsSubTab)
      await Promise.resolve()
    })
    assert.equal(view.getByTestId('inspector-tab-database:/skills').getAttribute('aria-selected'), 'true')
    assert.equal(view.getByTestId('inspector-tab-database:/plugins').getAttribute('aria-selected'), 'false')

    // Collapse level-2 tabs again
    await act(async () => {
      fireEvent.click(foldBtn)
      await Promise.resolve()
    })
    assert.equal(foldBtn.getAttribute('aria-expanded'), 'false')
    const foldWrap = view.getByTestId('sidebar-workbench-tabs-default').closest('.sidebar-fold')
    assert.ok(foldWrap && !foldWrap.classList.contains('is-open'))
    assert.ok(wb2Id)
  })

  it('reorders tabs via drag-and-drop and syncs persisted order to sidebar level-2 list', async () => {
    assert.deepEqual(reorderOpenedTabs(['a', 'b', 'c'], 'c', 'a', 'before'), ['c', 'a', 'b'])
    assert.deepEqual(reorderOpenedTabs(['a', 'b', 'c'], 'a', 'c', 'after'), ['b', 'c', 'a'])

    const { source, slots, useSessionView } = makeInspectorFixture()
    const view = render(
      <MemoryRouter initialEntries={['/agents/s-1']}>
        <ChatSidebar
          routeSessionId="s-1"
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

    // Switch to default custom workbench and open 3 tabs: /pages, /skills, /plugins
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-workbench-custom-default'))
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

    assert.deepEqual(readHeaderSlotOrder(), ['database:/pages', 'database:/skills', 'database:/plugins'])

    // Expand default workbench in sidebar to observe level-2 order syncing live
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-workbench-fold-default'))
      await Promise.resolve()
    })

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

    assert.deepEqual(readHeaderSlotOrder(), ['database:/plugins', 'database:/pages', 'database:/skills'])

    const sidebarTabOrder = Array.from(
      view.getByTestId('sidebar-workbench-tabs-default').querySelectorAll('[data-testid^="sidebar-workbench-tab-default-"]'),
    ).map((el) => el.getAttribute('data-testid')!.replace('sidebar-workbench-tab-default-', ''))
    assert.deepEqual(sidebarTabOrder, ['database:/plugins', 'database:/pages', 'database:/skills'])
  })

  it('adds a default 数据目录 tab when clicking the hover + button on a workbench row', async () => {
    const { source, slots, useSessionView } = makeInspectorFixture()
    const view = render(
      <MemoryRouter initialEntries={['/agents/s-1']}>
        <ChatSidebar
          routeSessionId="s-1"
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

    const addTabBtn = view.getByTestId('sidebar-workbench-add-tab-default')
    assert.ok(addTabBtn.classList.contains('sidebar-add'))

    await act(async () => {
      fireEvent.click(addTabBtn)
      await Promise.resolve()
    })

    // Switches to independent mode, expands level-2 tabs, and adds a new catalog tab
    assert.equal(view.getByTestId('inspector-mode-toggle').getAttribute('data-mode'), 'independent')
    assert.equal(view.getByTestId('sidebar-workbench-fold-default').getAttribute('aria-expanded'), 'true')
    const subTabs = Array.from(
      view.getByTestId('sidebar-workbench-tabs-default').querySelectorAll('[data-testid^="sidebar-workbench-tab-default-"]'),
    )
    assert.equal(subTabs.length, 2)
    assert.equal(subTabs[0]!.textContent, '数据目录')
    assert.equal(subTabs[1]!.textContent, '数据目录')

    // Clicking + again while already on default workbench appends another catalog tab
    await act(async () => {
      fireEvent.click(addTabBtn)
      await Promise.resolve()
    })
    const subTabsAfter = Array.from(
      view.getByTestId('sidebar-workbench-tabs-default').querySelectorAll('[data-testid^="sidebar-workbench-tab-default-"]'),
    )
    assert.equal(subTabsAfter.length, 3)
  })

  it('pins workbench tabs from sidebar in single and split views, rendering emoji/icon only without name or close button in header', async () => {
    const { source, slots, useSessionView } = makeInspectorFixture()
    const view = render(
      <MemoryRouter initialEntries={['/agents/s-1']}>
        <ChatSidebar
          routeSessionId="s-1"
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

    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-workbench-custom-default'))
      await Promise.resolve()
    })
    for (const tabId of ['database:/pages', 'database:/skills']) {
      await act(async () => {
        window.dispatchEvent(new CustomEvent('biu:inspector-tab', { detail: tabId }))
        await Promise.resolve()
      })
    }

    // Expand default workbench in sidebar and pin /skills via the sidebar row more menu
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-workbench-fold-default'))
      await Promise.resolve()
    })
    const skillsRow = view.getByTestId('sidebar-workbench-tab-default-database:/skills').closest('.chat-session-row')!
    await act(async () => {
      fireEvent.click(skillsRow.querySelector('[data-testid="sidebar-row-more"]')!)
      await Promise.resolve()
    })
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-row-menu-pin'))
      await Promise.resolve()
    })

    const pinnedHeaderTab = view.getByTestId('inspector-tab-database:/skills')
    assert.equal(pinnedHeaderTab.getAttribute('data-pinned'), 'true')
    assert.ok(pinnedHeaderTab.classList.contains('is-pinned'))
    assert.equal(pinnedHeaderTab.querySelector('.inspector-tab-label'), null)
    assert.equal(pinnedHeaderTab.querySelector('.inspector-crumb-close'), null)
    assert.equal(view.queryByTestId('inspector-tab-close-database:/skills'), null)
    assert.equal(pinnedHeaderTab.textContent, '')

    // Split right via sidebar menu and pin /pages while split is active (must not crash on reconcileSplitTree)
    const pagesRow = view.getByTestId('sidebar-workbench-tab-default-database:/pages').closest('.chat-session-row')!
    await act(async () => {
      fireEvent.click(pagesRow.querySelector('[data-testid="sidebar-row-more"]')!)
      await Promise.resolve()
    })
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-row-menu-split-right'))
      await Promise.resolve()
    })
    assert.equal(view.getByTestId('session-inspector').getAttribute('data-split-count'), '2')

    const pagesRowAfterSplit = view.getByTestId('sidebar-workbench-tab-default-database:/pages').closest('.chat-session-row')!
    await act(async () => {
      fireEvent.click(pagesRowAfterSplit.querySelector('[data-testid="sidebar-row-more"]')!)
      await Promise.resolve()
    })
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-row-menu-pin'))
      await Promise.resolve()
    })

    const pinnedPagesTab = view.getByTestId('inspector-tab-database:/pages')
    assert.equal(pinnedPagesTab.getAttribute('data-pinned'), 'true')
    assert.equal(pinnedPagesTab.querySelector('.inspector-tab-label'), null)
    assert.equal(pinnedPagesTab.querySelector('.inspector-crumb-close'), null)
    assert.equal(pinnedPagesTab.textContent, '')
  })
})
