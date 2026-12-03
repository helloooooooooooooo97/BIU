import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mergeInspectorBind, normalizeInspectorBind } from '../../../type-session/src/index.ts'
import { orderOpenedTabsWithPinned, reorderOpenedTabsRespectingPins } from './workbench-store.ts'

const inspector = [
  readFileSync(resolve(import.meta.dirname, './workbench-tab-bar.tsx'), 'utf8'),
  readFileSync(resolve(import.meta.dirname, './workbench-stage-pane.tsx'), 'utf8'),
  readFileSync(resolve(import.meta.dirname, './workbench-layout-store.ts'), 'utf8'),
  readFileSync(resolve(import.meta.dirname, './workbench.tsx'), 'utf8'),
].join('\n')
const css = [
  readFileSync(resolve(import.meta.dirname, '../../../../web/style.css'), 'utf8'),
  readFileSync(resolve(import.meta.dirname, '../../../../web/sidebar.css'), 'utf8'),
  readFileSync(resolve(import.meta.dirname, './workbench.css'), 'utf8'),
].join('\n')

test('inspector header places plus right after tabs, renders mascot when linked, and plus adds a catalog tab without popovers', () => {
  assert.doesNotMatch(inspector, /data-testid="inspector-more"/)
  assert.doesNotMatch(inspector, /data-testid="inspector-more-menu"/)
  assert.doesNotMatch(inspector, /data-testid="inspector-add-menu"/)
  assert.match(inspector, /inspector-tabs[\s\S]*inspector-add[\s\S]*inspector-head-tools/)
  assert.match(inspector, /inspectorMode === 'follow'[\s\S]*<SidebarMascot/)
  assert.match(inspector, /addCatalogTab/)
  assert.match(inspector, /INSPECTOR_CATALOG_TAB_ID/)
  assert.match(inspector, /label: '数据目录'/)
  assert.doesNotMatch(inspector, /closePaneLabel/)
  assert.doesNotMatch(inspector, /关闭页面/)
  assert.doesNotMatch(inspector, /inspector-more-close/)
  assert.doesNotMatch(inspector, /关闭 \$\{name\}/)
  assert.match(inspector, /inspector-add/)
  assert.match(inspector, /className="app-side-bar-head" data-biu-ignore/)
  assert.match(inspector, /PlusIcon/)
  assert.match(inspector, /inspector-empty/)
  assert.match(inspector, /isInspectorHomeOffer/)
  assert.match(inspector, /InspectorHomeCatalog/)
  assert.match(inspector, /inspectorCollectionMeta/)
  assert.match(inspector, /inspectorHomeRank\(a\.id\) - inspectorHomeRank\(b\.id\)/)
  assert.doesNotMatch(inspector, /选择要看的内容/)
  assert.doesNotMatch(inspector, /点右上角加号/)
  assert.doesNotMatch(inspector, />面板</)
  assert.doesNotMatch(inspector, /还没有打开的面板/)
  assert.match(inspector, /resolveSessionMascot/)
  assert.match(inspector, /resolveInspectorTab\(/)
  assert.match(inspector, /activeTab: instanceId/)
  assert.match(css, /\.inspector-empty-table\s*\{/)
  assert.match(css, /\.inspector-empty-row\s*\{[^}]*cursor:\s*pointer/s)
  assert.match(inspector, /item.Tab/)
  assert.match(inspector, /pruneOpenedForCollections/)
  assert.match(inspector, /biu:inspector-opened/)
})

test('inspector supports repeatable tabs and closing tabs cleanly', () => {
  assert.match(inspector, /repeatable/)
  assert.match(inspector, /nextRepeatableTabId/)
  assert.doesNotMatch(inspector, /reuseInspectorOfferPane/)
  assert.match(inspector, /slotTabId/)
  assert.match(inspector, /paneId=\{item.id\}/)
  assert.match(inspector, /inspector-stage-pane/)
  assert.match(inspector, /(?:headerTabs|leafTabs)\.map\(\(item/)
  assert.doesNotMatch(inspector, /displayTabs.find\(\(item\) => item.id === tab\)/)
  assert.match(inspector, /XMarkIcon/)
  assert.match(inspector, /onClose=\{isPinned \? undefined : handlers\.onClose\}/)
  assert.match(inspector, /queueMicrotask/)
  assert.match(inspector, /biu:inspector-pane-closed/)
  assert.match(inspector, /slotTabId\(id\) === focusTabId\) sessionView.clearInspectCall/)
  assert.match(inspector, /if \(!focusCallId \|\| !focusTabId\) return/)
  assert.doesNotMatch(inspector, /item\.repeatable \? \(/)
  assert.doesNotMatch(inspector, /添加\$\{item\.label\}/)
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
  assert.match(inspector, /inspector-tab-close-\$\{item.id\}/)
  assert.match(inspector, /inspector-tab-main/)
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
  assert.doesNotMatch(inspector, /inspector-add-check/)
  assert.match(css, /\.session-inspector \.inspector-tab svg[\s\S]*color:\s*var\(--biu-color-icon\)/)
  assert.match(css, /html\.dark \{[^}]*--biu-color-icon: #bab9b5/)
})

test('inspector header tabs sit on the same vertical center as the main header', () => {
  assert.match(css, /\.app-side-bar-head\s*\{[^}]*align-items:\s*center/s)
  assert.match(css, /\.inspector-tabs\s*\{[^}]*align-items:\s*center/s)
  // 检查器与它的头栏必须和主画布共用同一个底色 token，才不会露出接缝。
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
})

test('opened rows in the inspector add menu use the icon gray for every glyph', () => {
  // 上方已打开的项目行：左侧图标 + 右侧关闭叉号，两种主题都要是 #bab9b5
  assert.match(css, /^\.inspector-add-row>svg,\s*\n\.inspector-add-row \.size-4,[\s\S]*?color:\s*var\(--biu-color-icon-fixed\)/m)
  const block = css.slice(css.indexOf('.inspector-add-row>svg,'))
  const rule = block.slice(0, block.indexOf('}'))
  for (const selector of ['.inspector-add-close', '.inspector-add-close svg', '.inspector-add-row-main>svg']) {
    assert.equal(rule.includes(selector), true, selector)
  }
  // 行本身仍然可以继承文本色（那是给文字的），但图标有独立规则覆盖
  assert.match(css, /^\.inspector-add-row \{[^}]*color: var\(--biu-color-text\)/m)
  // 亮色主题同样钉成图标灰
  assert.match(css, /html:not\(\.dark\) \.inspector-add-close svg,[\s\S]*?color:\s*var\(--biu-color-icon-fixed\)/)
})

test('sidebar create-agent button is hidden when expanded and only shown when collapsed', () => {
  const sidebarCss = readFileSync(resolve(import.meta.dirname, '../../../../web/sidebar.css'), 'utf8')
  assert.match(sidebarCss, /\.sidebar-create-agent-head\s*\{[^}]*display:\s*none/s)
  assert.match(sidebarCss, /\.app-side-bar\.is-narrow \.sidebar-create-agent-head\s*\{[^}]*display:\s*block/s)
})

test('workbench tabs support browser-style pinning, icon-only pinned pills, unified context menu, and pin-aware ordering', () => {
  const splitView = readFileSync(resolve(import.meta.dirname, './workbench-split-view.tsx'), 'utf8')
  assert.match(splitView, /inspector-tab-context-menu/)
  assert.match(splitView, /固定标签页/)
  assert.match(splitView, /取消固定标签页/)
  assert.match(splitView, /复制标签页/)
  assert.match(splitView, /关闭其他标签页/)
  assert.match(splitView, /关闭右侧标签页/)
  // 所有标签页与分栏菜单图标必须统一来自 @heroicons/react/16/solid，不能手写风格不一致的自定义 <svg>
  assert.doesNotMatch(splitView, /<svg\b/)
  assert.match(splitView, /from '@heroicons\/react\/16\/solid'/)
  assert.match(splitView, /BookmarkIcon/)
  assert.match(splitView, /BookmarkSlashIcon/)
  assert.match(splitView, /Square2StackIcon/)
  assert.match(splitView, /ViewColumnsIcon/)
  assert.match(splitView, /ArrowsPointingInIcon/)
  assert.doesNotMatch(inspector, /reconcileSplitTree/)
  assert.match(inspector, /inspector-tabs-pin-sep/)
  assert.match(inspector, /onAuxClick/)
  assert.match(css, /\.inspector-tab\.is-pinned/)
  assert.match(css, /\.inspector-tab\.is-pinned \.inspector-crumb-actions/)
  // 分栏聚焦态不使用顶部蓝色横条，而是用未聚焦分栏文字降灰（#A2A2A2 / text-muted）与当前聚焦高亮标签（#D4D4D4 / text）区分
  assert.doesNotMatch(css, /\.inspector-split-leaf\.is-focused::before/)
  assert.match(css, /\.inspector-split-leaf:not\(\.is-focused\) \.inspector-tab\.is-active[\s\S]*?color:\s*var\(--biu-color-text-muted\)/)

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
