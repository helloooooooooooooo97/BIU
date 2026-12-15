import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { DatabaseService } from './index.ts'
import { REQUIRED_RECORD_FIELDS, type CollectionSpec, type DbRecord } from '@biu/type-file-system'

const temps: string[] = []
afterEach(() => {
  while (temps.length) {
    const dir = temps.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

async function setupDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'biu-sort-order-'))
  temps.push(dir)
  const prevHome = process.env.BIU_HOME
  process.env.BIU_HOME = dir
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })

  const rows = new Map<string, DbRecord>([
    ['r1', { id: 'r1', title: 'Alpha', parentId: '' }],
    ['r2', { id: 'r2', title: 'Beta', parentId: '' }],
    ['r3', { id: 'r3', title: 'Gamma', parentId: '' }],
    ['c1', { id: 'c1', title: 'Child A', parentId: 'r1' }],
    ['c2', { id: 'c2', title: 'Child B', parentId: 'r1' }],
    ['g1', { id: 'g1', title: 'Grandchild', parentId: 'c1' }],
  ])

  const spec: CollectionSpec = {
    id: 'items',
    path: '/items',
    label: '事项',
    records: { update: true },
    schema: {
      labelField: 'title',
      parentField: 'parentId',
      builtins: ['order'],
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', label: '标题', writable: true },
        parentId: { type: 'ref', label: '父级', writable: true },
      },
    },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    update: (id, patch) => {
      const cur = rows.get(id)
      if (!cur) throw new Error('missing')
      const next: DbRecord = { ...cur, ...patch, id }
      rows.set(id, next)
      return next
    },
  }
  db.register(spec)
  return {
    ctx,
    db,
    cleanup: async () => {
      if (prevHome === undefined) delete process.env.BIU_HOME
      else process.env.BIU_HOME = prevHome
    },
  }
}

test('sortOrder persists via record_meta overlay and orders roots and children', async () => {
  const env = await setupDb()
  try {
    await env.db.update('/items/r3', { sortOrder: 'G' })
    await env.db.update('/items/r1', { sortOrder: 'V' })
    // r2 intentionally has no sortOrder -> should sort after r3 and r1
    const roots = await env.db.list('/items', { $treeRoot: 'parentId' }, { sortField: 'sortOrder', sortDir: 'asc' })
    assert.deepEqual(roots.items.map((r) => r.id), ['r3', 'r1', 'r2'])

    await env.db.update('/items/c2', { sortOrder: 'G' })
    await env.db.update('/items/c1', { sortOrder: 'V' })
    const kids = await env.db.list('/items', { parentId: 'r1' }, { sortField: 'sortOrder', sortDir: 'asc' })
    assert.deepEqual(kids.items.map((r) => r.id), ['c2', 'c1'])
  } finally {
    await env.cleanup()
  }
})

test('host update rejects moving a parent under its own descendant', async () => {
  const env = await setupDb()
  try {
    await assert.rejects(
      () => env.db.update('/items/r1', { parentId: 'c1' }),
      /descendant/,
    )
    await assert.rejects(
      () => env.db.update('/items/r1', { parentId: 'g1' }),
      /descendant/,
    )
    // Valid reparenting (moving c2 under r2) succeeds
    const moved = await env.db.update('/items/c2', { parentId: 'r2', sortOrder: 'V' })
    assert.equal(moved.value.parentId, 'r2')
    assert.equal(moved.value.sortOrder, 'V')
  } finally {
    await env.cleanup()
  }
})
