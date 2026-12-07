// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'vitest'
import {
  clearScopedStorage,
  createTypedStorage,
  isStorageAvailable,
  readAccountToken,
  readActiveWorkspaceId,
} from './storage.ts'
import { resetWorkspaceEndpoint, resolveWorkspaceWsUrl, setWorkspaceEndpoint } from './workspace-transport.ts'

afterEach(() => {
  clearScopedStorage()
  localStorage.clear()
  sessionStorage.clear()
  resetWorkspaceEndpoint()
})

describe('storage helper', () => {
  it('detects available storage and reads active workspace and account token safely', () => {
    assert.equal(isStorageAvailable('local'), true)
    assert.equal(isStorageAvailable('session'), true)
    assert.equal(readActiveWorkspaceId(), '')
    assert.equal(readAccountToken(), '')

    localStorage.setItem('biu.workspaceId', 'ws-local')
    assert.equal(readActiveWorkspaceId(), 'ws-local')

    sessionStorage.setItem('biu.workspaceId', 'ws-tab')
    assert.equal(readActiveWorkspaceId(), 'ws-tab')

    localStorage.setItem('biu.account.token', ' tok_abc ')
    assert.equal(readAccountToken(), 'tok_abc')
  })

  it('supports typed JSON persistence with validation and workspace scoping', () => {
    localStorage.setItem('biu.workspaceId', 'ws-a')
    const prefs = createTypedStorage<{ compact: boolean; limit: number }>({
      key: 'biu.test.prefs',
      fallback: { compact: false, limit: 20 },
      scope: 'workspace',
      validate: (v): v is { compact: boolean; limit: number } =>
        Boolean(v && typeof v === 'object' && typeof (v as { compact?: unknown }).compact === 'boolean' && typeof (v as { limit?: unknown }).limit === 'number'),
    })

    assert.deepEqual(prefs.get(), { compact: false, limit: 20 })
    assert.equal(prefs.set({ compact: true, limit: 50 }), true)
    assert.deepEqual(prefs.get(), { compact: true, limit: 50 })

    // Switching workspace isolates scoped keys cleanly
    sessionStorage.setItem('biu.workspaceId', 'ws-b')
    assert.deepEqual(prefs.get(), { compact: false, limit: 20 })

    // Corrupted or schema-mismatched value falls back safely
    localStorage.setItem('biu.test.prefs::ws:ws-b', JSON.stringify({ compact: 'nope' }))
    assert.deepEqual(prefs.get(), { compact: false, limit: 20 })

    sessionStorage.setItem('biu.workspaceId', 'ws-a')
    clearScopedStorage()
    assert.deepEqual(prefs.get(), { compact: false, limit: 20 })
  })
})

describe('resolveWorkspaceWsUrl', () => {
  it('routes cloud mode via single-use wsTicket while keeping preview sockets local', async () => {
    const prevFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ticket: 'wst_once_999' }), { status: 200 })) as typeof fetch
    try {
      setWorkspaceEndpoint({
        mode: 'cloud',
        origin: 'https://cloud.biu.example',
        workspaceId: 'ws_cloud_7',
        token: 'tok_secret',
      })
      const cloudUrl = await resolveWorkspaceWsUrl('/ws')
      assert.equal(cloudUrl, 'wss://cloud.biu.example/ws?workspaceId=ws_cloud_7&wsTicket=wst_once_999')

      const previewUrl = await resolveWorkspaceWsUrl('/ws?landingPreview=1', { preview: true })
      assert.match(previewUrl, /^wss?:\/\/[^/]+\/ws\?landingPreview=1$/)
      assert.equal(previewUrl.includes('cloud.biu.example'), false)
    } finally {
      globalThis.fetch = prevFetch
    }
  })
})
