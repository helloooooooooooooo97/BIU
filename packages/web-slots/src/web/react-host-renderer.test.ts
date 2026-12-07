/** @vitest-environment jsdom */
import { createElement } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { Context } from 'cordis'
import * as slots from './index.ts'
import * as appModules from './app-modules.ts'
import * as snapshot from '@biu/web-app-shell/snapshot'
import * as sessionView from '@biu/web-session-view'
import * as projectView from '@biu/web-slots/project-view'
import * as shell from '@biu/web-app-shell'
import { renderRoot } from './react-host-renderer.tsx'

afterEach(() => {
  cleanup()
})

test('shell renderer keeps the auth boundary through SlotOutlet', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  await ctx.plugin(appModules)
  await ctx.plugin(sessionView)
  await ctx.plugin(projectView)
  await ctx.plugin(snapshot)
  await ctx.plugin(shell)
  const html = renderToStaticMarkup(renderRoot(ctx.slots, ctx.appModules))
  assert.doesNotMatch(html, /Activity bar/)
  assert.match(html, /data-testid="auth-gate"/)
})

test('renderRoot delegates root rendering to SlotOutlet and reacts to late root slot fills', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  await ctx.plugin(appModules)

  const view = render(createElement('div', null, renderRoot(ctx.slots, ctx.appModules, ctx)))
  assert.equal(view.container.querySelector('[data-testid="late-root"]'), null)

  let disposeRoot: (() => void) | undefined
  act(() => {
    const handle = ctx.slots.fill('root', () => createElement('div', { 'data-testid': 'late-root' }, 'mounted'))
    disposeRoot = () => {
      void handle()
    }
  })
  assert.equal(screen.getByTestId('late-root').textContent, 'mounted')

  act(() => {
    disposeRoot?.()
  })
  assert.equal(view.container.querySelector('[data-testid="late-root"]'), null)
})
