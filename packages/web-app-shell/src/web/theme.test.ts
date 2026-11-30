import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  ACCENT_STORAGE_KEY,
  LAYOUT_STORAGE_KEY,
  THEME_STORAGE_KEY,
  applyAccent,
  applyLayout,
  applyTheme,
  hydrateTheme,
  persistAccent,
  persistTheme,
  readAccent,
  readLayout,
  readTheme,
} from './theme.ts'

test('appearance settings persist only to global localStorage without backend network calls', async () => {
  localStorage.clear()
  sessionStorage.clear()
  document.documentElement.classList.remove('dark', 'light')
  document.documentElement.removeAttribute('data-accent')
  document.documentElement.removeAttribute('data-shell-layout')

  const calls: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${String(input)}`)
    return new Response('{}', { status: 200 })
  }) as typeof fetch

  try {
    // Default layout without stored preference is workbench-centered (inspector-left)
    assert.equal(readLayout(), 'inspector-left')

    await persistTheme('dark')
    assert.equal(readTheme(), 'dark')
    assert.equal(document.documentElement.classList.contains('dark'), true)
    assert.equal(localStorage.getItem(THEME_STORAGE_KEY), 'dark')

    await persistAccent('purple')
    assert.equal(readAccent(), 'purple')
    assert.equal(document.documentElement.getAttribute('data-accent'), 'purple')
    assert.equal(localStorage.getItem(ACCENT_STORAGE_KEY), 'purple')

    applyLayout('inspector-left')
    assert.equal(readLayout(), 'inspector-left')
    assert.equal(document.documentElement.getAttribute('data-shell-layout'), 'inspector-left')
    assert.equal(localStorage.getItem(LAYOUT_STORAGE_KEY), 'inspector-left')

    // Even when workspaceId is set, hydrateTheme keeps localStorage values and never hits backend
    localStorage.setItem('biu.workspaceId', 'ws-other')
    assert.equal(await hydrateTheme(), 'dark')
    assert.equal(readAccent(), 'purple')
    assert.equal(readLayout(), 'inspector-left')
    assert.deepEqual(calls, [])

    applyTheme('light')
    applyAccent('blue')
    applyLayout('default')
    assert.equal(document.documentElement.getAttribute('data-shell-layout'), null)
  } finally {
    globalThis.fetch = originalFetch
  }
})
