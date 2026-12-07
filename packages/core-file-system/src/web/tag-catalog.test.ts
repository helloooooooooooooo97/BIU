import { test } from 'vitest'
import assert from 'node:assert/strict'
import { registerApiRequestInterceptor } from '@biu/web-client/api-client'
import { createTag, tagLabel, loadTags, persistTags, pullTags } from './tag-catalog.ts'
import { resetWorkspaceClientCaches } from './workspace-client-store.ts'

test('persistTags adopts catalog only after POST succeeds', async () => {
  let release!: (value: Response) => void
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input, init) => {
    const method = String(init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    if (method !== 'POST') {
      return new Response(JSON.stringify({ tags: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Promise<Response>((resolve) => {
      release = resolve
    })
  }) as typeof fetch
  try {
    const pending = persistTags([{ id: 'wait-post', label: '等待写入', fields: [] }])
    assert.equal(loadTags().some((item) => item.id === 'wait-post'), false)
    for (let i = 0; i < 20 && typeof release !== 'function'; i++) await Promise.resolve()
    release(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))
    await pending
    assert.equal(loadTags().some((item) => item.id === 'wait-post'), true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('persistTags keeps the previous catalog when POST fails', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (_url, init) => {
    if (String(init?.method ?? 'GET').toUpperCase() !== 'POST') {
      return new Response(JSON.stringify({ tags: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('nope', { status: 500 })
  }) as typeof fetch
  try {
    await assert.rejects(() => persistTags([{ id: 'no-post', label: '失败', fields: [] }]))
    assert.equal(loadTags().some((item) => item.id === 'no-post'), false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('persistTags upserts the incoming pack and adopts the server catalog', async () => {
  const originalFetch = globalThis.fetch
  let posted: unknown
  globalThis.fetch = (async (_url, init) => {
    if (String(init?.method ?? 'GET').toUpperCase() !== 'POST') {
      return new Response(
        JSON.stringify({ tags: [{ id: 'keep', label: '保留', fields: [] }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    posted = JSON.parse(String(init?.body ?? '{}'))
    return new Response(
      JSON.stringify({
        tags: [
          { id: 'keep', label: '保留', fields: [] },
          { id: 'risk', label: '风险', fields: [] },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch
  try {
    await persistTags([{ id: 'risk', label: '风险', fields: [] }])
    const tags = (posted as { tags: Array<{ id: string; label: string }> }).tags
    assert.equal(tags.some((item) => item.id === 'keep'), false)
    assert.equal(tags.some((item) => item.id === 'risk' && item.label === '风险'), true)
    assert.equal(loadTags().some((item) => item.id === 'keep' && item.label === '保留'), true)
    assert.equal(loadTags().some((item) => item.id === 'risk' && item.label === '风险'), true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('createTag keeps the typed title as label and adopts the returned id', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        items: [{ value: { id: 'tag-3', title: '风险', fields: [] } }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch
  try {
    const pack = await createTag('风险')
    assert.equal(pack.id, 'tag-3')
    assert.equal(pack.label, '风险')
    assert.equal(tagLabel('tag-3'), '风险')
    assert.equal(loadTags().some((item) => item.id === 'tag-3' && item.label === '风险'), true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('resetWorkspaceClientCaches clears tag-catalog memory and pullTags uses apiFetch interceptors', async () => {
  const originalFetch = globalThis.fetch
  const prevWs = globalThis.localStorage?.getItem('biu.workspaceId') ?? null
  let seenWorkspaceHeader = ''
  const unregister = registerApiRequestInterceptor((_path, init) => {
    const headers = new Headers(init.headers)
    headers.set('x-biu-workspace-id', 'ws-tag-test')
    return { ...init, headers }
  })
  globalThis.fetch = (async (_url, init) => {
    const headers = new Headers(init?.headers)
    seenWorkspaceHeader = headers.get('x-biu-workspace-id') ?? ''
    return new Response(
      JSON.stringify({ tags: [{ id: 'ws-a-tag', label: '空间A标签', fields: [] }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch
  try {
    globalThis.localStorage?.setItem('biu.workspaceId', 'ws-a')
    resetWorkspaceClientCaches()
    await pullTags()
    assert.equal(seenWorkspaceHeader, 'ws-tag-test')
    assert.equal(loadTags().some((item) => item.id === 'ws-a-tag'), true)

    // Switch workspace and reset caches: memory must not leak ws-a tags into ws-b
    globalThis.localStorage?.setItem('biu.workspaceId', 'ws-b')
    resetWorkspaceClientCaches()
    assert.equal(loadTags().some((item) => item.id === 'ws-a-tag'), false)
  } finally {
    if (prevWs === null) globalThis.localStorage?.removeItem('biu.workspaceId')
    else globalThis.localStorage?.setItem('biu.workspaceId', prevWs)
    resetWorkspaceClientCaches()
    unregister()
    globalThis.fetch = originalFetch
  }
})
