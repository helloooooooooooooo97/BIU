import { describe, test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import * as Y from 'yjs'
import { editorSchema } from '@biu/type-file-system/editor-schema'
import { normalizeEditorDoc, type EditorDoc } from '@biu/type-file-system/editor-doc'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { writeEditorContentAsync } from './editor-content.ts'
import {
  YJS_DOC_FIELD,
  reconcileEditorDocIntoYDoc,
  yDocToEditorDoc,
} from './yjs-doc-codec.ts'
import {
  appendYjsUpdateAsync,
  compactYjsDocAsync,
  deleteYjsDocAsync,
  ensureYjsGenesisAsync,
  hasYjsSnapshotAsync,
  loadYjsDocStateAsync,
  markYjsProjectedAsync,
  readYjsWatermarksAsync,
} from './yjs-storage.ts'

async function withTempDriver<T>(fn: (sql: SqlDriverPort) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'yjs-storage-test-'))
  const sql = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  try {
    return await fn(sql)
  } finally {
    await sql.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

function makeTextEditUpdate(baseSnapshot: Uint8Array, blockIndex: number, textToAppend: string): Uint8Array {
  const doc = new Y.Doc({ gc: true })
  try {
    if (baseSnapshot.byteLength > 0) {
      Y.applyUpdate(doc, baseSnapshot)
    }
    const svBefore = Y.encodeStateVector(doc)
    const frag = doc.getXmlFragment(YJS_DOC_FIELD)
    doc.transact(() => {
      if (frag.length === 0) {
        const p = new Y.XmlElement('paragraph')
        p.setAttribute('blockId', `p${String(doc.clientID).slice(0, 7).padEnd(7, '0')}`)
        const t = new Y.XmlText()
        t.insert(0, textToAppend)
        p.insert(0, [t])
        frag.insert(0, [p])
      } else {
        const idx = blockIndex % frag.length
        const el = frag.get(idx)
        if (el instanceof Y.XmlElement) {
          let ytext = el.length > 0 && el.get(0) instanceof Y.XmlText ? (el.get(0) as Y.XmlText) : null
          if (!ytext) {
            ytext = new Y.XmlText()
            el.insert(0, [ytext])
          }
          ytext.insert(ytext.length, textToAppend)
        }
      }
    }, 'client-edit')
    return Y.encodeStateAsUpdate(doc, svBefore)
  } finally {
    doc.destroy()
  }
}

async function countUpdateRows(sql: SqlDriverPort, collection: string, recordId: string): Promise<number> {
  const row = await sql.queryOne<{ c: number }>(
    'SELECT COUNT(*) AS c FROM editor_yjs_updates WHERE collection = ? AND record_id = ?',
    [collection, recordId],
  )
  return Number(row?.c) || 0
}

describe('yjs-storage (async SqlDriverPort)', () => {
  test('migrations create Yjs tables with watermark CHECK constraints', async () => {
    await withTempDriver(async (sql) => {
      assert.equal(await hasYjsSnapshotAsync(sql, '/pages', 'p1'), false)
      assert.equal(await readYjsWatermarksAsync(sql, '/pages', 'p1'), null)

      const gen = await ensureYjsGenesisAsync(sql, '/pages', 'p1')
      assert.equal(gen.created, true)
      assert.equal(await hasYjsSnapshotAsync(sql, '/pages', 'p1'), true)
      assert.deepEqual(await readYjsWatermarksAsync(sql, '/pages', 'p1'), {
        headSeq: 0,
        compactedSeq: 0,
        projectedSeq: 0,
      })

      // SQLite CHECK constraint rejects compacted_seq > head_seq or projected_seq > head_seq
      await assert.rejects(() =>
        sql.execute(
          'UPDATE editor_yjs_snapshots SET compacted_seq = 1 WHERE collection = ? AND record_id = ?',
          ['/pages', 'p1'],
        ),
      )
      await assert.rejects(() =>
        sql.execute(
          'UPDATE editor_yjs_snapshots SET projected_seq = 1 WHERE collection = ? AND record_id = ?',
          ['/pages', 'p1'],
        ),
      )
    })
  })

  test('I6 SingleGenesis: migrates from legacy doc_json or markdown body once and never duplicates content', async () => {
    await withTempDriver(async (sql) => {
      // Case 1: Legacy doc_json
      const legacyDoc: EditorDoc = normalizeEditorDoc({
        type: 'doc',
        content: [
          { type: 'heading', attrs: { blockId: 'hd123456', level: 1 }, content: [{ type: 'text', text: 'Genesis Title' }] },
          { type: 'paragraph', attrs: { blockId: 'pa123456' }, content: [{ type: 'text', text: 'Body text' }] },
        ],
      }).doc
      await writeEditorContentAsync(sql, '/pages', 'p-doc', '', { doc: legacyDoc })

      const g1 = await ensureYjsGenesisAsync(sql, '/pages', 'p-doc')
      const g2 = await ensureYjsGenesisAsync(sql, '/pages', 'p-doc')
      const g3 = await ensureYjsGenesisAsync(sql, '/pages', 'p-doc')
      assert.equal(g1.created, true)
      assert.equal(g2.created, false)
      assert.equal(g3.created, false)
      assert.deepEqual(g2.snapshotBlob, g1.snapshotBlob)
      assert.deepEqual(g3.snapshotBlob, g1.snapshotBlob)

      const loaded = await loadYjsDocStateAsync(sql, '/pages', 'p-doc')
      const restored = yDocToEditorDoc(loaded.ydoc)
      assert.equal(restored.content.length, 2)
      assert.ok(editorSchema.nodeFromJSON(restored).eq(editorSchema.nodeFromJSON(legacyDoc)))
      loaded.ydoc.destroy()

      // Case 2: Legacy markdown body only
      await writeEditorContentAsync(sql, '/pages', 'p-md', '# Hello MD\n\nParagraph body\n')
      const mdGen = await ensureYjsGenesisAsync(sql, '/pages', 'p-md')
      assert.equal(mdGen.created, true)
      const mdLoaded = await loadYjsDocStateAsync(sql, '/pages', 'p-md')
      const mdDoc = yDocToEditorDoc(mdLoaded.ydoc)
      assert.equal(mdDoc.content.length, 2)
      assert.equal(mdDoc.content[0]!.type, 'heading')
      assert.equal(mdDoc.content[1]!.type, 'paragraph')
      mdLoaded.ydoc.destroy()

      // Case 3: autoGenesis: false does not create snapshot row
      const emptyLoaded = await loadYjsDocStateAsync(sql, '/pages', 'p-missing', { autoGenesis: false })
      assert.equal(await hasYjsSnapshotAsync(sql, '/pages', 'p-missing'), false)
      assert.deepEqual(yDocToEditorDoc(emptyLoaded.ydoc), { type: 'doc', content: [] })
      emptyLoaded.ydoc.destroy()
    })
  })

  test('supports explicit transactions and clean deleteYjsDocAsync', async () => {
    await withTempDriver(async (sql) => {
      await sql.transaction(async (tx) => {
        const g = await ensureYjsGenesisAsync(tx, '/pages', 'p-tx', { transaction: false })
        assert.equal(g.created, true)
        const u1 = makeTextEditUpdate(g.snapshotBlob, 0, 'inside-tx')
        const app = await appendYjsUpdateAsync(tx, '/pages', 'p-tx', u1, 'user', { transaction: false })
        assert.equal(app.docSeq, 1)
        const cmp = await compactYjsDocAsync(tx, '/pages', 'p-tx', { transaction: false })
        assert.equal(cmp.compacted, true)
        assert.equal(cmp.deletedUpdates, 1)
      })

      const state = await loadYjsDocStateAsync(sql, '/pages', 'p-tx')
      assert.equal(state.headSeq, 1)
      assert.equal(state.compactedSeq, 1)
      assert.equal(yDocToEditorDoc(state.ydoc).content[0]!.content?.[0]?.text, 'inside-tx')
      state.ydoc.destroy()

      await deleteYjsDocAsync(sql, '/pages', 'p-tx')
      assert.equal(await hasYjsSnapshotAsync(sql, '/pages', 'p-tx'), false)
      assert.equal(await countUpdateRows(sql, '/pages', 'p-tx'), 0)
    })
  })

  test('I7 & I8: compaction drains updates without losing head_seq > projected_seq lag, and markYjsProjectedAsync is strictly monotonic', async () => {
    await withTempDriver(async (sql) => {
      const g = await ensureYjsGenesisAsync(sql, '/pages', 'p-wm')
      let latestMerged = g.snapshotBlob

      for (let i = 1; i <= 5; i += 1) {
        const u = makeTextEditUpdate(latestMerged, 0, `[${i}]`)
        const app = await appendYjsUpdateAsync(sql, '/pages', 'p-wm', u, `client-${i}`)
        assert.equal(app.docSeq, i)
        assert.equal(app.headSeq, i)
        assert.equal(app.projectedSeq, 0)
        latestMerged = Y.mergeUpdates([latestMerged, u])
      }

      // minUpdates=10 skips compaction
      const skipped = await compactYjsDocAsync(sql, '/pages', 'p-wm', { minUpdates: 10 })
      assert.equal(skipped.compacted, false)
      assert.equal(skipped.compactedSeq, 0)
      assert.equal(await countUpdateRows(sql, '/pages', 'p-wm'), 5)

      // Compact all 5 updates
      const compacted = await compactYjsDocAsync(sql, '/pages', 'p-wm', { minUpdates: 3 })
      assert.equal(compacted.compacted, true)
      assert.equal(compacted.compactedSeq, 5)
      assert.equal(compacted.headSeq, 5)
      assert.equal(compacted.deletedUpdates, 5)
      assert.equal(await countUpdateRows(sql, '/pages', 'p-wm'), 0)

      // CRITICAL: Even with 0 rows in editor_yjs_updates, headSeq(5) > projectedSeq(0) is preserved!
      assert.deepEqual(await readYjsWatermarksAsync(sql, '/pages', 'p-wm'), {
        headSeq: 5,
        compactedSeq: 5,
        projectedSeq: 0,
      })

      // Out-of-order / invalid projection advances
      assert.equal(await markYjsProjectedAsync(sql, '/pages', 'p-wm', 6), false) // > headSeq rejected
      assert.equal(await markYjsProjectedAsync(sql, '/pages', 'p-wm', 0), false) // <= 0 rejected
      assert.equal(await markYjsProjectedAsync(sql, '/pages', 'p-wm', 4), true) // 0 -> 4 succeeds
      assert.equal(await markYjsProjectedAsync(sql, '/pages', 'p-wm', 2), false) // stale 2 < 4 rejected!
      assert.equal(await markYjsProjectedAsync(sql, '/pages', 'p-wm', 4), false) // duplicate 4 == 4 rejected!
      assert.equal(await markYjsProjectedAsync(sql, '/pages', 'p-wm', 5), true) // 4 -> 5 succeeds

      assert.deepEqual(await readYjsWatermarksAsync(sql, '/pages', 'p-wm'), {
        headSeq: 5,
        compactedSeq: 5,
        projectedSeq: 5,
      })

      // Content matches exact sequential edits
      const loaded = await loadYjsDocStateAsync(sql, '/pages', 'p-wm')
      assert.equal(yDocToEditorDoc(loaded.ydoc).content[0]!.content?.[0]?.text, '[1][2][3][4][5]')
      loaded.ydoc.destroy()
    })
  })

  test('property I6: repeated ensureYjsGenesisAsync is strictly idempotent and never doubles content', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.string({ minLength: 1, maxLength: 16 }), { minLength: 1, maxLength: 5 }),
        fc.integer({ min: 2, max: 6 }),
        async (texts, calls) => {
          await withTempDriver(async (sql) => {
            const doc: EditorDoc = normalizeEditorDoc({
              type: 'doc',
              content: texts.map((text, idx) => ({
                type: 'paragraph',
                attrs: { blockId: `blk${String(idx).padStart(5, '0')}` },
                content: [{ type: 'text', text }],
              })),
            }).doc
            await writeEditorContentAsync(sql, '/pages', 'rec', '', { doc })

            const first = await ensureYjsGenesisAsync(sql, '/pages', 'rec')
            assert.equal(first.created, true)
            for (let i = 1; i < calls; i += 1) {
              const next = await ensureYjsGenesisAsync(sql, '/pages', 'rec')
              assert.equal(next.created, false)
              assert.deepEqual(next.snapshotBlob, first.snapshotBlob)
            }
            const loaded = await loadYjsDocStateAsync(sql, '/pages', 'rec')
            try {
              const restored = yDocToEditorDoc(loaded.ydoc)
              assert.equal(restored.content.length, doc.content.length)
              assert.ok(editorSchema.nodeFromJSON(restored).eq(editorSchema.nodeFromJSON(doc)))
            } finally {
              loaded.ydoc.destroy()
            }
          })
        },
      ),
      { numRuns: 20 },
    )
  })

  test('property I7: arbitrary interleaved appends + compactions stay 100% equivalent to sequential replay and never lose updates or projection lag', async () => {
    type Op =
      | { kind: 'append-text'; blockIdx: number; text: string }
      | { kind: 'append-reconcile'; text: string }
      | { kind: 'compact'; minUpdates: number }
      | { kind: 'project'; targetDelta: number }

    const arbOp: fc.Arbitrary<Op> = fc.oneof(
      {
        weight: 4,
        arbitrary: fc.record({
          kind: fc.constant('append-text' as const),
          blockIdx: fc.integer({ min: 0, max: 4 }),
          text: fc.stringMatching(/^[a-z0-9]{1,6}$/),
        }),
      },
      {
        weight: 2,
        arbitrary: fc.record({
          kind: fc.constant('append-reconcile' as const),
          text: fc.stringMatching(/^[a-z0-9]{1,8}$/),
        }),
      },
      {
        weight: 3,
        arbitrary: fc.record({
          kind: fc.constant('compact' as const),
          minUpdates: fc.integer({ min: 1, max: 4 }),
        }),
      },
      {
        weight: 2,
        arbitrary: fc.record({
          kind: fc.constant('project' as const),
          targetDelta: fc.integer({ min: -2, max: 3 }),
        }),
      },
    )

    await fc.assert(
      fc.asyncProperty(fc.array(arbOp, { minLength: 5, maxLength: 25 }), async (ops) => {
        await withTempDriver(async (sql) => {
          const gen = await ensureYjsGenesisAsync(sql, '/pages', 'p-prop')
          const refDoc = new Y.Doc({ gc: true })
          Y.applyUpdate(refDoc, gen.snapshotBlob)

          let expectedHead = 0
          let expectedProjected = 0
          let prevCompacted = 0

          try {
            for (const op of ops) {
              if (op.kind === 'append-text') {
                const baseSnap = Y.encodeStateAsUpdate(refDoc)
                const update = makeTextEditUpdate(baseSnap, op.blockIdx, op.text)
                Y.applyUpdate(refDoc, update)
                const res = await appendYjsUpdateAsync(sql, '/pages', 'p-prop', update, 'client')
                expectedHead += 1
                assert.equal(res.docSeq, expectedHead)
                assert.equal(res.headSeq, expectedHead)
              } else if (op.kind === 'append-reconcile') {
                const curDoc = yDocToEditorDoc(refDoc)
                const nextDoc: EditorDoc = {
                  type: 'doc',
                  content: [
                    ...curDoc.content,
                    {
                      type: 'paragraph',
                      attrs: { blockId: `ag${String(expectedHead).padStart(6, '0')}` },
                      content: [{ type: 'text', text: op.text }],
                    },
                  ],
                }
                const mut = reconcileEditorDocIntoYDoc(refDoc, nextDoc, 'agent')
                if (mut.changed && mut.update) {
                  const res = await appendYjsUpdateAsync(sql, '/pages', 'p-prop', mut.update, 'agent')
                  expectedHead += 1
                  assert.equal(res.docSeq, expectedHead)
                }
              } else if (op.kind === 'compact') {
                const pendingBefore = await countUpdateRows(sql, '/pages', 'p-prop')
                const res = await compactYjsDocAsync(sql, '/pages', 'p-prop', { minUpdates: op.minUpdates })
                assert.ok(res.compactedSeq >= prevCompacted, 'compactedSeq must be monotonic')
                assert.ok(res.compactedSeq <= expectedHead)
                if (pendingBefore >= op.minUpdates && expectedHead > prevCompacted) {
                  assert.equal(res.compacted, true)
                  assert.equal(res.compactedSeq, expectedHead)
                  assert.equal(await countUpdateRows(sql, '/pages', 'p-prop'), 0)
                }
                prevCompacted = res.compactedSeq
              } else if (op.kind === 'project') {
                const target = expectedProjected + op.targetDelta
                const advanced = await markYjsProjectedAsync(sql, '/pages', 'p-prop', target)
                const shouldAdvance = target > expectedProjected && target <= expectedHead
                assert.equal(advanced, shouldAdvance)
                if (shouldAdvance) expectedProjected = target
              }

              // Check watermark invariants after every single operation
              const wm = (await readYjsWatermarksAsync(sql, '/pages', 'p-prop'))!
              assert.equal(wm.headSeq, expectedHead)
              assert.equal(wm.compactedSeq, prevCompacted)
              assert.equal(wm.projectedSeq, expectedProjected)
              assert.ok(wm.compactedSeq >= 0 && wm.compactedSeq <= wm.headSeq)
              assert.ok(wm.projectedSeq >= 0 && wm.projectedSeq <= wm.headSeq)

              // Check full state equivalence against reference Y.Doc
              const loaded = await loadYjsDocStateAsync(sql, '/pages', 'p-prop')
              try {
                assert.deepEqual(
                  Y.encodeStateVector(loaded.ydoc),
                  Y.encodeStateVector(refDoc),
                )
                assert.deepEqual(
                  yDocToEditorDoc(loaded.ydoc),
                  yDocToEditorDoc(refDoc),
                )
              } finally {
                loaded.ydoc.destroy()
              }
            }
          } finally {
            refDoc.destroy()
          }
        })
      }),
      { numRuns: 30 },
    )
  })

  test('property I8: out-of-order markYjsProjectedAsync never regresses watermark', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 12 }),
        fc.array(fc.integer({ min: -3, max: 16 }), { minLength: 5, maxLength: 30 }),
        async (totalUpdates, candidateSeqs) => {
          await withTempDriver(async (sql) => {
            const gen = await ensureYjsGenesisAsync(sql, '/pages', 'p-i8')
            let snap = gen.snapshotBlob
            for (let i = 1; i <= totalUpdates; i += 1) {
              const u = makeTextEditUpdate(snap, 0, 'x')
              await appendYjsUpdateAsync(sql, '/pages', 'p-i8', u, 'u')
              snap = Y.mergeUpdates([snap, u])
            }
            // Compact all updates to prove projection works even with empty updates table
            await compactYjsDocAsync(sql, '/pages', 'p-i8')
            assert.equal(await countUpdateRows(sql, '/pages', 'p-i8'), 0)

            let expected = 0
            for (const target of candidateSeqs) {
              const ok = await markYjsProjectedAsync(sql, '/pages', 'p-i8', target)
              const shouldSucceed = target > expected && target <= totalUpdates
              assert.equal(ok, shouldSucceed)
              if (shouldSucceed) expected = target
              const wm = (await readYjsWatermarksAsync(sql, '/pages', 'p-i8'))!
              assert.equal(wm.projectedSeq, expected)
              assert.ok(wm.projectedSeq <= wm.headSeq)
            }
          })
        },
      ),
      { numRuns: 30 },
    )
  })
})
