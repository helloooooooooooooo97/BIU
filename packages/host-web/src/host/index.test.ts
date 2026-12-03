import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import * as tools from '@biu/host-tools'
import { runWithToolProgress } from '@biu/host-tools'
import * as systemPrompt from '@biu/host-agents/system-prompt'
import * as web from './index.ts'
import { extractPageImages, parseBingHtml, parseDuckDuckGoHtml, stripTags, unwrapBingHref, unwrapDuckHref, WebError, WebService } from './index.ts'
import { loadRaw, loadText, runCurl, WebConcurrencyLimiter } from './http.ts'
import { MAX_SEARCH_QUERIES } from './tools.ts'

const SAMPLE = `
<html><body>
  <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs">TypeScript <b>Handbook</b></a>
  <a class="result__snippet" href="#">Official docs for the language.</a>
  <a rel="nofollow" class="result__a" href="https://developer.mozilla.org/en-US/docs/Web">MDN Web Docs</a>
  <a class="result__snippet" href="#">Web platform reference.</a>
</body></html>
`

test('extracts og:image and img urls from a page', () => {
  const images = extractPageImages(
    `<html><meta property="og:image" content="https://cdn.example.com/a.png"><img src="/rel.jpg"></html>`,
    'https://news.example.com/post',
  )
  assert.deepEqual(images, ['https://cdn.example.com/a.png', 'https://news.example.com/rel.jpg'])
})

test('parses duckduckgo html results and unwraps uddg redirects', () => {
  const hits = parseDuckDuckGoHtml(SAMPLE)
  assert.equal(hits.length, 2)
  assert.equal(hits[0]?.title, 'TypeScript Handbook')
  assert.equal(hits[0]?.url, 'https://example.com/docs')
  assert.match(hits[0]?.snippet ?? '', /Official docs/)
  assert.equal(hits[1]?.url, 'https://developer.mozilla.org/en-US/docs/Web')
  assert.equal(
    unwrapDuckHref('https://duckduckgo.com/l/?uddg=https%3A%2F%2Ffoo.example%2Fa'),
    'https://foo.example/a',
  )
  assert.equal(stripTags('<p>Hi&nbsp;<b>there</b></p>'), 'Hi there')
})

test('parses Bing organic results and unwraps ck/a base64 urls', () => {
  const href =
    'https://www.bing.com/ck/a?!&&p=x&u=a1' + Buffer.from('https://zh.wikipedia.org/wiki/Jay').toString('base64')
  const html = `
    <ol id="b_results">
      <li class="b_algo"><h2><a href="${href}">嘉年华 演唱会</a></h2>
        <div class="b_caption"><p>2026 巡演城市</p></div></li>
    </ol>`
  const hits = parseBingHtml(html)
  assert.equal(hits[0]?.title, '嘉年华 演唱会')
  assert.equal(hits[0]?.url, 'https://zh.wikipedia.org/wiki/Jay')
  assert.equal(unwrapBingHref(href), 'https://zh.wikipedia.org/wiki/Jay')
})

test('web_search / web_fetch match Claude/DSH: query in, sources + fetch text out', async () => {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('www.bing.com/search')) throw new TypeError('fetch failed')
    if (url.includes('html.duckduckgo.com')) return new Response(SAMPLE, { status: 200 })
    if (url.includes('example.com/docs')) {
      return new Response(
        '<html><script>x</script><p>Hello docs</p><meta property="og:image" content="https://cdn.example.com/hero.png"><img src="/pic.jpg"></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      )
    }
    if (url.includes('cdn.example.com/hero.png') || url.endsWith('/pic.jpg')) {
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      })
    }
    if (url.includes('cdn.example.com/favicon.svg')) {
      return new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', {
        status: 200,
        headers: { 'content-type': 'image/png' },
      })
    }
    if (url.includes('example.com/missing')) {
      return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } })
    }
    return new Response('nope', { status: 404 })
  }) as typeof fetch

  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(web)
  try {
    const searched = (await ctx.tools.invoke('web_search', { queries: ['typescript handbook'] })) as {
      sources: Array<{ title: string; url: string }>
    }
    assert.ok(searched.sources.length >= 2)
    assert.equal(searched.sources[0]?.title, 'TypeScript Handbook')
    assert.match(ctx.systemPrompt.assemble(), /web_search/)
    assert.match(ctx.systemPrompt.assemble(), /file\.path/)

    const fetched = (await ctx.tools.invoke('web_fetch', { url: 'https://example.com/docs' })) as {
      text: string
      status: number
      images?: string[]
    }
    assert.equal(fetched.status, 200)
    assert.match(fetched.text, /Hello docs/)
    assert.doesNotMatch(fetched.text, /script/)
    assert.ok(fetched.images?.includes('https://cdn.example.com/hero.png'))
    assert.ok(fetched.images?.includes('https://example.com/pic.jpg'))

    const image = (await ctx.tools.invoke('web_fetch', { url: 'https://cdn.example.com/hero.png' })) as {
      file?: { path: string; mime: string; bytes: number }
      text: string
    }
    assert.equal(image.file?.mime, 'image/png')
    assert.ok((image.file?.bytes ?? 0) >= 4)
    assert.match(image.file?.path ?? '', /biu-web/)
    assert.match(image.text, /saved image/)

    const svg = (await ctx.tools.invoke('web_fetch', { url: 'https://cdn.example.com/favicon.svg' })) as {
      file?: { mime: string }
    }
    assert.equal(svg.file?.mime, 'image/svg+xml')

    const missing = (await ctx.tools.invoke('web_fetch', { url: 'https://example.com/missing' })) as { status: number }
    assert.equal(missing.status, 404)

    await assert.rejects(() => ctx.tools.invoke('web_fetch', { url: 'http://127.0.0.1/' }), /WEB_BLOCKED_URL|private/)
    await assert.rejects(() => ctx.tools.invoke('web_search', { queries: ['   '] }), /at least one non-empty/)
    const imagesOnly = (await ctx.tools.invoke('web_fetch', { url: 'https://example.com/docs', extract: 'images' })) as {
      text?: string
      images?: string[]
    }
    assert.equal(imagesOnly.text, undefined)
    const truncatedFetch = (await ctx.tools.invoke('web_fetch', { url: 'https://example.com/docs', max_chars: 3 })) as {
      text?: string
      truncated?: boolean
    }
    assert.equal(truncatedFetch.truncated, true)
    assert.match(truncatedFetch.text ?? '', /\[truncated/)

    const progress: string[] = []
    await runWithToolProgress((detail) => progress.push(detail), () =>
      ctx.tools.invoke('web_search', { queries: ['typescript handbook', 'mdn'] }),
    )
    assert.equal(progress.length, 2)
    assert.match(progress[0] ?? '', /TypeScript Handbook/)
    assert.match(progress[1] ?? '', /TypeScript Handbook/)
  } finally {
    globalThis.fetch = original
  }
})

test('ctx.web selects a single provider and errors when ambiguous', async () => {
  const ambiguous = new Context()
  const web = new WebService(ambiguous)
  web.registerSearchProvider({
    id: 'a',
    available: () => true,
    search: async () => ({ sources: [{ url: 'https://a.example' }], truncated: false }),
  })
  web.registerSearchProvider({
    id: 'b',
    available: () => true,
    search: async () => ({ sources: [{ url: 'https://b.example' }], truncated: false }),
  })
  await assert.rejects(() => web.search({ query: 'x' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_PROVIDER_AMBIGUOUS')
    return true
  })

  const picked = new Context()
  const one = new WebService(picked, { searchProvider: 'b' })
  one.registerSearchProvider({
    id: 'a',
    available: () => true,
    search: async () => ({ sources: [{ url: 'https://a.example' }], truncated: false }),
  })
  one.registerSearchProvider({
    id: 'b',
    available: () => true,
    search: async () => ({ sources: [{ url: 'https://b.example', title: 'B' }], truncated: false }),
  })
  const result = await one.search({ query: 'x', maxResults: 1 })
  assert.equal(result.sources[0]?.url, 'https://b.example')
})

test('WebConcurrencyLimiter caps concurrency, queue size, timeout, and abort', async () => {
  const limiter = new WebConcurrencyLimiter()
  let active = 0
  let peak = 0
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      const release = await limiter.acquire(2, undefined, { maxQueue: 10, queueTimeoutMs: 5000 })
      active += 1
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 15))
      active -= 1
      release()
    }),
  )
  assert.equal(peak, 2)
  assert.equal(limiter.activeCount, 0)

  const hold = await limiter.acquire(1)
  const queued = limiter.acquire(1, undefined, { maxQueue: 1, queueTimeoutMs: 5000 })
  await assert.rejects(() => limiter.acquire(1, undefined, { maxQueue: 1, queueTimeoutMs: 5000 }), /queue full/)
  hold()
  const releaseQueued = await queued
  await assert.rejects(() => limiter.acquire(1, undefined, { maxQueue: 4, queueTimeoutMs: 30 }), /timed out/)

  const ac = new AbortController()
  const abortedWait = limiter.acquire(1, ac.signal, { maxQueue: 4, queueTimeoutMs: 5000 })
  ac.abort()
  await assert.rejects(() => abortedWait, /aborted/)
  releaseQueued()
})

test('loadText and loadRaw enforce strict response size cap for Content-Length and streaming bodies', async () => {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('declared-huge')) {
      return new Response('small', { status: 200, headers: { 'content-length': '999999' } })
    }
    if (url.includes('stream-huge')) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(600))
          controller.enqueue(new Uint8Array(600))
          controller.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } })
    }
    return new Response('ok', { status: 200 })
  }) as typeof fetch

  try {
    await assert.rejects(() => loadText('https://example.com/declared-huge', { maxBytes: 1024 }), /response too large/)
    await assert.rejects(() => loadRaw('https://example.com/stream-huge', { maxBytes: 1024 }), /response too large/)
    const ok = await loadText('https://example.com/ok', { maxBytes: 1024 })
    assert.equal(ok, 'ok')
  } finally {
    globalThis.fetch = original
  }
})

test('runCurl escalates SIGTERM to SIGKILL on abort and enforces stdout byte cap', async () => {
  const signals: string[] = []
  const makeFakeChild = () => {
    const child = new EventEmitter() as unknown as ChildProcess & {
      stdout: PassThrough
      stderr: PassThrough
    }
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = ((sig?: NodeJS.Signals | number) => {
      signals.push(String(sig ?? 'SIGTERM'))
      if (sig === 'SIGKILL') {
        setTimeout(() => child.emit('close', null), 5)
      }
      return true
    }) as ChildProcess['kill']
    return child
  }

  const ac = new AbortController()
  let spawned = false
  const pending = runCurl(['https://example.com'], ac.signal, {
    killGraceMs: 25,
    spawnFn: () => {
      spawned = true
      return makeFakeChild()
    },
  })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(spawned, true)
  ac.abort()
  await assert.rejects(() => pending, /curl aborted/)
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'])

  const capSignals: string[] = []
  const capped = runCurl(['https://example.com'], undefined, {
    maxStdoutBytes: 100,
    killGraceMs: 20,
    spawnFn: () => {
      const child = new EventEmitter() as unknown as ChildProcess & {
        stdout: PassThrough
        stderr: PassThrough
      }
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.kill = ((sig?: NodeJS.Signals | number) => {
        capSignals.push(String(sig ?? 'SIGTERM'))
        setTimeout(() => child.emit('close', null), 5)
        return true
      }) as ChildProcess['kill']
      setTimeout(() => child.stdout.write(Buffer.alloc(150, 65)), 5)
      return child
    },
  })
  await assert.rejects(() => capped, /response too large/)
  assert.ok(capSignals.includes('SIGTERM'))
})

test('web_search caps queries array length to MAX_SEARCH_QUERIES', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(web)
  const seenQueries: string[] = []
  ctx.web.config.searchProvider = 'stub'
  ctx.web.registerSearchProvider({
    id: 'stub',
    available: () => true,
    search: async (req) => {
      seenQueries.push(req.query)
      return { sources: [{ url: `https://example.com/${req.query}`, title: req.query }], truncated: false }
    },
  })
  const many = Array.from({ length: 12 }, (_, i) => `q-${i + 1}`)
  await ctx.tools.invoke('web_search', { queries: many })
  assert.equal(seenQueries.length, MAX_SEARCH_QUERIES)
  assert.deepEqual(seenQueries, many.slice(0, MAX_SEARCH_QUERIES))
})
