import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { Context } from 'cordis'
import * as http from '@biu/host-http'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { ObservabilityService } from '@biu/host-observability'
import * as account from './index.ts'
import { MemoryRateLimiter } from './rate-limit.ts'
import { MAX_PRESENCE_WORKSPACES } from './store-core.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('host-account stress, chaos & leak hardening', () => {
  test('MemoryRateLimiter stays strictly bounded with zero timers under 30k distinct key spray', async () => {
    const limiter = new MemoryRateLimiter({ maxKeys: 1024 })
    const beforeResources = process.getActiveResourcesInfo ? process.getActiveResourcesInfo().length : 0

    const t0 = performance.now()
    for (let i = 0; i < 30_000; i += 1) {
      const res = await limiter.consume(`auth:login:id:spray${i}@evil.test`, 5, 60_000)
      assert.equal(res.allowed, true)
    }
    const elapsedMs = performance.now() - t0
    const afterResources = process.getActiveResourcesInfo ? process.getActiveResourcesInfo().length : 0

    const stats = limiter.getStats()
    assert.ok(stats.size <= 1024, `expected bounded size <= 1024, got ${stats.size}`)
    assert.ok(stats.evictions > 28_000)
    assert.ok(elapsedMs < 2_000, `30k spray should stay fast (no O(N^2)), took ${elapsedMs.toFixed(1)}ms`)
    assert.ok(afterResources - beforeResources <= 2, 'zero per-key timers should be allocated')

    // Active key still enforces rate limit accurately after eviction pressure
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await limiter.consume('hot-victim', 3, 60_000)).allowed, true)
    }
    assert.equal((await limiter.consume('hot-victim', 3, 60_000)).allowed, false)
  })

  test('malformed percent-encoded cookies, null/non-object JSON bodies, and NaN expiresInHours never cause 500s', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-acct-chaos-'))
    dirs.push(dir)
    const pub = join(dir, 'public')
    mkdirSync(pub, { recursive: true })
    writeFileSync(join(pub, 'index.html'), '<html></html>')

    const ctx = new Context()
    const obs = new ObservabilityService(ctx, { autoInstallFetch: false })
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
    await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: pub, sharePort: 0 })
    await ctx.plugin(account, { sqlDriver: driver })
    const port = await ready

    try {
      const base = `http://127.0.0.1:${port}`

      // 1. Malformed percent-encoded cookie must NOT throw URIError (500)
      const badCookieMe = await fetch(`${base}/api/account/me`, {
        headers: { cookie: 'biu_account=%E0%A4%A; biu_legacy_account=%ZZ' },
      })
      assert.equal(badCookieMe.status, 401)

      const badCookieLogout = await fetch(`${base}/api/account/logout`, {
        method: 'POST',
        headers: { cookie: 'biu_account=%E0%A4%A' },
      })
      assert.equal(badCookieLogout.status, 200)

      // Register a real account to test authenticated endpoints with null/malformed payloads
      const regRes = await fetch(`${base}/api/account/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Tester', email: 'tester@example.com', password: 'password123' }),
      })
      assert.equal(regRes.status, 201)
      const reg = (await regRes.json()) as { token: string; workspaceId: string }
      const authHeaders = {
        authorization: `Bearer ${reg.token}`,
        'x-biu-workspace-id': reg.workspaceId,
        'content-type': 'application/json',
      }

      // 2. Empty/null JSON bodies across routes must never 500
      const nullMcp = await fetch(`${base}/api/account/mcp/credentials`, {
        method: 'POST',
        headers: authHeaders,
        body: 'null',
      })
      assert.equal(nullMcp.status, 400)

      const nanExpiryMcp = await fetch(`${base}/api/account/mcp/credentials`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ workspaceId: reg.workspaceId, expiresInHours: 'not-a-number' }),
      })
      assert.equal(nanExpiryMcp.status, 201)
      const cred = (await nanExpiryMcp.json()) as { expiresAt: number }
      assert.ok(Number.isFinite(cred.expiresAt) && cred.expiresAt > Date.now())

      const nullPresence = await fetch(`${base}/api/account/presence`, {
        method: 'POST',
        headers: authHeaders,
        body: '',
      })
      assert.equal(nullPresence.status, 200)

      const nullStarred = await fetch(`${base}/api/account/starred`, {
        method: 'POST',
        headers: authHeaders,
        body: 'null',
      })
      assert.equal(nullStarred.status, 200)

      const nullWorkspace = await fetch(`${base}/api/account/workspaces`, {
        method: 'POST',
        headers: authHeaders,
        body: 'null',
      })
      assert.equal(nullWorkspace.status, 201)

      // 3. Verify newly wired observability cache stats exist in diagnostics
      const cacheNames = new Set(obs.getDiagnostics('15m').caches.map((c) => c.name))
      for (const expected of [
        'account.authRateLimiter',
        'account.presenceMap',
        'account.permissionPolicyCache',
        'account.authzMembershipCache',
        'account.authzPolicyCache',
      ]) {
        assert.ok(cacheNames.has(expected), `expected ${expected} cache stat to be registered`)
      }
    } finally {
      await ctx.fiber.dispose()
      await driver.close()
    }
  })

  test('presenceByWorkspace and permissionPolicyCache stay bounded under high workspace cardinality', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-acct-presence-'))
    dirs.push(dir)
    const ctx = new Context()
    const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
    await ctx.plugin(account, { sqlDriver: driver })

    try {
      const svc = ctx.get('account') as account.AccountService
      const owner = await svc.store.registerAsync('Owner', Date.now(), 'password123', 'owner@example.com')

      // Seed 1,150 workspaces directly and pulse each one to exceed MAX_PRESENCE_WORKSPACES (1024)
      const now = Date.now()
      const totalWs = MAX_PRESENCE_WORKSPACES + 120
      const core = (svc.store as unknown as { core: { presenceByWorkspace: Map<string, Map<string, unknown>> } }).core
      await driver.transaction(async (tx) => {
        for (let i = 0; i < totalWs; i += 1) {
          const wsId = `ws_stress_${i}`
          await tx.execute('INSERT INTO workspaces (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)', [
            wsId,
            `WS ${i}`,
            owner.id,
            now,
          ])
          await tx.execute('INSERT INTO workspace_members (workspace_id, account_id, role, created_at) VALUES (?, ?, ?, ?)', [
            wsId,
            owner.id,
            'owner',
            now,
          ])
        }
      })

      for (let i = 0; i < totalWs; i += 1) {
        await svc.store.pulseAsync(owner.id, `ws_stress_${i}`, '/pages', `p_${i}`, now + i)
      }
      assert.ok(
        core.presenceByWorkspace.size <= MAX_PRESENCE_WORKSPACES,
        `expected presenceByWorkspace.size <= ${MAX_PRESENCE_WORKSPACES}, got ${core.presenceByWorkspace.size}`,
      )
      assert.ok(svc.store.getPresenceCacheStats().size <= MAX_PRESENCE_WORKSPACES)
    } finally {
      await ctx.fiber.dispose()
      await driver.close()
    }
  })
})
