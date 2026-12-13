/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { afterEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import type { CollectionInfo, CollectionSpec } from '@biu/type-file-system'
import { defaultSeedViewsForCollection, stampRowOpenTarget } from '../catalog-views.ts'
import { dataCollection, overviewRecord } from '../host/data-collection.ts'
import { DATA_COLLECTION_PATH } from './database-path.ts'
import { dataChrome } from './data-chrome.ts'
import { DataOverview } from './data-overview.tsx'
import { SourceTableCell } from './source-table-cell.tsx'
import { defaultViewId } from './view-storage.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

test('data overview title is writable and writes through the source record', async () => {
  const updated: Array<{ id: string; patch: Record<string, unknown> }> = []
  const sourceSpec: CollectionSpec = {
    id: 'pages',
    path: '/pages',
    label: '页面',
    schema: {
      fields: {
        title: { type: 'string', label: '标题', writable: true },
        createdAt: { type: 'datetime' },
        updatedAt: { type: 'datetime' },
      },
    },
    async list() {
      return [{ id: 'p1', title: '旧标题', createdAt: 1, updatedAt: 1 }]
    },
    async get(id: string) {
      return { id, title: '旧标题', createdAt: 1, updatedAt: 1 }
    },
    async update(id, patch) {
      updated.push({ id, patch })
      return { id, title: String(patch.title ?? '旧标题'), createdAt: 1, updatedAt: 2 }
    },
  }

  const overview = dataCollection(() => [sourceSpec])
  assert.equal(overview.schema?.fields.title?.writable, true)
  assert.equal(overview.records?.update, true)
  assert.deepEqual(overview.schema?.columns, ['title', 'actions', 'table'])

  const stamped = overviewRecord(sourceSpec, { id: 'p1', title: '旧标题', createdAt: 1, updatedAt: 1 })
  assert.equal(stamped.tablePath, '/pages')
  assert.equal(stamped.sourceId, 'p1')
  assert.deepEqual(stampRowOpenTarget(stamped), { collection: '/pages', recordId: 'p1' })

  const written = await overview.update!(stamped.id, { title: '新标题' })
  assert.deepEqual(updated, [{ id: 'p1', patch: { title: '新标题' } }])
  assert.equal(written.title, '新标题')
  assert.equal(written.tablePath, '/pages')
})

test('data overview reuses CollectionBrowser, renders SourceTableCell, and opens source records', async () => {
  const prevRO = globalThis.ResizeObserver
  const prevCSS = globalThis.CSS
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
  globalThis.CSS = { ...prevCSS, escape: (s: string) => s } as unknown as typeof CSS

  // Default seed views for /data expose ['title', 'actions', 'table'] columns
  const seedViews = defaultSeedViewsForCollection({ path: DATA_COLLECTION_PATH, label: '数据' })
  assert.equal(
    seedViews.some((v) => JSON.stringify(v.view.columns) === JSON.stringify(['title', 'actions', 'table'])),
    true,
  )

  // SourceTableCell renders table mark + noun and opens the target table's default view on click
  const openedTables: Array<{ path: string; viewId?: string }> = []
  const cellView = render(
    createElement(SourceTableCell, {
      record: { id: 'x1', tablePath: '/pages', tableIcon: 'doc' },
      tables: [{ path: '/pages', label: '页面', view: { icon: 'doc' } } as CollectionInfo],
      onOpenTable: (path, viewId) => openedTables.push({ path, viewId }),
    }),
  )
  assert.ok(cellView.container.querySelector('.fsdb-record-mark.is-sm'))
  assert.equal(cellView.container.querySelector('.fsdb-title-text')?.textContent, '页面')
  const cellBtn = cellView.container.querySelector<HTMLButtonElement>('button.fsdb-source-table')
  assert.ok(cellBtn)
  fireEvent.click(cellBtn)
  assert.deepEqual(openedTables, [{ path: '/pages', viewId: defaultViewId('/pages') }])
  cleanup()

  // dataChrome resolves source row open targets
  assert.deepEqual(dataChrome.openRow?.({ id: '/pages::p1', tablePath: '/pages', sourceId: 'p1' } as never), {
    kind: 'record',
    recordId: 'p1',
    collection: '/pages',
  })

  // DataOverview mounts CollectionBrowser inside [data-testid="fsdb-data-overview"]
  const { REQUIRED_RECORD_FIELDS } = await import('@biu/type-file-system')
  const overviewStat = {
    path: DATA_COLLECTION_PATH,
    label: '数据',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', label: '标题', writable: true },
        table: { type: 'string', label: '来源' },
      },
    },
  }
  const overviewItems = [
    {
      id: '/pages::p1',
      title: '首页',
      tablePath: '/pages',
      sourceId: 'p1',
      tableIcon: 'doc',
      createdAt: 1,
      updatedAt: 2,
    },
  ]
  const overviewSavedViews = [
    {
      id: defaultViewId(DATA_COLLECTION_PATH),
      name: '全部数据',
      mode: 'table',
      sortField: 'updatedAt',
      sortDir: 'desc',
      filters: {},
      columns: ['title', 'actions', 'table'],
    },
  ]
  let fetchCount = 0
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    fetchCount += 1
    if (fetchCount > 40) throw new Error(`unexpected fetch loop: ${String(input)}`)
    const url = String(input)
    if (url.includes('/api/db/view-bootstrap')) {
      return new Response(
        JSON.stringify({
          stat: overviewStat,
          savedViews: overviewSavedViews,
          tags: [],
          list: { items: overviewItems, total: 1 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/api/db/saved-views')) {
      return new Response(JSON.stringify({ views: overviewSavedViews }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/api/db/stat')) {
      return new Response(JSON.stringify(overviewStat), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/api/db/list')) {
      return new Response(
        JSON.stringify({ items: overviewItems, total: 1, schema: overviewStat.schema }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ views: [], items: [], total: 0 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  try {
    const tables: CollectionInfo[] = [
      { path: '/pages', label: '页面', view: { icon: 'doc' } } as unknown as CollectionInfo,
      {
        path: DATA_COLLECTION_PATH,
        label: '数据',
        seedViews: defaultSeedViewsForCollection({ path: DATA_COLLECTION_PATH, label: '数据' }),
      } as unknown as CollectionInfo,
    ]
    const noop = () => undefined
    const view = render(
      createElement(DataOverview, {
        tables,
        embed: true,
        onOpenTable: noop,
        onOpenView: noop,
        onOpenRecord: noop,
      }),
    )
    const root = view.getByTestId('fsdb-data-overview')
    assert.equal(root.classList.contains('fsdb-data-overview'), true)
    await waitFor(() => {
      assert.equal(Boolean(root.querySelector('.fsdb-page[data-list-ready="1"]')), true)
    })
    assert.match(root.textContent ?? '', /全部数据/)
    assert.equal(Boolean(root.querySelector('table.tasks-table')), true)
  } finally {
    globalThis.ResizeObserver = prevRO
    globalThis.CSS = prevCSS
  }

  const css = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')
  assert.match(css, /\.fsdb-data-overview\{display:flex;min-width:0;min-height:0;flex:1/)
})

test('DataOverview entering /data/view/all coalesces list & saved-views fetches across re-renders and uses light chrome read', async () => {
  const { resetWorkspaceClientCaches } = await import('./workspace-client-store.ts')
  const { invalidateListReads, invalidateStatCache } = await import('./db-client.ts')
  resetWorkspaceClientCaches()
  invalidateListReads()
  invalidateStatCache()

  const prevRO = globalThis.ResizeObserver
  const prevCSS = globalThis.CSS
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
  globalThis.CSS = {
    supports: () => false,
    escape: (s: string) => s,
  } as unknown as typeof CSS

  const { REQUIRED_RECORD_FIELDS } = await import('@biu/type-file-system')
  const overviewStat = {
    path: DATA_COLLECTION_PATH,
    label: '数据',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', label: '标题', writable: true },
        table: { type: 'string', label: '来源' },
      },
    },
  }
  const overviewItems = [
    {
      id: '/pages::p1',
      title: '首页',
      tablePath: '/pages',
      sourceId: 'p1',
      tableIcon: 'doc',
      createdAt: 1,
      updatedAt: 2,
    },
  ]
  const overviewSavedViews = [
    {
      id: 'all',
      name: '全部数据',
      mode: 'table',
      sortField: 'updatedAt',
      sortDir: 'desc',
      filters: {},
      columns: ['title', 'actions', 'table'],
    },
  ]

  const listUrls: string[] = []
  const readUrls: string[] = []
  const savedViewsUrls: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    if (url.includes('/api/db/view-bootstrap')) {
      return new Response(JSON.stringify({ error: 'not found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/api/db/saved-views')) {
      savedViewsUrls.push(url)
      await new Promise((r) => setTimeout(r, 6))
      return new Response(JSON.stringify({ views: overviewSavedViews }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/api/db/stat')) {
      return new Response(JSON.stringify(overviewStat), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/api/db/read')) {
      readUrls.push(url)
      return new Response(
        JSON.stringify({ kind: 'record', path: '/views/data::all', value: { id: 'data::all', emoji: '📊', banner: null } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/api/db/list')) {
      listUrls.push(url)
      await new Promise((r) => setTimeout(r, 40))
      return new Response(
        JSON.stringify({ items: overviewItems, total: 1, schema: overviewStat.schema }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ views: [], items: [], total: 0, share: null }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  try {
    const tables: CollectionInfo[] = [
      { path: '/pages', label: '页面', view: { icon: 'doc' } } as unknown as CollectionInfo,
      {
        path: DATA_COLLECTION_PATH,
        label: '数据',
        seedViews: defaultSeedViewsForCollection({ path: DATA_COLLECTION_PATH, label: '数据' }),
      } as unknown as CollectionInfo,
    ]
    const noop = () => undefined
    const view = render(
      createElement(DataOverview, {
        tables,
        routeViewId: 'all',
        embed: true,
        onOpenTable: noop,
        onOpenView: noop,
        onOpenRecord: noop,
      }),
    )
    // Trigger an immediate parent re-render 6ms later while list fetch is still in flight
    await new Promise((r) => setTimeout(r, 6))
    view.rerender(
      createElement(DataOverview, {
        tables,
        routeViewId: 'all',
        embed: true,
        onOpenTable: noop,
        onOpenView: noop,
        onOpenRecord: noop,
      }),
    )

    const root = view.getByTestId('fsdb-data-overview')
    await waitFor(() => {
      assert.equal(Boolean(root.querySelector('.fsdb-page[data-list-ready="1"]')), true)
    })

    const dataListCalls = listUrls.filter((u) => u.includes('path=%2Fdata'))
    assert.equal(dataListCalls.length, 1, `expected single /api/db/list for /data, got ${dataListCalls.length}: ${dataListCalls.join(', ')}`)
    assert.equal(
      readUrls.some((u) => u.includes('path=%2Fviews%2Fdata%3A%3Aall') && u.includes('columns=banner,emoji') && u.includes('includeSchema=0')),
      true,
      `expected light chrome /api/db/read with columns=banner,emoji&includeSchema=0, got: ${readUrls.join(', ')}`,
    )
    const dataSavedViewsCalls = savedViewsUrls.filter((u) => u.includes('path=%2Fdata'))
    assert.equal(dataSavedViewsCalls.length, 1, `expected single /api/db/saved-views?path=%2Fdata, got ${dataSavedViewsCalls.length}`)
  } finally {
    globalThis.ResizeObserver = prevRO
    globalThis.CSS = prevCSS
    resetWorkspaceClientCaches()
    invalidateListReads()
    invalidateStatCache()
  }
})
