import { describe, expect, it, vi } from 'vitest'
import { runWithFinally } from './async-utils.ts'

describe('runWithFinally', () => {
  it('runs onFinally on resolve and returns task result', async () => {
    const onFinally = vi.fn()
    const res = await runWithFinally(async () => 42, onFinally)
    expect(res).toBe(42)
    expect(onFinally).toHaveBeenCalledTimes(1)
  })

  it('runs onFinally even when task rejects', async () => {
    const onFinally = vi.fn()
    await expect(
      runWithFinally(async () => {
        throw new Error('boom')
      }, onFinally),
    ).rejects.toThrow('boom')
    expect(onFinally).toHaveBeenCalledTimes(1)
  })
})
