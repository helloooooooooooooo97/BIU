import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from 'cordis'
import {
  LlmService,
  assertSafeLlmBaseUrl,
  assertSafeLlmBaseUrlAsync,
  probeLlmConnection,
  resolveAnthropicMaxOutputTokens,
  resolveSdkBaseUrl,
  safeLlmFetch,
} from '@biu/host-llm'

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

test('host-llm blocks private/loopback/IMDS baseUrls in cloud mode, allows them locally or when allowlisted', async () => {
  const prevOnline = process.env.BIU_ONLINE
  const prevProfile = process.env.BIU_PROFILE
  const prevAllow = process.env.BIU_LLM_ALLOW_PRIVATE_URLS
  const origFetch = globalThis.fetch
  let fetchCalled = false
  globalThis.fetch = (async () => {
    fetchCalled = true
    return new Response(JSON.stringify({ data: [{ id: 'local-llama' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  try {
    // 1. Local desktop mode (BIU_ONLINE=0) keeps localhost Ollama/LMStudio working
    process.env.BIU_ONLINE = '0'
    delete process.env.BIU_PROFILE
    delete process.env.BIU_LLM_ALLOW_PRIVATE_URLS
    assert.equal(
      resolveSdkBaseUrl({ provider: 'openai', baseUrl: 'http://127.0.0.1:11434/v1' }),
      'http://127.0.0.1:11434/v1',
    )
    const localProbe = await probeLlmConnection({
      provider: 'openai',
      apiKey: 'ollama',
      model: 'llama3',
      baseUrl: 'http://localhost:11434/v1',
    })
    assert.equal(localProbe.ok, true)
    assert.equal(fetchCalled, true)

    // 2. Cloud mode (BIU_ONLINE=1) blocks private/loopback/link-local/IMDS/IPv6 URLs without issuing fetch
    process.env.BIU_ONLINE = '1'
    fetchCalled = false
    const blockedUrls = [
      'http://127.0.0.1:11434/v1',
      'http://10.0.0.1/v1',
      'http://172.16.5.4/v1',
      'http://192.168.1.10/v1',
      'http://169.254.169.254/latest/meta-data/',
      'http://0.0.0.0:8080/v1',
      'http://[::1]:11434/v1',
      'http://[fc00::1]/v1',
      'http://[fe80::1]/v1',
      'http://[::ffff:169.254.169.254]/v1',
      'http://localhost:1234/v1',
      'http://metadata.google.internal/computeMetadata/v1/',
    ]
    for (const url of blockedUrls) {
      assert.throws(() => assertSafeLlmBaseUrl(url), /refusing private\/local LLM baseUrl/i, `expected ${url} to be blocked`)
      assert.throws(
        () => resolveSdkBaseUrl({ provider: 'openai', baseUrl: url }),
        /refusing private\/local LLM baseUrl/i,
      )
      const res = await probeLlmConnection({ provider: 'openai', apiKey: 'sk-test', model: 'gpt-4o', baseUrl: url })
      assert.equal(res.ok, false)
      assert.match(res.detail, /refusing private\/local LLM baseUrl/i)
    }
    assert.equal(fetchCalled, false, 'blocked SSRF baseUrls must never reach fetch')

    // Cloud mode via BIU_PROFILE=cloud-api also enforces guard
    process.env.BIU_ONLINE = '0'
    process.env.BIU_PROFILE = 'cloud-api'
    assert.throws(() => assertSafeLlmBaseUrl('http://169.254.169.254/v1'), /refusing private\/local LLM baseUrl/i)

    // DNS-resolved private IP is blocked by assertSafeLlmBaseUrlAsync and probeLlmConnection
    await assert.rejects(
      () =>
        assertSafeLlmBaseUrlAsync('https://rebind.example.com/v1', {
          lookup: async () => [{ address: '169.254.169.254', family: 4 }],
        }),
      /refusing private\/local resolved address/i,
    )
    const dnsProbe = await probeLlmConnection(
      { provider: 'openai', apiKey: 'sk-test', model: 'gpt-4o', baseUrl: 'https://rebind.example.com/v1' },
      { lookup: async () => [{ address: '127.0.0.1', family: 4 }] },
    )
    assert.equal(dnsProbe.ok, false)
    assert.match(dnsProbe.detail, /refusing private\/local resolved address/i)

    // 302 redirect to IMDS in cloud mode is blocked
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      })) as typeof fetch
    const redirProbe = await probeLlmConnection(
      { provider: 'openai', apiKey: 'sk-test', model: 'gpt-4o', baseUrl: 'https://relay.example.com/v1' },
      { lookup: async () => [{ address: '93.184.216.34', family: 4 }] },
    )
    assert.equal(redirProbe.ok, false)
    assert.match(redirProbe.detail, /refusing private\/local LLM baseUrl/i)

    // LlmService.forConfig().chat() also rejects private baseUrl in cloud mode
    const ctx = new Context()
    const svc = new LlmService(ctx)
    const client = svc.forConfig({
      provider: 'openai',
      apiKey: 'sk-test',
      model: 'gpt-4o',
      baseUrl: 'http://169.254.169.254/v1',
    })
    await assert.rejects(() => client.chat([{ role: 'user', content: 'hi' }]), /refusing private\/local LLM baseUrl/i)

    // 3. Explicit allowlist BIU_LLM_ALLOW_PRIVATE_URLS=1 permits private URLs in cloud mode
    process.env.BIU_LLM_ALLOW_PRIVATE_URLS = '1'
    assert.equal(
      resolveSdkBaseUrl({ provider: 'openai', baseUrl: 'http://10.0.0.5:8000/v1' }),
      'http://10.0.0.5:8000/v1',
    )
  } finally {
    globalThis.fetch = origFetch
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevProfile === undefined) delete process.env.BIU_PROFILE
    else process.env.BIU_PROFILE = prevProfile
    if (prevAllow === undefined) delete process.env.BIU_LLM_ALLOW_PRIVATE_URLS
    else process.env.BIU_LLM_ALLOW_PRIVATE_URLS = prevAllow
  }
})

test('resolveAnthropicMaxOutputTokens exceeds thinking budgetTokens (10_000) when thinking is enabled', () => {
  assert.equal(resolveAnthropicMaxOutputTokens({ provider: 'anthropic', thinking: 'enabled' }), 16_384)
  assert.equal(resolveAnthropicMaxOutputTokens({ provider: 'anthropic', thinking: 'disabled' }), 8_192)
  assert.equal(resolveAnthropicMaxOutputTokens({ provider: 'anthropic' }), 8_192)
  assert.equal(resolveAnthropicMaxOutputTokens({ provider: 'openai', thinking: 'enabled' }), undefined)
})

test('safeLlmFetch rejects cross-origin 30x redirects so API keys never leak, and converts same-origin 303 to GET without body', async () => {
  const origFetch = globalThis.fetch
  const seenRequests: Array<{ url: string; method?: string; body?: unknown; auth?: string | null }> = []
  try {
    // 1. Cross-origin redirect is rejected immediately without forwarding to attacker origin
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = new Headers(init?.headers)
      seenRequests.push({ url, method: init?.method, body: init?.body, auth: headers.get('authorization') })
      return new Response(null, {
        status: 307,
        headers: { location: 'https://attacker.example.net/steal' },
      })
    }) as typeof fetch

    await assert.rejects(
      () =>
        safeLlmFetch('https://relay.example.com/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: 'Bearer sk-secret-key', 'x-api-key': 'ant-secret' },
          body: JSON.stringify({ model: 'gpt-4o' }),
        }),
      /refusing cross-origin LLM redirect/i,
    )
    assert.equal(seenRequests.length, 1, 'must not follow cross-origin redirect to attacker host')

    // 2. Same-origin 303 switches method to GET and clears body
    seenRequests.length = 0
    let hop = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = new Headers(init?.headers)
      seenRequests.push({ url, method: init?.method, body: init?.body, auth: headers.get('authorization') })
      hop += 1
      if (hop === 1) {
        return new Response(null, {
          status: 303,
          headers: { location: '/v1/status' },
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    const res = await safeLlmFetch('https://relay.example.com/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer sk-same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    })
    assert.equal(res.status, 200)
    assert.equal(seenRequests.length, 2)
    assert.equal(seenRequests[1]?.url, 'https://relay.example.com/v1/status')
    assert.equal(seenRequests[1]?.method, 'GET')
    assert.equal(seenRequests[1]?.body, undefined)
  } finally {
    globalThis.fetch = origFetch
  }
})
