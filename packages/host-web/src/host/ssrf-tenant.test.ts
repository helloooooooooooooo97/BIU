import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { writeFileSync } from 'node:fs'
import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, test } from 'vitest'
import { runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { assertHttpUrl, assertSafeHttpUrl, httpFetchProvider, isPrivateIp, resolveSafeHttpUrl, webImageDir } from './http-fetch.ts'
import { buildCurlResolveArg, createPinnedLookup, loadRaw, pruneWebImageDir, WebConcurrencyLimiter } from './http.ts'
import { WebError } from './types.ts'

const originalOnline = process.env.BIU_ONLINE

afterEach(() => {
  if (originalOnline === undefined) delete process.env.BIU_ONLINE
  else process.env.BIU_ONLINE = originalOnline
})

test('isPrivateIp and assertHttpUrl block IPv6, IPv4-mapped IPv6, CGNAT, and internal hostnames', () => {
  const blockedIps = [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '64:ff9b::127.0.0.1',
    '::127.0.0.1',
    '::169.254.169.254',
    '::ffff:0:127.0.0.1',
    '::ffff:0:8.8.8.8',
    '2002:7f00:0001::1',
    '2002:a9fe:a9fe::1',
    '2002:0a00:0001::1',
    '2001:0000:4136:e378:8000:63bf:3fff:fdd2',
  ]
  for (const ip of blockedIps) {
    assert.equal(isPrivateIp(ip), true, `expected ${ip} to be private`)
  }

  const publicIps = ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '::ffff:8.8.8.8', '2002:0808:0808::1']
  for (const ip of publicIps) {
    assert.equal(isPrivateIp(ip), false, `expected ${ip} to be public`)
  }

  const blockedUrls = [
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/admin',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[fc00::1]/',
    'http://[fe80::1]/',
    'http://100.64.0.1/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://sub.localhost/',
  ]
  for (const url of blockedUrls) {
    assert.throws(() => assertHttpUrl(url), (err: unknown) => {
      assert.ok(err instanceof WebError)
      assert.equal(err.code, 'WEB_BLOCKED_URL')
      return true
    })
  }
})

test('assertSafeHttpUrl blocks DNS rebinding to private IPv4 and IPv6 addresses', async () => {
  await assert.rejects(
    () =>
      assertSafeHttpUrl('https://rebind.example.com/secret', async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]),
    (err: unknown) => err instanceof WebError && err.code === 'WEB_BLOCKED_URL',
  )

  await assert.rejects(
    () =>
      assertSafeHttpUrl('https://v6rebind.example.com/secret', async () => [
        { address: 'fc00::1', family: 6 },
      ]),
    (err: unknown) => err instanceof WebError && err.code === 'WEB_BLOCKED_URL',
  )

  const ok = await assertSafeHttpUrl('https://public.example.com/', async () => [
    { address: '93.184.216.34', family: 4 },
  ])
  assert.equal(ok.hostname, 'public.example.com')
})

test('httpFetchProvider re-validates 3xx redirect targets and blocks redirects to private hosts', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url === 'https://public.example.com/redir-local') {
      return new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      })
    }
    if (url === 'https://public.example.com/redir-v6') {
      return new Response(null, {
        status: 301,
        headers: { location: 'http://[::ffff:127.0.0.1]/secret' },
      })
    }
    if (url === 'https://public.example.com/redir-ok') {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://safe.example.com/final' },
      })
    }
    if (url === 'https://safe.example.com/final') {
      return new Response('<html><p>Safe target</p></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch

  try {
    const provider = httpFetchProvider({
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    })

    await assert.rejects(
      () => provider.fetch({ url: 'https://public.example.com/redir-local' }),
      (err: unknown) => err instanceof WebError && err.code === 'WEB_BLOCKED_URL',
    )

    await assert.rejects(
      () => provider.fetch({ url: 'https://public.example.com/redir-v6' }),
      (err: unknown) => err instanceof WebError && err.code === 'WEB_BLOCKED_URL',
    )

    const ok = await provider.fetch({ url: 'https://public.example.com/redir-ok' })
    assert.equal(ok.statusCode, 200)
    assert.match(ok.body.content, /Safe target/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('webImageDir isolates fetched images per workspace in cloud mode and fails closed without workspace', () => {
  process.env.BIU_ONLINE = '1'

  assert.throws(() => webImageDir(), /缺少工作区上下文/)

  const dirA = runWithRequestWorkspace('ws-tenant-a', () => webImageDir())
  const dirB = runWithRequestWorkspace('ws-tenant-b', () => webImageDir())
  assert.notEqual(dirA, dirB)
  assert.match(dirA, /workspaces\/ws-tenant-a$/)
  assert.match(dirB, /workspaces\/ws-tenant-b$/)
})

test('resolveSafeHttpUrl pins validated IP for curl (--resolve & --proto =http,https) and Node lookup to block DNS rebinding', async () => {
  const resolvedV4 = await resolveSafeHttpUrl('https://public.example.com/page', async () => [
    { address: '93.184.216.34', family: 4 },
  ])
  assert.equal(resolvedV4.hostname, 'public.example.com')
  assert.equal(resolvedV4.port, 443)
  assert.equal(resolvedV4.address, '93.184.216.34')
  assert.equal(buildCurlResolveArg(resolvedV4), 'public.example.com:443:93.184.216.34')

  const resolvedV6 = await resolveSafeHttpUrl('http://v6.example.com:8080/x', async () => [
    { address: '2606:4700:4700::1111', family: 6 },
  ])
  assert.equal(buildCurlResolveArg(resolvedV6), 'v6.example.com:8080:[2606:4700:4700::1111]')
  assert.equal(buildCurlResolveArg({ hostname: '93.184.216.34', port: 80, address: '93.184.216.34' }), null)

  // createPinnedLookup serves ONLY the pinned IP for the validated hostname and rejects mismatches
  const pinnedLookup = createPinnedLookup(resolvedV4)
  await new Promise<void>((resolve, reject) => {
    pinnedLookup('public.example.com', { all: false }, (err, address, family) => {
      if (err) return reject(err)
      assert.equal(address, '93.184.216.34')
      assert.equal(family, 4)
      resolve()
    })
  })
  await new Promise<void>((resolve) => {
    pinnedLookup('evil-rebind.example.com', { all: false }, (err) => {
      assert.ok(err instanceof WebError)
      assert.equal(err.code, 'WEB_BLOCKED_URL')
      resolve()
    })
  })

  // Exercise curl argv pinning across initial request + 302 redirect hop
  process.env.BIU_ONLINE = '0'
  const capturedArgvs: string[][] = []
  const raw = await loadRaw('https://public.example.com/start', {
    forceCurl: true,
    resolvedTarget: resolvedV4,
    validateUrl: async (nextUrl) =>
      resolveSafeHttpUrl(nextUrl, async (host) =>
        host === 'cdn.example.com' ? [{ address: '1.1.1.1', family: 4 }] : [{ address: '93.184.216.34', family: 4 }],
      ),
    spawnFn: (_cmd, argv) => {
      capturedArgvs.push([...argv])
      const proc = new EventEmitter() as ChildProcess
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      proc.stdout = stdout
      proc.stderr = stderr
      proc.kill = () => true
      const outIdx = argv.indexOf('-o')
      const outFile = outIdx >= 0 ? argv[outIdx + 1]! : ''
      queueMicrotask(() => {
        if (capturedArgvs.length === 1) {
          if (outFile) writeFileSync(outFile, '')
          stdout.end('302\ntext/html\nhttps://public.example.com/start\nhttps://cdn.example.com/final')
        } else {
          if (outFile) writeFileSync(outFile, '<html>pinned ok</html>')
          stdout.end('200\ntext/html\nhttps://cdn.example.com/final\n')
        }
        stderr.end()
        proc.emit('close', 0)
      })
      return proc
    },
  })

  assert.equal(raw.status, 200)
  assert.equal(raw.bytes.toString('utf8'), '<html>pinned ok</html>')
  assert.equal(capturedArgvs.length, 2)
  // First hop pins public.example.com:443:93.184.216.34 and locks --proto =http,https
  assert.equal(capturedArgvs[0]![capturedArgvs[0]!.indexOf('--proto') + 1], '=http,https')
  assert.equal(capturedArgvs[0]![capturedArgvs[0]!.indexOf('--proto-redir') + 1], '=http,https')
  assert.equal(capturedArgvs[0]![capturedArgvs[0]!.indexOf('--resolve') + 1], 'public.example.com:443:93.184.216.34')
  // Second hop pins cdn.example.com:443:1.1.1.1
  assert.equal(capturedArgvs[1]![capturedArgvs[1]!.indexOf('--proto') + 1], '=http,https')
  assert.equal(capturedArgvs[1]![capturedArgvs[1]!.indexOf('--resolve') + 1], 'cdn.example.com:443:1.1.1.1')
})

test('httpFetchProvider always runs SSRF DNS validation before serving cached results', async () => {
  const originalFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls += 1
    return new Response('<html><p>Public content</p></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    })
  }) as typeof fetch

  try {
    let resolvedIp = '93.184.216.34'
    let lookupCalls = 0
    const provider = httpFetchProvider({
      lookup: async () => {
        lookupCalls += 1
        return [{ address: resolvedIp, family: 4 }]
      },
    })

    // First fetch populates 60s cache while DNS resolves to a public IP
    const first = await provider.fetch({ url: 'https://rebind-cache.example.com/page' })
    assert.equal(first.statusCode, 200)
    assert.equal(fetchCalls, 1)
    assert.equal(lookupCalls, 1)

    // Second fetch while still public hits cache, but still runs DNS SSRF validation
    const second = await provider.fetch({ url: 'https://rebind-cache.example.com/page' })
    assert.equal(second.statusCode, 200)
    assert.equal(fetchCalls, 1)
    assert.equal(lookupCalls, 2)

    // If DNS rebinds to a private IP within the 60s cache window, SSRF check MUST block it
    resolvedIp = '127.0.0.1'
    await assert.rejects(
      () => provider.fetch({ url: 'https://rebind-cache.example.com/page' }),
      (err: unknown) => err instanceof WebError && err.code === 'WEB_BLOCKED_URL',
    )
    assert.equal(lookupCalls, 3)
    assert.equal(fetchCalls, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('pruneWebImageDir removes expired files and enforces total byte cap oldest-first', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'biu-web-prune-'))
  try {
    const now = Date.now()
    const expired = join(dir, 'expired.png')
    const older = join(dir, 'older.png')
    const newer = join(dir, 'newer.png')
    await writeFile(expired, Buffer.alloc(100))
    await writeFile(older, Buffer.alloc(200))
    await writeFile(newer, Buffer.alloc(200))
    await utimes(expired, (now - 10_000) / 1000, (now - 10_000) / 1000)
    await utimes(older, (now - 2_000) / 1000, (now - 2_000) / 1000)
    await utimes(newer, (now - 500) / 1000, (now - 500) / 1000)

    const res = await pruneWebImageDir(dir, { maxAgeMs: 5_000, maxTotalBytes: 250, now, force: true })
    assert.equal(res.removed, 2)
    assert.equal(res.remainingBytes, 200)
    assert.deepEqual(await readdir(dir), ['newer.png'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('WebConcurrencyLimiter enforces per-tenant concurrency cap without blocking other tenants', async () => {
  const limiter = new WebConcurrencyLimiter()
  const relA1 = await limiter.acquire(4, undefined, { tenantKey: 'tenant-a', tenantLimit: 1 })
  let tenantA2Acquired = false
  const waitA2 = limiter.acquire(4, undefined, { tenantKey: 'tenant-a', tenantLimit: 1 }).then((rel) => {
    tenantA2Acquired = true
    return rel
  })
  // Tenant B can still acquire immediately even while tenant A is queued at its cap
  const relB1 = await limiter.acquire(4, undefined, { tenantKey: 'tenant-b', tenantLimit: 1 })
  assert.equal(tenantA2Acquired, false)
  assert.equal(limiter.activeCount, 2)
  assert.equal(limiter.pendingCount, 1)

  relB1()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(tenantA2Acquired, false)

  relA1()
  const relA2 = await waitA2
  assert.equal(tenantA2Acquired, true)
  relA2()
  assert.equal(limiter.activeCount, 0)
  assert.equal(limiter.pendingCount, 0)
})
