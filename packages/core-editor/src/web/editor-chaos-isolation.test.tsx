/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import fc from 'fast-check'
import { afterEach, describe, test, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import { Editor } from '@tiptap/core'
import { Context } from 'cordis'
import * as Y from 'yjs'
import {
  YJS_WIRE_MSG,
  decodeYjsWireFrame,
  encodeYjsWireFrame,
  uint8ToBase64,
  type YjsWireFrame,
} from '@biu/type-file-system/yjs-wire'
import {
  parseMarkdownBlocks,
  type EditorDoc,
  type EditorNode,
} from '@biu/type-file-system/editor-doc'
import { editorDocToYDoc, yDocToEditorDoc } from '@biu/host-storage/yjs-doc-codec'
import { assertEditorInvariants } from './invariant-checker.ts'
import { recordEditorExtensions } from './kit.ts'
import { RecordEditor } from './record-editor.tsx'
import { getLivePageEditor } from './editor-live-instance.ts'
import { BlockEditorService } from './service.ts'
import {
  appendYjsDraftUpdate,
  applyDraftSafely,
  clearYjsDraft,
  resetYjsDraftStoreForTest,
} from './yjs-idb-draft.ts'
import {
  BiuYjsMultiplexClient,
  acquireYjsDocSession,
  resetYjsMultiplexClientsForTest,
  type YjsWebSocketLike,
} from './yjs-multiplex-provider.ts'

// ---------------------------------------------------------------------------
// Shared test infrastructure
// ---------------------------------------------------------------------------

class MockYjsWebSocket implements YjsWebSocketLike {
  readyState = 0
  binaryType = 'arraybuffer'
  readonly url: string
  readonly sentRaw: Uint8Array[] = []
  readonly sentFrames: YjsWireFrame[] = []
  closed = false

  private readonly listeners = new Map<string, Set<(event: unknown) => void>>()

  constructor(url: string) {
    this.url = url
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  send(data: Uint8Array | ArrayBuffer): void {
    const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data)
    this.sentRaw.push(bytes)
    const frame = decodeYjsWireFrame(bytes)
    if (frame) this.sentFrames.push(frame)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    this.emit('close', {})
  }

  open(): void {
    this.readyState = 1
    this.emit('open', {})
  }

  receiveFrame(frame: YjsWireFrame): void {
    const bytes = encodeYjsWireFrame(frame)
    this.emit('message', {
      data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    })
  }

  private emit(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event)
    }
  }
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

function isRejectedByYjs(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return true
  const probe = new Y.Doc({ gc: true })
  try {
    Y.decodeUpdate(bytes)
    Y.applyUpdate(probe, bytes, 'chaos-probe')
    return false
  } catch {
    return true
  } finally {
    probe.destroy()
  }
}

function buildReferenceValidUpdate(): Uint8Array {
  const doc: EditorDoc = {
    type: 'doc',
    content: [
      {
        type: 'heading',
        attrs: { level: 2, blockId: 'blkref00001' },
        content: [{ type: 'text', text: 'Reference Heading' }],
      },
      {
        type: 'paragraph',
        attrs: { blockId: 'blkref00002' },
        content: [{ type: 'text', text: 'Reference paragraph payload for binary truncation fuzzing.' }],
      },
      {
        type: 'editorBlock',
        attrs: {
          blockId: 'blkref00003',
          id: 'blkref00003',
          kind: 'card',
          plugin: 'ref-plugin',
          data: { title: 'Reference Card', count: 42 },
        },
      },
    ],
  }
  const ydoc = editorDocToYDoc(doc)
  try {
    return Y.encodeStateAsUpdate(ydoc)
  } finally {
    ydoc.destroy()
  }
}

function makeSimpleDoc(blockId: string, text: string): EditorDoc {
  return {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        attrs: { blockId },
        content: [{ type: 'text', text }],
      },
    ],
  }
}

afterEach(() => {
  cleanup()
  resetYjsMultiplexClientsForTest()
  resetYjsDraftStoreForTest()
})

// ---------------------------------------------------------------------------
// Chaos 1 — Corrupted IndexedDB draft byte fuzzing (I10)
// ---------------------------------------------------------------------------

describe('I10 TCB Chaos Fault Isolation', () => {
  test('Chaos 1: 50 fuzz runs of corrupted IndexedDB draft bytes are 100% quarantined by applyDraftSafely and BiuYjsDocSession without polluting ydoc', async () => {
    const validUpdate = buildReferenceValidUpdate()
    assert.ok(validUpdate.byteLength > 20, 'reference valid Yjs update must be substantial')

    const truncatedUpdateArb = fc
      .integer({ min: 1, max: validUpdate.byteLength - 1 })
      .map((cut) => validUpdate.slice(0, cut))
      .filter(isRejectedByYjs)

    const illegalVarintArb = fc
      .uint8Array({ minLength: 1, maxLength: 32 })
      .map((arr) => Uint8Array.from(arr, (b) => b | 0x80))
      .filter(isRejectedByYjs)

    const randomGarbageArb = fc
      .uint8Array({ minLength: 1, maxLength: 64 })
      .filter(isRejectedByYjs)

    const emptyFrameArb = fc.constant(new Uint8Array(0))

    const corruptDraftBytesArb = fc.oneof(
      { weight: 3, arbitrary: randomGarbageArb },
      { weight: 3, arbitrary: truncatedUpdateArb },
      { weight: 3, arbitrary: illegalVarintArb },
      { weight: 1, arbitrary: emptyFrameArb },
    )

    let runIndex = 0
    await fc.assert(
      fc.asyncProperty(corruptDraftBytesArb, async (corruptBytes) => {
        runIndex += 1
        const directPath = `/pages/chaos-draft-direct-${runIndex}`
        const sessionPath = `/pages/chaos-draft-session-${runIndex}`

        // Part A: applyDraftSafely isolates & quarantines corrupt draft without mutating ydoc
        const baselineDoc = makeSimpleDoc('blkbase0001', `Baseline #${runIndex}`)
        const ydoc = editorDocToYDoc(baselineDoc)
        const beforeState = Y.encodeStateAsUpdate(ydoc)
        const beforeEditorDoc = yDocToEditorDoc(ydoc)

        const sockets: MockYjsWebSocket[] = []
        const client = new BiuYjsMultiplexClient({
          endpointKey: `chaos1-${runIndex}`,
          resolveUrl: async () => 'ws://127.0.0.1:3141/ws/yjs',
          webSocketFactory: (url) => {
            const ws = new MockYjsWebSocket(url)
            sockets.push(ws)
            return ws
          },
        })

        const serverDoc = editorDocToYDoc(
          makeSimpleDoc('blkserv0001', `Server Authoritative #${runIndex}`),
        )
        const followUpDoc = new Y.Doc({ gc: true })

        try {
          await appendYjsDraftUpdate(directPath, corruptBytes)
          const res = await applyDraftSafely(ydoc, directPath)

          assert.equal(res.quarantined, true, `run #${runIndex}: corrupt draft must be quarantined`)
          assert.equal(res.applied, 0, `run #${runIndex}: corrupt draft must not apply`)
          assert.equal(
            (await applyDraftSafely(new Y.Doc(), directPath)).applied,
            0,
            `run #${runIndex}: quarantined draft must be cleared from storage`,
          )
          assert.deepEqual(
            Y.encodeStateAsUpdate(ydoc),
            beforeState,
            `run #${runIndex}: ydoc binary state must remain unpolluted`,
          )
          assert.deepEqual(
            yDocToEditorDoc(ydoc),
            beforeEditorDoc,
            `run #${runIndex}: ydoc AST must remain unpolluted`,
          )

          // Verify ydoc still accepts valid server updates after quarantine
          Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(serverDoc), 'ws-remote')
          const mergedText = JSON.stringify(yDocToEditorDoc(ydoc))
          assert.ok(mergedText.includes(`Server Authoritative #${runIndex}`))

          // Part B: BiuYjsDocSession quarantines corrupt draft on hydrate and recovers via WS SyncStep2 + live SYNC_UPDATE
          await appendYjsDraftUpdate(sessionPath, corruptBytes)
          const session = acquireYjsDocSession(sessionPath, { client })
          await session.draftReadyPromise
          await flushMicrotasks()

          assert.equal(
            (await applyDraftSafely(new Y.Doc(), sessionPath)).applied,
            0,
            `run #${runIndex}: BiuYjsDocSession must quarantine and clear corrupt draft`,
          )
          assert.equal(
            session.ydoc.store.clients.size,
            0,
            `run #${runIndex}: session.ydoc must remain clean before server sync`,
          )
          assert.equal(session.getStatus().hasUnsyncedDraft, false)

          const ws = sockets[0]!
          assert.ok(ws, 'mock WebSocket should be created')
          ws.open()
          ws.receiveFrame({
            type: YJS_WIRE_MSG.SUBSCRIBED,
            docPath: sessionPath,
            writable: true,
            headSeq: 1,
            diffUpdate: Y.encodeStateAsUpdate(serverDoc),
            serverStateVector: Y.encodeStateVector(serverDoc),
          })

          assert.equal(session.getStatus().status, 'synced')
          assert.ok(
            JSON.stringify(yDocToEditorDoc(session.ydoc)).includes(`Server Authoritative #${runIndex}`),
          )

          // Subsequent incremental server update merges cleanly
          Y.applyUpdate(followUpDoc, Y.encodeStateAsUpdate(serverDoc))
          const svBeforeFollowUp = Y.encodeStateVector(followUpDoc)
          const xmlFrag = followUpDoc.getXmlFragment('default')
          const extraPara = new Y.XmlElement('paragraph')
          extraPara.setAttribute('blockId', 'blkfoll0001')
          extraPara.insert(0, [new Y.XmlText(`Live Followup #${runIndex}`)])
          xmlFrag.insert(xmlFrag.length, [extraPara])
          const liveDelta = Y.encodeStateAsUpdate(followUpDoc, svBeforeFollowUp)

          ws.receiveFrame({
            type: YJS_WIRE_MSG.SYNC_UPDATE,
            docPath: sessionPath,
            update: liveDelta,
          })

          const afterLive = JSON.stringify(yDocToEditorDoc(session.ydoc))
          assert.ok(afterLive.includes(`Live Followup #${runIndex}`))

          session.release()
        } finally {
          await clearYjsDraft(directPath)
          await clearYjsDraft(sessionPath)
          client.dispose()
          ydoc.destroy()
          serverDoc.destroy()
          followUpDoc.destroy()
        }
      }),
      { numRuns: 50, seed: 20261211 },
    )

    // Verify malformed structured record inside real globalThis.indexedDB path is also quarantined
    const rawIdbMap = new Map<string, unknown>([
      ['/pages/chaos-idb-struct', { updates: ['corrupt-not-bytes', 12345], updatedAt: Date.now() }],
    ])
    const fakeIdbFactory = {
      open() {
        const req: Record<string, unknown> = {}
        queueMicrotask(() => {
          const db = {
            objectStoreNames: { contains: () => true },
            createObjectStore: () => ({}),
            close: () => {},
            transaction() {
              const tx: Record<string, unknown> = {
                objectStore() {
                  return {
                    get(key: string) {
                      const getReq: Record<string, unknown> = {}
                      queueMicrotask(() => {
                        getReq.result = rawIdbMap.get(key)
                        ;(getReq.onsuccess as (() => void) | undefined)?.()
                      })
                      return getReq
                    },
                    put(val: unknown, key: string) {
                      rawIdbMap.set(key, val)
                      queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.())
                      return {}
                    },
                    delete(key: string) {
                      rawIdbMap.delete(key)
                      queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.())
                      return {}
                    },
                  }
                },
              }
              return tx
            },
          }
          req.result = db
          ;(req.onsuccess as (() => void) | undefined)?.()
        })
        return req
      },
    }

    const prevIdb = (globalThis as { indexedDB?: unknown }).indexedDB
    ;(globalThis as { indexedDB?: unknown }).indexedDB = fakeIdbFactory
    resetYjsDraftStoreForTest()
    const idbDoc = editorDocToYDoc(makeSimpleDoc('blkidb00001', 'Untouched IDB Baseline'))
    try {
      const idbRes = await applyDraftSafely(idbDoc, '/pages/chaos-idb-struct')
      assert.deepEqual(idbRes, { applied: 0, quarantined: true })
      assert.equal(rawIdbMap.has('/pages/chaos-idb-struct'), false)
      assert.ok(JSON.stringify(yDocToEditorDoc(idbDoc)).includes('Untouched IDB Baseline'))
    } finally {
      idbDoc.destroy()
      ;(globalThis as { indexedDB?: unknown }).indexedDB = prevIdb
      resetYjsDraftStoreForTest()
    }
  })

  // -------------------------------------------------------------------------
  // Chaos 2 — Corrupted yjsSnapshot prefetch fallback in RecordEditor
  // -------------------------------------------------------------------------

  test('Chaos 2: corrupted yjsSnapshot (invalid base64 / truncated binary / garbage bytes) never crashes RecordEditor first frame and recovers via WS SyncStep2', async () => {
    const validUpdate = buildReferenceValidUpdate()

    const corruptSnapshots: Array<{ label: string; snapshot: string }> = [
      { label: 'invalid-base64-symbols', snapshot: '!!!not-valid-base64###===' },
      { label: 'invalid-base64-short', snapshot: '@@@%%%' },
      {
        label: 'truncated-yjs-binary-head',
        snapshot: uint8ToBase64(validUpdate.slice(0, 5)),
      },
      {
        label: 'truncated-yjs-binary-mid',
        snapshot: uint8ToBase64(validUpdate.slice(0, Math.floor(validUpdate.length / 2))),
      },
      {
        label: 'illegal-varint-binary',
        snapshot: uint8ToBase64(new Uint8Array([0xff, 0xff, 0xfe, 0x80, 0x99, 0xaa])),
      },
    ]

    const prevWs = globalThis.WebSocket

    for (let i = 0; i < corruptSnapshots.length; i += 1) {
      const { label, snapshot } = corruptSnapshots[i]!
      const sockets: MockYjsWebSocket[] = []

      class CapturingMockWs extends MockYjsWebSocket {
        constructor(url: string) {
          super(url)
          sockets.push(this)
        }
      }

      ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = CapturingMockWs
      resetYjsMultiplexClientsForTest()
      resetYjsDraftStoreForTest()

      const docPath = `/pages/chaos-prefetch-${i}-${label}`
      const serverDoc = editorDocToYDoc({
        type: 'doc',
        content: [
          {
            type: 'heading',
            attrs: { level: 1, blockId: 'blkrec00001' },
            content: [{ type: 'text', text: `Recovered Title ${label}` }],
          },
          {
            type: 'paragraph',
            attrs: { blockId: 'blkrec00002' },
            content: [{ type: 'text', text: `WS SyncStep2 recovered body for ${label}` }],
          },
        ],
      })

      try {
        const { container, unmount } = render(
          <RecordEditor
            path={docPath}
            record={{ id: `chaos-prefetch-${i}`, title: `Prefetch ${label}` }}
            field="notes"
            spec={{ type: 'file', label: '正文', writable: true }}
            value={null}
            yjsSnapshot={snapshot}
            collaborativeYjs
            writable
          />,
        )

        // First frame must mount without crashing and satisfy editor invariants
        await waitFor(() => {
          assert.ok(container.querySelector('[data-testid="page-editor"]'))
          assert.ok(getLivePageEditor())
        })
        assertEditorInvariants(getLivePageEditor()!.state, {
          label: `chaos2-first-frame-${label}`,
        })

        await waitFor(() => {
          assert.ok(sockets.length >= 1, `WebSocket should open for ${label}`)
        })
        const ws = sockets[0]!
        ws.open()

        assert.ok(
          ws.sentFrames.some((f) => f.type === YJS_WIRE_MSG.SUBSCRIBE && f.docPath === docPath),
          `client must send SUBSCRIBE for ${docPath}`,
        )

        // Server catches up via SyncStep2 (SUBSCRIBED diffUpdate)
        ws.receiveFrame({
          type: YJS_WIRE_MSG.SUBSCRIBED,
          docPath,
          writable: true,
          headSeq: 2,
          diffUpdate: Y.encodeStateAsUpdate(serverDoc),
          serverStateVector: Y.encodeStateVector(serverDoc),
        })

        await waitFor(() => {
          assert.match(container.textContent ?? '', new RegExp(`WS SyncStep2 recovered body for ${label}`))
        })

        const liveEditor = getLivePageEditor()!
        assert.equal(liveEditor.isEditable, true)
        assertEditorInvariants(liveEditor.state, {
          label: `chaos2-post-sync-${label}`,
        })

        unmount()
      } finally {
        serverDoc.destroy()
        resetYjsMultiplexClientsForTest()
        resetYjsDraftStoreForTest()
        ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = prevWs
      }
    }
  })

  // -------------------------------------------------------------------------
  // Chaos 3 — Third-party plugin PageBlockView throw isolation (RenderBoundary)
  // -------------------------------------------------------------------------

  test('Chaos 3: throwing third-party plugin PageBlockView is isolated by RenderBoundary while surrounding paragraphs stay editable and Y.Doc stays unpolluted', async () => {
    const prevWs = globalThis.WebSocket
    const sockets: MockYjsWebSocket[] = []

    class CapturingMockWs extends MockYjsWebSocket {
      constructor(url: string) {
        super(url)
        sockets.push(this)
      }
    }

    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = CapturingMockWs
    resetYjsMultiplexClientsForTest()
    resetYjsDraftStoreForTest()

    const ctx = new Context()
    new BlockEditorService(ctx)
    const disposeBlock = ctx.blockEditor.registerBlock({
      kind: 'chaos-boom',
      plugin: 'third-party-chaos-plugin',
      label: 'Chaos Boom Block',
      assets: [],
      View: () => {
        throw new Error('third-party plugin boom')
      },
    })

    const initialDoc: EditorDoc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { blockId: 'blkbefore01' },
          content: [{ type: 'text', text: 'Before boom paragraph' }],
        },
        {
          type: 'editorBlock',
          attrs: {
            blockId: 'blkboom0001',
            id: 'blkboom0001',
            kind: 'chaos-boom',
            plugin: 'third-party-chaos-plugin',
            data: { title: 'Explosive Widget', version: 1 },
          },
        },
        {
          type: 'paragraph',
          attrs: { blockId: 'blkafter001' },
          content: [{ type: 'text', text: 'After boom paragraph' }],
        },
      ],
    }

    const seedDoc = editorDocToYDoc(initialDoc)
    const snapshotBase64 = uint8ToBase64(Y.encodeStateAsUpdate(seedDoc))
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const docPath = '/pages/chaos-plugin-boom'
    let sharedSession: ReturnType<typeof acquireYjsDocSession> | null = null

    try {
      const { container, unmount } = render(
        <RecordEditor
          path={docPath}
          record={{ id: 'chaos-plugin-boom', title: 'Plugin Fault Isolation' }}
          field="notes"
          spec={{ type: 'file', label: '正文', writable: true }}
          value={null}
          yjsSnapshot={snapshotBase64}
          collaborativeYjs
          writable
        />,
      )

      await waitFor(() => {
        assert.ok(container.querySelector('[data-testid="page-editor"]'))
        assert.ok(container.querySelector('[data-testid="render-boundary-fallback"]'))
      })

      await waitFor(() => {
        assert.ok(sockets.length >= 1)
      })
      const ws = sockets[0]!
      ws.open()
      ws.receiveFrame({
        type: YJS_WIRE_MSG.SUBSCRIBED,
        docPath,
        writable: true,
        headSeq: 1,
        diffUpdate: new Uint8Array([0, 0]),
        serverStateVector: Y.encodeStateVector(seedDoc),
      })

      // 1. Crashing plugin block is locally isolated in RenderBoundary fallback (not white screen)
      const pluginHost = container.querySelector('[data-testid="page-block-chaos-boom"]')
      assert.ok(pluginHost, 'plugin NodeView wrapper must stay mounted')
      const fallback = pluginHost.querySelector('[data-testid="render-boundary-fallback"]')
      assert.ok(fallback, 'RenderBoundary fallback must render inside the crashing block')
      assert.equal(fallback.getAttribute('role'), 'alert')
      assert.equal(fallback.getAttribute('data-render-boundary-label'), 'third-party-chaos-plugin')
      assert.match(fallback.textContent ?? '', /third-party plugin boom/)

      // 2. Surrounding normal paragraphs remain visible
      assert.match(container.textContent ?? '', /Before boom paragraph/)
      assert.match(container.textContent ?? '', /After boom paragraph/)

      // 3. Surrounding paragraphs remain editable & sync cleanly into Y.Doc without polluting the editorBlock truth source
      const editor = getLivePageEditor()!
      assert.ok(editor)
      assert.equal(editor.isEditable, true)

      // Acquire ref to the exact live session bound to RecordEditor so we inspect real Y.Doc truth
      sharedSession = acquireYjsDocSession(docPath)

      // Find exact positions of the before and after paragraphs
      let beforeEnd = -1
      let afterEnd = -1
      editor.state.doc.forEach((node, offset) => {
        if (node.attrs.blockId === 'blkbefore01') {
          beforeEnd = offset + 1 + node.content.size
        } else if (node.attrs.blockId === 'blkafter001') {
          afterEnd = offset + 1 + node.content.size
        }
      })
      assert.ok(beforeEnd > 0 && afterEnd > beforeEnd, 'must locate both surrounding paragraphs')

      // Edit after paragraph first (so beforeEnd stays unchanged), then edit before paragraph
      editor.view.dispatch(editor.state.tr.insertText(' [edited-after]', afterEnd))
      editor.view.dispatch(editor.state.tr.insertText(' [edited-before]', beforeEnd))

      await waitFor(() => {
        assert.match(container.textContent ?? '', /Before boom paragraph \[edited-before\]/)
        assert.match(container.textContent ?? '', /After boom paragraph \[edited-after\]/)
      })

      // Editor state invariants still pass 100%
      assertEditorInvariants(editor.state, { label: 'chaos3-post-plugin-boom-edit' })

      // Y.Doc truth source holds edited paragraphs + unpolluted editorBlock attrs/data
      const yTruth = yDocToEditorDoc(sharedSession.ydoc)
      assert.equal(yTruth.content.length, 3)
      assert.equal(yTruth.content[0]?.attrs?.blockId, 'blkbefore01')
      assert.equal(yTruth.content[0]?.content?.[0]?.text, 'Before boom paragraph [edited-before]')
      assert.equal(yTruth.content[1]?.type, 'editorBlock')
      assert.equal(yTruth.content[1]?.attrs?.blockId, 'blkboom0001')
      assert.equal(yTruth.content[1]?.attrs?.id, 'blkboom0001')
      assert.equal(yTruth.content[1]?.attrs?.kind, 'chaos-boom')
      assert.equal(yTruth.content[1]?.attrs?.plugin, 'third-party-chaos-plugin')
      assert.deepEqual(yTruth.content[1]?.attrs?.data, { title: 'Explosive Widget', version: 1 })
      assert.equal(yTruth.content[2]?.attrs?.blockId, 'blkafter001')
      assert.equal(yTruth.content[2]?.content?.[0]?.text, 'After boom paragraph [edited-after]')

      sharedSession.release()
      sharedSession = null
      unmount()
    } finally {
      sharedSession?.release()
      consoleErrorSpy.mockRestore()
      seedDoc.destroy()
      disposeBlock()
      resetYjsMultiplexClientsForTest()
      resetYjsDraftStoreForTest()
      ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = prevWs
    }
  })

  // -------------------------------------------------------------------------
  // Chaos 4 — Malformed external Markdown / JSON / HTML hydration fuzzing (50 runs)
  // -------------------------------------------------------------------------

  test('Chaos 4: 50 fuzz runs of malformed external Markdown / JSON / HTML hydrate cleanly in RecordEditor controlled mode and editorDocToYDoc/yDocToEditorDoc with strict assertEditorInvariants', async () => {
    const unicodeNoiseArb = fc.constantFrom(
      'plain',
      'zero\u200Bwidth\u200Cjoin\u200D',
      '\uFEFFbom-prefix',
      'rtl\u202Eoverride',
      'emoji🚀🧪中文e\u0301',
      '   \u00A0\u200B  ',
    )

    const badBlockIdArb = fc.constantFrom<unknown>(
      '',
      '   ',
      'bad id with spaces!',
      '../evil/id',
      'blkdup0001',
      null,
      undefined,
      12345,
      'x',
    )

    // 1. Malformed Markdown generator (unclosed fences, mixed inline images, bad blockId stamps, zero-width chars)
    const malformedMdSnippetArb = fc.oneof(
      unicodeNoiseArb.map((u) => `:::editorBlock {kind=card plugin=broken id=bad id}\n{"title":"${u}"`),
      unicodeNoiseArb.map((u) => `:::columns\n:::cell\n${u}\n`),
      unicodeNoiseArb.map((u) => `:::slide {layout=split}\n:::cell\n# ${u}`),
      unicodeNoiseArb.map((u) => `\`\`\`typescript\nconst s = "${u}"\n`),
      unicodeNoiseArb.map((u) => `:::code {lang=js id=bad!}\nconsole.log("${u}")`),
      unicodeNoiseArb.map((u) => `prefix ${u} ![alt](https://example.com/a.png) suffix`),
      unicodeNoiseArb.map((u) => `# Heading ${u} ![img](https://example.com/b.png)`),
      unicodeNoiseArb.map((u) => `<!-- block:id=blkdup0001 -->\n> ${u}\n>\n<!-- block:id=bad id! -->`),
      unicodeNoiseArb.map((u) => `- ${u}\n  - ![nested](https://example.com/c.png)\n- `),
      unicodeNoiseArb.map((u) => `| H1 | H2 |\n| --- | --- |\n| ${u} | ![t](https://example.com/d.png) |`),
    )

    const malformedMarkdownArb = fc
      .array(malformedMdSnippetArb, { minLength: 1, maxLength: 5 })
      .map((parts) => parts.join('\n\n'))

    // 2. Malformed JSON EditorDoc generator (illegal nesting, empty containers, invalid/duplicate blockIds, special Unicode)
    const malformedJsonNodeArb: fc.Arbitrary<EditorNode> = fc.oneof(
      // Illegal nesting: block image & codeBlock inside paragraph / heading
      fc.tuple(unicodeNoiseArb, badBlockIdArb).map(([u, bid]) => ({
        type: 'paragraph',
        attrs: { blockId: bid },
        content: [
          { type: 'text', text: u || 'a' },
          { type: 'image', attrs: { src: 'https://example.com/illegal.png', alt: u, blockId: bid } },
          { type: 'codeBlock', attrs: { language: 'ts', blockId: bid }, content: [{ type: 'text', text: u || 'x' }] },
        ],
      })),
      fc.tuple(unicodeNoiseArb, badBlockIdArb).map(([u, bid]) => ({
        type: 'heading',
        attrs: { level: 2, blockId: bid },
        content: [
          { type: 'text', text: u || 'h' },
          { type: 'image', attrs: { src: 'https://example.com/h.png', alt: '', blockId: bid } },
        ],
      })),
      // Empty containers
      badBlockIdArb.map((bid) => ({ type: 'blockquote', attrs: { blockId: bid }, content: [] })),
      badBlockIdArb.map((bid) => ({
        type: 'columns',
        attrs: { blockId: bid },
        content: [{ type: 'column', attrs: { blockId: bid }, content: [] }],
      })),
      badBlockIdArb.map((bid) => ({ type: 'columns', attrs: { blockId: bid }, content: [] })),
      badBlockIdArb.map((bid) => ({
        type: 'slide',
        attrs: { layout: 'split', blockId: bid },
        content: [{ type: 'slideCell', content: [] }],
      })),
      badBlockIdArb.map((bid) => ({
        type: 'bulletList',
        attrs: { blockId: bid },
        content: [{ type: 'listItem', attrs: { blockId: bid }, content: [] }],
      })),
      badBlockIdArb.map((bid) => ({
        type: 'table',
        attrs: { blockId: bid },
        content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [] }] }],
      })),
      // Mismatched/invalid editorBlock dual IDs
      fc.tuple(unicodeNoiseArb, badBlockIdArb, badBlockIdArb).map(([u, id, bid]) => ({
        type: 'editorBlock',
        attrs: {
          kind: 'card',
          plugin: 'chaos-plugin',
          id,
          blockId: bid,
          data: { title: u },
        },
      })),
      // Empty text node & bad marks inside paragraph
      fc.tuple(unicodeNoiseArb, badBlockIdArb).map(([u, bid]) => ({
        type: 'paragraph',
        attrs: { blockId: bid },
        content: [
          { type: 'text', text: '' },
          { type: 'text', text: u || 'z', marks: [{ type: 'code' }, { type: 'bold' }] },
        ],
      })),
    )

    const malformedJsonDocArb: fc.Arbitrary<EditorDoc> = fc
      .array(malformedJsonNodeArb, { minLength: 0, maxLength: 6 })
      .map((content) => ({ type: 'doc', content }))

    // 3. Malformed HTML generator
    const malformedHtmlArb = fc
      .array(
        fc.oneof(
          unicodeNoiseArb.map((u) => `<p><div><h2>${u}</h2><img src="https://example.com/1.png" /></div></p>`),
          unicodeNoiseArb.map((u) => `<blockquote data-block-id="bad id!"><p>${u}</blockquote>`),
          unicodeNoiseArb.map((u) => `<div data-type="columns"><div data-type="column"></div><p>${u}</div>`),
          unicodeNoiseArb.map((u) => `<table><tr><td></td><th>${u}</th></tr></table>`),
          unicodeNoiseArb.map((u) => `<p><b><i>${u}`),
          unicodeNoiseArb.map(
            (u) => `<div data-page-block="card" data-page-block-plugin="p" data-page-block-id="bad id!">${u}</div>`,
          ),
        ),
        { minLength: 1, maxLength: 4 },
      )
      .map((parts) => parts.join(''))

    // Mount one controlled RecordEditor + one headless HTML Editor and reuse across 50 runs
    const { rerender, unmount } = render(
      <RecordEditor
        path="/pages/chaos4-ctrl"
        record={{ id: 'chaos4-init', title: 'Chaos 4 Controlled' }}
        field="notes"
        spec={{ type: 'file', label: '正文', writable: true }}
        value=""
        collaborativeYjs={false}
        writable
      />,
    )

    await waitFor(() => {
      assert.ok(getLivePageEditor())
    })

    const htmlEditor = new Editor({
      extensions: recordEditorExtensions(),
      content: '',
    })

    let run = 0
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.tuple(malformedMarkdownArb, malformedJsonDocArb, malformedHtmlArb),
          async ([malformedMd, malformedJson, malformedHtml]) => {
            run += 1

            // (A) Feed malformed Markdown into RecordEditor controlled mode
            rerender(
              <RecordEditor
                path="/pages/chaos4-ctrl"
                record={{ id: `chaos4-md-${run}`, title: `MD ${run}` }}
                field="notes"
                spec={{ type: 'file', label: '正文', writable: true }}
                value={malformedMd}
                doc={null}
                collaborativeYjs={false}
                writable
              />,
            )
            await flushMicrotasks(2)
            const ctrlEditorAfterMd = getLivePageEditor()!
            assert.ok(ctrlEditorAfterMd && !ctrlEditorAfterMd.isDestroyed)
            assertEditorInvariants(ctrlEditorAfterMd.state, {
              label: `chaos4-record-editor-md-${run}`,
            })

            // (B) Feed malformed JSON doc into RecordEditor controlled mode
            rerender(
              <RecordEditor
                path="/pages/chaos4-ctrl"
                record={{ id: `chaos4-json-${run}`, title: `JSON ${run}` }}
                field="notes"
                spec={{ type: 'file', label: '正文', writable: true }}
                value={malformedMd}
                doc={malformedJson}
                collaborativeYjs={false}
                writable
              />,
            )
            await flushMicrotasks(2)
            const ctrlEditorAfterJson = getLivePageEditor()!
            assert.ok(ctrlEditorAfterJson && !ctrlEditorAfterJson.isDestroyed)
            assertEditorInvariants(ctrlEditorAfterJson.state, {
              label: `chaos4-record-editor-json-${run}`,
            })

            // (C) Feed malformed HTML into TipTap editor schema
            htmlEditor.commands.setContent(malformedHtml, { emitUpdate: false })
            assertEditorInvariants(htmlEditor.state, {
              label: `chaos4-html-${run}`,
            })

            // (D) Feed malformed JSON & parsed malformed Markdown through editorDocToYDoc / yDocToEditorDoc
            const parsedMdDoc = parseMarkdownBlocks(malformedMd).doc
            for (const [kind, inputDoc] of [
              ['json', malformedJson],
              ['parsed-md', parsedMdDoc],
            ] as const) {
              const ydoc = editorDocToYDoc(inputDoc)
              const collabEditor = new Editor({
                extensions: recordEditorExtensions({ collaboration: { document: ydoc } }),
              })
              try {
                const roundtripped = yDocToEditorDoc(ydoc)
                assert.equal(roundtripped.type, 'doc')
                assert.ok(Array.isArray(roundtripped.content))
                assert.ok(roundtripped.content.length >= 1, `${kind} run #${run}: yDoc must produce non-empty doc`)
                assertEditorInvariants(collabEditor.state, {
                  label: `chaos4-ydoc-${kind}-${run}`,
                })
              } finally {
                collabEditor.destroy()
                ydoc.destroy()
              }
            }
          },
        ),
        { numRuns: 50, seed: 20261211 },
      )
    } finally {
      htmlEditor.destroy()
      unmount()
    }
  }, 60_000)
})
