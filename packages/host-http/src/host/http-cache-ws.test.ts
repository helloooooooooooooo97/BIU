/** @vitest-environment node */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { describe, it } from 'vitest'
import { Context } from 'cordis'
import { WebSocket } from 'ws'
import * as http from './index.ts'
import { clearStaticCompressCacheForTest, getCachedCompressedPayload } from './compress.ts'

async function rawGet(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end()
  })
}

describe('host-http Vary preservation, CORS-safe 304, static cache, WS deflate & scoped plugins/changed', () => {
  it('preserves existing Vary header on compressed route.send() and CORS-safe 304', async () => {
    const prevCors = process.env.BIU_CORS_ORIGINS
    process.env.BIU_CORS_ORIGINS = 'https://desktop.biu.local'
    const base = await mkdtemp(join(tmpdir(), 'http-vary-304-'))
    const ctx = new Context()
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    const fiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: base, sharePort: 0 })
    try {
      const port = await ready
      ctx.http.route('GET', '/api/test-snapshot', (route) => {
        route.res.setHeader('etag', 'W/"snap-42"')
        route.res.setHeader('vary', 'Authorization, Cookie, X-Biu-Workspace-Id')
        route.send(200, {
          items: Array.from({ length: 80 }, (_, i) => ({
            id: `item-${i}`,
            description: 'Payload large enough to trigger dynamic remote compression cleanly above 4KB.',
          })),
        })
      })

      // Loopback skips dynamic compression by default (PERF-01)
      const resLoopback = await rawGet(port, '/api/test-snapshot', {
        origin: 'https://desktop.biu.local',
        'accept-encoding': 'gzip, br',
      })
      assert.equal(resLoopback.status, 200)
      assert.equal(resLoopback.headers['content-encoding'], undefined)

      // Remote (proxied via non-loopback X-Forwarded-For) compresses 4KB-64KB with gzip level 1 and preserves Vary
      const res200 = await rawGet(port, '/api/test-snapshot', {
        origin: 'https://desktop.biu.local',
        'x-forwarded-for': '203.0.113.10',
        'accept-encoding': 'gzip, br',
      })
      assert.equal(res200.status, 200)
      assert.equal(res200.headers['content-encoding'], 'gzip')
      assert.equal(res200.headers['access-control-allow-origin'], 'https://desktop.biu.local')
      const vary200 = String(res200.headers.vary ?? '')
        .split(',')
        .map((v) => v.trim().toLowerCase())
      assert.ok(vary200.includes('authorization'))
      assert.ok(vary200.includes('cookie'))
      assert.ok(vary200.includes('x-biu-workspace-id'))
      assert.ok(vary200.includes('origin'))
      assert.ok(vary200.includes('accept-encoding'))
      const parsed = JSON.parse(gunzipSync(res200.body).toString('utf8')) as { items: unknown[] }
      assert.equal(parsed.items.length, 80)

      const res304 = await rawGet(port, '/api/test-snapshot', {
        origin: 'https://desktop.biu.local',
        'if-none-match': '"snap-42"',
      })
      assert.equal(res304.status, 304)
      assert.equal(res304.headers['access-control-allow-origin'], 'https://desktop.biu.local')
      const vary304 = String(res304.headers.vary ?? '')
        .split(',')
        .map((v) => v.trim().toLowerCase())
      assert.ok(vary304.includes('authorization'))
      assert.ok(vary304.includes('cookie'))
      assert.ok(vary304.includes('x-biu-workspace-id'))
      assert.ok(vary304.includes('origin'))
      assert.equal(res304.body.length, 0)
    } finally {
      if (prevCors === undefined) delete process.env.BIU_CORS_ORIGINS
      else process.env.BIU_CORS_ORIGINS = prevCors
      await fiber.dispose()
      await rm(base, { recursive: true, force: true })
    }
  })

  it('disables WS perMessageDeflate on loopback by default and negotiates it for remote or BIU_WS_DEFLATE_LOOPBACK=1', async () => {
    const prevWsDeflate = process.env.BIU_WS_DEFLATE_LOOPBACK
    delete process.env.BIU_WS_DEFLATE_LOOPBACK
    const base = await mkdtemp(join(tmpdir(), 'http-ws-deflate-'))
    const ctx = new Context()
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    const fiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: base, sharePort: 0 })
    try {
      const port = await ready
      ctx.http.ws('/ws/deflate-check', (socket) => {
        socket.send('x'.repeat(2048))
      })

      // 1. Default loopback -> permessage-deflate disabled on both /ws and plugin WS paths
      const loopbackHub = await new Promise<{ extensions: string; firstMessage: string }>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { perMessageDeflate: true })
        ws.on('message', (raw) => {
          const ext = ws.extensions
          ws.close()
          resolve({ extensions: ext, firstMessage: String(raw) })
        })
        ws.on('error', reject)
      })
      assert.equal(loopbackHub.extensions, '')
      assert.match(loopbackHub.firstMessage, /"type":"hello"/)

      const loopbackPlugin = await new Promise<{ extensions: string; payload: string }>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/deflate-check`, { perMessageDeflate: true })
        ws.on('message', (raw) => {
          const ext = ws.extensions
          ws.close()
          resolve({ extensions: ext, payload: String(raw) })
        })
        ws.on('error', reject)
      })
      assert.equal(loopbackPlugin.extensions, '')
      assert.equal(loopbackPlugin.payload.length, 2048)

      // 2. Remote proxied client (non-loopback X-Forwarded-For) -> negotiates permessage-deflate
      const remoteHub = await new Promise<{ extensions: string; firstMessage: string }>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
          perMessageDeflate: true,
          headers: { 'x-forwarded-for': '198.51.100.7' },
        })
        ws.on('message', (raw) => {
          const ext = ws.extensions
          ws.close()
          resolve({ extensions: ext, firstMessage: String(raw) })
        })
        ws.on('error', reject)
      })
      assert.match(remoteHub.extensions, /permessage-deflate/i)
      assert.match(remoteHub.firstMessage, /"type":"hello"/)

      // 3. Explicit rollback flag BIU_WS_DEFLATE_LOOPBACK=1 re-enables loopback deflate
      process.env.BIU_WS_DEFLATE_LOOPBACK = '1'
      const envEnabledPlugin = await new Promise<{ extensions: string; payload: string }>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/deflate-check`, { perMessageDeflate: true })
        ws.on('message', (raw) => {
          const ext = ws.extensions
          ws.close()
          resolve({ extensions: ext, payload: String(raw) })
        })
        ws.on('error', reject)
      })
      assert.match(envEnabledPlugin.extensions, /permessage-deflate/i)
      assert.equal(envEnabledPlugin.payload.length, 2048)
    } finally {
      if (prevWsDeflate === undefined) delete process.env.BIU_WS_DEFLATE_LOOPBACK
      else process.env.BIU_WS_DEFLATE_LOOPBACK = prevWsDeflate
      await fiber.dispose()
      await rm(base, { recursive: true, force: true })
    }
  })

  it('caches compressed hashed static assets keyed by mtime+size and invalidates on change', async () => {
    clearStaticCompressCacheForTest()
    const base = await mkdtemp(join(tmpdir(), 'http-static-cache-'))
    const assetsDir = join(base, 'assets')
    await mkdir(assetsDir, { recursive: true })
    const file = join(assetsDir, 'bundle-deadbeef.js')
    const content1 = `export const payload = ${JSON.stringify('hello-world-'.repeat(200))};\n`
    await writeFile(file, content1)
    const ctx = new Context()
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    const fiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: base, sharePort: 0 })
    try {
      const port = await ready
      const first = await rawGet(port, '/assets/bundle-deadbeef.js', { 'accept-encoding': 'br' })
      assert.equal(first.status, 200)
      assert.equal(first.headers['content-encoding'], 'br')
      assert.equal(first.headers['cache-control'], 'public, max-age=31536000, immutable')
      assert.equal(brotliDecompressSync(first.body).toString('utf8'), content1)

      const second = await rawGet(port, '/assets/bundle-deadbeef.js', { 'accept-encoding': 'br' })
      assert.equal(second.status, 200)
      assert.equal(second.headers['content-encoding'], 'br')
      assert.deepEqual(second.body, first.body)

      // Mutate file (new size + mtime) -> cache key changes and serves updated content
      const content2 = `export const payload = ${JSON.stringify('updated-bundle-'.repeat(240))};\n`
      await writeFile(file, content2)
      const third = await rawGet(port, '/assets/bundle-deadbeef.js', { 'accept-encoding': 'br' })
      assert.equal(third.status, 200)
      assert.equal(brotliDecompressSync(third.body).toString('utf8'), content2)
      assert.equal(getCachedCompressedPayload('non-existent', 'br'), undefined)
    } finally {
      await fiber.dispose()
      await rm(base, { recursive: true, force: true })
    }
  })

  it('broadcastWorkspace scopes plugins/changed to target workspace only', async () => {
    const ctx = new Context()
    const svc = new http.HttpService(ctx, {
      port: 0,
      host: '127.0.0.1',
      publicDir: '.',
      fallbackPort: false,
      sharePort: 0,
      shareHost: '127.0.0.1',
    })
    const makeSock = () => {
      const sent: string[] = []
      return { OPEN: 1, readyState: 1, bufferedAmount: 0, sent, send: (d: string) => sent.push(d), ping() {}, close() {}, terminate() {}, on() {} }
    }
    const wsA1 = makeSock()
    const wsA2 = makeSock()
    const wsB1 = makeSock()
    const reg = (svc as unknown as { registerSocket: (s: unknown, m: unknown) => void }).registerSocket.bind(svc)
    reg(wsA1, { accountId: 'acc-1', workspaceId: 'ws-a', token: 't1' })
    reg(wsA2, { accountId: 'acc-2', workspaceId: 'ws-a', token: 't2' })
    reg(wsB1, { accountId: 'acc-3', workspaceId: 'ws-b', token: 't3' })
    try {
      svc.broadcastWorkspace('ws-a', 'plugins/changed', { ts: 1 })
      assert.equal(wsA1.sent.length, 1)
      assert.equal(wsA2.sent.length, 1)
      assert.equal(wsB1.sent.length, 0)

      // Unscoped global broadcast still reaches all tenants
      svc.broadcast('plugins/changed', { ts: 2 })
      assert.equal(wsA1.sent.length, 2)
      assert.equal(wsA2.sent.length, 2)
      assert.equal(wsB1.sent.length, 1)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
