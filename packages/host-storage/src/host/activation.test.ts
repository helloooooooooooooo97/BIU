/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import {
  ResourceActivationStore,
  resolveAgentActivation,
  resolveViewerActivation,
} from './activation.ts'
import { PostgresSqlDriver } from '@biu/host-drivers-cloud/pg-driver'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'

test('ResourceActivationStore & resolvers apply independent personal and per-agent switches without workspace inheritance', async () => {
  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  try {
    const store = new ResourceActivationStore(driver)

    // 1. 成员 Bob 启用并指定代理 [ag-1]
    await store.setRuleAsync({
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
      await store.bundleForAsync({ workspaceId: 'ws-1', resourceKind: 'skill', resourceId: 'deploy-guide', accountId: 'bob' }),
      false,
    )
    assert.equal(bobViewer.enabled, true)
    assert.equal(bobViewer.source, 'personal')
    assert.equal(bobViewer.summary, '1 个代理')

    // Alice 不受 Bob 个人规则影响
    const aliceViewer = resolveViewerActivation(
      'skill',
      await store.bundleForAsync({ workspaceId: 'ws-1', resourceKind: 'skill', resourceId: 'deploy-guide', accountId: 'alice' }),
      false,
    )
    assert.equal(aliceViewer.enabled, false)
    assert.equal(aliceViewer.summary, '停用')

    // ag-1 命中，ag-2 未命中
    const ag1 = resolveAgentActivation(
      'skill',
      await store.bundleForAsync({ workspaceId: 'ws-1', resourceKind: 'skill', resourceId: 'deploy-guide', accountId: 'bob' }),
      { agentId: 'ag-1', usePersonalOverride: true, legacyEnabled: false },
    )
    assert.equal(ag1.active, true)
    assert.equal(ag1.autoInject, true)
    assert.equal(ag1.sourceLabel, '已开启')
    const ag2 = resolveAgentActivation(
      'skill',
      await store.bundleForAsync({ workspaceId: 'ws-1', resourceKind: 'skill', resourceId: 'deploy-guide', accountId: 'bob' }),
      { agentId: 'ag-2', usePersonalOverride: true, legacyEnabled: false },
    )
    assert.equal(ag2.active, false)
    assert.equal(ag2.sourceLabel, '已关闭')

    // 2. 单个 Agent 独立开启：ag-2 设为 enabled=true 直接生效
    await store.setRuleAsync({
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
      await store.bundleForAsync({ workspaceId: 'ws-1', resourceKind: 'skill', resourceId: 'deploy-guide', accountId: 'bob' }),
      { agentId: 'ag-2', usePersonalOverride: true, legacyEnabled: false },
    )
    assert.equal(ag2On.active, true)
    assert.equal(ag2On.autoInject, true)
    assert.equal(ag2On.reason, 'agent-on')
    assert.equal(ag2On.sourceLabel, '已开启')

    // 3. manual 模式：active=true（显式调用可用），autoInject=false（不自动注入）
    await store.setRuleAsync({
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
      await store.bundleForAsync({ workspaceId: 'ws-1', resourceKind: 'mcp', resourceId: 'prod-db', accountId: 'bob' }),
      { agentId: 'ag-1', usePersonalOverride: true, legacyEnabled: false },
    )
    assert.equal(manualAct.active, true)
    assert.equal(manualAct.autoInject, false)
    assert.equal(manualAct.reason, 'manual')
    assert.equal(manualAct.sourceLabel, '仅手动')

    // 4. 单个 Agent 独立关闭：优先于默认状态
    await store.setRuleAsync({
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
      await store.bundleForAsync({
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
    await driver.close()
  }
})

test('ResourceActivationStore executes zero runtime DDL and filters bundlesForKindAsync by account_id in SQL', async () => {
  const rawDriver = new SqliteAsyncDriver({ path: ':memory:' })
  const execRawCalls: string[] = []
  const querySqls: string[] = []
  const trackedDriver = new Proxy(rawDriver, {
    get(target, prop, receiver) {
      if (prop === 'execRaw') {
        return (sql: string) => {
          execRawCalls.push(sql)
          return target.execRaw(sql)
        }
      }
      if (prop === 'query') {
        return <T = Record<string, unknown>>(sql: string, params?: readonly unknown[]) => {
          querySqls.push(sql)
          return target.query<T>(sql, params)
        }
      }
      const val = Reflect.get(target, prop, receiver)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })
  try {
    const store = new ResourceActivationStore(trackedDriver)
    await store.setRuleAsync({
      workspaceId: 'ws-1',
      resourceKind: 'plugin',
      resourceId: 'p-alice',
      scopeKind: 'account',
      accountId: 'alice',
      enabled: true,
    })
    await store.setRuleAsync({
      workspaceId: 'ws-1',
      resourceKind: 'plugin',
      resourceId: 'p-bob',
      scopeKind: 'account',
      accountId: 'bob',
      enabled: true,
    })
    await store.setRuleAsync({
      workspaceId: 'ws-1',
      resourceKind: 'plugin',
      resourceId: 'p-shared',
      scopeKind: 'agent',
      accountId: 'bob',
      agentId: 'ag-bob',
      enabled: false,
    })

    // Driver owns schema DDL — store never runs execRaw on writes or reads
    assert.equal(execRawCalls.length, 0)

    querySqls.length = 0
    const aliceBundles = await store.bundlesForKindAsync({ workspaceId: 'ws-1', resourceKind: 'plugin', accountId: 'alice' })
    assert.equal(execRawCalls.length, 0, 'reads must not run runtime DDL')
    assert.equal(aliceBundles.has('p-alice'), true)
    assert.equal(aliceBundles.has('p-bob'), false, 'other accounts rows must be filtered out in SQL')
    assert.match(querySqls[0] ?? '', /account_id\s*=\s*\?/)

    // When agentOwnerAccountId differs, SQL uses IN (?, ?) and includes agent owner's agent override
    querySqls.length = 0
    const crossBundles = await store.bundlesForKindAsync({
      workspaceId: 'ws-1',
      resourceKind: 'plugin',
      accountId: 'alice',
      agentOwnerAccountId: 'bob',
    })
    assert.match(querySqls[0] ?? '', /account_id\s+IN\s*\(\?,\s*\?\)/i)
    assert.equal(crossBundles.get('p-shared')?.agentRules.get('ag-bob'), false)
  } finally {
    await rawDriver.close()
  }
})

test('C7: deleteResourceForWorkspaceAsync isolates deletion to one workspace and hasAnyEnabledRuleAcrossWorkspacesAsync checks cross-workspace state', async () => {
  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  try {
    const store = new ResourceActivationStore(driver)

    await store.setRuleAsync({
      workspaceId: 'ws-a',
      resourceKind: 'plugin',
      resourceId: 'shared-plugin',
      scopeKind: 'account',
      accountId: 'alice',
      enabled: true,
    })
    await store.setRuleAsync({
      workspaceId: 'ws-b',
      resourceKind: 'plugin',
      resourceId: 'shared-plugin',
      scopeKind: 'account',
      accountId: 'bob',
      enabled: true,
    })

    assert.equal(await store.hasAnyEnabledRuleAcrossWorkspacesAsync('plugin', 'shared-plugin'), true)
    assert.equal(
      await store.hasAnyEnabledRuleAcrossWorkspacesAsync('plugin', 'shared-plugin', { workspaceId: 'ws-a' }),
      true,
    )

    // Deleting for ws-a must NOT touch ws-b
    await store.deleteResourceForWorkspaceAsync('ws-a', 'plugin', 'shared-plugin')
    assert.equal(await store.hasAnyEnabledRuleAsync('ws-a', 'plugin', 'shared-plugin'), false)
    assert.equal(await store.hasAnyEnabledRuleAsync('ws-b', 'plugin', 'shared-plugin'), true)
    assert.equal(await store.hasAnyEnabledRuleAcrossWorkspacesAsync('plugin', 'shared-plugin'), true)
    assert.equal(
      await store.hasAnyEnabledRuleAcrossWorkspacesAsync('plugin', 'shared-plugin', { workspaceId: 'ws-b' }),
      false,
    )

    // Empty workspaceId must be a no-op (never falls back to global delete)
    await store.deleteResourceForWorkspaceAsync('   ', 'plugin', 'shared-plugin')
    assert.equal(await store.hasAnyEnabledRuleAsync('ws-b', 'plugin', 'shared-plugin'), true)
  } finally {
    await driver.close()
  }
})

async function exerciseAsyncActivationStore(store: ResourceActivationStore) {
  await store.setRuleAsync({
    workspaceId: 'ws-a',
    resourceKind: 'skill',
    resourceId: 'deploy-guide',
    scopeKind: 'account',
    accountId: 'bob',
    enabled: true,
    targetMode: 'selected',
    agentIds: ['ag-1'],
    updatedBy: 'bob',
  })
  await store.setRuleAsync({
    workspaceId: 'ws-a',
    resourceKind: 'skill',
    resourceId: 'deploy-guide',
    scopeKind: 'agent',
    accountId: 'alice',
    agentId: 'ag-2',
    enabled: false,
    updatedBy: 'alice',
  })
  await store.setRuleAsync({
    workspaceId: 'ws-b',
    resourceKind: 'skill',
    resourceId: 'deploy-guide',
    scopeKind: 'account',
    accountId: 'carol',
    enabled: true,
    updatedBy: 'carol',
  })

  const bundle = await store.bundleForAsync({
    workspaceId: 'ws-a',
    resourceKind: 'skill',
    resourceId: 'deploy-guide',
    accountId: 'bob',
    agentOwnerAccountId: 'alice',
  })
  assert.equal(bundle.personalRule?.enabled, true)
  assert.equal(bundle.personalRule?.targetMode, 'selected')
  assert.deepEqual(bundle.personalRule?.agentIds, ['ag-1'])
  assert.equal(bundle.agentRules.get('ag-2'), false)

  const byKind = await store.bundlesForKindAsync({
    workspaceId: 'ws-a',
    resourceKind: 'skill',
    accountId: 'bob',
    agentOwnerAccountId: 'alice',
  })
  assert.equal(byKind.get('deploy-guide')?.personalRule?.enabled, true)
  assert.equal(byKind.get('deploy-guide')?.agentRules.get('ag-2'), false)

  assert.equal(await store.hasAnyEnabledRuleAsync('ws-a', 'skill', 'deploy-guide'), true)
  assert.equal(
    await store.hasAnyEnabledRuleAcrossWorkspacesAsync('skill', 'deploy-guide', { workspaceId: 'ws-a' }),
    true,
  )

  await store.deleteResourceForWorkspaceAsync('ws-a', 'skill', 'deploy-guide')
  assert.equal(await store.hasAnyEnabledRuleAsync('ws-a', 'skill', 'deploy-guide'), false)
  assert.equal(await store.hasAnyEnabledRuleAsync('ws-b', 'skill', 'deploy-guide'), true)
  assert.equal(
    await store.hasAnyEnabledRuleAcrossWorkspacesAsync('skill', 'deploy-guide', { workspaceId: 'ws-b' }),
    false,
  )

  await store.clearRuleAsync({
    workspaceId: 'ws-b',
    resourceKind: 'skill',
    resourceId: 'deploy-guide',
    scopeKind: 'account',
    accountId: 'carol',
  })
  assert.equal(await store.hasAnyEnabledRuleAcrossWorkspacesAsync('skill', 'deploy-guide'), false)

  // Sync methods have been completely removed from ResourceActivationStore
  assert.equal('hasAnyEnabledRule' in store, false)
}

test('ResourceActivationStore runs natively async via SqliteAsyncDriver without sync DatabaseSync', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-act-sqlite-'))
  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  try {
    const store = new ResourceActivationStore(driver)
    await exerciseAsyncActivationStore(store)
  } finally {
    await driver.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

const DOCKER_ENV = {
  ...process.env,
  PATH: `${process.env.PATH ?? ''}:/usr/local/bin:/opt/homebrew/bin`,
}

function resolveDockerBin(): string | null {
  if (process.env.BIU_SKIP_DOCKER_E2E === '1') return null
  for (const bin of ['/usr/local/bin/docker', 'docker']) {
    try {
      execFileSync(bin, ['info', '--format', '{{.ServerVersion}}'], {
        env: DOCKER_ENV,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5_000,
      })
      return bin
    } catch {
      /* try next */
    }
  }
  return null
}

async function waitForPostgres(pgUrl: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastErr: unknown
  while (Date.now() < deadline) {
    const pool = new Pool({ connectionString: pgUrl, max: 1, connectionTimeoutMillis: 2_000 })
    try {
      await pool.query('SELECT 1 AS ok')
      await pool.end()
      return
    } catch (err) {
      lastErr = err
      await pool.end().catch(() => undefined)
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  throw new Error(`PostgreSQL did not become ready within ${timeoutMs}ms: ${String(lastErr)}`)
}

const dockerBin = resolveDockerBin()

test.skipIf(!dockerBin)(
  'ResourceActivationStore runs natively async via PostgresSqlDriver on PostgreSQL 16',
  async () => {
    const containerId = execFileSync(
      dockerBin!,
      [
        'run',
        '-d',
        '--rm',
        '-e',
        'POSTGRES_USER=biu',
        '-e',
        'POSTGRES_PASSWORD=biu',
        '-e',
        'POSTGRES_DB=biu_activation_test',
        '-p',
        '127.0.0.1::5432',
        'postgres:16-alpine',
      ],
      { env: DOCKER_ENV, encoding: 'utf8', timeout: 20_000 },
    ).trim()
    try {
      const portOut = execFileSync(dockerBin!, ['port', containerId, '5432/tcp'], {
        env: DOCKER_ENV,
        encoding: 'utf8',
        timeout: 5_000,
      }).trim()
      const port = Number(/:(\d+)\s*$/.exec(portOut.split(/\r?\n/)[0] ?? '')?.[1] ?? 0)
      const pgUrl = `postgres://biu:biu@127.0.0.1:${port}/biu_activation_test`
      await waitForPostgres(pgUrl)
      const driver = new PostgresSqlDriver(pgUrl, { max: 4 })
      try {
        const store = new ResourceActivationStore(driver)
        await exerciseAsyncActivationStore(store)
      } finally {
        await driver.close()
      }
    } finally {
      try {
        execFileSync(dockerBin!, ['rm', '-f', containerId], { env: DOCKER_ENV, stdio: 'ignore', timeout: 10_000 })
      } catch {
        /* ignore */
      }
    }
  },
  60_000,
)
