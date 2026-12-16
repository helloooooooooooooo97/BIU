/** @vitest-environment node */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'
import { describe, it } from 'vitest'
import { Context } from 'cordis'
import { WebSocket } from 'ws'
import { runWithPlugin } from '@biu/host-runtime/data-paths'
import { MemoryRealtimeDriver } from '@biu/host-drivers-local/realtime'
import * as http from './index.ts'
import {
  HTTP_HEADERS_TIMEOUT_MS,
  HTTP_KEEP_ALIVE_TIMEOUT_MS,
  HTTP_REQUEST_TIMEOUT_MS,
  PayloadTooLargeError,
  applyServerTimeouts,
  readBody,
} from './index.ts'
import { clearStaticCompressCacheForTest, compressPayloadAsync } from './compress.ts'
import { safeSocketSend } from './http-ws-auth.ts'
import { SWEEP_MAX_REAUTH_PER_TICK, SWEEP_REAUTH_INTERVAL_MS } from './http-ws-hub.ts'

async function rawGet(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end()
  })
}

function makeFakeSocket(opts: { bufferedAmount?: number; sendError?: Error | null; throwOnSend?: boolean } = {}) {
  const sent: string[] = []
  let terminated = false
  let closed = false
  let pings = 0
  return {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: opts.bufferedAmount ?? 0,
    sent,
    get terminated() {
      return terminated
    },
    get closed() {
      return closed
    },
    get pings() {
      return pings
    },
    send(data: string, cb?: (err?: Error) => void) {
      if (opts.throwOnSend) {
        throw new Error('socket closed')
      }
      if (opts.sendError) {
        cb?.(opts.sendError)
        return
      }
      sent.push(data)
      cb?.()
    },
    ping(_data?: unknown, _mask?: boolean, cb?: (err?: Error) => void) {
      pings += 1
      cb?.()
    },
    close() {
      closed = true
      this.readyState = 3
    },
    terminate() {
      terminated = true
      this.readyState = 3
    },
    on() {},
  }
}

describe('host-http concurrency and stability hardening', () => {
  it('configures Node HTTP server timeouts with headersTimeout strictly above keepAliveTimeout', () => {
    const server = createServer()
    const prevKa = process.env.BIU_HTTP_KEEP_ALIVE_TIMEOUT_MS
    const prevHdr = process.env.BIU_HTTP_HEADERS_TIMEOUT_MS
    const prevReq = process.env.BIU_HTTP_REQUEST_TIMEOUT_MS
    try {
      delete process.env.BIU_HTTP_KEEP_ALIVE_TIMEOUT_MS
      delete process.env.BIU_HTTP_HEADERS_TIMEOUT_MS
      delete process.env.BIU_HTTP_REQUEST_TIMEOUT_MS
      applyServerTimeouts(server)
      assert.equal(server.keepAliveTimeout, HTTP_KEEP_ALIVE_TIMEOUT_MS)
      assert.equal(server.headersTimeout, HTTP_HEADERS_TIMEOUT_MS)
      assert.equal(server.requestTimeout, HTTP_REQUEST_TIMEOUT_MS)
      assert.ok(server.headersTimeout > server.keepAliveTimeout)

      // Even if env sets headersTimeout lower than keepAliveTimeout, clamp safely above it
      process.env.BIU_HTTP_KEEP_ALIVE_TIMEOUT_MS = '80000'
      process.env.BIU_HTTP_HEADERS_TIMEOUT_MS = '50000'
      process.env.BIU_HTTP_REQUEST_TIMEOUT_MS = '90000'
      applyServerTimeouts(server)
      assert.equal(server.keepAliveTimeout, 80_000)
      assert.equal(server.headersTimeout, 85_000)
      assert.equal(server.requestTimeout, 90_000)
    } finally {
      if (prevKa === undefined) delete process.env.BIU_HTTP_KEEP_ALIVE_TIMEOUT_MS
      else process.env.BIU_HTTP_KEEP_ALIVE_TIMEOUT_MS = prevKa
      if (prevHdr === undefined) delete process.env.BIU_HTTP_HEADERS_TIMEOUT_MS
      else process.env.BIU_HTTP_HEADERS_TIMEOUT_MS = prevHdr
      if (prevReq === undefined) delete process.env.BIU_HTTP_REQUEST_TIMEOUT_MS
      else process.env.BIU_HTTP_REQUEST_TIMEOUT_MS = prevReq
      server.close()
    }
  })

  it('safeSocketSend passes error callback and terminates cleanly on send failure without throwing', () => {
    const failing = makeFakeSocket({ sendError: new Error('EPIPE') })
    safeSocketSend(failing as unknown as WebSocket, '{"type":"ping"}')
    assert.equal(failing.terminated, true)

    const throwing = makeFakeSocket({ throwOnSend: true })
    assert.doesNotThrow(() => safeSocketSend(throwing as unknown as WebSocket, '{"type":"ping"}'))
    assert.equal(throwing.terminated, true)
  })

  it('readBody rejects early on oversized Content-Length and avoids copying single Buffer chunks', async () => {
    const oversizedReq = Object.assign(new EventEmitter(), {
      headers: { 'content-length': '999999' },
      resumed: false,
      resume() {
        this.resumed = true
      },
    })
    await assert.rejects(
      () => readBody(oversizedReq as unknown as IncomingMessage, 1024),
      (err: unknown) => err instanceof PayloadTooLargeError && err.maxBytes === 1024,
    )
    assert.equal(oversizedReq.resumed, true)

    const singleChunkReq = Object.assign(new EventEmitter(), {
      headers: {},
      resume() {},
    })
    const originalBuf = Buffer.from('{"hello":"world"}')
    const p = readBody(singleChunkReq as unknown as IncomingMessage, 1024)
    singleChunkReq.emit('data', originalBuf)
    singleChunkReq.emit('end')
    const result = await p
    assert.equal(result, originalBuf, 'single Buffer chunk should be returned without redundant copy')
  })

  it('coalesces concurrent cold-start compressPayloadAsync and hashed static asset requests (singleflight)', async () => {
    clearStaticCompressCacheForTest()
    const payload = Buffer.from('const x = ' + JSON.stringify('compressible-bundle-'.repeat(400)))
    const results = await Promise.all(
      Array.from({ length: 20 }, () => compressPayloadAsync(payload, 'br', { cacheKey: 'singleflight-key\0br', quality: 6 })),
    )
    for (const buf of results) {
      assert.equal(buf, results[0], 'all concurrent callers should share the exact same singleflight Buffer result')
    }
    assert.deepEqual(brotliDecompressSync(results[0]!), payload)

    // End-to-end concurrent hashed static asset requests
    clearStaticCompressCacheForTest()
    const base = await mkdtemp(join(tmpdir(), 'http-static-singleflight-'))
    await mkdir(join(base, 'assets'), { recursive: true })
    const content = `export const v = ${JSON.stringify('cold-start-asset-'.repeat(300))};\n`
    await writeFile(join(base, 'assets', 'app-12345678.js'), content)
    const ctx = new Context()
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    const fiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: base, sharePort: 0 })
    try {
      const port = await ready
      const responses = await Promise.all(
        Array.from({ length: 16 }, () => rawGet(port, '/assets/app-12345678.js', { 'accept-encoding': 'br' })),
      )
      for (const r of responses) {
        assert.equal(r.status, 200)
        assert.equal(r.headers['content-encoding'], 'br')
        assert.equal(brotliDecompressSync(r.body).toString('utf8'), content)
      }
    } finally {
      await fiber.dispose()
      await rm(base, { recursive: true, force: true })
    }
  })

  it('deliverLocalBroadcast short-circuits private and explicitly shared sessions without scanning 200 workspace sockets', async () => {
    const ctx = new Context()
    const realtime = new MemoryRealtimeDriver(ctx)
    let canReadCalls = 0
    let recordAccessCalls = 0
    let sessionMode: 'personal' | 'shared' = 'personal'
    ctx.provide('account')
    ctx.set('account', {
      store: {
        canReadRecordAsync: async () => {
          canReadCalls += 1
          return false
        },
        recordAccessAsync: async (_actorId: string, _collection: string, recordId: string) => {
          recordAccessCalls += 1
          if (sessionMode === 'personal') {
            return {
              private: true,
              scope: 'personal',
              ownerId: 'acc-0',
              people: [],
              memberViews: [],
              channels: [],
            }
          }
          return {
            private: false,
            scope: 'shared',
            ownerId: 'acc-0',
            people: [{ id: 'acc-5' }],
            memberViews: [],
            channels: [],
            inheritance: { mode: 'custom', hasParent: false, ancestors: [] },
            recordId,
          }
        },
      },
    } as never)

    const svc = new http.HttpService(ctx, {
      port: 0,
      host: '127.0.0.1',
      publicDir: '.',
      fallbackPort: false,
      sharePort: 0,
      shareHost: '127.0.0.1',
    })

    const sockets = Array.from({ length: 200 }, () => makeFakeSocket())
    const reg = (svc as unknown as { registerSocket: (s: unknown, m: unknown) => void }).registerSocket.bind(svc)
    for (let i = 0; i < sockets.length; i += 1) {
      reg(sockets[i], { accountId: `acc-${i}`, workspaceId: 'ws-big', token: `tok-${i}` })
    }

    try {
      // Private session: 0 canReadRecord queries, 1 recordAccess lookup cached across chunks
      svc.broadcast('session', { sessionId: 'sess-priv', event: { type: 'assistant/chunk', text: 'a' } }, 'ws-big', 'acc-0')
      await new Promise((r) => setTimeout(r, 10))
      svc.broadcast('session', { sessionId: 'sess-priv', event: { type: 'assistant/chunk', text: 'b' } }, 'ws-big', 'acc-0')
      await new Promise((r) => setTimeout(r, 10))
      assert.equal(canReadCalls, 0, 'private session must not scan workspace with canReadRecord')
      assert.equal(recordAccessCalls, 1, 'session visibility should be cached across chunks')
      assert.equal(sockets[0]!.sent.length, 2)
      assert.equal(sockets[1]!.sent.length, 0)
      assert.equal(sockets[5]!.sent.length, 0)

      // Authz invalidate clears visibility cache and delivers to newly shared collaborator
      sessionMode = 'shared'
      realtime.publish('biu:authz:invalidate', { ts: Date.now() })
      svc.broadcast('session', { sessionId: 'sess-priv', event: { type: 'assistant/chunk', text: 'c' } }, 'ws-big', 'acc-0')
      await new Promise((r) => setTimeout(r, 10))
      assert.equal(canReadCalls, 0, 'explicit people-only shared session must skip full workspace scan')
      assert.equal(recordAccessCalls, 2)
      assert.equal(sockets[0]!.sent.length, 3)
      assert.equal(sockets[5]!.sent.length, 1)
      assert.equal(sockets[1]!.sent.length, 0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('sweepSockets caps DB re-auths per tick and skips tokens recently validated via account/request', async () => {
    const ctx = new Context()
    let tokenChecks = 0
    let memberChecks = 0
    ctx.provide('account')
    ctx.set('account', {
      store: {
        accountByTokenAsync: async (tok: string) => {
          tokenChecks += 1
          return { id: tok.replace('tok-', 'acc-') }
        },
        isMemberAsync: async () => {
          memberChecks += 1
          return true
        },
      },
    } as never)

    const svc = new http.HttpService(ctx, {
      port: 0,
      host: '127.0.0.1',
      publicDir: '.',
      fallbackPort: false,
      sharePort: 0,
      shareHost: '127.0.0.1',
    })
    const reg = (svc as unknown as { registerSocket: (s: unknown, m: unknown) => void }).registerSocket.bind(svc)
    const sweep = (svc as unknown as { sweepSockets: (now?: number) => Promise<void> }).sweepSockets.bind(svc)

    const sockets = Array.from({ length: 100 }, () => makeFakeSocket())
    for (let i = 0; i < sockets.length; i += 1) {
      reg(sockets[i], { accountId: `acc-${i}`, workspaceId: 'ws-a', token: `tok-${i}` })
    }

    try {
      const t0 = 1_700_000_000_000
      await sweep(t0)
      assert.equal(tokenChecks, SWEEP_MAX_REAUTH_PER_TICK, 'single tick must cap DB re-auths to SWEEP_MAX_REAUTH_PER_TICK')
      assert.equal(memberChecks, SWEEP_MAX_REAUTH_PER_TICK)
      // All 100 sockets still received heartbeat pings
      assert.equal(sockets.every((s) => s.pings === 1), true)

      // Mark sockets alive again (simulate pong) and advance past another 30s tick
      const hub = (svc as unknown as { wsHub: { socketAlive: WeakMap<object, boolean> } }).wsHub
      for (const s of sockets) hub.socketAlive.set(s, true)
      await sweep(t0 + 30_000)
      assert.equal(tokenChecks, SWEEP_MAX_REAUTH_PER_TICK * 2, 'second tick should continue round-robin batch')

      // Token validated via account/request skips redundant accountByToken DB check
      const prevChecks = tokenChecks
      ;(ctx as unknown as { emit: (ev: string, p: unknown) => void }).emit('account/request', {
        accountId: 'acc-99',
        token: 'tok-99',
      })
      for (const s of sockets) hub.socketAlive.set(s, true)
      // Sweep remaining sockets; acc-99's token should already be recently validated
      await sweep(Date.now())
      assert.ok(tokenChecks - prevChecks <= SWEEP_MAX_REAUTH_PER_TICK)
      assert.ok(SWEEP_REAUTH_INTERVAL_MS >= 60_000)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('tracks custom http.ws(path) sockets for heartbeat cleanup, error handling, and graceful shutdown', async () => {
    const base = await mkdtemp(join(tmpdir(), 'http-custom-ws-lifecycle-'))
    const ctx = new Context()
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    const fiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: base, sharePort: 0 })
    try {
      const port = await ready
      let serverSideSocket: WebSocket | null = null
      const disposeCustom = ctx.http.ws('/ws/custom-lifecycle', (socket) => {
        serverSideSocket = socket
        socket.send('ready')
      })

      const client = new WebSocket(`ws://127.0.0.1:${port}/ws/custom-lifecycle`)
      await new Promise<void>((resolve, reject) => {
        client.once('error', reject)
        client.once('message', () => resolve())
      })
      assert.ok(serverSideSocket, 'custom handler should have received server socket')

      // Emitting an error on server-side custom socket must not crash process
      assert.doesNotThrow(() => {
        serverSideSocket!.emit('error', new Error('simulated ECONNRESET'))
      })

      // Connect a second client and verify disposing the custom WS route terminates it cleanly
      const client2 = new WebSocket(`ws://127.0.0.1:${port}/ws/custom-lifecycle`)
      await new Promise<void>((resolve, reject) => {
        client2.once('error', reject)
        client2.once('message', () => resolve())
      })
      const closedPromise = new Promise<void>((resolve) => {
        client2.once('close', () => resolve())
      })
      disposeCustom()
      await closedPromise
      assert.equal(client2.readyState, WebSocket.CLOSED)
    } finally {
      await fiber.dispose()
      await rm(base, { recursive: true, force: true })
    }
  })

  it('caches canAccessPlugin checks in HttpRouter and invalidates immediately on plugins/changed', async () => {
    const prevOnline = process.env.BIU_ONLINE
    process.env.BIU_ONLINE = '1'
    const base = await mkdtemp(join(tmpdir(), 'http-plugin-acl-cache-'))
    const ctx = new Context()
    let allowed = true
    let aclCalls = 0
    ctx.provide('account')
    ctx.set('account', {
      store: {
        accountByTokenAsync: async (tok: string) => (tok === 'tok-1' ? { id: 'acc-1' } : null),
        activeWorkspaceIdAsync: async () => 'ws-1',
        isMemberAsync: async () => true,
        canAccessPluginAsync: async () => {
          aclCalls += 1
          return allowed
        },
      },
    } as never)

    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    const fiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: base, sharePort: 0 })
    try {
      const port = await ready
      runWithPlugin('demo-plugin', () => {
        ctx.http.route('GET', '/api/demo-plugin/ping', (route) => {
          route.send(200, { ok: true })
        })
      })

      const headers = { authorization: 'Bearer tok-1', 'x-biu-workspace-id': 'ws-1' }
      const r1 = await rawGet(port, '/api/demo-plugin/ping', headers)
      const r2 = await rawGet(port, '/api/demo-plugin/ping', headers)
      const r3 = await rawGet(port, '/api/demo-plugin/ping', headers)
      assert.equal(r1.status, 200)
      assert.equal(r2.status, 200)
      assert.equal(r3.status, 200)
      assert.equal(aclCalls, 1, 'repeated requests within TTL should hit pluginAccessCache')

      // Revoke access and broadcast plugins/changed -> cache invalidates immediately
      allowed = false
      ctx.http.broadcastWorkspace('ws-1', 'plugins/changed', { ts: Date.now() })
      const r4 = await rawGet(port, '/api/demo-plugin/ping', headers)
      assert.equal(r4.status, 404)
      assert.equal(aclCalls, 2)
    } finally {
      if (prevOnline === undefined) delete process.env.BIU_ONLINE
      else process.env.BIU_ONLINE = prevOnline
      await fiber.dispose()
      await rm(base, { recursive: true, force: true })
    }
  })
})
