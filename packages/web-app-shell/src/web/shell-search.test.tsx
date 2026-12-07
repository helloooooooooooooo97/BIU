/** @vitest-environment jsdom */
import { afterEach, describe, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import {
  getLocalIndexStats,
  resetLocalIndexForTest,
  searchLocalIndex,
  upsertLocalIndexEntries,
} from '@biu/web-client/local-index'
import { ShellSearchPanel } from './shell-search.tsx'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

afterEach(() => {
  cleanup()
  resetLocalIndexForTest()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('ShellSearchPanel local-first instant search', () => {
  test('renders instant local results on keystroke 1 before mocked /api/ search resolves, then merges without duplicates', async () => {
    const wsId = 'ws-instant-search'
    upsertLocalIndexEntries(wsId, [
      {
        id: 'page-roadmap',
        kind: 'page',
        collection: '/pages',
        title: 'Q4 Launch Roadmap',
        tags: ['local-tag'],
        icon: '🗺️',
        updatedAt: 1_700_000_000_000,
      },
      {
        id: 'page-other',
        kind: 'page',
        collection: '/pages',
        title: 'Unrelated Scratchpad',
        updatedAt: 1_700_000_000_500,
      },
    ])

    const queryRequests: Array<{ path: string; q: string; deferred: Deferred<Response> }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = new URL(String(input), 'http://test.local')
        const q = url.searchParams.get('q') ?? ''
        // Keep all non-empty search requests pending until we explicitly resolve them
        if (q) {
          const deferred = createDeferred<Response>()
          queryRequests.push({
            path: url.searchParams.get('path') ?? url.pathname,
            q,
            deferred,
          })
          return deferred.promise
        }
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], schema: { actions: [] } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
      }),
    )

    const view = render(
      <MemoryRouter initialEntries={['/']}>
        <ShellSearchPanel sessions={[]} workspaceId={wsId} onClose={() => {}} />
      </MemoryRouter>,
    )

    const input = view.getByTestId('shell-search-input')
    // Keystroke 1: type query -> local index match MUST appear synchronously (0ms) before network even fires!
    fireEvent.change(input, { target: { value: 'Roadmap' } })

    expect(view.getByText('Q4 Launch Roadmap')).toBeTruthy()
    expect(view.queryByText('Unrelated Scratchpad')).toBeNull()
    expect(queryRequests.length).toBe(0)

    // Wait for the debounced remote /api/ requests to be dispatched (still unresolved!)
    await waitFor(() => {
      expect(queryRequests.some((r) => r.path === '/pages' && r.q === 'roadmap')).toBe(true)
    })

    // Local hit remains visible while network promises are still pending
    expect(view.getByText('Q4 Launch Roadmap')).toBeTruthy()

    // Now resolve mocked network responses with:
    // 1) Updated metadata for the SAME page-roadmap (must deduplicate and upgrade tags/title)
    // 2) A deep body FTS5 hit (page-deep-body) that was NOT in the local title index
    for (const req of queryRequests) {
      if (req.path === '/pages') {
        req.deferred.resolve(
          new Response(
            JSON.stringify({
              items: [
                {
                  id: 'page-roadmap',
                  title: 'Q4 Launch Roadmap',
                  tag: { tags: ['server-fresh'] },
                  emoji: '🚀',
                  updatedAt: 1_700_000_010_000,
                },
                {
                  id: 'page-deep-body',
                  title: 'Deep Body Match Document',
                  updatedAt: 1_700_000_005_000,
                },
              ],
              schema: { actions: [] },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        )
      } else if (req.path === '/api/channels/search') {
        req.deferred.resolve(
          new Response(JSON.stringify({ hits: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
      } else {
        req.deferred.resolve(
          new Response(JSON.stringify({ items: [], schema: { actions: [] } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
      }
    }

    // After server resolves: both hits are visible, zero duplicates for page-roadmap, and local index is upgraded
    await waitFor(() => {
      expect(view.getByText('Deep Body Match Document')).toBeTruthy()
      expect(view.getByText('server-fresh')).toBeTruthy()
    })

    expect(view.getAllByText('Q4 Launch Roadmap')).toHaveLength(1)

    // Verify local index was organically upgraded with fresh server metadata + new deep hit
    const upgraded = searchLocalIndex(wsId, 'Roadmap', { collection: '/pages' })
    expect(upgraded[0]?.tags).toEqual(['server-fresh'])
    expect(upgraded[0]?.icon).toBe('🚀')
    expect(searchLocalIndex(wsId, 'Deep Body', { collection: '/pages' }).map((e) => e.id)).toEqual(['page-deep-body'])
  })

  test('organically warms local index from initial recent list and serves instant CJK hits while remote search is pending', async () => {
    const wsId = 'ws-organic-warm'
    const pendingTypedRequests: Array<Deferred<Response>> = []

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = new URL(String(input), 'http://test.local')
        const q = url.searchParams.get('q') ?? ''
        const path = url.searchParams.get('path') ?? ''
        if (!q) {
          if (path === '/pages') {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  items: [
                    { id: 'cn-page-1', title: '产品架构设计文档', updatedAt: 500 },
                    { id: 'cn-page-2', title: '季度运营复盘', updatedAt: 400 },
                  ],
                  schema: { actions: [] },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              ),
            )
          }
          return Promise.resolve(
            new Response(JSON.stringify({ items: [], schema: { actions: [] } }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          )
        }
        // Stall typed search network requests indefinitely to prove 0ms local CJK results work alone
        const deferred = createDeferred<Response>()
        pendingTypedRequests.push(deferred)
        return deferred.promise
      }),
    )

    const view = render(
      <MemoryRouter initialEntries={['/']}>
        <ShellSearchPanel
          sessions={[{ id: 'sess-cn', title: '架构评审代理', updatedAt: 600 }]}
          workspaceId={wsId}
          onClose={() => {}}
        />
      </MemoryRouter>,
    )

    // Wait for initial empty-query list to load and organically populate local index
    await waitFor(() => {
      expect(view.getByText('产品架构设计文档')).toBeTruthy()
      expect(getLocalIndexStats(wsId).entryCount).toBeGreaterThanOrEqual(3)
    })

    // Type CJK query -> instant local matches appear immediately before network resolves
    const input = view.getByTestId('shell-search-input')
    fireEvent.change(input, { target: { value: '架构' } })

    expect(view.getByText('产品架构设计文档')).toBeTruthy()
    expect(view.getByText('架构评审代理')).toBeTruthy()
    expect(view.queryByText('季度运营复盘')).toBeNull()
  })
})
