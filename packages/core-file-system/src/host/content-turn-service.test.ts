import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithSession } from '@biu/host-sessions/scope'
import { ContentTurnService } from './content-turn-service.ts'

test('parallel recordEdit of five 你好 pages publishes every file', async () => {
  const published: Array<Array<{ path: string }>> = []
  const sessions = {
    peek: () => ({ events: [{ type: 'turn/start', turn: 1 }] }),
    append: async (_id: string, body: { files?: Array<{ path: string }> }) => {
      await new Promise((resolve) => setTimeout(resolve, 8))
      if (body.files) published.push(body.files)
    },
  }
  const ctx = new Context()
  const service = new ContentTurnService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const serviceCtx = (service as unknown as { ctx: Context }).ctx
  const get = serviceCtx.get.bind(serviceCtx)
  serviceCtx.get = ((name: string) => (name === 'sessions' ? sessions : get(name))) as typeof serviceCtx.get
  try {
    await runWithSession('sess-hello', async () => {
      await Promise.all([1, 2, 3, 4, 5].map((n) => service.recordEdit(`/pages/p${n}`, '', '你好', '你好')))
    })
    const last = published.at(-1)?.map((file) => file.path) ?? []
    assert.deepEqual(last.sort(), ['/pages/p1', '/pages/p2', '/pages/p3', '/pages/p4', '/pages/p5'])
    assert.equal((await service.summariesAsync('sess-hello', 1)).length, 5)
  } finally {
    service.store.dispose()
  }
})

test('publishChain is sharded per session so a slow session does not block other sessions', async () => {
  const completionOrder: string[] = []
  let releaseSlow = () => {}
  const sessions = {
    peek: () => ({ events: [{ type: 'turn/start', turn: 1 }] }),
    append: async (id: string) => {
      if (id === 'sess-slow') {
        await new Promise<void>((resolve) => {
          releaseSlow = resolve
        })
      }
      completionOrder.push(id)
    },
  }
  const ctx = new Context()
  const service = new ContentTurnService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const serviceCtx = (service as unknown as { ctx: Context }).ctx
  const get = serviceCtx.get.bind(serviceCtx)
  serviceCtx.get = ((name: string) => (name === 'sessions' ? sessions : get(name))) as typeof serviceCtx.get
  try {
    const slowPromise = runWithSession('sess-slow', () => service.recordEdit('/pages/slow', 'a', 'b', 'Slow'))
    await runWithSession('sess-fast', () => service.recordEdit('/pages/fast', 'x', 'y', 'Fast'))
    assert.deepEqual(completionOrder, ['sess-fast'])

    releaseSlow()
    await slowPromise
    assert.deepEqual(completionOrder, ['sess-fast', 'sess-slow'])
  } finally {
    service.store.dispose()
  }
})
