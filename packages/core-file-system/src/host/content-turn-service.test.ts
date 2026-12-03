import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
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
  const service = new ContentTurnService(ctx).open(':memory:')
  const serviceCtx = (service as unknown as { ctx: Context }).ctx
  const get = serviceCtx.get.bind(serviceCtx)
  serviceCtx.get = ((name: string) => (name === 'sessions' ? sessions : get(name))) as typeof serviceCtx.get
  await runWithSession('sess-hello', async () => {
    await Promise.all([1, 2, 3, 4, 5].map((n) => service.recordEdit(`/pages/p${n}`, '', '你好', '你好')))
  })
  const last = published.at(-1)?.map((file) => file.path) ?? []
  assert.deepEqual(last.sort(), ['/pages/p1', '/pages/p2', '/pages/p3', '/pages/p4', '/pages/p5'])
  assert.equal(service.summaries('sess-hello', 1).length, 5)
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
  const service = new ContentTurnService(ctx).open(':memory:')
  const serviceCtx = (service as unknown as { ctx: Context }).ctx
  const get = serviceCtx.get.bind(serviceCtx)
  serviceCtx.get = ((name: string) => (name === 'sessions' ? sessions : get(name))) as typeof serviceCtx.get

  const slowPromise = runWithSession('sess-slow', () => service.recordEdit('/pages/slow', 'a', 'b', 'Slow'))
  // Fast session must complete even while sess-slow is blocked in sessions.append
  await runWithSession('sess-fast', () => service.recordEdit('/pages/fast', 'x', 'y', 'Fast'))
  assert.deepEqual(completionOrder, ['sess-fast'])

  releaseSlow()
  await slowPromise
  assert.deepEqual(completionOrder, ['sess-fast', 'sess-slow'])
})

test('ContentTurnService.open upgrades legacy content-turns.json path to sibling biu.sqlite with auto-import', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { openAndMigrateBiu } = await import('@biu/host-plugin-loader/data-dir')

  const dir = mkdtempSync(join(tmpdir(), 'biu-cts-upgrade-'))
  const sqliteFile = join(dir, 'biu.sqlite')
  const legacyFile = join(dir, 'content-turns.json')
  try {
    // Seed sibling biu.sqlite and legacy content-turns.json (mirrors host workspace layout)
    const seedDb = openAndMigrateBiu(sqliteFile, { foreignKeys: false })
    seedDb.close()
    writeFileSync(
      legacyFile,
      JSON.stringify({
        sessions: {
          'sess-upgrade': {
            '1': {
              files: {
                '/pages/a': { path: '/pages/a', title: 'A', before: 'old\n', after: 'new\n' },
              },
              ops: [],
            },
          },
        },
      }),
      'utf8',
    )

    const ctx = new Context()
    const service = new ContentTurnService(ctx).open(legacyFile)
    assert.equal(service.snapshot('sess-upgrade', 1, '/pages/a')?.after, 'new\n')

    // Confirm row lives in biu.sqlite
    const verifyDb = openAndMigrateBiu(sqliteFile, { foreignKeys: false })
    const row = verifyDb
      .prepare('SELECT session_id, target_path FROM content_turns WHERE session_id = ?')
      .get('sess-upgrade') as { session_id: string; target_path: string } | undefined
    assert.deepEqual({ ...row }, { session_id: 'sess-upgrade', target_path: '/pages/a' })
    verifyDb.close()
    service.store.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
