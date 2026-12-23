import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import {
  DEFAULT_CHROME_PATH,
  type CollectionChrome,
  type CollectionViewType,
  type DatabaseUi,
  type FsDetailTools,
  type FsRecordContentView,
} from '@biu/type-file-system/ui'
import { EditorDetailSearch } from './editor-detail-search.tsx'
import * as editorUi from './index.ts'
import { RecordEditor } from './record-editor.tsx'

class FakeDatabaseUi extends Service implements DatabaseUi {
  paths: string[] = []
  registered: Array<{ path: string; id: string; label: string }> = []
  content: Array<{ path: string; id: string }> = []
  tools: Array<{ path: string; tools: FsDetailTools }> = []
  constructor(ctx: Context) {
    super(ctx, 'databaseUi')
  }
  decorate(path: string, chrome: CollectionChrome) {
    this.paths.push(path)
    if (path === DEFAULT_CHROME_PATH) {
      assert.equal(chrome.Content, RecordEditor)
      assert.equal(chrome.DetailTools, undefined)
      assert.ok(chrome.DetailBar)
    } else if (path === '/comments') {
      assert.ok(chrome.cells?.anchor)
      assert.ok(chrome.panes?.length)
    }
    return { dispose() {} }
  }
  registerView(path: string, view: CollectionViewType) {
    this.registered.push({ path, id: view.id, label: view.label })
    return { dispose() {} }
  }
  registerRowView() {
    return { dispose() {} }
  }
  registerContentView(path: string, view: FsRecordContentView) {
    this.content.push({ path, id: view.id })
    assert.equal(view.Body, RecordEditor)
    return { dispose() {} }
  }
  registerDetailTools(path: string, tools: FsDetailTools) {
    this.tools.push({ path, tools })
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

test('core-editor paints Content as the default for every file body', async () => {
  const ctx = new Context()
  const ui = new FakeDatabaseUi(ctx)
  await ctx.plugin(editorUi)
  assert.deepEqual(ui.paths, [DEFAULT_CHROME_PATH, '/comments'])
  assert.deepEqual(ui.registered, [])
  assert.deepEqual(ui.content.map((item) => item.id), ['doc', 'outline', 'source'])
  assert.equal(ui.content.every((item) => item.path === DEFAULT_CHROME_PATH), true)
  assert.equal(ui.tools.length, 1)
  assert.equal(ui.tools[0]?.path, DEFAULT_CHROME_PATH)
  assert.equal(ui.tools[0]?.tools.Search, EditorDetailSearch)
  assert.equal(ui.content.some((item) => item.id === 'hidden'), false)
  assert.ok(ctx.blockEditor)
  assert.equal(ctx.blockEditor.block('sandbox')?.plugin, 'page-sandbox')
  assert.equal(ctx.blockEditor.block('sandbox')?.label, '沙箱')
})
