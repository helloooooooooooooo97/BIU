import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from 'cordis'
import { APICallError } from 'ai'
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test'
import * as llmPlugin from './index.ts'
import {
  ANTHROPIC_CACHE_BREAKPOINT,
  DEFAULT_LLM_MAX_RETRIES,
  LLM_MAX_RETRY_AFTER_MS,
  LlmCallError,
  chatWithModel,
  classifyLlmError,
  computeLlmRetryDelayMs,
  isRetryableLlmErrorKind,
  llmRetryAfterMs,
  parseRetryAfterMs,
  sleepWithAbort,
  toLlmCallError,
  withLlmRetry,
} from '@biu/host-llm'

const FINISH_STOP = {
  type: 'finish' as const,
  finishReason: { unified: 'stop' as const, raw: 'stop' },
  usage: {
    inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: undefined },
    outputTokens: { total: 2, text: 2, reasoning: 0 },
  },
}

function apiError(statusCode: number, body: string, headers: Record<string, string> = {}) {
  return new APICallError({
    message: `HTTP ${statusCode}`,
    url: 'https://api.example.com/v1/chat/completions',
    requestBodyValues: {},
    statusCode,
    responseHeaders: headers,
    responseBody: body,
    isRetryable: statusCode === 429 || statusCode >= 500,
  })
}

const sse = (chunks: unknown[]) =>
  new Response(
    `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`,
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )

const okChunk = (text: string) => ({
  id: 'c1',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'gpt-4o-mini',
  choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }],
})

test('classifyLlmError distinguishes rate-limit / overloaded / transient / context-overflow / fatal', () => {
  // 结构化状态码优先
  assert.equal(classifyLlmError(toLlmCallError(apiError(429, '{"error":{"message":"slow down"}}'))), 'rate-limit')
  assert.equal(classifyLlmError(toLlmCallError(apiError(503, '{"error":{"message":"upstream"}}'))), 'overloaded')
  assert.equal(classifyLlmError(toLlmCallError(apiError(529, '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'))), 'overloaded')
  assert.equal(classifyLlmError(toLlmCallError(apiError(502, 'nope'))), 'overloaded')
  assert.equal(classifyLlmError(toLlmCallError(apiError(500, '{"error":{"message":"boom"}}'))), 'transient')
  assert.equal(classifyLlmError(toLlmCallError(apiError(413, '{"error":{"message":"payload"}}'))), 'context-overflow')
  // 余额耗尽的 429 不可重试
  assert.equal(
    classifyLlmError(toLlmCallError(apiError(429, '{"error":{"message":"You exceeded your current quota","code":"insufficient_quota"}}'))),
    'fatal',
  )
  assert.equal(classifyLlmError(toLlmCallError(apiError(402, '{"error":{"message":"Insufficient Balance"}}'))), 'fatal')

  // 纯文本匹配（第三方 LlmClient / 网关包装后的错误）
  assert.equal(classifyLlmError(new Error('Rate limit reached for gpt-4o on tokens per min (TPM)')), 'rate-limit')
  assert.equal(classifyLlmError(new Error('llm http 429')), 'rate-limit')
  assert.equal(classifyLlmError(new Error('used 4290 tokens')), 'fatal') // 裸数字不误判
  assert.equal(classifyLlmError(new Error('HTTP 429 Too Many Requests')), 'rate-limit')
  assert.equal(classifyLlmError(new Error('Overloaded')), 'overloaded')
  assert.equal(classifyLlmError(new Error('read ECONNRESET')), 'transient')
  assert.equal(classifyLlmError(new Error('connect ETIMEDOUT 1.2.3.4:443')), 'transient')
  assert.equal(classifyLlmError(new TypeError('fetch failed')), 'transient')
  assert.equal(classifyLlmError(new Error('TypeError: terminated')), 'transient')
  assert.equal(classifyLlmError(new Error('socket hang up')), 'transient')
  assert.equal(
    classifyLlmError(new Error("This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.")),
    'context-overflow',
  )
  assert.equal(classifyLlmError(new Error('prompt is too long: 210000 tokens > 200000 maximum')), 'context-overflow')
  assert.equal(classifyLlmError(new Error('context_length_exceeded')), 'context-overflow')

  // 既有分类保持不变
  assert.equal(classifyLlmError(new DOMException('aborted', 'AbortError')), 'cancel')
  assert.equal(classifyLlmError(new Error('.messages[2].image[0]: You have uploaded an unsupported image')), 'images')
  assert.equal(classifyLlmError(new Error("An assistant message with 'tool_calls' must be followed by tool messages")), 'orphan-tools')
  assert.equal(classifyLlmError(new Error('llm http 401')), 'fatal')
  assert.equal(classifyLlmError(new Error('llm stream idle timeout after 40ms')), 'fatal')
  assert.equal(classifyLlmError(new Error('llm request timeout after 40ms')), 'fatal')

  assert.equal(isRetryableLlmErrorKind('rate-limit'), true)
  assert.equal(isRetryableLlmErrorKind('overloaded'), true)
  assert.equal(isRetryableLlmErrorKind('transient'), true)
  assert.equal(isRetryableLlmErrorKind('context-overflow'), false)
  assert.equal(isRetryableLlmErrorKind('fatal'), false)
})

test('toLlmCallError keeps legacy message, status code, network code, and Retry-After', () => {
  const err = toLlmCallError(apiError(429, '{"error":{"message":"slow down"}}', { 'retry-after': '7' }))
  assert.ok(err instanceof LlmCallError)
  assert.equal(String(err), 'Error: slow down')
  assert.equal(err.statusCode, 429)
  assert.equal(err.retryAfterMs, 7_000)
  assert.equal(llmRetryAfterMs(err), 7_000)

  const net = toLlmCallError(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read'), { code: 'ECONNRESET' }) }))
  assert.equal(net.code, 'ECONNRESET')
  assert.match(net.message, /fetch failed \(ECONNRESET\)/)
  assert.equal(classifyLlmError(net), 'transient')

  assert.equal(parseRetryAfterMs({ 'retry-after-ms': '250' }), 250)
  assert.equal(parseRetryAfterMs({ 'Retry-After': '2' }), 2_000)
  const now = Date.parse('2026-01-01T00:00:00Z')
  assert.equal(parseRetryAfterMs({ 'retry-after': 'Thu, 01 Jan 2026 00:00:05 GMT' }, now), 5_000)
  assert.equal(parseRetryAfterMs({ 'retry-after': 'garbage' }), undefined)
  assert.equal(parseRetryAfterMs(undefined), undefined)
})

test('computeLlmRetryDelayMs applies bounded exponential backoff with jitter and honors Retry-After', () => {
  const lo = () => 0
  const hi = () => 1
  assert.equal(computeLlmRetryDelayMs(0, { baseDelayMs: 1000, random: lo }), 500)
  assert.equal(computeLlmRetryDelayMs(0, { baseDelayMs: 1000, random: hi }), 1000)
  assert.equal(computeLlmRetryDelayMs(2, { baseDelayMs: 1000, random: hi }), 4000)
  // 夹到 maxDelay
  assert.equal(computeLlmRetryDelayMs(10, { baseDelayMs: 1000, maxDelayMs: 5000, random: hi }), 5000)
  // Retry-After 优先，且有上限
  assert.equal(computeLlmRetryDelayMs(0, { retryAfterMs: 3000, random: hi }), 3000)
  assert.equal(computeLlmRetryDelayMs(0, { retryAfterMs: 10 * 60_000 }), LLM_MAX_RETRY_AFTER_MS)
})

test('withLlmRetry retries retryable kinds up to maxRetries, stops on fatal, and respects canRetry', async () => {
  const sleeps: number[] = []
  const sleep = async (ms: number) => { sleeps.push(ms) }

  let calls = 0
  const result = await withLlmRetry(async () => {
    calls += 1
    if (calls < 3) throw toLlmCallError(apiError(503, 'busy'))
    return 'ok'
  }, { sleep, baseDelayMs: 100, random: () => 1 })
  assert.equal(result, 'ok')
  assert.equal(calls, 3)
  assert.deepEqual(sleeps, [100, 200])

  // 用尽重试后抛出最后一个错误
  calls = 0
  const retries: number[] = []
  await assert.rejects(
    withLlmRetry(async () => {
      calls += 1
      throw toLlmCallError(apiError(429, '{"error":{"message":"slow"}}', { 'retry-after-ms': '5' }))
    }, { sleep, onRetry: (info) => { retries.push(info.delayMs) } }),
    /slow/,
  )
  assert.equal(calls, DEFAULT_LLM_MAX_RETRIES + 1)
  assert.deepEqual(retries, [5, 5, 5])

  // 致命错误 / 上下文溢出不重试
  calls = 0
  await assert.rejects(withLlmRetry(async () => { calls += 1; throw new Error('llm http 401') }, { sleep }))
  assert.equal(calls, 1)
  calls = 0
  await assert.rejects(withLlmRetry(async () => { calls += 1; throw new Error('prompt is too long') }, { sleep }))
  assert.equal(calls, 1)

  // canRetry=false（已推送过增量）时不重试
  calls = 0
  await assert.rejects(withLlmRetry(async () => { calls += 1; throw new Error('read ECONNRESET') }, { sleep, canRetry: () => false }))
  assert.equal(calls, 1)

  // maxRetries=0 关闭
  calls = 0
  await assert.rejects(withLlmRetry(async () => { calls += 1; throw new Error('Overloaded') }, { sleep, maxRetries: 0 }))
  assert.equal(calls, 1)
})

test('withLlmRetry backoff sleep is cancelled immediately by AbortSignal', async () => {
  const ac = new AbortController()
  let calls = 0
  const started = Date.now()
  const pending = withLlmRetry(async () => {
    calls += 1
    throw new Error('Overloaded')
  }, { signal: ac.signal, baseDelayMs: 10_000, random: () => 1 })
  setTimeout(() => ac.abort(), 20)
  await assert.rejects(pending, /cancelled/)
  assert.equal(calls, 1)
  assert.ok(Date.now() - started < 2_000, 'abort must interrupt the backoff sleep')
  await assert.rejects(sleepWithAbort(10, ac.signal), /cancelled/)
})

test('LlmService.chat retries 429 (honoring Retry-After) and 503 before stream start, then succeeds', async () => {
  const origFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => {
    calls += 1
    if (calls === 1) {
      return new Response(JSON.stringify({ error: { message: 'Rate limit exceeded' } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after-ms': '10' },
      })
    }
    if (calls === 2) {
      return new Response(JSON.stringify({ error: { message: 'upstream overloaded' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      })
    }
    return sse([okChunk('hello')])
  }) as typeof fetch
  try {
    const ctx = new Context()
    await ctx.plugin(llmPlugin)
    const client = ctx.llm.forConfig({ provider: 'openai', apiKey: 'sk-test', model: 'gpt-4o-mini' })
    const retries: Array<{ kind: string; delayMs: number }> = []
    const deltas: string[] = []
    const reply = await client.chat([{ role: 'user', content: 'hi' }], [], undefined, {
      retryBaseDelayMs: 5,
      onDelta: (t) => { deltas.push(t) },
      onRetry: ({ kind, delayMs }) => { retries.push({ kind, delayMs }) },
    })
    assert.equal(reply.content, 'hello')
    assert.equal(calls, 3)
    assert.deepEqual(retries.map((r) => r.kind), ['rate-limit', 'overloaded'])
    assert.equal(retries[0]?.delayMs, 10)
    assert.deepEqual(deltas, ['hello'])
    assert.equal(ctx.llm.inFlightCount, 0)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('LlmService.chat does not retry fatal errors and gives up after DEFAULT_LLM_MAX_RETRIES', async () => {
  const origFetch = globalThis.fetch
  let calls = 0
  let status = 401
  globalThis.fetch = (async () => {
    calls += 1
    return new Response(JSON.stringify({ error: { message: `status-${status}` } }), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const ctx = new Context()
    await ctx.plugin(llmPlugin)
    const client = ctx.llm.forConfig({ provider: 'openai', apiKey: 'sk-test', model: 'gpt-4o-mini' })
    await assert.rejects(client.chat([{ role: 'user', content: 'hi' }], [], undefined, { retryBaseDelayMs: 1 }), /status-401/)
    assert.equal(calls, 1)

    calls = 0
    status = 529
    let caught: unknown
    try {
      await client.chat([{ role: 'user', content: 'hi' }], [], undefined, { retryBaseDelayMs: 1 })
    } catch (error) {
      caught = error
    }
    assert.equal(calls, DEFAULT_LLM_MAX_RETRIES + 1)
    assert.equal(classifyLlmError(caught), 'overloaded')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('LlmService.chat cancels a pending backoff when the AbortSignal fires', async () => {
  const origFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => {
    calls += 1
    return new Response(JSON.stringify({ error: { message: 'Overloaded' } }), {
      status: 529,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const ctx = new Context()
    await ctx.plugin(llmPlugin)
    const client = ctx.llm.forConfig({ provider: 'openai', apiKey: 'sk-test', model: 'gpt-4o-mini' })
    const ac = new AbortController()
    const pending = client.chat([{ role: 'user', content: 'hi' }], [], ac.signal, {
      retryBaseDelayMs: 60_000,
      onRetry: () => { setTimeout(() => ac.abort(), 5) },
    })
    await assert.rejects(pending, /cancelled/)
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('chatWithModel adds Anthropic cache breakpoints on system + trailing message only for anthropic protocol', async () => {
  const seen: Array<{ prompt: Array<{ role: string; providerOptions?: unknown; content: unknown }> }> = []
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      seen.push({ prompt: options.prompt as never })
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
  const messages = [
    { role: 'system', content: 'static base prompt' },
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'answer' },
    { role: 'user', content: 'second' },
  ]
  const anth = await chatWithModel(model, messages, { protocol: 'anthropic' })
  assert.equal(anth.content, 'ok')
  const prompt = seen[0]!.prompt
  const system = prompt.find((m) => m.role === 'system')
  assert.deepEqual(system?.providerOptions, ANTHROPIC_CACHE_BREAKPOINT)
  const last = prompt.at(-1)!
  assert.equal(last.role, 'user')
  assert.deepEqual(last.providerOptions, ANTHROPIC_CACHE_BREAKPOINT)
  // 中间消息不打断点（总断点 = 2 ≤ 4）
  const marked = prompt.filter((m) => m.providerOptions && JSON.stringify(m.providerOptions).includes('cacheControl'))
  assert.equal(marked.length, 2)

  // OpenAI 兼容：不加任何 cacheControl
  await chatWithModel(model, messages, { protocol: 'openai-compat' })
  const oaPrompt = seen[1]!.prompt
  assert.equal(oaPrompt.some((m) => JSON.stringify(m.providerOptions ?? {}).includes('cacheControl')), false)
})

test('LlmService sends cache_control on Anthropic system + last message but not on OpenAI-compatible/DeepSeek bodies', async () => {
  const origFetch = globalThis.fetch
  const bodies: Array<Record<string, unknown>> = []
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
    return new Response(JSON.stringify({ error: { message: 'stop here' } }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const ctx = new Context()
    await ctx.plugin(llmPlugin)
    const messages = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hello' },
    ]
    await assert.rejects(ctx.llm.forConfig({ provider: 'anthropic', apiKey: 'k', model: 'claude' }).chat(messages))
    const ant = bodies[0] as { system?: Array<{ cache_control?: unknown }>; messages?: Array<{ content: Array<{ cache_control?: unknown }> }> }
    assert.deepEqual(ant.system?.at(-1)?.cache_control, { type: 'ephemeral' })
    assert.deepEqual(ant.messages?.at(-1)?.content.at(-1)?.cache_control, { type: 'ephemeral' })

    await assert.rejects(ctx.llm.forConfig({ provider: 'deepseek', apiKey: 'k', model: 'deepseek-chat' }).chat(messages))
    await assert.rejects(ctx.llm.forConfig({ provider: 'openai', apiKey: 'k', model: 'gpt' }).chat(messages))
    assert.equal(JSON.stringify(bodies[1]).includes('cache_control'), false)
    assert.equal(JSON.stringify(bodies[2]).includes('cache_control'), false)
    assert.equal(bodies.length, 3, '400 errors are not retried')
  } finally {
    globalThis.fetch = origFetch
  }
})
