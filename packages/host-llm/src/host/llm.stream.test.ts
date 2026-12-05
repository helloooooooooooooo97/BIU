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

test('LlmService routes DeepSeek via @ai-sdk/deepseek with thinking, vision routing, tools, and cache usage', async () => {
  const origFetch = globalThis.fetch
  let capturedUrl = ''
  let capturedBody: Record<string, unknown> = {}
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    capturedUrl = String(url)
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    return new Response(
      sseBody([
        'data: {"choices":[{"delta":{"reasoning_content":"思考"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"答案"}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc1","type":"function","function":{"name":"bash","arguments":"{\\"cmd\\":\\"ls\\"}"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":100,"completion_tokens":20,"prompt_cache_hit_tokens":40}}\n\n',
        'data: [DONE]\n\n',
      ]),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )
  }) as typeof fetch

  try {
    const ctx = new Context()
    await ctx.plugin(llmPlugin)
    const client = ctx.llm.forConfig({
      provider: 'deepseek',
      apiKey: 'sk-ds',
      model: 'deepseek-v4-flash',
      baseUrl: 'https://relay.example.com/v1/chat/completions/',
      thinking: 'enabled',
      reasoningEffort: 'max',
    })
    const reasoning: string[] = []
    const deltas: string[] = []
    const toolDeltas: Array<{ id: string; name: string; arguments: string }> = []
    const reply = await client.chat(
      [
        { role: 'system', content: 'sys prompt' },
        {
          role: 'user',
          content: [
            { type: 'text', text: '看图' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
          ],
        },
      ],
      [
        {
          type: 'function',
          function: {
            name: 'bash',
            description: 'run shell',
            parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
          },
        },
      ],
      undefined,
      {
        onDelta: (t) => { deltas.push(t) },
        onReasoningDelta: (t) => { reasoning.push(t) },
        onToolDelta: (c) => { toolDeltas.push({ ...c }) },
      },
    )

    assert.equal(capturedUrl, 'https://relay.example.com/v1/chat/completions')
    assert.equal(capturedBody.model, 'deepseek-v4-flash-vision-exp')
    assert.deepEqual(capturedBody.thinking, { type: 'enabled' })
    assert.equal(capturedBody.reasoning_effort, 'max')
    assert.deepEqual(reasoning, ['思考'])
    assert.deepEqual(deltas, ['答案'])
    assert.equal(reply.content, '答案')
    assert.equal(reply.toolCalls.length, 1)
    assert.equal(reply.toolCalls[0]?.id, 'tc1')
    assert.equal(reply.toolCalls[0]?.name, 'bash')
    assert.equal(reply.toolCalls[0]?.arguments, '{"cmd":"ls"}')
    assert.equal(toolDeltas.at(-1)?.arguments, '{"cmd":"ls"}')
    assert.equal(reply.usage?.inputTokens, 100)
    assert.equal(reply.usage?.outputTokens, 20)
    assert.equal(reply.usage?.cacheReadTokens, 40)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('LlmService routes OpenAI-compatible relay with thinking=disabled and preserves image-rejection errors', async () => {
  const origFetch = globalThis.fetch
  let capturedUrl = ''
  let capturedBody: Record<string, unknown> = {}
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    capturedUrl = String(url)
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    return new Response(
      JSON.stringify({ error: { message: '.messages[1].image[0]: You have uploaded an unsupported image' } }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch

  try {
    const ctx = new Context()
    await ctx.plugin(llmPlugin)
    const client = ctx.llm.forConfig({
      provider: 'openai',
      apiKey: 'sk-oa',
      model: 'gpt-4o-mini',
      baseUrl: 'https://proxy.example.com/v1/chat/completions',
      thinking: 'disabled',
      reasoningEffort: 'max',
    })
    let caught: unknown
    try {
      await client.chat([{ role: 'user', content: 'hi' }])
    } catch (err) {
      caught = err
    }
    assert.equal(capturedUrl, 'https://proxy.example.com/v1/chat/completions')
    assert.deepEqual(capturedBody.thinking, { type: 'disabled' })
    assert.equal(capturedBody.reasoning_effort, undefined)
    assert.equal(classifyLlmError(caught), 'images')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('LlmService routes Anthropic via @ai-sdk/anthropic with custom baseUrl, thinking, tool calls, and cache usage', async () => {
  const origFetch = globalThis.fetch
  let capturedUrl = ''
  let capturedBody: Record<string, unknown> = {}
  let capturedHeaders: Record<string, string> = {}
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    capturedUrl = String(url)
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries())
    return new Response(
      sseBody([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","model":"claude-3-5-haiku","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":50,"cache_read_input_tokens":30,"output_tokens":1}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"ok"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu1","name":"clock_now","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"tz\\":\\"UTC\\"}"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":12}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )
  }) as typeof fetch

  try {
    const ctx = new Context()
    await ctx.plugin(llmPlugin)
    const client = ctx.llm.forConfig({
      provider: 'anthropic',
      apiKey: 'sk-ant',
      model: 'claude-3-5-haiku',
      baseUrl: 'https://proxy.example.com/anthropic/v1/messages/',
      thinking: 'enabled',
    })
    const reasoning: string[] = []
    const deltas: string[] = []
    const reply = await client.chat(
      [
        { role: 'system', content: 'be concise' },
        { role: 'user', content: 'time?' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'prev', type: 'function', function: { name: 'shot', arguments: '{}' } }],
        },
        {
          role: 'tool',
          tool_call_id: 'prev',
          content: [
            { type: 'text', text: 'img' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
          ],
        },
      ],
      [
        {
          type: 'function',
          function: {
            name: 'clock_now',
            description: 'current time',
            parameters: { type: 'object', properties: { tz: { type: 'string' } } },
          },
        },
      ],
      undefined,
      {
        onDelta: (t) => { deltas.push(t) },
        onReasoningDelta: (t) => { reasoning.push(t) },
      },
    )

    assert.equal(capturedUrl, 'https://proxy.example.com/anthropic/v1/messages')
    assert.equal(capturedHeaders['x-api-key'], 'sk-ant')
    assert.deepEqual(capturedBody.thinking, { type: 'enabled', budget_tokens: 10_000 })
    assert.deepEqual(reasoning, ['hmm'])
    assert.deepEqual(deltas, ['ok'])
    assert.equal(reply.content, 'ok')
    assert.equal(reply.toolCalls[0]?.id, 'tu1')
    assert.equal(reply.toolCalls[0]?.name, 'clock_now')
    assert.equal(reply.toolCalls[0]?.arguments, '{"tz":"UTC"}')
    assert.equal(reply.usage?.inputTokens, 80)
    assert.equal(reply.usage?.outputTokens, 12)
    assert.equal(reply.usage?.cacheReadTokens, 30)
  } finally {
    globalThis.fetch = origFetch
  }
})
