/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { projectNodes } from '@biu/web-session-view'
import { afterEach, test } from 'vitest'
import { ForkGlyph } from './fork-glyph.tsx'
import { ChatNodeList } from './thread.tsx'

afterEach(() => {
  cleanup()
})

test('ForkGlyph renders a 16x16 currentColor git-style fork svg', () => {
  const view = render(createElement(ForkGlyph))
  const svg = view.container.querySelector('svg')
  assert.ok(svg)
  assert.equal(svg.getAttribute('viewBox'), '0 0 16 16')
  assert.equal(svg.getAttribute('fill'), 'currentColor')
  assert.ok(svg.querySelector('path')?.getAttribute('d'))
})

test('ChatNodeList fork action button renders ForkGlyph and calls onFork with the turn seq', () => {
  const forked: Array<number | undefined> = []
  const nodes = projectNodes([
    { seq: 1, type: 'user/message', ts: 1700000000000, text: 'hello' },
    { seq: 2, type: 'assistant/message', ts: 1700000001000, text: 'world' },
  ])
  render(
    createElement(ChatNodeList, {
      nodes,
      onInspect: () => undefined,
      onFork: (seq) => {
        forked.push(seq)
      },
    }),
  )
  const forkBtn = screen.getByRole('button', { name: 'Fork 代理' })
  const svg = forkBtn.querySelector('svg')
  assert.ok(svg)
  assert.equal(svg.getAttribute('viewBox'), '0 0 16 16')
  assert.equal(svg.getAttribute('fill'), 'currentColor')

  fireEvent.click(forkBtn)
  assert.deepEqual(forked, [2])
})
