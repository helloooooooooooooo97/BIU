/** @vitest-environment jsdom */
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { loadGrokBot } from './grok-bot-loader.ts'

afterEach(() => {
  for (const el of document.head.querySelectorAll('script[data-grok-bot]')) el.remove()
  delete (window as unknown as Record<string, unknown>).GROK_GEO
  delete (window as unknown as Record<string, unknown>).GrokCharacter
})

test('loadGrokBot injects all 8 scripts in parallel with async=false in dependency order', async () => {
  const pending = loadGrokBot()
  const scripts = [...document.head.querySelectorAll<HTMLScriptElement>('script[data-grok-bot]')]
  assert.equal(scripts.length, 8)
  assert.deepEqual(
    scripts.map((el) => el.dataset.grokBot),
    [
      '/grok-bot/geometry-data.js',
      '/grok-bot/src/math.js',
      '/grok-bot/src/tables.js',
      '/grok-bot/src/pose.js',
      '/grok-bot/src/tricks.js',
      '/grok-bot/src/fx.js',
      '/grok-bot/src/eyes.js',
      '/grok-bot/src/character.js',
    ],
  )
  for (const el of scripts) {
    assert.equal(el.async, false)
    el.dispatchEvent(new Event('load'))
  }
  await pending
})
