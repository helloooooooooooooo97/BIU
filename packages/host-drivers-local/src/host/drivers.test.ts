import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import { hashedAssetName, hashedAssetRel } from '@biu/host-plugin-loader'
import { getBlobPort, getRealtimePort } from '@biu/host-plugin-loader/ports'
import * as realtimePlugin from './realtime-memory.ts'
import * as blobPlugin from './blob-fs.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('MemoryRealtimeDriver supports pub/sub, single-use WS tickets, rate limits, ephemeral KV, and locks', async () => {
  const ctx = new Context()
  await ctx.plugin(realtimePlugin, { nodeId: 'node-test-1' })
  const realtime = getRealtimePort(ctx)
  assert.ok(realtime)
  assert.equal(realtime.driver, 'memory')
  assert.equal(realtime.nodeId, 'node-test-1')

  const received: unknown[] = []
  const unsub = realtime.subscribe('biu:test', (msg) => {
    received.push({ payload: msg.payload, originNodeId: msg.originNodeId })
  })
  await realtime.publish('biu:test', { hello: 'world' })
  unsub()
  await realtime.publish('biu:test', { ignored: true })
  assert.deepEqual(received, [{ payload: { hello: 'world' }, originNodeId: 'node-test-1' }])

  const now = 1_700_000_000_000
  const issued = await realtime.issueWsTicket({
    accountId: 'acc-1',
    workspaceId: 'ws-1',
    sessionToken: 'tok-1',
    ttlMs: 10_000,
    now,
  })
  assert.equal(issued.workspaceId, 'ws-1')
  const consumed = await realtime.consumeWsTicket(issued.ticket, now + 1000)
  assert.deepEqual(consumed, { accountId: 'acc-1', workspaceId: 'ws-1', sessionToken: 'tok-1', exp: now + 10_000 })
  assert.equal(await realtime.consumeWsTicket(issued.ticket, now + 1000), null, 'ticket must be single-use')

  const r1 = await realtime.checkRateLimit('login:1.2.3.4', { windowMs: 60_000, maxAttempts: 2, now })
  const r2 = await realtime.checkRateLimit('login:1.2.3.4', { windowMs: 60_000, maxAttempts: 2, now: now + 100 })
  const r3 = await realtime.checkRateLimit('login:1.2.3.4', { windowMs: 60_000, maxAttempts: 2, now: now + 200 })
  assert.equal(r1.allowed, true)
  assert.equal(r2.allowed, true)
  assert.equal(r3.allowed, false)
  assert.ok(r3.retryAfterSec >= 1)

  await realtime.setEphemeral('presence:ws-1:u-1', 'online', 5_000)
  assert.equal(await realtime.getEphemeral('presence:ws-1:u-1'), 'online')
  await realtime.deleteEphemeral('presence:ws-1:u-1')
  assert.equal(await realtime.getEphemeral('presence:ws-1:u-1'), null)

  assert.equal(await realtime.acquireLock('edit:p1', 'user-a', 5_000), true)
  assert.equal(await realtime.acquireLock('edit:p1', 'user-b', 5_000), false)
  assert.equal(await realtime.releaseLock('edit:p1', 'user-b'), false)
  assert.equal(await realtime.releaseLock('edit:p1', 'user-a'), true)
  assert.equal(await realtime.acquireLock('edit:p1', 'user-b', 5_000), true)
})

test('LocalFsBlobDriver supports CRUD, CAS dedup, path traversal guard, and signed asset tickets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-blob-driver-'))
  dirs.push(dir)
  const ctx = new Context()
  await ctx.plugin(blobPlugin, { rootDir: dir })
  const blob = getBlobPort(ctx)
  assert.ok(blob)
  assert.equal(blob.driver, 'local-fs')

  const meta = await blob.put('docs/hello.txt', 'hello biu')
  assert.equal(meta.key, 'docs/hello.txt')
  assert.equal(meta.size, 9)
  assert.equal((await blob.get('docs/hello.txt'))?.toString('utf8'), 'hello biu')
  assert.deepEqual(await blob.list('docs/'), ['docs/hello.txt'])

  await assert.rejects(() => blob.get('../etc/passwd'), /invalid blob key/)

  const cas1 = await blob.putCas(Buffer.from('same-bytes'), { ext: '.png' })
  const cas2 = await blob.putCas(Buffer.from('same-bytes'), { ext: '.png' })
  assert.equal(cas1.name, cas2.name)
  assert.equal(cas1.hash, cas2.hash)
  assert.equal((await blob.getCas(cas1.name))?.toString('utf8'), 'same-bytes')

  const now = 1_700_000_000_000
  const ticket = blob.signAssetTicket({ accountId: 'u1', workspaceId: 'ws1', ttlMs: 60_000, now })
  const url = blob.resolveDownloadUrl(cas1.name, ticket)
  const parsed = new URL(`http://localhost${url}`)
  assert.deepEqual(blob.verifyAssetTicket(parsed.searchParams, now + 1000), { accountId: 'u1', workspaceId: 'ws1' })
  assert.equal(blob.verifyAssetTicket(parsed.searchParams, now + 60_001), null)

  assert.equal(await blob.delete('docs/hello.txt'), true)
  assert.equal(await blob.head('docs/hello.txt'), null)
})

test('LocalFsBlobDriver CAS sharding, hint/extension parity, and named doc storage match asset-cas layout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-blob-cas-layout-'))
  dirs.push(dir)
  const ctx = new Context()
  await ctx.plugin(blobPlugin, { rootDir: dir })
  const driver = getBlobPort(ctx) as unknown as blobPlugin.LocalFsBlobDriver
  assert.ok(driver)

  const hashRoot = join(dir, 'hash')
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const stored = await driver.putCas(pngBytes, { ext: '.png', rootDir: hashRoot })
  assert.equal(stored.name, hashedAssetName(pngBytes, 'shot.png'))
  assert.deepEqual(readFileSync(join(hashRoot, hashedAssetRel(stored.name))), pngBytes)
  assert.deepEqual(await driver.getCas(stored.name, { rootDir: hashRoot }), pngBytes)

  // Extensionless hint produces raw sha256 filename (matching writeContentAddressed)
  const plainBytes = Buffer.from('plain-content')
  const noExt = await driver.putCas(plainBytes, { hint: 'README', rootDir: hashRoot })
  assert.equal(noExt.name, hashedAssetName(plainBytes, 'README'))
  assert.equal(noExt.name.includes('.'), false)
  assert.deepEqual(await driver.getCas(noExt.name, { rootDir: hashRoot }), plainBytes)

  // Invalid / traversal CAS names return null
  assert.equal(await driver.getCas('../escape.png', { rootDir: hashRoot }), null)
  assert.equal(await driver.getCas('not-a-hash.png', { rootDir: hashRoot }), null)

  // Named doc storage under name/ with atomic overwrite and no leftover temp files
  const first = await driver.put('name/画板-ab.json', '{"v":1}', { contentType: 'application/json', rootDir: dir })
  assert.equal(first.key, 'name/画板-ab.json')
  assert.equal(readFileSync(join(dir, 'name', '画板-ab.json'), 'utf8'), '{"v":1}')
  const second = await driver.put('name/画板-ab.json', '{"v":2}', { contentType: 'application/json', rootDir: dir })
  assert.notEqual(second.etag, first.etag)
  assert.equal((await driver.get('name/画板-ab.json', { rootDir: dir }))?.toString('utf8'), '{"v":2}')
  assert.ok(await driver.head('name/画板-ab.json', { rootDir: dir }))
  assert.deepEqual(readdirSync(join(dir, 'name')), ['画板-ab.json'])
  assert.equal(await driver.delete('name/画板-ab.json', { rootDir: dir }), true)
  assert.equal(await driver.get('name/画板-ab.json', { rootDir: dir }), null)
})
