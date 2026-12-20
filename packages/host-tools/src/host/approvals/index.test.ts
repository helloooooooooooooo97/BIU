import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import * as tools from '../index.ts'
import * as approvals from './index.ts'

async function setup() {
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(approvals)
  ctx.tools.register({
    name: 'bash',
    description: 'bash',
    parameters: { type: 'object', properties: { command: { type: 'string' } } },
    execute: () => 'ran',
  })
  ctx.tools.register({
    name: 'echo',
    description: 'echo',
    parameters: { type: 'object', properties: {} },
    execute: () => 'ok',
  })
  return ctx
}

test('hold mode denies sensitive tool until decide(allow)', async () => {
  const ctx = await setup()
  ctx.approvals.mode = 'hold'
  const invoke = ctx.tools.invoke('bash', { command: 'echo' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const pending = ctx.approvals.list()
  assert.equal(pending.length, 1)
  assert.equal(pending[0]?.name, 'bash')
  ctx.approvals.decide(pending[0]!.id, true)
  assert.equal(await invoke, 'ran')
})

test('hold mode deny blocks sensitive tool', async () => {
  const ctx = await setup()
  ctx.approvals.mode = 'hold'
  const invoke = ctx.tools.invoke('bash', { command: 'echo' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const [item] = ctx.approvals.list()
  assert.ok(item)
  ctx.approvals.decide(item.id, false)
  await assert.rejects(() => invoke, /denied: bash/)
})

test('hold timeout defaults to deny', async () => {
  const ctx = await setup()
  ctx.approvals.mode = 'hold'
  ctx.approvals.holdTimeoutMs = 30
  await assert.rejects(() => ctx.tools.invoke('bash', { command: 'x' }), /denied: bash/)
})

test('non-sensitive tools skip hold', async () => {
  const ctx = await setup()
  ctx.approvals.mode = 'hold'
  assert.equal(await ctx.tools.invoke('echo'), 'ok')
  assert.equal(ctx.approvals.list().length, 0)
})

test('db_delete runs directly in auto mode without approval', async () => {
  const ctx = await setup()
  ctx.tools.register({
    name: 'db_delete',
    description: 'delete',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        ids: { type: 'array', items: { type: 'string' } },
      },
    },
    execute: () => 'deleted',
  })
  ctx.approvals.mode = 'auto'
  assert.equal(await ctx.tools.invoke('db_delete', { path: '/tasks', ids: ['t1'] }), 'deleted')
  assert.equal(ctx.approvals.list().length, 0)
})

test('db_delete waits for approval in hold mode and deny blocks the tool', async () => {
  const ctx = await setup()
  ctx.tools.register({
    name: 'db_delete',
    description: 'delete',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        ids: { type: 'array', items: { type: 'string' } },
      },
    },
    execute: () => 'deleted',
  })
  ctx.approvals.mode = 'hold'
  const allowInvoke = ctx.tools.invoke('db_delete', { path: '/tasks', ids: ['t1'] })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const [allowItem] = ctx.approvals.list()
  assert.equal(allowItem?.name, 'db_delete')
  ctx.approvals.decide(allowItem!.id, true)
  assert.equal(await allowInvoke, 'deleted')

  const denyInvoke = ctx.tools.invoke('db_delete', { path: '/tasks', ids: ['t2'] })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const [denyItem] = ctx.approvals.list()
  assert.ok(denyItem)
  ctx.approvals.decide(denyItem.id, false)
  await assert.rejects(() => denyInvoke, /denied: db_delete/)
})

test('approvals do not push inbox notices', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const src = readFileSync(resolve(import.meta.dirname, './index.ts'), 'utf8')
  assert.doesNotMatch(src, /需要审批/)
  assert.doesNotMatch(src, /notices\?\.push/)
})

test('db_action /channels/<id> send runs directly in auto mode and waits for approval in hold mode', async () => {
  const ctx = await setup()
  ctx.tools.register({
    name: 'db_action',
    description: 'action',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        action: { type: 'string' },
        args: { type: 'object' },
      },
      required: ['path', 'action'],
    },
    execute: (args) => ({ ok: true, action: args.action, path: args.path }),
  })

  // auto 模式下可直接向群聊发消息
  ctx.approvals.mode = 'auto'
  const autoRes = await ctx.tools.invoke('db_action', {
    path: '/channels/ch-1',
    action: 'send',
    args: { text: '大家好' },
  })
  assert.deepEqual(autoRes, { ok: true, action: 'send', path: '/channels/ch-1' })
  assert.equal(ctx.approvals.list().length, 0)

  // hold 模式下只读动作（messages/search）不需审批
  ctx.approvals.mode = 'hold'
  const readRes = await ctx.tools.invoke('db_action', {
    path: '/channels/ch-1',
    action: 'messages',
    args: { limit: 10 },
  })
  assert.deepEqual(readRes, { ok: true, action: 'messages', path: '/channels/ch-1' })

  // hold 模式下 send 需要用户确认
  const holdInvoke = ctx.tools.invoke('db_action', {
    path: '/channels/ch-1',
    action: 'send',
    args: { text: '需要确认的消息' },
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const pending = ctx.approvals.list()
  assert.equal(pending.length, 1)
  assert.equal(pending[0]?.name, 'db_action')
  ctx.approvals.decide(pending[0]!.id, true)
  assert.deepEqual(await holdInvoke, { ok: true, action: 'send', path: '/channels/ch-1' })

  // hold 模式下拒绝则拦截发送
  const deniedInvoke = ctx.tools.invoke('db_action', {
    path: '/channels/ch-1',
    action: 'send',
    args: { text: '被拒绝的消息' },
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const [deniedItem] = ctx.approvals.list()
  assert.ok(deniedItem)
  ctx.approvals.decide(deniedItem.id, false)
  await assert.rejects(() => deniedInvoke, /denied: db_action/)
})

test('D5(a): db_action channel send requires approval even without leading slash or with redundant slashes', async () => {
  const ctx = await setup()
  let executed = 0
  ctx.tools.register({
    name: 'db_action',
    description: 'action',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        action: { type: 'string' },
        args: { type: 'object' },
      },
      required: ['path', 'action'],
    },
    execute: (args) => {
      executed += 1
      return { ok: true, path: args.path }
    },
  })

  ctx.approvals.mode = 'hold'
  for (const bypassPath of ['channels/ch-1', '///channels///ch-1', 'channels', '/channels/']) {
    const pendingInvoke = ctx.tools.invoke('db_action', {
      path: bypassPath,
      action: 'send',
      args: { text: 'attempt bypass' },
    })
    await new Promise((resolve) => setTimeout(resolve, 15))
    const pending = ctx.approvals.list()
    assert.equal(pending.length, 1, `path "${bypassPath}" must be held for approval`)
    ctx.approvals.decide(pending[0]!.id, false)
    await assert.rejects(() => pendingInvoke, /denied: db_action/)
  }
  assert.equal(executed, 0)
})

test('D5(b): aborting tool signal immediately cleans up pending approval and timer', async () => {
  const ctx = await setup()
  ctx.approvals.mode = 'hold'
  ctx.approvals.holdTimeoutMs = 60_000

  const ac = new AbortController()
  const invoke = ctx.tools.invoke('bash', { command: 'echo hi' }, ac.signal)
  await new Promise((resolve) => setTimeout(resolve, 15))
  const pending = ctx.approvals.list()
  assert.equal(pending.length, 1)
  const approvalId = pending[0]!.id

  ac.abort()
  await assert.rejects(() => invoke, /cancelled/)
  assert.equal(ctx.approvals.list().length, 0, 'aborted approval must be removed from pending immediately')
  assert.throws(() => ctx.approvals.decide(approvalId, true), /unknown approval/)
})

test('requestExternal allows in auto mode and bridges hold/abort in hold mode for ACP', async () => {
  const ctx = await setup()
  ctx.approvals.mode = 'auto'
  assert.equal(await ctx.approvals.requestExternal({ name: 'acp:run_shell', args: { command: 'ls' }, agentId: 'a-1' }), true)

  ctx.approvals.mode = 'hold'
  ctx.approvals.holdTimeoutMs = 60_000
  const notified: Array<{ id: string; name: string; agentId?: string }> = []
  const off = ctx.approvals.onNotify((p) => notified.push({ id: p.id, name: p.name, agentId: p.agentId }))
  const allowPromise = ctx.approvals.requestExternal({ name: 'acp:run_shell', args: { command: 'ls' }, agentId: 'a-1' })
  await new Promise((resolve) => setTimeout(resolve, 15))
  const [item] = ctx.approvals.list()
  assert.ok(item)
  assert.equal(item.name, 'acp:run_shell')
  assert.equal(notified[0]?.agentId, 'a-1')
  ctx.approvals.decide(item.id, true)
  assert.equal(await allowPromise, true)
  off()

  const ac = new AbortController()
  const abortedPromise = ctx.approvals.requestExternal(
    { name: 'acp:write_file', args: { path: 'a.txt' }, agentId: 'a-1' },
    ac.signal,
  )
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(ctx.approvals.list().length, 1)
  ac.abort()
  await assert.rejects(() => abortedPromise, /cancelled/)
  assert.equal(ctx.approvals.list().length, 0)
})

test('pendingCountsByAgent and global WS broadcasts track approval lifecycle for background agents', async () => {
  const ctx = new Context()
  const broadcasts: Array<{ type: string; payload: unknown }> = []
  ctx.provide('http' as never)
  ctx.set('http' as never, {
    route() {},
    broadcast(type: string, payload: unknown) {
      broadcasts.push({ type, payload })
    },
  } as never)
  await ctx.plugin(tools)
  await ctx.plugin(approvals)
  ctx.approvals.mode = 'hold'
  ctx.approvals.holdTimeoutMs = 60_000

  const p1 = ctx.approvals.requestExternal({ name: 'bash', args: { command: 'ls' }, agentId: 'bg-agent-1' })
  const p2 = ctx.approvals.requestExternal({ name: 'bash', args: { command: 'pwd' }, agentId: 'bg-agent-1' })
  const ac = new AbortController()
  const p3 = ctx.approvals.requestExternal(
    { name: 'bash', args: { command: 'whoami' }, agentId: 'bg-agent-2' },
    ac.signal,
  )
  await new Promise((resolve) => setTimeout(resolve, 15))

  assert.deepEqual(ctx.approvals.pendingCountsByAgent(), { 'bg-agent-1': 2, 'bg-agent-2': 1 })
  assert.equal(ctx.approvals.pendingCountForAgent('bg-agent-1'), 2)
  assert.equal(ctx.approvals.pendingCountForAgent('bg-agent-2'), 1)
  assert.equal(ctx.approvals.pendingCountForAgent('unknown'), 0)

  const list = ctx.approvals.list()
  assert.equal(list.length, 3)
  assert.equal(list.filter((row) => row.agentId === 'bg-agent-1').length, 2)

  // WS received approval + agent/approvals for both agents
  const agentApprovalsEvents = broadcasts.filter((b) => b.type === 'agent/approvals')
  assert.ok(
    agentApprovalsEvents.some(
      (e) => (e.payload as { agentId?: string; count?: number }).agentId === 'bg-agent-1' &&
        (e.payload as { count?: number }).count === 2,
    ),
  )

  // Decide one approval on bg-agent-1 -> count drops from 2 to 1
  const firstBg1 = list.find((row) => row.agentId === 'bg-agent-1')!
  ctx.approvals.decide(firstBg1.id, true)
  assert.equal(await p1, true)
  assert.deepEqual(ctx.approvals.pendingCountsByAgent(), { 'bg-agent-1': 1, 'bg-agent-2': 1 })
  assert.ok(
    broadcasts.some(
      (b) =>
        b.type === 'approval/resolved' &&
        (b.payload as { id?: string; agentId?: string; count?: number }).id === firstBg1.id &&
        (b.payload as { agentId?: string }).agentId === 'bg-agent-1' &&
        (b.payload as { count?: number }).count === 1,
    ),
  )

  // Abort bg-agent-2 -> count drops to 0 and broadcasts approval/resolved + agent/approvals
  ac.abort()
  await assert.rejects(() => p3, /cancelled/)
  assert.deepEqual(ctx.approvals.pendingCountsByAgent(), { 'bg-agent-1': 1 })
  assert.ok(
    broadcasts.some(
      (b) =>
        b.type === 'agent/approvals' &&
        (b.payload as { agentId?: string; count?: number }).agentId === 'bg-agent-2' &&
        (b.payload as { count?: number }).count === 0,
    ),
  )

  // Resolve remaining approval on bg-agent-1
  const remaining = ctx.approvals.list()[0]!
  ctx.approvals.decide(remaining.id, false)
  assert.equal(await p2, false)
  assert.deepEqual(ctx.approvals.pendingCountsByAgent(), {})
})

test('P1 #15: countForScope / pendingCountForAgent with empty workspaceId never leaks approvals from other workspaces', async () => {
  const ctx = await setup()
  const resolved: approvals.ApprovalResolvedPayload[] = []
  ctx.approvals.onResolved((p) => resolved.push(p))

  const pWsA = runWithAccount('acc-1', () =>
    runWithRequestWorkspace('ws-a', () => {
      ctx.approvals.mode = 'hold'
      return ctx.approvals.requestExternal({ name: 'bash', args: { command: 'ls' }, agentId: 'shared-agent' })
    }),
  )
  const pWsB = runWithAccount('acc-1', () =>
    runWithRequestWorkspace('ws-b', () =>
      ctx.approvals.requestExternal({ name: 'bash', args: { command: 'pwd' }, agentId: 'shared-agent' }),
    ),
  )
  const pEmpty = runWithAccount('acc-1', () =>
    runWithRequestWorkspace('', () =>
      ctx.approvals.requestExternal({ name: 'bash', args: { command: 'id' }, agentId: 'shared-agent' }),
    ),
  )
  await new Promise((resolve) => setTimeout(resolve, 15))

  // Empty workspaceId scope must ONLY see the empty-workspace item (count = 1), NOT ws-a or ws-b
  assert.equal(ctx.approvals.pendingCountForAgent('shared-agent', { accountId: 'acc-1', workspaceId: '' }), 1)
  // Named workspace scopes see their own workspace item plus account-wide empty-workspace item, NOT the other workspace
  assert.equal(ctx.approvals.pendingCountForAgent('shared-agent', { accountId: 'acc-1', workspaceId: 'ws-a' }), 2)
  assert.equal(ctx.approvals.pendingCountForAgent('shared-agent', { accountId: 'acc-1', workspaceId: 'ws-b' }), 2)

  // Resolving the empty-workspace item must report remaining count = 0 (not 2 from ws-a/ws-b)
  runWithAccount('acc-1', () =>
    runWithRequestWorkspace('', () => {
      const items = ctx.approvals.list()
      assert.equal(items.length, 1)
      ctx.approvals.decide(items[0]!.id, true)
    }),
  )
  assert.equal(await pEmpty, true)
  assert.equal(resolved.at(-1)?.count, 0)
  assert.equal(ctx.approvals.pendingCountForAgent('shared-agent', { accountId: 'acc-1', workspaceId: '' }), 0)
  assert.equal(ctx.approvals.pendingCountForAgent('shared-agent', { accountId: 'acc-1', workspaceId: 'ws-a' }), 1)
  assert.equal(ctx.approvals.pendingCountForAgent('shared-agent', { accountId: 'acc-1', workspaceId: 'ws-b' }), 1)

  // Clean up remaining pending approvals
  runWithAccount('acc-1', () =>
    runWithRequestWorkspace('ws-a', () => {
      for (const item of ctx.approvals.list()) ctx.approvals.decide(item.id, false)
    }),
  )
  runWithAccount('acc-1', () =>
    runWithRequestWorkspace('ws-b', () => {
      for (const item of ctx.approvals.list()) ctx.approvals.decide(item.id, false)
    }),
  )
  assert.equal(await pWsA, false)
  assert.equal(await pWsB, false)
})
