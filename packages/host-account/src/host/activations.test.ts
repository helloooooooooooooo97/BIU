/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openAndMigrateBiu } from '@biu/host-plugin-loader/data-dir'
import { CollabStore } from './store.ts'

test('CollabStore plugin activation is strictly per-account without workspace default inheritance', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-act-plugin-'))
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  try {
    const store = new CollabStore(db)
    const alice = store.register('Alice', Date.now(), 'secret123', 'alice@example.com')
    const ws = store.createWorkspace(alice.id, 'Main')
    const bob = store.register('Bob', Date.now(), 'secret123', 'bob@example.com')
    store.addMember(alice.id, ws.id, bob.id)

    assert.equal(store.canManageWorkspaceActivation(alice.id, ws.id), true)
    assert.equal(store.canManageWorkspaceActivation(bob.id, ws.id), false)

    // Alice 开启插件：只影响 Alice，不自动继承给 Bob
    store.setPluginLoad(alice.id, ws.id, 'page-poll', true)
    assert.equal(store.canAccessPlugin(alice.id, ws.id, 'page-poll'), true)
    assert.equal(store.canAccessPlugin(bob.id, ws.id, 'page-poll'), false)
    assert.equal(store.pluginLoadsFor(alice.id, ws.id).includes('page-poll'), true)
    assert.equal(store.pluginLoadsFor(bob.id, ws.id).includes('page-poll'), false)
    assert.equal(store.loadedPluginIds().includes('page-poll'), true)

    // 批量为 Bob 开启后，Bob 与 Alice 各自独立开关、互不影响
    store.setPluginLoad(bob.id, ws.id, 'page-poll', true)
    assert.equal(store.canAccessPlugin(bob.id, ws.id, 'page-poll'), true)

    store.setPluginLoad(bob.id, ws.id, 'page-poll', false)
    assert.equal(store.canAccessPlugin(bob.id, ws.id, 'page-poll'), false)
    assert.equal(store.canAccessPlugin(alice.id, ws.id, 'page-poll'), true)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CollabStore.channelBatchParticipants resolves both account members and channel agents for non-dynamic batch activation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-act-batch-'))
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  try {
    const store = new CollabStore(db)
    const alice = store.register('Alice', Date.now(), 'secret123', 'alice@example.com')
    const ws = store.createWorkspace(alice.id, 'Main')
    const bob = store.register('Bob', Date.now(), 'secret123', 'bob@example.com')
    store.addMember(alice.id, ws.id, bob.id)

    const now = Date.now()
    db.prepare(
      `INSERT INTO channels (id, workspace_id, name, kind, access_mode, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 'channel', 'private', ?, ?, ?)`,
    ).run('ch-dev', ws.id, '研发群', alice.id, now, now)
    db.prepare(
      `INSERT INTO channel_members (channel_id, member_type, member_id, role, added_by, added_at)
       VALUES (?, 'account', ?, 'owner', ?, ?),
              (?, 'account', ?, 'member', ?, ?),
              (?, 'agent', ?, 'member', ?, ?)`,
    ).run('ch-dev', alice.id, alice.id, now, 'ch-dev', bob.id, alice.id, now, 'ch-dev', 'ag-reviewer', alice.id, now)

    const resolved = store.channelBatchParticipants(ws.id, 'ch-dev')
    assert.deepEqual(resolved.accountIds.sort(), [alice.id, bob.id].sort())
    assert.deepEqual(resolved.agentIds, ['ag-reviewer'])
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
