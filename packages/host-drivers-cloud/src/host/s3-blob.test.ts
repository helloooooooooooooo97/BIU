import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, test } from 'vitest'
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3'
import { Context } from 'cordis'
import { hashedAssetName, hashedAssetRel } from '@biu/host-storage/cas'
import { getBlobPort } from '@biu/host-runtime/ports'
import * as s3Plugin from './s3-blob.ts'

interface StoredObject {
  body: Buffer
  contentType: string
  etag: string
  lastModified: Date
}

function makeS3HttpError(status: number, code: string): Error {
  const err = new Error(code) as Error & { name: string; $metadata: { httpStatusCode: number } }
  err.name = code
  err.$metadata = { httpStatusCode: status }
  return err
}

function createMockS3Client(opts: { listPageSize?: number } = {}) {
  const objects = new Map<string, StoredObject>()
  const counts = { put: 0, get: 0, head: 0, delete: 0, list: 0 }
  let nextError: Error | null = null

  const client = {
    async send(command: unknown) {
      if (nextError) {
        const err = nextError
        nextError = null
        throw err
      }
      if (command instanceof PutObjectCommand) {
        counts.put += 1
        const key = command.input.Key!
        const raw = command.input.Body
        const body = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array)
        const etag = createHash('sha256').update(body).digest('hex')
        objects.set(key, {
          body,
          contentType: command.input.ContentType ?? 'application/octet-stream',
          etag,
          lastModified: new Date(),
        })
        return { ETag: `"${etag}"` }
      }
      if (command instanceof GetObjectCommand) {
        counts.get += 1
        const entry = objects.get(command.input.Key!)
        if (!entry) throw makeS3HttpError(404, 'NoSuchKey')
        return {
          Body: { transformToByteArray: async () => new Uint8Array(entry.body) },
          ContentType: entry.contentType,
          ETag: `"${entry.etag}"`,
        }
      }
      if (command instanceof HeadObjectCommand) {
        counts.head += 1
        const entry = objects.get(command.input.Key!)
        if (!entry) throw makeS3HttpError(404, 'NotFound')
        return {
          ContentLength: entry.body.length,
          ContentType: entry.contentType,
          ETag: `"${entry.etag}"`,
          LastModified: entry.lastModified,
        }
      }
      if (command instanceof DeleteObjectCommand) {
        counts.delete += 1
        if (!objects.delete(command.input.Key!)) throw makeS3HttpError(404, 'NoSuchKey')
        return {}
      }
      if (command instanceof ListObjectsV2Command) {
        counts.list += 1
        const prefix = command.input.Prefix ?? ''
        const matching = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort()
        const pageSize = opts.listPageSize ?? 1000
        const start = command.input.ContinuationToken ? Number(command.input.ContinuationToken) : 0
        const slice = matching.slice(start, start + pageSize)
        const isTruncated = start + pageSize < matching.length
        return {
          Contents: slice.map((Key) => ({ Key, Size: objects.get(Key)!.body.length })),
          IsTruncated: isTruncated,
          ...(isTruncated ? { NextContinuationToken: String(start + pageSize) } : {}),
        }
      }
      throw new Error(`Unexpected S3 command: ${String(command)}`)
    },
    destroy() {},
  }

  return {
    client: client as unknown as S3Client,
    objects,
    counts,
    failNext(err: Error) {
      nextError = err
    },
  }
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

test('S3BlobDriver performs CRUD, paginated list, CAS deduplication, and path traversal guards', async () => {
  const mock = createMockS3Client({ listPageSize: 2 })
  const ctx = new Context()
  await ctx.plugin(s3Plugin, {
    bucket: 'biu-assets',
    region: 'ap-southeast-1',
    prefix: 'tenant-a/',
    client: mock.client,
  })
  cleanups.push(() => ctx.fiber.dispose())

  const blob = getBlobPort(ctx) as unknown as s3Plugin.S3BlobDriver
  assert.equal(blob.driver, 's3')
  assert.equal(blob.isDistributed, true)

  // CRUD with special characters
  const meta = await blob.put('docs/hello & world.txt', 'hello s3', { contentType: 'text/plain' })
  assert.equal(meta.key, 'docs/hello & world.txt')
  assert.equal(meta.size, 8)
  assert.equal((await blob.get('docs/hello & world.txt'))?.toString('utf8'), 'hello s3')
  const head = await blob.head('docs/hello & world.txt')
  assert.equal(head?.size, 8)
  assert.equal(head?.contentType, 'text/plain')

  // Missing object returns null
  assert.equal(await blob.get('docs/missing.txt'), null)
  assert.equal(await blob.head('docs/missing.txt'), null)

  // Path traversal guards
  await assert.rejects(() => blob.get('../etc/passwd'), /invalid blob key/)
  await assert.rejects(() => blob.put('docs/../escape.txt', 'x'), /invalid blob key/)

  // Paginated ListObjectsV2
  await blob.put('docs/a.txt', '1')
  await blob.put('docs/b.txt', '2')
  await blob.put('docs/c.txt', '3')
  await blob.put('other/z.txt', '9')
  assert.deepEqual(await blob.list('docs/'), ['docs/a.txt', 'docs/b.txt', 'docs/c.txt', 'docs/hello & world.txt'])
  assert.ok(mock.counts.list >= 2)

  // CAS upload + HEAD deduplication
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
  assert.ok(mock.objects.has(`tenant-a/hash/${hashedAssetRel(cas1.name).replace(/\\/g, '/')}`))

  // Legacy unprefixed CAS key remains readable via getCas fallback
  const legacyBytes = Buffer.from('legacy-unprefixed-cas')
  const legacyName = hashedAssetName(legacyBytes, 'legacy.txt')
  await blob.put(hashedAssetRel(legacyName).replace(/\\/g, '/'), legacyBytes)
  assert.deepEqual(await blob.getCas(legacyName), legacyBytes)

  // Delete + error formatting
  assert.equal(await blob.delete('docs/a.txt'), true)
  assert.equal(await blob.delete('docs/a.txt'), false)
  mock.failNext(makeS3HttpError(403, 'AccessDenied'))
  await assert.rejects(() => blob.get('docs/b.txt'), /HTTP 403/)
})

test('S3BlobDriver supports ticket signing, presigned GET URLs, CDN URLs, and config validation', async () => {
  const mock = createMockS3Client()
  const baseConfig: s3Plugin.S3BlobConfig = {
    bucket: 'biu-presign',
    endpoint: 'https://s3.internal.test',
    region: 'us-east-1',
    accessKeyId: 'AKIA_PRESIGN',
    secretAccessKey: 'SECRET_PRESIGN_XYZ',
    prefix: 'biu/',
    forcePathStyle: true,
    client: mock.client,
  }

  // Default mode: /api/db/file/... signed ticket URL
  const ctxDefault = new Context()
  await ctxDefault.plugin(s3Plugin, baseConfig)
  cleanups.push(() => ctxDefault.fiber.dispose())
  const defaultBlob = getBlobPort(ctxDefault) as unknown as s3Plugin.S3BlobDriver

  const stored = await defaultBlob.putCas(Buffer.from('presigned-bytes'), { ext: '.txt' })
  const casRelKey = hashedAssetRel(stored.name).replace(/\\/g, '/')
  const now = 1_700_000_000_000
  const ticket = defaultBlob.signAssetTicket({ accountId: 'u1', workspaceId: 'ws1', ttlMs: 60_000, now })
  const defaultUrl = defaultBlob.resolveDownloadUrl(stored.name, ticket)
  assert.ok(defaultUrl.startsWith(`/api/db/file/${encodeURIComponent(stored.name)}?`))
  const parsed = new URL(`http://localhost${defaultUrl}`)
  assert.deepEqual(defaultBlob.verifyAssetTicket(parsed.searchParams, now + 500), {
    accountId: 'u1',
    workspaceId: 'ws1',
  })
  assert.equal(defaultBlob.verifyAssetTicket(parsed.searchParams, now + 60_001), null)

  // Presign redirect mode produces a SigV4 query-signed URL
  const ctxPresign = new Context()
  await ctxPresign.plugin(s3Plugin, { ...baseConfig, presignRedirect: true, presignTtlSec: 180 })
  cleanups.push(() => ctxPresign.fiber.dispose())
  const presignBlob = getBlobPort(ctxPresign) as unknown as s3Plugin.S3BlobDriver
  const presignedUrl = presignBlob.resolveDownloadUrl(stored.name, ticket)
  assert.match(presignedUrl, /^https:\/\/s3\.internal\.test\/biu-presign\/biu\/hash\//)
  assert.ok(presignedUrl.includes(`/biu/hash/${casRelKey}`))
  assert.match(presignedUrl, /X-Amz-Algorithm=AWS4-HMAC-SHA256/)
  assert.match(presignedUrl, /X-Amz-Expires=180/)
  assert.match(presignedUrl, /X-Amz-Signature=[a-f0-9]{64}/)

  const presignedNamedUrl = presignBlob.resolveDownloadUrl('board.excalidraw', ticket)
  assert.ok(presignedNamedUrl.includes('/biu/name/board.excalidraw'))

  // Public CDN URL mode
  const ctxCdn = new Context()
  await ctxCdn.plugin(s3Plugin, { ...baseConfig, publicUrl: 'https://cdn.biu.example/' })
  cleanups.push(() => ctxCdn.fiber.dispose())
  const cdnBlob = getBlobPort(ctxCdn) as unknown as s3Plugin.S3BlobDriver
  assert.equal(cdnBlob.resolveDownloadUrl(stored.name), `https://cdn.biu.example/biu/hash/${casRelKey}`)
  assert.equal(cdnBlob.resolveDownloadUrl('board.excalidraw'), 'https://cdn.biu.example/biu/name/board.excalidraw')

  // Config validation
  assert.throws(() => s3Plugin.resolveS3Config({}, {}), /BIU_S3_BUCKET is required/)
  assert.throws(() => s3Plugin.resolveS3Config({ bucket: 'b', prefix: '../bad' }, {}), /invalid S3 prefix/)

  // Fail-fast in cloud non-test mode when BIU_ASSET_SIGN_SECRET is unset
  const prevOnline = process.env.BIU_ONLINE
  try {
    process.env.BIU_ONLINE = '1'
    assert.throws(
      () => s3Plugin.resolveS3Config({ bucket: 'b' }, {}),
      /BIU_ASSET_SIGN_SECRET is required in cloud mode/,
    )
    assert.throws(
      () => s3Plugin.assertS3AssetSignSecretConfigured({}, { hostMode: 'cloud' }),
      /BIU_ASSET_SIGN_SECRET is required in cloud mode/,
    )
    assert.doesNotThrow(() => s3Plugin.resolveS3Config({ bucket: 'b' }, { BIU_ASSET_SIGN_SECRET: 's3cr3t' }))
    assert.doesNotThrow(() => s3Plugin.resolveS3Config({ bucket: 'b' }, { VITEST: 'true' }))

    process.env.BIU_ONLINE = '0'
    assert.doesNotThrow(() => s3Plugin.resolveS3Config({ bucket: 'b' }, {}))
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
  }
})

test('S3BlobDriver ignores pod-local rootDir and isolates logical namespaces cleanly across multi-pod replicas', async () => {
  const mock = createMockS3Client()
  const ctx = new Context()
  await ctx.plugin(s3Plugin, {
    bucket: 'biu-cloud',
    prefix: 'biu/',
    client: mock.client,
  })
  cleanups.push(() => ctx.fiber.dispose())

  const blob = getBlobPort(ctx) as unknown as s3Plugin.S3BlobDriver
  assert.equal(blob.isDistributed, true)

  // Different pod-local mount paths MUST produce identical canonical keys in S3
  const podARoot = '/var/lib/pod-a/.biu/assets'
  const podBRoot = '/mnt/ephemeral/pod-b/data/assets'
  await blob.put('name/shared-doc.json', '{"v":1}', {
    contentType: 'application/json',
    namespace: 'assets',
    rootDir: podARoot,
  })
  assert.equal(mock.objects.has('biu/name/shared-doc.json'), true)
  assert.equal([...mock.objects.keys()].some((k) => k.includes('pod-a') || k.startsWith('biu/roots/')), false)
  assert.equal(
    (await blob.get('name/shared-doc.json', { namespace: 'assets', rootDir: podBRoot }))?.toString('utf8'),
    '{"v":1}',
  )

  // CAS with different pod-local rootDirs resolves to the exact same biu/hash/... key
  const casBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01])
  const casA = await blob.putCas(casBytes, { ext: '.png', namespace: 'assets', rootDir: podARoot })
  assert.ok(mock.objects.has(`biu/hash/${hashedAssetRel(casA.name).replace(/\\/g, '/')}`))
  assert.deepEqual(await blob.getCas(casA.name, { namespace: 'assets', rootDir: podBRoot }), casBytes)

  // Logical namespaces isolate channel-uploads and session artifacts without clobbering global keys
  await blob.put('ch_1/att.png', 'channel-img', { contentType: 'image/png', namespace: 'channel-uploads', rootDir: '/pod-a/uploads' })
  await blob.put('shot.png', 'sess-a-img', { contentType: 'image/png', namespace: 'artifacts/sess-a', rootDir: '/pod-a/art' })
  await blob.put('shot.png', 'sess-b-img', { contentType: 'image/png', namespace: 'artifacts/sess-b', rootDir: '/pod-b/art' })

  assert.equal(mock.objects.has('biu/channel-uploads/ch_1/att.png'), true)
  assert.equal(mock.objects.has('biu/artifacts/sess-a/shot.png'), true)
  assert.equal(mock.objects.has('biu/artifacts/sess-b/shot.png'), true)
  assert.equal(mock.objects.has('biu/shot.png'), false)
  assert.equal(await blob.get('shot.png'), null)

  assert.equal((await blob.get('ch_1/att.png', { namespace: 'channel-uploads', rootDir: '/pod-b/uploads' }))?.toString('utf8'), 'channel-img')
  assert.equal((await blob.get('shot.png', { namespace: 'artifacts/sess-a' }))?.toString('utf8'), 'sess-a-img')
  assert.equal((await blob.get('shot.png', { namespace: 'artifacts/sess-b' }))?.toString('utf8'), 'sess-b-img')
  assert.deepEqual(await blob.list('', { namespace: 'artifacts/sess-a' }), ['shot.png'])
  assert.deepEqual(await blob.list('', { namespace: 'artifacts/sess-b' }), ['shot.png'])

  assert.equal(await blob.delete('shot.png', { namespace: 'artifacts/sess-a' }), true)
  assert.equal(await blob.get('shot.png', { namespace: 'artifacts/sess-a' }), null)
  assert.equal((await blob.get('shot.png', { namespace: 'artifacts/sess-b' }))?.toString('utf8'), 'sess-b-img')

  // Invalid / traversal / absolute namespaces are rejected
  assert.throws(() => s3Plugin.normalizeBlobNamespace('../escape'), /invalid blob namespace/)
  assert.throws(() => s3Plugin.normalizeBlobNamespace('/etc/passwd'), /invalid blob namespace/)
  assert.throws(() => s3Plugin.normalizeBlobNamespace('C:/windows'), /invalid blob namespace/)
  await assert.rejects(() => blob.put('a.txt', 'bad', { namespace: 'artifacts/../escape' }), /invalid blob namespace/)
})

test('B7: S3BlobDriver stores sha256 metadata and returns consistent 64-char SHA-256 ETag even when S3 returns 32-char MD5 ETag', async () => {
  const objects = new Map<string, { body: Buffer; contentType: string; md5: string; metadata?: Record<string, string> }>()
  const md5Client = {
    async send(command: unknown) {
      if (command instanceof PutObjectCommand) {
        const key = command.input.Key!
        const raw = command.input.Body
        const body = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array)
        const md5 = createHash('md5').update(body).digest('hex')
        objects.set(key, {
          body,
          contentType: command.input.ContentType ?? 'application/octet-stream',
          md5,
          metadata: command.input.Metadata,
        })
        return { ETag: `"${md5}"` }
      }
      if (command instanceof HeadObjectCommand) {
        const entry = objects.get(command.input.Key!)
        if (!entry) throw makeS3HttpError(404, 'NotFound')
        return {
          ContentLength: entry.body.length,
          ContentType: entry.contentType,
          ETag: `"${entry.md5}"`,
          Metadata: entry.metadata,
          LastModified: new Date(),
        }
      }
      throw new Error(`Unexpected S3 command: ${String(command)}`)
    },
    destroy() {},
  } as unknown as S3Client

  const ctx = new Context()
  await ctx.plugin(s3Plugin, { bucket: 'biu-b7', prefix: 'biu/', client: md5Client })
  cleanups.push(() => ctx.fiber.dispose())

  const blob = getBlobPort(ctx) as unknown as s3Plugin.S3BlobDriver
  const payload = Buffer.from('{"scene":"excalidraw"}')
  const expectedSha = createHash('sha256').update(payload).digest('hex')

  const putMeta = await blob.put('name/scene.json', payload, { contentType: 'application/json' })
  assert.equal(putMeta.etag, expectedSha, 'put() must return 64-char SHA-256 ETag')

  const headMeta = await blob.head('name/scene.json')
  assert.equal(headMeta?.etag, expectedSha, 'head() must return matching 64-char SHA-256 ETag from object metadata')
})

test('S3BlobDriver registers s3Blob observability gauge, tracks operations/errors/presigns, and disposes cleanly', async () => {
  const mock = createMockS3Client()
  const gauges = new Map<string, () => Record<string, number>>()
  const mockObs = {
    registerGauge(name: string, fn: () => Record<string, number>) {
      gauges.set(name, fn)
      return () => {
        if (gauges.get(name) === fn) gauges.delete(name)
      }
    },
  }

  const ctx = new Context()
  await ctx.plugin(s3Plugin, {
    bucket: 'biu-obs',
    endpoint: 'https://s3.internal.test',
    region: 'us-east-1',
    accessKeyId: 'AKIA_OBS',
    secretAccessKey: 'SECRET_OBS',
    prefix: 'biu/',
    forcePathStyle: true,
    presignRedirect: true,
    client: mock.client,
  })
  cleanups.push(() => ctx.fiber.dispose())

  // Late mount observability to exercise ctx.inject(['observability'], ...)
  ctx.provide('observability' as never, mockObs as never)
  await Promise.resolve()

  const readGauge = () => gauges.get('s3Blob')?.()
  assert.ok(gauges.has('s3Blob'), 's3Blob gauge should be registered')
  assert.deepEqual(readGauge(), { gets: 0, puts: 0, deletes: 0, errors: 0, presigns: 0 })

  const blob = getBlobPort(ctx) as unknown as s3Plugin.S3BlobDriver
  await blob.put('a.txt', 'hello')
  assert.equal((await blob.get('a.txt'))?.toString('utf8'), 'hello')
  // Missing object (404) counts as a get but NOT an error
  assert.equal(await blob.get('missing.txt'), null)
  assert.equal(await blob.delete('a.txt'), true)
  blob.resolveDownloadUrl('a.txt')
  blob.createPresignedGetUrl('b.txt')

  // Non-404 S3 failure increments errors
  mock.failNext(makeS3HttpError(500, 'InternalError'))
  await assert.rejects(() => blob.get('a.txt'), /HTTP 500/)

  assert.deepEqual(readGauge(), {
    gets: 3,
    puts: 1,
    deletes: 1,
    errors: 1,
    presigns: 2,
  })

  await ctx.fiber.dispose()
  assert.equal(gauges.has('s3Blob'), false, 's3Blob gauge must unregister on dispose')
})
