/** @vitest-environment jsdom */
import { afterEach, expect, test, vi } from 'vitest'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { Context, Service } from 'cordis'
import * as slots from '@biu/web-slots'
import type { SlotsService } from '@biu/web-slots'
import type { CollectionChrome, CollectionViewType, DatabaseUi } from '@biu/type-file-system/ui'
import * as pluginsUi from './index.tsx'
import {
  PLUGIN_TAB_OPEN_EVENT,
  requestOpenPluginTab,
  watchRunningWindowPlugins,
} from './page-block-plugin.ts'

class FakeDatabaseUi extends Service implements DatabaseUi {
  constructor(ctx: Context) {
    super(ctx, 'databaseUi')
  }
  decorate(_path: string, _chrome: CollectionChrome) {
    return { dispose() {} }
  }
  chrome() {
    return {}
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

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

test('watchRunningWindowPlugins opens tab on fresh start and closes tab on stop without hijacking initial hydration', async () => {
  let items: Array<Record<string, unknown>> = [
    { id: 'already-live', running: true, hasWeb: true, tags: ['tool'] },
    { id: 'arena-rogue', running: false, hasWeb: true, tags: ['game'] },
  ]
  const opened: string[] = []
  const closed: string[] = []
  const onOpen = (event: Event) => {
    const id = (event as CustomEvent<{ plugin?: string }>).detail?.plugin
    if (id) opened.push(id)
  }
  const onClose = (event: Event) => {
    const id = (event as CustomEvent<string>).detail
    if (id) closed.push(id)
  }
  window.addEventListener(PLUGIN_TAB_OPEN_EVENT, onOpen)
  window.addEventListener('biu:workbench-pane-closed', onClose)
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    return new Response(JSON.stringify({ items }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  const stop = watchRunningWindowPlugins()
  try {
    await new Promise((r) => setTimeout(r, 20))
    // Initial hydration must NOT auto-open tabs for plugins already running before reload
    expect(opened).toEqual([])

    // Fresh start of arena-rogue -> opens tab
    items = [
      { id: 'already-live', running: true, hasWeb: true, tags: ['tool'] },
      { id: 'arena-rogue', running: true, hasWeb: true, tags: ['game'] },
    ]
    window.dispatchEvent(new Event('fsdb:change'))
    await waitFor(() => expect(opened).toEqual(['arena-rogue']))

    // Stop arena-rogue -> closes workbench tab
    items = [
      { id: 'already-live', running: true, hasWeb: true, tags: ['tool'] },
      { id: 'arena-rogue', running: false, hasWeb: true, tags: ['game'] },
    ]
    window.dispatchEvent(new Event('fsdb:change'))
    await waitFor(() => expect(closed).toContain('plugin:arena-rogue'))
  } finally {
    stop()
    window.removeEventListener(PLUGIN_TAB_OPEN_EVENT, onOpen)
    window.removeEventListener('biu:workbench-pane-closed', onClose)
  }
})

test('PluginWorkbenchTabsBridge renders no floating windows, bridges legacy extras, and opens tab on registration', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  new FakeDatabaseUi(ctx)
  ctx.slots.fill('root', () => null, {
    children: {
      'root-overlays': { kind: 'list' },
      'workbench-tabs': { kind: 'list' },
      'inspector-panels': { kind: 'list' },
    },
  })
  await ctx.plugin(pluginsUi)

  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    return new Response(
      JSON.stringify({ items: [{ id: 'legacy-app', name: '旧插件', blurb: '兼容桥接' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  })

  const slotSvc = ctx.get('slots') as SlotsService
  const bridgeEntry = slotSvc.list('root-overlays').find((e) => e.id === 'plugin-workbench-tabs-bridge')
  expect(bridgeEntry).toBeTruthy()
  const Bridge = bridgeEntry!.Component

  const openedTabs: string[] = []
  const onWorkbenchTab = (event: Event) => {
    openedTabs.push(String((event as CustomEvent).detail ?? ''))
  }
  window.addEventListener('biu:workbench-tab', onWorkbenchTab)

  try {
    const view = render(<Bridge slots={slotSvc} renderSlot={() => null} />)
    // No floating window container or tray rendered
    expect(view.container.querySelector('[data-testid="plugin-store-extras"]')).toBeNull()
    expect(view.container.querySelector('[data-testid="plugin-tray"]')).toBeNull()

    // Request open before plugin finishes registering
    requestOpenPluginTab('arena-rogue')
    expect(openedTabs).toEqual([])

    // Plugin registers into workbench-tabs -> bridge immediately dispatches biu:workbench-tab
    act(() => {
      slotSvc.place('workbench-tabs', () => <div>arena</div>, {
        key: 'plugin:arena-rogue',
        props: () => ({ tabId: 'plugin:arena-rogue', tabLabel: '枪火', requiresSession: false }),
      })
    })
    await waitFor(() => expect(openedTabs).toEqual(['plugin:arena-rogue']))

    // Legacy plugin registers into plugin-store-extras -> automatically bridged into workbench-tabs
    act(() => {
      slotSvc.place('plugin-store-extras', () => <div>legacy</div>, { key: 'legacy-app' })
    })
    await waitFor(() => {
      const bridged = slotSvc.list('workbench-tabs').find((e) => e.props?.()?.tabId === 'plugin:legacy-app')
      expect(bridged).toBeTruthy()
    })
  } finally {
    window.removeEventListener('biu:workbench-tab', onWorkbenchTab)
  }
})
