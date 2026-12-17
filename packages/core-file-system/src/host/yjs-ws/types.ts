import type { IncomingMessage } from 'node:http'
import type { Context } from 'cordis'
import type { RealtimeBusPort, SqlDriverPort } from '@biu/host-runtime/ports'
import type { YjsRoomManager, YjsRoomManagerOptions } from '@biu/host-storage/yjs-room-manager'
import type { DatabaseService } from '../index.ts'
import type { TagStore } from '../tags-store.ts'

export const WS_OPEN = 1
export const DEFAULT_PROJECT_DEBOUNCE_MS = 300
export const DEFAULT_IDLE_EVICT_INTERVAL_MS = 60_000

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

export type YjsRealtimeBusPayload = {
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

export type DocSubscription = {
  docPath: string
  channelKey: string
  collection: string
  recordId: string
  workspaceId: string
  sqlDriver: SqlDriverPort
  writable: boolean
  unsubscribeRoom: () => void
}

export type ClientSession = {
  socket: YjsGatewaySocket
  accountId: string
  workspaceId: string
  subs: Map<string, DocSubscription>
  closed: boolean
  queue: Promise<void>
}

export type PeerAwarenessState = {
  latestPayload: Uint8Array
  clocks: Map<number, number>
}

export type ActiveDocChannel = {
  channelKey: string
  docPath: string
  collection: string
  recordId: string
  workspaceId: string
  sqlDriver: SqlDriverPort
  clients: Set<ClientSession>
  peerAwareness: Map<ClientSession, PeerAwarenessState>
  remoteAwareness: Map<number, { clock: number; payload: Uint8Array }>
  writeChain: Promise<void>
  unsubscribeRealtime?: () => void
}

export type PendingProjection = {
  timer: ReturnType<typeof setTimeout>
  sqlDriver: SqlDriverPort
  collection: string
  recordId: string
  workspaceId: string
  accountId: string
}

export interface YjsGatewayDeps {
  ctx: Context
  db: DatabaseService
  tags: TagStore
}
