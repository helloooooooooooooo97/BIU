import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, test, vi } from 'vitest'

let desktopModuleLoadCount = 0

vi.mock('./shell-desktop-cloud-panel.tsx', async (importOriginal) => {
  desktopModuleLoadCount += 1
  return importOriginal()
})

import { resetAccountMeGet } from './shell-account-api.ts'
import { ShellSettingsConnections } from './shell-settings-account.tsx'
import { ShellWorkspaceSwitcher } from './shell-workspace-switcher.tsx'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  localStorage.clear()
  sessionStorage.clear()
  resetAccountMeGet()
  cleanup()
})

function json(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status < 400,
    status,
    json: () => Promise.resolve(body),
  })
}

test('shell-settings-account and shell-workspace-switcher only load shell-desktop-cloud-panel via React.lazy', () => {
  const accountSrc = readFileSync(resolve(import.meta.dirname, 'shell-settings-account.tsx'), 'utf8')
  const switcherSrc = readFileSync(resolve(import.meta.dirname, 'shell-workspace-switcher.tsx'), 'utf8')

  assert.doesNotMatch(accountSrc, /^\s*import\s+(?!type\b)[^;\n]*shell-desktop-cloud-panel/m)
  assert.match(accountSrc, /lazy\(\(\)\s*=>\s*import\(['"]\.\/shell-desktop-cloud-panel\.tsx['"]\)\)/)
  assert.match(accountSrc, /<Suspense fallback=\{null\}>/)

  assert.doesNotMatch(switcherSrc, /^\s*import\s+(?!type\b)[^;\n]*shell-desktop-cloud-panel/m)
  assert.match(switcherSrc, /lazy\(\(\)\s*=>\s*\n?\s*import\(['"]\.\/shell-desktop-cloud-panel\.tsx['"]\)/)
  assert.match(switcherSrc, /<Suspense fallback=\{null\}>/)
  assert.equal(desktopModuleLoadCount, 0)
})

test('pure cloud Web mode never loads lazy desktop cloud panel or calls /api/account/cloud', async () => {
  localStorage.setItem('biu.account.token', 'tok-cloud')
  const requestedUrls: string[] = []
  globalThis.fetch = (async (path: string) => {
    const url = String(path)
    requestedUrls.push(url)
    if (url.endsWith('/me')) return json({ id: 'acc_cloud', email: 'cloud@example.com', online: true })
    if (url.endsWith('/cloud')) return json({ available: true, connected: false, accounts: [] })
    return json({})
  }) as typeof fetch

  render(<ShellSettingsConnections />)

  await waitFor(() => {
    assert.ok(screen.getByText('当前已在云端服务模式运行。'))
  })
  assert.equal(screen.queryByTestId('settings-cloud-add'), null)
  assert.equal(screen.queryByTestId('settings-cloud-empty'), null)
  assert.equal(screen.queryByTestId('settings-cloud-accounts'), null)
  assert.equal(desktopModuleLoadCount, 0)
  assert.equal(requestedUrls.some((u) => u.endsWith('/cloud')), false)
})

test('pure cloud Web workspace switcher creates cloud workspace directly without loading desktop dialog chunk', async () => {
  localStorage.setItem('biu.account.token', 'tok-cloud-ws')
  const createBodies: Array<Record<string, unknown>> = []
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const url = String(path)
    if (url.endsWith('/me')) return json({ id: 'acc_cloud', email: 'cloud@example.com', online: true })
    if (url.endsWith('/active') && init?.method === 'POST') return json({ error: 'stop reload' }, 500)
    if (url.endsWith('/active')) return json({ workspaceId: 'ws_cloud' })
    if (url.endsWith('/workspaces') && init?.method === 'POST') {
      createBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return json({ id: 'ws_new', name: '云端空间', role: 'owner', location: 'cloud' }, 201)
    }
    if (url.endsWith('/workspaces')) {
      return json({ workspaces: [{ id: 'ws_cloud', name: '云端空间', role: 'owner', location: 'cloud' }] })
    }
    return json({})
  }) as typeof fetch

  render(<ShellWorkspaceSwitcher />)
  fireEvent.click(await screen.findByTestId('shell-workspace-switcher'))
  fireEvent.click(screen.getByText('创建空间'))

  await waitFor(() => assert.deepEqual(createBodies[0], { name: '云端空间', location: 'cloud' }))
  assert.equal(screen.queryByRole('dialog', { name: '创建新空间' }), null)
  assert.equal(desktopModuleLoadCount, 0)
})

test('desktop mode with cloud.available=false keeps desktop cloud panel unloaded and shows offline notice', async () => {
  localStorage.setItem('biu.account.token', 'tok-offline')
  globalThis.fetch = (async (path: string) => {
    const url = String(path)
    if (url.endsWith('/me')) return json({ id: 'acc_local', email: 'local@example.com', online: false })
    if (url.endsWith('/cloud')) return json({ available: false, connected: false, accounts: [] })
    return json({})
  }) as typeof fetch

  render(<ShellSettingsConnections />)

  await waitFor(() => {
    assert.ok(screen.getByText('当前没有配置中心服务，单机功能可以完整使用。'))
  })
  assert.equal(screen.queryByTestId('settings-cloud-add'), null)
  assert.equal(screen.queryByTestId('settings-cloud-empty'), null)
  assert.equal(desktopModuleLoadCount, 0)
})

test('desktop mode lazy-loads ShellDesktopCloudPanel and renders connected cloud accounts cleanly', async () => {
  localStorage.setItem('biu.account.token', 'tok-desktop')
  let disconnectCalled = false
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const url = String(path)
    if (url.endsWith('/me')) return json({ id: 'acc_local', email: 'ada@example.com', online: false })
    if (url.endsWith('/cloud') && init?.method === 'DELETE') {
      disconnectCalled = true
      return json({ ok: true })
    }
    if (url.endsWith('/cloud')) {
      return json({
        available: true,
        connected: !disconnectCalled,
        configuredOrigin: 'https://cloud.example.com',
        accounts: disconnectCalled
          ? []
          : [
              {
                id: 'remote_1',
                name: 'Cloud Ada',
                email: 'cloud@example.com',
                origin: 'https://cloud.example.com',
                active: true,
              },
            ],
      })
    }
    return json({})
  }) as typeof fetch

  render(<ShellSettingsConnections />)

  const card = await screen.findByTestId('settings-cloud-card', undefined, { timeout: 5000 })
  assert.equal(desktopModuleLoadCount, 1)
  assert.match(card.textContent ?? '', /https:\/\/cloud\.example\.com/)
  assert.match(card.textContent ?? '', /Cloud Ada/)
  assert.match(card.textContent ?? '', /已连接/)

  fireEvent.click(screen.getByTestId('settings-cloud-disconnect'))
  await waitFor(() => assert.equal(disconnectCalled, true))
  await waitFor(() => assert.ok(screen.getByText('已断开当前远程连接。')))
})

test('desktop mode workspace switcher lazy-loads create-workspace dialog with local and cloud cards', async () => {
  localStorage.setItem('biu.account.token', 'tok-ws')
  globalThis.fetch = (async (path: string) => {
    const url = String(path)
    if (url.endsWith('/me')) return json({ id: 'acc_local', email: 'ada@example.com', online: false })
    if (url.endsWith('/active')) return json({ workspaceId: 'ws_1' })
    if (url.endsWith('/workspaces')) {
      return json({ workspaces: [{ id: 'ws_1', name: '本机空间', role: 'owner', location: 'device' }] })
    }
    if (url.endsWith('/cloud')) return json({ available: true, connected: false, accounts: [] })
    return json({})
  }) as typeof fetch

  render(<ShellWorkspaceSwitcher />)
  fireEvent.click(await screen.findByTestId('shell-workspace-switcher'))
  fireEvent.click(screen.getByText('创建空间'))

  const dialog = await screen.findByRole('dialog', { name: '创建新空间' }, { timeout: 5000 })
  assert.match(dialog.textContent ?? '', /本机空间/)
  assert.match(dialog.textContent ?? '', /云端空间/)
})
