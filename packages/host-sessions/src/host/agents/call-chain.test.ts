import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from '@biu/host-sessions'
import * as tools from '@biu/host-tools'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import * as llm from '@biu/host-llm'
import * as agentLoop from '@biu/host-sessions/loop'
import { currentAgentCallChain, runWithAgentCallChain } from '@biu/host-runtime/data-paths'
import * as agents from './index.ts'

test('LiveAgent propagates AgentCallChain across async send({ wait: false })', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(llm)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)
  ctx.agents.configure({ provider: 'deepseek', apiKey: '', model: 'x' })

  const agent = await ctx.agents.create()
  let observedChain: readonly string[] | undefined
  const origCreate = ctx.agentLoop.create.bind(ctx.agentLoop)
  ctx.agentLoop.create = ((config, sessionId, signal) => {
    const runner = origCreate(config, sessionId, signal)
    runner.run = async () => {
      observedChain = currentAgentCallChain()?.chain
      return { text: 'ok', steps: [] }
    }
    return runner
  }) as typeof ctx.agentLoop.create

  await runWithAgentCallChain({ chain: ['caller-a', agent.sessionId] }, () =>
    agent.send('ping', { wait: false }),
  )
  for (let i = 0; i < 50 && !observedChain; i += 1) {
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.deepEqual(observedChain, ['caller-a', agent.sessionId])
})
