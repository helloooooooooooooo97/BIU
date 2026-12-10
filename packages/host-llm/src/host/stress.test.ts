import { describe, expect, test, vi } from 'vitest'
import { Context } from 'cordis'
import { MockLanguageModelV3 } from 'ai/test'
import { ObservabilityService } from '@biu/host-observability'
import * as llm from './index.ts'

describe('host-llm stress & stability', () => {
  test('malformed http image URLs do not crash chatWithModel (openai-compat & anthropic)', async () => {
    const makeModel = () =>
      new MockLanguageModelV3({
        doStream: async () => ({
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'text-start', id: 't1' })
              controller.enqueue({ type: 'text-delta', id: 't1', delta: 'ok' })
              controller.enqueue({ type: 'text-end', id: 't1' })
              controller.enqueue({
                type: 'finish',
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 2, text: 2, reasoning: 0 },
                },
              })
              controller.close()
            },
          }),
        }),
      })

    const badMessages: llm.LlmMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'check image' },
          { type: 'image_url', image_url: { url: 'http://[broken-ipv6' } },
          { type: 'image_url', image_url: { url: 'https://' } },
        ],
      },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'snap', arguments: '{}' } }],
      },
      {
        role: 'tool',
        tool_call_id: 'c1',
        content: [
          { type: 'text', text: 'snap output' },
          { type: 'image_url', image_url: { url: 'http://[also-bad' } },
        ],
      },
    ]

    const resOpenAi = await llm.chatWithModel(makeModel(), badMessages, { protocol: 'openai-compat' })
    expect(resOpenAi.content).toBe('ok')

    const resAnthropic = await llm.chatWithModel(makeModel(), badMessages, { protocol: 'anthropic' })
    expect(resAnthropic.content).toBe('ok')
  })

  test('probeLlmConnection cancels non-ok /models response body to avoid socket/stream leaks', async () => {
    const cancelSpy = vi.fn(async () => undefined)
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/models')) {
        return {
          ok: false,
          status: 404,
          body: { cancel: cancelSpy },
        } as unknown as Response
      }
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    try {
      const result = await llm.probeLlmConnection({
        provider: 'openai',
        apiKey: 'sk-test',
        model: 'gpt-4o-mini',
        baseUrl: 'https://api.example.com/v1',
      })
      expect(result.ok).toBe(true)
      expect(cancelSpy).toHaveBeenCalledTimes(1)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test('LlmService exposes llm.inFlight observability gauge and returns to 0 after concurrent failures/aborts', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    const fork = await ctx.plugin(llm)
    const origFetch = globalThis.fetch
    let observedInFlight = 0
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      observedInFlight = Math.max(observedInFlight, ctx.llm.inFlightCount)
      await new Promise<void>((_resolve, reject) => {
        if (init?.signal?.aborted) return reject(new Error('aborted'))
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
      return new Response('')
    }) as typeof fetch

    try {
      const client = ctx.llm.forConfig({
        provider: 'openai',
        apiKey: 'sk-test',
        model: 'gpt-4o-mini',
        baseUrl: 'https://api.example.com/v1',
      })
      const ac = new AbortController()
      const calls = Array.from({ length: 5 }, () =>
        client.chat([{ role: 'user', content: 'hi' }], [], ac.signal).catch((e) => String(e)),
      )
      await new Promise((r) => setTimeout(r, 30))
      const prom = await obs.renderPrometheusMetrics()
      expect(prom).toContain('llm')
      expect(ctx.llm.inFlightCount).toBe(5)
      ac.abort()
      await Promise.all(calls)
      expect(ctx.llm.inFlightCount).toBe(0)
      expect(observedInFlight).toBe(5)
    } finally {
      globalThis.fetch = origFetch
      await fork.dispose()
    }
  })
})
