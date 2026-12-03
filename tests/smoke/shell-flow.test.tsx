/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { Suspense, useState } from 'react'
import { fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { AuthGate } from '../../packages/web-app-shell/src/web/shell-auth-gate.tsx'
import { ShellSearchPanel } from '../../packages/web-app-shell/src/web/shell-search.tsx'
import {
  ShellSettingsMcp,
  ShellSettingsNav,
  ShellSettingsOtherPane,
  ShellSettingsShortcuts,
} from '../../packages/web-app-shell/src/web/shell-settings-panes.tsx'
import {
  resetAccountMeGet,
  writeAccountToken,
} from '../../packages/web-app-shell/src/web/shell-account-api.ts'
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

function SettingsSmokeHarness() {
  const [tab, setTab] = useState('account')
  return (
    <div data-testid="settings-smoke-root">
      <ShellSettingsNav
        settingsTab={tab}
        onSelectTab={setTab}
        workspaceLocation="cloud"
        isSuperAdmin={false}
      />
      <div data-testid="settings-smoke-pane">
        <Suspense fallback={<div data-testid="settings-loading">Loading…</div>}>
          {tab === 'mcp' ? (
            <ShellSettingsMcp />
          ) : tab === 'shortcuts' ? (
            <ShellSettingsShortcuts />
          ) : (
            <ShellSettingsOtherPane
              settingsTab={tab}
              workspaceLocation="cloud"
              isSuperAdmin={false}
            />
          )}
        </Suspense>
      </div>
    </div>
  )
}

describe('App Shell Auth Gate, Search & Settings end-to-end smoke flow', () => {
  let guard: SmokeRuntimeGuard
  let fetchMock: SmokeFetchMock

  beforeEach(() => {
    installJsdomPolyfills()
    resetAccountMeGet()
    window.history.replaceState({}, '', '/')
    guard = createSmokeRuntimeGuard()
    fetchMock = installFetchMock((req) => {
      if (req.pathname === '/api/db/list') {
        const path = req.searchParams.get('path') ?? ''
        const q = (req.searchParams.get('q') ?? '').trim().toLowerCase()
        const catalog: Record<string, Array<Record<string, unknown>>> = {
          '/pages': [
            { id: 'page-roadmap', title: 'Q4 Launch Roadmap', updatedAt: 1_735_000_005_000 },
            { id: 'page-notes', title: 'Weekly Sync Notes', updatedAt: 1_735_000_001_000 },
          ],
          '/views': [
            { id: 'view-tasks', title: 'Active Tasks View', tablePath: '/pages', viewId: 'v1', updatedAt: 1_735_000_004_000 },
          ],
          '/plugins': [
            { id: 'plug-editor', title: 'Rich Page Editor', enabled: true, updatedAt: 1_735_000_003_000 },
          ],
          '/tags': [
            { id: 'tag-urgent', title: 'Urgent', updatedAt: 1_735_000_002_000 },
          ],
          '/workspace-members': [
            { id: 'mem-alice', name: 'Alice Chen', updatedAt: 1_735_000_002_500 },
          ],
        }
        const rows = (catalog[path] ?? []).filter((row) => {
          if (!q) return true
          return String(row.title ?? row.name ?? row.id ?? '').toLowerCase().includes(q)
        })
        return jsonResponse({ items: rows, total: rows.length, schema: { actions: [] } })
      }
      if (req.pathname === '/api/channels/search') {
        return jsonResponse({ hits: [] })
      }
      if (req.pathname === '/api/account/me') {
        return jsonResponse({
          id: 'acct-alice',
          name: 'Alice Chen',
          email: 'alice@example.com',
          avatar: '',
          online: true,
          isSuperAdmin: false,
        })
      }
      if (req.pathname === '/api/account/workspace-profile') {
        return jsonResponse({
          workspaceId: 'ws-smoke',
          accountId: 'acct-alice',
          name: 'Alice Chen',
          email: 'alice@example.com',
          workspaceName: 'Smoke Cloud Space',
          dataLocation: 'cloud',
        })
      }
      if (req.pathname === '/api/account/workspaces') {
        return jsonResponse({
          workspaces: [
            { id: 'ws-smoke', name: 'Smoke Cloud Space', location: 'cloud', role: 'owner', active: true },
          ],
          cloudConnected: true,
          cloudUnavailable: false,
        })
      }
      if (req.pathname === '/api/account/active') {
        return jsonResponse({ workspaceId: 'ws-smoke', location: 'cloud' })
      }
      if (req.pathname === '/api/account/members') {
        return jsonResponse({
          members: [
            { accountId: 'acct-alice', name: 'Alice Chen', email: 'alice@example.com', role: 'owner' },
          ],
          invites: [],
          guestInvites: [],
          myRole: 'owner',
        })
      }
      if (req.pathname === '/api/account/presence') {
        return jsonResponse({ online: ['acct-alice'] })
      }
      if (req.pathname === '/api/account/permissions') {
        return jsonResponse({
          workspaceId: 'ws-smoke',
          myRole: 'owner',
          canEdit: true,
          policy: {},
        })
      }
      if (req.pathname === '/api/account/cloud/status') {
        return jsonResponse({ connected: false, accounts: [] })
      }
      if (req.pathname === '/api/mcp/info') {
        return jsonResponse({
          endpoint: 'http://localhost:3141/mcp',
          token: 'smoke-mcp-token',
          enabled: true,
        })
      }
      return jsonResponse({})
    })
  })

  afterEach(() => {
    cleanupSmokeDom()
    writeAccountToken('')
    resetAccountMeGet()
    window.history.replaceState({}, '', '/')
    fetchMock.restore()
    guard.dispose()
  })

  test('ShellSearchPanel handles query typing, scope filtering, and keyboard navigation cleanly', async () => {
    const onClose = vi.fn()
    const view = renderSmoke(
      <MemoryRouter initialEntries={['/']}>
        <ShellSearchPanel
          sessions={[
            { id: 'sess-ops', title: 'Ops Release Agent', updatedAt: 1_735_000_006_000 },
            { id: 'sess-qa', title: 'QA Triage Agent', updatedAt: 1_735_000_002_000 },
          ]}
          onClose={onClose}
        />
      </MemoryRouter>,
      'shell-search-smoke',
    )

    // 1. Initial recent results hydrate from local sessions + mocked /api/db/list
    await waitFor(() => {
      expect(view.getByText('Ops Release Agent')).toBeTruthy()
      expect(view.getByText('Q4 Launch Roadmap')).toBeTruthy()
    })

    // 2. Scope filtering to 页面 shows only pages
    const pageScopeBtn = view.getByRole('button', { name: '页面' })
    fireEvent.click(pageScopeBtn)
    await waitFor(() => {
      expect(view.getByText('Q4 Launch Roadmap')).toBeTruthy()
      expect(view.queryByText('Ops Release Agent')).toBeNull()
    })

    // 3. Switch back to 全部 and type a query
    fireEvent.click(view.getByRole('button', { name: '全部' }))
    const input = view.getByTestId('shell-search-input')
    fireEvent.change(input, { target: { value: 'Launch' } })

    await waitFor(() => {
      expect(view.getByText('Q4 Launch Roadmap')).toBeTruthy()
    })

    // 4. Keyboard navigation: ArrowDown -> ArrowUp -> Escape closes panel
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)

    guard.assertHealthy('shell-search-flow')
  })

  test('AuthGate renders login experience when unauthenticated and passes children through when authenticated', async () => {
    window.history.replaceState({}, '', '/login')
    writeAccountToken('')

    const view = renderSmoke(
      <AuthGate>
        <div data-testid="protected-app-shell">Protected Workspace</div>
      </AuthGate>,
      'shell-auth-gate-smoke',
    )

    // Unauthenticated on /login -> lazy MarketingSite login view renders, protected shell is hidden
    await waitFor(() => {
      expect(view.queryByTestId('protected-app-shell')).toBeNull()
      const hasPasswordOrAuth =
        view.container.querySelector('input[type="password"]') !== null ||
        view.container.querySelector('form') !== null ||
        view.container.textContent?.includes('登录')
      expect(hasPasswordOrAuth).toBe(true)
    })

    // Now simulate authenticated token -> AuthGate renders children cleanly
    writeAccountToken('smoke-valid-token')
    await waitFor(() => {
      expect(view.getByTestId('protected-app-shell')).toBeTruthy()
    })

    guard.assertHealthy('shell-auth-gate-flow')
  })

  test('lazy ShellSettingsPanes switches across Account, Collab (Workspace/Members/Permissions), and Tools (Appearance/MCP/Shortcuts) without crashes', async () => {
    writeAccountToken('smoke-settings-token')

    const view = renderSmoke(<SettingsSmokeHarness />, 'shell-settings-smoke')

    // 1. Default Account tab loads lazy ShellSettingsAccount
    await waitFor(
      () => {
        expect(view.queryByTestId('settings-loading')).toBeNull()
        expect(view.getByTestId('settings-smoke-pane').textContent?.trim().length).toBeGreaterThan(0)
      },
      { timeout: 10_000 },
    )

    // 2. Switch across tabs covering Account, Collab, and Tools lazy bundles
    const tabLabels = ['安全', '空间', '成员', '权限', '样式', 'MCP', '快捷键', '账户']
    for (const label of tabLabels) {
      const btn = view.getByRole('button', { name: label })
      fireEvent.click(btn)
      await waitFor(
        () => {
          expect(view.queryByTestId('settings-loading')).toBeNull()
          expect(view.getByTestId('settings-smoke-pane').textContent?.trim().length).toBeGreaterThan(0)
        },
        { timeout: 10_000 },
      )
    }

    guard.assertHealthy('shell-settings-panes-flow')
  }, 20_000)
})
