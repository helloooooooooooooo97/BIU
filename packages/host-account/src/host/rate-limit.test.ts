import assert from 'node:assert/strict'
import { test } from 'vitest'
import { checkAuthRateLimit, checkDistributedRateLimit, SlidingWindowLimiter } from './rate-limit.ts'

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

test('checkAuthRateLimit allows 200 users behind one corporate NAT IP while blocking single-account brute force and IP floods', async () => {
  const limiter = new SlidingWindowLimiter(60_000, 20)
  const corpNatIp = '203.0.113.10'
  const t0 = 100_000

  // 200 distinct users behind one NAT IP all log in within 1 minute without lockout
  for (let i = 0; i < 200; i += 1) {
    const res = await checkAuthRateLimit(undefined, limiter, {
      action: 'login',
      ip: corpNatIp,
      identifier: `user${i}@corp.example.com`,
      accountMaxAttempts: 20,
      now: t0 + i,
    })
    assert.equal(res.allowed, true, `user ${i} behind shared NAT IP should be allowed`)
  }

  // Brute-forcing a single account from that IP hits the per-(IP + identifier) limit at attempt 21
  for (let i = 1; i < 20; i += 1) {
    const res = await checkAuthRateLimit(undefined, limiter, {
      action: 'login',
      ip: corpNatIp,
      identifier: 'USER0@corp.example.com',
      accountMaxAttempts: 20,
      now: t0 + 500 + i,
    })
    assert.equal(res.allowed, true)
  }
  const blockedAccount = await checkAuthRateLimit(undefined, limiter, {
    action: 'login',
    ip: corpNatIp,
    identifier: 'user0@corp.example.com',
    accountMaxAttempts: 20,
    now: t0 + 600,
  })
  assert.equal(blockedAccount.allowed, false)

  // Another user on the same corporate NAT IP is still unaffected
  const otherUser = await checkAuthRateLimit(undefined, limiter, {
    action: 'login',
    ip: corpNatIp,
    identifier: 'user201@corp.example.com',
    accountMaxAttempts: 20,
    now: t0 + 601,
  })
  assert.equal(otherUser.allowed, true)

  // Exceeding the per-IP ceiling (e.g., custom ipMaxAttempts=230) blocks further requests from that IP
  const ipFlood = await checkAuthRateLimit(undefined, limiter, {
    action: 'login',
    ip: corpNatIp,
    identifier: 'flood@corp.example.com',
    accountMaxAttempts: 20,
    ipMaxAttempts: 220,
    now: t0 + 602,
  })
  assert.equal(ipFlood.allowed, false)
})

test('SlidingWindowLimiter supports async consume(), reset(), unlimited mode, and bounded bucket cap', async () => {
  const limiter = new SlidingWindowLimiter(10_000, 2, 3)

  // Async consume shares state with sync check and enforces limit
  const c1 = await limiter.consume('acct:1', { now: 1000 })
  assert.deepEqual(c1, { allowed: true, remaining: 1, retryAfterSec: 0 })
  const c2 = limiter.check('acct:1', 2000)
  assert.deepEqual(c2, { allowed: true, remaining: 0, retryAfterSec: 0 })
  const c3 = await limiter.consume('acct:1', { now: 3000 })
  assert.equal(c3.allowed, false)
  assert.equal(c3.remaining, 0)
  assert.equal(c3.retryAfterSec, 8)

  // reset(key) clears only that key
  await limiter.consume('acct:2', { now: 3000 })
  await limiter.reset('acct:1')
  assert.equal((await limiter.consume('acct:1', { now: 3500 })).allowed, true)
  assert.equal(limiter.size, 2)

  // Bucket cap evicts oldest keys to bound memory
  await limiter.consume('acct:3', { now: 3600 })
  await limiter.consume('acct:4', { now: 3700 })
  assert.equal(limiter.size, 3)

  // Unlimited mode (limit <= 0)
  assert.deepEqual(await limiter.consume('acct:unlimited', { now: 3800, limit: 0 }), {
    allowed: true,
    remaining: Number.POSITIVE_INFINITY,
    retryAfterSec: 0,
  })

  // reset() clears all buckets
  await limiter.reset()
  assert.equal(limiter.size, 0)
})
