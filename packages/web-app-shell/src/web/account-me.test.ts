import { test } from 'vitest'
import assert from 'node:assert/strict'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { createElement } from 'react'
import { getAccountMe, resetAccountMeGet, ShellWorkspaceSwitcher } from './shell-chrome.tsx'
import { ensureShellAccountStore, refreshShellAccountStore, useShellAccountStore } from './shell-account-api.ts'

test('getAccountMe shares one in-flight GET', async () => {
  resetAccountMeGet()
  let hits = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    hits += 1
    await new Promise((resolve) => setTimeout(resolve, 20))
    return new Response(JSON.stringify({ email: 'ada@example.com', name: 'Ada', online: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const [a, b] = await Promise.all([getAccountMe('tok'), getAccountMe('tok')])
    assert.equal(hits, 1)
    assert.equal(a.email, 'ada@example.com')
    assert.equal(b.name, 'Ada')
  } finally {
    globalThis.fetch = originalFetch
    resetAccountMeGet()
  }
})

test('shared zustand shellAccountStore deduplicates concurrent workspaces/active/me fetches across consumers', async () => {
  resetAccountMeGet()
  localStorage.setItem('biu.account.token', 'tok_shared')
  const counts = new Map<string, number>()
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    counts.set(url, (counts.get(url) ?? 0) + 1)
    await new Promise((resolve) => setTimeout(resolve, 15))
    if (url.endsWith('/api/account/workspaces')) {
      return new Response(
        JSON.stringify({
          workspaces: [
            { id: 'ws_1', name: 'Workspace One', role: 'owner', location: 'device' },
            { id: 'ws_2', name: 'Workspace Two', role: 'admin', location: 'cloud' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.endsWith('/api/account/active')) {
      return new Response(JSON.stringify({ workspaceId: 'ws_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.endsWith('/api/account/me')) {
      return new Response(JSON.stringify({ id: 'u1', name: 'Ada', email: 'ada@example.com', online: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ accounts: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  try {
    // Simulate ShellWorkspaceSwitcher + DataSidebar + useActiveWorkspaceLocation all requesting at once
    await Promise.all([
      ensureShellAccountStore({ includeCloud: true }),
      ensureShellAccountStore(),
      ensureShellAccountStore(),
    ])
    assert.equal(counts.get('/api/account/workspaces'), 1)
    assert.equal(counts.get('/api/account/active'), 1)
    assert.equal(counts.get('/api/account/me'), 1)
    assert.equal(useShellAccountStore.getState().activeWorkspaceId, 'ws_1')
    assert.equal(useShellAccountStore.getState().workspaces.length, 2)
  } finally {
    globalThis.fetch = originalFetch
    localStorage.removeItem('biu.account.token')
    sessionStorage.clear()
    resetAccountMeGet()
  }
})

test('ShellWorkspaceSwitcher performs in-app hot workspace switch via React Router without window.location.assign', async () => {
  resetAccountMeGet()
  localStorage.clear()
  sessionStorage.clear()
  localStorage.setItem('biu.account.token', 'tok_hot')
  const originalFetch = globalThis.fetch
  const switchEvents: unknown[] = []
  const onSwitch = (e: Event) => switchEvents.push((e as CustomEvent).detail)
  window.addEventListener('biu:workspace-switch', onSwitch)

  function PathProbe() {
    const loc = useLocation()
    return createElement('div', { 'data-testid': 'router-path' }, loc.pathname)
  }

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const okJson = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    if (url.endsWith('/api/account/me')) return okJson({ id: 'u1', name: 'Ada', email: 'ada@example.com' })
    if (url.endsWith('/api/account/workspaces')) {
      return okJson({
        workspaces: [
          { id: 'ws_1', name: '空间一', role: 'owner', location: 'device' },
          { id: 'ws_2', name: '空间二', role: 'owner', location: 'device' },
        ],
      })
    }
    if (url.endsWith('/api/account/active') && method === 'GET') return okJson({ workspaceId: 'ws_1' })
    if (url.endsWith('/api/account/active') && method === 'POST') return okJson({ workspaceId: 'ws_2' })
    if (url.startsWith('/api/account/cloud/endpoint')) {
      return okJson({ mode: 'local', origin: '', workspaceId: 'ws_2' })
    }
    if (url.endsWith('/api/agents')) return okJson({ sessions: [{ id: 'ses_hot_2', updatedAt: 50 }] })
    return okJson({ accounts: [] })
  }) as typeof fetch

  try {
    render(
      createElement(
        MemoryRouter,
        { initialEntries: ['/agents/ses_1'] },
        createElement(ShellWorkspaceSwitcher),
        createElement(PathProbe),
      ),
    )
    fireEvent.click(await screen.findByTestId('shell-workspace-switcher'))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /空间二/ }))

    await waitFor(() => {
      assert.equal(screen.getByTestId('router-path').textContent, '/agents/ses_hot_2')
    })
    assert.equal(switchEvents.length, 1)
    assert.equal((switchEvents[0] as { workspaceId?: string }).workspaceId, 'ws_2')
    assert.equal(useShellAccountStore.getState().activeWorkspaceId, 'ws_2')
  } finally {
    cleanup()
    window.removeEventListener('biu:workspace-switch', onSwitch)
    globalThis.fetch = originalFetch
    localStorage.clear()
    sessionStorage.clear()
    resetAccountMeGet()
  }
})

test('refreshShellAccountStore runs /api/account/cloud and /api/account/workspaces in parallel and hydrates active/me progressively', async () => {
  resetAccountMeGet()
  localStorage.clear()
  sessionStorage.clear()
  localStorage.setItem('biu.account.token', 'tok_parallel')
  const originalFetch = globalThis.fetch
  const started: string[] = []
  const gates: { workspaces?: () => void; cloud?: () => void } = {}

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    started.push(url)
    const okJson = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    if (url.endsWith('/api/account/workspaces')) {
      await new Promise<void>((resolve) => {
        gates.workspaces = resolve
      })
      return okJson({ workspaces: [{ id: 'ws_1', name: 'Main', role: 'owner', location: 'cloud' }] })
    }
    if (url.endsWith('/api/account/cloud')) {
      await new Promise<void>((resolve) => {
        gates.cloud = resolve
      })
      return okJson({ accounts: [{ id: 'remote_1', name: 'Remote Ada', active: true }] })
    }
    if (url.endsWith('/api/account/active')) {
      return okJson({ workspaceId: 'ws_1', location: 'cloud' })
    }
    if (url.endsWith('/api/account/me')) {
      return okJson({ id: 'u1', name: 'Ada', email: 'ada@example.com', online: false })
    }
    return okJson({})
  }) as typeof fetch

  try {
    const inflight = refreshShellAccountStore({ token: 'tok_parallel', includeCloud: true })
    // Wait a tick for parallel fetches and fast active/me responses to settle
    await new Promise((resolve) => setTimeout(resolve, 20))

    // Both /api/account/workspaces and /api/account/cloud are already in flight concurrently (no serial waterfall)
    assert.equal(started.some((u) => u.endsWith('/api/account/workspaces')), true)
    assert.equal(started.some((u) => u.endsWith('/api/account/cloud')), true)
    assert.ok(gates.workspaces, '/api/account/workspaces should be started in parallel')
    assert.ok(gates.cloud, '/api/account/cloud should be started in parallel')

    // Fast active and me endpoints progressively hydrate store before slow workspaces completes
    assert.equal(useShellAccountStore.getState().activeWorkspaceId, 'ws_1')
    assert.equal(useShellAccountStore.getState().activeLocation, 'cloud')
    assert.equal(useShellAccountStore.getState().me?.name, 'Ada')

    gates.workspaces?.()
    gates.cloud?.()
    const finalState = await inflight
    assert.equal(finalState.loaded, true)
    assert.equal(finalState.workspaces.length, 1)
    assert.equal(finalState.cloudAccounts.length, 1)
  } finally {
    globalThis.fetch = originalFetch
    localStorage.clear()
    sessionStorage.clear()
    resetAccountMeGet()
  }
})
