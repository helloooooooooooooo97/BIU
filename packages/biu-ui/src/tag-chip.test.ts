import assert from 'node:assert/strict'
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import {
  TAG_INK_BASE,
  TAG_TONES,
  TAG_TONE_BLUE,
  TAG_TONE_GREEN,
  TAG_TONE_ORANGE,
  TAG_TONE_PURPLE,
  TAG_TONE_RED,
  TAG_TONE_ROSE,
  TagChip,
  TagChips,
  actionTone,
  tagTextColor,
  tagTone,
  tagWashColor,
} from './tag-chip.tsx'

afterEach(() => cleanup())

test('tagTone is stable and stays in the shared palette', () => {
  assert.equal(tagTone('dp'), tagTone('dp'))
  assert.equal(TAG_TONES.includes(tagTone('动态规划') as (typeof TAG_TONES)[number]), true)
  assert.notEqual(tagTone('dp'), tagTone('graph'))
  assert.equal(TAG_TONES.includes(TAG_TONE_ROSE), true)
  assert.equal(TAG_TONES.includes(TAG_TONE_BLUE), true)
  assert.equal(TAG_TONES.includes(TAG_TONE_ORANGE), true)
  assert.equal(TAG_TONES.includes(TAG_TONE_GREEN), true)
  assert.equal(TAG_TONES.includes(TAG_TONE_RED), true)
  assert.equal(TAG_TONES.includes(TAG_TONE_PURPLE), true)
  assert.equal(TAG_INK_BASE, 'var(--biu-color-text)')
  assert.equal(tagTextColor(TAG_TONE_BLUE), `color-mix(in srgb, ${TAG_TONE_BLUE} 8%, ${TAG_INK_BASE})`)
  assert.equal(tagWashColor(TAG_TONE_BLUE), `color-mix(in srgb, ${TAG_TONE_BLUE} 22%, transparent)`)
})

test('TagChip renders tinted markup, icon, active/clickable wrapper, and removable button', () => {
  let clicked = 0
  let removed = 0
  const { container } = render(
    createElement(
      TagChips,
      null,
      createElement(TagChip, {
        id: 'dp',
        label: '动态规划',
        active: true,
        tone: TAG_TONE_PURPLE,
        icon: createElement('svg', { 'data-testid': 'chip-icon' }),
        onClick: () => {
          clicked += 1
        },
      }),
      createElement(TagChip, {
        id: 'graph',
        label: '图论',
        onRemove: () => {
          removed += 1
        },
      }),
    ),
  )

  const group = container.querySelector('.biu-tags')
  assert.ok(group)
  const wrapBtn = container.querySelector('button.biu-tag-wrap') as HTMLButtonElement
  assert.ok(wrapBtn)
  assert.equal(wrapBtn.getAttribute('data-tag-id'), 'dp')

  const chip = container.querySelector('.biu-tag[data-tag-id="dp"]') as HTMLElement
  assert.ok(chip)
  assert.equal(chip.classList.contains('is-on'), true)
  assert.equal(chip.classList.contains('is-btn'), true)
  assert.equal(chip.style.getPropertyValue('--biu-tag'), TAG_TONE_PURPLE)
  assert.ok(chip.querySelector('.biu-tag-icon [data-testid="chip-icon"]'))
  assert.equal(chip.querySelector('.biu-tag-label')?.textContent, '动态规划')

  fireEvent.click(wrapBtn)
  assert.equal(clicked, 1)

  fireEvent.click(screen.getByRole('button', { name: '移除 图论' }))
  assert.equal(removed, 1)
})

test('actionTone maps actions into a unified semantic tag ink palette with gray fallback', () => {
  assert.equal(actionTone('delete', 'danger'), 'var(--biu-color-ink-red)')
  assert.equal(actionTone('uninstall'), 'var(--biu-color-ink-red)')
  assert.equal(actionTone('start'), 'var(--biu-color-ink-green)')
  assert.equal(actionTone('enable'), 'var(--biu-color-ink-green)')
  assert.equal(actionTone('pack'), 'var(--biu-color-ink-green)')
  assert.equal(actionTone('restore'), 'var(--biu-color-ink-green)')
  assert.equal(actionTone('stop'), 'var(--biu-color-ink-orange)')
  assert.equal(actionTone('disable'), 'var(--biu-color-ink-orange)')
  assert.equal(actionTone('chat'), 'var(--biu-color-ink-blue)')
  assert.equal(actionTone('open'), 'var(--biu-color-ink-blue)')
  assert.equal(actionTone('add-child'), 'var(--biu-color-ink-blue)')
  assert.equal(actionTone('fork'), 'var(--biu-color-ink-blue)')
  assert.equal(actionTone('rename'), 'var(--biu-color-ink-purple)')
  assert.equal(actionTone('edit'), 'var(--biu-color-ink-purple)')
  assert.equal(actionTone('sandbox'), 'var(--biu-color-ink-purple)')
  assert.equal(actionTone('custom-act'), 'var(--biu-color-ink-gray)')
})

test('TagChip base stylesheet lives in @layer components so table layout overrides win by specificity', () => {
  render(createElement(TagChips, null, createElement(TagChip, { id: 'pr', label: 'PR 18' })))
  const style = document.getElementById('biu-public-ui-tag-chip')
  assert.ok(style)
  const css = style.textContent ?? ''
  assert.match(css, /^@layer components \{/)
  assert.match(css, /\.biu-tag\{[^}]*overflow:hidden/)
})
