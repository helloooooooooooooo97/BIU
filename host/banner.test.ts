import { test } from 'vitest'
import assert from 'node:assert/strict'
import { BIU_MARK, formatReadyBanner, hyperlink, renderBiuIconLines } from './banner.ts'

test('BIU mark renders the official circular BIU brand icon with TrueColor half-blocks', () => {
  const iconLines = renderBiuIconLines(12)
  assert.equal(iconLines.length, 6)
  // Contains white circular plate (#ffffff) and deep-sea 2:1:1 colors (#1e3a8a / #0ea5e9 / #0f172a)
  assert.match(BIU_MARK, /38;2;255;255;255m/)
  assert.match(BIU_MARK, /(?:38|48);2;30;58;138m/)
  assert.match(BIU_MARK, /(?:38|48);2;14;165;233m/)
  assert.match(BIU_MARK, /(?:38|48);2;15;23;42m/)
  // No longer renders the legacy wide ASCII block letters
  assert.doesNotMatch(BIU_MARK, /▄▄▄▄▄▄▄▄▄▄▄▄/)
})

test('ready banner prints BIU icon side-by-side with OSC-8 clickable Local / API / Share / Mode lines', () => {
  const text = formatReadyBanner({
    ui: 'http://127.0.0.1:3141/',
    api: 'http://127.0.0.1:3141/',
    share: 'http://192.168.1.8:3141/',
    mode: 'desktop',
  })
  assert.match(text, /38;2;255;255;255m/)
  assert.match(text, /\x1b\]8;;http:\/\/127\.0\.0\.1:3141\//)
  assert.match(text, /BIU/)
  assert.match(text, /Local/)
  assert.match(text, /Share/)
  assert.match(text, /Mode/)
  assert.equal(hyperlink('http://example.test/', 'ex').includes('http://example.test/'), true)
})
