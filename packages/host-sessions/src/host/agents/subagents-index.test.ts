import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from '@biu/host-sessions'
import * as tools from '@biu/host-tools'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import * as llm from '@biu/host-llm'
import * as agentLoop from '@biu/host-sessions/loop'
import * as agents from '@biu/host-sessions/agents'
import * as subagents from '@biu/host-sessions/subagents'

async function spine() {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  await ctx.plugin(subagents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })
  return ctx
}

test('in-process subagent uses its own session', async () => {
  const ctx = await spine()
  const result = (await ctx.tools.invoke('subagent_spawn', { prompt: 'child' })) as { agentId: string; text: string }
  assert.match(result.text, /child/)
  const parent = await ctx.sessions.create()
  assert.notEqual(result.agentId, parent.id)
})

test('inherit forks parent log into the child session', async () => {
  const ctx = await spine()
  const parent = await ctx.sessions.create()
  await ctx.sessions.append(parent.id, { type: 'user/message', text: 'parent-note', kind: 'wake' })
  const result = (await ctx.tools.invoke('subagent_spawn', {
    prompt: 'child',
    inherit: true,
    parentAgentId: parent.id,
  })) as { agentId: string; inherited: boolean }
  assert.equal(result.inherited, true)
  const users = ctx.sessions
    .deriveMessages(result.agentId)
    .filter((item) => item.role === 'user')
    .map((item) => item.content)
  assert.equal(users.includes('parent-note'), true)
  assert.equal(users.includes('child'), true)
  // Completed subagent LiveAgent is disposed promptly instead of lingering 30 min
  assert.equal(ctx.agents.get(result.agentId), undefined)
})

test('cancelling parent AbortSignal cascades to cancel running subagent and disposes LiveAgent', async () => {
  const ctx = await spine()
  let childAborted = false
  let childAgentId = ''
  ctx.agentLoop.setFactory((_cfg, agentId, signal) => ({
    run: () =>
      new Promise((_resolve, reject) => {
        childAgentId = agentId
        signal.addEventListener(
          'abort',
          () => {
            childAborted = true
            reject(new Error('cancelled'))
          },
          { once: true },
        )
      }),
  }))

  const parentAbort = new AbortController()
  const running = ctx.tools.invoke('subagent_spawn', { prompt: 'slow-child' }, parentAbort.signal)
  await new Promise((r) => setTimeout(r, 20))
  parentAbort.abort()
  await assert.rejects(() => running, /cancelled/)
  assert.equal(childAborted, true)
  assert.ok(childAgentId)
  assert.equal(ctx.agents.get(childAgentId), undefined)
})

test('subagents enforce recursion depth limit to prevent fork-bombs', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  await ctx.plugin(subagents, { maxDepth: 2 })

  ctx.agentLoop.setFactory((_cfg, _agentId, signal) => ({
    run: async (claimed) => {
      const prompt = claimed[0]?.text ?? ''
      if (prompt === 'recurse') {
        await ctx.tools.invoke('subagent_spawn', { prompt: 'recurse' }, signal)
      }
      return { text: 'ok', steps: [] }
    },
  }))

  await assert.rejects(
    () => ctx.tools.invoke('subagent_spawn', { prompt: 'recurse' }),
    /recursion depth limit exceeded \(max 2\)/i,
  )
})

test('subagents enforce per-parent and global concurrency caps and release slots after completion', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  await ctx.plugin(subagents, { maxPerParent: 2, maxGlobal: 3 })

  const resolvers: Array<() => void> = []
  ctx.agentLoop.setFactory(() => ({
    run: () =>
      new Promise((resolve) => {
        resolvers.push(() => resolve({ text: 'done', steps: [] }))
      }),
  }))

  const p1 = ctx.tools.invoke('subagent_spawn', { prompt: 'a1', parentAgentId: 'parent-A' })
  const p2 = ctx.tools.invoke('subagent_spawn', { prompt: 'a2', parentAgentId: 'parent-A' })
  // 3rd for same parent hits per-parent cap (2)
  await assert.rejects(
    () => ctx.tools.invoke('subagent_spawn', { prompt: 'a3', parentAgentId: 'parent-A' }),
    /per-parent concurrency limit reached \(max 2\)/i,
  )

  // Different parent can take global slot 3
  const p3 = ctx.tools.invoke('subagent_spawn', { prompt: 'b1', parentAgentId: 'parent-B' })
  // 4th overall hits global cap (3)
  await assert.rejects(
    () => ctx.tools.invoke('subagent_spawn', { prompt: 'c1', parentAgentId: 'parent-C' }),
    /global concurrency limit reached \(max 3\)/i,
  )

  // Wait for agentLoop.run to register resolvers, then complete all 3
  while (resolvers.length < 3) await new Promise((r) => setTimeout(r, 5))
  for (const fn of resolvers.splice(0)) fn()
  await Promise.all([p1, p2, p3])

  // Slots released: can spawn again cleanly
  const p4 = ctx.tools.invoke('subagent_spawn', { prompt: 'a4', parentAgentId: 'parent-A' })
  while (resolvers.length < 1) await new Promise((r) => setTimeout(r, 5))
  resolvers.shift()!()
  const res4 = (await p4) as { agentId: string; text: string }
  assert.equal(res4.text, 'done')
  assert.equal(ctx.agents.get(res4.agentId), undefined)
})

test('clock_now returns structured { iso, epochMs } consistent with Date.now()', async () => {
  const ctx = await spine()
  const before = Date.now()
  const result = (await ctx.tools.invoke('clock_now', {})) as { iso: string; epochMs: number }
  const after = Date.now()
  assert.equal(typeof result, 'object')
  assert.equal(typeof result.iso, 'string')
  assert.equal(typeof result.epochMs, 'number')
  assert.equal(Number.isFinite(result.epochMs), true)
  assert.ok(result.epochMs >= before && result.epochMs <= after)
  assert.equal(Date.parse(result.iso), result.epochMs)
  assert.equal(new Date(result.epochMs).toISOString(), result.iso)
})
