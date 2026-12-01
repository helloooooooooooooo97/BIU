import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import { HubService } from './index.ts'

const originalOnline = process.env.BIU_ONLINE

afterEach(() => {
  if (originalOnline === undefined) delete process.env.BIU_ONLINE
  else process.env.BIU_ONLINE = originalOnline
})

test('host-hub strips global debug events from snapshotFor for non-super-admins in cloud RBAC mode', () => {
  process.env.BIU_ONLINE = '1'
  const ctx = new Context()
  ctx.provide('http')
  ctx.set('http', {
    broadcast: () => {},
    listRoutes: () => [],
  } as never)
  ctx.provide('tools')
  ctx.set('tools', { names: () => [] } as never)
  ctx.provide('account')
  ctx.set('account', {
    store: {
      isSuperAdmin: (id: string) => id === 'acc-super',
      canAccessPlugin: () => true,
    },
  } as never)

  const hub = new HubService(ctx, [])
  // Emit a cross-tenant event into the global Cordis dispatch bus
  ;(ctx as unknown as { emit: (...args: unknown[]) => void }).emit('internal/dispatch', 'emit', 'session/event', [
    { sessionId: 'sess-secret', text: 'TOP_SECRET' },
  ])

  assert.ok(hub.listEvents().length >= 1, 'event should be recorded internally')

  const regularSnapshot = hub.snapshotFor('acc-user', 'ws-a')
  assert.deepEqual(regularSnapshot.events, [])

  const superSnapshot = hub.snapshotFor('acc-super', 'ws-a')
  assert.ok(superSnapshot.events.length >= 1)
})

test('host-hub bounds large dispatch payloads and avoids broadcasting redundant or non-superadmin events', async () => {
  process.env.BIU_ONLINE = '1'
  const { runWithAccount, runWithRequestWorkspace } = await import('@biu/host-plugin-loader/data-dir')
  const ctx = new Context()
  const broadcasted: Array<{ type: string; payload: unknown }> = []
  ctx.provide('http')
  ctx.set('http', {
    broadcast: (type: string, payload: unknown) => {
      broadcasted.push({ type, payload })
    },
    listRoutes: () => [],
  } as never)
  ctx.provide('tools')
  ctx.set('tools', { names: () => [] } as never)
  ctx.provide('account')
  ctx.set('account', {
    store: {
      isSuperAdmin: (id: string) => id === 'acc-super',
      canAccessPlugin: () => true,
    },
  } as never)

  const hub = new HubService(ctx, [])
  const huge = 'Z'.repeat(50_000)

  runWithAccount('acc-user', () =>
    runWithRequestWorkspace('ws-a', () => {
      ;(ctx as unknown as { emit: (...a: unknown[]) => void }).emit('internal/dispatch', 'emit', 'tools/post-execute', [
        { name: 'fs_read', detail: huge },
      ])
      ;(ctx as unknown as { emit: (...a: unknown[]) => void }).emit('internal/dispatch', 'emit', 'custom/debug', [
        { note: huge },
      ])
    }),
  )
  assert.equal(broadcasted.length, 0, 'non-superadmin and redundant events must not be broadcast over WS')

  const recorded = hub.listEvents()
  const serializedRecorded = JSON.stringify(recorded)
  assert.ok(serializedRecorded.length < 2000, 'recorded hub events must truncate huge string payloads')

  runWithAccount('acc-super', () =>
    runWithRequestWorkspace('ws-a', () => {
      ;(ctx as unknown as { emit: (...a: unknown[]) => void }).emit('internal/dispatch', 'emit', 'custom/debug', [
        { note: 'ok' },
      ])
    }),
  )
  assert.equal(broadcasted.length, 1, 'superadmin still receives non-redundant debug events')
})
