import type { IncomingMessage } from 'node:http'
import type { RealtimeBusPort } from '@biu/host-plugin-loader/ports'
import { getRuntimePolicy } from '@biu/host-plugin-loader/runtime'
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible'

const DEFAULT_WINDOW_MS = 60_000
const DEFAULT_MAX_ATTEMPTS = 20
export const DEFAULT_AUTH_IP_MAX_ATTEMPTS = 300

export interface RateLimitResult {
  allowed: boolean
  remaining: number
  retryAfterSec: number
}

export class MemoryRateLimiter {
  private readonly limiters = new Map<string, RateLimiterMemory>()

  async consume(key: string, maxAttempts = DEFAULT_MAX_ATTEMPTS, windowMs = DEFAULT_WINDOW_MS): Promise<RateLimitResult> {
    if (maxAttempts <= 0) return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterSec: 0 }
    const bucketId = `${maxAttempts}:${windowMs}`
    let limiter = this.limiters.get(bucketId)
    if (!limiter) {
      limiter = new RateLimiterMemory({ points: maxAttempts, duration: Math.max(0.001, windowMs / 1000) })
      this.limiters.set(bucketId, limiter)
    }
    try {
      const res = await limiter.consume(key)
      return { allowed: true, remaining: Math.max(0, res.remainingPoints), retryAfterSec: 0 }
    } catch (error) {
      if (error instanceof RateLimiterRes) {
        return { allowed: false, remaining: 0, retryAfterSec: Math.max(1, Math.ceil(error.msBeforeNext / 1000)) }
      }
      throw error
    }
  }
}

export function clientIp(req: IncomingMessage): string {
  return String(req.headers['x-forwarded-for'] ?? '').split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown'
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
  return !process.env.VITEST && getRuntimePolicy().enforceTenantQuotas ? DEFAULT_MAX_ATTEMPTS : 0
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
  const cleanId = String(opts.identifier ?? '').trim().toLowerCase() || '_anon'
  return await check(`auth:${opts.action}:${ip}:${cleanId}`, accountMax)
}
