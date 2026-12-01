import assert from 'node:assert/strict'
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
