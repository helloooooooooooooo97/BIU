import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import { hashedAssetName, hashedAssetRel } from '@biu/host-plugin-loader'
import { getBlobPort } from '@biu/host-plugin-loader/ports'
import * as s3Plugin from './s3-blob.ts'
import { createPresignedGetUrl, encodeRfc3986, signAwsV4Request } from './s3-blob.ts'

interface StoredObject {
  body: Buffer
  contentType: string
  etag: string
  lastModified: string
}

interface MockS3Options {
  bucket: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  listPageSize?: number
  failNextRequests?: Array<{ status: number; body?: string; retryAfter?: string }>
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest()
}

function verifySigV4Header(
  req: http.IncomingMessage,
  body: Buffer,
  opts: MockS3Options,
): { ok: boolean; reason?: string } {
  const auth = String(req.headers.authorization ?? '')
  const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([a-f0-9]{64})$/.exec(auth)
  if (!match) return { ok: false, reason: `malformed Authorization header: ${auth}` }
  const [, accessKey, dateStamp, region, signedHeadersRaw, providedSig] = match
  if (accessKey !== opts.accessKeyId || region !== opts.region) {
    return { ok: false, reason: 'credential accessKey/region mismatch' }
  }
  const parsedUrl = new URL(req.url ?? '/', `http://${req.headers.host}`)
  const canonicalQuery = [...parsedUrl.searchParams.entries()]
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')

  const signedHeaders = signedHeadersRaw!.split(';')
  const canonicalHeaders = signedHeaders
    .map((h) => `${h}:${String(req.headers[h] ?? '').trim().replace(/\s+/g, ' ')}\n`)
    .join('')
  const payloadHash = sha256Hex(body)
  if (req.headers['x-amz-content-sha256'] !== payloadHash) {
    return { ok: false, reason: 'x-amz-content-sha256 mismatch' }
  }
  const canonicalRequest = [
    (req.method ?? 'GET').toUpperCase(),
    parsedUrl.pathname,
    canonicalQuery,
    canonicalHeaders,
    signedHeadersRaw,
    payloadHash,
  ].join('\n')
  const amzDate = String(req.headers['x-amz-date'] ?? '')
  const scope = `${dateStamp}/${region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')
  const kDate = hmac(`AWS4${opts.secretAccessKey}`, dateStamp!)
  const kRegion = hmac(kDate, region!)
  const kService = hmac(kRegion, 's3')
  const kSigning = hmac(kService, 'aws4_request')
  const expectedSig = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex')
  if (expectedSig !== providedSig) {
    return { ok: false, reason: `signature mismatch: expected ${expectedSig} got ${providedSig}` }
  }
  return { ok: true }
}

function verifyPresignedQuery(
  req: http.IncomingMessage,
  opts: MockS3Options,
): { ok: boolean; reason?: string } {
  const parsedUrl = new URL(req.url ?? '/', `http://${req.headers.host}`)
  const sig = parsedUrl.searchParams.get('X-Amz-Signature')
  const cred = parsedUrl.searchParams.get('X-Amz-Credential')
  const amzDate = parsedUrl.searchParams.get('X-Amz-Date')
  const algo = parsedUrl.searchParams.get('X-Amz-Algorithm')
  const signedHeadersRaw = parsedUrl.searchParams.get('X-Amz-SignedHeaders')
  if (!sig || !cred || !amzDate || algo !== 'AWS4-HMAC-SHA256' || !signedHeadersRaw) {
    return { ok: false, reason: 'missing presign params' }
  }
  const [accessKey, dateStamp, region, service, terminator] = cred.split('/')
  if (accessKey !== opts.accessKeyId || region !== opts.region || service !== 's3' || terminator !== 'aws4_request') {
    return { ok: false, reason: 'invalid presign credential' }
  }
  const canonicalQuery = [...parsedUrl.searchParams.entries()]
    .filter(([k]) => k !== 'X-Amz-Signature')
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
  const signedHeaders = signedHeadersRaw.split(';')
  const canonicalHeaders = signedHeaders
    .map((h) => `${h}:${String(req.headers[h] ?? '').trim().replace(/\s+/g, ' ')}\n`)
    .join('')
  const canonicalRequest = [
    (req.method ?? 'GET').toUpperCase(),
    parsedUrl.pathname,
    canonicalQuery,
    canonicalHeaders,
    signedHeadersRaw,
    'UNSIGNED-PAYLOAD',
  ].join('\n')
  const scope = `${dateStamp}/${region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')
  const kDate = hmac(`AWS4${opts.secretAccessKey}`, dateStamp!)
  const kRegion = hmac(kDate, region!)
  const kService = hmac(kRegion, 's3')
  const kSigning = hmac(kService, 'aws4_request')
  const expectedSig = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex')
  if (expectedSig !== sig) {
    return { ok: false, reason: `presign mismatch: expected ${expectedSig} got ${sig}` }
  }
  return { ok: true }
}

async function startMockS3Server(opts: MockS3Options) {
  const objects = new Map<string, StoredObject>()
  const counts = { put: 0, get: 0, head: 0, delete: 0, list: 0, total: 0 }
  const faultQueue = [...(opts.failNextRequests ?? [])]

  const server = http.createServer(async (req, res) => {
    counts.total += 1
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    const body = Buffer.concat(chunks)

    if (faultQueue.length > 0) {
      const fault = faultQueue.shift()!
      if (fault.retryAfter) res.setHeader('Retry-After', fault.retryAfter)
      res.statusCode = fault.status
      res.end(fault.body ?? `<Error><Code>InjectedError</Code></Error>`)
      return
    }

    const parsedUrl = new URL(req.url ?? '/', `http://${req.headers.host}`)
    const isPresigned = parsedUrl.searchParams.has('X-Amz-Signature')
    const sigCheck = isPresigned ? verifyPresignedQuery(req, opts) : verifySigV4Header(req, body, opts)
    if (!sigCheck.ok) {
      res.statusCode = 403
      res.end(`<Error><Code>SignatureDoesNotMatch</Code><Message>${escapeXml(sigCheck.reason ?? '')}</Message></Error>`)
      return
    }

    const expectedBucketPrefix = `/${encodeRfc3986(opts.bucket)}`
    if (parsedUrl.pathname !== expectedBucketPrefix && !parsedUrl.pathname.startsWith(`${expectedBucketPrefix}/`)) {
      res.statusCode = 404
      res.end('<Error><Code>NoSuchBucket</Code></Error>')
      return
    }

    const encodedKey = parsedUrl.pathname.slice(expectedBucketPrefix.length).replace(/^\/+/, '')
    const key = encodedKey
      ? encodedKey.split('/').map((seg) => decodeURIComponent(seg)).join('/')
      : ''

    if (req.method === 'GET' && !key && parsedUrl.searchParams.get('list-type') === '2') {
      counts.list += 1
      const prefix = parsedUrl.searchParams.get('prefix') ?? ''
      const allMatching = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort()
      const pageSize = opts.listPageSize ?? 1000
      const startIndex = parsedUrl.searchParams.get('continuation-token')
        ? Number(parsedUrl.searchParams.get('continuation-token'))
        : 0
      const slice = allMatching.slice(startIndex, startIndex + pageSize)
      const isTruncated = startIndex + pageSize < allMatching.length
      const nextToken = isTruncated ? String(startIndex + pageSize) : ''
      const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<ListBucketResult>',
        `<Name>${escapeXml(opts.bucket)}</Name>`,
        `<IsTruncated>${isTruncated ? 'true' : 'false'}</IsTruncated>`,
        nextToken ? `<NextContinuationToken>${escapeXml(nextToken)}</NextContinuationToken>` : '',
        ...slice.map((k) => `<Contents><Key>${escapeXml(k)}</Key><Size>${objects.get(k)!.body.length}</Size></Contents>`),
        '</ListBucketResult>',
      ].join('')
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/xml')
      res.end(xml)
      return
    }

    if (req.method === 'PUT') {
      counts.put += 1
      const etag = sha256Hex(body)
      objects.set(key, {
        body,
        contentType: String(req.headers['content-type'] ?? 'application/octet-stream'),
        etag,
        lastModified: new Date().toUTCString(),
      })
      res.statusCode = 200
      res.setHeader('ETag', `"${etag}"`)
      res.end()
      return
    }

    if (req.method === 'HEAD') {
      counts.head += 1
      const entry = objects.get(key)
      if (!entry) {
        res.statusCode = 404
        res.end()
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Length', String(entry.body.length))
      res.setHeader('Content-Type', entry.contentType)
      res.setHeader('ETag', `"${entry.etag}"`)
      res.setHeader('Last-Modified', entry.lastModified)
      res.end()
      return
    }

    if (req.method === 'GET') {
      counts.get += 1
      const entry = objects.get(key)
      if (!entry) {
        res.statusCode = 404
        res.end('<Error><Code>NoSuchKey</Code></Error>')
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Length', String(entry.body.length))
      res.setHeader('Content-Type', entry.contentType)
      res.setHeader('ETag', `"${entry.etag}"`)
      res.end(entry.body)
      return
    }

    if (req.method === 'DELETE') {
      counts.delete += 1
      const existed = objects.delete(key)
      res.statusCode = existed ? 204 : 404
      res.end()
      return
    }

    res.statusCode = 405
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    endpoint: `http://127.0.0.1:${port}`,
    objects,
    counts,
    faultQueue,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

test('S3BlobDriver performs SigV4-verified CRUD, paginated ListObjectsV2, CAS dedup, and path traversal guards', async () => {
  const mock = await startMockS3Server({
    bucket: 'biu-assets',
    region: 'ap-southeast-1',
    accessKeyId: 'AKIA_TEST_KEY',
    secretAccessKey: 'SECRET_TEST_KEY_123456',
    listPageSize: 2,
  })
  cleanups.push(() => mock.close())

  const ctx = new Context()
  await ctx.plugin(s3Plugin, {
    bucket: 'biu-assets',
    endpoint: mock.endpoint,
    region: 'ap-southeast-1',
    accessKeyId: 'AKIA_TEST_KEY',
    secretAccessKey: 'SECRET_TEST_KEY_123456',
    prefix: 'tenant-a/',
    forcePathStyle: true,
  })
  cleanups.push(() => ctx.fiber.dispose())

  const blob = getBlobPort(ctx) as unknown as s3Plugin.S3BlobDriver
  assert.ok(blob)
  assert.equal(blob.driver, 's3')

  // CRUD with special characters (spaces, &, UTF-8)
  const meta = await blob.put('docs/hello & world.txt', 'hello s3', { contentType: 'text/plain' })
  assert.equal(meta.key, 'docs/hello & world.txt')
  assert.equal(meta.size, 8)
  assert.equal((await blob.get('docs/hello & world.txt'))?.toString('utf8'), 'hello s3')
  const head = await blob.head('docs/hello & world.txt')
  assert.ok(head)
  assert.equal(head.size, 8)
  assert.equal(head.contentType, 'text/plain')

  // Missing object returns null
  assert.equal(await blob.get('docs/missing.txt'), null)
  assert.equal(await blob.head('docs/missing.txt'), null)

  // Path traversal guard
  await assert.rejects(() => blob.get('../etc/passwd'), /invalid blob key/)
  await assert.rejects(() => blob.put('docs/../escape.txt', 'x'), /invalid blob key/)

  // Paginated ListObjectsV2 (listPageSize=2, 5 objects => 3 pages)
  await blob.put('docs/a.txt', '1')
  await blob.put('docs/b.txt', '2')
  await blob.put('docs/c.txt', '3')
  await blob.put('other/z.txt', '9')
  const listedDocs = await blob.list('docs/')
  assert.deepEqual(listedDocs, ['docs/a.txt', 'docs/b.txt', 'docs/c.txt', 'docs/hello & world.txt'])
  assert.ok(mock.counts.list >= 2, 'should paginate across multiple ListObjectsV2 pages')

  // CAS upload + HEAD deduplication (second putCas must NOT issue a PUT)
  const putsBeforeCas = mock.counts.put
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const cas1 = await blob.putCas(pngBytes, { ext: '.png' })
  assert.equal(cas1.name, hashedAssetName(pngBytes, 'shot.png'))
  assert.equal(mock.counts.put, putsBeforeCas + 1)
  const cas2 = await blob.putCas(new Uint8Array(pngBytes), { ext: '.png' })
  assert.equal(cas2.name, cas1.name)
  assert.equal(mock.counts.put, putsBeforeCas + 1, 'second putCas must deduplicate via HEAD')
  assert.deepEqual(await blob.getCas(cas1.name), pngBytes)
  assert.equal(await blob.getCas('../escape.png'), null)
  assert.equal(await blob.getCas('not-a-hash.png'), null)
  assert.ok(mock.objects.has(`tenant-a/${hashedAssetRel(cas1.name).replace(/\\/g, '/')}`))

  // Delete
  assert.equal(await blob.delete('docs/a.txt'), true)
  assert.equal(await blob.delete('docs/a.txt'), false)
  assert.equal(await blob.head('docs/a.txt'), null)
})

test('S3BlobDriver generates valid SigV4 presigned GET URLs, supports ticket & CDN URLs, and handles retries', async () => {
  const mock = await startMockS3Server({
    bucket: 'biu-presign',
    region: 'us-east-1',
    accessKeyId: 'AKIA_PRESIGN',
    secretAccessKey: 'SECRET_PRESIGN_XYZ',
  })
  cleanups.push(() => mock.close())

  const baseConfig: s3Plugin.S3BlobConfig = {
    bucket: 'biu-presign',
    endpoint: mock.endpoint,
    region: 'us-east-1',
    accessKeyId: 'AKIA_PRESIGN',
    secretAccessKey: 'SECRET_PRESIGN_XYZ',
    prefix: 'biu/',
    forcePathStyle: true,
    retryBaseDelayMs: 5,
  }

  // Default mode: /api/db/file/... signed ticket URL
  const ctxDefault = new Context()
  await ctxDefault.plugin(s3Plugin, baseConfig)
  cleanups.push(() => ctxDefault.fiber.dispose())
  const defaultBlob = getBlobPort(ctxDefault) as unknown as s3Plugin.S3BlobDriver

  const stored = await defaultBlob.putCas(Buffer.from('presigned-bytes'), { ext: '.txt' })
  const now = 1_700_000_000_000
  const ticket = defaultBlob.signAssetTicket({ accountId: 'u1', workspaceId: 'ws1', ttlMs: 60_000, now })
  const defaultUrl = defaultBlob.resolveDownloadUrl(stored.name, ticket)
  assert.ok(defaultUrl.startsWith(`/api/db/file/${encodeURIComponent(stored.name)}?`))
  const parsedDefault = new URL(`http://localhost${defaultUrl}`)
  assert.deepEqual(defaultBlob.verifyAssetTicket(parsedDefault.searchParams, now + 500), {
    accountId: 'u1',
    workspaceId: 'ws1',
  })
  assert.equal(defaultBlob.verifyAssetTicket(parsedDefault.searchParams, now + 60_001), null)

  // Standalone createPresignedGetUrl downloads directly from mock S3 with full SigV4 verification
  const casRelKey = hashedAssetRel(stored.name).replace(/\\/g, '/')
  const standaloneUrl = createPresignedGetUrl(casRelKey, 120, baseConfig)
  assert.match(standaloneUrl, /X-Amz-Algorithm=AWS4-HMAC-SHA256/)
  assert.match(standaloneUrl, /X-Amz-Expires=120/)
  assert.match(standaloneUrl, /X-Amz-Signature=[a-f0-9]{64}/)
  const dlRes = await fetch(standaloneUrl)
  assert.equal(dlRes.status, 200)
  assert.equal(await dlRes.text(), 'presigned-bytes')

  // Presign redirect mode: resolveDownloadUrl produces verifiable SigV4 presigned GET URL
  const ctxPresign = new Context()
  await ctxPresign.plugin(s3Plugin, { ...baseConfig, presignRedirect: true, presignTtlSec: 180 })
  cleanups.push(() => ctxPresign.fiber.dispose())
  const presignBlob = getBlobPort(ctxPresign) as unknown as s3Plugin.S3BlobDriver
  const presignedDownload = presignBlob.resolveDownloadUrl(stored.name, ticket)
  assert.match(presignedDownload, /X-Amz-Expires=180/)
  const presignedRes = await fetch(presignedDownload)
  assert.equal(presignedRes.status, 200)
  assert.equal(await presignedRes.text(), 'presigned-bytes')

  // Public CDN URL mode
  const ctxCdn = new Context()
  await ctxCdn.plugin(s3Plugin, { ...baseConfig, publicUrl: 'https://cdn.biu.example/' })
  cleanups.push(() => ctxCdn.fiber.dispose())
  const cdnBlob = getBlobPort(ctxCdn) as unknown as s3Plugin.S3BlobDriver
  assert.equal(cdnBlob.resolveDownloadUrl(stored.name), `https://cdn.biu.example/biu/${casRelKey}`)

  // Retry on transient 503 and 429 (2 retries -> 3rd attempt succeeds)
  mock.faultQueue.push({ status: 503 }, { status: 429 })
  const retriedMeta = await defaultBlob.put('retry/ok.txt', 'recovered')
  assert.equal(retriedMeta.size, 9)
  assert.equal((await defaultBlob.get('retry/ok.txt'))?.toString('utf8'), 'recovered')

  // Exhausted retries (3 consecutive 500s) throws cleanly
  mock.faultQueue.push({ status: 500 }, { status: 500 }, { status: 500 })
  await assert.rejects(() => defaultBlob.get('retry/ok.txt'), /HTTP 500/)

  // Non-retryable 403 fails immediately without retrying
  const totalBefore403 = mock.counts.total
  mock.faultQueue.push({ status: 403, body: '<Error><Code>AccessDenied</Code></Error>' })
  await assert.rejects(() => defaultBlob.get('retry/ok.txt'), /HTTP 403/)
  assert.equal(mock.counts.total, totalBefore403 + 1, '403 must not retry')
})

test('S3BlobDriver decodes XML entities in ListObjectsV2 responses and supports standalone signAwsV4Request', async () => {
  const mock = await startMockS3Server({
    bucket: 'biu-xml',
    region: 'us-east-1',
    accessKeyId: 'AKIA_XML',
    secretAccessKey: 'SECRET_XML_KEY',
    listPageSize: 1,
  })
  cleanups.push(() => mock.close())

  const cfg: s3Plugin.S3BlobConfig = {
    bucket: 'biu-xml',
    endpoint: mock.endpoint,
    region: 'us-east-1',
    accessKeyId: 'AKIA_XML',
    secretAccessKey: 'SECRET_XML_KEY',
    prefix: 'biu/',
    forcePathStyle: true,
  }
  const ctx = new Context()
  await ctx.plugin(s3Plugin, cfg)
  cleanups.push(() => ctx.fiber.dispose())

  const blob = getBlobPort(ctx) as unknown as s3Plugin.S3BlobDriver
  await blob.put('a & b.txt', '1')
  await blob.put("quote's.txt", '2')
  const listed = await blob.list()
  assert.deepEqual(listed, ['a & b.txt', "quote's.txt"])

  // Verify standalone signAwsV4Request via aws4 passes SigV4 verification against mock S3
  const signed = signAwsV4Request({
    config: s3Plugin.resolveS3Config(cfg),
    method: 'GET',
    objectKey: 'biu/a & b.txt',
  })
  const res = await fetch(signed.url, { method: 'GET', headers: signed.headers })
  assert.equal(res.status, 200)
  assert.equal(await res.text(), '1')

  // Verify custom fetchImpl injection works end-to-end through S3Client requestHandler
  let customFetchCalls = 0
  const ctxCustom = new Context()
  await ctxCustom.plugin(s3Plugin, {
    ...cfg,
    fetchImpl: async (input, init) => {
      customFetchCalls += 1
      return globalThis.fetch(input, init)
    },
  })
  cleanups.push(() => ctxCustom.fiber.dispose())
  const customBlob = getBlobPort(ctxCustom) as unknown as s3Plugin.S3BlobDriver
  await customBlob.put('via-custom-fetch.txt', 'hello fetch')
  assert.equal((await customBlob.get('via-custom-fetch.txt'))?.toString('utf8'), 'hello fetch')
  assert.ok(customFetchCalls >= 2)
})
