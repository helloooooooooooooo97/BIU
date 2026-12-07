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
import { AgentLoop, type ClaimedInput } from '@biu/host-sessions/loop'
import type { AssistantReply, LlmClient, LlmMessage } from '@biu/host-llm'

class ScriptedLlm implements LlmClient {
  constructor(private replies: AssistantReply[]) {}
  async chat(_messages: LlmMessage[]): Promise<AssistantReply> {
    const next = this.replies.shift()
    if (!next) throw new Error('unexpected extra llm.chat')
    return next
  }
}

test('setFactory swaps the runner used by agents', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agentLoop.setFactory(() => ({
    run: async (claimed: ClaimedInput[]) => ({
      text: `factory:${claimed.map((item) => item.text).join(',')}`,
      steps: [],
    }),
  }))
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })
  const agent = await ctx.agents.create()
  const turn = await agent.send('hi')
  assert.equal(turn.text, 'factory:hi')
})

test('system prompt is appended once per turn, not every step', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  ctx.tools.register({
    name: 'echo',
    description: 'echo',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    execute: (args) => String(args.text ?? ''),
  })
  const session = await ctx.sessions.create()
  const loop = new AgentLoop(
    ctx,
    new ScriptedLlm([
      { content: null, toolCalls: [{ id: '1', name: 'echo', arguments: '{"text":"a"}' }] },
      { content: 'done', toolCalls: [] },
    ]),
    session.id,
    new AbortController().signal,
  )
  await loop.run([{ kind: 'wake', text: 'x' }])
  const prompts = (await ctx.sessions.require(session.id)).events.filter((item) => item.type === 'system/prompt')
  assert.equal(prompts.length, 1)
})

test('agent-loop plugin config injects toolConcurrency and ctxBudget without mutating process.env', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop, { toolConcurrency: 1, ctxBudget: 12_000 })

  assert.equal(ctx.agentLoop.config.toolConcurrency, 1)
  assert.equal(ctx.agentLoop.config.ctxBudget, 12_000)

  let inFlight = 0
  let maxInFlight = 0
  ctx.tools.register({
    name: 'slow_read',
    description: 'slow read',
    execution: 'parallel',
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((r) => setTimeout(r, 20))
      inFlight -= 1
      return 'ok'
    },
  })

  const session = await ctx.sessions.create()
  const loop = new AgentLoop(
    ctx,
    new ScriptedLlm([
      {
        content: null,
        toolCalls: [
          { id: 'c1', name: 'slow_read', arguments: '{}' },
          { id: 'c2', name: 'slow_read', arguments: '{}' },
        ],
      },
      { content: 'all done', toolCalls: [] },
    ]),
    session.id,
    new AbortController().signal,
    ctx.agentLoop.config,
  )
  await loop.run([{ kind: 'wake', text: 'go' }])
  assert.equal(maxInFlight, 1, 'toolConcurrency: 1 must serialize parallel tools without env var')

  // Contrast: toolConcurrency: 2 allows both parallel tools to overlap
  maxInFlight = 0
  const loop2 = new AgentLoop(
    ctx,
    new ScriptedLlm([
      {
        content: null,
        toolCalls: [
          { id: 'c3', name: 'slow_read', arguments: '{}' },
          { id: 'c4', name: 'slow_read', arguments: '{}' },
        ],
      },
      { content: 'all done 2', toolCalls: [] },
    ]),
    session.id,
    new AbortController().signal,
    { toolConcurrency: 2 },
  )
  await loop2.run([{ kind: 'wake', text: 'go2' }])
  assert.equal(maxInFlight, 2, 'toolConcurrency: 2 must run parallel tools concurrently')
})
