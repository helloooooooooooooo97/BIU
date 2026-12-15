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

    assert.equal(await store.canManageWorkspaceActivationAsync(alice.id, ws.id), true)
    assert.equal(await store.canManageWorkspaceActivationAsync(bob.id, ws.id), false)

    // Alice 开启插件：只影响 Alice，不自动继承给 Bob
    await store.setPluginLoadAsync(alice.id, ws.id, 'page-poll', true)
    assert.equal(await store.canAccessPluginAsync(alice.id, ws.id, 'page-poll'), true)
    assert.equal(await store.canAccessPluginAsync(bob.id, ws.id, 'page-poll'), false)
    assert.equal((await store.pluginLoadsForAsync(alice.id, ws.id)).includes('page-poll'), true)
    assert.equal((await store.pluginLoadsForAsync(bob.id, ws.id)).includes('page-poll'), false)
    assert.equal((await store.loadedPluginIdsAsync()).includes('page-poll'), true)

    // 批量为 Bob 开启后，Bob 与 Alice 各自独立开关、互不影响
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

test('CollabStore.channelBatchParticipantsAsync resolves both account members and channel agents for non-dynamic batch activation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-act-batch-'))
  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  try {
    const store = new CollabStore(driver)
    const alice = await store.registerAsync('Alice', Date.now(), 'secret123', 'alice@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'Main')
    const bob = await store.registerAsync('Bob', Date.now(), 'secret123', 'bob@example.com')
    await store.addMemberAsync(alice.id, ws.id, bob.id)

    const now = Date.now()
    const wsDriver = driver.forWorkspace(ws.id)
    await wsDriver.execute(
      `INSERT INTO channels (id, workspace_id, name, kind, access_mode, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 'channel', 'private', ?, ?, ?)`,
      ['ch-dev', ws.id, '研发群', alice.id, now, now],
    )
    await wsDriver.execute(
      `INSERT INTO channel_members (channel_id, member_type, member_id, role, added_by, added_at)
       VALUES (?, 'account', ?, 'owner', ?, ?),
              (?, 'account', ?, 'member', ?, ?),
              (?, 'agent', ?, 'member', ?, ?)`,
      ['ch-dev', alice.id, alice.id, now, 'ch-dev', bob.id, alice.id, now, 'ch-dev', 'ag-reviewer', alice.id, now],
    )

    const resolved = await store.channelBatchParticipantsAsync(ws.id, 'ch-dev')
    assert.deepEqual(resolved.accountIds.sort(), [alice.id, bob.id].sort())
    assert.deepEqual(resolved.agentIds, ['ag-reviewer'])
  } finally {
    await driver.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
