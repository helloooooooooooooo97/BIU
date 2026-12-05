import assert from 'node:assert/strict'
import { test } from 'vitest'
import { probeLlmConnection, resolveSdkBaseUrl } from '@biu/host-llm'

test('resolveSdkBaseUrl normalizes default and custom provider baseUrls', () => {
  assert.equal(resolveSdkBaseUrl({ provider: 'openai' }), 'https://api.openai.com/v1')
  assert.equal(resolveSdkBaseUrl({ provider: 'deepseek' }), 'https://api.deepseek.com')
  assert.equal(resolveSdkBaseUrl({ provider: 'anthropic' }), 'https://api.anthropic.com/v1')
  assert.equal(
    resolveSdkBaseUrl({ provider: 'openai', baseUrl: 'https://relay.example.com/v1/chat/completions/' }),
    'https://relay.example.com/v1',
  )
  assert.equal(
    resolveSdkBaseUrl({ provider: 'anthropic', baseUrl: 'https://proxy.example.com/anthropic/v1/messages/' }),
    'https://proxy.example.com/anthropic/v1',
  )
})

test('probeLlmConnection returns failure immediately when API key is missing', async () => {
  const res = await probeLlmConnection({ provider: 'openai', apiKey: '  ', model: 'gpt-4o-mini' })
  assert.equal(res.ok, false)
  assert.equal(res.detail, '未配置 API Key')
})

test('probeLlmConnection returns timeout failure when upstream hangs', async () => {
  const origFetch = globalThis.fetch
  globalThis.fetch = ((_url: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), { once: true })
    })) as typeof fetch

  try {
    const res = await probeLlmConnection(
      { provider: 'openai', apiKey: 'sk-test', model: 'gpt-4o-mini' },
      { timeoutMs: 40 },
    )
    assert.equal(res.ok, false)
    assert.match(res.detail, /timeout after 40ms/i)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('probeLlmConnection uses GET /models fast path and falls back to generateText on failure', async () => {
  const origFetch = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (url: unknown) => {
    const s = String(url)
    calls.push(s)
    if (s.endsWith('/models')) return new Response('not found', { status: 404 })
    return new Response(
      JSON.stringify({
        id: 'cmpl-1',
        object: 'chat.completion',
        created: 1,
        model: 'gpt-4o-mini',
        choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch

  try {
    const res = await probeLlmConnection({
      provider: 'openai',
      apiKey: 'sk-test',
      model: 'gpt-4o-mini',
      baseUrl: 'https://relay.example.com/v1/chat/completions',
    })
    assert.equal(res.ok, true)
    assert.match(res.detail, /chat\/completions/)
    assert.deepEqual(calls, ['https://relay.example.com/v1/models', 'https://relay.example.com/v1/chat/completions'])
  } finally {
    globalThis.fetch = origFetch
  }
})

test('probeLlmConnection probes Anthropic Messages via AI SDK generateText', async () => {
  const origFetch = globalThis.fetch
  let capturedUrl = ''
  globalThis.fetch = (async (url: unknown) => {
    capturedUrl = String(url)
    return new Response(
      JSON.stringify({
        id: 'msg-1',
        type: 'message',
        role: 'assistant',
        model: 'claude-3-5-haiku',
        content: [{ type: 'text', text: 'pong' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 2, output_tokens: 1 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch

  try {
    const res = await probeLlmConnection({
      provider: 'anthropic',
      apiKey: 'sk-ant',
      model: 'claude-3-5-haiku',
      baseUrl: 'https://proxy.example.com/anthropic/v1',
    })
    assert.equal(res.ok, true)
    assert.match(res.detail, /Anthropic Messages/)
    assert.equal(capturedUrl, 'https://proxy.example.com/anthropic/v1/messages')
  } finally {
    globalThis.fetch = origFetch
  }
})
