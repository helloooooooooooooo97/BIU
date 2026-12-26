/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { CollabStore } from './store.ts'

test('CollabStore plugin activation is strictly per-account without workspace default inheritance', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-act-plugin-'))
  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  try {
    const store = new CollabStore(driver)
    const alice = await store.registerAsync('Alice', Date.now(), 'secret123', 'alice@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'Main')
    const bob = await store.registerAsync('Bob', Date.now(), 'secret123', 'bob@example.com')
    await store.addMemberAsync(alice.id, ws.id, bob.id)

    // Alice 开启插件：只影响 Alice，不自动继承给 Bob
    await store.setPluginLoadAsync(alice.id, ws.id, 'page-poll', true)
    assert.equal(await store.canAccessPluginAsync(alice.id, ws.id, 'page-poll'), true)
    assert.equal(await store.canAccessPluginAsync(bob.id, ws.id, 'page-poll'), false)
    assert.equal((await store.pluginLoadsForAsync(alice.id, ws.id)).includes('page-poll'), true)
    assert.equal((await store.pluginLoadsForAsync(bob.id, ws.id)).includes('page-poll'), false)
    assert.equal((await store.loadedPluginIdsAsync()).includes('page-poll'), true)

    // Bob 自己开启后，Bob 与 Alice 各自独立开关、互不影响
    await store.setPluginLoadAsync(bob.id, ws.id, 'page-poll', true)
    assert.equal(await store.canAccessPluginAsync(bob.id, ws.id, 'page-poll'), true)

    await store.setPluginLoadAsync(bob.id, ws.id, 'page-poll', false)
    assert.equal(await store.canAccessPluginAsync(bob.id, ws.id, 'page-poll'), false)
    assert.equal(await store.canAccessPluginAsync(alice.id, ws.id, 'page-poll'), true)
  } finally {
    await driver.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
