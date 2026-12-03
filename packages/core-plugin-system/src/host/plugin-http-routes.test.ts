/** @vitest-environment node */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { describe, it } from 'vitest'
import { Context } from 'cordis'
import * as http from '@biu/host-http'
import { PluginStoreService } from './store.ts'
import { registerPluginStoreRoutes } from './plugin-http-routes.ts'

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

describe('GET /api/plugin-store/files/:id/:file compression, ETag, CORS-safe 304, and immutable cache', () => {
  it('compresses web.js bundles, sets immutable cache for content hashes, and returns CORS-safe 304 on ETag match', async () => {
    const prevOnline = process.env.BIU_ONLINE
    const prevCors = process.env.BIU_CORS_ORIGINS
    delete process.env.BIU_ONLINE
    process.env.BIU_CORS_ORIGINS = 'https://app.biu.local'
    const dir = await mkdtemp(join(tmpdir(), 'plugin-http-files-'))
    const ctx = new Context()
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    const httpFiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: dir, sharePort: 0 })
    const forks = new Map<string, unknown>()
    ctx.provide('hub')
    ctx.set('hub', {
      snapshot: () => ({ seq: 1, plugins: [...forks.values()] }),
      adopt: async (entry: { id: string }) => {
        forks.set(entry.id, entry)
        return { seq: 1, plugins: [...forks.values()] }
      },
      drop: async (id: string) => {
        forks.delete(id)
        return { seq: 1, plugins: [...forks.values()] }
      },
    } as never)

    try {
      const port = await ready
      const store = new PluginStoreService(
        ctx,
        join(dir, '.plugin'),
        join(dir, 'store.json'),
        join(dir, '.plugin-dev'),
      ).open()
      registerPluginStoreRoutes(ctx, store)

      const longCode = `export const name = 'demo-compressed'\nexport const payload = ${JSON.stringify('plugin-bundle-'.repeat(250))}\nexport function apply() {}\n`
      await store.initSandbox({ id: 'demo-compressed', name: 'Demo', headless: true, webJs: longCode })
      const packed = await store.pack('demo-compressed')
      await store.openPlugin('demo-compressed')
      const expectedBody = await store.readInstalledFile('demo-compressed', 'web.js', packed.codeVersion)

      const urlPath = `/api/plugin-store/files/demo-compressed/web.js?v=${packed.codeVersion}`
      const brRes = await rawGet(port, urlPath, {
        origin: 'https://app.biu.local',
        'accept-encoding': 'gzip, br',
      })
      assert.equal(brRes.status, 200)
      assert.equal(brRes.headers['content-encoding'], 'br')
      assert.equal(brRes.headers['cache-control'], 'private, max-age=31536000, immutable')
      assert.equal(brRes.headers['access-control-allow-origin'], 'https://app.biu.local')
      assert.ok(String(brRes.headers.etag ?? '').startsWith('"'))
      const vary = String(brRes.headers.vary ?? '')
        .split(',')
        .map((v) => v.trim().toLowerCase())
      assert.ok(vary.includes('accept-encoding'))
      assert.ok(vary.includes('origin'))
      assert.equal(brotliDecompressSync(brRes.body).toString('utf8'), expectedBody)

      const gzipRes = await rawGet(port, urlPath, {
        origin: 'https://app.biu.local',
        'accept-encoding': 'gzip',
      })
      assert.equal(gzipRes.status, 200)
      assert.equal(gzipRes.headers['content-encoding'], 'gzip')
      assert.equal(gunzipSync(gzipRes.body).toString('utf8'), expectedBody)

      // Conditional request with weak ETag + list returns CORS-safe 304
      const etag = String(brRes.headers.etag)
      const res304 = await rawGet(port, urlPath, {
        origin: 'https://app.biu.local',
        'if-none-match': `"stale", W/${etag}`,
      })
      assert.equal(res304.status, 304)
      assert.equal(res304.headers['access-control-allow-origin'], 'https://app.biu.local')
      assert.equal(res304.headers.etag, etag)
      assert.equal(res304.headers['cache-control'], 'private, max-age=31536000, immutable')
      assert.equal(res304.body.length, 0)

      // Unversioned URL stays no-store
      const unversioned = await rawGet(port, '/api/plugin-store/files/demo-compressed/web.js', {
        'accept-encoding': 'gzip',
      })
      assert.equal(unversioned.status, 200)
      assert.equal(unversioned.headers['cache-control'], 'no-store')
    } finally {
      if (prevOnline === undefined) delete process.env.BIU_ONLINE
      else process.env.BIU_ONLINE = prevOnline
      if (prevCors === undefined) delete process.env.BIU_CORS_ORIGINS
      else process.env.BIU_CORS_ORIGINS = prevCors
      await httpFiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
