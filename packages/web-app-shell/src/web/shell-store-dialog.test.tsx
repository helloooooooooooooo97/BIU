import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { ShellSidePlaces } from './shell-chrome.tsx'
import { ShellStoreDialog, type StoreCategory } from './shell-store-dialog.tsx'
import { useState } from 'react'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

test('ShellSidePlaces renders only search, notifications, and settings without Store/Chat/Data entries', () => {
  const { container } = render(
    <MemoryRouter>
      <ShellSidePlaces
        onSettings={() => undefined}
      />
    </MemoryRouter>,
  )
  const nav = container.querySelector('[data-testid="shell-side-places"]')
  assert.ok(nav)
  assert.ok(nav.querySelector('button[data-testid="chrome-search"]'))
  assert.ok(nav.querySelector('button[data-testid="chrome-settings"]'))
  assert.equal(nav.querySelector('button[data-testid="chrome-store"]'), null)
  assert.equal(nav.querySelector('button[data-testid="chrome-chat-panel"]'), null)
  assert.equal(nav.querySelector('button[data-testid="chrome-data-panel"]'), null)
})

test('ShellStoreDialog renders MCP/Skills/Plugins/Templates categories and switches scope tabs', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/db/list?path=%2Fmcp')) {
        return new Response(
          JSON.stringify({
            items: [{ id: 'github', title: 'GitHub MCP', description: '代码仓库与 PR 工具', enabled: true }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }),
  )

  function Harness() {
    const [tab, setTab] = useState<StoreCategory>('mcp')
    return (
      <MemoryRouter>
        <ShellStoreDialog open tab={tab} onTabChange={setTab} onClose={() => undefined} />
      </MemoryRouter>
    )
  }

  render(<Harness />)
  assert.ok(screen.getByTestId('store-nav-mcp'))
  assert.ok(screen.getByTestId('store-nav-skills'))
  assert.ok(screen.getByTestId('store-nav-plugins'))
  assert.ok(screen.getByTestId('store-nav-templates'))

  await waitFor(() => {
    assert.ok(screen.getByTestId('store-item-github'))
  })

  fireEvent.click(screen.getByTestId('store-scope-marketplace'))
  assert.ok(screen.getByTestId('store-marketplace-pane'))

  fireEvent.click(screen.getByTestId('store-nav-templates'))
  fireEvent.click(screen.getByTestId('store-scope-installed'))
  assert.ok(screen.getByText('还没有已保存的模板'))
})

test('ShellStoreDialog plugins marketplace lists GitHub plugins, supports one-click install and GitHub URL import', async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = []
  let installedDemo = false
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined })
      if (url.includes('/api/plugin-store/marketplace')) {
        return new Response(
          JSON.stringify({
            registryUrl: 'https://raw.githubusercontent.com/helloooooooooooooo97/BIU/main/plugins-registry.json',
            registrySource: 'remote',
            hostVersion: '0.1.1',
            allowHostPluginCode: true,
            items: [
              {
                id: 'page-toc',
                name: '页面目录',
                blurb: '右侧浮层展示当前文档标题大纲',
                version: '1.0.0',
                author: 'BIU',
                authorUrl: 'https://github.com/helloooooooooooooo97/BIU',
                repository: 'https://github.com/helloooooooooooooo97/BIU',
                tags: ['reading'],
                hasWeb: true,
                hasHost: false,
                source: 'github',
                downloadKind: 'github-repo',
                installed: installedDemo,
                running: installedDemo,
                builtin: false,
                compatible: true,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/api/plugin-store/install-registry')) {
        installedDemo = true
        return new Response(JSON.stringify({ id: 'page-toc', versionLabel: 'v1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/plugin-store/import-github')) {
        return new Response(JSON.stringify({ id: 'custom-gh', versionLabel: 'v1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }),
  )

  function Harness() {
    const [tab, setTab] = useState<StoreCategory>('plugins')
    return (
      <MemoryRouter>
        <ShellStoreDialog open tab={tab} onTabChange={setTab} onClose={() => undefined} />
      </MemoryRouter>
    )
  }

  render(<Harness />)
  fireEvent.click(screen.getByTestId('store-scope-marketplace'))
  await waitFor(() => {
    assert.ok(screen.getByTestId('store-market-item-page-toc'))
  })

  fireEvent.click(screen.getByTestId('store-market-install-page-toc'))
  await waitFor(() => {
    assert.ok(calls.some((c) => c.url.includes('/api/plugin-store/install-registry') && c.method === 'POST'))
  })
  const installCall = calls.find((c) => c.url.includes('/api/plugin-store/install-registry'))
  assert.deepEqual(JSON.parse(installCall?.body ?? '{}'), { id: 'page-toc', autoStart: true })

  fireEvent.change(screen.getByTestId('store-github-url-input'), {
    target: { value: 'alice/biu-hello' },
  })
  fireEvent.click(screen.getByTestId('store-github-import-btn'))
  await waitFor(() => {
    assert.ok(calls.some((c) => c.url.includes('/api/plugin-store/import-github') && c.method === 'POST'))
  })
  const ghCall = calls.find((c) => c.url.includes('/api/plugin-store/import-github'))
  assert.deepEqual(JSON.parse(ghCall?.body ?? '{}'), { url: 'alice/biu-hello', autoStart: true })
})
