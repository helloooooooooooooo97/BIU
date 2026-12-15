import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { Context } from 'cordis'
import * as http from '@biu/host-http'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import * as account from './index.ts'
import { checkAuthRateLimit, clientIp, MemoryRateLimiter } from './rate-limit.ts'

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

test('clientIp ignores spoofed X-Forwarded-For unless BIU_TRUSTED_PROXIES is configured and picks rightmost untrusted hop', () => {
  const mkReq = (remoteAddress: string, xff?: string): IncomingMessage =>
    ({
      socket: { remoteAddress },
      headers: xff !== undefined ? { 'x-forwarded-for': xff } : {},
    }) as unknown as IncomingMessage

  // Default (BIU_TRUSTED_PROXIES unset): ignore spoofed XFF completely
  assert.equal(clientIp(mkReq('203.0.113.50', '1.1.1.1'), ''), '203.0.113.50')
  assert.equal(clientIp(mkReq('::ffff:203.0.113.50', '1.1.1.1, 2.2.2.2'), undefined), '203.0.113.50')

  // Untrusted direct peer: ignore XFF even when BIU_TRUSTED_PROXIES is configured
  assert.equal(clientIp(mkReq('203.0.113.50', '1.1.1.1'), '10.0.0.0/8, loopback'), '203.0.113.50')

  // Trusted proxy: select rightmost untrusted hop (ignoring attacker-prepended leftmost spoofed IP)
  assert.equal(clientIp(mkReq('10.0.0.5', '1.1.1.1, 198.51.100.77'), '10.0.0.0/8'), '198.51.100.77')
  assert.equal(
    clientIp(mkReq('::ffff:10.0.0.5', '1.1.1.1, 198.51.100.77, 10.0.0.2'), '10.0.0.0/8'),
    '198.51.100.77',
  )
  assert.equal(clientIp(mkReq('127.0.0.1', '9.9.9.9, 198.51.100.88'), 'loopback'), '198.51.100.88')
})

test('checkAuthRateLimit keys email bucket independently of IP so rotating IPs cannot bypass brute-force limit', async () => {
  const local = new MemoryRateLimiter()
  for (let i = 0; i < 5; i += 1) {
    const res = await checkAuthRateLimit(undefined, local, {
      action: 'login',
      ip: `198.51.100.${i + 1}`,
      identifier: 'Victim@Example.COM',
      accountMaxAttempts: 5,
      ipMaxAttempts: 100,
    })
    assert.equal(res.allowed, true)
  }
  // 6th attempt from a brand new IP against the same email MUST be blocked
  const blocked = await checkAuthRateLimit(undefined, local, {
    action: 'login',
    ip: '203.0.113.200',
    identifier: 'victim@example.com',
    accountMaxAttempts: 5,
    ipMaxAttempts: 100,
  })
  assert.equal(blocked.allowed, false)
})

test('HTTP /api/account/login blocks rotating XFF brute-force and sets Secure cookie in cloud mode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-auth-rl-'))
  mkdirSync(join(dir, 'public'))
  writeFileSync(join(dir, 'public', 'index.html'), '<html></html>')
  const prevLimit = process.env.BIU_AUTH_RATE_LIMIT
  const prevOnline = process.env.BIU_ONLINE
  const prevTrusted = process.env.BIU_TRUSTED_PROXIES
  process.env.BIU_AUTH_RATE_LIMIT = '3'
  process.env.BIU_ONLINE = '1'
  process.env.BIU_TRUSTED_PROXIES = 'loopback'

  const ctx = new Context()
  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: join(dir, 'public'), sharePort: 0 })
  await ctx.plugin(account, { sqlDriver: driver })
  const port = await ready
  const origin = `http://127.0.0.1:${port}`

  try {
    // Register sets Secure biu_account cookie in cloud mode
    const reg = await fetch(`${origin}/api/account/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Ada', email: 'ada-rl@example.com', password: 'correct-password' }),
    })
    assert.equal(reg.status, 201)
    const regCookie = reg.headers.get('set-cookie') ?? ''
    assert.match(regCookie, /biu_account=/)
    assert.match(regCookie, /;\s*Secure/)

    // Rotate XFF IPs across 3 bad login attempts for the same email -> 4th attempt returns 429
    for (let i = 1; i <= 3; i += 1) {
      const attempt = await fetch(`${origin}/api/account/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': `198.51.100.${i}`,
        },
        body: JSON.stringify({ email: 'ada-rl@example.com', password: 'wrong-password' }),
      })
      assert.equal(attempt.status, 401)
    }
    const throttled = await fetch(`${origin}/api/account/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.99',
      },
      body: JSON.stringify({ email: 'ADA-RL@example.com', password: 'wrong-password' }),
    })
    assert.equal(throttled.status, 429)
  } finally {
    await ctx.fiber.dispose()
    await driver.close()
    rmSync(dir, { recursive: true, force: true })
    if (prevLimit === undefined) delete process.env.BIU_AUTH_RATE_LIMIT
    else process.env.BIU_AUTH_RATE_LIMIT = prevLimit
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevTrusted === undefined) delete process.env.BIU_TRUSTED_PROXIES
    else process.env.BIU_TRUSTED_PROXIES = prevTrusted
  }
})
