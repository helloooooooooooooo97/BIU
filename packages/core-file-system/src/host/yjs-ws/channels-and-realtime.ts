import type { Context } from 'cordis'
import type { RealtimeBusPort, RealtimeMessage, SqlDriverPort } from '@biu/host-runtime/ports'
import type { YjsRoomManager } from '@biu/host-storage/yjs-room-manager'
import {
  YJS_WIRE_MSG,
  base64ToUint8,
  encodeAwarenessRemoveUpdate,
  extractAwarenessClientClocks,
  uint8ToBase64,
  type YjsWireFrame,
} from '@biu/type-file-system/yjs-wire'
import type {
  ActiveDocChannel,
  ClientSession,
  YjsRealtimeBusPayload,
} from './types.ts'
import {
  makeDocChannelKey,
  makeRealtimeChannel,
  publishRealtime,
  sendFrame,
} from './wire-helpers.ts'

export interface ChannelController {
  getOrCreateDocChannel: (
    workspaceId: string,
    docPath: string,
    collection: string,
    recordId: string,
    sqlDriver: SqlDriverPort,
  ) => ActiveDocChannel
  removeSubscription: (client: ClientSession, docPath: string) => boolean
  cleanupClient: (client: ClientSession) => void
  disposeChannels: () => void
}

export function createChannelController(deps: {
  ctx: Context
  gatewayId: string
  roomManager: YjsRoomManager
  clients: Set<ClientSession>
  docChannels: Map<string, ActiveDocChannel>
  isDisposed: () => boolean
  resolveRealtime: () => RealtimeBusPort | undefined
  enqueueChannelWrite: <T>(channelKey: string, task: () => Promise<T>) => Promise<T>
  flushProjectionForChannel: (channelKey: string) => void
}): ChannelController {
  const {
    ctx,
    gatewayId,
    roomManager,
    clients,
    docChannels,
    isDisposed,
    resolveRealtime,
    enqueueChannelWrite,
    flushProjectionForChannel,
  } = deps

  const handleRealtimeBusMessage = (
    channel: ActiveDocChannel,
    message: RealtimeMessage<YjsRealtimeBusPayload>,
  ) => {
    if (isDisposed()) return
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

    const relayDedupPatches = (res: {
      deduped: boolean
      broadcastUpdates: Uint8Array[]
      headSeq: number
    }) => {
      // If merging concurrent cross-pod edits introduced a duplicate/missing blockId,
      // relay ONLY the server-dedup follow-up patch back across the bus so every pod converges
      // with globally unique blockIds (terminates in 1 round since unique IDs yield deduped=false).
      if (res.deduped && res.broadcastUpdates.length > 1) {
        const dedupPatches = res.broadcastUpdates.slice(1)
        const realtime = resolveRealtime()
        if (realtime && typeof realtime.publish === 'function') {
          const busChannel = makeRealtimeChannel(channel.workspaceId, channel.docPath)
          publishRealtime(ctx, realtime, busChannel, {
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
        if (isDisposed()) return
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
    }).catch(() => undefined)
  }

  const getOrCreateDocChannel = (
    workspaceId: string,
    docPath: string,
    collection: string,
    recordId: string,
    sqlDriver: SqlDriverPort,
  ): ActiveDocChannel => {
    const channelKey = makeDocChannelKey(workspaceId, docPath)
    let channel = docChannels.get(channelKey)
    if (channel) {
      channel.sqlDriver = sqlDriver
      return channel
    }
    channel = {
      channelKey,
      docPath,
      collection,
      recordId,
      workspaceId,
      sqlDriver,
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
          publishRealtime(ctx, realtime, busChannel, {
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

  const disposeChannels = () => {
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
  }

  return {
    getOrCreateDocChannel,
    removeSubscription,
    cleanupClient,
    disposeChannels,
  }
}
