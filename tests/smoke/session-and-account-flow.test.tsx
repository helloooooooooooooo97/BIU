/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { Context } from 'cordis'
import { ApiHttpError } from '@biu/web-client/api-client'
import { resetWorkspaceClientCaches } from '@biu/web-client/cache'
import { callApi } from '@biu/web-client/typed-api'
import { ACCOUNT_CONTRACTS, SESSION_CONTRACTS } from '@biu/types/api-contracts'
import * as sessionViewPlugin from '@biu/web-session-view'
import {
  SessionViewService,
  bindSessionView,
  resetSessionsListGet,
  type SessionListItem,
} from '@biu/web-session-view'
import { ChatSidebar } from '../../packages/web-app-shell/src/web/chat-sidebar.tsx'
import { AuthGate } from '../../packages/web-app-shell/src/web/shell-auth-gate.tsx'
import { ShellWorkspaceSwitcher } from '../../packages/web-app-shell/src/web/shell-workspace-switcher.tsx'
import {
  readAccountToken,
  resetAccountMeGet,
  writeAccountToken,
} from '../../packages/web-app-shell/src/web/shell-account-api.ts'
import { resetWorkbenchStoreForTests } from '../../packages/web-app-shell/src/web/workbench-store.ts'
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

const NOW = 1_735_000_000_000

function makeInitialSessions(): SessionListItem[] {
  return [
    {
      id: 'sess-alpha',
      title: 'Release Coordinator',
      eventCount: 2,
      updatedAt: NOW - 1_000,
      pinned: true,
    },
    {
      id: 'sess-beta',
      title: 'Incident Triage Bot',
      eventCount: 2,
      updatedAt: NOW - 5_000,
      pinned: false,
    },
  ]
}

describe('Session list, Workspace Switcher & Account resilience end-to-end smoke flow', () => {
  let guard: SmokeRuntimeGuard
  let fetchMock: SmokeFetchMock | null = null
  let disposeScope: (() => void) | null = null
  let origClientHeight: PropertyDescriptor | undefined
  let origOffsetHeight: PropertyDescriptor | undefined
  let origOffsetWidth: PropertyDescriptor | undefined

  beforeEach(() => {
    installJsdomPolyfills()
    vi.stubGlobal(
      'ResizeObserver',
      class {
        cb: ResizeObserverCallback
        constructor(cb: ResizeObserverCallback) {
          this.cb = cb
        }
        observe(el: Element) {
          const rect = el.getBoundingClientRect()
          this.cb(
            [{ target: el, contentRect: rect } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          )
        }
        unobserve() {}
        disconnect() {}
      },
    )
    origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')
    origOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')
    const heightDesc: PropertyDescriptor = {
      configurable: true,
      get(this: HTMLElement) {
        return this.getAttribute('data-chat-scroll') != null ? 400 : 33
      },
    }
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', heightDesc)
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', heightDesc)
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get() {
        return 240
      },
    })
    resetWorkspaceClientCaches()
    resetSessionsListGet()
    resetAccountMeGet()
    resetWorkbenchStoreForTests()
    window.history.replaceState({}, '', '/')
    guard = createSmokeRuntimeGuard()
  })

  afterEach(() => {
    cleanupSmokeDom()
    if (disposeScope) {
      disposeScope()
      disposeScope = null
    }
    vi.unstubAllGlobals()
    if (origClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
    if (origOffsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetHeight)
    if (origOffsetWidth) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', origOffsetWidth)
    writeAccountToken('')
    resetWorkspaceClientCaches()
    resetSessionsListGet()
    resetAccountMeGet()
    resetWorkbenchStoreForTests()
    window.history.replaceState({}, '', '/')
    fetchMock?.restore()
    fetchMock = null
    guard.dispose()
  })

  test('happy path: hydrates sessions & workspaces, switches selection, and validates SESSION_CONTRACTS & ACCOUNT_CONTRACTS', async () => {
    const sessions = makeInitialSessions()
    let activeWorkspaceId = 'ws-main'
    const pinnedSet = new Set<string>(['sess-alpha'])

    fetchMock = installFetchMock((req) => {
      if (req.pathname === '/api/agents' && req.method === 'GET') {
        return jsonResponse({
          sessions: sessions.map((item) => ({ ...item, pinned: pinnedSet.has(item.id) })),
        })
      }
      if (req.pathname === '/api/agents' && req.method === 'POST') {
        const created: SessionListItem = {
          id: 'sess-created',
          title: 'Fresh Smoke Session',
          eventCount: 0,
          updatedAt: NOW + 1_000,
        }
        sessions.unshift(created)
        return jsonResponse({ id: created.id })
      }
      if (
        req.method === 'GET' &&
        (/^\/api\/agents\/[^/]+$/.test(req.pathname) ||
          (req.pathname.startsWith('/api/agents/') && req.pathname.endsWith('/events')))
      ) {
        const id = req.pathname.split('/')[3] ?? 'sess-alpha'
        return jsonResponse({
          id,
          events: [
            { seq: 1, ts: NOW - 2_000, type: 'user/message', text: `Prompt for ${id}` },
            { seq: 2, ts: NOW - 1_500, type: 'assistant/message', text: `Reply from ${id}` },
          ],
          hasMore: false,
          totalTurns: 1,
        })
      }
      if (req.pathname.startsWith('/api/agents/') && req.pathname.endsWith('/inbox') && req.method === 'GET') {
        return jsonResponse({ inbox: [] })
      }
      if (req.pathname.startsWith('/api/agents/') && req.pathname.endsWith('/pin') && req.method === 'POST') {
        const id = req.pathname.split('/')[3] ?? ''
        const body = (req.bodyJson ?? {}) as { pinned?: boolean }
        if (body.pinned) pinnedSet.add(id)
        else pinnedSet.delete(id)
        return jsonResponse({ id, pinned: Boolean(body.pinned), pinnedAgents: [...pinnedSet] })
      }
      if (req.pathname === '/api/approvals' && req.method === 'GET') {
        return jsonResponse({ mode: 'auto', pending: [] })
      }
      if (req.pathname === '/api/account/me' && req.method === 'GET') {
        return jsonResponse({
          id: 'acct-smoke',
          name: 'Smoke Operator',
          email: 'ops@example.com',
          avatar: '',
          online: true,
          isSuperAdmin: false,
        })
      }
      if (req.pathname === '/api/account/workspaces' && req.method === 'GET') {
        return jsonResponse({
          workspaces: [
            { id: 'ws-main', name: 'Primary Cloud Space', location: 'cloud', role: 'owner' },
            { id: 'ws-lab', name: 'Local R&D Lab', location: 'device', role: 'admin' },
          ],
          cloudConnected: true,
          cloudUnavailable: false,
        })
      }
      if (req.pathname === '/api/account/active' && req.method === 'GET') {
        return jsonResponse({
          workspaceId: activeWorkspaceId,
          location: activeWorkspaceId === 'ws-main' ? 'cloud' : 'device',
        })
      }
      if (req.pathname === '/api/account/active' && req.method === 'POST') {
        const body = (req.bodyJson ?? {}) as { workspaceId?: string }
        activeWorkspaceId = body.workspaceId || activeWorkspaceId
        return jsonResponse({
          workspaceId: activeWorkspaceId,
          location: activeWorkspaceId === 'ws-main' ? 'cloud' : 'device',
        })
      }
      if (req.pathname === '/api/account/cloud' && req.method === 'GET') {
        return jsonResponse({ connected: true, accounts: [] })
      }
      if (req.pathname === '/api/account/workspace-profile' && req.method === 'GET') {
        return jsonResponse({
          workspaceId: activeWorkspaceId,
          accountId: 'acct-smoke',
          name: 'Smoke Operator',
          email: 'ops@example.com',
          workspaceName: 'Primary Cloud Space',
          dataLocation: 'cloud',
        })
      }
      if (req.pathname === '/api/account/members' || req.pathname === '/api/workspace/members') {
        return jsonResponse({
          members: [{ id: 'acct-smoke', accountId: 'acct-smoke', name: 'Smoke Operator', role: 'owner' }],
        })
      }
      if (req.pathname === '/api/account/logout') {
        return jsonResponse({ ok: true })
      }
      if (req.pathname === '/api/db/list') {
        return jsonResponse({ items: [], total: 0, schema: { actions: [] } })
      }
      return jsonResponse({})
    })

    writeAccountToken('smoke-valid-token')
    const ctx = new Context()
    const scope = ctx.plugin(sessionViewPlugin)
    await scope
    disposeScope = () => scope.dispose()
    const sessionView = ctx.sessionView as SessionViewService
    const useSessionView = bindSessionView(sessionView)
    const onWorkspaceSettings = vi.fn()

    const view = renderSmoke(
      <MemoryRouter initialEntries={['/agents/sess-alpha']}>
        <div data-testid="session-account-shell">
          <ShellWorkspaceSwitcher onWorkspaceSettings={onWorkspaceSettings} />
          <ChatSidebar
            routeSessionId="sess-alpha"
            useSessionView={useSessionView}
            sessionView={sessionView}
            popoverClose={() => undefined}
          />
        </div>
      </MemoryRouter>,
      'session-account-happy-smoke',
    )

    // 1. Wait for workspace switcher to hydrate workspaces and display active workspace
    await waitFor(() => {
      const switcher = view.getByTestId('shell-workspace-switcher')
      expect(switcher.textContent).toContain('Primary Cloud Space')
    })

    // 2. Open workspace menu and verify both workspaces + roles render cleanly
    fireEvent.click(view.getByTestId('shell-workspace-switcher'))
    await waitFor(() => {
      const menu = view.getByTestId('shell-workspace-menu')
      expect(menu.textContent).toContain('Primary Cloud Space')
      expect(menu.textContent).toContain('Local R&D Lab')
      const radios = menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')
      expect(radios.length).toBe(2)
      expect(radios[0]!.getAttribute('aria-checked')).toBe('true')
      expect(radios[1]!.getAttribute('aria-checked')).toBe('false')
    })

    // 3. Trigger workspace settings callback from switcher menu
    fireEvent.click(view.getByRole('menuitem', { name: '空间设置' }))
    expect(onWorkspaceSettings).toHaveBeenCalledTimes(1)

    // 4. Wait for SessionViewService to hydrate sessions and verify ChatSidebar renders session rows
    await waitFor(() => {
      expect(sessionView.get().sessions.length).toBe(2)
      expect(view.container.textContent).toContain('Release Coordinator')
      expect(view.container.textContent).toContain('Incident Triage Bot')
    })

    // 5. Switch session selection via real SessionViewService.load and verify state updates cleanly
    await act(async () => {
      await sessionView.load('sess-beta', { view: 'chat', wait: true })
    })
    expect(sessionView.get().sessionId).toBe('sess-beta')
    expect(sessionView.get().nodes.length).toBeGreaterThan(0)

    // Switch back to sess-alpha via clicking row in ChatSidebar popover
    const alphaBtn = view.container.querySelector<HTMLButtonElement>(
      'button.chat-session-row-main[data-dock-tip="Release Coordinator"]',
    )
    expect(alphaBtn).toBeTruthy()
    fireEvent.click(alphaBtn!)
    await waitFor(() => {
      expect(sessionView.get().sessionId).toBe('sess-alpha')
    })

    // 6. Validate typed SESSION_CONTRACTS & ACCOUNT_CONTRACTS end-to-end against mocked fetch
    const listedSessions = await callApi(SESSION_CONTRACTS.list, { validateResponse: true })
    expect(listedSessions.sessions?.length).toBe(2)

    const createdSession = await callApi(SESSION_CONTRACTS.create, {
      body: {},
      validateRequest: true,
      validateResponse: true,
    })
    expect(createdSession.id).toBe('sess-created')

    const pinRes = await callApi(SESSION_CONTRACTS.pin, {
      params: { id: 'sess-beta' },
      body: { pinned: true },
      validateRequest: true,
      validateResponse: true,
    })
    expect(pinRes.pinned).toBe(true)

    const me = await callApi(ACCOUNT_CONTRACTS.me, { validateResponse: true })
    expect(me.id).toBe('acct-smoke')
    expect(me.online).toBe(true)

    const wsList = await callApi(ACCOUNT_CONTRACTS.listWorkspaces, { validateResponse: true })
    expect(wsList.workspaces).toHaveLength(2)

    const switchedWs = await callApi(ACCOUNT_CONTRACTS.setActiveWorkspace, {
      body: { workspaceId: 'ws-lab' },
      validateRequest: true,
      validateResponse: true,
    })
    expect(switchedWs.workspaceId).toBe('ws-lab')
    expect(switchedWs.location).toBe('device')

    guard.assertHealthy('session-and-account-happy-path')
  })

  test('resilience path: handles 500 server errors and network failures gracefully without uncaught rejections or white-screen crashes', async () => {
    let mode: '500' | 'network' = '500'

    fetchMock = installFetchMock((req) => {
      if (req.pathname === '/api/account/logout') {
        return jsonResponse({ ok: true })
      }
      if (mode === 'network') {
        return Promise.reject(new TypeError('Failed to fetch'))
      }
      return jsonResponse({ error: 'Upstream service temporarily unavailable' }, 500)
    })

    writeAccountToken('smoke-resilience-token')
    const ctx = new Context()
    const scope = ctx.plugin(sessionViewPlugin)
    await scope
    disposeScope = () => scope.dispose()
    const sessionView = ctx.sessionView as SessionViewService
    const useSessionView = bindSessionView(sessionView)

    const view = renderSmoke(
      <MemoryRouter initialEntries={['/']}>
        <AuthGate>
          <div data-testid="resilient-app-shell">
            <ShellWorkspaceSwitcher />
            <ChatSidebar
              routeSessionId={null}
              useSessionView={useSessionView}
              sessionView={sessionView}
            />
          </div>
        </AuthGate>
      </MemoryRouter>,
      'session-account-500-smoke',
    )

    // 1. Under HTTP 500: AuthGate keeps token (does not kick out on transient 5xx) and shell stays mounted
    await waitFor(() => {
      expect(view.getByTestId('resilient-app-shell')).toBeTruthy()
      expect(fetchMock!.requests.some((r) => r.pathname === '/api/account/me')).toBe(true)
      expect(fetchMock!.requests.some((r) => r.pathname === '/api/agents')).toBe(true)
    })
    expect(readAccountToken()).toBe('smoke-resilience-token')

    // Direct contract calls reject cleanly with typed ApiHttpError(500)
    await expect(callApi(SESSION_CONTRACTS.list)).rejects.toMatchObject({
      status: 500,
    })
    await expect(callApi(ACCOUNT_CONTRACTS.listWorkspaces)).rejects.toBeInstanceOf(ApiHttpError)

    // SessionViewService.load / refreshSessions absorb 500 without throwing unhandled rejections
    await act(async () => {
      await sessionView.refreshSessions({ refresh: true })
      await sessionView.load('sess-nonexistent', { view: 'chat', wait: true })
    })
    expect(view.getByTestId('resilient-app-shell')).toBeTruthy()

    // 2. Under hard network failure (TypeError: Failed to fetch): stays alive with 0 uncaught rejections
    mode = 'network'
    resetSessionsListGet()
    resetAccountMeGet()
    await act(async () => {
      await sessionView.refreshSessions({ refresh: true })
    })
    await expect(callApi(SESSION_CONTRACTS.list)).rejects.toBeInstanceOf(TypeError)
    expect(view.getByTestId('resilient-app-shell')).toBeTruthy()

    guard.assertHealthy('session-and-account-500-and-network-resilience')
  })

  test('resilience path: handles 401 unauthorized cleanly by clearing stale token and showing login UI without crashing', async () => {
    fetchMock = installFetchMock((req) => {
      if (req.pathname === '/api/account/logout') {
        return jsonResponse({ ok: true })
      }
      if (req.pathname === '/api/account/me') {
        return jsonResponse({ error: '登录已失效' }, 401)
      }
      if (req.pathname === '/api/agents') {
        return jsonResponse({ error: 'Unauthorized' }, 401)
      }
      return jsonResponse({ error: 'Unauthorized' }, 401)
    })

    window.history.replaceState({}, '', '/login')
    writeAccountToken('smoke-expired-token')

    const view = renderSmoke(
      <AuthGate>
        <div data-testid="protected-workspace-pane">Protected Workspace</div>
      </AuthGate>,
      'session-account-401-smoke',
    )

    // 1. AuthGate detects 401 -> clears stale token -> gracefully falls back to login experience
    await waitFor(() => {
      expect(readAccountToken()).toBe('')
      expect(view.queryByTestId('protected-workspace-pane')).toBeNull()
      const hasLoginExperience =
        view.container.querySelector('input[type="password"]') !== null ||
        view.container.querySelector('form') !== null ||
        (view.container.textContent?.includes('登录') ?? false)
      expect(hasLoginExperience).toBe(true)
    })

    // 2. Direct contract calls reject cleanly with typed ApiHttpError(401)
    await expect(callApi(ACCOUNT_CONTRACTS.me)).rejects.toMatchObject({ status: 401 })
    await expect(callApi(SESSION_CONTRACTS.list)).rejects.toMatchObject({ status: 401 })

    guard.assertHealthy('session-and-account-401-resilience')
  })
})
