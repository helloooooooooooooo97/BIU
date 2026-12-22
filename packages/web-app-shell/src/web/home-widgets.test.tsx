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
  reconcileHomeWidgetLayout,
  registerHomeWidget,
  reorderHomeWidgetLayout,
  unregisterHomeWidget,
  type HomeWidgetDefinition,
} from './home-widgets.ts'
import { HOME_BACKDROP_STORAGE_KEY } from './home-backdrop.ts'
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

    // Custom registered widget mounts cleanly in normal mode WITHOUT hover chrome or drag grip
    const custom = view.getByTestId('custom-pond-widget')
    expect(custom.textContent).toContain('pond-sessions=1')
    expect(custom.textContent).toContain('span=1')
    expect(view.queryByTestId('workbench-home-widget-chrome-plugin:pond-radar')).toBeNull()
    expect(view.queryByTestId('workbench-home-widget-grip-plugin:pond-radar')).toBeNull()
    expect(view.queryByTestId('workbench-home-widget-chrome-quick-access')).toBeNull()

    // Enter Edit Mode (Customize drawer) — widget chrome and sortable @dnd-kit grip now appear
    fireEvent.click(view.getByTestId('workbench-home-widgets-toggle'))
    expect(view.getByTestId('workbench-home-widget-library')).toBeTruthy()
    expect(view.getByTestId('workbench-home-library-item-plugin:pond-radar')).toBeTruthy()
    const grip = view.getByTestId('workbench-home-widget-grip-plugin:pond-radar')
    expect(grip.getAttribute('aria-roledescription')).toBe('sortable')

    // Resize custom widget from 1-col to 2-col in Edit Mode
    fireEvent.click(view.getByTestId('workbench-home-widget-resize-plugin:pond-radar'))
    expect(view.getByTestId('workbench-home-widget-slot-plugin:pond-radar').getAttribute('data-widget-span')).toBe('2')
    expect(view.getByTestId('custom-pond-widget').textContent).toContain('span=2')

    // Hide widget via Edit Mode chrome button, then re-add it from the drawer
    fireEvent.click(view.getByTestId('workbench-home-widget-hide-plugin:pond-radar'))
    expect(view.queryByTestId('custom-pond-widget')).toBeNull()
    fireEvent.click(view.getByTestId('workbench-home-library-toggle-plugin:pond-radar'))
    expect(view.getByTestId('custom-pond-widget')).toBeTruthy()

    // Exit Edit Mode — widget chrome disappears completely again
    fireEvent.click(view.getByTestId('workbench-home-widgets-toggle'))
    expect(view.queryByTestId('workbench-home-widget-library')).toBeNull()
    expect(view.queryByTestId('workbench-home-widget-chrome-plugin:pond-radar')).toBeNull()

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
    'recent-visits',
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
  expect(view.getByTestId('workbench-home-pomodoro-meta').textContent).toBe('今日已完成 0 次')
  // Mode switching, start/pause, and reset stay wired
  const pomoWidget = view.getByTestId('workbench-home-pomodoro-widget')
  const pomoTabs = pomoWidget.querySelectorAll<HTMLButtonElement>('[role="tab"]')
  expect(pomoTabs.length).toBe(3)
  fireEvent.click(pomoTabs[1]!)
  expect(view.getByTestId('workbench-home-pomodoro-time').textContent).toBe('05:00')
  fireEvent.click(pomoTabs[0]!)
  expect(view.getByTestId('workbench-home-pomodoro-time').textContent).toBe('25:00')
  const pomoToggle = view.getByTestId('workbench-home-pomodoro-toggle')
  expect(pomoToggle.textContent).toContain('开始')
  fireEvent.click(pomoToggle)
  expect(pomoToggle.textContent).toContain('暂停')
  fireEvent.click(pomoWidget.querySelector('.workbench-home-pomo-reset')!)
  expect(pomoToggle.textContent).toContain('开始')
  expect(view.getByTestId('workbench-home-agents-widget').textContent).toContain('核心代理')

  // Quick Note auto-persists input
  const noteInput = view.getByTestId('workbench-home-quick-note-input') as HTMLTextAreaElement
  fireEvent.change(noteInput, { target: { value: '今日重点：上线小组件' } })
  expect(noteInput.value).toBe('今日重点：上线小组件')

  // Layout is persisted to storage
  const persisted = Object.keys(window.localStorage).find((k) => k.includes(HOME_WIDGET_LAYOUT_STORAGE_KEY))
  expect(persisted).toBeTruthy()

  // CSS guards: drop-active avoids layout jitter, edit selection frame uses rounded corners
  // and pre-declares transparent outline-color (avoiding black currentColor flash on enter),
  // and Home content cards & widget surfaces stay consistently borderless
  const css = readFileSync(
    resolve(process.cwd(), 'packages/web-app-shell/src/web/workbench-home.css'),
    'utf8',
  )
  expect(css).not.toMatch(/\.workbench-home-canvas\.is-drop-active\s*\{[^}]*(?:padding|margin)\s*:/s)
  expect(css).toMatch(
    /\.workbench-home-widget-slot\s*\{[^}]*border-radius:\s*14px;[^}]*outline:\s*1px dashed transparent;[^}]*outline-offset:\s*4px;[^}]*transition:\s*outline-color 140ms ease;/s,
  )
  expect(css).toMatch(
    /\.workbench-home-widget-slot\.is-editing\s*\{[^}]*outline-color:\s*color-mix\(in srgb,\s*var\(--biu-color-border-strong\)\s*75%,\s*transparent\);/s,
  )
  expect(css).toMatch(/\.workbench-home-shortcut-group\s*\{[^}]*border:\s*0;[^}]*background:\s*var\(--biu-color-bg-subtle\);[^}]*box-shadow:\s*none;/s)
  expect(css).toMatch(/\.workbench-home\.has-backdrop-image\s+\.workbench-home-shortcut-group\b/s)
  expect(css).toMatch(/\.workbench-home-shortcut-group-head\s*\{[^}]*border-bottom:\s*0;/s)
  expect(css).toMatch(/\.workbench-home-shortcut\s*\{[^}]*border:\s*0;[^}]*background:\s*transparent;[^}]*box-shadow:\s*none;/s)
  expect(css).toMatch(/\.workbench-home-shortcut:hover\s*\{[^}]*background:\s*var\(--biu-color-bg-hover\);/s)
  expect(css).toMatch(
    /\.workbench-home\.has-backdrop-image\s+\.workbench-home-shortcut:hover,\s*\.workbench-home\.has-backdrop-image\s+\.workbench-home-shortcut:focus-visible\s*\{[^}]*background:\s*var\(--biu-color-bg-hover\);/s,
  )
  expect(css).toMatch(/\.workbench-home-shortcut-group-dot\.is-tone-public\s*\{[^}]*background:\s*var\(--biu-color-ink-orange\);/s)
  expect(css).toMatch(
    /\.workbench-home-shortcut-groups\s*\{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*quick-access;/s,
  )
  expect(css).toMatch(
    /@container quick-access \(max-width:\s*1199px\)\s*\{[\s\S]*?\.workbench-home-shortcut-groups-row\s*\{[^}]*flex-direction:\s*column;[\s\S]*?\.workbench-home-shortcut-group\s*\{[^}]*flex:\s*none;[\s\S]*?\.workbench-home-shortcuts\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fill,\s*minmax\(min\(100%,\s*132px\),\s*1fr\)\);/s,
  )
  expect(css).not.toMatch(/@container \(max-width:\s*680px\)\s*\{[\s\S]*?\.workbench-home-shortcuts\s*\{/s)
  // Focus Timer uses container-responsive symmetric layout, segmented tabs, and theme tokens
  expect(css).toMatch(/\.workbench-home-pomo-card\s*\{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*pomo-card;/s)
  expect(css).toMatch(/@container pomo-card \(min-width:\s*340px\)\s*\{[\s\S]*?\.workbench-home-pomo-body\s*\{[^}]*flex-direction:\s*row;[^}]*justify-content:\s*center;/s)
  expect(css).toMatch(/\.workbench-home-well-ring-arc\s*\{[^}]*stroke:\s*var\(--biu-color-emphasis\);/s)
  expect(css).toMatch(/\.workbench-home-well-switch\.is-on\s*\{[^}]*background:\s*var\(--biu-color-emphasis\);/s)
  expect(css).toMatch(/\.workbench-home-well-card\s*\{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*well-card;/s)
  const wellnessCss = css.slice(css.indexOf('/* Focus & Health widgets'), css.indexOf('/* Quick Note Scratchpad */'))
  expect(wellnessCss.length).toBeGreaterThan(1000)
  expect(wellnessCss).not.toMatch(/feGaussianBlur|filter:\s*blur|#[0-9a-f]{3,8}\b/i)
  expect(css).toMatch(/\.workbench-home-pomo-primary\s*\{[^}]*background:\s*var\(--biu-color-text\);[^}]*color:\s*var\(--biu-color-bg\);/s)
  expect(css).toMatch(/\.workbench-home-pomo-reset\s*\{[^}]*width:\s*32px;[^}]*height:\s*32px;[^}]*border-radius:\s*var\(--biu-radius-full\);/s)
  expect(css).toMatch(/\.workbench-home-recent-card\s*\{[^}]*border:\s*0;/s)
  expect(css).not.toMatch(/\.workbench-home-recent-card:hover\s*\{[^}]*border-color:/s)
  expect(css).not.toMatch(/\.workbench-home-recent-card\.is-new\s*\{[^}]*border-style:/s)
  expect(css).toMatch(/\.workbench-home-recent-icon\s*\{[^}]*border:\s*0;/s)
  expect(css).toMatch(/\.workbench-home-fav-empty\s*\{[^}]*border:\s*0;/s)
  expect(css).toMatch(/\.workbench-home-widget\s*\{[^}]*border:\s*0;/s)
  expect(css).toMatch(/\.workbench-home-widget-head\s*\{[^}]*border-bottom:\s*0;/s)
  expect(css).toMatch(/\.workbench-home-heatmap-cell\s*\{[^}]*border:\s*0;/s)
  expect(css).toMatch(/\.workbench-home-canvas-empty\s*\{[^}]*border:\s*0;/s)
  expect(css).toMatch(/\.workbench-home-recent-rail\s*\{[^}]*scrollbar-width:\s*none;/s)

  // Reset restores default order and visibility
  fireEvent.click(view.getByTestId('workbench-home-widget-reset'))
  expect(widgetOrder()).toEqual([
    'recent-visits',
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

  // Legacy saved layouts without 'recent-visits' insert it directly above 'recently-visited'
  const visitDefs: HomeWidgetDefinition[] = [
    { id: 'recent-visits', title: '最近访问', defaultSpan: 2, defaultVisible: true, order: 5, render: () => null },
    { id: 'recently-visited', title: '最近更新', defaultSpan: 2, defaultVisible: true, order: 10, render: () => null },
    { id: 'favorites', title: '我的收藏', defaultSpan: 2, defaultVisible: true, order: 20, render: () => null },
  ]
  const legacySaved = [
    { id: 'favorites', span: 2 as const, visible: true },
    { id: 'recently-visited', span: 2 as const, visible: true },
  ]
  expect(reconcileHomeWidgetLayout(visitDefs, legacySaved).map((x) => x.id)).toEqual([
    'favorites',
    'recent-visits',
    'recently-visited',
  ])
  // Explicit user hide/order for 'recent-visits' is preserved
  const customizedSaved = [
    { id: 'favorites', span: 2 as const, visible: true },
    { id: 'recently-visited', span: 2 as const, visible: true },
    { id: 'recent-visits', span: 1 as const, visible: false },
  ]
  expect(reconcileHomeWidgetLayout(visitDefs, customizedSaved)).toEqual(customizedSaved)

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

test('Safari-style Home backdrop supports gradient fade, full-bleed glass, curated presets, minimal none, and persistence', () => {
  mockEmptyFetch()

  const view = render(
    <WorkbenchHome
      leafId="leaf-1"
      homeOffers={SAMPLE_OFFERS}
      homeCatalogItems={SAMPLE_CATALOG_ITEMS}
      sessions={[]}
      onPickOffer={() => {}}
    />,
  )

  // Default backdrop is Accent Glow with top gradient fade
  const defaultBackdrop = view.getByTestId('workbench-home-backdrop')
  expect(defaultBackdrop.getAttribute('data-backdrop-preset')).toBe('accent-glow')
  expect(defaultBackdrop.getAttribute('data-backdrop-mode')).toBe('fade')

  // Open Customize drawer and switch to Backdrop tab
  fireEvent.click(view.getByTestId('workbench-home-widgets-toggle'))
  fireEvent.click(view.getByTestId('workbench-home-backdrop-tab'))
  expect(view.getByTestId('workbench-home-backdrop-panel')).toBeTruthy()

  // Pick a curated photo preset -> enables frosted glass backdrop image
  fireEvent.click(view.getByTestId('workbench-home-backdrop-preset-misty-peaks'))
  const photoBackdrop = view.getByTestId('workbench-home-backdrop')
  expect(photoBackdrop.getAttribute('data-backdrop-preset')).toBe('misty-peaks')
  expect(photoBackdrop.querySelector('img.workbench-home-backdrop-img')).toBeTruthy()
  expect(view.getByTestId('workbench-home').className).toContain('has-backdrop-image')

  // Switch display mode to Full-bleed Glass
  fireEvent.click(view.getByTestId('workbench-home-backdrop-mode-full'))
  expect(view.getByTestId('workbench-home-backdrop').getAttribute('data-backdrop-mode')).toBe('full')
  expect(view.getByTestId('workbench-home').className).toContain('is-backdrop-full')

  // Persisted to localStorage
  const savedKey = Object.keys(window.localStorage).find((k) => k.includes(HOME_BACKDROP_STORAGE_KEY))
  expect(savedKey).toBeTruthy()
  expect(JSON.parse(window.localStorage.getItem(savedKey!) ?? '{}')).toEqual({
    presetId: 'misty-peaks',
    mode: 'full',
  })

  // Switch to Minimal Solid ('none') removes the backdrop layer completely
  fireEvent.click(view.getByTestId('workbench-home-backdrop-preset-none'))
  expect(view.queryByTestId('workbench-home-backdrop')).toBeNull()
  expect(view.getByTestId('workbench-home').className).not.toContain('has-backdrop')
})
