// @vitest-environment node
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'vitest'
import { profilePath } from '@biu/host-storage/data-dir'
import { clearIndexHtmlCacheForTest, paintDocumentTheme, serveStatic } from './http-static.ts'

function createFakeReq(headers: Record<string, string> = {}): IncomingMessage {
  return { headers } as unknown as IncomingMessage
}

function createFakeRes() {
  const state = {
    status: 0,
    headers: {} as Record<string, string>,
    body: Buffer.alloc(0) as Buffer,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
  }
  const res = {
    get headersSent() {
      return state.headersSent
    },
    get writableEnded() {
      return state.writableEnded
    },
    get destroyed() {
      return state.destroyed
    },
    writeHead(status: number, headers?: Record<string, string>) {
      state.status = status
      state.headersSent = true
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          state.headers[k.toLowerCase()] = String(v)
        }
      }
      return res
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        state.body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
      }
      state.writableEnded = true
      return res
    },
  }
  return { res: res as unknown as ServerResponse, state }
}

describe('http-static async fs/promises I/O', () => {
  afterEach(() => {
    clearIndexHtmlCacheForTest()
  })

  it('contains zero synchronous fs calls (*Sync) on the static HTTP serving module', async () => {
    const src = await readFile(join(import.meta.dirname, 'http-static.ts'), 'utf8')
    assert.doesNotMatch(src, /\b(?:statSync|readFileSync|existsSync|readdirSync|realpathSync)\b/)
  })

  it('serves index.html with async profile theme painting, weak ETag 304, hashed asset caching, and SPA fallback', async () => {
    const prevDataDir = process.env.BIU_DATA_DIR
    const base = await mkdtemp(join(tmpdir(), 'http-static-async-'))
    const dataDir = join(base, 'data')
    const publicDir = join(base, 'public')
    process.env.BIU_DATA_DIR = dataDir
    try {
      await mkdir(join(publicDir, 'assets'), { recursive: true })
      const profile = profilePath()
      await mkdir(join(profile, '..'), { recursive: true })
      await writeFile(profile, JSON.stringify({ theme: 'dark' }), 'utf8')
      await writeFile(
        join(publicDir, 'index.html'),
        '<!doctype html><html class="light" data-theme-source="static"><meta name="color-scheme" content="light"><body>app</body></html>',
        'utf8',
      )
      await writeFile(join(publicDir, 'assets', 'app-abc123.js'), 'console.log("ok")', 'utf8')

      // 1. Index HTML painted with dark theme asynchronously from profile.json
      const r1 = createFakeRes()
      await serveStatic(publicDir, createFakeReq(), '/', r1.res)
      assert.equal(r1.state.status, 200)
      assert.equal(r1.state.headers['cache-control'], 'no-cache')
      assert.match(r1.state.headers.etag ?? '', /^W\/"idx-.*-dark"$/)
      const html = r1.state.body.toString('utf8')
      assert.match(html, /class="dark"/)
      assert.match(html, /data-theme-source="server"/)
      assert.match(html, /content="dark"/)

      // 2. Conditional GET with matching ETag returns 304
      const r2 = createFakeRes()
      await serveStatic(publicDir, createFakeReq({ 'if-none-match': r1.state.headers.etag! }), '/agents/123', r2.res)
      assert.equal(r2.state.status, 304)
      assert.equal(r2.state.body.length, 0)

      // 3. Hashed asset gets immutable cache header
      const r3 = createFakeRes()
      await serveStatic(publicDir, createFakeReq(), '/assets/app-abc123.js', r3.res)
      assert.equal(r3.state.status, 200)
      assert.equal(r3.state.headers['cache-control'], 'public, max-age=31536000, immutable')

      // 4. Null-byte injection blocked with 400
      const r4 = createFakeRes()
      await serveStatic(publicDir, createFakeReq(), '/index.html\0.png', r4.res)
      assert.equal(r4.state.status, 400)

      // 5. Missing hashed asset returns 404 (not SPA fallback)
      const r5 = createFakeRes()
      await serveStatic(publicDir, createFakeReq(), '/assets/missing-xyz.js', r5.res)
      assert.equal(r5.state.status, 404)

      // 6. paintDocumentTheme synchronous helper remains compatible
      const painted = paintDocumentTheme('<html class="light" data-theme-source="static">')
      assert.match(painted, /class="dark" data-theme-source="server"/)
    } finally {
      clearIndexHtmlCacheForTest()
      if (prevDataDir === undefined) delete process.env.BIU_DATA_DIR
      else process.env.BIU_DATA_DIR = prevDataDir
      await rm(base, { recursive: true, force: true })
    }
  })
})
