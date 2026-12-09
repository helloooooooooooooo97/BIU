import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import * as slots from '@biu/web-slots'
import * as appModules from '@biu/web-slots/app-modules'
import * as snapshot from '../snapshot/index.ts'
import * as sessionView from '@biu/web-session-view'
import * as projectView from '@biu/web-slots/project-view'
import * as uiHub from './index.ts'
import { emitAppEvent } from '@biu/web-client/app-events'
import { resetWorkspaceEndpoint, setWorkspaceEndpoint } from '@biu/web-client/workspace-transport'
import {
  ensureStorePluginGlobals,
  importRuntimeWebModule,
  isRuntimeWebModule,
  isStoreWebPlugin,
  orderUiPlugins,
  runtimeWebModuleHref,
  runtimeWebPlugin,
  storeWebPluginRequested,
} from './index.ts'
import { uiPackageLoaders } from 'virtual:cordis-ui-loaders'

const Dummy = () => null

function plugin(id: string, enabled: boolean, web?: string, packageName?: string) {
  return {
    id,
    name: id,
    layer: 'capability',
    blurb: '',
    inject: [] as string[],
    togglable: true,
    enabled,
    state: enabled ? 'active' : 'off',
    ...(web ? { web } : {}),
    ...(packageName ? { packageName } : {}),
  }
}

test('store plugin web urls are runtime modules', () => {
  assert.equal(isRuntimeWebModule('/api/plugin-store/files/store-hello/web.js'), true)
  assert.equal(isRuntimeWebModule('@biu/core-page/web'), false)
})

test('runtime web href keeps snapshot code version instead of Date.now', () => {
  const href = runtimeWebModuleHref(
    '/api/plugin-store/files/page-toc/web.js?v=abc123&workspaceId=ws_1',
    'http://127.0.0.1:5174',
  )
  assert.equal(href, 'http://127.0.0.1:5174/api/plugin-store/files/page-toc/web.js?v=abc123&workspaceId=ws_1')
})

test('runtime web href only busts when the url has no version', () => {
  const href = runtimeWebModuleHref('/api/plugin-store/files/x/web.js', 'http://127.0.0.1:5174')
  assert.match(href, /^http:\/\/127\.0\.0\.1:5174\/api\/plugin-store\/files\/x\/web\.js\?v=\d+$/)
})

test('importRuntimeWebModule fetches from cloud origin with Bearer auth and loads via Blob URL in desktop-cloud mode', async () => {
  const prevFetch = globalThis.fetch
  const prevCreate = URL.createObjectURL
  const prevRevoke = URL.revokeObjectURL
  const calls: Array<{ url: string; auth: string | null; ws: string | null; credentials?: RequestCredentials }> = []
  const revoked: string[] = []
  let importedHref = ''
  try {
    setWorkspaceEndpoint({
      mode: 'cloud',
      origin: 'http://127.0.0.1:3141',
      workspaceId: 'ws_cloud_1',
      token: 'cloud-secret-token',
    })
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      calls.push({
        url: String(input),
        auth: headers.get('authorization'),
        ws: headers.get('x-biu-workspace-id'),
        credentials: init?.credentials,
      })
      return new Response('export const name = "page-reading-meter"\nexport function apply() {}\n', {
        status: 200,
        headers: { 'content-type': 'text/javascript; charset=utf-8' },
      })
    }) as typeof fetch
    URL.createObjectURL = () => 'blob:mock-plugin-web-js'
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url)
    }

    const fakePlugin = { name: 'page-reading-meter', apply() {} }
    const mod = await importRuntimeWebModule(
      '/api/plugin-store/files/page-reading-meter/web.js?v=21624764e136&workspaceId=ws_cloud_1',
      async (href) => {
        importedHref = href
        return fakePlugin
      },
    )
    assert.equal(mod, fakePlugin)
    assert.equal(calls.length, 1)
    assert.equal(
      calls[0]?.url,
      'http://127.0.0.1:3141/api/plugin-store/files/page-reading-meter/web.js?v=21624764e136&workspaceId=ws_cloud_1',
    )
    assert.equal(calls[0]?.auth, 'Bearer cloud-secret-token')
    assert.equal(calls[0]?.ws, 'ws_cloud_1')
    assert.equal(calls[0]?.credentials, 'omit')
    assert.equal(importedHref, 'blob:mock-plugin-web-js')
    assert.deepEqual(revoked, ['blob:mock-plugin-web-js'])
  } finally {
    resetWorkspaceEndpoint()
    globalThis.fetch = prevFetch
    URL.createObjectURL = prevCreate
    URL.revokeObjectURL = prevRevoke
  }
})

test('store web plugins are the packed store packages, not core ui', () => {
  assert.equal(
    isStoreWebPlugin({ packageName: 'store:page-toc', web: '/api/plugin-store/files/page-toc/web.js?v=1' }),
    true,
  )
  assert.equal(isStoreWebPlugin({ packageName: '@biu/core-chat', web: '@biu/core-chat/web' }), false)
  assert.equal(storeWebPluginRequested({ id: 'page-toc', packageName: 'store:page-toc' }, ['page-toc']), true)
  assert.equal(storeWebPluginRequested({ id: 'page-excalidraw', packageName: 'store:page-excalidraw' }, ['page-toc']), false)
})

test('requested store page blocks mount immediately on enable event without a click or size gate', async () => {
  const prevFetch = globalThis.fetch
  const prevCreate = URL.createObjectURL
  const prevRevoke = URL.revokeObjectURL
  const fetchedUrls: string[] = []
  const phases: Array<{ plugin: string; phase: string }> = []
  const onPhase = (event: Event) => {
    const detail = (event as CustomEvent<{ plugin: string; phase: string }>).detail
    if (detail) phases.push(detail)
  }
  window.addEventListener('biu:page-block-plugin-phase', onPhase)

  const ctx = new Context()
  await ctx.plugin(slots)
  await ctx.plugin(snapshot)
  let currentPlugins = [
    plugin('page-toc', true, '/api/plugin-store/files/page-toc/web.js?v=1', 'store:page-toc'),
  ]
  const listeners = new Set<() => void>()
  ctx.snapshot.get = () => ({ seq: 1, plugins: currentPlugins, collections: [] })
  ctx.snapshot.subscribe = (fn: () => void) => {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }

  setWorkspaceEndpoint({
    mode: 'cloud',
    origin: 'https://cloud.example.com',
    workspaceId: 'ws_store_1',
    token: 'tok_store_1',
  })
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    fetchedUrls.push(url)
    return new Response('export const name = "page-toc"; export function apply() {}', {
      status: 200,
      headers: { 'content-type': 'text/javascript; charset=utf-8' },
    })
  }) as typeof fetch
  URL.createObjectURL = () => 'blob:mock-store-toc'
  URL.revokeObjectURL = () => {}

  const fork = ctx.plugin(uiHub)
  try {
    await fork
    // Before enable event: store web plugin is NOT eagerly fetched
    assert.equal(fetchedUrls.length, 0)

    // Dispatch enable request: fetches immediately without a click or deferred/size gate
    emitAppEvent('biu:enable-page-block-plugin', { plugin: 'page-toc' })
    const deadline = Date.now() + 2000
    while (Date.now() < deadline && fetchedUrls.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(
      fetchedUrls.some((u) => u.includes('/api/plugin-store/files/page-toc/web.js?v=1')),
      true,
    )
    assert.equal(phases.some((p) => p.phase === 'deferred'), false)
  } finally {
    await fork.dispose()
    window.removeEventListener('biu:page-block-plugin-phase', onPhase)
    resetWorkspaceEndpoint()
    globalThis.fetch = prevFetch
    URL.createObjectURL = prevCreate
    URL.revokeObjectURL = prevRevoke
  }
})

test('runtimeWebPlugin keeps inject when default is apply', () => {
  function apply() {}
  const plugin = runtimeWebPlugin({
    name: 'page-excalidraw',
    inject: ['blockEditor'],
    apply,
    default: apply,
  }) as { name?: string; inject?: string[]; apply?: unknown }
  assert.equal(plugin.name, 'page-excalidraw')
  assert.deepEqual(plugin.inject, ['blockEditor'])
  assert.equal(plugin.apply, apply)
})

test('ui-hub exposes React globals eagerly, loads BiuUi/ReUI lazily for store plugins, and unloads disabled plugins before loading new ones', async () => {
  const g = globalThis as Record<string, unknown>
  delete g.BiuUi
  delete g.ReUI
  delete g.BiuI18n

  const ctx = new Context()
  await ctx.plugin(slots)
  await ctx.plugin(snapshot)

  const timeline: string[] = []
  const loaders = uiPackageLoaders as Record<string, () => Promise<unknown>>
  const keyA = '__test_ui_hub_a__'
  const keyB = '__test_ui_hub_b__'
  loaders[keyA] = async () => ({
    name: 'test-ui-a',
    apply(inner: Context) {
      timeline.push('mount:a')
      inner.effect(() => () => {
        timeline.push('dispose:a')
      })
    },
  })
  loaders[keyB] = async () => {
    timeline.push('resolve:b')
    return {
      name: 'test-ui-b',
      apply() {
        timeline.push('mount:b')
      },
    }
  }

  let currentPlugins = [plugin('test-a', true, keyA)]
  const listeners = new Set<() => void>()
  ctx.snapshot.get = () => ({ seq: 1, plugins: currentPlugins, collections: [] })
  ctx.snapshot.subscribe = (fn: () => void) => {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }

  const fork = ctx.plugin(uiHub)
  try {
    await fork
    const mountDeadline = Date.now() + 2000
    while (Date.now() < mountDeadline && !timeline.includes('mount:a')) {
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
    assert.ok(g.React, 'exposes React global for store plugins')
    assert.ok(g.ReactDOM, 'exposes ReactDOM global for store plugins')
    assert.ok(g.ReactJSXRuntime, 'exposes ReactJSXRuntime global for store plugins')
    assert.equal(g.BiuUi, undefined, 'must NOT eagerly load BiuUi barrel during core boot')
    assert.equal(g.ReUI, undefined, 'must NOT eagerly load ReUI barrel during core boot')
    assert.equal(g.BiuI18n, undefined, 'must NOT eagerly load BiuI18n global during core boot')
    assert.deepEqual(timeline, ['mount:a'])

    // Lazy store plugin global hydration populates BiuUi, ReUI & BiuI18n on demand
    await ensureStorePluginGlobals()
    assert.ok(g.BiuUi, 'lazily exposes BiuUi global before loading store plugins')
    assert.ok(g.ReUI, 'lazily exposes ReUI global before loading store plugins')
    const biuI18n = g.BiuI18n as Record<string, unknown> | undefined
    assert.ok(biuI18n, 'lazily exposes BiuI18n global before loading store plugins')
    assert.equal(typeof biuI18n.t, 'function')
    assert.equal(typeof biuI18n.useT, 'function')
    assert.equal(typeof biuI18n.useI18n, 'function')
    assert.equal(typeof biuI18n.getLocale, 'function')
    assert.equal(typeof biuI18n.subscribeLocale, 'function')
    assert.equal(typeof biuI18n.registerMessages, 'function')
    assert.equal(typeof biuI18n.registerNamespace, 'function')

    // Disable test-a and enable test-b in one snapshot update
    currentPlugins = [plugin('test-a', false, keyA), plugin('test-b', true, keyB)]
    for (const fn of listeners) fn()

    const deadline = Date.now() + 2000
    while (Date.now() < deadline && !timeline.includes('mount:b')) {
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
    assert.deepEqual(timeline, ['mount:a', 'dispose:a', 'resolve:b', 'mount:b'])
  } finally {
    await fork.dispose()
    delete loaders[keyA]
    delete loaders[keyB]
  }
})

test('session composer plugins mount before the file library and editor', () => {
  const ordered = orderUiPlugins([
    { id: 'core-editor' },
    { id: 'core-file-system' },
    { id: 'core-page' },
    { id: 'core-chat' },
    { id: 'core-pick' },
  ]).map((row) => row.id)
  assert.deepEqual(ordered, ['core-pick', 'core-chat', 'core-file-system', 'core-editor', 'core-page'])
})

test('ui-hub mounts configured ui packages including chat', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  await ctx.plugin(appModules)
  await ctx.plugin(sessionView)
  await ctx.plugin(projectView)
  await ctx.plugin(snapshot)
  ctx.slots.fill('root', Dummy, {
    children: {
      stage: { kind: 'list' },
      demos: { kind: 'list' },
      dock: { kind: 'list' },
      project: { kind: 'single' },
      composer: { kind: 'single' },
      settings: { kind: 'list' },
      'app-modules': { kind: 'list' },
      'inspector-panels': { kind: 'list' },
      'header-tools': { kind: 'list' },
      'corner-tools': { kind: 'list' },
      'root-overlays': { kind: 'list' },
    },
  })
  const uiIds = Object.keys(uiPackageLoaders)
  assert.ok(uiIds.length >= 1, 'virtual loaders should come from cordis.plugins.json')
  const pageUi = uiIds.find((id) => id.includes('core-page/web'))
  assert.ok(pageUi, 'core-page-web loader missing')
  const chatUi = uiIds.find((id) => id === '@biu/core-chat/web' || id.includes('core-chat/web'))
  assert.ok(chatUi, `chat-ui loader missing in ${uiIds.join(',')}`)
  const base = ctx.snapshot.get()
  ctx.snapshot.get = () => ({
    ...base,
    plugins: [plugin('core-page', true, pageUi), plugin('core-chat', true, chatUi)],
  })
  await ctx.plugin(uiHub)
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && ctx.slots.list('composer').every((item) => item.id !== 'chat')) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.equal(ctx.slots.list('composer').some((item) => item.id === 'chat'), true)
})
