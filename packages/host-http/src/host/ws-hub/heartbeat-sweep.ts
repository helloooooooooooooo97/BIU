import type { Context } from 'cordis'
import type { WebSocket } from 'ws'
import { getAccountPort, getObservabilityPort } from '@biu/host-runtime/ports'
import type { SocketMeta } from '../http-ws-auth.ts'
import {
  SWEEP_MAX_REAUTH_PER_TICK,
  SWEEP_REAUTH_INTERVAL_MS,
  closeOrTerminateSocket,
  terminateSocketSafely,
  type TenantPredicate,
} from './types.ts'
import type { SocketRegistry } from './socket-registry.ts'
import type { WsAccessCache } from './access-cache.ts'

export class WsHeartbeatSweeper {
  private sweepCursor = 0
  private sweepInFlight = false

  constructor(
    private readonly ctx: Context,
    private readonly registry: SocketRegistry,
    private readonly accessCache: WsAccessCache,
    private readonly onAuthzOrPluginsInvalidated?: (predicate?: TenantPredicate) => void,
  ) {}

  triggerScheduledSweep(): void {
    if (this.sweepInFlight) return
    this.sweepInFlight = true
    void this.sweepSockets()
      .catch((err) => {
        this.ctx.logger?.('http')?.warn(`ws heartbeat sweep failed: ${String(err)}`)
      })
      .finally(() => {
        this.sweepInFlight = false
      })
  }

  private pingSocketSafely(socket: WebSocket, onFail: () => void): void {
    try {
      socket.ping(undefined, undefined, (err) => {
        if (err) onFail()
      })
    } catch {
      onFail()
    }
  }

  private async verifySocketAuth(
    meta: SocketMeta,
    store: NonNullable<NonNullable<ReturnType<typeof getAccountPort>>['store']>,
    now: number,
    tokenAccountCache: Map<string, string | null>,
    memberCache: Map<string, boolean>,
    dbReauthsThisTick: number,
    requireTruthyToken: boolean,
  ): Promise<{ valid: boolean; didDbCheck: boolean }> {
    let tokenValid = true
    let didDbCheck = false
    if ((!requireTruthyToken || meta.token) && store.accountByTokenAsync) {
      let resolvedId = tokenAccountCache.get(meta.token)
      if (resolvedId === undefined) {
        const recent = this.accessCache.recentlyValidatedTokens.get(meta.token)
        if (recent && recent.accountId === meta.accountId && now - recent.verifiedAt < SWEEP_REAUTH_INTERVAL_MS) {
          resolvedId = recent.accountId
          tokenAccountCache.set(meta.token, resolvedId)
        } else if (dbReauthsThisTick < SWEEP_MAX_REAUTH_PER_TICK) {
          resolvedId = (await store.accountByTokenAsync(meta.token))?.id ?? null
          tokenAccountCache.set(meta.token, resolvedId)
          didDbCheck = true
          if (resolvedId === meta.accountId) {
            this.accessCache.markTokenRecentlyValidated(meta.token, meta.accountId, now)
          } else {
            this.accessCache.recentlyValidatedTokens.delete(meta.token)
          }
        }
      }
      if (resolvedId !== undefined) {
        tokenValid = resolvedId === meta.accountId
      }
    }
    let isMember = true
    if (tokenValid && store.isMemberAsync) {
      const memberKey = `${meta.accountId}\0${meta.workspaceId}`
      let cached = memberCache.get(memberKey)
      if (cached === undefined) {
        const recentMember = this.accessCache.recentlyValidatedMembers.get(memberKey)
        if (recentMember !== undefined && now - recentMember < SWEEP_REAUTH_INTERVAL_MS) {
          cached = true
          memberCache.set(memberKey, true)
        } else if (didDbCheck || dbReauthsThisTick < SWEEP_MAX_REAUTH_PER_TICK) {
          cached = Boolean(await store.isMemberAsync(meta.accountId, meta.workspaceId))
          memberCache.set(memberKey, cached)
          didDbCheck = true
          if (cached) {
            this.accessCache.markMemberRecentlyValidated(memberKey, now)
          } else {
            this.accessCache.recentlyValidatedMembers.delete(memberKey)
          }
        }
      }
      if (cached !== undefined) {
        isMember = cached
      }
    }
    return { valid: tokenValid && isMember, didDbCheck }
  }

  /** 定期清理僵死连接，并分批/去重兜底复核云端 token/成员资格（不在每次广播热路径查 SQLite，也不在单 tick 阻塞 200 次同步写库）。 */
  async sweepSockets(now = Date.now()): Promise<void> {
    const obs = getObservabilityPort(this.ctx)
    const runSweep = () => this.sweepSocketsInner(now, obs)
    if (obs?.runWithObsContext) {
      await obs.runWithObsContext('ws:sweep', runSweep)
    } else {
      await runSweep()
    }
  }

  private async sweepSocketsInner(now: number, obs: ReturnType<typeof getObservabilityPort>): Promise<void> {
    const sweepStarted = obs ? performance.now() : 0
    const store = getAccountPort(this.ctx)?.store
    const tokenAccountCache = new Map<string, string | null>()
    const memberCache = new Map<string, boolean>()
    const list = [...this.registry.sockets]
    const count = list.length
    const start = count > 0 ? this.sweepCursor % count : 0
    let dbReauthsThisTick = 0
    let nextCursor = start

    for (let i = 0; i < count; i += 1) {
      const idx = (start + i) % count
      const socket = list[idx]!
      if (socket.readyState !== socket.OPEN) {
        this.registry.unregisterSocket(socket)
        continue
      }
      if (this.registry.socketAlive.get(socket) === false) {
        this.registry.unregisterSocket(socket)
        terminateSocketSafely(socket)
        continue
      }
      const meta = this.registry.socketMeta.get(socket)
      if (meta?.accountId && meta.workspaceId && store) {
        const result = await this.verifySocketAuth(
          meta,
          store,
          now,
          tokenAccountCache,
          memberCache,
          dbReauthsThisTick,
          false,
        )
        if (result.didDbCheck) {
          dbReauthsThisTick += 1
          nextCursor = (idx + 1) % count
        }
        if (!result.valid) {
          this.registry.unregisterSocket(socket)
          closeOrTerminateSocket(socket, 4403, 'membership revoked')
          continue
        }
      }
      this.registry.socketAlive.set(socket, false)
      this.pingSocketSafely(socket, () => {
        this.registry.unregisterSocket(socket)
        terminateSocketSafely(socket)
      })
    }
    this.sweepCursor = count > 0 ? nextCursor : 0

    for (const socket of [...this.registry.customSockets]) {
      if (socket.readyState !== socket.OPEN) {
        this.registry.unregisterCustomSocket(socket)
        continue
      }
      if (this.registry.socketAlive.get(socket) === false) {
        this.registry.unregisterCustomSocket(socket)
        terminateSocketSafely(socket)
        continue
      }
      const meta = this.registry.customSocketMeta.get(socket)
      if (meta?.accountId && meta.workspaceId && store) {
        const result = await this.verifySocketAuth(
          meta,
          store,
          now,
          tokenAccountCache,
          memberCache,
          dbReauthsThisTick,
          true,
        )
        if (result.didDbCheck) {
          dbReauthsThisTick += 1
        }
        if (!result.valid) {
          this.registry.unregisterCustomSocket(socket)
          closeOrTerminateSocket(socket, 4403, 'membership revoked')
          continue
        }
      }
      this.registry.socketAlive.set(socket, false)
      this.pingSocketSafely(socket, () => {
        this.registry.unregisterCustomSocket(socket)
        terminateSocketSafely(socket)
      })
    }
    if (obs) {
      obs.recordWsSweep(performance.now() - sweepStarted)
    }
  }

  /** 租户吊销或工作区删除时立即踢出匹配的 WebSocket 长连接并局部失效权限缓存。 */
  disconnectTenantSockets(predicate: TenantPredicate, reason = 'tenant revoked'): number {
    this.accessCache.evictSessionReadCache(predicate)
    this.onAuthzOrPluginsInvalidated?.(predicate)
    let closed = 0
    for (const socket of [...this.registry.sockets]) {
      const meta = this.registry.socketMeta.get(socket)
      if (!meta || !predicate(meta)) continue
      this.registry.unregisterSocket(socket)
      closeOrTerminateSocket(socket, 4403, reason)
      closed += 1
    }
    for (const socket of [...this.registry.customSockets]) {
      const meta = this.registry.customSocketMeta.get(socket)
      if (!meta || !predicate(meta)) continue
      this.registry.unregisterCustomSocket(socket)
      closeOrTerminateSocket(socket, 4403, reason)
      closed += 1
    }
    return closed
  }

  disconnectTenant(accountId: string, workspaceId: string): void {
    this.accessCache.evictSessionReadCache((meta) => meta.accountId === accountId && meta.workspaceId === workspaceId)
    this.onAuthzOrPluginsInvalidated?.((meta) => meta.accountId === accountId && meta.workspaceId === workspaceId)
    const bucket = this.registry.socketsByAccount.get(accountId)
    if (bucket) {
      for (const socket of [...bucket]) {
        const meta = this.registry.socketMeta.get(socket)
        if (meta?.workspaceId === workspaceId) {
          this.registry.unregisterSocket(socket)
          closeOrTerminateSocket(socket, 4403, 'membership revoked')
        }
      }
    }
    for (const socket of [...this.registry.customSockets]) {
      const meta = this.registry.customSocketMeta.get(socket)
      if (meta?.accountId === accountId && meta?.workspaceId === workspaceId) {
        this.registry.unregisterCustomSocket(socket)
        closeOrTerminateSocket(socket, 4403, 'membership revoked')
      }
    }
  }

  disconnectRevokedSessions(accountId: string): void {
    this.accessCache.clearTokensForAccount(accountId)
    const store = getAccountPort(this.ctx)?.store
    if (typeof store?.accountByTokenAsync === 'function') {
      void this.disconnectRevokedSessionsAsync(accountId).catch(() => undefined)
    }
  }

  private async disconnectRevokedSessionsAsync(accountId: string): Promise<void> {
    const store = getAccountPort(this.ctx)?.store
    if (typeof store?.accountByTokenAsync !== 'function') return
    const tokenCache = new Map<string, string | null>()
    const resolveTokenOwner = async (token: string): Promise<string | null> => {
      if (tokenCache.has(token)) return tokenCache.get(token) ?? null
      const id = (await store.accountByTokenAsync!(token))?.id ?? null
      tokenCache.set(token, id)
      return id
    }
    const bucket = this.registry.socketsByAccount.get(accountId)
    if (bucket) {
      for (const socket of [...bucket]) {
        const meta = this.registry.socketMeta.get(socket)
        if (!meta) continue
        if ((await resolveTokenOwner(meta.token)) !== accountId) {
          this.registry.unregisterSocket(socket)
          closeOrTerminateSocket(socket, 4401, 'session revoked')
        }
      }
    }
    for (const socket of [...this.registry.customSockets]) {
      const meta = this.registry.customSocketMeta.get(socket)
      if (meta?.accountId === accountId && (await resolveTokenOwner(meta.token)) !== accountId) {
        this.registry.unregisterCustomSocket(socket)
        closeOrTerminateSocket(socket, 4401, 'session revoked')
      }
    }
  }
}
