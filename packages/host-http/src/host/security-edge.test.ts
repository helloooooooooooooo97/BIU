import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, test } from 'vitest'
import { Context, Service } from 'cordis'
import * as http from './index.ts'
import { HttpRouter, buildSecurityHeaders, isSecureCookieRequest } from './http-router.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function sendRawHttp(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest)
    })
    let data = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      data += chunk
    })
    socket.on('end', () => resolve(data))
    socket.on('error', reject)
  })
}

describe('host-http security & edge hardening', () => {
  test('malformed Host header and malformed req.url do not crash the process', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-http-host-dos-'))
    dirs.push(dir)
    mkdirSync(join(dir, 'public'))
    writeFileSync(join(dir, 'public', 'index.html'), '<html></html>')

    const ctx = new Context()
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: join(dir, 'public'), sharePort: 0 })
    const port = await ready

    let unhandled: unknown = null
    const onUnhandled = (reason: unknown) => {
      unhandled = reason
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      // Malformed Host header over raw TCP must not throw Invalid URL
      const rawRes = await sendRawHttp(
        port,
        'GET /healthz HTTP/1.1\r\nHost: [invalid host:abc\r\nConnection: close\r\n\r\n',
      )
      assert.match(rawRes, /^HTTP\/1\.1 200 OK/i)
      assert.equal(unhandled, null)

      // Direct router dispatch with malformed req.url returns 400 Bad Request
      const router = new HttpRouter()
      let status = 0
      let endedBody = ''
      const fakeReq = {
        url: 'http://[::1',
        method: 'GET',
        headers: { host: 'bad host' },
      } as unknown as IncomingMessage
      const fakeResObj = {
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        writeHead(code: number) {
          status = code
          return fakeResObj
        },
        end(body?: string) {
          endedBody = String(body ?? '')
          fakeResObj.writableEnded = true
          return fakeResObj
        },
      }
      const fakeRes = fakeResObj as unknown as ServerResponse
      await router.dispatch(ctx, fakeReq, fakeRes, false, join(dir, 'public'))
      assert.equal(status, 400)
      assert.deepEqual(JSON.parse(endedBody), { error: 'bad request' })
    } finally {
      process.off('unhandledRejection', onUnhandled)
      await ctx.fiber.dispose()
    }
  })

  test('server catches unexpected router.dispatch rejections and returns 500 instead of crashing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-http-catch-'))
    dirs.push(dir)
    mkdirSync(join(dir, 'public'))
    writeFileSync(join(dir, 'public', 'index.html'), '<html></html>')

    const ctx = new Context()
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: join(dir, 'public'), sharePort: 0 })
    const port = await ready

    let unhandled: unknown = null
    const onUnhandled = (reason: unknown) => {
      unhandled = reason
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      const httpSvc = ctx.get('http' as never) as unknown as { router: HttpRouter }
      const origDispatch = httpSvc.router.dispatch.bind(httpSvc.router)
      httpSvc.router.dispatch = async () => {
        throw new Error('simulated uncaught dispatch failure')
      }
      const res = await fetch(`http://127.0.0.1:${port}/healthz`)
      httpSvc.router.dispatch = origDispatch
      assert.equal(res.status, 500)
      assert.equal(unhandled, null)
    } finally {
      process.off('unhandledRejection', onUnhandled)
      await ctx.fiber.dispose()
    }
  })

  test('attaches security headers, sets Secure cookie in cloud/HTTPS, and sanitizes 500 errors in cloud mode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-http-sec-headers-'))
    dirs.push(dir)
    mkdirSync(join(dir, 'public'))
    writeFileSync(join(dir, 'public', 'index.html'), '<html><body>ok</body></html>')

    const prevOnline = process.env.BIU_ONLINE
    process.env.BIU_ONLINE = '1'

    const ctx = new Context()
    class FakeAccount extends Service {
      store = {
        accountByTokenAsync: async (token: string) =>
          token === 'legacy-tok'
            ? { id: 'acc-1' }
            : token === 'super-tok'
              ? { id: 'acc-super' }
              : null,
        isSuperAdminAsync: async (accountId: string) => accountId === 'acc-super',
        activeWorkspaceIdAsync: async () => 'ws-1',
        isMemberAsync: async () => true,
      }
      constructor(inner: Context) {
        super(inner, 'account')
      }
    }
    await ctx.plugin(FakeAccount)

    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: join(dir, 'public'), sharePort: 0 })
    const port = await ready
    const origin = `http://127.0.0.1:${port}`

    ctx.http.route(
      'GET',
      '/api/sec-boom',
      () => {
        throw new Error('SENSITIVE_DB_INTERNAL_STACK_SECRET')
      },
      { scope: 'public' },
    )
    ctx.http.route(
      'GET',
      '/embed/widget',
      (route) => {
        route.send(200, { embed: true })
      },
      { scope: 'public' },
    )
    ctx.http.route(
      'GET',
      '/api/sec-legacy-upgrade',
      (route) => {
        route.send(200, { ok: true })
      },
      { scope: 'host' },
    )

    try {
      // Standard responses include security headers
      const health = await fetch(`${origin}/healthz`)
      assert.equal(health.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(health.headers.get('referrer-policy'), 'strict-origin-when-cross-origin')
      assert.equal(health.headers.get('x-frame-options'), 'SAMEORIGIN')

      // Embed route omits X-Frame-Options while keeping nosniff + Referrer-Policy
      const embed = await fetch(`${origin}/embed/widget`)
      assert.equal(embed.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(embed.headers.get('referrer-policy'), 'strict-origin-when-cross-origin')
      assert.equal(embed.headers.get('x-frame-options'), null)
      assert.equal(buildSecurityHeaders('/embed/view')['X-Frame-Options'], undefined)

      // Cloud mode sanitizes 500 error details
      const boom = await fetch(`${origin}/api/sec-boom`)
      assert.equal(boom.status, 500)
      const boomBody = (await boom.json()) as { error: string }
      assert.equal(boomBody.error, 'Internal Server Error')

      // Cloud mode sets Secure on upgraded biu_account cookie
      const upgraded = await fetch(`${origin}/api/sec-legacy-upgrade`, {
        headers: { Cookie: 'biu_legacy_account=legacy-tok' },
      })
      assert.equal(upgraded.status, 200)
      const setCookies = upgraded.headers.getSetCookie?.() ?? [upgraded.headers.get('set-cookie') ?? '']
      assert.ok(setCookies.some((c) => c.includes('biu_account=legacy-tok') && c.includes('Secure')))

      // Cloud mode rejects /healthz/metrics even from loopback for anonymous and regular users
      const anonMetrics = await fetch(`${origin}/healthz/metrics`)
      assert.equal(anonMetrics.status, 403)
      const regularMetrics = await fetch(`${origin}/healthz/metrics`, {
        headers: { Authorization: 'Bearer legacy-tok' },
      })
      assert.equal(regularMetrics.status, 403)
      const adminMetrics = await fetch(`${origin}/healthz/metrics`, {
        headers: { Authorization: 'Bearer super-tok' },
      })
      assert.equal(adminMetrics.status, 200)

      // Malformed percent-encoded cookie does not crash with URIError
      const badCookie = await fetch(`${origin}/api/sec-legacy-upgrade`, {
        headers: { Cookie: 'biu_account=%E0%A4%A' },
      })
      assert.equal(badCookie.status, 401)
    } finally {
      if (prevOnline === undefined) delete process.env.BIU_ONLINE
      else process.env.BIU_ONLINE = prevOnline
      await ctx.fiber.dispose()
    }
  })

  test('isSecureCookieRequest respects X-Forwarded-Proto, TLS socket, and cloud mode', () => {
    const prevOnline = process.env.BIU_ONLINE
    try {
      process.env.BIU_ONLINE = '0'
      assert.equal(isSecureCookieRequest({ headers: {}, socket: {} } as unknown as IncomingMessage), false)
      assert.equal(
        isSecureCookieRequest({ headers: { 'x-forwarded-proto': 'https' }, socket: {} } as unknown as IncomingMessage),
        true,
      )
      assert.equal(
        isSecureCookieRequest({ headers: {}, socket: { encrypted: true } } as unknown as IncomingMessage),
        true,
      )
      process.env.BIU_ONLINE = '1'
      assert.equal(isSecureCookieRequest({ headers: {}, socket: {} } as unknown as IncomingMessage), true)
    } finally {
      if (prevOnline === undefined) delete process.env.BIU_ONLINE
      else process.env.BIU_ONLINE = prevOnline
    }
  })

  test('graceful shutdown lets in-flight requests finish cleanly via closeIdleConnections', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-http-drain-'))
    dirs.push(dir)
    mkdirSync(join(dir, 'public'))
    writeFileSync(join(dir, 'public', 'index.html'), '<html></html>')

    const ctx = new Context()
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: join(dir, 'public'), sharePort: 0 })
    const port = await ready

    let enteredHandler!: () => void
    const handlerStarted = new Promise<void>((resolve) => {
      enteredHandler = resolve
    })
    ctx.http.route(
      'GET',
      '/api/slow-drain',
      async (route) => {
        enteredHandler()
        await new Promise((r) => setTimeout(r, 80))
        route.send(200, { finished: true })
      },
      { scope: 'public' },
    )

    const inFlight = fetch(`http://127.0.0.1:${port}/api/slow-drain`)
    await handlerStarted
    ctx.http.beginDrain()
    const disposing = ctx.fiber.dispose()

    const res = await inFlight
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { finished: true })
    await disposing
  })

  test('SSE routes using route.res.writeHead inherit CORS headers automatically on cross-origin requests', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-http-sse-cors-'))
    dirs.push(dir)
    mkdirSync(join(dir, 'public'))
    writeFileSync(join(dir, 'public', 'index.html'), '<html></html>')

    const prevCors = process.env.BIU_CORS_ORIGINS
    const ctx = new Context()
    try {
      process.env.BIU_CORS_ORIGINS = 'https://app.example.com'
      const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
      await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: join(dir, 'public'), sharePort: 0 })
      const port = await ready

      ctx.http.route(
        'POST',
        '/api/editor/inline-edit-sse-test',
        (route) => {
          route.res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            'x-accel-buffering': 'no',
          })
          route.res.flushHeaders?.()
          route.res.write(': ok\n\n')
          route.res.write(`data: ${JSON.stringify({ type: 'done', text: 'hello' })}\n\n`)
          route.res.end()
        },
        { scope: 'public' },
      )

      const res = await fetch(`http://127.0.0.1:${port}/api/editor/inline-edit-sse-test`, {
        method: 'POST',
        headers: {
          origin: 'https://app.example.com',
          'content-type': 'application/json',
          accept: 'text/event-stream, application/json',
        },
        body: JSON.stringify({ instruction: 'test', stream: true }),
      })

      assert.equal(res.status, 200)
      assert.equal(res.headers.get('access-control-allow-origin'), 'https://app.example.com')
      assert.match(res.headers.get('vary') ?? '', /Origin/i)
      assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/i)
      assert.equal(res.headers.get('x-accel-buffering'), 'no')
      const body = await res.text()
      assert.match(body, /^: ok\n\n/)
      assert.match(body, /"type":"done"/)
    } finally {
      if (prevCors === undefined) delete process.env.BIU_CORS_ORIGINS
      else process.env.BIU_CORS_ORIGINS = prevCors
      await ctx.fiber.dispose()
    }
  })
})
