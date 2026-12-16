import type { WebSocket, WebSocketServer } from 'ws'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { maxWsPerAccount, type SocketMeta } from '../http-ws-auth.ts'
import { closeOrTerminateSocket, terminateSocketSafely } from './types.ts'

export class SocketRegistry {
  readonly sockets = new Set<WebSocket>()
  readonly socketsByWorkspace = new Map<string, Set<WebSocket>>()
  readonly socketsByAccount = new Map<string, Set<WebSocket>>()
  readonly unboundSockets = new Set<WebSocket>()
  readonly customSockets = new Set<WebSocket>()
  readonly customSocketsByAccount = new Map<string, Set<WebSocket>>()
  readonly customSocketsByServer = new Map<WebSocketServer, Set<WebSocket>>()
  readonly customSocketServer = new WeakMap<WebSocket, WebSocketServer>()
  readonly customSocketMeta = new WeakMap<WebSocket, SocketMeta>()
  readonly socketMeta = new WeakMap<WebSocket, SocketMeta>()
  readonly socketAlive = new WeakMap<WebSocket, boolean>()

  registerSocket(socket: WebSocket, meta: SocketMeta): void {
    if (getRuntimePolicy().enforceTenantQuotas && meta.accountId) {
      const existing = this.socketsByAccount.get(meta.accountId)
      const cap = maxWsPerAccount()
      if (existing && existing.size >= cap) {
        const oldest = existing.values().next().value as WebSocket | undefined
        if (oldest) {
          this.unregisterSocket(oldest)
          oldest.close(4429, 'too many connections')
        }
      }
    }
    this.socketMeta.set(socket, meta)
    this.socketAlive.set(socket, true)
    this.sockets.add(socket)
    if (meta.workspaceId) {
      let bucket = this.socketsByWorkspace.get(meta.workspaceId)
      if (!bucket) {
        bucket = new Set()
        this.socketsByWorkspace.set(meta.workspaceId, bucket)
      }
      bucket.add(socket)
    } else {
      this.unboundSockets.add(socket)
    }
    if (meta.accountId) {
      let bucket = this.socketsByAccount.get(meta.accountId)
      if (!bucket) {
        bucket = new Set()
        this.socketsByAccount.set(meta.accountId, bucket)
      }
      bucket.add(socket)
    }
  }

  unregisterSocket(socket: WebSocket): void {
    const meta = this.socketMeta.get(socket)
    this.sockets.delete(socket)
    this.unboundSockets.delete(socket)
    this.socketAlive.delete(socket)
    if (meta?.workspaceId) {
      const bucket = this.socketsByWorkspace.get(meta.workspaceId)
      bucket?.delete(socket)
      if (bucket && bucket.size === 0) this.socketsByWorkspace.delete(meta.workspaceId)
    }
    if (meta?.accountId) {
      const bucket = this.socketsByAccount.get(meta.accountId)
      bucket?.delete(socket)
      if (bucket && bucket.size === 0) this.socketsByAccount.delete(meta.accountId)
    }
    this.socketMeta.delete(socket)
  }

  registerCustomSocket(socket: WebSocket, wss: WebSocketServer, meta: SocketMeta): void {
    if (getRuntimePolicy().enforceTenantQuotas && meta.accountId) {
      const existing = this.customSocketsByAccount.get(meta.accountId)
      const cap = maxWsPerAccount()
      if (existing && existing.size >= cap) {
        const oldest = existing.values().next().value as WebSocket | undefined
        if (oldest) {
          this.unregisterCustomSocket(oldest)
          closeOrTerminateSocket(oldest, 4429, 'too many connections')
        }
      }
    }
    this.customSockets.add(socket)
    this.customSocketServer.set(socket, wss)
    this.customSocketMeta.set(socket, meta)
    this.socketAlive.set(socket, true)
    let bucket = this.customSocketsByServer.get(wss)
    if (!bucket) {
      bucket = new Set()
      this.customSocketsByServer.set(wss, bucket)
    }
    bucket.add(socket)
    if (meta.accountId) {
      let accountBucket = this.customSocketsByAccount.get(meta.accountId)
      if (!accountBucket) {
        accountBucket = new Set()
        this.customSocketsByAccount.set(meta.accountId, accountBucket)
      }
      accountBucket.add(socket)
    }
  }

  unregisterCustomSocket(socket: WebSocket): void {
    const meta = this.customSocketMeta.get(socket)
    this.customSockets.delete(socket)
    this.socketAlive.delete(socket)
    const wss = this.customSocketServer.get(socket)
    if (wss) {
      const bucket = this.customSocketsByServer.get(wss)
      bucket?.delete(socket)
      if (bucket && bucket.size === 0) this.customSocketsByServer.delete(wss)
      this.customSocketServer.delete(socket)
    }
    if (meta?.accountId) {
      const accountBucket = this.customSocketsByAccount.get(meta.accountId)
      accountBucket?.delete(socket)
      if (accountBucket && accountBucket.size === 0) this.customSocketsByAccount.delete(meta.accountId)
    }
    this.customSocketMeta.delete(socket)
  }

  terminateCustomServerSockets(wss: WebSocketServer): void {
    const tracked = this.customSocketsByServer.get(wss)
    if (!tracked) return
    for (const socket of [...tracked]) {
      this.unregisterCustomSocket(socket)
      terminateSocketSafely(socket)
    }
    this.customSocketsByServer.delete(wss)
  }

  terminateAll(): void {
    for (const socket of [...this.sockets]) {
      this.unregisterSocket(socket)
      terminateSocketSafely(socket)
    }
    for (const socket of [...this.customSockets]) {
      this.unregisterCustomSocket(socket)
      terminateSocketSafely(socket)
    }
    this.customSocketsByServer.clear()
    this.customSocketsByAccount.clear()
  }

  getMaxBufferedBytes(): number {
    let maxBufferedBytes = 0
    for (const socket of this.sockets) {
      const b = socket.bufferedAmount || 0
      if (b > maxBufferedBytes) maxBufferedBytes = b
    }
    for (const socket of this.customSockets) {
      const b = socket.bufferedAmount || 0
      if (b > maxBufferedBytes) maxBufferedBytes = b
    }
    return maxBufferedBytes
  }
}
