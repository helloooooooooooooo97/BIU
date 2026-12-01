// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import { CordisProvider } from '@biu/web-slots'
import {
  ShareButton,
  ShellDataService,
  registerShellDataBridge,
  type ShellShareButtonProps,
} from './data-bridge.ts'

afterEach(() => {
  cleanup()
})

test('ShellDataService isolates bridge implementations per Cordis Context and rolls back on Fiber dispose', async () => {
  const ctxA = new Context()
  const ctxB = new Context()

  const shellA = ctxA.plugin((c) => {
    new ShellDataService(c)
  })
  const shellB = ctxB.plugin((c) => {
    new ShellDataService(c)
  })
  await shellA
  await shellB

  const ButtonA = ({ target }: ShellShareButtonProps) => <button data-testid="btn-a">A:{target?.title}</button>
  const ButtonB = ({ target }: ShellShareButtonProps) => <button data-testid="btn-b">B:{target?.title}</button>

  const pluginA = ctxA.plugin((c) => {
    registerShellDataBridge({ ShareButton: ButtonA, overlayDataRoute: () => '/data-a' }, c)
  })
  const pluginB = ctxB.plugin((c) => {
    registerShellDataBridge({ ShareButton: ButtonB, overlayDataRoute: () => '/data-b' }, c)
  })
  await pluginA
  await pluginB

  const target = { kind: 'record' as const, collection: '/pages', recordId: 'p1', title: '文档' }
  render(
    <>
      <CordisProvider ctx={ctxA}>
        <ShareButton target={target} />
      </CordisProvider>
      <CordisProvider ctx={ctxB}>
        <ShareButton target={target} />
      </CordisProvider>
    </>,
  )

  assert.equal(screen.getByTestId('btn-a').textContent, 'A:文档')
  assert.equal(screen.getByTestId('btn-b').textContent, 'B:文档')
  assert.equal(ctxA.shellData.current.overlayDataRoute(), '/data-a')
  assert.equal(ctxB.shellData.current.overlayDataRoute(), '/data-b')

  // Disposing pluginA automatically reverts ctxA's overrides without affecting ctxB
  await pluginA.dispose()
  assert.equal(ctxA.shellData.current.overlayDataRoute(), '/database')
  assert.equal(ctxB.shellData.current.overlayDataRoute(), '/data-b')

  await pluginB.dispose()
  await shellA.dispose()
  await shellB.dispose()
})

test('registerShellDataBridge(partial, ctx) binds reactively even when registered before ShellDataService mounts', async () => {
  const ctx = new Context()
  // Provider plugin registers before web-app-shell creates ShellDataService
  const providerFiber = ctx.plugin((c) => {
    registerShellDataBridge({ overlayDataRoute: () => '/late-bound' }, c)
  })
  await providerFiber

  const shellFiber = ctx.plugin((c) => {
    new ShellDataService(c)
  })
  await shellFiber
  await Promise.resolve()

  assert.equal(ctx.shellData.current.overlayDataRoute(), '/late-bound')

  await providerFiber.dispose()
  assert.equal(ctx.shellData.current.overlayDataRoute(), '/database')
  await shellFiber.dispose()
})
