import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import type { BlobStorePort } from '@biu/host-runtime/ports'
import { artifactsDir } from '@biu/host-sessions/artifacts'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from '@biu/host-sessions'
import { persistPastedImages } from '@biu/host-sessions/artifacts'
import * as tools from '@biu/host-tools'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import {
  AgentLoop,
  DEFAULT_CLOUD_MAX_AGENT_STEPS,
  DEFAULT_MAX_AGENT_STEPS,
  MAX_TOOL_RESULT_CHARS,
  resolveMaxSteps,
  truncateToolResult,
  type AgentTurn,
} from '@biu/host-sessions/loop'
import type { AssistantReply, LlmClient, LlmMessage } from '@biu/host-llm'

class ScriptedLlm implements LlmClient {
  constructor(private replies: AssistantReply[]) {}

  async chat(
    _messages: LlmMessage[],
    _tools?: unknown[],
    _signal?: AbortSignal,
    options?: { onDelta?: (text: string) => void | Promise<void> },
  ): Promise<AssistantReply> {
    const next = this.replies.shift()
    if (!next) throw new Error('unexpected extra llm.chat')
    if (next.content) await options?.onDelta?.(next.content)
    return next
  }
}

async function spine() {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  const session = await ctx.sessions.create()
  return { ctx, agentId: session.id }
}

test('loop emits coalesced assistant/chunk deltas over WS and compacts transient chunks once assistant/message persists', async () => {
  const { ctx, agentId } = await spine()
  const emittedChunks: string[] = []
  ctx.on('agent/event', (payload) => {
    const ev = (payload as { event: { type: string; text?: string } }).event
    if (ev.type === 'assistant/chunk' && typeof ev.text === 'string') {
      emittedChunks.push(ev.text)
    }
  })
  const llm: LlmClient = {
    async chat(_messages, _tools, _signal, options) {
      await options?.onDelta?.('Hel')
      await options?.onDelta?.('lo')
      return { content: 'Hello', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } }
    },
  }
  const loop = new AgentLoop(ctx, llm, agentId, new AbortController().signal)
  const turn = await loop.run([{ kind: 'wake', text: 'hi' }])
  assert.equal(turn.text, 'Hello')
  // onDelta 在 ~48ms 窗口内合并后再推送，同一步内多次 delta 合并广播
  assert.deepEqual(emittedChunks, ['Hello'])
  // assistant/message 落盘后，已被覆盖的瞬态正文 chunk 从持久日志中回收
  const chunks = (await ctx.sessions.require(agentId)).events.filter((event) => event.type === 'assistant/chunk')
  assert.equal(chunks.length, 0)
  const message = (await ctx.sessions.require(agentId)).events.find((event) => event.type === 'assistant/message')
  assert.equal(message?.type === 'assistant/message' && message.usage?.inputTokens, 1)
})

test('streamed tool deltas stay behind the assistant message', async () => {
  const { ctx, agentId } = await spine()
  ctx.tools.register({
    name: 'echo',
    description: 'echo',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    execute: (args) => String(args.text ?? ''),
  })
  let chats = 0
  const llm: LlmClient = {
    async chat(_messages, _tools, _signal, options) {
      chats += 1
      if (chats > 1) return { content: 'done', toolCalls: [] }
      options?.onToolDelta?.({ id: '1', name: 'echo', arguments: '{"text":' })
      options?.onToolDelta?.({ id: '1', name: 'echo', arguments: '{"text":"pong"}' })
      await new Promise((resolve) => setTimeout(resolve, 80))
      return {
        content: 'calling',
        toolCalls: [{ id: '1', name: 'echo', arguments: '{"text":"pong"}' }],
      }
    },
  }
  const loop = new AgentLoop(ctx, llm, agentId, new AbortController().signal)
  await loop.run([{ kind: 'wake', text: 'echo' }])
  const types = (await ctx.sessions.require(agentId)).events.map((event) => event.type)
  const message = types.indexOf('assistant/message')
  const call = types.indexOf('tool/call')
  const result = types.indexOf('tool/result')
  assert.ok(message >= 0 && call > message && result > call)
})

test('streamed tool deltas emit live partial previews before llm.chat finishes without polluting persisted order', async () => {
  const { ctx, agentId } = await spine()
  ctx.tools.register({
    name: 'echo',
    description: 'echo',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    execute: (args) => String(args.text ?? ''),
  })
  const liveEvents: Array<{
    type: string
    id?: string
    arguments?: string
    argumentsDelta?: string
    partial?: boolean
    seq: number
  }> = []
  ctx.on('agent/event', (payload) => {
    const ev = (
      payload as {
        event: {
          type: string
          id?: string
          arguments?: string
          argumentsDelta?: string
          partial?: boolean
          seq: number
        }
      }
    ).event
    if (ev.type === 'tool/call' || ev.type === 'assistant/message') liveEvents.push({ ...ev })
  })
  let sawPreviewDuringChat = false
  let chats = 0
  const llm: LlmClient = {
    async chat(_messages, _tools, _signal, options) {
      chats += 1
      if (chats > 1) return { content: 'done', toolCalls: [] }
      options?.onToolDelta?.({ id: 'call-live', name: 'echo', arguments: '{"text":"hel' })
      // 首包应立即广播，无需等整个 llm.chat 结束
      sawPreviewDuringChat = liveEvents.some(
        (e) => e.type === 'tool/call' && e.id === 'call-live' && e.partial === true && e.seq < 0,
      )
      options?.onToolDelta?.({ id: 'call-live', name: 'echo', arguments: '{"text":"hello world"}' })
      await new Promise((resolve) => setTimeout(resolve, 90))
      return {
        content: 'calling',
        toolCalls: [{ id: 'call-live', name: 'echo', arguments: '{"text":"hello world"}' }],
      }
    },
  }
  const loop = new AgentLoop(ctx, llm, agentId, new AbortController().signal)
  await loop.run([{ kind: 'wake', text: 'echo' }])

  assert.equal(sawPreviewDuringChat, true)
  const previews = liveEvents.filter((e) => e.type === 'tool/call' && e.partial === true)
  assert.ok(previews.length >= 2)
  assert.equal(previews[0]?.arguments, '{"text":"hel')
  assert.equal(previews[0]?.argumentsDelta, undefined)
  assert.equal(previews[1]?.arguments, '')
  assert.equal(previews[1]?.argumentsDelta, 'lo world"}')
  const reconstructed = previews.reduce(
    (acc, ev) => (typeof ev.argumentsDelta === 'string' ? acc + ev.argumentsDelta : ev.arguments ?? ''),
    '',
  )
  assert.equal(reconstructed, '{"text":"hello world"}')

  // 持久化日志仍严格保持 assistant/message -> tool/call -> tool/result，且不残存 partial
  const persisted = (await ctx.sessions.require(agentId)).events
  assert.equal(persisted.some((e) => e.type === 'tool/call' && e.partial), false)
  const types = persisted.map((e) => e.type)
  const msgIdx = types.indexOf('assistant/message')
  const callIdx = types.indexOf('tool/call')
  const resIdx = types.indexOf('tool/result')
  assert.ok(msgIdx >= 0 && callIdx > msgIdx && resIdx > callIdx)
})

test('cancelled llm.chat leaves no persisted tool/call after streaming partial previews', async () => {
  const { ctx, agentId } = await spine()
  const ac = new AbortController()
  const llm: LlmClient = {
    async chat(_messages, _tools, signal, options) {
      options?.onToolDelta?.({ id: 'call-abort', name: 'echo', arguments: '{"text":"half' })
      ac.abort()
      if (signal?.aborted) throw new Error('cancelled')
      return { content: null, toolCalls: [] }
    },
  }
  const loop = new AgentLoop(ctx, llm, agentId, ac.signal)
  await assert.rejects(() => loop.run([{ kind: 'wake', text: 'abort me' }]), /cancelled/)
  const persisted = (await ctx.sessions.require(agentId)).events
  assert.equal(persisted.some((e) => e.type === 'tool/call'), false)
  assert.equal(persisted.at(-1)?.type, 'turn/end')
})

test('loop invokes multiple tools concurrently', async () => {
  const { ctx, agentId } = await spine()
  let inflight = 0
  let peak = 0
  ctx.tools.register({
    name: 'hold',
    description: 'hold',
    parameters: { type: 'object', properties: { id: { type: 'string' } } },
    execution: 'parallel',
    execute: async (args) => {
      inflight += 1
      peak = Math.max(peak, inflight)
      await new Promise((resolve) => setTimeout(resolve, 60))
      inflight -= 1
      return String(args.id ?? '')
    },
  })
  const loop = new AgentLoop(
    ctx,
    new ScriptedLlm([
      {
        content: null,
        toolCalls: [
          { id: '1', name: 'hold', arguments: '{"id":"a"}' },
          { id: '2', name: 'hold', arguments: '{"id":"b"}' },
        ],
      },
      { content: 'both done', toolCalls: [] },
    ]),
    agentId,
    new AbortController().signal,
  )
  const turn = await loop.run([{ kind: 'wake', text: 'go' }])
  assert.equal(peak, 2)
  assert.deepEqual(
    turn.steps.map((item) => item.detail),
    ['a', 'b'],
  )
  const types = (await ctx.sessions.require(agentId)).events.map((event) => event.type)
  const firstResult = types.indexOf('tool/result')
  const secondCall = types.lastIndexOf('tool/call')
  assert.ok(secondCall >= 0 && firstResult >= 0 && secondCall < firstResult)
})

test('loop invokes tools then asks the model again', async () => {
  const { ctx, agentId } = await spine()
  ctx.tools.register({
    name: 'echo',
    description: 'echo',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    execute: (args) => String(args.text ?? ''),
  })
  const finished: Array<{ agentId?: string; text?: string }> = []
  ctx.on('agent/finished', (event) => {
    finished.push(event as { agentId?: string; text?: string })
  })
  const loop = new AgentLoop(
    ctx,
    new ScriptedLlm([
      { content: null, toolCalls: [{ id: '1', name: 'echo', arguments: '{"text":"pong"}' }] },
      { content: '收到 pong', toolCalls: [] },
    ]),
    agentId,
    new AbortController().signal,
  )
  const turn = await loop.run([{ kind: 'wake', text: 'echo' }])
  assert.equal(turn.text, '收到 pong')
  assert.deepEqual(finished, [{ agentId, text: '收到 pong' }])
  assert.deepEqual(turn.steps, [{ name: 'echo', ok: true, detail: 'pong' }])
  const messages = ctx.sessions.deriveMessages(agentId)
  assert.equal(messages.some((item) => item.role === 'tool' && item.content === 'pong'), true)
})

test('parallel tools overlap while exclusive tools form barriers', async () => {
  const { ctx, agentId } = await spine()
  const timeline: string[] = []
  let active = 0
  let maxActive = 0
  const registerParallel = (name: string) =>
    ctx.tools.register({
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
      execution: 'parallel',
      execute: async () => {
        timeline.push(`${name}:start`)
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, 30))
        active -= 1
        timeline.push(`${name}:end`)
        return name
      },
    })
  registerParallel('p1')
  registerParallel('p2')
  registerParallel('p3')
  ctx.tools.register({
    name: 'exclusive',
    description: 'exclusive',
    parameters: { type: 'object', properties: {} },
    execute: () => {
      timeline.push('exclusive:start')
      timeline.push('exclusive:end')
      return 'exclusive'
    },
  })
  const loop = new AgentLoop(
    ctx,
    new ScriptedLlm([
      {
        content: null,
        toolCalls: [
          { id: '1', name: 'p1', arguments: '{}' },
          { id: '2', name: 'p2', arguments: '{}' },
          { id: '3', name: 'exclusive', arguments: '{}' },
          { id: '4', name: 'p3', arguments: '{}' },
        ],
      },
      { content: 'done', toolCalls: [] },
    ]),
    agentId,
    new AbortController().signal,
  )

  const turn = await loop.run([{ kind: 'wake', text: 'run' }])
  assert.equal(maxActive, 2)
  assert.ok(timeline.indexOf('exclusive:start') > timeline.indexOf('p1:end'))
  assert.ok(timeline.indexOf('exclusive:start') > timeline.indexOf('p2:end'))
  assert.ok(timeline.indexOf('p3:start') > timeline.indexOf('exclusive:end'))
  assert.deepEqual(turn.steps.map((item) => item.name), ['p1', 'p2', 'exclusive', 'p3'])

  const events = (await ctx.sessions.require(agentId)).events
  const calls = events.filter((event) => event.type === 'tool/call' && ['1', '2', '3', '4'].includes(event.id))
  const results = events.filter((event) => event.type === 'tool/result' && ['1', '2', '3', '4'].includes(event.id))
  assert.equal(calls.length, 4)
  assert.equal(results.length, 4)
  assert.ok(Math.max(...calls.map((event) => event.seq)) < Math.min(...results.map((event) => event.seq)))
})

test('one parallel tool failure does not discard sibling results', async () => {
  const { ctx, agentId } = await spine()
  ctx.tools.register({
    name: 'bad',
    description: 'bad',
    parameters: { type: 'object', properties: {} },
    execution: 'parallel',
    execute: () => {
      throw new Error('broken')
    },
  })
  ctx.tools.register({
    name: 'good',
    description: 'good',
    parameters: { type: 'object', properties: {} },
    execution: 'parallel',
    execute: async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      return 'kept'
    },
  })
  const loop = new AgentLoop(
    ctx,
    new ScriptedLlm([
      {
        content: null,
        toolCalls: [
          { id: '1', name: 'bad', arguments: '{}' },
          { id: '2', name: 'good', arguments: '{}' },
        ],
      },
      { content: 'done', toolCalls: [] },
    ]),
    agentId,
    new AbortController().signal,
  )

  const turn = await loop.run([{ kind: 'wake', text: 'run' }])
  assert.equal(turn.steps[0]?.ok, false)
  assert.match(turn.steps[0]?.detail ?? '', /broken/)
  assert.deepEqual(turn.steps[1], { name: 'good', ok: true, detail: 'kept' })
})

test('missing tool is a step failure, not a crash', async () => {
  const { ctx, agentId } = await spine()
  const loop = new AgentLoop(
    ctx,
    new ScriptedLlm([
      { content: null, toolCalls: [{ id: '1', name: 'gone', arguments: '{}' }] },
      { content: '没有这个工具', toolCalls: [] },
    ]),
    agentId,
    new AbortController().signal,
  )
  const turn = await loop.run([{ kind: 'wake', text: 'x' }])
  assert.equal(turn.steps[0]?.ok, false)
  assert.match(turn.steps[0]?.detail ?? '', /unknown tool: gone/)
  assert.equal(turn.text, '没有这个工具')
})

test('pre-aborted signal never calls the model', async () => {
  const { ctx, agentId } = await spine()
  const abort = new AbortController()
  abort.abort()
  let called = 0
  const llm: LlmClient = {
    chat: async () => {
      called += 1
      return { content: 'nope', toolCalls: [] }
    },
  }
  const loop = new AgentLoop(ctx, llm, agentId, abort.signal)
  await assert.rejects(() => loop.run([{ kind: 'wake', text: 'x' }]), /cancelled/)
  assert.equal(called, 0)
})

test('cancelled signal stops the turn', async () => {
  const { ctx, agentId } = await spine()
  const abort = new AbortController()
  const llm: LlmClient = {
    chat: async () => {
      abort.abort()
      throw new DOMException('aborted', 'AbortError')
    },
  }
  const loop = new AgentLoop(ctx, llm, agentId, abort.signal)
  await assert.rejects(() => loop.run([{ kind: 'wake', text: 'x' }]), /cancelled|AbortError|aborted/i)
})

test('unsupported image is retried without pictures and the turn completes', async () => {
  const { ctx, agentId } = await spine()
  const seen: Array<boolean> = []
  const llm: LlmClient = {
    async chat(messages) {
      const hasImage = messages.some(
        (item) => Array.isArray(item.content) && item.content.some((part) => part.type === 'image_url'),
      )
      seen.push(hasImage)
      if (hasImage) throw new Error('.messages[1].image[0]: You have uploaded an unsupported image')
      return { content: '没图也能说', toolCalls: [] }
    },
  }
  const loop = new AgentLoop(ctx, llm, agentId, new AbortController().signal)
  const turn = await loop.run([
    {
      kind: 'wake',
      text: '看看',
      images: [{ name: 'shot.png', mime: 'image/png', url: 'data:image/png;base64,abc' }],
    },
  ])
  assert.equal(turn.text, '没图也能说')
  assert.equal(turn.halt, undefined)
  assert.deepEqual(seen, [true, false])
  const user = (await ctx.sessions.require(agentId)).events.find((event) => event.type === 'user/message')
  assert.equal(user?.type === 'user/message' && user.images?.length, 1)
  assert.equal(ctx.sessions.llmImagesBlocked(agentId), true)
  const end = (await ctx.sessions.require(agentId)).events.find((event) => event.type === 'turn/end')
  assert.equal(end?.type === 'turn/end' && end.reason, 'complete')
})

test('after image reject later text turns stay text-only even if history still has pictures', async () => {
  const { ctx, agentId } = await spine()
  const seen: Array<boolean> = []
  const llm: LlmClient = {
    async chat(messages) {
      const hasImage = messages.some(
        (item) => Array.isArray(item.content) && item.content.some((part) => part.type === 'image_url'),
      )
      seen.push(hasImage)
      if (hasImage) throw new Error('.messages[1].image[0]: You have uploaded an unsupported image')
      return { content: hasImage ? '图' : '纯文本', toolCalls: [] }
    },
  }
  const first = new AgentLoop(ctx, llm, agentId, new AbortController().signal)
  await first.run([
    {
      kind: 'wake',
      text: '看看',
      images: [{ name: 'shot.png', mime: 'image/png', url: 'data:image/png;base64,abc' }],
    },
  ])
  assert.equal(ctx.sessions.llmImagesBlocked(agentId), true)
  const second = new AgentLoop(ctx, llm, agentId, new AbortController().signal)
  const turn = await second.run([{ kind: 'wake', text: '再问一句' }])
  assert.equal(turn.text, '纯文本')
  assert.equal(turn.halt, undefined)
  assert.equal(seen.at(-1), false)
})

test('image reject after a successful turn only omits pictures added after that reply', async () => {
  const { ctx, agentId } = await spine()
  const seen: Array<string[]> = []
  const llm: LlmClient = {
    async chat(messages) {
      const urls = messages.flatMap((item) =>
        Array.isArray(item.content)
          ? item.content.filter((part) => part.type === 'image_url').map((part) => part.image_url.url)
          : [],
      )
      seen.push(urls)
      if (urls.includes('data:image/png;base64,bad')) {
        throw new Error('.messages[3].image[0]: You have uploaded an unsupported image')
      }
      return { content: urls.length ? '图还在' : '纯文本', toolCalls: [] }
    },
  }
  const first = new AgentLoop(ctx, llm, agentId, new AbortController().signal)
  await first.run([
    {
      kind: 'wake',
      text: '好图',
      images: [{ name: 'ok.png', mime: 'image/png', url: 'data:image/png;base64,ok' }],
    },
  ])
  const second = new AgentLoop(ctx, llm, agentId, new AbortController().signal)
  const turn = await second.run([
    {
      kind: 'wake',
      text: '坏图',
      images: [{ name: 'bad.png', mime: 'image/png', url: 'data:image/png;base64,bad' }],
    },
  ])
  assert.equal(turn.text, '图还在')
  assert.equal(turn.halt, undefined)
  assert.equal(seen.at(-1)?.includes('data:image/png;base64,ok'), true)
  assert.equal(seen.at(-1)?.includes('data:image/png;base64,bad'), false)
})

test('fatal llm error ends the turn idle with halt so the session can take a new message', async () => {
  const { ctx, agentId } = await spine()
  const llm: LlmClient = {
    async chat() {
      throw new Error('llm http 401')
    },
  }
  const loop = new AgentLoop(ctx, llm, agentId, new AbortController().signal)
  const turn = await loop.run([{ kind: 'wake', text: 'hi' }])
  assert.equal(turn.halt, true)
  assert.match(turn.text, /401/)
  const events = (await ctx.sessions.require(agentId)).events
  assert.equal(events.find((event) => event.type === 'turn/end')?.type === 'turn/end' && events.find((event) => event.type === 'turn/end')?.reason, 'llm-error')
  const again = new AgentLoop(
    ctx,
    new ScriptedLlm([{ content: '还能聊', toolCalls: [] }]),
    agentId,
    new AbortController().signal,
  )
  const next = await again.run([{ kind: 'wake', text: '再问' }])
  assert.equal(next.text, '还能聊')
})

test('pre-step reject writes a turn with no step', async () => {
  const { ctx, agentId } = await spine()
  ctx.on('agent/pre-step', (req, next) => ({ ...next(), reject: 'blocked' }))
  const loop = new AgentLoop(ctx, new ScriptedLlm([{ content: 'no', toolCalls: [] }]), agentId, new AbortController().signal)
  const turn = await loop.run([{ kind: 'wake', text: 'x' }])
  assert.equal(turn.text, 'blocked')
  const types = (await ctx.sessions.require(agentId)).events.map((item) => item.type)
  assert.equal(types.includes('step/start'), false)
  assert.equal(types.includes('turn/end'), true)
})

test('inject is admitted in the same turn as the wake', async () => {
  const { ctx, agentId } = await spine()
  const loop = new AgentLoop(ctx, new ScriptedLlm([{ content: 'ok', toolCalls: [] }]), agentId, new AbortController().signal)
  await loop.run([
    { kind: 'inject', text: 'note' },
    { kind: 'wake', text: 'hi' },
  ])
  const users = ctx.sessions.deriveMessages(agentId).filter((item) => item.role === 'user').map((item) => item.content)
  assert.deepEqual(users, ['note', 'hi'])
})

test('abort closes the turn as cancelled', async () => {
  const { ctx, agentId } = await spine()
  const ac = new AbortController()
  const llm: LlmClient = {
    async chat() {
      ac.abort()
      throw new DOMException('aborted', 'AbortError')
    },
  }
  const loop = new AgentLoop(ctx, llm, agentId, ac.signal)
  await assert.rejects(() => loop.run([{ kind: 'wake', text: 'x' }]), /cancelled/)
  const types = (await ctx.sessions.require(agentId)).events.map((item) => item.type)
  assert.equal(types.includes('turn/end'), true)
})

test('cancel during hung tool ends the turn instead of swallowing cancelled', async () => {
  const { ctx, agentId } = await spine()
  const ac = new AbortController()
  ctx.tools.register({
    name: 'hang',
    description: 'hang',
    parameters: { type: 'object', properties: {} },
    execute: () => new Promise(() => undefined),
  })
  const loop = new AgentLoop(
    ctx,
    new ScriptedLlm([{ content: null, toolCalls: [{ id: '1', name: 'hang', arguments: '{}' }] }]),
    agentId,
    ac.signal,
  )
  const pending = loop.run([{ kind: 'wake', text: 'x' }])
  await new Promise((resolve) => setTimeout(resolve, 40))
  ac.abort()
  await assert.rejects(() => pending, /cancelled/)
  const events = (await ctx.sessions.require(agentId)).events
  const end = events.find((event) => event.type === 'turn/end')
  assert.equal(end?.type === 'turn/end' && end.reason, 'cancelled')
})

test('truncateToolResult keeps head+tail and clips middle when over limit', () => {
  const half = MAX_TOOL_RESULT_CHARS >> 1
  // 短输出不截断
  const short = 'pong'
  assert.equal(truncateToolResult(short), short)
  // 超长输出：保留头尾半段，中间用省略标记拼接
  const big = 'A'.repeat(half) + 'MID'.repeat(5_000) + 'Z'.repeat(half)
  const out = truncateToolResult(big)
  assert.ok(out.length <= MAX_TOOL_RESULT_CHARS + 30, `clipped length ${out.length}`)
  assert.equal(out.startsWith('A'.repeat(half)), true)
  assert.equal(out.endsWith('Z'.repeat(half)), true)
  assert.ok(out.includes('chars clipped'))
  // 恰达上限不截断
  const exact = 'x'.repeat(MAX_TOOL_RESULT_CHARS)
  assert.equal(truncateToolResult(exact), exact)
})

test('first completed reply auto-invokes /agents rename action once and skips subsequent turns', async () => {
  const { ctx, agentId } = await spine()
  const actions: Array<{ path: string; action: string; args?: Record<string, unknown> }> = []
  let doneResolve: (() => void) | null = null
  const done = new Promise<void>((resolve) => {
    doneResolve = resolve
  })
  ctx.provide('database' as never)
  ctx.set('database' as never, {
    register: () => () => undefined,
    action: async (path: string, actionId: string, args?: Record<string, unknown>) => {
      actions.push({ path, action: actionId, args })
      await ctx.sessions.rename(agentId, '登录报错排查')
      doneResolve?.()
      return { kind: 'record', path, value: { id: agentId, title: '登录报错排查' }, result: { ok: true, title: '登录报错排查' } }
    },
  } as never)

  const loop = new AgentLoop(
    ctx,
    new ScriptedLlm([
      { content: '我来帮你看登录报错', toolCalls: [] },
      { content: '第二轮回复', toolCalls: [] },
    ]),
    agentId,
    new AbortController().signal,
  )

  await loop.run([{ kind: 'wake', text: '帮我排查登录接口 500 错误' }])
  await done
  assert.deepEqual(actions, [
    { path: `/agents/${agentId}`, action: 'rename', args: { onlyIfUnchanged: true } },
  ])
  assert.equal((await ctx.sessions.require(agentId)).config?.title, '登录报错排查')

  await loop.run([{ kind: 'wake', text: '再看看日志' }])
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(actions.length, 1)
})

test('first completed reply does not overwrite an explicit custom session title', async () => {
  const { ctx } = await spine()
  const custom = await ctx.sessions.create(undefined, { title: '专属架构师' })
  const actions: unknown[] = []
  ctx.provide('database' as never)
  ctx.set('database' as never, {
    register: () => () => undefined,
    action: async (...args: unknown[]) => {
      actions.push(args)
      return { result: { ok: true, title: '不应覆盖' } }
    },
  } as never)

  const loop = new AgentLoop(
    ctx,
    new ScriptedLlm([{ content: '好的', toolCalls: [] }]),
    custom.id,
    new AbortController().signal,
  )

  await loop.run([{ kind: 'wake', text: '帮我设计数据库' }])
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(actions.length, 0)
  assert.equal((await ctx.sessions.require(custom.id)).config?.title, '专属架构师')
})

test('streamed tool previews emit O(N) delta frames and fall back to full arguments on reset/shrink', async () => {
  const { ctx, agentId } = await spine()
  ctx.tools.register({
    name: 'write_big',
    description: 'write_big',
    parameters: { type: 'object', properties: { body: { type: 'string' } } },
    execute: () => 'ok',
  })
  const previews: Array<{ arguments: string; argumentsDelta?: string }> = []
  ctx.on('agent/event', (payload) => {
    const ev = (payload as { event: { type: string; partial?: boolean; arguments?: string; argumentsDelta?: string } }).event
    if (ev.type === 'tool/call' && ev.partial) {
      previews.push({ arguments: ev.arguments ?? '', argumentsDelta: ev.argumentsDelta })
    }
  })
  let chats = 0
  const chunk = 'A'.repeat(200)
  const llm: LlmClient = {
    async chat(_messages, _tools, _signal, options) {
      chats += 1
      if (chats > 1) return { content: 'done', toolCalls: [] }
      let acc = '{"body":"'
      options?.onToolDelta?.({ id: 'call-delta', name: 'write_big', arguments: acc })
      for (let i = 0; i < 4; i++) {
        acc += chunk
        options?.onToolDelta?.({ id: 'call-delta', name: 'write_big', arguments: acc })
        await new Promise((resolve) => setTimeout(resolve, 80))
      }
      // 模拟参数重置/缩短：应回退发全量 arguments
      options?.onToolDelta?.({ id: 'call-delta', name: 'write_big', arguments: '{"body":"reset"}' })
      await new Promise((resolve) => setTimeout(resolve, 80))
      return {
        content: null,
        toolCalls: [{ id: 'call-delta', name: 'write_big', arguments: '{"body":"reset"}' }],
      }
    },
  }
  const loop = new AgentLoop(ctx, llm, agentId, new AbortController().signal)
  await loop.run([{ kind: 'wake', text: 'write' }])

  assert.equal(previews.length, 6)
  assert.equal(previews[0]?.arguments, '{"body":"')
  assert.equal(previews[0]?.argumentsDelta, undefined)
  for (let i = 1; i <= 4; i++) {
    assert.equal(previews[i]?.arguments, '')
    assert.equal(previews[i]?.argumentsDelta, chunk)
  }
  // 回退帧发完整 arguments，不带 argumentsDelta
  assert.equal(previews[5]?.arguments, '{"body":"reset"}')
  assert.equal(previews[5]?.argumentsDelta, undefined)

  // 按客户端 hydrate 规则还原，最终应为 reset 后的完整参数
  const reconstructed = previews.reduce(
    (acc, ev) => (typeof ev.argumentsDelta === 'string' ? acc + ev.argumentsDelta : ev.arguments),
    '',
  )
  assert.equal(reconstructed, '{"body":"reset"}')
})

test('persisted pasted image artifact URL is hydrated to data URL for llm.chat without storing base64 in session log', async () => {
  const base = await mkdtemp(join(tmpdir(), 'biu-loop-img-'))
  const prevCwd = process.cwd()
  process.chdir(base)
  try {
    const { ctx, agentId } = await spine()
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    const rawDataUrl = `data:image/png;base64,${tinyPng.toString('base64')}`
    const saved = await persistPastedImages(agentId, [
      { name: 'shot.png', mime: 'image/png', url: rawDataUrl },
    ])
    assert.equal(saved[0]?.url, `/api/agents/${encodeURIComponent(agentId)}/artifacts/shot.png`)

    let seenUrls: string[] = []
    const llm: LlmClient = {
      async chat(messages) {
        seenUrls = messages.flatMap((m) =>
          Array.isArray(m.content)
            ? m.content.filter((p) => p.type === 'image_url').map((p) => p.image_url.url)
            : [],
        )
        return { content: '看到了', toolCalls: [] }
      },
    }
    const loop = new AgentLoop(ctx, llm, agentId, new AbortController().signal)
    const turn = await loop.run([{ kind: 'wake', text: '看看', images: saved }])
    assert.equal(turn.text, '看到了')
    assert.deepEqual(seenUrls, [rawDataUrl])

    // 会话日志中只存 artifact URL，不存 base64
    const userEvent = (await ctx.sessions.require(agentId)).events.find((e) => e.type === 'user/message')
    assert.equal(userEvent?.type, 'user/message')
    assert.equal(userEvent?.type === 'user/message' && userEvent.images?.[0]?.url, saved[0]?.url)
  } finally {
    process.chdir(prevCwd)
    await rm(base, { recursive: true, force: true })
  }
})

test('AgentLoop passes mounted BlobStorePort into liftToolImages on normal steps and orphan-tools recovery', async () => {
  const base = await mkdtemp(join(tmpdir(), 'biu-loop-blob-'))
  const prevCwd = process.cwd()
  process.chdir(base)
  try {
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    const expectedDataUrl = `data:image/png;base64,${tinyPng.toString('base64')}`

    const mountMemoryBlob = (ctx: Context, agentId: string) => {
      const expectedRoot = artifactsDir(agentId)
      const getCalls: Array<{ key: string; rootDir?: string }> = []
      class MemoryBlob extends Service implements BlobStorePort {
        readonly driver = 'memory-test'
        constructor(c: Context) {
          super(c, 'blob')
        }
        async put() { return { key: '', size: 0 } }
        async get(key: string, opts?: { rootDir?: string }) {
          getCalls.push({ key, rootDir: opts?.rootDir })
          if (key === 'snap.png' && opts?.rootDir === expectedRoot) return tinyPng
          return null
        }
        async head() { return null }
        async delete() { return false }
        async list() { return [] }
        async putCas() { return { hash: '', name: '', size: 0 } }
        async getCas() { return null }
        signAssetTicket() { return { uid: '', ws: '', exp: 0, sig: '' } }
        verifyAssetTicket() { return null }
        resolveDownloadUrl(name: string) { return name }
      }
      new MemoryBlob(ctx)
      return { getCalls, expectedRoot }
    }

    // 1. Normal step liftToolImages uses BlobStorePort
    {
      const { ctx, agentId } = await spine()
      const { getCalls, expectedRoot } = mountMemoryBlob(ctx, agentId)
      ctx.tools.register({
        name: 'snap',
        description: 'snap',
        parameters: { type: 'object', properties: {} },
        execute: () => ({ artifacts: [{ name: 'snap.png', mime: 'image/png' }] }),
      })
      let callIdx = 0
      let liftedUrls: string[] = []
      const llm: LlmClient = {
        async chat(messages) {
          callIdx += 1
          if (callIdx === 1) {
            return { content: '', toolCalls: [{ id: 'tc-1', name: 'snap', arguments: '{}' }] }
          }
          liftedUrls = messages
            .filter((m) => m.role === 'tool' && Array.isArray(m.content))
            .flatMap((m) =>
              (m.content as Array<{ type: string; image_url?: { url: string } }>)
                .filter((p) => p.type === 'image_url')
                .map((p) => p.image_url!.url),
            )
          return { content: 'saw snap', toolCalls: [] }
        },
      }
      const loop = new AgentLoop(ctx, llm, agentId, new AbortController().signal)
      const turn = await loop.run([{ kind: 'wake', text: 'take snap' }])
      assert.equal(turn.text, 'saw snap')
      assert.deepEqual(liftedUrls, [expectedDataUrl])
      assert.ok(getCalls.some((c) => c.key === 'snap.png' && c.rootDir === expectedRoot))
    }

    // 2. Orphan-tools recovery liftToolImages uses BlobStorePort
    {
      const { ctx, agentId } = await spine()
      const { getCalls, expectedRoot } = mountMemoryBlob(ctx, agentId)
      // Pre-seed a completed tool result referencing snap.png plus an orphan tool/call so healOpenLog triggers
      await ctx.sessions.append(agentId, { type: 'user/message', text: 'prev', kind: 'wake' })
      await ctx.sessions.append(agentId, {
        type: 'assistant/message',
        text: '',
        tool_calls: [
          { id: 'tc-ok', name: 'snap', arguments: '{}' },
          { id: 'tc-orphan', name: 'snap', arguments: '{}' },
        ],
      })
      await ctx.sessions.append(agentId, {
        type: 'tool/result',
        id: 'tc-ok',
        name: 'snap',
        ok: true,
        detail: JSON.stringify({ artifacts: [{ name: 'snap.png', mime: 'image/png' }] }),
      })

      let attempt = 0
      let recoveredUrls: string[] = []
      const llm: LlmClient = {
        async chat(messages) {
          attempt += 1
          if (attempt === 1) {
            throw new Error("400 An assistant message with 'tool_calls' must be followed by tool messages")
          }
          recoveredUrls = messages
            .filter((m) => m.role === 'tool' && Array.isArray(m.content))
            .flatMap((m) =>
              (m.content as Array<{ type: string; image_url?: { url: string } }>)
                .filter((p) => p.type === 'image_url')
                .map((p) => p.image_url!.url),
            )
          return { content: 'recovered', toolCalls: [] }
        },
      }
      const loop = new AgentLoop(ctx, llm, agentId, new AbortController().signal)
      const turn = await loop.run([{ kind: 'wake', text: 'continue' }])
      assert.equal(turn.text, 'recovered')
      assert.equal(attempt, 2)
      assert.deepEqual(recoveredUrls, [expectedDataUrl])
      assert.ok(getCalls.filter((c) => c.key === 'snap.png' && c.rootDir === expectedRoot).length >= 2)

      // D2-companion: mid-turn orphan-tools recovery must preserve turn/step bracketing without synthetic host-restart close
      const events = (await ctx.sessions.get(agentId))?.events ?? []
      const turnEnds = events.filter((e) => e.type === 'turn/end')
      assert.equal(turnEnds.length, 1, 'active turn must have exactly one turn/end')
      assert.equal(turnEnds[0]?.type === 'turn/end' && turnEnds[0].reason, 'complete')
      assert.equal(
        events.some((e) => e.type === 'turn/end' && e.reason === 'host-restart'),
        false,
        'recoverLlmChat must not emit synthetic host-restart turn/end',
      )
    }
  } finally {
    process.chdir(prevCwd)
    await rm(base, { recursive: true, force: true })
  }
})

test('AgentLoop maxSteps guardrail stops runaway tool loops cleanly', async () => {
  const { ctx, agentId } = await spine()
  let calls = 0
  ctx.tools.register({
    name: 'ping',
    description: 'ping',
    parameters: { type: 'object', properties: {} },
    execute: () => `pong-${++calls}`,
  })
  const infiniteLlm: LlmClient = {
    async chat() {
      return {
        content: 'looping',
        toolCalls: [{ id: `call-${calls + 1}`, name: 'ping', arguments: '{}' }],
      }
    },
  }
  const loop = new AgentLoop(ctx, infiniteLlm, agentId, new AbortController().signal, { maxSteps: 3 })
  const turn = await loop.run([{ kind: 'wake', text: 'forever' }])
  assert.equal(calls, 3)
  assert.equal(turn.steps.length, 3)
  assert.equal(turn.halt, true)
  assert.match(turn.text, /最大步数上限（3 步）/)
  const events = (await ctx.sessions.require(agentId)).events
  const last = events.at(-1)
  assert.equal(last?.type, 'turn/end')
  if (last?.type === 'turn/end') {
    assert.equal(last.reason, 'max-steps')
  }
})

test('AgentLoop defaults to unlimited steps when session config has no maxSteps', async () => {
  const { ctx, agentId } = await spine()
  let calls = 0
  ctx.tools.register({
    name: 'ping-unlimited',
    description: 'ping',
    parameters: { type: 'object', properties: {} },
    execute: () => `pong-${++calls}`,
  })
  // 第 N 步后主动收尾：证明循环不会被默认 64 步天花板提前打断。
  const CHURN = 70
  const infiniteLlm: LlmClient = {
    async chat() {
      if (calls >= CHURN) return { content: 'done', toolCalls: [] }
      return {
        content: 'looping',
        toolCalls: [{ id: `call-${calls + 1}`, name: 'ping-unlimited', arguments: '{}' }],
      }
    },
  }
  const loop = new AgentLoop(ctx, infiniteLlm, agentId, new AbortController().signal)
  const turn = await loop.run([{ kind: 'wake', text: 'no cap' }])
  assert.equal(calls, CHURN, '默认不限制步数时应跑过旧的 64 步天花板')
  assert.equal(turn.halt, undefined)
  assert.equal(turn.text, 'done')
})

test('AgentLoop honors per-agent session config maxSteps over the global default', async () => {
  const { ctx, agentId } = await spine()
  await ctx.sessions.patchConfig(agentId, { maxSteps: 4 })
  assert.equal((await ctx.sessions.require(agentId)).config?.maxSteps, 4)
  let calls = 0
  ctx.tools.register({
    name: 'ping-session-cap',
    description: 'ping',
    parameters: { type: 'object', properties: {} },
    execute: () => `pong-${++calls}`,
  })
  const infiniteLlm: LlmClient = {
    async chat() {
      return {
        content: 'looping',
        toolCalls: [{ id: `call-${calls + 1}`, name: 'ping-session-cap', arguments: '{}' }],
      }
    },
  }
  const loop = new AgentLoop(ctx, infiniteLlm, agentId, new AbortController().signal)
  const turn = await loop.run([{ kind: 'wake', text: 'capped' }])
  assert.equal(calls, 4)
  assert.equal(turn.halt, true)
  assert.match(turn.text, /最大步数上限（4 步）/)
})

test('AgentLoop respects BIU_AGENT_MAX_STEPS env override', async () => {
  const prev = process.env.BIU_AGENT_MAX_STEPS
  process.env.BIU_AGENT_MAX_STEPS = '2'
  try {
    const { ctx, agentId } = await spine()
    let calls = 0
    ctx.tools.register({
      name: 'ping2',
      description: 'ping2',
      parameters: { type: 'object', properties: {} },
      execute: () => `pong-${++calls}`,
    })
    const infiniteLlm: LlmClient = {
      async chat() {
        return {
          content: null,
          toolCalls: [{ id: `call-${calls + 1}`, name: 'ping2', arguments: '{}' }],
        }
      },
    }
    const loop = new AgentLoop(ctx, infiniteLlm, agentId, new AbortController().signal)
    const turn = await loop.run([{ kind: 'wake', text: 'env-cap' }])
    assert.equal(calls, 2)
    assert.equal(turn.halt, true)
  } finally {
    if (prev === undefined) delete process.env.BIU_AGENT_MAX_STEPS
    else process.env.BIU_AGENT_MAX_STEPS = prev
  }
})

test('first completed reply forwards en-US prompt locale to system/prompt and autoRenameOnFirstReply', async () => {
  const { ctx, agentId } = await spine()
  const actions: Array<{ path: string; action: string; args: unknown }> = []
  let resolveDone!: () => void
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })
  ctx.provide('database' as never)
  ctx.set('database' as never, {
    register: () => () => undefined,
    action: async (path: string, action: string, args: unknown) => {
      actions.push({ path, action, args })
      await ctx.sessions.rename(agentId, 'Quick Help')
      resolveDone()
      return { result: { ok: true, title: 'Quick Help' } }
    },
  } as never)

  const loop = new AgentLoop(
    ctx,
    new ScriptedLlm([{ content: 'How can I help?', toolCalls: [] }]),
    agentId,
    new AbortController().signal,
  )

  await loop.run([{ kind: 'wake', text: '???', locale: 'en-US' }])
  await done

  const events = (await ctx.sessions.require(agentId)).events
  const promptEvent = events.find((event) => event.type === 'system/prompt')
  assert.equal(promptEvent?.type, 'system/prompt')
  if (promptEvent?.type === 'system/prompt') {
    assert.match(promptEvent.text, /English \(en-US\)/)
    assert.match(promptEvent.text, /You are an assistant in the BIU workspace/)
    assert.doesNotMatch(promptEvent.text, /[\u4e00-\u9fff]/)
  }
  assert.deepEqual(actions, [
    { path: `/agents/${agentId}`, action: 'rename', args: { onlyIfUnchanged: true, locale: 'en-US' } },
  ])
  assert.equal((await ctx.sessions.require(agentId)).config?.title, 'Quick Help')
})

test('resolveMaxSteps defaults to Infinity on desktop and safe ceiling (128) in cloud multi-tenant mode', () => {
  const prevEnv = process.env.BIU_AGENT_MAX_STEPS
  delete process.env.BIU_AGENT_MAX_STEPS
  try {
    assert.equal(resolveMaxSteps(undefined, { cloudDefault: false }), DEFAULT_MAX_AGENT_STEPS)
    assert.equal(resolveMaxSteps(0, { cloudDefault: false }), DEFAULT_MAX_AGENT_STEPS)
    assert.equal(resolveMaxSteps(undefined, { cloudDefault: true }), DEFAULT_CLOUD_MAX_AGENT_STEPS)
    assert.equal(resolveMaxSteps(0, { cloudDefault: true }), DEFAULT_CLOUD_MAX_AGENT_STEPS)
    assert.equal(resolveMaxSteps(50, { cloudDefault: true }), 50)
    process.env.BIU_AGENT_MAX_STEPS = '250'
    assert.equal(resolveMaxSteps(undefined, { cloudDefault: true }), 250)
    process.env.BIU_AGENT_MAX_STEPS = 'unlimited'
    assert.equal(resolveMaxSteps(undefined, { cloudDefault: true }), Number.POSITIVE_INFINITY)
  } finally {
    if (prevEnv === undefined) delete process.env.BIU_AGENT_MAX_STEPS
    else process.env.BIU_AGENT_MAX_STEPS = prevEnv
  }
})

test('changing liveContext across turns keeps messages[0] byte-for-byte identical and attaches liveContext to tail user/message without polluting text', async () => {
  const { ctx, agentId } = await spine()
  const seenCalls: LlmMessage[][] = []
  let idx = 0
  const llm: LlmClient = {
    async chat(messages) {
      seenCalls.push(structuredClone(messages))
      idx += 1
      return { content: `reply-${idx}`, toolCalls: [] }
    },
  }

  const turn1Loop = new AgentLoop(ctx, llm, agentId, new AbortController().signal)
  await turn1Loop.run([
    { kind: 'inject', text: 'background note' },
    {
      kind: 'wake',
      text: 'first question',
      locale: 'en-US',
      liveContext: {
        agentId,
        route: '/database/pages',
        focusPath: '/pages/a',
        caretLine: 3,
      },
    },
  ])

  const turn2Loop = new AgentLoop(ctx, llm, agentId, new AbortController().signal)
  await turn2Loop.run([
    {
      kind: 'wake',
      text: 'second question',
      locale: 'en-US',
      liveContext: {
        agentId,
        route: '/database/tasks',
        focusPath: '/tasks/b',
        caretLine: 19,
      },
    },
  ])

  assert.equal(seenCalls.length, 2)
  const call1 = seenCalls[0]!
  const call2 = seenCalls[1]!

  // Prefix KV cache invariant: system prompt (messages[0]) must be byte-for-byte identical across turns
  assert.equal(call1[0]?.role, 'system')
  assert.equal(call2[0]?.role, 'system')
  assert.equal(call1[0]?.content, call2[0]?.content)
  assert.doesNotMatch(String(call1[0]?.content), /Current UI|\/database\/pages|\/database\/tasks/)

  // Historical messages remain immutable in turn 2
  const call1Users = call1.filter((m) => m.role === 'user')
  const call2Users = call2.filter((m) => m.role === 'user')
  assert.equal(call1Users.length, 2)
  assert.equal(call2Users.length, 3)
  assert.equal(call1Users[0]?.content, 'background note')
  assert.equal(call2Users[0]?.content, 'background note')
  assert.equal(call1Users[1]?.content, call2Users[1]?.content)
  assert.match(String(call1Users[1]?.content), /^first question\n\nCurrent UI/)
  assert.match(String(call1Users[1]?.content), /Route: \/database\/pages/)
  assert.match(String(call1Users[1]?.content), /Caret: line 3/)
  assert.match(String(call2Users[2]?.content), /^second question\n\nCurrent UI/)
  assert.match(String(call2Users[2]?.content), /Route: \/database\/tasks/)
  assert.match(String(call2Users[2]?.content), /Caret: line 19/)

  // Persisted user/message.text stays clean for chat UI; liveContext lives on its dedicated field
  const persistedUsers = (await ctx.sessions.require(agentId)).events.filter((e) => e.type === 'user/message')
  assert.equal(persistedUsers.length, 3)
  assert.equal(persistedUsers[0]?.type === 'user/message' && persistedUsers[0].text, 'background note')
  assert.equal(persistedUsers[0]?.type === 'user/message' && persistedUsers[0].liveContext, undefined)
  assert.equal(persistedUsers[1]?.type === 'user/message' && persistedUsers[1].text, 'first question')
  assert.match(persistedUsers[1]?.type === 'user/message' ? (persistedUsers[1].liveContext ?? '') : '', /Route: \/database\/pages/)
  assert.equal(persistedUsers[2]?.type === 'user/message' && persistedUsers[2].text, 'second question')
  assert.match(persistedUsers[2]?.type === 'user/message' ? (persistedUsers[2].liveContext ?? '') : '', /Route: \/database\/tasks/)
})

test('AgentLoop batches adjacent DB writes on turn start, tool calls, and final reply including auto-compact', async () => {
  const { ctx, agentId } = await spine()
  ctx.tools.register({
    name: 'echo',
    description: 'echo',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    execute: (args) => String(args.text ?? ''),
  })

  let saveCalls = 0
  const origSave = ctx.sessionStore.save.bind(ctx.sessionStore)
  ctx.sessionStore.save = async (record) => {
    saveCalls += 1
    return origSave(record)
  }

  // Turn 1: simple final reply -> turn/start (1) + [user, sys, step/start] (1) + [assistant, step/end, turn/end] (1) = 3 saves
  const loop1 = new AgentLoop(
    ctx,
    new ScriptedLlm([{ content: 'fast reply', toolCalls: [] }]),
    agentId,
    new AbortController().signal,
  )
  const turn1 = await loop1.run([{ kind: 'wake', text: 'hello' }])
  assert.equal(turn1.text, 'fast reply')
  assert.equal(saveCalls, 3, 'simple turn should persist in 3 batched saves instead of 5')

  // Turn 2: tool-call step + final reply with auto-compact triggered
  await ctx.sessions.patchConfig(agentId, { autoCompactInputTokens: 100 })
  saveCalls = 0
  const loop2 = new AgentLoop(
    ctx,
    new ScriptedLlm([
      {
        content: 'calling tool',
        toolCalls: [{ id: 'tc-batch-1', name: 'echo', arguments: '{"text":"ok"}' }],
        usage: { inputTokens: 50, outputTokens: 10 },
      },
      {
        content: 'all done',
        toolCalls: [],
        usage: { inputTokens: 200, outputTokens: 10 },
      },
    ]),
    agentId,
    new AbortController().signal,
  )
  const turn2 = await loop2.run([{ kind: 'wake', text: 'run echo' }])
  assert.equal(turn2.text, 'all done')
  // Saves in turn 2:
  // 1: turn/start
  // 2: [user/message, system/prompt, step/start(0)]
  // 3: [assistant/message, tool/call] (batched!)
  // 4: tool/result
  // 5: step/end(0)
  // 6: step/start(1)
  // 7: [assistant/message, tool/call(auto-compact), tool/result(auto-compact), step/end(1), turn/end] (batched!)
  assert.equal(saveCalls, 7, 'tool-call + auto-compact turn should persist in 7 batched saves')

  const events = (await ctx.sessions.require(agentId)).events
  const tailTypes = events.slice(-5).map((e) => e.type)
  assert.deepEqual(tailTypes, ['assistant/message', 'tool/call', 'tool/result', 'step/end', 'turn/end'])
  const compactCall = events.at(-4)
  assert.equal(compactCall?.type === 'tool/call' && compactCall.name, 'context_compact_submit')
  assert.match(compactCall?.type === 'tool/call' ? compactCall.arguments : '', /all done/)
})

test('reasoning chunks flush before partial tool previews and drain before turn/end on error', async () => {
  const { ctx, agentId } = await spine()
  ctx.tools.register({
    name: 'echo',
    description: 'echo',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    execute: (args) => String(args.text ?? ''),
  })
  const liveEvents: Array<{ type: string; channel?: string; partial?: boolean; seq: number }> = []
  ctx.on('agent/event', (payload) => {
    const ev = (payload as { event: { type: string; channel?: string; partial?: boolean; seq: number } }).event
    liveEvents.push({ type: ev.type, channel: ev.channel, partial: ev.partial, seq: ev.seq })
  })

  let stepCalls = 0
  const llm: LlmClient = {
    async chat(_messages, _tools, _signal, options) {
      stepCalls += 1
      if (stepCalls === 1) {
        options?.onReasoningDelta?.('先想一下要调用什么工具')
        // Trigger tool preview immediately while reasoning chunk flush is still async in flight
        options?.onToolDelta?.({ id: 'call-after-think', name: 'echo', arguments: '{"text":"hi"}' })
        await new Promise((resolve) => setTimeout(resolve, 40))
        return {
          content: '',
          toolCalls: [{ id: 'call-after-think', name: 'echo', arguments: '{"text":"hi"}' }],
        }
      }
      return { content: '完成', toolCalls: [] }
    },
  }

  const loop = new AgentLoop(ctx, llm, agentId, new AbortController().signal)
  const result = await loop.run([{ kind: 'wake', text: 'run' }])
  assert.equal(result.text, '完成')

  const thinkIdx = liveEvents.findIndex((e) => e.type === 'assistant/chunk' && e.channel === 'reasoning')
  const partialToolIdx = liveEvents.findIndex((e) => e.type === 'tool/call' && e.partial === true)
  assert.ok(thinkIdx >= 0, 'reasoning chunk must be emitted')
  assert.ok(partialToolIdx > thinkIdx, 'partial tool preview must be emitted AFTER reasoning chunk')

  // Error path: reasoning chunk queued right before failure must drain BEFORE turn/end
  liveEvents.length = 0
  const failLlm: LlmClient = {
    async chat(_messages, _tools, _signal, options) {
      options?.onReasoningDelta?.('出错前的思考')
      throw new Error('HTTP 400 invalid_request_error')
    },
  }
  const failLoop = new AgentLoop(ctx, failLlm, agentId, new AbortController().signal)
  await failLoop.run([{ kind: 'wake', text: 'trigger fail' }])
  const turnEndIdx = liveEvents.findIndex((e) => e.type === 'turn/end')
  assert.ok(turnEndIdx >= 0)
  const chunksAfterTurnEnd = liveEvents.slice(turnEndIdx + 1).filter((e) => e.type === 'assistant/chunk')
  assert.equal(chunksAfterTurnEnd.length, 0, 'no assistant/chunk may be emitted after turn/end')
})
