import { describe, test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as Y from 'yjs'
import { editorSchema } from '@biu/type-file-system/editor-schema'
import {
  editorNodeBlockId,
  normalizeEditorDoc,
  type EditorDoc,
} from '@biu/type-file-system/editor-doc'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import {
  deleteEditorContentAsync,
  listContentMentionsForTargetAsync,
  listEditorBlocksAsync,
  mutateEditorBlockAsync,
  patchEditorBlockAsync,
  readEditorDocRecordAsync,
  readEditorYjsSnapshotAsync,
  writeEditorContentAsync,
} from './editor-content.ts'
import { liveAssetNamesAsync } from './gc-assets.ts'
import { YJS_DOC_FIELD, yDocToEditorDoc } from './yjs-doc-codec.ts'
import {
  YjsRoomManager,
  registerYjsRoomManagerForDriver,
  type YjsRoomUpdateEvent,
} from './yjs-room-manager.ts'
import {
  hasYjsSnapshotAsync,
  loadYjsDocStateAsync,
  readYjsWatermarksAsync,
} from './yjs-storage.ts'

async function withTempDriver<T>(fn: (sql: SqlDriverPort) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'yjs-room-mgr-test-'))
  const sql = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  try {
    return await fn(sql)
  } finally {
    registerYjsRoomManagerForDriver(sql, null)
    await sql.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

async function countUpdateRows(
  sql: SqlDriverPort,
  collection: string,
  recordId: string,
): Promise<number> {
  const row = await sql.queryOne<{ c: number }>(
    'SELECT COUNT(*) AS c FROM editor_yjs_updates WHERE collection = ? AND record_id = ?',
    [collection, recordId],
  )
  return Number(row?.c) || 0
}

async function readRawSnapshotBlob(
  sql: SqlDriverPort,
  collection: string,
  recordId: string,
): Promise<Uint8Array | null> {
  const row = await sql.queryOne<{ snapshot_blob?: Uint8Array }>(
    'SELECT snapshot_blob FROM editor_yjs_snapshots WHERE collection = ? AND record_id = ?',
    [collection, recordId],
  )
  if (!row?.snapshot_blob) return null
  return Uint8Array.from(row.snapshot_blob)
}

function makeClientDocFromState(state: Uint8Array): Y.Doc {
  const doc = new Y.Doc({ gc: true })
  if (state.byteLength > 0) {
    Y.applyUpdate(doc, state)
  }
  return doc
}

function appendTextToBlock(clientDoc: Y.Doc, blockIndex: number, text: string): Uint8Array {
  const svBefore = Y.encodeStateVector(clientDoc)
  const frag = clientDoc.getXmlFragment(YJS_DOC_FIELD)
  clientDoc.transact(() => {
    const el = frag.get(blockIndex)
    assert.ok(el instanceof Y.XmlElement, `expected XmlElement at index ${blockIndex}`)
    let ytext = el.length > 0 && el.get(0) instanceof Y.XmlText ? (el.get(0) as Y.XmlText) : null
    if (!ytext) {
      ytext = new Y.XmlText()
      el.insert(0, [ytext])
    }
    ytext.insert(ytext.length, text)
  }, 'client')
  return Y.encodeStateAsUpdate(clientDoc, svBefore)
}

function insertParagraphBlock(
  clientDoc: Y.Doc,
  index: number,
  blockId: string,
  text: string,
): Uint8Array {
  const svBefore = Y.encodeStateVector(clientDoc)
  const frag = clientDoc.getXmlFragment(YJS_DOC_FIELD)
  clientDoc.transact(() => {
    const p = new Y.XmlElement('paragraph')
    p.setAttribute('blockId', blockId)
    const t = new Y.XmlText()
    t.insert(0, text)
    p.insert(0, [t])
    frag.insert(index, [p])
  }, 'client')
  return Y.encodeStateAsUpdate(clientDoc, svBefore)
}

function insertEditorBlockElement(
  clientDoc: Y.Doc,
  index: number,
  blockId: string,
  file: string,
  title: string,
): Uint8Array {
  const svBefore = Y.encodeStateVector(clientDoc)
  const frag = clientDoc.getXmlFragment(YJS_DOC_FIELD)
  clientDoc.transact(() => {
    const el = new Y.XmlElement('editorBlock')
    el.setAttribute('id', blockId)
    el.setAttribute('blockId', blockId)
    el.setAttribute('kind', 'excalidraw')
    el.setAttribute('plugin', 'page-excalidraw')
    el.setAttribute('data', { file, title } as unknown as string)
    frag.insert(index, [el])
  }, 'client')
  return Y.encodeStateAsUpdate(clientDoc, svBefore)
}

function insertMentionParagraph(
  clientDoc: Y.Doc,
  index: number,
  blockId: string,
  mentionId: string,
  label: string,
): Uint8Array {
  const svBefore = Y.encodeStateVector(clientDoc)
  const frag = clientDoc.getXmlFragment(YJS_DOC_FIELD)
  clientDoc.transact(() => {
    const p = new Y.XmlElement('paragraph')
    p.setAttribute('blockId', blockId)
    const m = new Y.XmlElement('mention')
    m.setAttribute('id', mentionId)
    m.setAttribute('label', label)
    p.insert(0, [m])
    frag.insert(index, [p])
  }, 'client')
  return Y.encodeStateAsUpdate(clientDoc, svBefore)
}

async function syncTwoWay(
  manager: YjsRoomManager,
  sql: SqlDriverPort,
  collection: string,
  recordId: string,
  clientDoc: Y.Doc,
  origin: string,
): Promise<void> {
  const serverState = await manager.getEncodedStateAsync(sql, collection, recordId)
  const clientDiff = Y.encodeStateAsUpdate(clientDoc, serverState.stateVector)
  if (clientDiff.byteLength > 2) {
    await manager.applyUpdateAsync(sql, collection, recordId, clientDiff, origin)
  }
  const serverDiff = await manager.encodeDiffAsync(sql, collection, recordId, Y.encodeStateVector(clientDoc))
  if (serverDiff.byteLength > 0) {
    Y.applyUpdate(clientDoc, serverDiff, 'server-sync')
  }
}

describe('YjsRoomManager & unified editor-content write收口 (async SqlDriverPort)', () => {
  test('LRU eviction compacts updates and converges derived indexes (editor_content, editor_blocks, block_refs, content_mentions) before destroying room', async () => {
    await withTempDriver(async (sql) => {
      let clock = 1_000
      const manager = new YjsRoomManager({
        maxRooms: 2,
        idleTtlMs: 60_000,
        compactionThreshold: 50,
        now: () => clock,
      })
      registerYjsRoomManagerForDriver(sql, manager)

      // Seed p1 with initial doc
      const initDoc: EditorDoc = normalizeEditorDoc({
        type: 'doc',
        content: [
          { type: 'paragraph', attrs: { blockId: 'p1blk001' }, content: [{ type: 'text', text: 'Init' }] },
        ],
      }).doc
      await writeEditorContentAsync(sql, '/pages', 'p1', '', { doc: initDoc, ensureYjs: true })

      // Apply Yjs updates directly to p1 (not yet projected or compacted)
      const client = makeClientDocFromState((await manager.getEncodedStateAsync(sql, '/pages', 'p1')).state)
      try {
        const u1 = appendTextToBlock(client, 0, ' + Yjs')
        const u2 = insertEditorBlockElement(client, 1, 'edblk002', 'assets/evicted-board.json', 'Board')
        const u3 = insertMentionParagraph(client, 2, 'mnt00003', 'page/target-evict', 'Target')
        await manager.applyUpdateAsync(sql, '/pages', 'p1', u1, 'client-1')
        await manager.applyUpdateAsync(sql, '/pages', 'p1', u2, 'client-1')
        await manager.applyUpdateAsync(sql, '/pages', 'p1', u3, 'client-1')
      } finally {
        client.destroy()
      }

      // Before eviction: updates uncompacted & unprojected
      const wmBefore = (await readYjsWatermarksAsync(sql, '/pages', 'p1'))!
      assert.equal(wmBefore.headSeq, 3)
      assert.equal(wmBefore.compactedSeq, 0)
      assert.equal(wmBefore.projectedSeq, 0)
      assert.equal(await countUpdateRows(sql, '/pages', 'p1'), 3)

      // Open p2 (fills capacity = 2) with an active listener so p2 is NOT idle
      clock += 100
      const unsubP2 = await manager.subscribeAsync(sql, '/pages', 'p2', () => {})
      assert.equal(manager.size, 2)

      // Open p3 -> exceeds maxRooms(2); oldest idle room is p1 -> p1 is evicted!
      clock += 100
      await manager.openRoomAsync(sql, '/pages', 'p3')
      assert.equal(manager.size, 2)
      assert.equal(manager.hasRoomAsync(sql, '/pages', 'p1'), false)
      assert.equal(manager.hasRoomAsync(sql, '/pages', 'p2'), true)
      assert.equal(manager.hasRoomAsync(sql, '/pages', 'p3'), true)

      // Verify p1 was compacted AND projected monotonically to headSeq=3 before eviction!
      const wmAfter = (await readYjsWatermarksAsync(sql, '/pages', 'p1'))!
      assert.deepEqual(wmAfter, { headSeq: 3, compactedSeq: 3, projectedSeq: 3 })
      assert.equal(await countUpdateRows(sql, '/pages', 'p1'), 0)

      // Derived tables converged cleanly
      const rec = await readEditorDocRecordAsync(sql, '/pages', 'p1')
      assert.equal(rec.format, 'doc-v1')
      assert.equal(rec.doc?.content[0]?.content?.[0]?.text, 'Init + Yjs')
      const blocks = await listEditorBlocksAsync(sql, '/pages', 'p1')
      assert.equal(blocks.length, 3)
      assert.equal(blocks[1]?.blockId, 'edblk002')
      assert.equal((await liveAssetNamesAsync(sql)).has('evicted-board.json'), true)
      const mentions = await listContentMentionsForTargetAsync(sql, 'page', 'target-evict')
      assert.equal(mentions.length, 1)
      assert.equal(mentions[0]?.blockId, 'mnt00003')

      // TTL eviction skips subscribed p2, evicts idle p3 once TTL expires
      clock += 60_000
      const evictedIdle = await manager.evictIdleAsync(clock)
      assert.equal(evictedIdle, 1)
      assert.equal(manager.hasRoomAsync(sql, '/pages', 'p3'), false)
      assert.equal(manager.hasRoomAsync(sql, '/pages', 'p2'), true)

      // Unsubscribe p2 -> next evictIdleAsync reclaims it
      unsubP2()
      assert.equal(await manager.evictIdleAsync(clock), 1)
      assert.equal(manager.size, 0)

      await manager.disposeAsync()
    })
  })

  test('concurrent duplicate blockId paste via applyUpdateAsync deterministically deduplicates one side and broadcasts delta', async () => {
    await withTempDriver(async (sql) => {
      const manager = new YjsRoomManager({ compactionThreshold: 4 })
      registerYjsRoomManagerForDriver(sql, manager)

      const baseDoc: EditorDoc = normalizeEditorDoc({
        type: 'doc',
        content: [
          { type: 'paragraph', attrs: { blockId: 'root0001' }, content: [{ type: 'text', text: 'Base' }] },
        ],
      }).doc
      await writeEditorContentAsync(sql, '/pages', 'p-dup', '', { doc: baseDoc, ensureYjs: true })

      const initialState = (await manager.getEncodedStateAsync(sql, '/pages', 'p-dup')).state
      const clientA = makeClientDocFromState(initialState)
      const clientB = makeClientDocFromState(initialState)

      const events: YjsRoomUpdateEvent[] = []
      const unsub = await manager.subscribeAsync(sql, '/pages', 'p-dup', (ev) => {
        events.push(ev)
      })

      try {
        // Both clients concurrently paste a paragraph AND an editorBlock with colliding IDs!
        const updateA1 = insertParagraphBlock(clientA, 1, 'sameblk1', 'From A')
        const updateB1 = insertParagraphBlock(clientB, 1, 'sameblk1', 'From B')

        const resA = await manager.applyUpdateAsync(sql, '/pages', 'p-dup', updateA1, 'client-A')
        assert.equal(resA.deduped, false)
        assert.equal(resA.broadcastUpdates.length, 1)
        assert.equal(resA.headSeq, 1)

        const resB = await manager.applyUpdateAsync(sql, '/pages', 'p-dup', updateB1, 'client-B')
        assert.equal(resB.deduped, true)
        assert.equal(resB.broadcastUpdates.length, 2, 'must include original update + server-dedup delta')
        assert.equal(resB.headSeq, 3, 'updateB (seq 2) + dedup delta (seq 3)')

        // Subscribers received both events
        assert.equal(events.length, 2)
        assert.equal(events[1]?.deduped, true)
        assert.equal(events[1]?.updates.length, 2)

        // Broadcast all emitted updates to both clients -> strict convergence with unique IDs
        for (const ev of events) {
          for (const upd of ev.updates) {
            Y.applyUpdate(clientA, upd, 'broadcast')
            Y.applyUpdate(clientB, upd, 'broadcast')
          }
        }

        const docServer = yDocToEditorDoc((await manager.openRoomAsync(sql, '/pages', 'p-dup')).ydoc)
        const docA = yDocToEditorDoc(clientA)
        const docB = yDocToEditorDoc(clientB)

        assert.deepEqual(docA, docServer)
        assert.deepEqual(docB, docServer)
        assert.equal(docServer.content.length, 3)

        const ids = docServer.content.map((n) => editorNodeBlockId(n))
        assert.equal(new Set(ids).size, 3, 'all 3 blocks must have unique blockIds')
        assert.equal(ids[0], 'root0001')
        assert.equal(ids[1], 'sameblk1', 'first duplicate in pre-order keeps original ID')
        assert.notEqual(ids[2], 'sameblk1', 'second duplicate is reassigned fresh ID')

        // Both texts preserved losslessly
        const texts = docServer.content.map((n) => n.content?.[0]?.text ?? '')
        assert.ok(texts.includes('From A'))
        assert.ok(texts.includes('From B'))

        // Now also trigger auto-compaction (compactionThreshold = 4) with a duplicate editorBlock
        const edA = insertEditorBlockElement(clientA, 3, 'dupedb99', 'assets/a.json', 'A')
        const edB = insertEditorBlockElement(clientB, 3, 'dupedb99', 'assets/b.json', 'B')
        await manager.applyUpdateAsync(sql, '/pages', 'p-dup', edA, 'client-A')
        const resEdB = await manager.applyUpdateAsync(sql, '/pages', 'p-dup', edB, 'client-B')
        assert.equal(resEdB.deduped, true)

        // Verify editorBlock maintains attrs.id === attrs.blockId after dedup
        const finalDoc = yDocToEditorDoc((await manager.openRoomAsync(sql, '/pages', 'p-dup')).ydoc)
        const edBlocks = finalDoc.content.filter((n) => n.type === 'editorBlock')
        assert.equal(edBlocks.length, 2)
        for (const blk of edBlocks) {
          assert.equal(blk.attrs?.id, blk.attrs?.blockId, 'editorBlock id and blockId must stay identical')
        }
        assert.notEqual(edBlocks[0]?.attrs?.blockId, edBlocks[1]?.attrs?.blockId)

        // Auto-compaction ran when headSeq - compactedSeq >= 4
        const wm = (await readYjsWatermarksAsync(sql, '/pages', 'p-dup'))!
        assert.ok(wm.compactedSeq >= 4, `expected auto-compaction, got compactedSeq=${wm.compactedSeq}`)
      } finally {
        unsub()
        clientA.destroy()
        clientB.destroy()
        await manager.disposeAsync()
      }
    })
  })

  test('direct writeEditorContentAsync (core-page/tags-store/core-skills) & Agent mutateEditorBlockAsync funnel through Y.Doc, notify subscribers, and merge with offline clients', async () => {
    await withTempDriver(async (sql) => {
      const manager = new YjsRoomManager()
      registerYjsRoomManagerForDriver(sql, manager)

      // 1. Page in Yjs domain with an online subscriber AND an offline client
      const v1: EditorDoc = normalizeEditorDoc({
        type: 'doc',
        content: [
          { type: 'heading', attrs: { blockId: 'h1000001', level: 1 }, content: [{ type: 'text', text: 'Spec' }] },
          { type: 'paragraph', attrs: { blockId: 'p1000002' }, content: [{ type: 'text', text: 'Section A' }] },
          { type: 'paragraph', attrs: { blockId: 'p1000003' }, content: [{ type: 'text', text: 'Section B' }] },
        ],
      }).doc
      await writeEditorContentAsync(sql, '/pages', 'p-unified', '', { doc: v1, ensureYjs: true })

      const onlineClient = makeClientDocFromState((await manager.getEncodedStateAsync(sql, '/pages', 'p-unified')).state)
      const offlineClient = makeClientDocFromState((await manager.getEncodedStateAsync(sql, '/pages', 'p-unified')).state)

      const receivedEvents: YjsRoomUpdateEvent[] = []
      const unsub = await manager.subscribeAsync(sql, '/pages', 'p-unified', (ev) => {
        receivedEvents.push(ev)
        for (const upd of ev.updates) {
          Y.applyUpdate(onlineClient, upd, 'ws-broadcast')
        }
      })

      try {
        // Offline client edits Section A while disconnected
        appendTextToBlock(offlineClient, 1, ' (offline user edit)')

        // Online client edits Section B via Yjs (UNPROJECTED: headSeq=1, projectedSeq=0)
        const onlineEdit = appendTextToBlock(onlineClient, 2, ' (live user)')
        await manager.applyUpdateAsync(sql, '/pages', 'p-unified', onlineEdit, 'ws-online')
        assert.equal((await readYjsWatermarksAsync(sql, '/pages', 'p-unified'))?.headSeq, 1)
        assert.equal((await readYjsWatermarksAsync(sql, '/pages', 'p-unified'))?.projectedSeq, 0)

        // Agent calls mutateEditorBlockAsync while editor_content is still lagging behind Yjs!
        // MUST derive baseDoc from latest Y.Doc so '(live user)' is NOT lost!
        const agentIns = await mutateEditorBlockAsync(sql, '/pages', 'p-unified', {
          op: 'insert_block',
          afterBlockId: 'p1000003',
          markdown: 'Agent summary block',
        })
        assert.ok(agentIns.blockId)

        // Subscriber received the agent delta with origin='agent'
        const agentEv = receivedEvents.find((e) => e.origin === 'agent')
        assert.ok(agentEv, 'active room subscriber must receive agent delta')
        assert.equal(agentEv!.updates.length, 1)

        // Watermarks converged: projectedSeq === headSeq === 2
        const wmAfterAgent = (await readYjsWatermarksAsync(sql, '/pages', 'p-unified'))!
        assert.equal(wmAfterAgent.headSeq, 2)
        assert.equal(wmAfterAgent.projectedSeq, 2)

        // Online client preserved '(live user)' AND received 'Agent summary block'
        const onlineAfterAgent = yDocToEditorDoc(onlineClient)
        assert.equal(onlineAfterAgent.content.length, 4)
        assert.equal(onlineAfterAgent.content[2]?.content?.[0]?.text, 'Section B (live user)')
        assert.equal(onlineAfterAgent.content[3]?.content?.[0]?.text, 'Agent summary block')

        // Direct writeEditorContentAsync (simulating core-page / POST /api/db/content) updating heading
        const nextDoc = yDocToEditorDoc(onlineClient)
        nextDoc.content[0] = {
          type: 'heading',
          attrs: { blockId: 'h1000001', level: 1 },
          content: [{ type: 'text', text: 'Spec v2' }],
        }
        await writeEditorContentAsync(sql, '/pages', 'p-unified', '', {
          doc: nextDoc,
          yjsOrigin: 'core-page',
        })
        assert.ok(receivedEvents.some((e) => e.origin === 'core-page'))
        assert.equal(yDocToEditorDoc(onlineClient).content[0]?.content?.[0]?.text, 'Spec v2')

        // Offline client reconnects -> bidirectional sync merges ALL 4 edits losslessly!
        await syncTwoWay(manager, sql, '/pages', 'p-unified', offlineClient, 'ws-offline-reconnect')
        const serverAfterMerge = yDocToEditorDoc((await manager.openRoomAsync(sql, '/pages', 'p-unified')).ydoc)
        const offlineAfterMerge = yDocToEditorDoc(offlineClient)
        const onlineAfterMerge = yDocToEditorDoc(onlineClient)

        assert.deepEqual(offlineAfterMerge, serverAfterMerge)
        assert.deepEqual(onlineAfterMerge, serverAfterMerge)
        assert.equal(serverAfterMerge.content[0]?.content?.[0]?.text, 'Spec v2')
        assert.equal(serverAfterMerge.content[1]?.content?.[0]?.text, 'Section A (offline user edit)')
        assert.equal(serverAfterMerge.content[2]?.content?.[0]?.text, 'Section B (live user)')
        assert.equal(serverAfterMerge.content[3]?.content?.[0]?.text, 'Agent summary block')

        // 2. Markdown-only writeEditorContentAsync (simulating tags-store / core-skills) on a Yjs-enabled tag note
        await writeEditorContentAsync(sql, '/tags', 'tag-1', '# Tag Notes\n\nInitial tag body', { ensureYjs: true })
        const tagClient = makeClientDocFromState((await manager.getEncodedStateAsync(sql, '/tags', 'tag-1')).state)
        const tagEvents: YjsRoomUpdateEvent[] = []
        const unsubTag = await manager.subscribeAsync(sql, '/tags', 'tag-1', (ev) => {
          tagEvents.push(ev)
          for (const upd of ev.updates) Y.applyUpdate(tagClient, upd)
        })
        try {
          await writeEditorContentAsync(sql, '/tags', 'tag-1', '# Tag Notes\n\nUpdated via tags-store')
          assert.equal(tagEvents.length, 1)
          const tagDoc = yDocToEditorDoc(tagClient)
          assert.equal(tagDoc.content[1]?.content?.[0]?.text, 'Updated via tags-store')
          assert.equal((await readYjsWatermarksAsync(sql, '/tags', 'tag-1'))?.headSeq, 1)
          assert.equal((await readYjsWatermarksAsync(sql, '/tags', 'tag-1'))?.projectedSeq, 1)
        } finally {
          unsubTag()
          tagClient.destroy()
        }

        // 3. patchEditorBlockAsync (simulating plugin-sandbox-ops) with unprojected Yjs edits
        const pluginDoc: EditorDoc = normalizeEditorDoc({
          type: 'doc',
          content: [
            {
              type: 'editorBlock',
              attrs: {
                id: 'sbx11111',
                blockId: 'sbx11111',
                kind: 'sandbox',
                plugin: 'page-sandbox',
                data: { title: 'v1', file: 'assets/sbx.jsx' },
              },
            },
          ],
        }).doc
        await writeEditorContentAsync(sql, '/pages', 'p-sandbox', '', { doc: pluginDoc, ensureYjs: true })
        const sbxClient = makeClientDocFromState((await manager.getEncodedStateAsync(sql, '/pages', 'p-sandbox')).state)
        const unsubSbx = await manager.subscribeAsync(sql, '/pages', 'p-sandbox', (ev) => {
          for (const upd of ev.updates) Y.applyUpdate(sbxClient, upd)
        })
        try {
          await patchEditorBlockAsync(sql, '/pages', 'p-sandbox', 'sbx11111', { data: { title: 'v2-patched' } })
          const sbxAfter = yDocToEditorDoc(sbxClient)
          assert.equal((sbxAfter.content[0]?.attrs?.data as Record<string, unknown>)?.title, 'v2-patched')
        } finally {
          unsubSbx()
          sbxClient.destroy()
        }
      } finally {
        unsub()
        onlineClient.destroy()
        offlineClient.destroy()
        await manager.disposeAsync()
      }
    })
  })

  test('forward-transaction history rollback via writeEditorContentAsync never overwrites snapshot and prevents v2 resurrection on offline reconnect', async () => {
    await withTempDriver(async (sql) => {
      const manager = new YjsRoomManager({ compactionThreshold: 100 })
      registerYjsRoomManagerForDriver(sql, manager)

      const docV1: EditorDoc = normalizeEditorDoc({
        type: 'doc',
        content: [
          { type: 'heading', attrs: { blockId: 'rbh00001', level: 1 }, content: [{ type: 'text', text: 'Title v1' }] },
          { type: 'paragraph', attrs: { blockId: 'rbp00002' }, content: [{ type: 'text', text: 'Original v1 paragraph' }] },
        ],
      }).doc

      await writeEditorContentAsync(sql, '/pages', 'p-rollback', '', { doc: docV1, ensureYjs: true })
      const genesisSnapshotBlob = (await readRawSnapshotBlob(sql, '/pages', 'p-rollback'))!
      assert.ok(genesisSnapshotBlob.byteLength > 0)

      // Online & offline clients both load v1
      const onlineClient = makeClientDocFromState((await manager.getEncodedStateAsync(sql, '/pages', 'p-rollback')).state)
      const offlineClient = makeClientDocFromState((await manager.getEncodedStateAsync(sql, '/pages', 'p-rollback')).state)

      const broadcastLog: YjsRoomUpdateEvent[] = []
      const unsub = await manager.subscribeAsync(sql, '/pages', 'p-rollback', (ev) => {
        broadcastLog.push(ev)
        for (const upd of ev.updates) {
          Y.applyUpdate(onlineClient, upd, 'ws-broadcast')
        }
      })

      try {
        // Edit document to v2 (both clients receive v2 before offlineClient disconnects)
        const docV2: EditorDoc = normalizeEditorDoc({
          type: 'doc',
          content: [
            { type: 'heading', attrs: { blockId: 'rbh00001', level: 1 }, content: [{ type: 'text', text: 'Title v2 BAD' }] },
            { type: 'paragraph', attrs: { blockId: 'rbp00002' }, content: [{ type: 'text', text: 'Corrupted v2 text' }] },
            { type: 'paragraph', attrs: { blockId: 'rbp00003' }, content: [{ type: 'text', text: 'Extra v2 block' }] },
          ],
        }).doc
        await writeEditorContentAsync(sql, '/pages', 'p-rollback', '', { doc: docV2, yjsOrigin: 'edit-v2' })

        // Sync offlineClient up to v2, then offlineClient goes offline
        await syncTwoWay(manager, sql, '/pages', 'p-rollback', offlineClient, 'sync-v2')
        assert.equal(yDocToEditorDoc(offlineClient).content.length, 3)
        assert.equal(yDocToEditorDoc(offlineClient).content[1]?.content?.[0]?.text, 'Corrupted v2 text')

        const wmBeforeRollback = (await readYjsWatermarksAsync(sql, '/pages', 'p-rollback'))!
        assert.equal(wmBeforeRollback.headSeq, 1)

        // Perform history rollback to v1 via writeEditorContentAsync!
        await writeEditorContentAsync(sql, '/pages', 'p-rollback', '', {
          doc: docV1,
          yjsOrigin: 'history-rollback',
        })

        // 1. Disk snapshot_blob was NOT overwritten!
        const snapshotAfterRollback = (await readRawSnapshotBlob(sql, '/pages', 'p-rollback'))!
        assert.deepEqual(snapshotAfterRollback, genesisSnapshotBlob)

        // 2. Forward Yjs update was appended (head_seq incremented from 1 -> 2, projected_seq = 2)
        const wmAfterRollback = (await readYjsWatermarksAsync(sql, '/pages', 'p-rollback'))!
        assert.equal(wmAfterRollback.headSeq, 2)
        assert.equal(wmAfterRollback.projectedSeq, 2)
        assert.equal(await countUpdateRows(sql, '/pages', 'p-rollback'), 2)

        const rollbackRow = (await sql.queryOne<{ doc_seq: number; origin: string }>(
          'SELECT doc_seq, origin FROM editor_yjs_updates WHERE collection = ? AND record_id = ? ORDER BY doc_seq DESC LIMIT 1',
          ['/pages', 'p-rollback'],
        ))!
        assert.equal(rollbackRow.doc_seq, 2)
        assert.equal(rollbackRow.origin, 'history-rollback')

        // 3. Online client immediately converged back to v1
        assert.ok(
          editorSchema.nodeFromJSON(yDocToEditorDoc(onlineClient)).eq(editorSchema.nodeFromJSON(docV1)),
        )

        // 4. Offline client (which was stuck at v2!) reconnects and exchanges state vectors:
        //    MUST converge 100% to v1 and NEVER resurrect v2 content!
        await syncTwoWay(manager, sql, '/pages', 'p-rollback', offlineClient, 'offline-v2-reconnect')

        const finalServerDoc = yDocToEditorDoc((await manager.openRoomAsync(sql, '/pages', 'p-rollback')).ydoc)
        const finalOfflineDoc = yDocToEditorDoc(offlineClient)
        const finalOnlineDoc = yDocToEditorDoc(onlineClient)

        assert.ok(editorSchema.nodeFromJSON(finalServerDoc).eq(editorSchema.nodeFromJSON(docV1)))
        assert.ok(editorSchema.nodeFromJSON(finalOfflineDoc).eq(editorSchema.nodeFromJSON(docV1)))
        assert.ok(editorSchema.nodeFromJSON(finalOnlineDoc).eq(editorSchema.nodeFromJSON(docV1)))
        assert.equal(finalServerDoc.content.length, 2)
        assert.equal(finalOfflineDoc.content[0]?.content?.[0]?.text, 'Title v1')
        assert.equal(finalOfflineDoc.content[1]?.content?.[0]?.text, 'Original v1 paragraph')

        // Reloading cold from SQLite also converges strictly to v1
        const cold = await loadYjsDocStateAsync(sql, '/pages', 'p-rollback', { autoGenesis: false })
        try {
          assert.ok(editorSchema.nodeFromJSON(yDocToEditorDoc(cold.ydoc)).eq(editorSchema.nodeFromJSON(docV1)))
        } finally {
          cold.ydoc.destroy()
        }
      } finally {
        unsub()
        onlineClient.destroy()
        offlineClient.destroy()
        await manager.disposeAsync()
      }
    })
  })

  test('deleteEditorContentAsync purges Yjs tables and evicts active memory room without flushing back', async () => {
    await withTempDriver(async (sql) => {
      const manager = new YjsRoomManager()
      registerYjsRoomManagerForDriver(sql, manager)

      const doc: EditorDoc = normalizeEditorDoc({
        type: 'doc',
        content: [
          { type: 'paragraph', attrs: { blockId: 'del00001' }, content: [{ type: 'text', text: 'To delete' }] },
        ],
      }).doc
      await writeEditorContentAsync(sql, '/pages', 'p-del', '', { doc, ensureYjs: true })

      // Open room & apply an unprojected update so eviction WOULD flush if skipFlush wasn't respected
      const client = makeClientDocFromState((await manager.getEncodedStateAsync(sql, '/pages', 'p-del')).state)
      try {
        const upd = appendTextToBlock(client, 0, ' + unprojected')
        await manager.applyUpdateAsync(sql, '/pages', 'p-del', upd, 'client')
      } finally {
        client.destroy()
      }

      assert.equal(manager.hasRoomAsync(sql, '/pages', 'p-del'), true)
      assert.equal(await hasYjsSnapshotAsync(sql, '/pages', 'p-del'), true)
      assert.equal(await countUpdateRows(sql, '/pages', 'p-del'), 1)

      await deleteEditorContentAsync(sql, '/pages', 'p-del')

      // Both SQLite Yjs tables AND in-memory room are gone, and editor_content was NOT resurrected!
      assert.equal(manager.hasRoomAsync(sql, '/pages', 'p-del'), false)
      assert.equal(await hasYjsSnapshotAsync(sql, '/pages', 'p-del'), false)
      assert.equal(await countUpdateRows(sql, '/pages', 'p-del'), 0)
      assert.equal((await readEditorDocRecordAsync(sql, '/pages', 'p-del')).version, 0)
      assert.equal(await readEditorYjsSnapshotAsync(sql, '/pages', 'p-del', { autoGenesis: false }), null)

      await manager.disposeAsync()
    })
  })

  test('readEditorYjsSnapshotAsync prefetch, non-room SQLite sync, and multi-DB room isolation', async () => {
    await withTempDriver(async (sqlA) => {
      await withTempDriver(async (sqlB) => {
        const manager = new YjsRoomManager()
        registerYjsRoomManagerForDriver(sqlA, manager)
        registerYjsRoomManagerForDriver(sqlB, manager)

        const docA: EditorDoc = normalizeEditorDoc({
          type: 'doc',
          content: [{ type: 'paragraph', attrs: { blockId: 'dbablk01' }, content: [{ type: 'text', text: 'Workspace A' }] }],
        }).doc
        const docB: EditorDoc = normalizeEditorDoc({
          type: 'doc',
          content: [{ type: 'paragraph', attrs: { blockId: 'dbbblk01' }, content: [{ type: 'text', text: 'Workspace B' }] }],
        }).doc

        await writeEditorContentAsync(sqlA, '/pages', 'shared-id', '', { doc: docA })
        await writeEditorContentAsync(sqlB, '/pages', 'shared-id', '', { doc: docB })

        // autoGenesis: false returns null before Yjs genesis
        assert.equal(await readEditorYjsSnapshotAsync(sqlA, '/pages', 'shared-id', { autoGenesis: false }), null)

        // Default readEditorYjsSnapshotAsync performs on-demand genesis and warms room
        const snapA = await readEditorYjsSnapshotAsync(sqlA, '/pages', 'shared-id')
        const snapB = await readEditorYjsSnapshotAsync(sqlB, '/pages', 'shared-id')
        assert.ok(snapA && snapB)
        assert.equal(manager.size, 2, 'identical (collection, recordId) across two DBs must not collide')

        const verifyA = makeClientDocFromState(snapA!.state)
        const verifyB = makeClientDocFromState(snapB!.state)
        try {
          assert.equal(yDocToEditorDoc(verifyA).content[0]?.content?.[0]?.text, 'Workspace A')
          assert.equal(yDocToEditorDoc(verifyB).content[0]?.content?.[0]?.text, 'Workspace B')
        } finally {
          verifyA.destroy()
          verifyB.destroy()
        }

        // Evict room on sqlA, then write via writeEditorContentAsync with NO active room in memory:
        // SQLite Yjs log must STILL advance cleanly because hasYjsSnapshotAsync(sqlA, ...) is true!
        await manager.evictRoomAsync(sqlA, '/pages', 'shared-id')
        assert.equal(manager.hasRoomAsync(sqlA, '/pages', 'shared-id'), false)

        const docA2: EditorDoc = normalizeEditorDoc({
          type: 'doc',
          content: [{ type: 'paragraph', attrs: { blockId: 'dbablk01' }, content: [{ type: 'text', text: 'Workspace A v2' }] }],
        }).doc
        await writeEditorContentAsync(sqlA, '/pages', 'shared-id', '', { doc: docA2 })
        assert.equal(manager.hasRoomAsync(sqlA, '/pages', 'shared-id'), false, 'cold write should not thrash room cache')
        assert.deepEqual(await readYjsWatermarksAsync(sqlA, '/pages', 'shared-id'), {
          headSeq: 1,
          compactedSeq: 0,
          projectedSeq: 1,
        })

        // Re-opening room loads v2 directly from Yjs log
        const reloadedA = yDocToEditorDoc((await manager.openRoomAsync(sqlA, '/pages', 'shared-id')).ydoc)
        assert.equal(reloadedA.content[0]?.content?.[0]?.text, 'Workspace A v2')

        await manager.disposeAsync()
      })
    })
  })
})
