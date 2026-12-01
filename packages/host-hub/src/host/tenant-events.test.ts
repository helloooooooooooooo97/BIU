import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from 'cordis'
import { HubService } from './index.ts'

test('host-hub does not broadcast internal/dispatch events and snapshotFor only exposes tenant-filtered plugins and collections', () => {
  const broadcasts: Array<{ type: string; payload: unknown }> = []
  const ctx = new Context()
  ctx.provide('http')
  ctx.set('http', {
    broadcast: (type: string, payload: unknown) => {
      broadcasts.push({ type, payload })
    },
  } as never)
  ctx.provide('account')
  ctx.set('account', {
    store: {
      canAccessPlugin: (_acct: string, wsId: string, pluginId: string) => wsId === 'ws-a' && pluginId === 'demo',
      pinnedPluginVersion: () => 'v1hash',
    },
  } as never)

  const hub = new HubService(ctx, [
    {
      id: 'demo',
      name: 'Demo',
      layer: 'capability',
      blurb: 'Demo plugin',
      packageName: 'store:demo',
      web: '/api/plugin-store/files/demo/web.js',
      togglable: true,
      enabled: false,
      plugin: { name: 'demo', apply: () => {} },
    },
  ])

  ;(ctx as unknown as { emit: (...args: unknown[]) => void }).emit('internal/dispatch', 'emit', 'session/event', [
    { sessionId: 'sess-secret', text: 'TOP_SECRET' },
  ])
  assert.equal(broadcasts.some((b) => b.type === 'event'), false)

  const wsA = hub.snapshotFor('acc-user', 'ws-a')
  assert.deepEqual(Object.keys(wsA).sort(), ['collections', 'plugins', 'seq'])
  const demoA = wsA.plugins.find((p) => p.id === 'demo')
  assert.ok(demoA)
  assert.equal(demoA.web, '/api/plugin-store/files/demo/web.js?v=v1hash&workspaceId=ws-a')

  const wsB = hub.snapshotFor('acc-user', 'ws-b')
  assert.equal(wsB.plugins.some((p) => p.id === 'demo'), false)
})
