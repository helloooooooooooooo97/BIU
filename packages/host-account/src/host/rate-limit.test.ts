import assert from 'node:assert/strict'
import { test } from 'vitest'
import { checkAuthRateLimit, MemoryRateLimiter } from './rate-limit.ts'

test('MemoryRateLimiter blocks bursts, isolates keys, supports unlimited mode, and recovers after window expires', async () => {
  const limiter = new MemoryRateLimiter()
  const windowMs = 60

  assert.deepEqual(await limiter.consume('login:1.2.3.4', 2, windowMs), { allowed: true, remaining: 1, retryAfterSec: 0 })
  assert.deepEqual(await limiter.consume('login:1.2.3.4', 2, windowMs), { allowed: true, remaining: 0, retryAfterSec: 0 })

  const blocked = await limiter.consume('login:1.2.3.4', 2, windowMs)
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.remaining, 0)
  assert.ok(blocked.retryAfterSec >= 1)

  // Different key is unaffected; limit <= 0 bypasses limiting
  assert.equal((await limiter.consume('login:5.6.7.8', 2, windowMs)).allowed, true)
  assert.deepEqual(await limiter.consume('login:unlimited', 0, windowMs), {
    allowed: true,
    remaining: Number.POSITIVE_INFINITY,
    retryAfterSec: 0,
  })

  // Recovers once window expires
  await new Promise((r) => setTimeout(r, windowMs + 25))
  assert.equal((await limiter.consume('login:1.2.3.4', 2, windowMs)).allowed, true)
})

test('checkAuthRateLimit delegates to RealtimeBusPort when registered', async () => {
  const local = new MemoryRateLimiter()
  const calls: Array<{ key: string; maxAttempts: number }> = []
  const fakeRealtime = {
    async checkRateLimit(key: string, opts: { windowMs: number; maxAttempts: number }) {
      calls.push({ key, maxAttempts: opts.maxAttempts })
      return { allowed: false, remaining: 0, retryAfterSec: 42 }
    },
  }

  const delegated = await checkAuthRateLimit(fakeRealtime, local, {
    action: 'login',
    ip: '1.2.3.4',
    identifier: 'ada@biu.dev',
    windowMs: 60_000,
    accountMaxAttempts: 5,
    ipMaxAttempts: 50,
  })
  assert.deepEqual(delegated, { allowed: false, remaining: 0, retryAfterSec: 42 })
  assert.deepEqual(calls, [{ key: 'auth:login:ip:1.2.3.4', maxAttempts: 50 }])
})

test('checkAuthRateLimit enforces two-tier NAT IP ceiling and per-account brute-force limit', async () => {
  const local = new MemoryRateLimiter()
  const corpNatIp = '203.0.113.10'

  // 200 distinct users behind one NAT IP succeed within a 220/min IP ceiling
  for (let i = 0; i < 200; i += 1) {
    const res = await checkAuthRateLimit(undefined, local, {
      action: 'login',
      ip: corpNatIp,
      identifier: `user${i}@corp.example.com`,
      accountMaxAttempts: 20,
      ipMaxAttempts: 220,
    })
    assert.equal(res.allowed, true, `user ${i} behind shared NAT IP should be allowed`)
  }

  // Brute-forcing one account hits the per-(IP + identifier) limit at attempt 21 (case-insensitive)
  for (let i = 1; i < 20; i += 1) {
    const res = await checkAuthRateLimit(undefined, local, {
      action: 'login',
      ip: corpNatIp,
      identifier: 'USER0@corp.example.com',
      accountMaxAttempts: 20,
      ipMaxAttempts: 220,
    })
    assert.equal(res.allowed, true)
  }
  const blockedAccount = await checkAuthRateLimit(undefined, local, {
    action: 'login',
    ip: corpNatIp,
    identifier: 'user0@corp.example.com',
    accountMaxAttempts: 20,
    ipMaxAttempts: 220,
  })
  assert.equal(blockedAccount.allowed, false)

  // Exceeding the 220/min per-IP ceiling blocks subsequent logins from that IP
  const ipFlood = await checkAuthRateLimit(undefined, local, {
    action: 'login',
    ip: corpNatIp,
    identifier: 'flood@corp.example.com',
    accountMaxAttempts: 20,
    ipMaxAttempts: 220,
  })
  assert.equal(ipFlood.allowed, false)
})
