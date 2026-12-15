/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, test } from 'vitest'
import { Context } from 'cordis'
import * as Y from 'yjs'
import { Editor } from '@tiptap/core'
import { TextSelection } from '@tiptap/pm/state'
import { currentAccountId } from '@biu/host-runtime/data-paths'
import type { RealtimeBusPort, RealtimeMessage } from '@biu/host-runtime/ports'
import { createLatestSchema, openSqlite } from '@biu/host-drivers-local/sqlite-raw'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import {
  listEditorBlocksAsync,
  mutateEditorBlockAsync,
  readEditorYjsSnapshotAsync,
  writeEditorContentAsync,
} from '@biu/host-storage/editor-content'
import { yDocToEditorDoc } from '@biu/host-storage/yjs-doc-codec'
import { YjsRoomManager } from '@biu/host-storage/yjs-room-manager'
import {
  compactYjsDocAsync,
  loadYjsDocStateAsync,
  readYjsWatermarksAsync,
} from '@biu/host-storage/yjs-storage'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import {
  blockRowsToDoc,
  cloneEditorNode,
  editorNodeBlockId,
  normalizeEditorDoc,
  stableNodeJson,
  type EditorDoc,
} from '@biu/type-file-system/editor-doc'
import {
  YJS_WIRE_MSG,
  encodeYjsWireFrame,
  uint8ToBase64,
  type YjsWireFrame,
} from '@biu/type-file-system/yjs-wire'
import { assertEditorInvariants } from './invariant-checker.ts'
import { recordEditorExtensions } from './kit.ts'
import { resetYjsDraftStoreForTest } from './yjs-idb-draft.ts'
import {
  BiuYjsMultiplexClient,
  acquireYjsDocSession,
  resetYjsMultiplexClientsForTest,
  type BiuYjsDocSession,
  type YjsWebSocketLike,
} from './yjs-multiplex-provider.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

interface YjsGatewaySocket {
  readyState: number
  send(data: Uint8Array | Buffer | string): void
  on(event: 'message', listener: (data: unknown, isBinary?: boolean) => void): unknown
  on(event: 'close', listener: (...args: unknown[]) => void): unknown
  on(event: 'error', listener: (...args: unknown[]) => void): unknown
  close?(code?: number, reason?: string): void
}

interface YjsWsGatewayHandle {
  readonly gatewayId: string
  readonly roomManager: YjsRoomManager
  attachSocket(
    socket: YjsGatewaySocket,
    opts?: { accountId?: string; workspaceId?: string },
  ): void
  revokeDocAccess(docPath: string, opts?: { accountId?: string; workspaceId?: string }): number
  flushPendingProjections(): void
  dispose(): void
}

interface YjsWsGatewayModule {
  createYjsWsGateway(
    deps: { ctx: Context; db: unknown; tags: unknown },
    opts?: {
      roomManager?: YjsRoomManager
      projectDebounceMs?: number
      realtime?: RealtimeBusPort | null
      mountHttpWs?: boolean
    },
  ): YjsWsGatewayHandle
  revokeDocAccess(docPath: string, opts?: { accountId?: string; workspaceId?: string }): number
}

// Load real host gateway dynamically so `tsconfig.web.json` does not traverse host-only
// Cordis augmentations in `packages/core-file-system/src/host/**`.
const gatewayModuleUrl = new URL(
  '../../../core-file-system/src/host/yjs-ws-gateway.ts',
  import.meta.url,
).pathname
const { createYjsWsGateway, revokeDocAccess } = (await import(
  /* @vite-ignore */ gatewayModuleUrl
)) as YjsWsGatewayModule

// ---------------------------------------------------------------------------
// Shared Fullstack In-Memory Test Harness
// ---------------------------------------------------------------------------

type AccountPerm = 'write' | 'read' | 'none'

const MAX_FUZZ_DOC_SIZE = 3200
const COLLECTION = '/pages'

function normalizedDeleteSet(doc: Y.Doc): Array<[number, Array<[number, number]>]> {
  const decoded = Y.decodeUpdate(Y.encodeStateAsUpdate(doc))
  const entries: Array<[number, Array<[number, number]>]> = []
  const clients = [...decoded.ds.clients.entries()].sort((a, b) => a[0] - b[0])
  for (const [clientId, items] of clients) {
    const merged: Array<[number, number]> = []
    for (const item of items) {
      const start = item.clock
      const end = item.clock + item.len
      const prev = merged[merged.length - 1]
      if (prev && start <= prev[1]) {
        prev[1] = Math.max(prev[1], end)
      } else {
        merged.push([start, end])
      }
    }
    if (merged.length > 0) {
      entries.push([clientId, merged])
    }
  }
  return entries
}

function assertYDocsEquivalent(a: Y.Doc, b: Y.Doc, label: string): void {
  const svA = Y.encodeStateVector(a)
  const svB = Y.encodeStateVector(b)
  assert.deepEqual(Array.from(svA), Array.from(svB), `${label}: Y.Doc state vectors diverged`)
  assert.deepEqual(
    normalizedDeleteSet(a),
    normalizedDeleteSet(b),
    `${label}: Y.Doc DeleteSets diverged`,
  )
}

function canonicalDocJson(doc: EditorDoc): string {
  return stableNodeJson(normalizeEditorDoc(doc).doc)
}

function editorToCanonicalJson(editor: Editor): string {
  return canonicalDocJson(editor.state.doc.toJSON() as EditorDoc)
}

function yDocToCanonicalJson(ydoc: Y.Doc): string {
  return canonicalDocJson(yDocToEditorDoc(ydoc))
}

function makeInitialDoc(): EditorDoc {
  return normalizeEditorDoc({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        attrs: { blockId: 'init1111' },
        content: [{ type: 'text', text: 'Alpha seed paragraph' }],
      },
      {
        type: 'paragraph',
        attrs: { blockId: 'init2222' },
        content: [{ type: 'text', text: 'Beta seed paragraph' }],
      },
      {
        type: 'editorBlock',
        attrs: {
          kind: 'card',
          plugin: '',
          id: 'init3333',
          blockId: 'init3333',
          data: { title: 'Seed Card', count: 0 },
        },
      },
    ],
  }).doc
}

function createGatewayDeps(opts: {
  sqliteDb: DatabaseSync
  sqlitePath?: string
  recordId: string
  permissions?: Map<string, AccountPerm>
}): {
  ctx: Context
  db: unknown
  tags: unknown
  sqlDriver: SqliteAsyncDriver
  permissions: Map<string, AccountPerm>
} {
  const ctx = new Context()
  const permissions = opts.permissions ?? new Map<string, AccountPerm>()
  const records = new Map<string, DbRecord>([
    [
      opts.recordId,
      {
        id: opts.recordId,
        title: `Doc ${opts.recordId}`,
        notes: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  ])

  const pagesSpec: CollectionSpec = {
    id: 'pages',
    path: COLLECTION,
    label: 'Pages',
    records: { create: true, update: true, delete: true },
    schema: {
      contentField: 'notes',
      contentBackend: 'editorContent',
      labelField: 'title',
      columns: ['title'],
      fields: {
        title: { type: 'string', label: 'Title', writable: true },
        notes: { type: 'file', label: 'Notes', writable: true },
      },
    },
    list: async () => [...records.values()],
    get: async (id) => records.get(id) ?? null,
    update: async (id, patch) => {
      const cur = records.get(id)
      if (!cur) throw new Error(`unknown record: ${id}`)
      const next = { ...cur, ...patch, updatedAt: Date.now() }
      records.set(id, next)
      return next
    },
  }

  const db = {
    collection: (path: string) => (path === COLLECTION ? pagesSpec : undefined),
    requirePath: async (_docPath: string, action: string) => {
      const account = currentAccountId().trim()
      const perm = permissions.get(account) ?? 'write'
      if (perm === 'none') {
        throw new Error(`forbidden for ${account}`)
      }
      if (perm === 'read' && action === 'resource:update') {
        throw new Error(`read-only for ${account}`)
      }
    },
  }

  const sqlDriver = new SqliteAsyncDriver({ db: opts.sqliteDb, path: opts.sqlitePath ?? ':memory:', ownsDb: false, migrate: false })
  const tags = {
    driverFor: () => sqlDriver,
    isDeletedAsync: async () => false,
  }

  return { ctx, db, tags, sqlDriver, permissions }
}

/**
 * Bidirectional in-memory WebSocket pair connecting frontend `BiuYjsMultiplexClient`
 * (`YjsWebSocketLike`) directly to backend `yjs-ws-gateway` (`YjsGatewaySocket`).
 */
class PairedServerSocket extends EventEmitter implements YjsGatewaySocket {
  readyState = 1
  private peer: PairedClientSocket | null = null
  private readonly onActivity: () => void

  constructor(onActivity: () => void) {
    super()
    this.onActivity = onActivity
  }

  bindClient(peer: PairedClientSocket): void {
    this.peer = peer
  }

  send(data: Uint8Array | Buffer | string): void {
    if (this.readyState !== 1 || !this.peer || this.peer.readyState !== 1) return
    this.onActivity()
    const bytes =
      typeof data === 'string'
        ? Buffer.from(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    this.peer.deliverServerBytes(copy)
  }

  receiveClientBytes(bytes: Uint8Array): void {
    if (this.readyState !== 1) return
    this.onActivity()
    this.emit('message', Buffer.from(bytes), true)
  }

  close(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.emit('close', 1000, Buffer.alloc(0))
  }
}

class PairedClientSocket implements YjsWebSocketLike {
  readyState = 0
  binaryType = 'arraybuffer'
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>()
  private readonly server: PairedServerSocket
  private readonly onActivity: () => void

  constructor(server: PairedServerSocket, onActivity: () => void) {
    this.server = server
    this.onActivity = onActivity
    server.bindClient(this)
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

  open(): void {
    if (this.readyState !== 0) return
    this.readyState = 1
    this.onActivity()
    this.emit('open', {})
  }

  send(data: Uint8Array | ArrayBuffer): void {
    if (this.readyState !== 1) return
    this.onActivity()
    const view = data instanceof Uint8Array ? data : new Uint8Array(data)
    const copy = new Uint8Array(view.byteLength)
    copy.set(view)
    this.server.receiveClientBytes(copy)
  }

  deliverServerBytes(bytes: Uint8Array): void {
    if (this.readyState !== 1) return
    this.onActivity()
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    this.emit('message', { data: ab })
  }

  /** Inject an arbitrary wire frame directly to the server socket (used to test I9 forgery). */
  injectRawFrameToServer(frame: YjsWireFrame): void {
    if (this.readyState !== 1 || this.server.readyState !== 1) return
    const encoded = encodeYjsWireFrame(frame)
    this.server.receiveClientBytes(encoded)
  }

  drop(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.server.close()
    this.emit('close', {})
  }

  close(): void {
    this.drop()
  }

  private emit(type: string, event: unknown): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(event)
    }
  }
}

interface ManagedPeer {
  readonly name: string
  readonly accountId: string
  readonly client: BiuYjsMultiplexClient
  readonly session: BiuYjsDocSession
  readonly editor: Editor
  readonly container: HTMLElement
  readonly getOnline: () => boolean
  readonly disconnect: () => void
  readonly reconnect: () => Promise<void>
  readonly injectRawFrame: (frame: YjsWireFrame) => void
  readonly destroy: () => void
}

async function createManagedPeer(opts: {
  name: string
  accountId: string
  workspaceId: string
  docPath: string
  gateway: YjsWsGatewayHandle
  onActivity: () => void
  initialYjsSnapshotBase64?: string | null
  mountEditor?: boolean
}): Promise<ManagedPeer> {
  let online = true
  let activePair: { client: PairedClientSocket; server: PairedServerSocket } | null = null
  let pendingPair: { client: PairedClientSocket; server: PairedServerSocket } | null = null
  const pendingResolvers: Array<() => void> = []

  const notifyPending = () => {
    while (pendingResolvers.length > 0) {
      pendingResolvers.shift()!()
    }
  }

  const client = new BiuYjsMultiplexClient({
    endpointKey: `pbt:${opts.name}:${Math.random().toString(36).slice(2)}`,
    resolveUrl: async () => `ws://in-memory.local/ws/yjs?peer=${opts.name}`,
    reconnectBaseMs: 2,
    reconnectMaxMs: 10,
    idleCloseMs: 60_000,
    webSocketFactory: () => {
      const server = new PairedServerSocket(opts.onActivity)
      const clientSock = new PairedClientSocket(server, opts.onActivity)
      const pair = { client: clientSock, server }
      if (online) {
        activePair = pair
        opts.gateway.attachSocket(server, {
          accountId: opts.accountId,
          workspaceId: opts.workspaceId,
        })
        queueMicrotask(() => {
          if (online && activePair === pair) {
            clientSock.open()
          }
        })
      } else {
        pendingPair = pair
        notifyPending()
      }
      return clientSock
    },
  })

  const session = acquireYjsDocSession(opts.docPath, {
    client,
    initialYjsSnapshotBase64: opts.initialYjsSnapshotBase64,
  })

  // Wait for initial SUBSCRIBED handshake so the Y.Doc is hydrated before mounting TipTap
  for (let i = 0; i < 40; i += 1) {
    const st = session.getStatus().status
    if (st === 'synced' || st === 'read-only' || st === 'forbidden' || st === 'revoked') break
    await new Promise((r) => setTimeout(r, 2))
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const editor = new Editor({
    element: container,
    extensions: recordEditorExtensions({
      collaboration: {
        document: session.ydoc,
        awareness: session.awareness,
        user: { name: opts.name, color: '#3b82f6' },
      },
    }),
  })

  const disconnect = () => {
    if (!online) return
    online = false
    if (activePair) {
      const cur = activePair
      activePair = null
      cur.client.drop()
    }
  }

  const reconnect = async () => {
    if (online) return
    online = true
    if (!pendingPair) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 25)
        pendingResolvers.push(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    if (pendingPair) {
      const pair = pendingPair
      pendingPair = null
      activePair = pair
      opts.gateway.attachSocket(pair.server, {
        accountId: opts.accountId,
        workspaceId: opts.workspaceId,
      })
      pair.client.open()
    }
  }

  const injectRawFrame = (frame: YjsWireFrame) => {
    activePair?.client.injectRawFrameToServer(frame)
  }

  const destroy = () => {
    online = false
    try {
      editor.destroy()
    } catch {
      /* ignore */
    }
    container.remove()
    try {
      session.release()
    } catch {
      /* ignore */
    }
    try {
      client.dispose()
    } catch {
      /* ignore */
    }
    activePair?.client.drop()
    pendingPair?.client.drop()
    activePair = null
    pendingPair = null
  }

  return {
    name: opts.name,
    accountId: opts.accountId,
    client,
    session,
    editor,
    container,
    getOnline: () => online,
    disconnect,
    reconnect,
    injectRawFrame,
    destroy,
  }
}

async function waitForNetworkQuiescence(
  getActivityCounter: () => number,
  maxRounds = 40,
): Promise<void> {
  let idleRounds = 0
  let last = getActivityCounter()
  for (let i = 0; i < maxRounds; i += 1) {
    await new Promise((r) => setTimeout(r, 1))
    const cur = getActivityCounter()
    if (cur === last) {
      idleRounds += 1
      if (idleRounds >= 2) return
    } else {
      last = cur
      idleRounds = 0
    }
  }
}

// ---------------------------------------------------------------------------
// Editor Operation Helpers (safe across arbitrary TipTap states)
// ---------------------------------------------------------------------------

function nearestTextPos(editor: Editor, ratio: number, bias: 1 | -1 = 1): number | null {
  const { doc } = editor.state
  const size = doc.content.size
  const raw = Math.max(0, Math.min(size, Math.floor(ratio * size)))
  const near = TextSelection.near(doc.resolve(raw), bias)
  if (!(near instanceof TextSelection)) return null
  if (!doc.resolve(near.from).parent.inlineContent) return null
  return near.from
}

type EditorOp =
  | { kind: 'insert-text'; ratio: number; text: string }
  | { kind: 'split-block'; ratio: number }
  | { kind: 'delete-range'; ratio: number; span: number }
  | { kind: 'toggle-heading'; ratio: number; level: 1 | 2 | 3 }
  | { kind: 'toggle-list'; ratio: number; ordered: boolean }
  | { kind: 'insert-columns'; ratio: number; count: 2 | 3 }
  | { kind: 'insert-editor-block'; ratio: number; blockKind: 'card' | 'html' | 'sandbox'; title: string }
  | { kind: 'undo' }
  | { kind: 'redo' }

const editorOpArb: fc.Arbitrary<EditorOp> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('insert-text' as const),
      ratio: fc.double({ min: 0, max: 1, noNaN: true }),
      text: fc.constantFrom('a', 'hello ', '中文', '42', 'foo_bar '),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('split-block' as const),
      ratio: fc.double({ min: 0, max: 1, noNaN: true }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('delete-range' as const),
      ratio: fc.double({ min: 0, max: 1, noNaN: true }),
      span: fc.integer({ min: 1, max: 8 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('toggle-heading' as const),
      ratio: fc.double({ min: 0, max: 1, noNaN: true }),
      level: fc.constantFrom(1 as const, 2 as const, 3 as const),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('toggle-list' as const),
      ratio: fc.double({ min: 0, max: 1, noNaN: true }),
      ordered: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('insert-columns' as const),
      ratio: fc.double({ min: 0, max: 1, noNaN: true }),
      count: fc.constantFrom(2 as const, 3 as const),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('insert-editor-block' as const),
      ratio: fc.double({ min: 0, max: 1, noNaN: true }),
      blockKind: fc.constantFrom('card' as const, 'html' as const, 'sandbox' as const),
      title: fc.constantFrom('CardA', 'WidgetB', 'PanelC'),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.constant<EditorOp>({ kind: 'undo' }),
  },
  {
    weight: 1,
    arbitrary: fc.constant<EditorOp>({ kind: 'redo' }),
  },
)

function applyEditorOp(editor: Editor, op: EditorOp): void {
  const size = editor.state.doc.content.size
  switch (op.kind) {
    case 'insert-text': {
      if (size >= MAX_FUZZ_DOC_SIZE) return
      const pos = nearestTextPos(editor, op.ratio, 1)
      if (pos === null) return
      editor.commands.setTextSelection(pos)
      editor.commands.insertContent(op.text)
      break
    }
    case 'split-block': {
      if (size >= MAX_FUZZ_DOC_SIZE) return
      const pos = nearestTextPos(editor, op.ratio, 1)
      if (pos === null) return
      editor.commands.setTextSelection(pos)
      if (!editor.state.selection.empty) {
        editor.commands.deleteSelection()
      }
      editor.commands.splitBlock()
      break
    }
    case 'delete-range': {
      if (size <= 4) return
      const fromPos = nearestTextPos(editor, op.ratio, 1)
      if (fromPos === null) return
      const rawTo = Math.min(size, fromPos + op.span)
      const nearTo = TextSelection.near(editor.state.doc.resolve(rawTo), -1)
      if (!(nearTo instanceof TextSelection)) return
      const toPos = nearTo.from
      const from = Math.min(fromPos, toPos)
      const to = Math.max(fromPos, toPos)
      if (from < to && editor.state.doc.resolve(to).parent.inlineContent) {
        editor.commands.setTextSelection({ from, to })
        editor.commands.deleteSelection()
      }
      break
    }
    case 'toggle-heading': {
      const pos = nearestTextPos(editor, op.ratio, 1)
      if (pos === null) return
      editor.commands.setTextSelection(pos)
      editor.commands.toggleHeading({ level: op.level })
      break
    }
    case 'toggle-list': {
      const pos = nearestTextPos(editor, op.ratio, 1)
      if (pos === null) return
      editor.commands.setTextSelection(pos)
      if (op.ordered) editor.commands.toggleOrderedList()
      else editor.commands.toggleBulletList()
      break
    }
    case 'insert-columns': {
      if (size >= MAX_FUZZ_DOC_SIZE) return
      const pos = nearestTextPos(editor, op.ratio, 1)
      if (pos === null) return
      editor.commands.setTextSelection(pos)
      editor.commands.insertColumns(op.count)
      break
    }
    case 'insert-editor-block': {
      if (size >= MAX_FUZZ_DOC_SIZE) return
      const pos = nearestTextPos(editor, op.ratio, 1)
      if (pos === null) return
      editor.commands.setTextSelection(pos)
      editor.commands.insertContent({
        type: 'editorBlock',
        attrs: {
          kind: op.blockKind,
          plugin: '',
          data: { title: op.title },
        },
      })
      break
    }
    case 'undo': {
      editor.commands.undo()
      break
    }
    case 'redo': {
      editor.commands.redo()
      break
    }
  }
}

type AgentOp =
  | { kind: 'insert_block'; idx: number; markdown: string }
  | { kind: 'replace_block'; idx: number; markdown: string }
  | { kind: 'delete_block'; idx: number }
  | { kind: 'patch_block'; idx: number; tag: string }

const agentOpArb: fc.Arbitrary<AgentOp> = fc.oneof(
  fc.record({
    kind: fc.constant('insert_block' as const),
    idx: fc.nat(12),
    markdown: fc.constantFrom(
      'Agent inserted note',
      '## Agent Heading',
      '- Agent bullet item',
      'Agent paragraph with **bold**',
    ),
  }),
  fc.record({
    kind: fc.constant('replace_block' as const),
    idx: fc.nat(12),
    markdown: fc.constantFrom(
      'Replaced by Agent v1',
      '### Replaced Heading',
      'Replaced concise text',
    ),
  }),
  fc.record({
    kind: fc.constant('delete_block' as const),
    idx: fc.nat(12),
  }),
  fc.record({
    kind: fc.constant('patch_block' as const),
    idx: fc.nat(12),
    tag: fc.constantFrom('v1', 'v2', 'agent-patched', 'rev-9'),
  }),
)

async function applyAgentOp(
  sqlDriver: SqliteAsyncDriver,
  roomManager: YjsRoomManager,
  recordId: string,
  op: AgentOp,
): Promise<void> {
  const room = await roomManager.openRoomAsync(sqlDriver, COLLECTION, recordId)
  const curDoc = normalizeEditorDoc(yDocToEditorDoc(room.ydoc)).doc
  const topBlocks = curDoc.content
  if (topBlocks.length === 0) return

  if (op.kind === 'insert_block') {
    if (topBlocks.length >= 24) return
    const after = topBlocks[op.idx % topBlocks.length]!
    const afterBlockId = editorNodeBlockId(after)
    await mutateEditorBlockAsync(sqlDriver, COLLECTION, recordId, {
      op: 'insert_block',
      afterBlockId: afterBlockId || undefined,
      markdown: op.markdown,
    })
    return
  }

  if (op.kind === 'replace_block') {
    const target = topBlocks[op.idx % topBlocks.length]!
    const blockId = editorNodeBlockId(target)
    if (!blockId) return
    await mutateEditorBlockAsync(sqlDriver, COLLECTION, recordId, {
      op: 'replace_block',
      blockId,
      markdown: op.markdown,
    })
    return
  }

  if (op.kind === 'delete_block') {
    if (topBlocks.length <= 1) return
    const target = topBlocks[op.idx % topBlocks.length]!
    const blockId = editorNodeBlockId(target)
    if (!blockId) return
    await mutateEditorBlockAsync(sqlDriver, COLLECTION, recordId, {
      op: 'delete_block',
      blockId,
    })
    return
  }

  if (op.kind === 'patch_block') {
    // Prefer an editorBlock if one exists, otherwise patch heading/paragraph/codeBlock attrs
    const editorBlocks = topBlocks.filter((n) => n.type === 'editorBlock')
    if (editorBlocks.length > 0) {
      const target = editorBlocks[op.idx % editorBlocks.length]!
      const blockId = editorNodeBlockId(target)
      if (!blockId) return
      await mutateEditorBlockAsync(sqlDriver, COLLECTION, recordId, {
        op: 'patch_block',
        blockId,
        data: { title: `Patched-${op.tag}`, patchedBy: 'agent' },
      })
      return
    }
    const headings = topBlocks.filter((n) => n.type === 'heading')
    if (headings.length > 0) {
      const target = headings[op.idx % headings.length]!
      const blockId = editorNodeBlockId(target)
      if (!blockId) return
      await mutateEditorBlockAsync(sqlDriver, COLLECTION, recordId, {
        op: 'patch_block',
        blockId,
        attrs: { level: ((op.idx % 3) + 1) as 1 | 2 | 3 },
      })
    }
  }
}

// ---------------------------------------------------------------------------
// Chaos RealtimeBusPort (Out-of-order & Duplicate Delivery for Dual-Pod Tests)
// ---------------------------------------------------------------------------

class ChaosRealtimeBus implements RealtimeBusPort {
  readonly driver = 'memory-chaos-pbt'
  readonly isDistributed = true
  readonly nodeId = 'chaos-bus'

  private readonly listeners = new Map<string, Set<(msg: RealtimeMessage<unknown>) => void>>()
  readonly pending: Array<{ channel: string; msg: RealtimeMessage<unknown> }> = []
  readonly history: Array<{ channel: string; msg: RealtimeMessage<unknown> }> = []

  publish<T = unknown>(channel: string, payload: T): void {
    const msg: RealtimeMessage<unknown> = {
      channel,
      payload,
      originNodeId: this.nodeId,
      ts: Date.now(),
    }
    this.pending.push({ channel, msg })
    this.history.push({ channel, msg })
  }

  subscribe<T = unknown>(
    channel: string,
    handler: (message: RealtimeMessage<T>) => void,
  ): () => void {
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

  deliverOneAt(rawIdx: number, duplicate = false): boolean {
    if (this.pending.length === 0) return false
    const idx = rawIdx % this.pending.length
    const entry = duplicate ? this.pending[idx]! : this.pending.splice(idx, 1)[0]!
    this.dispatch(entry)
    return true
  }

  redeliverHistoricalAt(rawIdx: number): boolean {
    if (this.history.length === 0) return false
    const entry = this.history[rawIdx % this.history.length]!
    this.dispatch(entry)
    return true
  }

  flushAllOutOfOrder(seed: number): void {
    let s = Math.abs(seed) + 1
    while (this.pending.length > 0) {
      s = (s * 1664525 + 1013904223) >>> 0
      const idx = s % this.pending.length
      const entry = this.pending.splice(idx, 1)[0]!
      this.dispatch(entry)
    }
  }

  private dispatch(entry: { channel: string; msg: RealtimeMessage<unknown> }): void {
    const subs = this.listeners.get(entry.channel)
    if (!subs) return
    for (const fn of [...subs]) {
      fn(entry.msg)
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

// ---------------------------------------------------------------------------
// Cleanup registry
// ---------------------------------------------------------------------------

const cleanupFns: Array<() => void> = []

afterEach(() => {
  while (cleanupFns.length > 0) {
    try {
      cleanupFns.pop()!()
    } catch {
      /* ignore teardown errors */
    }
  }
  resetYjsMultiplexClientsForTest()
  resetYjsDraftStoreForTest()
})

// ---------------------------------------------------------------------------
// Suite 1 — Multi-Peer + Agent + Offline Reconnect + Compaction + Rollback SEC
// ---------------------------------------------------------------------------

describe('Fullstack Concurrency PBT', () => {
  type Suite1Step =
    | { kind: 'peerA'; op: EditorOp }
    | { kind: 'peerB'; op: EditorOp }
    | { kind: 'agent'; op: AgentOp }
    | { kind: 'disconnectB' }
    | { kind: 'reconnectB' }
    | { kind: 'compact' }
    | { kind: 'project' }
    | { kind: 'rollback' }

  const suite1StepArb: fc.Arbitrary<Suite1Step> = fc.oneof(
    { weight: 5, arbitrary: editorOpArb.map((op) => ({ kind: 'peerA' as const, op })) },
    { weight: 5, arbitrary: editorOpArb.map((op) => ({ kind: 'peerB' as const, op })) },
    { weight: 3, arbitrary: agentOpArb.map((op) => ({ kind: 'agent' as const, op })) },
    { weight: 2, arbitrary: fc.constant<Suite1Step>({ kind: 'disconnectB' }) },
    { weight: 2, arbitrary: fc.constant<Suite1Step>({ kind: 'reconnectB' }) },
    { weight: 2, arbitrary: fc.constant<Suite1Step>({ kind: 'compact' }) },
    { weight: 2, arbitrary: fc.constant<Suite1Step>({ kind: 'project' }) },
    { weight: 1, arbitrary: fc.constant<Suite1Step>({ kind: 'rollback' }) },
  )

  test(
    'Suite 1 — [I1][I2][I6][I7][I8][I9] Multi-Peer + Agent + Offline Reconnect + Compaction + Rollback SEC convergence',
    async () => {
      let runIdx = 0
      await fc.assert(
        fc.asyncProperty(
          fc.array(suite1StepArb, { minLength: 15, maxLength: 24 }),
          async (steps) => {
            runIdx += 1
            const recordId = `s1-doc-${runIdx}`
            const docPath = `${COLLECTION}/${recordId}`
            const workspaceId = 'ws-s1'

            resetYjsMultiplexClientsForTest()
            resetYjsDraftStoreForTest()

            const sqliteDb = openSqlite(':memory:')
            createLatestSchema(sqliteDb)

            const roomManager = new YjsRoomManager({ compactionThreshold: 12 })
            const deps = createGatewayDeps({ sqliteDb, recordId })
            const gateway = createYjsWsGateway(
              { ctx: deps.ctx, db: deps.db, tags: deps.tags },
              { roomManager, projectDebounceMs: 20, mountHttpWs: false, realtime: null },
            )

            let activityCount = 0
            const bumpActivity = () => {
              activityCount += 1
            }

            let peerA: ManagedPeer | null = null
            let peerB: ManagedPeer | null = null

            try {
              const seedDoc = makeInitialDoc()
              await writeEditorContentAsync(deps.sqlDriver, COLLECTION, recordId, '', {
                doc: seedDoc,
                ensureYjs: true,
              })

              const prefetch = await readEditorYjsSnapshotAsync(deps.sqlDriver, COLLECTION, recordId)
              const prefetchB64 = prefetch ? uint8ToBase64(prefetch.state) : undefined

              peerA = await createManagedPeer({
                name: 'peerA',
                accountId: 'alice',
                workspaceId,
                docPath,
                gateway,
                onActivity: bumpActivity,
                initialYjsSnapshotBase64: prefetchB64,
              })
              peerB = await createManagedPeer({
                name: 'peerB',
                accountId: 'bob',
                workspaceId,
                docPath,
                gateway,
                onActivity: bumpActivity,
                initialYjsSnapshotBase64: prefetchB64,
              })

              await waitForNetworkQuiescence(() => activityCount)

              // Save early snapshot for forward history rollback
              let rollbackSnapshot: EditorDoc = cloneEditorNode(seedDoc)
              let rollbackUsed = false
              let observedOfflineDraft = false

              for (let i = 0; i < steps.length; i += 1) {
                const step = steps[i]!
                if (i === 3) {
                  const room = await roomManager.openRoomAsync(deps.sqlDriver, COLLECTION, recordId)
                  rollbackSnapshot = cloneEditorNode(
                    normalizeEditorDoc(yDocToEditorDoc(room.ydoc)).doc,
                  )
                }

                switch (step.kind) {
                  case 'peerA':
                    applyEditorOp(peerA.editor, step.op)
                    break
                  case 'peerB':
                    applyEditorOp(peerB.editor, step.op)
                    if (!peerB.getOnline() && peerB.session.getStatus().hasUnsyncedDraft) {
                      observedOfflineDraft = true
                    }
                    break
                  case 'agent':
                    await applyAgentOp(deps.sqlDriver, roomManager, recordId, step.op)
                    break
                  case 'disconnectB':
                    peerB.disconnect()
                    assert.equal(peerB.session.getStatus().status, 'offline')
                    break
                  case 'reconnectB':
                    await peerB.reconnect()
                    await waitForNetworkQuiescence(() => activityCount)
                    break
                  case 'compact':
                    await compactYjsDocAsync(deps.sqlDriver, COLLECTION, recordId, { minUpdates: 1 })
                    break
                  case 'project':
                    await roomManager.projectRoomAsync(deps.sqlDriver, COLLECTION, recordId)
                    break
                  case 'rollback':
                    if (!rollbackUsed) {
                      rollbackUsed = true
                      await writeEditorContentAsync(deps.sqlDriver, COLLECTION, recordId, '', {
                        doc: rollbackSnapshot,
                        skipMerge: true,
                        yjsOrigin: 'history-rollback',
                      })
                    }
                    break
                }

                // Allow async gateway frame queues to interleave naturally
                if (i % 3 === 0) {
                  await new Promise((r) => setTimeout(r, 1))
                }
              }

              // Reconnect Peer B if still offline, drain all network traffic, and project
              if (!peerB.getOnline()) {
                await peerB.reconnect()
              }
              await waitForNetworkQuiescence(() => activityCount, 60)

              // Ensure both peers settled to synced
              assert.equal(peerA.session.getStatus().status, 'synced', 'peerA must be synced at quiescence')
              assert.equal(peerB.session.getStatus().status, 'synced', 'peerB must be synced at quiescence')
              if (observedOfflineDraft) {
                assert.equal(
                  peerB.session.getStatus().hasUnsyncedDraft,
                  false,
                  'peerB unsynced draft must clear after reconnect & SYNC_ACK',
                )
              }

              // Final projection to SQLite derived tables
              await roomManager.projectRoomAsync(deps.sqlDriver, COLLECTION, recordId)

              const room = await roomManager.openRoomAsync(deps.sqlDriver, COLLECTION, recordId)
              const loaded = await loadYjsDocStateAsync(deps.sqlDriver, COLLECTION, recordId, { autoGenesis: false })
              try {
                // I9 SEC Convergence: Y.Doc CRDT state equivalence across Peer A, Peer B, Room, SQLite
                assertYDocsEquivalent(peerA.session.ydoc, peerB.session.ydoc, `run#${runIdx} peerA<->peerB`)
                assertYDocsEquivalent(peerA.session.ydoc, room.ydoc, `run#${runIdx} peerA<->room`)
                assertYDocsEquivalent(room.ydoc, loaded.ydoc, `run#${runIdx} room<->sqlite`)

                // I9 SEC Convergence: Decoded EditorDoc 100% identical across all 5 layers
                const jsonA = editorToCanonicalJson(peerA.editor)
                const jsonB = editorToCanonicalJson(peerB.editor)
                const jsonRoom = yDocToCanonicalJson(room.ydoc)
                const jsonSqlite = yDocToCanonicalJson(loaded.ydoc)
                const derivedBlocks = await listEditorBlocksAsync(deps.sqlDriver, COLLECTION, recordId)
                const jsonDerived = canonicalDocJson(blockRowsToDoc(derivedBlocks))

                assert.equal(jsonA, jsonB, `run#${runIdx}: Peer A editor.state.doc !== Peer B editor.state.doc`)
                assert.equal(jsonA, jsonRoom, `run#${runIdx}: Peer A editor.state.doc !== Server Room Y.Doc`)
                assert.equal(jsonRoom, jsonSqlite, `run#${runIdx}: Server Room Y.Doc !== SQLite loadYjsDocState`)
                assert.equal(jsonRoom, jsonDerived, `run#${runIdx}: Server Room Y.Doc !== derived editor_blocks`)

                // I1 / I2 / I3: Strict ProseMirror invariants on both frontend editors
                assertEditorInvariants(peerA.editor.state, {
                  checkIdCounts: true,
                  checkEditorBlockIdSync: true,
                  label: `Suite1-run#${runIdx}-peerA`,
                })
                assertEditorInvariants(peerB.editor.state, {
                  checkIdCounts: true,
                  checkEditorBlockIdSync: true,
                  label: `Suite1-run#${runIdx}-peerB`,
                })

                // I6 / I7 / I8: Single genesis row & monotonic watermarks
                const snapCount = sqliteDb
                  .prepare(
                    'SELECT COUNT(*) AS cnt FROM editor_yjs_snapshots WHERE collection = ? AND record_id = ?',
                  )
                  .get(COLLECTION, recordId) as { cnt: number }
                assert.equal(snapCount.cnt, 1, `run#${runIdx} [I6]: exactly 1 genesis snapshot row`)

                const wm = await readYjsWatermarksAsync(deps.sqlDriver, COLLECTION, recordId)
                assert.ok(wm, `run#${runIdx}: watermarks row must exist`)
                assert.ok(
                  wm.compactedSeq >= 0 && wm.compactedSeq <= wm.headSeq,
                  `run#${runIdx} [I7]: 0 <= compactedSeq (${wm.compactedSeq}) <= headSeq (${wm.headSeq})`,
                )
                assert.equal(
                  wm.projectedSeq,
                  wm.headSeq,
                  `run#${runIdx} [I8]: projectedSeq (${wm.projectedSeq}) must equal headSeq (${wm.headSeq})`,
                )
              } finally {
                loaded.ydoc.destroy()
              }
            } finally {
              peerA?.destroy()
              peerB?.destroy()
              gateway.dispose()
              sqliteDb.close()
            }
          },
        ),
        { numRuns: 16 },
      )
    },
    30_000,
  )

  // -------------------------------------------------------------------------
  // Suite 2 — [I9] Read-Only & Live Permission Revocation Concurrent Fuzzing
  // -------------------------------------------------------------------------

  type Suite2Step =
    | { kind: 'peerA'; op: EditorOp }
    | { kind: 'agent'; op: AgentOp }
    | { kind: 'viewerForgeValid'; tag: string }
    | { kind: 'viewerForgeGarbage'; bytes: number[] }
    | { kind: 'revokeB' }
    | { kind: 'peerBLocalEdit'; text: string }
    | { kind: 'peerBForgeValid'; tag: string }

  const suite2StepArb: fc.Arbitrary<Suite2Step> = fc.oneof(
    { weight: 4, arbitrary: editorOpArb.map((op) => ({ kind: 'peerA' as const, op })) },
    { weight: 3, arbitrary: agentOpArb.map((op) => ({ kind: 'agent' as const, op })) },
    {
      weight: 3,
      arbitrary: fc.constantFrom('V1', 'V2', 'V3', 'V4').map((tag) => ({
        kind: 'viewerForgeValid' as const,
        tag,
      })),
    },
    {
      weight: 2,
      arbitrary: fc
        .array(fc.integer({ min: 0, max: 255 }), { minLength: 1, maxLength: 12 })
        .map((bytes) => ({ kind: 'viewerForgeGarbage' as const, bytes })),
    },
    { weight: 2, arbitrary: fc.constant<Suite2Step>({ kind: 'revokeB' }) },
    {
      weight: 3,
      arbitrary: fc.constantFrom(' [local-b-1]', ' [local-b-2]', ' [draft-keep]').map((text) => ({
        kind: 'peerBLocalEdit' as const,
        text,
      })),
    },
    {
      weight: 3,
      arbitrary: fc.constantFrom('R1', 'R2', 'R3').map((tag) => ({
        kind: 'peerBForgeValid' as const,
        tag,
      })),
    },
  )

  function craftMaliciousUpdate(baseYdoc: Y.Doc, sentinel: string): Uint8Array {
    const forged = new Y.Doc({ gc: true })
    try {
      Y.applyUpdate(forged, Y.encodeStateAsUpdate(baseYdoc))
      const svBefore = Y.encodeStateVector(forged)
      const frag = forged.getXmlFragment('default')
      const el = new Y.XmlElement('paragraph')
      el.setAttribute('blockId', `mal${Math.random().toString(36).slice(2, 8)}`)
      const txt = new Y.XmlText()
      txt.insert(0, sentinel)
      el.insert(0, [txt])
      frag.insert(frag.length, [el])
      return Y.encodeStateAsUpdate(forged, svBefore)
    } finally {
      forged.destroy()
    }
  }

  test(
    'Suite 2 — [I9] Read-only & live revokeDocAccess concurrent fuzzing blocks all unauthorized SYNC_UPDATEs while preserving revoked local drafts',
    async () => {
      let runIdx = 0
      await fc.assert(
        fc.asyncProperty(
          fc.array(suite2StepArb, { minLength: 14, maxLength: 22 }),
          async (steps) => {
            runIdx += 1
            const recordId = `s2-doc-${runIdx}`
            const docPath = `${COLLECTION}/${recordId}`
            const workspaceId = 'ws-s2'

            resetYjsMultiplexClientsForTest()
            resetYjsDraftStoreForTest()

            const sqliteDb = openSqlite(':memory:')
            createLatestSchema(sqliteDb)

            const permissions = new Map<string, AccountPerm>([
              ['alice', 'write'],
              ['bob', 'write'],
              ['viewer', 'read'],
            ])

            const roomManager = new YjsRoomManager({ compactionThreshold: 20 })
            const deps = createGatewayDeps({ sqliteDb, recordId, permissions })
            const gateway = createYjsWsGateway(
              { ctx: deps.ctx, db: deps.db, tags: deps.tags },
              { roomManager, projectDebounceMs: 20, mountHttpWs: false, realtime: null },
            )

            let activityCount = 0
            const bumpActivity = () => {
              activityCount += 1
            }

            let peerA: ManagedPeer | null = null
            let peerB: ManagedPeer | null = null
            let peerC: ManagedPeer | null = null

            try {
              const seedDoc = makeInitialDoc()
              await writeEditorContentAsync(deps.sqlDriver, COLLECTION, recordId, '', {
                doc: seedDoc,
                ensureYjs: true,
              })

              peerA = await createManagedPeer({
                name: 'peerA',
                accountId: 'alice',
                workspaceId,
                docPath,
                gateway,
                onActivity: bumpActivity,
              })
              peerB = await createManagedPeer({
                name: 'peerB',
                accountId: 'bob',
                workspaceId,
                docPath,
                gateway,
                onActivity: bumpActivity,
              })
              peerC = await createManagedPeer({
                name: 'peerC-ro',
                accountId: 'viewer',
                workspaceId,
                docPath,
                gateway,
                onActivity: bumpActivity,
              })

              await waitForNetworkQuiescence(() => activityCount)

              assert.equal(peerA.session.getStatus().status, 'synced')
              assert.equal(peerB.session.getStatus().status, 'synced')
              assert.equal(peerC.session.getStatus().status, 'read-only')
              assert.equal(peerC.session.getStatus().writable, false)

              let revokedB = false
              let postRevokeDraftMarker: string | null = null

              const triggerRevokeB = async () => {
                if (revokedB) return
                revokedB = true
                permissions.set('bob', 'none')
                const count = revokeDocAccess(docPath, { accountId: 'bob', workspaceId })
                assert.equal(count, 1, 'revokeDocAccess must affect Bob')
                await waitForNetworkQuiescence(() => activityCount)
                assert.equal(peerB!.session.getStatus().status, 'revoked')
                assert.equal(peerB!.session.getStatus().writable, false)
              }

              for (let i = 0; i < steps.length; i += 1) {
                const step = steps[i]!
                // Guarantee Bob is revoked by halfway through every run so post-revoke attacks are always exercised
                if (!revokedB && i === Math.floor(steps.length / 2)) {
                  await triggerRevokeB()
                }

                switch (step.kind) {
                  case 'peerA':
                    applyEditorOp(peerA.editor, step.op)
                    break
                  case 'agent':
                    await applyAgentOp(deps.sqlDriver, roomManager, recordId, step.op)
                    break
                  case 'viewerForgeValid': {
                    const forged = craftMaliciousUpdate(
                      peerC.session.ydoc,
                      `UNAUTH_VIEWER_${runIdx}_${i}_${step.tag}`,
                    )
                    peerC.injectRawFrame({
                      type: YJS_WIRE_MSG.SYNC_UPDATE,
                      docPath,
                      update: forged,
                    })
                    break
                  }
                  case 'viewerForgeGarbage': {
                    peerC.injectRawFrame({
                      type: YJS_WIRE_MSG.SYNC_UPDATE,
                      docPath,
                      update: new Uint8Array(step.bytes),
                    })
                    break
                  }
                  case 'revokeB': {
                    await triggerRevokeB()
                    break
                  }
                  case 'peerBLocalEdit': {
                    const pos = nearestTextPos(peerB.editor, 0.5, 1)
                    if (pos !== null) {
                      peerB.editor.commands.setTextSelection(pos)
                      if (revokedB) {
                        const marker = `LOCAL_DRAFT_${runIdx}_${i}`
                        postRevokeDraftMarker = marker
                        peerB.editor.commands.insertContent(` ${marker}`)
                      } else {
                        peerB.editor.commands.insertContent(step.text)
                      }
                    } else if (revokedB) {
                      const marker = `LOCAL_DRAFT_${runIdx}_${i}`
                      postRevokeDraftMarker = marker
                      peerB.editor.commands.insertContentAt(peerB.editor.state.doc.content.size, {
                        type: 'paragraph',
                        content: [{ type: 'text', text: marker }],
                      })
                    }
                    break
                  }
                  case 'peerBForgeValid': {
                    if (revokedB) {
                      const forged = craftMaliciousUpdate(
                        peerB.session.ydoc,
                        `UNAUTH_REVOKED_${runIdx}_${i}_${step.tag}`,
                      )
                      peerB.injectRawFrame({
                        type: YJS_WIRE_MSG.SYNC_UPDATE,
                        docPath,
                        update: forged,
                      })
                    }
                    break
                  }
                }
              }

              // Ensure post-revoke local edit is exercised at least once per run
              if (!revokedB) {
                await triggerRevokeB()
              }
              if (!postRevokeDraftMarker) {
                postRevokeDraftMarker = `LOCAL_DRAFT_${runIdx}_FINAL`
                const pos = nearestTextPos(peerB.editor, 0.5, 1)
                if (pos !== null) {
                  peerB.editor.commands.setTextSelection(pos)
                  peerB.editor.commands.insertContent(` ${postRevokeDraftMarker}`)
                } else {
                  peerB.editor.commands.insertContentAt(peerB.editor.state.doc.content.size, {
                    type: 'paragraph',
                    content: [{ type: 'text', text: postRevokeDraftMarker }],
                  })
                }
                // Also fire one final forged frame post-revoke
                const forged = craftMaliciousUpdate(peerB.session.ydoc, `UNAUTH_REVOKED_${runIdx}_FINAL`)
                peerB.injectRawFrame({
                  type: YJS_WIRE_MSG.SYNC_UPDATE,
                  docPath,
                  update: forged,
                })
              }

              await waitForNetworkQuiescence(() => activityCount, 50)
              await roomManager.projectRoomAsync(deps.sqlDriver, COLLECTION, recordId)

              const room = await roomManager.openRoomAsync(deps.sqlDriver, COLLECTION, recordId)
              const loaded = await loadYjsDocStateAsync(deps.sqlDriver, COLLECTION, recordId, { autoGenesis: false })
              try {
                // Authorized writer (Peer A), Server Room, SQLite, and derived editor_blocks must converge 100%
                assertYDocsEquivalent(peerA.session.ydoc, room.ydoc, `Suite2-run#${runIdx} peerA<->room`)
                assertYDocsEquivalent(room.ydoc, loaded.ydoc, `Suite2-run#${runIdx} room<->sqlite`)

                const jsonA = editorToCanonicalJson(peerA.editor)
                const jsonRoom = yDocToCanonicalJson(room.ydoc)
                const jsonSqlite = yDocToCanonicalJson(loaded.ydoc)
                const jsonDerived = canonicalDocJson(
                  blockRowsToDoc(await listEditorBlocksAsync(deps.sqlDriver, COLLECTION, recordId)),
                )

                assert.equal(jsonA, jsonRoom, `Suite2-run#${runIdx}: Peer A !== Server Room`)
                assert.equal(jsonRoom, jsonSqlite, `Suite2-run#${runIdx}: Server Room !== SQLite`)
                assert.equal(jsonRoom, jsonDerived, `Suite2-run#${runIdx}: Server Room !== editor_blocks`)

                // Zero unauthorized writes may ever leak into Server Room / SQLite / Peer A
                assert.equal(
                  jsonRoom.includes('UNAUTH_VIEWER_'),
                  false,
                  `Suite2-run#${runIdx} [I9]: read-only viewer update leaked into server room!`,
                )
                assert.equal(
                  jsonRoom.includes('UNAUTH_REVOKED_'),
                  false,
                  `Suite2-run#${runIdx} [I9]: revoked peer update leaked into server room!`,
                )
                assert.equal(
                  jsonRoom.includes('LOCAL_DRAFT_'),
                  false,
                  `Suite2-run#${runIdx} [I9]: revoked peer local draft leaked into server room!`,
                )

                // Revoked Peer B keeps status === 'revoked', writable === false, and preserves its unsynced local draft!
                assert.equal(peerB.session.getStatus().status, 'revoked')
                assert.equal(peerB.session.getStatus().writable, false)
                assert.equal(peerB.session.getStatus().hasUnsyncedDraft, true)
                const peerBText = peerB.editor.state.doc.textContent
                assert.equal(
                  peerBText.includes(postRevokeDraftMarker),
                  true,
                  `Suite2-run#${runIdx}: revoked Peer B must preserve local draft "${postRevokeDraftMarker}" non-destructively`,
                )

                // Read-only Peer C keeps status === 'read-only' and receives Peer A's live edits
                assert.equal(peerC.session.getStatus().status, 'read-only')
                assert.equal(peerC.session.getStatus().writable, false)
                assert.equal(
                  editorToCanonicalJson(peerC.editor),
                  jsonRoom,
                  `Suite2-run#${runIdx}: read-only Peer C must stay converged with server room`,
                )

                // Invariants on all editors
                assertEditorInvariants(peerA.editor.state, {
                  checkIdCounts: true,
                  checkEditorBlockIdSync: true,
                  label: `Suite2-run#${runIdx}-peerA`,
                })
                assertEditorInvariants(peerB.editor.state, {
                  checkIdCounts: true,
                  checkEditorBlockIdSync: true,
                  label: `Suite2-run#${runIdx}-peerB`,
                })
                assertEditorInvariants(peerC.editor.state, {
                  checkIdCounts: true,
                  checkEditorBlockIdSync: true,
                  label: `Suite2-run#${runIdx}-peerC`,
                })
              } finally {
                loaded.ydoc.destroy()
              }
            } finally {
              peerA?.destroy()
              peerB?.destroy()
              peerC?.destroy()
              gateway.dispose()
              sqliteDb.close()
            }
          },
        ),
        { numRuns: 14 },
      )
    },
    30_000,
  )

  // -------------------------------------------------------------------------
  // Suite 3 — [I7][I8][I9] Dual-Pod Out-of-Order / Duplicate Broadcast + Compaction
  // -------------------------------------------------------------------------

  type Suite3Step =
    | { kind: 'peerA'; op: EditorOp }
    | { kind: 'peerB'; op: EditorOp }
    | { kind: 'deliverOutOfOrder'; idx: number }
    | { kind: 'duplicatePending'; idx: number }
    | { kind: 'redeliverHistory'; idx: number }
    | { kind: 'compactPod'; pod: 1 | 2 }
    | { kind: 'projectPod'; pod: 1 | 2 }

  const suite3StepArb: fc.Arbitrary<Suite3Step> = fc.oneof(
    { weight: 5, arbitrary: editorOpArb.map((op) => ({ kind: 'peerA' as const, op })) },
    { weight: 5, arbitrary: editorOpArb.map((op) => ({ kind: 'peerB' as const, op })) },
    {
      weight: 4,
      arbitrary: fc.nat(32).map((idx) => ({ kind: 'deliverOutOfOrder' as const, idx })),
    },
    {
      weight: 3,
      arbitrary: fc.nat(32).map((idx) => ({ kind: 'duplicatePending' as const, idx })),
    },
    {
      weight: 2,
      arbitrary: fc.nat(32).map((idx) => ({ kind: 'redeliverHistory' as const, idx })),
    },
    {
      weight: 2,
      arbitrary: fc.constantFrom(1 as const, 2 as const).map((pod) => ({
        kind: 'compactPod' as const,
        pod,
      })),
    },
    {
      weight: 2,
      arbitrary: fc.constantFrom(1 as const, 2 as const).map((pod) => ({
        kind: 'projectPod' as const,
        pod,
      })),
    },
  )

  test(
    'Suite 3 — [I7][I8][I9] Dual-Pod RealtimeBusPort out-of-order / duplicate broadcast + concurrent compaction converges bit-for-bit',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'biu-yjs-p4-dualpod-'))
      cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }))

      let runIdx = 0
      await fc.assert(
        fc.asyncProperty(
          fc.array(suite3StepArb, { minLength: 15, maxLength: 24 }),
          fc.integer({ min: 1, max: 10_000 }),
          async (steps, flushSeed) => {
            runIdx += 1
            const recordId = `s3-doc-${runIdx}`
            const docPath = `${COLLECTION}/${recordId}`
            const workspaceId = 'ws-s3'
            const sqlitePath = join(dir, `shared-${runIdx}.sqlite`)

            resetYjsMultiplexClientsForTest()
            resetYjsDraftStoreForTest()

            const dbPod1 = openSqlite(sqlitePath)
            createLatestSchema(dbPod1)
            const dbPod2 = openSqlite(sqlitePath)

            const bus = new ChaosRealtimeBus()

            const rmPod1 = new YjsRoomManager({ compactionThreshold: 8 })
            const rmPod2 = new YjsRoomManager({ compactionThreshold: 8 })

            const deps1 = createGatewayDeps({ sqliteDb: dbPod1, sqlitePath, recordId })
            const deps2 = createGatewayDeps({ sqliteDb: dbPod2, sqlitePath, recordId })

            const gwPod1 = createYjsWsGateway(
              { ctx: deps1.ctx, db: deps1.db, tags: deps1.tags },
              { roomManager: rmPod1, realtime: bus, projectDebounceMs: 25, mountHttpWs: false },
            )
            const gwPod2 = createYjsWsGateway(
              { ctx: deps2.ctx, db: deps2.db, tags: deps2.tags },
              { roomManager: rmPod2, realtime: bus, projectDebounceMs: 25, mountHttpWs: false },
            )

            let activityCount = 0
            const bumpActivity = () => {
              activityCount += 1
            }

            let peerA: ManagedPeer | null = null
            let peerB: ManagedPeer | null = null

            try {
              const seedDoc = makeInitialDoc()
              await writeEditorContentAsync(deps1.sqlDriver, COLLECTION, recordId, '', {
                doc: seedDoc,
                ensureYjs: true,
              })

              // Peer A connects to Pod 1; Peer B connects to Pod 2
              peerA = await createManagedPeer({
                name: 'peerA-pod1',
                accountId: 'alice',
                workspaceId,
                docPath,
                gateway: gwPod1,
                onActivity: bumpActivity,
              })
              peerB = await createManagedPeer({
                name: 'peerB-pod2',
                accountId: 'bob',
                workspaceId,
                docPath,
                gateway: gwPod2,
                onActivity: bumpActivity,
              })

              await waitForNetworkQuiescence(() => activityCount)
              bus.flushAllOutOfOrder(flushSeed)
              await waitForNetworkQuiescence(() => activityCount)

              for (let i = 0; i < steps.length; i += 1) {
                const step = steps[i]!
                switch (step.kind) {
                  case 'peerA':
                    applyEditorOp(peerA.editor, step.op)
                    break
                  case 'peerB':
                    applyEditorOp(peerB.editor, step.op)
                    break
                  case 'deliverOutOfOrder':
                    bus.deliverOneAt(step.idx, false)
                    break
                  case 'duplicatePending':
                    bus.deliverOneAt(step.idx, true)
                    break
                  case 'redeliverHistory':
                    bus.redeliverHistoricalAt(step.idx)
                    break
                  case 'compactPod':
                    await compactYjsDocAsync(step.pod === 1 ? deps1.sqlDriver : deps2.sqlDriver, COLLECTION, recordId, {
                      minUpdates: 1,
                    })
                    break
                  case 'projectPod':
                    if (step.pod === 1) await rmPod1.projectRoomAsync(deps1.sqlDriver, COLLECTION, recordId)
                    else await rmPod2.projectRoomAsync(deps2.sqlDriver, COLLECTION, recordId)
                    break
                }

                if (i % 3 === 0) {
                  await new Promise((r) => setTimeout(r, 1))
                }
              }

              // Drain all local WS frames, flush chaos bus out-of-order, redeliver a duplicate burst, and drain again
              for (let drain = 0; drain < 6; drain += 1) {
                await waitForNetworkQuiescence(() => activityCount, 50)
                if (bus.pending.length === 0) break
                bus.flushAllOutOfOrder(flushSeed + drain * 7)
              }
              for (let r = 0; r < Math.min(4, bus.history.length); r += 1) {
                bus.redeliverHistoricalAt(flushSeed + r)
              }
              for (let drain = 0; drain < 4; drain += 1) {
                await waitForNetworkQuiescence(() => activityCount, 50)
                if (bus.pending.length === 0) break
                bus.flushAllOutOfOrder(flushSeed + 100 + drain)
              }

              // Final compaction & projection across pods
              await compactYjsDocAsync(deps1.sqlDriver, COLLECTION, recordId, { minUpdates: 1 })
              await rmPod1.projectRoomAsync(deps1.sqlDriver, COLLECTION, recordId)
              await rmPod2.projectRoomAsync(deps2.sqlDriver, COLLECTION, recordId)

              const room1 = await rmPod1.openRoomAsync(deps1.sqlDriver, COLLECTION, recordId)
              const room2 = await rmPod2.openRoomAsync(deps2.sqlDriver, COLLECTION, recordId)
              const loaded = await loadYjsDocStateAsync(deps1.sqlDriver, COLLECTION, recordId, { autoGenesis: false })
              try {
                // Bit-level Yjs CRDT state equivalence across both Pods, both Clients, and SQLite
                assertYDocsEquivalent(room1.ydoc, room2.ydoc, `Suite3-run#${runIdx} pod1<->pod2`)
                assertYDocsEquivalent(peerA.session.ydoc, peerB.session.ydoc, `Suite3-run#${runIdx} peerA<->peerB`)
                assertYDocsEquivalent(peerA.session.ydoc, room1.ydoc, `Suite3-run#${runIdx} peerA<->pod1`)
                assertYDocsEquivalent(room1.ydoc, loaded.ydoc, `Suite3-run#${runIdx} pod1<->sqlite`)

                // Canonical structural equivalence across all 6 views
                const jsonA = editorToCanonicalJson(peerA.editor)
                const jsonB = editorToCanonicalJson(peerB.editor)
                const jsonPod1 = yDocToCanonicalJson(room1.ydoc)
                const jsonPod2 = yDocToCanonicalJson(room2.ydoc)
                const jsonSqlite = yDocToCanonicalJson(loaded.ydoc)
                const jsonDerived = canonicalDocJson(
                  blockRowsToDoc(await listEditorBlocksAsync(deps1.sqlDriver, COLLECTION, recordId)),
                )

                assert.equal(jsonA, jsonB, `Suite3-run#${runIdx}: Peer A !== Peer B`)
                assert.equal(jsonA, jsonPod1, `Suite3-run#${runIdx}: Peer A !== Pod 1`)
                assert.equal(jsonPod1, jsonPod2, `Suite3-run#${runIdx}: Pod 1 !== Pod 2`)
                assert.equal(jsonPod1, jsonSqlite, `Suite3-run#${runIdx}: Pod 1 !== SQLite`)
                assert.equal(jsonPod1, jsonDerived, `Suite3-run#${runIdx}: Pod 1 !== editor_blocks`)

                // I1 / I2 / I3 on both frontend editors
                assertEditorInvariants(peerA.editor.state, {
                  checkIdCounts: true,
                  checkEditorBlockIdSync: true,
                  label: `Suite3-run#${runIdx}-peerA`,
                })
                assertEditorInvariants(peerB.editor.state, {
                  checkIdCounts: true,
                  checkEditorBlockIdSync: true,
                  label: `Suite3-run#${runIdx}-peerB`,
                })

                // I7 / I8 SQLite watermarks
                const wm = await readYjsWatermarksAsync(deps1.sqlDriver, COLLECTION, recordId)
                assert.ok(wm, `Suite3-run#${runIdx}: watermarks row must exist`)
                assert.ok(
                  wm.compactedSeq >= 0 && wm.compactedSeq <= wm.headSeq,
                  `Suite3-run#${runIdx} [I7]: 0 <= compactedSeq (${wm.compactedSeq}) <= headSeq (${wm.headSeq})`,
                )
                assert.equal(
                  wm.projectedSeq,
                  wm.headSeq,
                  `Suite3-run#${runIdx} [I8]: projectedSeq (${wm.projectedSeq}) must equal headSeq (${wm.headSeq})`,
                )
              } finally {
                loaded.ydoc.destroy()
              }
            } finally {
              peerA?.destroy()
              peerB?.destroy()
              gwPod1.dispose()
              gwPod2.dispose()
              await rmPod1.disposeAsync()
              await rmPod2.disposeAsync()
              dbPod1.close()
              dbPod2.close()
            }
          },
        ),
        { numRuns: 14 },
      )
    },
    30_000,
  )
})
