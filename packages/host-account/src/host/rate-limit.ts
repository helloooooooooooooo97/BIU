import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'
import { isVitestRuntime } from '@biu/host-runtime/env'
import type { RealtimeBusPort } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'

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

function normalizeIp(raw: string | undefined): string {
  let ip = String(raw ?? '').trim().replace(/^\[|\]$/g, '').toLowerCase()
  const zoneIdx = ip.indexOf('%')
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx)
  if (ip.startsWith('::ffff:')) {
    const v4 = ip.slice('::ffff:'.length)
    if (isIP(v4) === 4) return v4
  }
  return ip
}

function parseIpv4Uint32(ip: string): number | null {
  if (isIP(ip) !== 4) return null
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return (((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0)
}

function expandIpv6BigInt(ip: string): bigint | null {
  if (isIP(ip) !== 6) return null
  let addr = ip.toLowerCase()
  const lastColon = addr.lastIndexOf(':')
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Uint32(addr.slice(lastColon + 1))
    if (v4 === null) return null
    const hi = ((v4 >>> 16) & 0xffff).toString(16)
    const lo = (v4 & 0xffff).toString(16)
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = addr.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - (left.length + right.length)
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null
  const full = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right]
  let value = 0n
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null
    value = (value << 16n) | BigInt(Number.parseInt(part, 16))
  }
  return value
}

function matchesTrustedEntry(ip: string, rawEntry: string): boolean {
  const entry = rawEntry.trim().toLowerCase()
  if (!entry) return false
  if (entry === '*') return true
  if (entry === 'loopback') {
    return ip === '::1' || matchesTrustedEntry(ip, '127.0.0.0/8')
  }
  const slash = entry.indexOf('/')
  if (slash < 0) {
    return ip === normalizeIp(entry)
  }
  const base = normalizeIp(entry.slice(0, slash))
  const prefixLen = Number(entry.slice(slash + 1))
  if (!Number.isInteger(prefixLen) || prefixLen < 0) return false
  const v4Ip = parseIpv4Uint32(ip)
  const v4Base = parseIpv4Uint32(base)
  if (v4Ip !== null && v4Base !== null && prefixLen <= 32) {
    const mask = prefixLen === 0 ? 0 : ((0xffffffff << (32 - prefixLen)) >>> 0)
    return (v4Ip & mask) === (v4Base & mask)
  }
  const v6Ip = expandIpv6BigInt(ip)
  const v6Base = expandIpv6BigInt(base)
  if (v6Ip !== null && v6Base !== null && prefixLen <= 128) {
    const shift = BigInt(128 - prefixLen)
    return (v6Ip >> shift) === (v6Base >> shift)
  }
  return false
}

function isTrustedProxy(ip: string, trustedEntries: string[]): boolean {
  if (!ip || trustedEntries.length === 0) return false
  return trustedEntries.some((entry) => matchesTrustedEntry(ip, entry))
}

export function clientIp(
  req: IncomingMessage,
  trustedProxiesRaw: string | undefined = process.env.BIU_TRUSTED_PROXIES,
): string {
  const socketIp = normalizeIp(req.socket?.remoteAddress)
  const trustedEntries = String(trustedProxiesRaw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (trustedEntries.length === 0 || !socketIp || !isTrustedProxy(socketIp, trustedEntries)) {
    return socketIp || 'unknown'
  }
  const rawXff = req.headers['x-forwarded-for']
  const xffText = Array.isArray(rawXff) ? rawXff.join(',') : String(rawXff ?? '')
  const hops = xffText
    .split(',')
    .map((hop) => normalizeIp(hop))
    .filter(Boolean)
  if (hops.length === 0) return socketIp
  for (let i = hops.length - 1; i >= 0; i -= 1) {
    const candidate = hops[i]!
    if (!isTrustedProxy(candidate, trustedEntries)) {
      return candidate
    }
  }
  return hops[0] || socketIp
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
  return !isVitestRuntime() && getRuntimePolicy().enforceTenantQuotas ? DEFAULT_MAX_ATTEMPTS : 0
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
