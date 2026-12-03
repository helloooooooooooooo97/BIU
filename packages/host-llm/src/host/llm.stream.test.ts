import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from 'cordis'
import * as llmPlugin from './index.ts'
import { classifyLlmError, consumeChatCompletionSse, attachProviderOptions } from '@biu/host-llm'

function sseBody(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
}

test('consumeChatCompletionSse yields text deltas and usage', async () => {
  const deltas: string[] = []
  const reply = await consumeChatCompletionSse(
    sseBody([
      'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
      'data: {"choices":[{"delta":{}}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n',
      'data: [DONE]\n\n',
    ]),
    { onDelta: (text) => { deltas.push(text) } },
  )
  assert.deepEqual(deltas, ['你', '好'])
  assert.equal(reply.content, '你好')
  assert.deepEqual(reply.toolCalls, [])
  assert.deepEqual(reply.usage, { inputTokens: 3, outputTokens: 2, totalTokens: 5 })
})

test('consumeChatCompletionSse streams DeepSeek reasoning_content separately from the answer', async () => {
  const reasoning: string[] = []
  const deltas: string[] = []
  const reply = await consumeChatCompletionSse(
    sseBody([
      'data: {"choices":[{"delta":{"reasoning_content":"先"}}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning_content":"想"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"短"}}]}\n\n',
      'data: [DONE]\n\n',
    ]),
    {
      onDelta: (text) => { deltas.push(text) },
      onReasoningDelta: (text) => { reasoning.push(text) },
    },
  )
  assert.deepEqual(reasoning, ['先', '想'])
  assert.deepEqual(deltas, ['短'])
  assert.equal(reply.content, '短')
})

test('consumeChatCompletionSse streams tool_calls before the stream ends', async () => {
  const tools: Array<{ id: string; name: string; arguments: string }> = []
  const reply = await consumeChatCompletionSse(
    sseBody([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"clock_now","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"}"}}]}}]}\n\n',
      'data: [DONE]\n\n',
    ]),
    { onToolDelta: (call) => { tools.push({ ...call }) } },
  )
  assert.equal(reply.toolCalls[0]?.name, 'clock_now')
  assert.ok(tools.length >= 2)
  assert.equal(tools[0]?.name, 'clock_now')
  assert.equal(tools.at(-1)?.arguments, '{}')
})

test('consumeChatCompletionSse synthesizes a stable id when tool_calls delta omits id', async () => {
  const tools: Array<{ id: string; name: string; arguments: string }> = []
  const reply = await consumeChatCompletionSse(
    sseBody([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"db_content","arguments":"{\\"path\\":\\"/pages/1\\""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":",\\"value\\":\\"hello\\"}"}}]}}]}\n\n',
      'data: [DONE]\n\n',
    ]),
    { onToolDelta: (call) => { tools.push({ ...call }) } },
  )
  assert.equal(tools.length, 2)
  assert.ok(tools[0]!.id)
  assert.equal(tools[0]!.id, tools[1]!.id)
  assert.equal(reply.toolCalls[0]?.id, tools[0]!.id)
  assert.equal(reply.toolCalls[0]?.name, 'db_content')
  assert.equal(reply.toolCalls[0]?.arguments, '{"path":"/pages/1","value":"hello"}')
})

test('consumeChatCompletionSse aborts with signal', async () => {
  const abort = new AbortController()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'))
      abort.abort()
    },
  })
  await assert.rejects(() => consumeChatCompletionSse(stream, { signal: abort.signal }), /cancelled/)
})

test('attachProviderOptions disables DeepSeek thinking', () => {
  const body: Record<string, unknown> = {}
  attachProviderOptions(body, {
    provider: 'deepseek',
    apiKey: 'k',
    model: 'deepseek-v4-flash',
    thinking: 'disabled',
  }, 'openai-compat')
  assert.deepEqual(body.thinking, { type: 'disabled' })
  assert.equal(body.reasoning_effort, undefined)
})

test('attachProviderOptions sends enabled thinking plus Max effort', () => {
  const body: Record<string, unknown> = {}
  attachProviderOptions(body, {
    provider: 'deepseek',
    apiKey: 'k',
    model: 'deepseek-v4-flash',
    thinking: 'enabled',
    reasoningEffort: 'max',
  }, 'openai-compat')
  assert.deepEqual(body.thinking, { type: 'enabled' })
  assert.equal(body.reasoning_effort, 'max')
})

test('consumeChatCompletionSse fails cleanly on stream idle timeout (not classified as user cancel)', async () => {
  const hung = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'))
      // Never sends next chunk or closes
    },
  })
  let caught: unknown
  try {
    await consumeChatCompletionSse(hung, { idleTimeoutMs: 40 })
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof Error)
  assert.match(caught.message, /stream idle timeout/i)
  assert.equal(classifyLlmError(caught), 'fatal')
})

test('OpenAiCompatLlm and AnthropicLlm enforce first-byte request timeout without freezing', async () => {
  const origFetch = globalThis.fetch
  globalThis.fetch = ((_url: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener(
        'abort',
        () => reject(init.signal?.reason ?? new Error('aborted')),
        { once: true },
      )
    })) as typeof fetch

  try {
    const ctx = new Context()
    await ctx.plugin(llmPlugin)

    const openai = ctx.llm.forConfig({ provider: 'openai', apiKey: 'sk-test', model: 'gpt-4o-mini' })
    await assert.rejects(
      () => openai.chat([{ role: 'user', content: 'hi' }], [], undefined, { firstByteTimeoutMs: 40 }),
      /llm request timeout after 40ms/i,
    )

    const anthropic = ctx.llm.forConfig({ provider: 'anthropic', apiKey: 'sk-ant', model: 'claude-3-5-haiku' })
    await assert.rejects(
      () => anthropic.chat([{ role: 'user', content: 'hi' }], [], undefined, { firstByteTimeoutMs: 40 }),
      /llm request timeout after 40ms/i,
    )
  } finally {
    globalThis.fetch = origFetch
  }
})

test('AnthropicLlm enforces stream idle timeout when upstream stalls mid-stream', async () => {
  const origFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n',
          ),
        )
      },
    })
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as typeof fetch

  try {
    const ctx = new Context()
    await ctx.plugin(llmPlugin)
    const anthropic = ctx.llm.forConfig({ provider: 'anthropic', apiKey: 'sk-ant', model: 'claude-3-5-haiku' })
    await assert.rejects(
      () => anthropic.chat([{ role: 'user', content: 'hi' }], [], undefined, { idleTimeoutMs: 40 }),
      /llm stream idle timeout after 40ms/i,
    )
  } finally {
    globalThis.fetch = origFetch
  }
})
