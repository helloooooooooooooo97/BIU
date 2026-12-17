import { randomUUID } from 'node:crypto'
import { isVitestRuntime } from '@biu/host-runtime/env'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import {
  getRealtimePort,
  getSqlDriverPort,
  type RealtimeBusPort,
  type SqlDriverPort,
} from '@biu/host-runtime/ports'
import { resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import {
  YjsRoomManager,
  registerYjsRoomManagerForDriver,
} from '@biu/host-storage/yjs-room-manager'
import { decodeYjsWireFrame } from '@biu/type-file-system/yjs-wire'
import type { DatabaseHttpRouteContext } from './http-routes-shared.ts'
import { createAuthzSyncController } from './yjs-ws/authz-sync.ts'
import { createChannelController } from './yjs-ws/channels-and-realtime.ts'
import { createFrameHandler } from './yjs-ws/frame-handlers.ts'
import { createProjectionController } from './yjs-ws/projections.ts'
import {
  DEFAULT_IDLE_EVICT_INTERVAL_MS,
  DEFAULT_PROJECT_DEBOUNCE_MS,
  type ActiveDocChannel,
  type ClientSession,
  type RevokeDocAccessOptions,
  type YjsGatewayDeps,
  type YjsGatewaySocket,
  type YjsWsGatewayHandle,
  type YjsWsGatewayOptions,
} from './yjs-ws/types.ts'
import { runInTenantContext, toUint8Array } from './yjs-ws/wire-helpers.ts'

export type {
  RevokeDocAccessOptions,
  YjsGatewaySocket,
  YjsWsGatewayHandle,
  YjsWsGatewayOptions,
} from './yjs-ws/types.ts'

const activeGateways = new Set<YjsWsGatewayHandle>()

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
  deps: YjsGatewayDeps,
  opts?: YjsWsGatewayOptions,
): YjsWsGatewayHandle {
  const { ctx, db, tags } = deps
  const gatewayId = randomUUID()
  const roomManager = opts?.roomManager ?? new YjsRoomManager(opts?.roomManagerOptions)
  const ownsRoomManager = !opts?.roomManager
  const projectDebounceMs = Math.max(
    0,
    Math.floor(opts?.projectDebounceMs ?? DEFAULT_PROJECT_DEBOUNCE_MS),
  )

  const registeredDrivers = new Set<SqlDriverPort>()
  const clients = new Set<ClientSession>()
  const docChannels = new Map<string, ActiveDocChannel>()

  let disposed = false
  const isDisposed = () => disposed

  const resolveRealtime = (): RealtimeBusPort | undefined => {
    if (opts?.realtime !== undefined) return opts.realtime ?? undefined
    return getRealtimePort(ctx)
  }

  const resolveRootSqlDriver = (): SqlDriverPort | undefined => {
    if (opts?.sqlDriver !== undefined) return opts.sqlDriver ?? undefined
    return getSqlDriverPort(ctx) ?? tags.driverFor('') ?? undefined
  }

  const resolveWorkspaceSqlDriver = (workspaceId: string): SqlDriverPort | undefined => {
    const root = resolveRootSqlDriver()
    if (!root) return undefined
    const ws = String(workspaceId ?? '').trim()
    return typeof root.forWorkspace === 'function' ? root.forWorkspace(ws) : root
  }

  const ensureDriverRoomManagerRegistered = (driver: SqlDriverPort): void => {
    if (registeredDrivers.has(driver)) return
    registerYjsRoomManagerForDriver(driver, roomManager)
    registeredDrivers.add(driver)
  }

  // Register immediately on the mounted async SqlDriverPort so non-WS writes
  // (e.g. mutateEditorBlockAsync, writeEditorContentAsync, readEditorYjsSnapshotAsync) see the room manager.
  const initialSqlDriver = resolveRootSqlDriver()
  if (initialSqlDriver) {
    ensureDriverRoomManagerRegistered(initialSqlDriver)
  }

  const projections = createProjectionController({
    ctx,
    roomManager,
    projectDebounceMs,
    docChannels,
    isDisposed,
  })

  const channels = createChannelController({
    ctx,
    gatewayId,
    roomManager,
    clients,
    docChannels,
    isDisposed,
    resolveRealtime,
    enqueueChannelWrite: projections.enqueueChannelWrite,
    flushProjectionForChannel: projections.flushProjectionForChannel,
  })

  const handleFrame = createFrameHandler({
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
    getOrCreateDocChannel: channels.getOrCreateDocChannel,
    removeSubscription: channels.removeSubscription,
    enqueueChannelWrite: projections.enqueueChannelWrite,
    scheduleProjection: projections.scheduleProjection,
  })

  const authz = createAuthzSyncController({
    ctx,
    db,
    clients,
    isDisposed,
    resolveRealtime,
    removeSubscription: channels.removeSubscription,
  })

  const attachSocket: YjsWsGatewayHandle['attachSocket'] = (socket, attachOpts) => {
    if (disposed) {
      socket.close?.(1001, 'gateway disposed')
      return
    }
    const accountId = attachOpts?.accountId ?? currentAccountId()
    const workspaceId =
      attachOpts?.workspaceId ?? (currentRequestWorkspaceId() || resolveScopedWorkspaceId(ctx))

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
        .then(() =>
          runInTenantContext(client.accountId, client.workspaceId, () => handleFrame(client, frame)),
        )
        .catch((err) => {
          ctx.logger?.('database')?.warn(`yjs ws frame error: ${String(err)}`)
        })
    })

    socket.on('close', () => {
      channels.cleanupClient(client)
    })

    socket.on('error', () => {
      channels.cleanupClient(client)
    })
  }

  let idleEvictTimer: ReturnType<typeof setInterval> | null =
    !isVitestRuntime() && ownsRoomManager
      ? setInterval(() => {
          void roomManager.evictIdleAsync().catch(() => {
            /* ignore */
          })
        }, DEFAULT_IDLE_EVICT_INTERVAL_MS)
      : null
  idleEvictTimer?.unref?.()

  let unmountWs: (() => void) | undefined

  const dispose = () => {
    if (disposed) return
    disposed = true
    activeGateways.delete(handle)

    if (idleEvictTimer) {
      clearInterval(idleEvictTimer)
      idleEvictTimer = null
    }

    authz.disposeAuthz()

    try {
      unmountWs?.()
    } catch {
      /* ignore */
    }
    unmountWs = undefined

    projections.clearPendingProjections()
    channels.disposeChannels()

    for (const driver of registeredDrivers) {
      try {
        registerYjsRoomManagerForDriver(driver, null)
      } catch {
        /* ignore */
      }
    }
    registeredDrivers.clear()

    if (ownsRoomManager) {
      void roomManager.disposeAsync().catch(() => {
        /* ignore */
      })
    }
  }

  const handle: YjsWsGatewayHandle = {
    gatewayId,
    roomManager,
    attachSocket,
    revokeDocAccess: authz.revokeLocal,
    flushPendingProjections: projections.flushPendingProjections,
    flushPendingProjectionsAsync: projections.flushPendingProjectionsAsync,
    dispose,
  }

  activeGateways.add(handle)

  const shouldMountWs =
    opts?.mountHttpWs !== false &&
    typeof (ctx.http as { ws?: unknown } | undefined)?.ws === 'function'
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
