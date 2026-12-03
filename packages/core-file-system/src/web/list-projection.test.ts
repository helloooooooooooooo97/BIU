import { afterEach, test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { REQUIRED_RECORD_FIELDS, type CollectionSchema } from '@biu/type-file-system'
import { invalidateListReads, listCollection } from './db-client.ts'
import { actionWhenKeys, listProjectionKeys } from './fields.ts'
import { previewColumns } from './sidebar-preview.ts'

afterEach(() => {
  invalidateListReads()
  vi.restoreAllMocks()
})

test('listProjectionKeys includes visible columns, groupBy field, and actionWhenKeys', () => {
  const schema: CollectionSchema = {
    labelField: 'title',
    fields: {
      ...REQUIRED_RECORD_FIELDS,
      title: { type: 'string', label: '标题' },
      status: { type: 'select', enum: ['open', 'done'] },
      enabled: { type: 'boolean' },
      owner: { type: 'string' },
    },
    actions: [
      { id: 'disable', label: '停用', when: { enabled: true } },
    ],
  }
  assert.deepEqual(actionWhenKeys(schema), ['enabled'])

  const projected = listProjectionKeys({
    schema,
    columns: ['title'],
    groupBy: 'status',
  })
  assert.ok(projected)
  assert.equal(projected.includes('title'), true)
  assert.equal(projected.includes('status'), true)
  assert.equal(projected.includes('enabled'), true)
  assert.equal(projected.includes('owner'), false)
})

test('listCollection forwards projected columns and sorts to /api/db/list query params', async () => {
  const urls: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    urls.push(String(input))
    return new Response(
      JSON.stringify({ items: [{ id: 'p1', title: '文档一' }], total: 1 }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  })

  const page = await listCollection({
    path: '/pages',
    columns: ['title', 'status'],
    sorts: [{ field: 'updatedAt', dir: 'desc' }],
    limit: 25,
    fresh: true,
  })

  assert.equal(page.items.length, 1)
  assert.equal(urls.length, 1)
  const parsed = new URL(urls[0]!, 'http://localhost')
  assert.equal(parsed.pathname, '/api/db/list')
  assert.equal(parsed.searchParams.get('path'), '/pages')
  assert.equal(parsed.searchParams.get('columns'), 'title,status')
  assert.deepEqual(JSON.parse(parsed.searchParams.get('sorts') ?? '[]'), [{ field: 'updatedAt', dir: 'desc' }])
})

test('previewColumns projects sidebar essentials plus optional groupBy column', () => {
  assert.deepEqual(previewColumns({}), ['title', 'emoji', 'mascot', 'parentId'])
  assert.deepEqual(previewColumns({ groupBy: 'status' }), ['title', 'emoji', 'mascot', 'parentId', 'status'])
  assert.deepEqual(previewColumns({ groupBy: 'title' }), ['title', 'emoji', 'mascot', 'parentId'])
})
