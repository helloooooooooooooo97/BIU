import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from 'cordis'
import { afterEach, beforeEach, describe, it } from 'vitest'
import * as tools from '@biu/host-tools'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { REQUIRED_RECORD_FIELDS, type CollectionSpec, type DbRecord } from '@biu/type-file-system'
import * as fsPlugin from './index.ts'

const prevHome = process.env.BIU_HOME
beforeEach(() => {
  process.env.BIU_HOME = mkdtempSync(join(tmpdir(), 'biu-view-bootstrap-'))
})
afterEach(() => {
  if (prevHome === undefined) delete process.env.BIU_HOME
  else process.env.BIU_HOME = prevHome
})

type RouteInput = {
  query: URLSearchParams
  params: Record<string, string>
  json: () => Promise<unknown>
  send: (status: number, body: unknown) => void
}

class StubHttp extends Service {
  routes = new Map<string, (route: RouteInput) => Promise<void> | void>()
  constructor(ctx: Context) {
    super(ctx, 'http')
  }
  route(method: string, path: string, handler: (route: RouteInput) => Promise<void> | void) {
    this.routes.set(`${method.toUpperCase()} ${path}`, handler)
  }
  broadcast() {}
}

function makeTasksSpec(): CollectionSpec {
  const rows = new Map<string, DbRecord>([
    ['t1', { id: 't1', title: 'Alpha', status: 'todo' }],
    ['t2', { id: 't2', title: 'Beta', status: 'done' }],
  ])
  return {
    id: 'tasks',
    path: '/tasks',
    label: '任务',
    schema: {
      labelField: 'title',
      builtins: ['tag'],
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        status: { type: 'select', writable: true, enum: ['todo', 'done'] },
      },
    },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
  }
}

describe('POST /api/db/view-bootstrap BFF endpoint', () => {
  it('returns stat, savedViews, tags, and list in a single round-trip', async () => {
    const ctx = new Context()
    ctx.provide('sqlDriver')
    ;(ctx as unknown as Record<string, unknown>).sqlDriver = new SqliteAsyncDriver({ path: ':memory:' })
    await ctx.plugin(StubHttp)
    await ctx.plugin(tools)
    await ctx.plugin(fsPlugin)
    try {
      ctx.database.register(makeTasksSpec())
      const http = ctx.get('http') as unknown as StubHttp
      const handler = http.routes.get('POST /api/db/view-bootstrap')
      assert.ok(handler, 'POST /api/db/view-bootstrap route should be registered')

      let status = 0
      let payload: Record<string, unknown> = {}
      await handler({
        query: new URLSearchParams(),
        params: {},
        json: async () => ({
          path: '/tasks',
          includeSavedViews: true,
          includeTags: true,
          list: { limit: 20, offset: 0, sort: 'title', dir: 'asc', includeSchema: false },
        }),
        send: (s, b) => {
          status = s
          payload = b as Record<string, unknown>
        },
      })

      assert.equal(status, 200)
      assert.equal(payload.path, '/tasks')
      assert.ok((payload.stat as { schema?: unknown })?.schema)
      assert.ok(Array.isArray(payload.savedViews))
      assert.ok(Array.isArray(payload.tags))
      const list = payload.list as { items: Array<{ id: string }>; total: number; schema?: unknown }
      assert.equal(list.total, 2)
      assert.deepEqual(
        list.items.map((r) => r.id),
        ['t1', 't2'],
      )
      assert.equal(list.schema, undefined)
    } finally {
      await ctx.registry.delete(fsPlugin)
    }
  })

  it('supports grouped buckets in POST /api/db/view-bootstrap', async () => {
    const ctx = new Context()
    ctx.provide('sqlDriver')
    ;(ctx as unknown as Record<string, unknown>).sqlDriver = new SqliteAsyncDriver({ path: ':memory:' })
    await ctx.plugin(StubHttp)
    await ctx.plugin(tools)
    await ctx.plugin(fsPlugin)
    try {
      ctx.database.register(makeTasksSpec())
      const http = ctx.get('http') as unknown as StubHttp
      const handler = http.routes.get('POST /api/db/view-bootstrap')!

      let status = 0
      let payload: Record<string, unknown> = {}
      await handler({
        query: new URLSearchParams(),
        params: {},
        json: async () => ({
          path: '/tasks',
          grouped: {
            groups: [
              { key: 'todo', filter: { status: 'todo' }, limit: 10, offset: 0 },
              { key: 'done', filter: { status: 'done' }, limit: 10, offset: 0 },
            ],
          },
        }),
        send: (s, b) => {
          status = s
          payload = b as Record<string, unknown>
        },
      })

      assert.equal(status, 200)
      const grouped = payload.grouped as { buckets: Array<{ key: string; total: number }> }
      assert.deepEqual(
        grouped.buckets.map((b) => ({ key: b.key, total: b.total })),
        [
          { key: 'todo', total: 1 },
          { key: 'done', total: 1 },
        ],
      )
    } finally {
      await ctx.registry.delete(fsPlugin)
    }
  })
})
