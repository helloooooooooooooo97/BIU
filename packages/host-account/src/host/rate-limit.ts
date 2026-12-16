import { isVitestRuntime } from '@biu/host-runtime/env'
import { clientIp, type RealtimeBusPort } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'

export { clientIp }

const DEFAULT_WINDOW_MS = 60_000
const DEFAULT_MAX_ATTEMPTS = 20
export const DEFAULT_AUTH_IP_MAX_ATTEMPTS = 300
export const DEFAULT_RATE_LIMIT_MAX_KEYS = 16_384

export interface RateLimitResult {
  allowed: boolean
  remaining: number
  retryAfterSec: number
}

interface RateLimitBucketEntry {
  count: number
  resetAt: number
}

export interface MemoryRateLimiterOptions {
  maxKeys?: number
  now?: () => number
}

/**
 * Bounded, zero-timer in-memory fixed-window rate limiter.
 * Avoids unbounded key/timer accumulation under high-cardinality IP or account spray attacks.
 */
export class MemoryRateLimiter {
  private readonly entries = new Map<string, RateLimitBucketEntry>()
  private readonly maxKeys: number
  private readonly nowFn: () => number
  private evictions = 0
  private lastFullPruneAt = 0

  constructor(options: MemoryRateLimiterOptions = {}) {
    this.maxKeys = Math.max(16, Math.floor(options.maxKeys ?? DEFAULT_RATE_LIMIT_MAX_KEYS))
    this.nowFn = options.now ?? Date.now
  }

  private pruneAndBound(now: number): void {
    // Cheap opportunistic head-prune (up to 8 entries)
    let scanned = 0
    for (const [k, entry] of this.entries) {
      if (entry.resetAt <= now) {
        this.entries.delete(k)
      } else if (++scanned >= 8) {
        break
      }
    }
    // Rate-limit full expiry sweeps to at most once per second so spray attacks never trigger O(N^2) scans.
    if (this.entries.size >= this.maxKeys && now - this.lastFullPruneAt >= 1_000) {
      this.lastFullPruneAt = now
      for (const [k, entry] of this.entries) {
        if (entry.resetAt <= now) this.entries.delete(k)
      }
    }
    while (this.entries.size >= this.maxKeys) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
      this.evictions += 1
    }
  }

  getStats(): { size: number; maxSize: number; evictions: number } {
    return {
      size: this.entries.size,
      maxSize: this.maxKeys,
      evictions: this.evictions,
    }
  }

  async consume(key: string, maxAttempts = DEFAULT_MAX_ATTEMPTS, windowMs = DEFAULT_WINDOW_MS): Promise<RateLimitResult> {
    if (maxAttempts <= 0) return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterSec: 0 }
    const now = this.nowFn()
    const effectiveWindowMs = Math.max(1, windowMs)
    const compositeKey = `${maxAttempts}:${effectiveWindowMs}\0${key}`
    const existing = this.entries.get(compositeKey)
    if (existing && existing.resetAt > now) {
      // Touch for LRU ordering
      this.entries.delete(compositeKey)
      this.entries.set(compositeKey, existing)
      if (existing.count >= maxAttempts) {
        const msBeforeNext = Math.max(1, existing.resetAt - now)
        return { allowed: false, remaining: 0, retryAfterSec: Math.max(1, Math.ceil(msBeforeNext / 1000)) }
      }
      existing.count += 1
      return { allowed: true, remaining: Math.max(0, maxAttempts - existing.count), retryAfterSec: 0 }
    }
    if (existing) {
      this.entries.delete(compositeKey)
    } else if (this.entries.size >= this.maxKeys) {
      this.pruneAndBound(now)
    }
    this.entries.set(compositeKey, { count: 1, resetAt: now + effectiveWindowMs })
    return { allowed: true, remaining: Math.max(0, maxAttempts - 1), retryAfterSec: 0 }
  }
}

function parseLimitEnv(name: string, fallback: number): number | undefined {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return undefined
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback
}

export function authRateLimitMax(): number {
  const fromEnv = parseLimitEnv('BIU_AUTH_RATE_LIMIT', DEFAULT_MAX_ATTEMPTS)
  if (fromEnv !== undefined) return fromEnv
  return !isVitestRuntime() && getRuntimeCapabilities().isMultiTenant ? DEFAULT_MAX_ATTEMPTS : 0
}

export function authIpRateLimitMax(accountLimit = authRateLimitMax()): number {
  if (accountLimit <= 0) return 0
  return (
    parseLimitEnv('BIU_AUTH_IP_RATE_LIMIT', Math.max(DEFAULT_AUTH_IP_MAX_ATTEMPTS, accountLimit)) ??
    Math.max(DEFAULT_AUTH_IP_MAX_ATTEMPTS, accountLimit * 15)
  )
}

export async function checkAuthRateLimit(
  realtime: Pick<RealtimeBusPort, 'checkRateLimit'> | undefined,
  local: MemoryRateLimiter,
  opts: {
    action: 'login' | 'register' | 'password'
    ip: string
    identifier?: string
    windowMs?: number
    accountMaxAttempts?: number
    ipMaxAttempts?: number
    identifierMaxAttempts?: number
  },
): Promise<RateLimitResult> {
  const accountMax = opts.accountMaxAttempts ?? authRateLimitMax()
  if (accountMax <= 0) return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterSec: 0 }
  const windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS
  const ip = String(opts.ip ?? '').trim() || 'unknown'
  const check = (key: string, maxAttempts: number) =>
    realtime ? realtime.checkRateLimit(key, { windowMs, maxAttempts }) : local.consume(key, maxAttempts, windowMs)

  const ipMax = opts.ipMaxAttempts ?? authIpRateLimitMax(accountMax)
  if (ipMax > 0) {
    const ipResult = await check(`auth:${opts.action}:ip:${ip}`, ipMax)
    if (!ipResult.allowed) return ipResult
  }
  const cleanId = String(opts.identifier ?? '').trim().toLowerCase()
  if (!cleanId) {
    return await check(`auth:${opts.action}:${ip}:_anon`, accountMax)
  }
  const identifierMax = opts.identifierMaxAttempts ?? accountMax
  return await check(`auth:${opts.action}:id:${cleanId}`, identifierMax)
}
