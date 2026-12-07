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

test('ResourceActivationStore & resolvers apply independent personal and per-agent switches without workspace inheritance', () => {
  const db = new DatabaseSync(':memory:')
  try {
    createLatestSchema(db)
    const store = new ResourceActivationStore(db)

    // 1. 成员 Bob 启用并指定代理 [ag-1]
    store.setRule({
      workspaceId: 'ws-1',
      resourceKind: 'skill',
      resourceId: 'deploy-guide',
      scopeKind: 'account',
      accountId: 'bob',
      enabled: true,
      targetMode: 'selected',
      agentIds: ['ag-1'],
      updatedBy: 'bob',
    })

    const bobViewer = resolveViewerActivation(
      'skill',
      store.bundleFor({ workspaceId: 'ws-1', resourceKind: 'skill', resourceId: 'deploy-guide', accountId: 'bob' }),
      false,
    )
    assert.equal(bobViewer.enabled, true)
    assert.equal(bobViewer.source, 'personal')
    assert.equal(bobViewer.summary, '1 个代理')

    // Alice 不受 Bob 个人规则影响
    const aliceViewer = resolveViewerActivation(
      'skill',
      store.bundleFor({ workspaceId: 'ws-1', resourceKind: 'skill', resourceId: 'deploy-guide', accountId: 'alice' }),
      false,
    )
    assert.equal(aliceViewer.enabled, false)
    assert.equal(aliceViewer.summary, '停用')

    // ag-1 命中，ag-2 未命中
    const ag1 = resolveAgentActivation(
      'skill',
      store.bundleFor({ workspaceId: 'ws-1', resourceKind: 'skill', resourceId: 'deploy-guide', accountId: 'bob' }),
      { agentId: 'ag-1', usePersonalOverride: true, legacyEnabled: false },
    )
    assert.equal(ag1.active, true)
    assert.equal(ag1.autoInject, true)
    assert.equal(ag1.sourceLabel, '已开启')
    const ag2 = resolveAgentActivation(
      'skill',
      store.bundleFor({ workspaceId: 'ws-1', resourceKind: 'skill', resourceId: 'deploy-guide', accountId: 'bob' }),
      { agentId: 'ag-2', usePersonalOverride: true, legacyEnabled: false },
    )
    assert.equal(ag2.active, false)
    assert.equal(ag2.sourceLabel, '已关闭')

    // 2. 单个 Agent 独立开启：ag-2 设为 enabled=true 直接生效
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
    const ag2On = resolveAgentActivation(
      'skill',
      store.bundleFor({ workspaceId: 'ws-1', resourceKind: 'skill', resourceId: 'deploy-guide', accountId: 'bob' }),
      { agentId: 'ag-2', usePersonalOverride: true, legacyEnabled: false },
    )
    assert.equal(ag2On.active, true)
    assert.equal(ag2On.autoInject, true)
    assert.equal(ag2On.reason, 'agent-on')
    assert.equal(ag2On.sourceLabel, '已开启')

    // 3. manual 模式：active=true（显式调用可用），autoInject=false（不自动注入）
    store.setRule({
      workspaceId: 'ws-1',
      resourceKind: 'mcp',
      resourceId: 'prod-db',
      scopeKind: 'account',
      accountId: 'bob',
      enabled: true,
      targetMode: 'manual',
      updatedBy: 'bob',
    })
    const manualAct = resolveAgentActivation(
      'mcp',
      store.bundleFor({ workspaceId: 'ws-1', resourceKind: 'mcp', resourceId: 'prod-db', accountId: 'bob' }),
      { agentId: 'ag-1', usePersonalOverride: true, legacyEnabled: false },
    )
    assert.equal(manualAct.active, true)
    assert.equal(manualAct.autoInject, false)
    assert.equal(manualAct.reason, 'manual')
    assert.equal(manualAct.sourceLabel, '仅手动')

    // 4. 单个 Agent 独立关闭：优先于默认状态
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
      { agentId: 'ag-alice', usePersonalOverride: false, legacyEnabled: true },
    )
    assert.equal(channelOther.active, false)
    assert.equal(channelOther.reason, 'agent-off')
    assert.equal(channelOther.sourceLabel, '已关闭')
  } finally {
    db.close()
  }
})

test('ResourceActivationStore caches DDL per handle via WeakSet and filters bundlesForKind by account_id in SQL', () => {
  const rawDb = new DatabaseSync(':memory:')
  const execCalls: string[] = []
  const querySqls: string[] = []
  const trackedDb = new Proxy(rawDb, {
    get(target, prop, receiver) {
      if (prop === 'exec') {
        return (sql: string) => {
          execCalls.push(sql)
          return target.exec(sql)
        }
      }
      if (prop === 'prepare') {
        return (sql: string) => {
          querySqls.push(sql)
          return target.prepare(sql)
        }
      }
      const val = Reflect.get(target, prop, receiver)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })
  try {
    const store = new ResourceActivationStore(trackedDb)
    store.setRule({
      workspaceId: 'ws-1',
      resourceKind: 'plugin',
      resourceId: 'p-alice',
      scopeKind: 'account',
      accountId: 'alice',
      enabled: true,
    })
    store.setRule({
      workspaceId: 'ws-1',
      resourceKind: 'plugin',
      resourceId: 'p-bob',
      scopeKind: 'account',
      accountId: 'bob',
      enabled: true,
    })
    store.setRule({
      workspaceId: 'ws-1',
      resourceKind: 'plugin',
      resourceId: 'p-shared',
      scopeKind: 'agent',
      accountId: 'bob',
      agentId: 'ag-bob',
      enabled: false,
    })

    // DDL executed only once across multiple writes & reads
    assert.equal(execCalls.length, 1)

    querySqls.length = 0
    const aliceBundles = store.bundlesForKind({ workspaceId: 'ws-1', resourceKind: 'plugin', accountId: 'alice' })
    assert.equal(execCalls.length, 1, 'reads must not re-run DDL')
    assert.equal(aliceBundles.has('p-alice'), true)
    assert.equal(aliceBundles.has('p-bob'), false, 'other accounts rows must be filtered out in SQL')
    assert.match(querySqls[0] ?? '', /account_id\s*=\s*\?/)

    // When agentOwnerAccountId differs, SQL uses IN (?, ?) and includes agent owner's agent override
    querySqls.length = 0
    const crossBundles = store.bundlesForKind({
      workspaceId: 'ws-1',
      resourceKind: 'plugin',
      accountId: 'alice',
      agentOwnerAccountId: 'bob',
    })
    assert.match(querySqls[0] ?? '', /account_id\s+IN\s*\(\?,\s*\?\)/i)
    assert.equal(crossBundles.get('p-shared')?.agentRules.get('ag-bob'), false)
  } finally {
    rawDb.close()
  }
})

test('C7: deleteResourceForWorkspace isolates deletion to one workspace and hasAnyEnabledRuleAcrossWorkspaces checks cross-workspace state', () => {
  const db = new DatabaseSync(':memory:')
  try {
    createLatestSchema(db)
    const store = new ResourceActivationStore(db)

    store.setRule({
      workspaceId: 'ws-a',
      resourceKind: 'plugin',
      resourceId: 'shared-plugin',
      scopeKind: 'account',
      accountId: 'alice',
      enabled: true,
    })
    store.setRule({
      workspaceId: 'ws-b',
      resourceKind: 'plugin',
      resourceId: 'shared-plugin',
      scopeKind: 'account',
      accountId: 'bob',
      enabled: true,
    })

    assert.equal(store.hasAnyEnabledRuleAcrossWorkspaces('plugin', 'shared-plugin'), true)
    assert.equal(
      store.hasAnyEnabledRuleAcrossWorkspaces('plugin', 'shared-plugin', { workspaceId: 'ws-a' }),
      true,
    )

    // Deleting for ws-a must NOT touch ws-b
    store.deleteResourceForWorkspace('ws-a', 'plugin', 'shared-plugin')
    assert.equal(store.hasAnyEnabledRule('ws-a', 'plugin', 'shared-plugin'), false)
    assert.equal(store.hasAnyEnabledRule('ws-b', 'plugin', 'shared-plugin'), true)
    assert.equal(store.hasAnyEnabledRuleAcrossWorkspaces('plugin', 'shared-plugin'), true)
    assert.equal(
      store.hasAnyEnabledRuleAcrossWorkspaces('plugin', 'shared-plugin', { workspaceId: 'ws-b' }),
      false,
    )

    // Empty workspaceId must be a no-op (never falls back to global delete)
    store.deleteResourceForWorkspace('   ', 'plugin', 'shared-plugin')
    assert.equal(store.hasAnyEnabledRule('ws-b', 'plugin', 'shared-plugin'), true)
  } finally {
    db.close()
  }
})
