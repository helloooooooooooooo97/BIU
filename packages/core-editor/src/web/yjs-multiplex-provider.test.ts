/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import * as Y from 'yjs'
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness'
import {
  YJS_WIRE_MSG,
  decodeYjsWireFrame,
  encodeYjsWireFrame,
  uint8ToBase64,
  type YjsWireFrame,
} from '@biu/type-file-system/yjs-wire'
import {
  appendYjsDraftUpdate,
  applyDraftSafely,
  clearYjsDraft,
  loadYjsDraftUpdates,
  resetYjsDraftStoreForTest,
} from './yjs-idb-draft.ts'
import {
  BiuYjsMultiplexClient,
  acquireYjsDocSession,
  resetYjsMultiplexClientsForTest,
  type YjsWebSocketLike,
} from './yjs-multiplex-provider.ts'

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

  drop(): void {
    this.readyState = 3
    this.emit('close', {})
  }

  receiveFrame(frame: YjsWireFrame): void {
    const bytes = encodeYjsWireFrame(frame)
    this.emit('message', { data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) })
  }

  private emit(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event)
    }
  }
}

function makeTextUpdate(text: string): { doc: Y.Doc; update: Uint8Array } {
  const doc = new Y.Doc()
  doc.getText('content').insert(0, text)
  return { doc, update: Y.encodeStateAsUpdate(doc) }
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

afterEach(() => {
  vi.useRealTimers()
  resetYjsMultiplexClientsForTest()
  resetYjsDraftStoreForTest()
})

test('single WS connection multiplexes multiple docPaths, ref-counts sessions, and closes after idle timeout', async () => {
  vi.useFakeTimers()
  const sockets: MockYjsWebSocket[] = []

  const client = new BiuYjsMultiplexClient({
    endpointKey: 'test-mux',
    resolveUrl: async () => 'ws://127.0.0.1:3141/ws/yjs',
    webSocketFactory: (url) => {
      const ws = new MockYjsWebSocket(url)
      sockets.push(ws)
      return ws
    },
    idleCloseMs: 1000,
  })

  try {
    const sessionA1 = acquireYjsDocSession('/pages/doc-a', { client })
    const sessionA2 = acquireYjsDocSession('/pages/doc-a', { client })
    const sessionB = acquireYjsDocSession('/pages/doc-b', { client })

    // Same docPath returns the same ref-counted session instance
    assert.equal(sessionA1, sessionA2)
    assert.notEqual(sessionA1, sessionB)

    await flushMicrotasks()
    assert.equal(sockets.length, 1, 'only one multiplexed WebSocket should be created')

    const ws = sockets[0]!
    ws.open()

    // Both active documents send SUBSCRIBE over the same connection
    const subs = ws.sentFrames.filter((f) => f.type === YJS_WIRE_MSG.SUBSCRIBE)
    assert.deepEqual(
      subs.map((f) => f.docPath).sort(),
      ['/pages/doc-a', '/pages/doc-b'],
    )

    // Server sends distinct content to doc-a and doc-b -> zero cross-talk
    const serverA = makeTextUpdate('Alpha doc')
    const serverB = makeTextUpdate('Beta doc')
    ws.receiveFrame({
      type: YJS_WIRE_MSG.SUBSCRIBED,
      docPath: '/pages/doc-a',
      writable: true,
      headSeq: 3,
      diffUpdate: serverA.update,
      serverStateVector: Y.encodeStateVector(serverA.doc),
    })
    ws.receiveFrame({
      type: YJS_WIRE_MSG.SUBSCRIBED,
      docPath: '/pages/doc-b',
      writable: true,
      headSeq: 7,
      diffUpdate: serverB.update,
      serverStateVector: Y.encodeStateVector(serverB.doc),
    })

    assert.equal(sessionA1.ydoc.getText('content').toString(), 'Alpha doc')
    assert.equal(sessionB.ydoc.getText('content').toString(), 'Beta doc')
    assert.equal(sessionA1.getStatus().status, 'synced')
    assert.equal(sessionA1.getStatus().headSeq, 3)
    assert.equal(sessionB.getStatus().headSeq, 7)

    // Releasing one ref of doc-a keeps sessionA alive (no UNSUBSCRIBE yet)
    sessionA1.release()
    assert.equal(
      ws.sentFrames.filter((f) => f.type === YJS_WIRE_MSG.UNSUBSCRIBE).length,
      0,
    )

    // Releasing second ref of doc-a unsubscribes doc-a, while WS stays open for doc-b
    sessionA2.release()
    const unsubsAfterA = ws.sentFrames.filter((f) => f.type === YJS_WIRE_MSG.UNSUBSCRIBE)
    assert.equal(unsubsAfterA.length, 1)
    assert.equal(unsubsAfterA[0]?.docPath, '/pages/doc-a')
    assert.equal(ws.closed, false)

    // Releasing last session schedules idle close (not closed immediately)
    sessionB.release()
    assert.equal(ws.closed, false)

    vi.advanceTimersByTime(500)
    assert.equal(ws.closed, false)

    // Acquiring a new session before idle timeout cancels idle close and reuses the open WS!
    const sessionC = acquireYjsDocSession('/pages/doc-c', { client })
    vi.advanceTimersByTime(1000)
    assert.equal(ws.closed, false)
    assert.equal(sockets.length, 1)

    // Releasing sessionC lets idle close fire
    sessionC.release()
    vi.advanceTimersByTime(1000)
    assert.equal(ws.closed, true)

    serverA.doc.destroy()
    serverB.doc.destroy()
  } finally {
    client.dispose()
  }
})

test('offline local edits persist to draft store, reconnect with exponential backoff, catch up, and clear draft on SYNC_ACK', async () => {
  vi.useFakeTimers()
  const sockets: MockYjsWebSocket[] = []

  const client = new BiuYjsMultiplexClient({
    endpointKey: 'test-offline',
    resolveUrl: async () => 'ws://127.0.0.1:3141/ws/yjs',
    webSocketFactory: (url) => {
      const ws = new MockYjsWebSocket(url)
      sockets.push(ws)
      return ws
    },
    reconnectBaseMs: 500,
    reconnectMaxMs: 15_000,
  })

  const serverDoc = new Y.Doc()
  serverDoc.getText('content').insert(0, 'Hello')

  try {
    const docPath = '/pages/offline-doc'
    const session = acquireYjsDocSession(docPath, { client })
    const statuses: string[] = []
    session.subscribeStatus((snap) => statuses.push(`${snap.status}:${snap.hasUnsyncedDraft}`))

    await flushMicrotasks()
    const ws1 = sockets[0]!
    ws1.open()
    ws1.receiveFrame({
      type: YJS_WIRE_MSG.SUBSCRIBED,
      docPath,
      writable: true,
      headSeq: 1,
      diffUpdate: Y.encodeStateAsUpdate(serverDoc),
      serverStateVector: Y.encodeStateVector(serverDoc),
    })

    assert.equal(session.getStatus().status, 'synced')
    assert.equal(session.ydoc.getText('content').toString(), 'Hello')

    // Disconnect!
    ws1.drop()
    assert.equal(session.getStatus().status, 'offline')

    // User edits while offline
    session.ydoc.getText('content').insert(5, ' Offline')
    await flushMicrotasks()

    assert.equal(session.getStatus().hasUnsyncedDraft, true)
    const savedDrafts = await loadYjsDraftUpdates(docPath)
    assert.equal(savedDrafts.length, 1)

    // Server also receives a concurrent edit while client is offline
    serverDoc.getText('content').insert(0, '[Server] ')

    // Attempt 1 reconnect after 500ms -> drops immediately
    vi.advanceTimersByTime(499)
    assert.equal(sockets.length, 1)
    vi.advanceTimersByTime(1)
    await flushMicrotasks()
    assert.equal(sockets.length, 2)
    sockets[1]!.drop()

    // Attempt 2 reconnect after 1000ms (exponential backoff) -> succeeds!
    vi.advanceTimersByTime(999)
    assert.equal(sockets.length, 2)
    vi.advanceTimersByTime(1)
    await flushMicrotasks()
    assert.equal(sockets.length, 3)

    const ws3 = sockets[2]!
    ws3.open()

    // Client sends SUBSCRIBE with its current stateVector
    const subFrame = ws3.sentFrames.find((f) => f.type === YJS_WIRE_MSG.SUBSCRIBE)
    assert.ok(subFrame && subFrame.type === YJS_WIRE_MSG.SUBSCRIBE)

    // Server sends SUBSCRIBED with diff for client + serverStateVector
    const diffForClient = Y.encodeStateAsUpdate(serverDoc, subFrame.stateVector)
    ws3.receiveFrame({
      type: YJS_WIRE_MSG.SUBSCRIBED,
      docPath,
      writable: true,
      headSeq: 2,
      diffUpdate: diffForClient,
      serverStateVector: Y.encodeStateVector(serverDoc),
    })

    // Client must have merged server edit AND pushed its offline diff as SYNC_UPDATE
    const syncFrames = ws3.sentFrames.filter((f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE)
    assert.equal(syncFrames.length, 1)
    assert.equal(syncFrames[0]?.type, YJS_WIRE_MSG.SYNC_UPDATE)
    if (syncFrames[0]?.type === YJS_WIRE_MSG.SYNC_UPDATE) {
      Y.applyUpdate(serverDoc, syncFrames[0].update, 'ws')
    }

    assert.equal(session.ydoc.getText('content').toString(), '[Server] Hello Offline')
    assert.equal(serverDoc.getText('content').toString(), '[Server] Hello Offline')
    assert.equal(session.getStatus().hasUnsyncedDraft, true, 'draft remains until SYNC_ACK')

    // Server sends SYNC_ACK -> draft cleared & hasUnsyncedDraft=false
    ws3.receiveFrame({
      type: YJS_WIRE_MSG.SYNC_ACK,
      docPath,
      headSeq: 3,
    })
    await flushMicrotasks()

    assert.equal(session.getStatus().headSeq, 3)
    assert.equal(session.getStatus().hasUnsyncedDraft, false)
    assert.deepEqual(await loadYjsDraftUpdates(docPath), [])
    assert.ok(statuses.includes('offline:false'))
    assert.ok(statuses.includes('synced:false'))

    session.release()
  } finally {
    serverDoc.destroy()
    client.dispose()
  }
})

test('0 RTT prefetch snapshot synchronously bootstraps ydoc without echoing SYNC_UPDATE, and ignores corrupt base64', async () => {
  const sockets: MockYjsWebSocket[] = []
  const client = new BiuYjsMultiplexClient({
    endpointKey: 'test-prefetch',
    resolveUrl: async () => 'ws://127.0.0.1:3141/ws/yjs',
    webSocketFactory: (url) => {
      const ws = new MockYjsWebSocket(url)
      sockets.push(ws)
      return ws
    },
  })

  const { doc: seedDoc, update: seedUpdate } = makeTextUpdate('Instant 0-RTT Body')
  const snapshotBase64 = uint8ToBase64(seedUpdate)

  try {
    // 1. Valid prefetch snapshot is visible synchronously before WS even connects
    const session = acquireYjsDocSession('/pages/prefetch-ok', {
      client,
      initialYjsSnapshotBase64: snapshotBase64,
    })
    assert.equal(session.ydoc.getText('content').toString(), 'Instant 0-RTT Body')
    assert.equal(session.getStatus().hasUnsyncedDraft, false)

    await flushMicrotasks()
    const ws = sockets[0]!
    ws.open()
    ws.receiveFrame({
      type: YJS_WIRE_MSG.SUBSCRIBED,
      docPath: '/pages/prefetch-ok',
      writable: true,
      headSeq: 5,
      diffUpdate: new Uint8Array([0, 0]),
      serverStateVector: Y.encodeStateVector(seedDoc),
    })

    // Prefetch origin must never trigger an echo SYNC_UPDATE or draft write
    assert.equal(ws.sentFrames.filter((f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE).length, 0)
    assert.deepEqual(await loadYjsDraftUpdates('/pages/prefetch-ok'), [])

    // 2. Corrupt base64 snapshot is safely ignored without crashing or polluting ydoc
    const corruptSession = acquireYjsDocSession('/pages/prefetch-corrupt', {
      client,
      initialYjsSnapshotBase64: uint8ToBase64(new Uint8Array([0xff, 0xff, 0xde, 0xad, 0xbe, 0xef])),
    })
    assert.equal(corruptSession.ydoc.getText('content').toString(), '')
    assert.equal(corruptSession.ydoc.store.clients.size, 0)

    session.release()
    corruptSession.release()
  } finally {
    seedDoc.destroy()
    client.dispose()
  }
})

test('I10: corrupted IndexedDB draft is quarantined without crashing or polluting ydoc (both fallback and mock indexedDB)', async () => {
  // Part A: in-memory fallback with valid + corrupted updates
  const docPath = '/pages/corrupt-draft'
  const base = new Y.Doc()
  base.getText('content').insert(0, 'Clean Base')

  const deltaDoc = new Y.Doc()
  Y.applyUpdate(deltaDoc, Y.encodeStateAsUpdate(base))
  deltaDoc.getText('content').insert(10, ' + Valid Draft')
  const validDelta = Y.encodeStateAsUpdate(deltaDoc, Y.encodeStateVector(base))

  await appendYjsDraftUpdate(docPath, validDelta)
  await appendYjsDraftUpdate(docPath, new Uint8Array([0xff, 0xff, 0x01, 0xfe, 0xaa]))

  const target = new Y.Doc()
  Y.applyUpdate(target, Y.encodeStateAsUpdate(base))

  const res = await applyDraftSafely(target, docPath)
  assert.equal(res.applied, 1)
  assert.equal(res.quarantined, true)
  assert.equal(target.getText('content').toString(), 'Clean Base + Valid Draft')
  // Draft must be quarantined (cleared) so subsequent opens don't re-hit corruption
  assert.deepEqual(await loadYjsDraftUpdates(docPath), [])

  // Part B: purely corrupted draft leaves target ydoc 100% untouched
  const docPath2 = '/pages/corrupt-only'
  await appendYjsDraftUpdate(docPath2, new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0xff, 0xff]))
  const untouched = new Y.Doc()
  untouched.getText('content').insert(0, 'Sacred Content')
  const beforeState = Y.encodeStateAsUpdate(untouched)

  const res2 = await applyDraftSafely(untouched, docPath2)
  assert.equal(res2.applied, 0)
  assert.equal(res2.quarantined, true)
  assert.equal(untouched.getText('content').toString(), 'Sacred Content')
  assert.deepEqual(Y.encodeStateAsUpdate(untouched), beforeState)
  assert.deepEqual(await loadYjsDraftUpdates(docPath2), [])

  // Part C: mock real globalThis.indexedDB with structurally corrupted record
  const rawIdbMap = new Map<string, unknown>()
  rawIdbMap.set('/pages/idb-broken', { updates: ['not-bytes'], updatedAt: 1 })
  const fakeFactory = {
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
  ;(globalThis as { indexedDB?: unknown }).indexedDB = fakeFactory
  resetYjsDraftStoreForTest()
  try {
    const idbDoc = new Y.Doc()
    idbDoc.getText('content').insert(0, 'Intact')
    const idbRes = await applyDraftSafely(idbDoc, '/pages/idb-broken')
    assert.deepEqual(idbRes, { applied: 0, quarantined: true })
    assert.equal(idbDoc.getText('content').toString(), 'Intact')
    assert.equal(rawIdbMap.has('/pages/idb-broken'), false)
    idbDoc.destroy()
  } finally {
    ;(globalThis as { indexedDB?: unknown }).indexedDB = prevIdb
    resetYjsDraftStoreForTest()
    await clearYjsDraft(docPath)
    base.destroy()
    deltaDoc.destroy()
    target.destroy()
    untouched.destroy()
  }
})

test('PERMISSION_ERROR (read-only / revoked) preserves local ydoc non-destructively and isolates multiplexed docs', async () => {
  const sockets: MockYjsWebSocket[] = []
  const client = new BiuYjsMultiplexClient({
    endpointKey: 'test-perm',
    resolveUrl: async () => 'ws://127.0.0.1:3141/ws/yjs',
    webSocketFactory: (url) => {
      const ws = new MockYjsWebSocket(url)
      sockets.push(ws)
      return ws
    },
  })

  try {
    const docA = acquireYjsDocSession('/pages/doc-a', { client })
    const docB = acquireYjsDocSession('/pages/doc-b', { client })
    await flushMicrotasks()

    const ws = sockets[0]!
    ws.open()

    const seedA = makeTextUpdate('Doc A Content')
    const seedB = makeTextUpdate('Doc B Content')
    ws.receiveFrame({
      type: YJS_WIRE_MSG.SUBSCRIBED,
      docPath: '/pages/doc-a',
      writable: true,
      headSeq: 1,
      diffUpdate: seedA.update,
      serverStateVector: Y.encodeStateVector(seedA.doc),
    })
    ws.receiveFrame({
      type: YJS_WIRE_MSG.SUBSCRIBED,
      docPath: '/pages/doc-b',
      writable: true,
      headSeq: 1,
      diffUpdate: seedB.update,
      serverStateVector: Y.encodeStateVector(seedB.doc),
    })

    // 1. read-only error on doc-a
    ws.receiveFrame({
      type: YJS_WIRE_MSG.PERMISSION_ERROR,
      docPath: '/pages/doc-a',
      code: 'read-only',
      message: 'Viewer cannot edit',
    })
    assert.equal(docA.getStatus().status, 'read-only')
    assert.equal(docA.getStatus().writable, false)
    assert.equal(docA.getStatus().errorMessage, 'Viewer cannot edit')
    assert.equal(docA.ydoc.getText('content').toString(), 'Doc A Content')

    // Local edits after read-only are kept locally (non-destructive) and NOT pushed to server
    const sentBefore = ws.sentFrames.length
    docA.ydoc.getText('content').insert(13, ' (local note)')
    assert.equal(docA.ydoc.getText('content').toString(), 'Doc A Content (local note)')
    assert.equal(
      ws.sentFrames.slice(sentBefore).filter((f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE).length,
      0,
    )

    // 2. revoked error on doc-a preserves doc-a content and leaves doc-b completely unaffected
    ws.receiveFrame({
      type: YJS_WIRE_MSG.PERMISSION_ERROR,
      docPath: '/pages/doc-a',
      code: 'revoked',
      message: 'Access revoked',
    })
    assert.equal(docA.getStatus().status, 'revoked')
    assert.equal(docA.getStatus().writable, false)
    assert.equal(docA.ydoc.getText('content').toString(), 'Doc A Content (local note)')
    assert.equal(ws.closed, false)

    // doc-b continues syncing normally on the same multiplexed WS
    assert.equal(docB.getStatus().status, 'synced')
    const sentBeforeB = ws.sentFrames.length
    docB.ydoc.getText('content').insert(13, ' edited')
    const sentB = ws.sentFrames.slice(sentBeforeB).filter((f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE)
    assert.equal(sentB.length, 1)
    assert.equal(sentB[0]?.docPath, '/pages/doc-b')

    docA.release()
    docB.release()
    seedA.doc.destroy()
    seedB.doc.destroy()
  } finally {
    client.dispose()
  }
})

test('ORIGIN_UPDATE(agent) applies with explicit agent origin, fires onOriginUpdate without echo, and awareness syncs cleanly', async () => {
  const sockets: MockYjsWebSocket[] = []
  const client = new BiuYjsMultiplexClient({
    endpointKey: 'test-origin',
    resolveUrl: async () => 'ws://127.0.0.1:3141/ws/yjs',
    webSocketFactory: (url) => {
      const ws = new MockYjsWebSocket(url)
      sockets.push(ws)
      return ws
    },
  })

  try {
    const observedOrigins: unknown[] = []
    const callbackEvents: Array<{ docPath: string; origin: string }> = []
    const docPath = '/pages/agent-doc'

    const session = acquireYjsDocSession(docPath, {
      client,
      onOriginUpdate: (ev) => callbackEvents.push({ docPath: ev.docPath, origin: ev.origin }),
    })
    session.ydoc.on('update', (_u, origin) => observedOrigins.push(origin))

    await flushMicrotasks()
    const ws = sockets[0]!
    ws.open()
    ws.receiveFrame({
      type: YJS_WIRE_MSG.SUBSCRIBED,
      docPath,
      writable: true,
      headSeq: 1,
      diffUpdate: new Uint8Array([0, 0]),
      serverStateVector: Y.encodeStateVector(new Y.Doc()),
    })

    const sentBefore = ws.sentFrames.length
    const { doc: agentDoc, update: agentDelta } = makeTextUpdate('Written by Agent')
    ws.receiveFrame({
      type: YJS_WIRE_MSG.ORIGIN_UPDATE,
      docPath,
      origin: 'agent',
      update: agentDelta,
    })

    assert.equal(session.ydoc.getText('content').toString(), 'Written by Agent')
    assert.deepEqual(observedOrigins, ['agent'])
    assert.deepEqual(callbackEvents, [{ docPath, origin: 'agent' }])
    // Must not echo agent update back as SYNC_UPDATE or persist to local draft
    assert.equal(
      ws.sentFrames.slice(sentBefore).filter((f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE).length,
      0,
    )
    assert.deepEqual(await loadYjsDraftUpdates(docPath), [])

    // Awareness round-trip: remote awareness applied without echo; local awareness emits AWARENESS frame
    const remoteDoc = new Y.Doc()
    const remoteAwareness = new Awareness(remoteDoc)
    remoteAwareness.setLocalState({ user: { name: 'Bob', color: '#ef4444' } })
    const remotePayload = encodeAwarenessUpdate(remoteAwareness, [remoteDoc.clientID])

    const sentBeforeRemoteAw = ws.sentFrames.length
    ws.receiveFrame({
      type: YJS_WIRE_MSG.AWARENESS,
      docPath,
      payload: remotePayload,
    })
    assert.equal(session.awareness.getStates().get(remoteDoc.clientID)?.user?.name, 'Bob')
    assert.equal(
      ws.sentFrames.slice(sentBeforeRemoteAw).filter((f) => f.type === YJS_WIRE_MSG.AWARENESS).length,
      0,
    )

    session.awareness.setLocalStateField('user', { name: 'Alice', color: '#3b82f6' })
    const localAwFrames = ws.sentFrames
      .slice(sentBeforeRemoteAw)
      .filter((f) => f.type === YJS_WIRE_MSG.AWARENESS)
    assert.equal(localAwFrames.length, 1)

    remoteAwareness.destroy()
    remoteDoc.destroy()
    agentDoc.destroy()
    session.release()
  } finally {
    client.dispose()
  }
})

test('clean prefetch reload with DeleteSet does not emit redundant SYNC_UPDATE on SUBSCRIBED', async () => {
  const sockets: MockYjsWebSocket[] = []
  const client = new BiuYjsMultiplexClient({
    endpointKey: 'test-no-redundant-ds',
    resolveUrl: async () => 'ws://127.0.0.1:3141/ws/yjs',
    webSocketFactory: (url) => {
      const ws = new MockYjsWebSocket(url)
      sockets.push(ws)
      return ws
    },
  })

  try {
    const serverDoc = new Y.Doc()
    serverDoc.getText('content').insert(0, 'Hello old world')
    serverDoc.getText('content').delete(6, 4)
    const snapshotB64 = uint8ToBase64(Y.encodeStateAsUpdate(serverDoc))

    const docPath = '/pages/clean-prefetch'
    const session = acquireYjsDocSession(docPath, {
      client,
      initialYjsSnapshotBase64: snapshotB64,
    })

    await flushMicrotasks()
    const ws = sockets[0]!
    ws.open()
    ws.receiveFrame({
      type: YJS_WIRE_MSG.SUBSCRIBED,
      docPath,
      writable: true,
      headSeq: 3,
      diffUpdate: new Uint8Array([0, 0]),
      serverStateVector: Y.encodeStateVector(serverDoc),
    })

    assert.equal(
      ws.sentFrames.filter((f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE).length,
      0,
    )
    assert.equal(session.getStatus().status, 'synced')
    assert.equal(session.getStatus().hasUnsyncedDraft, false)

    serverDoc.destroy()
    session.release()
  } finally {
    client.dispose()
  }
})
