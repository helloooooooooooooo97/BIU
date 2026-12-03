import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { resetWorkspaceEndpoint, setWorkspaceEndpoint } from '@biu/biu-ui/workspace-transport'
import * as snapshot from './index.ts'

test('未登录不请求 snapshot，登录后再拉', async () => {
  localStorage.removeItem('biu.account.token')
  const originalFetch = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input))
    return {
      ok: true,
      status: 200,
      json: async () => ({ plugins: [], collections: [] }),
    } as Response
  }) as typeof fetch
  const ctx = new Context()
  const fork = ctx.plugin(snapshot)
  try {
    await fork
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(calls.some((url) => url.includes('/api/snapshot')), false)
    localStorage.setItem('biu.account.token', 'tok')
    window.dispatchEvent(new Event('biu:account-token'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(calls.some((url) => url.includes('/api/snapshot')), true)
  } finally {
    await fork.dispose()
    globalThis.fetch = originalFetch
    localStorage.removeItem('biu.account.token')
  }
})

test('snapshot fetch carries workspace and auth headers on boot and skips redundant pull on initial ws open', async () => {
  resetWorkspaceEndpoint()
  localStorage.setItem('biu.account.token', 'tok_boot_123')
  localStorage.setItem('biu.workspaceId', 'ws_boot_456')

  const originalFetch = globalThis.fetch
  const originalWs = globalThis.WebSocket
  const requests: Array<{ url: string; workspaceId: string | null; authorization: string | null }> = []
  const sockets: FakeSocket[] = []

  class FakeSocket {
    url: string
    onopen: (() => void) | null = null
    onmessage: ((event: { data: string }) => void) | null = null
    onclose: ((event: { code: number }) => void) | null = null
    closed = false
    constructor(url: string) {
      this.url = url
      sockets.push(this)
    }
    close() {
      this.closed = true
    }
  }

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    requests.push({
      url: String(input),
      workspaceId: headers.get('x-biu-workspace-id'),
      authorization: headers.get('authorization'),
    })
    return {
      ok: true,
      status: 200,
      json: async () => ({ seq: 10, plugins: [{ id: 'p-1' }], collections: [] }),
    } as Response
  }) as typeof fetch
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket

  const ctx = new Context()
  const fork = ctx.plugin(snapshot)
  try {
    await fork
    await new Promise((resolve) => setTimeout(resolve, 40))

    assert.equal(requests.length, 1)
    assert.equal(requests[0]?.url, '/api/snapshot')
    assert.equal(requests[0]?.workspaceId, 'ws_boot_456')
    assert.equal(requests[0]?.authorization, 'Bearer tok_boot_123')
    assert.equal(sockets.length, 1)

    // Initial ws.onopen right after bootGotSnapshot=true should not trigger a duplicate pull
    sockets[0]?.onopen?.()
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(requests.length, 1)

    // Subsequent ws.onopen (e.g. reconnect) pulls fresh snapshot again
    sockets[0]?.onopen?.()
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(requests.length, 2)
    assert.equal(requests[1]?.workspaceId, 'ws_boot_456')
  } finally {
    await fork.dispose()
    globalThis.fetch = originalFetch
    globalThis.WebSocket = originalWs
    localStorage.removeItem('biu.account.token')
    localStorage.removeItem('biu.workspaceId')
  }
})

test('switching workspace endpoint resets snapshot seq so lower-seq target host snapshots are accepted', async () => {
  resetWorkspaceEndpoint()
  localStorage.setItem('biu.account.token', 'tok')
  const originalFetch = globalThis.fetch
  let mode: 'cloud' | 'local' = 'cloud'
  setWorkspaceEndpoint({
    mode: 'cloud',
    origin: 'https://cloud.example.com',
    workspaceId: 'ws-cloud',
    token: 'tok-cloud',
  })
  globalThis.fetch = (async () => {
    const body =
      mode === 'cloud'
        ? { seq: 500, plugins: [{ id: 'cloud-plugin' }], collections: [] }
        : { seq: 5, plugins: [{ id: 'local-plugin' }], collections: [] }
    return {
      ok: true,
      status: 200,
      json: async () => body,
    } as Response
  }) as typeof fetch
  const ctx = new Context()
  const fork = ctx.plugin(snapshot)
  try {
    await fork
    await new Promise((resolve) => setTimeout(resolve, 40))
    const svc = ctx.get('snapshot') as snapshot.SnapshotService
    assert.equal(svc.get().seq, 500)
    assert.equal(svc.get().plugins[0]?.id, 'cloud-plugin')

    // Switch to local desktop host whose seq (5) is lower than cloud host's seq (500)
    mode = 'local'
    resetWorkspaceEndpoint()
    assert.ok(Array.isArray(svc.get().collections), 'reset snapshot must keep a stable empty collections array')
    assert.equal(svc.get().collections, svc.get().collections)
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(svc.get().seq, 5)
    assert.equal(svc.get().plugins[0]?.id, 'local-plugin')
  } finally {
    await fork.dispose()
    globalThis.fetch = originalFetch
    resetWorkspaceEndpoint()
    localStorage.removeItem('biu.account.token')
  }
})
