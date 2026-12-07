/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { cleanup, render } from '@testing-library/react'
import { ensureTagChipStyle } from '@biu/biu-ui'
import { VisibleColumnsFlyout } from './column-order-menu.tsx'
import { colWidthStyle } from './saved-view.ts'
import { startTableColumnResize } from './table-col-resize.ts'
import { tablePinColClass, tablePinCount } from './table-window.ts'
import { measureTableCheckSlots } from './windowed-table.tsx'

afterEach(() => {
  cleanup()
})

const css = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')

test('list and detail share the chat column max width with side padding', () => {
  assert.match(css, /\.fsdb-main > :not\(\.fsdb-page-banner\)\{[^}]*max-width:var\(--biu-chat-max-width\)/)
  assert.match(css, /\.fsdb-main > :not\(\.fsdb-page-banner\)\{[^}]*margin-inline:auto/)
  assert.match(css, /\.fsdb-main > :not\(\.fsdb-page-banner\)\{[^}]*padding-left:var\(--biu-pad-page\)/)
  assert.match(css, /\.fsdb-main > :not\(\.fsdb-page-banner\)\{[^}]*padding-right:var\(--biu-pad-page\)/)
  assert.match(css, /\.fsdb-page \.tasks-search-wrap\{[^}]*color:var\(--biu-color-icon\)/)
  assert.match(css, /\.fsdb-page \.tasks-search-wrap\{[^}]*height:var\(--biu-size-control-md\)/)
  assert.match(css, /\.fsdb-page \.tasks-toolbar\{[^}]*height:var\(--biu-size-control-md\)/)
  assert.match(css, /\.fsdb-page \.tasks-search\{[^}]*height:var\(--biu-size-control-md\)/)
  assert.match(css, /\.fsdb-page \.tasks-search\{[^}]*padding:0 4px 0 0/)
  assert.match(css, /\.fsdb-page \.tasks-search-wrap\.is-open\{[^}]*color:var\(--biu-color-icon-active\)/)
  assert.match(css, /\.fsdb-page \.tasks-search-wrap\.is-open\{[^}]*flex:none/)
  assert.match(css, /\.fsdb-page \.tasks-search-wrap\.is-open \.tasks-search\{[^}]*position:absolute/)
  assert.match(css, /\.fsdb-page \.tasks-search-wrap\.is-open \.tasks-search\{[^}]*right:100%/)
  assert.doesNotMatch(css, /\.tasks-search-wrap\.is-open\{[^}]*flex:0 1 168px/)
  assert.match(css, /\.fsdb-page \.tasks-refresh,\.fsdb-page \.tasks-sort-btn\{[^}]*color:var\(--biu-color-icon\)/)
  assert.match(css, /\.fsdb-page \.tasks-refresh:hover,\.fsdb-page \.tasks-sort-btn:hover\{[^}]*color:var\(--biu-color-icon-active\)/)
  assert.match(css, /\.fsdb-page \.tasks-sort-btn\.is-active,\.fsdb-page \.tasks-refresh\.is-active\{[^}]*color:var\(--biu-color-icon-active\)/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-sort-btn\.is-active,\.fsdb-page \.tasks-refresh\.is-active\{[^}]*background:var\(--biu-color-bg-hover\)/)
  assert.match(css, /\.fsdb-page \.tasks-refresh:hover,\.fsdb-page \.tasks-sort-btn:hover\{[^}]*background:var\(--biu-color-bg-hover\)/)
  assert.match(css, /\.fsdb-page \.tasks-table thead \.tasks-th svg/)
  assert.match(css, /\.fsdb-page \.tasks-table thead \.tasks-th\.is-on svg/)
  assert.match(css, /\.fsdb-page \.tasks-toolbar-right \.tasks-sort-btn:not\(\.is-active\):not\(\.is-custom\)/)
  assert.match(css, /\.fsdb-page \.tasks-viewdd-btn svg,\.fsdb-page \.tasks-viewdd-btn \.fsdb-ui-glyph,\.fsdb-page \.tasks-viewtab svg,\.fsdb-page \.tasks-viewtab \.fsdb-ui-glyph\{[^}]*color:var\(--biu-color-icon\)/)
  assert.match(css, /\.fsdb-detail-title-icon\{[^}]*color:var\(--biu-color-icon\)/)
  assert.match(css, /\.fsdb-main > \.fsdb-detail-title-row,\.fsdb-main > \.fsdb-detail-icon-slot\{[^}]*flex:none/)
  assert.match(css, /\.fsdb-detail-title-row\{[^}]*padding-bottom:6px/)
  assert.match(css, /\.fsdb-detail-main > :not\(\.fsdb-page-banner\)\{[^}]*max-width:var\(--biu-chat-max-width\)/)
  assert.match(css, /\.fsdb-detail-main > :not\(\.fsdb-page-banner\)\{[^}]*margin-inline:auto/)
  assert.match(css, /\.fsdb-detail-main > :not\(\.fsdb-page-banner\)\{[^}]*padding-left:var\(--biu-pad-page\)/)
  assert.match(css, /\.fsdb-detail-main > :not\(\.fsdb-page-banner\)\{[^}]*padding-right:var\(--biu-pad-page\)/)
  assert.match(css, /\.fsdb-detail-main > \.fsdb-tag-collect\{[^}]*padding-left:0/)
  assert.match(css, /\.fsdb-detail-main > \.fsdb-tag-collect\{[^}]*padding-right:0/)
  assert.match(css, /\.fsdb-detail-main\{[^}]*gap:10px/)
  assert.match(css, /\.fsdb-detail-title-icon\{[^}]*width:78px/)
  assert.match(css, /\.fsdb-detail-title-icon svg\{[^}]*width:78px/)
  assert.match(css, /\.fsdb-page \.fsdb-detail-aside \.tasks-table\{[^}]*table-layout:fixed/)
  assert.match(css, /\.fsdb-page \.fsdb-detail-aside \.tasks-table\{[^}]*border-right:0/)
  assert.match(css, /\.fsdb-page \.fsdb-detail-aside \.tasks-table\{[^}]*min-width:0/)
  assert.match(css, /\.fsdb-detail-aside \.tasks-table th:first-child,\.fsdb-detail-aside \.tasks-table td:first-child\{[^}]*width:12rem/)
  assert.match(css, /\.fsdb-page \.fsdb-detail-aside \.tasks-table th:last-child,\.fsdb-page \.fsdb-detail-aside \.tasks-table td:last-child\{[^}]*overflow:hidden/)
  assert.match(css, /\.fsdb-detail-aside \.fsdb-prop-tr\.is-tag-fold \.fsdb-proprow-k\{[^}]*min-height:22px/)
  assert.match(css, /\.fsdb-detail-aside \.fsdb-prop-tr\.is-tag-fold \.fsdb-proprow-k\{[^}]*padding-top:0/)
  assert.match(css, /\.fsdb-detail-aside \.fsdb-prop-tr\.is-tag-fold \.fsdb-prop-val\.is-schema\{[^}]*padding-top:0/)
  assert.match(css, /\.fsdb-detail-aside \.fsdb-prop-tr\.is-tag-fold \.fsdb-prop-val\.is-schema>\.fsdb-pop-host[\s\S]*?min-height:22px/)
  assert.match(css, /\.fsdb-detail-aside \.fsdb-prop-tr\.is-tag-fold \.fsdb-prop-val\.is-schema>\.fsdb-pop-host[^}]*min-height:calc\(32px - var\(--biu-stroke-width\)\)[^}]*padding:4px 6px/)
  assert.match(css, /\.fsdb-detail-aside \.fsdb-prop-tr\.is-tag-fold \.fsdb-prop-val\.is-schema>:not\(\.fsdb-schema\)[^}]*padding:4px 6px/)
  assert.match(
    css,
    /\.fsdb-prop-tr\.is-tag-fold\.is-open \.fsdb-schema:has\(\.fsdb-schema-pack\)>\.fsdb-pop-host[\s\S]*?align-items:center/,
  )
  assert.match(
    css,
    /\.fsdb-prop-tr\.is-tag-fold\.is-open \.fsdb-schema:has\(\.fsdb-schema-pack\)>\.fsdb-pop-host[\s\S]*?padding:4px 6px/,
  )
  assert.match(css, /\.fsdb-proprow\.is-tag-fold \.fsdb-proprow-k,\.fsdb-prop-tr\.is-tag-fold \.fsdb-proprow-k\{[^}]*padding-top:0/)
  assert.match(css, /\.fsdb-page \.tasks-table \.fsdb-prop-tr\.is-tag-fold td:first-child\{[^}]*vertical-align:top[^}]*padding-top:4px/)
  assert.match(css, /\.fsdb-page \.fsdb-detail-aside \.tasks-table\.is-wrap \.fsdb-prop-tr\.is-tag-fold\.is-open:has\(\.fsdb-schema-pack\) td\{[^}]*vertical-align:top/)
  assert.match(css, /\.fsdb-detail-aside \.fsdb-prop-tr\.is-tag-fold \.fsdb-schema\{[^}]*gap:0/)
  assert.match(css, /\.fsdb-detail-aside \.fsdb-prop-tr\.is-tag-fold\.is-open \.fsdb-schema-pack\{[^}]*padding-top:0/)
  assert.match(css, /\.fsdb-schema-pack\{[^}]*padding:0/)
  assert.match(css, /\.fsdb-page \.fsdb-detail-aside \.tasks-table \.fsdb-prop-tr\.is-tag-fold td:last-child\{[^}]*padding:0/)
  assert.match(css, /\.fsdb-page \.tasks-table \.fsdb-prop-tr\.is-tag-fold td:first-child\{[^}]*padding-top:4px/)
  assert.match(css, /\.fsdb-page \.tasks-table \.fsdb-prop-tr\.is-open:has\(\.fsdb-schema-pack\) td\{[^}]*height:auto/)
  assert.match(css, /\.fsdb-page \.tasks-table \.fsdb-prop-tr td\{[^}]*height:32px/)
  assert.match(css, /\.fsdb-schema-pack-head\{[^}]*min-height:32px/)
  assert.match(css, /\.fsdb-schema-pack-head\{[^}]*box-sizing:border-box/)
  assert.match(css, /\.fsdb-schema-pack-head\{[^}]*box-shadow:0 var\(--biu-stroke-width\) 0 0 color-mix\(in srgb,var\(--biu-color-border\) 80%,transparent\)/)
  assert.match(css, /\.fsdb-schema-prop\{[^}]*min-height:32px/)
  assert.match(css, /\.fsdb-schema-prop\{[^}]*box-sizing:border-box/)
  assert.match(css, /\.fsdb-schema-prop\{[^}]*box-shadow:0 var\(--biu-stroke-width\) 0 0 color-mix\(in srgb,var\(--biu-color-border\) 80%,transparent\)/)
  assert.match(css, /\.fsdb-schema-addprop\{[^}]*min-height:32px/)
  assert.match(css, /\.fsdb-schema-addprop\{[^}]*box-shadow:0 var\(--biu-stroke-width\) 0 0 color-mix\(in srgb,var\(--biu-color-border\) 80%,transparent\)/)
  assert.match(css, /\.fsdb-prop-tr\.is-tag-fold\.is-open \.fsdb-schema:has\(\.fsdb-schema-pack\)>\.fsdb-pop-host[\s\S]*?min-height:32px/)
  assert.match(css, /\.fsdb-prop-tr\.is-tag-fold\.is-open \.fsdb-schema:has\(\.fsdb-schema-pack\)>\.fsdb-pop-host[\s\S]*?box-sizing:border-box/)
  assert.match(css, /\.fsdb-prop-tr\.is-tag-fold\.is-open \.fsdb-schema:has\(\.fsdb-schema-pack\)>\.fsdb-pop-host\{[^}]*box-shadow:0 var\(--biu-stroke-width\) 0 0/)
  assert.doesNotMatch(css, /(?<!\.is-open )\.fsdb-schema:has\(\.fsdb-schema-pack\)>\.fsdb-pop-host\{[^}]*box-shadow:0 var\(--biu-stroke-width\) 0 0/)
  assert.match(css, /\.fsdb-schema-pack:last-child>:last-child\{[^}]*box-shadow:none/)
  assert.match(css, /\.fsdb-schema-prop\{[^}]*width:100%/)
  assert.match(css, /\.fsdb-schema-prop-v>\.fsdb-pop-host[\s\S]*?flex:1 1 auto/)
  assert.match(css, /\.fsdb-schema-prop-v>\.fsdb-pop-host[\s\S]*?width:auto/)
  assert.match(css, /\.fsdb-page \.fsdb-detail-aside \.tasks-table\.is-wrap \.fsdb-schema-prop-v \.fsdb-pop-host\{[^}]*width:auto/)
  assert.match(css, /\.fsdb-schema-prop-del\{[^}]*flex:none/)
  assert.match(css, /\.fsdb-detail-aside \.fsdb-prop,\.fsdb-detail-aside \.fsdb-prop-tr\{[^}]*display:table-row/)
  assert.doesNotMatch(css, /\.fsdb-detail-main > \.tasks-toolbar\{[^}]*padding-bottom:8px/)
  assert.doesNotMatch(css, /\.fsdb-detail-main > \.tasks-toolbar\{[^}]*background-image/)
  assert.match(css, /\.fsdb-detail-main > \.tasks-toolbar\{[^}]*position:sticky/)
  assert.match(css, /\.fsdb-detail-main > \.tasks-toolbar\{[^}]*top:0/)
  assert.doesNotMatch(css, /animation-timeline:scroll\(nearest\)/)
  assert.match(css, /\.fsdb-page:not\(\.is-sheet\) \.fsdb-main > \.tasks-toolbar,\.fsdb-page \.fsdb-detail-main > \.tasks-toolbar\{[^}]*padding-left:12px;padding-right:12px/)
  assert.doesNotMatch(css, /\.fsdb-main > \.tasks-toolbar,\.fsdb-detail-main > \.tasks-toolbar\{[^}]*transition:[^}]*(max-width|padding)/)
  assert.match(css, /\.fsdb-page:not\(\.is-sheet\) \.fsdb-main > \.tasks-toolbar > \.tasks-toolbar-left,\.fsdb-page \.fsdb-detail-main > \.tasks-toolbar > \.tasks-toolbar-left\{[^}]*transform:translate3d\(var\(--fsdb-toolbar-shift\),0,0\)/)
  assert.match(css, /\.fsdb-page:not\(\.is-sheet\) \.fsdb-main > \.tasks-toolbar\.is-stuck > \.tasks-toolbar-left[\s\S]*?transform:translate3d\(0,0,0\)/)
  assert.match(css, /\.fsdb-detail-main > \.tasks-toolbar::after\{[^}]*left:var\(--fsdb-toolbar-rest-inset\)/)
  assert.match(css, /\.fsdb-detail-main > \.tasks-toolbar::after\{[^}]*right:var\(--fsdb-toolbar-rest-inset\)/)
  assert.match(css, /\.fsdb-detail-main > \.tasks-toolbar::after\{[^}]*top:0/)
  assert.match(css, /\.fsdb-main > \.tasks-toolbar\.is-stuck::after,\.fsdb-detail-main > \.tasks-toolbar\.is-stuck::after\{left:12px;right:12px\}/)
  assert.match(css, /\.fsdb-main > \.tasks-toolbar::after[\s\S]*?--page-read/)
  assert.match(css, /\.fsdb-main > \.tasks-toolbar::after[\s\S]*?height:2px/)
  assert.match(css, /\.fsdb-main \.tasks-table-wrap \.tasks-table thead\.is-pinned\{[^}]*z-index:8/)
  assert.doesNotMatch(css, /\.fsdb-detail-main > \.fsdb-fileview[^{]*\{[^}]*border-top/)
  assert.match(css, /\.fsdb-page-banner\{[^}]*width:100%/)
  assert.match(css, /\.fsdb-page\.is-full-width \.fsdb-main > :not\(\.fsdb-page-banner\),\.fsdb-page\.is-full-width \.fsdb-detail-main > :not\(\.fsdb-page-banner\)\{[^}]*max-width:none/)
  assert.doesNotMatch(css, /\.fsdb-page\.is-full-width[^{]*\{[^}]*padding:[^}]*24px/)
  assert.doesNotMatch(css, /flex:0 0 36%/)
  assert.match(css, /\.fsdb-page\{[^}]*--fsdb-check-gutter:48px/)
  assert.match(css, /\.fsdb-page \.tasks-table:not\(\.is-grid\) tbody tr:last-child:not\(\.fsdb-table-pad\) td/)
  assert.match(css, /\.fsdb-page \.tasks-table th\.is-pin-col,\.fsdb-page \.tasks-table td\.is-pin-col\{[^}]*position:sticky/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-table td:has\(\.fsdb-title-host\)\{[^}]*padding-right:var\(--fsdb-row-tools-w\)/)
  assert.match(css, /\.fsdb-page \.tasks-title-aside\{[^}]*display:inline-flex/)
  assert.match(css, /\.fsdb-page \.tasks-row-tools-slot\{[^}]*display:inline-flex/)
  assert.match(css, /\.fsdb-page \.tasks-row-tools-slot\{[^}]*right:8px/)
  assert.match(css, /\.fsdb-page \.tasks-table th\{[^}]*z-index:5/)
  assert.match(css, /\.fsdb-page \.tasks-table tbody tr:hover\{[^}]*z-index:6/)
  assert.match(css, /\.fsdb-page \[data-dock-tip\]::after\{[^}]*display:none/)
  assert.match(css, /\.fsdb-dock-tip\{[^}]*position:fixed/)
  assert.match(css, /\.fsdb-page \.tasks-table\{[^}]*font-weight:var\(--biu-font-weight-medium\)/)
  assert.match(css, /\.fsdb-cell\{[^}]*overflow:hidden/)
  assert.match(css, /\.fsdb-page \.tasks-table td\{[^}]*overflow:visible/)
  assert.match(css, /\.fsdb-page \.tasks-table:not\(\.is-wrap\) \.fsdb-cell > span:not\(\.fsdb-ref-chips\):not\(\.biu-tags\):not\(\.fsdb-person-list\):not\(\.fsdb-files\)\{[^}]*text-overflow:ellipsis/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-table th,\.fsdb-page \.tasks-table td\{[^}]*overflow:visible/)
  assert.match(css, /\.fsdb-page \.fsdb-proprow-v \.biu-tag,[\s\S]*?font-weight:var\(--biu-font-weight-medium/)
  assert.doesNotMatch(css, /\.fsdb-page \.fsdb-proprow-v \.biu-tag,\.fsdb-page \.fsdb-proprow-v \.fsdb-token\{[^}]*font-weight:var\(--biu-font-weight-regular\)/)
  assert.match(css, /\.fsdb-page \.tasks-table td\{[^}]*color:var\(--biu-color-text\)/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-table td\{[^}]*--biu-color-text:var\(--biu-color-text\)/)
  assert.match(css, /\.fsdb-page \.tasks-table td \.fsdb-plain-input,[\s\S]*?\.fsdb-page \.tasks-table td \.biu-tag,[\s\S]*?font-weight:var\(--biu-font-weight-medium/)
  assert.match(css, /\.fsdb-page \.tasks-table td \.fsdb-scope-tag,[\s\S]*?\.fsdb-page \.tasks-table td \.fsdb-scope-tag\.is-read,[\s\S]*?color:var\(--biu-tag\)/)
  assert.match(css, /\.fsdb-scope-tag\.is-shared,[\s\S]*?--biu-tag:var\(--biu-color-ink-blue\)/)
  assert.match(css, /\.fsdb-page \.tasks-table td \.fsdb-scope-tag svg,[\s\S]*?color:var\(--biu-tag\)/)
  assert.match(css, /\.fsdb-page \.tasks-table td \.fsdb-cellselect-trigger\.is-empty,[\s\S]*?color:var\(--biu-color-text-subtle\)/)
  assert.match(css, /\.fsdb-scope-tag\{[^}]*color:var\(--biu-tag\)/)
  assert.match(css, /\.fsdb-proprow-k,\.fsdb-prop>span:first-child\{[^}]*font-weight:var\(--biu-font-weight-medium\)/)
  assert.match(css, /\.fsdb-proprow-v,\.fsdb-prop-val,\.fsdb-detail-id\{[^}]*font-weight:var\(--biu-font-weight-medium\)/)
  assert.match(css, /\.fsdb-detail-id\{[^}]*font-family:inherit/)
  assert.doesNotMatch(css, /\.fsdb-detail-id\{[^}]*font-family:var\(--font-mono\)/)
  assert.match(css, /\.fsdb-pop-empty,\.fsdb-detail-aside \.fsdb-pop-empty\{[^}]*font-size:var\(--biu-font-size-4\)/)
  assert.match(css, /\.fsdb-pop-empty,\.fsdb-detail-aside \.fsdb-pop-empty\{[^}]*font-weight:var\(--biu-font-weight-semibold\)/)
  assert.doesNotMatch(css, /\.fsdb-pop-empty,\.fsdb-detail-aside \.fsdb-pop-empty\{[^}]*font-size:13px/)
  assert.doesNotMatch(css, /\.inspector-database-page \.fsdb-main,\.inspector-database-page \.fsdb-detail-main\{[^}]*padding-left:28px/)
  assert.doesNotMatch(css, /inspector-database-page[^{]*\{[^}]*padding-left:28px/)
  assert.match(css, /\.fsdb-page \.tasks-table\.is-wrap\.is-truncate \.fsdb-title-text\{[^}]*-webkit-line-clamp:2/)
  assert.match(css, /\.fsdb-page \.tasks-table\.is-wrap\.is-truncate \.fsdb-cell\{[^}]*max-height:2\.8em/)
  assert.doesNotMatch(css, /\.tasks-table\.is-wrap\.is-truncate \.fsdb-cell\{[^}]*display:-webkit-box/)
  assert.doesNotMatch(css, /max-width:min\(42%,22rem\)/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-group-fold:hover \.sidebar-group-fold-face\{[^}]*display:grid/)
  assert.match(css, /\.fsdb-crumb-menu\{[^}]*background:var\(--biu-color-bg-popover\)/)
  assert.match(css, /\.fsdb-crumb-menu\{[^}]*border:var\(--biu-stroke-width\) solid var\(--biu-color-border-popover\)/)
  assert.match(css, /\.fsdb-page \.tasks-queue-ghead\{[^}]*width:100%/)
  assert.match(css, /\.fsdb-page \.tasks-queue-count\{[^}]*margin-left:0/)
  assert.match(css, /\.fsdb-page \.tasks-queue-ghead\{[^}]*color:var\(--biu-color-text\)/)
  assert.match(css, /\.fsdb-page \.tasks-queue-gshare\{[^}]*color:var\(--biu-color-icon-fixed\)/)
  assert.match(css, /\.fsdb-page \.tasks-queue-count\{[^}]*color:var\(--biu-color-text\)/)
  assert.match(css, /\.fsdb-page \.tasks-queue-count\{[^}]*border-radius:4px/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-queue-count\{[^}]*border-radius:8px/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-queue-count\{[^}]*margin-left:auto/)
  assert.match(css, /\.fsdb-page \.tasks-table tr\.fsdb-group-row td\{[^}]*padding:6px 0/)
  assert.match(css, /\.fsdb-page \.tasks-table tr\.fsdb-group-row \.tasks-queue-ghead\{[^}]*padding:0 6px/)
  assert.match(css, /\.fsdb-page \.tasks-table tr\.fsdb-group-row \.tasks-queue-ghead\{[^}]*gap:6px/)
  assert.match(css, /\.fsdb-page \.tasks-group-fold\{[^}]*width:16px/)
  assert.match(css, /\.fsdb-page \.tasks-table tr\.fsdb-group-pager \.fsdb-pager\{[^}]*padding:0 6px/)
  assert.match(css, /\.fsdb-page \.tasks-table tr\.fsdb-group-pager \.fsdb-pager-meta\{[^}]*color:var\(--biu-color-text\)/)
  assert.match(css, /\.fsdb-page \.tasks-table-wrap\{[^}]*container-type:inline-size/)
  assert.match(css, /\.fsdb-page \.tasks-table tr\.fsdb-group-row \.tasks-queue-ghead,\.fsdb-page \.tasks-table tr\.fsdb-group-pager \.fsdb-pager\{[^}]*position:sticky/)
  assert.match(css, /\.fsdb-page \.tasks-table tr\.fsdb-group-row \.tasks-queue-ghead,\.fsdb-page \.tasks-table tr\.fsdb-group-pager \.fsdb-pager\{[^}]*left:0/)
  assert.match(css, /\.fsdb-page \.tasks-table tr\.fsdb-group-row \.tasks-queue-ghead,\.fsdb-page \.tasks-table tr\.fsdb-group-pager \.fsdb-pager\{[^}]*100cqw/)
  assert.match(css, /\.fsdb-page \.tasks-row-tools-slot\{[^}]*width:auto/)
  assert.match(css, /\.fsdb-page \.fsdb-title-host\{[^}]*overflow:hidden/)
  assert.match(css, /\.fsdb-page \.fsdb-proplist \.fsdb-proprow\{[^}]*display:inline-flex/)
  assert.doesNotMatch(css, /\.fsdb-proplist \.fsdb-proprow\{[^}]*grid-template-columns:max-content minmax\(0,1fr\)/)
  assert.match(css, /\.tasks-viewdd-menu\{[^}]*min-width:320px/)
  assert.match(css, /\.tasks-viewtabs\{[^}]*overflow:visible/)
  assert.match(css, /\.fsdb-page \.tasks-viewdd-btn svg,\.fsdb-page \.tasks-viewdd-btn \.fsdb-ui-glyph\{[^}]*color:var\(--biu-color-icon\)/)
  assert.match(css, /\.fsdb-page \.tasks-viewtab\.is-active svg,\.fsdb-page \.tasks-viewdd-btn\.is-active svg\{[^}]*color:var\(--biu-color-icon-active\)/)
  assert.match(css, /\.fsdb-page \.tasks-viewdd-btn\{[^}]*height:var\(--biu-size-control-md\)/)
  assert.match(css, /\.fsdb-page \.tasks-viewdd-btn\{[^}]*border-radius:6px/)
  assert.match(css, /\.fsdb-page \.tasks-viewdd-btn\{[^}]*font-weight:var\(--biu-font-weight-medium\)/)
  assert.match(css, /\.fsdb-crumb-btn \*,\.fsdb-crumb-option \*,\.fsdb-crumb-create \*\{cursor:inherit\}/)
  assert.match(css, /\.fsdb-page \.tasks-table svg\{pointer-events:none\}/)
  assert.match(css, /\.fsdb-crumb-btn\{[^}]*height:var\(--biu-size-control-md\)/)
  assert.match(css, /\.fsdb-crumb-btn\{[^}]*font-weight:var\(--biu-font-weight-medium\)/)
  assert.match(css, /\.fsdb-crumb-btn\{[^}]*color:var\(--biu-color-text\)/)
  assert.match(css, /\.fsdb-crumb \.fsdb-crumb-btn,\.fsdb-crumb:last-child \.fsdb-crumb-btn,\.fsdb-crumb:last-child \.fsdb-crumb-btn:hover,\.fsdb-crumb:last-child \.fsdb-crumb-btn\.is-open\{[^}]*color:var\(--biu-color-text\)/)
  assert.match(css, /\.fsdb-crumb svg,\.fsdb-crumb-btn svg/)
  assert.match(css, /\.chat-view-header \.fsdb-crumb svg[\s\S]*?color:var\(--biu-color-icon-active\)/)
  assert.match(css, /\.inspector-crumb-tab\.is-active \.fsdb-crumb svg[\s\S]*?color:var\(--biu-color-icon-active\)/)
  assert.match(css, /\.fsdb-crumb-option\{[^}]*font-weight:var\(--biu-font-weight-medium\)/)
  assert.match(css, /\.fsdb-crumb-option svg[\s\S]*?color:var\(--biu-color-icon\)/)
  assert.match(css, /\.fsdb-crumb-option\.is-active svg[\s\S]*?color:var\(--biu-color-icon-active\)/)
  assert.match(css, /\.tasks-viewdd-item-actions\{[^}]*margin-left:auto/)
  assert.match(css, /\.tasks-viewdd-item-actions\{[^}]*gap:0/)
  assert.match(css, /\.tasks-viewdd-item\.is-active::before\{[^}]*background:var\(--biu-color-bg-hover\)/)
  assert.match(css, /\.tasks-viewdd-item\.is-drag\{[^}]*opacity:0/)
  assert.doesNotMatch(css, /\.tasks-viewdd-check\{/)
  assert.doesNotMatch(css, /\.tasks-viewdd-item-actions\{[^}]*visibility:hidden/)
  assert.match(css, /\.tasks-viewdd-act\{[^}]*width:22px/)
  assert.match(css, /\.tasks-viewdd-act\{[^}]*color:var\(--biu-color-icon\)/)
  assert.match(css, /\.fsdb-checkrow\{[^}]*font-weight:var\(--biu-font-weight-medium\)/)
  assert.match(css, /\.fsdb-checkrow\{[^}]*color:var\(--biu-color-text-muted\)/)
  assert.match(css, /\.fsdb-checkrow\.is-on\{[^}]*font-weight:var\(--biu-font-weight-medium\)/)
  assert.match(css, /\.fsdb-checkrow-icon\{[^}]*color:var\(--biu-color-icon\)/)
  assert.match(css, /\.fsdb-checkrow\.is-on \.fsdb-checkrow-icon[\s\S]*?color:var\(--biu-color-icon-active\)/)
  assert.match(css, /\.tasks-sort-head\{[^}]*font-weight:var\(--biu-font-weight-medium\)/)
  assert.match(css, /\.tasks-sort-head\{[^}]*color:var\(--biu-color-text-muted\)/)
  assert.match(css, /\.tasks-sort-search\{[^}]*min-height:var\(--biu-size-control-lg\)/)
  assert.match(css, /\.tasks-sort-search\{[^}]*background:transparent/)
  assert.match(css, /\.fsdb-tool-flyout \.db-search-field[\s\S]*?background:transparent/)
  assert.match(css, /\.tasks-sort-list\{[^}]*flex-direction:column/)
  assert.match(css, /\.fsdb-tool-flyout \.tasks-sort-list,[\s\S]*?gap:var\(--biu-gap-flyout\)/)
  assert.match(
    css,
    /\.fsdb-tool-flyout \.fsdb-tool-row,[\s\S]*?min-height:var\(--biu-size-control-lg\);height:auto;padding:var\(--biu-pad-flyout-item\)/,
  )
  assert.match(css, /html:not\(\.dark\) \.tasks-viewdd-menu[\s\S]*color:\s*var\(--biu-color-text\)/)
  assert.match(css, /\.fsdb-page \.tasks-viewdd-menu[\s\S]*?font-weight:var\(--biu-font-weight-medium\)/)
  assert.match(css, /\.fsdb-page \.tasks-viewdd-item-main[\s\S]*?font-weight:var\(--biu-font-weight-medium\)/)
  assert.match(css, /html:not\(\.dark\) \.fsdb-query-menu svg[\s\S]*color:\s*var\(--biu-color-icon\)/)
  assert.doesNotMatch(css, /\.fsdb-checkrow\.is-on\{[^}]*font-weight:var\(--biu-font-weight-semibold\)/)
  assert.match(css, /\.fsdb-col-tag-count\{/)
  assert.match(css, /\.fsdb-col-tag-flyout\{[^}]*z-index:280/)
  assert.match(css, /\.fsdb-page \.tasks-toolbar-right:has\(\.fsdb-query-menu\)/)
  assert.match(css, /\.fsdb-page \.fsdb-query-menu\{/)
  assert.match(css, /\.fsdb-query-flyout\.fsdb-page\{[^}]*position:relative/)
  assert.match(css, /\.fsdb-query-flyout\.fsdb-page\.is-start\{[^}]*align-items:flex-start/)
  assert.match(css, /\.fsdb-query-flyout \.tasks-viewdd-menu\{[^}]*position:relative/)
  assert.match(css, /\.fsdb-page \.fsdb-query-menu\{[^}]*overflow-x:hidden/)
  assert.match(css, /\.fsdb-page \.fsdb-query-menu\{[^}]*width:min\(92vw,280px\)/)
  assert.match(css, /\.fsdb-page \.fsdb-query-menu\.is-filter\{[^}]*width:min\(92vw,560px\)/)
  assert.match(css, /\.fsdb-page \.fsdb-query-rule > \.fsdb-cellselect:nth-last-child\(2\)/)
  assert.match(css, /\.fsdb-page \.fsdb-query-menu \.fsdb-cellselect\.is-field \.fsdb-cellselect-trigger\{[^}]*overflow:hidden/)
  assert.match(css, /\.fsdb-query-grip\{[^}]*color:var\(--biu-color-icon\)/)
  assert.match(css, /\.fsdb-query-grip\{[^}]*cursor:grab/)
  assert.match(css, /\.fsdb-query-menu \.fsdb-query-grip\{[^}]*height:28px/)
  assert.match(css, /\.fsdb-query-x\{[^}]*height:28px/)
  assert.match(css, /\.fsdb-query-input\{[^}]*height:28px/)
  assert.match(css, /\.fsdb-query-input\{[^}]*border-radius:7px/)
  assert.match(css, /\.fsdb-query-drag-overlay\{[^}]*border-radius:var\(--biu-radius-popover\)/)
  assert.match(css, /\.fsdb-query-drag-overlay\{[^}]*box-shadow:var\(--biu-shadow-popover\)/)
  assert.match(css, /\.fsdb-query-join\{[^}]*font-size:var\(--biu-font-size-4\)/)
  assert.match(css, /\.fsdb-query-drag-overlay\{/)
  assert.match(css, /\.fsdb-col-drag-row\{/)
  assert.match(css, /\.fsdb-query-grip\.is-locked\{/)
  assert.doesNotMatch(css, /\.fsdb-query-grip\.is-locked\{[^}]*visibility:hidden/)
  assert.match(css, /\.fsdb-col-menu \.fsdb-checkrow:hover,\.fsdb-page \.fsdb-col-menu \.fsdb-checkrow\.is-on\{[^}]*background:transparent/)
  assert.match(css, /\.fsdb-page \.fsdb-query-join\.is-btn\{/)
  assert.match(css, /\.fsdb-right-body:has\(\.fsdb-detail-stage\) \.app-pane-in[,{][^}]*overflow:visible/)
  assert.match(css, /\.fsdb-right-body:has\(\.fsdb-detail-stage\) \.app-pane-in[,{][^}]*width:100%/)
  assert.match(css, /\.fsdb-right-body:has\(> \* > \.fsdb-workspace > \.fsdb-pager\)\{[^}]*overflow:auto/)
  assert.match(css, /\.fsdb-right-body:has\(\.fsdb-detail-stage\)\{[^}]*overflow:auto/)
  assert.doesNotMatch(css, /\.fsdb-right-body:has\(\.fsdb-pager\)\{/)
  assert.match(css, /\.inspector-database-page \.fsdb-right-body\{[^}]*overflow:auto/)
  assert.match(css, /\.inspector-database-page \.fsdb-right-body>\*,\.inspector-database-page \.fsdb-main\{[^}]*overflow:visible/)
  assert.match(css, /\.fsdb-page:has\(\.fsdb-query-menu\)/)
  assert.match(css, /\.fsdb-page:has\(\.fsdb-query-menu\) \.fsdb-right-body/)
  assert.match(css, /\.fsdb-page:has\(\.fsdb-query-menu\) \.fsdb-right,\.fsdb-page:has\(\.fsdb-query-menu\) \.fsdb-right-body,[\s\S]*?overflow:auto/)
  assert.doesNotMatch(css, /\.fsdb-page:has\(\.fsdb-query-menu\) \.fsdb-right-body[\s\S]{0,200}overflow:visible/)
  assert.doesNotMatch(css, /\.inspector-database-page \.tasks-filter-btn-wrap,\.inspector-database-page \.tasks-sort-wrap\{[^}]*position:static/)
  assert.match(css, /\.fsdb-pager\{[^}]*margin-top:auto/)
  assert.match(css, /\.fsdb-page\{[^}]*--fsdb-pager-lift:calc\(1rem \+ 44px \+ 25px \+ 25px - 30px\)/)
  assert.match(css, /\.inspector-database-page \.fsdb-workspace > \.fsdb-pager\{[^}]*var\(--fsdb-pager-lift\)/)
  assert.doesNotMatch(css, /\.inspector-database-page \.fsdb-pager\{/)
  assert.match(css, /\.fsdb-page \.tasks-table\{[^}]*border-left:0|border:0/)
  assert.match(css, /\.fsdb-page \.tasks-table th,\.fsdb-page \.tasks-table td\{[^}]*border-right:var\(--biu-stroke-width\) solid color-mix\(in srgb,var\(--biu-color-border\) 80%,transparent\)/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-table\{[^}]*border-right:var\(--biu-stroke-width\)/)
  assert.match(css, /\.fsdb-page \.tasks-table th:last-child,\.fsdb-page \.tasks-table td:last-child\{[^}]*border-right:0/)
  assert.match(css, /\.fsdb-page \.tasks-table th,\.fsdb-page \.tasks-table td\{[^}]*border-right:var\(--biu-stroke-width\) solid color-mix\(in srgb,var\(--biu-color-border\) 80%,transparent\)/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-table th:last-child \.fsdb-col-resizer/)
})

test('leaf tree title cells keep the same toggle box as parents', () => {
  assert.match(css, /\.fsdb-page \.tasks-tree-toggle\{[^}]*line-height:0/)
  assert.match(css, /\.fsdb-page \.tasks-tree-toggle\.is-empty\{[^}]*visibility:hidden/)
  assert.match(css, /\.fsdb-page \.fsdb-title-host\{[^}]*display:flex/)
  assert.match(css, /\.fsdb-page \.fsdb-title-host\{[^}]*min-height:22px/)
})

test('title cell hover icons take the primary label color', () => {
  assert.match(css, /\.fsdb-page \.tasks-title-open\{[^}]*color:var\(--biu-color-icon\)/)
  assert.match(css, /\.fsdb-page \.tasks-title-open:hover\{[^}]*color:var\(--biu-color-icon-active\)/)
  assert.match(css, /\.fsdb-page \.tasks-title-aside\{[^}]*gap:2px/)
  assert.match(css, /\.fsdb-page \.tasks-row-tools-slot\{[^}]*gap:2px/)
  assert.match(css, /\.fsdb-page \.tasks-row-actions\{[^}]*gap:2px/)
  assert.match(css, /\.fsdb-page \.tasks-icon-btn\{[^}]*padding:3px/)
  assert.match(css, /\.fsdb-page \.tasks-icon-btn\{[^}]*border-radius:5px/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-title-open\{[^}]*width:24px/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-title-zoom\{[^}]*width:24px/)
  assert.match(css, /\.fsdb-page \.tasks-row-tools \.tasks-icon-btn,\.fsdb-page \.tasks-row-actions \.tasks-icon-btn\{[^}]*color:var\(--biu-color-icon\)/)
  assert.match(css, /td\[data-col-key="actions"\]\.is-cell-on \.tasks-icon-btn:focus-visible/)
  assert.match(css, /\.fsdb-page \.tasks-icon-btn\.is-danger:hover\{[^}]*color:var\(--biu-color-danger\)/)
  assert.doesNotMatch(css, /fsdb-action-tag-label/)
  assert.match(css, /\.fsdb-page \.fsdb-record-mark,\.fsdb-page \.fsdb-record-mark svg,\.fsdb-page \.fsdb-title-host>svg,\.fsdb-page \.fsdb-table-record-icon svg\{[^}]*color:var\(--biu-color-icon\)/)
  assert.match(css, /\.fsdb-page \.fsdb-table-emoji-btn\{[^}]*color:var\(--biu-color-icon\)/)
  assert.match(
    css,
    /\.fsdb-page \.tasks-table tr:hover td:has\(\.fsdb-title-host\) \.tasks-title-open,\.fsdb-page \.tasks-title-open:focus-visible,\.fsdb-page \.tasks-table tr:hover td:has\(\.fsdb-title-host\) \.tasks-row-tools \.tasks-icon-btn,\.fsdb-page \.tasks-table tr:hover td:has\(\.fsdb-title-host\) \.tasks-row-actions \.tasks-icon-btn\{[^}]*background:var\(--biu-color-bg-hover\)/,
  )
})

test('list properties stay on the weakest label tier; detail aside lifts keys one tier and values to primary', () => {
  assert.match(css, /\.fsdb-proprow-k,\.fsdb-prop>span:first-child\{[^}]*color:var\(--biu-color-text\)/)
  assert.match(css, /\.fsdb-proprow-v,\.fsdb-prop-val,\.fsdb-detail-id\{[^}]*color:var\(--biu-color-text\)/)
  assert.match(css, /\.fsdb-schema-prop-k\{[^}]*color:var\(--biu-color-text\)/)
  assert.match(css, /\.fsdb-proprow-k svg,\.fsdb-prop>span:first-child svg,\.fsdb-schema-prop-k svg\{[^}]*color:var\(--biu-color-icon\)/)
  assert.match(
    css,
    /\.fsdb-detail-aside \.fsdb-proprow-k,\.fsdb-detail-aside \.fsdb-prop>span:first-child,\.fsdb-detail-aside \.fsdb-proprow-label,\.fsdb-detail-aside \.fsdb-schema-prop-k,\.fsdb-detail-aside \.fsdb-schema-prop-k\.is-rename\{[^}]*color:var\(--biu-color-text\)/,
  )
  assert.match(
    css,
    /\.fsdb-detail-aside \.fsdb-proprow-k svg,\.fsdb-detail-aside \.fsdb-prop>span:first-child svg,\.fsdb-detail-aside \.fsdb-schema-prop-k svg,\.fsdb-detail-aside \.fsdb-schema-prop-k \.fsdb-field-glyph\{[^}]*color:var\(--biu-color-icon\)/,
  )
  assert.match(css, /\.fsdb-schema-prop-k\.is-rename\{[^}]*color:var\(--biu-color-text\)/)
  assert.match(css, /\.fsdb-schema-prop-k \.fsdb-field-glyph,\.fsdb-schema-prop-k \.fsdb-field-hero\{[^}]*color:var\(--biu-color-icon\)/)
  assert.match(css, /\.fsdb-page \.tasks-table \.fsdb-schema-prop-k svg[\s\S]*?color:var\(--biu-color-icon\)/)
  assert.match(css, /\.fsdb-schema-prop-type \.fsdb-field-glyph,\.fsdb-schema-prop-type \.fsdb-field-hero\{[^}]*color:var\(--biu-color-icon\)/)
  assert.match(css, /\.fsdb-page \.biu-tag \.fsdb-field-glyph,\.fsdb-page \.biu-tag \.fsdb-field-hero,\.fsdb-page \.biu-tag-icon svg\{[^}]*color:currentColor/)
  assert.match(
    css,
    /\.fsdb-detail-aside \.fsdb-proprow-v,\.fsdb-detail-aside \.fsdb-prop-val,\.fsdb-detail-aside \.fsdb-detail-id,\.fsdb-detail-aside \.fsdb-plain-input,\.fsdb-detail-aside \.fsdb-schema-prop-v,\.fsdb-detail-aside \.fsdb-schema-prop-v \.fsdb-muted\{[^}]*color:var\(--biu-color-text\)/,
  )
})

test('share and role chips match tag chip height', () => {
  assert.match(css, /\.fsdb-scope-tag\{[^}]*height:var\(--biu-space-5\)/)
  assert.match(css, /\.fsdb-scope-tag\{[^}]*line-height:var\(--biu-space-5\)/)
  assert.match(css, /\.fsdb-scope-tag\{[^}]*gap:var\(--biu-space-1\)/)
  ensureTagChipStyle()
  const tagCss = Array.from(document.head.querySelectorAll('style'))
    .map((el) => el.textContent ?? '')
    .join('\n')
  assert.match(tagCss, /\.biu-tag\{[^}]*height:var\(--biu-space-5\)/)
})

test('detail share role and tag chips use table cell ink; leftover 13px/400 is biu-ui .biu-tag', () => {
  ensureTagChipStyle()
  const tagCss = Array.from(document.head.querySelectorAll('style'))
    .map((el) => el.textContent ?? '')
    .join('\n')
  assert.match(tagCss, /\.biu-tag\{[^}]*padding:0 var\(--biu-pad-chip-x\)/)
  assert.match(css, /\.fsdb-scope-tag\{[^}]*padding:0 var\(--biu-pad-chip-x\)/)
  assert.match(tagCss, /\.biu-tag\{[\s\S]*?font-size:var\(--biu-chat-chip-font-size,var\(--biu-font-size-3\)\)/)
  assert.match(tagCss, /\.biu-tag\{[^}]*font-weight:var\(--biu-font-weight-medium\)/)
  assert.match(css, /\.fsdb-page \.fsdb-proprow-v,[\s\S]*?color:var\(--biu-color-text\)/)
  assert.doesNotMatch(css, /\.fsdb-page \.fsdb-proprow-v[\s\S]{0,180}--biu-color-text:var\(--biu-color-text\)/)
  assert.match(css, /\.fsdb-page \.fsdb-proprow-v \.fsdb-scope-tag,[\s\S]*?\.fsdb-page \.fsdb-proprow-v \.fsdb-scope-tag\.is-read,[\s\S]*?color:var\(--biu-tag\)/)
  assert.match(css, /\.fsdb-page \.fsdb-proprow-v \.fsdb-scope-tag\.is-shared,[\s\S]*?--biu-tag:var\(--biu-color-ink-blue\)/)
  assert.match(css, /\.fsdb-page \.fsdb-proprow-v \.fsdb-scope-tag svg,[\s\S]*?color:var\(--biu-tag\)/)
  assert.match(css, /\.fsdb-page \.tasks-table td\{[^}]*color:var\(--biu-color-text\)/)
})

test('usage figures in collection cells match the table font size', () => {
  assert.match(css, /\.fsdb-page \.fsdb-cell \.traj-usage,\.fsdb-page \.fsdb-cell \.traj-usage-empty,\.fsdb-page \.tasks-table \.traj-usage,\.fsdb-page \.tasks-table \.traj-usage-empty\{[^}]*font-size:var\(--biu-font-size-4\)/)
  assert.match(css, /\.fsdb-page \.chat-pane \.traj-usage,\.fsdb-page \.chat-pane \.traj-usage-empty\{[^}]*font-size:var\(--biu-chat-ui-font-size\)/)
})

test('visible column menu scrolls inside a max height', () => {
  const cols = [{ key: 'title', kind: 'string' as const, field: { type: 'string' as const, label: '标题' } }]
  const view = render(
    createElement(VisibleColumnsFlyout, {
      columns: cols,
      allColumns: cols,
      labelField: 'title',
      tagCatalog: [],
      onToggle: () => undefined,
      onReorder: () => undefined,
    }),
  )
  assert.ok(view.container.querySelector('.tasks-sort-menu.fsdb-col-menu'))
  assert.ok(view.container.querySelector('.fsdb-col-menu-list'))
  assert.match(css, /\.fsdb-page \.fsdb-col-menu\{[^}]*max-height:min\(72vh,520px/)
  assert.match(css, /\.fsdb-tool-flyout\.fsdb-col-menu\{[^}]*max-height:min\(72vh,520px/)
  assert.match(css, /\.fsdb-tool-flyout\.tasks-sort-menu\{[^}]*max-height:min\(72vh,520px/)
  assert.match(css, /\.fsdb-page \.fsdb-query-menu\.is-sort\{[^}]*width:min\(92vw,380px\)/)
  assert.match(css, /\.fsdb-page \.fsdb-col-menu-list\{[^}]*overflow:auto/)
})

test('empty select cells fill the table cell so a click opens the tag menu', () => {
  assert.match(css, /td:has\(\.db-cell-multi\.is-empty\) \.db-cell-multi\.is-empty[\s\S]*?position:absolute/)
  assert.match(css, /td:has\(\.db-cell-multi\.is-empty\) \.db-cell-multi\.is-empty[\s\S]*?inset:0/)
})

test('detail tag value host fills the cell so a click beside the tag opens the pop', () => {
  assert.match(css, /\.fsdb-page \.fsdb-detail-aside \.tasks-table\.is-wrap \.fsdb-pop-host[\s\S]*?width:100%/)
  assert.match(css, /\.fsdb-page \.fsdb-detail-aside \.tasks-table\.is-wrap \.fsdb-schema>\.fsdb-pop-host[\s\S]*?width:100%/)
})

test('table stage does not take width 100% beside the check rail', () => {
  assert.match(css, /\.fsdb-page \.tasks-table-stage\{[^}]*width:max-content/)
  assert.match(css, /\.fsdb-page \.tasks-table-stage\{[^}]*min-width:100%/)
  assert.match(css, /\.fsdb-page \.tasks-table-stage > \.tasks-table\{[^}]*min-width:100cqw/)
  assert.match(css, /\.fsdb-page \.tasks-table-stage > \.tasks-table\{[^}]*width:auto/)
  assert.match(css, /\.fsdb-page \.tasks-table-stage > \.tasks-table\.is-cols-fixed\{[^}]*table-layout:fixed/)
  assert.match(css, /\.fsdb-page \.tasks-table-stage > \.tasks-table\.is-cols-fixed\{[^}]*width:max\(var\(--fsdb-table-px,0px\),100cqw\)/)
})

test('table columns resize with a Super Tag blue highlight on the divider', () => {
  assert.deepEqual(colWidthStyle(240), { width: '240px', minWidth: '240px', maxWidth: '240px' })
  assert.match(css, /\.fsdb-page \.tasks-table\.is-cols-fixed\{[^}]*table-layout:fixed/)
  assert.match(css, /\.fsdb-page \.tasks-table\.is-cols-fixed\{[^}]*min-width:0/)
  assert.match(css, /\.fsdb-page \.tasks-table:not\(\.is-wrap\) \.fsdb-ref-chip,\.fsdb-page \.tasks-table:not\(\.is-wrap\) \.biu-tag,\.fsdb-page \.tasks-table:not\(\.is-wrap\) \.fsdb-person\{[^}]*min-width:0/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-table:not\(\.is-wrap\) \.biu-tag\{[^}]*min-width:max-content/)
  assert.match(css, /\.fsdb-page \.tasks-table\.is-cols-fixed td\{[^}]*overflow:hidden/)
  assert.match(css, /\.fsdb-page \.tasks-table \.fsdb-col-resizer\{[^}]*cursor:col-resize/)
  assert.match(css, /\.fsdb-page \.tasks-table \.fsdb-col-resizer\{[^}]*top:0/)
  assert.match(css, /\.fsdb-page \.tasks-table \.fsdb-col-resizer\{[^}]*bottom:0/)
  assert.match(css, /\.fsdb-page \.tasks-table \.fsdb-col-resizer\{[^}]*right:-5px/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-table th:last-child \.fsdb-col-resizer/)
  assert.match(css, /\.fsdb-page \.tasks-table \.fsdb-col-resizer::after\{[^}]*left:50%/)
  assert.match(css, /\.fsdb-page \.tasks-table \.fsdb-col-resizer::after\{[^}]*width:4px/)
  assert.match(css, /\.fsdb-page \.tasks-table \.fsdb-col-resizer::after\{[^}]*top:0/)
  assert.match(css, /\.fsdb-page \.tasks-table \.fsdb-col-resizer::after\{[^}]*bottom:0/)
  assert.match(css, /\.fsdb-page \.tasks-table \.fsdb-col-resizer:hover::after,\.fsdb-page \.tasks-table \.fsdb-col-resizer\.is-active::after\{[^}]*background:var\(--biu-color-emphasis/)
})

test('selected table cells use Super Tag blue when writable and gray when locked', () => {
  assert.match(css, /\.fsdb-page \.tasks-table td\.is-cell-on\{[^}]*box-shadow:inset 0 0 0 2px var\(--biu-color-emphasis/)
  assert.match(css, /\.fsdb-page \.tasks-table td\.is-cell-range\{[^}]*background:color-mix/)
  assert.match(css, /\.fsdb-page \.tasks-table\.is-cell-drag\{[^}]*user-select:none/)
  assert.match(css, /\.fsdb-page \.tasks-table td\.is-cell-on:not\(\.is-pin-col\)\{[^}]*position:relative/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-table td\.is-cell-on\{[^}]*position:relative/)
  assert.match(css, /\.fsdb-page \.tasks-table td\.is-cell-on\.is-cell-ro\{[^}]*box-shadow:inset 0 0 0 2px var\(--biu-color-text-subtle\)/)
  assert.match(css, /\.fsdb-page \.tasks-table td\.is-cell-on:not\(\.is-pin-col\)\{[^}]*z-index:6/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-table td\.is-cell-on\{[^}]*z-index:8/)
  assert.match(css, /\.fsdb-page \.tasks-table th\.is-pin-col,\.fsdb-page \.tasks-table td\.is-pin-col\{[^}]*z-index:7/)
  assert.match(css, /\.fsdb-page \.tasks-table td \.db-cell-select-trigger,.fsdb-page \.tasks-table td \.fsdb-cellselect-trigger\{[^}]*width:100%/)
  assert.match(css, /\.fsdb-page \.tasks-table td \.db-cell-select-trigger,.fsdb-page \.tasks-table td \.fsdb-cellselect-trigger\{[^}]*max-width:none/)
  assert.match(css, /\.fsdb-page \.tasks-table td \.db-cell-select-trigger,.fsdb-page \.tasks-table td \.fsdb-cellselect-trigger\{[^}]*background:transparent/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-table td \.biu-tag\{[^}]*background:transparent/)
  assert.match(css, /\.fsdb-media-field\{[^}]*flex-direction:column/)
  assert.match(css, /\.fsdb-media-field\.is-files\{[^}]*flex-direction:row/)
  assert.match(css, /\.fsdb-media-field\.is-files\{[^}]*flex-wrap:wrap/)
  assert.match(css, /\.fsdb-media-drop\{[^}]*border:1px dashed/)
  assert.match(css, /\.fsdb-media-drop\.is-files\{[^}]*min-height:88px/)
  assert.match(css, /\.fsdb-file-tools\{[^}]*margin-left:auto/)
  assert.match(css, /\.fsdb-file-tools\{[^}]*gap:2px/)
  assert.match(css, /\.fsdb-file-tools \.tasks-icon-btn\{[^}]*padding:3px/)
  assert.match(css, /\.fsdb-files\{[^}]*flex-direction:row/)
  assert.match(css, /\.fsdb-files\{[^}]*flex-wrap:wrap/)
  assert.match(css, /\.fsdb-file\.is-chip\{[^}]*width:auto/)
  assert.match(css, /\.fsdb-file\.is-chip \.fsdb-file-name\{[^}]*max-width:8em/)
  assert.match(css, /\.fsdb-file\.is-chip \.fsdb-file-tools\{[^}]*flex-shrink:0/)
  assert.match(css, /\.fsdb-cell-pop\{[^}]*background:var\(--biu-color-bg-popover\)/)
  assert.match(css, /\.fsdb-cell-pop\{[^}]*border:var\(--biu-stroke-width\) solid var\(--biu-color-border-popover\)/)
  assert.match(css, /\.fsdb-cell-pop\{[^}]*font-weight:var\(--biu-font-weight-medium\)/)
  assert.match(css, /\.fsdb-cell-pop-text\{[^}]*background:transparent/)
  assert.match(css, /\.fsdb-cell-pop-text\{[^}]*font-weight:var\(--biu-font-weight-medium\)/)
  assert.match(css, /\.fsdb-dlg-input\{[^}]*background:transparent/)
  assert.match(css, /\.fsdb-dlg-input\{[^}]*border:0/)
  assert.match(css, /\.fsdb-cell-pop\.is-select,\.fsdb-cell-pop\.is-multi-select,\.fsdb-cell-pop\.is-tag,\.fsdb-cell-pop\.is-attachment,\.fsdb-cell-pop\.is-document,\.fsdb-cell-pop\.is-image,\.fsdb-cell-pop\.is-person,\.fsdb-cell-pop\.is-record-link,\.fsdb-cell-pop\.is-ref,\.fsdb-cell-pop\.is-multi-ref\{[^}]*min-width:280px/)
  assert.match(css, /\.fsdb-cell-pop-url\{[^}]*width:100%/)
  assert.match(css, /\.fsdb-ref-chips\{[^}]*display:inline-flex/)
  assert.match(css, /\.fsdb-ref-chips\{[^}]*flex-direction:row/)
  assert.match(css, /\.fsdb-ref-chips\{[^}]*flex-wrap:wrap/)
  assert.match(css, /\.fsdb-page \.tasks-table:not\(\.is-wrap\) \.fsdb-ref-chips[\s\S]{0,200}flex-wrap:nowrap/)
  assert.match(css, /\.fsdb-page \.tasks-table\.is-wrap \.fsdb-ref-chips\{[^}]*flex-wrap:wrap/)
  assert.match(css, /\.fsdb-page \.tasks-table td \.fsdb-cell\{[^}]*width:100%/)
  assert.match(css, /\.fsdb-page \.tasks-table td:has\(\.biu-tags\) \.fsdb-cell[\s\S]{0,400}width:100%/)
  assert.match(css, /\.fsdb-page \.tasks-table\.is-truncate:not\(\.is-wrap\) \.fsdb-cell\{[^}]*max-width:100%/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-table\.is-truncate:not\(\.is-wrap\) \.fsdb-cell\{[^}]*max-width:220px/)
  assert.match(css, /\.fsdb-page \.tasks-table\.is-wrap td\{[^}]*max-width:none/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-table\.is-wrap td\{[^}]*max-width:28rem/)
  assert.match(css, /\.fsdb-page \.tasks-table\.is-truncate:not\(\.is-wrap\) td:has\(\.biu-tags\) \.fsdb-cell[\s\S]*?max-width:100%/)
  assert.match(css, /\.fsdb-page \.tasks-table:not\(\.is-wrap\) \.biu-tags,[\s\S]*?flex-wrap:wrap/)
  assert.match(css, /\.fsdb-page \.tasks-table\.is-wrap \.biu-tags,[\s\S]*?flex-wrap:wrap/)
  assert.doesNotMatch(css, /\.fsdb-ref-chips\{[^}]*display:contents/)
  assert.match(css, /\.fsdb-page \.tasks-table\.is-wrap \.fsdb-cell:has\(\.fsdb-ref-chips\)[\s\S]*?flex-direction:row/)
  assert.match(css, /\.fsdb-page \.tasks-table\.is-wrap \.fsdb-cell:has\(\.fsdb-ref-chips\)[\s\S]*?word-break:normal/)
  assert.match(css, /\.fsdb-person-list\{[^}]*display:inline-flex/)
  assert.match(css, /\.fsdb-person-list\{[^}]*flex-wrap:wrap/)
  assert.match(css, /\.fsdb-page \.tasks-table:not\(\.is-wrap\) \.fsdb-person-list,[\s\S]*?flex-wrap:wrap/)
  assert.match(css, /\.fsdb-page \.tasks-table\.is-wrap \.fsdb-person-list,[\s\S]*?flex-wrap:wrap/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-table:not\(\.is-wrap\) \.fsdb-person-list\{[^}]*flex-wrap:nowrap/)
  assert.match(css, /\.fsdb-person\{[^}]*flex:0 0 auto/)
  assert.match(css, /\.fsdb-person\{[^}]*white-space:nowrap/)
  assert.match(css, /\.fsdb-ref-chip\{[^}]*flex:0 0 auto/)
  assert.match(css, /\.fsdb-ref-chip\{[^}]*width:auto/)
  assert.match(css, /\.fsdb-ref-chip\{[^}]*white-space:nowrap/)
  assert.doesNotMatch(css, /\.fsdb-ref-picked\{[^}]*flex-direction:column/)
  assert.match(css, /\.fsdb-ref-picked\{[^}]*flex-wrap:wrap/)
  assert.match(css, /\.fsdb-ref-picked-row\{[^}]*width:auto/)
})

test('title column stays pinned when the table scrolls sideways', () => {
  assert.match(css, /\.fsdb-page \.tasks-table th\.is-pin-col,\.fsdb-page \.tasks-table td\.is-pin-col\{[^}]*position:sticky/)
  assert.match(css, /\.fsdb-page \.tasks-table th\.is-pin-col,\.fsdb-page \.tasks-table td\.is-pin-col\{[^}]*left:var\(--fsdb-pin-left,0px\)/)
  assert.equal(tablePinColClass('title', 'title', true), 'is-pin-col')
  assert.equal(tablePinColClass('status', 'title', true), '')
  assert.equal(tablePinCount(['title', 'actions', 'status'], 'title', true), 1)
  assert.match(css, /\.fsdb-page \.tasks-table th\.is-pin-col,\.fsdb-page \.tasks-table td\.is-pin-col\{[^}]*left:var\(--fsdb-pin-left,0px\)/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-table tr:hover td\{[^}]*background/)
  assert.doesNotMatch(css, /\.fsdb-page \.tasks-table tr\.is-link:hover\{[^}]*background/)
})

test('property value tags sit vertically centered in the cell', () => {
  assert.match(css, /\.fsdb-prop-val:not\(\.is-schema\):not\(\.is-actions\):not\(\.is-pane\)\{[^}]*display:flex/)
  assert.match(css, /\.fsdb-prop-val:not\(\.is-schema\):not\(\.is-actions\):not\(\.is-pane\)\{[^}]*align-items:center/)
  assert.match(css, /\.fsdb-pop-host,\.fsdb-ref-host\{[^}]*align-content:center/)
  assert.match(css, /\.fsdb-page \.fsdb-detail-aside \.tasks-table\.is-wrap \.fsdb-pop-host[\s\S]*?align-items:center/)
  assert.match(css, /\.fsdb-prop-val \.biu-tag-label\{[^}]*line-height:inherit/)
})

test('share page portals sit above the share overlay', () => {
  assert.match(css, /\.fsdb-share-page\{[^}]*z-index:220/)
  assert.match(css, /html\.share \.fsdb-crumb-menu\.is-fixed/)
  assert.match(css, /html\.share \.fsdb-cellselect-menu/)
  assert.match(css, /z-index:360!important/)
  assert.doesNotMatch(css, /html\.share \.fsdb-detail-float-nav,html\.share \.heading-outline-host/)
  assert.match(css, /html\[data-nav-pin="1"\] \.fsdb-detail-float-nav\{[^}]*opacity:1/)
  assert.match(css, /@media \(max-width:720px\)\{[\s\S]*\.fsdb-share-page \.fsdb-main > :not\(\.fsdb-page-banner\)/)
  assert.doesNotMatch(css, /\.fsdb-share-page \.tasks-table-wrap/)
  assert.match(css, /\.fsdb-share-page \.fsdb-right-body:has\(\.tasks-main \.fsdb-workspace\)\{overflow:auto\}/)
  assert.doesNotMatch(css, /\.fsdb-share-page \.tasks-table\{width/)
})

test('measureTableCheckSlots aligns grouped rows directly from tr.offsetTop and skips group headers/pagers', () => {
  const table = document.createElement('table')
  const thead = document.createElement('thead')
  const headTr = document.createElement('tr')
  thead.appendChild(headTr)
  const tbody = document.createElement('tbody')
  const padTr = document.createElement('tr')
  padTr.className = 'fsdb-table-pad'
  const groupHead = document.createElement('tr')
  groupHead.className = 'fsdb-group-row'
  const row1 = document.createElement('tr')
  row1.dataset.recordId = 'r-1'
  const groupPager = document.createElement('tr')
  groupPager.className = 'fsdb-group-pager'
  const row2 = document.createElement('tr')
  row2.dataset.recordId = 'r-2'
  tbody.append(padTr, groupHead, row1, groupPager, row2)
  table.append(thead, tbody)

  const defineBox = (el: HTMLElement, top: number, height: number, parent?: HTMLElement | null) => {
    Object.defineProperty(el, 'offsetTop', { configurable: true, value: top })
    Object.defineProperty(el, 'offsetHeight', { configurable: true, value: height })
    if (parent !== undefined) Object.defineProperty(el, 'offsetParent', { configurable: true, value: parent })
  }
  Object.defineProperty(table, 'clientTop', { configurable: true, value: 1 })
  defineBox(table, 0, 260)
  defineBox(headTr, 0, 36, table)
  defineBox(padTr, 36, 40, table)
  defineBox(groupHead, 76, 33, table)
  defineBox(row1, 109, 37, table)
  defineBox(groupPager, 146, 41, table)
  defineBox(row2, 187, 39, table)

  assert.deepEqual(measureTableCheckSlots(table), [
    { kind: 'head', top: 0, h: 36 },
    { kind: 'row', id: 'r-1', top: 110, h: 37 },
    { kind: 'row', id: 'r-2', top: 188, h: 39 },
  ])
  assert.match(css, /\.fsdb-page \.tasks-table tbody tr\[data-record-id\]\{height:32px\}/)
})

test('dragging a pinned header resize handle updates both pinned header and main table columns immediately', () => {
  const mainTable = document.createElement('table')
  mainTable.style.setProperty('--fsdb-table-px', '360px')
  const mainColGroup = document.createElement('colgroup')
  const mainCol = document.createElement('col')
  mainCol.dataset.colKey = 'title'
  mainCol.style.width = '240px'
  mainColGroup.appendChild(mainCol)
  mainTable.appendChild(mainColGroup)

  const pinnedStage = document.createElement('div')
  pinnedStage.className = 'fsdb-pinned-head-stage'
  const pinnedTable = document.createElement('table')
  pinnedTable.className = 'fsdb-pinned-head-table'
  const pinnedColGroup = document.createElement('colgroup')
  const pinnedCol = document.createElement('col')
  pinnedCol.dataset.colKey = 'title'
  pinnedCol.style.width = '240px'
  pinnedColGroup.appendChild(pinnedCol)
  const handle = document.createElement('span')
  pinnedTable.append(pinnedColGroup, handle)
  pinnedStage.appendChild(pinnedTable)

  const queued: FrameRequestCallback[] = []
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancel = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    queued.push(cb)
    return queued.length
  }
  globalThis.cancelAnimationFrame = () => {}

  let committed: Record<string, number> | null = null
  try {
    startTableColumnResize({
      handle,
      table: mainTable,
      pinnedTable,
      colKey: 'title',
      startX: 100,
      pointerId: 1,
      snapshot: { title: 240 },
      isPinnedFirst: true,
      onCommit: (next) => {
        committed = next
      },
    })
    const move = new Event('pointermove') as PointerEvent
    Object.defineProperty(move, 'clientX', { value: 160 })
    handle.dispatchEvent(move)
    while (queued.length) queued.shift()!(0)

    // Before pointerup, BOTH main table and pinned header columns update immediately
    assert.equal(mainCol.style.width, '300px')
    assert.equal(mainTable.style.minWidth, '420px')
    assert.equal(mainTable.style.getPropertyValue('--fsdb-pin-title'), '300px')
    assert.equal(pinnedCol.style.width, '300px')
    assert.equal(pinnedTable.style.width, '420px')
    assert.equal(pinnedTable.style.getPropertyValue('--fsdb-pin-title'), '300px')
    assert.equal(committed, null)

    handle.dispatchEvent(new Event('pointerup'))
    assert.deepEqual(committed, { title: 300 })
  } finally {
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCancel
  }
})

test('table group headers keep a consistent 20px min-height even in non-creatable tables like /plugins', () => {
  assert.match(css, /\.fsdb-page \.tasks-table tr\.fsdb-group-row \.tasks-queue-ghead\{min-height:20px;padding:0 6px;gap:6px/)
})
