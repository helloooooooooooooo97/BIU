import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import {
  HOME_CANVAS_DROPPABLE_ID,
  HOME_LIBRARY_DRAG_PREFIX,
  HOME_WIDGET_LAYOUT_STORAGE_KEY,
  addHomeWidgetToLayout,
  listHomeWidgets,
  moveHomeWidgetInLayout,
  parseHomeWidgetDndId,
  registerHomeWidget,
  reorderHomeWidgetLayout,
  unregisterHomeWidget,
  type HomeWidgetDefinition,
} from './home-widgets.ts'
import { buildHeatmapGrid } from './home-builtin-widgets.tsx'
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
    order: 57,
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

    // Fixed skeleton header stays present above the @dnd-kit widget canvas
    expect(view.getByTestId('workbench-home-skeleton')).toBeTruthy()
    expect(view.getByTestId('workbench-home-canvas')).toBeTruthy()

    // Custom registered widget mounts with sortable @dnd-kit grip handle
    const custom = view.getByTestId('custom-pond-widget')
    expect(custom.textContent).toContain('pond-sessions=1')
    expect(custom.textContent).toContain('span=1')
    const grip = view.getByTestId('workbench-home-widget-grip-plugin:pond-radar')
    expect(grip.getAttribute('aria-roledescription')).toBe('sortable')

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

test('renders built-in Clock and Activity Heatmap by default and toggles Focus Timer, Quick Note, and Active Agents from library', () => {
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
    'clock',
    'activity-heatmap',
  ])

  // Built-in Clock & Activity Heatmap render live content
  expect(view.getByTestId('workbench-home-clock-widget')).toBeTruthy()
  expect(view.getByTestId('workbench-home-clock-time').textContent).toMatch(/^\d{2}:\d{2}\d{2}$/)
  expect(view.getByTestId('workbench-home-heatmap-widget')).toBeTruthy()
  expect(view.getByTestId('workbench-home-heatmap-streak').textContent).toMatch(/1/)

  // Quick Access groups shortcuts semantically with distinct tones
  const groups = view.getByTestId('workbench-home-grid').querySelectorAll('.workbench-home-shortcut-group')
  expect(groups.length).toBeGreaterThanOrEqual(3)

  // Open library and add Focus Timer, Quick Note, and Active Agents
  fireEvent.click(view.getByTestId('workbench-home-widgets-toggle'))
  fireEvent.click(view.getByTestId('workbench-home-library-toggle-pomodoro'))
  fireEvent.click(view.getByTestId('workbench-home-library-toggle-quick-note'))
  fireEvent.click(view.getByTestId('workbench-home-library-toggle-active-agents'))

  expect(view.getByTestId('workbench-home-pomodoro-widget')).toBeTruthy()
  expect(view.getByTestId('workbench-home-pomodoro-time').textContent).toBe('25:00')
  expect(view.getByTestId('workbench-home-agents-widget').textContent).toContain('核心代理')

  // Quick Note auto-persists input
  const noteInput = view.getByTestId('workbench-home-quick-note-input') as HTMLTextAreaElement
  fireEvent.change(noteInput, { target: { value: '今日重点：上线小组件' } })
  expect(noteInput.value).toBe('今日重点：上线小组件')

  // Layout is persisted to storage
  const persisted = Object.keys(window.localStorage).find((k) => k.includes(HOME_WIDGET_LAYOUT_STORAGE_KEY))
  expect(persisted).toBeTruthy()

  // CSS guard: .workbench-home-canvas.is-drop-active must not shift padding/margin (prevents drag jitter)
  const css = readFileSync(
    resolve(process.cwd(), 'packages/web-app-shell/src/web/workbench-home.css'),
    'utf8',
  )
  expect(css).not.toMatch(/\.workbench-home-canvas\.is-drop-active\s*\{[^}]*(?:padding|margin)\s*:/s)

  // Reset restores default order and visibility
  fireEvent.click(view.getByTestId('workbench-home-widget-reset'))
  expect(widgetOrder()).toEqual([
    'recently-visited',
    'favorites',
    'quick-access',
    'recent-pages',
    'activity',
    'clock',
    'activity-heatmap',
  ])
})

test('pure @dnd-kit layout helpers and buildHeatmapGrid compute order, streak, and levels accurately', () => {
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
  expect(parseHomeWidgetDndId(`${HOME_LIBRARY_DRAG_PREFIX}clock`)).toEqual({ id: 'clock', origin: 'library' })
  expect(parseHomeWidgetDndId('quick-access')).toEqual({ id: 'quick-access', origin: 'canvas' })
  expect(parseHomeWidgetDndId(HOME_CANVAS_DROPPABLE_ID)).toBeNull()
  expect(moveHomeWidgetInLayout(base, 'b', 'a').map((x) => x.id)).toEqual(['b', 'a', 'c'])
  expect(reorderHomeWidgetLayout(base, 'b', 'a', 'before').map((x) => x.id)).toEqual(['b', 'a', 'c'])
  expect(addHomeWidgetToLayout(base, defs, 'c', 'b', 'after')).toEqual([
    { id: 'a', span: 2, visible: true },
    { id: 'b', span: 1, visible: true },
    { id: 'c', span: 1, visible: true },
  ])

  const now = new Date(2026, 11, 9, 12, 0, 0)
  const day = 86_400_000
  const grid = buildHeatmapGrid(
    [
      now.getTime(),
      now.getTime() - 1000,
      now.getTime() - day,
      now.getTime() - 2 * day,
      now.getTime() - 5 * day,
    ],
    14,
    now,
  )
  expect(grid.columns.length).toBe(14)
  expect(grid.totalCount).toBe(5)
  expect(grid.activeDays).toBe(4)
  expect(grid.streak).toBe(3)
})
