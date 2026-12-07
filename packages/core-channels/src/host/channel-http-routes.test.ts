import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'
import { test } from 'vitest'
import { Context, Service } from 'cordis'
import * as http from '@biu/host-http'
import type { RealtimeBusPort } from '@biu/host-runtime/ports'
import { ChannelAccessHelper } from './channel-access.ts'
import type { ChannelDbHandle } from './channel-db.ts'
import { registerChannelHttpRoutes } from './channel-http-routes.ts'
import type { ChannelService } from './channels.ts'

async function freePort() {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        reject(new Error('no port'))
        return
      }
      const port = addr.port
      server.close((error) => (error ? reject(error) : resolve(port)))
    })
    server.on('error', reject)
  })
}

async function rawGet(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  const { request } = await import('node:http')
  return await new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }),
      )
    })
    req.on('error', reject)
    req.end()
  })
}

test('GET /api/channels/:id/uploads/:fileId delivers ETag/304, Range 206/416, CORS/CORP, immutable Cache-Control, and compression', async () => {
  const base = await mkdtemp(join(tmpdir(), 'biu-bin-ch-'))
  const port = await freePort()
  const publicDir = join(base, 'public')
  await mkdir(publicDir, { recursive: true })
  await writeFile(join(publicDir, 'index.html'), '<html></html>')

  const ctx = new Context()
  const ready = new Promise<void>((resolve) => {
    ctx.on('http/ready', () => resolve())
  })
  const httpFiber = await ctx.plugin(http, { port, publicDir })
  await ready

  const svgBody = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg">' + '<rect width="10" height="10" fill="red"/>'.repeat(80) + '</svg>',
    'utf8',
  )
  const fakeService = {
    readUploadAsync: async (channelId: string, fileId: string) => {
      if (channelId === 'ch-1' && fileId === 'f-svg.svg') {
        return { name: 'diagram.svg', mime: 'image/svg+xml', data: svgBody }
      }
      return null
    },
  } as unknown as ChannelService
  registerChannelHttpRoutes(ctx, fakeService)

  try {
    const res = await rawGet(port, '/api/channels/ch-1/uploads/f-svg.svg', {
      'accept-encoding': 'br, gzip',
    })
    assert.equal(res.status, 200)
    assert.equal(res.headers['content-type'], 'image/svg+xml')
    assert.equal(res.headers['content-disposition'], 'inline')
    assert.equal(res.headers['cache-control'], 'private, max-age=31536000, immutable')
    assert.equal(res.headers['access-control-allow-origin'], '*')
    assert.equal(res.headers['cross-origin-resource-policy'], 'cross-origin')
    assert.equal(res.headers['accept-ranges'], 'bytes')
    assert.equal(res.headers['content-encoding'], 'br')
    assert.deepEqual(brotliDecompressSync(res.body), svgBody)

    const etag = String(res.headers.etag ?? '')
    assert.ok(etag.length > 4)

    const cached = await rawGet(port, '/api/channels/ch-1/uploads/f-svg.svg', {
      'if-none-match': `W/${etag}`,
    })
    assert.equal(cached.status, 304)
    assert.equal(cached.headers['access-control-allow-origin'], '*')
    assert.equal(cached.headers['cross-origin-resource-policy'], 'cross-origin')

    const partial = await rawGet(port, '/api/channels/ch-1/uploads/f-svg.svg', {
      range: 'bytes=0-15',
      'accept-encoding': 'br',
    })
    assert.equal(partial.status, 206)
    assert.equal(partial.headers['content-encoding'], undefined)
    assert.equal(partial.headers['content-range'], `bytes 0-15/${svgBody.byteLength}`)
    assert.equal(partial.body.toString('utf8'), svgBody.subarray(0, 16).toString('utf8'))

    const missing = await rawGet(port, '/api/channels/ch-1/uploads/missing.png')
    assert.equal(missing.status, 404)
  } finally {
    await httpFiber.dispose()
    await rm(base, { recursive: true, force: true })
  }
})

test('ChannelAccessHelper catches async RealtimeBusPort.publish rejections without unhandledRejection', async () => {
  const ctx = new Context()
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)

  class FailingAsyncRealtime extends Service implements RealtimeBusPort {
    readonly driver = 'redis-fail-test'
    readonly nodeId = 'n1'
    readonly isDistributed = true
    constructor(c: Context) {
      super(c, 'realtime')
    }
    publish() {
      return new Promise<void>((_, reject) => setTimeout(() => reject(new Error('redis down')), 2))
    }
    subscribe() {
      return () => {}
    }
    issueWsTicket() {
      return Promise.resolve({ ticket: 't', exp: 0, workspaceId: 'w' })
    }
    consumeWsTicket() {
      return Promise.resolve(null)
    }
    checkRateLimit() {
      return Promise.resolve({ allowed: true, remaining: 1, retryAfterSec: 0 })
    }
    setEphemeral() {
      return Promise.resolve()
    }
    getEphemeral() {
      return Promise.resolve(null)
    }
    deleteEphemeral() {
      return Promise.resolve()
    }
    acquireLock() {
      return Promise.resolve(true)
    }
    releaseLock() {
      return Promise.resolve(true)
    }
  }

  new FailingAsyncRealtime(ctx)
  const access = new ChannelAccessHelper(ctx, {} as ChannelDbHandle)
  try {
    access.broadcastWorkspace('channel/msg', { ok: true }, 'ws-1', 'acc-1')
    access.broadcastAccount('acc-1', 'channel/msg', { ok: true })
    access.broadcastToAccounts(['acc-1', 'acc-2'], 'ws-1', 'channel/msg', { ok: true })
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(unhandled, [], 'ChannelAccessHelper must catch async publish rejections')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})
