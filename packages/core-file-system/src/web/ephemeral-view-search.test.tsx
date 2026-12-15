// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { CollectionBrowser } from './browser.tsx'
import { invalidateListReads } from './db-client.ts'
import { REQUIRED_RECORD_FIELDS, type CollectionInfo, type CollectionSchema } from '@biu/type-file-system'

const schema: CollectionSchema = {
  labelField: 'title',
  fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } },
}

const tables: CollectionInfo[] = [
  { id: 'ephemeral-search', path: '/ephemeral-search', kind: 'collection', label: '页面', view: null },
]

const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  vi.stubGlobal('CSS', { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, (char) => `\\${char}`) })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('fsdb-right-body') ? 600 : 37
  })
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(960)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('fsdb-right-body') ? 600 : 37
  })
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
})

afterEach(() => {
  cleanup()
  invalidateListReads()
  if (originalScrollIntoView) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView)
  else delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('typing in toolbar search queries the list without persisting query into saved views', async () => {
  const savedViewPosts: unknown[] = []
  const listQueries: string[] = []

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://test.local')
      if (url.pathname === '/api/db/view-bootstrap') {
        return new Response('Not Found', { status: 404 })
      }
      if (url.pathname === '/api/db/saved-views') {
        if ((init?.method ?? 'GET').toUpperCase() === 'POST') {
          savedViewPosts.push(init?.body ? JSON.parse(String(init.body)) : null)
        }
        return new Response(
          JSON.stringify({
            views: [
              {
                id: 'all',
                name: '全部页面',
                mode: 'table',
                sortField: 'title',
                sortDir: 'asc',
                filters: {},
                columns: ['title'],
                rank: 0,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.pathname === '/api/db/list') {
        const q = url.searchParams.get('q') ?? ''
        listQueries.push(q)
        const items =
          q === 'needle'
            ? [{ id: 'p-needle', title: 'Needle page' }]
            : [
                { id: 'p-needle', title: 'Needle page' },
                { id: 'p-other', title: 'Other page' },
              ]
        return new Response(JSON.stringify({ schema, items, total: items.length }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/db/stat') {
        return new Response(JSON.stringify({ schema, total: 2 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ items: [], total: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }),
  )

  const view = render(
    <CollectionBrowser
      collectionPath="/ephemeral-search"
      routeViewId="all"
      title="页面"
      blurb=""
      tables={tables}
    />,
  )

  await waitFor(() => {
    assert.ok(view.container.querySelector('tr[data-record-id="p-other"]'))
  })

  const searchBtn = view.container.querySelector<HTMLButtonElement>('.tasks-search-wrap button')
  assert.ok(searchBtn, 'toolbar search toggle button should render')
  fireEvent.click(searchBtn)

  const input = view.container.querySelector<HTMLInputElement>('input.tasks-search')
  assert.ok(input, 'toolbar search input should expand')
  fireEvent.change(input, { target: { value: 'needle' } })

  // Wait past both the 280ms fetch debounce and the former 350ms persistence timer
  await waitFor(
    () => {
      assert.ok(listQueries.includes('needle'), 'list endpoint should be queried with transient search term')
    },
    { timeout: 2000 },
  )
  await new Promise((resolve) => setTimeout(resolve, 450))

  // Trigger unmount as well (former beforeunload/unmount flush path)
  view.unmount()

  assert.equal(savedViewPosts.length, 0, 'toolbar search must never persist query to /api/db/saved-views')
})
