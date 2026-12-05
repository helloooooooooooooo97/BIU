import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { writeContentAddressed } from '@biu/host-plugin-loader/data-dir'
import type { BlobStorePort } from '@biu/host-plugin-loader/ports'
import { copyReferencedPluginAssets, writePluginPackAsset } from './plugin-install-ops.ts'

test('writePluginPackAsset and copyReferencedPluginAssets route through BlobStorePort when supplied', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-pack-blob-'))
  try {
    const casName = `${'b'.repeat(64)}.png`
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
    const written = new Map<string, Buffer>()

    const blob: BlobStorePort = {
      driver: 'mock-blob',
      async put(key, data, opts) {
        const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)
        written.set(`${opts?.rootDir ?? ''}::${key}`, buf)
        return { key, size: buf.length, contentType: opts?.contentType }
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
    await writePluginPackAsset(staging, 'web.js', 'export default {}', {
      contentType: 'text/javascript; charset=utf-8',
      blob,
    })
    assert.equal(written.get(`${staging}::web.js`)?.toString('utf8'), 'export default {}')
    // Must not bypass blob to write directly on disk
    assert.equal(existsSync(join(staging, 'web.js')), false)

    const readme = `![shot](/api/db/file/${casName})\n[doc](/api/db/file/diagram.json)\n`
    const rewritten = await copyReferencedPluginAssets({
      body: readme,
      assetsDir: join(dir, 'assets'),
      destDir: staging,
      blob,
    })
    assert.match(rewritten, new RegExp(`assets/${casName}`))
    assert.match(rewritten, /assets\/diagram\.json/)
    assert.deepEqual(written.get(`${staging}::assets/${casName}`), pngBytes)
    assert.equal(written.get(`${staging}::assets/diagram.json`)?.toString('utf8'), '{"ok":true}')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('writePluginPackAsset and copyReferencedPluginAssets preserve local fs fallback when blob is omitted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-pack-fs-'))
  try {
    const assetsDir = join(dir, 'assets')
    const staging = join(dir, 'staging')
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
    const cas = await writeContentAddressed(join(assetsDir, 'hash'), 'cover.png', pngBytes)

    await writePluginPackAsset(staging, 'manifest.json', '{"id":"demo"}\n')
    assert.equal(await readFile(join(staging, 'manifest.json'), 'utf8'), '{"id":"demo"}\n')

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

test('writePluginPackAsset rejects empty stagingDir and copyReferencedPluginAssets falls back to global CAS in S3', async () => {
  const casName = `${'c'.repeat(64)}.png`
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x09])
  const written = new Map<string, Buffer>()

  const blob: BlobStorePort = {
    driver: 's3',
    async put(key, data, opts) {
      const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)
      written.set(`${opts?.rootDir ?? ''}::${key}`, buf)
      return { key, size: buf.length, contentType: opts?.contentType }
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

  await assert.rejects(() => writePluginPackAsset('   ', 'web.js', 'code', { blob }), /stagingDir is required/)
  await assert.rejects(
    () => copyReferencedPluginAssets({ body: '', assetsDir: '/a', destDir: '  ', blob }),
    /destDir is required/,
  )

  const rewritten = await copyReferencedPluginAssets({
    body: `![shot](/api/db/file/${casName})\n`,
    assetsDir: '/var/data/assets',
    destDir: '/var/data/.plugin/.packing-demo-1',
    blob,
  })
  assert.equal(rewritten, `![shot](assets/${casName})\n`)
  assert.deepEqual(written.get(`/var/data/.plugin/.packing-demo-1::assets/${casName}`), pngBytes)
})
