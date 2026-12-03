import assert from 'node:assert/strict'
import { test } from 'vitest'
import { probeLlmConnection, resolveModelsListUrl, resolveChatCompletionsUrl } from '@biu/host-llm'

test('resolveModelsListUrl derives from baseUrl', () => {
  assert.equal(resolveModelsListUrl('https://api.openai.com/v1', 'openai'), 'https://api.openai.com/v1/models')
  assert.equal(
    resolveModelsListUrl('https://api.closeai-asia.com/v1/chat/completions', 'openai'),
    'https://api.closeai-asia.com/v1/models',
  )
  assert.equal(resolveModelsListUrl(undefined, 'deepseek'), 'https://api.deepseek.com/models')
})

test('resolveChatCompletionsUrl still works alongside models url', () => {
  assert.equal(
    resolveChatCompletionsUrl('https://api.openai.com/v1', 'openai'),
    'https://api.openai.com/v1/chat/completions',
  )
})

test('probeLlmConnection returns timeout failure when upstream hangs', async () => {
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
