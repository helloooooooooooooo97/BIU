/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openAndMigrateBiu } from '@biu/host-plugin-loader/data-dir'
import { CollabStore } from './store.ts'

test('CollabStore plugin workspace default enables for all members and honors personal override off', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-act-plugin-'))
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  try {
    const store = new CollabStore(db)
    const alice = store.register('Alice', Date.now(), 'secret123', 'alice@example.com')
    const ws = store.createWorkspace(alice.id, 'Main')
    const bob = store.register('Bob', Date.now(), 'secret123', 'bob@example.com')
    store.addMember(alice.id, ws.id, bob.id)

    // 权限校验：Alice 是 owner 可设空间默认，Bob 是普通成员不可设
    assert.equal(store.canManageWorkspaceActivation(alice.id, ws.id), true)
    assert.equal(store.canManageWorkspaceActivation(bob.id, ws.id), false)

    // 把空间共享插件设为「空间默认启用」
    store.authorization.attach(
      { type: 'account', accountId: alice.id, workspaceId: ws.id },
      { type: 'record', workspaceId: ws.id, collection: '/plugins', recordId: 'page-poll' },
      { accessMode: 'members' },
    )
    store.activations.setRule({
      workspaceId: ws.id,
      resourceKind: 'plugin',
      resourceId: 'page-poll',
      scopeKind: 'workspace',
      enabled: true,
      updatedBy: alice.id,
    })

    // Alice 和 Bob 均自动生效，且出现在 loadedPluginIds 中（供重启 restore 挂载）
    assert.equal(store.canAccessPlugin(alice.id, ws.id, 'page-poll'), true)
    assert.equal(store.canAccessPlugin(bob.id, ws.id, 'page-poll'), true)
    assert.equal(store.pluginLoadsFor(bob.id, ws.id).includes('page-poll'), true)
    assert.equal(store.loadedPluginIds().includes('page-poll'), true)

    // Bob 个人覆盖关闭：只关 Bob，不影响 Alice
    store.setPluginLoad(bob.id, ws.id, 'page-poll', false)
    assert.equal(store.canAccessPlugin(bob.id, ws.id, 'page-poll'), false)
    assert.equal(store.pluginLoadsFor(bob.id, ws.id).includes('page-poll'), false)
    assert.equal(store.canAccessPlugin(alice.id, ws.id, 'page-poll'), true)

    // Bob 再次开启：恢复继承空间默认
    store.setPluginLoad(bob.id, ws.id, 'page-poll', true)
    assert.equal(store.canAccessPlugin(bob.id, ws.id, 'page-poll'), true)

    // 私人插件即使有 workspace 规则也不得越权暴露给非归属人
    store.authorization.attach(
      { type: 'account', accountId: alice.id, workspaceId: ws.id },
      { type: 'record', workspaceId: ws.id, collection: '/plugins', recordId: 'alice-secret' },
      { accessMode: 'private' },
    )
    store.activations.setRule({
      workspaceId: ws.id,
      resourceKind: 'plugin',
      resourceId: 'alice-secret',
      scopeKind: 'workspace',
      enabled: true,
      updatedBy: alice.id,
    })
    assert.equal(store.canAccessPlugin(bob.id, ws.id, 'alice-secret'), false)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
