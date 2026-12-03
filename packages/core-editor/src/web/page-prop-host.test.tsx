import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import {
  DEFAULT_CHROME_PATH,
  type CollectionChrome,
  type DatabaseUi,
} from '@biu/type-file-system/ui'
import * as editorUi from './index.ts'
import { PAGE_EDITOR_STYLE } from './style.ts'

class RecordingDatabaseUi extends Service implements DatabaseUi {
  decorated: Array<{ path: string; chrome: CollectionChrome }> = []
  constructor(ctx: Context) {
    super(ctx, 'databaseUi')
  }
  decorate(path: string, chrome: CollectionChrome) {
    this.decorated.push({ path, chrome })
    return { dispose() {} }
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
  chrome() {
    return {}
  }
  views() {
    return []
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

test('pages chrome uses the default RecordProperties host instead of a page-only Properties layer', async () => {
  const ctx = new Context()
  const ui = new RecordingDatabaseUi(ctx)
  await ctx.plugin(editorUi)
  assert.deepEqual(
    ui.decorated.map((entry) => entry.path),
    [DEFAULT_CHROME_PATH],
  )
  assert.equal(ui.decorated.some((entry) => entry.path === '/pages'), false)
  assert.equal(ui.decorated[0]?.chrome.Properties, undefined)
})

test('property sandbox nav tools use the same muted icon color as page chrome', () => {
  assert.match(
    PAGE_EDITOR_STYLE,
    /\.page-block-expand-nav \.page-slide-icon,.page-block-expand-nav \.layout-picker-btn\{[^}]*display:grid/,
  )
  assert.match(
    PAGE_EDITOR_STYLE,
    /\.page-block-expand-nav \.page-slide-icon,.page-block-expand-nav \.layout-picker-btn\{[^}]*place-items:center/,
  )
  assert.match(
    PAGE_EDITOR_STYLE,
    /\.page-block-expand-nav \.page-slide-icon,.page-block-expand-nav \.layout-picker-btn\{[^}]*line-height:0/,
  )
  assert.match(
    PAGE_EDITOR_STYLE,
    /\.page-block-expand-nav \.page-slide-icon,.page-block-expand-nav \.layout-picker-btn\{[^}]*color:var\(--biu-color-icon\)/,
  )
  assert.match(PAGE_EDITOR_STYLE, /\.page-block-expand-nav \.page-slide-icon:hover/)
  assert.match(PAGE_EDITOR_STYLE, /\.page-block-expand-nav \.page-slide-icon\.is-on/)
})
