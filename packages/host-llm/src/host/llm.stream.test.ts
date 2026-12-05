import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from 'cordis'
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test'
import * as llmPlugin from './index.ts'
import {
  DEEPSEEK_VISION_MODEL,
  buildSdkProviderOptions,
  chatWithModel,
  classifyLlmError,
} from '@biu/host-llm'

const FINISH_STOP = {
  type: 'finish' as const,
  finishReason: { unified: 'stop' as const, raw: 'stop' },
  usage: {
    inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: undefined },
    outputTokens: { total: 2, text: 2, reasoning: 0 },
  },
}

test('chatWithModel streams text, reasoning, tool deltas, and cache usage via AI SDK', async () => {
  const model = new MockLanguageModelV3({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'reasoning-start', id: 'r1' },
          { type: 'reasoning-delta', id: 'r1', delta: '先' },
          { type: 'reasoning-delta', id: 'r1', delta: '想' },
          { type: 'reasoning-end', id: 'r1' },
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: '你' },
          { type: 'text-delta', id: 't1', delta: '好' },
          { type: 'text-end', id: 't1' },
          { type: 'tool-input-start', id: 'tc1', toolName: 'bash' },
          { type: 'tool-input-delta', id: 'tc1', delta: '{"cmd":' },
          { type: 'tool-input-delta', id: 'tc1', delta: '"ls"}' },
          { type: 'tool-input-end', id: 'tc1' },
          { type: 'tool-call', toolCallId: 'tc1', toolName: 'bash', input: '{"cmd":"ls"}' },
          {
            type: 'finish',
            finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
            usage: {
              inputTokens: { total: 100, noCache: 60, cacheRead: 40, cacheWrite: undefined },
              outputTokens: { total: 20, text: 20, reasoning: 0 },
            },
          },
        ],
      }),
    }),
  })

  const reasoning: string[] = []
  const deltas: string[] = []
  const toolDeltas: Array<{ id: string; name: string; arguments: string }> = []
  const reply = await chatWithModel(model, [{ role: 'user', content: 'hi' }], {
    tools: [
      {
        type: 'function',
        function: {
          name: 'bash',
          description: 'run shell',
          parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
        },
      },
    ],
    chatOptions: {
      onDelta: (t) => { deltas.push(t) },
      onReasoningDelta: (t) => { reasoning.push(t) },
      onToolDelta: (c) => { toolDeltas.push({ ...c }) },
    },
  })

  assert.deepEqual(reasoning, ['先', '想'])
  assert.deepEqual(deltas, ['你', '好'])
  assert.equal(reply.content, '你好')
  assert.equal(toolDeltas.length, 2)
  assert.equal(toolDeltas[0]?.arguments, '{"cmd":')
  assert.equal(toolDeltas[1]?.arguments, '{"cmd":"ls"}')
  assert.deepEqual(reply.toolCalls, [{ id: 'tc1', name: 'bash', arguments: '{"cmd":"ls"}' }])
  assert.deepEqual(reply.usage, { inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheReadTokens: 40 })
})

test('chatWithModel converts system, multimodal user, and Anthropic tool-result images for AI SDK', async () => {
  let capturedPrompt: unknown[] = []
  const model = new MockLanguageModelV3({
    doStream: async (opts) => {
      capturedPrompt = opts.prompt
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'ok' },
            { type: 'text-end', id: 't1' },
            FINISH_STOP,
          ],
        }),
      }
    },
  })

  const reply = await chatWithModel(
    model,
    [
      { role: 'system', content: 'be concise' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
        ],
      },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'shot', arguments: '{}' } }],
      },
      {
        role: 'tool',
        tool_call_id: 'c1',
        content: [
          { type: 'text', text: 'img' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
        ],
      },
    ],
    { protocol: 'anthropic' },
  )

  assert.equal(reply.content, 'ok')
  assert.equal(reply.usage?.cacheReadTokens, undefined)
  assert.equal((capturedPrompt[0] as { role?: string })?.role, 'system')
  const toolMsg = capturedPrompt.find((m) => (m as { role?: string }).role === 'tool') as {
    content?: Array<{ output?: { type?: string; value?: unknown[] } }>
  }
  assert.equal(toolMsg?.content?.[0]?.output?.type, 'content')
  assert.equal(toolMsg?.content?.[0]?.output?.value?.length, 2)
})

test('chatWithModel aborts cleanly when AbortSignal triggers', async () => {
  const abort = new AbortController()
  const model = new MockLanguageModelV3({
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'text-start', id: 't1' })
          controller.enqueue({ type: 'text-delta', id: 't1', delta: 'a' })
          abort.abort()
        },
      }),
    }),
  })
  await assert.rejects(() => chatWithModel(model, [{ role: 'user', content: 'hi' }], { signal: abort.signal }), /cancelled/)
})

test('chatWithModel enforces stream idle timeout via AI SDK chunkMs (not classified as user cancel)', async () => {
  const model = new MockLanguageModelV3({
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'text-start', id: 't1' })
          controller.enqueue({ type: 'text-delta', id: 't1', delta: 'hi' })
        },
      }),
    }),
  })
  let caught: unknown
  try {
    await chatWithModel(model, [{ role: 'user', content: 'hi' }], { chatOptions: { idleTimeoutMs: 40 } })
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof Error)
  assert.match(caught.message, /llm stream idle timeout after 40ms/i)
  assert.equal(classifyLlmError(caught), 'fatal')
})

test('buildSdkProviderOptions maps DeepSeek and Anthropic thinking / reasoningEffort options', () => {
  assert.deepEqual(
    buildSdkProviderOptions({ provider: 'deepseek', thinking: 'disabled', reasoningEffort: 'max' }),
    { deepseek: { thinking: { type: 'disabled' } } },
  )
  assert.deepEqual(
    buildSdkProviderOptions({ provider: 'deepseek', thinking: 'enabled', reasoningEffort: 'max' }),
    { deepseek: { thinking: { type: 'enabled' }, reasoningEffort: 'max' } },
  )
  assert.deepEqual(
    buildSdkProviderOptions({ provider: 'anthropic', thinking: 'enabled' }),
    { anthropic: { thinking: { type: 'enabled', budgetTokens: 10_000 } } },
  )
  assert.equal(buildSdkProviderOptions({ provider: 'openai', thinking: 'enabled' }), undefined)
})

test('LlmService enforces first-byte request timeout across providers without freezing', async () => {
  const origFetch = globalThis.fetch
  globalThis.fetch = ((_url: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), { once: true })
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

test('LlmService routes DeepSeek vision model, OpenAI-compat options, and Anthropic headers/baseUrl', async () => {
  const origFetch = globalThis.fetch
  const captured: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = []
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    captured.push({
      url: String(url),
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    })
    return new Response(
      JSON.stringify({ error: { message: '.messages[1].image[0]: You have uploaded an unsupported image' } }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch

  try {
    const ctx = new Context()
    await ctx.plugin(llmPlugin)

    // DeepSeek: routes to DEEPSEEK_VISION_MODEL when image present, forwards thinking + reasoning_effort
    const ds = ctx.llm.forConfig({
      provider: 'deepseek',
      apiKey: 'sk-ds',
      model: 'deepseek-v4-flash',
      baseUrl: 'https://relay.example.com/v1/chat/completions/',
      thinking: 'enabled',
      reasoningEffort: 'max',
    })
    await assert.rejects(() =>
      ds.chat([
        {
          role: 'user',
          content: [
            { type: 'text', text: '看图' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
          ],
        },
      ]),
    )
    assert.equal(captured[0]?.url, 'https://relay.example.com/v1/chat/completions')
    assert.equal(captured[0]?.body.model, DEEPSEEK_VISION_MODEL)
    assert.deepEqual(captured[0]?.body.thinking, { type: 'enabled' })
    assert.equal(captured[0]?.body.reasoning_effort, 'max')

    // OpenAI-compat: thinking=disabled strips reasoning_effort, preserves image-rejection classification
    const oa = ctx.llm.forConfig({
      provider: 'openai',
      apiKey: 'sk-oa',
      model: 'gpt-4o-mini',
      baseUrl: 'https://proxy.example.com/v1/chat/completions',
      thinking: 'disabled',
      reasoningEffort: 'max',
    })
    let oaErr: unknown
    try {
      await oa.chat([{ role: 'user', content: 'hi' }])
    } catch (err) {
      oaErr = err
    }
    assert.equal(captured[1]?.url, 'https://proxy.example.com/v1/chat/completions')
    assert.deepEqual(captured[1]?.body.thinking, { type: 'disabled' })
    assert.equal(captured[1]?.body.reasoning_effort, undefined)
    assert.equal(classifyLlmError(oaErr), 'images')

    // Anthropic: custom baseUrl + x-api-key + thinking budget_tokens
    const ant = ctx.llm.forConfig({
      provider: 'anthropic',
      apiKey: 'sk-ant',
      model: 'claude-3-5-haiku',
      baseUrl: 'https://proxy.example.com/anthropic/v1/messages/',
      thinking: 'enabled',
    })
    await assert.rejects(() => ant.chat([{ role: 'user', content: 'hi' }]))
    assert.equal(captured[2]?.url, 'https://proxy.example.com/anthropic/v1/messages')
    assert.equal(captured[2]?.headers['x-api-key'], 'sk-ant')
    assert.deepEqual(captured[2]?.body.thinking, { type: 'enabled', budget_tokens: 10_000 })
  } finally {
    globalThis.fetch = origFetch
  }
})
