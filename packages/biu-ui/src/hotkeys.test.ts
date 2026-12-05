/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { describe, test, vi } from 'vitest'
import { bindHotkeys, createHotkeyHandler, matchesHotkey } from './hotkeys.ts'

describe('hotkeys', () => {
  test('Mod binding accepts both Meta and Control (including jsdom events without code)', () => {
    const onFind = vi.fn()
    const unbind = bindHotkeys(window, { 'Mod+k': onFind })
    try {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }))
      assert.equal(onFind.mock.calls.length, 2)
    } finally {
      unbind()
    }
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))
    assert.equal(onFind.mock.calls.length, 2)
  })

  test('ignores IME composing and repeat events by default, and allows opting in', () => {
    const defaultCb = vi.fn()
    const handler = createHotkeyHandler({ 'Mod+s': defaultCb })
    handler(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, isComposing: true }))
    handler(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, repeat: true }))
    assert.equal(defaultCb.mock.calls.length, 0)
    handler(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }))
    assert.equal(defaultCb.mock.calls.length, 1)

    const allowRepeatCb = vi.fn()
    createHotkeyHandler({ 'Mod+s': allowRepeatCb }, { ignoreRepeat: false })(
      new KeyboardEvent('keydown', { key: 's', ctrlKey: true, repeat: true }),
    )
    assert.equal(allowRepeatCb.mock.calls.length, 1)
  })

  test('supports capture phase and matchesHotkey single-press patterns', () => {
    const order: string[] = []
    const input = document.createElement('input')
    document.body.append(input)
    const onBubble = () => order.push('bubble')
    input.addEventListener('keydown', onBubble)
    const unbind = bindHotkeys(window, { 'Mod+f': () => order.push('capture') }, { capture: true })
    try {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true }))
      assert.deepEqual(order, ['capture', 'bubble'])
    } finally {
      unbind()
      input.removeEventListener('keydown', onBubble)
      input.remove()
    }

    const ctrlF = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true })
    assert.equal(matchesHotkey(ctrlF, 'Mod+f'), true)
    assert.equal(matchesHotkey(ctrlF, 'Mod+Shift+f'), false)
    assert.equal(matchesHotkey(new KeyboardEvent('keydown', { key: 'p', metaKey: true, shiftKey: true }), 'Mod+Shift+p'), true)
    assert.equal(matchesHotkey(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, repeat: true }), 'Mod+f'), false)
  })
})
