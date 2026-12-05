import type { IncomingMessage } from 'node:http'
import type { RealtimeBusPort } from '@biu/host-plugin-loader/ports'
import { getRuntimePolicy } from '@biu/host-plugin-loader/runtime'
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible'

const DEFAULT_WINDOW_MS = 60_000
const DEFAULT_MAX_ATTEMPTS = 20
export const DEFAULT_AUTH_IP_MAX_ATTEMPTS = 300
const PRUNE_THRESHOLD = 2000
const PRUNE_INTERVAL_MS = 10_000
const MAX_BUCKETS = 10_000

export interface RateLimitResult {
  allowed: boolean
  remaining: number
  retryAfterSec: number
}

export interface ConsumeRateLimitOptions {
  now?: number
  limit?: number
  windowMs?: number
  points?: number
}

interface RateLimiterMemoryWithStorage extends RateLimiterMemory {
  _memoryStorage: {
    incrby(key: string, value: number, durationSec: number): RateLimiterRes
    delete(key: string): boolean
    _storage: Map<string, { value: number; expiresAt: number | null }>
  }
}

function withSyntheticNow<T>(now: number, fn: () => T): T {
  const originalNow = Date.now
  Date.now = () => now
  try {
    return fn()
  } finally {
    Date.now = originalNow
  }
}

function toRetryAfterSec(msBeforeNext: number): number {
  return Math.max(1, Math.ceil(msBeforeNext / 1000))
}

/**
 * Process-local rate limiter backed by `rate-limiter-flexible` (`RateLimiterMemory`),
 * with bounded LRU bucket eviction to prevent unbounded memory/timer growth under key floods.
 */
export class SlidingWindowLimiter {
  private readonly limiter: RateLimiterMemory
  private readonly keyOrder = new Map<string, number>()
  private lastPruneAt = 0

  constructor(
    private readonly windowMs = DEFAULT_WINDOW_MS,
    private readonly maxAttempts = DEFAULT_MAX_ATTEMPTS,
    private readonly maxBuckets = MAX_BUCKETS,
  ) {
    this.limiter = new RateLimiterMemory({
      points: Math.max(1, maxAttempts),
      duration: Math.max(0.001, windowMs / 1000),
      keyPrefix: '',
    })
  }

  /** Number of tracked buckets currently held in memory. */
  get size(): number {
    return this.keyOrder.size
  }

  /**
   * Synchronous rate-limit check/consume backed by the shared `RateLimiterMemory` store.
   * Preserves deterministic `now` injection and per-call `limit` overrides.
   */
  check(key: string, now?: number, limit = this.maxAttempts, windowMs = this.windowMs): RateLimitResult {
    if (limit <= 0) return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterSec: 0 }
    const effectiveNow = now ?? Date.now()
    const storage = (this.limiter as RateLimiterMemoryWithStorage)._memoryStorage
    const rlKey = this.limiter.getKey(key)
    const secDuration = Math.max(0.001, windowMs / 1000)
    const res =
      now !== undefined
        ? withSyntheticNow(now, () => storage.incrby(rlKey, 1, secDuration))
        : storage.incrby(rlKey, 1, secDuration)
    const expiresAt = res.msBeforeNext > 0 ? effectiveNow + res.msBeforeNext : effectiveNow + windowMs
    this.trackBucket(key, effectiveNow, expiresAt)
    if (res.consumedPoints > limit) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: toRetryAfterSec(res.msBeforeNext),
      }
    }
    return {
      allowed: true,
      remaining: Math.max(0, limit - res.consumedPoints),
      retryAfterSec: 0,
    }
  }

  /**
   * Asynchronous consume delegating directly to `RateLimiterMemory.consume(...)`.
   */
  async consume(key: string, opts?: ConsumeRateLimitOptions): Promise<RateLimitResult> {
    const limit = opts?.limit ?? this.maxAttempts
    if (limit <= 0) return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterSec: 0 }
    const windowMs = opts?.windowMs ?? this.windowMs
    const points = opts?.points ?? 1
    const explicitNow = opts?.now
    const effectiveNow = explicitNow ?? Date.now()
    const customDuration = Math.max(0.001, windowMs / 1000)
    const prevPoints = this.limiter.points

    const invoke = () => {
      this.limiter.points = limit
      try {
        return this.limiter.consume(key, points, { customDuration })
      } finally {
        this.limiter.points = prevPoints
      }
    }

    try {
      const res = await (explicitNow !== undefined ? withSyntheticNow(explicitNow, invoke) : invoke())
      const expiresAt = res.msBeforeNext > 0 ? effectiveNow + res.msBeforeNext : effectiveNow + windowMs
      this.trackBucket(key, effectiveNow, expiresAt)
      return {
        allowed: true,
        remaining: Math.max(0, res.remainingPoints),
        retryAfterSec: 0,
      }
    } catch (error) {
      if (error instanceof RateLimiterRes) {
        const expiresAt = error.msBeforeNext > 0 ? effectiveNow + error.msBeforeNext : effectiveNow + windowMs
        this.trackBucket(key, effectiveNow, expiresAt)
        return {
          allowed: false,
          remaining: 0,
          retryAfterSec: toRetryAfterSec(error.msBeforeNext),
        }
      }
      throw error
    }
  }

  /**
   * Resets a single key's bucket (or all buckets when `key` is omitted) and clears
   * underlying `RateLimiterMemory` expiration timers.
   */
  async reset(key?: string): Promise<void> {
    if (key !== undefined) {
      this.keyOrder.delete(key)
      await this.limiter.delete(key)
      return
    }
    const keys = [...this.keyOrder.keys()]
    this.keyOrder.clear()
    for (const k of keys) {
      await this.limiter.delete(k)
    }
  }

  private trackBucket(key: string, now: number, expiresAt: number): void {
    this.keyOrder.delete(key)
    this.keyOrder.set(key, expiresAt)
    if (this.keyOrder.size > PRUNE_THRESHOLD && now - this.lastPruneAt >= PRUNE_INTERVAL_MS) {
      this.prune(now)
      this.lastPruneAt = now
    }
    while (this.keyOrder.size > this.maxBuckets) {
      const oldestKey = this.keyOrder.keys().next().value
      if (oldestKey === undefined) break
      this.keyOrder.delete(oldestKey)
      void this.limiter.delete(oldestKey)
    }
  }

  private prune(now: number): void {
    for (const [key, expiresAt] of this.keyOrder) {
      if (expiresAt <= now) {
        this.keyOrder.delete(key)
        void this.limiter.delete(key)
      }
    }
  }
}

export function clientIp(req: IncomingMessage): string {
  const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',')[0]?.trim()
  if (forwarded) return forwarded
  return req.socket?.remoteAddress || 'unknown'
}

export function authRateLimitMax(): number {
  const raw = process.env.BIU_AUTH_RATE_LIMIT
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw)
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_MAX_ATTEMPTS
  }
  if (process.env.VITEST) return 0
  return getRuntimePolicy().enforceTenantQuotas ? DEFAULT_MAX_ATTEMPTS : 0
}

/**
 * Per-IP ceiling for auth endpoints so ~200 users behind one corporate NAT IP are not locked out
 * by a tight per-account limit while still capping brute-force / credential-stuffing floods per IP.
 */
export function authIpRateLimitMax(accountLimit = authRateLimitMax()): number {
  if (accountLimit <= 0) return 0
  const raw = process.env.BIU_AUTH_IP_RATE_LIMIT
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw)
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : Math.max(DEFAULT_AUTH_IP_MAX_ATTEMPTS, accountLimit)
  }
  return Math.max(DEFAULT_AUTH_IP_MAX_ATTEMPTS, accountLimit * 15)
}

export function authRateLimitKey(
  action: 'login' | 'register' | 'password',
  ip: string,
  identifier?: string,
): string {
  const cleanIp = String(ip ?? '').trim() || 'unknown'
  const cleanId = String(identifier ?? '').trim().toLowerCase()
  return cleanId ? `auth:${action}:${cleanIp}:${cleanId}` : `auth:${action}:ip:${cleanIp}`
}

/**
 * 优先委托给 `RealtimeBusPort.checkRateLimit`（支持多节点分布式限流）；
 * 仅在未挂载 `realtime` 驱动时回退到进程内 `SlidingWindowLimiter`（由 `RateLimiterMemory` 驱动）。
 */
export async function checkDistributedRateLimit(
  realtime: Pick<RealtimeBusPort, 'checkRateLimit'> | undefined,
  fallback: SlidingWindowLimiter,
  key: string,
  opts: { windowMs?: number; maxAttempts: number; now?: number },
): Promise<RateLimitResult> {
  const windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS
  if (opts.maxAttempts <= 0) {
    return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterSec: 0 }
  }
  if (realtime) {
    return await realtime.checkRateLimit(key, {
      windowMs,
      maxAttempts: opts.maxAttempts,
      now: opts.now ?? Date.now(),
    })
  }
  return await fallback.consume(key, {
    now: opts.now,
    limit: opts.maxAttempts,
    windowMs,
  })
}

/**
 * Two-tier auth rate limiting:
 * 1) Higher per-IP ceiling (default 300/min) allows 200+ users behind a shared corporate NAT IP.
 * 2) Tighter per-(IP + identifier) limit (default 20/min) blocks brute-force attacks against a single account.
 */
export async function checkAuthRateLimit(
  realtime: Pick<RealtimeBusPort, 'checkRateLimit'> | undefined,
  fallback: SlidingWindowLimiter,
  opts: {
    action: 'login' | 'register' | 'password'
    ip: string
    identifier?: string
    windowMs?: number
    accountMaxAttempts?: number
    ipMaxAttempts?: number
    now?: number
  },
): Promise<RateLimitResult> {
  const accountMax = opts.accountMaxAttempts ?? authRateLimitMax()
  if (accountMax <= 0) {
    return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterSec: 0 }
  }
  const windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS
  const ipMax = opts.ipMaxAttempts ?? authIpRateLimitMax(accountMax)
  if (ipMax > 0) {
    const ipResult = await checkDistributedRateLimit(
      realtime,
      fallback,
      authRateLimitKey(opts.action, opts.ip),
      { windowMs, maxAttempts: ipMax, now: opts.now },
    )
    if (!ipResult.allowed) return ipResult
  }
  const cleanId = String(opts.identifier ?? '').trim().toLowerCase() || '_anon'
  return await checkDistributedRateLimit(
    realtime,
    fallback,
    authRateLimitKey(opts.action, opts.ip, cleanId),
    { windowMs, maxAttempts: accountMax, now: opts.now },
  )
}
