import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from 'cordis'
import type { RealtimeBusPort, SqlDriverPort } from '@biu/host-runtime/ports'
import type { YjsRoomManager, YjsRoomUpdateEvent } from '@biu/host-storage/yjs-room-manager'
import { loadYjsDocStateAsync, readYjsWatermarksAsync } from '@biu/host-storage/yjs-storage'
import { createSqlParams, queryNativeOrFallback } from '@biu/host-storage/sql-portable'
import {
  YJS_WIRE_MSG,
  extractAwarenessClientClocks,
  uint8ToBase64,
  type YjsWireFrame,
} from '@biu/type-file-system/yjs-wire'
import { isEditorContentSpec, splitPath } from '../db-query-helpers.ts'
import type { DatabaseService } from '../index.ts'
import type { TagStore } from '../tags-store.ts'
import {
  WS_OPEN,
  type ActiveDocChannel,
  type ClientSession,
  type DocSubscription,
} from './types.ts'
import {
  makeRealtimeChannel,
  normalizeDocPath,
  publishRealtime,
  sendFrame,
  sendPermissionError,
  toUint8Array,
} from './wire-helpers.ts'

const activeSenderStorage = new AsyncLocalStorage<ClientSession>()

async function catchUpStaleRoomAsync(
  roomManager: YjsRoomManager,
  wsDriver: SqlDriverPort,
  collection: string,
  recordId: string,
  room: { headSeq: number; compactedSeq: number; projectedSeq: number },
): Promise<void> {
  // Multi-pod stale room catch-up (native async SqlDriverPort):
  // if this pod had cached the YjsRoom while idle and another pod persisted newer updates,
  // catch up from PostgreSQL/SQLite before serving SUBSCRIBED.
  const watermarks = await readYjsWatermarksAsync(wsDriver, collection, recordId)
  if (!watermarks || watermarks.headSeq <= room.headSeq) return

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
    return
  }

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

export function createFrameHandler(deps: {
  ctx: Context
  db: DatabaseService
  tags: TagStore
  gatewayId: string
  roomManager: YjsRoomManager
  docChannels: Map<string, ActiveDocChannel>
  isDisposed: () => boolean
  resolveRealtime: () => RealtimeBusPort | undefined
  resolveWorkspaceSqlDriver: (workspaceId: string) => SqlDriverPort | undefined
  ensureDriverRoomManagerRegistered: (driver: SqlDriverPort) => void
  getOrCreateDocChannel: (
    workspaceId: string,
    docPath: string,
    collection: string,
    recordId: string,
    sqlDriver: SqlDriverPort,
  ) => ActiveDocChannel
  removeSubscription: (client: ClientSession, docPath: string) => boolean
  enqueueChannelWrite: <T>(channelKey: string, task: () => Promise<T>) => Promise<T>
  scheduleProjection: (sub: DocSubscription, accountId: string) => void
}): (client: ClientSession, frame: YjsWireFrame) => Promise<void> {
  const {
    ctx,
    db,
    tags,
    gatewayId,
    roomManager,
    docChannels,
    isDisposed,
    resolveRealtime,
    resolveWorkspaceSqlDriver,
    ensureDriverRoomManagerRegistered,
    getOrCreateDocChannel,
    removeSubscription,
    enqueueChannelWrite,
    scheduleProjection,
  } = deps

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
      sendPermissionError(
        client.socket,
        docPath,
        'invalid-doc',
        `collection does not support editor content: ${collection}`,
      )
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
      const deleted = await tags.isDeletedAsync(collection, recordId)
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

    if (isDisposed() || client.closed || client.socket.readyState !== WS_OPEN) return

    // Replace any existing subscription for this docPath on the same socket cleanly.
    if (client.subs.has(docPath)) {
      removeSubscription(client, docPath)
    }

    const listener = (event: YjsRoomUpdateEvent) => {
      if (isDisposed() || client.closed || client.socket.readyState !== WS_OPEN) return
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
    if (!wsDriver) {
      throw new Error(
        'YjsWsGateway requires an injected SqlDriverPort via opts.sqlDriver, ctx.sqlDriver, or tags.setSqlDriver()',
      )
    }
    ensureDriverRoomManagerRegistered(wsDriver)
    const room = await roomManager.openRoomAsync(wsDriver, collection, recordId)
    if (isDisposed() || client.closed || client.socket.readyState !== WS_OPEN) return

    await catchUpStaleRoomAsync(roomManager, wsDriver, collection, recordId, room)
    if (isDisposed() || client.closed || client.socket.readyState !== WS_OPEN) return

    const encoded = await roomManager.getEncodedStateAsync(wsDriver, collection, recordId)
    let diffUpdate: Uint8Array
    if (stateVector.byteLength > 0) {
      try {
        diffUpdate = await roomManager.encodeDiffAsync(wsDriver, collection, recordId, stateVector)
      } catch {
        diffUpdate = encoded.state
      }
    } else {
      diffUpdate = encoded.state
    }
    const unsubscribeRoom = await roomManager.subscribeAsync(wsDriver, collection, recordId, listener)

    const channel = getOrCreateDocChannel(client.workspaceId, docPath, collection, recordId, wsDriver)
    channel.clients.add(client)

    const sub: DocSubscription = {
      docPath,
      channelKey: channel.channelKey,
      collection,
      recordId,
      workspaceId: client.workspaceId,
      sqlDriver: wsDriver,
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

    let res: Awaited<ReturnType<YjsRoomManager['applyUpdateAsync']>>
    try {
      const driver = sub.sqlDriver
      res = await enqueueChannelWrite(sub.channelKey, () =>
        activeSenderStorage.run(client, () =>
          roomManager.applyUpdateAsync(driver, sub.collection, sub.recordId, update, 'ws'),
        ),
      )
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
        publishRealtime(ctx, realtime, busChannel, {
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
      publishRealtime(ctx, realtime, busChannel, {
        kind: 'awareness',
        gatewayId,
        docPath,
        workspaceId: sub.workspaceId,
        payload: uint8ToBase64(payload),
      })
    }
  }

  return async (client: ClientSession, frame: YjsWireFrame) => {
    if (isDisposed() || client.closed || client.socket.readyState !== WS_OPEN) return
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
}
