import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import {
  hashedAssetName,
  hashedAssetRel,
  listCasAssetFiles,
  listCasAssetFilesAsync,
  listDocAssetFiles,
  listDocAssetFilesAsync,
  writeContentAddressed,
  writeDocument,
} from './asset-cas.ts'

test('listCasAssetFilesAsync matches listCasAssetFiles across sharded buckets, symlinks, and chunked stat batches', async () => {
  const root = mkdtempSync(join(tmpdir(), 'asset-cas-async-'))
  const hashDir = join(root, 'hash')
  const externalDir = join(root, 'external')
  mkdirSync(hashDir, { recursive: true })
  mkdirSync(externalDir, { recursive: true })

  try {
    // Write 24 hashed CAS assets (> chunk size 16) to exercise bounded Promise.all batching
    const expectedNames: string[] = []
    for (let i = 0; i < 24; i += 1) {
      const res = await writeContentAddressed(hashDir, `item-${i}.png`, `payload-${i}`)
      expectedNames.push(res.name)
    }

    // Add noise that both sync and async walkers must ignore
    mkdirSync(join(hashDir, 'zz', '11'), { recursive: true })
    writeFileSync(join(hashDir, 'zz', '11', expectedNames[0]!), 'not-hex-ab')
    mkdirSync(join(hashDir, 'ab', 'gg'), { recursive: true })
    writeFileSync(join(hashDir, 'ab', 'gg', expectedNames[0]!), 'not-hex-cd')
    const firstRelDir = join(hashDir, hashedAssetRel(expectedNames[0]!), '..')
    writeFileSync(join(firstRelDir, 'README.txt'), 'not-hashed')
    mkdirSync(join(firstRelDir, 'nested-dir'), { recursive: true })

    // Symlinked CAS file + broken symlink
    const linkedPayload = Buffer.from('symlinked-cas-file')
    const linkedName = hashedAssetName(linkedPayload, 'linked.webp')
    const linkedRealPath = join(externalDir, linkedName)
    writeFileSync(linkedRealPath, linkedPayload)
    const linkedDest = join(hashDir, hashedAssetRel(linkedName))
    mkdirSync(join(linkedDest, '..'), { recursive: true })
    symlinkSync(linkedRealPath, linkedDest)
    expectedNames.push(linkedName)

    const brokenName = hashedAssetName(Buffer.from('broken-target'), 'broken.png')
    const brokenDest = join(hashDir, hashedAssetRel(brokenName))
    mkdirSync(join(brokenDest, '..'), { recursive: true })
    symlinkSync(join(externalDir, 'does-not-exist.png'), brokenDest)

    const syncListed = listCasAssetFiles(hashDir).sort((a, b) => a.name.localeCompare(b.name))
    const asyncListed = (await listCasAssetFilesAsync(hashDir)).sort((a, b) => a.name.localeCompare(b.name))

    assert.deepEqual(
      asyncListed.map((f) => ({ name: f.name, path: f.path, size: f.size })),
      syncListed.map((f) => ({ name: f.name, path: f.path, size: f.size })),
    )
    assert.deepEqual(
      asyncListed.map((f) => f.name),
      [...expectedNames].sort(),
    )
    assert.ok(asyncListed.every((f) => f.mtimeMs > 0 && f.size > 0))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('listDocAssetFilesAsync matches listDocAssetFiles and handles edge cases cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'asset-doc-async-'))
  const nameDir = join(root, 'name')
  const externalDir = join(root, 'external')
  mkdirSync(nameDir, { recursive: true })
  mkdirSync(externalDir, { recursive: true })

  try {
    writeFileSync(join(nameDir, '.gitkeep'), '')
    mkdirSync(join(nameDir, 'subdir'), { recursive: true })
    const expectedNames: string[] = []
    for (let i = 0; i < 20; i += 1) {
      const name = `doc-${i}.json`
      await writeDocument(nameDir, name, JSON.stringify({ i }))
      expectedNames.push(name)
    }

    const linkedDoc = join(externalDir, 'linked-doc.json')
    writeFileSync(linkedDoc, '{"linked":true}')
    symlinkSync(linkedDoc, join(nameDir, 'linked-doc.json'))
    expectedNames.push('linked-doc.json')
    symlinkSync(join(externalDir, 'missing-doc.json'), join(nameDir, 'broken-doc.json'))

    const syncListed = listDocAssetFiles(nameDir).sort((a, b) => a.name.localeCompare(b.name))
    const asyncListed = (await listDocAssetFilesAsync(nameDir)).sort((a, b) => a.name.localeCompare(b.name))

    assert.deepEqual(
      asyncListed.map((f) => ({ name: f.name, path: f.path, size: f.size })),
      syncListed.map((f) => ({ name: f.name, path: f.path, size: f.size })),
    )
    assert.deepEqual(
      asyncListed.map((f) => f.name),
      [...expectedNames].sort(),
    )

    // Missing root and file-as-root both return [] without throwing
    const regularFile = join(root, 'not-a-dir.txt')
    writeFileSync(regularFile, 'x')
    assert.deepEqual(await listCasAssetFilesAsync(join(root, 'missing-hash')), [])
    assert.deepEqual(await listCasAssetFilesAsync(regularFile), [])
    assert.deepEqual(await listDocAssetFilesAsync(join(root, 'missing-name')), [])
    assert.deepEqual(await listDocAssetFilesAsync(regularFile), [])
    assert.deepEqual(await listCasAssetFilesAsync(''), [])
    assert.deepEqual(await listDocAssetFilesAsync(''), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
