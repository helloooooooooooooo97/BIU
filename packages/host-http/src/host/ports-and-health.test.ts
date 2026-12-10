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
    assert.deepEqual(await h1.json(), { ok: true, draining: false })

    const r1 = await fetch(`${origin}/readyz`)
    assert.equal(r1.status, 200)
    assert.deepEqual(await r1.json(), { ok: true, ready: true, draining: false })

    ctx.http.beginDrain()

    const h2 = await fetch(`${origin}/healthz`)
    assert.equal(h2.status, 200)
    assert.deepEqual(await h2.json(), { ok: true, draining: true })

    const r2 = await fetch(`${origin}/readyz`)
    assert.equal(r2.status, 503)
    assert.deepEqual(await r2.json(), { ok: false, ready: false, draining: true })
  } finally {
    await ctx.fiber.dispose()
  }
})

test('GET /readyz probes mounted sqlDriver.healthCheck and returns 503 with checks.sql on failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-http-readyz-sql-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'public'))
  writeFileSync(join(dir, 'public', 'index.html'), '<html></html>')

  const ctx = new Context()
  let mode: 'ok' | 'fail' | 'throw' = 'ok'
  ctx.provide('sqlDriver' as never)
  ctx.set('sqlDriver' as never, {
    driver: 'mock',
    dialect: 'postgres',
    isDistributed: true,
    healthCheck: async () => {
      if (mode === 'ok') return { ok: true, dialect: 'postgres', latencyMs: 2 }
      if (mode === 'fail') return { ok: false, dialect: 'postgres', latencyMs: 5, error: 'connection refused' }
      throw new Error('socket hang up')
    },
  } as never)

  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: join(dir, 'public'), sharePort: 0 })
  const port = await ready
  const origin = `http://127.0.0.1:${port}`

  try {
    const okRes = await fetch(`${origin}/readyz`)
    assert.equal(okRes.status, 200)
    assert.deepEqual(await okRes.json(), {
      ok: true,
      ready: true,
      draining: false,
      checks: { sql: { ok: true, dialect: 'postgres', latencyMs: 2 } },
    })

    mode = 'fail'
    const failRes = await fetch(`${origin}/readyz`)
    assert.equal(failRes.status, 503)
    assert.deepEqual(await failRes.json(), {
      ok: false,
      ready: false,
      draining: false,
      checks: { sql: { ok: false, dialect: 'postgres', latencyMs: 5, error: 'connection refused' } },
    })

    mode = 'throw'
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
  } finally {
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
    store: { activeWorkspaceId: () => 'ws-1' },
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
