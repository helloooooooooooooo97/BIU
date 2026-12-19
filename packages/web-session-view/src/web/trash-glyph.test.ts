/** @vitest-environment jsdom */
import { createElement } from 'react'
import { cleanup, render } from '@testing-library/react'
import { TrashIcon } from '@heroicons/react/24/outline'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { TrashGlyph } from './trash-glyph.tsx'

afterEach(() => {
  cleanup()
})

test('trash glyph renders the Heroicons 24/outline TrashIcon with default and custom classes', () => {
  const glyphView = render(createElement(TrashGlyph))
  const glyphSvg = glyphView.container.querySelector('svg')
  assert.ok(glyphSvg)
  assert.equal(glyphSvg.getAttribute('aria-hidden'), 'true')
  assert.equal(glyphSvg.getAttribute('class'), 'size-4 shrink-0')

  const heroView = render(createElement(TrashIcon))
  const heroSvg = heroView.container.querySelector('svg')
  assert.ok(heroSvg)
  const glyphPaths = [...glyphSvg.querySelectorAll('path')].map((p) => p.getAttribute('d'))
  const heroPaths = [...heroSvg.querySelectorAll('path')].map((p) => p.getAttribute('d'))
  assert.ok(glyphPaths.length > 0)
  assert.deepEqual(glyphPaths, heroPaths)

  const customView = render(createElement(TrashGlyph, { className: 'custom-trash', id: 'trash-icon' }))
  const customSvg = customView.container.querySelector('#trash-icon')
  assert.ok(customSvg)
  assert.equal(customSvg.getAttribute('class'), 'custom-trash')
})
