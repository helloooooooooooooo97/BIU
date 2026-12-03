import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  hydrateWorkspaceProfile,
  resetWorkspaceProfileHydrate,
  writeWorkspaceProfile,
} from './workspace-profile.ts'

test('hydrateWorkspaceProfile shares one in-flight GET', async () => {
  resetWorkspaceProfileHydrate()
  writeWorkspaceProfile({ name: '', avatar: '' })
  const memory: Record<string, string> = { 'biu.account.token': 'tok' }
  const originalStorage = (globalThis as { localStorage?: unknown }).localStorage
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => memory[key] ?? null,
      setItem: (key: string, value: string) => {
        memory[key] = value
      },
      removeItem: (key: string) => {
        delete memory[key]
      },
    },
  })
  let hits = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    hits += 1
    await new Promise((resolve) => setTimeout(resolve, 20))
    return new Response(JSON.stringify({ name: 'Ada', avatar: '' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const [a, b] = await Promise.all([hydrateWorkspaceProfile(), hydrateWorkspaceProfile()])
    assert.equal(hits, 1)
    assert.equal(a.name, 'Ada')
    assert.equal(b.name, 'Ada')
  } finally {
    globalThis.fetch = originalFetch
    resetWorkspaceProfileHydrate()
    if (originalStorage === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage
    } else {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: originalStorage,
      })
    }
    writeWorkspaceProfile({ name: '', avatar: '' })
  }
})

test('writeWorkspaceProfile skips dispatching biu:workspace-profile when profile is unchanged', () => {
  const prevWindow = (globalThis as { window?: unknown }).window
  let dispatches = 0
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      dispatchEvent: () => {
        dispatches += 1
        return true
      },
    },
  })
  try {
    writeWorkspaceProfile({ name: '', avatar: '', accountId: '', email: '', fallbackName: '', hydrated: false })
    dispatches = 0
    // Writing an identical profile must not dispatch
    writeWorkspaceProfile({ name: '', avatar: '', accountId: '', email: '', fallbackName: '', hydrated: false })
    assert.equal(dispatches, 0)
    // Writing a changed profile dispatches once
    writeWorkspaceProfile({ name: 'Biu', avatar: '' })
    assert.equal(dispatches, 1)
    // Writing the same changed profile again does not dispatch
    writeWorkspaceProfile({ name: 'Biu', avatar: '' })
    assert.equal(dispatches, 1)
  } finally {
    writeWorkspaceProfile({ name: '', avatar: '', accountId: '', email: '', fallbackName: '', hydrated: false })
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window
    } else {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow })
    }
  }
})
