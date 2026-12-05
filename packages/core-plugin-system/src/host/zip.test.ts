import assert from 'node:assert/strict'
import { zipSync } from 'fflate'
import { test } from 'vitest'
import { buildZipArchive, buildZipArchiveAsync, parseZipArchive, parseZipArchiveAsync } from './zip.ts'

test('buildZipArchiveAsync and parseZipArchiveAsync roundtrip with native crc32 parity', async () => {
  const entries = [
    { path: 'demo/manifest.json', data: Buffer.from(JSON.stringify({ id: 'demo', version: '1.0.0' })) },
    { path: 'demo/web.js', data: Buffer.from('export default () => "hello";\n'.repeat(2000)) },
  ]
  const asyncBuf = await buildZipArchiveAsync(entries)
  const syncBuf = buildZipArchive(entries)
  assert.deepEqual(asyncBuf, syncBuf)

  const parsedAsync = await parseZipArchiveAsync(asyncBuf)
  const parsedSync = parseZipArchive(asyncBuf)
  assert.equal(parsedAsync.length, 2)
  assert.deepEqual(parsedAsync, parsedSync)
  assert.equal(parsedAsync[1]!.data.toString('utf8'), entries[1]!.data.toString('utf8'))
})

test('supports UTF-8 filenames, empty archives, and skips directories and macOS metadata', async () => {
  const emptyZip = buildZipArchive([])
  assert.deepEqual(parseZipArchive(emptyZip), [])
  assert.deepEqual(await parseZipArchiveAsync(emptyZip), [])

  const raw = Buffer.from(
    zipSync({
      '中文目录/': new Uint8Array(0),
      '中文目录/配置.json': Buffer.from('{"名称":"测试"}', 'utf8'),
      '__MACOSX/._配置.json': Buffer.from('junk'),
      '中文目录/.DS_Store': Buffer.from('junk'),
    }),
  )
  const syncEntries = parseZipArchive(raw)
  const asyncEntries = await parseZipArchiveAsync(raw)
  assert.deepEqual(syncEntries, asyncEntries)
  assert.equal(syncEntries.length, 1)
  assert.equal(syncEntries[0]!.path, '中文目录/配置.json')
  assert.equal(syncEntries[0]!.data.toString('utf8'), '{"名称":"测试"}')
})

test('rejects Zip Slip path traversal, absolute paths, drive letters, and null bytes', async () => {
  const maliciousNames = [
    '../evil.txt',
    'plugin/../../escape.js',
    '/etc/passwd',
    'C:/Windows/win.ini',
    'safe/\0hidden.txt',
  ]
  for (const name of maliciousNames) {
    const raw = Buffer.from(zipSync({ [name]: Buffer.from('x') }))
    assert.throws(() => parseZipArchive(raw), /非法路径/)
    await assert.rejects(() => parseZipArchiveAsync(raw), /非法路径/)
  }
})

test('enforces max entry count, max uncompressed size, and zip bomb compression ratio guards', async () => {
  // 1. Max entry count (> 256)
  const manyFiles: Record<string, Uint8Array> = {}
  for (let i = 0; i < 257; i += 1) {
    manyFiles[`f-${i}.txt`] = Buffer.from('a')
  }
  const tooManyZip = Buffer.from(zipSync(manyFiles, { level: 0 }))
  assert.throws(() => parseZipArchive(tooManyZip), /文件过多/)
  await assert.rejects(() => parseZipArchiveAsync(tooManyZip), /文件过多/)

  // 2. Compression ratio zip bomb (>= 1 MB of zeros compresses > 1000x)
  const bombZip = Buffer.from(zipSync({ 'bomb.bin': new Uint8Array(2 * 1024 * 1024) }, { level: 9 }))
  assert.throws(() => parseZipArchive(bombZip), /压缩比超限/)
  await assert.rejects(() => parseZipArchiveAsync(bombZip), /压缩比超限/)

  // 3. Total uncompressed size (> 16 MB) with incompressible stored entries
  const chunk = Buffer.alloc(4 * 1024 * 1024 + 1024, 0x41)
  const oversizeZip = Buffer.from(
    zipSync(
      {
        'a.bin': chunk,
        'b.bin': chunk,
        'c.bin': chunk,
        'd.bin': chunk,
      },
      { level: 0 },
    ),
  )
  assert.throws(() => parseZipArchive(oversizeZip), /体积超限/)
  await assert.rejects(() => parseZipArchiveAsync(oversizeZip), /体积超限/)

  // 4. Invalid / truncated ZIP buffers
  assert.throws(() => parseZipArchive(Buffer.from('not a zip')), /无效的 ZIP/)
  await assert.rejects(() => parseZipArchiveAsync(Buffer.alloc(64)), /无效的 ZIP/)
})
