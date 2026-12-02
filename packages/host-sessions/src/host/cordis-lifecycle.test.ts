import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { Context, Service } from 'cordis'
import * as sessionsPlugin from './index.ts'
import { PickService, getPick } from '@biu/core-pick/web'

class FakeSessionStore extends Service {
  saved = new Map<string, unknown>()
  constructor(ctx: Context) {
    super(ctx, 'sessionStore' as never)
  }
  async list() {
    return []
  }
  async load() {
    return null
  }
  async save(record: { id: string }) {
    this.saved.set(record.id, record)
  }
  async remove(id: string) {
    this.saved.delete(id)
  }
}

class FakeAgentsService extends Service {
  busyIds = new Set<string>(['s-busy'])
  inboxMap = new Map<string, number>([['s-busy', 3]])
  constructor(ctx: Context) {
    super(ctx, 'agents' as never)
  }
  isBusy(id: string) {
    return this.busyIds.has(id)
  }
  inboxPending(id: string) {
    return this.inboxMap.get(id) ?? 0
  }
}

class FakeDatabaseService extends Service {
  registered: Array<Record<string, unknown>> = []
  constructor(ctx: Context) {
    super(ctx, 'database' as never)
  }
  register(def: Record<string, unknown>) {
    this.registered.push(def)
  }
}

describe('Cordis 4 P0 lifecycle & reactive inject regressions', () => {
  test('SessionsService reactively observes agents isBusy and inboxPending via ctx.inject', async () => {
    const ctx = new Context()
    const storeFiber = ctx.plugin(FakeSessionStore)
    const dbFiber = ctx.plugin(FakeDatabaseService)
    const sessionsFiber = ctx.plugin(sessionsPlugin)
    await Promise.all([storeFiber, dbFiber, sessionsFiber])

    const agentsFiber = ctx.plugin(FakeAgentsService)
    await agentsFiber

    const db = ctx.get('database') as unknown as FakeDatabaseService
    assert.ok(db.registered[0], 'sessions collection should register on database')

    const sessionsSvc = ctx.get('sessions') as unknown as {
      agents?: { isBusy(id: string): boolean; inboxPending(id: string): number }
    }
    assert.equal(sessionsSvc.agents?.isBusy('s-busy'), true)
    assert.equal(sessionsSvc.agents?.inboxPending('s-busy'), 3)
    assert.equal(sessionsSvc.agents?.isBusy('s-idle'), false)

    // When agents fiber disposes, SessionsService clears its binding cleanly
    await agentsFiber.dispose()
    assert.equal(sessionsSvc.agents, undefined)

    await sessionsFiber.dispose()
    await dbFiber.dispose()
    await storeFiber.dispose()
  })

  test('PickService clears module boundPick reference when Cordis fiber disposes', async () => {
    const ctx = new Context()
    const fiber = ctx.plugin(PickService)
    await fiber
    assert.ok(getPick() instanceof PickService)

    await fiber.dispose()
    assert.equal(getPick(), undefined)
  })
})
