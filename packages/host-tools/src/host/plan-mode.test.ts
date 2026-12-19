import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import * as tools from './index.ts'
import { isAgentToolMode, normalizeAgentMode, planModeDenial, runWithToolPolicy } from './index.ts'

async function setup() {
  const ctx = new Context()
  await ctx.plugin(tools)
  const executed: string[] = []
  const reg = (name: string, annotations?: tools.ToolSpec['annotations']) =>
    ctx.tools.register({
      name,
      description: name,
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' }, path: { type: 'string' }, action: { type: 'string' } },
      },
      ...(annotations ? { annotations } : {}),
      execute: () => {
        executed.push(name)
        return `ran:${name}`
      },
    })
  reg('bash')
  reg('str_replace_editor', (args) => ({ readOnly: args.command === 'view' }))
  reg('db_list')
  reg('db_read', { readOnly: true })
  reg('db_update', { readOnly: false })
  reg('db_delete', { readOnly: false, destructive: true })
  reg('db_action', (args) => ({ readOnly: args.action === 'list' }))
  reg('fs_read', { readOnly: true })
  reg('fs_write', { readOnly: false, destructive: true })
  reg('clock_now')
  reg('context_compact_submit')
  reg('goal_complete')
  reg('custom_lookup', { readOnly: true })
  reg('custom_mutate')
  return { ctx, executed }
}

test('plan is a valid agent tool mode and normalizes', () => {
  assert.equal(isAgentToolMode('plan'), true)
  assert.equal(normalizeAgentMode('plan'), 'plan')
  assert.equal(normalizeAgentMode('create'), 'standard')
  assert.equal(normalizeAgentMode('minimal'), 'minimal')
  assert.equal(normalizeAgentMode('bogus', 'file'), 'file')
})

test('plan mode only exposes read-only tools in schemas/names', async () => {
  const { ctx } = await setup()
  ctx.tools.setMode('plan')
  const names = (await ctx.tools.namesAsync()).sort()
  assert.deepEqual(names, [
    'clock_now',
    'context_compact_submit',
    'custom_lookup',
    'db_action',
    'db_list',
    'db_read',
    'fs_read',
    'goal_complete',
    'str_replace_editor',
  ])
  const schemaNames = (await ctx.tools.schemasAsync()).map((s) => s.function.name)
  assert.ok(!schemaNames.includes('bash'))
  assert.ok(!schemaNames.includes('db_update'))
  assert.ok(!schemaNames.includes('fs_write'))
  assert.ok(!schemaNames.includes('custom_mutate'))
})

test('plan mode allows read invocations and blocks mutations with a plan-approval message', async () => {
  const { ctx, executed } = await setup()
  ctx.tools.setMode('plan')
  assert.equal(await ctx.tools.invoke('db_read', { path: '/pages' }), 'ran:db_read')
  assert.equal(await ctx.tools.invoke('db_list', { path: '/pages' }), 'ran:db_list')
  assert.equal(await ctx.tools.invoke('fs_read', { path: '/a' }), 'ran:fs_read')
  assert.equal(await ctx.tools.invoke('str_replace_editor', { command: 'view', path: '/a' }), 'ran:str_replace_editor')
  assert.equal(await ctx.tools.invoke('db_action', { path: '/tasks', action: 'list' }), 'ran:db_action')
  assert.equal(await ctx.tools.invoke('custom_lookup'), 'ran:custom_lookup')
  assert.equal(await ctx.tools.invoke('goal_complete'), 'ran:goal_complete')

  executed.length = 0
  for (const [name, args] of [
    ['str_replace_editor', { command: 'create', path: '/a' }],
    ['str_replace_editor', { command: 'str_replace', path: '/a' }],
    ['db_action', { path: '/channels/c1', action: 'send' }],
    ['bash', { command: 'ls' }],
    ['db_update', { path: '/pages/x' }],
    ['db_delete', { path: '/pages/x' }],
    ['fs_write', { path: '/a' }],
    ['custom_mutate', {}],
  ] as const) {
    await assert.rejects(
      () => ctx.tools.invoke(name, { ...args }),
      (error: Error) => {
        assert.match(error.message, /Plan Mode/)
        assert.match(error.message, new RegExp(name))
        assert.match(error.message, /plan/i)
        assert.match(error.message, /approv/)
        return true
      },
      name,
    )
  }
  assert.deepEqual(executed, [])
})

test('plan mode blocks before guards run (no approval prompt for a doomed call)', async () => {
  const { ctx } = await setup()
  let guardCalls = 0
  ctx.tools.guard((req) => {
    guardCalls += 1
    return req
  })
  ctx.tools.setMode('plan')
  await assert.rejects(() => ctx.tools.invoke('str_replace_editor', { command: 'create', path: '/a' }), /Plan Mode/)
  assert.equal(guardCalls, 0)
  await ctx.tools.invoke('db_read', { path: '/x' })
  assert.equal(guardCalls, 1)
})

test('plan mode denial emits post-execute failure', async () => {
  const { ctx } = await setup()
  const events: Array<{ name: string; ok: boolean; detail: string }> = []
  ctx.on('tools/post-execute', (payload) => {
    events.push(payload as { name: string; ok: boolean; detail: string })
  })
  ctx.tools.setMode('plan')
  await assert.rejects(() => ctx.tools.invoke('bash', { command: 'ls' }), /Plan Mode/)
  assert.equal(events.length, 1)
  assert.equal(events[0]?.ok, false)
  assert.equal(events[0]?.detail, planModeDenial('bash'))
})

test('session policy plan mode overrides global standard mode (and vice versa)', async () => {
  const { ctx } = await setup()
  assert.equal(ctx.tools.getMode(), 'standard')
  await runWithToolPolicy({ mode: 'plan' }, async () => {
    assert.equal(ctx.tools.activeMode(), 'plan')
    await assert.rejects(() => ctx.tools.invoke('bash', { command: 'ls' }), /Plan Mode/)
    assert.equal(await ctx.tools.invoke('db_read', { path: '/x' }), 'ran:db_read')
  })
  assert.equal(await ctx.tools.invoke('bash', { command: 'ls' }), 'ran:bash')
  ctx.tools.setMode('plan')
  await runWithToolPolicy({ mode: 'standard' }, async () => {
    assert.equal(await ctx.tools.invoke('bash', { command: 'ls' }), 'ran:bash')
  })
})

test('isPlanModeAllowed treats explicit readOnly:false on whitelisted tools as blocked', async () => {
  const { ctx } = await setup()
  assert.equal(ctx.tools.isPlanModeAllowed('db_list'), true)
  assert.equal(ctx.tools.isPlanModeAllowed('clock_now'), true)
  assert.equal(ctx.tools.isPlanModeAllowed('db_update'), false)
  assert.equal(ctx.tools.isPlanModeAllowed('custom_mutate'), false)
  assert.equal(ctx.tools.isPlanModeAllowed('str_replace_editor', { command: 'view' }), true)
  assert.equal(ctx.tools.isPlanModeAllowed('str_replace_editor', {}), false)
})
