/** @vitest-environment node */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context, Service } from 'cordis'
import { WebSocket } from 'ws'
import type {
  BlobObjectMeta,
  BlobSignedTicket,
  BlobStorePort,
  RateLimitCheckResult,
  RealtimeBusPort,
  RealtimeMessage,
  WsTicketRecord,
} from '@biu/host-runtime/ports'
import * as http from './index.ts'

const dirs: string[] = []
afterEach(() => {
  delete process.env.BIU_S3_PRESIGN_REDIRECT
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function delay<T>(value: T, ms = 2): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms))
}

function rejectAfter(err: Error, ms = 2): Promise<never> {
  return new Promise((_, reject) => setTimeout(() => reject(err), ms))
}

class StrictAsyncRealtimeDriver extends Service implements RealtimeBusPort {
  readonly driver = 'redis-async-test'
  readonly nodeId = 'node-async-1'
  readonly isDistributed = true

  private subs = new Map<string, Set<(msg: RealtimeMessage<unknown>) => void>>()
  private tickets = new Map<string, WsTicketRecord>()
  private ephemeral = new Map<string, string>()
  private locks = new Map<string, string>()
  private seq = 0

  publishShouldReject = false
  consumeShouldReject = false
  readonly published: Array<{ channel: string; payload: unknown }> = []

  constructor(ctx: Context) {
    super(ctx, 'realtime')
  }

  publish<T = unknown>(channel: string, payload: T): Promise<void> {
    if (this.publishShouldReject) {
      return rejectAfter(new Error('redis disconnected'))
    }
    this.published.push({ channel, payload })
    return delay(undefined).then(() => {
      const msg: RealtimeMessage<T> = {
        channel,
        payload,
        originNodeId: this.nodeId,
        ts: Date.now(),
      }
      const handlers = this.subs.get(channel)
      if (!handlers) return
      for (const handler of [...handlers]) {
        handler(msg)
      }
    })
  }

  subscribe<T = unknown>(channel: string, handler: (message: RealtimeMessage<T>) => void): () => void {
    let bucket = this.subs.get(channel)
    if (!bucket) {
      bucket = new Set()
      this.subs.set(channel, bucket)
    }
    const wrapped = handler as (msg: RealtimeMessage<unknown>) => void
    bucket.add(wrapped)
    return () => {
      bucket?.delete(wrapped)
      if (bucket && bucket.size === 0) this.subs.delete(channel)
    }
  }

  issueWsTicket(input: {
    accountId: string
    workspaceId: string
    sessionToken: string
    ttlMs?: number
    now?: number
  }): Promise<{ ticket: string; exp: number; workspaceId: string }> {
    const ticket = `async_wst_${++this.seq}`
    const exp = (input.now ?? Date.now()) + (input.ttlMs ?? 30_000)
    this.tickets.set(ticket, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionToken: input.sessionToken,
      exp,
    })
    return delay({ ticket, exp, workspaceId: input.workspaceId })
  }

  consumeWsTicket(ticket: string, now = Date.now()): Promise<WsTicketRecord | null> {
    if (this.consumeShouldReject) {
      return rejectAfter(new Error('redis timeout'))
    }
    const entry = this.tickets.get(ticket) ?? null
    if (entry) this.tickets.delete(ticket)
    if (entry && entry.exp <= now) return delay(null)
    return delay(entry)
  }

  checkRateLimit(
    _key: string,
    opts: { windowMs: number; maxAttempts: number; now?: number },
  ): Promise<RateLimitCheckResult> {
    return delay({ allowed: true, remaining: Math.max(0, opts.maxAttempts - 1), retryAfterSec: 0 })
  }

  setEphemeral(key: string, value: string): Promise<void> {
    this.ephemeral.set(key, value)
    return delay(undefined)
  }

  getEphemeral(key: string): Promise<string | null> {
    return delay(this.ephemeral.get(key) ?? null)
  }

  deleteEphemeral(key: string): Promise<void> {
    this.ephemeral.delete(key)
    return delay(undefined)
  }

  acquireLock(key: string, owner: string): Promise<boolean> {
    if (this.locks.has(key)) return delay(false)
    this.locks.set(key, owner)
    return delay(true)
  }

  releaseLock(key: string, owner: string): Promise<boolean> {
    if (this.locks.get(key) !== owner) return delay(false)
    this.locks.delete(key)
    return delay(true)
  }
}

class MockS3BlobDriver extends Service implements BlobStorePort {
  readonly driver = 's3-test'
  resolveImpl: (name: string, ticket?: BlobSignedTicket) => string

  constructor(ctx: Context, resolveImpl: (name: string, ticket?: BlobSignedTicket) => string) {
    super(ctx, 'blob')
    this.resolveImpl = resolveImpl
  }

  async put(key: string): Promise<BlobObjectMeta> {
    return { key, size: 0 }
  }
  async get(): Promise<Buffer | null> {
    return null
  }
  async head(): Promise<BlobObjectMeta | null> {
    return null
  }
  async delete(): Promise<boolean> {
    return false
  }
  async list(): Promise<string[]> {
    return []
  }
  async putCas(): Promise<{ hash: string; name: string; size: number }> {
    return { hash: '', name: '', size: 0 }
  }
  async getCas(): Promise<Buffer | null> {
    return null
  }
  signAssetTicket(input: { accountId: string; workspaceId: string; ttlMs?: number; now?: number }): BlobSignedTicket {
    return {
      uid: input.accountId,
      ws: input.workspaceId,
      exp: (input.now ?? Date.now()) + (input.ttlMs ?? 60_000),
      sig: 'sig-test',
    }
  }
  verifyAssetTicket(): { accountId: string; workspaceId: string } | null {
    return null
  }
  resolveDownloadUrl(name: string, ticket?: BlobSignedTicket): string {
    return this.resolveImpl(name, ticket)
  }
}

function makePublicDir() {
  const dir = mkdtempSync(join(tmpdir(), 'biu-http-async-dist-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'public'))
  writeFileSync(join(dir, 'public', 'index.html'), '<html></html>')
  return join(dir, 'public')
}

test('async RealtimeBusPort: WS ticket issue, consume, upgrade, replay rejection, and publish errors without unhandledRejection', async () => {
  const publicDir = makePublicDir()
  const ctx = new Context()
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)

  ctx.provide('account' as never)
  ctx.set('account' as never, {
    store: {
      accountByTokenAsync: async (token: string) => (token === 'tok-alice' ? { id: 'acc-alice' } : null),
      activeWorkspaceIdAsync: async () => 'ws-team',
      isMemberAsync: async (acc: string, ws: string) => acc === 'acc-alice' && ws === 'ws-team',
    },
  } as never)

  const realtime = new StrictAsyncRealtimeDriver(ctx)
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir, sharePort: 0 })
  const port = await ready
  const origin = `http://127.0.0.1:${port}`

  try {
    // 1. Issue WS ticket through POST /api/ws-ticket with strictly async RealtimeBusPort
    const ticketRes = await fetch(`${origin}/api/ws-ticket`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer tok-alice',
        'x-biu-workspace-id': 'ws-team',
      },
    })
    assert.equal(ticketRes.status, 200)
    const issued = (await ticketRes.json()) as { ticket?: string; exp?: number; workspaceId?: string }
    assert.equal(typeof issued.ticket, 'string')
    assert.ok(issued.ticket!.startsWith('async_wst_'))
    assert.equal(issued.workspaceId, 'ws-team')
    assert.equal(typeof issued.exp, 'number')

    // 2. Upgrade WS using async consumeWsTicket
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?wsTicket=${encodeURIComponent(issued.ticket!)}`)
    const hello = await new Promise<{ type: string; payload: { workspaceId?: string } }>((resolve, reject) => {
      ws.once('error', reject)
      ws.once('message', (raw) => resolve(JSON.parse(String(raw))))
    })
    assert.equal(hello.type, 'hello')
    assert.equal(hello.payload.workspaceId, 'ws-team')

    // 3. Replaying consumed ticket fails closed with 4401
    const replayCode = await new Promise<number>((resolve) => {
      const wsReplay = new WebSocket(`ws://127.0.0.1:${port}/ws?wsTicket=${encodeURIComponent(issued.ticket!)}`)
      wsReplay.once('close', (code) => resolve(code))
    })
    assert.equal(replayCode, 4401)

    // 4. Async broadcast flows end-to-end over async publish
    const gotBroadcast = new Promise<{ type: string; payload: { hello?: string } }>((resolve) => {
      ws.once('message', (raw) => resolve(JSON.parse(String(raw))))
    })
    ctx.http.broadcast('database', { hello: 'redis', workspaceId: 'ws-team' }, 'ws-team', 'acc-alice')
    const msg = await gotBroadcast
    assert.equal(msg.type, 'database')
    assert.equal(msg.payload.hello, 'redis')

    // 5. Async publish rejections across all broadcast methods NEVER trigger unhandledRejection
    realtime.publishShouldReject = true
    ctx.http.broadcast('database', { workspaceId: 'ws-team' }, 'ws-team', 'acc-alice')
    ctx.http.broadcastWorkspace('ws-team', 'database', { ok: true })
    ctx.http.broadcastAccount('acc-alice', 'notice', { ok: true })
    ctx.http.broadcastAccounts(['acc-alice', 'acc-bob'], 'notice', { ok: true })

    // 6. Async consumeWsTicket rejection fails closed with 4401 without unhandledRejection
    realtime.consumeShouldReject = true
    const errCode = await new Promise<number>((resolve) => {
      const wsErr = new WebSocket(`ws://127.0.0.1:${port}/ws?wsTicket=async_wst_fail`)
      wsErr.once('close', (code) => resolve(code))
    })
    assert.equal(errCode, 4401)

    await delay(undefined, 20)
    assert.deepEqual(unhandled, [], 'async publish/consume errors must not produce unhandledRejection')
    ws.close()
  } finally {
    process.off('unhandledRejection', onUnhandled)
    await ctx.fiber.dispose()
  }
})

test('BIU_S3_PRESIGN_REDIRECT=1 redirects external presigned URLs with 302 and preserves default streaming when unset', async () => {
  const publicDir = makePublicDir()
  const ctx = new Context()

  ctx.provide('account' as never)
  ctx.set('account' as never, {
    store: {
      accountByTokenAsync: async (token: string) => (token === 'tok-alice' ? { id: 'acc-alice' } : null),
      activeWorkspaceIdAsync: async () => 'ws-s3',
      isMemberAsync: async (acc: string, ws: string) => acc === 'acc-alice' && ws === 'ws-s3',
    },
  } as never)

  const resolveCalls: Array<{ name: string; ticket?: BlobSignedTicket }> = []
  const blob = new MockS3BlobDriver(ctx, (name, ticket) => {
    resolveCalls.push({ name, ticket })
    return `https://s3.example.test/biu-assets/${encodeURIComponent(name)}?X-Amz-Signature=deadbeef`
  })

  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir, sharePort: 0 })
  const port = await ready
  const origin = `http://127.0.0.1:${port}`

  let handlerHits = 0
  ctx.http.route('GET', '/api/db/file/:name', (route) => {
    handlerHits += 1
    route.send(200, { streamed: true, name: route.params.name })
  })
  ctx.http.route('GET', '/api/page/file/:name', (route) => {
    handlerHits += 1
    route.send(200, { streamed: true, name: route.params.name })
  })

  const authHeaders = {
    authorization: 'Bearer tok-alice',
    'x-biu-workspace-id': 'ws-s3',
  }

  try {
    // Default (BIU_S3_PRESIGN_REDIRECT unset) -> direct streaming, no redirect
    delete process.env.BIU_S3_PRESIGN_REDIRECT
    const directRes = await fetch(`${origin}/api/db/file/photo.png`, {
      headers: authHeaders,
      redirect: 'manual',
    })
    assert.equal(directRes.status, 200)
    assert.deepEqual(await directRes.json(), { streamed: true, name: 'photo.png' })
    assert.equal(handlerHits, 1)
    assert.equal(resolveCalls.length, 0)

    // Enabled (BIU_S3_PRESIGN_REDIRECT=1) -> 302 Found + Location + Cache-Control: private, no-store
    process.env.BIU_S3_PRESIGN_REDIRECT = '1'
    const redirectRes = await fetch(`${origin}/api/db/file/photo.png`, {
      headers: authHeaders,
      redirect: 'manual',
    })
    assert.equal(redirectRes.status, 302)
    assert.equal(
      redirectRes.headers.get('location'),
      'https://s3.example.test/biu-assets/photo.png?X-Amz-Signature=deadbeef',
    )
    assert.equal(redirectRes.headers.get('cache-control'), 'private, no-store')
    assert.equal(handlerHits, 1, 'presigned 302 redirect must bypass Node streaming handler')
    assert.equal(resolveCalls.length, 1)
    assert.equal(resolveCalls[0]!.name, 'photo.png')
    assert.equal(resolveCalls[0]!.ticket?.uid, 'acc-alice')
    assert.equal(resolveCalls[0]!.ticket?.ws, 'ws-s3')

    // Also works for /api/page/file/:name
    const pageRedirectRes = await fetch(`${origin}/api/page/file/cover.webp`, {
      headers: authHeaders,
      redirect: 'manual',
    })
    assert.equal(pageRedirectRes.status, 302)
    assert.equal(
      pageRedirectRes.headers.get('location'),
      'https://s3.example.test/biu-assets/cover.webp?X-Amz-Signature=deadbeef',
    )

    // Relative download URL (e.g. local-fs) falls through to streaming even when flag is set
    blob.resolveImpl = (name) => `/api/db/file/${encodeURIComponent(name)}`
    const localFallbackRes = await fetch(`${origin}/api/db/file/local.png`, {
      headers: authHeaders,
      redirect: 'manual',
    })
    assert.equal(localFallbackRes.status, 200)
    assert.equal(handlerHits, 2)

    // Error inside resolveDownloadUrl falls back gracefully to streaming
    blob.resolveImpl = () => {
      throw new Error('s3 signer unavailable')
    }
    const errFallbackRes = await fetch(`${origin}/api/db/file/err.png`, {
      headers: authHeaders,
      redirect: 'manual',
    })
    assert.equal(errFallbackRes.status, 200)
    assert.equal(handlerHits, 3)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('BIU_S3_PRESIGN_REDIRECT=1 enforces database asset RBAC and rejects traversal names before calling resolveDownloadUrl', async () => {
  const publicDir = makePublicDir()
  const ctx = new Context()

  ctx.provide('account' as never)
  ctx.set('account' as never, {
    store: {
      accountByTokenAsync: async (token: string) => (token === 'tok-alice' ? { id: 'acc-alice' } : null),
      activeWorkspaceIdAsync: async () => 'ws-s3',
      isMemberAsync: async (acc: string, ws: string) => acc === 'acc-alice' && ws === 'ws-s3',
    },
  } as never)

  const authzChecks: Array<{ op: 'asset' | 'path'; name: string; path?: string; action: string }> = []
  ctx.provide('database' as never)
  ctx.set('database' as never, {
    requireAsset(name: string, action: string) {
      authzChecks.push({ op: 'asset', name, action })
      if (name === 'private.png') throw new Error('forbidden')
    },
    async requireAssetForPath(name: string, path: string, action: string) {
      authzChecks.push({ op: 'path', name, path, action })
      if (path === '/pages/secret') throw new Error('forbidden')
    },
  } as never)

  const resolveCalls: string[] = []
  new MockS3BlobDriver(ctx, (name) => {
    resolveCalls.push(name)
    return `https://s3.example.test/biu-assets/${encodeURIComponent(name)}?X-Amz-Signature=ok`
  })

  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir, sharePort: 0 })
  const port = await ready
  const origin = `http://127.0.0.1:${port}`

  ctx.http.route('GET', '/api/db/file/:name', (route) => {
    route.send(404, { error: 'not found' })
  })

  const authHeaders = {
    authorization: 'Bearer tok-alice',
    'x-biu-workspace-id': 'ws-s3',
  }

  process.env.BIU_S3_PRESIGN_REDIRECT = '1'
  try {
    // 1. Denied by database.requireAsset -> must NOT call resolveDownloadUrl or return 302
    const deniedAsset = await fetch(`${origin}/api/db/file/private.png`, {
      headers: authHeaders,
      redirect: 'manual',
    })
    assert.equal(deniedAsset.status, 404)
    assert.equal(resolveCalls.length, 0)

    // 2. Denied by database.requireAssetForPath (?path=...) -> must NOT call resolveDownloadUrl or return 302
    const deniedPath = await fetch(`${origin}/api/db/file/shared.png?path=${encodeURIComponent('/pages/secret')}`, {
      headers: authHeaders,
      redirect: 'manual',
    })
    assert.equal(deniedPath.status, 404)
    assert.equal(resolveCalls.length, 0)

    // 3. Denied via x-biu-resource-path header -> must NOT call resolveDownloadUrl or return 302
    const deniedHeaderPath = await fetch(`${origin}/api/db/file/shared.png`, {
      headers: { ...authHeaders, 'x-biu-resource-path': '/pages/secret' },
      redirect: 'manual',
    })
    assert.equal(deniedHeaderPath.status, 404)
    assert.equal(resolveCalls.length, 0)

    // 4. Traversal asset names (e.g. encoded ..%2Fsecret or ..) -> must NOT call resolveDownloadUrl or return 302
    const traversal1 = await fetch(`${origin}/api/db/file/..%2Fsecret.png`, {
      headers: authHeaders,
      redirect: 'manual',
    })
    assert.equal(traversal1.status, 404)
    const traversal2 = await fetch(`${origin}/api/db/file/a..b.png`, {
      headers: authHeaders,
      redirect: 'manual',
    })
    assert.equal(traversal2.status, 404)
    assert.equal(resolveCalls.length, 0)

    // 5. Allowed asset + allowed path -> 302 redirect proceeds
    const allowedRes = await fetch(`${origin}/api/db/file/public.png?path=${encodeURIComponent('/pages/public')}`, {
      headers: authHeaders,
      redirect: 'manual',
    })
    assert.equal(allowedRes.status, 302)
    assert.equal(
      allowedRes.headers.get('location'),
      'https://s3.example.test/biu-assets/public.png?X-Amz-Signature=ok',
    )
    assert.deepEqual(resolveCalls, ['public.png'])
    assert.ok(authzChecks.some((c) => c.op === 'asset' && c.name === 'private.png' && c.action === 'resource:read'))
    assert.ok(
      authzChecks.some((c) => c.op === 'path' && c.name === 'public.png' && c.path === '/pages/public' && c.action === 'resource:read'),
    )
  } finally {
    await ctx.fiber.dispose()
  }
})
