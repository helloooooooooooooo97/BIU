/** @vitest-environment jsdom */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { clientLogSnapshot, resetClientLogs } from '@biu/web-client/event-log'
import { requestEnablePageBlockPlugin, setPageBlockPluginPhase } from '../../../core-editor/src/web/page-block-meta.ts'
import { filterSlashItems } from '../../../core-editor/src/web/slash.ts'
import { resetSlashCatalog, setListedPluginIds } from '../../../core-editor/src/web/slash-memory.ts'
import {
  ENABLE_PAGE_BLOCK_PLUGIN,
  isPluginsFsdbChange,
  listenEnablePageBlockPlugin,
  pageBlockPluginFromEvent,
  refreshInstalledPageBlocks,
  runningWindowPluginNeedsWeb,
  startStorePlugin,
  watchInstalledPageBlocks,
  watchPluginCatalog,
  watchRunningWindowPlugins,
} from './page-block-plugin.ts'

test('page block enable event extracts plugin id rather than kind', () => {
  assert.equal(
    pageBlockPluginFromEvent(new CustomEvent(ENABLE_PAGE_BLOCK_PLUGIN, { detail: { plugin: 'page-excalidraw', kind: 'excalidraw' } })),
    'page-excalidraw',
  )
})

test('enabling a page block starts the plugin, reports ready/failed phase, and stays on the current URL', async () => {
  setPageBlockPluginPhase('page-enable-ok', 'idle')
  setPageBlockPluginPhase('page-enable-fail', 'idle')
  window.history.replaceState(null, '', '/pages/doc-1')
  const phases: Array<{ plugin: string; phase: string }> = []
  const onPhase = (event: Event) => {
    const detail = (event as CustomEvent<{ plugin?: string; phase?: string }>).detail
    if (detail?.plugin && detail?.phase) phases.push({ plugin: detail.plugin, phase: detail.phase })
  }
  window.addEventListener('biu:page-block-plugin-phase', onPhase)
  const fetchMock = stubFetch((url) => {
    if (decodeURIComponent(url).includes('/plugins/page-enable-ok') && url.includes('/api/db/read')) {
      return { status: 200, body: { value: { installed: true, running: false } } }
    }
    if (decodeURIComponent(url).includes('/plugins/page-enable-fail')) {
      return { status: 500, body: { error: 'boom' } }
    }
    return { status: 200, body: { ok: true } }
  })
  const stop = listenEnablePageBlockPlugin()
  try {
    requestEnablePageBlockPlugin('page-enable-ok', 'ok', { force: true })
    requestEnablePageBlockPlugin('page-enable-fail', 'fail', { force: true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(window.location.pathname, '/pages/doc-1')
    assert.ok(phases.some((p) => p.plugin === 'page-enable-ok' && p.phase === 'ready'))
    assert.ok(phases.some((p) => p.plugin === 'page-enable-fail' && p.phase === 'failed'))
    assert.ok(fetchMock.calls.some((call) => call.action === 'start'))
  } finally {
    stop()
    fetchMock.restore()
    window.removeEventListener('biu:page-block-plugin-phase', onPhase)
    setPageBlockPluginPhase('page-enable-ok', 'idle')
    setPageBlockPluginPhase('page-enable-fail', 'idle')
  }
})

function stubFetch(handler: (url: string, init?: RequestInit) => { status: number; body: unknown }) {
  const calls: Array<{ url: string; method: string; action?: string }> = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    let action: string | undefined
    if (typeof init?.body === 'string') {
      action = (JSON.parse(init.body) as { action?: string }).action
    }
    calls.push({ url, method, action })
    const result = handler(url, init)
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return {
    calls,
    restore() {
      globalThis.fetch = original
    },
  }
}

test('already running plugin is left alone so start does not 400', async () => {
  resetClientLogs()
  const fetchMock = stubFetch(() => ({ status: 200, body: { value: { installed: true, running: true } } }))
  try {
    await startStorePlugin('page-running')
  } finally {
    fetchMock.restore()
  }
  assert.match(clientLogSnapshot().map((item) => item.message).join('\n'), /page-running 已在运行，跳过 start/)
  assert.deepEqual(
    fetchMock.calls.map((call) => call.method),
    ['GET'],
  )
  assert.equal(fetchMock.calls.some((call) => call.action), false)
})

test('installed plugin that is not running is started', async () => {
  const fetchMock = stubFetch((url) => {
    if (url.includes('/api/db/read')) return { status: 200, body: { value: { installed: true } } }
    return { status: 200, body: { ok: true } }
  })
  try {
    await startStorePlugin('page-installed')
  } finally {
    fetchMock.restore()
  }
  assert.deepEqual(
    fetchMock.calls.map((call) => call.action).filter(Boolean),
    ['start'],
  )
})

test('sandbox plugin is packed before start', async () => {
  const fetchMock = stubFetch((url) => {
    if (url.includes('/api/db/read')) return { status: 200, body: { value: { sandbox: true } } }
    return { status: 200, body: { ok: true } }
  })
  try {
    await startStorePlugin('page-excalidraw')
  } finally {
    fetchMock.restore()
  }
  assert.deepEqual(
    fetchMock.calls.map((call) => call.action).filter(Boolean),
    ['pack', 'start'],
  )
})

test('missing plugin does not post an action', async () => {
  resetClientLogs()
  const fetchMock = stubFetch(() => ({ status: 404, body: { error: 'not found' } }))
  try {
    await assert.rejects(() => startStorePlugin('page-missing'), /unknown plugin/)
  } finally {
    fetchMock.restore()
  }
  assert.equal(fetchMock.calls.some((call) => call.method === 'POST'), false)
  assert.doesNotMatch(clientLogSnapshot().map((item) => item.message).join('\n'), /启用失败/)
})

test('listed-unknown plugin skips the 404 read', async () => {
  resetClientLogs()
  resetSlashCatalog()
  setListedPluginIds(['page-toc'])
  const fetchMock = stubFetch(() => ({ status: 200, body: { value: { installed: true } } }))
  try {
    await assert.rejects(() => startStorePlugin('page-geo-calc'), /unknown plugin/)
  } finally {
    fetchMock.restore()
    resetSlashCatalog()
  }
  assert.equal(fetchMock.calls.length, 0)
  assert.doesNotMatch(clientLogSnapshot().map((item) => item.message).join('\n'), /启用失败/)
})

test('unknown plugin reports missing without a loading flash', async () => {
  setPageBlockPluginPhase('page-geo', 'idle')
  const phases: string[] = []
  const onPhase = (event: Event) => {
    const detail = (event as CustomEvent<{ plugin?: string; phase?: string }>).detail
    if (detail?.plugin === 'page-geo' && detail.phase) phases.push(String(detail.phase))
  }
  window.addEventListener('biu:page-block-plugin-phase', onPhase)
  const fetchMock = stubFetch(() => ({ status: 404, body: { error: 'not found' } }))
  const stop = listenEnablePageBlockPlugin()
  requestEnablePageBlockPlugin('page-geo', 'geo', { force: true })
  try {
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(phases, ['missing'])
    assert.equal(fetchMock.calls.some((call) => call.method === 'POST'), false)
  } finally {
    stop()
    fetchMock.restore()
    window.removeEventListener('biu:page-block-plugin-phase', onPhase)
    setPageBlockPluginPhase('page-geo', 'idle')
  }
})

test('refreshing installed page blocks lists headless web plugins and does not start them', async () => {
  resetSlashCatalog()
  const fetchMock = stubFetch((url) => {
    if (url.includes('/api/db/list')) {
      return {
        status: 200,
        body: {
          items: [
            { id: 'page-toc', title: '目录', installed: true, hasWeb: true, headless: true, tags: ['page'] },
            { id: 'headless-tool', title: '工具', installed: true, hasWeb: true, headless: true, tags: ['dev'] },
            { id: 'arena-rogue', title: 'Arena', installed: true, hasWeb: true, tags: ['game'] },
            { id: 'sandbox-only', sandbox: true, hasWeb: true, headless: true, tags: ['page'] },
          ],
          total: 4,
        },
      }
    }
    return { status: 500, body: { error: 'unexpected' } }
  })
  try {
    await refreshInstalledPageBlocks()
  } finally {
    fetchMock.restore()
  }
  assert.equal(fetchMock.calls.some((call) => call.method === 'POST'), false)
  assert.equal(fetchMock.calls.every((call) => call.url.includes('/api/db/list')), true)
  assert.equal(filterSlashItems('').some((item) => item.id === 'page-toc'), true)
  assert.equal(filterSlashItems('').some((item) => item.id === 'arena-rogue'), false)
  assert.equal(filterSlashItems('').some((item) => item.id === 'headless-tool'), false)
  resetSlashCatalog()
})

test('running window plugins ask ui-hub for web.js, page blocks do not', () => {
  assert.equal(runningWindowPluginNeedsWeb({
    id: 'arena-rogue',
    running: true,
    hasWeb: true,
    tags: ['game'],
  }), true)
  assert.equal(runningWindowPluginNeedsWeb({
    id: 'page-excalidraw',
    running: true,
    hasWeb: true,
    tags: ['page', 'excalidraw'],
  }), false)
  assert.equal(runningWindowPluginNeedsWeb({
    id: 'page-toc',
    running: true,
    hasWeb: true,
    headless: true,
    tags: ['page'],
  }), false)
  assert.equal(runningWindowPluginNeedsWeb({
    id: 'arena-rogue',
    running: false,
    hasWeb: true,
    tags: ['game'],
  }), false)
  assert.equal(runningWindowPluginNeedsWeb({
    id: 'kanban-view',
    running: true,
    hasWeb: true,
    headless: true,
    tags: ['view'],
  }), true)
})

test('installed page-block watcher refreshes on /plugins change and never starts plugins', async () => {
  resetSlashCatalog()
  const fetchMock = stubFetch((url) => {
    if (url.includes('/api/db/list')) {
      return {
        status: 200,
        body: {
          items: [{ id: 'page-watch-toc', title: '目录', installed: true, hasWeb: true, headless: true, tags: ['page'] }],
          total: 1,
        },
      }
    }
    return { status: 500, body: { error: 'unexpected' } }
  })
  const stop = watchInstalledPageBlocks()
  try {
    await new Promise((resolve) => setTimeout(resolve, 15))
    window.dispatchEvent(new CustomEvent('fsdb:change', { detail: { scope: 'records', path: '/plugins' } }))
    await new Promise((resolve) => setTimeout(resolve, 15))
    assert.equal(fetchMock.calls.some((call) => call.method === 'POST'), false)
    assert.ok(fetchMock.calls.length >= 2)
    assert.equal(filterSlashItems('').some((item) => item.id === 'page-watch-toc'), true)
  } finally {
    stop()
    fetchMock.restore()
    resetSlashCatalog()
  }
})

test('listener catches page blocks that asked to start before it mounted', async () => {
  setPageBlockPluginPhase('page-late', 'idle')
  const fetchMock = stubFetch((url) => {
    if (url.includes('/api/db/read')) return { status: 200, body: { value: { installed: true, running: true } } }
    return { status: 200, body: { ok: true } }
  })
  requestEnablePageBlockPlugin('page-late', 'toc')
  const stop = listenEnablePageBlockPlugin()
  try {
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(fetchMock.calls.some((call) => decodeURIComponent(call.url).includes('/plugins/page-late')), true)
    assert.equal(fetchMock.calls.some((call) => call.action === 'start'), false)
  } finally {
    stop()
    fetchMock.restore()
    setPageBlockPluginPhase('page-late', 'idle')
  }
})

test('isPluginsFsdbChange filters out unrelated collections and non-record scopes', () => {
  assert.equal(isPluginsFsdbChange(undefined), true)
  assert.equal(isPluginsFsdbChange(null), true)
  assert.equal(isPluginsFsdbChange({ scope: 'records' }), true)
  assert.equal(isPluginsFsdbChange({ scope: 'records', path: '*' }), true)
  assert.equal(isPluginsFsdbChange({ scope: 'records', path: '/plugins' }), true)
  assert.equal(isPluginsFsdbChange({ scope: 'records', path: '/plugins/arena-rogue' }), true)
  assert.equal(isPluginsFsdbChange({ scope: 'records', path: '/pages' }), false)
  assert.equal(isPluginsFsdbChange({ scope: 'records', path: '/plugins-extra' }), false)
  assert.equal(isPluginsFsdbChange({ scope: 'tags' }), false)
  assert.equal(isPluginsFsdbChange({ tags: true }), false)
  assert.equal(isPluginsFsdbChange({ scope: 'views', path: '/plugins' }), false)
  assert.equal(isPluginsFsdbChange({ scope: 'content', path: '/pages/1' }), false)
})

test('plugin watchers ignore unrelated fsdb:change events and only refetch for /plugins or wildcard', async () => {
  const fetchMock = stubFetch(() => ({ status: 200, body: { items: [], total: 0 } }))
  const stopRunning = watchRunningWindowPlugins()
  const stopInstalled = watchInstalledPageBlocks()
  try {
    await new Promise((resolve) => setTimeout(resolve, 10))
    const initialCalls = fetchMock.calls.length
    assert.equal(initialCalls, 2)

    // Unrelated edits must NOT trigger refetches
    window.dispatchEvent(new CustomEvent('fsdb:change', { detail: { scope: 'records', path: '/pages/p1' } }))
    window.dispatchEvent(new CustomEvent('fsdb:change', { detail: { scope: 'tags' } }))
    window.dispatchEvent(new CustomEvent('fsdb:change', { detail: { scope: 'content', path: '/pages/p1' } }))
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(fetchMock.calls.length, initialCalls)

    // /plugins change triggers both watchers
    window.dispatchEvent(new CustomEvent('fsdb:change', { detail: { scope: 'records', path: '/plugins/my-plug' } }))
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(fetchMock.calls.length, initialCalls + 2)
  } finally {
    stopRunning()
    stopInstalled()
    fetchMock.restore()
  }
})

test('watchPluginCatalog merges list fetches, skips closing tabs on 500, and avoids N+1 /api/db/read for alreadyRunning plugins', async () => {
  resetSlashCatalog()
  let status = 200
  const closed: string[] = []
  const onClose = (event: Event) => {
    const id = (event as CustomEvent<string>).detail
    if (id) closed.push(id)
  }
  window.addEventListener('biu:workbench-pane-closed', onClose)
  const fetchMock = stubFetch((url) => {
    if (url.includes('/api/db/list')) {
      if (status !== 200) return { status, body: { error: 'transient failure' } }
      return {
        status: 200,
        body: {
          items: [
            { id: 'page-merged-toc', title: '目录', installed: true, hasWeb: true, headless: true, tags: ['page'] },
            { id: 'live-tab-app', title: 'Live', installed: true, running: true, hasWeb: true, tags: ['tool'] },
          ],
          total: 2,
        },
      }
    }
    return { status: 200, body: { value: { installed: true, running: true } } }
  })
  const stopListen = listenEnablePageBlockPlugin()
  const stopWatch = watchPluginCatalog()
  try {
    await new Promise((resolve) => setTimeout(resolve, 20))
    // Single /api/db/list call and ZERO /api/db/read calls for already-running plugin
    assert.equal(fetchMock.calls.filter((c) => c.url.includes('/api/db/list')).length, 1)
    assert.equal(fetchMock.calls.filter((c) => c.url.includes('/api/db/read')).length, 0)
    assert.equal(filterSlashItems('').some((item) => item.id === 'page-merged-toc'), true)

    // Transient 500 must NOT close open plugin tabs
    status = 500
    window.dispatchEvent(new CustomEvent('fsdb:change', { detail: { scope: 'records', path: '/plugins' } }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(closed, [])
  } finally {
    stopWatch()
    stopListen()
    fetchMock.restore()
    window.removeEventListener('biu:workbench-pane-closed', onClose)
    resetSlashCatalog()
  }
})
