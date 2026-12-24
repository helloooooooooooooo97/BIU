/** @vitest-environment jsdom */
import { createElement } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Context, Service } from 'cordis'
import * as slots from '@biu/web-slots'
import { emitAppEvent } from '@biu/web-client/app-events'
import type { CollectionChrome, CollectionViewType, DatabaseUi } from '@biu/type-file-system/ui'
import type { BlockEditorService } from '../../../core-editor/src/web/service.ts'
import { registerSandboxBlock } from '../../../core-editor/src/web/sandbox/block.tsx'
import { SANDBOX_SAMPLE } from '../../../core-editor/src/web/sandbox/sample.ts'
import { listingIsHeadless } from '../shell.ts'
import { ENABLE_PAGE_BLOCK_PLUGIN, PLUGIN_TAB_OPEN_EVENT, pluginWorkbenchTabId } from './page-block-plugin.ts'
import { pluginsChrome } from './chrome.tsx'
import * as plugins2Ui from './index.tsx'

afterEach(() => {
  cleanup()
})

class FakeDatabaseUi extends Service implements DatabaseUi {
  last: { path: string; chrome: CollectionChrome } | null = null
  constructor(ctx: Context) {
    super(ctx, 'databaseUi')
  }
  decorate(path: string, chrome: CollectionChrome) {
    this.last = { path, chrome }
    return { dispose() {} }
  }
  chrome() {
    return this.last?.chrome ?? {}
  }
  registerView() {
    return { dispose() {} }
  }
  registerRowView() {
    return { dispose() {} }
  }
  registerContentView() {
    return { dispose() {} }
  }
  registerDetailTools() {
    return { dispose() {} }
  }
  views() {
    return [] as CollectionViewType[]
  }
  rowViews() {
    return []
  }
  contentViews() {
    return []
  }
  detailTools() {
    return {}
  }
  subscribe() {
    return () => undefined
  }
}

test('plugin system web registers unified workbench-tabs bridge, bridges legacy extras, and handles plugin-tab-open', async () => {
  const prevFetch = globalThis.fetch
  const fetchCalls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    fetchCalls.push(String(input))
    return new Response(
      JSON.stringify({
        items: [
          { id: 'demo-app', name: 'Demo App', blurb: 'Test app', headless: false },
          { id: 'headless-app', name: 'Headless', headless: true },
        ],
      }),
      { status: 200 },
    )
  }) as typeof fetch

  const opened: string[] = []
  const focusedTabs: string[] = []
  const enableReqs: string[] = []
  const onOpen = () => opened.push('open')
  const onTab = (e: Event) => focusedTabs.push(String((e as CustomEvent).detail))
  const onEnable = (e: Event) => enableReqs.push(String((e as CustomEvent<{ plugin?: string }>).detail?.plugin ?? ''))
  window.addEventListener('biu:workbench-open', onOpen)
  window.addEventListener('biu:workbench-tab', onTab)
  window.addEventListener(ENABLE_PAGE_BLOCK_PLUGIN, onEnable)

  const ctx = new Context()
  await ctx.plugin(slots)
  new FakeDatabaseUi(ctx)
  ctx.slots.fill('root', () => null, {
    children: {
      'root-overlays': { kind: 'list' },
      'workbench-tabs': { kind: 'list' },
    },
  })
  await ctx.plugin(plugins2Ui)

  try {
    const bridgeEntry = ctx.slots.list('root-overlays').find((item) => item.id === 'plugin-workbench-tabs-bridge')
    assert.ok(bridgeEntry)
    assert.ok(ctx.slots.specOf('plugin-store-extras'))
    assert.equal(listingIsHeadless({ headless: true }), true)
    assert.equal(listingIsHeadless({ headless: false }), false)

    // Register one visible legacy extra and one headless legacy extra
    const LegacyWidget = () => createElement('div', { 'data-testid': 'legacy-widget-inner' }, 'hello')
    ctx.slots.fill('plugin-store-extras', LegacyWidget, { key: 'demo-app', props: () => ({ title: 'Demo App' }) })
    ctx.slots.fill('plugin-store-extras', () => null, { key: 'headless-inline', props: () => ({ headless: true }) })

    const BridgeComp = bridgeEntry.Component
    render(createElement(BridgeComp, { ...(bridgeEntry.props?.() ?? {}), renderSlot: () => null }))

    await new Promise((r) => setTimeout(r, 40))
    const wbTabs = ctx.slots.list('workbench-tabs')
    assert.equal(wbTabs.some((t) => t.id === `legacy-extra:${pluginWorkbenchTabId('demo-app')}`), true)
    assert.equal(wbTabs.some((t) => t.id.includes('headless-inline')), false)

    // Render bridged tab and verify data-plugin-id / data-biu-plugin wrapper
    const demoTab = wbTabs.find((t) => t.id === `legacy-extra:${pluginWorkbenchTabId('demo-app')}`)!
    const tabView = render(createElement(demoTab.Component, { renderSlot: () => null }))
    const wrap = tabView.container.querySelector('[data-plugin-id="demo-app"][data-biu-plugin="demo-app"]')
    assert.ok(wrap)
    assert.ok(screen.getByTestId('legacy-widget-inner'))

    // Dispatch PLUGIN_TAB_OPEN_EVENT for mounted plugin -> immediately opens workbench tab
    act(() => {
      emitAppEvent(PLUGIN_TAB_OPEN_EVENT, { plugin: 'demo-app' })
    })
    assert.equal(opened.length, 1)
    assert.deepEqual(focusedTabs, [pluginWorkbenchTabId('demo-app')])

    // Dispatch PLUGIN_TAB_OPEN_EVENT for unmounted plugin -> emits ENABLE_PAGE_BLOCK_PLUGIN
    act(() => {
      emitAppEvent(PLUGIN_TAB_OPEN_EVENT, { plugin: 'lazy-plugin' })
    })
    assert.deepEqual(enableReqs, ['lazy-plugin'])

    // fsdb:change on /plugins reloads plugin listings
    const beforeCount = fetchCalls.length
    act(() => {
      emitAppEvent('fsdb:change', { path: '/plugins' })
    })
    await new Promise((r) => setTimeout(r, 30))
    assert.ok(fetchCalls.length > beforeCount)
  } finally {
    window.removeEventListener('biu:workbench-open', onOpen)
    window.removeEventListener('biu:workbench-tab', onTab)
    window.removeEventListener(ENABLE_PAGE_BLOCK_PLUGIN, onEnable)
    globalThis.fetch = prevFetch
  }
})

test('plugin system web passes name/tags/action chrome into databaseUi', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  const ui = new FakeDatabaseUi(ctx)
  ctx.slots.fill('root', () => null, {
    children: {
      'root-overlays': { kind: 'list' },
      'workbench-tabs': { kind: 'list' },
    },
  })
  await ctx.plugin(plugins2Ui)
  assert.equal(ui.last?.path, '/plugins')
  assert.equal(typeof ui.last?.chrome.Title, 'function')
  assert.equal(ui.last?.chrome.cells?.author, undefined)
  assert.equal(ui.last?.chrome.cells?.tags, undefined)
  assert.equal(ui.last?.chrome.Actions, undefined)
  assert.equal(typeof ui.last?.chrome.Action, 'function')
})

test('plugin actions expose open-tab button when running and emit plugin-tab-open on click', () => {
  const Action = pluginsChrome.Action!
  const opened: string[] = []
  const onOpen = (e: Event) => opened.push(String((e as CustomEvent<{ plugin?: string }>).detail?.plugin ?? ''))
  window.addEventListener(PLUGIN_TAB_OPEN_EVENT, onOpen)
  try {
    const view = render(
      createElement(Action, {
        action: { id: 'stop', label: '停用' },
        record: { id: 'demo-tab-plugin', installed: true, running: true, hasWeb: true, headless: false },
        busy: false,
        renderDefault: () => createElement('button', { type: 'button', 'data-testid': 'default-stop' }, '停用'),
      } as never),
    )
    assert.equal(view.container.querySelector('.tasks-icon-btn'), null)
    const openBtn = screen.getByTestId('plugin-open-tab-demo-tab-plugin')
    assert.ok(openBtn)
    fireEvent.click(openBtn)
    assert.deepEqual(opened, ['demo-tab-plugin'])
  } finally {
    window.removeEventListener(PLUGIN_TAB_OPEN_EVENT, onOpen)
  }
})

test('plugin title shows name and data-plugin-enabled attribute without legacy dot or 已装 badge', () => {
  const Title = pluginsChrome.Title!
  const view = render(
    createElement(Title, {
      record: { id: 'p-1', running: true, installed: true },
      label: 'My Plugin',
    } as never),
  )
  const root = view.container.querySelector('[data-plugin-enabled]')
  assert.ok(root)
  assert.equal(root.textContent, 'My Plugin')
  assert.equal(view.container.querySelector('.plugin-enabled-dot'), null)
  assert.equal(view.container.textContent?.includes('已装'), false)
})

test('sandbox page block registers as a core-editor builtin with sandbox sample and split-resize CSS', () => {
  const registered: Array<Record<string, unknown>> = []
  const fakeBlockEditor = {
    registerBlock(spec: Record<string, unknown>) {
      registered.push(spec)
      return () => undefined
    },
  } as unknown as BlockEditorService

  registerSandboxBlock(fakeBlockEditor)
  assert.equal(registered.length, 1)
  const spec = registered[0]!
  assert.equal(spec.kind, 'sandbox')
  assert.equal(spec.label, '沙箱')
  assert.deepEqual(spec.assets, ['file', 'dataFile'])
  const defaults = (spec.defaults as () => Record<string, unknown>)()
  assert.equal(defaults.title, '沙箱')
  assert.equal(typeof defaults.file, 'string')
  assert.equal(typeof defaults.dataFile, 'string')

  assert.match(SANDBOX_SAMPLE, /export default function App/)
  assert.match(SANDBOX_SAMPLE, /var\(--biu-color-bg\)/)

  const css = readFileSync(resolve(import.meta.dirname, '../../../core-editor/src/web/editor.css'), 'utf8')
  assert.match(css, /\.sandbox-split-resize\{[^}]*cursor:col-resize/)
  assert.match(css, /\.sandbox-split-resize::after\{[^}]*width:7px/)
})

test('builtin store plugin manifests keep expected metadata and page-tag plugin is removed', () => {
  const excalidrawManifest = JSON.parse(
    readFileSync(resolve(import.meta.dirname, '../../../../.plugin-dev/page-excalidraw/manifest.json'), 'utf8'),
  ) as { id?: string; headless?: boolean }
  assert.equal(excalidrawManifest.id, 'page-excalidraw')
  assert.equal(excalidrawManifest.headless, true)

  assert.equal(existsSync(resolve(import.meta.dirname, '../../../../.plugin-dev/page-html-blocks')), false)
  assert.equal(existsSync(resolve(import.meta.dirname, '../../../../.plugin-dev/page-tag')), false)
})

test('excalidraw fullscreen CSS keeps FixedSideContainer and App-bottom-bar visible with spaced or unspaced z-index', () => {
  const css = readFileSync(resolve(import.meta.dirname, '../../../../web/style.css'), 'utf8')
  const match = css.match(/(\[data-excalidraw-host\][^{]*)\{\s*display:\s*none\s*!important;?\s*\}/)
  assert.ok(match, 'expected [data-excalidraw-host] toolbar hide rule in web/style.css')
  const selectors = match[1]!
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  const checkHidden = (opts: { expanded?: string; style: string; targetClass: string }) => {
    const host = document.createElement('div')
    host.dataset.excalidrawHost = 'assets/board.json'
    if (opts.expanded !== undefined) host.dataset.excalidrawExpanded = opts.expanded
    host.setAttribute('style', opts.style)
    const target = document.createElement('div')
    target.className = opts.targetClass
    host.appendChild(target)
    document.body.appendChild(host)
    try {
      return selectors.some((sel) => target.matches(sel))
    } finally {
      host.remove()
    }
  }

  for (const targetClass of ['FixedSideContainer', 'App-bottom-bar']) {
    // Collapsed thumbnail: hidden regardless of browser-serialized space after colon
    assert.equal(checkHidden({ expanded: '0', style: 'z-index: 2;', targetClass }), true)
    assert.equal(checkHidden({ expanded: '0', style: 'z-index:2', targetClass }), true)
    assert.equal(checkHidden({ style: 'z-index: 2;', targetClass }), true)
    assert.equal(checkHidden({ style: 'z-index:2', targetClass }), true)
    // Parked host without z-index: hidden
    assert.equal(checkHidden({ style: 'position: fixed; width: 0; height: 0;', targetClass }), true)

    // Expanded fullscreen: visible via data-excalidraw-expanded="1"
    assert.equal(checkHidden({ expanded: '1', style: 'z-index: 9992;', targetClass }), false)
    assert.equal(checkHidden({ expanded: '1', style: 'z-index:9992', targetClass }), false)
    assert.equal(checkHidden({ expanded: '1', style: 'position: fixed;', targetClass }), false)
    assert.equal(checkHidden({ expanded: '1', style: 'z-index: 2;', targetClass }), false)

    // Legacy plugin bundle without data-excalidraw-expanded: visible for both spaced and unspaced z-index:9992
    assert.equal(checkHidden({ style: 'z-index: 9992;', targetClass }), false)
    assert.equal(checkHidden({ style: 'z-index:9992', targetClass }), false)
    assert.equal(checkHidden({ expanded: '0', style: 'z-index: 9992;', targetClass }), false)
  }
})
