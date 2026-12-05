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

test('C3: rejects spoofed-header 50MB zero-stream zip bomb rapidly without main-thread stall and rejects overlapping CD entries', async () => {
  const { deflateRawSync } = await import('node:zlib')
  // Construct a real 50 MB all-zero deflate stream (~51 KB compressed) and spoof originalSize = 100 in both LFH and CD
  const rawZeros = Buffer.alloc(50 * 1024 * 1024)
  const compressed = deflateRawSync(rawZeros, { level: 9 })
  const nameBuf = Buffer.from('bomb.bin', 'utf8')
  const spoofedSize = 100

  const lfh = Buffer.alloc(30 + nameBuf.length)
  lfh.writeUInt32LE(0x04034b50, 0)
  lfh.writeUInt16LE(20, 4)
  lfh.writeUInt16LE(0, 6)
  lfh.writeUInt16LE(8, 8) // Deflate
  lfh.writeUInt32LE(0, 14) // crc32
  lfh.writeUInt32LE(compressed.length, 18)
  lfh.writeUInt32LE(spoofedSize, 22)
  lfh.writeUInt16LE(nameBuf.length, 26)
  lfh.writeUInt16LE(0, 28)
  nameBuf.copy(lfh, 30)

  const cd = Buffer.alloc(46 + nameBuf.length)
  cd.writeUInt32LE(0x02014b50, 0)
  cd.writeUInt16LE(20, 4)
  cd.writeUInt16LE(20, 6)
  cd.writeUInt16LE(0, 8)
  cd.writeUInt16LE(8, 10)
  cd.writeUInt32LE(0, 16)
  cd.writeUInt32LE(compressed.length, 20)
  cd.writeUInt32LE(spoofedSize, 24)
  cd.writeUInt16LE(nameBuf.length, 28)
  cd.writeUInt32LE(0, 42) // localHeaderOffset
  nameBuf.copy(cd, 46)

  const cdOffset = lfh.length + compressed.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(cdOffset, 16)

  const spoofedBomb = Buffer.concat([lfh, compressed, cd, eocd])
  const t0 = performance.now()
  await assert.rejects(() => parseZipArchiveAsync(spoofedBomb), /解压长度校验失败|体积超限|压缩比/)
  const elapsedMs = performance.now() - t0
  assert.ok(elapsedMs < 500, `expected bounded inflate abort in <500ms, took ${elapsedMs.toFixed(1)}ms`)

  // Overlap bomb: two Central Directory entries referencing the exact same local header payload offset
  const makeCd = (entryName: string) => {
    const nb = Buffer.from(entryName, 'utf8')
    const out = Buffer.alloc(46 + nb.length)
    out.writeUInt32LE(0x02014b50, 0)
    out.writeUInt16LE(20, 4)
    out.writeUInt16LE(20, 6)
    out.writeUInt16LE(8, 10)
    out.writeUInt32LE(compressed.length, 20)
    out.writeUInt32LE(spoofedSize, 24)
    out.writeUInt16LE(nb.length, 28)
    out.writeUInt32LE(0, 42)
    nb.copy(out, 46)
    return out
  }
  const cd1 = makeCd('a.bin')
  const cd2 = makeCd('b.bin')
  const eocdOverlap = Buffer.alloc(22)
  eocdOverlap.writeUInt32LE(0x06054b50, 0)
  eocdOverlap.writeUInt16LE(2, 8)
  eocdOverlap.writeUInt16LE(2, 10)
  eocdOverlap.writeUInt32LE(cd1.length + cd2.length, 12)
  eocdOverlap.writeUInt32LE(cdOffset, 16)
  const overlapBomb = Buffer.concat([lfh, compressed, cd1, cd2, eocdOverlap])
  await assert.rejects(() => parseZipArchiveAsync(overlapBomb), /重叠条目/)
})
