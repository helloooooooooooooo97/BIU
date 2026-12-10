import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { describe, test } from 'vitest'
import { Context } from 'cordis'
import { ObservabilityService } from '@biu/host-observability'
import { extractHtmlContentAndImages } from './html.ts'
import { fetchPinnedOnce } from './http.ts'
import { assertHttpUrl, httpFetchProvider } from './http-fetch.ts'
import * as webPlugin from './index.ts'
import { WebError } from './types.ts'

describe('host-web stress, chaos, SSRF & observability hardening', () => {
  test('trailing-dot local/internal hostnames are blocked immediately by assertHttpUrl', () => {
    for (const url of [
      'http://localhost./',
      'https://sub.localhost./path',
      'http://printer.local./',
      'http://metadata.google.internal./computeMetadata/v1/',
    ]) {
      assert.throws(
        () => assertHttpUrl(url),
        (err: unknown) => err instanceof WebError && err.code === 'WEB_BLOCKED_URL',
        `expected ${url} to be blocked`,
      )
    }
  })

  test('fetchPinnedOnce fails fast when upstream resets TCP connection mid-response (never hangs)', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '10000' })
      res.write('partial')
      // Abruptly destroy socket mid-response
      setTimeout(() => res.socket?.destroy(), 20)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as { port: number }

    try {
      const t0 = performance.now()
      await assert.rejects(
        fetchPinnedOnce(
          `http://example.test:${addr.port}/mid-abort`,
          { hostname: 'example.test', port: addr.port, address: '127.0.0.1', family: 4 },
          { maxBytes: 1024 * 1024 },
        ),
        (err: unknown) => err instanceof Error,
      )
      const elapsedMs = performance.now() - t0
      assert.ok(elapsedMs < 1_000, `fetchPinnedOnce should fail fast on premature close, took ${elapsedMs.toFixed(1)}ms`)
    } finally {
      server.close()
    }
  })

  test('single-pass extractHtmlContentAndImages handles 430KB HTML and 2500-deep nested DOM without stalling or stack overflow', () => {
    const bigHtml =
      '<html><head><meta property="og:image" content="https://cdn.example.com/hero.png"/></head><body>' +
      '<div><p>Hello world paragraph text here</p><img src="/img/pic.webp"/></div>'.repeat(5000) +
      '</body></html>'

    const t0 = performance.now()
    const { content, images } = extractHtmlContentAndImages(bigHtml, 'https://example.com/page', { maxChars: 16_001 })
    const elapsedMs = performance.now() - t0

    assert.ok(content.length >= 16_000)
    assert.deepEqual(images, ['https://cdn.example.com/hero.png', 'https://example.com/img/pic.webp'])
    assert.ok(elapsedMs < 500, `single-pass HTML parse should stay fast, took ${elapsedMs.toFixed(1)}ms`)

    // Deeply nested DOM (2500 levels) must not throw RangeError: Maximum call stack size exceeded
    const deepHtml = '<div>'.repeat(2500) + 'deep leaf text' + '</div>'.repeat(2500)
    const deep = extractHtmlContentAndImages(deepHtml, 'https://example.com')
    assert.equal(deep.content, 'deep leaf text')
  })

  test('httpFetchProvider exposes cache & in-flight stats and host-web wires web.fetchCache to ObservabilityService', async () => {
    const provider = httpFetchProvider({
      loadRaw: async (url) => ({
        status: 200,
        url,
        type: 'text/html',
        bytes: Buffer.from('<html><body><p>cached hello</p></body></html>'),
      }),
    })

    const r1 = await provider.fetch({ url: 'https://example.com/doc' })
    assert.equal(r1.body.content, 'cached hello')
    assert.equal(provider.getCacheStats().misses, 1)
    assert.equal(provider.getCacheStats().size, 1)

    const r2 = await provider.fetch({ url: 'https://example.com/doc' })
    assert.equal(r2.body.content, 'cached hello')
    assert.equal(provider.getCacheStats().hits, 1)

    // Verify plugin wiring to ObservabilityService
    const ctx = new Context()
    const obs = new ObservabilityService(ctx, { autoInstallFetch: false })
    ctx.provide('tools' as never)
    ctx.set('tools' as never, { register: () => () => {} } as never)
    ctx.provide('systemPrompt' as never)
    ctx.set('systemPrompt' as never, { register: () => () => {} } as never)
    await ctx.plugin(webPlugin)
    try {
      const diag = obs.getDiagnostics('15m')
      assert.ok(diag.caches.some((c) => c.name === 'web.fetchCache'))
      const prom = await obs.renderPrometheusMetrics()
      assert.match(prom, /biu_web_inFlightSingleflight\s+0/)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
