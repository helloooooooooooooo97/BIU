/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  ResourceActivationStore,
  resolveAgentActivation,
  resolveViewerActivation,
} from './activation.ts'
import { createLatestSchema } from './biu-schema.ts'

test('ResourceActivationStore & resolvers enforce workspace default, personal override, target modes, and agent reverse-override', () => {
  const db = new DatabaseSync(':memory:')
  try {
    createLatestSchema(db)
    const store = new ResourceActivationStore(db)

    // 1. 管理员设为空间默认 + 指定代理 [ag-1]
    store.setRule({
      workspaceId: 'ws-1',
      resourceKind: 'skill',
      resourceId: 'deploy-guide',
      scopeKind: 'workspace',
      enabled: true,
      targetMode: 'selected',
      agentIds: ['ag-1'],
      updatedBy: 'admin-1',
    })
    assert.deepEqual(store.workspaceDefaultEnabledIds('skill', 'ws-1'), ['deploy-guide'])

    const bobViewer = resolveViewerActivation(
      'skill',
      store.bundleFor({ workspaceId: 'ws-1', resourceKind: 'skill', resourceId: 'deploy-guide', accountId: 'bob' }),
      false,
    )
    assert.equal(bobViewer.enabled, true)
    assert.equal(bobViewer.source, 'workspace')
    assert.equal(bobViewer.summary, '空间默认 · 1 个代理')

    // ag-1 命中，ag-2 未命中
    const ag1 = resolveAgentActivation(
      'skill',
      store.bundleFor({ workspaceId: 'ws-1', resourceKind: 'skill', resourceId: 'deploy-guide', accountId: 'bob' }),
      { agentId: 'ag-1', usePersonalOverride: true, legacyEnabled: false },
    )
    assert.equal(ag1.active, true)
    assert.equal(ag1.autoInject, true)
    const ag2 = resolveAgentActivation(
      'skill',
      store.bundleFor({ workspaceId: 'ws-1', resourceKind: 'skill', resourceId: 'deploy-guide', accountId: 'bob' }),
      { agentId: 'ag-2', usePersonalOverride: true, legacyEnabled: false },
    )
    assert.equal(ag2.active, false)

    // 2. 成员 Bob 个人关闭覆盖空间默认
    store.setRule({
      workspaceId: 'ws-1',
      resourceKind: 'skill',
      resourceId: 'deploy-guide',
      scopeKind: 'account',
      accountId: 'bob',
      enabled: false,
      updatedBy: 'bob',
    })
    const bobOffViewer = resolveViewerActivation(
      'skill',
      store.bundleFor({ workspaceId: 'ws-1', resourceKind: 'skill', resourceId: 'deploy-guide', accountId: 'bob' }),
      false,
    )
    assert.equal(bobOffViewer.enabled, false)
    assert.equal(bobOffViewer.summary, '空间默认（已个人关闭）')

    // 3. 单个 Agent 反向覆盖：即使全局/个人都关闭，ag-2 单独开启仍强制生效（不继承全局关闭）
    store.setRule({
      workspaceId: 'ws-1',
      resourceKind: 'skill',
      resourceId: 'deploy-guide',
      scopeKind: 'agent',
      accountId: 'bob',
      agentId: 'ag-2',
      enabled: true,
      updatedBy: 'bob',
    })
    const ag2OverrideOn = resolveAgentActivation(
      'skill',
      store.bundleFor({ workspaceId: 'ws-1', resourceKind: 'skill', resourceId: 'deploy-guide', accountId: 'bob' }),
      { agentId: 'ag-2', usePersonalOverride: true, legacyEnabled: false },
    )
    assert.equal(ag2OverrideOn.active, true)
    assert.equal(ag2OverrideOn.autoInject, true)
    assert.equal(ag2OverrideOn.reason, 'agent-on')
    assert.equal(ag2OverrideOn.sourceLabel, '本代理单独开启')

    // 4. manual 模式：active=true（显式调用可用），autoInject=false（不自动塞进上下文）
    store.setRule({
      workspaceId: 'ws-1',
      resourceKind: 'mcp',
      resourceId: 'prod-db',
      scopeKind: 'workspace',
      enabled: true,
      targetMode: 'manual',
      updatedBy: 'admin-1',
    })
    const manualAct = resolveAgentActivation(
      'mcp',
      store.bundleFor({ workspaceId: 'ws-1', resourceKind: 'mcp', resourceId: 'prod-db', accountId: 'bob' }),
      { agentId: 'ag-1', usePersonalOverride: true, legacyEnabled: false },
    )
    assert.equal(manualAct.active, true)
    assert.equal(manualAct.autoInject, false)
    assert.equal(manualAct.reason, 'manual')

    // 5. 群聊非归属人触发（usePersonalOverride=false）：不受归属人个人开关影响，遵守空间默认 + 代理覆盖
    store.setRule({
      workspaceId: 'ws-1',
      resourceKind: 'mcp',
      resourceId: 'prod-db',
      scopeKind: 'agent',
      accountId: 'alice',
      agentId: 'ag-alice',
      enabled: false,
      updatedBy: 'alice',
    })
    const channelOther = resolveAgentActivation(
      'mcp',
      store.bundleFor({
        workspaceId: 'ws-1',
        resourceKind: 'mcp',
        resourceId: 'prod-db',
        accountId: 'bob',
        agentOwnerAccountId: 'alice',
      }),
      { agentId: 'ag-alice', usePersonalOverride: false, legacyEnabled: false },
    )
    assert.equal(channelOther.active, false)
    assert.equal(channelOther.reason, 'agent-off')
  } finally {
    db.close()
  }
})
