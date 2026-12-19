import { test } from 'vitest'
import assert from 'node:assert/strict'
import { BIU_MARK, formatReadyBanner, hyperlink, renderBiuIconLines } from './banner.ts'

test('BIU mark renders the official circular BIU icon with solid 256-color background cells', () => {
  const iconLines = renderBiuIconLines()
  assert.equal(iconLines.length, 6)
  // Uses xterm 256-color deep-sea palette (25 royal blue, 39 sky cyan, 17 midnight navy)
  assert.match(BIU_MARK, /\x1b\[48;5;25m/)
  assert.match(BIU_MARK, /\x1b\[48;5;39m/)
  assert.match(BIU_MARK, /\x1b\[48;5;17m/)
  // Never emits 24-bit TrueColor (38;2 / 48;2) or block glyphs that break on macOS Terminal.app
  assert.doesNotMatch(BIU_MARK, /\x1b\[(?:38|48);2;/)
  assert.doesNotMatch(BIU_MARK, /[▀▄█]/)
})

test('ready banner prints BIU icon side-by-side with OSC-8 clickable Local / API / Share / Mode lines', () => {
  const text = formatReadyBanner({
    ui: 'http://127.0.0.1:3141/',
    api: 'http://127.0.0.1:3141/',
    share: 'http://192.168.1.8:3141/',
    mode: 'desktop',
  })
  assert.match(text, /\x1b\[48;5;25m/)
  assert.match(text, /\x1b\]8;;http:\/\/127\.0\.0\.1:3141\//)
  assert.match(text, /BIU/)
  assert.match(text, /Local/)
  assert.match(text, /Share/)
  assert.match(text, /Mode/)
  assert.equal(hyperlink('http://example.test/', 'ex').includes('http://example.test/'), true)
})
