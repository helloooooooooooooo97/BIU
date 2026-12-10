import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { Context } from 'cordis'
import { ObservabilityService } from '@biu/host-observability'
import { HUB_CHANGE, HubService } from './index.ts'

describe('host-hub stability & observability hardening', () => {
  test('rejecting realtime.publish does not trigger unhandledRejection and hub gauge tracks plugin lifecycle', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx, { autoInstallFetch: false })

    // Provide a realtime service whose publish rejects
    ctx.provide('realtime' as never)
    ctx.set('realtime' as never, {
      isDistributed: true,
      async publish() {
        throw new Error('simulated redis publish disconnect')
      },
      subscribe() {
        return () => {}
      },
    } as never)

    let unhandled: unknown = null
    const onUnhandled = (reason: unknown) => {
      unhandled = reason
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      const hub = new HubService(ctx, [])
      await hub.adopt({
        id: 'store-demo',
        name: 'Store Demo',
        layer: 'capability',
        blurb: 'test',
        packageName: 'store:demo',
        togglable: true,
        enabled: true,
        plugin: {
          name: 'store-demo',
          apply() {},
        },
      })

      // Trigger debounced snapshot broadcast path (40ms) with failing realtime.publish
      ctx.emit(HUB_CHANGE)
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(unhandled, null)

      const prom1 = await obs.renderPrometheusMetrics()
      assert.match(prom1, /biu_hub_plugins\s+1/)
      assert.match(prom1, /biu_hub_activePlugins\s+1/)
      assert.match(prom1, /biu_hub_failedPlugins\s+0/)

      await hub.markPluginFailed('store-demo', 'crashed in test')
      const prom2 = await obs.renderPrometheusMetrics()
      assert.match(prom2, /biu_hub_failedPlugins\s+1/)
      assert.match(prom2, /biu_hub_activePlugins\s+0/)

      await hub.drop('store-demo')
      const prom3 = await obs.renderPrometheusMetrics()
      assert.match(prom3, /biu_hub_plugins\s+0/)
    } finally {
      process.off('unhandledRejection', onUnhandled)
      await ctx.fiber.dispose()
    }
  })
})
