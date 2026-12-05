import { act, render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createExternalStore } from './external-store.ts'

describe('createExternalStore', () => {
  it('returns stable immutable snapshots and skips notifications on equal updates', () => {
    const store = createExternalStore({ count: 0, label: 'a' })
    const listener = vi.fn()
    const unsub = store.subscribe(listener)

    const s0 = store.getSnapshot()
    expect(s0).toEqual({ count: 0, label: 'a' })
    expect(store.getVersion()).toBe(0)

    store.set(s0)
    expect(listener).not.toHaveBeenCalled()
    expect(store.getVersion()).toBe(0)

    store.set((prev) => ({ ...prev, count: prev.count + 1 }))
    expect(listener).toHaveBeenCalledTimes(1)
    expect(store.getVersion()).toBe(1)
    expect(store.getSnapshot()).toEqual({ count: 1, label: 'a' })
    expect(store.getSnapshot()).not.toBe(s0)

    unsub()
    store.set({ count: 2, label: 'b' })
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('supports lazy initialization, reset(), and subscriber error isolation', () => {
    let seed = 10
    const store = createExternalStore(() => ({ value: seed }))
    const bad = vi.fn(() => {
      throw new Error('boom')
    })
    const good = vi.fn()
    store.subscribe(bad)
    store.subscribe(good)

    expect(store.getSnapshot()).toEqual({ value: 10 })
    seed = 42
    store.reset()
    expect(bad).toHaveBeenCalledTimes(1)
    expect(good).toHaveBeenCalledTimes(1)
    expect(store.getSnapshot()).toEqual({ value: 42 })
  })

  it('re-renders React components via useSnapshot and selector slices', () => {
    const store = createExternalStore({ a: 1, b: 'x' })
    const aRenders = vi.fn()

    function ViewA() {
      const a = store.useSnapshot((s) => s.a)
      aRenders(a)
      return <span data-testid="val-a">{a}</span>
    }

    const view = render(<ViewA />)
    expect(view.getByTestId('val-a').textContent).toBe('1')
    expect(aRenders).toHaveBeenCalledTimes(1)

    // Updating unrelated slice `b` must not re-render selector for `a`
    act(() => {
      store.set((prev) => ({ ...prev, b: 'y' }))
    })
    expect(aRenders).toHaveBeenCalledTimes(1)

    // Updating `a` triggers re-render
    act(() => {
      store.set((prev) => ({ ...prev, a: 99 }))
    })
    expect(view.getByTestId('val-a').textContent).toBe('99')
    expect(aRenders).toHaveBeenCalledTimes(2)
  })

  it('supports unmemoized derived object/array selectors via useShallow without infinite loops and invokes onSubscribe', () => {
    const onSubscribe = vi.fn()
    const store = createExternalStore({ a: 2, b: 'keep', c: 10 }, { onSubscribe })
    const renders = vi.fn()

    function DerivedView() {
      const derived = store.useSnapshot((s) => ({ a: s.a, doubled: s.a * 2 }))
      renders(derived)
      return <span data-testid="derived">{`${derived.a}:${derived.doubled}`}</span>
    }

    const view = render(<DerivedView />)
    expect(view.getByTestId('derived').textContent).toBe('2:4')
    expect(renders).toHaveBeenCalledTimes(1)
    expect(onSubscribe).toHaveBeenCalledTimes(1)

    // Unrelated update must not re-render derived object selector
    act(() => {
      store.set((prev) => ({ ...prev, b: 'changed' }))
    })
    expect(renders).toHaveBeenCalledTimes(1)

    // Related update re-renders exactly once
    act(() => {
      store.set((prev) => ({ ...prev, a: 5 }))
    })
    expect(view.getByTestId('derived').textContent).toBe('5:10')
    expect(renders).toHaveBeenCalledTimes(2)
  })
})
