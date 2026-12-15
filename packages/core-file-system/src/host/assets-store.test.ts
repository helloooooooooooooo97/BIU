import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { hashedAssetRel } from '@biu/host-storage/cas'
import type { BlobStorePort } from '@biu/host-runtime/ports'
import { LocalFsBlobDriver } from '../../../host-drivers-local/src/host/blob-fs.ts'
import { FileSystemAssets, AssetConflictError, assetContentDisposition, assetHref, collectAssetNames, isAssetFileName } from './assets-store.ts'

test('shared assets are content-addressed and reject path escape', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fs-assets-'))
  const store = new FileSystemAssets(dir)
  const written = await store.write('shot.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  assert.match(written.name, /^[a-f0-9]{64}\.png$/)
  assert.equal(written.href, assetHref(written.name))
  assert.equal(written.etag, written.name)
  assert.equal((await readFile(join(dir, 'hash', hashedAssetRel(written.name))))[0], 0x89)
  const read = await store.read(written.name)
  assert.equal(read.type, 'image/png')
  assert.equal(read.bytes[0], 0x89)
  await assert.rejects(() => store.write('../secret.png', 'nope'), /invalid asset/)
  assert.equal(isAssetFileName('ok-file_1.png'), true)
  assert.equal(isAssetFileName('../x'), false)
  const again = await store.write('shot.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  assert.equal(again.name, written.name)
  const changed = await store.write('shot.png', 'next')
  assert.notEqual(changed.name, written.name)
  assert.deepEqual([...collectAssetNames({ file: 'assets/画板-ab12.json' })], ['画板-ab12.json'])
  assert.match(assetContentDisposition('ab.md', '规划.md'), /filename\*=UTF-8''%E8%A7%84%E5%88%92\.md/)
  assert.equal(assetContentDisposition('ab.png', null, true), 'inline')
  await assert.rejects(() => store.read('old.png'), /not found/)
})

test('documents overwrite in place and require etag', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fs-docs-'))
  const store = new FileSystemAssets(dir)
  const first = await store.writeDoc('画板-ab.json', '{"a":1}')
  assert.equal(first.name, '画板-ab.json')
  assert.equal(first.href, assetHref('画板-ab.json'))
  assert.equal(await readFile(join(dir, 'name', '画板-ab.json'), 'utf8'), '{"a":1}')
  await assert.rejects(() => store.writeDoc('画板-ab.json', '{"a":2}'), (error) => error instanceof AssetConflictError)
  const next = await store.writeDoc('画板-ab.json', '{"a":2}', { etag: first.etag })
  assert.notEqual(next.etag, first.etag)
  assert.equal(await readFile(join(dir, 'name', '画板-ab.json'), 'utf8'), '{"a":2}')
})

test('FileSystemAssets routes all reads and writes through LocalFsBlobDriver without local-fs bypass', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fs-assets-blob-'))
  const ctx = new Context()
  const driver = new LocalFsBlobDriver(ctx, { rootDir: dir })
  const calls: string[] = []
  const spyBlob: BlobStorePort = {
    driver: driver.driver,
    async put(key, data, opts) {
      calls.push(`put:${key}`)
      return driver.put(key, data, opts)
    },
    async get(key, opts) {
      calls.push(`get:${key}`)
      return driver.get(key, opts)
    },
    async head(key, opts) {
      calls.push(`head:${key}`)
      return driver.head(key, opts)
    },
    async delete(key, opts) {
      calls.push(`delete:${key}`)
      return driver.delete(key, opts)
    },
    async list(prefix, opts) {
      calls.push(`list:${prefix ?? ''}`)
      return driver.list(prefix, opts)
    },
    async putCas(data, opts) {
      calls.push(`putCas:${opts?.ext ?? ''}`)
      return driver.putCas(data, opts)
    },
    async getCas(name, opts) {
      calls.push(`getCas:${name}`)
      return driver.getCas(name, opts)
    },
    signAssetTicket: (input) => driver.signAssetTicket(input),
    verifyAssetTicket: (query, now) => driver.verifyAssetTicket(query, now),
    resolveDownloadUrl: (name, ticket) => driver.resolveDownloadUrl(name, ticket),
  }

  try {
    const store = new FileSystemAssets(dir, spyBlob)
    assert.equal(spyBlob.driver, 'local-fs')

    // CAS write/read/readAny/openAny all route through BlobStorePort and preserve sharded disk layout
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47])
    const written = await store.write('shot.png', png)
    assert.match(written.name, /^[a-f0-9]{64}\.png$/)
    assert.equal(written.etag, written.name)
    assert.equal((await readFile(join(dir, 'hash', hashedAssetRel(written.name))))[0], 0x89)
    assert.ok(calls.includes('putCas:.png'))

    const loaded = await store.read(written.name)
    assert.deepEqual(loaded.bytes, png)
    assert.equal(loaded.etag, written.name)
    assert.ok(calls.includes(`getCas:${written.name}`))

    const openedCas = await store.openAny(written.name)
    assert.equal(openedCas.kind, 'buffer')
    assert.equal(openedCas.etag, written.name)

    // Extensionless CAS file matches writeContentAddressed
    const noExt = await store.write('README', 'hello')
    assert.match(noExt.name, /^[a-f0-9]{64}$/)
    assert.equal((await store.read(noExt.name)).bytes.toString('utf8'), 'hello')

    // Named doc write/read/ETag conflicts route through BlobStorePort
    await assert.rejects(
      () => store.writeDoc('画板-ab.json', '{"a":1}', { etag: 'unexpected' }),
      (error) => error instanceof AssetConflictError && error.etag === '',
    )
    const doc1 = await store.writeDoc('画板-ab.json', '{"a":1}')
    assert.equal(await readFile(join(dir, 'name', '画板-ab.json'), 'utf8'), '{"a":1}')
    assert.ok(calls.includes('put:name/画板-ab.json'))

    // Missing ETag on existing doc must reject with AssetConflictError
    await assert.rejects(
      () => store.writeDoc('画板-ab.json', '{"a":2}'),
      (error) => error instanceof AssetConflictError && error.etag === doc1.etag,
    )
    // Stale ETag must reject with AssetConflictError
    await assert.rejects(
      () => store.writeDoc('画板-ab.json', '{"a":2}', { etag: 'stale-etag' }),
      (error) => error instanceof AssetConflictError && error.etag === doc1.etag,
    )
    // Quoted matching ETag succeeds
    const doc2 = await store.writeDoc('画板-ab.json', '{"a":2}', { etag: `"${doc1.etag}"` })
    assert.notEqual(doc2.etag, doc1.etag)

    const docRead = await store.readDoc('画板-ab.json')
    assert.equal(docRead.bytes.toString('utf8'), '{"a":2}')
    assert.equal(docRead.etag, doc2.etag)
    assert.ok(calls.includes('get:name/画板-ab.json'))

    const anyDoc = await store.readAny('画板-ab.json')
    assert.equal(anyDoc.storage, 'name')
    assert.equal(anyDoc.bytes.toString('utf8'), '{"a":2}')
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('B7: named doc ETag stays consistent SHA-256 even when blob driver returns 32-char MD5, supports 304 openAny, and serializes concurrent writeDoc CAS', async () => {
  const { createHash } = await import('node:crypto')
  const { readdir } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'fs-assets-b7-'))
  try {
    // 1. Realistic S3-like BlobStorePort returning 32-char MD5 from put() and head()
    const objects = new Map<string, { buf: Buffer; md5: string }>()
    const md5Blob: BlobStorePort = {
      driver: 's3',
      async put(key, data) {
        const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)
        const md5 = createHash('md5').update(buf).digest('hex')
        await new Promise((res) => setTimeout(res, 10))
        objects.set(key, { buf, md5 })
        return { key, size: buf.length, etag: md5, updatedAt: Date.now() }
      },
      async get(key) {
        await new Promise((res) => setTimeout(res, 10))
        return objects.get(key)?.buf ?? null
      },
      async head(key) {
        const item = objects.get(key)
        return item ? { key, size: item.buf.length, etag: item.md5, updatedAt: Date.now() } : null
      },
      async delete(key) {
        return objects.delete(key)
      },
      async list() {
        return [...objects.keys()]
      },
      async putCas() {
        throw new Error('unused')
      },
      async getCas() {
        return null
      },
      signAssetTicket: () => ({ uid: 'u', ws: 'w', exp: 0, sig: 's' }),
      verifyAssetTicket: () => null,
      resolveDownloadUrl: (n) => `/api/db/file/${n}`,
    }

    const blobAssets = new FileSystemAssets(dir, md5Blob)
    const r1 = await blobAssets.writeDoc('board.excalidraw', '{"v":1}')
    assert.match(r1.etag, /^[a-f0-9]{64}$/, 'writeDoc must return 64-char SHA-256 ETag, not S3 32-char MD5')

    // Second write using r1.etag MUST succeed (previously threw 409 AssetConflictError on S3!)
    const r2 = await blobAssets.writeDoc('board.excalidraw', '{"v":2}', { etag: r1.etag })
    assert.match(r2.etag, /^[a-f0-9]{64}$/)
    assert.notEqual(r2.etag, r1.etag)

    // readDoc and openAny(matchesEtag) must agree on the exact same SHA-256 ETag and return 304
    const read = await blobAssets.readDoc('board.excalidraw')
    assert.equal(read.etag, r2.etag)
    const opened304 = await blobAssets.openAny('board.excalidraw', {
      matchesEtag: (quoted) => quoted === `"${r2.etag}"`,
    })
    assert.equal(opened304.kind, 'not-modified')
    assert.equal(opened304.etag, r2.etag)

    // Concurrent writeDoc with identical etag on blob store: AT MOST ONE succeeds, the other gets AssetConflictError
    const blobRace = await Promise.allSettled([
      blobAssets.writeDoc('board.excalidraw', '{"v":"winner-A"}', { etag: r2.etag }),
      blobAssets.writeDoc('board.excalidraw', '{"v":"winner-B"}', { etag: r2.etag }),
    ])
    const blobOk = blobRace.filter((r) => r.status === 'fulfilled')
    const blobErr = blobRace.filter((r) => r.status === 'rejected')
    assert.equal(blobOk.length, 1, 'exactly one concurrent blob writeDoc must win')
    assert.equal(blobErr.length, 1, 'concurrent stale blob writeDoc must fail with AssetConflictError')
    assert.ok((blobErr[0] as PromiseRejectedResult).reason instanceof AssetConflictError)

    // 2. Local FS concurrent writeDoc with identical etag: AT MOST ONE succeeds and zero temp files remain
    const localAssets = new FileSystemAssets(dir)
    const l1 = await localAssets.writeDoc('local.json', '{"v":1}')
    const localRace = await Promise.allSettled([
      localAssets.writeDoc('local.json', '{"v":"A"}', { etag: l1.etag }),
      localAssets.writeDoc('local.json', '{"v":"B"}', { etag: l1.etag }),
    ])
    const localOk = localRace.filter((r) => r.status === 'fulfilled')
    const localErr = localRace.filter((r) => r.status === 'rejected')
    assert.equal(localOk.length, 1, 'exactly one concurrent local writeDoc must win')
    assert.equal(localErr.length, 1, 'concurrent stale local writeDoc must fail with AssetConflictError')
    assert.ok((localErr[0] as PromiseRejectedResult).reason instanceof AssetConflictError)

    const docFiles = await readdir(join(dir, 'name'))
    assert.deepEqual(docFiles, ['local.json'], 'atomic rename must leave zero temporary files')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('S3 three-way key alignment: FileSystemAssets write/read, presign/CDN URLs, and GC all address identical canonical hash/ & name/ S3 keys', async () => {
  const {
    DeleteObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
    ListObjectsV2Command,
    PutObjectCommand,
  } = await import('@aws-sdk/client-s3')
  const { S3BlobDriver } = await import('../../../host-drivers-cloud/src/host/s3-blob.ts')
  const { ASSET_GC_CANDIDATE_MS, ASSET_GC_GRACE_MS, gcCasAssetsAsync, previewGcCasAssetsAsync } = await import('@biu/host-storage/gc')
  const { openAndMigrateBiu } = await import('@biu/host-drivers-local/sqlite-migrate')
  const { writeEditorContentAsync } = await import('@biu/host-storage/editor-content')

  const objects = new Map<string, { body: Buffer; contentType: string; metadata?: Record<string, string>; lastModified: Date }>()
  const makeNotFound = () => {
    const err = new Error('NoSuchKey') as Error & { name: string; $metadata: { httpStatusCode: number } }
    err.name = 'NoSuchKey'
    err.$metadata = { httpStatusCode: 404 }
    return err
  }
  const mockClient = {
    async send(cmd: unknown) {
      if (cmd instanceof PutObjectCommand) {
        const raw = cmd.input.Body
        const body = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array)
        objects.set(cmd.input.Key!, {
          body,
          contentType: cmd.input.ContentType ?? 'application/octet-stream',
          metadata: cmd.input.Metadata,
          lastModified: new Date(Date.now() - ASSET_GC_GRACE_MS - 60_000),
        })
        return {}
      }
      if (cmd instanceof GetObjectCommand) {
        const entry = objects.get(cmd.input.Key!)
        if (!entry) throw makeNotFound()
        return { Body: { transformToByteArray: async () => new Uint8Array(entry.body) }, ContentType: entry.contentType }
      }
      if (cmd instanceof HeadObjectCommand) {
        const entry = objects.get(cmd.input.Key!)
        if (!entry) throw makeNotFound()
        return { ContentLength: entry.body.length, ContentType: entry.contentType, Metadata: entry.metadata, LastModified: entry.lastModified }
      }
      if (cmd instanceof DeleteObjectCommand) {
        if (!objects.delete(cmd.input.Key!)) throw makeNotFound()
        return {}
      }
      if (cmd instanceof ListObjectsV2Command) {
        const prefix = cmd.input.Prefix ?? ''
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort()
        return { Contents: keys.map((Key) => ({ Key, Size: objects.get(Key)!.body.length })), IsTruncated: false }
      }
      throw new Error(`unexpected cmd: ${String(cmd)}`)
    },
    destroy() {},
  }

  const dir = await mkdtemp(join(tmpdir(), 'fs-assets-s3-align-'))
  const ctx = new Context()
  const dbPath = join(dir, 'biu.sqlite')
  const db = openAndMigrateBiu(dbPath)
  const { SqliteAsyncDriver } = await import('@biu/host-drivers-local/sqlite-driver')
  const sql = new SqliteAsyncDriver({ db, path: dbPath, ownsDb: false, migrate: false })
  try {
    const s3 = new S3BlobDriver(ctx, {
      bucket: 'biu-prod',
      prefix: 'biu/',
      publicUrl: 'https://cdn.biu.example',
      client: mockClient as never,
    })
    const assets = new FileSystemAssets(join(dir, 'pod-local-assets'), s3)

    const liveCas = await assets.write('live.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]))
    const orphanCas = await assets.write('orphan.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x02]))
    const liveDoc = await assets.writeDoc('live-board.json', '{"live":true}')
    const orphanDoc = await assets.writeDoc('orphan-board.json', '{"orphan":true}')
    // Non-asset namespaces (plugins/, channel-uploads/, artifacts/) must never be touched by asset GC
    await s3.put('cloud-plugin/web.js', 'console.log(1)', { namespace: 'plugins' })
    await s3.put('ch_1/upload.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x03]), { namespace: 'channel-uploads' })
    await s3.put('shot.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x04]), { namespace: 'artifacts/sess-1' })

    const liveCasKey = `biu/hash/${hashedAssetRel(liveCas.name).replace(/\\/g, '/')}`
    const orphanCasKey = `biu/hash/${hashedAssetRel(orphanCas.name).replace(/\\/g, '/')}`
    assert.equal(objects.has(liveCasKey), true, 'CAS write must land at canonical biu/hash/...')
    assert.equal(objects.has('biu/name/live-board.json'), true, 'named doc write must land at canonical biu/name/...')
    assert.equal([...objects.keys()].some((k) => k.includes('pod-local-assets') || k.includes('roots/')), false, 'must never hash pod-local assetsDir into S3 keys')

    // Multi-pod parity: a second FileSystemAssets instance with a different pod-local dir reads identical S3 objects
    const podBAssets = new FileSystemAssets(join(dir, 'other-pod-assets'), s3)
    assert.equal((await podBAssets.read(liveCas.name)).bytes.length, 5)
    assert.equal((await podBAssets.readDoc(liveDoc.name)).bytes.toString('utf8'), '{"live":true}')

    // resolveDownloadUrl matches stored S3 keys 1:1
    assert.equal(s3.resolveDownloadUrl(liveCas.name), `https://cdn.biu.example/${liveCasKey}`)
    assert.equal(s3.resolveDownloadUrl(liveDoc.name), 'https://cdn.biu.example/biu/name/live-board.json')
    assert.equal((await assets.read(liveCas.name)).bytes.length, 5)
    assert.equal((await assets.readDoc(liveDoc.name)).bytes.toString('utf8'), '{"live":true}')

    // Reference liveCas + liveDoc in DB; pass pod-local assetsDir to GC just like asset-gc-run.ts does
    await writeEditorContentAsync(sql, '/pages', 'p1', `![a](/api/db/file/${liveCas.name}) [b](/api/db/file/${liveDoc.name})`)
    const now = Date.now()
    const pass1 = await gcCasAssetsAsync({ sql, assetsDir: assets.root(), blob: s3, now, fuseMin: 99 })
    assert.deepEqual([...pass1.pending].sort(), [orphanCas.name, orphanDoc.name].sort())

    const preview = await previewGcCasAssetsAsync({
      sql,
      assetsDir: assets.root(),
      blob: s3,
      now: now + ASSET_GC_CANDIDATE_MS + 1000,
      fuseMin: 99,
    })
    assert.deepEqual(preview.doomed, [orphanCas.name, orphanDoc.name].sort())

    const pass2 = await gcCasAssetsAsync({
      sql,
      assetsDir: assets.root(),
      blob: s3,
      now: now + ASSET_GC_CANDIDATE_MS + 1000,
      fuseMin: 99,
    })
    assert.deepEqual([...pass2.deleted].sort(), [orphanCas.name, orphanDoc.name].sort())
    assert.equal(objects.has(liveCasKey), true)
    assert.equal(objects.has('biu/name/live-board.json'), true)
    assert.equal(objects.has(orphanCasKey), false)
    assert.equal(objects.has('biu/name/orphan-board.json'), false)
    assert.equal(objects.has('biu/plugins/cloud-plugin/web.js'), true, 'plugins/ namespace must survive GC')
    assert.equal(objects.has('biu/channel-uploads/ch_1/upload.png'), true, 'channel-uploads/ namespace must survive GC')
    assert.equal(objects.has('biu/artifacts/sess-1/shot.png'), true, 'artifacts/ namespace must survive GC')
  } finally {
    db.close()
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
