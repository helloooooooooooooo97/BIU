import { test } from 'vitest'
import assert from 'node:assert/strict'
import { TREE_HAS_KIDS, TREE_IS_ROOT, listTreeChildren, listTreeCollection, treeRootFilter } from './tree-list.ts'
import { listCollection, type ListPage } from './db-client.ts'

test('treeRootFilter requests semantic tree roots for parentKey', () => {
  const filter = treeRootFilter('parentId')
  assert.deepEqual(filter, { $treeRoot: 'parentId' })
})

test('tree list queries tree roots, tags roots, and probes direct children within the same scope/query', async () => {
  const calls: Array<{ query?: string; filters?: Record<string, unknown>; limit: number; offset?: number; columns?: string[] }> = []
  const list = async (input: {
    path: string
    limit: number
    offset?: number
    query?: string
    filters?: Record<string, unknown>
    columns?: string[]
  }): Promise<ListPage> => {
    calls.push({ query: input.query, filters: input.filters, limit: input.limit, offset: input.offset ?? 0, columns: input.columns })
    if (input.filters?.$treeRoot) {
      return {
        items: [
          { id: 'root-a', title: 'A', parentId: '' },
          { id: 'root-b', title: 'B', parentId: 'deleted-parent' },
        ],
        total: 40,
      }
    }
    return { items: [{ id: 'child-a', parentId: 'root-a' }], total: 1 }
  }
  const page = await listTreeCollection({
    path: '/pages',
    limit: 20,
    offset: 20,
    query: 'geo',
    filters: { $scope: 'personal' },
    parentKey: 'parentId',
    tree: true,
    list,
  })
  assert.equal(page.total, 40)
  assert.deepEqual(
    page.items.map((row) => [row.id, row[TREE_HAS_KIDS], row[TREE_IS_ROOT]]),
    [
      ['root-a', true, true],
      ['root-b', false, true],
    ],
  )
  assert.equal(calls.length, 2)
  assert.equal(calls[0]?.offset, 20)
  assert.equal(calls[0]?.limit, 20)
  assert.equal(calls[0]?.query, 'geo')
  assert.deepEqual(calls[0]?.filters, { $scope: 'personal', $treeRoot: 'parentId' })
  assert.deepEqual(calls[1]?.columns, ['parentId'])
  assert.equal(calls[1]?.query, 'geo')
  assert.equal(calls[1]?.filters?.$scope, 'personal')
  assert.equal(calls[1]?.filters?.$treeRoot, undefined)
})

test('tree children load only the asked parent within group filters, then probe grandchildren flags', async () => {
  const calls: Array<{ query?: string; filters?: Record<string, unknown>; columns?: string[] }> = []
  const page = await listTreeChildren({
    path: '/pages',
    parentKey: 'parentId',
    parentId: 'root-a',
    filters: { $scope: 'workspace', $treeRoot: 'parentId' },
    query: 'risk',
    list: async (input) => {
      calls.push({ query: input.query, filters: input.filters, columns: input.columns })
      const raw = JSON.stringify(input.filters ?? {})
      if (raw.includes('child-a')) return { items: [], total: 0 }
      return { items: [{ id: 'child-a', title: 'A1', parentId: 'root-a' }], total: 1 }
    },
  })
  assert.deepEqual(page.items.map((row) => [row.id, row[TREE_HAS_KIDS]]), [['child-a', false]])
  assert.deepEqual(calls[0]?.filters, { $scope: 'workspace', parentId: 'root-a' })
  assert.equal(calls[0]?.query, 'risk')
  assert.deepEqual(calls[1]?.filters, { $scope: 'workspace', parentId: 'child-a' })
  assert.equal(calls[1]?.query, 'risk')
})

test('tree off is a plain list', async () => {
  const page = await listTreeCollection({
    path: '/pages',
    limit: 10,
    tree: false,
    parentKey: 'parentId',
    list: async () => ({ items: [{ id: 'x' }], total: 1 }),
  })
  assert.deepEqual(page.items.map((row) => row.id), ['x'])
})

test('100-row tree probes keep request URLs small and bound concurrent requests', async () => {
  const roots = Array.from({ length: 100 }, (_, i) => ({ id: `root${String(i).padStart(8, '0')}`, parentId: '' }))
  const probed = new Set<string>()
  let inFlight = 0, peak = 0, probes = 0
  const page = await listTreeCollection({
    path: '/pages', tree: true, parentKey: 'parentId', limit: 100,
    list: async input => {
      const filter = input.filters as { $treeRoot?: string; $tree?: { id?: string; children: Array<{ value: string }> } }
      if (filter?.$treeRoot) return { items: roots, total: 100 }
      const ids = filter.$tree!.children.map(rule => rule.value)
      for (const id of ids) probed.add(id)
      const query = new URLSearchParams({ path: input.path, limit: String(input.limit), filter: JSON.stringify(filter), columns: input.columns!.join(',') })
      assert.ok(query.toString().length < 4000, 'probe URL leaves space for authorization headers')
      probes++; inFlight++; peak = Math.max(peak, inFlight)
      await new Promise(resolve => setTimeout(resolve, 5))
      inFlight--
      const items = ids.filter(id => Number(id.slice(4)) % 2 === 0).map(id => ({ id: `child-${id}`, parentId: id }))
      return { items, total: items.length }
    },
  })
  assert.equal(probes, 5)
  assert.equal(probed.size, 100)
  assert.ok(peak <= 4)
  assert.equal(page.total, 100)
  assert.deepEqual(page.items.map(row => row[TREE_HAS_KIDS]), roots.map((_, i) => i % 2 === 0))
})

test('listCollection moves $treeRoot to top-level treeRoot query param for backward-compatible servers', async () => {
  const original = globalThis.fetch
  let capturedUrl = ''
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    capturedUrl = String(input)
    return new Response(JSON.stringify({ items: [{ id: 'p1', title: '插件1' }], total: 1 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const page = await listCollection({
      path: '/plugins',
      limit: 20,
      filters: { $scope: 'shared', $treeRoot: 'parentId' },
      fresh: true,
    })
    assert.equal(page.total, 1)
    const url = new URL(capturedUrl, 'http://localhost')
    assert.equal(url.searchParams.get('treeRoot'), 'parentId')
    assert.deepEqual(JSON.parse(url.searchParams.get('filter') || '{}'), { $scope: 'shared' })
  } finally {
    globalThis.fetch = original
  }
})
