import { randomBytes } from 'node:crypto'
import { Service, type Context } from 'cordis'
import {
  getObservabilityPort,
  type ObservabilityPort,
  type RateLimitCheckResult,
  type RealtimeBusPort,
  type RealtimeMessage,
  type WsTicketRecord,
} from '@biu/host-runtime/ports'

const DEFAULT_WS_TICKET_TTL_MS = 30_000
const MAX_WS_TICKET_TTL_MS = 2 * 60_000
const MAX_PENDING_WS_TICKETS = 4096
const RATE_LIMIT_PRUNE_THRESHOLD = 2000
const RATE_PRUNE_MIN_INTERVAL_MS = 10_000
const DEFAULT_MAX_RATE_BUCKETS = 16_384
const DEFAULT_MAX_EPHEMERAL_ENTRIES = 16_384
const DEFAULT_MAX_LOCK_ENTRIES = 16_384
const DEFAULT_CLEANUP_INTERVAL_MS = 60_000

interface EphemeralEntry {
  value: string
  exp: number
}

interface LockEntry {
  owner: string
  exp: number
}

interface RateBucketEntry {
  timestamps: number[]
  windowMs: number
  expiresAt: number
}

export interface MemoryRealtimeConfig {
  nodeId?: string
  maxRateBuckets?: number
  maxEphemeralEntries?: number
  maxLockEntries?: number
  cleanupIntervalMs?: number
}

export class MemoryRealtimeDriver extends Service implements RealtimeBusPort {
  readonly driver = 'memory'
  readonly isDistributed = false
  readonly nodeId: string

  private subscribers = new Map<string, Set<(message: RealtimeMessage<unknown>) => void>>()
  private tickets = new Map<string, WsTicketRecord>()
  private rateBuckets = new Map<string, RateBucketEntry>()
  private ephemeral = new Map<string, EphemeralEntry>()
  private locks = new Map<string, LockEntry>()
  private readonly maxRateBuckets: number
  private readonly maxEphemeralEntries: number
  private readonly maxLockEntries: number
  private lastRatePruneAt = 0
  private lastTicketPruneAt = 0
  private rateOpsSincePrune = 0

  constructor(ctx: Context, config?: MemoryRealtimeConfig) {
    super(ctx, 'realtime')
    this.nodeId = config?.nodeId?.trim() || `node_${randomBytes(6).toString('hex')}`
    this.maxRateBuckets = Math.max(1, config?.maxRateBuckets ?? DEFAULT_MAX_RATE_BUCKETS)
    this.maxEphemeralEntries = Math.max(1, config?.maxEphemeralEntries ?? DEFAULT_MAX_EPHEMERAL_ENTRIES)
    this.maxLockEntries = Math.max(1, config?.maxLockEntries ?? DEFAULT_MAX_LOCK_ENTRIES)
    const cleanupMs = Math.max(1_000, config?.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS)
    ctx.effect(() => {
      const timer = setInterval(() => {
        this.pruneExpired(Date.now())
      }, cleanupMs)
      timer.unref?.()
      return () => {
        clearInterval(timer)
      }
    }, 'driver-realtime-memory.cleanup')

    let attachedObs: ObservabilityPort | undefined
    let detachObs: (() => void) | undefined
    const bindObs = (obs: ObservabilityPort | undefined) => {
      if (!obs || obs === attachedObs) return
      detachObs?.()
      attachedObs = obs
      detachObs = obs.registerGauge('memoryRealtime', () => this.getGaugeStats())
    }
    ctx.effect(() => {
      bindObs(getObservabilityPort(ctx))
      return () => {
        detachObs?.()
        detachObs = undefined
        attachedObs = undefined
      }
    }, 'driver-realtime-memory.observability')
    ctx.inject(['observability'], (obsCtx) => {
      const obs = getObservabilityPort(obsCtx)
      bindObs(obs)
      return () => {
        if (attachedObs === obs) {
          detachObs?.()
          detachObs = undefined
          attachedObs = undefined
        }
      }
    })
  }

  getGaugeStats(): {
    subscribedChannels: number
    tickets: number
    rateBuckets: number
    ephemeral: number
    locks: number
  } {
    return {
      subscribedChannels: this.subscribers.size,
      tickets: this.tickets.size,
      rateBuckets: this.rateBuckets.size,
      ephemeral: this.ephemeral.size,
      locks: this.locks.size,
    }
  }

  publish<T = unknown>(channel: string, payload: T): void {
    const handlers = this.subscribers.get(channel)
    if (!handlers?.size) return
    const message: RealtimeMessage<T> = {
      channel,
      payload,
      originNodeId: this.nodeId,
      ts: Date.now(),
    }
    if (handlers.size === 1) {
      const only = handlers.values().next().value
      if (only) {
        try {
          only(message as RealtimeMessage<unknown>)
        } catch (error) {
          this.ctx.logger('driver-realtime-memory').error(error)
        }
      }
      return
    }
    for (const handler of [...handlers]) {
      try {
        handler(message as RealtimeMessage<unknown>)
      } catch (error) {
        this.ctx.logger('driver-realtime-memory').error(error)
      }
    }
  }

  subscribe<T = unknown>(channel: string, handler: (message: RealtimeMessage<T>) => void): () => void {
    let set = this.subscribers.get(channel)
    if (!set) {
      set = new Set()
      this.subscribers.set(channel, set)
    }
    const wrapped = handler as (message: RealtimeMessage<unknown>) => void
    set.add(wrapped)
    return () => {
      const current = this.subscribers.get(channel)
      if (!current) return
      current.delete(wrapped)
      if (current.size === 0) this.subscribers.delete(channel)
    }
  }

  issueWsTicket(input: {
    accountId: string
    workspaceId: string
    sessionToken: string
    ttlMs?: number
    now?: number
  }): { ticket: string; exp: number; workspaceId: string } {
    const accountId = input.accountId.trim()
    const workspaceId = input.workspaceId.trim()
    const sessionToken = input.sessionToken.trim()
    if (!accountId || !workspaceId) {
      throw new Error('accountId and workspaceId are required to issue ws ticket')
    }
    const now = input.now ?? Date.now()
    if (this.tickets.size >= MAX_PENDING_WS_TICKETS || Math.abs(now - this.lastTicketPruneAt) >= 5_000) {
      this.pruneTickets(now)
      this.lastTicketPruneAt = now
    }
    const ttl = Math.max(1_000, Math.min(input.ttlMs ?? DEFAULT_WS_TICKET_TTL_MS, MAX_WS_TICKET_TTL_MS))
    const exp = now + ttl
    const ticket = `biu_wst_${randomBytes(24).toString('base64url')}`
    this.tickets.set(ticket, { accountId, workspaceId, sessionToken, exp })
    return { ticket, exp, workspaceId }
  }

  consumeWsTicket(ticket: string, now = Date.now()): WsTicketRecord | null {
    const key = ticket.trim()
    if (!key) return null
    const entry = this.tickets.get(key)
    if (!entry) return null
    this.tickets.delete(key)
    if (entry.exp <= now) return null
    return entry
  }

  checkRateLimit(
    key: string,
    opts: { windowMs: number; maxAttempts: number; now?: number },
  ): RateLimitCheckResult {
    const limit = opts.maxAttempts
    if (limit <= 0) {
      return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterSec: 0 }
    }
    const now = opts.now ?? Date.now()
    const windowMs = Math.max(1, opts.windowMs)
    const cutoff = now - windowMs
    const prev = this.rateBuckets.get(key)
    const active = prev ? prev.timestamps.filter((ts) => ts > cutoff) : []
    this.rateOpsSincePrune += 1
    if (active.length >= limit) {
      this.rateBuckets.delete(key)
      this.rateBuckets.set(key, {
        timestamps: active,
        windowMs,
        expiresAt: (active[active.length - 1] ?? now) + windowMs,
      })
      const oldest = active[0] ?? now
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000))
      this.maybePruneRateBuckets(now)
      return { allowed: false, remaining: 0, retryAfterSec }
    }
    active.push(now)
    this.rateBuckets.delete(key)
    this.rateBuckets.set(key, {
      timestamps: active,
      windowMs,
      expiresAt: now + windowMs,
    })
    this.maybePruneRateBuckets(now)
    return { allowed: true, remaining: Math.max(0, limit - active.length), retryAfterSec: 0 }
  }

  setEphemeral(key: string, value: string, ttlMs: number, now = Date.now()): void {
    const exp = now + Math.max(1, ttlMs)
    if (this.ephemeral.has(key)) {
      this.ephemeral.delete(key)
    } else if (this.ephemeral.size >= this.maxEphemeralEntries) {
      this.pruneEphemeral(now)
      while (this.ephemeral.size >= this.maxEphemeralEntries) {
        const oldest = this.ephemeral.keys().next().value
        if (oldest === undefined) break
        this.ephemeral.delete(oldest)
      }
    }
    this.ephemeral.set(key, { value, exp })
  }

  getEphemeral(key: string, now = Date.now()): string | null {
    const entry = this.ephemeral.get(key)
    if (!entry) return null
    if (entry.exp <= now) {
      this.ephemeral.delete(key)
      return null
    }
    return entry.value
  }

  deleteEphemeral(key: string): void {
    this.ephemeral.delete(key)
  }

  acquireLock(key: string, owner: string, ttlMs: number, now = Date.now()): boolean {
    const existing = this.locks.get(key)
    if (existing && existing.exp > now && existing.owner !== owner) {
      return false
    }
    if (!existing && this.locks.size >= this.maxLockEntries) {
      this.pruneLocks(now)
      if (this.locks.size >= this.maxLockEntries) {
        return false
      }
    }
    this.locks.delete(key)
    this.locks.set(key, { owner, exp: now + Math.max(1, ttlMs) })
    return true
  }

  releaseLock(key: string, owner: string): boolean {
    const existing = this.locks.get(key)
    if (!existing) return false
    if (existing.owner !== owner) return false
    this.locks.delete(key)
    return true
  }

  pruneExpired(now = Date.now()) {
    this.pruneTickets(now)
    this.pruneEphemeral(now)
    this.pruneLocks(now)
    this.pruneRateBuckets(now)
  }

  private pruneTickets(now: number) {
    for (const [key, entry] of this.tickets) {
      if (entry.exp <= now) this.tickets.delete(key)
    }
    while (this.tickets.size >= MAX_PENDING_WS_TICKETS) {
      const oldest = this.tickets.keys().next().value
      if (oldest === undefined) break
      this.tickets.delete(oldest)
    }
  }

  private pruneEphemeral(now: number) {
    for (const [key, entry] of this.ephemeral) {
      if (entry.exp <= now) this.ephemeral.delete(key)
    }
  }

  private pruneLocks(now: number) {
    for (const [key, entry] of this.locks) {
      if (entry.exp <= now) this.locks.delete(key)
    }
  }

  private maybePruneRateBuckets(now: number) {
    const overCap = this.rateBuckets.size > this.maxRateBuckets
    const shouldPeriodicPrune =
      this.rateBuckets.size > RATE_LIMIT_PRUNE_THRESHOLD &&
      (Math.abs(now - this.lastRatePruneAt) >= RATE_PRUNE_MIN_INTERVAL_MS ||
        this.rateOpsSincePrune >= RATE_LIMIT_PRUNE_THRESHOLD)
    if (!overCap && !shouldPeriodicPrune) return
    this.pruneRateBuckets(now)
    this.lastRatePruneAt = now
    this.rateOpsSincePrune = 0
    while (this.rateBuckets.size > this.maxRateBuckets) {
      const oldest = this.rateBuckets.keys().next().value
      if (oldest === undefined) break
      this.rateBuckets.delete(oldest)
    }
  }

  private pruneRateBuckets(now: number) {
    for (const [key, entry] of this.rateBuckets) {
      if (entry.expiresAt <= now) {
        this.rateBuckets.delete(key)
        continue
      }
      const entryCutoff = now - entry.windowMs
      const kept = entry.timestamps.filter((ts) => ts > entryCutoff)
      if (kept.length === 0) {
        this.rateBuckets.delete(key)
      } else if (kept.length !== entry.timestamps.length) {
        entry.timestamps = kept
        entry.expiresAt = kept[kept.length - 1]! + entry.windowMs
      }
    }
  }
}

export const name = 'driver-realtime-memory'
export const inject = [] as const

export function apply(ctx: Context, config?: MemoryRealtimeConfig) {
  new MemoryRealtimeDriver(ctx, config)
}
