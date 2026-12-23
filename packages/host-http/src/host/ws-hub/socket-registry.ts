import type { WebSocket, WebSocketServer } from 'ws'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { maxWsPerAccount, type SocketMeta } from '../http-ws-auth.ts'
import {
  MAX_SUBSCRIBED_AGENTS_PER_SOCKET,
  closeOrTerminateSocket,
  isWsSubscriptionFilterEnabled,
  terminateSocketSafely,
  type SocketSubscriptionState,
} from './types.ts'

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
  readonly socketSubscriptions = new WeakMap<WebSocket, SocketSubscriptionState>()
  readonly socketsBySubscribedAgent = new Map<string, Set<WebSocket>>()
  readonly legacyBroadcastSockets = new Set<WebSocket>()
  readonly stateSummarySockets = new Set<WebSocket>()

  registerSocket(socket: WebSocket, meta: SocketMeta, opts?: { protocolV2?: boolean }): void {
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
    const explicit = Boolean(opts?.protocolV2)
    this.socketSubscriptions.set(socket, {
      explicit,
      agents: new Set<string>(),
      stateSummary: false,
      stateBatchCap: false,
    })
    if (!explicit) {
      this.legacyBroadcastSockets.add(socket)
    }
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

  setSocketSubscriptions(
    socket: WebSocket,
    input: { agents: ReadonlyArray<string>; stateSummary?: boolean; stateBatchCap?: boolean },
  ): string[] {
    let sub = this.socketSubscriptions.get(socket)
    if (!sub) {
      sub = { explicit: true, agents: new Set<string>(), stateSummary: false, stateBatchCap: false }
      this.socketSubscriptions.set(socket, sub)
    }
    sub.explicit = true
    this.legacyBroadcastSockets.delete(socket)

    const nextAgents = new Set<string>()
    for (const raw of input.agents) {
      if (nextAgents.size >= MAX_SUBSCRIBED_AGENTS_PER_SOCKET) break
      const clean = typeof raw === 'string' ? raw.trim() : ''
      if (clean) nextAgents.add(clean)
    }

    // Remove stale agent subscriptions from inverted index
    for (const prevAgentId of sub.agents) {
      if (!nextAgents.has(prevAgentId)) {
        const bucket = this.socketsBySubscribedAgent.get(prevAgentId)
        bucket?.delete(socket)
        if (bucket && bucket.size === 0) {
          this.socketsBySubscribedAgent.delete(prevAgentId)
        }
      }
    }
    // Add newly subscribed agents to inverted index
    for (const agentId of nextAgents) {
      if (!sub.agents.has(agentId)) {
        let bucket = this.socketsBySubscribedAgent.get(agentId)
        if (!bucket) {
          bucket = new Set()
          this.socketsBySubscribedAgent.set(agentId, bucket)
        }
        bucket.add(socket)
      }
    }
    sub.agents = nextAgents

    if (input.stateSummary !== undefined) {
      sub.stateSummary = Boolean(input.stateSummary)
    }
    if (input.stateBatchCap !== undefined) {
      sub.stateBatchCap = Boolean(input.stateBatchCap)
    }
    if (sub.stateSummary && sub.stateBatchCap) {
      this.stateSummarySockets.add(socket)
    } else {
      this.stateSummarySockets.delete(socket)
    }

    return [...nextAgents]
  }

  getSocketSubscription(socket: WebSocket): SocketSubscriptionState | undefined {
    return this.socketSubscriptions.get(socket)
  }

  isSocketSubscribedToAgent(socket: WebSocket, agentId: string): boolean {
    if (!agentId || !isWsSubscriptionFilterEnabled()) return true
    const sub = this.socketSubscriptions.get(socket)
    if (!sub || !sub.explicit) return true
    return sub.agents.has(agentId)
  }

  hasSubscribersForAgent(agentId: string): boolean {
    if (!agentId) return this.sockets.size > 0
    if (!isWsSubscriptionFilterEnabled()) return this.sockets.size > 0
    if (this.legacyBroadcastSockets.size > 0) return true
    const bucket = this.socketsBySubscribedAgent.get(agentId)
    return Boolean(bucket && bucket.size > 0)
  }

  getSubscriptionStats(): {
    subscribedAgents: number
    legacySockets: number
    stateSummarySockets: number
  } {
    return {
      subscribedAgents: this.socketsBySubscribedAgent.size,
      legacySockets: this.legacyBroadcastSockets.size,
      stateSummarySockets: this.stateSummarySockets.size,
    }
  }

  unregisterSocket(socket: WebSocket): void {
    const meta = this.socketMeta.get(socket)
    const sub = this.socketSubscriptions.get(socket)
    this.sockets.delete(socket)
    this.unboundSockets.delete(socket)
    this.legacyBroadcastSockets.delete(socket)
    this.stateSummarySockets.delete(socket)
    this.socketAlive.delete(socket)
    if (sub) {
      for (const agentId of sub.agents) {
        const bucket = this.socketsBySubscribedAgent.get(agentId)
        bucket?.delete(socket)
        if (bucket && bucket.size === 0) {
          this.socketsBySubscribedAgent.delete(agentId)
        }
      }
      sub.agents.clear()
      this.socketSubscriptions.delete(socket)
    }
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
