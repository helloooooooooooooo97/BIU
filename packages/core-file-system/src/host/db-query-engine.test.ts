import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import { REQUIRED_RECORD_FIELDS } from '@biu/type-file-system'
import { currentRequestWorkspaceId, runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { openAndMigrateBiu } from '@biu/host-storage/migrate'
import { CollabStore } from '@biu/host-account/store'
import { DatabaseService } from './index.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('B4: concurrent list/scan/match queries across different workspaces never coalesce or poison visibleCache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-b4-inflight-'))
  dirs.push(dir)
  const ctx = new Context()
  const db = new DatabaseService(ctx)
  db.tags.open(':memory:')
  const collab = new CollabStore(openAndMigrateBiu(join(dir, 'biu.sqlite')))

  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(AccountBridge)

  const alice = collab.register('Alice', Date.now(), 'pass1234', 'alice@example.com')
  const bob = collab.register('Bob', Date.now(), 'pass1234', 'bob@example.com')
  const wsA = collab.createWorkspace(alice.id, 'Workspace A')
  const wsB = collab.createWorkspace(bob.id, 'Workspace B')
  collab.setActive(alice.id, wsA.id)
  collab.setActive(bob.id, wsB.id)

  // Workspace-sharded in-memory collection where both workspaces happen to have a record with id 'p1'
  // plus distinct workspace-specific records.
  const shardRows = new Map<string, DbRecord[]>([
    [
      wsA.id,
      [
        { id: 'p1', title: 'SECRET FROM WORKSPACE A' },
        { id: 'a-only', title: 'Alice Only' },
      ],
    ],
    [
      wsB.id,
      [
        { id: 'p1', title: 'Bob Page in Workspace B' },
        { id: 'b-only', title: 'Bob Only' },
      ],
    ],
  ])

  const listCallsByWs: string[] = []
  const spec: CollectionSpec = {
    id: 'pages',
    path: '/pages',
    label: '页面',
    schema: {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
      },
    },
    records: { create: false, update: false, delete: false },
    list: async () => {
      const ws = currentRequestWorkspaceId()
      listCallsByWs.push(ws)
      await new Promise((res) => setTimeout(res, 15))
      return (shardRows.get(ws) ?? []).map((r) => ({ ...r }))
    },
    get: (id) => {
      const ws = currentRequestWorkspaceId()
      return (shardRows.get(ws) ?? []).find((r) => r.id === id) ?? null
    },
  }
  db.register(spec)

  collab.attachAs(wsA.id, '/pages', 'p1', alice.id, { accessMode: 'private' })
  collab.attachAs(wsA.id, '/pages', 'a-only', alice.id, { accessMode: 'private' })
  collab.attachAs(wsB.id, '/pages', 'p1', bob.id, { accessMode: 'private' })
  collab.attachAs(wsB.id, '/pages', 'b-only', bob.id, { accessMode: 'private' })

  try {
    // Launch concurrent queries for wsA and wsB in the EXACT same event loop tick!
    const [resA, resB] = await Promise.all([
      runWithAccount(alice.id, () => runWithRequestWorkspace(wsA.id, () => db.list('/pages'))),
      runWithAccount(bob.id, () => runWithRequestWorkspace(wsB.id, () => db.list('/pages'))),
    ])

    assert.equal(resA.kind, 'collection')
    assert.equal(resB.kind, 'collection')

    // Both workspaces MUST have executed their own underlying scan (never coalesced across workspaces)
    assert.deepEqual([...listCallsByWs].sort(), [wsA.id, wsB.id].sort())

    // wsA sees only wsA's rows
    assert.deepEqual(
      resA.items.map((r) => ({ id: r.id, title: r.title })).sort((x, y) => x.id.localeCompare(y.id)),
      [
        { id: 'a-only', title: 'Alice Only' },
        { id: 'p1', title: 'SECRET FROM WORKSPACE A' },
      ],
    )

    // wsB MUST see wsB's rows (never wsA's 'SECRET FROM WORKSPACE A' and never empty!)
    assert.deepEqual(
      resB.items.map((r) => ({ id: r.id, title: r.title })).sort((x, y) => x.id.localeCompare(y.id)),
      [
        { id: 'b-only', title: 'Bob Only' },
        { id: 'p1', title: 'Bob Page in Workspace B' },
      ],
    )

    // Subsequent cached read in wsB must also be unpoisoned
    const resBAgain = await runWithAccount(bob.id, () => runWithRequestWorkspace(wsB.id, () => db.list('/pages')))
    assert.equal(resBAgain.kind, 'collection')
    assert.deepEqual(
      resBAgain.items.map((r) => ({ id: r.id, title: r.title })).sort((x, y) => x.id.localeCompare(y.id)),
      [
        { id: 'b-only', title: 'Bob Only' },
        { id: 'p1', title: 'Bob Page in Workspace B' },
      ],
    )

    // Verify visibleCache hit/miss tracking: 2 cold misses (wsA + wsB) + 1 warm hit (wsB)
    const queryEngine = (db as unknown as {
      queryEngine: {
        getVisibleCacheStats: () => { size: number; maxSize: number; hits: number; misses: number }
        clearVisibleCaches: (targetPath?: string, workspaceId?: string) => void
      }
    }).queryEngine
    const statsBeforeInvalidate = queryEngine.getVisibleCacheStats()
    assert.equal(statsBeforeInvalidate.size, 2)
    assert.equal(statsBeforeInvalidate.misses, 2)
    assert.equal(statsBeforeInvalidate.hits, 1)

    // Another warm read in wsA increments hits to 2
    await runWithAccount(alice.id, () => runWithRequestWorkspace(wsA.id, () => db.list('/pages')))
    assert.equal(queryEngine.getVisibleCacheStats().hits, 2)
    assert.equal(queryEngine.getVisibleCacheStats().misses, 2)

    // Invalidating wsA causes next wsA read to miss while wsB remains cached
    queryEngine.clearVisibleCaches('/pages', wsA.id)
    await runWithAccount(alice.id, () => runWithRequestWorkspace(wsA.id, () => db.list('/pages')))
    await runWithAccount(bob.id, () => runWithRequestWorkspace(wsB.id, () => db.list('/pages')))
    const statsAfter = queryEngine.getVisibleCacheStats()
    assert.equal(statsAfter.misses, 3)
    assert.equal(statsAfter.hits, 3)
  } finally {
    await ctx.fiber.dispose()
  }
})
