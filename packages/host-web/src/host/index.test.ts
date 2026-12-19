import { EventEmitter } from 'node:events'
import { writeFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import * as tools from '@biu/host-tools'
import { runWithToolProgress } from '@biu/host-tools'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import * as web from './index.ts'
import { extractPageImages, parseBingHtml, parseDuckDuckGoHtml, stripTags, unwrapBingHref, unwrapDuckHref, WebError, WebService } from './index.ts'
import { loadRaw, loadText, runCurl, WebConcurrencyLimiter } from './http.ts'
import { httpFetchProvider } from './http-fetch.ts'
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

test('web_search accepts query string alias when queries is omitted and prefers queries when provided', async () => {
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
      return { sources: [{ url: `https://example.com/${encodeURIComponent(req.query)}`, title: req.query }], truncated: false }
    },
  })

  const schema = ctx.tools.schemas().find((item) => item.function.name === 'web_search')
  assert.match(schema?.function.description ?? '', /query/)
  assert.equal((schema?.function.parameters as { additionalProperties?: boolean }).additionalProperties, false)
  const props = (schema?.function.parameters as { properties?: Record<string, unknown> }).properties
  assert.ok(props && 'queries' in props && 'query' in props)

  const single = (await ctx.tools.invoke('web_search', { query: '  biu docs  ' })) as {
    sources: Array<{ title: string }>
  }
  assert.equal(single.sources[0]?.title, 'biu docs')
  assert.deepEqual(seenQueries, ['biu docs'])

  seenQueries.length = 0
  await ctx.tools.invoke('web_search', { queries: ['primary'], query: 'ignored' })
  assert.deepEqual(seenQueries, ['primary'])

  await assert.rejects(() => ctx.tools.invoke('web_search', {}), /queries \(or query\) must include at least one non-empty/)
  await assert.rejects(
    () => ctx.tools.invoke('web_search', { query: '   ' }),
    /queries \(or query\) must include at least one non-empty/,
  )
  await assert.rejects(
    () => ctx.tools.invoke('web_search', { queries: ['   '], query: 'fallback-not-used' }),
    /queries \(or query\) must include at least one non-empty/,
  )
  await assert.rejects(() => ctx.tools.invoke('web_search', { q: 'bad-key' }), /unknown argument/)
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

test('cheerio html parsing decodes full HTML5 entities, preserves block spacing, and handles real-world markup', () => {
  assert.equal(
    stripTags(
      '<html><head><style>.a{color:red}</style><script>const x = "<p>nope</p>"</script></head>' +
        '<body><!-- hidden comment --><noscript>nojs</noscript><template>tpl</template>' +
        '<p>First &mdash; &copy; 2026 &#x1F680;</p><p>Second<br><b>Type</b>Script &hellip;</p></body></html>',
    ),
    'First — © 2026 🚀 Second TypeScript …',
  )

  const nestedDdg = `
    <div class="results">
      <div class="result">
        <h2 class="result__title"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fx%3D1%26y%3D2">Alpha &amp; Beta</a></h2>
        <div class="result__snippet">Nested &ldquo;snippet&rdquo; text.</div>
      </div>
      <div class="result">
        <h2 class="result__title"><a class="result__a" href="https://example.com/no-snippet">No Snippet</a></h2>
      </div>
    </div>`
  const ddgHits = parseDuckDuckGoHtml(nestedDdg)
  assert.equal(ddgHits.length, 2)
  assert.equal(ddgHits[0]?.url, 'https://example.com/a?x=1&y=2')
  assert.equal(ddgHits[0]?.title, 'Alpha & Beta')
  assert.equal(ddgHits[0]?.snippet, 'Nested “snippet” text.')
  assert.equal(ddgHits[1]?.title, 'No Snippet')
  assert.equal(ddgHits[1]?.snippet, '')

  const bingWithExtraClass = `
    <ol id="b_results">
      <li class="b_algo b_vtl_deeplinks">
        <h2><a href='https://docs.example.com/guide?a=1&amp;b=2'>Guide &mdash; Intro</a></h2>
        <div class="b_caption"><p>Learn <strong>Cheerio</strong> &copy; 2026</p></div>
      </li>
    </ol>`
  const bingHits = parseBingHtml(bingWithExtraClass)
  assert.equal(bingHits.length, 1)
  assert.equal(bingHits[0]?.url, 'https://docs.example.com/guide?a=1&b=2')
  assert.equal(bingHits[0]?.title, 'Guide — Intro')
  assert.equal(bingHits[0]?.snippet, 'Learn Cheerio © 2026')

  const imgs = extractPageImages(
    `<html><head>
      <meta content="https://cdn.example.com/og.png?w=800&amp;h=600" property="og:image">
      <meta name="twitter:image" content="/tw.webp">
    </head><body>
      <img src="data:image/png;base64,AAAA">
      <img src='/a.jpg?x=1&amp;y=2'>
      <img src="https://cdn.example.com/og.png?w=800&amp;h=600">
    </body></html>`,
    'https://site.example.com/blog/post',
    3,
  )
  assert.deepEqual(imgs, [
    'https://cdn.example.com/og.png?w=800&h=600',
    'https://site.example.com/tw.webp',
    'https://site.example.com/a.jpg?x=1&y=2',
  ])
})

test('loadText and loadRaw pass --compressed to curl', async () => {
  const capturedArgvs: string[][] = []
  const makeSpawn = (handler: (argv: string[], stdout: PassThrough, stderr: PassThrough, proc: ChildProcess) => void) => {
    return (_cmd: string, argv: string[]) => {
      capturedArgvs.push([...argv])
      const proc = new EventEmitter() as ChildProcess
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      proc.stdout = stdout
      proc.stderr = stderr
      proc.kill = () => true
      queueMicrotask(() => handler(argv, stdout, stderr, proc))
      return proc
    }
  }

  const text = await loadText('https://example.com/compressed-text', {
    forceCurl: true,
    spawnFn: makeSpawn((_argv, stdout, stderr, proc) => {
      stdout.end('hello compressed text')
      stderr.end()
      proc.emit('close', 0)
    }),
  })
  assert.equal(text, 'hello compressed text')
  assert.ok(capturedArgvs[0]?.includes('--compressed'))

  const raw = await loadRaw('https://example.com/compressed-raw', {
    forceCurl: true,
    spawnFn: makeSpawn((argv, stdout, stderr, proc) => {
      const outIdx = argv.indexOf('-o')
      const outFile = outIdx >= 0 ? argv[outIdx + 1]! : ''
      if (outFile) writeFileSync(outFile, '<html><body>compressed html</body></html>')
      stdout.end('200\ntext/html; charset=utf-8\nhttps://example.com/compressed-raw\n')
      stderr.end()
      proc.emit('close', 0)
    }),
  })
  assert.equal(raw.status, 200)
  assert.equal(raw.bytes.toString('utf8'), '<html><body>compressed html</body></html>')
  assert.ok(capturedArgvs[1]?.includes('--compressed'))
})

test('loadRaw returns partial HTML with truncated:true on curl exit 28 (>=8KB) and rejects small/image/binary timeouts', async () => {
  const makeTimeoutSpawn = (payload: Buffer | string) => (_cmd: string, argv: string[]) => {
    const proc = new EventEmitter() as ChildProcess
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    proc.stdout = stdout
    proc.stderr = stderr
    proc.kill = () => true
    const outIdx = argv.indexOf('-o')
    const outFile = outIdx >= 0 ? argv[outIdx + 1]! : ''
    queueMicrotask(() => {
      if (outFile) writeFileSync(outFile, payload)
      stderr.end('curl: (28) Operation timed out after 20001 milliseconds')
      stdout.end()
      proc.emit('close', 28)
    })
    return proc
  }

  // >= 8192 bytes of HTML on exit 28 -> graceful partial fallback with truncated: true
  const partialHtml = `<!doctype html><html><body><p>${'Hello partial docs '.repeat(500)}</p>`
  assert.ok(Buffer.byteLength(partialHtml) >= 8192)
  const partial = await loadRaw('https://example.com/slow-docs', {
    forceCurl: true,
    spawnFn: makeTimeoutSpawn(partialHtml),
  })
  assert.equal(partial.status, 200)
  assert.equal(partial.url, 'https://example.com/slow-docs')
  assert.equal(partial.type, 'text/html; charset=utf-8')
  assert.equal(partial.truncated, true)
  assert.equal(partial.bytes.toString('utf8'), partialHtml)

  // Propagate raw.truncated into WebFetchResult.truncated even when extracted text <= MAX_CHARS
  const provider = httpFetchProvider({
    loadRaw: async (url, init) => loadRaw(url, { ...init, forceCurl: true, spawnFn: makeTimeoutSpawn(partialHtml) }),
  })
  const fetched = await provider.fetch({ url: 'https://example.com/slow-docs' })
  assert.equal(fetched.statusCode, 200)
  assert.equal(fetched.truncated, true)
  assert.match(fetched.body.content, /Hello partial docs/)

  // < 8192 bytes HTML on exit 28 -> still rejects
  const tinyHtml = '<html><body>too small</body></html>'
  await assert.rejects(
    () => loadRaw('https://example.com/tiny-timeout', { forceCurl: true, spawnFn: makeTimeoutSpawn(tinyHtml) }),
    /curl exited 28/,
  )

  // Image URL timeout (>= 8192 bytes) -> still rejects
  await assert.rejects(
    () => loadRaw('https://cdn.example.com/photo.png', { forceCurl: true, spawnFn: makeTimeoutSpawn(partialHtml) }),
    /curl exited 28/,
  )

  // Non-image URL whose bytes sniff as PNG (>= 8192 bytes) -> still rejects
  const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(9000, 0x41)])
  await assert.rejects(
    () => loadRaw('https://example.com/dynamic-image', { forceCurl: true, spawnFn: makeTimeoutSpawn(fakePng) }),
    /curl exited 28/,
  )

  // Binary payload containing NUL bytes in first 1024 bytes (>= 8192 bytes) -> still rejects
  const binaryWithNul = Buffer.alloc(9000, 0x41)
  binaryWithNul[512] = 0x00
  await assert.rejects(
    () => loadRaw('https://example.com/binary-blob', { forceCurl: true, spawnFn: makeTimeoutSpawn(binaryWithNul) }),
    /curl exited 28/,
  )
})

test('httpFetchProvider singleflights concurrent requests, isolates caller aborts, and caches 200 text/HTML with 60s LRU TTL', async () => {
  const originalFetch = globalThis.fetch
  const counts = new Map<string, number>()
  const gates = new Map<string, { promise: Promise<void>; release: () => void }>()
  const makeGate = (url: string) => {
    let release!: () => void
    const promise = new Promise<void>((r) => {
      release = r
    })
    gates.set(url, { promise, release })
    return { promise, release }
  }

  let abortSeenCount = 0
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    counts.set(url, (counts.get(url) ?? 0) + 1)
    const gate = gates.get(url)
    if (gate) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          abortSeenCount += 1
          reject(new DOMException('aborted', 'AbortError'))
        }
        if (init?.signal?.aborted) return onAbort()
        init?.signal?.addEventListener('abort', onAbort, { once: true })
        void gate.promise.then(() => {
          init?.signal?.removeEventListener('abort', onAbort)
          resolve()
        })
      })
    }
    if (url.includes('/not-found')) {
      return new Response('missing', { status: 404, headers: { 'content-type': 'text/plain' } })
    }
    if (url.includes('/img.png') || url.includes('/dynamic-img')) {
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      })
    }
    return new Response(`<html><p>Body for ${url} #${counts.get(url)}</p></html>`, {
      status: 200,
      headers: { 'content-type': 'text/html' },
    })
  }) as typeof fetch

  try {
    let clock = 1_000_000
    const provider = httpFetchProvider({
      now: () => clock,
      cacheTtlMs: 60_000,
      cacheMaxEntries: 2,
    })

    // 1. Singleflight deduplicates concurrent fetches (including normalized #hash)
    const sharedGate = makeGate('https://example.com/shared')
    const p1 = provider.fetch({ url: 'https://example.com/shared' })
    const p2 = provider.fetch({ url: 'https://example.com/shared#intro' })
    const p3 = provider.fetch({ url: 'HTTPS://EXAMPLE.COM/shared' })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(counts.get('https://example.com/shared'), 1)
    sharedGate.release()
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    assert.equal(r1.statusCode, 200)
    assert.equal(r1.body.content, r2.body.content)
    assert.equal(r1.body.content, r3.body.content)
    assert.equal(counts.get('https://example.com/shared'), 1)

    // 2. 60s TTL cache hit before expiry, miss after expiry
    clock += 59_999
    const cachedHit = await provider.fetch({ url: 'https://example.com/shared' })
    assert.equal(cachedHit.body.content, r1.body.content)
    assert.equal(counts.get('https://example.com/shared'), 1)

    // Already-aborted caller must NOT receive cached entry
    const preAborted = new AbortController()
    preAborted.abort()
    await assert.rejects(
      () => provider.fetch({ url: 'https://example.com/shared' }, preAborted.signal),
      (err: unknown) => err instanceof WebError && err.code === 'WEB_ABORTED',
    )

    // Separate provider instance has an isolated cache
    const otherProvider = httpFetchProvider({ now: () => clock })
    await otherProvider.fetch({ url: 'https://example.com/shared' })
    assert.equal(counts.get('https://example.com/shared'), 2)

    // After 60s TTL expires on original provider -> refetches
    gates.delete('https://example.com/shared')
    clock += 2
    await provider.fetch({ url: 'https://example.com/shared' })
    assert.equal(counts.get('https://example.com/shared'), 3)

    // 3. One caller aborting does NOT cancel another concurrent caller's shared fetch
    const isoGate = makeGate('https://example.com/iso')
    const acA = new AbortController()
    const acB = new AbortController()
    const reqA = provider.fetch({ url: 'https://example.com/iso' }, acA.signal)
    const reqB = provider.fetch({ url: 'https://example.com/iso' }, acB.signal)
    await new Promise((r) => setTimeout(r, 10))
    acA.abort()
    await assert.rejects(
      () => reqA,
      (err: unknown) => err instanceof WebError && err.code === 'WEB_ABORTED',
    )
    assert.equal(abortSeenCount, 0)
    isoGate.release()
    const resB = await reqB
    assert.equal(resB.statusCode, 200)
    assert.equal(counts.get('https://example.com/iso'), 1)

    // 4. If the sole caller aborts, underlying fetch IS cancelled and not cached
    const soloGate = makeGate('https://example.com/solo-abort')
    const acSolo = new AbortController()
    const reqSolo = provider.fetch({ url: 'https://example.com/solo-abort' }, acSolo.signal)
    await new Promise((r) => setTimeout(r, 10))
    acSolo.abort()
    await assert.rejects(
      () => reqSolo,
      (err: unknown) => err instanceof WebError && err.code === 'WEB_ABORTED',
    )
    assert.equal(abortSeenCount, 1)
    soloGate.release()
    gates.delete('https://example.com/solo-abort')
    await provider.fetch({ url: 'https://example.com/solo-abort' })
    assert.equal(counts.get('https://example.com/solo-abort'), 2)

    // 5. LRU eviction (cacheMaxEntries = 2)
    const lruProvider = httpFetchProvider({ now: () => clock, cacheTtlMs: 60_000, cacheMaxEntries: 2 })
    await lruProvider.fetch({ url: 'https://example.com/lru-a' })
    await lruProvider.fetch({ url: 'https://example.com/lru-b' })
    // Touch lru-a so lru-b becomes least recently used
    await lruProvider.fetch({ url: 'https://example.com/lru-a' })
    await lruProvider.fetch({ url: 'https://example.com/lru-c' })
    // lru-a should still be cached, lru-b should have been evicted
    await lruProvider.fetch({ url: 'https://example.com/lru-a' })
    await lruProvider.fetch({ url: 'https://example.com/lru-b' })
    assert.equal(counts.get('https://example.com/lru-a'), 1)
    assert.equal(counts.get('https://example.com/lru-b'), 2)
    assert.equal(counts.get('https://example.com/lru-c'), 1)

    // 6. Never cache non-200 or image/file responses
    await lruProvider.fetch({ url: 'https://example.com/not-found' })
    await lruProvider.fetch({ url: 'https://example.com/not-found' })
    assert.equal(counts.get('https://example.com/not-found'), 2)

    await lruProvider.fetch({ url: 'https://example.com/img.png' })
    await lruProvider.fetch({ url: 'https://example.com/img.png' })
    assert.equal(counts.get('https://example.com/img.png'), 2)

    await lruProvider.fetch({ url: 'https://example.com/dynamic-img' })
    await lruProvider.fetch({ url: 'https://example.com/dynamic-img' })
    assert.equal(counts.get('https://example.com/dynamic-img'), 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('web.access prompt section renders English guidance in en-US locale', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(web)
  const zh = ctx.systemPrompt.assemble(undefined, { locale: 'zh-CN' })
  assert.match(zh, /网上资料用 web_search/)
  const en = ctx.systemPrompt.assemble(undefined, { locale: 'en-US' })
  assert.match(en, /Use web_search to look up online information/)
  assert.match(en, /db_media write from=<path>/)
  assert.doesNotMatch(en, /[\u4e00-\u9fff]/)
})
