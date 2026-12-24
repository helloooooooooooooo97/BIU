/** @vitest-environment jsdom */
import { useEffect, useState } from 'react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { bindSessionView, parseAppPath, type SessionListItem, type SessionViewService } from '@biu/web-session-view'
import type { SlotsService } from '@biu/web-slots'
import type { ProjectViewService } from '@biu/web-slots/project-view'
import { SessionRow, type SessionRowMainProps } from './chat-sidebar-session-row.tsx'
import { registerShellDataBridge } from './data-bridge.ts'
import { useShellChatTarget, useShellEventBridges } from './use-shell-workspace-sync.ts'
import { Workbench } from './workbench.tsx'
import {
  DEFAULT_CUSTOM_WORKBENCH_ID,
  createCustomWorkbench,
  selectCustomWorkbench,
  setWorkbenchMode,
} from './workbench-store.ts'

function makeFakeSessionView(initialAgentId: string | null = 'agent-a') {
  let state = {
    agentId: initialAgentId,
    sessions: [
      { id: 'agent-a', title: 'Agent A', updatedAt: 100 },
      { id: 'agent-b', title: 'Agent B', updatedAt: 200 },
    ],
    busyAgents: {},
    focusCallId: null as string | null,
    inspectorReady: true,
    sessionInspector: { tab: 'catalog', opened: ['catalog'] as string[] },
  }
  const loaded: string[] = []
  const listeners = new Set<() => void>()
  const svc = {
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    get: () => state,
    async load(id: string) {
      loaded.push(id)
      state = { ...state, agentId: id }
      for (const fn of listeners) fn()
    },
    async patchInspector() {},
    async refreshSessions() {},
    async refreshApprovals() {},
    setProjectMeta() {},
    clearInspectCall() {},
    ensureTrajectory() {},
    releaseTrajectory() {},
  }
  return {
    loaded,
    sessionView: svc as unknown as SessionViewService,
    useSessionView: bindSessionView(svc as unknown as SessionViewService),
  }
}

function makeFakeSlots(tabs: Array<{ id: string; label: string }>): SlotsService {
  const entries = tabs.map((tab) => ({
    id: tab.id,
    order: 0,
    Component: () => null,
    props: () => ({ tabId: tab.id, tabLabel: tab.label, repeatable: true, requiresSession: false }),
  }))
  return {
    subscribe: () => () => {},
    getVersion: () => 1,
    list: (slot: string) => (slot === 'workbench-tabs' ? entries : []),
  } as unknown as SlotsService
}

function makeFakeProjectView(): ProjectViewService {
  return {
    attachSession: async () => undefined,
    subscribe: () => () => {},
    get: () => ({ agentId: null, project: undefined }),
  } as unknown as ProjectViewService
}

function makeDbBridge() {
  let dbPaths: Record<string, string> = {}
  const listeners = new Set<() => void>()
  const unregister = registerShellDataBridge({
    getInspectorDbPath: (paneId?: string) => (paneId ? dbPaths[paneId] : undefined),
    snapshotInspectorDbPaths: () => ({ ...dbPaths }),
    restoreInspectorDbPaths: (next?: Record<string, string>) => {
      dbPaths = { ...(next ?? {}) }
      for (const fn of listeners) fn()
    },
    subscribeInspectorDbPath: (fn: () => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  })
  return {
    getDbPaths: () => ({ ...dbPaths }),
    cleanup: unregister,
  }
}

const rowMainProps: SessionRowMainProps = {
  draggable: false,
  onDragStart: () => undefined,
  className: 'chat-session-row-main',
  'data-dock-tip-at': 'e',
}

afterEach(() => {
  cleanup()
  localStorage.clear()
  window.history.replaceState(null, '', '/')
})

describe('chat-primary URL routing integration', () => {
  it('sidebar SessionRow link always updates pathname to /agents/<id> in independent and follow modes even when starting from /w/...', async () => {
    setWorkbenchMode('independent')
    window.history.replaceState(null, '', '/w/default/home')

    const itemA: SessionListItem = { id: 'agent-a', title: 'Alpha', eventCount: 1, updatedAt: 100 }
    const itemB: SessionListItem = { id: 'agent-b', title: 'Beta', eventCount: 1, updatedAt: 200 }

    function SidebarHarness() {
      const location = useLocation()
      return (
        <div>
          <div data-testid="loc">{`${location.pathname}${location.search}`}</div>
          <SessionRow
            item={itemA}
            active={location.pathname === '/agents/agent-a'}
            dancing={false}
            rowMainProps={rowMainProps}
            onPin={() => undefined}
          />
          <SessionRow
            item={itemB}
            active={location.pathname === '/agents/agent-b'}
            dancing={false}
            rowMainProps={rowMainProps}
            onPin={() => undefined}
          />
        </div>
      )
    }

    const view = render(
      <MemoryRouter initialEntries={['/w/default/home']}>
        <SidebarHarness />
      </MemoryRouter>,
    )

    fireEvent.click(view.getByText('Alpha'))
    expect(view.getByTestId('loc').textContent).toBe('/agents/agent-a')

    fireEvent.click(view.getByText('Beta'))
    expect(view.getByTestId('loc').textContent).toBe('/agents/agent-b')

    setWorkbenchMode('follow')
    fireEvent.click(view.getByText('Alpha'))
    expect(view.getByTestId('loc').textContent).toBe('/agents/agent-a')
  })

  it('biu:open-agent and biu:open-channel always update pathname regardless of workbench mode', async () => {
    setWorkbenchMode('independent')
    window.history.replaceState(null, '', '/agents/agent-a')

    const { sessionView } = makeFakeSessionView('agent-a')
    const projectView = makeFakeProjectView()

    function BridgeHarness() {
      const location = useLocation()
      const navigate = useNavigate()
      const appRoute = parseAppPath(location.pathname)
      const [, setCollapsed] = useState(false)
      const {
        setActiveChatTarget,
        routeAgentId,
        routeChannelId,
        targetAgentHref,
        activeAgentView,
      } = useShellChatTarget({
        appRoute,
        agentId: 'agent-a',
        firstAgentId: 'agent-a',
        locationSearch: location.search,
        sessionSource: sessionView,
        sessionView,
        navigate,
        applyChatCollapsed: setCollapsed,
      })

      useShellEventBridges({
        activeModule: 'agent',
        activeAgentView,
        routeChannelId,
        routeAgentId,
        agentId: 'agent-a',
        focusCallId: null,
        project: undefined,
        targetAgentHref,
        locationPathname: location.pathname,
        navigate,
        sessionView,
        projectView,
        applyChatCollapsed: setCollapsed,
        setActiveChatTarget,
      })

      useEffect(() => {
        window.history.replaceState(null, '', `${location.pathname}${location.search}`)
      }, [location.pathname, location.search])

      return <div data-testid="loc">{location.pathname}</div>
    }

    const view = render(
      <MemoryRouter initialEntries={['/agents/agent-a']}>
        <BridgeHarness />
      </MemoryRouter>,
    )

    act(() => {
      emitAppEvent('biu:open-agent', { agentId: 'agent-b' })
    })
    await waitFor(() => {
      expect(view.getByTestId('loc').textContent).toBe('/agents/agent-b')
    })

    act(() => {
      emitAppEvent('biu:open-channel', { channelId: 'ch-general' })
    })
    await waitFor(() => {
      expect(view.getByTestId('loc').textContent).toBe('/channels/ch-general')
    })

    // Explicit keepUrl: true is still honored when requested
    act(() => {
      emitAppEvent('biu:open-agent', { agentId: 'agent-a', keepUrl: true })
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(view.getByTestId('loc').textContent).toBe('/channels/ch-general')
  })

  it('operating workbench (open/close/mode/custom-wb/tabs) never hijacks /agents/:id, ?view=trajectory, or /channels/:id', async () => {
    const bridge = makeDbBridge()
    try {
      setWorkbenchMode('independent')
      const { sessionView, useSessionView } = makeFakeSessionView('agent-a')
      const slots = makeFakeSlots([
        { id: 'database:/pages', label: '页面' },
        { id: 'database:/comments', label: '评论' },
      ])
      const navs: Array<{ to: string; replace?: boolean }> = []

      function WorkbenchHarness({ initialPath }: { initialPath: string }) {
        const [open, setOpen] = useState(true)
        const [pathname, search = ''] = initialPath.split('?')
        return (
          <div>
            <button type="button" data-testid="toggle-open" onClick={() => setOpen((v) => !v)}>
              toggle
            </button>
            <Workbench
              open={open}
              width={640}
              onWidthChange={() => undefined}
              useSessionView={useSessionView}
              sessionView={sessionView}
              slots={slots}
              renderSlot={() => null}
              collections={[{ path: '/pages' }, { path: '/comments' }]}
              locationPathname={pathname}
              locationSearch={search ? `?${search}` : ''}
              primaryChatPathname={pathname}
              onNavigate={(to, opts) => navs.push({ to, replace: opts?.replace })}
            />
          </div>
        )
      }

      for (const initialPath of ['/agents/agent-a', '/agents/agent-a?view=trajectory', '/channels/ch-1', '/']) {
        navs.length = 0
        const view = render(<WorkbenchHarness initialPath={initialPath} />)

        act(() => {
          emitAppEvent('biu:workbench-tab', { tabId: 'database:/pages::1' })
          setWorkbenchMode('follow')
          setWorkbenchMode('independent')
          const wb = createCustomWorkbench({ name: 'Design', switchTo: true })
          selectCustomWorkbench(wb.id)
          selectCustomWorkbench(DEFAULT_CUSTOM_WORKBENCH_ID)
        })
        fireEvent.click(view.getByTestId('toggle-open'))
        fireEvent.click(view.getByTestId('toggle-open'))

        await act(async () => {
          await Promise.resolve()
        })
        expect(navs).toEqual([])
        view.unmount()
      }
    } finally {
      bridge.cleanup()
    }
  })

  it('direct and legacy links (/pages/<id>, /comments/<id>, /automations/<id>, /database/..., /w/default/..., /agents/:id/w/...) expand collapsed workbench, open target record, and smoothly normalize pathname', async () => {
    const bridge = makeDbBridge()
    try {
      const cases = [
        {
          initialUrl: '/pages/page-101',
          expectedDbPath: '/database/pages/record/page-101',
          expectedNormalized: '/agents/agent-a',
        },
        {
          initialUrl: '/comments/cmt-202',
          expectedDbPath: '/database/comments/record/cmt-202',
          expectedNormalized: '/agents/agent-a',
        },
        {
          initialUrl: '/automations/auto-303',
          expectedDbPath: '/database/automations/record/auto-303',
          expectedNormalized: '/agents/agent-a',
        },
        {
          initialUrl: '/database/pages/view/board/record/page-404',
          expectedDbPath: '/database/pages/view/board/record/page-404',
          expectedNormalized: '/agents/agent-a',
        },
        {
          initialUrl: '/w/default/pages/view/all/record/page-505',
          expectedDbPath: '/database/pages/view/all/record/page-505',
          expectedNormalized: '/agents/agent-a',
        },
        {
          initialUrl: '/agents/agent-b/w/pages/record/page-606?view=trajectory',
          expectedDbPath: '/database/pages/record/page-606',
          expectedNormalized: '/agents/agent-b?view=trajectory',
        },
      ]

      for (const tc of cases) {
        localStorage.clear()
        setWorkbenchMode('follow')
        const { sessionView, useSessionView } = makeFakeSessionView('agent-a')
        const slots = makeFakeSlots([
          { id: 'database:/pages', label: '页面' },
          { id: 'database:/comments', label: '评论' },
          { id: 'database:/automations', label: '自动化' },
        ])
        let openEvents = 0
        const offOpen = onAppEvent('biu:workbench-open', () => {
          openEvents += 1
        })

        function DeepLinkHarness() {
          const location = useLocation()
          const navigate = useNavigate()
          const [open, setOpen] = useState(false)
          useEffect(() => {
            return onAppEvent('biu:workbench-open', () => setOpen(true))
          }, [])
          return (
            <div>
              <div data-testid="loc">{`${location.pathname}${location.search}`}</div>
              <div data-testid="wb-open">{open ? 'open' : 'closed'}</div>
              <Workbench
                open={open}
                width={640}
                onWidthChange={() => undefined}
                useSessionView={useSessionView}
                sessionView={sessionView}
                slots={slots}
                renderSlot={() => null}
                collections={[{ path: '/pages' }, { path: '/comments' }, { path: '/automations' }]}
                locationPathname={location.pathname}
                locationSearch={location.search}
                primaryChatPathname="/agents/agent-a"
                onNavigate={(to, opts) => navigate(to, opts)}
              />
            </div>
          )
        }

        const view = render(
          <MemoryRouter initialEntries={[tc.initialUrl]}>
            <DeepLinkHarness />
          </MemoryRouter>,
        )

        await waitFor(() => {
          expect(view.getByTestId('wb-open').textContent).toBe('open')
          expect(Object.values(bridge.getDbPaths())).toContain(tc.expectedDbPath)
          expect(view.getByTestId('loc').textContent).toBe(tc.expectedNormalized)
        })
        expect(openEvents).toBeGreaterThanOrEqual(1)

        offOpen()
        view.unmount()
      }
    } finally {
      bridge.cleanup()
    }
  })

  it('auth (/login, /register) and share (/share/...) routes neither auto-open workbench nor mutate URL', async () => {
    const bridge = makeDbBridge()
    try {
      for (const route of ['/login', '/register', '/share/tok-abc', '/share/tok-abc/r/p1']) {
        const { sessionView, useSessionView } = makeFakeSessionView('agent-a')
        const slots = makeFakeSlots([{ id: 'database:/pages', label: '页面' }])
        let openEvents = 0
        const navs: string[] = []
        const offOpen = onAppEvent('biu:workbench-open', () => {
          openEvents += 1
        })

        const view = render(
          <Workbench
            open={false}
            width={640}
            onWidthChange={() => undefined}
            useSessionView={useSessionView}
            sessionView={sessionView}
            slots={slots}
            renderSlot={() => null}
            collections={[{ path: '/pages' }]}
            locationPathname={route}
            primaryChatPathname="/agents/agent-a"
            onNavigate={(to) => navs.push(to)}
          />,
        )

        await act(async () => {
          await Promise.resolve()
        })
        expect(openEvents).toBe(0)
        expect(navs).toEqual([])
        offOpen()
        view.unmount()
      }
    } finally {
      bridge.cleanup()
    }
  })
})
