import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { hashedAssetRel } from '@biu/host-plugin-loader/data-dir'
import type { BlobStorePort } from '@biu/host-plugin-loader/ports'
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
