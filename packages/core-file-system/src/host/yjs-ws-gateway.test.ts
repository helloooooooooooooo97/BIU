import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { Context } from 'cordis'
import * as Y from 'yjs'
import * as account from '@biu/host-account'
import * as http from '@biu/host-http'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import type { RealtimeBusPort, RealtimeMessage } from '@biu/host-runtime/ports'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import {
  listEditorBlocksAsync,
  mutateEditorBlockAsync,
  writeEditorContentAsync,
} from '@biu/host-storage/editor-content'
import { reconcileEditorDocIntoYDoc, yDocToEditorDoc } from '@biu/host-storage/yjs-doc-codec'
import { YjsRoomManager } from '@biu/host-storage/yjs-room-manager'
import { appendYjsUpdateAsync, compactYjsDocAsync } from '@biu/host-storage/yjs-storage'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import type { EditorDoc } from '@biu/type-file-system/editor-doc'
import {
  YJS_WIRE_MSG,
  base64ToUint8,
  decodeYjsWireFrame,
  encodeYjsWireFrame,
  type YjsWireFrame,
} from '@biu/type-file-system/yjs-wire'
import { DatabaseService } from './index.ts'
import { registerDatabaseHttpRoutes } from './http-routes.ts'
import {
  createYjsWsGateway,
  revokeDocAccess,
  type YjsGatewaySocket,
} from './yjs-ws-gateway.ts'

const cleanupFns: Array<() => Promise<void> | void> = []

afterEach(async () => {
  let firstErr: unknown
  while (cleanupFns.length) {
    const fn = cleanupFns.pop()!
    try {
      await fn()
    } catch (err) {
      if (!firstErr) firstErr = err
    }
  }
  if (firstErr) throw firstErr
})

class MockWsSocket extends EventEmitter implements YjsGatewaySocket {
  readyState = 1
  readonly received: YjsWireFrame[] = []
  private readonly waiters: Array<{
    predicate: (frame: YjsWireFrame) => boolean
    resolve: (frame: YjsWireFrame) => void
  }> = []

  send(data: Uint8Array | Buffer | string): void {
    assert.equal(this.readyState, 1, 'attempted to send on non-open socket')
    const bytes =
      typeof data === 'string'
        ? Buffer.from(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    const frame = decodeYjsWireFrame(bytes)
    assert.ok(frame, 'server emitted invalid YjsWireFrame')
    this.received.push(frame)
    for (let i = 0; i < this.waiters.length; i += 1) {
      const waiter = this.waiters[i]!
      if (waiter.predicate(frame)) {
        this.waiters.splice(i, 1)
        waiter.resolve(frame)
        break
      }
    }
  }

  sendFromClient(frame: YjsWireFrame): void {
    assert.equal(this.readyState, 1, 'client socket is closed')
    this.emit('message', Buffer.from(encodeYjsWireFrame(frame)), true)
  }

  close(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.emit('close', 1000, Buffer.alloc(0))
  }

  waitForFrame(
    predicate: (frame: YjsWireFrame) => boolean,
    opts?: { fromIndex?: number; timeoutMs?: number },
  ): Promise<YjsWireFrame> {
    const startIdx = opts?.fromIndex ?? 0
    for (let i = startIdx; i < this.received.length; i += 1) {
      const existing = this.received[i]!
      if (predicate(existing)) return Promise.resolve(existing)
    }
    const timeoutMs = opts?.timeoutMs ?? 2_000
    return new Promise<YjsWireFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === wrappedResolve)
        if (idx >= 0) this.waiters.splice(idx, 1)
        reject(
          new Error(
            `Timed out waiting for YjsWireFrame after ${timeoutMs}ms (received ${this.received.length} frames)`,
          ),
        )
      }, timeoutMs)
      const wrappedResolve = (frame: YjsWireFrame) => {
        clearTimeout(timer)
        resolve(frame)
      }
      this.waiters.push({ predicate, resolve: wrappedResolve })
    })
  }
}

class InMemoryRealtimeBus implements RealtimeBusPort {
  readonly driver = 'memory-test'
  readonly isDistributed = true
  private readonly listeners = new Map<string, Set<(msg: RealtimeMessage<unknown>) => void>>()
  readonly published: Array<{ channel: string; payload: unknown }> = []

  constructor(readonly nodeId: string) {}

  publish<T = unknown>(channel: string, payload: T): void {
    this.published.push({ channel, payload })
    const subs = this.listeners.get(channel)
    if (!subs) return
    const msg: RealtimeMessage<T> = {
      channel,
      payload,
      originNodeId: this.nodeId,
      ts: Date.now(),
    }
    for (const fn of [...subs]) {
      fn(msg as RealtimeMessage<unknown>)
    }
  }

  subscribe<T = unknown>(channel: string, handler: (message: RealtimeMessage<T>) => void): () => void {
    let set = this.listeners.get(channel)
    if (!set) {
      set = new Set()
      this.listeners.set(channel, set)
    }
    const wrapped = handler as (msg: RealtimeMessage<unknown>) => void
    set.add(wrapped)
    return () => {
      set?.delete(wrapped)
      if (set && set.size === 0) this.listeners.delete(channel)
    }
  }

  issueWsTicket() {
    return { ticket: 't', exp: Date.now() + 60_000, workspaceId: 'ws' }
  }
  consumeWsTicket() {
    return null
  }
  checkRateLimit() {
    return { allowed: true, remaining: 100, retryAfterSec: 0 }
  }
  setEphemeral() {}
  getEphemeral() {
    return null
  }
  deleteEphemeral() {}
  acquireLock() {
    return true
  }
  releaseLock() {
    return true
  }
}

function makeParagraphDoc(blocks: Array<{ id: string; text: string }>): EditorDoc {
  return {
    type: 'doc',
    content: blocks.map((b) => ({
      type: 'paragraph',
      attrs: { blockId: b.id },
      content: [{ type: 'text', text: b.text }],
    })),
  }
}

function makeDocUpdate(ydoc: Y.Doc, nextDoc: EditorDoc): Uint8Array {
  const res = reconcileEditorDocIntoYDoc(ydoc, nextDoc, 'local')
  assert.ok(res.changed && res.update && res.update.byteLength > 0, 'expected non-empty Yjs delta')
  return res.update
}

function setupMemoryDb(opts?: { sqlitePath?: string; ctx?: Context }) {
  const ctx = opts?.ctx ?? new Context()
  const driver = new SqliteAsyncDriver({ path: opts?.sqlitePath ?? ':memory:' })
  const db = new DatabaseService(ctx).setSqlDriver(driver, { ownsDriver: true })
  const rows = new Map<string, DbRecord>()

  const pagesSpec: CollectionSpec = {
    id: 'pages',
    path: '/pages',
    label: '页面',
    records: { create: true, update: true, delete: true },
    schema: {
      contentField: 'notes',
      contentBackend: 'editorContent',
      labelField: 'title',
      columns: ['title'],
      fields: {
        title: { type: 'string', label: '标题', writable: true },
        notes: { type: 'file', label: '正文', writable: true },
      },
    },
    list: async () => [...rows.values()],
    get: async (id) => rows.get(id) ?? null,
    create: async (items) => {
      const out: DbRecord[] = []
      for (const item of items) {
        const id = String(item.id ?? `p${rows.size + 1}`)
        const rec: DbRecord = {
          id,
          title: String(item.title ?? '未命名'),
          notes: String(item.notes ?? ''),
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
        rows.set(id, rec)
        out.push(rec)
      }
      return out
    },
    update: async (id, patch) => {
      const cur = rows.get(id)
      if (!cur) throw new Error(`unknown page: ${id}`)
      const next = { ...cur, ...patch, updatedAt: Date.now() }
      rows.set(id, next)
      return next
    },
    remove: async (query) => {
      const ids = typeof query === 'string' ? [query] : (query?.ids ?? [])
      for (const id of ids) rows.delete(id)
      return ids
    },
  }

  db.register(pagesSpec)
  return { ctx, db, rows }
}

function extractParagraphTexts(doc: EditorDoc): string[] {
  return doc.content.map((node) =>
    (node.content ?? [])
      .map((child) => (typeof child.text === 'string' ? child.text : ''))
      .join(''),
  )
}

describe('Yjs multiplexed WebSocket gateway (/ws/yjs) & 0-RTT prefetch', () => {
  test('single WS connection multiplexes 2 distinct docs cleanly without cross-talk and handles UNSUBSCRIBE', async () => {
    const { ctx, db } = setupMemoryDb()
    const gateway = createYjsWsGateway({ ctx, db, tags: db.tags }, { projectDebounceMs: 25 })
    cleanupFns.push(async () => {
      gateway.dispose()
      await db.tags.dispose()
    })

    await db.create('/pages', [
      { id: 'doc-a', title: 'Doc A' },
      { id: 'doc-b', title: 'Doc B' },
    ])
    await writeEditorContentAsync(db.tags.ensureDriver(), '/pages', 'doc-a', '', {
      doc: makeParagraphDoc([{ id: 'blkA1111', text: 'Initial A' }]),
    })
    await writeEditorContentAsync(db.tags.ensureDriver(), '/pages', 'doc-b', '', {
      doc: makeParagraphDoc([{ id: 'blkB1111', text: 'Initial B' }]),
    })

    const sock1 = new MockWsSocket()
    const sock2 = new MockWsSocket()
    gateway.attachSocket(sock1, { accountId: 'u1', workspaceId: 'ws-1' })
    gateway.attachSocket(sock2, { accountId: 'u2', workspaceId: 'ws-1' })

    const doc1A = new Y.Doc({ gc: true })
    const doc1B = new Y.Doc({ gc: true })
    const doc2A = new Y.Doc({ gc: true })
    const doc2B = new Y.Doc({ gc: true })
    cleanupFns.push(() => {
      doc1A.destroy()
      doc1B.destroy()
      doc2A.destroy()
      doc2B.destroy()
    })

    // Single socket subscribes to both /pages/doc-a and /pages/doc-b
    sock1.sendFromClient({
      type: YJS_WIRE_MSG.SUBSCRIBE,
      docPath: '/pages/doc-a',
      stateVector: Y.encodeStateVector(doc1A),
    })
    sock1.sendFromClient({
      type: YJS_WIRE_MSG.SUBSCRIBE,
      docPath: '/pages/doc-b',
      stateVector: Y.encodeStateVector(doc1B),
    })
    sock2.sendFromClient({
      type: YJS_WIRE_MSG.SUBSCRIBE,
      docPath: '/pages/doc-a',
      stateVector: Y.encodeStateVector(doc2A),
    })
    sock2.sendFromClient({
      type: YJS_WIRE_MSG.SUBSCRIBE,
      docPath: '/pages/doc-b',
      stateVector: Y.encodeStateVector(doc2B),
    })

    const sub1A = (await sock1.waitForFrame(
      (f) => f.type === YJS_WIRE_MSG.SUBSCRIBED && f.docPath === '/pages/doc-a',
    )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SUBSCRIBED }>
    const sub1B = (await sock1.waitForFrame(
      (f) => f.type === YJS_WIRE_MSG.SUBSCRIBED && f.docPath === '/pages/doc-b',
    )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SUBSCRIBED }>
    const sub2A = (await sock2.waitForFrame(
      (f) => f.type === YJS_WIRE_MSG.SUBSCRIBED && f.docPath === '/pages/doc-a',
    )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SUBSCRIBED }>
    const sub2B = (await sock2.waitForFrame(
      (f) => f.type === YJS_WIRE_MSG.SUBSCRIBED && f.docPath === '/pages/doc-b',
    )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SUBSCRIBED }>

    assert.equal(sub1A.writable, true)
    assert.equal(sub1B.writable, true)
    Y.applyUpdate(doc1A, sub1A.diffUpdate)
    Y.applyUpdate(doc1B, sub1B.diffUpdate)
    Y.applyUpdate(doc2A, sub2A.diffUpdate)
    Y.applyUpdate(doc2B, sub2B.diffUpdate)

    assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(doc1A)), ['Initial A'])
    assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(doc1B)), ['Initial B'])

    // Edit doc-a on sock1 -> only doc-a updates on sock2; doc-b stays untouched
    const deltaA = makeDocUpdate(doc1A, makeParagraphDoc([{ id: 'blkA1111', text: 'Updated A' }]))
    const sock2Before = sock2.received.length
    const sock1Before = sock1.received.length
    sock1.sendFromClient({ type: YJS_WIRE_MSG.SYNC_UPDATE, docPath: '/pages/doc-a', update: deltaA })

    const ackA = (await sock1.waitForFrame(
      (f) => f.type === YJS_WIRE_MSG.SYNC_ACK && f.docPath === '/pages/doc-a',
      { fromIndex: sock1Before },
    )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SYNC_ACK }>
    assert.equal(ackA.headSeq, 1)

    const peerUpdateA = (await sock2.waitForFrame(
      (f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE && f.docPath === '/pages/doc-a',
      { fromIndex: sock2Before },
    )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SYNC_UPDATE }>
    Y.applyUpdate(doc2A, peerUpdateA.update)

    assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(doc2A)), ['Updated A'])
    assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(doc2B)), ['Initial B'])
    // Sender sock1 MUST NOT receive an echo SYNC_UPDATE for its own edit
    assert.equal(
      sock1.received.slice(sock1Before).some((f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE),
      false,
    )

    // Awareness on doc-b relays only on doc-b to sock2 (not echoed to sock1)
    const awarenessPayload = new Uint8Array([9, 8, 7, 6])
    const sock2BeforeAw = sock2.received.length
    sock1.sendFromClient({ type: YJS_WIRE_MSG.AWARENESS, docPath: '/pages/doc-b', payload: awarenessPayload })
    const awFrame = (await sock2.waitForFrame(
      (f) => f.type === YJS_WIRE_MSG.AWARENESS && f.docPath === '/pages/doc-b',
      { fromIndex: sock2BeforeAw },
    )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.AWARENESS }>
    assert.deepEqual([...awFrame.payload], [9, 8, 7, 6])

    // Unsubscribe sock2 from doc-a: further doc-a edits no longer arrive on sock2,
    // while doc-b continues working on the same multiplexed socket.
    sock2.sendFromClient({ type: YJS_WIRE_MSG.UNSUBSCRIBE, docPath: '/pages/doc-a' })
    const deltaA2 = makeDocUpdate(doc1A, makeParagraphDoc([{ id: 'blkA1111', text: 'Updated A2' }]))
    const deltaB2 = makeDocUpdate(doc1B, makeParagraphDoc([{ id: 'blkB1111', text: 'Updated B2' }]))
    const sock2BeforeUnsubCheck = sock2.received.length
    sock1.sendFromClient({ type: YJS_WIRE_MSG.SYNC_UPDATE, docPath: '/pages/doc-a', update: deltaA2 })
    sock1.sendFromClient({ type: YJS_WIRE_MSG.SYNC_UPDATE, docPath: '/pages/doc-b', update: deltaB2 })

    const peerUpdateB = (await sock2.waitForFrame(
      (f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE && f.docPath === '/pages/doc-b',
      { fromIndex: sock2BeforeUnsubCheck },
    )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SYNC_UPDATE }>
    Y.applyUpdate(doc2B, peerUpdateB.update)
    assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(doc2B)), ['Updated B2'])
    assert.equal(
      sock2.received
        .slice(sock2BeforeUnsubCheck)
        .some((f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE && f.docPath === '/pages/doc-a'),
      false,
    )
  })

  test('two writable clients sync bidirectionally, catch up after disconnect/offline edits, and debounce-project editor_blocks', async () => {
    const { ctx, db } = setupMemoryDb()
    const gateway = createYjsWsGateway({ ctx, db, tags: db.tags }, { projectDebounceMs: 30 })
    cleanupFns.push(async () => {
      gateway.dispose()
      await db.tags.dispose()
    })

    await db.create('/pages', { id: 'collab-1', title: 'Collab' })
    await writeEditorContentAsync(db.tags.ensureDriver(), '/pages', 'collab-1', '', {
      doc: makeParagraphDoc([{ id: 'blk11111', text: 'Seed line' }]),
    })

    const sockA = new MockWsSocket()
    const sockB1 = new MockWsSocket()
    gateway.attachSocket(sockA, { accountId: 'alice', workspaceId: 'ws-1' })
    gateway.attachSocket(sockB1, { accountId: 'bob', workspaceId: 'ws-1' })

    const docA = new Y.Doc({ gc: true })
    const docB = new Y.Doc({ gc: true })
    cleanupFns.push(() => {
      docA.destroy()
      docB.destroy()
    })

    sockA.sendFromClient({
      type: YJS_WIRE_MSG.SUBSCRIBE,
      docPath: '/pages/collab-1',
      stateVector: Y.encodeStateVector(docA),
    })
    sockB1.sendFromClient({
      type: YJS_WIRE_MSG.SUBSCRIBE,
      docPath: '/pages/collab-1',
      stateVector: Y.encodeStateVector(docB),
    })

    const subA = (await sockA.waitForFrame((f) => f.type === YJS_WIRE_MSG.SUBSCRIBED)) as Extract<
      YjsWireFrame,
      { type: typeof YJS_WIRE_MSG.SUBSCRIBED }
    >
    const subB1 = (await sockB1.waitForFrame((f) => f.type === YJS_WIRE_MSG.SUBSCRIBED)) as Extract<
      YjsWireFrame,
      { type: typeof YJS_WIRE_MSG.SUBSCRIBED }
    >
    Y.applyUpdate(docA, subA.diffUpdate)
    Y.applyUpdate(docB, subB1.diffUpdate)

    // Bidirectional live edit: B inserts a second paragraph -> A receives it
    const deltaB1 = makeDocUpdate(
      docB,
      makeParagraphDoc([
        { id: 'blk11111', text: 'Seed line' },
        { id: 'blk22222', text: 'Bob live paragraph' },
      ]),
    )
    const sockABefore = sockA.received.length
    sockB1.sendFromClient({ type: YJS_WIRE_MSG.SYNC_UPDATE, docPath: '/pages/collab-1', update: deltaB1 })
    const aRecv = (await sockA.waitForFrame((f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE, {
      fromIndex: sockABefore,
    })) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SYNC_UPDATE }>
    Y.applyUpdate(docA, aRecv.update)
    assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(docA)), ['Seed line', 'Bob live paragraph'])

    // Bob disconnects and edits offline while Alice keeps editing online
    sockB1.close()

    const deltaAOffline = makeDocUpdate(
      docA,
      makeParagraphDoc([
        { id: 'blk11111', text: 'Alice edited while Bob offline' },
        { id: 'blk22222', text: 'Bob live paragraph' },
      ]),
    )
    const sockABeforeAck = sockA.received.length
    sockA.sendFromClient({ type: YJS_WIRE_MSG.SYNC_UPDATE, docPath: '/pages/collab-1', update: deltaAOffline })
    await sockA.waitForFrame((f) => f.type === YJS_WIRE_MSG.SYNC_ACK, { fromIndex: sockABeforeAck })

    // Bob makes an offline edit on blk22222
    makeDocUpdate(
      docB,
      makeParagraphDoc([
        { id: 'blk11111', text: 'Seed line' },
        { id: 'blk22222', text: 'Bob offline edit' },
      ]),
    )

    // Bob reconnects on a new socket with his SyncStep1 stateVector
    const sockB2 = new MockWsSocket()
    gateway.attachSocket(sockB2, { accountId: 'bob', workspaceId: 'ws-1' })
    sockB2.sendFromClient({
      type: YJS_WIRE_MSG.SUBSCRIBE,
      docPath: '/pages/collab-1',
      stateVector: Y.encodeStateVector(docB),
    })

    const subB2 = (await sockB2.waitForFrame((f) => f.type === YJS_WIRE_MSG.SUBSCRIBED)) as Extract<
      YjsWireFrame,
      { type: typeof YJS_WIRE_MSG.SUBSCRIBED }
    >
    // Apply server SyncStep2 diff to Bob, and push Bob's missing diff using serverStateVector
    const bobMissingForServer = Y.encodeStateAsUpdate(docB, subB2.serverStateVector)
    Y.applyUpdate(docB, subB2.diffUpdate)
    const sockABeforeReconnectSync = sockA.received.length
    sockB2.sendFromClient({
      type: YJS_WIRE_MSG.SYNC_UPDATE,
      docPath: '/pages/collab-1',
      update: bobMissingForServer,
    })

    const aRecvOffline = (await sockA.waitForFrame((f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE, {
      fromIndex: sockABeforeReconnectSync,
    })) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SYNC_UPDATE }>
    Y.applyUpdate(docA, aRecvOffline.update)

    // Both clients converged identically with both Alice's and Bob's concurrent edits preserved
    const finalA = extractParagraphTexts(yDocToEditorDoc(docA))
    const finalB = extractParagraphTexts(yDocToEditorDoc(docB))
    assert.deepEqual(finalA, finalB)
    assert.deepEqual(finalA, ['Alice edited while Bob offline', 'Bob offline edit'])

    // Debounced projectRoom persists derived editor_blocks into SQLite
    await new Promise((r) => setTimeout(r, 80))
    const blocks = await listEditorBlocksAsync(db.tags.ensureDriver(), '/pages', 'collab-1')
    assert.deepEqual(
      blocks.map((b) =>
        b.content.map((child) => (typeof child.text === 'string' ? child.text : '')).join(''),
      ),
      ['Alice edited while Bob offline', 'Bob offline edit'],
    )
  })

  test('Invariant I9: read-only client receives live edits, but SYNC_UPDATE is dropped with PERMISSION_ERROR(read-only) without touching Room or SQLite; forbidden user gets PERMISSION_ERROR(forbidden)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-yjs-i9-'))
    cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }))

    const prevOnline = process.env.BIU_ONLINE
    process.env.BIU_ONLINE = '1'
    cleanupFns.push(() => {
      if (prevOnline === undefined) delete process.env.BIU_ONLINE
      else process.env.BIU_ONLINE = prevOnline
    })

    const ctx = new Context()
    const accountDriver = new SqliteAsyncDriver({ path: join(dir, 'account.sqlite') })
    await ctx.plugin(account, { sqlDriver: accountDriver })
    cleanupFns.push(async () => {
      await ctx.fiber.dispose()
      await accountDriver.close()
    })

    const accountSvc = ctx.get('account') as account.AccountService
    const alice = await accountSvc.store.registerAsync('Alice', Date.now(), 'pass1234', 'alice-i9@example.com')
    const viewer = await accountSvc.store.registerAsync('Viewer', Date.now(), 'pass1234', 'viewer-i9@example.com')
    const outsider = await accountSvc.store.registerAsync('Outsider', Date.now(), 'pass1234', 'outsider-i9@example.com')
    const ws = await accountSvc.store.createWorkspaceAsync(alice.id, 'Collab WS')
    await accountSvc.store.addMemberAsync(alice.id, ws.id, viewer.id)
    await accountSvc.store.addMemberAsync(alice.id, ws.id, outsider.id)

    const { db } = setupMemoryDb({ ctx })
    const gateway = createYjsWsGateway({ ctx, db, tags: db.tags }, { projectDebounceMs: 20 })
    cleanupFns.push(async () => {
      gateway.dispose()
      await db.tags.dispose()
    })

    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await db.create('/pages', { id: 'secret-doc', title: 'Secret' })
        await writeEditorContentAsync(db.tags.ensureDriver(), '/pages', 'secret-doc', '', {
          doc: makeParagraphDoc([{ id: 'blkSec11', text: 'Owner original' }]),
        })
      }),
    )

    // Make the page private, grant viewer read-only ('viewer') role, give outsider nothing
    await accountSvc.store.attachAsAsync(ws.id, '/pages', 'secret-doc', alice.id, { accessMode: 'private' })
    await runWithRequestWorkspace(ws.id, () =>
      accountSvc.store.shareWithAccountAsync(alice.id, '/pages', 'secret-doc', viewer.id, 'viewer'),
    )

    // 1. Outsider with no read permission -> PERMISSION_ERROR('forbidden')
    const outsiderSock = new MockWsSocket()
    gateway.attachSocket(outsiderSock, { accountId: outsider.id, workspaceId: ws.id })
    outsiderSock.sendFromClient({
      type: YJS_WIRE_MSG.SUBSCRIBE,
      docPath: '/pages/secret-doc',
      stateVector: new Uint8Array(0),
    })
    const forbidden = (await outsiderSock.waitForFrame(
      (f) => f.type === YJS_WIRE_MSG.PERMISSION_ERROR,
    )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.PERMISSION_ERROR }>
    assert.equal(forbidden.docPath, '/pages/secret-doc')
    assert.equal(forbidden.code, 'forbidden')

    // 2. Owner (Alice) & Read-only Viewer subscribe
    const aliceSock = new MockWsSocket()
    const viewerSock = new MockWsSocket()
    gateway.attachSocket(aliceSock, { accountId: alice.id, workspaceId: ws.id })
    gateway.attachSocket(viewerSock, { accountId: viewer.id, workspaceId: ws.id })

    const aliceDoc = new Y.Doc({ gc: true })
    const viewerDoc = new Y.Doc({ gc: true })
    cleanupFns.push(() => {
      aliceDoc.destroy()
      viewerDoc.destroy()
    })

    aliceSock.sendFromClient({
      type: YJS_WIRE_MSG.SUBSCRIBE,
      docPath: '/pages/secret-doc',
      stateVector: Y.encodeStateVector(aliceDoc),
    })
    viewerSock.sendFromClient({
      type: YJS_WIRE_MSG.SUBSCRIBE,
      docPath: '/pages/secret-doc',
      stateVector: Y.encodeStateVector(viewerDoc),
    })

    const subAlice = (await aliceSock.waitForFrame((f) => f.type === YJS_WIRE_MSG.SUBSCRIBED)) as Extract<
      YjsWireFrame,
      { type: typeof YJS_WIRE_MSG.SUBSCRIBED }
    >
    const subViewer = (await viewerSock.waitForFrame((f) => f.type === YJS_WIRE_MSG.SUBSCRIBED)) as Extract<
      YjsWireFrame,
      { type: typeof YJS_WIRE_MSG.SUBSCRIBED }
    >
    assert.equal(subAlice.writable, true)
    assert.equal(subViewer.writable, false)
    Y.applyUpdate(aliceDoc, subAlice.diffUpdate)
    Y.applyUpdate(viewerDoc, subViewer.diffUpdate)

    // 3. Alice edits -> Viewer receives live update
    const aliceDelta = makeDocUpdate(
      aliceDoc,
      makeParagraphDoc([{ id: 'blkSec11', text: 'Owner live typing' }]),
    )
    const viewerBefore = viewerSock.received.length
    aliceSock.sendFromClient({
      type: YJS_WIRE_MSG.SYNC_UPDATE,
      docPath: '/pages/secret-doc',
      update: aliceDelta,
    })
    const viewerRecv = (await viewerSock.waitForFrame((f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE, {
      fromIndex: viewerBefore,
    })) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SYNC_UPDATE }>
    Y.applyUpdate(viewerDoc, viewerRecv.update)
    assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(viewerDoc)), ['Owner live typing'])

    // Snapshot room & SQLite update count BEFORE malicious read-only write
    const driver = db.tags.ensureDriver()
    const roomBefore = gateway.roomManager.getRoomAsync(driver, '/pages', 'secret-doc')!
    const headSeqBefore = roomBefore.headSeq
    const countRowBefore = (await driver.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM editor_yjs_updates WHERE collection = ? AND record_id = ?',
      ['/pages', 'secret-doc'],
    ))!

    // 4. Read-only viewer crafts a malicious SYNC_UPDATE -> dropped with PERMISSION_ERROR('read-only')
    const forgedDoc = new Y.Doc({ gc: true })
    cleanupFns.push(() => forgedDoc.destroy())
    Y.applyUpdate(forgedDoc, Y.encodeStateAsUpdate(viewerDoc))
    const forgedDelta = makeDocUpdate(
      forgedDoc,
      makeParagraphDoc([{ id: 'blkSec11', text: 'MALICIOUS OVERWRITE' }]),
    )

    const viewerBeforeErr = viewerSock.received.length
    const aliceBeforeErr = aliceSock.received.length
    viewerSock.sendFromClient({
      type: YJS_WIRE_MSG.SYNC_UPDATE,
      docPath: '/pages/secret-doc',
      update: forgedDelta,
    })

    const roErr = (await viewerSock.waitForFrame((f) => f.type === YJS_WIRE_MSG.PERMISSION_ERROR, {
      fromIndex: viewerBeforeErr,
    })) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.PERMISSION_ERROR }>
    assert.equal(roErr.docPath, '/pages/secret-doc')
    assert.equal(roErr.code, 'read-only')

    // Room Y.Doc, headSeq, SQLite updates table, and Alice's socket are 100% untouched
    assert.equal(roomBefore.headSeq, headSeqBefore)
    assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(roomBefore.ydoc)), ['Owner live typing'])
    const countRowAfter = (await driver.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM editor_yjs_updates WHERE collection = ? AND record_id = ?',
      ['/pages', 'secret-doc'],
    ))!
    assert.equal(countRowAfter.cnt, countRowBefore.cnt)
    assert.equal(
      aliceSock.received.slice(aliceBeforeErr).some((f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE),
      false,
    )
  })

  test('revokeDocAccess downgrades only the revoked document session while preserving other multiplexed docs on the same WS', async () => {
    const { ctx, db } = setupMemoryDb()
    const gateway = createYjsWsGateway({ ctx, db, tags: db.tags }, { projectDebounceMs: 25 })
    cleanupFns.push(async () => {
      gateway.dispose()
      await db.tags.dispose()
    })

    await db.create('/pages', [
      { id: 'rev-1', title: 'Revoked Doc' },
      { id: 'keep-2', title: 'Kept Doc' },
    ])
    await writeEditorContentAsync(db.tags.ensureDriver(), '/pages', 'rev-1', '', {
      doc: makeParagraphDoc([{ id: 'blkR1111', text: 'Rev 1 initial' }]),
    })
    await writeEditorContentAsync(db.tags.ensureDriver(), '/pages', 'keep-2', '', {
      doc: makeParagraphDoc([{ id: 'blkK2222', text: 'Keep 2 initial' }]),
    })

    const bobSock = new MockWsSocket()
    const aliceSock = new MockWsSocket()
    gateway.attachSocket(bobSock, { accountId: 'bob', workspaceId: 'ws-1' })
    gateway.attachSocket(aliceSock, { accountId: 'alice', workspaceId: 'ws-1' })

    const bobDoc1 = new Y.Doc({ gc: true })
    const bobDoc2 = new Y.Doc({ gc: true })
    const aliceDoc1 = new Y.Doc({ gc: true })
    const aliceDoc2 = new Y.Doc({ gc: true })
    cleanupFns.push(() => {
      bobDoc1.destroy()
      bobDoc2.destroy()
      aliceDoc1.destroy()
      aliceDoc2.destroy()
    })

    for (const [sock, d1, d2] of [
      [bobSock, bobDoc1, bobDoc2],
      [aliceSock, aliceDoc1, aliceDoc2],
    ] as const) {
      sock.sendFromClient({ type: YJS_WIRE_MSG.SUBSCRIBE, docPath: '/pages/rev-1', stateVector: Y.encodeStateVector(d1) })
      sock.sendFromClient({ type: YJS_WIRE_MSG.SUBSCRIBE, docPath: '/pages/keep-2', stateVector: Y.encodeStateVector(d2) })
      const s1 = (await sock.waitForFrame(
        (f) => f.type === YJS_WIRE_MSG.SUBSCRIBED && f.docPath === '/pages/rev-1',
      )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SUBSCRIBED }>
      const s2 = (await sock.waitForFrame(
        (f) => f.type === YJS_WIRE_MSG.SUBSCRIBED && f.docPath === '/pages/keep-2',
      )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SUBSCRIBED }>
      Y.applyUpdate(d1, s1.diffUpdate)
      Y.applyUpdate(d2, s2.diffUpdate)
    }

    // Revoke ONLY bob's access to /pages/rev-1 via module-level revokeDocAccess
    const bobBefore = bobSock.received.length
    const aliceBefore = aliceSock.received.length
    const revokedCount = revokeDocAccess('/pages/rev-1', { accountId: 'bob' })
    assert.equal(revokedCount, 1)

    // Bob's WS connection MUST stay open!
    assert.equal(bobSock.readyState, 1)
    const revFrame = (await bobSock.waitForFrame(
      (f) => f.type === YJS_WIRE_MSG.PERMISSION_ERROR && f.docPath === '/pages/rev-1',
      { fromIndex: bobBefore },
    )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.PERMISSION_ERROR }>
    assert.equal(revFrame.code, 'revoked')

    // Alice was NOT revoked
    assert.equal(
      aliceSock.received.slice(aliceBefore).some((f) => f.type === YJS_WIRE_MSG.PERMISSION_ERROR),
      false,
    )

    // Bob's subsequent write to /pages/rev-1 is rejected with read-only and never touches Room
    const badDelta = makeDocUpdate(bobDoc1, makeParagraphDoc([{ id: 'blkR1111', text: 'After revoke write' }]))
    const bobBeforeReject = bobSock.received.length
    bobSock.sendFromClient({ type: YJS_WIRE_MSG.SYNC_UPDATE, docPath: '/pages/rev-1', update: badDelta })
    const rejectFrame = (await bobSock.waitForFrame(
      (f) => f.type === YJS_WIRE_MSG.PERMISSION_ERROR && f.docPath === '/pages/rev-1',
      { fromIndex: bobBeforeReject },
    )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.PERMISSION_ERROR }>
    assert.equal(rejectFrame.code, 'read-only')
    const room1 = gateway.roomManager.getRoomAsync(db.tags.ensureDriver(), '/pages', 'rev-1')!
    assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(room1.ydoc)), ['Rev 1 initial'])

    // Meanwhile /pages/keep-2 on Bob's SAME WS connection keeps syncing normally in both directions
    const bobKeepDelta = makeDocUpdate(bobDoc2, makeParagraphDoc([{ id: 'blkK2222', text: 'Keep 2 edited by Bob' }]))
    const aliceBeforeKeep = aliceSock.received.length
    const bobBeforeAck = bobSock.received.length
    bobSock.sendFromClient({ type: YJS_WIRE_MSG.SYNC_UPDATE, docPath: '/pages/keep-2', update: bobKeepDelta })

    await bobSock.waitForFrame(
      (f) => f.type === YJS_WIRE_MSG.SYNC_ACK && f.docPath === '/pages/keep-2',
      { fromIndex: bobBeforeAck },
    )
    const aliceRecvKeep = (await aliceSock.waitForFrame(
      (f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE && f.docPath === '/pages/keep-2',
      { fromIndex: aliceBeforeKeep },
    )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SYNC_UPDATE }>
    Y.applyUpdate(aliceDoc2, aliceRecvKeep.update)
    assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(aliceDoc2)), ['Keep 2 edited by Bob'])
  })

  test('Agent collaboration: mutateEditorBlock (origin=agent) pushes ORIGIN_UPDATE(docPath, agent, delta) to online WS clients', async () => {
    const { ctx, db } = setupMemoryDb()
    const gateway = createYjsWsGateway({ ctx, db, tags: db.tags }, { projectDebounceMs: 25 })
    cleanupFns.push(async () => {
      gateway.dispose()
      await db.tags.dispose()
    })

    await db.create('/pages', { id: 'agent-doc', title: 'Agent Doc' })
    await writeEditorContentAsync(db.tags.ensureDriver(), '/pages', 'agent-doc', '', {
      doc: makeParagraphDoc([{ id: 'blkAg111', text: 'Human intro' }]),
    })

    const sock = new MockWsSocket()
    gateway.attachSocket(sock, { accountId: 'alice', workspaceId: 'ws-1' })

    const clientDoc = new Y.Doc({ gc: true })
    cleanupFns.push(() => clientDoc.destroy())

    sock.sendFromClient({
      type: YJS_WIRE_MSG.SUBSCRIBE,
      docPath: '/pages/agent-doc',
      stateVector: Y.encodeStateVector(clientDoc),
    })
    const sub = (await sock.waitForFrame((f) => f.type === YJS_WIRE_MSG.SUBSCRIBED)) as Extract<
      YjsWireFrame,
      { type: typeof YJS_WIRE_MSG.SUBSCRIBED }
    >
    Y.applyUpdate(clientDoc, sub.diffUpdate)
    assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(clientDoc)), ['Human intro'])

    // Server-side Agent invokes mutateEditorBlock -> triggers ORIGIN_UPDATE('agent')
    const beforeAgent = sock.received.length
    await mutateEditorBlockAsync(db.tags.ensureDriver(), '/pages', 'agent-doc', {
      op: 'insert_block',
      afterBlockId: 'blkAg111',
      markdown: 'Agent inserted summary paragraph',
    })

    const originFrame = (await sock.waitForFrame(
      (f) => f.type === YJS_WIRE_MSG.ORIGIN_UPDATE && f.docPath === '/pages/agent-doc',
      { fromIndex: beforeAgent },
    )) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.ORIGIN_UPDATE }>

    assert.equal(originFrame.origin, 'agent')
    assert.ok(originFrame.update.byteLength > 0)
    Y.applyUpdate(clientDoc, originFrame.update, originFrame.origin)
    assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(clientDoc)), [
      'Human intro',
      'Agent inserted summary paragraph',
    ])
  })

  test('cross-instance RealtimeBusPort broadcast converges 2 gateway pods and relays awareness', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-yjs-bus-'))
    cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }))
    const sqlitePath = join(dir, 'shared.sqlite')

    const bus = new InMemoryRealtimeBus('shared-bus')

    const podA = setupMemoryDb({ sqlitePath })
    const podB = setupMemoryDb({ sqlitePath })

    await podA.db.create('/pages', { id: 'cross-1', title: 'Cross Pod' })
    await podB.db.create('/pages', { id: 'cross-1', title: 'Cross Pod' })
    await writeEditorContentAsync(podA.db.tags.ensureDriver(), '/pages', 'cross-1', '', {
      doc: makeParagraphDoc([{ id: 'blkX1111', text: 'Start on both pods' }]),
    })

    const gwA = createYjsWsGateway(
      { ctx: podA.ctx, db: podA.db, tags: podA.db.tags },
      { realtime: bus, roomManager: new YjsRoomManager(), projectDebounceMs: 25 },
    )
    const gwB = createYjsWsGateway(
      { ctx: podB.ctx, db: podB.db, tags: podB.db.tags },
      { realtime: bus, roomManager: new YjsRoomManager(), projectDebounceMs: 25 },
    )
    cleanupFns.push(async () => {
      gwA.dispose()
      gwB.dispose()
      await gwA.roomManager.disposeAsync()
      await gwB.roomManager.disposeAsync()
      await podA.db.tags.dispose()
      await podB.db.tags.dispose()
    })

    const sockA = new MockWsSocket()
    const sockB = new MockWsSocket()
    gwA.attachSocket(sockA, { accountId: 'alice', workspaceId: 'ws-shared' })
    gwB.attachSocket(sockB, { accountId: 'bob', workspaceId: 'ws-shared' })

    const docA = new Y.Doc({ gc: true })
    const docB = new Y.Doc({ gc: true })
    cleanupFns.push(() => {
      docA.destroy()
      docB.destroy()
    })

    sockA.sendFromClient({ type: YJS_WIRE_MSG.SUBSCRIBE, docPath: '/pages/cross-1', stateVector: Y.encodeStateVector(docA) })
    sockB.sendFromClient({ type: YJS_WIRE_MSG.SUBSCRIBE, docPath: '/pages/cross-1', stateVector: Y.encodeStateVector(docB) })
    const subA = (await sockA.waitForFrame((f) => f.type === YJS_WIRE_MSG.SUBSCRIBED)) as Extract<
      YjsWireFrame,
      { type: typeof YJS_WIRE_MSG.SUBSCRIBED }
    >
    const subB = (await sockB.waitForFrame((f) => f.type === YJS_WIRE_MSG.SUBSCRIBED)) as Extract<
      YjsWireFrame,
      { type: typeof YJS_WIRE_MSG.SUBSCRIBED }
    >
    Y.applyUpdate(docA, subA.diffUpdate)
    Y.applyUpdate(docB, subB.diffUpdate)

    // Client on Pod A edits -> Pod A publishes to `yjs:ws-shared:/pages/cross-1` -> Pod B applies via remote-bus and forwards to Client B
    const deltaFromA = makeDocUpdate(docA, makeParagraphDoc([{ id: 'blkX1111', text: 'Edited from Pod A' }]))
    const sockBBefore = sockB.received.length
    sockA.sendFromClient({ type: YJS_WIRE_MSG.SYNC_UPDATE, docPath: '/pages/cross-1', update: deltaFromA })

    const bRecv = (await sockB.waitForFrame((f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE, {
      fromIndex: sockBBefore,
    })) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SYNC_UPDATE }>
    Y.applyUpdate(docB, bRecv.update)
    assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(docB)), ['Edited from Pod A'])
    assert.ok(bus.published.some((p) => p.channel === 'yjs:ws-shared:/pages/cross-1'))

    // Now Client on Pod B edits -> converges back to Pod A and Client A
    const deltaFromB = makeDocUpdate(
      docB,
      makeParagraphDoc([
        { id: 'blkX1111', text: 'Edited from Pod A' },
        { id: 'blkX2222', text: 'Reply from Pod B' },
      ]),
    )
    const sockABefore = sockA.received.length
    sockB.sendFromClient({ type: YJS_WIRE_MSG.SYNC_UPDATE, docPath: '/pages/cross-1', update: deltaFromB })

    const aRecv = (await sockA.waitForFrame((f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE, {
      fromIndex: sockABefore,
    })) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.SYNC_UPDATE }>
    Y.applyUpdate(docA, aRecv.update)
    assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(docA)), [
      'Edited from Pod A',
      'Reply from Pod B',
    ])

    // Awareness also crosses pods
    const sockBBeforeAw = sockB.received.length
    sockA.sendFromClient({ type: YJS_WIRE_MSG.AWARENESS, docPath: '/pages/cross-1', payload: new Uint8Array([42, 43]) })
    const awB = (await sockB.waitForFrame((f) => f.type === YJS_WIRE_MSG.AWARENESS, {
      fromIndex: sockBBeforeAw,
    })) as Extract<YjsWireFrame, { type: typeof YJS_WIRE_MSG.AWARENESS }>
    assert.deepEqual([...awB.payload], [42, 43])
  })

  test('GET /api/db/content?includeYjs=1 returns valid base64 yjsSnapshot decodable by Y.applyUpdate & mounts /ws/yjs on ctx.http', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-yjs-http-'))
    cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }))
    const publicDir = join(dir, 'public')
    mkdirSync(publicDir, { recursive: true })
    writeFileSync(join(publicDir, 'index.html'), '<html></html>')

    const ctx = new Context()
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir, sharePort: 0 })
    cleanupFns.push(() => ctx.fiber.dispose())
    const port = await ready
    const origin = `http://127.0.0.1:${port}`

    const { db } = setupMemoryDb({ ctx })
    cleanupFns.push(() => db.tags.dispose())

    registerDatabaseHttpRoutes(ctx, db, {
      savedViews: {} as never,
      shares: db.shares,
      tags: db.tags,
      assets: db.assets,
      activeDataLocation: () => 'device',
    })

    await db.create('/pages', { id: 'prefetch-1', title: 'Prefetch Page' })
    const originalDoc = makeParagraphDoc([
      { id: 'blkPre11', text: 'Zero RTT paragraph one' },
      { id: 'blkPre22', text: 'Zero RTT paragraph two' },
    ])
    await writeEditorContentAsync(db.tags.ensureDriver(), '/pages', 'prefetch-1', '', { doc: originalDoc })

    // Without includeYjs=1 -> no yjsSnapshot field
    const plainRes = await fetch(`${origin}/api/db/content?path=/pages/prefetch-1`)
    assert.equal(plainRes.status, 200)
    const plainJson = (await plainRes.json()) as Record<string, unknown>
    assert.equal('yjsSnapshot' in plainJson, false)

    // With includeYjs=1 -> returns valid base64 yjsSnapshot + yjsHeadSeq
    const res = await fetch(`${origin}/api/db/content?path=/pages/prefetch-1&includeYjs=1`)
    assert.equal(res.status, 200)
    const body = (await res.json()) as {
      path: string
      yjsSnapshot?: string
      yjsHeadSeq?: number
    }
    assert.equal(body.path, '/pages/prefetch-1')
    assert.equal(typeof body.yjsSnapshot, 'string')
    assert.ok(body.yjsSnapshot && body.yjsSnapshot.length > 0)
    assert.equal(typeof body.yjsHeadSeq, 'number')

    const bytes = base64ToUint8(body.yjsSnapshot!)
    assert.ok(bytes && bytes.byteLength > 0)
    const hydrated = new Y.Doc({ gc: true })
    cleanupFns.push(() => hydrated.destroy())
    Y.applyUpdate(hydrated, bytes)
    assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(hydrated)), [
      'Zero RTT paragraph one',
      'Zero RTT paragraph two',
    ])

    // Also works combined with includeBody=0
    const compactRes = await fetch(`${origin}/api/db/content?path=/pages/prefetch-1&includeBody=0&includeYjs=1`)
    assert.equal(compactRes.status, 200)
    const compactJson = (await compactRes.json()) as Record<string, unknown>
    assert.equal('value' in compactJson, false)
    assert.equal(typeof compactJson.yjsSnapshot, 'string')
    assert.equal(typeof compactJson.yjsHeadSeq, 'number')

    // Real WebSocket test: immediate SUBSCRIBE in ws.onopen must NOT be dropped during async auth,
    // and two real WebSockets must sync updates + replay late-joiner awareness + clear cursor on close.
    const { WebSocket: RealWebSocket } = await import('ws')
    const { encodeYjsWireFrame, decodeYjsWireFrame, extractAwarenessClientClocks } = await import(
      '@biu/type-file-system/yjs-wire'
    )
    const wsUrl = `ws://127.0.0.1:${port}/ws/yjs`
    const openWsClient = (url: string) =>
      new Promise<{
        ws: InstanceType<typeof RealWebSocket>
        frames: YjsWireFrame[]
        waitFor: (pred: (f: YjsWireFrame) => boolean, from?: number) => Promise<YjsWireFrame>
      }>((resolve, reject) => {
        const ws = new RealWebSocket(url)
        const frames: YjsWireFrame[] = []
        const waiters: Array<{ from: number; pred: (f: YjsWireFrame) => boolean; resolve: (f: YjsWireFrame) => void }> = []
        ws.on('message', (raw) => {
          const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer)
          const frame = decodeYjsWireFrame(bytes)
          if (!frame) return
          const idx = frames.length
          frames.push(frame)
          for (let i = waiters.length - 1; i >= 0; i -= 1) {
            const w = waiters[i]!
            if (idx >= w.from && w.pred(frame)) {
              waiters.splice(i, 1)
              w.resolve(frame)
            }
          }
        })
        ws.once('open', () => {
          // Immediately send SUBSCRIBE on open without waiting
          ws.send(
            encodeYjsWireFrame({
              type: YJS_WIRE_MSG.SUBSCRIBE,
              docPath: '/pages/prefetch-1',
              stateVector: new Uint8Array(0),
            }),
          )
          resolve({
            ws,
            frames,
            waitFor: (pred, from = 0) => {
              for (let i = from; i < frames.length; i += 1) {
                if (pred(frames[i]!)) return Promise.resolve(frames[i]!)
              }
              return new Promise((res, rej) => {
                const timer = setTimeout(() => rej(new Error('Timed out waiting for WS frame')), 3000)
                waiters.push({
                  from,
                  pred,
                  resolve: (f) => {
                    clearTimeout(timer)
                    res(f)
                  },
                })
              })
            },
          })
        })
        ws.once('error', reject)
      })

    const clientA = await openWsClient(wsUrl)
    cleanupFns.push(() => clientA.ws.close())
    const subA = (await clientA.waitFor((f) => f.type === YJS_WIRE_MSG.SUBSCRIBED)) as Extract<
      YjsWireFrame,
      { type: typeof YJS_WIRE_MSG.SUBSCRIBED }
    >
    assert.equal(subA.writable, true)

    // Client A sends a standard y-protocols awareness frame (clientId=1001, clock=1, user Alice)
    const { encodeAwarenessUpdate, Awareness } = await import('y-protocols/awareness')
    const awDocA = new Y.Doc({ gc: true })
    cleanupFns.push(() => awDocA.destroy())
    const awA = new Awareness(awDocA)
    cleanupFns.push(() => awA.destroy())
    awA.setLocalState({ user: { name: 'Alice', color: '#2563eb' } })
    const awBytesA = encodeAwarenessUpdate(awA, [awDocA.clientID])
    clientA.ws.send(
      encodeYjsWireFrame({
        type: YJS_WIRE_MSG.AWARENESS,
        docPath: '/pages/prefetch-1',
        payload: awBytesA,
      }),
    )

    // Wait briefly so server caches Client A's awareness, then Client B joins late
    await new Promise((r) => setTimeout(r, 40))
    const clientB = await openWsClient(wsUrl)
    cleanupFns.push(() => clientB.ws.close())
    await clientB.waitFor((f) => f.type === YJS_WIRE_MSG.SUBSCRIBED)

    // Client B MUST immediately receive Client A's cached awareness without Client A sending again!
    const replayedAw = (await clientB.waitFor((f) => f.type === YJS_WIRE_MSG.AWARENESS)) as Extract<
      YjsWireFrame,
      { type: typeof YJS_WIRE_MSG.AWARENESS }
    >
    const replayedEntries = extractAwarenessClientClocks(replayedAw.payload)
    assert.ok(replayedEntries.some((e) => e.clientId === awDocA.clientID && !e.removed))

    // When Client A disconnects abruptly, Client B MUST immediately receive an awareness removal update!
    const bCountBeforeClose = clientB.frames.length
    clientA.ws.close()
    const removeAw = (await clientB.waitFor((f) => f.type === YJS_WIRE_MSG.AWARENESS, bCountBeforeClose)) as Extract<
      YjsWireFrame,
      { type: typeof YJS_WIRE_MSG.AWARENESS }
    >
    const removedEntries = extractAwarenessClientClocks(removeAw.payload)
    assert.ok(removedEntries.some((e) => e.clientId === awDocA.clientID && e.removed === true))
  })

  test('HttpWsHub registerWsPath buffers immediate SUBSCRIBE sent during async wsTicket auth (no dropped frame)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-yjs-async-auth-'))
    cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }))
    const publicDir = join(dir, 'public')
    mkdirSync(publicDir, { recursive: true })
    writeFileSync(join(publicDir, 'index.html'), '<html></html>')

    const ctx = new Context()
    // Simulate a slow Redis/cloud consumeWsTicket taking 50ms during WS handshake auth
    ctx.provide('realtime' as never)
    ctx.set('realtime' as never, {
      publish: async () => undefined,
      subscribe: () => () => undefined,
      consumeWsTicket: async (ticket: string) => {
        await new Promise((r) => setTimeout(r, 50))
        if (ticket === 'slow-valid-ticket') {
          return { accountId: 'acc-1', workspaceId: 'ws-1', sessionToken: '' }
        }
        return null
      },
    } as never)

    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir, sharePort: 0 })
    cleanupFns.push(() => ctx.fiber.dispose())
    const port = await ready

    const { db } = setupMemoryDb({ ctx })
    cleanupFns.push(() => db.tags.dispose())

    registerDatabaseHttpRoutes(ctx, db, {
      savedViews: {} as never,
      shares: db.shares,
      tags: db.tags,
      assets: db.assets,
      activeDataLocation: () => 'device',
    })

    await db.create('/pages', { id: 'async-auth-1', title: 'Async Auth Page' })
    await writeEditorContentAsync(db.tags.ensureDriver(), '/pages', 'async-auth-1', '', {
      doc: makeParagraphDoc([{ id: 'blkAsync1', text: 'Synced through slow wsTicket auth' }]),
    })

    const { WebSocket: RealWebSocket } = await import('ws')
    const { encodeYjsWireFrame, decodeYjsWireFrame } = await import('@biu/type-file-system/yjs-wire')

    const subscribedFrame = await new Promise<YjsWireFrame>((resolve, reject) => {
      const ws = new RealWebSocket(`ws://127.0.0.1:${port}/ws/yjs?workspaceId=ws-1&wsTicket=slow-valid-ticket`)
      cleanupFns.push(() => ws.close())
      const timer = setTimeout(() => reject(new Error('Timed out waiting for SUBSCRIBED after async wsTicket')), 3000)
      ws.once('open', () => {
        // Send SUBSCRIBE immediately on tick 0 (50ms BEFORE consumeWsTicket resolves!)
        ws.send(
          encodeYjsWireFrame({
            type: YJS_WIRE_MSG.SUBSCRIBE,
            docPath: '/pages/async-auth-1',
            stateVector: new Uint8Array(0),
          }),
        )
      })
      ws.on('message', (raw) => {
        const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer)
        const frame = decodeYjsWireFrame(bytes)
        if (frame?.type === YJS_WIRE_MSG.SUBSCRIBED) {
          clearTimeout(timer)
          resolve(frame)
        }
      })
      ws.once('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })

    assert.equal(subscribedFrame.type, YJS_WIRE_MSG.SUBSCRIBED)
    if (subscribedFrame.type === YJS_WIRE_MSG.SUBSCRIBED) {
      assert.equal(subscribedFrame.writable, true)
      const hydrated = new Y.Doc({ gc: true })
      cleanupFns.push(() => hydrated.destroy())
      Y.applyUpdate(hydrated, subscribedFrame.diffUpdate)
      assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(hydrated)), ['Synced through slow wsTicket auth'])
    }
  })

  test('live authorization.onInvalidate downgrades write access to read-only and revokes read access on active Yjs subscriptions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-yjs-live-authz-'))
    cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }))
    const sqlitePath = join(dir, 'biu.sqlite')

    const ctx = new Context()
    const accountDriver = new SqliteAsyncDriver({ path: sqlitePath })
    await ctx.plugin(account, { sqlDriver: accountDriver })
    cleanupFns.push(async () => {
      await ctx.fiber.dispose()
      await accountDriver.close()
    })

    const { db } = setupMemoryDb({ ctx, sqlitePath })
    cleanupFns.push(() => db.tags.dispose())

    const store = ctx.account.store
    const ada = await store.registerAsync('Ada', 100, 'secret123', 'ada-yjs@example.com')
    const bob = await store.registerAsync('Bob', 101, 'secret123', 'bob-yjs@example.com')
    const ws = await store.createWorkspaceAsync(ada.id, 'Yjs Live Authz WS', 102)
    await store.addMemberAsync(ada.id, ws.id, bob.id, 103)

    const asAda = <T>(fn: () => T) => runWithAccount(ada.id, () => runWithRequestWorkspace(ws.id, fn))
    await asAda(async () => {
      await db.create('/pages', { id: 'live-perm-doc', title: 'Live Perm Doc' })
      await store.setRecordAccessModeAsync(ada.id, '/pages', 'live-perm-doc', 'private')
      await store.shareWithAccountAsync(ada.id, '/pages', 'live-perm-doc', bob.id, 'editor')
    })

    await writeEditorContentAsync(db.tags.ensureDriver(), '/pages', 'live-perm-doc', '', {
      doc: makeParagraphDoc([{ id: 'blkPerm1', text: 'Initial shared text' }]),
    })

    const gateway = createYjsWsGateway({ ctx, db, tags: db.tags }, { mountHttpWs: false, projectDebounceMs: 20 })
    cleanupFns.push(() => gateway.dispose())

    const bobSock = new MockWsSocket()
    gateway.attachSocket(bobSock, { accountId: bob.id, workspaceId: ws.id })
    bobSock.sendFromClient({
      type: YJS_WIRE_MSG.SUBSCRIBE,
      docPath: '/pages/live-perm-doc',
      stateVector: new Uint8Array(0),
    })

    const subFrame = await bobSock.waitForFrame((f) => f.type === YJS_WIRE_MSG.SUBSCRIBED)
    assert.equal(subFrame.type, YJS_WIRE_MSG.SUBSCRIBED)
    if (subFrame.type !== YJS_WIRE_MSG.SUBSCRIBED) return
    assert.equal(subFrame.writable, true)

    const bobDoc = new Y.Doc({ gc: true })
    cleanupFns.push(() => bobDoc.destroy())
    Y.applyUpdate(bobDoc, subFrame.diffUpdate)

    // 1. Downgrade Bob from editor -> viewer: active subscription immediately receives read-only PERMISSION_ERROR
    const beforeDowngradeIdx = bobSock.received.length
    await asAda(() => store.shareWithAccountAsync(ada.id, '/pages', 'live-perm-doc', bob.id, 'viewer'))
    const roErr = await bobSock.waitForFrame(
      (f) => f.type === YJS_WIRE_MSG.PERMISSION_ERROR && f.code === 'read-only',
      { fromIndex: beforeDowngradeIdx },
    )
    assert.equal(roErr.type, YJS_WIRE_MSG.PERMISSION_ERROR)

    // Subsequent SYNC_UPDATE from Bob must be rejected as read-only and never reach SQLite
    const beforeWriteIdx = bobSock.received.length
    const rogueUpdate = makeDocUpdate(bobDoc, makeParagraphDoc([{ id: 'blkPerm1', text: 'Unauthorized edit' }]))
    bobSock.sendFromClient({
      type: YJS_WIRE_MSG.SYNC_UPDATE,
      docPath: '/pages/live-perm-doc',
      update: rogueUpdate,
    })
    const writeRejected = await bobSock.waitForFrame(
      (f) => f.type === YJS_WIRE_MSG.PERMISSION_ERROR && f.code === 'read-only',
      { fromIndex: beforeWriteIdx },
    )
    assert.equal(writeRejected.type, YJS_WIRE_MSG.PERMISSION_ERROR)

    // 2. Revoke Bob's grant completely: active subscription receives 'revoked' PERMISSION_ERROR
    const beforeRevokeIdx = bobSock.received.length
    await asAda(() => store.revokeRecordGrantAsync(ada.id, '/pages', 'live-perm-doc', 'account', bob.id))
    const revokedErr = await bobSock.waitForFrame(
      (f) => f.type === YJS_WIRE_MSG.PERMISSION_ERROR && f.code === 'revoked',
      { fromIndex: beforeRevokeIdx },
    )
    assert.equal(revokedErr.type, YJS_WIRE_MSG.PERMISSION_ERROR)
  })

  test('handleSubscribe catches up cached idle YjsRoom when another pod wrote newer updates (incremental and compacted)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-yjs-stale-room-'))
    cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }))
    const sqlitePath = join(dir, 'shared.sqlite')

    const bus = new InMemoryRealtimeBus('pod-a')
    const { ctx, db } = setupMemoryDb({ sqlitePath })
    cleanupFns.push(() => db.tags.dispose())

    await db.create('/pages', { id: 'stale-room-doc', title: 'Stale Room Doc' })
    const ws1Driver = db.tags.driverFor('ws-1')!
    await writeEditorContentAsync(ws1Driver, '/pages', 'stale-room-doc', '', {
      doc: makeParagraphDoc([{ id: 'blkStale1', text: 'Version 1 on Pod A' }]),
    })

    const gatewayA = createYjsWsGateway(
      { ctx, db, tags: db.tags },
      { mountHttpWs: false, realtime: bus, projectDebounceMs: 20 },
    )
    cleanupFns.push(() => gatewayA.dispose())

    // Client 1 subscribes on Pod A (caches YjsRoom in Pod A's roomManager), then disconnects
    // so cleanupDocChannelIfEmpty unsubscribes Pod A from Redis while the room stays cached.
    const client1 = new MockWsSocket()
    gatewayA.attachSocket(client1, { accountId: 'acc-1', workspaceId: 'ws-1' })
    client1.sendFromClient({
      type: YJS_WIRE_MSG.SUBSCRIBE,
      docPath: '/pages/stale-room-doc',
      stateVector: new Uint8Array(0),
    })
    const sub1 = await client1.waitForFrame((f) => f.type === YJS_WIRE_MSG.SUBSCRIBED)
    assert.equal(sub1.type, YJS_WIRE_MSG.SUBSCRIBED)
    if (sub1.type !== YJS_WIRE_MSG.SUBSCRIBED) return
    const initialHeadSeq = sub1.headSeq

    const remoteDoc = new Y.Doc({ gc: true })
    cleanupFns.push(() => remoteDoc.destroy())
    Y.applyUpdate(remoteDoc, sub1.diffUpdate)

    // Disconnect Client 1 -> Pod A drops Redis channel subscription, room stays cached in roomManager!
    client1.close()
    assert.equal(gatewayA.roomManager.hasRoomAsync(ws1Driver, '/pages', 'stale-room-doc'), true)

    // Simulate Pod B persisting update #2 directly to shared SQLite while Pod A is unsubscribed
    const podBUpdate1 = makeDocUpdate(
      remoteDoc,
      makeParagraphDoc([{ id: 'blkStale1', text: 'Version 2 from Pod B' }]),
    )
    const persisted1 = await appendYjsUpdateAsync(ws1Driver, '/pages', 'stale-room-doc', podBUpdate1, 'pod-b')
    assert.ok(persisted1.headSeq > initialHeadSeq)

    // Client 2 subscribes on Pod A -> must catch up incremental update from SQLite before SUBSCRIBED
    const client2 = new MockWsSocket()
    gatewayA.attachSocket(client2, { accountId: 'acc-2', workspaceId: 'ws-1' })
    client2.sendFromClient({
      type: YJS_WIRE_MSG.SUBSCRIBE,
      docPath: '/pages/stale-room-doc',
      stateVector: new Uint8Array(0),
    })
    const sub2 = await client2.waitForFrame((f) => f.type === YJS_WIRE_MSG.SUBSCRIBED)
    assert.equal(sub2.type, YJS_WIRE_MSG.SUBSCRIBED)
    if (sub2.type !== YJS_WIRE_MSG.SUBSCRIBED) return
    assert.equal(sub2.headSeq, persisted1.headSeq)
    const client2Doc = new Y.Doc({ gc: true })
    cleanupFns.push(() => client2Doc.destroy())
    Y.applyUpdate(client2Doc, sub2.diffUpdate)
    assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(client2Doc)), ['Version 2 from Pod B'])

    // Now test compacted catch-up: disconnect Client 2, Pod B appends update #3 AND compacts snapshot
    client2.close()
    const podBUpdate2 = makeDocUpdate(
      remoteDoc,
      makeParagraphDoc([{ id: 'blkStale1', text: 'Version 3 compacted by Pod B' }]),
    )
    const persisted2 = await appendYjsUpdateAsync(ws1Driver, '/pages', 'stale-room-doc', podBUpdate2, 'pod-b')
    const compacted = await compactYjsDocAsync(ws1Driver, '/pages', 'stale-room-doc', { minUpdates: 1 })
    assert.equal(compacted.compacted, true)

    const client3 = new MockWsSocket()
    gatewayA.attachSocket(client3, { accountId: 'acc-3', workspaceId: 'ws-1' })
    client3.sendFromClient({
      type: YJS_WIRE_MSG.SUBSCRIBE,
      docPath: '/pages/stale-room-doc',
      stateVector: new Uint8Array(0),
    })
    const sub3 = await client3.waitForFrame((f) => f.type === YJS_WIRE_MSG.SUBSCRIBED)
    assert.equal(sub3.type, YJS_WIRE_MSG.SUBSCRIBED)
    if (sub3.type !== YJS_WIRE_MSG.SUBSCRIBED) return
    assert.equal(sub3.headSeq, persisted2.headSeq)
    const client3Doc = new Y.Doc({ gc: true })
    cleanupFns.push(() => client3Doc.destroy())
    Y.applyUpdate(client3Doc, sub3.diffUpdate)
    assert.deepEqual(extractParagraphTexts(yDocToEditorDoc(client3Doc)), ['Version 3 compacted by Pod B'])
  })
})
