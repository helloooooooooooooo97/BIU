/** @vitest-environment jsdom */
import { createElement } from 'react'
import { useLocation } from 'react-router-dom'
import { cleanup, render, screen } from '@testing-library/react'
import { Context } from 'cordis'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import * as slots from './index.ts'
import * as appModules from './app-modules.ts'
import { renderRoot } from './react-host-renderer.tsx'

afterEach(() => {
  cleanup()
  window.history.replaceState(null, '', '/')
})

test('unknown paths stay on their URL without bouncing to home before plugins register', async () => {
  window.history.replaceState(null, '', '/unregistered-plugin/item-42?tab=details')
  const ctx = new Context()
  await ctx.plugin(slots)
  await ctx.plugin(appModules)

  let mountCount = 0
  function InspectRouteShell() {
    const loc = useLocation()
    mountCount += 1
    return createElement('div', { 'data-testid': 'kept-route' }, `${loc.pathname}${loc.search}`)
  }
  ctx.slots.fill('root', InspectRouteShell)

  render(createElement('div', null, renderRoot(ctx.slots, ctx.appModules, ctx)))

  assert.equal(screen.getByTestId('kept-route').textContent, '/unregistered-plugin/item-42?tab=details')
  assert.equal(window.location.pathname, '/unregistered-plugin/item-42')
  assert.equal(window.location.search, '?tab=details')
  assert.equal(mountCount, 1)
})
