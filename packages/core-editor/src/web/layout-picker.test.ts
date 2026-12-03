/** @vitest-environment jsdom */
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { LayoutGlyph, LayoutPicker } from './layout-picker.tsx'
import { SLIDE_LAYOUT_PRESETS } from './slide-md.ts'
import { PAGE_EDITOR_STYLE } from './style.ts'

afterEach(() => {
  cleanup()
})

test('layout picker is a reusable popover that renders glyphs and fires onChange', () => {
  assert.equal(SLIDE_LAYOUT_PRESETS.some((item) => item.id === 'split' && item.columns.length === 2), true)

  const glyphView = render(createElement(LayoutGlyph, { columns: [1, 1] }))
  const rects = glyphView.container.querySelectorAll('g rect')
  assert.equal(rects.length, 2)
  glyphView.unmount()

  const picked: string[] = []
  render(
    createElement(LayoutPicker, {
      value: 'split',
      items: SLIDE_LAYOUT_PRESETS,
      onChange: (id) => picked.push(id),
      sideOffset: 8,
      alignOffset: -4,
    }),
  )
  const trigger = screen.getByTestId('layout-picker')
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  fireEvent.click(trigger)
  assert.equal(trigger.getAttribute('aria-expanded'), 'true')

  const trioItem = screen.getByTestId('layout-picker-trio')
  fireEvent.click(trioItem)
  assert.deepEqual(picked, ['trio'])
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
})

test('slide chrome has no filled card background and no pager copy', () => {
  assert.match(PAGE_EDITOR_STYLE, /\[data-slide\]\{[^}]*background:transparent/)
  assert.match(PAGE_EDITOR_STYLE, /\.page-slide-body\{[^}]*background:transparent/)
  assert.match(PAGE_EDITOR_STYLE, /\[data-slide-cell\]\{[^}]*background:transparent/)
  assert.doesNotMatch(PAGE_EDITOR_STYLE, /page-slide-nav|page-deck-nav/)
  assert.equal(
    SLIDE_LAYOUT_PRESETS.some((item) => /上一页|下一页|加一页/.test(item.label)),
    false,
  )
})
