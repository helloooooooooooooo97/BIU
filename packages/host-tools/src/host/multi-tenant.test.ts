import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from 'cordis'
import { runWithAccount, runWithPlugin, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import * as tools from './index.ts'
import * as approvals from './approvals/index.ts'

test('ToolsService isolates agent mode and pinnedExtras per account', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)

  ctx.tools.register({
    name: 'bash',
    description: 'shell',
    parameters: { type: 'object', properties: {} },
    execute: async () => 'ok',
  })
  ctx.tools.register({
    name: 'db_list',
    description: 'list db',
    parameters: { type: 'object', properties: {} },
    execute: async () => 'ok',
  })
  ctx.tools.register({
    name: 'custom_search',
    description: 'search',
    parameters: { type: 'object', properties: {} },
    execute: async () => 'ok',
  })

  runWithAccount('acct-alice', () => {
    ctx.tools.setMode('file')
  })
  runWithAccount('acct-bob', () => {
    ctx.tools.setMode('minimal')
    ctx.tools.setPinnedExtras(['custom_search'])
  })

  // Alice only sees db_* tools; Bob sees bash + custom_search; Carol defaults to standard
  const aliceNames = runWithAccount('acct-alice', () => ctx.tools.names())
  const bobNames = runWithAccount('acct-bob', () => ctx.tools.names())
  const carolNames = runWithAccount('acct-carol', () => ctx.tools.names())

  assert.deepEqual(aliceNames, ['db_list'])
  assert.ok(bobNames.includes('bash'))
  assert.ok(bobNames.includes('custom_search'))
  assert.equal(bobNames.includes('db_list'), false)
  assert.equal(carolNames.length, 3)
})

test('ToolsService enforces async tenant plugin isolation across invoke(), *Async(), cached sync listing, and fails closed in rbac without account', async () => {
  const prevOnline = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  try {
    const ctx = new Context()
    await ctx.plugin(tools)
    let aliceAllowed = true
    ctx.provide('account' as never, {
      store: {
        canAccessPluginAsync: async (accountId: string, workspaceId: string, pluginId: string) =>
          aliceAllowed && accountId === 'acct-alice' && workspaceId === 'ws-a' && pluginId === 'plug-secret',
      },
    } as never)

    ctx.tools.register({
      name: 'core_echo',
      description: 'base',
      parameters: { type: 'object', properties: {} },
      execute: async () => 'ok',
    })
    runWithPlugin('plug-secret', () => {
      ctx.tools.register({
        name: 'secret_tool',
        description: 'secret plugin tool',
        parameters: { type: 'object', properties: {} },
        execute: async () => 'secret',
      })
      ctx.tools.annotate('core_echo', 'SECRET_PLUGIN_NOTE')
    })

    // Cold sync catalog fails closed before async preload
    const coldAliceCatalog = runWithAccount('acct-alice', () => runWithRequestWorkspace('ws-a', () => ctx.tools.catalog()))
    assert.deepEqual(coldAliceCatalog.map((i) => i.name), ['core_echo'])
    assert.doesNotMatch(coldAliceCatalog[0]!.description, /SECRET_PLUGIN_NOTE/)

    // Alice in ws-a can see and invoke secret_tool and its annotation via async APIs
    const aliceCatalog = await runWithAccount('acct-alice', () =>
      runWithRequestWorkspace('ws-a', () => ctx.tools.catalogAsync()),
    )
    assert.deepEqual(aliceCatalog.map((i) => i.name), ['core_echo', 'secret_tool'])
    assert.match(aliceCatalog.find((i) => i.name === 'core_echo')!.description, /SECRET_PLUGIN_NOTE/)
    const aliceSchemas = await runWithAccount('acct-alice', () =>
      runWithRequestWorkspace('ws-a', () => ctx.tools.schemasAsync()),
    )
    assert.deepEqual(aliceSchemas.map((s) => s.function.name).sort(), ['core_echo', 'secret_tool'])
    const aliceNames = await runWithAccount('acct-alice', () =>
      runWithRequestWorkspace('ws-a', () => ctx.tools.namesAsync()),
    )
    assert.deepEqual(aliceNames.sort(), ['core_echo', 'secret_tool'])
    assert.equal(
      await runWithAccount('acct-alice', () => runWithRequestWorkspace('ws-a', () => ctx.tools.invoke('secret_tool', {}))),
      'secret',
    )

    // Warm sync catalog/schemas/names reflect cached RBAC decision for Alice
    const warmAliceCatalog = runWithAccount('acct-alice', () => runWithRequestWorkspace('ws-a', () => ctx.tools.catalog()))
    assert.deepEqual(warmAliceCatalog.map((i) => i.name), ['core_echo', 'secret_tool'])
    assert.match(warmAliceCatalog.find((i) => i.name === 'core_echo')!.description, /SECRET_PLUGIN_NOTE/)

    // Bob in ws-b must NOT see or invoke secret_tool OR its annotation in catalog/schemas/names
    const bobCatalog = await runWithAccount('acct-bob', () =>
      runWithRequestWorkspace('ws-b', () => ctx.tools.catalogAsync()),
    )
    assert.deepEqual(bobCatalog.map((i) => i.name), ['core_echo'])
    assert.doesNotMatch(bobCatalog[0]!.description, /SECRET_PLUGIN_NOTE/)
    const bobSchemas = await runWithAccount('acct-bob', () =>
      runWithRequestWorkspace('ws-b', () => ctx.tools.schemasAsync()),
    )
    assert.deepEqual(bobSchemas.map((s) => s.function.name), ['core_echo'])
    assert.doesNotMatch(bobSchemas[0]!.function.description, /SECRET_PLUGIN_NOTE/)
    await assert.rejects(
      () => runWithAccount('acct-bob', () => runWithRequestWorkspace('ws-b', () => ctx.tools.invoke('secret_tool', {}))),
      /tool not available/,
    )

    // Revoking Alice's tenant invalidates cached plugin access immediately
    aliceAllowed = false
    ctx.emit('tenant/revoked', { accountId: 'acct-alice', workspaceId: 'ws-a' })
    const revokedAliceCatalog = await runWithAccount('acct-alice', () =>
      runWithRequestWorkspace('ws-a', () => ctx.tools.catalogAsync()),
    )
    assert.deepEqual(revokedAliceCatalog.map((i) => i.name), ['core_echo'])
    await assert.rejects(
      () => runWithAccount('acct-alice', () => runWithRequestWorkspace('ws-a', () => ctx.tools.invoke('secret_tool', {}))),
      /tool not available/,
    )

    // Missing account in RBAC mode must FAIL CLOSED (no plugin tools or notes leaked)
    const anonCatalog = await ctx.tools.catalogAsync()
    assert.deepEqual(anonCatalog.map((i) => i.name), ['core_echo'])
    assert.doesNotMatch(anonCatalog[0]!.description, /SECRET_PLUGIN_NOTE/)
    assert.deepEqual(await ctx.tools.namesAsync(), ['core_echo'])
    await assert.rejects(() => ctx.tools.invoke('secret_tool', {}), /tool not available/)
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
  }
})

test('ApprovalsService rejects workspace-scoped approval when caller has empty workspaceId', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(approvals)
  ctx.tools.register({
    name: 'bash',
    description: 'shell',
    parameters: { type: 'object', properties: {} },
    execute: async () => 'ok',
  })

  const notified: string[] = []
  ctx.approvals.setNotify((p) => notified.push(p.id))
  runWithAccount('acct-a', () => {
    ctx.approvals.mode = 'hold'
  })

  const pendingInvoke = runWithAccount('acct-a', () =>
    runWithRequestWorkspace('ws-1', () => ctx.tools.invoke('bash', {})),
  )
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(notified.length, 1)
  const approvalId = notified[0]!

  // Empty workspaceId must NOT see or decide a workspace-scoped approval
  const emptyWsList = runWithAccount('acct-a', () => runWithRequestWorkspace('', () => ctx.approvals.list()))
  assert.equal(emptyWsList.length, 0)
  assert.throws(
    () => runWithAccount('acct-a', () => runWithRequestWorkspace('', () => ctx.approvals.decide(approvalId, true))),
    /unknown approval/,
  )

  // Matching workspace succeeds
  runWithAccount('acct-a', () => runWithRequestWorkspace('ws-1', () => ctx.approvals.decide(approvalId, true)))
  assert.equal(await pendingInvoke, 'ok')
})
