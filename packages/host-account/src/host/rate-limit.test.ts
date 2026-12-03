import assert from 'node:assert/strict'
import { test } from 'vitest'
import { checkDistributedRateLimit, SlidingWindowLimiter } from './rate-limit.ts'

test('SlidingWindowLimiter blocks bursts and recovers after window expires', () => {
  const limiter = new SlidingWindowLimiter(10_000, 3)
  assert.equal(limiter.check('login:1.2.3.4', 1000).allowed, true)
  assert.equal(limiter.check('login:1.2.3.4', 2000).allowed, true)
  assert.equal(limiter.check('login:1.2.3.4', 3000).allowed, true)

  const blocked = limiter.check('login:1.2.3.4', 4000)
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.remaining, 0)
  assert.equal(blocked.retryAfterSec, 7)

  // Different IP is unaffected
  assert.equal(limiter.check('login:5.6.7.8', 4000).allowed, true)

  // After oldest attempt (1000) expires at >11000, slot opens again
  const recovered = limiter.check('login:1.2.3.4', 11_001)
  assert.equal(recovered.allowed, true)
})

test('checkDistributedRateLimit delegates to RealtimeBusPort when registered and falls back to SlidingWindowLimiter otherwise', async () => {
  const fallback = new SlidingWindowLimiter(10_000, 1)
  const calls: Array<{ key: string; maxAttempts: number }> = []
  const fakeRealtime = {
    async checkRateLimit(key: string, opts: { windowMs: number; maxAttempts: number; now?: number }) {
      calls.push({ key, maxAttempts: opts.maxAttempts })
      return { allowed: false, remaining: 0, retryAfterSec: 42 }
    },
  }

  // When RealtimeBusPort is registered, it handles rate limiting without consuming local fallback slots
  const delegated = await checkDistributedRateLimit(fakeRealtime, fallback, 'auth:login:1.2.3.4', {
    windowMs: 60_000,
    maxAttempts: 5,
    now: 1000,
  })
  assert.deepEqual(delegated, { allowed: false, remaining: 0, retryAfterSec: 42 })
  assert.deepEqual(calls, [{ key: 'auth:login:1.2.3.4', maxAttempts: 5 }])

  // When RealtimeBusPort is absent, falls back to local SlidingWindowLimiter
  const first = await checkDistributedRateLimit(undefined, fallback, 'auth:login:1.2.3.4', {
    windowMs: 10_000,
    maxAttempts: 1,
    now: 1000,
  })
  assert.equal(first.allowed, true)
  const second = await checkDistributedRateLimit(undefined, fallback, 'auth:login:1.2.3.4', {
    windowMs: 10_000,
    maxAttempts: 1,
    now: 2000,
  })
  assert.equal(second.allowed, false)
})
