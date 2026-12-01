// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import { Context, Service } from 'cordis'
import {
  CordisProvider,
  useCordisContext,
  useCordisService,
  useOptionalCordisContext,
} from './cordis-react.tsx'

afterEach(() => {
  cleanup()
})

class DemoService extends Service {
  constructor(
    ctx: Context,
    public readonly label: string,
  ) {
    super(ctx, 'demo' as never)
  }
}

test('useCordisService reacts to service mount and dispose and isolates multiple Contexts', async () => {
  const ctxA = new Context()
  const ctxB = new Context()
  await ctxA.plugin((ctx) => {
    new DemoService(ctx, 'A')
  })

  function Reader({ id }: { id: string }) {
    const svc = useCordisService<DemoService>('demo')
    return <span data-testid={id}>{svc?.label ?? 'none'}</span>
  }

  const view = render(
    <div>
      <CordisProvider ctx={ctxA}>
        <Reader id="a" />
      </CordisProvider>
      <CordisProvider ctx={ctxB}>
        <Reader id="b" />
      </CordisProvider>
    </div>,
  )

  assert.equal(view.getByTestId('a').textContent, 'A')
  assert.equal(view.getByTestId('b').textContent, 'none')

  let fiberB!: ReturnType<Context['plugin']>
  await act(async () => {
    fiberB = ctxB.plugin((ctx) => {
      new DemoService(ctx, 'B')
    })
    await fiberB
  })
  assert.equal(view.getByTestId('a').textContent, 'A')
  assert.equal(view.getByTestId('b').textContent, 'B')

  await act(async () => {
    await fiberB.dispose()
  })
  assert.equal(view.getByTestId('a').textContent, 'A')
  assert.equal(view.getByTestId('b').textContent, 'none')

  await ctxA.fiber.dispose()
  await ctxB.fiber.dispose()
})

test('useOptionalCordisContext returns null outside provider while useCordisContext throws', () => {
  function OptionalProbe() {
    const ctx = useOptionalCordisContext()
    return <span data-testid="opt">{ctx ? 'yes' : 'no'}</span>
  }
  const view = render(<OptionalProbe />)
  assert.equal(view.getByTestId('opt').textContent, 'no')

  function StrictProbe() {
    useCordisContext()
    return null
  }
  assert.throws(() => render(<StrictProbe />), /CordisProvider/)
})
