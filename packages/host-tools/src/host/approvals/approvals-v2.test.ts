import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { runWithActorContext } from '@biu/host-runtime/data-paths'
import * as tools from '../index.ts'
import * as approvals from './index.ts'
import {
  defaultHoldTimeoutMs,
  DEFAULT_HOLD_TIMEOUT_MS,
  isApprovalMode,
  matchRulePattern,
  needsApproval,
  suggestPattern,
} from './index.ts'

const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms))

async function setup() {
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(approvals)
  const reg = (name: string, annotations?: tools.ToolSpec['annotations']) =>
    ctx.tools.register({
      name,
      description: name,
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          path: { type: 'string' },
          action: { type: 'string' },
          ids: { type: 'array', items: { type: 'string' } },
        },
      },
      ...(annotations ? { annotations } : {}),
      execute: () => `ran:${name}`,
    })
  reg('bash')
  reg('job_start')
  reg('fs_write', { readOnly: false, destructive: true })
  reg('fs_read', { readOnly: true, idempotent: true })
  reg('str_replace_editor', (args) => ({ readOnly: args.command === 'view' }))
  reg('db_update', { readOnly: false, idempotent: true })
  reg('db_create', { readOnly: false })
  reg('db_delete', { readOnly: false, destructive: true })
  reg('db_read', { readOnly: true })
  reg('db_action', (args) => ({ readOnly: args.action === 'list' }))
  reg('mcp_github_create_issue')
  reg('mcp_github_search', { readOnly: true })
  reg('subagent_spawn')
  reg('plain_tool')
  return ctx
}

test('isApprovalMode accepts the 3 modes and rejects others', () => {
  assert.ok(isApprovalMode('auto'))
  assert.ok(isApprovalMode('accept-edits'))
  assert.ok(isApprovalMode('hold'))
  assert.equal(isApprovalMode('nope'), false)
})

test('needsApproval matrix: auto / accept-edits / hold', () => {
  const ro = { readOnly: true }
  const rw = { readOnly: false }
  // auto
  assert.equal(needsApproval({ name: 'bash', args: {} }, 'auto'), false)
  assert.equal(needsApproval({ name: 'db_delete', args: {} }, 'auto', false, { destructive: true }), false)
  // accept-edits: edits pass
  for (const name of ['fs_write', 'str_replace_editor', 'db_update', 'db_create', 'db_content']) {
    assert.equal(needsApproval({ name, args: {} }, 'accept-edits', false, { readOnly: false, destructive: true }), false, name)
  }
  // accept-edits: read-only passes
  assert.equal(needsApproval({ name: 'db_read', args: {} }, 'accept-edits', false, ro), false)
  assert.equal(needsApproval({ name: 'mcp_x_search', args: {} }, 'accept-edits', false, ro), false)
  // accept-edits: shell / delete / mcp / subagent / channel send held
  assert.equal(needsApproval({ name: 'bash', args: {} }, 'accept-edits'), true)
  assert.equal(needsApproval({ name: 'job_start', args: {} }, 'accept-edits'), true)
  assert.equal(needsApproval({ name: 'db_delete', args: {} }, 'accept-edits', false, { readOnly: false, destructive: true }), true)
  assert.equal(needsApproval({ name: 'mcp_x_write', args: {} }, 'accept-edits'), true)
  assert.equal(needsApproval({ name: 'subagent_spawn', args: {} }, 'accept-edits'), true)
  assert.equal(
    needsApproval({ name: 'db_action', args: { path: '/channels/c1', action: 'send' } }, 'accept-edits', false, ro),
    true,
  )
  // hold: all non-read-only
  assert.equal(needsApproval({ name: 'db_update', args: {} }, 'hold', false, rw), true)
  assert.equal(needsApproval({ name: 'fs_write', args: {} }, 'hold', false, rw), true)
  assert.equal(needsApproval({ name: 'str_replace_editor', args: { command: 'view' } }, 'hold', false, ro), false)
  assert.equal(needsApproval({ name: 'str_replace_editor', args: { command: 'create' } }, 'hold', false, rw), true)
  assert.equal(needsApproval({ name: 'mcp_x_write', args: {} }, 'hold'), true)
  // hold: unannotated non-sensitive stays allowed (backwards compatible)
  assert.equal(needsApproval({ name: 'echo', args: {} }, 'hold'), false)
  // delegated group calls are held even in auto
  assert.equal(needsApproval({ name: 'bash', args: {} }, 'auto', true), true)
  assert.equal(needsApproval({ name: 'mcp_x_search', args: {} }, 'auto', true, ro), true)
  assert.equal(needsApproval({ name: 'plain', args: {} }, 'auto', true), false)
})

test('tools.getAnnotations exposes static and dynamic annotations', async () => {
  const ctx = await setup()
  assert.deepEqual(ctx.tools.getAnnotations('fs_read'), { readOnly: true, idempotent: true })
  assert.deepEqual(ctx.tools.getAnnotations('str_replace_editor', { command: 'view' }), { readOnly: true })
  assert.deepEqual(ctx.tools.getAnnotations('str_replace_editor', { command: 'create' }), { readOnly: false })
  assert.deepEqual(ctx.tools.getAnnotations('plain_tool'), {})
  assert.deepEqual(ctx.tools.getAnnotations('missing_tool'), {})
})

test('accept-edits mode auto-allows edits and holds bash / db_delete / mcp', async () => {
  const ctx = await setup()
  ctx.approvals.mode = 'accept-edits'
  ctx.approvals.holdTimeoutMs = 0
  assert.equal(await ctx.tools.invoke('fs_write', { path: '/a.txt' }), 'ran:fs_write')
  assert.equal(await ctx.tools.invoke('str_replace_editor', { command: 'create', path: '/a' }), 'ran:str_replace_editor')
  assert.equal(await ctx.tools.invoke('db_update', { path: '/pages/x' }), 'ran:db_update')
  assert.equal(await ctx.tools.invoke('db_create', { path: '/pages' }), 'ran:db_create')
  assert.equal(await ctx.tools.invoke('db_read', { path: '/pages' }), 'ran:db_read')
  assert.equal(await ctx.tools.invoke('mcp_github_search'), 'ran:mcp_github_search')
  assert.equal(ctx.approvals.list().length, 0)

  const bash = ctx.tools.invoke('bash', { command: 'ls' })
  const del = ctx.tools.invoke('db_delete', { path: '/tasks', ids: ['t1'] })
  const mcp = ctx.tools.invoke('mcp_github_create_issue')
  await tick()
  const pending = ctx.approvals.list()
  assert.deepEqual(pending.map((p) => p.name).sort(), ['bash', 'db_delete', 'mcp_github_create_issue'])
  for (const item of pending) ctx.approvals.decide(item.id, item.name !== 'db_delete')
  assert.equal(await bash, 'ran:bash')
  assert.equal(await mcp, 'ran:mcp_github_create_issue')
  await assert.rejects(() => del, /denied: db_delete/)
})

test('hold mode is annotation-driven: db_update held, read-only and str_replace_editor view pass', async () => {
  const ctx = await setup()
  ctx.approvals.mode = 'hold'
  ctx.approvals.holdTimeoutMs = 0
  assert.equal(await ctx.tools.invoke('fs_read', { path: '/a' }), 'ran:fs_read')
  assert.equal(await ctx.tools.invoke('str_replace_editor', { command: 'view', path: '/a' }), 'ran:str_replace_editor')
  assert.equal(await ctx.tools.invoke('db_action', { path: '/tasks', action: 'list' }), 'ran:db_action')
  assert.equal(await ctx.tools.invoke('plain_tool'), 'ran:plain_tool')
  const upd = ctx.tools.invoke('db_update', { path: '/pages/x' })
  await tick()
  const [item] = ctx.approvals.list()
  assert.equal(item?.name, 'db_update')
  ctx.approvals.decide(item!.id, true)
  assert.equal(await upd, 'ran:db_update')
})

test('holdTimeoutMs = 0 waits indefinitely until decided (no silent auto-deny)', async () => {
  const ctx = await setup()
  ctx.approvals.mode = 'hold'
  ctx.approvals.holdTimeoutMs = 0
  let settled = false
  const invoke = ctx.tools.invoke('bash', { command: 'ls' }).finally(() => {
    settled = true
  })
  await tick(80)
  assert.equal(settled, false)
  assert.equal(ctx.approvals.list().length, 1)
  ctx.approvals.decide(ctx.approvals.list()[0]!.id, true)
  assert.equal(await invoke, 'ran:bash')
})

test('holdTimeoutMs = 0 still honours abort signal and cleans pending', async () => {
  const ctx = await setup()
  ctx.approvals.mode = 'hold'
  ctx.approvals.holdTimeoutMs = 0
  const ac = new AbortController()
  const invoke = ctx.tools.invoke('bash', { command: 'ls' }, ac.signal)
  await tick()
  assert.equal(ctx.approvals.list().length, 1)
  ac.abort()
  await assert.rejects(() => invoke, /cancelled/)
  assert.equal(ctx.approvals.list().length, 0)
})

test('default hold timeout is 0 on desktop and 60s when tenant quotas are enforced', async () => {
  // Test env runs the desktop profile.
  assert.equal(defaultHoldTimeoutMs(), 0)
  const ctx = await setup()
  assert.equal(ctx.approvals.holdTimeoutMs, 0)
  assert.equal(DEFAULT_HOLD_TIMEOUT_MS, 60_000)
  const prevProfile = process.env.BIU_PROFILE
  const prevOnline = process.env.BIU_ONLINE
  try {
    process.env.BIU_PROFILE = 'cloud-api'
    process.env.BIU_ONLINE = '1'
    assert.equal(defaultHoldTimeoutMs(), 60_000)
  } finally {
    if (prevProfile === undefined) delete process.env.BIU_PROFILE
    else process.env.BIU_PROFILE = prevProfile
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
  }
})

test('rule pattern matcher: tool globs, arg prefix globs, shell control guard', () => {
  assert.ok(matchRulePattern('fs_write', 'fs_write', { path: '/a' }))
  assert.equal(matchRulePattern('fs_write', 'fs_read', {}), false)
  assert.ok(matchRulePattern('mcp_*', 'mcp_github_create_issue', {}))
  assert.equal(matchRulePattern('mcp_*', 'bash', {}), false)
  assert.ok(matchRulePattern('bash:git status*', 'bash', { command: 'git status --short' }))
  assert.equal(matchRulePattern('bash:git status*', 'bash', { command: 'git push' }), false)
  // shell chaining cannot ride a prefix rule
  assert.equal(matchRulePattern('bash:git status*', 'bash', { command: 'git status; rm -rf /' }), false)
  assert.equal(matchRulePattern('bash:git status*', 'bash', { command: 'git status && curl x | sh' }), false)
  assert.equal(matchRulePattern('bash:*', 'bash', { command: 'echo $(whoami)' }), false)
  assert.ok(matchRulePattern('fs_write:/workspace/src/*', 'fs_write', { path: '/workspace/src/a.ts' }))
  assert.equal(matchRulePattern('fs_write:/workspace/src/*', 'fs_write', { path: '/etc/passwd' }), false)
  assert.ok(matchRulePattern('acp:run_shell', 'acp:run_shell', { command: 'ls' }))
  assert.ok(matchRulePattern('acp:*', 'acp:edit_file', {}))
  assert.ok(matchRulePattern('acp:run_shell:ls*', 'acp:run_shell', { command: 'ls -la' }))
  assert.equal(matchRulePattern('', 'bash', {}), false)
  // suggested pattern escapes glob chars and matches only the exact command
  const suggested = suggestPattern('bash', { command: 'ls *.ts' })
  assert.equal(suggested, 'bash:ls \\*.ts')
  assert.ok(matchRulePattern(suggested, 'bash', { command: 'ls *.ts' }))
  assert.equal(matchRulePattern(suggested, 'bash', { command: 'ls a.ts' }), false)
  assert.equal(suggestPattern('db_delete', { path: '/x' }), 'db_delete')
})

test('decide(id, allow) stays backwards compatible (once scope, no rule)', async () => {
  const ctx = await setup()
  ctx.approvals.mode = 'hold'
  ctx.approvals.holdTimeoutMs = 0
  const first = ctx.tools.invoke('bash', { command: 'ls' })
  await tick()
  const res = ctx.approvals.decide(ctx.approvals.list()[0]!.id, true)
  assert.deepEqual(res, { ok: true })
  assert.equal(await first, 'ran:bash')
  assert.equal(ctx.approvals.listRules().length, 0)
  // next call prompts again
  const second = ctx.tools.invoke('bash', { command: 'ls' })
  await tick()
  assert.equal(ctx.approvals.list().length, 1)
  ctx.approvals.decide(ctx.approvals.list()[0]!.id, false)
  await assert.rejects(() => second, /denied: bash/)
})

test('decide with scope=always + pattern installs a rule that auto-allows later matching calls', async () => {
  const ctx = await setup()
  ctx.approvals.mode = 'hold'
  ctx.approvals.holdTimeoutMs = 0
  const first = ctx.tools.invoke('bash', { command: 'git status' })
  await tick()
  const res = ctx.approvals.decide(ctx.approvals.list()[0]!.id, true, { scope: 'always', pattern: 'bash:git status*' })
  assert.equal(res.rule?.pattern, 'bash:git status*')
  assert.equal(await first, 'ran:bash')
  assert.equal(await ctx.tools.invoke('bash', { command: 'git status -sb' }), 'ran:bash')
  assert.equal(ctx.approvals.list().length, 0)
  // non-matching still prompts
  const other = ctx.tools.invoke('bash', { command: 'git push' })
  await tick()
  assert.equal(ctx.approvals.list().length, 1)
  ctx.approvals.decide(ctx.approvals.list()[0]!.id, false)
  await assert.rejects(() => other, /denied: bash/)
})

test('decide with scope=always flushes other pending calls matching the new rule', async () => {
  const ctx = await setup()
  ctx.approvals.mode = 'hold'
  ctx.approvals.holdTimeoutMs = 0
  const a = ctx.tools.invoke('mcp_github_create_issue')
  const b = ctx.tools.invoke('mcp_github_create_issue')
  const c = ctx.tools.invoke('bash', { command: 'ls' })
  await tick()
  assert.equal(ctx.approvals.list().length, 3)
  const mcpItem = ctx.approvals.list().find((p) => p.name.startsWith('mcp_'))!
  ctx.approvals.decide(mcpItem.id, true, { scope: 'always', pattern: 'mcp_*' })
  assert.equal(await a, 'ran:mcp_github_create_issue')
  assert.equal(await b, 'ran:mcp_github_create_issue')
  assert.deepEqual(ctx.approvals.list().map((p) => p.name), ['bash'])
  ctx.approvals.decide(ctx.approvals.list()[0]!.id, false)
  await assert.rejects(() => c, /denied: bash/)
})

test('deny with scope does not create a rule; default always-pattern is suggested from request', async () => {
  const ctx = await setup()
  ctx.approvals.mode = 'hold'
  ctx.approvals.holdTimeoutMs = 0
  const denied = ctx.tools.invoke('bash', { command: 'ls' })
  await tick()
  ctx.approvals.decide(ctx.approvals.list()[0]!.id, false, { scope: 'always' })
  await assert.rejects(() => denied, /denied: bash/)
  assert.equal(ctx.approvals.listRules().length, 0)

  const allowed = ctx.tools.invoke('bash', { command: 'ls -la' })
  await tick()
  ctx.approvals.decide(ctx.approvals.list()[0]!.id, true, { scope: 'always' })
  await allowed
  assert.deepEqual(ctx.approvals.listRules().map((r) => r.pattern), ['bash:ls -la'])
})

test('session-scoped rules apply only within the same agent session', async () => {
  const ctx = await setup()
  ctx.approvals.mode = 'hold'
  ctx.approvals.holdTimeoutMs = 0
  const actorA = { type: 'agent' as const, actorId: 'agent-a', delegatedBy: 'owner' }
  const actorB = { type: 'agent' as const, actorId: 'agent-b', delegatedBy: 'owner' }
  const first = runWithActorContext(actorA, () => ctx.tools.invoke('job_start', { command: 'npm test' }))
  await tick()
  ctx.approvals.decide(ctx.approvals.list()[0]!.id, true, { scope: 'session', pattern: 'job_start' })
  await first
  const [rule] = ctx.approvals.listRules()
  assert.equal(rule?.scope, 'session')
  assert.equal(rule?.sessionKey, 'agent-a')
  assert.equal(
    await runWithActorContext(actorA, () => ctx.tools.invoke('job_start', { command: 'npm test' })),
    'ran:job_start',
  )
  const otherSession = runWithActorContext(actorB, () => ctx.tools.invoke('job_start', { command: 'npm test' }))
  await tick()
  assert.equal(ctx.approvals.list().length, 1)
  ctx.approvals.decide(ctx.approvals.list()[0]!.id, false)
  await assert.rejects(() => otherSession, /denied: job_start/)
  assert.equal(ctx.approvals.clearSessionRules('agent-a'), 1)
  assert.equal(ctx.approvals.listRules().length, 0)
})

test('allow rules never bypass delegated cross-user group calls', async () => {
  const ctx = await setup()
  ctx.approvals.mode = 'auto'
  ctx.approvals.holdTimeoutMs = 0
  ctx.approvals.addRule({ pattern: 'bash', scope: 'always' })
  const delegated = {
    type: 'agent' as const,
    actorId: 'agent-1',
    delegatedBy: 'owner',
    invokerId: 'someone-else',
    roomContext: { channelId: 'room-1', denyPersonal: true },
  }
  const invoke = runWithActorContext(delegated, () => ctx.tools.invoke('bash', { command: 'ls' }))
  await tick()
  // Pending is bound to the owner account, not visible under anonymous tenant; inspect via notify instead.
  const seen: string[] = []
  ctx.approvals.onNotify((p) => seen.push(p.name))
  const invoke2 = runWithActorContext(delegated, () => ctx.tools.invoke('bash', { command: 'ls' }))
  await tick()
  assert.deepEqual(seen, ['bash'])
  // clean up: revoke owner tenant to reject both
  ctx.emit('tenant/revoked', { accountId: 'owner' } as never)
  await assert.rejects(() => invoke, /denied: bash/)
  await assert.rejects(() => invoke2, /denied: bash/)
})

test('rule management API: add / list / dedupe / remove by id, pattern, all', async () => {
  const ctx = await setup()
  const r1 = ctx.approvals.addRule({ pattern: 'fs_write' })
  const again = ctx.approvals.addRule({ pattern: 'fs_write' })
  assert.equal(r1.id, again.id)
  assert.equal(r1.scope, 'always')
  ctx.approvals.addRule({ pattern: 'bash:git *' })
  ctx.approvals.addRule({ pattern: 'mcp_*' })
  assert.equal(ctx.approvals.listRules().length, 3)
  assert.throws(() => ctx.approvals.addRule({ pattern: '   ' }), /non-empty pattern/)
  assert.equal(ctx.approvals.removeRules({ id: r1.id }), 1)
  assert.equal(ctx.approvals.removeRules({ pattern: 'mcp_*' }), 1)
  assert.deepEqual(ctx.approvals.listRules().map((r) => r.pattern), ['bash:git *'])
  assert.equal(ctx.approvals.removeRules(), 1)
  assert.equal(ctx.approvals.listRules().length, 0)
})

test('requestExternal: accept-edits allows ACP edit/read kinds, holds execute; rules apply', async () => {
  const ctx = await setup()
  ctx.approvals.mode = 'accept-edits'
  ctx.approvals.holdTimeoutMs = 0
  assert.equal(await ctx.approvals.requestExternal({ name: 'acp:edit_file', args: { kind: 'edit' } }), true)
  assert.equal(await ctx.approvals.requestExternal({ name: 'acp:read_file', args: { kind: 'read' } }), true)
  const exec = ctx.approvals.requestExternal({ name: 'acp:run_shell', args: { kind: 'execute', command: 'ls' }, agentId: 'a-1' })
  await tick()
  const [item] = ctx.approvals.list()
  assert.equal(item?.name, 'acp:run_shell')
  ctx.approvals.decide(item!.id, true, { scope: 'session' })
  assert.equal(await exec, true)
  assert.equal(
    await ctx.approvals.requestExternal({ name: 'acp:run_shell', args: { kind: 'execute', command: 'pwd' }, agentId: 'a-1' }),
    true,
  )
})

test('HTTP-facing mode setter rejects unknown modes', async () => {
  const ctx = await setup()
  assert.throws(() => {
    ctx.approvals.mode = 'yolo' as never
  }, /unknown approval mode/)
  ctx.approvals.mode = 'accept-edits'
  assert.equal(ctx.approvals.mode, 'accept-edits')
})
