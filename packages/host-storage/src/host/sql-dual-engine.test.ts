import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  editorNodeBlockId,
  setEditorNodeBlockId,
  type EditorDoc,
} from '@biu/type-file-system/editor-doc'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { describe, test } from 'vitest'
import * as Y from 'yjs'
import {
  EditorContentConflictError,
  deleteEditorContentAsync,
  listContentMentionsForTargetAsync,
  listEditorBlocksAsync,
  mutateEditorBlockAsync,
  patchEditorBlockAsync,
  readEditorDocRecordAsync,
  readEditorYjsSnapshotAsync,
  writeEditorContentAsync,
} from './editor-content.ts'
import {
  PostgresSqlDriver,
  SqliteAsyncDriver,
  getPgSyncCallCount,
  resetPgSyncCallCount,
} from './sql-driver.ts'
import { upsertAttachmentRowAsync } from './content-refs.ts'
import { YjsRoomManager, registerYjsRoomManagerForDriver } from './yjs-room-manager.ts'
import {
  appendYjsUpdateAsync,
  compactYjsDocAsync,
  ensureYjsGenesisAsync,
  loadYjsDocStateAsync,
  markYjsProjectedAsync,
  readYjsWatermarksAsync,
} from './yjs-storage.ts'

function buildRichEditorDoc(blockCount: number, tag: string): EditorDoc {
  const content: EditorDoc['content'] = [
    setEditorNodeBlockId(
      {
        type: 'heading',
        attrs: { level: 1 },
        content: [{ type: 'text', text: `Document ${tag}` }],
      },
      `h-${tag}-0`,
    ),
  ]
  for (let i = 1; i < blockCount; i++) {
    if (i === 2) {
      content.push(
        setEditorNodeBlockId(
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: `See reference ` },
              { type: 'mention', attrs: { id: 'page/target-page-1', label: 'Target Page' } },
              { type: 'text', text: ` and ![pic](/api/db/file/img-${tag}.png)` },
            ],
          },
          `p-${tag}-${i}`,
        ),
      )
    } else if (i === 4) {
      content.push(
        setEditorNodeBlockId(
          {
            type: 'editorBlock',
            attrs: {
              kind: 'card',
              plugin: 'demo',
              data: { title: `Card ${tag}`, asset: `assets/card-${tag}.png` },
            },
          },
          `eb-${tag}-${i}`,
        ),
      )
    } else {
      content.push(
        setEditorNodeBlockId(
          {
            type: 'paragraph',
            content: [{ type: 'text', text: `Paragraph ${i} for ${tag} with structured content.` }],
          },
          `p-${tag}-${i}`,
        ),
      )
    }
  }
  return { type: 'doc', content }
}

async function runDualEngineParitySuite(
  engineName: string,
  createDriver: () => Promise<{ driver: SqlDriverPort; cleanup: () => Promise<void> }>,
) {
  const { driver, cleanup } = await createDriver()
  const wsId = `ws_parity_${Date.now()}`
  const ws2Id = `ws_parity_other_${Date.now()}`

  try {
    resetPgSyncCallCount()

    // 1. Workspace & Events Scoping + Isolation
    assert.equal(await driver.hasWorkspace(wsId), false, `${engineName}: workspace absent before first use`)
    const ws = driver.forWorkspace(wsId)
    const wsOther = driver.forWorkspace(ws2Id)
    const ev = driver.forEvents(wsId)
    const evOther = driver.forEvents(ws2Id)

    const now = Date.now()
    await ws.execute(
      ws.dialect === 'postgres'
        ? 'INSERT INTO pages (id, title, created_at, updated_at) VALUES ($1, $2, $3, $4)'
        : 'INSERT INTO pages (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
      ['page-1', 'Parity Doc', now, now],
    )
    assert.equal(await driver.hasWorkspace(wsId), true, `${engineName}: workspace exists after write`)
    assert.equal(
      (await wsOther.query('SELECT id FROM pages')).length,
      0,
      `${engineName}: workspace isolation holds`,
    )

    await ev.execute(
      ev.dialect === 'postgres'
        ? 'INSERT INTO events (session_id, seq, ts, type, event_json) VALUES ($1, $2, $3, $4, $5)'
        : 'INSERT INTO events (session_id, seq, ts, type, event_json) VALUES (?, ?, ?, ?, ?)',
      ['sess-1', 1, now, 'turn', '{"hello":"world"}'],
    )
    assert.equal((await ev.query('SELECT seq FROM events')).length, 1)
    assert.equal((await evOther.query('SELECT seq FROM events')).length, 0)

    // 1b. Root public schema initializes cleanly even when a workspace-scoped driver ran first,
    //     and PostgreSQL record_meta includes sort_order out-of-the-box.
    const rootShares = await driver.query('SELECT token FROM shares LIMIT 1')
    assert.ok(Array.isArray(rootShares))
    if (ws.dialect === 'postgres') {
      const metaSortCheck = await ws.query('SELECT sort_order FROM record_meta LIMIT 1')
      assert.ok(Array.isArray(metaSortCheck))
    }

    // 2. Async Batched editor-content write / read / refs / block_refs / mentions / conflict / patch / mutate
    await upsertAttachmentRowAsync(ws, {
      name: 'card-v1.png',
      etag: 'etag-1',
      mime: 'image/png',
      bytes: 1234,
      kind: 'asset',
      storage: 'hash',
    })

    const docV1 = buildRichEditorDoc(20, 'v1')
    const w1 = await writeEditorContentAsync(
      ws,
      '/pages',
      'page-1',
      '![hero](/api/db/file/hero-v1.png) [@ id="page/target-page-1"]',
      { doc: docV1 },
    )
    assert.equal(w1.version, 1)
    assert.equal(w1.format, 'doc-v1')

    const read1 = await readEditorDocRecordAsync(ws, '/pages', 'page-1')
    assert.equal(read1.version, 1)
    assert.equal(read1.format, 'doc-v1')
    assert.equal(read1.doc?.content.length, 20)

    const blocks1 = await listEditorBlocksAsync(ws, '/pages', 'page-1')
    assert.equal(blocks1.length, 20)
    const firstBlockId = editorNodeBlockId(w1.doc!.content[0]!)
    const mentionBlockId = editorNodeBlockId(w1.doc!.content[2]!)
    const editorBlockId = editorNodeBlockId(w1.doc!.content[4]!)
    assert.equal(blocks1[0]?.blockId, firstBlockId)

    const mentions1 = await listContentMentionsForTargetAsync(ws, 'page', 'target-page-1')
    assert.equal(mentions1.length, 1)
    assert.equal(mentions1[0]?.sourceId, 'page-1')
    assert.equal(mentions1[0]?.blockId, mentionBlockId)

    const refRows = await ws.query<{ name: string; source: string }>(
      ws.dialect === 'postgres'
        ? 'SELECT name, source FROM content_refs WHERE collection = $1 AND record_id = $2 ORDER BY name'
        : 'SELECT name, source FROM content_refs WHERE collection = ? AND record_id = ? ORDER BY name',
      ['/pages', 'page-1'],
    )
    assert.ok(refRows.some((r) => r.name === 'hero-v1.png' && r.source === 'content'))

    // Optimistic version conflict
    await assert.rejects(
      () =>
        writeEditorContentAsync(ws, '/pages', 'page-1', 'stale', {
          expectedVersion: 99,
          skipMerge: true,
        }),
      (err: unknown) => err instanceof EditorContentConflictError && err.actualVersion === 1,
    )

    // Patch & mutate block async
    const patched = await patchEditorBlockAsync(ws, '/pages', 'page-1', editorBlockId, {
      data: { title: 'Card Patched' },
    })
    assert.equal(patched.version, 2)

    const mutated = await mutateEditorBlockAsync(ws, '/pages', 'page-1', {
      op: 'insert_block',
      afterBlockId: firstBlockId,
      markdown: 'Inserted async block',
    })
    assert.equal(mutated.version, 3)
    const blocksAfterMut = await listEditorBlocksAsync(ws, '/pages', 'page-1')
    assert.equal(blocksAfterMut.length, 21)

    // 3. Async Yjs Storage (genesis -> append -> load -> compact -> markProjected -> watermarks)
    const genesis = await ensureYjsGenesisAsync(ws, '/pages', 'page-1')
    assert.equal(genesis.created, true)
    assert.equal(genesis.headSeq, 0)
    assert.ok(genesis.snapshotBlob.byteLength > 0)

    const genesisIdempotent = await ensureYjsGenesisAsync(ws, '/pages', 'page-1')
    assert.equal(genesisIdempotent.created, false)

    // Produce 3 real Yjs updates and append them natively to BYTEA / BLOB
    const loaded0 = await loadYjsDocStateAsync(ws, '/pages', 'page-1')
    const clientDoc = new Y.Doc()
    Y.applyUpdate(clientDoc, loaded0.mergedSnapshot)
    loaded0.ydoc.destroy()

    const updates: Uint8Array[] = []
    clientDoc.on('update', (u: Uint8Array) => updates.push(u))
    for (let k = 1; k <= 3; k++) {
      clientDoc.getMap('meta').set(`k${k}`, `val-${k}`)
    }
    assert.equal(updates.length, 3)

    let lastSeq = 0
    for (const u of updates) {
      const app = await appendYjsUpdateAsync(ws, '/pages', 'page-1', u, 'client-test')
      lastSeq = app.docSeq
    }
    assert.equal(lastSeq, 3)

    const wmBefore = await readYjsWatermarksAsync(ws, '/pages', 'page-1')
    assert.deepEqual(wmBefore, { headSeq: 3, compactedSeq: 0, projectedSeq: 0 })

    // Reload from DB and confirm full Yjs state fidelity
    const loadedAfter = await loadYjsDocStateAsync(ws, '/pages', 'page-1')
    try {
      assert.equal(loadedAfter.headSeq, 3)
      assert.equal(loadedAfter.ydoc.getMap('meta').get('k1'), 'val-1')
      assert.equal(loadedAfter.ydoc.getMap('meta').get('k3'), 'val-3')
    } finally {
      loadedAfter.ydoc.destroy()
    }

    // Monotonic compaction & projection
    const cmp = await compactYjsDocAsync(ws, '/pages', 'page-1', { minUpdates: 2 })
    assert.equal(cmp.compacted, true)
    assert.equal(cmp.compactedSeq, 3)
    assert.equal(cmp.deletedUpdates, 3)

    assert.equal(await markYjsProjectedAsync(ws, '/pages', 'page-1', 3), true)
    assert.equal(await markYjsProjectedAsync(ws, '/pages', 'page-1', 2), false)
    assert.deepEqual(await readYjsWatermarksAsync(ws, '/pages', 'page-1'), {
      headSeq: 3,
      compactedSeq: 3,
      projectedSeq: 3,
    })

    // 4. Async YjsRoomManager + active room reconciliation from writeEditorContentAsync
    const manager = new YjsRoomManager({ compactionThreshold: 50 })
    registerYjsRoomManagerForDriver(ws, manager)
    try {
      const events: number[] = []
      const unsub = await manager.subscribeAsync(ws, '/pages', 'page-1', (ev) => {
        events.push(ev.headSeq)
      })
      const snap0 = await readEditorYjsSnapshotAsync(ws, '/pages', 'page-1')
      assert.ok(snap0 && snap0.headSeq === 3 && snap0.state.byteLength > 0)

      // Apply update through room manager
      const nextUpdates: Uint8Array[] = []
      const tempDoc = new Y.Doc()
      Y.applyUpdate(tempDoc, snap0.state)
      tempDoc.on('update', (u: Uint8Array) => nextUpdates.push(u))
      tempDoc.getMap('meta').set('k4', 'room-update')
      tempDoc.destroy()

      const applied = await manager.applyUpdateAsync(ws, '/pages', 'page-1', nextUpdates[0]!, 'ws-peer')
      assert.equal(applied.headSeq, 4)
      assert.equal(events.length, 1)

      const projected = await manager.projectRoomAsync(ws, '/pages', 'page-1')
      assert.equal(projected.projected, true)
      assert.equal(projected.projectedSeq, 4)

      // External write reconciles directly into active room inside the same tx
      const docV2 = buildRichEditorDoc(12, 'v2')
      await writeEditorContentAsync(ws, '/pages', 'page-1', '', { doc: docV2 })
      assert.ok(events.length >= 2, `${engineName}: active room notified of external write`)

      unsub()
      await manager.evictRoomAsync(ws, '/pages', 'page-1')
      assert.equal(manager.hasRoomAsync(ws, '/pages', 'page-1'), false)
    } finally {
      registerYjsRoomManagerForDriver(ws, null)
      await manager.disposeAsync()
    }

    clientDoc.destroy()

    // 5. Delete content cleans all tables
    await deleteEditorContentAsync(ws, '/pages', 'page-1')
    const afterDel = await readEditorDocRecordAsync(ws, '/pages', 'page-1')
    assert.equal(afterDel.version, 0)
    assert.equal((await listEditorBlocksAsync(ws, '/pages', 'page-1')).length, 0)

    // 6. Drop workspaces
    await driver.dropWorkspace(wsId)
    await driver.dropWorkspace(ws2Id)
    assert.equal(await driver.hasWorkspace(wsId), false)

    // ZERO PgDatabaseSync Atomics.wait calls!
    assert.equal(getPgSyncCallCount(), 0, `${engineName}: must execute with 0 PgDatabaseSync Atomics.wait calls`)
  } finally {
    await cleanup()
  }
}

describe('Dual-Engine Async SqlDriverPort Parity & Performance', () => {
  test('SQLite (SqliteAsyncDriver) passes full async parity suite with 0 PgSync calls', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dual-engine-sqlite-'))
    await runDualEngineParitySuite('sqlite', async () => {
      const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
      return {
        driver,
        cleanup: () => driver.close(),
      }
    })
  })

  const pgUrl = process.env.BIU_TEST_PG_URL?.trim() || ''
  test.skipIf(!pgUrl)(
    'PostgreSQL 16 (PostgresSqlDriver) passes full async parity suite with 0 Atomics.wait AND writeEditorContentAsync P50 < 5ms',
    async () => {
      await runDualEngineParitySuite('postgres', async () => {
        const driver = new PostgresSqlDriver(pgUrl, { max: 16 })
        return {
          driver,
          cleanup: () => driver.close(),
        }
      })

      // Latency benchmark on real PostgreSQL 16
      const driver = new PostgresSqlDriver(pgUrl, { max: 16 })
      const benchWsId = `ws_bench_${Date.now()}`
      try {
        resetPgSyncCallCount()
        const ws = driver.forWorkspace(benchWsId)
        const warmupDoc = buildRichEditorDoc(20, 'warm')
        await writeEditorContentAsync(ws, '/pages', 'bench-page', '![w](assets/w.png)', {
          doc: warmupDoc,
        })

        const latenciesMs: number[] = []
        const iterations = 25
        for (let i = 0; i < iterations; i++) {
          const doc = buildRichEditorDoc(20, `iter${i}`)
          const t0 = performance.now()
          await writeEditorContentAsync(
            ws,
            '/pages',
            'bench-page',
            `![pic](assets/pic-${i}.png) [@ id="page/target-page-1"]`,
            { doc },
          )
          latenciesMs.push(performance.now() - t0)
        }
        latenciesMs.sort((a, b) => a - b)
        const p50 = latenciesMs[Math.floor(latenciesMs.length * 0.5)]!
        const p95 = latenciesMs[Math.floor(latenciesMs.length * 0.95)]!
        console.log(
          `[bench] PG16 writeEditorContentAsync (20 blocks + refs + mentions): P50=${p50.toFixed(2)}ms P95=${p95.toFixed(2)}ms pgSyncCalls=${getPgSyncCallCount()}`,
        )

        assert.equal(getPgSyncCallCount(), 0, 'Benchmark must execute with 0 PgDatabaseSync Atomics.wait calls')
        assert.ok(p50 < 5, `Expected writeEditorContentAsync P50 < 5ms on PG16, got ${p50.toFixed(2)}ms`)
      } finally {
        await driver.dropWorkspace(benchWsId)
        await driver.close()
      }
    },
  )
})
