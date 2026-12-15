import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import {
  ContentTurnStore,
  MAX_CONTENT_TURN_SESSIONS,
  MAX_CONTENT_TURNS_PER_SESSION,
} from './content-turn-store.ts'

test('content turn store keeps first before and latest after', async () => {
  const store = new ContentTurnStore(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  try {
    await store.recordAsync({ sessionId: 's1', turn: 1, path: '/pages/p1', title: '首页', before: 'old\n', after: 'old\nmid\n' })
    await store.recordAsync({ sessionId: 's1', turn: 1, path: '/pages/p1', title: '首页', before: 'old\nmid\n', after: 'old\nmid\nend\n' })
    const sum = await store.summariesAsync('s1', 1)
    assert.equal(sum.length, 1)
    assert.equal(sum[0]?.added, 2)
    assert.equal(sum[0]?.removed, 0)
  } finally {
    store.dispose()
  }
})

test('five pages that all write 你好 still produce five summary rows', async () => {
  const store = new ContentTurnStore(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  try {
    for (const id of ['p1', 'p2', 'p3', 'p4', 'p5']) {
      await store.recordAsync({ sessionId: 's1', turn: 2, path: `/pages/${id}`, title: '你好', before: '', after: '你好' })
    }
    const sum = await store.summariesAsync('s1', 2)
    assert.equal(sum.length, 5)
    assert.deepEqual(
      sum.map((row) => row.path),
      ['/pages/p1', '/pages/p2', '/pages/p3', '/pages/p4', '/pages/p5'],
    )
    for (const row of sum) {
      assert.equal(row.title, '你好')
      assert.equal(row.added, 1)
      assert.equal(row.removed, 1)
    }
  } finally {
    store.dispose()
  }
})

test('trailing newline counts as a line, not extra characters', async () => {
  const store = new ContentTurnStore(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  try {
    await store.recordAsync({ sessionId: 's1', turn: 4, path: '/pages/p', title: '你好', before: '', after: '你好\n' })
    const sum = await store.summariesAsync('s1', 4)
    assert.equal(sum[0]?.added, 1)
    assert.equal(sum[0]?.removed, 0)
  } finally {
    store.dispose()
  }
})

test('snapshot returns before/after without putting them on summaries', async () => {
  const store = new ContentTurnStore(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  try {
    await store.recordAsync({ sessionId: 's1', turn: 5, path: '/pages/p', title: '你好', before: '旧\n', after: '你好\n' })
    const snap = await store.snapshotAsync('s1', 5, '/pages/p')
    assert.equal(snap?.before, '旧\n')
    assert.equal(snap?.after, '你好\n')
    assert.equal((await store.summariesAsync('s1', 5))[0]?.added, 1)
  } finally {
    store.dispose()
  }
})

test('summaries count lines and omit create ops', async () => {
  const store = new ContentTurnStore(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  try {
    await store.recordOpAsync('s1', 3, { op: 'create', path: '/pages/a', title: '你好' })
    await store.recordOpAsync('s1', 3, { op: 'create', path: '/pages/b', title: '你好' })
    await store.recordAsync({ sessionId: 's1', turn: 3, path: '/pages/a', title: '你好', before: '', after: '你好' })
    const sum = await store.summariesAsync('s1', 3)
    assert.equal(sum.length, 1)
    assert.equal(sum[0]?.path, '/pages/a')
    assert.equal(sum[0]?.added, 1)
    assert.equal(sum[0]?.removed, 1)
    assert.equal(sum.filter((row) => row.kind === 'create').length, 0)
  } finally {
    store.dispose()
  }
})

test('ContentTurnStore retains 200+ concurrent user sessions and persists across SQLite reopen', async () => {
  assert.ok(MAX_CONTENT_TURN_SESSIONS >= 256)
  const dir = mkdtempSync(join(tmpdir(), 'biu-content-turns-'))
  const file = join(dir, 'biu.sqlite')
  try {
    const store = new ContentTurnStore(new SqliteAsyncDriver({ path: file }), { ownsDriver: true })
    for (let i = 0; i < 220; i += 1) {
      await store.recordAsync({
        sessionId: `sess-${i}`,
        turn: 1,
        path: `/pages/p-${i}`,
        title: `Page ${i}`,
        before: 'a\n',
        after: `a\nline-${i}\n`,
      })
    }
    assert.equal((await store.snapshotAsync('sess-0', 1, '/pages/p-0'))?.after, 'a\nline-0\n')
    assert.equal((await store.snapshotAsync('sess-219', 1, '/pages/p-219'))?.after, 'a\nline-219\n')
    store.dispose()

    const reopened = new ContentTurnStore(new SqliteAsyncDriver({ path: file }), { ownsDriver: true })
    assert.equal((await reopened.snapshotAsync('sess-0', 1, '/pages/p-0'))?.after, 'a\nline-0\n')
    assert.equal((await reopened.snapshotAsync('sess-219', 1, '/pages/p-219'))?.after, 'a\nline-219\n')
    reopened.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ContentTurnStore enforces per-session 32-turn cap and bounded retention via SqliteAsyncDriver', async () => {
  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  const store = new ContentTurnStore().setSqlDriver(driver)

  for (let i = 0; i < 250; i += 1) {
    await store.recordAsync({
      sessionId: `user-sess-${i}`,
      turn: 1,
      path: `/pages/doc-${i}`,
      title: `Doc ${i}`,
      before: 'v1\n',
      after: `v1\nv2-${i}\n`,
    })
  }
  assert.equal((await store.snapshotAsync('user-sess-0', 1, '/pages/doc-0'))?.after, 'v1\nv2-0\n')
  assert.equal((await store.snapshotAsync('user-sess-125', 1, '/pages/doc-125'))?.after, 'v1\nv2-125\n')
  assert.equal((await store.snapshotAsync('user-sess-249', 1, '/pages/doc-249'))?.after, 'v1\nv2-249\n')

  for (let t = 1; t <= MAX_CONTENT_TURNS_PER_SESSION + 5; t += 1) {
    await store.recordAsync({
      sessionId: 'heavy-session',
      turn: t,
      path: '/pages/heavy',
      title: 'Heavy',
      before: `t${t - 1}\n`,
      after: `t${t}\n`,
    })
  }
  assert.equal(await store.snapshotAsync('heavy-session', 1, '/pages/heavy'), null)
  assert.equal(await store.snapshotAsync('heavy-session', 5, '/pages/heavy'), null)
  assert.equal((await store.snapshotAsync('heavy-session', 6, '/pages/heavy'))?.after, 't6\n')
  assert.equal(
    (await store.snapshotAsync('heavy-session', MAX_CONTENT_TURNS_PER_SESSION + 5, '/pages/heavy'))?.after,
    `t${MAX_CONTENT_TURNS_PER_SESSION + 5}\n`,
  )

  const boundedStore = new ContentTurnStore().setSqlDriver(driver, { maxRows: 100, maxAgeMs: 60_000 })
  const removed = await boundedStore.pruneRetentionAsync()
  assert.ok(removed > 0)
  const remaining = await driver.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM content_turns')
  assert.equal(Number(remaining?.cnt ?? 0), 100)

  // Disposing non-owned injected driver does not close caller's SqliteAsyncDriver
  boundedStore.dispose()
  store.dispose()
  const stillOpen = await driver.queryOne<{ ok: number }>('SELECT 1 AS ok')
  assert.equal(Number(stillOpen?.ok ?? 0), 1)
  await driver.close()
})
