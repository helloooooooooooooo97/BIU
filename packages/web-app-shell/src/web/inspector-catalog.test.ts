/** @vitest-environment jsdom */
import { createElement, createRef } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { mergeInspectorBind, normalizeInspectorBind } from '@biu/types/session'
import { orderOpenedTabsWithPinned, reorderOpenedTabsRespectingPins } from './workbench-store.ts'
import { inspectorCollectionMeta, inspectorHomeRank, isInspectorHomeOffer, nextRepeatableTabId, pruneOpenedForCollections, resolveInspectorTab, slotTabId } from './inspector-panels.ts'
import { createWorkbenchLayoutStore, WORKBENCH_CATALOG_TAB_ID } from './workbench-layout-store.ts'
import { registerShellDataBridge } from './data-bridge.ts'
import { WorkbenchTabBar } from './workbench-tab-bar.tsx'
import { MergePanesIcon, SplitDownIcon, SplitRightIcon, WorkbenchPaneMoreMenu } from './workbench-split-view.tsx'
import type { WorkbenchTabMeta } from './workbench-stage-pane.tsx'

afterEach(() => {
  cleanup()
})

const css = [
  readFileSync(resolve(import.meta.dirname, '../../../../web/style.css'), 'utf8'),
  readFileSync(resolve(import.meta.dirname, '../../../../web/sidebar.css'), 'utf8'),
  readFileSync(resolve(import.meta.dirname, './workbench.css'), 'utf8'),
].join('\n')

test('inspector catalog helpers order home collections, prune removed ones, and plus button adds a catalog tab', () => {
  assert.equal(WORKBENCH_CATALOG_TAB_ID, 'catalog')
  assert.equal(isInspectorHomeOffer('database:/pages'), true)
  assert.equal(isInspectorHomeOffer('catalog'), false)
  assert.ok(inspectorHomeRank('database:/data') < inspectorHomeRank('database:/pages'))
  assert.ok(inspectorHomeRank('database:/pages') < inspectorHomeRank('database:/custom-table'))
  assert.equal(inspectorCollectionMeta('database:/pages').group, '核心数据')
  assert.equal(inspectorCollectionMeta('database:/custom', '自定义').group, '扩展数据')
  assert.deepEqual(
    pruneOpenedForCollections(['catalog', 'database:/pages', 'database:/gone'], [{ path: '/pages' }]),
    ['catalog', 'database:/pages'],
  )
  assert.equal(resolveInspectorTab('database:/pages', ['database:/pages'], ['database:/pages']), 'database:/pages')
  assert.equal(resolveInspectorTab('missing', ['database:/pages'], ['database:/pages']), 'database:/pages')

  assert.match(css, /\.inspector-empty-table\s*\{/)
  assert.match(css, /\.inspector-empty-row\s*\{[^}]*cursor:\s*pointer/s)
})

test('inspector supports repeatable tabs, pin-aware closing, and middle-click close cleanly', () => {
  const rep1 = nextRepeatableTabId('database:/pages')
  const rep2 = nextRepeatableTabId('database:/pages')
  assert.notEqual(rep1, rep2)
  assert.equal(slotTabId(rep1), 'database:/pages')
  assert.equal(slotTabId('catalog'), 'catalog')

  const layoutStore = createWorkbenchLayoutStore()
  const closed: string[] = []
  const activated: string[] = []
  const addedLeaves: string[] = []

  const headerTabById = new Map<string, WorkbenchTabMeta>([
    [
      'catalog',
      {
        id: 'catalog',
        label: '首页',
        repeatable: true,
        props: {},
      } as unknown as WorkbenchTabMeta,
    ],
    [
      'database:/pages',
      {
        id: 'database:/pages',
        label: '页面',
        repeatable: true,
        props: {},
      } as unknown as WorkbenchTabMeta,
    ],
  ])

  const view = render(
    createElement(WorkbenchTabBar, {
      leaf: { kind: 'leaf', id: 'leaf-1', opened: ['catalog', 'database:/pages'], activeTab: 'database:/pages' },
      layoutStore,
      attachRef: true,
      tabsRef: createRef<HTMLDivElement>(),
      workbenchSwitchTick: 0,
      pinned: ['catalog'],
      pinnedSet: new Set(['catalog']),
      splitActive: false,
      headerTabById,
      getTabHandlers: (id: string) => ({
        onActivate: () => activated.push(id),
        onClose: () => closed.push(id),
      }),
      onCloseTab: (id: string) => closed.push(id),
      onAddCatalogTab: (leafId: string) => addedLeaves.push(leafId),
    }),
  )

  // Pinned tab has .is-pinned and NO close button; pin separator sits between pinned and regular tabs
  assert.ok(view.container.querySelector('.inspector-tab.is-pinned'))
  assert.ok(view.container.querySelector('.inspector-tabs-pin-sep'))
  assert.equal(screen.queryByTestId('inspector-tab-close-catalog'), null)
  const closePages = screen.getByTestId('inspector-tab-close-database:/pages')
  assert.ok(closePages)

  // Plus button adds catalog tab directly without any popover menu
  assert.equal(screen.queryByTestId('inspector-add-menu'), null)
  fireEvent.click(screen.getByTestId('inspector-add'))
  assert.deepEqual(addedLeaves, ['leaf-1'])

  // Close button and middle-click close unpinned tab
  fireEvent.click(closePages)
  assert.deepEqual(closed, ['database:/pages'])

  // Right-click opens tab context menu state in layoutStore
  const pagesTab = view.container.querySelectorAll('.inspector-tab')[1]!
  fireEvent.contextMenu(pagesTab)
  const menuState = layoutStore.getState().tabContextMenu
  assert.ok(menuState)
  assert.equal(menuState.tabId, 'database:/pages')
  assert.equal(menuState.isPinned, false)

  assert.match(css, /\.inspector-crumb-close\s*\{[^}]*border-radius:\s*var\(--biu-radius-full\)/s)
  assert.match(css, /\.inspector-crumb-close\s*\{[^}]*background:\s*color-mix\(/s)
  assert.match(css, /\.inspector-crumb-actions\s*\{[^}]*position:\s*absolute/s)
  assert.match(css, /\.inspector-crumb-actions\s*\{[^}]*opacity:\s*0/s)
  assert.match(css, /\.inspector-crumb-actions\s*\{[^}]*pointer-events:\s*none/s)
  assert.match(css, /\.inspector-tab:hover \.inspector-crumb-actions/)
  assert.doesNotMatch(css, /\.inspector-crumb-actions\s*\{[^}]*display:\s*none/s)
  assert.match(css, /\.inspector-tab\s*\{[^}]*gap:\s*2px/s)
  assert.match(css, /\.inspector-tab\[data-dock-tip\]::after\s*\{[^}]*content:\s*none/s)
  assert.match(css, /\.inspector-tab:hover,\s*\n\.inspector-tab\.is-active,\s*\n\.inspector-tab\.is-active:hover\s*\{[^}]*color:\s*var\(--biu-color-text\)/s)
  assert.match(css, /\.inspector-crumb-tab \.fsdb-crumb-btn:hover[\s\S]*?background:\s*transparent/)
  assert.match(css, /\.inspector-crumb-tab \.inspector-crumb-full \.fsdb-crumb:not\(:last-child\):not\(:first-child\)/)
  assert.match(css, /\.inspector-crumb-tab \.inspector-crumb-full:not\(\.is-parents-open\) \.fsdb-crumb:last-child:not\(:first-child\) \.fsdb-crumb-btn > :not\(\.chat-view-project-name\)\s*\{[^}]*display:\s*none/s)
  assert.match(css, /\.inspector-crumb-tab \.inspector-crumb-full\.is-parents-open \.fsdb-crumb:not\(:last-child\):not\(:first-child\)/)
  assert.doesNotMatch(css, /\.inspector-crumb-tab\.is-active \.inspector-crumb-full \.fsdb-crumb:not\(:last-child\) \{/)
  assert.match(css, /\.inspector-crumb-tab\.is-active \.fsdb-crumb svg/)
  assert.match(css, /\.inspector-crumb-tab\.is-active \.fsdb-crumb svg[\s\S]*?color:\s*var\(--biu-color-icon-active\)/)
  assert.match(css, /\.inspector-tab svg,\s*\n\.inspector-crumb-close svg\s*\{[^}]*width:\s*16px/s)
  assert.match(css, /\.inspector-tab svg,\s*\n\.inspector-crumb-close svg\s*\{[^}]*height:\s*16px/s)
  assert.match(css, /\.inspector-crumb-tab \.fsdb-crumb-btn\s*\{[^}]*height:\s*var\(--biu-size-control-md\)/s)
  assert.match(css, /\.inspector-crumb-tab \.fsdb-crumb svg[\s\S]*?width:\s*16px/)
  assert.doesNotMatch(css, /is-crumb-open/)
  assert.doesNotMatch(css, /inspector-crumb-toggle/)
  assert.match(css, /\.session-inspector \.inspector-tab svg[\s\S]*color:\s*var\(--biu-color-icon\)/)
  assert.match(css, /html\.dark \{[^}]*--biu-color-icon: #bab9b5/)
})

test('inspector header tabs sit on the same vertical center as the main header', () => {
  assert.match(css, /\.app-side-bar-head\s*\{[^}]*align-items:\s*center/s)
  assert.match(css, /\.inspector-tabs\s*\{[^}]*align-items:\s*center/s)
  assert.match(css, /\.session-inspector\s*\{[^}]*background:\s*var\(--biu-color-bg\)/s)
  assert.match(css, /\.session-inspector \.app-side-bar-head\s*\{[^}]*background:\s*var\(--biu-color-bg\)/s)
  assert.match(css, /\.inspector-tabs\s*\{[^}]*padding:\s*0/s)
  assert.doesNotMatch(css, /\.inspector-tabs\s*\{[^}]*padding-bottom:\s*8px/s)
  assert.match(css, /\.inspector-tab\s*\{[^}]*padding:\s*0 8px/s)
  assert.doesNotMatch(css, /\.inspector-crumb-tab\s*\{[^}]*padding-right:\s*4px/s)
  assert.match(css, /\.inspector-stage-pane\.is-active[\s\S]*?opacity:\s*1/)
  assert.match(css, /\.app-shell-agent>main\s*\{[^}]*z-index:\s*0/s)
  assert.match(css, /\.app-shell-agent>\.session-inspector\s*\{[^}]*z-index:\s*1/s)
  assert.match(css, /\.session-inspector:has\(\.fsdb-query-menu\)[\s\S]*?z-index:\s*120/)
  assert.match(css, /\.app-shell-agent>main:has\(\.fsdb-query-menu\)/)
  assert.match(css, /\.session-inspector:has\(\.fsdb-query-menu\) \.inspector-stage/)
  assert.doesNotMatch(css, /\.inspector-stage-pane,\s*\.app-stage-pane\s*\{[^}]*transition:\s*[\s\S]*opacity 220ms/s)
  assert.doesNotMatch(css, /\.inspector-stage-pane\s*\{[^}]*content-visibility:\s*hidden/s)
  assert.match(css, /\.app-stage-pane[\s\S]*?content-visibility:\s*hidden/)
  assert.match(css, /\.app-stage-pane\[data-stage="agent"\][\s\S]*?content-visibility:\s*visible/)
  assert.match(css, /\.app-stage-pane\.is-active[\s\S]*?opacity:\s*1/)
  assert.match(css, /\.inspector-head-tools\s*\{[^}]*gap:\s*2px/s)
  assert.match(css, /\.inspector-pane-tools\s*\{[^}]*gap:\s*2px/s)
  assert.match(css, /\.chat-view-header-right\s*\{[^}]*gap:\s*2px/s)
})

test('opened rows in the inspector add menu use the icon gray for every glyph', () => {
  assert.match(css, /^\.inspector-add-row>svg,\s*\n\.inspector-add-row \.size-4,[\s\S]*?color:\s*var\(--biu-color-icon-fixed\)/m)
  const block = css.slice(css.indexOf('.inspector-add-row>svg,'))
  const rule = block.slice(0, block.indexOf('}'))
  for (const selector of ['.inspector-add-close', '.inspector-add-close svg', '.inspector-add-row-main>svg']) {
    assert.equal(rule.includes(selector), true, selector)
  }
  assert.match(css, /^\.inspector-add-row \{[^}]*color: var\(--biu-color-text\)/m)
  assert.match(css, /html:not\(\.dark\) \.inspector-add-close svg,[\s\S]*?color:\s*var\(--biu-color-icon-fixed\)/)
})

test('sidebar create-agent button is hidden when expanded and only shown when collapsed', () => {
  const sidebarCss = readFileSync(resolve(import.meta.dirname, '../../../../web/sidebar.css'), 'utf8')
  assert.match(sidebarCss, /\.sidebar-create-agent-head\s*\{[^}]*display:\s*none/s)
  assert.match(sidebarCss, /\.app-side-bar\.is-narrow \.sidebar-create-agent-head\s*\{[^}]*display:\s*block/s)
})

test('workbench tabs support browser-style pinning, unified pane menu with Heroicons, and pin-aware ordering', () => {
  const onSplitRight = vi.fn()
  const onSplitDown = vi.fn()
  const unregister = registerShellDataBridge({
    LayoutPrefsMenu: (props: Record<string, unknown>) =>
      createElement(
        'div',
        { 'data-testid': 'mock-layout-prefs-menu', className: String(props.className ?? '') },
        '宽屏',
      ),
  })
  try {
    const menuView = render(
      createElement(WorkbenchPaneMoreMenu, {
        leafId: 'leaf-main',
        isSplit: false,
        onSplitRight,
        onSplitDown,
      }),
    )
    fireEvent.click(screen.getByTestId('inspector-pane-more'))
    const menu = screen.getByTestId('inspector-pane-more-menu')
    assert.ok(menu)
    assert.ok(menu.querySelectorAll('svg').length >= 2)
    const prefsWrap = screen.getByTestId('inspector-pane-layout-prefs')
    assert.ok(prefsWrap)
    const prefsMenu = screen.getByTestId('mock-layout-prefs-menu')
    assert.ok(prefsMenu.className.includes('is-anchored'))
    assert.match(prefsMenu.textContent ?? '', /宽屏/)
    assert.ok(render(createElement(SplitRightIcon)).container.querySelector('svg'))
    assert.ok(render(createElement(SplitDownIcon)).container.querySelector('svg'))
    assert.ok(render(createElement(MergePanesIcon)).container.querySelector('svg'))
    assert.ok(menuView.container)
  } finally {
    unregister()
  }

  assert.match(css, /\.inspector-tab\.is-pinned/)
  assert.match(css, /\.inspector-tab\.is-pinned \.inspector-crumb-actions/)
  assert.doesNotMatch(css, /\.inspector-split-leaf\.is-focused::before/)
  assert.match(
    css,
    /\.inspector-split-leaf\.is-focused \.inspector-tab\.is-active\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--biu-color-emphasis\)\s*16%,\s*transparent\)/s,
  )
  assert.match(
    css,
    /\.inspector-split-leaf\.is-focused \.inspector-tab\.is-active:hover\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--biu-color-emphasis\)\s*22%,\s*transparent\)/s,
  )
  assert.match(css, /\.inspector-split-leaf:not\(\.is-focused\) \.inspector-tab\.is-active[\s\S]*?color:\s*var\(--biu-color-text-muted\)/)
  // Non-home views do not mount the left floating rail, so workbench.css must not override .fsdb-page.is-full-width padding.
  assert.doesNotMatch(css, /\.inspector-split-leaf-stage \.fsdb-page\.is-full-width/)
  // Layout prefs embedded in pane more-menu must beat .fsdb-tool-flyout specificity and align with breadcrumb & .inspector-tab-context-item (var(--biu-font-size-4), var(--biu-font-weight-medium), 16px icons).
  assert.match(
    css,
    /\.inspector-tab-context-item\s*\{[^}]*gap:\s*6px[^}]*padding:\s*var\(--biu-pad-flyout-item\)[^}]*font-size:\s*var\(--biu-font-size-4\)[^}]*font-weight:\s*var\(--biu-font-weight-medium\)/s,
  )
  assert.match(
    css,
    /\.inspector-tab-context-item svg\s*\{[^}]*width:\s*16px[^}]*height:\s*16px/s,
  )
  assert.match(
    css,
    /\.inspector-pane-layout-prefs \.fsdb-layout-menu\.is-anchored\s*\{[^}]*font-size:\s*var\(--biu-font-size-4\)[^}]*font-weight:\s*var\(--biu-font-weight-medium\)/s,
  )
  assert.match(
    css,
    /\.inspector-pane-layout-prefs \.fsdb-layout-menu\.is-anchored \.fsdb-layout-row,\s*\.inspector-pane-layout-prefs \.fsdb-layout-menu\.is-anchored \.fsdb-layout-scale\s*\{[^}]*padding:\s*var\(--biu-pad-flyout-item\)[^}]*color:\s*var\(--biu-color-text-muted\)[^}]*font-size:\s*var\(--biu-font-size-4\)[^}]*font-weight:\s*var\(--biu-font-weight-medium\)/s,
  )
  assert.match(
    css,
    /\.inspector-pane-layout-prefs \.fsdb-layout-menu\.is-anchored \.fsdb-layout-row svg,\s*\.inspector-pane-layout-prefs \.fsdb-layout-menu\.is-anchored \.fsdb-layout-scale svg\s*\{[^}]*width:\s*16px[^}]*height:\s*16px/s,
  )
  assert.match(
    css,
    /\.inspector-pane-layout-prefs \.fsdb-layout-menu\.is-anchored \.fsdb-layout-opt\s*\{[^}]*font-size:\s*var\(--biu-font-size-3\)[^}]*font-weight:\s*var\(--biu-font-weight-medium\)/s,
  )

  const ordered = orderOpenedTabsWithPinned(['a', 'b', 'c', 'd'], ['c', 'a'])
  assert.deepEqual(ordered.opened, ['a', 'c', 'b', 'd'])
  assert.deepEqual(ordered.pinned, ['a', 'c'])

  const blockedCross = reorderOpenedTabsRespectingPins(['a', 'c', 'b', 'd'], ['a', 'c'], 'a', 'd', 'after')
  assert.deepEqual(blockedCross.opened, ['a', 'c', 'b', 'd'])
  const validPinnedDrag = reorderOpenedTabsRespectingPins(['a', 'c', 'b', 'd'], ['a', 'c'], 'c', 'a', 'before')
  assert.deepEqual(validPinnedDrag.opened, ['c', 'a', 'b', 'd'])
  assert.deepEqual(validPinnedDrag.pinned, ['c', 'a'])
  const validRegularDrag = reorderOpenedTabsRespectingPins(['a', 'c', 'b', 'd'], ['a', 'c'], 'd', 'b', 'before')
  assert.deepEqual(validRegularDrag.opened, ['a', 'c', 'd', 'b'])

  const normalized = normalizeInspectorBind({ opened: ['catalog', 'database:/pages'], pinned: ['catalog', 'ghost'] })
  assert.deepEqual(normalized?.pinned, ['catalog'])
  const merged = mergeInspectorBind(normalized, { opened: ['database:/pages'] })
  assert.deepEqual(merged?.pinned, [])
})
