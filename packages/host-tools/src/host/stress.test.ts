import { describe, expect, test } from 'vitest'
import { Context } from 'cordis'
import { ObservabilityService } from '@biu/host-observability'
import * as tools from './index.ts'
import * as approvals from './approvals/index.ts'

describe('host-tools & approvals stress/security', () => {
  test('rejects prototype-chain keys (toString, constructor, valueOf) under additionalProperties: false', async () => {
    const ctx = new Context()
    await ctx.plugin(tools)
    ctx.tools.register({
      name: 'strict_tool',
      description: 'strict schema',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          nested: {
            type: 'object',
            additionalProperties: false,
            properties: { ok: { type: 'boolean' } },
          },
        },
        required: ['name'],
      },
      execute: (args) => args,
    })

    await expect(
      ctx.tools.invoke('strict_tool', { name: 'a', toString: 'evil' }),
    ).rejects.toThrow(/unknown argument/i)

    await expect(
      ctx.tools.invoke('strict_tool', { name: 'a', constructor: 'evil' }),
    ).rejects.toThrow(/unknown argument/i)

    await expect(
      ctx.tools.invoke('strict_tool', { name: 'a', nested: { ok: true, valueOf: 123 } }),
    ).rejects.toThrow(/unknown argument/i)
  })

  test('guards against deeply nested schemas/arguments stack overflow', async () => {
    const ctx = new Context()
    await ctx.plugin(tools)
    const recursiveSchema: Record<string, unknown> = { type: 'object', properties: {} }
    let cur = recursiveSchema
    for (let i = 0; i < 45; i++) {
      const next: Record<string, unknown> = { type: 'object', properties: {} }
      ;(cur.properties as Record<string, unknown>).child = next
      cur = next
    }
    ctx.tools.register({
      name: 'deep_tool',
      description: 'deep',
      parameters: recursiveSchema,
      execute: () => 'ok',
    })
    const deepArgs: Record<string, unknown> = {}
    let argCur = deepArgs
    for (let i = 0; i < 45; i++) {
      const next: Record<string, unknown> = {}
      argCur.child = next
      argCur = next
    }
    await expect(ctx.tools.invoke('deep_tool', deepArgs)).rejects.toThrow(/max nesting depth/i)
  })

  test('approvals exposes pending gauge and cleans up all pending approvals & timers on abort/dispose', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    await ctx.plugin(tools)
    const fork = await ctx.plugin(approvals)
    ctx.approvals.mode = 'hold'
    ctx.approvals.holdTimeoutMs = 30_000

    ctx.tools.register({
      name: 'bash',
      description: 'shell',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      execute: () => 'ran',
    })

    const ac = new AbortController()
    const p1 = ctx.tools.invoke('bash', { command: 'echo 1' }, ac.signal).catch((e) => String(e))
    const p2 = ctx.tools.invoke('bash', { command: 'echo 2' }).catch((e) => String(e))
    await new Promise((r) => setTimeout(r, 20))

    expect(ctx.approvals.list()).toHaveLength(2)
    const prom = await obs.renderPrometheusMetrics()
    expect(prom).toContain('approvals')

    ac.abort()
    expect(await p1).toMatch(/cancelled/i)
    expect(ctx.approvals.list()).toHaveLength(1)

    const svc = ctx.approvals
    await fork.dispose()
    expect(await p2).toMatch(/denied/i)
    expect(svc.list()).toHaveLength(0)
  })
})
