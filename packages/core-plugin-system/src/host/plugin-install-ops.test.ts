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
        // Simulate S3 global CAS (stored without rootDir)
        return !opts?.rootDir && name === casName ? pngBytes : null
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
