import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import { DEFAULT_CHROME_PATH, type CollectionChrome, type DatabaseUi } from '@biu/type-file-system/ui'
import { VIEW_CATALOG_HOSTS_KEY } from '@biu/core-file-system/view-catalog'
import * as editorUi from './index.ts'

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

test('core-editor does not register special /pages or /tags view catalog hosts or custom Properties', async () => {
  const ctx = new Context()
  const ui = new RecordingDatabaseUi(ctx)
  await ctx.plugin(editorUi)

  assert.deepEqual(
    ui.decorated.map((d) => d.path),
    [DEFAULT_CHROME_PATH],
  )
  assert.equal(ui.decorated[0]?.chrome.Properties, undefined)

  const hosts = (globalThis as unknown as Record<string, Map<string, unknown> | undefined>)[VIEW_CATALOG_HOSTS_KEY]
  assert.equal(hosts?.has('/pages') ?? false, false)
  assert.equal(hosts?.has('/tags') ?? false, false)
})
