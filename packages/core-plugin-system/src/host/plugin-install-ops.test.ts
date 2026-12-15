import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { writeContentAddressed } from '@biu/host-storage/cas'
import type { BlobStorePort } from '@biu/host-runtime/ports'
import { copyReferencedPluginAssets } from './plugin-install-ops.ts'

test('copyReferencedPluginAssets reads source assets via BlobStorePort and writes to local staging disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-pack-blob-'))
  try {
    const casName = `${'b'.repeat(64)}.png`
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
    let putCalls = 0

    const blob: BlobStorePort = {
      driver: 'mock-blob',
      async put() {
        putCalls += 1
        throw new Error('copyReferencedPluginAssets must write to local staging disk, not blob.put')
      },
      async get(key) {
        if (key === 'name/diagram.json') return Buffer.from('{"ok":true}')
        return null
      },
      async head() {
        return null
      },
      async delete() {
        return false
      },
      async list() {
        return []
      },
      async putCas(data) {
        const buf = Buffer.from(data)
        return { hash: 'b'.repeat(64), name: casName, size: buf.length }
      },
      async getCas(name) {
        return name === casName ? pngBytes : null
      },
      signAssetTicket: () => ({ uid: 'u', ws: 'w', exp: 0, sig: 's' }),
      verifyAssetTicket: () => null,
      resolveDownloadUrl: (name) => `/api/db/file/${name}`,
    }

    const staging = join(dir, 'staging')
    const readme = `![shot](/api/db/file/${casName})\n[doc](/api/db/file/diagram.json)\n`
    const rewritten = await copyReferencedPluginAssets({
      body: readme,
      assetsDir: join(dir, 'assets'),
      destDir: staging,
      blob,
    })
    assert.equal(putCalls, 0)
    assert.match(rewritten, new RegExp(`assets/${casName}`))
    assert.match(rewritten, /assets\/diagram\.json/)
    assert.deepEqual(await readFile(join(staging, 'assets', casName)), pngBytes)
    assert.equal(await readFile(join(staging, 'assets', 'diagram.json'), 'utf8'), '{"ok":true}')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('copyReferencedPluginAssets preserves local fs fallback when blob is omitted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-pack-fs-'))
  try {
    const assetsDir = join(dir, 'assets')
    const staging = join(dir, 'staging')
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
    const cas = await writeContentAddressed(join(assetsDir, 'hash'), 'cover.png', pngBytes)

    const rewritten = await copyReferencedPluginAssets({
      body: `![cover](/api/db/file/${cas.name})\n`,
      assetsDir,
      destDir: staging,
    })
    assert.equal(rewritten, `![cover](assets/${cas.name})\n`)
    assert.deepEqual(await readFile(join(staging, 'assets', cas.name)), pngBytes)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('copyReferencedPluginAssets rejects empty destDir and falls back to global CAS in S3 while writing to local staging', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-pack-s3-'))
  try {
    const casName = `${'c'.repeat(64)}.png`
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x09])

    const blob: BlobStorePort = {
      driver: 's3',
      isDistributed: true,
      async put() {
        throw new Error('must not call blob.put during local staging')
      },
      async get() {
        return null
      },
      async head() {
        return null
      },
      async delete() {
        return false
      },
      async list() {
        return []
      },
      async putCas(data) {
        const buf = Buffer.from(data)
        return { hash: 'c'.repeat(64), name: casName, size: buf.length }
      },
      async getCas(name, opts) {
        // Distributed blob must receive namespace='assets' with NO pod-local rootDir
        return !opts?.rootDir && opts?.namespace === 'assets' && name === casName ? pngBytes : null
      },
      signAssetTicket: () => ({ uid: 'u', ws: 'w', exp: 0, sig: 's' }),
      verifyAssetTicket: () => null,
      resolveDownloadUrl: (name) => `/api/db/file/${name}`,
    }

    await assert.rejects(
      () => copyReferencedPluginAssets({ body: '', assetsDir: '/a', destDir: '  ', blob }),
      /destDir is required/,
    )

    const staging = join(dir, '.packing-demo-1')
    const rewritten = await copyReferencedPluginAssets({
      body: `![shot](/api/db/file/${casName})\n`,
      assetsDir: join(dir, 'assets'),
      destDir: staging,
      blob,
    })
    assert.equal(rewritten, `![shot](assets/${casName})\n`)
    assert.deepEqual(await readFile(join(staging, 'assets', casName)), pngBytes)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('copyReferencedPluginAssets has S3 and LocalFsBlobDriver key parity with FileSystemAssets across different pod paths', async () => {
  const { Context } = await import('cordis')
  const { GetObjectCommand, HeadObjectCommand, PutObjectCommand } = await import('@aws-sdk/client-s3')
  const { S3BlobDriver } = await import('../../../host-drivers-cloud/src/host/s3-blob.ts')
  const { LocalFsBlobDriver } = await import('../../../host-drivers-local/src/host/blob-fs.ts')
  const { FileSystemAssets } = await import('../../../core-file-system/src/host/assets-store.ts')

  const dir = await mkdtemp(join(tmpdir(), 'plugin-pack-parity-'))
  const ctx = new Context()
  const s3Objects = new Map<string, Buffer>()
  const mockClient = {
    async send(cmd: unknown) {
      if (cmd instanceof PutObjectCommand) {
        const raw = cmd.input.Body
        s3Objects.set(cmd.input.Key!, Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array))
        return {}
      }
      if (cmd instanceof GetObjectCommand) {
        const buf = s3Objects.get(cmd.input.Key!)
        if (!buf) {
          const err = new Error('NoSuchKey') as Error & { name: string; $metadata: { httpStatusCode: number } }
          err.name = 'NoSuchKey'
          err.$metadata = { httpStatusCode: 404 }
          throw err
        }
        return { Body: { transformToByteArray: async () => new Uint8Array(buf) } }
      }
      if (cmd instanceof HeadObjectCommand) {
        const buf = s3Objects.get(cmd.input.Key!)
        if (!buf) {
          const err = new Error('NotFound') as Error & { name: string; $metadata: { httpStatusCode: number } }
          err.name = 'NotFound'
          err.$metadata = { httpStatusCode: 404 }
          throw err
        }
        return { ContentLength: buf.length }
      }
      throw new Error(`unexpected cmd: ${String(cmd)}`)
    },
    destroy() {},
  }

  try {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

    // 1. S3BlobDriver: Pod A writes via FileSystemAssets, Pod B packs README via copyReferencedPluginAssets
    const s3 = new S3BlobDriver(ctx, { bucket: 'biu-pack', prefix: 'biu/', client: mockClient as never })
    const podAAssets = new FileSystemAssets(join(dir, 'pod-a-assets'), s3)
    const casS3 = await podAAssets.write('cover.png', pngBytes)
    await podAAssets.writeDoc('diagram.json', '{"kind":"s3"}')
    const stagingS3 = join(dir, 'staging-s3')
    const rewrittenS3 = await copyReferencedPluginAssets({
      body: `![cover](/api/db/file/${casS3.name})\n[d](/api/db/file/diagram.json)\n`,
      assetsDir: join(dir, 'pod-b-assets'),
      destDir: stagingS3,
      blob: s3,
    })
    assert.equal(rewrittenS3, `![cover](assets/${casS3.name})\n[d](assets/diagram.json)\n`)
    assert.deepEqual(await readFile(join(stagingS3, 'assets', casS3.name)), pngBytes)
    assert.equal(await readFile(join(stagingS3, 'assets', 'diagram.json'), 'utf8'), '{"kind":"s3"}')

    // 2. LocalFsBlobDriver: identical calls work on local disk
    const localAssetsDir = join(dir, 'local-assets')
    const localCtx = new Context()
    const localBlob = new LocalFsBlobDriver(localCtx, { rootDir: localAssetsDir })
    const localAssets = new FileSystemAssets(localAssetsDir, localBlob)
    const casLocal = await localAssets.write('cover.png', pngBytes)
    await localAssets.writeDoc('diagram.json', '{"kind":"local"}')
    const stagingLocal = join(dir, 'staging-local')
    const rewrittenLocal = await copyReferencedPluginAssets({
      body: `![cover](/api/db/file/${casLocal.name})\n[d](/api/db/file/diagram.json)\n`,
      assetsDir: localAssetsDir,
      destDir: stagingLocal,
      blob: localBlob,
    })
    assert.equal(rewrittenLocal, `![cover](assets/${casLocal.name})\n[d](assets/diagram.json)\n`)
    assert.deepEqual(await readFile(join(stagingLocal, 'assets', casLocal.name)), pngBytes)
    assert.equal(await readFile(join(stagingLocal, 'assets', 'diagram.json'), 'utf8'), '{"kind":"local"}')
    await localCtx.fiber.dispose()
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
