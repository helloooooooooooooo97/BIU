import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  DEFAULT_LOCALE,
  buildCorsHeaders,
  getCurrentRequestLocale,
  normalizeLocaleTag,
  parseAcceptLanguage,
  parseOptionalRequestLocale,
  parseRequestLocale,
  runWithRequestContext,
} from './index.ts'

test('normalizeLocaleTag handles zh/en variants and rejects unsupported tags', () => {
  assert.equal(normalizeLocaleTag('zh'), 'zh-CN')
  assert.equal(normalizeLocaleTag('zh-CN'), 'zh-CN')
  assert.equal(normalizeLocaleTag('zh_Hans_SG'), 'zh-CN')
  assert.equal(normalizeLocaleTag('zh-TW'), 'zh-CN')
  assert.equal(normalizeLocaleTag('en'), 'en-US')
  assert.equal(normalizeLocaleTag('en-US'), 'en-US')
  assert.equal(normalizeLocaleTag('en-GB'), 'en-US')
  assert.equal(normalizeLocaleTag('en_AU'), 'en-US')
  assert.equal(normalizeLocaleTag('system'), null)
  assert.equal(normalizeLocaleTag('*'), null)
  assert.equal(normalizeLocaleTag('ja-JP'), null)
  assert.equal(normalizeLocaleTag(''), null)
  assert.equal(normalizeLocaleTag(undefined), null)
})

test('parseAcceptLanguage respects quality weights and tie ordering', () => {
  assert.equal(parseAcceptLanguage('en-US,en;q=0.9,zh-CN;q=0.8'), 'en-US')
  assert.equal(parseAcceptLanguage('fr-FR,fr;q=0.9,zh-CN;q=0.7,en-US;q=0.8'), 'en-US')
  assert.equal(parseAcceptLanguage('fr-FR;q=0.9,en;q=0,zh;q=0.5'), 'zh-CN')
  assert.equal(parseAcceptLanguage('zh-CN;q=0.8,en-US;q=0.8'), 'zh-CN')
  assert.equal(parseAcceptLanguage('en-GB;q=0.8,zh-CN;q=0.8'), 'en-US')
  assert.equal(parseAcceptLanguage('ja-JP,ko-KR;q=0.9'), null)
})

test('parseRequestLocale prioritizes X-Biu-Locale over Accept-Language and falls back safely', () => {
  assert.equal(
    parseRequestLocale({
      headers: {
        'x-biu-locale': 'en-US',
        'accept-language': 'zh-CN,zh;q=0.9',
      },
    }),
    'en-US',
  )
  assert.equal(
    parseRequestLocale({
      headers: {
        'x-biu-locale': 'zh',
        'accept-language': 'en-US,en;q=0.9',
      },
    }),
    'zh-CN',
  )
  assert.equal(
    parseRequestLocale({
      headers: {
        'x-biu-locale': 'system',
        'accept-language': 'en-GB,en;q=0.9',
      },
    }),
    'en-US',
  )
  assert.equal(
    parseRequestLocale({
      headers: {
        'accept-language': 'de-DE,de;q=0.9',
      },
    }),
    DEFAULT_LOCALE,
  )
  assert.equal(parseRequestLocale(undefined, 'en-US'), 'en-US')
  assert.equal(parseRequestLocale({ 'X-Biu-Locale': 'en' }), 'en-US')
})

test('CORS allows X-Biu-Locale header and request context exposes locale', () => {
  const cors = buildCorsHeaders('http://localhost:5173')
  assert.match(cors['Access-Control-Allow-Headers'] ?? '', /\bX-Biu-Locale\b/)
  assert.equal(getCurrentRequestLocale(), DEFAULT_LOCALE)
  const inside = runWithRequestContext(
    { requestId: 'r1', method: 'GET', path: '/api/snapshot', startedAt: Date.now(), locale: 'en-US' },
    () => getCurrentRequestLocale(),
  )
  assert.equal(inside, 'en-US')
})

test('parseOptionalRequestLocale returns null when headers omit supported locales', () => {
  assert.equal(parseOptionalRequestLocale({}), null)
  assert.equal(parseOptionalRequestLocale({ 'x-biu-locale': 'system' }), null)
  assert.equal(parseOptionalRequestLocale({ 'x-biu-locale': 'en-US' }), 'en-US')
  assert.equal(parseOptionalRequestLocale({ 'accept-language': 'en-GB,en;q=0.9' }), 'en-US')
  assert.equal(parseOptionalRequestLocale({ 'accept-language': 'ja-JP,ko-KR;q=0.8' }), null)
})
