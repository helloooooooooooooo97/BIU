import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'vitest'
import {
  ensureCommonErrorsLoaded,
  resetI18nForTesting,
  setLocalePreference,
} from '@biu/public-i18n'
import {
  COMMON_ERRORS_EN_US,
  COMMON_ERRORS_ZH_CN,
} from '@biu/public-i18n/errors'
import {
  apiFetch,
  ApiHttpError,
  apiJson,
  getApiErrorCode,
  invalidateApiInflight,
  translateApiError,
} from './api-client.ts'

afterEach(() => {
  invalidateApiInflight()
  resetI18nForTesting()
})

describe('web-client i18n interceptor & error translation', () => {
  it('automatically attaches Accept-Language and X-Biu-Locale on /api/* requests and reacts to locale changes', async () => {
    const original = globalThis.fetch
    const seen: Array<{ url: string; acceptLang: string | null; biuLocale: string | null }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers)
      seen.push({
        url: String(input),
        acceptLang: h.get('accept-language'),
        biuLocale: h.get('x-biu-locale'),
      })
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    try {
      setLocalePreference('zh-CN')
      await apiFetch('/api/snapshot')

      setLocalePreference('en-US')
      await apiFetch('/api/snapshot')

      // Caller-provided headers are preserved
      await apiFetch('/api/snapshot', {
        headers: { 'Accept-Language': 'ja-JP', 'X-Biu-Locale': 'zh-CN' },
      })

      // Non-/api paths are untouched
      await apiFetch('/assets/logo.svg')

      assert.deepEqual(seen, [
        { url: '/api/snapshot', acceptLang: 'zh-CN', biuLocale: 'zh-CN' },
        { url: '/api/snapshot', acceptLang: 'en-US', biuLocale: 'en-US' },
        { url: '/api/snapshot', acceptLang: 'ja-JP', biuLocale: 'zh-CN' },
        { url: '/assets/logo.svg', acceptLang: null, biuLocale: null },
      ])
    } finally {
      globalThis.fetch = original
    }
  })

  it('invalidates GET dedupe cache when locale changes so fresh localized payloads are fetched', async () => {
    const original = globalThis.fetch
    let calls = 0
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1
      const locale = new Headers(init?.headers).get('x-biu-locale')
      return new Response(JSON.stringify({ locale, calls }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    try {
      setLocalePreference('zh-CN')
      const first = await apiJson<{ locale: string; calls: number }>('/api/i18n-dedupe', undefined, {
        dedupeHoldMs: 500,
      })
      assert.deepEqual(first, { locale: 'zh-CN', calls: 1 })

      setLocalePreference('en-US')
      const second = await apiJson<{ locale: string; calls: number }>('/api/i18n-dedupe', undefined, {
        dedupeHoldMs: 500,
      })
      assert.deepEqual(second, { locale: 'en-US', calls: 2 })
    } finally {
      globalThis.fetch = original
    }
  })

  it('translates ApiHttpError body.code and falls back cleanly to body.error / status / network error', async () => {
    const forbidden = new ApiHttpError('denied', 403, { code: 'FORBIDDEN', error: 'denied' })
    assert.equal(getApiErrorCode(forbidden), 'FORBIDDEN')

    setLocalePreference('zh-CN')
    await ensureCommonErrorsLoaded('zh-CN')
    assert.equal(translateApiError(forbidden), COMMON_ERRORS_ZH_CN.FORBIDDEN)

    setLocalePreference('en-US')
    await ensureCommonErrorsLoaded('en-US')
    assert.equal(translateApiError(forbidden), COMMON_ERRORS_EN_US.FORBIDDEN)

    // Unknown error code falls back to server body.error
    const custom = new ApiHttpError('fallback msg', 400, {
      code: 'SOME_CUSTOM_DOMAIN_CODE',
      error: 'Custom server explanation',
    })
    assert.equal(translateApiError(custom), 'Custom server explanation')

    // Missing code & empty error falls back to HTTP status mapping
    const bare429 = new ApiHttpError('', 429, {})
    assert.equal(translateApiError(bare429), COMMON_ERRORS_EN_US.RATE_LIMITED)

    // Network TypeError maps to NETWORK_ERROR
    assert.equal(
      translateApiError(new TypeError('Failed to fetch')),
      COMMON_ERRORS_EN_US.NETWORK_ERROR,
    )
  })
})
