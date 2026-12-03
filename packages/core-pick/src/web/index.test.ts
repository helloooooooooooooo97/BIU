/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { afterEach, test } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { Context } from 'cordis'
import * as slots from '@biu/web-slots'
import * as pickUi from './index.tsx'

afterEach(() => {
  cleanup()
})

test('places overlay and a header pick toggle that toggles active state, not a dock tile', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  ctx.slots.fill('root', () => null, {
    children: {
      'header-tools': { kind: 'list' },
      'root-overlays': { kind: 'list' },
    },
  })
  await ctx.plugin(pickUi)
  assert.ok(ctx.pick)

  const headerTools = ctx.slots.list('header-tools')
  const toggleItem = headerTools.find((item) => item.id === 'pick-toggle')
  assert.ok(toggleItem)
  assert.equal(ctx.slots.list('root-overlays').some((item) => item.id === 'pick-overlay'), true)

  const view = render(createElement(toggleItem.Component as never, { ctx } as never))
  const btn = view.getByTestId('pick-toggle')
  assert.equal(btn.classList.contains('project-chip-pick-toggle'), true)
  assert.equal(btn.classList.contains('is-active'), false)
  assert.equal(btn.getAttribute('aria-pressed'), 'false')

  fireEvent.click(btn)
  assert.equal(ctx.pick.picking, true)
  assert.equal(btn.classList.contains('is-active'), true)
  assert.equal(btn.getAttribute('aria-pressed'), 'true')

  fireEvent.click(btn)
  assert.equal(ctx.pick.picking, false)
  assert.equal(btn.classList.contains('is-active'), false)
  assert.equal(btn.getAttribute('aria-pressed'), 'false')
})
