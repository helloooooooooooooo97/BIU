// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'vitest'
import {
  isStorageAvailable,
  readAccountToken,
  readActiveWorkspaceId,
} from './storage.ts'
import { resetWorkspaceEndpoint, resolveWorkspaceWsUrl, setWorkspaceEndpoint } from './workspace-transport.ts'

afterEach(() => {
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
