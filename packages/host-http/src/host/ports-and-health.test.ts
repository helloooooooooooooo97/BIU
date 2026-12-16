import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import { WebSocket } from 'ws'
import * as realtimePlugin from '@biu/host-drivers-local/realtime'
import * as blobPlugin from '@biu/host-drivers-local/blob'
import { getRealtimePort } from '@biu/host-runtime/ports'
import * as http from './index.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('host-http exposes /healthz and /readyz and transitions /readyz to 503 on beginDrain()', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-http-health-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'public'))
  writeFileSync(join(dir, 'public', 'index.html'), '<html></html>')

  const ctx = new Context()
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(realtimePlugin)
  await ctx.plugin(blobPlugin, { rootDir: join(dir, 'assets') })
  await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: join(dir, 'public'), sharePort: 0 })
  const port = await ready
  const origin = `http://127.0.0.1:${port}`

  try {
    const h1 = await fetch(`${origin}/healthz`)
    assert.equal(h1.status, 200)
    const h1Body = (await h1.json()) as Record<string, unknown>
    assert.equal(h1Body.ok, true)
    assert.equal(h1Body.draining, false)
    assert.equal(h1Body.dialect, 'sqlite')
    assert.deepEqual(h1Body.realtime, { driver: 'memory', ok: true })
    assert.deepEqual(h1Body.blob, { driver: 'local-fs' })

    const r1 = await fetch(`${origin}/readyz`)
    assert.equal(r1.status, 200)
    const r1Body = (await r1.json()) as Record<string, unknown>
    assert.equal(r1Body.ok, true)
    assert.equal(r1Body.ready, true)
    assert.equal(r1Body.draining, false)
    assert.equal(r1Body.dialect, 'sqlite')

    ctx.http.beginDrain()

    const h2 = await fetch(`${origin}/healthz`)
    assert.equal(h2.status, 200)
    const h2Body = (await h2.json()) as Record<string, unknown>
    assert.equal(h2Body.ok, true)
    assert.equal(h2Body.draining, true)

    const r2 = await fetch(`${origin}/readyz`)
    assert.equal(r2.status, 503)
    const r2Body = (await r2.json()) as Record<string, unknown>
    assert.equal(r2Body.ok, false)
    assert.equal(r2Body.ready, false)
    assert.equal(r2Body.draining, true)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('GET /readyz and /healthz probe mounted sqlDriver.healthCheck and distributed drivers across deployment topologies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-http-readyz-sql-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'public'))
  writeFileSync(join(dir, 'public', 'index.html'), '<html></html>')

  const prevOnline = process.env.BIU_ONLINE
  const prevProfile = process.env.BIU_PROFILE
  process.env.BIU_ONLINE = '1'
  process.env.BIU_PROFILE = 'cloud-api'

  const ctx = new Context()
  let sqlMode: 'ok' | 'fail' | 'throw' = 'ok'
  let redisHealthy = true
  ctx.provide('sqlDriver' as never)
  ctx.provide('realtime' as never)
  ctx.provide('blob' as never)
  ctx.provide('agentDispatch' as never)
  ctx.set('sqlDriver' as never, {
    driver: 'postgres',
    dialect: 'postgres',
    isDistributed: true,
    healthCheck: async () => {
      if (sqlMode === 'ok') return { ok: true, dialect: 'postgres', latencyMs: 2 }
      if (sqlMode === 'fail') return { ok: false, dialect: 'postgres', latencyMs: 5, error: 'connection refused' }
      throw new Error('socket hang up')
    },
  } as never)
  ctx.set('realtime' as never, {
    driver: 'redis',
    nodeId: 'test-node',
    isDistributed: true,
    subscribe: () => () => {},
    publish: () => {},
    getEphemeral: async () => {
      if (!redisHealthy) throw new Error('redis ECONNREFUSED')
      return null
    },
  } as never)
  ctx.set('blob' as never, { driver: 's3' } as never)
  ctx.set('agentDispatch' as never, { driver: 'redis', isDistributed: true } as never)

  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: join(dir, 'public'), sharePort: 0 })
  const port = await ready
  const origin = `http://127.0.0.1:${port}`

  try {
    const healthOk = await fetch(`${origin}/healthz`)
    assert.equal(healthOk.status, 200)
    assert.deepEqual(await healthOk.json(), {
      ok: true,
      draining: false,
      profile: 'cloud-api',
      topology: 'cloud-split',
      dialect: 'postgres',
      sql: { ok: true, dialect: 'postgres', latencyMs: 2 },
      realtime: { driver: 'redis', ok: true },
      blob: { driver: 's3' },
      agentDispatch: { driver: 'redis' },
    })

    const okRes = await fetch(`${origin}/readyz`)
    assert.equal(okRes.status, 200)
    assert.deepEqual(await okRes.json(), {
      ok: true,
      ready: true,
      draining: false,
      profile: 'cloud-api',
      topology: 'cloud-split',
      dialect: 'postgres',
      sql: { ok: true, dialect: 'postgres', latencyMs: 2 },
      realtime: { driver: 'redis', ok: true },
      blob: { driver: 's3' },
      agentDispatch: { driver: 'redis' },
      checks: { sql: { ok: true, dialect: 'postgres', latencyMs: 2 } },
    })

    sqlMode = 'fail'
    const failRes = await fetch(`${origin}/readyz`)
    assert.equal(failRes.status, 503)
    const failBody = (await failRes.json()) as Record<string, unknown>
    assert.equal(failBody.ok, false)
    assert.equal(failBody.ready, false)
    assert.deepEqual(failBody.checks, {
      sql: { ok: false, dialect: 'postgres', latencyMs: 5, error: 'connection refused' },
    })

    const failHealth = await fetch(`${origin}/healthz`)
    assert.equal(failHealth.status, 503)
    const failHealthBody = (await failHealth.json()) as { ok: boolean; sql: { ok: boolean; error?: string } }
    assert.equal(failHealthBody.ok, false)
    assert.equal(failHealthBody.sql.ok, false)

    sqlMode = 'throw'
    const throwRes = await fetch(`${origin}/readyz`)
    assert.equal(throwRes.status, 503)
    const throwBody = (await throwRes.json()) as {
      ok: boolean
      ready: boolean
      checks?: { sql?: { ok: boolean; error?: string } }
    }
    assert.equal(throwBody.ok, false)
    assert.equal(throwBody.checks?.sql?.ok, false)
    assert.match(throwBody.checks?.sql?.error ?? '', /socket hang up/)

    // SQL recovers, but distributed Redis realtime fails
    sqlMode = 'ok'
    redisHealthy = false
    const redisDownHealth = await fetch(`${origin}/healthz`)
    assert.equal(redisDownHealth.status, 503)
    const redisDownBody = (await redisDownHealth.json()) as {
      ok: boolean
      realtime: { driver: string; ok: boolean; error?: string }
    }
    assert.equal(redisDownBody.ok, false)
    assert.equal(redisDownBody.realtime.driver, 'redis')
    assert.equal(redisDownBody.realtime.ok, false)
    assert.match(redisDownBody.realtime.error ?? '', /redis ECONNREFUSED/)
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevProfile === undefined) delete process.env.BIU_PROFILE
    else process.env.BIU_PROFILE = prevProfile
    await ctx.fiber.dispose()
  }
})

test('host-http routes WS broadcast and WS tickets through RealtimeBusPort', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-http-realtime-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'public'))
  writeFileSync(join(dir, 'public', 'index.html'), '<html></html>')

  const ctx = new Context()
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(realtimePlugin)
  await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: join(dir, 'public'), sharePort: 0 })
  const port = await ready

  const realtime = getRealtimePort(ctx)!
  const published: unknown[] = []
  const unsub = realtime.subscribe('biu:ws:broadcast', (msg) => published.push(msg.payload))

  const ticket = realtime.issueWsTicket({
    accountId: 'acc-ws',
    workspaceId: 'ws-ws',
    sessionToken: '',
  }) as { ticket: string }

  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?wsTicket=${encodeURIComponent(ticket.ticket)}`)
  const messages: Array<{ type: string; payload: unknown }> = []
  await new Promise<void>((resolve, reject) => {
    ws.once('error', reject)
    ws.on('message', (raw) => {
      const parsed = JSON.parse(String(raw))
      messages.push(parsed)
      if (parsed.type === 'hello') resolve()
    })
  })

  try {
    const receivedDatabase = new Promise<void>((resolve) => {
      ws.on('message', (raw) => {
        const parsed = JSON.parse(String(raw))
        if (parsed.type === 'database') resolve()
      })
    })
    ctx.http.broadcast('database', { ts: 123, workspaceId: 'ws-ws' }, 'ws-ws', 'acc-ws')
    await receivedDatabase
    assert.equal(published.length, 1)
    assert.equal(realtime.consumeWsTicket(ticket.ticket), null, 'ws ticket should be consumed on handshake')
  } finally {
    unsub()
    ws.close()
    await ctx.fiber.dispose()
  }
})

test('GET /api/runtime prefers CloudBridgePort.workspaceLocation over deprecated account.workspaceLocation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-http-runtime-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'public'))
  writeFileSync(join(dir, 'public', 'index.html'), '<html></html>')

  const prevOnline = process.env.BIU_ONLINE
  const prevProfile = process.env.BIU_PROFILE
  process.env.BIU_ONLINE = '0'
  process.env.BIU_PROFILE = 'desktop'

  const ctx = new Context()
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  let accountFallbackCalls = 0
  let cloudBridgeCalls = 0
  ctx.provide('account' as never)
  ctx.provide('cloudBridge' as never)
  ctx.set('account' as never, {
    store: { activeWorkspaceIdAsync: async () => 'ws-1' },
    workspaceLocation: () => {
      accountFallbackCalls += 1
      return 'device'
    },
  } as never)
  ctx.set('cloudBridge' as never, {
    workspaceLocation: (wsId: string) => {
      cloudBridgeCalls += 1
      return wsId === 'ws-1' ? 'cloud' : 'device'
    },
  } as never)
  await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: join(dir, 'public'), sharePort: 0 })
  const port = await ready
  const origin = `http://127.0.0.1:${port}`

  try {
    const res1 = await fetch(`${origin}/api/runtime`)
    assert.equal(res1.status, 200)
    const body1 = (await res1.json()) as { workspace?: { id: string; location: string } | null }
    assert.deepEqual(body1.workspace, { id: 'ws-1', location: 'cloud' })
    assert.equal(cloudBridgeCalls, 1)
    assert.equal(accountFallbackCalls, 0)

    // When cloudBridge is absent, fall back to account.workspaceLocation
    ctx.set('cloudBridge' as never, undefined as never)
    const res2 = await fetch(`${origin}/api/runtime`)
    assert.equal(res2.status, 200)
    const body2 = (await res2.json()) as { workspace?: { id: string; location: string } | null }
    assert.deepEqual(body2.workspace, { id: 'ws-1', location: 'device' })
    assert.equal(accountFallbackCalls, 1)
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevProfile === undefined) delete process.env.BIU_PROFILE
    else process.env.BIU_PROFILE = prevProfile
    await ctx.fiber.dispose()
  }
})
