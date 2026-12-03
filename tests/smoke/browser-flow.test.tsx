/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, fireEvent, waitFor } from '@testing-library/react'
import type { CollectionSchema, DbRecord } from '@biu/type-file-system'
import { CollectionBrowser } from '../../packages/core-file-system/src/web/browser.tsx'
import { emitFsdbChangeWithMeta } from '../../packages/core-file-system/src/web/fsdb-events.ts'
import { clearListCache } from '../../packages/core-file-system/src/web/browser-list-cache.ts'
import { clearRecordPrefetchCache } from '../../packages/core-file-system/src/web/record-prefetch.ts'
import { invalidateCollection } from '../../packages/core-file-system/src/web/record-repository.ts'
import {
  cleanupSmokeDom,
  createSmokeRuntimeGuard,
  installFetchMock,
  installJsdomPolyfills,
  jsonResponse,
  renderSmoke,
  type SmokeFetchMock,
  type SmokeRuntimeGuard,
} from './smoke-helpers.ts'

const COLLECTION_PATH = '/pages'

const SMOKE_SCHEMA: CollectionSchema = {
  labelField: 'title',
  contentField: 'notes',
  records: { create: true, update: true, delete: true },
  fields: {
    id: { type: 'string', label: 'ID' },
    title: { type: 'string', label: '标题', writable: true },
    status: {
      type: 'select',
      label: '状态',
      writable: true,
      enum: ['draft', 'published'],
    },
    updatedAt: { type: 'number', label: '更新时间' },
    createdAt: { type: 'number', label: '创建时间' },
    notes: { type: 'file', label: '正文', writable: true },
  },
}

function makeSmokeRecords(): DbRecord[] {
  const now = 1_735_000_000_000
  return [
    { id: 'rec-alpha', title: 'Alpha Design Doc', status: 'published', updatedAt: now },
    { id: 'rec-beta', title: 'Beta Launch Checklist', status: 'draft', updatedAt: now - 10_000 },
    { id: 'rec-gamma', title: 'Gamma Architecture Notes', status: 'published', updatedAt: now - 20_000 },
  ]
}

describe('FSDB CollectionBrowser end-to-end smoke flow', () => {
  let guard: SmokeRuntimeGuard
  let fetchMock: SmokeFetchMock
  let records: DbRecord[]
  let contents: Record<string, { value: string; version: number }>
  let layoutSpies: Array<{ mockRestore: () => void }>

  beforeEach(() => {
    installJsdomPolyfills()
    layoutSpies = [
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
        return this.classList.contains('fsdb-right-body') ? 600 : 37
      }),
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(960),
      vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
        return this.classList.contains('fsdb-right-body') ? 600 : 37
      }),
    ]
    clearListCache()
    clearRecordPrefetchCache()
    invalidateCollection()
    records = makeSmokeRecords()
    contents = {
      '/pages/rec-alpha': { value: '# Alpha Design Doc\n\nInitial body content for Alpha.', version: 1 },
      '/pages/rec-beta': { value: '# Beta Launch Checklist\n\nChecklist items for Beta.', version: 1 },
      '/pages/rec-gamma': { value: '# Gamma Architecture Notes\n\nNotes for Gamma.', version: 1 },
    }
    guard = createSmokeRuntimeGuard()
    fetchMock = installFetchMock((req) => {
      if (req.pathname === '/api/db/view-bootstrap') {
        const body = (req.bodyJson ?? {}) as { path?: string; list?: { q?: string } }
        const path = body.path ?? COLLECTION_PATH
        const q = String(body.list?.q ?? '').trim().toLowerCase()
        const filtered =
          path === COLLECTION_PATH
            ? q
              ? records.filter((r) => String(r.title ?? '').toLowerCase().includes(q))
              : records
            : []
        return jsonResponse({
          path,
          stat: { path, kind: 'collection', schema: SMOKE_SCHEMA },
          savedViews: [],
          tags: [],
          list: {
            items: filtered,
            total: filtered.length,
            schema: SMOKE_SCHEMA,
          },
        })
      }
      if (req.pathname === '/api/db/list') {
        const path = req.searchParams.get('path') ?? ''
        if (path === COLLECTION_PATH) {
          const q = (req.searchParams.get('q') ?? '').trim().toLowerCase()
          const filtered = q
            ? records.filter((r) => String(r.title ?? '').toLowerCase().includes(q))
            : records
          return jsonResponse({
            path: COLLECTION_PATH,
            items: filtered,
            total: filtered.length,
            schema: SMOKE_SCHEMA,
          })
        }
        return jsonResponse({ path, items: [], total: 0 })
      }
      if (req.pathname === '/api/db/read') {
        const path = req.searchParams.get('path') ?? ''
        const id = path.split('/').pop() ?? ''
        const found = records.find((r) => r.id === id)
        if (!found) return jsonResponse({ error: 'not found' }, 404)
        return jsonResponse({ path, value: found, schema: SMOKE_SCHEMA })
      }
      if (req.pathname === '/api/db/content') {
        const path = req.searchParams.get('path') ?? ''
        const entry = contents[path] ?? { value: '', version: 1 }
        return jsonResponse({
          path,
          value: entry.value,
          version: entry.version,
        })
      }
      if (req.pathname === '/api/db/stat') {
        return jsonResponse({ path: req.searchParams.get('path') ?? COLLECTION_PATH, kind: 'collection', schema: SMOKE_SCHEMA })
      }
      if (req.pathname === '/api/db/views') {
        return jsonResponse({ items: [] })
      }
      if (req.pathname === '/api/account/me') {
        return jsonResponse({
          id: 'acct-smoke',
          name: 'Smoke Tester',
          avatar: '',
          online: true,
          isSuperAdmin: false,
        })
      }
      if (req.pathname === '/api/account/workspace-profile') {
        return jsonResponse({
          workspaceId: 'ws-smoke',
          name: 'Smoke Workspace',
          dataLocation: 'device',
        })
      }
      return jsonResponse({})
    })
  })

  afterEach(() => {
    cleanupSmokeDom()
    fetchMock?.restore()
    for (const spy of layoutSpies ?? []) spy.mockRestore()
    clearListCache()
    clearRecordPrefetchCache()
    invalidateCollection()
    guard?.dispose()
  })

  test('renders real table rows, supports hover-prefetch, opens detail view, and handles SSE fsdb:change cleanly', async () => {
    const opened: string[] = []
    const view = renderSmoke(
      <CollectionBrowser
        collectionPath={COLLECTION_PATH}
        title="页面"
        blurb="文档与页面"
        openOnRowClick
        onOpenRecord={(recordId) => {
          opened.push(recordId)
        }}
      />,
      'collection-browser-smoke',
    )

    // 1. Table hydrates real rows from /api/db/list
    await waitFor(
      () => {
        expect(view.getByText('Alpha Design Doc')).toBeTruthy()
        expect(view.getByText('Beta Launch Checklist')).toBeTruthy()
        expect(view.getByText('Gamma Architecture Notes')).toBeTruthy()
      },
      { timeout: 10_000 },
    )

    // 2. Hover over the title cell to exercise hover-prefetch path
    const alphaText = view.getByText('Alpha Design Doc')
    const alphaCell = alphaText.closest('td') ?? alphaText
    fireEvent.mouseOver(alphaCell)
    fireEvent.mouseEnter(alphaCell)

    // 3. Click cell content (with openOnRowClick) to open record detail view
    fireEvent.click(alphaText)

    await waitFor(
      () => {
        expect(opened).toContain('rec-alpha')
        expect(view.queryByTestId('page-content-loading')).toBeNull()
        expect(document.body.textContent).toContain('Alpha Design Doc')
      },
      { timeout: 10_000 },
    )

    // 4. Emit real SSE fsdb:change record delta + content update while mounted
    records = records.map((r) =>
      r.id === 'rec-beta' ? { ...r, title: 'Beta Updated Via SSE' } : r,
    )
    contents['/pages/rec-alpha'] = {
      value: '# Alpha Design Doc\n\nUpdated body via SSE.',
      version: 2,
    }

    act(() => {
      emitFsdbChangeWithMeta(
        {
          scope: 'records',
          path: COLLECTION_PATH,
          delta: {
            op: 'update',
            collection: COLLECTION_PATH,
            recordId: 'rec-beta',
            patch: { title: 'Beta Updated Via SSE' },
          },
        },
        { originClientId: 'remote-tab-1' },
      )
      emitFsdbChangeWithMeta(
        {
          scope: 'content',
          path: '/pages/rec-alpha',
        },
        { originClientId: 'remote-tab-1', version: 2 },
      )
    })

    // Allow debounced SSE handler to settle without errors
    await waitFor(() => {
      expect(document.body.textContent).not.toContain('渲染失败')
    })

    guard.assertHealthy('browser-flow-detail-and-sse')
  }, 15_000)

  test('mounts directly into routeRecordId detail view and handles in-place record delta updates', async () => {
    const view = renderSmoke(
      <CollectionBrowser
        collectionPath={COLLECTION_PATH}
        title="页面"
        blurb="文档与页面"
        routeRecordId="rec-alpha"
      />,
      'collection-browser-detail-smoke',
    )

    await waitFor(() => {
      expect(
        fetchMock.requests.some(
          (r) => r.pathname === '/api/db/read' && r.searchParams.get('path') === '/pages/rec-alpha',
        ),
      ).toBe(true)
    })

    // Wait for lazy detail stage + record metadata to paint cleanly
    await waitFor(
      () => {
        expect(view.queryByTestId('page-content-loading')).toBeNull()
        expect(view.container.textContent).toContain('Alpha Design Doc')
      },
      { timeout: 10_000 },
    )

    // Fire an SSE record update for the currently open detail record
    const updatedAlpha: DbRecord = {
      ...records[0]!,
      title: 'Alpha Live Patched Title',
      status: 'draft',
    }
    records = [updatedAlpha, ...records.slice(1)]
    act(() => {
      emitFsdbChangeWithMeta(
        {
          scope: 'records',
          path: COLLECTION_PATH,
          delta: {
            op: 'update',
            collection: COLLECTION_PATH,
            recordId: 'rec-alpha',
            patch: { title: 'Alpha Live Patched Title', status: 'draft' },
          },
        },
        { originClientId: 'other-client' },
      )
    })

    await waitFor(() => {
      expect(view.container.textContent).toContain('Alpha Live Patched Title')
    })

    guard.assertHealthy('browser-flow-route-detail')
  }, 15_000)
})
