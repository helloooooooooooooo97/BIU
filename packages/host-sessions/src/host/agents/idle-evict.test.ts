import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from 'cordis'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from '@biu/host-sessions'
import * as tools from '@biu/host-tools'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import * as llm from '@biu/host-llm'
import * as agentLoop from '@biu/host-sessions/loop'
import * as agents from './index.ts'

test('AgentsService.evictIdle removes stale idle agents without touching active ones', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)

  const a = await ctx.agents.create('sess-stale')
  const b = await ctx.agents.create('sess-fresh')
  const c = await ctx.agents.create('sess-queued')
  c.inject('pending note')

  // Evict with future timestamp beyond TTL for a/b, but keep b fresh via create()
  const now = Date.now()
  assert.equal(ctx.agents.evictIdle(now + 1000, 60_000), 0)

  // Simulate only sess-stale being old by updating b's timestamp via create()
  await ctx.agents.create(b.sessionId)
  const evicted = ctx.agents.evictIdle(now + 120_000, 60_000)
  assert.equal(evicted, 2)
  assert.equal(ctx.agents.get(a.sessionId), undefined)
  assert.equal(ctx.agents.get(b.sessionId), undefined)
  // Agent with queued inbox must NOT be evicted
  assert.ok(ctx.agents.get(c.sessionId))
})

test('live.inbox queue size is bounded by BIU_AGENT_MAX_INBOX', async () => {
  const prev = process.env.BIU_AGENT_MAX_INBOX
  process.env.BIU_AGENT_MAX_INBOX = '3'
  try {
    const ctx = new Context()
    await ctx.plugin(sessionStore, { driver: 'memory' })
    await ctx.plugin(sessions)
    await ctx.plugin(tools)
    await ctx.plugin(systemPrompt)
    await ctx.plugin(llm)
    await ctx.plugin(agentLoop)
    await ctx.plugin(agents)

    const handle = await ctx.agents.create('sess-inbox-cap')
    handle.inject('m1')
    handle.inject('m2')
    handle.inject('m3')
    assert.throws(() => handle.inject('m4'), /inbox queue full \(max 3\)/i)
  } finally {
    if (prev === undefined) delete process.env.BIU_AGENT_MAX_INBOX
    else process.env.BIU_AGENT_MAX_INBOX = prev
  }
})

test('AgentsService.lives capacity evicts oldest idle agents and rejects when all slots are busy', async () => {
  const prev = process.env.BIU_AGENT_MAX_LIVES
  process.env.BIU_AGENT_MAX_LIVES = '2'
  try {
    const ctx = new Context()
    await ctx.plugin(sessionStore, { driver: 'memory' })
    await ctx.plugin(sessions)
    await ctx.plugin(tools)
    await ctx.plugin(systemPrompt)
    await ctx.plugin(llm)
    await ctx.plugin(agentLoop)
    await ctx.plugin(agents)

    const a1 = await ctx.agents.create('cap-1')
    const a2 = await ctx.agents.create('cap-2')
    // Creating a 3rd evicts oldest idle (cap-1)
    const a3 = await ctx.agents.create('cap-3')
    assert.equal(ctx.agents.get(a1.sessionId), undefined)
    assert.ok(ctx.agents.get(a2.sessionId))
    assert.ok(ctx.agents.get(a3.sessionId))

    // If both slots have pending inbox items (non-evictable), creating a 3rd rejects to prevent OOM
    a2.inject('keep-2')
    a3.inject('keep-3')
    await assert.rejects(() => ctx.agents.create('cap-4'), /active agent capacity reached \(max 2\)/i)
  } finally {
    if (prev === undefined) delete process.env.BIU_AGENT_MAX_LIVES
    else process.env.BIU_AGENT_MAX_LIVES = prev
  }
})
