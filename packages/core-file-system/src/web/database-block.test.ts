/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { afterEach, test, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import { Context, Service } from 'cordis'
import * as slots from '@biu/web-slots'
import { assetNamesFromBlock } from '@biu/type-file-system'
import { DatabaseBlockView, mergeBlockViewsOnConflict, newDatabaseBlockFile } from './database-block.tsx'
import * as fsdbUi from './index.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

class MockBlockEditor extends Service {
  blocksList: Array<Record<string, unknown>> = []
  constructor(ctx: Context) {
    super(ctx, 'blockEditor')
  }
  registerBlock(spec: Record<string, unknown>) {
    this.blocksList.push(spec)
    return { dispose() {} }
  }
  blocks() {
    return this.blocksList
  }
  subscribe() {
    return () => undefined
  }
}

class MockAppModules extends Service {
  constructor(ctx: Context) {
    super(ctx, 'appModules')
  }
  register() {
    return { dispose() {} }
  }
}

test('core-file-system registers a database page block that persists views in an attachment JSON file', async () => {
  const prevRO = globalThis.ResizeObserver
  const prevCSS = globalThis.CSS
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
  globalThis.CSS = { ...prevCSS, escape: (s: string) => s } as unknown as typeof CSS
  try {
  const ctx = new Context()
  await ctx.plugin(slots)
  new MockAppModules(ctx)
  const editor = new MockBlockEditor(ctx)
  await ctx.plugin(fsdbUi)

  const dbBlock = editor.blocksList.find((item) => item.kind === 'database')
  assert.ok(dbBlock, 'expected database page block to be registered')
  assert.equal(dbBlock.label, '数据库')
  assert.deepEqual(dbBlock.assets, ['file'])
  const defaults = (dbBlock.defaults as () => Record<string, unknown>)()
  assert.equal(defaults.collection, '/data')
  assert.match(String(defaults.file), /^assets\/database-[a-z0-9-]+\.json$/i)
  assert.match(newDatabaseBlockFile(), /^assets\/database-[a-z0-9-]+\.json$/i)

  // Conflict merge preserves newer remote view revisions while keeping local additions
  const merged = mergeBlockViewsOnConflict(
    {
      views: [
        { id: 'v1', name: '远端新版', mode: 'table', revision: 5, sortField: 'updatedAt', sortDir: 'desc', filters: {}, columns: [] },
        { id: 'v-remote', name: '远端新增', mode: 'table', revision: 1, sortField: 'updatedAt', sortDir: 'desc', filters: {}, columns: [] },
      ],
      activeViewId: 'v1',
    },
    {
      views: [
        { id: 'v1', name: '本地旧版', mode: 'table', revision: 2, sortField: 'updatedAt', sortDir: 'desc', filters: {}, columns: [] },
        { id: 'v-local', name: '本地新增', mode: 'table', revision: 1, sortField: 'updatedAt', sortDir: 'desc', filters: {}, columns: [] },
      ],
      activeViewId: 'v-local',
    },
  )
  assert.equal(merged.views.find((v) => v.id === 'v1')?.name, '远端新版')
  assert.equal(merged.views.some((v) => v.id === 'v-local'), true)
  assert.equal(merged.views.some((v) => v.id === 'v-remote'), true)
  assert.equal(merged.activeViewId, 'v-local')

  // DatabaseBlockView loads persisted views from the attachment JSON asset
  const fetchedUrls: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    fetchedUrls.push(url)
    if (url.includes('/api/db/file/database-ab12cd34.json')) {
      return new Response(
        JSON.stringify({
          views: [{ id: 'v1', name: '嵌入表格', mode: 'table', sortField: 'updatedAt', sortDir: 'desc', filters: {}, columns: ['title'] }],
          activeViewId: 'v1',
        }),
        { status: 200, headers: { 'content-type': 'application/json', etag: '"e1"' } },
      )
    }
    return new Response(JSON.stringify({ items: [], total: 0, schema: { fields: {} } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  const view = render(
    createElement(DatabaseBlockView, {
      data: { collection: '/pages', file: 'assets/database-ab12cd34.json' },
      update: () => undefined,
      writable: true,
    }),
  )
  await waitFor(() => {
    assert.equal(fetchedUrls.some((url) => url.includes('/api/db/file/database-ab12cd34.json')), true)
  })
  assert.ok(view.getByTestId('fsdb-page-db-block'))

  const cssSrc = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')
  assert.match(cssSrc, /\.fsdb-page-db-block \.fsdb-page \.fsdb-main > \.tasks-toolbar\{[^}]*padding-left:0/)

  const assets = assetNamesFromBlock('database', 'core-file-system-ui', {
    collection: '/data',
    file: 'assets/database-ab12cd34.json',
  })
  assert.equal(assets.has('database-ab12cd34.json'), true)
  } finally {
    globalThis.ResizeObserver = prevRO
    globalThis.CSS = prevCSS
  }
})
