import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { test } from 'vitest'
import { Context } from 'cordis'
import * as http from './index.ts'
import { IMMUTABLE_PRIVATE_CACHE_CONTROL, parseByteRange, sendBinaryResponse } from './binary-http.ts'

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
  return await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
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

test('parseByteRange handles explicit, open-ended, suffix, invalid, and empty ranges', () => {
  assert.equal(parseByteRange(undefined, 100), null)
  assert.equal(parseByteRange('items=0-5', 100), null)
  assert.deepEqual(parseByteRange('bytes=0-7', 100), { start: 0, end: 7 })
  assert.deepEqual(parseByteRange('bytes=50-', 100), { start: 50, end: 99 })
  assert.deepEqual(parseByteRange('bytes=50-500', 100), { start: 50, end: 99 })
  assert.deepEqual(parseByteRange('bytes=-10', 100), { start: 90, end: 99 })
  assert.equal(parseByteRange('bytes=100-110', 100), 'unsatisfiable')
  assert.equal(parseByteRange('bytes=10-5', 100), 'unsatisfiable')
  assert.equal(parseByteRange('bytes=-0', 100), 'unsatisfiable')
  assert.equal(parseByteRange('bytes=0-0', 0), 'unsatisfiable')
})

test('sendBinaryResponse supports ETag/304, Range 206/416, CORS/CORP, immutable Cache-Control, and br/gzip compression', async () => {
  const base = await mkdtemp(join(tmpdir(), 'biu-http-bin-'))
  const port = await freePort()
  const publicDir = join(base, 'public')
  await mkdir(publicDir, { recursive: true })
  await writeFile(join(publicDir, 'index.html'), '<html></html>')

  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )
  const bigMd = Buffer.from('# Architecture Notes\n\n' + 'Streaming binary cache test line.\n'.repeat(120), 'utf8')
  const files = new Map<string, { data: Buffer; mime: string }>([
    ['shot.png', { data: png, mime: 'image/png' }],
    ['notes.md', { data: bigMd, mime: 'text/markdown; charset=utf-8' }],
  ])

  const ctx = new Context()
  const ready = new Promise<void>((resolve) => {
    ctx.on('http/ready', () => resolve())
  })
  const httpFiber = await ctx.plugin(http, { port, publicDir })
  await ready

  ctx.http.route('GET', '/api/binary/:name', async (route) => {
    const file = files.get(route.params.name)
    if (!file) return route.send(404, { error: 'not found' })
    await sendBinaryResponse(route, {
      data: file.data,
      contentType: file.mime,
      cacheControl: IMMUTABLE_PRIVATE_CACHE_CONTROL,
    })
  })

  try {
    // 1. Binary PNG: ETag, immutable cache-control, CORS/CORP, Accept-Ranges, uncompressed
    const imgRes = await rawGet(port, '/api/binary/shot.png', {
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
    const notMod = await rawGet(port, '/api/binary/shot.png', {
      'if-none-match': etag,
    })
    assert.equal(notMod.status, 304)
    assert.equal(notMod.body.byteLength, 0)
    assert.equal(notMod.headers.etag, etag)
    assert.equal(notMod.headers['access-control-allow-origin'], '*')
    assert.equal(notMod.headers['cross-origin-resource-policy'], 'cross-origin')

    // 3. Range 206 Partial Content (explicit & suffix) + 416 Range Not Satisfiable
    const partial = await rawGet(port, '/api/binary/shot.png', {
      range: 'bytes=0-7',
    })
    assert.equal(partial.status, 206)
    assert.equal(partial.headers['content-range'], `bytes 0-7/${png.byteLength}`)
    assert.equal(partial.headers['content-length'], '8')
    assert.deepEqual(partial.body, png.subarray(0, 8))

    const suffix = await rawGet(port, '/api/binary/shot.png', {
      range: 'bytes=-4',
    })
    assert.equal(suffix.status, 206)
    assert.deepEqual(suffix.body, png.subarray(png.byteLength - 4))

    const invalidRange = await rawGet(port, '/api/binary/shot.png', {
      range: `bytes=${png.byteLength + 10}-${png.byteLength + 20}`,
    })
    assert.equal(invalidRange.status, 416)
    assert.equal(invalidRange.headers['content-range'], `bytes */${png.byteLength}`)
    assert.equal(invalidRange.headers['access-control-allow-origin'], '*')

    // 4. Compressible Markdown payload: br and gzip on full GET, uncompressed on Range GET
    const brRes = await rawGet(port, '/api/binary/notes.md', {
      'accept-encoding': 'br, gzip',
    })
    assert.equal(brRes.status, 200)
    assert.equal(brRes.headers['content-encoding'], 'br')
    assert.equal(brRes.headers.vary, 'Accept-Encoding')
    assert.ok(brRes.body.byteLength < bigMd.byteLength)
    assert.deepEqual(brotliDecompressSync(brRes.body), bigMd)

    const gzRes = await rawGet(port, '/api/binary/notes.md', {
      'accept-encoding': 'gzip',
    })
    assert.equal(gzRes.status, 200)
    assert.equal(gzRes.headers['content-encoding'], 'gzip')
    assert.deepEqual(gunzipSync(gzRes.body), bigMd)

    const rangeMd = await rawGet(port, '/api/binary/notes.md', {
      range: 'bytes=0-19',
      'accept-encoding': 'br, gzip',
    })
    assert.equal(rangeMd.status, 206)
    assert.equal(rangeMd.headers['content-encoding'], undefined)
    assert.equal(rangeMd.body.toString('utf8'), bigMd.subarray(0, 20).toString('utf8'))
  } finally {
    await httpFiber.dispose()
    await rm(base, { recursive: true, force: true })
  }
})
