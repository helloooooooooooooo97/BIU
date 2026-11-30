import assert from 'node:assert/strict'
import { act } from 'react'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, it } from 'vitest'
import { bindSessionView, type SessionListItem, type SessionViewService } from '@biu/web-session-view'
import type { SlotsService } from '@biu/web-slots'
import type { SlotEntry, SlotProps } from '@biu/types/slots'
import { ChatSidebar } from './chat-sidebar.tsx'
import { SessionInspector } from './session-inspector.tsx'
import { resetWorkbenchStoreForTests } from './workbench-store.ts'

function makeSession(id: string, title: string): SessionListItem {
  return {
    id,
    title,
    messageCount: 2,
    createdAt: 1700000000000,
    updatedAt: 1700000001000,
  }
}

function Pane({ paneId }: SlotProps) {
  return <article data-pane={String(paneId ?? '')}>Pane {String(paneId ?? '')}</article>
}

function makeSlotEntry(id: string, label: string): SlotEntry {
  return {
    id,
    order: 1,
    Component: Pane,
    props: () => ({
      tabId: id,
      tabLabel: label,
      centerKinds: ['session'],
      requiresSession: true,
    }),
  }
}

describe('sidebar 浏览 section and multi-workbench switching', () => {
  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    localStorage.clear()
    resetWorkbenchStoreForTests()
  })

  afterEach(() => {
    cleanup()
    localStorage.clear()
    resetWorkbenchStoreForTests()
  })

  it('renders collapsible 浏览 section below agents with custom + auto-generated agent workbenches, and supports add/rename/delete', async () => {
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

      // 浏览 section exists with default custom workbench + 2 auto-generated agent workbenches
      const toggleBtn = view.getByTestId('sidebar-browse-toggle')
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')
      assert.ok(view.getByTestId('sidebar-workbench-custom-default'))
      assert.ok(view.getByTestId('sidebar-workbench-agent-s-1'))
      assert.ok(view.getByTestId('sidebar-workbench-agent-s-2'))

      // Clicking 浏览 header collapses and re-expands
      await act(async () => {
        fireEvent.click(toggleBtn)
      })
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
      await act(async () => {
        fireEvent.click(toggleBtn)
      })
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')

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

  it('isolates tabs across multiple custom workbenches and switches back to agent workbench in follow mode', async () => {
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

    // Initially in follow mode displaying s-1's workbench
    assert.equal(view.getByTestId('inspector-mode-toggle').getAttribute('data-mode'), 'follow')
    assert.ok(view.getByTestId('inspector-tab-database:/pages'))

    // Select built-in custom workbench and open /skills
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
    assert.ok(view.getByTestId('inspector-tab-database:/skills'))
    assert.equal(patched.length, 0)

    // Create a second custom workbench and open /plugins
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-create-workbench'))
      await Promise.resolve()
    })
    const customButtons = view.container.querySelectorAll('[data-testid^="sidebar-workbench-custom-"]')
    const wb2Id = customButtons[1]!.getAttribute('data-testid')!.replace('sidebar-workbench-custom-', '')
    assert.equal(view.queryByTestId('inspector-tab-database:/skills'), null)
    await act(async () => {
      window.dispatchEvent(new CustomEvent('biu:inspector-tab', { detail: 'database:/plugins' }))
      await Promise.resolve()
    })
    assert.ok(view.getByTestId('inspector-tab-database:/plugins'))
    assert.equal(patched.length, 0)

    // Switch back to default custom workbench -> restores /skills
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-workbench-custom-default'))
      await Promise.resolve()
    })
    assert.ok(view.getByTestId('inspector-tab-database:/skills'))
    assert.equal(view.queryByTestId('inspector-tab-database:/plugins'), null)

    // Switch back to second custom workbench -> restores /plugins
    await act(async () => {
      fireEvent.click(view.getByTestId(`sidebar-workbench-custom-${wb2Id}`))
      await Promise.resolve()
    })
    assert.ok(view.getByTestId('inspector-tab-database:/plugins'))

    // Click auto-generated agent workbench s-1 -> returns to follow mode and restores s-1's /pages
    await act(async () => {
      fireEvent.click(view.getByTestId('sidebar-workbench-agent-s-1'))
      await Promise.resolve()
    })
    assert.equal(view.getByTestId('inspector-mode-toggle').getAttribute('data-mode'), 'follow')
    assert.ok(view.getByTestId('inspector-tab-database:/pages'))
    assert.equal(patched.length, 0)
  })
})
