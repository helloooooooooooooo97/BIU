import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import {
  HOME_WIDGET_DND_MIME,
  HOME_WIDGET_LAYOUT_STORAGE_KEY,
  addHomeWidgetToLayout,
  encodeHomeWidgetDragPayload,
  listHomeWidgets,
  registerHomeWidget,
  reorderHomeWidgetLayout,
  unregisterHomeWidget,
  type HomeWidgetDefinition,
} from './home-widgets.ts'
import { WorkbenchHome } from './workbench-home.tsx'
import type { WorkbenchTabMeta } from './workbench-stage-pane.tsx'
import { inspectorCollectionMeta } from './inspector-panels.ts'

function makeOffer(path: string, label: string): WorkbenchTabMeta {
  return {
    entry: null,
    id: `database:${path}`,
    label,
    Icon: undefined,
    iconName: '',
    description: '',
    Tab: undefined,
    ensureTrajectory: false,
    focusOnCall: false,
    common: false,
    repeatable: true,
    action: '',
  }
}

const SAMPLE_OFFERS: WorkbenchTabMeta[] = [
  makeOffer('/data', '数据'),
  makeOffer('/pages', '页面'),
  makeOffer('/plugins', '插件'),
  makeOffer('/mcp', 'MCP'),
  makeOffer('/trash', '回收站'),
]

const SAMPLE_CATALOG_ITEMS = SAMPLE_OFFERS.map((item) => {
  const meta = inspectorCollectionMeta(item.id, item.label, item.description)
  return {
    id: item.id,
    label: item.label,
    path: meta.path,
    group: meta.group,
    description: meta.description,
  }
})

function mockEmptyFetch() {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ items: [], schema: { actions: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  )
}

function makeDataTransfer(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial))
  return {
    effectAllowed: 'all',
    dropEffect: 'move',
    types: [...store.keys()],
    setData(type: string, val: string) {
      store.set(type, val)
      if (!this.types.includes(type)) this.types.push(type)
    },
    getData(type: string) {
      return store.get(type) ?? ''
    },
  }
}

beforeEach(() => {
  window.localStorage.clear()
  HTMLElement.prototype.scrollIntoView = () => {}
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  for (const def of listHomeWidgets()) unregisterHomeWidget(def.id)
  vi.restoreAllMocks()
})

test('registerHomeWidget exposes custom plugin widgets in Home canvas and Widget Library and cleans up on dispose', async () => {
  mockEmptyFetch()

  const dispose = registerHomeWidget({
    id: 'plugin:pond-radar',
    title: '灵池雷达',
    description: '实时查看各灵池上钩数与钓手状态',
    category: 'plugin',
    tone: 'orange',
    defaultSpan: 1,
    defaultVisible: true,
    order: 55,
    render: (ctx, { span }) => (
      <div data-testid="custom-pond-widget">
        pond-sessions={ctx.sessions.length} span={span}
      </div>
    ),
  })

  try {
    const view = render(
      <WorkbenchHome
        leafId="leaf-1"
        homeOffers={SAMPLE_OFFERS}
        homeCatalogItems={SAMPLE_CATALOG_ITEMS}
        sessions={[{ id: 's-1', title: '巡航钓手', updatedAt: Date.now() }]}
        onPickOffer={() => {}}
      />,
    )

    // Fixed skeleton header stays present above the widget canvas
    expect(view.getByTestId('workbench-home-skeleton')).toBeTruthy()
    expect(view.getByTestId('workbench-home-canvas')).toBeTruthy()

    // Custom registered widget mounts automatically with context & framed header
    const custom = view.getByTestId('custom-pond-widget')
    expect(custom.textContent).toContain('pond-sessions=1')
    expect(custom.textContent).toContain('span=1')

    // Resize custom widget from 1-col to 2-col
    fireEvent.click(view.getByTestId('workbench-home-widget-resize-plugin:pond-radar'))
    expect(view.getByTestId('workbench-home-widget-slot-plugin:pond-radar').getAttribute('data-widget-span')).toBe('2')
    expect(view.getByTestId('custom-pond-widget').textContent).toContain('span=2')

    // Hide widget via hover chrome button
    fireEvent.click(view.getByTestId('workbench-home-widget-hide-plugin:pond-radar'))
    expect(view.queryByTestId('custom-pond-widget')).toBeNull()

    // Open Widget Library drawer and re-add it
    fireEvent.click(view.getByTestId('workbench-home-widgets-toggle'))
    expect(view.getByTestId('workbench-home-widget-library')).toBeTruthy()
    expect(view.getByTestId('workbench-home-library-item-plugin:pond-radar')).toBeTruthy()
    fireEvent.click(view.getByTestId('workbench-home-library-toggle-plugin:pond-radar'))
    expect(view.getByTestId('custom-pond-widget')).toBeTruthy()

    // Disposing removes the widget reactively
    dispose()
    await waitFor(() => {
      expect(view.queryByTestId('custom-pond-widget')).toBeNull()
    })
  } finally {
    dispose()
  }
})

test('supports direct drag-and-drop reordering on canvas and dragging a widget from library onto Home', () => {
  mockEmptyFetch()

  const view = render(
    <WorkbenchHome
      leafId="leaf-1"
      homeOffers={SAMPLE_OFFERS}
      homeCatalogItems={SAMPLE_CATALOG_ITEMS}
      sessions={[{ id: 's-agent-1', title: '核心代理', updatedAt: Date.now() }]}
      onPickOffer={() => {}}
    />,
  )

  const canvas = view.getByTestId('workbench-home-canvas')
  const widgetOrder = () =>
    [...canvas.querySelectorAll('[data-widget-id]')].map((el) => el.getAttribute('data-widget-id'))

  expect(widgetOrder()).toEqual([
    'recently-visited',
    'favorites',
    'quick-access',
    'recent-pages',
    'activity',
  ])

  // Drag 'quick-access' before 'recently-visited'
  const src = view.getByTestId('workbench-home-widget-slot-quick-access')
  const dst = view.getByTestId('workbench-home-widget-slot-recently-visited')
  const dt = makeDataTransfer()
  fireEvent.dragStart(src, { dataTransfer: dt })
  fireEvent.dragOver(dst, { dataTransfer: dt, clientY: 0 })
  fireEvent.drop(dst, { dataTransfer: dt, clientY: 0 })

  expect(widgetOrder()[0]).toBe('quick-access')
  expect(widgetOrder()[1]).toBe('recently-visited')

  // Open library and drag 'active-agents' straight onto 'favorites'
  fireEvent.click(view.getByTestId('workbench-home-widgets-toggle'))
  const libItem = view.getByTestId('workbench-home-library-item-active-agents')
  const favSlot = view.getByTestId('workbench-home-widget-slot-favorites')
  const libDt = makeDataTransfer({
    [HOME_WIDGET_DND_MIME]: encodeHomeWidgetDragPayload({ id: 'active-agents', origin: 'library' }),
  })
  fireEvent.dragStart(libItem, { dataTransfer: libDt })
  fireEvent.dragOver(favSlot, { dataTransfer: libDt, clientY: 0 })
  fireEvent.drop(favSlot, { dataTransfer: libDt, clientY: 0 })

  expect(view.getByTestId('workbench-home-agents-widget').textContent).toContain('核心代理')
  expect(widgetOrder().indexOf('active-agents')).toBeLessThan(widgetOrder().indexOf('favorites'))

  // Layout is persisted to storage
  const persisted = Object.keys(window.localStorage).find((k) => k.includes(HOME_WIDGET_LAYOUT_STORAGE_KEY))
  expect(persisted).toBeTruthy()

  // Quick Access groups shortcuts semantically with distinct tones
  const groups = view.getByTestId('workbench-home-grid').querySelectorAll('.workbench-home-shortcut-group')
  expect(groups.length).toBeGreaterThanOrEqual(3)

  // Reset restores default order and visibility
  fireEvent.click(view.getByTestId('workbench-home-widget-reset'))
  expect(widgetOrder()).toEqual([
    'recently-visited',
    'favorites',
    'quick-access',
    'recent-pages',
    'activity',
  ])
})

test('pure layout helpers reorder and insert widgets predictably', () => {
  const defs: HomeWidgetDefinition[] = [
    { id: 'a', title: 'A', defaultSpan: 2, defaultVisible: true, order: 1, render: () => null },
    { id: 'b', title: 'B', defaultSpan: 1, defaultVisible: true, order: 2, render: () => null },
    { id: 'c', title: 'C', defaultSpan: 1, defaultVisible: false, order: 3, render: () => null },
  ]
  const base = [
    { id: 'a', span: 2 as const, visible: true },
    { id: 'b', span: 1 as const, visible: true },
    { id: 'c', span: 1 as const, visible: false },
  ]
  expect(reorderHomeWidgetLayout(base, 'b', 'a', 'before').map((x) => x.id)).toEqual(['b', 'a', 'c'])
  expect(addHomeWidgetToLayout(base, defs, 'c', 'b', 'after')).toEqual([
    { id: 'a', span: 2, visible: true },
    { id: 'b', span: 1, visible: true },
    { id: 'c', span: 1, visible: true },
  ])
})
