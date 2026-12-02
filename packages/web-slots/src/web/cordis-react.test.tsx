// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import { Context, Service } from 'cordis'
import {
  CordisProvider,
  useCordisContext,
  useCordisEvent,
  useCordisService,
  useOptionalCordisContext,
} from './cordis-react.tsx'
import { SlotsService } from './service.ts'
import { useSlotEntries } from './use-slots.ts'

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

test('useCordisEvent subscribes scoped to Context, uses latest callback, and unsubscribes on unmount', async () => {
  const ctxA = new Context()
  const ctxB = new Context()
  const seen: string[] = []

  function Listener({ prefix }: { prefix: string }) {
    useCordisEvent<[string]>('demo/ping', (msg) => {
      seen.push(`${prefix}:${msg}`)
    })
    return null
  }

  const view = render(
    <CordisProvider ctx={ctxA}>
      <Listener prefix="v1" />
    </CordisProvider>,
  )

  ;(ctxA as unknown as { emit: (e: string, ...a: unknown[]) => void }).emit('demo/ping', 'hello')
  ;(ctxB as unknown as { emit: (e: string, ...a: unknown[]) => void }).emit('demo/ping', 'ignored')
  assert.deepEqual(seen, ['v1:hello'])

  // Updating callback prop updates ref without losing subscription
  view.rerender(
    <CordisProvider ctx={ctxA}>
      <Listener prefix="v2" />
    </CordisProvider>,
  )
  ;(ctxA as unknown as { emit: (e: string, ...a: unknown[]) => void }).emit('demo/ping', 'world')
  assert.deepEqual(seen, ['v1:hello', 'v2:world'])

  view.unmount()
  ;(ctxA as unknown as { emit: (e: string, ...a: unknown[]) => void }).emit('demo/ping', 'after-unmount')
  assert.deepEqual(seen, ['v1:hello', 'v2:world'])

  await ctxA.fiber.dispose()
  await ctxB.fiber.dispose()
})

test('useSlotEntries keeps a stable subscribe function across parent re-renders', async () => {
  const ctx = new Context()
  const slots = new SlotsService(ctx)
  let subscribeCalls = 0
  const origSubscribe = slots.subscribe.bind(slots)
  slots.subscribe = ((...args: Parameters<SlotsService['subscribe']>) => {
    subscribeCalls += 1
    return origSubscribe(...args)
  }) as SlotsService['subscribe']

  function Probe({ tick }: { tick: number }) {
    const entries = useSlotEntries(slots, 'test-slot')
    return <span data-testid="probe">{`${tick}:${entries.length}`}</span>
  }

  const view = render(<Probe tick={1} />)
  assert.equal(subscribeCalls, 1)
  view.rerender(<Probe tick={2} />)
  view.rerender(<Probe tick={3} />)
  // Memoized subscribe must NOT re-subscribe on unrelated re-renders
  assert.equal(subscribeCalls, 1)

  await ctx.fiber.dispose()
})
