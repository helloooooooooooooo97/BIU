/** @vitest-environment node */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { Context } from 'cordis'
import * as http from '@biu/host-http'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import * as accountPlugin from './index.ts'
import { decodeBase64AvatarDataUrl } from './avatar-url.ts'

async function rawRequest(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8')
  return await new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
      },
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

describe('host-account avatar CORS/304, avatar URL substitution, and scoped presence filtering', () => {
  it('returns CORS-safe 304 with RFC 7232 ETag matching on avatar, replaces base64 avatars with URLs, and filters presence by (collection, recordId)', async () => {
    const prevOnline = process.env.BIU_ONLINE
    const prevCors = process.env.BIU_CORS_ORIGINS
    process.env.BIU_ONLINE = '1'
    process.env.BIU_CORS_ORIGINS = 'https://desktop.biu.local'
    const dir = await mkdtemp(join(tmpdir(), 'account-avatar-presence-'))
    const ctx = new Context()
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
    const httpFiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: dir, sharePort: 0 })
    const accountFiber = await ctx.plugin(accountPlugin, { sqlDriver: driver })

    try {
      const port = await ready
      const store = ctx.account.store
      const ada = await store.registerAsync('Ada', Date.now(), 'pw1234', 'ada@example.com')
      const bob = await store.registerAsync('Bob', Date.now(), 'pw1234', 'bob@example.com')
      const cara = await store.registerAsync('Cara', Date.now(), 'pw1234', 'cara@example.com')
      const adaToken = (await store.openSessionAsync(ada.id, 'test')).token
      const bobToken = (await store.openSessionAsync(bob.id, 'test')).token
      const caraToken = (await store.openSessionAsync(cara.id, 'test')).token
      const ws = await store.createWorkspaceAsync(ada.id, 'Engineering')
      await store.addMemberAsync(ada.id, ws.id, bob.id)
      await store.addMemberAsync(ada.id, ws.id, cara.id)
      await store.setActiveAsync(ada.id, ws.id)
      await store.setActiveAsync(bob.id, ws.id)
      await store.setActiveAsync(cara.id, ws.id)

      const rawPng = Buffer.alloc(1024, 0x42)
      const largeAvatar = `data:image/png;base64,${rawPng.toString('base64')}`
      const decoded = decodeBase64AvatarDataUrl(largeAvatar)
      assert.ok(decoded)

      // Save large base64 avatar on Ada's workspace profile
      const saveRes = await rawRequest(
        port,
        'POST',
        '/api/account/workspace-profile',
        { authorization: `Bearer ${adaToken}`, 'x-biu-workspace-id': ws.id },
        { name: 'Ada', avatar: largeAvatar },
      )
      assert.equal(saveRes.status, 200)

      // 1. GET /api/account/me returns URL instead of raw base64
      const meRes = await rawRequest(port, 'GET', '/api/account/me', {
        authorization: `Bearer ${adaToken}`,
        'x-biu-workspace-id': ws.id,
      })
      assert.equal(meRes.status, 200)
      const meJson = JSON.parse(meRes.body.toString('utf8')) as { avatar: string }
      const expectedAvatarUrl = `/api/account/avatar/${encodeURIComponent(ada.id)}?ws=${encodeURIComponent(ws.id)}&v=${decoded.hash}`
      assert.equal(meJson.avatar, expectedAvatarUrl)

      // 2. GET /api/account/workspaces/:id/members returns URL instead of raw base64
      const membersRes = await rawRequest(port, 'GET', `/api/account/workspaces/${encodeURIComponent(ws.id)}/members`, {
        authorization: `Bearer ${adaToken}`,
        'x-biu-workspace-id': ws.id,
      })
      assert.equal(membersRes.status, 200)
      const membersJson = JSON.parse(membersRes.body.toString('utf8')) as {
        members: Array<{ id: string; avatar: string }>
      }
      const adaMember = membersJson.members.find((m) => m.id === ada.id)
      assert.equal(adaMember?.avatar, expectedAvatarUrl)

      // 3. GET /api/account/avatar/:id returns binary + CORS headers + RFC 7232 ETag 304 with CORS
      const avatarRes = await rawRequest(port, 'GET', expectedAvatarUrl, {
        origin: 'https://desktop.biu.local',
      })
      assert.equal(avatarRes.status, 200)
      assert.equal(avatarRes.headers['access-control-allow-origin'], 'https://desktop.biu.local')
      assert.equal(avatarRes.headers['cache-control'], 'public, max-age=31536000, immutable')
      assert.equal(avatarRes.headers.etag, `"${decoded.hash}"`)
      assert.deepEqual(avatarRes.body, rawPng)

      // Weak + list If-None-Match returns CORS-safe 304
      const avatar304 = await rawRequest(port, 'GET', expectedAvatarUrl, {
        origin: 'https://desktop.biu.local',
        'if-none-match': `"other", W/"${decoded.hash}"`,
      })
      assert.equal(avatar304.status, 304)
      assert.equal(avatar304.headers['access-control-allow-origin'], 'https://desktop.biu.local')
      assert.equal(avatar304.headers.etag, `"${decoded.hash}"`)
      assert.equal(avatar304.body.length, 0)

      // 4. POST /api/account/presence replaces base64 avatars with URLs and filters by (collection, recordId)
      await rawRequest(
        port,
        'POST',
        '/api/account/presence',
        { authorization: `Bearer ${adaToken}`, 'x-biu-workspace-id': ws.id },
        { workspaceId: ws.id, collection: '/pages', recordId: 'p1' },
      )
      await rawRequest(
        port,
        'POST',
        '/api/account/presence',
        { authorization: `Bearer ${caraToken}`, 'x-biu-workspace-id': ws.id },
        { workspaceId: ws.id, collection: '/tasks', recordId: 't9' },
      )
      const bobPage1 = await rawRequest(
        port,
        'POST',
        '/api/account/presence',
        { authorization: `Bearer ${bobToken}`, 'x-biu-workspace-id': ws.id },
        { workspaceId: ws.id, collection: '/pages', recordId: 'p1' },
      )
      assert.equal(bobPage1.status, 200)
      const bobPage1Json = JSON.parse(bobPage1.body.toString('utf8')) as {
        presence: Array<{ accountId: string; avatar: string; collection: string; recordId: string; role?: string }>
      }
      assert.deepEqual(
        bobPage1Json.presence.map((r) => r.accountId).sort(),
        [ada.id, bob.id].sort(),
        'should only return viewers on (/pages, p1)',
      )
      assert.equal(bobPage1Json.presence.find((r) => r.accountId === ada.id)?.avatar, expectedAvatarUrl)
      assert.equal(bobPage1Json.presence.find((r) => r.accountId === ada.id)?.role, 'owner')
      assert.ok(
        ['manager', 'editor', 'commenter', 'viewer'].includes(
          String(bobPage1Json.presence.find((r) => r.accountId === bob.id)?.role ?? ''),
        ),
        'non-owner viewer presence must include effective record role',
      )

      // When collection is omitted, return all online users in workspace (backwards compatibility)
      const allRes = await rawRequest(
        port,
        'POST',
        '/api/account/presence',
        { authorization: `Bearer ${bobToken}`, 'x-biu-workspace-id': ws.id },
        { workspaceId: ws.id },
      )
      assert.equal(allRes.status, 200)
      const allJson = JSON.parse(allRes.body.toString('utf8')) as {
        presence: Array<{ accountId: string; avatar: string }>
      }
      assert.deepEqual(
        allJson.presence.map((r) => r.accountId).sort(),
        [ada.id, bob.id, cara.id].sort(),
      )
      assert.equal(allJson.presence.find((r) => r.accountId === ada.id)?.avatar, expectedAvatarUrl)
    } finally {
      if (prevOnline === undefined) delete process.env.BIU_ONLINE
      else process.env.BIU_ONLINE = prevOnline
      if (prevCors === undefined) delete process.env.BIU_CORS_ORIGINS
      else process.env.BIU_CORS_ORIGINS = prevCors
      await accountFiber.dispose()
      await httpFiber.dispose()
      await driver.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('returns 200 { presence: [], local: true } instead of 4xx on POST /api/account/presence in local device workspaces', async () => {
    const prevOnline = process.env.BIU_ONLINE
    delete process.env.BIU_ONLINE
    const dir = await mkdtemp(join(tmpdir(), 'account-local-presence-'))
    const ctx = new Context()
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
    const httpFiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: dir, sharePort: 0 })
    const accountFiber = await ctx.plugin(accountPlugin, { sqlDriver: driver })

    try {
      const port = await ready
      const store = ctx.account.store
      const ada = await store.registerAsync('Ada', Date.now(), 'pw1234', 'ada-local@example.com')
      const adaToken = (await store.openSessionAsync(ada.id, 'desktop')).token
      const ws = await store.createWorkspaceAsync(ada.id, 'Local Desktop')
      await store.setActiveAsync(ada.id, ws.id)

      const res = await rawRequest(
        port,
        'POST',
        '/api/account/presence',
        { authorization: `Bearer ${adaToken}`, 'x-biu-workspace-id': ws.id },
        { workspaceId: ws.id, collection: '/pages', recordId: 'p1' },
      )
      assert.equal(res.status, 200)
      assert.deepEqual(JSON.parse(res.body.toString('utf8')), { presence: [], local: true })
    } finally {
      if (prevOnline === undefined) delete process.env.BIU_ONLINE
      else process.env.BIU_ONLINE = prevOnline
      await accountFiber.dispose()
      await httpFiber.dispose()
      await driver.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
