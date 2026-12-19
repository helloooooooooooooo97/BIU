import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context, Service } from 'cordis'
import * as tools from '@biu/host-tools'
import * as mascot from './easter-egg.ts'

class FakeHttp extends Service {
  broadcasts: Array<{ type: string; payload: unknown }> = []

  constructor(ctx: Context) {
    super(ctx, 'http')
  }

  broadcast(type: string, payload: unknown) {
    this.broadcasts.push({ type, payload })
  }
}

class FakeRealtime extends Service {
  published: Array<{ channel: string; payload: unknown }> = []

  constructor(ctx: Context) {
    super(ctx, 'realtime' as never)
  }

  publish(channel: string, payload: unknown) {
    this.published.push({ channel, payload })
  }
}

test('cap-mascot-easter-egg activates without http and falls back to realtime broadcast', async () => {
  assert.ok(!mascot.inject.includes('http' as never))
  const ctx = new Context()
  const realtime = new FakeRealtime(ctx)
  await ctx.plugin(tools)
  await ctx.plugin(mascot)

  const res = await ctx.tools.invoke('mascot_dance', { durationMs: 3000, shape: 'biu' })
  assert.deepEqual(res, {
    ok: true,
    durationMs: 3000,
    formation: 'biu',
    message: '已让所有 mascot 开始跳舞，持续 3000ms，队形：biu。',
  })
  assert.equal(realtime.published.length, 1)
  assert.equal(realtime.published[0]?.channel, 'biu:ws:broadcast')
  assert.deepEqual(realtime.published[0]?.payload, {
    type: 'mascot',
    payload: { action: 'dance', durationMs: 3000, shape: 'biu' },
  })
})

test('cap-mascot-easter-egg uses http.broadcast when http is mounted', async () => {
  const ctx = new Context()
  const http = new FakeHttp(ctx)
  const realtime = new FakeRealtime(ctx)
  await ctx.plugin(tools)
  await ctx.plugin(mascot)

  await ctx.tools.invoke('mascot_dance', { durationMs: 5000, shape: 'heart' })
  assert.equal(http.broadcasts.length, 1)
  assert.deepEqual(http.broadcasts[0], {
    type: 'mascot',
    payload: { action: 'dance', durationMs: 5000, shape: 'heart' },
  })
  assert.equal(realtime.published.length, 0)
})

test('mascot_dance clamps durationMs to [1500, 60000] and defaults invalid inputs to 8000', async () => {
  assert.equal(mascot.MASCOT_DANCE_MIN_MS, 1500)
  assert.equal(mascot.MASCOT_DANCE_MAX_MS, 60_000)
  assert.equal(mascot.MASCOT_DANCE_DEFAULT_MS, 8000)
  assert.equal(mascot.clampMascotDanceDurationMs(undefined), 8000)
  assert.equal(mascot.clampMascotDanceDurationMs(Number.NaN), 8000)
  assert.equal(mascot.clampMascotDanceDurationMs(Number.POSITIVE_INFINITY), 8000)

  const ctx = new Context()
  const http = new FakeHttp(ctx)
  await ctx.plugin(tools)
  await ctx.plugin(mascot)

  const cases: Array<{ input: Record<string, unknown>; expectedMs: number }> = [
    { input: {}, expectedMs: 8000 },
    { input: { durationMs: -500 }, expectedMs: 1500 },
    { input: { durationMs: 0 }, expectedMs: 1500 },
    { input: { durationMs: 500 }, expectedMs: 1500 },
    { input: { durationMs: 1499 }, expectedMs: 1500 },
    { input: { durationMs: 1500 }, expectedMs: 1500 },
    { input: { durationMs: 2500 }, expectedMs: 2500 },
    { input: { durationMs: 60_000 }, expectedMs: 60_000 },
    { input: { durationMs: 60_001 }, expectedMs: 60_000 },
    { input: { durationMs: 120_000 }, expectedMs: 60_000 },
  ]

  for (const { input, expectedMs } of cases) {
    http.broadcasts.length = 0
    const res = await ctx.tools.invoke('mascot_dance', input)
    assert.deepEqual(res, {
      ok: true,
      durationMs: expectedMs,
      formation: 'circle',
      message: `已让所有 mascot 开始跳舞，持续 ${expectedMs}ms，队形：circle。`,
    })
    assert.deepEqual(http.broadcasts[0], {
      type: 'mascot',
      payload: { action: 'dance', durationMs: expectedMs, shape: 'circle' },
    })
  }
})
