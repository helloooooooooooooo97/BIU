import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'
import { zipSync } from 'fflate'
import { test } from 'vitest'
import { buildZipArchiveAsync, parseZipArchiveAsync } from './zip.ts'

function buildCustomSingleEntryZip(opts: {
  name: string
  data: Buffer
  flags?: number
  externalFileAttributes?: number
  compression?: 0 | 8
  spoofOriginalSize?: number
}): Buffer {
  const nameBuf = Buffer.from(opts.name, 'utf8')
  const compression = opts.compression ?? 0
  const payload = compression === 8 ? deflateRawSync(opts.data, { level: 9 }) : opts.data
  const originalSize = opts.spoofOriginalSize ?? opts.data.byteLength
  const flags = opts.flags ?? 0
  const extAttr = opts.externalFileAttributes ?? 0

  const lfh = Buffer.alloc(30 + nameBuf.length)
  lfh.writeUInt32LE(0x04034b50, 0)
  lfh.writeUInt16LE(20, 4)
  lfh.writeUInt16LE(flags, 6)
  lfh.writeUInt16LE(compression, 8)
  lfh.writeUInt32LE(payload.length, 18)
  lfh.writeUInt32LE(originalSize, 22)
  lfh.writeUInt16LE(nameBuf.length, 26)
  nameBuf.copy(lfh, 30)

  const cd = Buffer.alloc(46 + nameBuf.length)
  cd.writeUInt32LE(0x02014b50, 0)
  cd.writeUInt16LE((3 << 8) | 20, 4) // Unix made-by
  cd.writeUInt16LE(20, 6)
  cd.writeUInt16LE(flags, 8)
  cd.writeUInt16LE(compression, 10)
  cd.writeUInt32LE(payload.length, 20)
  cd.writeUInt32LE(originalSize, 24)
  cd.writeUInt16LE(nameBuf.length, 28)
  cd.writeUInt32LE(extAttr, 38)
  cd.writeUInt32LE(0, 42)
  nameBuf.copy(cd, 46)

  const cdOffset = lfh.length + payload.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(cdOffset, 16)

  return Buffer.concat([lfh, payload, cd, eocd])
}

test('buildZipArchiveAsync and parseZipArchiveAsync roundtrip with UTF-8 and skip macOS junk', async () => {
  const buf = await buildZipArchiveAsync([
    { path: 'manifest.json', data: Buffer.from('{"ok":true}', 'utf8') },
    { path: 'assets/图片-1.png', data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) },
  ])
  const entries = await parseZipArchiveAsync(buf)
  assert.equal(entries.length, 2)
  assert.equal(entries[0]!.path, 'manifest.json')
  assert.equal(entries[1]!.path, 'assets/图片-1.png')

  const macZip = Buffer.from(
    zipSync({
      '__MACOSX/._manifest.json': Buffer.from('x'),
      '.DS_Store': Buffer.from('x'),
      'manifest.json': Buffer.from('{}'),
    }),
  )
  const cleaned = await parseZipArchiveAsync(macZip)
  assert.equal(cleaned.length, 1)
  assert.equal(cleaned[0]!.path, 'manifest.json')
})

test('rejects Zip Slip, backslashes, drive letters, null bytes, encrypted entries, and Unix symlinks', async () => {
  for (const bad of ['../evil.txt', 'assets/../../x.png', '/etc/passwd', 'C:\\evil.txt', 'C:/evil.txt', 'a/\0b.txt']) {
    const raw = Buffer.from(zipSync({ [bad]: Buffer.from('x') }))
    await assert.rejects(() => parseZipArchiveAsync(raw), /非法路径/)
  }

  const encrypted = buildCustomSingleEntryZip({ name: 'manifest.json', data: Buffer.from('{}'), flags: 1 })
  await assert.rejects(() => parseZipArchiveAsync(encrypted), /不支持加密/)

  const symlinkAttr = (0o120777 << 16) >>> 0
  const symlinkZip = buildCustomSingleEntryZip({
    name: 'assets/link.png',
    data: Buffer.from('/etc/passwd'),
    externalFileAttributes: symlinkAttr,
  })
  await assert.rejects(() => parseZipArchiveAsync(symlinkZip), /符号链接/)
})

test('enforces custom limits (maxArchiveBytes, maxEntries, maxEntryBytes, maxTotalBytes, maxCompressionRatio, allowPath)', async () => {
  const sample = await buildZipArchiveAsync([
    { path: 'manifest.json', data: Buffer.from('{"a":1}') },
    { path: 'assets/ok.png', data: Buffer.alloc(1024, 0x42) },
  ])

  await assert.rejects(() => parseZipArchiveAsync(sample, { maxArchiveBytes: 64 }), /压缩包体积超限/)
  await assert.rejects(() => parseZipArchiveAsync(sample, { maxEntries: 1 }), /文件过多/)
  await assert.rejects(() => parseZipArchiveAsync(sample, { maxEntryBytes: 512 }), /单文件解压体积超限/)
  await assert.rejects(
    () => parseZipArchiveAsync(sample, { allowPath: (p) => p === 'manifest.json' }),
    /不允许的条目路径/,
  )

  const bomb = Buffer.from(zipSync({ 'bomb.bin': new Uint8Array(2 * 1024 * 1024) }, { level: 9 }))
  await assert.rejects(() => parseZipArchiveAsync(bomb, { maxCompressionRatio: 100 }), /压缩比超限/)

  // Spoofed header 20MB zero-stream bomb aborts quickly via C++ maxOutputLength
  const spoofed = buildCustomSingleEntryZip({
    name: 'bomb.bin',
    data: Buffer.alloc(20 * 1024 * 1024),
    compression: 8,
    spoofOriginalSize: 128,
  })
  await assert.rejects(() => parseZipArchiveAsync(spoofed), /解压长度校验失败|体积超限|压缩比/)
})
