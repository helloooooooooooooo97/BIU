import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { isVitestRuntime } from '@biu/host-runtime/env'
import type { IncomingMessage } from 'node:http'
import type { Context } from 'cordis'
import { getAccountService } from '@biu/host-account'
import {
  currentAccountId,
  currentRequestWorkspaceId,
  runWithAccount,
  runWithRequestWorkspace,
} from '@biu/host-runtime/data-paths'
import {
  getRealtimePort,
  getSqlDriverPort,
  type RealtimeBusPort,
  type RealtimeMessage,
  type SqlDriverPort,
} from '@biu/host-runtime/ports'
import { resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import type { SqliteDbHandle } from '@biu/host-runtime/sqlite-bridge'
import {
  YjsRoomManager,
  registerYjsRoomManager,
  registerYjsRoomManagerForDriver,
  type YjsRoomManagerOptions,
  type YjsRoomUpdateEvent,
} from '@biu/host-storage/yjs-room-manager'
import {
  loadYjsDocState,
  loadYjsDocStateAsync,
  readYjsWatermarks,
  readYjsWatermarksAsync,
} from '@biu/host-storage/yjs-storage'
import { createSqlParams, queryNativeOrFallback } from '@biu/host-storage/sql-portable'
import {
  YJS_WIRE_MSG,
  base64ToUint8,
  decodeYjsWireFrame,
  encodeAwarenessRemoveUpdate,
  encodeYjsWireFrame,
  extractAwarenessClientClocks,
  uint8ToBase64,
  type YjsPermissionErrorCode,
  type YjsWireFrame,
} from '@biu/type-file-system/yjs-wire'
import { isEditorContentSpec, splitPath } from './db-query-helpers.ts'
import type { DatabaseHttpRouteContext } from './http-routes-shared.ts'
import type { DatabaseService } from './index.ts'
import type { TagStore } from './tags-store.ts'

const WS_OPEN = 1
const DEFAULT_PROJECT_DEBOUNCE_MS = 300
const DEFAULT_IDLE_EVICT_INTERVAL_MS = 60_000

export interface YjsGatewaySocket {
  readyState: number
  send(data: Uint8Array | Buffer | string): void
  on(event: 'message', listener: (data: unknown, isBinary?: boolean) => void): unknown
  on(event: 'close', listener: (...args: unknown[]) => void): unknown
  on(event: 'error', listener: (...args: unknown[]) => void): unknown
  close?(code?: number, reason?: string): void
}

export interface YjsWsGatewayOptions {
  /** Path to mount on `ctx.http.ws`. Defaults to `'/ws/yjs'`. */
  path?: string
  /** Optional externally managed `YjsRoomManager` instance. */
  roomManager?: YjsRoomManager
  /** Options forwarded when creating a default `YjsRoomManager`. */
  roomManagerOptions?: YjsRoomManagerOptions
  /** Debounce delay (ms) before calling `roomManager.projectRoom(...)`. Defaults to 300ms. */
  projectDebounceMs?: number
  /** Optional explicit `RealtimeBusPort` override (defaults to `getRealtimePort(ctx)`). */
  realtime?: RealtimeBusPort | null
  /** Optional explicit `SqlDriverPort` override (defaults to `getSqlDriverPort(ctx)`). */
  sqlDriver?: SqlDriverPort | null
  /** Whether to register on `ctx.http.ws`. Defaults to `true` when `ctx.http?.ws` is a function. */
  mountHttpWs?: boolean
}

export interface RevokeDocAccessOptions {
  accountId?: string
  workspaceId?: string
}

export interface YjsWsGatewayHandle {
  readonly gatewayId: string
  readonly roomManager: YjsRoomManager
  /** Attach a WebSocket (real or in-memory mock) to this multiplexed Yjs gateway. */
  attachSocket(
    socket: YjsGatewaySocket,
    opts?: { accountId?: string; workspaceId?: string; request?: IncomingMessage },
  ): void
  /** Revoke active subscriptions to `docPath` without tearing down the multiplexed WS connection. */
  revokeDocAccess(docPath: string, opts?: RevokeDocAccessOptions): number
  /** Immediately flush any pending debounced `projectRoom` timers. */
  flushPendingProjections(): void
  /** Immediately flush any pending debounced projections and await async projection completion. */
  flushPendingProjectionsAsync(): Promise<void>
  /** Tear down gateway, timers, realtime subscriptions, and `YjsRoomManager`. */
  dispose(): void
}

type YjsRealtimeBusPayload = {
  kind?: 'update' | 'awareness'
  gatewayId: string
  docPath: string
  collection?: string
  recordId?: string
  workspaceId: string
  origin?: string
  updates?: string[]
  payload?: string
  headSeq?: number
}

type DocSubscription = {
  docPath: string
  channelKey: string
  collection: string
  recordId: string
  workspaceId: string
  sqlDriver?: SqlDriverPort
  sqliteDb?: SqliteDbHandle
  writable: boolean
  unsubscribeRoom: () => void
}

type ClientSession = {
  socket: YjsGatewaySocket
  accountId: string
  workspaceId: string
  subs: Map<string, DocSubscription>
  closed: boolean
  queue: Promise<void>
}

type PeerAwarenessState = {
  latestPayload: Uint8Array
  clocks: Map<number, number>
}

type ActiveDocChannel = {
  channelKey: string
  docPath: string
  collection: string
  recordId: string
  workspaceId: string
  sqlDriver?: SqlDriverPort
  sqliteDb?: SqliteDbHandle
  clients: Set<ClientSession>
  peerAwareness: Map<ClientSession, PeerAwarenessState>
  remoteAwareness: Map<number, { clock: number; payload: Uint8Array }>
  writeChain: Promise<void>
  unsubscribeRealtime?: () => void
}

type PendingProjection = {
  timer: ReturnType<typeof setTimeout>
  sqlDriver?: SqlDriverPort
  sqliteDb?: SqliteDbHandle
  collection: string
  recordId: string
  workspaceId: string
  accountId: string
}

const activeGateways = new Set<YjsWsGatewayHandle>()
const activeSenderStorage = new AsyncLocalStorage<ClientSession>()

function normalizeDocPath(raw: string): string {
  const parts = splitPath(raw)
  return parts.length > 0 ? `/${parts.join('/')}` : '/'
}

function makeDocChannelKey(workspaceId: string, docPath: string): string {
  return `${workspaceId}\0${docPath}`
}

function makeRealtimeChannel(workspaceId: string, docPath: string): string {
  return `yjs:${workspaceId}:${docPath}`
}

function toUint8Array(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  }
  if (raw instanceof ArrayBuffer) {
    return new Uint8Array(raw)
  }
  if (Array.isArray(raw)) {
    const chunks: Buffer[] = []
    for (const part of raw) {
      if (Buffer.isBuffer(part)) {
        chunks.push(part)
      } else if (part instanceof Uint8Array) {
        chunks.push(Buffer.from(part.buffer, part.byteOffset, part.byteLength))
      } else if (part instanceof ArrayBuffer) {
        chunks.push(Buffer.from(part))
      } else {
        return null
      }
    }
    const merged = Buffer.concat(chunks)
    return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength)
  }
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  }
  return null
}

function sendFrame(socket: YjsGatewaySocket, frame: YjsWireFrame): boolean {
  if (socket.readyState !== WS_OPEN) return false
  try {
    socket.send(encodeYjsWireFrame(frame))
    return true
  } catch {
    return false
  }
}

function sendPermissionError(
  socket: YjsGatewaySocket,
  docPath: string,
  code: YjsPermissionErrorCode,
  message?: string,
): boolean {
  return sendFrame(socket, {
    type: YJS_WIRE_MSG.PERMISSION_ERROR,
    docPath,
    code,
    ...(message ? { message } : {}),
  })
}

function runInTenantContext<T>(accountId: string, workspaceId: string, fn: () => T): T {
  return runWithAccount(accountId, () => runWithRequestWorkspace(workspaceId, fn))
}

/**
 * Revoke live Yjs document access across all active gateways without closing the
 * underlying multiplexed WebSocket connection. Affected clients receive
 * `PERMISSION_ERROR(docPath, 'revoked')` and are unsubscribed from that document only.
 */
export function revokeDocAccess(docPath: string, opts?: RevokeDocAccessOptions): number {
  let total = 0
  for (const gateway of activeGateways) {
    total += gateway.revokeDocAccess(docPath, opts)
  }
  return total
}

export function createYjsWsGateway(
  deps: { ctx: Context; db: DatabaseService; tags: TagStore },
  opts?: YjsWsGatewayOptions,
): YjsWsGatewayHandle {
  const { ctx, db, tags } = deps
  const gatewayId = randomUUID()
  const roomManager = opts?.roomManager ?? new YjsRoomManager(opts?.roomManagerOptions)
  const ownsRoomManager = !opts?.roomManager
  const projectDebounceMs = Math.max(0, Math.floor(opts?.projectDebounceMs ?? DEFAULT_PROJECT_DEBOUNCE_MS))

  const registeredDbs = new Set<SqliteDbHandle>()
  const registeredDrivers = new Set<SqlDriverPort>()
  const clients = new Set<ClientSession>()
  const docChannels = new Map<string, ActiveDocChannel>()
  const pendingProjections = new Map<string, PendingProjection>()
  const inflightProjections = new Set<Promise<void>>()

  let disposed = false

  const resolveRealtime = (): RealtimeBusPort | undefined => {
    if (opts?.realtime !== undefined) return opts.realtime ?? undefined
    return getRealtimePort(ctx)
  }

  const resolveRootSqlDriver = (): SqlDriverPort | undefined => {
    if (opts?.sqlDriver !== undefined) return opts.sqlDriver ?? undefined
    return getSqlDriverPort(ctx)
  }

  const resolveWorkspaceSqlDriver = (workspaceId: string): SqlDriverPort | undefined => {
    const root = resolveRootSqlDriver()
    if (!root) return undefined
    const ws = String(workspaceId ?? '').trim()
    return typeof root.forWorkspace === 'function' ? root.forWorkspace(ws) : root
  }

  const ensureRoomManagerRegistered = (sqliteDb: SqliteDbHandle): void => {
    if (registeredDbs.has(sqliteDb)) return
    registerYjsRoomManager(sqliteDb, roomManager)
    registeredDbs.add(sqliteDb)
  }

  const ensureDriverRoomManagerRegistered = (driver: SqlDriverPort): void => {
    if (registeredDrivers.has(driver)) return
    registerYjsRoomManagerForDriver(driver, roomManager)
    registeredDrivers.add(driver)
  }

  // Register immediately for the default DB handle so non-WS writes
  // (e.g. mutateEditorBlock, writeEditorContent, readEditorYjsSnapshot) see the room manager.
  // When SqlDriverPort is mounted, register on the async driver and avoid touching sync SqliteDbHandle!
  const initialSqlDriver = resolveRootSqlDriver()
  if (initialSqlDriver) {
    ensureDriverRoomManagerRegistered(initialSqlDriver)
  } else {
    try {
      ensureRoomManagerRegistered(tags.ensure())
    } catch {
      /* tags store may open lazily in isolated tests */
    }
  }

  const publishRealtime = (realtime: RealtimeBusPort, channel: string, payload: YjsRealtimeBusPayload) => {
    if (!realtime?.publish) return
    try {
      const pending = realtime.publish(channel, payload)
      if (pending && typeof (pending as Promise<void>).catch === 'function') {
        ;(pending as Promise<void>).catch((err) => {
          ctx.logger?.('database')?.warn(`yjs realtime publish failed (${channel}): ${String(err)}`)
        })
      }
    } catch (err) {
      ctx.logger?.('database')?.warn(`yjs realtime publish failed (${channel}): ${String(err)}`)
    }
  }

  const enqueueChannelWrite = <T>(channelKey: string, task: () => Promise<T>): Promise<T> => {
    const channel = docChannels.get(channelKey)
    if (!channel) return task()
    const run = channel.writeChain.then(task, task)
    channel.writeChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  const runProjectionNow = (key: string, pending: PendingProjection): Promise<void> | void => {
    pendingProjections.delete(key)
    if (pending.sqlDriver) {
      const driver = pending.sqlDriver
      const p = enqueueChannelWrite(key, async () => {
        try {
          await runInTenantContext(pending.accountId, pending.workspaceId, () =>
            roomManager.projectRoomAsync(driver, pending.collection, pending.recordId),
          )
        } catch (err) {
          ctx.logger?.('database')?.warn(
            `yjs projectRoomAsync failed (${pending.collection}/${pending.recordId}): ${String(err)}`,
          )
        }
      })
      inflightProjections.add(p)
      void p.finally(() => {
        inflightProjections.delete(p)
      })
      return p
    }
    if (!pending.sqliteDb) return
    try {
      runInTenantContext(pending.accountId, pending.workspaceId, () => {
        roomManager.projectRoom(pending.sqliteDb!, pending.collection, pending.recordId)
      })
    } catch (err) {
      ctx.logger?.('database')?.warn(
        `yjs projectRoom failed (${pending.collection}/${pending.recordId}): ${String(err)}`,
      )
    }
  }

  const scheduleProjection = (sub: DocSubscription, accountId: string) => {
    if (disposed) return
    const key = sub.channelKey
    const existing = pendingProjections.get(key)
    if (existing) clearTimeout(existing.timer)
    const entry: PendingProjection = {
      timer: setTimeout(() => {
        void runProjectionNow(key, entry)
      }, projectDebounceMs),
      sqlDriver: sub.sqlDriver,
      sqliteDb: sub.sqliteDb,
      collection: sub.collection,
      recordId: sub.recordId,
      workspaceId: sub.workspaceId,
      accountId,
    }
    entry.timer.unref?.()
    pendingProjections.set(key, entry)
  }

  const flushProjectionForChannel = (channelKey: string) => {
    const pending = pendingProjections.get(channelKey)
    if (!pending) return
    clearTimeout(pending.timer)
    void runProjectionNow(channelKey, pending)
  }

  const handleRealtimeBusMessage = (
    channel: ActiveDocChannel,
    message: RealtimeMessage<YjsRealtimeBusPayload>,
  ) => {
    if (disposed) return
    const payload = message?.payload
    if (!payload || typeof payload !== 'object') return
    if (payload.gatewayId === gatewayId) return

    if (payload.kind === 'awareness') {
      if (typeof payload.payload !== 'string') return
      const bytes = base64ToUint8(payload.payload)
      if (!bytes || bytes.byteLength === 0) return
      for (const entry of extractAwarenessClientClocks(bytes)) {
        if (entry.removed) {
          channel.remoteAwareness.delete(entry.clientId)
        } else {
          const prev = channel.remoteAwareness.get(entry.clientId)
          if (!prev || entry.clock >= prev.clock) {
            channel.remoteAwareness.set(entry.clientId, { clock: entry.clock, payload: bytes })
          }
        }
      }
      const frame: YjsWireFrame = {
        type: YJS_WIRE_MSG.AWARENESS,
        docPath: channel.docPath,
        payload: bytes,
      }
      for (const peer of [...channel.clients]) {
        sendFrame(peer.socket, frame)
      }
      return
    }

    const encodedUpdates = Array.isArray(payload.updates) ? payload.updates : []
    if (encodedUpdates.length === 0) return

    const relayDedupPatches = (res: { deduped: boolean; broadcastUpdates: Uint8Array[]; headSeq: number }) => {
      // If merging concurrent cross-pod edits introduced a duplicate/missing blockId,
      // relay ONLY the server-dedup follow-up patch back across the bus so every pod converges
      // with globally unique blockIds (terminates in 1 round since unique IDs yield deduped=false).
      if (res.deduped && res.broadcastUpdates.length > 1) {
        const dedupPatches = res.broadcastUpdates.slice(1)
        const realtime = resolveRealtime()
        if (realtime && typeof realtime.publish === 'function') {
          const busChannel = makeRealtimeChannel(channel.workspaceId, channel.docPath)
          publishRealtime(realtime, busChannel, {
            kind: 'update',
            gatewayId,
            docPath: channel.docPath,
            collection: channel.collection,
            recordId: channel.recordId,
            workspaceId: channel.workspaceId,
            origin: 'server-dedup',
            updates: dedupPatches.map((u) => uint8ToBase64(u)),
            headSeq: res.headSeq,
          })
        }
      }
    }

    if (channel.sqlDriver) {
      const driver = channel.sqlDriver
      if (!roomManager.hasRoomAsync(driver, channel.collection, channel.recordId)) return
      const decodedList: Uint8Array[] = []
      for (const rawB64 of encodedUpdates) {
        if (typeof rawB64 !== 'string') continue
        const bytes = base64ToUint8(rawB64)
        if (bytes && bytes.byteLength > 0) decodedList.push(bytes)
      }
      if (decodedList.length === 0) return
      void enqueueChannelWrite(channel.channelKey, async () => {
        for (const bytes of decodedList) {
          if (disposed) return
          if (!roomManager.hasRoomAsync(driver, channel.collection, channel.recordId)) return
          try {
            const res = await roomManager.applyUpdateAsync(
              driver,
              channel.collection,
              channel.recordId,
              bytes,
              'remote-bus',
              { skipPersist: true, persistDedupOnly: true },
            )
            relayDedupPatches(res)
          } catch (err) {
            ctx.logger?.('database')?.warn(
              `yjs remote-bus applyUpdateAsync failed (${channel.docPath}): ${String(err)}`,
            )
          }
        }
      })
      return
    }

    if (!channel.sqliteDb) return
    if (!roomManager.hasRoom(channel.sqliteDb, channel.collection, channel.recordId)) return

    for (const rawB64 of encodedUpdates) {
      if (typeof rawB64 !== 'string') continue
      const bytes = base64ToUint8(rawB64)
      if (!bytes || bytes.byteLength === 0) continue
      try {
        const res = roomManager.applyUpdate(
          channel.sqliteDb,
          channel.collection,
          channel.recordId,
          bytes,
          'remote-bus',
          { skipPersist: true, persistDedupOnly: true },
        )
        relayDedupPatches(res)
      } catch (err) {
        ctx.logger?.('database')?.warn(
          `yjs remote-bus applyUpdate failed (${channel.docPath}): ${String(err)}`,
        )
      }
    }
  }

  const getOrCreateDocChannel = (
    workspaceId: string,
    docPath: string,
    collection: string,
    recordId: string,
    backend: { sqlDriver?: SqlDriverPort; sqliteDb?: SqliteDbHandle },
  ): ActiveDocChannel => {
    const channelKey = makeDocChannelKey(workspaceId, docPath)
    let channel = docChannels.get(channelKey)
    if (channel) {
      if (backend.sqlDriver) channel.sqlDriver = backend.sqlDriver
      if (backend.sqliteDb) channel.sqliteDb = backend.sqliteDb
      return channel
    }
    channel = {
      channelKey,
      docPath,
      collection,
      recordId,
      workspaceId,
      sqlDriver: backend.sqlDriver,
      sqliteDb: backend.sqliteDb,
      clients: new Set(),
      peerAwareness: new Map(),
      remoteAwareness: new Map(),
      writeChain: Promise.resolve(),
    }
    const realtime = resolveRealtime()
    if (realtime && typeof realtime.subscribe === 'function') {
      const busChannel = makeRealtimeChannel(workspaceId, docPath)
      try {
        channel.unsubscribeRealtime = realtime.subscribe<YjsRealtimeBusPayload>(busChannel, (msg) => {
          handleRealtimeBusMessage(channel!, msg)
        })
      } catch (err) {
        ctx.logger?.('database')?.warn(`yjs realtime subscribe failed (${busChannel}): ${String(err)}`)
      }
    }
    docChannels.set(channelKey, channel)
    return channel
  }

  const cleanupDocChannelIfEmpty = (channelKey: string) => {
    const channel = docChannels.get(channelKey)
    if (!channel || channel.clients.size > 0) return
    docChannels.delete(channelKey)
    try {
      channel.unsubscribeRealtime?.()
    } catch {
      /* ignore */
    }
    flushProjectionForChannel(channelKey)
  }

  const removeSubscription = (client: ClientSession, docPath: string): boolean => {
    const sub = client.subs.get(docPath)
    if (!sub) return false
    client.subs.delete(docPath)
    try {
      sub.unsubscribeRoom()
    } catch {
      /* ignore */
    }
    const channel = docChannels.get(sub.channelKey)
    if (channel) {
      channel.clients.delete(client)
      const awarenessState = channel.peerAwareness.get(client)
      channel.peerAwareness.delete(client)
      if (awarenessState && awarenessState.clocks.size > 0) {
        const removePayload = encodeAwarenessRemoveUpdate(
          [...awarenessState.clocks.entries()].map(([clientId, clock]) => ({ clientId, clock })),
        )
        const removeFrame: YjsWireFrame = {
          type: YJS_WIRE_MSG.AWARENESS,
          docPath: channel.docPath,
          payload: removePayload,
        }
        for (const peer of [...channel.clients]) {
          sendFrame(peer.socket, removeFrame)
        }
        const realtime = resolveRealtime()
        if (realtime && typeof realtime.publish === 'function' && removePayload.byteLength > 0) {
          const busChannel = makeRealtimeChannel(channel.workspaceId, channel.docPath)
          publishRealtime(realtime, busChannel, {
            kind: 'awareness',
            gatewayId,
            docPath: channel.docPath,
            workspaceId: channel.workspaceId,
            payload: uint8ToBase64(removePayload),
          })
        }
      }
      cleanupDocChannelIfEmpty(sub.channelKey)
    }
    return true
  }

  const cleanupClient = (client: ClientSession) => {
    if (client.closed) return
    client.closed = true
    clients.delete(client)
    for (const docPath of [...client.subs.keys()]) {
      removeSubscription(client, docPath)
    }
  }

  const handleSubscribe = async (
    client: ClientSession,
    rawDocPath: string,
    stateVector: Uint8Array,
  ) => {
    const parts = splitPath(rawDocPath)
    if (parts.length !== 2) {
      sendPermissionError(client.socket, rawDocPath, 'invalid-doc', 'invalid document path')
      return
    }
    const collection = `/${parts[0]}`
    const recordId = parts[1]!
    const docPath = normalizeDocPath(rawDocPath)

    const spec = db.collection(collection)
    if (!spec) {
      sendPermissionError(client.socket, docPath, 'not-found', `unknown collection: ${collection}`)
      return
    }
    if (!isEditorContentSpec(spec)) {
      sendPermissionError(client.socket, docPath, 'invalid-doc', `collection does not support editor content: ${collection}`)
      return
    }

    const record = await spec.get(recordId)
    if (!record) {
      sendPermissionError(client.socket, docPath, 'not-found', `unknown record: ${docPath}`)
      return
    }

    try {
      await db.requirePath(docPath, 'resource:read')
    } catch (error) {
      const deleted =
        typeof (tags as { isDeletedAsync?: (col: string, id: string) => Promise<boolean> }).isDeletedAsync === 'function'
          ? await (tags as { isDeletedAsync: (col: string, id: string) => Promise<boolean> }).isDeletedAsync(collection, recordId)
          : tags.isDeleted(collection, recordId)
      if (deleted) {
        sendPermissionError(client.socket, docPath, 'not-found', `record deleted: ${docPath}`)
        return
      }
      const msg = error instanceof Error ? error.message : String(error)
      sendPermissionError(client.socket, docPath, 'forbidden', msg)
      return
    }

    let writable = false
    if (typeof spec.update === 'function') {
      try {
        await db.requirePath(docPath, 'resource:update')
        writable = true
      } catch {
        writable = false
      }
    }

    if (disposed || client.closed || client.socket.readyState !== WS_OPEN) return

    // Replace any existing subscription for this docPath on the same socket cleanly.
    if (client.subs.has(docPath)) {
      removeSubscription(client, docPath)
    }

    const listener = (event: YjsRoomUpdateEvent) => {
      if (disposed || client.closed || client.socket.readyState !== WS_OPEN) return
      const isSender = activeSenderStorage.getStore() === client
      // Skip echoing the sender's own update back to itself; if server-side blockId
      // deduplication produced follow-up patches, still deliver those to keep sender converged.
      const updatesToSend = isSender
        ? event.deduped && event.updates.length > 1
          ? event.updates.slice(1)
          : []
        : event.updates
      if (updatesToSend.length === 0) return

      for (const update of updatesToSend) {
        if (!update || update.byteLength === 0) continue
        if (event.origin === 'agent') {
          sendFrame(client.socket, {
            type: YJS_WIRE_MSG.ORIGIN_UPDATE,
            docPath,
            origin: 'agent',
            update,
          })
        } else {
          sendFrame(client.socket, {
            type: YJS_WIRE_MSG.SYNC_UPDATE,
            docPath,
            update,
          })
        }
      }
    }

    const wsDriver = resolveWorkspaceSqlDriver(client.workspaceId)
    let encoded: { state: Uint8Array; stateVector: Uint8Array; headSeq: number }
    let diffUpdate: Uint8Array
    let unsubscribeRoom: () => void
    let sqliteDb: SqliteDbHandle | undefined

    if (wsDriver) {
      ensureDriverRoomManagerRegistered(wsDriver)
      const room = await roomManager.openRoomAsync(wsDriver, collection, recordId)
      if (disposed || client.closed || client.socket.readyState !== WS_OPEN) return

      // Multi-pod stale room catch-up (native async SqlDriverPort):
      // if this pod had cached the YjsRoom while idle and another pod persisted newer updates,
      // catch up from PostgreSQL/SQLite before serving SUBSCRIBED.
      const watermarks = await readYjsWatermarksAsync(wsDriver, collection, recordId)
      if (watermarks && watermarks.headSeq > room.headSeq) {
        if (watermarks.compactedSeq > room.headSeq) {
          const loaded = await loadYjsDocStateAsync(wsDriver, collection, recordId, { autoGenesis: false })
          try {
            if (loaded.mergedSnapshot.byteLength > 0) {
              await roomManager.applyUpdateAsync(wsDriver, collection, recordId, loaded.mergedSnapshot, 'remote-sync', {
                skipPersist: true,
                skipDedup: true,
              })
            }
            room.headSeq = Math.max(room.headSeq, loaded.headSeq)
            room.compactedSeq = Math.max(room.compactedSeq, loaded.compactedSeq)
            room.projectedSeq = Math.max(room.projectedSeq, loaded.projectedSeq)
          } finally {
            loaded.ydoc.destroy()
          }
        } else {
          const p = createSqlParams(wsDriver.dialect)
          const missingRows = await queryNativeOrFallback<{ doc_seq: number; update_blob: unknown }>(
            wsDriver,
            `SELECT doc_seq, update_blob
             FROM editor_yjs_updates
             WHERE collection = ${p.add(collection)} AND record_id = ${p.add(recordId)} AND doc_seq > ${p.add(room.headSeq)}
             ORDER BY doc_seq ASC`,
            p.params,
          )
          for (const row of missingRows) {
            const blob = toUint8Array(row.update_blob)
            if (blob && blob.byteLength > 0) {
              await roomManager.applyUpdateAsync(wsDriver, collection, recordId, blob, 'remote-sync', {
                skipPersist: true,
                skipDedup: true,
              })
            }
            const seq = Number(row.doc_seq)
            if (Number.isFinite(seq) && seq > room.headSeq) {
              room.headSeq = seq
            }
          }
          room.headSeq = Math.max(room.headSeq, watermarks.headSeq)
          room.compactedSeq = Math.max(room.compactedSeq, watermarks.compactedSeq)
          room.projectedSeq = Math.max(room.projectedSeq, watermarks.projectedSeq)
        }
      }
      if (disposed || client.closed || client.socket.readyState !== WS_OPEN) return

      encoded = await roomManager.getEncodedStateAsync(wsDriver, collection, recordId)
      if (stateVector.byteLength > 0) {
        try {
          diffUpdate = await roomManager.encodeDiffAsync(wsDriver, collection, recordId, stateVector)
        } catch {
          diffUpdate = encoded.state
        }
      } else {
        diffUpdate = encoded.state
      }
      unsubscribeRoom = await roomManager.subscribeAsync(wsDriver, collection, recordId, listener)
    } else {
      sqliteDb = tags.ensure()
      ensureRoomManagerRegistered(sqliteDb)
      const room = roomManager.openRoom(sqliteDb, collection, recordId)

      // Multi-pod stale room catch-up (legacy sync fallback).
      const watermarks = readYjsWatermarks(sqliteDb, collection, recordId)
      if (watermarks && watermarks.headSeq > room.headSeq) {
        if (watermarks.compactedSeq > room.headSeq) {
          const loaded = loadYjsDocState(sqliteDb, collection, recordId, { autoGenesis: false })
          try {
            if (loaded.mergedSnapshot.byteLength > 0) {
              roomManager.applyUpdate(sqliteDb, collection, recordId, loaded.mergedSnapshot, 'remote-sync', {
                skipPersist: true,
                skipDedup: true,
              })
            }
            room.headSeq = Math.max(room.headSeq, loaded.headSeq)
            room.compactedSeq = Math.max(room.compactedSeq, loaded.compactedSeq)
            room.projectedSeq = Math.max(room.projectedSeq, loaded.projectedSeq)
          } finally {
            loaded.ydoc.destroy()
          }
        } else {
          const missingRows = sqliteDb
            .prepare(
              `SELECT doc_seq, update_blob
               FROM editor_yjs_updates
               WHERE collection = ? AND record_id = ? AND doc_seq > ?
               ORDER BY doc_seq ASC`,
            )
            .all(collection, recordId, room.headSeq) as Array<{ doc_seq: number; update_blob: unknown }>
          for (const row of missingRows) {
            const blob = toUint8Array(row.update_blob)
            if (blob && blob.byteLength > 0) {
              roomManager.applyUpdate(sqliteDb, collection, recordId, blob, 'remote-sync', {
                skipPersist: true,
                skipDedup: true,
              })
            }
            const seq = Number(row.doc_seq)
            if (Number.isFinite(seq) && seq > room.headSeq) {
              room.headSeq = seq
            }
          }
          room.headSeq = Math.max(room.headSeq, watermarks.headSeq)
          room.compactedSeq = Math.max(room.compactedSeq, watermarks.compactedSeq)
          room.projectedSeq = Math.max(room.projectedSeq, watermarks.projectedSeq)
        }
      }

      encoded = roomManager.getEncodedState(sqliteDb, collection, recordId)
      if (stateVector.byteLength > 0) {
        try {
          diffUpdate = roomManager.encodeDiff(sqliteDb, collection, recordId, stateVector)
        } catch {
          diffUpdate = encoded.state
        }
      } else {
        diffUpdate = encoded.state
      }
      unsubscribeRoom = roomManager.subscribe(sqliteDb, collection, recordId, listener)
    }

    const channel = getOrCreateDocChannel(client.workspaceId, docPath, collection, recordId, {
      sqlDriver: wsDriver,
      sqliteDb,
    })
    channel.clients.add(client)

    const sub: DocSubscription = {
      docPath,
      channelKey: channel.channelKey,
      collection,
      recordId,
      workspaceId: client.workspaceId,
      sqlDriver: wsDriver,
      sqliteDb,
      writable,
      unsubscribeRoom,
    }
    client.subs.set(docPath, sub)

    sendFrame(client.socket, {
      type: YJS_WIRE_MSG.SUBSCRIBED,
      docPath,
      writable,
      headSeq: encoded.headSeq,
      diffUpdate,
      serverStateVector: encoded.stateVector,
    })

    // Immediately replay active peers' latest awareness states (local + remote pods)
    // so newly joined collaborators see existing cursors & presence without waiting for cursor movement.
    for (const [peer, peerState] of channel.peerAwareness.entries()) {
      if (peer === client) continue
      if (peerState.latestPayload.byteLength > 0) {
        sendFrame(client.socket, {
          type: YJS_WIRE_MSG.AWARENESS,
          docPath,
          payload: peerState.latestPayload,
        })
      }
    }
    const sentRemotePayloads = new Set<Uint8Array>()
    for (const remoteState of channel.remoteAwareness.values()) {
      if (remoteState.payload.byteLength === 0 || sentRemotePayloads.has(remoteState.payload)) continue
      sentRemotePayloads.add(remoteState.payload)
      sendFrame(client.socket, {
        type: YJS_WIRE_MSG.AWARENESS,
        docPath,
        payload: remoteState.payload,
      })
    }
  }

  const handleSyncUpdate = async (client: ClientSession, rawDocPath: string, update: Uint8Array) => {
    const docPath = normalizeDocPath(rawDocPath)
    const sub = client.subs.get(docPath)

    // Invariant I9: strict write-permission boundary — drop immediately without touching Room or DB.
    if (!sub || sub.writable !== true) {
      sendPermissionError(
        client.socket,
        docPath,
        'read-only',
        sub ? 'read-only document session' : 'not subscribed to document',
      )
      return
    }

    let res: ReturnType<YjsRoomManager['applyUpdate']>
    try {
      if (sub.sqlDriver) {
        const driver = sub.sqlDriver
        res = await enqueueChannelWrite(sub.channelKey, () =>
          activeSenderStorage.run(client, () =>
            roomManager.applyUpdateAsync(driver, sub.collection, sub.recordId, update, 'ws'),
          ),
        )
      } else if (sub.sqliteDb) {
        const sqliteDb = sub.sqliteDb
        res = activeSenderStorage.run(client, () =>
          roomManager.applyUpdate(sqliteDb, sub.collection, sub.recordId, update, 'ws'),
        )
      } else {
        return
      }
    } catch (err) {
      ctx.logger?.('database')?.warn(`yjs applyUpdate failed (${docPath}): ${String(err)}`)
      return
    }

    sendFrame(client.socket, {
      type: YJS_WIRE_MSG.SYNC_ACK,
      docPath,
      headSeq: res.headSeq,
    })

    if (res.broadcastUpdates.length > 0) {
      scheduleProjection(sub, client.accountId)

      const realtime = resolveRealtime()
      if (realtime && typeof realtime.publish === 'function') {
        const busChannel = makeRealtimeChannel(sub.workspaceId, docPath)
        publishRealtime(realtime, busChannel, {
          kind: 'update',
          gatewayId,
          docPath,
          collection: sub.collection,
          recordId: sub.recordId,
          workspaceId: sub.workspaceId,
          origin: 'ws',
          updates: res.broadcastUpdates.map((u) => uint8ToBase64(u)),
          headSeq: res.headSeq,
        })
      }
    }
  }

  const handleAwareness = (client: ClientSession, rawDocPath: string, payload: Uint8Array) => {
    const docPath = normalizeDocPath(rawDocPath)
    const sub = client.subs.get(docPath)
    if (!sub) return
    const channel = docChannels.get(sub.channelKey)
    if (!channel) return

    const entries = extractAwarenessClientClocks(payload)
    if (entries.length > 0) {
      let state = channel.peerAwareness.get(client)
      const hasActiveEntry = entries.some((entry) => !entry.removed)
      if (!state && hasActiveEntry) {
        state = { latestPayload: payload, clocks: new Map() }
        channel.peerAwareness.set(client, state)
      }
      if (state) {
        if (hasActiveEntry) {
          state.latestPayload = payload
        }
        for (const entry of entries) {
          if (entry.removed) {
            state.clocks.delete(entry.clientId)
          } else {
            state.clocks.set(entry.clientId, entry.clock)
          }
        }
        if (state.clocks.size === 0) {
          channel.peerAwareness.delete(client)
        }
      }
    }

    const frame: YjsWireFrame = {
      type: YJS_WIRE_MSG.AWARENESS,
      docPath,
      payload,
    }
    for (const peer of [...channel.clients]) {
      if (peer === client) continue
      sendFrame(peer.socket, frame)
    }

    const realtime = resolveRealtime()
    if (realtime && typeof realtime.publish === 'function' && payload.byteLength > 0) {
      const busChannel = makeRealtimeChannel(sub.workspaceId, docPath)
      publishRealtime(realtime, busChannel, {
        kind: 'awareness',
        gatewayId,
        docPath,
        workspaceId: sub.workspaceId,
        payload: uint8ToBase64(payload),
      })
    }
  }

  const handleFrame = async (client: ClientSession, frame: YjsWireFrame) => {
    if (disposed || client.closed || client.socket.readyState !== WS_OPEN) return
    switch (frame.type) {
      case YJS_WIRE_MSG.SUBSCRIBE:
        await handleSubscribe(client, frame.docPath, frame.stateVector)
        break
      case YJS_WIRE_MSG.UNSUBSCRIBE:
        removeSubscription(client, normalizeDocPath(frame.docPath))
        break
      case YJS_WIRE_MSG.SYNC_UPDATE:
        await handleSyncUpdate(client, frame.docPath, frame.update)
        break
      case YJS_WIRE_MSG.AWARENESS:
        handleAwareness(client, frame.docPath, frame.payload)
        break
      default:
        /* server ignores server->client frame types sent unexpectedly by client */
        break
    }
  }

  const attachSocket: YjsWsGatewayHandle['attachSocket'] = (socket, attachOpts) => {
    if (disposed) {
      socket.close?.(1001, 'gateway disposed')
      return
    }
    const accountId = attachOpts?.accountId ?? currentAccountId()
    const workspaceId = attachOpts?.workspaceId ?? (currentRequestWorkspaceId() || resolveScopedWorkspaceId(ctx))

    const client: ClientSession = {
      socket,
      accountId,
      workspaceId,
      subs: new Map(),
      closed: false,
      queue: Promise.resolve(),
    }
    clients.add(client)

    socket.on('message', (raw: unknown) => {
      if (disposed || client.closed) return
      const bytes = toUint8Array(raw)
      if (!bytes || bytes.byteLength === 0) return
      const frame = decodeYjsWireFrame(bytes)
      if (!frame) return

      client.queue = client.queue
        .then(() => runInTenantContext(client.accountId, client.workspaceId, () => handleFrame(client, frame)))
        .catch((err) => {
          ctx.logger?.('database')?.warn(`yjs ws frame error: ${String(err)}`)
        })
    })

    socket.on('close', () => {
      cleanupClient(client)
    })

    socket.on('error', () => {
      cleanupClient(client)
    })
  }

  const revokeLocal: YjsWsGatewayHandle['revokeDocAccess'] = (rawDocPath, revokeOpts) => {
    const docPath = normalizeDocPath(rawDocPath)
    const targetAccountId = revokeOpts?.accountId?.trim() || ''
    const targetWorkspaceId = revokeOpts?.workspaceId?.trim() || ''
    let affected = 0

    for (const client of [...clients]) {
      if (client.closed) continue
      if (targetAccountId && client.accountId !== targetAccountId) continue
      if (targetWorkspaceId && client.workspaceId !== targetWorkspaceId) continue
      if (!client.subs.has(docPath)) continue

      removeSubscription(client, docPath)
      sendPermissionError(client.socket, docPath, 'revoked', 'document access revoked')
      affected += 1
    }

    return affected
  }

  const flushPendingProjections = () => {
    for (const [key, pending] of [...pendingProjections.entries()]) {
      clearTimeout(pending.timer)
      void runProjectionNow(key, pending)
    }
  }

  const flushPendingProjectionsAsync = async () => {
    const triggered: Array<Promise<void>> = []
    for (const [key, pending] of [...pendingProjections.entries()]) {
      clearTimeout(pending.timer)
      const res = runProjectionNow(key, pending)
      if (res) triggered.push(res)
    }
    const all = [...new Set([...triggered, ...inflightProjections])]
    if (all.length > 0) await Promise.allSettled(all)
  }

  const idleEvictTimer =
    !isVitestRuntime() && ownsRoomManager
      ? setInterval(() => {
          if (registeredDrivers.size > 0) {
            void roomManager.evictIdleAsync().catch(() => {
              /* ignore */
            })
          } else {
            try {
              roomManager.evictIdle()
            } catch {
              /* ignore */
            }
          }
        }, DEFAULT_IDLE_EVICT_INTERVAL_MS)
      : null
  idleEvictTimer?.unref?.()

  const revalidateSubscriptions = (scope?: {
    workspaceId?: string
    collection?: string
    recordId?: string
  }) => {
    if (disposed || clients.size === 0) return
    const targetWorkspace = scope?.workspaceId?.trim() || ''
    const targetCollection = scope?.collection?.trim() || ''
    const targetRecordId = scope?.recordId?.trim() || ''

    for (const client of [...clients]) {
      if (client.closed || client.socket.readyState !== WS_OPEN) continue
      if (targetWorkspace && client.workspaceId !== targetWorkspace) continue
      const matchingSubs = [...client.subs.values()].filter((sub) => {
        if (targetCollection && sub.collection !== targetCollection) return false
        if (targetRecordId && sub.recordId !== targetRecordId) return false
        return true
      })
      if (matchingSubs.length === 0) continue

      client.queue = client.queue
        .then(() =>
          runInTenantContext(client.accountId, client.workspaceId, async () => {
            for (const sub of matchingSubs) {
              if (disposed || client.closed || client.socket.readyState !== WS_OPEN) return
              if (client.subs.get(sub.docPath) !== sub) continue
              let canRead = true
              try {
                await db.requirePath(sub.docPath, 'resource:read')
              } catch {
                canRead = false
              }
              if (disposed || client.closed || client.socket.readyState !== WS_OPEN) return
              if (client.subs.get(sub.docPath) !== sub) continue
              if (!canRead) {
                removeSubscription(client, sub.docPath)
                sendPermissionError(client.socket, sub.docPath, 'revoked', 'document access revoked')
                continue
              }
              const spec = db.collection(sub.collection)
              let canWrite = false
              if (typeof spec?.update === 'function') {
                try {
                  await db.requirePath(sub.docPath, 'resource:update')
                  canWrite = true
                } catch {
                  canWrite = false
                }
              }
              if (disposed || client.closed || client.socket.readyState !== WS_OPEN) return
              if (client.subs.get(sub.docPath) !== sub) continue
              const wasWritable = sub.writable
              sub.writable = canWrite
              if (wasWritable && !canWrite) {
                sendPermissionError(client.socket, sub.docPath, 'read-only', 'document write access revoked')
              }
            }
          }),
        )
        .catch((err) => {
          ctx.logger?.('database')?.warn(`yjs authz revalidation failed: ${String(err)}`)
        })
    }
  }

  let boundAuth: ReturnType<typeof getAccountService> extends { authorization: infer A } | undefined ? A | null : unknown = null
  let unbindAuth: (() => void) | undefined
  const bindAuthorization = () => {
    const auth = getAccountService(ctx)?.authorization
    if (!auth || auth === boundAuth || typeof auth.onInvalidate !== 'function') return
    unbindAuth?.()
    boundAuth = auth
    unbindAuth = auth.onInvalidate((scope) => {
      revalidateSubscriptions(scope)
    })
  }
  bindAuthorization()
  ctx.inject(['account'], () => {
    bindAuthorization()
    return () => {
      unbindAuth?.()
      unbindAuth = undefined
      boundAuth = null
    }
  })

  let unsubAuthzRealtime: (() => void) | undefined
  const initialRealtime = resolveRealtime()
  if (initialRealtime && typeof initialRealtime.subscribe === 'function') {
    try {
      unsubAuthzRealtime = initialRealtime.subscribe<{
        workspaceId?: unknown
        collection?: unknown
        recordId?: unknown
      }>('biu:authz:invalidate', (message) => {
        if (disposed) return
        if (boundAuth && message.originNodeId && message.originNodeId === initialRealtime.nodeId) return
        const payload = message?.payload && typeof message.payload === 'object' ? message.payload : {}
        const workspaceId = typeof payload.workspaceId === 'string' ? payload.workspaceId.trim() : ''
        const collection = typeof payload.collection === 'string' ? payload.collection.trim() : ''
        const recordId = typeof payload.recordId === 'string' ? payload.recordId.trim() : ''
        revalidateSubscriptions({
          ...(workspaceId ? { workspaceId } : {}),
          ...(collection ? { collection } : {}),
          ...(recordId ? { recordId } : {}),
        })
      })
    } catch (err) {
      ctx.logger?.('database')?.warn(`yjs authz realtime subscribe failed: ${String(err)}`)
    }
  }

  let unmountWs: (() => void) | undefined

  const dispose = () => {
    if (disposed) return
    disposed = true
    activeGateways.delete(handle)

    if (idleEvictTimer) clearInterval(idleEvictTimer)

    try {
      unbindAuth?.()
    } catch {
      /* ignore */
    }
    unbindAuth = undefined
    boundAuth = null

    try {
      unsubAuthzRealtime?.()
    } catch {
      /* ignore */
    }
    unsubAuthzRealtime = undefined

    try {
      unmountWs?.()
    } catch {
      /* ignore */
    }
    unmountWs = undefined

    for (const pending of pendingProjections.values()) {
      clearTimeout(pending.timer)
    }
    pendingProjections.clear()

    for (const client of [...clients]) {
      cleanupClient(client)
    }
    for (const channel of [...docChannels.values()]) {
      try {
        channel.unsubscribeRealtime?.()
      } catch {
        /* ignore */
      }
    }
    docChannels.clear()

    for (const sqliteDb of registeredDbs) {
      try {
        registerYjsRoomManager(sqliteDb, null)
      } catch {
        /* ignore */
      }
    }
    registeredDbs.clear()

    const hadDrivers = registeredDrivers.size > 0
    for (const driver of registeredDrivers) {
      try {
        registerYjsRoomManagerForDriver(driver, null)
      } catch {
        /* ignore */
      }
    }
    registeredDrivers.clear()

    if (ownsRoomManager) {
      if (hadDrivers) {
        void roomManager.disposeAsync().catch(() => {
          /* ignore */
        })
      } else {
        try {
          roomManager.dispose()
        } catch {
          /* ignore */
        }
      }
    }
  }

  const handle: YjsWsGatewayHandle = {
    gatewayId,
    roomManager,
    attachSocket,
    revokeDocAccess: revokeLocal,
    flushPendingProjections,
    flushPendingProjectionsAsync,
    dispose,
  }

  activeGateways.add(handle)

  const shouldMountWs =
    opts?.mountHttpWs !== false && typeof (ctx.http as { ws?: unknown } | undefined)?.ws === 'function'
  if (shouldMountWs) {
    const wsPath = opts?.path || '/ws/yjs'
    unmountWs = ctx.http.ws(wsPath, (socket, request) => {
      attachSocket(socket as unknown as YjsGatewaySocket, { request })
    })
  }

  ctx.effect(() => () => {
    dispose()
  }, 'database.yjs-ws-gateway')

  return handle
}

export function registerYjsWsGateway(
  routeCtx: Pick<DatabaseHttpRouteContext, 'ctx' | 'db' | 'tags'>,
  opts?: YjsWsGatewayOptions,
): YjsWsGatewayHandle {
  return createYjsWsGateway(
    { ctx: routeCtx.ctx, db: routeCtx.db, tags: routeCtx.tags },
    opts,
  )
}
