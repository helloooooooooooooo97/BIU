import { test } from 'vitest'
import assert from 'node:assert/strict'
import { BIU_MARK, formatReadyBanner, hyperlink } from './banner.ts'

test('BIU mark renders a clean minimal 256-color BIU badge without pixel art or TrueColor escapes', () => {
  assert.match(BIU_MARK, /\x1b\[48;5;25m/)
  assert.match(BIU_MARK, / BIU /)
  assert.equal(BIU_MARK.includes('\n'), false)
  assert.doesNotMatch(BIU_MARK, /\x1b\[(?:38|48);2;/)
  assert.doesNotMatch(BIU_MARK, /[▀▄█]/)
})

test('ready banner prints minimal BIU ready header with OSC-8 clickable Local / API / Share / Mode lines', () => {
  const text = formatReadyBanner({
    ui: 'http://127.0.0.1:3141/',
    api: 'http://127.0.0.1:3141/',
    share: 'http://192.168.1.8:3141/',
    mode: 'desktop',
  })
  assert.match(text, / BIU .*ready/)
  assert.match(text, /\x1b\]8;;http:\/\/127\.0\.0\.1:3141\//)
  assert.match(text, /Local/)
  assert.match(text, /API/)
  assert.match(text, /Share/)
  assert.match(text, /Mode/)
  assert.equal(hyperlink('http://example.test/', 'ex').includes('http://example.test/'), true)
})
