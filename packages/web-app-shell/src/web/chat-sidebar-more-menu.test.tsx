/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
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

describe('sidebar active session row click-to-rename', () => {
  it('does not rename when clicking an inactive row, and enters inline rename when clicking an active row (Enter saves, Escape cancels)', () => {
    const mock = createMockSessionView(
      [makeSession('active-1', '主代理'), makeSession('other-2', '副代理')],
      'active-1',
    )
    let expandChatCount = 0
    const openedAgents: string[] = []
    const offExpand = onAppEvent('biu:expand-chat', () => {
      expandChatCount += 1
    })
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

      // 1) Inactive row: clicking follows normal navigation and does not enter rename mode
      const otherRow = findRow(view.container, 'other-2')
      const otherLink = otherRow.querySelector<HTMLAnchorElement>('a')!
      fireEvent.click(otherLink)
      assert.equal(view.queryByTestId('sidebar-session-rename-input'), null)
      assert.equal(expandChatCount, 1)

      // 2) Active row: clicking enters inline rename without emitting navigation events
      const activeRow = findRow(view.container, 'active-1')
      const activeLink = activeRow.querySelector<HTMLAnchorElement>('a')!
      fireEvent.click(activeLink)
      const input1 = view.getByTestId('sidebar-session-rename-input') as HTMLInputElement
      assert.equal(input1.value, '主代理')
      assert.equal(document.activeElement, input1)
      assert.equal(expandChatCount, 1)
      assert.deepEqual(openedAgents, [])

      // Escape cancels without saving
      fireEvent.change(input1, { target: { value: '放弃的标题' } })
      fireEvent.keyDown(input1, { key: 'Escape' })
      assert.equal(view.queryByTestId('sidebar-session-rename-input'), null)
      assert.deepEqual(mock.renameCalls, [])

      // Clicking again enters rename; Enter saves trimmed title
      fireEvent.click(activeRow.querySelector<HTMLAnchorElement>('a')!)
      const input2 = view.getByTestId('sidebar-session-rename-input') as HTMLInputElement
      fireEvent.change(input2, { target: { value: '  新主代理  ' } })
      fireEvent.keyDown(input2, { key: 'Enter' })
      assert.equal(view.queryByTestId('sidebar-session-rename-input'), null)
      assert.deepEqual(mock.renameCalls, [{ id: 'active-1', title: '新主代理' }])
    } finally {
      offExpand()
      offOpen()
    }
  })

  it('respects permission and state gates (canEdit, onRename, autoNaming, iconRail)', () => {
    const cases: Array<{
      name: string
      props: Partial<Parameters<typeof SessionRow>[0]>
    }> = [
      { name: 'read-only row (canEdit=false)', props: { canEdit: false } },
      { name: 'missing onRename', props: { onRename: undefined } },
      { name: 'autoNaming in progress', props: { autoNaming: true } },
      { name: 'iconRail mode', props: { iconRail: true } },
    ]

    for (const c of cases) {
      const item = makeSession('gated-1', '受限代理')
      const view = render(
        <MemoryRouter initialEntries={['/agents/gated-1']}>
          <SessionRow
            item={item}
            active
            busy={false}
            dancing={false}
            rowMainProps={rowMainProps}
            onPin={() => undefined}
            onRename={() => undefined}
            {...c.props}
          />
        </MemoryRouter>,
      )

      const link = view.container.querySelector<HTMLAnchorElement>('a')!
      fireEvent.click(link)
      assert.equal(
        view.queryByTestId('sidebar-session-rename-input'),
        null,
        `expected no rename input for ${c.name}`,
      )
      cleanup()
    }
  })

  it('does not trigger rename on modifier keys or non-primary mouse button clicks', () => {
    const item = makeSession('mod-1', '修饰键测试')
    const view = render(
      <MemoryRouter initialEntries={['/agents/mod-1']}>
        <SessionRow
          item={item}
          active
          busy={false}
          dancing={false}
          rowMainProps={rowMainProps}
          onPin={() => undefined}
          onRename={() => undefined}
        />
      </MemoryRouter>,
    )

    const link = view.container.querySelector<HTMLAnchorElement>('a')!
    const nonTriggerClicks = [
      { metaKey: true },
      { ctrlKey: true },
      { shiftKey: true },
      { altKey: true },
      { button: 1 },
      { button: 2 },
    ]

    for (const init of nonTriggerClicks) {
      fireEvent.click(link, init)
      assert.equal(
        view.queryByTestId('sidebar-session-rename-input'),
        null,
        `expected no rename input for click ${JSON.stringify(init)}`,
      )
    }

    // Plain primary click still works
    fireEvent.click(link, { button: 0 })
    assert.ok(view.getByTestId('sidebar-session-rename-input'))
  })

  it('supports hasSpawnFold active rows without mis-triggering on fold button or side controls', () => {
    const item = makeSession('parent-1', '父代理')
    let foldToggled = 0
    let pinToggled = 0
    const renames: Array<{ id: string; title: string }> = []

    const view = render(
      <MemoryRouter initialEntries={['/agents/parent-1']}>
        <SessionRow
          item={item}
          active
          busy={false}
          dancing={false}
          rowMainProps={rowMainProps}
          spawnMeta={{
            depth: 0,
            visualDepth: 0,
            effectiveDepth: 0,
            descendantCount: 2,
            collapsed: false,
            onToggleChildren: () => {
              foldToggled += 1
            },
          }}
          onPin={() => {
            pinToggled += 1
          }}
          onRename={(row, next) => renames.push({ id: row.id, title: next })}
        />
      </MemoryRouter>,
    )

    // Clicking spawn fold button toggles children without renaming
    fireEvent.click(view.getByTestId('sidebar-spawn-toggle'))
    assert.equal(foldToggled, 1)
    assert.equal(view.queryByTestId('sidebar-session-rename-input'), null)

    // Clicking star button toggles pin without renaming
    const starBtn = view.container.querySelector<HTMLButtonElement>('.chat-session-row-star')!
    fireEvent.click(starBtn)
    assert.equal(pinToggled, 1)
    assert.equal(view.queryByTestId('sidebar-session-rename-input'), null)

    // Clicking more menu button opens menu without renaming
    fireEvent.click(view.getByTestId('sidebar-row-more'))
    assert.ok(view.getByTestId('sidebar-row-menu'))
    assert.equal(view.queryByTestId('sidebar-session-rename-input'), null)

    // Clicking runtime badge does not rename
    fireEvent.click(view.getByTestId('sidebar-session-native-badge'))
    assert.equal(view.queryByTestId('sidebar-session-rename-input'), null)

    // Clicking the main link of the active hasSpawnFold row enters rename mode
    const mainLink = view.container.querySelector<HTMLAnchorElement>('a')!
    fireEvent.click(mainLink)
    const input = view.getByTestId('sidebar-session-rename-input') as HTMLInputElement
    fireEvent.change(input, { target: { value: '父代理重命名' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    assert.deepEqual(renames, [{ id: 'parent-1', title: '父代理重命名' }])
  })

  it('handles popover mode (onOpen) safely for inactive and active rows', () => {
    const opened: string[] = []
    const renamed: Array<{ id: string; title: string }> = []
    const inactiveItem = makeSession('pop-inactive', '未选中代理')
    const activeItem = makeSession('pop-active', '已选中代理')

    // 1) Inactive row with onOpen calls onOpen and does not rename
    const view1 = render(
      <MemoryRouter initialEntries={['/agents/pop-active']}>
        <SessionRow
          item={inactiveItem}
          active={false}
          busy={false}
          dancing={false}
          rowMainProps={rowMainProps}
          onOpen={(row) => opened.push(row.id)}
          onPin={() => undefined}
          onRename={(row, next) => renamed.push({ id: row.id, title: next })}
        />
      </MemoryRouter>,
    )
    fireEvent.click(view1.container.querySelector<HTMLButtonElement>('.chat-session-row-main')!)
    assert.deepEqual(opened, ['pop-inactive'])
    assert.equal(view1.queryByTestId('sidebar-session-rename-input'), null)
    cleanup()

    // 2) Active row with onOpen enters rename without calling onOpen (keeps popover open)
    const view2 = render(
      <MemoryRouter initialEntries={['/agents/pop-active']}>
        <SessionRow
          item={activeItem}
          active
          busy={false}
          dancing={false}
          rowMainProps={rowMainProps}
          onOpen={(row) => opened.push(row.id)}
          onPin={() => undefined}
          onRename={(row, next) => renamed.push({ id: row.id, title: next })}
        />
      </MemoryRouter>,
    )
    const activeBtn = view2.container.querySelector<HTMLButtonElement>('.chat-session-row-main')!
    // Modifier click falls through to onOpen
    fireEvent.click(activeBtn, { shiftKey: true })
    assert.deepEqual(opened, ['pop-inactive', 'pop-active'])
    assert.equal(view2.queryByTestId('sidebar-session-rename-input'), null)

    // Plain click enters inline rename without calling onOpen again
    fireEvent.click(activeBtn)
    assert.deepEqual(opened, ['pop-inactive', 'pop-active'])
    const input = view2.getByTestId('sidebar-session-rename-input') as HTMLInputElement
    assert.equal(input.className.includes('border-0'), true)
    assert.equal(input.className.includes('outline-none'), true)
    assert.equal(input.className.includes('biu-color-accent'), false)
    fireEvent.change(input, { target: { value: '弹层重命名' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    assert.deepEqual(renamed, [{ id: 'pop-active', title: '弹层重命名' }])
  })

  it('uses soft borderless styles for rename input and removes focus outline on row main', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../../../../web/sidebar.css'), 'utf8')
    assert.match(css, /\.sidebar-session-rename-input\s*\{[^}]*border:\s*0;[^}]*outline:\s*none;/s)
    assert.match(css, /\.sidebar-session-rename-input:focus,\s*\.sidebar-session-rename-input:focus-visible\s*\{[^}]*outline:\s*none;/s)
    assert.match(css, /\.chat-session-row-main:focus-visible[\s\S]*?outline:\s*none;/)
    assert.doesNotMatch(css, /sidebar-session-rename-input[\s\S]{0,200}biu-color-accent/)
  })
})
