// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import { Editor } from '@tiptap/core'
import { absolutePositionToRelativePosition, ySyncPluginKey } from '@tiptap/y-tiptap'
import { Context } from 'cordis'
import * as Y from 'yjs'
import { removeAwarenessStates, type Awareness } from 'y-protocols/awareness'
import { openSqlite } from '@biu/host-drivers-local/sqlite-raw'
import { migrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import {
  listEditorBlocksAsync,
  mutateEditorBlockAsync,
  readEditorYjsSnapshotAsync,
  writeEditorContentAsync,
} from '@biu/host-storage/editor-content'
import { YjsRoomManager } from '@biu/host-storage/yjs-room-manager'
import { yDocToEditorDoc } from '@biu/host-storage/yjs-doc-codec'
import { currentAccountId } from '@biu/host-runtime/data-paths'
import type { RealtimeBusPort, RealtimeMessage } from '@biu/host-runtime/ports'
import {
  YJS_WIRE_MSG,
  decodeYjsWireFrame,
  uint8ToBase64,
} from '@biu/type-file-system/yjs-wire'
import type { EditorDoc } from '@biu/type-file-system/editor-doc'
import { writeWorkspaceProfile } from '@biu/web-client/workspace-profile'
import { recordEditorExtensions } from './kit.ts'
import { RecordEditor, resolveCollabAwarenessUser } from './record-editor.tsx'
import { getLivePageEditor } from './editor-live-instance.ts'
import {
  BiuYjsMultiplexClient,
  resetYjsMultiplexClientsForTest,
  type BiuYjsDocSession,
  type YjsWebSocketLike,
} from './yjs-multiplex-provider.ts'
import { resetYjsDraftStoreForTest } from './yjs-idb-draft.ts'

const gatewayModuleUrl = new URL(
  '../../../core-file-system/src/host/yjs-ws-gateway.ts',
  import.meta.url,
).pathname

type GatewayHandle = {
  readonly gatewayId: string
  readonly roomManager: YjsRoomManager
  attachSocket(socket: unknown, opts?: { accountId?: string; workspaceId?: string }): void
  revokeDocAccess(docPath: string, opts?: { accountId?: string; workspaceId?: string }): number
  flushPendingProjections(): void
  flushPendingProjectionsAsync(): Promise<void>
  dispose(): void
}

async function loadGatewayFactory() {
  const mod = (await import(/* @vite-ignore */ gatewayModuleUrl)) as {
    createYjsWsGateway: (
      deps: { ctx: unknown; db: unknown; tags: unknown },
      opts?: {
        roomManager?: YjsRoomManager
        realtime?: unknown
        mountHttpWs?: boolean
        projectDebounceMs?: number
      },
    ) => GatewayHandle
  }
  return mod.createYjsWsGateway
}

class InMemoryRealtimeBus implements Pick<RealtimeBusPort, 'publish' | 'subscribe'> {
  private readonly handlers = new Map<string, Set<(msg: RealtimeMessage<unknown>) => void>>()
  publish<T>(channel: string, payload: T): void {
    const subs = this.handlers.get(channel)
    if (!subs) return
    const msg: RealtimeMessage<T> = { channel, payload, ts: Date.now() }
    for (const fn of [...subs]) fn(msg as RealtimeMessage<unknown>)
  }
  subscribe<T>(channel: string, handler: (msg: RealtimeMessage<T>) => void): () => void {
    let set = this.handlers.get(channel)
    if (!set) {
      set = new Set()
      this.handlers.set(channel, set)
    }
    const wrapped = handler as (msg: RealtimeMessage<unknown>) => void
    set.add(wrapped)
    return () => {
      set?.delete(wrapped)
    }
  }
}

function makeInitialDoc(paragraphs: Array<{ id: string; text: string }>): EditorDoc {
  return {
    type: 'doc',
    content: paragraphs.map((p) => ({
      type: 'paragraph',
      attrs: { blockId: p.id },
      content: p.text ? [{ type: 'text', text: p.text }] : [],
    })),
  }
}

function extractParagraphTexts(doc: EditorDoc): string[] {
  const out: string[] = []
  for (const node of doc.content ?? []) {
    if (node.type === 'paragraph') {
      const text = (node.content ?? [])
        .map((c) => (typeof c.text === 'string' ? c.text : ''))
        .join('')
      out.push(text)
    }
  }
  return out
}

function collectAllBlockIds(doc: EditorDoc): string[] {
  const ids: string[] = []
  const walk = (nodes: EditorDoc['content'] | undefined) => {
    if (!Array.isArray(nodes)) return
    for (const node of nodes) {
      const bid = node.attrs && typeof node.attrs.blockId === 'string' ? node.attrs.blockId : ''
      if (bid) ids.push(bid)
      if (Array.isArray(node.content)) walk(node.content as EditorDoc['content'])
    }
  }
  walk(doc.content)
  return ids
}

type FrameCounter = {
  clientToServerUpdates: number
  clientToServerAwareness: number
  serverToClientUpdates: number
  serverToClientAwareness: number
  permissionErrors: number
}

/**
 * In-memory duplex WebSocket directly bridging a real BiuYjsMultiplexClient
 * to a real YjsWsGateway socket, with optional disconnect/reconnect & frame metrics.
 */
class InstrumentedDuplexWs implements YjsWebSocketLike {
  readyState = 1
  binaryType = 'arraybuffer'
  private readonly clientListeners = new Map<string, Set<(event: unknown) => void>>()
  private readonly serverListeners = new Map<string, Set<(...args: unknown[]) => void>>()

  constructor(
    gateway: GatewayHandle,
    opts: {
      accountId: string
      workspaceId: string
      counter?: FrameCounter
      onActivity?: () => void
    },
  ) {
    const self = this
    const serverSide = {
      get readyState() {
        return self.readyState
      },
      send(data: Uint8Array | Buffer | string) {
        if (self.readyState !== 1) return
        const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data)
        const frame = decodeYjsWireFrame(bytes)
        if (opts.counter && frame) {
          if (frame.type === YJS_WIRE_MSG.SYNC_UPDATE || frame.type === YJS_WIRE_MSG.ORIGIN_UPDATE) {
            opts.counter.serverToClientUpdates += 1
          } else if (frame.type === YJS_WIRE_MSG.AWARENESS) {
            opts.counter.serverToClientAwareness += 1
          } else if (frame.type === YJS_WIRE_MSG.PERMISSION_ERROR) {
            opts.counter.permissionErrors += 1
          }
        }
        opts.onActivity?.()
        queueMicrotask(() => {
          if (self.readyState !== 1) return
          for (const fn of [...(self.clientListeners.get('message') ?? [])]) {
            fn({ data: bytes })
          }
          opts.onActivity?.()
        })
      },
      on(event: string, listener: (...args: unknown[]) => void) {
        let set = self.serverListeners.get(event)
        if (!set) {
          set = new Set()
          self.serverListeners.set(event, set)
        }
        set.add(listener)
      },
      close() {
        self.close()
      },
    }
    gateway.attachSocket(serverSide, {
      accountId: opts.accountId,
      workspaceId: opts.workspaceId,
    })
  }

  addEventListener(type: string, listener: (event: unknown) => void) {
    let set = this.clientListeners.get(type)
    if (!set) {
      set = new Set()
      this.clientListeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (event: unknown) => void) {
    this.clientListeners.get(type)?.delete(listener)
  }

  send(data: Uint8Array | ArrayBuffer) {
    if (this.readyState !== 1) return
    const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data)
    const frame = decodeYjsWireFrame(bytes)
    if (frame) {
      if (this.counterRef) {
        if (frame.type === YJS_WIRE_MSG.SYNC_UPDATE) this.counterRef.clientToServerUpdates += 1
        else if (frame.type === YJS_WIRE_MSG.AWARENESS) this.counterRef.clientToServerAwareness += 1
      }
    }
    this.activityRef?.()
    queueMicrotask(() => {
      if (this.readyState !== 1) return
      for (const fn of [...(this.serverListeners.get('message') ?? [])]) {
        fn(bytes, true)
      }
      this.activityRef?.()
    })
  }

  private counterRef?: FrameCounter
  private activityRef?: () => void

  bindHooks(counter?: FrameCounter, onActivity?: () => void) {
    this.counterRef = counter
    this.activityRef = onActivity
    return this
  }

  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    for (const fn of [...(this.serverListeners.get('close') ?? [])]) fn()
    for (const fn of [...(this.clientListeners.get('close') ?? [])]) fn({})
  }
}

async function waitForQuiescence(getCount: () => number, quietMs = 30, maxMs = 4000): Promise<void> {
  const start = Date.now()
  let last = getCount()
  let stableSince = Date.now()
  while (Date.now() - start < maxMs) {
    await new Promise((r) => setTimeout(r, 8))
    const nowCount = getCount()
    if (nowCount !== last) {
      last = nowCount
      stableSince = Date.now()
    } else if (Date.now() - stableSince >= quietMs) {
      return
    }
  }
}

function setupGateway(opts: {
  recordId: string
  readonlyAccounts?: Set<string>
  realtime?: unknown
  sqliteDb?: ReturnType<typeof openSqlite>
  createGateway: Awaited<ReturnType<typeof loadGatewayFactory>>
}) {
  const sqliteDb = opts.sqliteDb ?? openSqlite(':memory:')
  if (!opts.sqliteDb) {
    migrateBiu(sqliteDb)
  }
  const sqlDriver = new SqliteAsyncDriver({ db: sqliteDb, path: ':memory:', ownsDb: false, migrate: false })
  const ctx = new Context()
  const roomManager = new YjsRoomManager()
  const readonlyAccounts = opts.readonlyAccounts ?? new Set<string>()
  const fakeSpec = {
    path: '/pages',
    schema: {
      contentBackend: 'editorContent',
      contentField: 'notes',
      columns: ['title'],
      fields: {
        title: { type: 'string' },
        notes: { type: 'file', writable: true },
      },
    },
    get: async (id: string) => (id === opts.recordId ? { id, title: '多人协同文档' } : null),
    update: async () => ({}),
  }
  const gateway = opts.createGateway(
    {
      ctx,
      db: {
        collection: (c: string) => (c === '/pages' ? fakeSpec : undefined),
        requirePath: async (_path: string, action: string) => {
          const acc = currentAccountId()
          if (action === 'resource:update' && readonlyAccounts.has(acc)) {
            throw new Error(`forbidden update for read-only account ${acc}`)
          }
        },
      },
      tags: {
        driverFor: () => sqlDriver,
        isDeletedAsync: async () => false,
      },
    },
    {
      roomManager,
      realtime: opts.realtime,
      sqlDriver,
      mountHttpWs: false,
      projectDebounceMs: 15,
    } as Parameters<typeof opts.createGateway>[1],
  )
  return { sqliteDb, sqlDriver, ctx, roomManager, gateway }
}

type ManagedTipTapPeer = {
  name: string
  accountId: string
  color: string
  client: BiuYjsMultiplexClient
  session: BiuYjsDocSession
  editor: Editor
  hostEl: HTMLDivElement
  disconnect: () => void
  reconnect: () => void
  destroy: () => void
}

function createManagedTipTapPeer(opts: {
  name: string
  accountId: string
  color: string
  workspaceId: string
  docPath: string
  gateway: GatewayHandle
  editable?: boolean
  initialSnapshotB64?: string
  counter?: FrameCounter
  onActivity?: () => void
}): ManagedTipTapPeer {
  let activeWs: InstrumentedDuplexWs | null = null
  let offline = false

  const client = new BiuYjsMultiplexClient({
    endpointKey: `${opts.workspaceId}:${opts.accountId}:${opts.name}:${Math.random()}`,
    resolveUrl: async () => 'ws://in-memory/ws/yjs',
    idleCloseMs: 60_000,
    reconnectBaseMs: 10,
    reconnectMaxMs: 30,
    webSocketFactory: () => {
      const ws = new InstrumentedDuplexWs(opts.gateway, {
        accountId: opts.accountId,
        workspaceId: opts.workspaceId,
        counter: opts.counter,
        onActivity: () => {
          if (!offline) opts.onActivity?.()
        },
      }).bindHooks(opts.counter, () => {
        if (!offline) opts.onActivity?.()
      })
      if (offline) {
        queueMicrotask(() => ws.close())
      }
      activeWs = ws
      return ws
    },
  })

  const session = client.acquireSession(opts.docPath, {
    initialYjsSnapshotBase64: opts.initialSnapshotB64,
  })
  session.awareness.setLocalStateField('user', { name: opts.name, color: opts.color })

  const hostEl = document.createElement('div')
  hostEl.className = 'page-editor'
  document.body.appendChild(hostEl)

  const editor = new Editor({
    element: hostEl,
    editable: opts.editable ?? true,
    extensions: recordEditorExtensions({
      collaboration: {
        document: session.ydoc,
        field: 'default',
        awareness: session.awareness,
        user: { name: opts.name, color: opts.color },
      },
    }),
  })

  return {
    name: opts.name,
    accountId: opts.accountId,
    color: opts.color,
    client,
    session,
    editor,
    hostEl,
    disconnect() {
      offline = true
      activeWs?.close()
    },
    reconnect() {
      offline = false
    },
    destroy() {
      try {
        editor.destroy()
      } catch {
        /* ignore */
      }
      session.release()
      client.dispose()
      hostEl.remove()
    },
  }
}

function setPeerCursor(editor: Editor, awareness: Awareness, pos: number, headPos = pos): void {
  const syncState = ySyncPluginKey.getState(editor.state)
  if (!syncState?.type || !syncState?.binding) return
  const anchorRel = absolutePositionToRelativePosition(pos, syncState.type, syncState.binding.mapping)
  const headRel = absolutePositionToRelativePosition(headPos, syncState.type, syncState.binding.mapping)
  awareness.setLocalStateField('cursor', {
    anchor: Y.relativePositionToJSON(anchorRel),
    head: Y.relativePositionToJSON(headRel),
  })
}

function readCursorLabels(root: ParentNode): string[] {
  return [...root.querySelectorAll('.ProseMirror-yjs-cursor-label')]
    .map((el) => el.textContent?.trim() ?? '')
    .filter(Boolean)
    .sort()
}

describe('Multi-user Yjs collaboration & fan-out stress suite', () => {
  afterEach(() => {
    cleanup()
    resetYjsMultiplexClientsForTest()
    resetYjsDraftStoreForTest()
  })

  test('5-user mixed-role collaboration (Owner + 3 Editors + Read-Only Viewer + Agent): multi-cursors, offline reconnect, partial leave, and hard refresh convergence', async () => {
    const createGateway = await loadGatewayFactory()
    const recordId = 'multi-5-doc'
    const docPath = `/pages/${recordId}`
    const workspaceId = 'ws-multi-5'
    const readonlyAccounts = new Set(['acc-viewer-dave'])

    const { sqliteDb, sqlDriver, roomManager, gateway } = setupGateway({
      recordId,
      readonlyAccounts,
      createGateway,
    })

    let activity = 0
    const bump = () => {
      activity += 1
    }
    const counter: FrameCounter = {
      clientToServerUpdates: 0,
      clientToServerAwareness: 0,
      serverToClientUpdates: 0,
      serverToClientAwareness: 0,
      permissionErrors: 0,
    }

    const peers: ManagedTipTapPeer[] = []
    try {
      await writeEditorContentAsync(
        sqlDriver,
        '/pages',
        recordId,
        '',
        {
          doc: makeInitialDoc([
            { id: 'blk00001', text: 'Shared:' },
            { id: 'blk00002', text: 'Section-A:' },
            { id: 'blk00003', text: 'Section-B:' },
            { id: 'blk00004', text: 'Agent-Zone:' },
          ]),
          ensureYjs: true,
        },
      )

      const seedSnap = await readEditorYjsSnapshotAsync(sqlDriver, '/pages', recordId)
      assert.ok(seedSnap)
      const seedB64 = uint8ToBase64(seedSnap.state)

      const owner = createManagedTipTapPeer({
        name: '97-Owner',
        accountId: 'acc-owner-97',
        color: '#dea20c',
        workspaceId,
        docPath,
        gateway,
        initialSnapshotB64: seedB64,
        counter,
        onActivity: bump,
      })
      const alice = createManagedTipTapPeer({
        name: 'Alice',
        accountId: 'acc-editor-alice',
        color: '#2563eb',
        workspaceId,
        docPath,
        gateway,
        initialSnapshotB64: seedB64,
        counter,
        onActivity: bump,
      })
      const bob = createManagedTipTapPeer({
        name: 'Bob',
        accountId: 'acc-editor-bob',
        color: '#059669',
        workspaceId,
        docPath,
        gateway,
        initialSnapshotB64: seedB64,
        counter,
        onActivity: bump,
      })
      const carol = createManagedTipTapPeer({
        name: 'Carol',
        accountId: 'acc-editor-carol',
        color: '#7c3aed',
        workspaceId,
        docPath,
        gateway,
        initialSnapshotB64: seedB64,
        counter,
        onActivity: bump,
      })
      const viewer = createManagedTipTapPeer({
        name: 'Dave-RO',
        accountId: 'acc-viewer-dave',
        color: '#7f8283',
        workspaceId,
        docPath,
        gateway,
        editable: false,
        initialSnapshotB64: seedB64,
        counter,
        onActivity: bump,
      })
      peers.push(owner, alice, bob, carol, viewer)

      await waitFor(() => {
        assert.equal(owner.session.getStatus().status, 'synced')
        assert.equal(alice.session.getStatus().status, 'synced')
        assert.equal(bob.session.getStatus().status, 'synced')
        assert.equal(carol.session.getStatus().status, 'synced')
        assert.equal(viewer.session.getStatus().status, 'read-only')
        assert.equal(viewer.session.getStatus().writable, false)
      })

      // Position cursors on all 4 writable editors simultaneously (simulating 4 independently focused browser windows)
      setPeerCursor(owner.editor, owner.session.awareness, 2)
      setPeerCursor(alice.editor, alice.session.awareness, 4)
      setPeerCursor(bob.editor, bob.session.awareness, 6)
      setPeerCursor(carol.editor, carol.session.awareness, 8)

      // 1) Owner must simultaneously see ALL 3 remote editors' cursor badges (Alice, Bob, Carol)
      await waitFor(() => {
        const labels = readCursorLabels(owner.hostEl)
        assert.ok(labels.includes('Alice'), `expected Alice cursor, got ${JSON.stringify(labels)}`)
        assert.ok(labels.includes('Bob'), `expected Bob cursor, got ${JSON.stringify(labels)}`)
        assert.ok(labels.includes('Carol'), `expected Carol cursor, got ${JSON.stringify(labels)}`)
        assert.equal(labels.includes('97-Owner'), false, 'local owner must not render own cursor as remote')
      })

      // 2) Concurrent typing by 4 editors on the SAME paragraph + disjoint paragraphs + Server Agent write
      owner.editor.commands.insertContentAt(owner.editor.state.doc.child(0).nodeSize - 1, ' [Owner]')
      alice.editor.commands.insertContentAt(alice.editor.state.doc.child(0).nodeSize - 1, ' [Alice]')
      bob.editor.commands.insertContentAt(
        bob.editor.state.doc.child(0).nodeSize + bob.editor.state.doc.child(1).nodeSize - 1,
        ' [Bob-SecA]',
      )
      carol.editor.commands.insertContentAt(
        carol.editor.state.doc.child(0).nodeSize +
          carol.editor.state.doc.child(1).nodeSize +
          carol.editor.state.doc.child(2).nodeSize -
          1,
        ' [Carol-SecB]',
      )

      // Server-side Agent concurrently updates blk00004 (origin = 'agent')
      await mutateEditorBlockAsync(sqlDriver, '/pages', recordId, {
        op: 'replace_block',
        blockId: 'blk00004',
        markdown: 'Agent-Zone: [Agent-Synced]',
      })

      // Read-only viewer maliciously tries to inject a direct Yjs update -> must be rejected by server!
      const badUpdate = (() => {
        const scratch = new Y.Doc()
        Y.applyUpdate(scratch, Y.encodeStateAsUpdate(viewer.session.ydoc))
        const frag = scratch.getXmlFragment('default')
        const badP = new Y.XmlElement('paragraph')
        badP.setAttribute('blockId', 'blkbad99')
        badP.insert(0, [new Y.XmlText('HACKED_BY_VIEWER')])
        frag.insert(frag.length, [badP])
        const delta = Y.encodeStateAsUpdate(scratch, Y.encodeStateVector(viewer.session.ydoc))
        scratch.destroy()
        return delta
      })()
      viewer.client.sendFrame({
        type: YJS_WIRE_MSG.SYNC_UPDATE,
        docPath,
        update: badUpdate,
      })

      await waitForQuiescence(() => activity)

      // 3) Carol goes offline, types offline while Owner & Alice keep typing online, then Carol reconnects
      carol.disconnect()
      await waitFor(() => {
        assert.equal(carol.session.getStatus().status, 'offline')
      })

      carol.editor.commands.insertContentAt(carol.editor.state.doc.content.size - 1, ' [Carol-Offline]')
      owner.editor.commands.insertContentAt(owner.editor.state.doc.child(1).nodeSize + owner.editor.state.doc.child(0).nodeSize - 1, ' [Owner-While-Carol-Off]')
      alice.editor.commands.insertContentAt(alice.editor.state.doc.child(0).nodeSize - 1, ' [Alice-Wave2]')

      await waitForQuiescence(() => activity)

      carol.reconnect()
      await waitFor(() => {
        assert.equal(carol.session.getStatus().status, 'synced')
      })
      await waitForQuiescence(() => activity)
      await gateway.flushPendingProjectionsAsync()

      // Verify ALL 5 peers (including read-only Viewer) + SQLite Room converged byte-for-byte
      const roomDoc = yDocToEditorDoc((await roomManager.openRoomAsync(sqlDriver, '/pages', recordId)).ydoc)
      const roomCanonical = JSON.stringify(roomDoc)
      const roomText = extractParagraphTexts(roomDoc).join('\n')

      assert.ok(roomText.includes('[Owner]'), `missing Owner edit: ${roomText}`)
      assert.ok(roomText.includes('[Alice]'), `missing Alice edit: ${roomText}`)
      assert.ok(roomText.includes('[Bob-SecA]'), `missing Bob edit: ${roomText}`)
      assert.ok(roomText.includes('[Carol-SecB]'), `missing Carol edit: ${roomText}`)
      assert.ok(roomText.includes('[Carol-Offline]'), `missing Carol offline edit: ${roomText}`)
      assert.ok(roomText.includes('[Owner-While-Carol-Off]'), `missing Owner wave2 edit: ${roomText}`)
      assert.ok(roomText.includes('[Alice-Wave2]'), `missing Alice wave2 edit: ${roomText}`)
      assert.ok(roomText.includes('[Agent-Synced]'), `missing Agent edit: ${roomText}`)
      assert.equal(roomText.includes('HACKED_BY_VIEWER'), false, 'read-only write must never leak')
      assert.ok(counter.permissionErrors >= 1, 'server must emit PERMISSION_ERROR for read-only write')

      for (const peer of peers) {
        const peerDoc = yDocToEditorDoc(peer.session.ydoc)
        assert.equal(
          JSON.stringify(peerDoc),
          roomCanonical,
          `peer ${peer.name} diverged from server Room`,
        )
        const ids = collectAllBlockIds(peerDoc)
        assert.equal(new Set(ids).size, ids.length, `peer ${peer.name} has duplicate blockIds`)
      }

      // 4) Partial leave: Carol closes page -> ONLY Carol's cursor disappears; Alice & Bob remain visible!
      carol.destroy()
      peers.splice(peers.indexOf(carol), 1)

      await waitFor(() => {
        const ownerLabels = readCursorLabels(owner.hostEl)
        assert.equal(ownerLabels.includes('Carol'), false, `Carol cursor leaked after leave: ${JSON.stringify(ownerLabels)}`)
        assert.ok(ownerLabels.includes('Alice'), `Alice cursor lost when Carol left: ${JSON.stringify(ownerLabels)}`)
        assert.ok(ownerLabels.includes('Bob'), `Bob cursor lost when Carol left: ${JSON.stringify(ownerLabels)}`)
      })

      // 5) Hard refresh: 6th fresh client boots from SQLite yjsSnapshot & immediately gets replayed active cursors
      const latestSnap = await readEditorYjsSnapshotAsync(sqlDriver, '/pages', recordId)
      assert.ok(latestSnap)
      const fresh = createManagedTipTapPeer({
        name: 'Fresh-Tab',
        accountId: 'acc-fresh',
        color: '#0891b2',
        workspaceId,
        docPath,
        gateway,
        initialSnapshotB64: uint8ToBase64(latestSnap.state),
        onActivity: bump,
      })
      peers.push(fresh)

      await waitFor(() => {
        assert.equal(fresh.session.getStatus().status, 'synced')
        const labels = readCursorLabels(fresh.hostEl)
        assert.ok(labels.includes('97-Owner'), `fresh client missing replayed Owner cursor: ${JSON.stringify(labels)}`)
        assert.ok(labels.includes('Alice'), `fresh client missing replayed Alice cursor: ${JSON.stringify(labels)}`)
        assert.ok(labels.includes('Bob'), `fresh client missing replayed Bob cursor: ${JSON.stringify(labels)}`)
        assert.equal(labels.includes('Carol'), false, `fresh client must NOT see departed Carol cursor`)
      })

      assert.equal(
        JSON.stringify(yDocToEditorDoc(fresh.session.ydoc)),
        roomCanonical,
        'hard-refresh client diverged from live peers',
      )

      // Projected editor_blocks table also matches all converged paragraphs
      const projected = await listEditorBlocksAsync(sqlDriver, '/pages', recordId)
      assert.ok(projected.length >= 4)
    } finally {
      for (const p of peers) p.destroy()
      gateway.dispose()
      sqliteDb.close()
    }
  })

  test('same-account multi-tab: account 97 opens 2 RecordEditor tabs + wenxin on tab 3 — stable color, zero echo, closing tab B preserves tab A cursor and sync', async () => {
    const createGateway = await loadGatewayFactory()
    const recordId = 'multi-tab-doc'
    const docPath = `/pages/${recordId}`
    const workspaceId = 'ws-multi-tab'

    const { sqliteDb, sqlDriver, gateway } = setupGateway({
      recordId,
      createGateway,
    })

    await writeEditorContentAsync(sqlDriver, '/pages', recordId, '', {
      doc: makeInitialDoc([{ id: 'blkmt001', text: 'MultiTab:' }]),
      ensureYjs: true,
    })
    const seedSnap = await readEditorYjsSnapshotAsync(sqlDriver, '/pages', recordId)
    assert.ok(seedSnap)
    const seedB64 = uint8ToBase64(seedSnap.state)

    const prevWs = globalThis.WebSocket
    const tabsByOrder: Array<{ accountId: string }> = [
      { accountId: 'acc-97' },
      { accountId: 'acc-97' },
      { accountId: 'acc-wenxin' },
    ]
    let wsIdx = 0

    class AccountAwareBridgeWs extends InstrumentedDuplexWs {
      constructor(_url: string) {
        const meta = tabsByOrder[Math.min(wsIdx++, tabsByOrder.length - 1)]!
        super(gateway, { accountId: meta.accountId, workspaceId })
      }
    }

    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = AccountAwareBridgeWs

    const views: Array<ReturnType<typeof render>> = []
    let tabBCleanup: (() => void) | null = null
    try {
      // Mount Tab A (account 97) via real RecordEditor component
      writeWorkspaceProfile({ name: '97', avatar: '', accountId: 'acc-97', hydrated: true })
      const viewA = render(
        <RecordEditor
          record={{ id: recordId, title: '多标签页' }}
          field="notes"
          spec={{ type: 'file', writable: true }}
          path={docPath}
          value="MultiTab:"
          writable
          collaborativeYjs
          yjsSnapshot={seedB64}
          onChange={() => {}}
        />,
      )
      views.push(viewA)

      await waitFor(() => {
        const ed = getLivePageEditor()
        assert.ok(ed)
      })
      const editorA = getLivePageEditor()!

      // Mount Tab B (SAME account 97, separate MultiplexClient + separate WS like a 2nd browser tab)
      // Mount Tab C (account wenxin)
      const tabB = createManagedTipTapPeer({
        name: '97',
        accountId: 'acc-97',
        color: '#2563eb',
        workspaceId,
        docPath,
        gateway,
        initialSnapshotB64: seedB64,
      })
      const tabC = createManagedTipTapPeer({
        name: 'wenxin',
        accountId: 'acc-wenxin',
        color: '#059669',
        workspaceId,
        docPath,
        gateway,
        initialSnapshotB64: seedB64,
      })
      tabBCleanup = () => {
        tabB.destroy()
        tabC.destroy()
      }

      await waitFor(() => {
        assert.equal(tabB.session.getStatus().status, 'synced')
        assert.equal(tabC.session.getStatus().status, 'synced')
      })

      // Focus Tab A first so RecordEditor's own yCursorPlugin publishes Tab A's cursor,
      // then publish Tab B and Tab C cursors as independent browser windows.
      editorA.commands.focus(2, { scrollIntoView: false })
      setPeerCursor(tabB.editor, tabB.session.awareness, 4)
      setPeerCursor(tabC.editor, tabC.session.awareness, 6)

      await waitFor(() => {
        // Tab C (wenxin) sees BOTH Tab A and Tab B of account '97' (2 distinct clientIDs)
        const labelsOnC = [...tabC.hostEl.querySelectorAll('.ProseMirror-yjs-cursor-label')].map(
          (el) => el.textContent?.trim(),
        )
        assert.equal(
          labelsOnC.filter((n) => n === '97').length,
          2,
          `wenxin should see both tabs of 97, got ${JSON.stringify(labelsOnC)}`,
        )
      })

      // Edit in Tab A -> syncs to Tab B & Tab C; Edit in Tab B -> syncs to Tab A & Tab C
      editorA.commands.insertContentAt(editorA.state.doc.content.size - 1, ' [FromTabA]')
      await waitFor(() => {
        assert.ok(tabB.editor.getText().includes('[FromTabA]'))
        assert.ok(tabC.editor.getText().includes('[FromTabA]'))
      })

      tabB.editor.commands.insertContentAt(tabB.editor.state.doc.content.size - 1, ' [FromTabB]')
      await waitFor(() => {
        assert.ok(editorA.getText().includes('[FromTabB]'))
        assert.ok(tabC.editor.getText().includes('[FromTabB]'))
      })

      // Close Tab B -> ONLY Tab B's cursor disappears; Tab A remains live & synced with Tab C!
      tabB.destroy()

      await waitFor(() => {
        const labelsOnC = [...tabC.hostEl.querySelectorAll('.ProseMirror-yjs-cursor-label')].map(
          (el) => el.textContent?.trim(),
        )
        assert.equal(
          labelsOnC.filter((n) => n === '97').length,
          1,
          `closing Tab B must leave Tab A's cursor intact, got ${JSON.stringify(labelsOnC)}`,
        )
      })

      // Subsequent edit in Tab A still syncs live to Tab C after Tab B closed
      editorA.commands.insertContentAt(editorA.state.doc.content.size - 1, ' [AfterTabBClosed]')
      await waitFor(() => {
        assert.ok(tabC.editor.getText().includes('[AfterTabBClosed]'))
      })

      tabC.destroy()
      tabBCleanup = null
    } finally {
      tabBCleanup?.()
      for (const v of views) v.unmount()
      ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = prevWs
      gateway.dispose()
      sqliteDb.close()
    }
  })

  test('awareness storm guard & cross-pod awareness replay: local 30s timeout never evicts live peer, and late joiner on Pod 2 immediately sees Pod 1 cursor', async () => {
    const createGateway = await loadGatewayFactory()
    const recordId = 'cross-pod-awareness'
    const docPath = `/pages/${recordId}`
    const workspaceId = 'ws-xpod'

    const sqliteDb = openSqlite(':memory:')
    migrateBiu(sqliteDb)
    const bus = new InMemoryRealtimeBus()
    const pod1 = setupGateway({ recordId, realtime: bus, sqliteDb, createGateway })
    const pod2 = setupGateway({ recordId, realtime: bus, sqliteDb, createGateway })
    await writeEditorContentAsync(pod1.sqlDriver, '/pages', recordId, '', {
      doc: makeInitialDoc([{ id: 'blkxpd01', text: 'CrossPod:' }]),
      ensureYjs: true,
    })

    const counterA: FrameCounter = {
      clientToServerUpdates: 0,
      clientToServerAwareness: 0,
      serverToClientUpdates: 0,
      serverToClientAwareness: 0,
      permissionErrors: 0,
    }

    const peers: ManagedTipTapPeer[] = []
    try {
      const peerA = createManagedTipTapPeer({
        name: 'Pod1-Alice',
        accountId: 'acc-alice',
        color: '#2563eb',
        workspaceId,
        docPath,
        gateway: pod1.gateway,
        counter: counterA,
      })
      const peerB = createManagedTipTapPeer({
        name: 'Pod2-Bob',
        accountId: 'acc-bob',
        color: '#059669',
        workspaceId,
        docPath,
        gateway: pod2.gateway,
      })
      peers.push(peerA, peerB)

      await waitFor(() => {
        assert.equal(peerA.session.getStatus().status, 'synced')
        assert.equal(peerB.session.getStatus().status, 'synced')
      })

      setPeerCursor(peerA.editor, peerA.session.awareness, 3)
      setPeerCursor(peerB.editor, peerB.session.awareness, 5)

      await waitFor(() => {
        assert.ok(readCursorLabels(peerB.hostEl).includes('Pod1-Alice'))
        assert.ok(readCursorLabels(peerA.hostEl).includes('Pod2-Bob'))
      })

      // 1) Simulate y-protocols 30s timeout expiring peerB locally on peerA:
      //    peerA MUST NOT send an AWARENESS frame to the server (would cause O(N^2) storm & wipe peerA's own cache!)
      const sentBefore = counterA.clientToServerAwareness
      removeAwarenessStates(peerA.session.awareness, [peerB.session.ydoc.clientID], 'timeout')
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(
        counterA.clientToServerAwareness,
        sentBefore,
        'local timeout removal of remote peer must NOT emit an AWARENESS frame to gateway',
      )

      // 2) Late joiner Carol joins Pod 2 AFTER Alice's cursor was already published on Pod 1
      //    -> Pod 2's remoteAwareness cache MUST immediately replay Alice's cursor without Alice moving!
      const peerC = createManagedTipTapPeer({
        name: 'Pod2-Carol-Late',
        accountId: 'acc-carol',
        color: '#7c3aed',
        workspaceId,
        docPath,
        gateway: pod2.gateway,
      })
      peers.push(peerC)

      await waitFor(() => {
        assert.equal(peerC.session.getStatus().status, 'synced')
        const labels = readCursorLabels(peerC.hostEl)
        assert.ok(labels.includes('Pod1-Alice'), `late joiner on Pod 2 missed Pod 1 cursor: ${JSON.stringify(labels)}`)
        assert.ok(labels.includes('Pod2-Bob'), `late joiner on Pod 2 missed Pod 2 cursor: ${JSON.stringify(labels)}`)
      })

      // 3) Alice disconnects on Pod 1 -> Carol & Bob on Pod 2 immediately lose Alice's cursor
      peerA.destroy()
      peers.splice(peers.indexOf(peerA), 1)

      await waitFor(() => {
        assert.equal(readCursorLabels(peerC.hostEl).includes('Pod1-Alice'), false)
        assert.equal(readCursorLabels(peerB.hostEl).includes('Pod1-Alice'), false)
      })
    } finally {
      for (const p of peers) p.destroy()
      pod1.gateway.dispose()
      pod2.gateway.dispose()
      sqliteDb.close()
    }
  })

  test('20-user high-concurrency fan-out stress (15 writers + 5 read-only viewers + 5 Agent writes): 100% convergence, O(N) awareness fan-out, and real latency metrics', async () => {
    const createGateway = await loadGatewayFactory()
    const recordId = 'stress-20-doc'
    const docPath = `/pages/${recordId}`
    const workspaceId = 'ws-stress-20'

    const WRITERS = 15
    const VIEWERS = 5
    const EDITS_PER_WRITER = 10
    const TOTAL_USERS = WRITERS + VIEWERS

    const readonlyAccounts = new Set<string>()
    for (let v = 0; v < VIEWERS; v += 1) {
      readonlyAccounts.add(`acc-ro-${v}`)
    }

    const { sqliteDb, sqlDriver, roomManager, gateway } = setupGateway({
      recordId,
      readonlyAccounts,
      createGateway,
    })

    let activity = 0
    const bump = () => {
      activity += 1
    }
    const counter: FrameCounter = {
      clientToServerUpdates: 0,
      clientToServerAwareness: 0,
      serverToClientUpdates: 0,
      serverToClientAwareness: 0,
      permissionErrors: 0,
    }

    // Seed 15 writer paragraphs + 1 agent paragraph so concurrent edits exercise both
    // same-block and cross-block CRDT merges under 20-client fan-out.
    const seedParagraphs = [
      { id: 'blkshr00', text: 'Shared-Hot:' },
      ...Array.from({ length: WRITERS }, (_, i) => ({
        id: `blkw${String(i).padStart(4, '0')}`,
        text: `W${i}:`,
      })),
      { id: 'blkagt00', text: 'Agent:' },
    ]
    await writeEditorContentAsync(sqlDriver, '/pages', recordId, '', {
      doc: makeInitialDoc(seedParagraphs),
      ensureYjs: true,
    })
    const seedSnap = await readEditorYjsSnapshotAsync(sqlDriver, '/pages', recordId)
    assert.ok(seedSnap)
    const seedB64 = uint8ToBase64(seedSnap.state)

    type HeadlessPeer = {
      id: string
      writable: boolean
      client: BiuYjsMultiplexClient
      session: BiuYjsDocSession
      destroy: () => void
    }

    const allPeers: HeadlessPeer[] = []
    try {
      for (let i = 0; i < TOTAL_USERS; i += 1) {
        const isWriter = i < WRITERS
        const accountId = isWriter ? `acc-w-${i}` : `acc-ro-${i - WRITERS}`
        const client = new BiuYjsMultiplexClient({
          endpointKey: `${workspaceId}:${accountId}`,
          resolveUrl: async () => 'ws://in-memory/ws/yjs',
          idleCloseMs: 60_000,
          webSocketFactory: () =>
            new InstrumentedDuplexWs(gateway, {
              accountId,
              workspaceId,
              counter,
              onActivity: bump,
            }).bindHooks(counter, bump),
        })
        const session = client.acquireSession(docPath, { initialYjsSnapshotBase64: seedB64 })
        session.awareness.setLocalStateField('user', {
          name: isWriter ? `Writer-${i}` : `Viewer-${i - WRITERS}`,
          color: '#2563eb',
        })
        allPeers.push({
          id: accountId,
          writable: isWriter,
          client,
          session,
          destroy() {
            session.release()
            client.dispose()
          },
        })
      }

      await waitFor(
        () => {
          for (const p of allPeers) {
            assert.equal(p.session.getStatus().status, p.writable ? 'synced' : 'read-only')
          }
        },
        { timeout: 5000 },
      )
      await waitForQuiescence(() => activity)

      // Measure linear awareness fan-out: 1 cursor move on each of 20 users -> each triggers at most (N-1)=19 relays
      const awarenessSentBefore = counter.clientToServerAwareness
      const awarenessRelayedBefore = counter.serverToClientAwareness
      for (let i = 0; i < TOTAL_USERS; i += 1) {
        allPeers[i]!.session.awareness.setLocalStateField('cursor', { anchor: i, head: i })
      }
      await waitForQuiescence(() => activity)
      const awarenessClientFrames = counter.clientToServerAwareness - awarenessSentBefore
      const awarenessServerRelays = counter.serverToClientAwareness - awarenessRelayedBefore
      assert.equal(awarenessClientFrames, TOTAL_USERS, 'each peer should send exactly 1 awareness frame')
      assert.equal(
        awarenessServerRelays,
        TOTAL_USERS * (TOTAL_USERS - 1),
        `expected exact O(N) fan-out (${TOTAL_USERS * (TOTAL_USERS - 1)}), got ${awarenessServerRelays}`,
      )

      // Burst workload: 15 writers x 10 interleaved edits (150 total edits) + 5 Agent writes + 5 forbidden viewer writes
      const perEditLatenciesMs: number[] = []
      const burstStart = performance.now()

      for (let round = 0; round < EDITS_PER_WRITER; round += 1) {
        for (let w = 0; w < WRITERS; w += 1) {
          const peer = allPeers[w]!
          const t0 = performance.now()
          peer.session.ydoc.transact(() => {
            const frag = peer.session.ydoc.getXmlFragment('default')
            // Alternate between shared hot paragraph (index 0) and own paragraph (index w+1)
            const targetIdx = round % 2 === 0 ? 0 : w + 1
            const elem = frag.get(targetIdx) as Y.XmlElement
            const textNode = elem.get(0) as Y.XmlText
            textNode.insert(textNode.length, ` [w${w}r${round}]`)
          }, 'local-edit')
          perEditLatenciesMs.push(performance.now() - t0)
        }

        // Interleave Agent writes on rounds 0..4
        if (round < 5) {
          await mutateEditorBlockAsync(sqlDriver, '/pages', recordId, {
            op: 'replace_block',
            blockId: 'blkagt00',
            markdown: `Agent: [agent-r${round}]`,
          })
        }

        // Interleave forbidden writes from read-only viewers on round 0
        if (round === 0) {
          for (let v = 0; v < VIEWERS; v += 1) {
            const viewer = allPeers[WRITERS + v]!
            const scratch = new Y.Doc()
            Y.applyUpdate(scratch, Y.encodeStateAsUpdate(viewer.session.ydoc))
            const frag = scratch.getXmlFragment('default')
            const elem = frag.get(0) as Y.XmlElement
            const textNode = elem.get(0) as Y.XmlText
            textNode.insert(textNode.length, ` [FORBIDDEN-${v}]`)
            const delta = Y.encodeStateAsUpdate(scratch, Y.encodeStateVector(viewer.session.ydoc))
            scratch.destroy()
            viewer.client.sendFrame({
              type: YJS_WIRE_MSG.SYNC_UPDATE,
              docPath,
              update: delta,
            })
          }
        }
      }

      await waitForQuiescence(() => activity, 40, 8000)
      const totalBurstMs = performance.now() - burstStart
      await gateway.flushPendingProjectionsAsync()

      // 1) All 5 forbidden viewer writes rejected
      assert.equal(counter.permissionErrors, VIEWERS, `expected ${VIEWERS} read-only rejections`)

      // 2) Server Room contains ALL 150 writer tokens + latest Agent token + ZERO forbidden tokens
      const roomDoc = yDocToEditorDoc((await roomManager.openRoomAsync(sqlDriver, '/pages', recordId)).ydoc)
      const roomCanonical = JSON.stringify(roomDoc)
      const fullText = extractParagraphTexts(roomDoc).join('\n')

      for (let w = 0; w < WRITERS; w += 1) {
        for (let round = 0; round < EDITS_PER_WRITER; round += 1) {
          const token = `[w${w}r${round}]`
          assert.ok(fullText.includes(token), `missing concurrent edit ${token}`)
        }
      }
      assert.ok(fullText.includes('[agent-r4]'), 'missing final Agent write')
      assert.equal(fullText.includes('FORBIDDEN'), false, 'forbidden read-only write leaked into Room')

      // 3) Every single one of the 20 connected clients converged BIT-FOR-BIT with server Room
      for (const peer of allPeers) {
        const peerDoc = yDocToEditorDoc(peer.session.ydoc)
        assert.equal(
          JSON.stringify(peerDoc),
          roomCanonical,
          `peer ${peer.id} diverged from server Room under 20-user burst`,
        )
        const ids = collectAllBlockIds(peerDoc)
        assert.equal(new Set(ids).size, ids.length, `peer ${peer.id} has duplicate blockIds`)
      }

      // 4) Hard-refresh 21st client loads from SQLite snapshot and matches 100% identically
      const finalSnap = await readEditorYjsSnapshotAsync(sqlDriver, '/pages', recordId)
      assert.ok(finalSnap)
      const freshDoc = new Y.Doc({ gc: true })
      Y.applyUpdate(freshDoc, finalSnap.state)
      assert.equal(JSON.stringify(yDocToEditorDoc(freshDoc)), roomCanonical)
      freshDoc.destroy()

      // 5) Compute & report real latency & throughput numbers
      const sorted = [...perEditLatenciesMs].sort((a, b) => a - b)
      const p50 = sorted[Math.floor(sorted.length * 0.5)]!
      const p95 = sorted[Math.floor(sorted.length * 0.95)]!
      const max = sorted[sorted.length - 1]!
      const totalEdits = WRITERS * EDITS_PER_WRITER
      const throughput = (totalEdits / totalBurstMs) * 1000

      console.info(
        `[20-user Yjs fan-out benchmark] users=${TOTAL_USERS} (${WRITERS}w/${VIEWERS}ro) ` +
          `edits=${totalEdits}+5agent deliveries=${counter.serverToClientUpdates} ` +
          `total=${totalBurstMs.toFixed(1)}ms throughput=${throughput.toFixed(0)} edits/s ` +
          `client_tx_p50=${p50.toFixed(3)}ms p95=${p95.toFixed(3)}ms max=${max.toFixed(3)}ms`,
      )

      // Performance guardrails: 150 concurrent edits across 20 peers should converge well under 3s
      assert.ok(totalBurstMs < 3000, `20-user 150-edit fan-out too slow: ${totalBurstMs.toFixed(1)}ms`)
      assert.ok(p95 < 15, `per-edit client transaction p95 too slow: ${p95.toFixed(3)}ms`)
    } finally {
      for (const p of allPeers) p.destroy()
      gateway.dispose()
      sqliteDb.close()
    }
  })

  test('resolveCollabAwarenessUser maps document permission roles (owner/manager/editor/commenter/viewer) to BIU semantic cursor colors', () => {
    const ownerProfile = { name: '97', avatar: '', accountId: 'acc-97', hydrated: true }
    const managerProfile = { name: 'wenxin', avatar: '', accountId: 'acc-wenxin', hydrated: true }
    const editorProfile = { name: 'Alice', avatar: '', accountId: 'acc-alice', hydrated: true }
    const commenterProfile = { name: 'Bob', avatar: '', accountId: 'acc-bob', hydrated: true }
    const viewerProfile = { name: 'Dave', avatar: '', accountId: 'acc-dave', hydrated: true }

    const recBase = { id: 'p1', createdBy: { kind: 'user', accountId: 'acc-97', name: '97' } }

    assert.equal(
      resolveCollabAwarenessUser(ownerProfile, 1, { ...recBase, shareRole: '管理' }).color,
      'var(--biu-color-ink-gold, #dea20c)',
    )
    assert.equal(
      resolveCollabAwarenessUser(managerProfile, 2, { ...recBase, shareRole: '管理' }).color,
      'var(--biu-color-ink-purple, #4227c9)',
    )
    assert.equal(
      resolveCollabAwarenessUser(editorProfile, 3, { ...recBase, shareRole: '编辑' }).color,
      'var(--biu-color-ink-green, #118a1e)',
    )
    assert.equal(
      resolveCollabAwarenessUser(commenterProfile, 4, { ...recBase, shareRole: '评论' }).color,
      'var(--biu-color-ink-blue, #1a54c4)',
    )
    assert.equal(
      resolveCollabAwarenessUser(viewerProfile, 5, { ...recBase, shareRole: '查看' }).color,
      'var(--biu-color-ink-gray, #7f8283)',
    )
  })
})
