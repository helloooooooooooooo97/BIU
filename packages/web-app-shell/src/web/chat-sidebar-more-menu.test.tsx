/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { onAppEvent } from '@biu/web-client/app-events'
import type { SessionListItem, SessionViewService } from '@biu/web-session-view'
import { ChatSidebar } from './chat-sidebar.tsx'
import { SessionRow } from './chat-sidebar-session-row.tsx'

function makeSession(id: string, title: string): SessionListItem {
  return { id, title, eventCount: 2, updatedAt: Date.now() }
}

const rowMainProps = {
  draggable: false as const,
  onDragStart: () => undefined,
  className: 'chat-session-row-main flex h-full min-w-0 flex-1 items-center gap-1.5 py-0 text-left text-[14px] leading-5',
  'data-dock-tip-at': 'e' as const,
}

function createMockSessionView(sessions: SessionListItem[], activeId: string) {
  const state = {
    sessions,
    agentId: activeId,
    busyAgents: {} as Record<string, true>,
  }
  const loadCalls: string[] = []
  const deleteCalls: string[] = []
  const renameCalls: Array<{ id: string; title: string }> = []
  const pinCalls: Array<{ id: string; pinned: boolean }> = []
  let refreshCalls = 0

  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    newSession: async () => 'new-id',
    load: async (id: string) => {
      loadCalls.push(id)
    },
    deleteSession: async (id: string) => {
      deleteCalls.push(id)
    },
    setSessionPinned: async (id: string, pinned: boolean) => {
      pinCalls.push({ id, pinned })
    },
    setSessionTitle: async (id: string, title: string) => {
      renameCalls.push({ id, title })
    },
    refreshSessions: async () => {
      refreshCalls += 1
    },
  } as unknown as SessionViewService

  return {
    state,
    useSessionView,
    sessionView,
    loadCalls,
    deleteCalls,
    renameCalls,
    pinCalls,
    getRefreshCalls: () => refreshCalls,
  }
}

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  const size = {
    configurable: true,
    get(this: HTMLElement) {
      return this.getAttribute('data-chat-scroll') != null ? 480 : 33
    },
  }
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', size)
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', size)
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get() {
      return 240
    },
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function findRow(container: HTMLElement, agentId: string): HTMLElement {
  const row = container.querySelector<HTMLElement>(`[data-biu-kind="agent"][data-biu-id="${agentId}"]`)
  assert.ok(row, `expected row for agent ${agentId}`)
  return row
}

describe('sidebar agent row more menu', () => {
  it('renders config, rename, AI rename, separator, and delete items in order', () => {
    const mock = createMockSessionView(
      [makeSession('active-1', '主代理'), makeSession('other-2', '副代理')],
      'active-1',
    )
    const view = render(
      <MemoryRouter initialEntries={['/agents/active-1']}>
        <ChatSidebar
          routeAgentId="active-1"
          useSessionView={mock.useSessionView}
          sessionView={mock.sessionView}
        />
      </MemoryRouter>,
    )

    const targetRow = findRow(view.container, 'other-2')
    const moreBtn = targetRow.querySelector<HTMLButtonElement>('[data-testid="sidebar-row-more"]')!
    fireEvent.click(moreBtn)

    const menu = view.getByTestId('sidebar-row-menu')
    const configItem = view.getByTestId('sidebar-row-menu-config')
    const renameItem = view.getByTestId('sidebar-row-menu-rename')
    const autoNameItem = view.getByTestId('sidebar-row-menu-auto-name')
    const deleteItem = view.getByTestId('sidebar-row-menu-delete')
    const sep = menu.querySelector('[role="separator"]')

    assert.equal(configItem.textContent?.includes('配置'), true)
    assert.equal(renameItem.textContent?.includes('重命名'), true)
    assert.equal(autoNameItem.textContent?.includes('AI 命名'), true)
    assert.equal(deleteItem.textContent?.includes('删除'), true)
    assert.equal(view.queryByTestId('sidebar-row-menu-pin'), null)
    assert.equal(menu.textContent?.includes('置顶'), false)
    assert.ok(sep, 'expected separator before delete item')
    assert.equal(deleteItem.classList.contains('is-danger'), true)

    const children = [...menu.children]
    assert.ok(children.indexOf(configItem) < children.indexOf(renameItem))
    assert.ok(children.indexOf(renameItem) < children.indexOf(autoNameItem))
    assert.ok(children.indexOf(autoNameItem) < children.indexOf(sep))
    assert.ok(children.indexOf(sep) < children.indexOf(deleteItem))
  })

  it('opens config strictly for the clicked non-active agent without switching main agent', () => {
    const mock = createMockSessionView(
      [makeSession('active-1', '主代理'), makeSession('other-2', '副代理')],
      'active-1',
    )
    const openedConfigIds: string[] = []
    const openedAgentIds: string[] = []
    const offConfig = onAppEvent('biu:open-agent-config', (detail) => {
      openedConfigIds.push(detail.agentId)
    })
    const offOpen = onAppEvent('biu:open-agent', (detail) => {
      openedAgentIds.push(detail.agentId)
    })

    try {
      const view = render(
        <MemoryRouter initialEntries={['/agents/active-1']}>
          <ChatSidebar
            routeAgentId="active-1"
            useSessionView={mock.useSessionView}
            sessionView={mock.sessionView}
          />
        </MemoryRouter>,
      )

      const otherRow = findRow(view.container, 'other-2')
      fireEvent.click(otherRow.querySelector<HTMLButtonElement>('[data-testid="sidebar-row-more"]')!)
      fireEvent.click(view.getByTestId('sidebar-row-menu-config'))

      assert.deepEqual(openedConfigIds, ['other-2'])
      assert.deepEqual(openedAgentIds, [])
      assert.deepEqual(mock.loadCalls, [])
    } finally {
      offConfig()
      offOpen()
    }
  })

  it('supports inline rename on a non-active row with Enter to confirm and Escape to cancel', () => {
    const mock = createMockSessionView(
      [makeSession('active-1', '主代理'), makeSession('other-2', '旧名字')],
      'active-1',
    )
    const openedAgents: string[] = []
    const offOpen = onAppEvent('biu:open-agent', (detail) => {
      openedAgents.push(detail.agentId)
    })

    try {
      const view = render(
        <MemoryRouter initialEntries={['/agents/active-1']}>
          <ChatSidebar
            routeAgentId="active-1"
            useSessionView={mock.useSessionView}
            sessionView={mock.sessionView}
          />
        </MemoryRouter>,
      )

      const otherRow = findRow(view.container, 'other-2')

      // 1) Escape cancels without calling setSessionTitle
      fireEvent.click(otherRow.querySelector<HTMLButtonElement>('[data-testid="sidebar-row-more"]')!)
      fireEvent.click(view.getByTestId('sidebar-row-menu-rename'))
      const input1 = view.getByTestId('sidebar-session-rename-input') as HTMLInputElement
      assert.equal(input1.value, '旧名字')
      fireEvent.click(input1)
      fireEvent.change(input1, { target: { value: '取消的名字' } })
      fireEvent.keyDown(input1, { key: 'Escape' })
      assert.equal(view.queryByTestId('sidebar-session-rename-input'), null)
      assert.deepEqual(mock.renameCalls, [])

      // 2) Enter confirms and updates only other-2
      fireEvent.click(otherRow.querySelector<HTMLButtonElement>('[data-testid="sidebar-row-more"]')!)
      fireEvent.click(view.getByTestId('sidebar-row-menu-rename'))
      const input2 = view.getByTestId('sidebar-session-rename-input') as HTMLInputElement
      fireEvent.change(input2, { target: { value: '  新名字  ' } })
      fireEvent.keyDown(input2, { key: 'Enter' })

      assert.equal(view.queryByTestId('sidebar-session-rename-input'), null)
      assert.deepEqual(mock.renameCalls, [{ id: 'other-2', title: '新名字' }])
      assert.deepEqual(mock.loadCalls, [])
      assert.deepEqual(openedAgents, [])
    } finally {
      offOpen()
    }
  })

  it('calls AI rename endpoint for the clicked non-active row and displays loading state', async () => {
    let resolveFetch!: (res: Response) => void
    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
        fetchCalls.push({ url, body })
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve
        })
      }),
    )

    const mock = createMockSessionView(
      [makeSession('active-1', '主代理'), makeSession('other-2', '副代理')],
      'active-1',
    )
    const view = render(
      <MemoryRouter initialEntries={['/agents/active-1']}>
        <ChatSidebar
          routeAgentId="active-1"
          useSessionView={mock.useSessionView}
          sessionView={mock.sessionView}
        />
      </MemoryRouter>,
    )

    const otherRow = findRow(view.container, 'other-2')
    fireEvent.click(otherRow.querySelector<HTMLButtonElement>('[data-testid="sidebar-row-more"]')!)
    fireEvent.click(view.getByTestId('sidebar-row-menu-auto-name'))

    await waitFor(() => {
      assert.equal(fetchCalls.length, 1)
    })
    assert.equal(fetchCalls[0]?.url, '/api/db/action')
    assert.deepEqual(fetchCalls[0]?.body, { path: '/agents/other-2', action: 'rename' })
    assert.ok(otherRow.querySelector('[data-testid="sidebar-session-auto-naming"]'))

    // While naming is in flight, reopening menu disables rename and AI rename
    fireEvent.click(otherRow.querySelector<HTMLButtonElement>('[data-testid="sidebar-row-more"]')!)
    assert.equal((view.getByTestId('sidebar-row-menu-auto-name') as HTMLButtonElement).disabled, true)
    assert.equal((view.getByTestId('sidebar-row-menu-rename') as HTMLButtonElement).disabled, true)

    await act(async () => {
      resolveFetch(new Response(JSON.stringify({ title: 'AI 拟定标题' }), { status: 200 }))
      await Promise.resolve()
      await Promise.resolve()
    })

    await waitFor(() => {
      assert.equal(otherRow.querySelector('[data-testid="sidebar-session-auto-naming"]'), null)
    })
    assert.deepEqual(mock.renameCalls, [{ id: 'other-2', title: 'AI 拟定标题' }])
    assert.deepEqual(mock.loadCalls, [])
  })

  it('does not trigger row onOpen when clicking menu button or menu items, and keeps delete working', () => {
    const mock = createMockSessionView(
      [makeSession('active-1', '主代理'), makeSession('other-2', '副代理')],
      'active-1',
    )
    const openedRows: string[] = []
    const item = makeSession('other-2', '副代理')
    const view = render(
      <MemoryRouter initialEntries={['/agents/active-1']}>
        <SessionRow
          item={item}
          active={false}
          busy={false}
          dancing={false}
          rowMainProps={rowMainProps}
          onOpen={(row) => openedRows.push(row.id)}
          onPin={() => undefined}
          onConfig={() => undefined}
          onRename={() => undefined}
          onAutoName={() => undefined}
          onDelete={(row) => void mock.sessionView.deleteSession(row.id)}
        />
      </MemoryRouter>,
    )

    fireEvent.click(view.getByTestId('sidebar-row-more'))
    fireEvent.click(view.getByTestId('sidebar-row-menu-delete'))

    assert.deepEqual(openedRows, [])
    assert.deepEqual(mock.deleteCalls, ['other-2'])
  })

  it('hides rename, AI rename, and delete actions for read-only rows', () => {
    const item = makeSession('ro-1', '只读共享代理')
    const view = render(
      <MemoryRouter initialEntries={['/agents/ro-1']}>
        <SessionRow
          item={item}
          active={false}
          busy={false}
          dancing={false}
          canEdit={false}
          canDelete={false}
          rowMainProps={rowMainProps}
          onPin={() => undefined}
          onConfig={() => undefined}
          onRename={() => undefined}
          onAutoName={() => undefined}
          onDelete={() => undefined}
        />
      </MemoryRouter>,
    )

    fireEvent.click(view.getByTestId('sidebar-row-more'))
    assert.ok(view.getByTestId('sidebar-row-menu-config'))
    assert.equal(view.queryByTestId('sidebar-row-menu-rename'), null)
    assert.equal(view.queryByTestId('sidebar-row-menu-auto-name'), null)
    assert.equal(view.queryByTestId('sidebar-row-menu-delete'), null)
  })
})
