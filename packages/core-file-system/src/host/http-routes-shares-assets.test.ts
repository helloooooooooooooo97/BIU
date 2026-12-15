import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import * as http from '@biu/host-http'
import * as account from '@biu/host-account'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { DatabaseService } from './index.ts'
import { SharesStore } from './shares-store.ts'
import { registerDatabaseShareAndAssetRoutes } from './http-routes-shares-assets.ts'

const dirs: string[] = []

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

test('A1 & A6 HTTP routes: cross-workspace share isolation on /views/pages::all and share password rate-limit blocks rotating XFF', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-http-shares-a1-a6-'))
  dirs.push(dir)
  const publicDir = join(dir, 'public')
  mkdirSync(publicDir, { recursive: true })
  writeFileSync(join(publicDir, 'index.html'), '<html></html>')

  const prevOnline = process.env.BIU_ONLINE
  const prevTrusted = process.env.BIU_TRUSTED_PROXIES
  process.env.BIU_ONLINE = '1'
  process.env.BIU_TRUSTED_PROXIES = 'loopback'

  const ctx = new Context()
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir, sharePort: 0 })
  await ctx.plugin(account, { sqlDriver: new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') }) })
  const port = await ready
  const origin = `http://127.0.0.1:${port}`

  const accountSvc = ctx.get('account') as account.AccountService
  const alice = await accountSvc.store.registerAsync('Alice', Date.now(), 'secret1', 'a1-alice@example.com')
  const bob = await accountSvc.store.registerAsync('Bob', Date.now(), 'secret1', 'a1-bob@example.com')
  const wsA = await accountSvc.store.createWorkspaceAsync(alice.id, 'Alice WS')
  const wsB = await accountSvc.store.createWorkspaceAsync(bob.id, 'Bob WS')
  const aliceLogin = await accountSvc.store.loginAsync('a1-alice@example.com', 'secret1', 'dev-a')
  const bobLogin = await accountSvc.store.loginAsync('a1-bob@example.com', 'secret1', 'dev-b')

  // Both workspaces own the deterministic view record /views/pages::all
  await accountSvc.store.attachAsAsync(wsA.id, '/views', 'pages::all', alice.id, { accessMode: 'private' })
  await accountSvc.store.attachAsAsync(wsB.id, '/views', 'pages::all', bob.id, { accessMode: 'private' })

  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const shares = new SharesStore().setSqlDriver(new SqliteAsyncDriver({ path: join(dir, 'shares.sqlite') }), { ownsDriver: true })
  db.shares = shares
  db.register({
    id: 'views',
    path: '/views',
    schema: { fields: { id: { type: 'string' }, title: { type: 'string', writable: true } } },
    list: () => [{ id: 'pages::all', title: 'All Pages' }],
    get: (id) => (id === 'pages::all' ? { id: 'pages::all', title: 'All Pages' } : null),
  })
  db.register({
    id: 'pages',
    path: '/pages',
    schema: { fields: { id: { type: 'string' }, title: { type: 'string', writable: true } } },
    list: () => [],
    get: () => null,
  })
  const savedViews = {
    viewsFor: () => [{ id: 'all', name: 'All Pages', mode: 'table', sortField: 'title', sortDir: 'asc', filters: {}, columns: ['title'] }],
  }
  registerDatabaseShareAndAssetRoutes({
    ctx,
    db: db as never,
    tags: db.tags,
    savedViews: savedViews as never,
    shares,
    assets: {} as never,
    activeDataLocation: () => 'cloud',
    ensureSeedsForPath: () => {},
    requireSavedViewsPath: async () => {},
  })

  try {
    const aliceHeaders = {
      'content-type': 'application/json',
      authorization: `Bearer ${aliceLogin.token}`,
      'x-biu-workspace-id': wsA.id,
    }
    const bobHeaders = {
      'content-type': 'application/json',
      authorization: `Bearer ${bobLogin.token}`,
      'x-biu-workspace-id': wsB.id,
    }

    // 1. A1: Alice creates a password-protected share for /views/pages::all in wsA
    const createA = await fetch(`${origin}/api/db/shares`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({
        kind: 'record',
        collection: '/views',
        recordId: 'pages::all',
        password: 'alice-only-secret',
        enabled: true,
      }),
    })
    assert.equal(createA.status, 200)
    const { share: shareA } = (await createA.json()) as { share: { token: string; hasPassword: boolean; workspaceId?: string } }
    assert.equal(shareA.hasPassword, true)
    assert.equal(shareA.workspaceId, wsA.id)

    // 2. A1: Bob in wsB queries GET /api/db/shares (single & list) -> MUST NOT see Alice's token
    const bobSingle = await fetch(`${origin}/api/db/shares?collection=/views&kind=record&recordId=pages::all`, {
      headers: bobHeaders,
    })
    assert.equal(bobSingle.status, 200)
    const bobSingleData = (await bobSingle.json()) as { share: unknown }
    assert.equal(bobSingleData.share, null)

    const bobList = await fetch(`${origin}/api/db/shares`, { headers: bobHeaders })
    assert.equal(bobList.status, 200)
    const bobListData = (await bobList.json()) as { shares: Array<{ token: string }> }
    assert.equal(bobListData.shares.some((s) => s.token === shareA.token), false)

    // 3. A1: Bob posts password:null for /views/pages::all in wsB -> gets own token; Alice's token & password stay intact
    const createB = await fetch(`${origin}/api/db/shares`, {
      method: 'POST',
      headers: bobHeaders,
      body: JSON.stringify({
        kind: 'record',
        collection: '/views',
        recordId: 'pages::all',
        password: null,
        enabled: true,
      }),
    })
    assert.equal(createB.status, 200)
    const { share: shareB } = (await createB.json()) as { share: { token: string; hasPassword: boolean; workspaceId?: string } }
    assert.notEqual(shareB.token, shareA.token)
    assert.equal(shareB.workspaceId, wsB.id)
    assert.equal(shareB.hasPassword, false)

    // Alice's share still requires password!
    const unauthAliceShare = await fetch(`${origin}/api/share/${shareA.token}`)
    assert.equal(unauthAliceShare.status, 401)

    // 4. A1: Bob revokes /views/pages::all in wsB -> Alice's share is unaffected
    const revokeB = await fetch(`${origin}/api/db/shares`, {
      method: 'POST',
      headers: bobHeaders,
      body: JSON.stringify({
        kind: 'record',
        collection: '/views',
        recordId: 'pages::all',
        enabled: false,
      }),
    })
    assert.equal(revokeB.status, 200)
    assert.equal(await shares.getAsync(shareB.token), null)
    assert.equal((await shares.getAsync(shareA.token))?.token, shareA.token)

    // 5. A6: Brute-forcing Alice's share password with rotating X-Forwarded-For IPs hits 429 on attempt 21
    for (let i = 1; i <= 20; i += 1) {
      const bad = await fetch(`${origin}/api/share/${shareA.token}`, {
        headers: {
          'x-share-password': `wrong-guess-${i}`,
          'x-forwarded-for': `198.51.100.${i}`,
        },
      })
      assert.equal(bad.status, 401, `attempt ${i} should return 401`)
    }
    const throttled = await fetch(`${origin}/api/share/${shareA.token}`, {
      headers: {
        'x-share-password': 'wrong-guess-21',
        'x-forwarded-for': '203.0.113.250',
      },
    })
    assert.equal(throttled.status, 429, '21st guess with rotated XFF IP MUST be rate-limited per token')
    assert.ok(Number(throttled.headers.get('retry-after')) >= 1)

    // Suppress unused helper warning check
    runWithAccount(alice.id, () => runWithRequestWorkspace(wsA.id, () => {}))
  } finally {
    await ctx.fiber.dispose()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevTrusted === undefined) delete process.env.BIU_TRUSTED_PROXIES
    else process.env.BIU_TRUSTED_PROXIES = prevTrusted
  }
}, 30_000)
