import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context, Service } from 'cordis'
import { listActiveServices } from './index.ts'

class AlphaService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'alphaSvc' as never)
  }
}

class BetaService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'betaSvc' as never)
  }
}

test('listActiveServices discovers registered Cordis services dynamically and updates on dispose', async () => {
  const ctx = new Context()
  assert.deepEqual(listActiveServices(ctx), [])

  const f1 = ctx.plugin((c) => {
    new AlphaService(c)
  })
  const f2 = ctx.plugin((c) => {
    new BetaService(c)
  })
  await f1
  await f2
  assert.deepEqual(listActiveServices(ctx), ['alphaSvc', 'betaSvc'])

  await f1.dispose()
  assert.deepEqual(listActiveServices(ctx), ['betaSvc'])

  await f2.dispose()
  assert.deepEqual(listActiveServices(ctx), [])
})
