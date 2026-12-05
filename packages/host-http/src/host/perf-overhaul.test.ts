/** @vitest-environment node */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { Context, Service } from 'cordis'
import { WebSocket } from 'ws'
import * as observabilityPlugin from '@biu/host-observability'
import { getObservabilityPort } from '@biu/host-plugin-loader/ports'
import * as http from './index.ts'
import { MAX_STATIC_COMPRESS_CACHE, getStaticCompressCacheStats } from './compress.ts'
import { clearIndexHtmlCacheForTest } from './http-static.ts'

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

describe('host-http performance overhaul', () => {
  it('routes via find-my-way with static precedence over :param and rebuilds on route disposal', async () => {
    const base = await mkdtemp(join(tmpdir(), 'http-radix-'))
    const ctx = new Context()
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    const fiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: base, sharePort: 0 })
    try {
      const port = await ready
      ctx.http.route('GET', '/api/approvals/:id', (r) => r.send(200, { matched: 'param', id: r.params.id }), {
        scope: 'public',
      })
      const disposeStatic = ctx.http.route(
        'GET',
        '/api/approvals/mode',
        (r) => r.send(200, { matched: 'static' }),
        { scope: 'public' },
      )

      // Static route beats parametric route regardless of registration order
      const r1 = await fetch(`http://127.0.0.1:${port}/api/approvals/mode`)
      assert.deepEqual(await r1.json(), { matched: 'static' })

      const r2 = await fetch(`http://127.0.0.1:${port}/api/approvals/item%2042`)
      assert.deepEqual(await r2.json(), { matched: 'param', id: 'item 42' })

      // Disposing static route rebuilds radix tree so /api/approvals/mode falls through to :id
      disposeStatic()
      const r3 = await fetch(`http://127.0.0.1:${port}/api/approvals/mode`)
      assert.deepEqual(await r3.json(), { matched: 'param', id: 'mode' })
    } finally {
      await fiber.dispose()
      await rm(base, { recursive: true, force: true })
    }
  })

  it('caches index.html in memory with weak ETag 304 and upgraded 512-entry LRU compress cache', async () => {
    clearIndexHtmlCacheForTest()
    const stats = getStaticCompressCacheStats()
    assert.equal(stats.maxSize, MAX_STATIC_COMPRESS_CACHE)
    assert.equal(MAX_STATIC_COMPRESS_CACHE, 512)

    const base = await mkdtemp(join(tmpdir(), 'http-index-cache-'))
    const indexPath = join(base, 'index.html')
    await writeFile(indexPath, `<!doctype html><html class="light"><body>${'hello '.repeat(300)}</body></html>`)
    const ctx = new Context()
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    const fiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: base, sharePort: 0 })
    try {
      const port = await ready
      const first = await rawGet(port, '/', { 'accept-encoding': 'br' })
      assert.equal(first.status, 200)
      assert.equal(first.headers['content-encoding'], 'br')
      const etag = String(first.headers.etag ?? '')
      assert.match(etag, /^W\/"idx-/)

      // Conditional GET with matching weak ETag returns 304 with empty body
      const cond = await rawGet(port, '/some/spa/route', { 'if-none-match': etag })
      assert.equal(cond.status, 304)
      assert.equal(cond.body.length, 0)
      assert.equal(cond.headers.etag, etag)
    } finally {
      clearIndexHtmlCacheForTest()
      await fiber.dispose()
      await rm(base, { recursive: true, force: true })
    }
  })

  it('deduplicates HostMetricsRegistry event-loop monitor and HTTP recording when ObservabilityService is mounted', async () => {
    const base = await mkdtemp(join(tmpdir(), 'http-obs-dedup-'))
    const ctx = new Context()
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    await ctx.plugin(observabilityPlugin)
    await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: base, sharePort: 0 })
    try {
      const port = await ready
      await new Promise((r) => setTimeout(r, 20))
      const httpSvc = ctx.get('http' as never) as unknown as http.HttpService
      const obs = getObservabilityPort(ctx)!

      assert.equal(httpSvc.getMetricsRegistry().isDelegated(), true)
      assert.equal(httpSvc.getMetricsRegistry().hasEventLoopMonitor(), false)

      httpSvc.route('GET', '/api/dedup-ping', (r) => r.send(200, { ok: true }), { scope: 'public' })
      await fetch(`http://127.0.0.1:${port}/api/dedup-ping`)

      const diag = obs.getDiagnostics('15m')
      const diagRoute = diag.http.routes.find((r) => r.pattern === '/api/dedup-ping')
      assert.equal(diagRoute?.count, 1)

      // /healthz/metrics still works via delegated snapshot
      const mRes = await fetch(`http://127.0.0.1:${port}/healthz/metrics`)
      assert.equal(mRes.status, 200)
      const mSnap = (await mRes.json()) as http.HostMetricsSnapshot
      assert.ok(mSnap.http.routes.some((r) => r.route === '/api/dedup-ping' && r.count === 1))
    } finally {
      await ctx.fiber.dispose()
      await rm(base, { recursive: true, force: true })
    }
  })

  it('replays missed authorized WS frames on /ws?afterSeq=N and emits sync/reset when out of window', async () => {
    const base = await mkdtemp(join(tmpdir(), 'http-ws-resume-'))
    const ctx = new Context()
    class FakeAccount extends Service {
      store = {
        accountByToken: (tok: string) => (tok === 'tok-a' ? { id: 'acc-a' } : tok === 'tok-b' ? { id: 'acc-b' } : null),
        activeWorkspaceId: () => 'ws-1',
        isMember: (_acc: string, wsId: string) => wsId === 'ws-1',
      }
      constructor(inner: Context) {
        super(inner, 'account')
      }
    }
    await ctx.plugin(FakeAccount)
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    const fiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: base, sharePort: 0 })
    try {
      const port = await ready
      const httpSvc = ctx.get('http' as never) as unknown as http.HttpService

      // Broadcast 3 events while disconnected: 2 workspace-wide, 1 scoped to acc-b only
      httpSvc.broadcast('database', { scope: 'records', path: '/pages/1' }, 'ws-1', '')
      httpSvc.broadcast('agent', { sessionId: 's-b', status: 'running' }, 'ws-1', 'acc-b')
      httpSvc.broadcast('database', { scope: 'records', path: '/pages/2' }, 'ws-1', '')

      // Connect acc-a with afterSeq=1 -> should get hello + seq=3 (must NOT leak acc-b's seq=2!)
      const replayed = await new Promise<Array<{ type: string; seq?: number; payload?: unknown }>>((resolve, reject) => {
        const received: Array<{ type: string; seq?: number; payload?: unknown }> = []
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?workspaceId=ws-1&afterSeq=1`, {
          headers: { Cookie: 'biu_account=tok-a' },
        })
        ws.on('message', (raw) => {
          received.push(JSON.parse(String(raw)) as { type: string; seq?: number; payload?: unknown })
          if (received.length >= 2) {
            ws.close()
            resolve(received)
          }
        })
        ws.on('error', reject)
        setTimeout(() => {
          ws.close()
          resolve(received)
        }, 300)
      })
      assert.equal(replayed[0]?.type, 'hello')
      assert.equal((replayed[0]?.payload as { seq?: number })?.seq, 3)
      assert.equal(replayed.length, 2)
      assert.equal(replayed[1]?.type, 'database')
      assert.equal(replayed[1]?.seq, 3)

      // Connect with afterSeq=999 (ahead of headSeq, e.g. server restarted) -> receives sync/reset
      const resetFrames = await new Promise<Array<{ type: string; payload?: unknown }>>((resolve, reject) => {
        const received: Array<{ type: string; payload?: unknown }> = []
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?workspaceId=ws-1&afterSeq=999`, {
          headers: { Cookie: 'biu_account=tok-a' },
        })
        ws.on('message', (raw) => {
          received.push(JSON.parse(String(raw)) as { type: string; payload?: unknown })
          if (received.length >= 2) {
            ws.close()
            resolve(received)
          }
        })
        ws.on('error', reject)
      })
      assert.equal(resetFrames[0]?.type, 'hello')
      assert.equal(resetFrames[1]?.type, 'sync/reset')
    } finally {
      await fiber.dispose()
      await rm(base, { recursive: true, force: true })
    }
  })
})
