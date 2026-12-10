import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, test } from 'vitest'
import { Context } from 'cordis'
import { WebSocket } from 'ws'
import { ObservabilityService } from '@biu/host-observability'
import * as http from './index.ts'
import { HttpRouter, readBody, RequestAbortedError } from './http-router.ts'
import { HttpWsHub } from './http-ws-hub.ts'
import { serveStatic } from './http-static.ts'
import { clearWsTicketsForTest, getWsTicketCacheStats, issueWsTicket } from './ws-ticket.ts'

const dirs: string[] = []
afterEach(() => {
  clearWsTicketsForTest()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempPublicDir() {
  const dir = mkdtempSync(join(tmpdir(), 'biu-http-stress-'))
  dirs.push(dir)
  const pub = join(dir, 'public')
  mkdirSync(pub, { recursive: true })
  writeFileSync(join(pub, 'index.html'), '<!doctype html><html class="light"><head></head><body>ok</body></html>')
  writeFileSync(join(dir, 'outside-secret.txt'), 'SECRET_SHOULD_NEVER_LEAK')
  return { dir, pub }
}

describe('host-http stress, chaos & observability hardening', () => {
  test('readBody rejects promptly when client aborts mid-stream instead of hanging forever', async () => {
    const fakeReq = new EventEmitter() as unknown as IncomingMessage
    ;(fakeReq as { headers: Record<string, string> }).headers = {}
    const pending = readBody(fakeReq, 1024 * 1024)
    fakeReq.emit('data', Buffer.from('partial-chunk'))
    fakeReq.emit('aborted')
    await assert.rejects(pending, (err: unknown) => err instanceof RequestAbortedError)

    // Also handles premature close without end
    const fakeReq2 = new EventEmitter() as unknown as IncomingMessage
    ;(fakeReq2 as { headers: Record<string, string> }).headers = {}
    const pending2 = readBody(fakeReq2, 1024 * 1024)
    fakeReq2.emit('data', Buffer.from('partial-chunk-2'))
    fakeReq2.emit('close')
    await assert.rejects(pending2, (err: unknown) => err instanceof RequestAbortedError)
  })

  test('double route.send() with compressible payload, bad JSON, bad gzip, regex route chars, and concurrent flood', async () => {
    const { pub } = makeTempPublicDir()
    const ctx = new Context()
    const obs = new ObservabilityService(ctx, { autoInstallFetch: false })
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: pub, sharePort: 0 })
    const port = await ready

    let unhandled: unknown = null
    const onUnhandled = (reason: unknown) => {
      unhandled = reason
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      const httpSvc = ctx.get('http') as http.HttpService

      // Route that calls send() twice with large compressible payloads
      httpSvc.route(
        'GET',
        '/api/test/double-send',
        (route) => {
          route.send(200, { ok: true, blob: 'x'.repeat(8192) })
          route.send(500, { ok: false, blob: 'y'.repeat(8192) })
        },
        { scope: 'public' },
      )

      // Route with regex metacharacters in pattern
      httpSvc.route(
        'GET',
        '/api/v1.0/items/:id',
        (route) => {
          route.send(200, { id: route.params.id })
        },
        { scope: 'public' },
      )

      // Route that reads JSON body
      httpSvc.route(
        'POST',
        '/api/test/echo',
        async (route) => {
          const data = await route.json()
          route.send(200, { received: data })
        },
        { scope: 'public' },
      )

      // 1. Double send with gzip encoding must succeed with 200 and 0 unhandled rejections
      const doubleRes = await fetch(`http://127.0.0.1:${port}/api/test/double-send`, {
        headers: { 'accept-encoding': 'gzip' },
      })
      assert.equal(doubleRes.status, 200)
      const doubleBody = (await doubleRes.json()) as { ok: boolean }
      assert.equal(doubleBody.ok, true)

      // 2. Malformed JSON returns 400 (not 500)
      const badJsonRes = await fetch(`http://127.0.0.1:${port}/api/test/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not-valid-json',
      })
      assert.equal(badJsonRes.status, 400)

      // 3. Malformed gzip body returns 400 (not 500)
      const badGzipRes = await fetch(`http://127.0.0.1:${port}/api/test/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
        body: Buffer.from('not-actually-gzip-bytes'),
      })
      assert.equal(badGzipRes.status, 400)

      // 4. Regex metacharacter dot in route pattern matches literally and does not match v1X0
      const literalMatch = await fetch(`http://127.0.0.1:${port}/api/v1.0/items/abc`)
      assert.equal(literalMatch.status, 200)
      assert.deepEqual(await literalMatch.json(), { id: 'abc' })
      const dotMismatch = await fetch(`http://127.0.0.1:${port}/api/v1X0/items/abc`)
      assert.equal(dotMismatch.status, 404)

      // 5. Real TCP mid-body abort does not hang or reject unhandled
      await new Promise<void>((resolve) => {
        const sock = createConnection({ host: '127.0.0.1', port }, () => {
          sock.write(
            'POST /api/test/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 50000\r\nContent-Type: application/json\r\n\r\n{"partial":',
          )
          setTimeout(() => {
            sock.destroy()
            resolve()
          }, 25)
        })
        sock.on('error', () => resolve())
      })

      // 6. Concurrent 120-request flood measured through ObservabilityService
      const flood = await Promise.all(
        Array.from({ length: 120 }, (_, i) =>
          fetch(`http://127.0.0.1:${port}/api/v1.0/items/${i}`).then((r) => r.status),
        ),
      )
      assert.ok(flood.every((s) => s === 200))

      const diag = obs.getDiagnostics('15m')
      assert.ok(diag.http.totalRequests >= 120)
      assert.equal(diag.http.error5xx, 0)
      assert.equal(unhandled, null)

      // 7. Observability caches are wired
      const cacheNames = new Set(diag.caches.map((c) => c.name))
      for (const expected of [
        'http.canAccessPluginCache',
        'http.staticCompressCache',
        'http.indexHtmlCache',
        'http.wsTickets',
        'ws.sessionReadCache',
        'ws.seqRings',
        'ws.sessionVisibilityCache',
        'ws.sessionTenantCache',
        'ws.recentlyValidatedTokens',
        'ws.recentlyValidatedMembers',
      ]) {
        assert.ok(cacheNames.has(expected), `expected cache stat ${expected} to be registered`)
      }
    } finally {
      process.off('unhandledRejection', onUnhandled)
      await ctx.fiber.dispose()
    }
  })

  test('SSE active gauge tracks concurrent streams and decrements cleanly on abrupt client disconnect', async () => {
    const { pub } = makeTempPublicDir()
    const ctx = new Context()
    const obs = new ObservabilityService(ctx, { autoInstallFetch: false })
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: pub, sharePort: 0 })
    const port = await ready

    try {
      const httpSvc = ctx.get('http') as http.HttpService
      const openResponses: ServerResponse[] = []
      httpSvc.route(
        'GET',
        '/api/test/sse',
        (route) => {
          route.res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
          })
          route.res.write(': ok\n\n')
          openResponses.push(route.res)
        },
        { scope: 'public' },
      )

      const controllers = Array.from({ length: 6 }, () => new AbortController())
      await Promise.all(
        controllers.map(async (ac) => {
          const res = await fetch(`http://127.0.0.1:${port}/api/test/sse`, { signal: ac.signal })
          assert.equal(res.status, 200)
          const reader = res.body!.getReader()
          await reader.read()
          void reader.cancel().catch(() => undefined)
        }),
      )
      // Wait for all handlers to register
      assert.equal(openResponses.length, 6)
      // Keep 3 open via raw TCP so aborting fetch doesn't close them prematurely
      const rawSockets: ReturnType<typeof createConnection>[] = []
      await Promise.all(
        Array.from({ length: 4 }, () =>
          new Promise<void>((resolve) => {
            const s = createConnection({ host: '127.0.0.1', port }, () => {
              s.write('GET /api/test/sse HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')
            })
            s.once('data', () => resolve())
            rawSockets.push(s)
          }),
        ),
      )

      const promBefore = await obs.renderPrometheusMetrics()
      const sseMatchBefore = promBefore.match(/biu_sse_active\s+(\d+)/)
      const activeGauge = Number(sseMatchBefore?.[1] ?? 0)
      assert.ok(activeGauge >= 4, `expected biu_sse_active >= 4, got ${activeGauge}`)

      for (const ac of controllers) ac.abort()
      for (const s of rawSockets) s.destroy()
      for (const r of openResponses) {
        if (!r.writableEnded) r.end()
      }
      await new Promise((r) => setTimeout(r, 80))

      const promAfter = await obs.renderPrometheusMetrics()
      const sseMatchAfter = promAfter.match(/biu_sse_active\s+(\d+)/)
      assert.equal(Number(sseMatchAfter?.[1] ?? 0), 0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('HttpWsHub survives circular payloads, slow consumers, rejecting custom WS handlers, and single-pass iterables', async () => {
    const { pub } = makeTempPublicDir()
    const ctx = new Context()
    const obs = new ObservabilityService(ctx, { autoInstallFetch: false })
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: pub, sharePort: 0 })
    const port = await ready

    let unhandled: unknown = null
    const onUnhandled = (reason: unknown) => {
      unhandled = reason
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      const httpSvc = ctx.get('http') as http.HttpService
      const wsHub = (httpSvc as unknown as { wsHub: HttpWsHub }).wsHub

      // 1. Register a custom WS path whose async handler rejects
      httpSvc.ws('/ws/crash-test', async () => {
        throw new Error('custom ws async boom')
      })
      await new Promise<void>((resolve) => {
        const client = new WebSocket(`ws://127.0.0.1:${port}/ws/crash-test`)
        client.once('close', () => resolve())
        client.once('error', () => resolve())
      })
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(unhandled, null)

      // 2. Slow consumer (>8MB bufferedAmount) gets kicked and immediately unregistered
      const sentToFast: string[] = []
      let slowTerminated = false
      const makeFakeSocket = (bufferedAmount: number, onSend?: (d: string) => void, onTerm?: () => void) =>
        ({
          OPEN: 1,
          readyState: 1,
          bufferedAmount,
          send(data: string, cb?: (err?: Error) => void) {
            onSend?.(data)
            cb?.()
          },
          terminate() {
            onTerm?.()
          },
          close() {
            onTerm?.()
          },
        }) as unknown as WebSocket

      const fastSock = makeFakeSocket(0, (d) => sentToFast.push(d))
      const slowSock = makeFakeSocket(9 * 1024 * 1024, undefined, () => {
        slowTerminated = true
      })
      wsHub.registerSocket(fastSock, { accountId: 'acc_1', workspaceId: 'ws_1', token: 't1' })
      wsHub.registerSocket(slowSock, { accountId: 'acc_2', workspaceId: 'ws_1', token: 't2' })
      assert.equal(wsHub.getWsGaugeStats().connections, 2)

      wsHub.broadcast('database', { ok: true }, 'ws_1')
      assert.equal(slowTerminated, true)
      assert.equal(wsHub.getWsGaugeStats().connections, 1, 'kicked slow consumer must be unregistered immediately')
      assert.equal(sentToFast.length, 1)

      // 3. Circular & BigInt broadcast payloads must not crash
      const circular: Record<string, unknown> = { a: 1 }
      circular.self = circular
      assert.doesNotThrow(() => wsHub.broadcast('database', circular, 'ws_1'))
      assert.doesNotThrow(() => wsHub.broadcast('database', { big: 123n }, 'ws_1'))
      assert.doesNotThrow(() => wsHub.broadcastAccount('acc_1', 'notice', circular))

      // 4. Single-pass generator Iterable to broadcastAccounts with plugins/changed still delivers
      sentToFast.length = 0
      function* singlePassAccounts() {
        yield 'acc_1'
      }
      wsHub.broadcastAccounts(singlePassAccounts(), 'plugins/changed', { ts: Date.now() })
      assert.equal(sentToFast.length, 1, 'single-pass iterable must not be consumed twice')

      // 5. Verify expanded ws gauge fields exist in ObservabilityService Prometheus output & snapshot
      assert.equal(obs.getDiagnostics('15m').ws.connections, 1)
      const prom = await obs.renderPrometheusMetrics()
      assert.match(prom, /biu_ws_connections\s+1/)
      assert.match(prom, /biu_ws_customConnections\s+0/)
      assert.match(prom, /biu_ws_pendingChunkBuffers\s+0/)
      assert.match(prom, /biu_ws_seqRingFrames\s+\d+/)
    } finally {
      process.off('unhandledRejection', onUnhandled)
      await ctx.fiber.dispose()
    }
  })

  test('serveStatic blocks null-byte & path escapes, and issueWsTicket stays fast and bounded under 5k burst', async () => {
    const { pub } = makeTempPublicDir()
    const runStatic = async (pathname: string) => {
      let status = 0
      let body = ''
      const req = { headers: {} } as unknown as IncomingMessage
      const res = {
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        writeHead(s: number) {
          status = s
          res.headersSent = true
          return res
        },
        end(b?: Buffer | string) {
          body = Buffer.isBuffer(b) ? b.toString('utf8') : String(b ?? '')
          res.writableEnded = true
          return res
        },
      }
      await serveStatic(pub, req, pathname, res as unknown as ServerResponse)
      return { status, body }
    }

    const nullRes = await runStatic('/index.html\0.png')
    assert.equal(nullRes.status, 400)
    const travRes = await runStatic('/..\\outside-secret.txt')
    assert.ok(!travRes.body.includes('SECRET_SHOULD_NEVER_LEAK'))

    const t0 = performance.now()
    for (let i = 0; i < 5_000; i += 1) {
      issueWsTicket({ accountId: `acc_${i}`, workspaceId: 'ws_1', sessionToken: `tok_${i}` })
    }
    const elapsed = performance.now() - t0
    const stats = getWsTicketCacheStats()
    assert.ok(stats.size <= stats.maxSize)
    assert.ok(elapsed < 1_000, `5000 ws tickets should issue quickly, took ${elapsed.toFixed(1)}ms`)
  })
})
