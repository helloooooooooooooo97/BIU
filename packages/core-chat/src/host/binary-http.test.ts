import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { test } from 'vitest'
import { Context } from 'cordis'
import * as http from '@biu/host-http'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from '@biu/host-sessions'
import { artifactsDir, readArtifactFile } from '@biu/host-sessions/artifacts'
import { IMMUTABLE_PRIVATE_CACHE_CONTROL, sendBinaryResponse } from './binary-http.ts'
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

test('GET /api/agents/:id/artifacts/:name supports ETag/304, Range 206/416, CORS/CORP, immutable Cache-Control, and br/gzip compression', async () => {
  const base = await mkdtemp(join(tmpdir(), 'biu-bin-art-'))
  const prev = process.cwd()
  process.chdir(base)
  const port = await freePort()
  const publicDir = join(base, 'public')
  await mkdir(publicDir, { recursive: true })
  await writeFile(join(publicDir, 'index.html'), '<html></html>')

  const ctx = new Context()
  const ready = new Promise<void>((resolve) => {
    ctx.on('http/ready', () => resolve())
  })
  const httpFiber = await ctx.plugin(http, { port, publicDir })
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ready

  ctx.http.route('GET', '/api/agents/:id/artifacts/:name', async (route) => {
    const record = await ctx.sessions.get(route.params.id)
    if (!record) return route.send(404, { error: 'unknown session' })
    const file = await readArtifactFile(route.params.id, route.params.name)
    if (!file) return route.send(404, { error: 'unknown artifact' })
    await sendBinaryResponse(route, {
      data: file.data,
      contentType: file.mime,
      cacheControl: IMMUTABLE_PRIVATE_CACHE_CONTROL,
    })
  })

  try {
    const record = await ctx.sessions.create()
    const dir = artifactsDir(record.id)
    await mkdir(dir, { recursive: true })

    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    const bigMd = Buffer.from('# Architecture Notes\n\n' + 'Streaming binary cache test line.\n'.repeat(120), 'utf8')
    await writeFile(join(dir, 'shot.png'), png)
    await writeFile(join(dir, 'notes.md'), bigMd)

    // 1. Binary PNG: ETag, immutable cache-control, CORS/CORP, Accept-Ranges, uncompressed
    const imgRes = await rawGet(port, `/api/agents/${record.id}/artifacts/shot.png`, {
      'accept-encoding': 'br, gzip',
    })
    assert.equal(imgRes.status, 200)
    assert.equal(imgRes.headers['content-type'], 'image/png')
    assert.equal(imgRes.headers['cache-control'], 'private, max-age=31536000, immutable')
    assert.equal(imgRes.headers['access-control-allow-origin'], '*')
    assert.equal(imgRes.headers['cross-origin-resource-policy'], 'cross-origin')
    assert.equal(imgRes.headers['accept-ranges'], 'bytes')
    assert.equal(imgRes.headers['content-encoding'], undefined)
    assert.deepEqual(imgRes.body, png)
    const etag = String(imgRes.headers.etag ?? '')
    assert.match(etag, /^"[0-9a-f]{32}"$/)

    // 2. If-None-Match -> CORS-safe 304 Not Modified
    const notMod = await rawGet(port, `/api/agents/${record.id}/artifacts/shot.png`, {
      'if-none-match': etag,
    })
    assert.equal(notMod.status, 304)
    assert.equal(notMod.body.byteLength, 0)
    assert.equal(notMod.headers.etag, etag)
    assert.equal(notMod.headers['access-control-allow-origin'], '*')
    assert.equal(notMod.headers['cross-origin-resource-policy'], 'cross-origin')

    // 3. Range 206 Partial Content (explicit & suffix) + 416 Range Not Satisfiable
    const partial = await rawGet(port, `/api/agents/${record.id}/artifacts/shot.png`, {
      range: 'bytes=0-7',
    })
    assert.equal(partial.status, 206)
    assert.equal(partial.headers['content-range'], `bytes 0-7/${png.byteLength}`)
    assert.equal(partial.headers['content-length'], '8')
    assert.deepEqual(partial.body, png.subarray(0, 8))

    const suffix = await rawGet(port, `/api/agents/${record.id}/artifacts/shot.png`, {
      range: 'bytes=-4',
    })
    assert.equal(suffix.status, 206)
    assert.deepEqual(suffix.body, png.subarray(png.byteLength - 4))

    const invalidRange = await rawGet(port, `/api/agents/${record.id}/artifacts/shot.png`, {
      range: `bytes=${png.byteLength + 10}-${png.byteLength + 20}`,
    })
    assert.equal(invalidRange.status, 416)
    assert.equal(invalidRange.headers['content-range'], `bytes */${png.byteLength}`)
    assert.equal(invalidRange.headers['access-control-allow-origin'], '*')

    // 4. Compressible Markdown artifact: br and gzip on full GET, uncompressed on Range GET
    const brRes = await rawGet(port, `/api/agents/${record.id}/artifacts/notes.md`, {
      'accept-encoding': 'br, gzip',
    })
    assert.equal(brRes.status, 200)
    assert.equal(brRes.headers['content-encoding'], 'br')
    assert.equal(brRes.headers.vary, 'Accept-Encoding')
    assert.ok(brRes.body.byteLength < bigMd.byteLength)
    assert.deepEqual(brotliDecompressSync(brRes.body), bigMd)

    const gzRes = await rawGet(port, `/api/agents/${record.id}/artifacts/notes.md`, {
      'accept-encoding': 'gzip',
    })
    assert.equal(gzRes.status, 200)
    assert.equal(gzRes.headers['content-encoding'], 'gzip')
    assert.deepEqual(gunzipSync(gzRes.body), bigMd)

    const rangeMd = await rawGet(port, `/api/agents/${record.id}/artifacts/notes.md`, {
      range: 'bytes=0-19',
      'accept-encoding': 'br, gzip',
    })
    assert.equal(rangeMd.status, 206)
    assert.equal(rangeMd.headers['content-encoding'], undefined)
    assert.equal(rangeMd.body.toString('utf8'), bigMd.subarray(0, 20).toString('utf8'))
  } finally {
    await httpFiber.dispose()
    process.chdir(prev)
    await rm(base, { recursive: true, force: true })
  }
})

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
