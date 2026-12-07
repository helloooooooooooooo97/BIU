import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from '@biu/host-sessions'
import * as tools from '@biu/host-tools'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import { AgentLoop } from '@biu/host-sessions/loop'
import type { AssistantReply, LlmClient } from '@biu/host-llm'

async function spine() {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  const session = await ctx.sessions.create()
  return { ctx, sessionId: session.id }
}

test('AgentLoop breaks consecutive identical failing tool-call thrashing and resets on success', async () => {
  const prevFail = process.env.BIU_AGENT_MAX_REPEAT_FAILURES
  const prevSteps = process.env.BIU_AGENT_MAX_STEPS
  process.env.BIU_AGENT_MAX_REPEAT_FAILURES = '3'
  process.env.BIU_AGENT_MAX_STEPS = '20'
  try {
    const { ctx, sessionId } = await spine()
    ctx.tools.register({
      name: 'flaky',
      description: 'flaky',
      parameters: { type: 'object', properties: { mode: { type: 'string' } } },
      execute: (args) => {
        if (args.mode === 'ok') return 'recovered'
        throw new Error('permission denied')
      },
    })
    let step = 0
    const llm: LlmClient = {
      async chat(): Promise<AssistantReply> {
        step += 1
        if (step === 3) {
          return {
            content: 'try ok',
            toolCalls: [{ id: `tc-${step}`, name: 'flaky', arguments: JSON.stringify({ mode: 'ok' }) }],
          }
        }
        return {
          content: 'try bad',
          toolCalls: [{ id: `tc-${step}`, name: 'flaky', arguments: JSON.stringify({ mode: 'bad' }) }],
        }
      },
    }
    const loop = new AgentLoop(ctx, llm, sessionId, new AbortController().signal)
    const turn = await loop.run([{ kind: 'wake', text: 'thrash' }])
    assert.equal(step, 6)
    assert.match(turn.text, /重复触发相同的工具失败.*自动熔断/)
    const events = (await ctx.sessions.require(sessionId)).events
    const end = [...events].reverse().find((e) => e.type === 'turn/end')
    assert.equal(end?.type === 'turn/end' ? end.reason : '', 'tool-loop-detected')
  } finally {
    if (prevFail === undefined) delete process.env.BIU_AGENT_MAX_REPEAT_FAILURES
    else process.env.BIU_AGENT_MAX_REPEAT_FAILURES = prevFail
    if (prevSteps === undefined) delete process.env.BIU_AGENT_MAX_STEPS
    else process.env.BIU_AGENT_MAX_STEPS = prevSteps
  }
})
