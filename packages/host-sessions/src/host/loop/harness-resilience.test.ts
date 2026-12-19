import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from '@biu/host-sessions'
import * as tools from '@biu/host-tools'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import * as agentLoop from '@biu/host-sessions/loop'
import * as llmPlugin from '@biu/host-llm'
import {
  AgentLoop,
  MAX_TOOL_RESULT_CHARS,
  TOOL_OUTPUT_SPILL_DIR,
  formatSpilledToolResult,
  spillToolOutput,
  type AgentLoopRunOptions,
  type ClaimedInput,
} from '@biu/host-sessions/loop'
import type { AssistantReply, ChatOptions, LlmClient, LlmMessage } from '@biu/host-llm'
import {
  buildStructuredCompactText,
  compactTranscript,
  currentTurnUserRequest,
  mechanicalCompactText,
  resolveAutoCompactThreshold,
  shouldAutoCompact,
} from './auto-compact.ts'

let biuHome = ''
let prevBiuHome: string | undefined

beforeEach(async () => {
  prevBiuHome = process.env.BIU_HOME
  biuHome = await mkdtemp(join(tmpdir(), 'biu-harness-resilience-'))
  process.env.BIU_HOME = biuHome
})

afterEach(async () => {
  if (prevBiuHome === undefined) delete process.env.BIU_HOME
  else process.env.BIU_HOME = prevBiuHome
  await rm(biuHome, { recursive: true, force: true })
})

async function spine() {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  const session = await ctx.sessions.create()
  return { ctx, agentId: session.id }
}

const isSummaryRequest = (messages: LlmMessage[]) =>
  messages.some((m) => m.role === 'system' && typeof m.content === 'string' && m.content.includes('【压缩目标】'))

const textOf = (m: LlmMessage) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''))

test('proactive auto-compact defaults to 80% of the context window and still honors explicit overrides', () => {
  assert.equal(resolveAutoCompactThreshold(undefined, 200_000), 160_000)
  assert.equal(resolveAutoCompactThreshold('', 1_000_000), 800_000)
  assert.equal(resolveAutoCompactThreshold(50_000, 200_000), 50_000)
  assert.equal(resolveAutoCompactThreshold(900_000, 200_000), 200_000)
  assert.equal(resolveAutoCompactThreshold(0.4, 200_000), 1)
  const base = { contextWindowTokens: 200_000, toolCalls: [] }
  assert.equal(shouldAutoCompact({ ...base, inputTokens: 150_000 }), false)
  assert.equal(shouldAutoCompact({ ...base, inputTokens: 160_000 }), false)
  assert.equal(shouldAutoCompact({ ...base, inputTokens: 160_001 }), true)
  assert.equal(shouldAutoCompact({ ...base, inputTokens: 170_000, config: { autoCompactInputTokens: 190_000 } }), false)
})

test('buildStructuredCompactText uses the LLM with COMPACT_GUIDE and falls back to mechanical text on failure / timeout / abort', async () => {
  const events = [
    { type: 'turn/start' },
    { type: 'user/message', text: '把登录页改成暗色' },
    { type: 'assistant/message', text: '好的，先看样式' },
    { type: 'tool/call', name: 'read', arguments: '{"path":"a.css"}' },
    { type: 'tool/result', name: 'read', detail: 'body { color: #fff }' },
  ]
  let seen: LlmMessage[] = []
  let seenTools: unknown[] | undefined
  const ok: LlmClient = {
    async chat(messages, toolsArg) {
      seen = messages
      seenTools = toolsArg
      return { content: '  1. 进度：改暗色\n2. 未完成：改按钮  ', toolCalls: [] }
    },
  }
  assert.equal(await buildStructuredCompactText(ok, events), '1. 进度：改暗色\n2. 未完成：改按钮')
  assert.equal(isSummaryRequest(seen), true)
  assert.deepEqual(seenTools, [])
  assert.match(textOf(seen.at(-1)!), /\[用户\] 把登录页改成暗色/)
  assert.match(textOf(seen.at(-1)!), /\[结果 read\] body/)

  const mechanical = mechanicalCompactText(events)
  const failing: LlmClient = { chat: async () => { throw new Error('Overloaded') } }
  assert.equal(await buildStructuredCompactText(failing, events), mechanical)

  const empty: LlmClient = { chat: async () => ({ content: '   ', toolCalls: [] }) }
  assert.equal(await buildStructuredCompactText(empty, events), mechanical)

  const hanging: LlmClient = { chat: () => new Promise<AssistantReply>(() => {}) }
  const t0 = Date.now()
  assert.equal(await buildStructuredCompactText(hanging, events, undefined, { timeoutMs: 30 }), mechanical)
  assert.ok(Date.now() - t0 < 2_000)

  const ac = new AbortController()
  ac.abort()
  let called = false
  const never: LlmClient = { chat: async () => { called = true; return { content: 'x', toolCalls: [] } } }
  assert.equal(await buildStructuredCompactText(never, events, ac.signal), mechanical)
  assert.equal(called, false)
})

test('compactTranscript keeps the previous summary + tail and currentTurnUserRequest only covers the open turn', () => {
  const events = [
    { type: 'turn/start' },
    { type: 'user/message', text: '旧回合' },
    { type: 'tool/call', name: 'context_compact_submit', arguments: JSON.stringify({ text: '之前的摘要' }) },
    { type: 'turn/start' },
    { type: 'user/message', text: '新任务 A' },
    { type: 'user/message', text: '补充 B' },
    { type: 'assistant/message', text: 'x'.repeat(500) },
  ]
  const transcript = compactTranscript(events, 200)
  assert.match(transcript, /【此前摘要】\n之前的摘要/)
  assert.doesNotMatch(transcript, /旧回合/)
  assert.match(transcript, /更早内容已省略/)
  assert.equal(currentTurnUserRequest(events), '新任务 A\n---\n补充 B')
})

test('AgentLoop proactively compacts at 80% with an LLM structured summary', async () => {
  const { ctx, agentId } = await spine()
  const calls: LlmMessage[][] = []
  const llm: LlmClient = {
    async chat(messages) {
      calls.push(messages)
      if (isSummaryRequest(messages)) return { content: 'STRUCTURED-HANDOFF', toolCalls: [] }
      return { content: 'final answer', toolCalls: [], usage: { inputTokens: 170_000, outputTokens: 5 } }
    },
  }
  const turn = await new AgentLoop(ctx, llm, agentId, new AbortController().signal).run([{ kind: 'wake', text: 'hi' }])
  assert.equal(turn.text, 'final answer')
  assert.equal(calls.length, 2)
  const events = (await ctx.sessions.require(agentId)).events
  const compact = events.find((e) => e.type === 'tool/call' && e.name === 'context_compact_submit')
  assert.ok(compact && compact.type === 'tool/call')
  assert.equal(JSON.parse(compact.arguments).text, 'STRUCTURED-HANDOFF')
  assert.deepEqual(events.slice(-2).map((e) => e.type), ['step/end', 'turn/end'])
})

test('AgentLoop does not auto-compact below 80% of the window', async () => {
  const { ctx, agentId } = await spine()
  let calls = 0
  const llm: LlmClient = {
    async chat() {
      calls += 1
      return { content: 'ok', toolCalls: [], usage: { inputTokens: 150_000, outputTokens: 5 } }
    },
  }
  await new AgentLoop(ctx, llm, agentId, new AbortController().signal).run([{ kind: 'wake', text: 'hi' }])
  assert.equal(calls, 1)
  const events = (await ctx.sessions.require(agentId)).events
  assert.equal(events.some((e) => e.type === 'tool/call' && e.name === 'context_compact_submit'), false)
})

test('context-overflow triggers an emergency compact point, re-derives messages, and retries once', async () => {
  const { ctx, agentId } = await spine()
  const mainCalls: LlmMessage[][] = []
  const llm: LlmClient = {
    async chat(messages) {
      if (isSummaryRequest(messages)) return { content: 'EMERGENCY-SUMMARY', toolCalls: [] }
      mainCalls.push(messages)
      if (mainCalls.length === 1) {
        throw new Error("This model's maximum context length is 128000 tokens. However, your messages resulted in 140000 tokens.")
      }
      return { content: 'recovered', toolCalls: [] }
    },
  }
  const turn = await new AgentLoop(ctx, llm, agentId, new AbortController().signal).run([
    { kind: 'wake', text: '分析这个大日志' },
  ])
  assert.equal(turn.text, 'recovered')
  assert.equal(turn.halt, undefined)
  assert.equal(mainCalls.length, 2)
  const retried = mainCalls[1]!
  const summaryMsg = retried.find((m) => m.role === 'system' && textOf(m).includes('[已压缩的历史摘要]'))
  assert.ok(summaryMsg, 'retry must see the compact summary')
  assert.match(textOf(summaryMsg), /EMERGENCY-SUMMARY/)
  assert.match(textOf(summaryMsg), /【当前回合用户请求】\n分析这个大日志/)
  const events = (await ctx.sessions.require(agentId)).events
  const compactIdx = events.findIndex((e) => e.type === 'tool/call' && e.name === 'context_compact_submit')
  assert.ok(compactIdx > 0)
  assert.equal(events[compactIdx + 1]?.type, 'tool/result')
  const last = events.at(-1)
  assert.equal(last?.type === 'turn/end' ? last.reason : '', 'complete')
})

test('context-overflow that persists after the emergency compact fails the turn instead of looping', async () => {
  const { ctx, agentId } = await spine()
  let mainCalls = 0
  const llm: LlmClient = {
    async chat(messages) {
      if (isSummaryRequest(messages)) throw new Error('summary down') // 回落机械摘要
      mainCalls += 1
      throw new Error('prompt is too long: 250000 tokens > 200000 maximum')
    },
  }
  const turn = await new AgentLoop(ctx, llm, agentId, new AbortController().signal).run([{ kind: 'wake', text: 'x' }])
  assert.equal(mainCalls, 2)
  assert.equal(turn.halt, true)
  assert.match(turn.text, /模型调用失败：.*prompt is too long/)
  const compact = (await ctx.sessions.require(agentId)).events.find(
    (e) => e.type === 'tool/call' && e.name === 'context_compact_submit',
  )
  assert.ok(compact && compact.type === 'tool/call')
  assert.match(JSON.parse(compact.arguments).text, /用户: x/)
})

test('oversized tool output spills to <artifacts>/tool-outputs/<callId>.txt with path + counts + head/tail preview', async () => {
  const { ctx, agentId } = await spine()
  const lines = Array.from({ length: 4_000 }, (_, i) => `line-${i} ${'z'.repeat(20)}`)
  const full = lines.join('\n')
  assert.ok(full.length > MAX_TOOL_RESULT_CHARS)
  ctx.tools.register({
    name: 'big_log',
    description: 'big',
    parameters: { type: 'object', properties: {} },
    execute: () => full,
  })
  let step = 0
  let seenToolMessage = ''
  const llm: LlmClient = {
    async chat(messages) {
      step += 1
      if (step === 1) return { content: '', toolCalls: [{ id: 'call/../big:1', name: 'big_log', arguments: '{}' }] }
      seenToolMessage = textOf(messages.find((m) => m.role === 'tool')!)
      return { content: 'read it', toolCalls: [] }
    },
  }
  const turn = await new AgentLoop(ctx, llm, agentId, new AbortController().signal).run([{ kind: 'wake', text: 'go' }])
  assert.equal(turn.text, 'read it')
  const result = (await ctx.sessions.require(agentId)).events.find((e) => e.type === 'tool/result' && e.name === 'big_log')
  assert.ok(result && result.type === 'tool/result')
  const detail = result.detail
  assert.ok(detail.length <= MAX_TOOL_RESULT_CHARS + 200, `detail length ${detail.length}`)
  const match = /已保存到文件：(\S+?\.txt)/.exec(detail)
  assert.ok(match, detail.slice(0, 300))
  const path = match[1]!
  assert.ok(path.startsWith(join(biuHome)), path)
  assert.ok(path.includes(`${TOOL_OUTPUT_SPILL_DIR}/`))
  assert.ok(path.endsWith(`${TOOL_OUTPUT_SPILL_DIR}/call___big_1.txt`), 'callId must be sanitized into a flat file name')
  assert.equal(await readFile(path, 'utf8'), full)
  assert.match(detail, new RegExp(`共 ${lines.length} 行 / ${full.length} 字符`))
  assert.match(detail, /line-0 /) // head
  assert.match(detail, /line-3999 /) // tail
  assert.match(detail, /chars clipped/)
  assert.equal(seenToolMessage, detail)
})

test('spillToolOutput + formatSpilledToolResult helpers stay bounded', async () => {
  const dir = join(biuHome, 'artifacts', 'agent-x')
  const content = 'a\n'.repeat(20_000)
  const file = await spillToolOutput(dir, '', content)
  assert.ok(file.startsWith(join(dir, TOOL_OUTPUT_SPILL_DIR)))
  assert.equal(await readFile(file, 'utf8'), content)
  const text = formatSpilledToolResult(content, file, true)
  assert.ok(text.length <= MAX_TOOL_RESULT_CHARS + 200)
  assert.match(text, /共 20000 行 \/ 40000 字符/)
  assert.match(text, /仅保存前/)
})

test('mid-turn steer inputs are injected as user/message between steps without aborting the turn', async () => {
  const { ctx, agentId } = await spine()
  ctx.tools.register({
    name: 'echo',
    description: 'echo',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    execute: (args) => String(args.text ?? ''),
  })
  const queue: ClaimedInput[][] = [[{ kind: 'inject', text: '改用方案 B', sender: { type: 'user' } as never }], []]
  let drains = 0
  const opts: AgentLoopRunOptions = {
    drainMidTurn: () => {
      drains += 1
      return queue.shift() ?? []
    },
  }
  const llmCalls: LlmMessage[][] = []
  const llm: LlmClient = {
    async chat(messages) {
      llmCalls.push(messages)
      if (llmCalls.length === 1) return { content: '先试方案 A', toolCalls: [{ id: 't1', name: 'echo', arguments: '{"text":"A"}' }] }
      if (llmCalls.length === 2) return { content: '', toolCalls: [{ id: 't2', name: 'echo', arguments: '{"text":"B"}' }] }
      return { content: '已按方案 B 完成', toolCalls: [] }
    },
  }
  const ac = new AbortController()
  const turn = await new AgentLoop(ctx, llm, agentId, ac.signal).run([{ kind: 'wake', text: '做任务' }], opts)
  assert.equal(turn.text, '已按方案 B 完成')
  assert.equal(ac.signal.aborted, false)
  assert.equal(drains, 2) // 每个工具步结束各一次；终态回复不再 drain
  // 第二次 LLM 调用立即看到了纠偏，且位于工具结果之后
  const second = llmCalls[1]!
  const lastUser = [...second].reverse().find((m) => m.role === 'user')
  assert.equal(textOf(lastUser!), '改用方案 B')
  const toolIdx = second.findIndex((m) => m.role === 'tool')
  assert.ok(toolIdx >= 0 && second.indexOf(lastUser!) > toolIdx)
  // 持久化顺序：step/end(0) → user/message(steer) → step/start(1)，同一回合
  const events = (await ctx.sessions.require(agentId)).events
  const steerIdx = events.findIndex((e) => e.type === 'user/message' && e.text === '改用方案 B')
  assert.equal(events[steerIdx - 1]?.type, 'step/end')
  assert.equal(events[steerIdx + 1]?.type, 'step/start')
  assert.equal(events.filter((e) => e.type === 'turn/start').length, 1)
  assert.equal(events.filter((e) => e.type === 'turn/end').length, 1)
})

test('drainMidTurn errors are ignored and AgentLoopService.create forwards run opts (1-arg callers unchanged)', async () => {
  const { ctx, agentId } = await spine()
  await ctx.plugin(llmPlugin)
  await ctx.plugin(agentLoop)
  const seen: Array<{ args: number; opts?: AgentLoopRunOptions }> = []
  ctx.agentLoop.setFactory(() => ({
    run: async (...args: unknown[]) => {
      seen.push({ args: args.length, opts: args[1] as AgentLoopRunOptions | undefined })
      return { text: 'ok', steps: [] }
    },
  }))
  const runner = ctx.agentLoop.create({ provider: 'openai', apiKey: '', model: 'm' }, agentId, new AbortController().signal)
  await runner.run([{ kind: 'wake', text: 'a' }])
  const drainMidTurn = () => []
  await runner.run([{ kind: 'wake', text: 'b' }], { drainMidTurn })
  assert.equal(seen[0]?.args, 1)
  assert.equal(seen[1]?.opts?.drainMidTurn, drainMidTurn)

  ctx.tools.register({
    name: 'noop',
    description: 'noop',
    parameters: { type: 'object', properties: {} },
    execute: () => 'ok',
  })
  let n = 0
  const llm: LlmClient = {
    async chat(_m: LlmMessage[], _t?: unknown[], _s?: AbortSignal, _o?: ChatOptions) {
      n += 1
      return n === 1 ? { content: '', toolCalls: [{ id: 'n1', name: 'noop', arguments: '{}' }] } : { content: 'done', toolCalls: [] }
    },
  }
  const turn = await new AgentLoop(ctx, llm, agentId, new AbortController().signal).run([{ kind: 'wake', text: 'x' }], {
    drainMidTurn: () => { throw new Error('inbox exploded') },
  })
  assert.equal(turn.text, 'done')
})
