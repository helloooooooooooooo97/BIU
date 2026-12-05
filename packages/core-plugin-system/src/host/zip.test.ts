import assert from 'node:assert/strict'
import { zipSync } from 'fflate'
import { test } from 'vitest'
import { buildZipArchiveAsync, parseZipArchiveAsync } from './zip.ts'

test('buildZipArchiveAsync and parseZipArchiveAsync roundtrip deterministically', async () => {
  const entries = [
    { path: 'demo/manifest.json', data: Buffer.from(JSON.stringify({ id: 'demo', version: '1.0.0' })) },
    { path: 'demo/web.js', data: Buffer.from('export default () => "hello";\n'.repeat(2000)) },
  ]
  const bufA = await buildZipArchiveAsync(entries)
  const bufB = await buildZipArchiveAsync(entries)
  assert.deepEqual(bufA, bufB)

  const parsed = await parseZipArchiveAsync(bufA)
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0]!.path, 'demo/manifest.json')
  assert.equal(parsed[1]!.data.toString('utf8'), entries[1]!.data.toString('utf8'))
})

test('supports UTF-8 filenames, empty archives, and skips directories and macOS metadata', async () => {
  const emptyZip = await buildZipArchiveAsync([])
  assert.deepEqual(await parseZipArchiveAsync(emptyZip), [])

  const raw = Buffer.from(
    zipSync({
      '中文目录/': new Uint8Array(0),
      '中文目录/配置.json': Buffer.from('{"名称":"测试"}', 'utf8'),
      '__MACOSX/._配置.json': Buffer.from('junk'),
      '中文目录/.DS_Store': Buffer.from('junk'),
    }),
  )
  const entries = await parseZipArchiveAsync(raw)
  assert.equal(entries.length, 1)
  assert.equal(entries[0]!.path, '中文目录/配置.json')
  assert.equal(entries[0]!.data.toString('utf8'), '{"名称":"测试"}')
})

test('rejects Zip Slip path traversal, absolute paths, drive letters, and null bytes', async () => {
  for (const name of ['../evil.txt', 'plugin/../../escape.js', '/etc/passwd', 'C:/Windows/win.ini', 'safe/\0hidden.txt']) {
    const raw = Buffer.from(zipSync({ [name]: Buffer.from('x') }))
    await assert.rejects(() => parseZipArchiveAsync(raw), /非法路径/)
  }
})

test('enforces max entry count, max uncompressed size, and zip bomb compression ratio guards', async () => {
  const manyFiles: Record<string, Uint8Array> = {}
  for (let i = 0; i < 257; i += 1) manyFiles[`f-${i}.txt`] = Buffer.from('a')
  const tooManyZip = Buffer.from(zipSync(manyFiles, { level: 0 }))
  await assert.rejects(() => parseZipArchiveAsync(tooManyZip), /文件过多/)

  const bombZip = Buffer.from(zipSync({ 'bomb.bin': new Uint8Array(2 * 1024 * 1024) }, { level: 9 }))
  await assert.rejects(() => parseZipArchiveAsync(bombZip), /压缩比超限/)

  const chunk = Buffer.alloc(4 * 1024 * 1024 + 1024, 0x41)
  const oversizeZip = Buffer.from(
    zipSync({ 'a.bin': chunk, 'b.bin': chunk, 'c.bin': chunk, 'd.bin': chunk }, { level: 0 }),
  )
  await assert.rejects(() => parseZipArchiveAsync(oversizeZip), /体积超限/)

  await assert.rejects(() => parseZipArchiveAsync(Buffer.from('not a zip')), /无效的 ZIP/)
  await assert.rejects(() => parseZipArchiveAsync(Buffer.alloc(64)), /无效的 ZIP/)
})
