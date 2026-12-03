import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ContentTurnStore, MAX_CONTENT_TURN_SESSIONS } from './content-turn-store.ts'

test('content turn store keeps first before and latest after', () => {
  const store = new ContentTurnStore().open(':memory:')
  store.record({ sessionId: 's1', turn: 1, path: '/pages/p1', title: '首页', before: 'old\n', after: 'old\nmid\n' })
  store.record({ sessionId: 's1', turn: 1, path: '/pages/p1', title: '首页', before: 'old\nmid\n', after: 'old\nmid\nend\n' })
  const sum = store.summaries('s1', 1)
  assert.equal(sum.length, 1)
  assert.equal(sum[0]?.added, 2)
  assert.equal(sum[0]?.removed, 0)
})

test('five pages that all write 你好 still produce five summary rows', () => {
  const store = new ContentTurnStore().open(':memory:')
  for (const id of ['p1', 'p2', 'p3', 'p4', 'p5']) {
    store.record({ sessionId: 's1', turn: 2, path: `/pages/${id}`, title: '你好', before: '', after: '你好' })
  }
  const sum = store.summaries('s1', 2)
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
})

test('trailing newline counts as a line, not extra characters', () => {
  const store = new ContentTurnStore().open(':memory:')
  store.record({ sessionId: 's1', turn: 4, path: '/pages/p', title: '你好', before: '', after: '你好\n' })
  const sum = store.summaries('s1', 4)
  assert.equal(sum[0]?.added, 1)
  assert.equal(sum[0]?.removed, 0)
})

test('snapshot returns before/after without putting them on summaries', () => {
  const store = new ContentTurnStore().open(':memory:')
  store.record({ sessionId: 's1', turn: 5, path: '/pages/p', title: '你好', before: '旧\n', after: '你好\n' })
  const snap = store.snapshot('s1', 5, '/pages/p')
  assert.equal(snap?.before, '旧\n')
  assert.equal(snap?.after, '你好\n')
  assert.equal(store.summaries('s1', 5)[0]?.added, 1)
})

test('summaries count lines and omit create ops', () => {
  const store = new ContentTurnStore().open(':memory:')
  store.recordOp('s1', 3, { op: 'create', path: '/pages/a', title: '你好' })
  store.recordOp('s1', 3, { op: 'create', path: '/pages/b', title: '你好' })
  store.record({ sessionId: 's1', turn: 3, path: '/pages/a', title: '你好', before: '', after: '你好' })
  const sum = store.summaries('s1', 3)
  assert.equal(sum.length, 1)
  assert.equal(sum[0]?.path, '/pages/a')
  assert.equal(sum[0]?.added, 1)
  assert.equal(sum[0]?.removed, 1)
  assert.equal(sum.filter((row) => row.kind === 'create').length, 0)
})

test('ContentTurnStore retains 200+ concurrent user sessions and persists atomically via temp+rename', async () => {
  assert.ok(MAX_CONTENT_TURN_SESSIONS >= 256)
  const dir = mkdtempSync(join(tmpdir(), 'biu-content-turns-'))
  const file = join(dir, 'content-turns.json')
  try {
    const store = new ContentTurnStore().open(file)
    for (let i = 0; i < 220; i += 1) {
      store.record({
        sessionId: `sess-${i}`,
        turn: 1,
        path: `/pages/p-${i}`,
        title: `Page ${i}`,
        before: 'a\n',
        after: `a\nline-${i}\n`,
      })
    }
    // All 220 sessions survive without premature eviction
    assert.equal(store.snapshot('sess-0', 1, '/pages/p-0')?.after, 'a\nline-0\n')
    assert.equal(store.snapshot('sess-219', 1, '/pages/p-219')?.after, 'a\nline-219\n')

    // Concurrent flushes remain serialized and leave valid JSON with no leftover .tmp files
    await Promise.all([store.flushNow(), store.flushNow(), store.flushNow()])
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { sessions: Record<string, unknown> }
    assert.equal(Object.keys(parsed.sessions).length, 220)
    const files = readdirSync(dir)
    assert.equal(files.some((name) => name.endsWith('.tmp')), false)
    store.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ContentTurnStore SQLite backing auto-imports legacy content-turns.json once and persists across reopen', async () => {
  const { writeFileSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'biu-content-turns-sql-'))
  const sqliteFile = join(dir, 'biu.sqlite')
  const legacyFile = join(dir, 'content-turns.json')
  try {
    writeFileSync(
      legacyFile,
      JSON.stringify({
        sessions: {
          'sess-legacy': {
            '1': {
              files: {
                '/pages/intro': {
                  path: '/pages/intro',
                  title: '简介',
                  before: 'old\n',
                  after: 'old\nnew\n',
                },
              },
              ops: [{ op: 'create', path: '/pages/intro', title: '简介' }],
            },
          },
          'sess-v0': {
            '2': {
              '/pages/v0': {
                path: '/pages/v0',
                title: '旧格式',
                before: '',
                after: 'hello\n',
              },
            },
          },
        },
      }),
      'utf8',
    )

    const store = new ContentTurnStore().open(sqliteFile)
    const snap = store.snapshot('sess-legacy', 1, '/pages/intro')
    assert.deepEqual(snap, { path: '/pages/intro', title: '简介', before: 'old\n', after: 'old\nnew\n' })
    assert.deepEqual(store.listOps('sess-legacy', 1), [{ op: 'create', path: '/pages/intro', title: '简介' }])
    assert.equal(store.snapshot('sess-v0', 2, '/pages/v0')?.after, 'hello\n')

    // Subsequent edit in the same turn keeps original before and updates after
    store.record({
      sessionId: 'sess-legacy',
      turn: 1,
      path: '/pages/intro',
      title: '简介（更新）',
      before: 'old\nnew\n',
      after: 'old\nnew\nmore\n',
    })
    store.dispose()

    // Reopen from disk — persisted edits survive
    const reopened = new ContentTurnStore().open(sqliteFile)
    const afterReopen = reopened.snapshot('sess-legacy', 1, '/pages/intro')
    assert.equal(afterReopen?.before, 'old\n')
    assert.equal(afterReopen?.after, 'old\nnew\nmore\n')
    assert.equal(afterReopen?.title, '简介（更新）')
    const sum = reopened.summaries('sess-legacy', 1)
    assert.equal(sum.length, 1)
    assert.equal(sum[0]?.added, 2)
    assert.equal(sum[0]?.removed, 0)
    reopened.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ContentTurnStore SQLite mode has no 40-session ceiling, enforces per-session 32-turn cap, and supports bounded retention', async () => {
  const { openAndMigrateBiu } = await import('@biu/host-plugin-loader/data-dir')
  const { MAX_CONTENT_TURNS_PER_SESSION } = await import('./content-turn-store.ts')
  const db = openAndMigrateBiu(':memory:', { foreignKeys: false })
  const store = new ContentTurnStore().open(db)

  // 250 concurrent user sessions all survive without cross-user eviction
  for (let i = 0; i < 250; i += 1) {
    store.record({
      sessionId: `user-sess-${i}`,
      turn: 1,
      path: `/pages/doc-${i}`,
      title: `Doc ${i}`,
      before: 'v1\n',
      after: `v1\nv2-${i}\n`,
    })
  }
  assert.equal(store.snapshot('user-sess-0', 1, '/pages/doc-0')?.after, 'v1\nv2-0\n')
  assert.equal(store.snapshot('user-sess-125', 1, '/pages/doc-125')?.after, 'v1\nv2-125\n')
  assert.equal(store.snapshot('user-sess-249', 1, '/pages/doc-249')?.after, 'v1\nv2-249\n')

  // Single session retains only the latest MAX_CONTENT_TURNS_PER_SESSION (32) turns
  for (let t = 1; t <= MAX_CONTENT_TURNS_PER_SESSION + 5; t += 1) {
    store.record({
      sessionId: 'heavy-session',
      turn: t,
      path: '/pages/heavy',
      title: 'Heavy',
      before: `t${t - 1}\n`,
      after: `t${t}\n`,
    })
  }
  assert.equal(store.snapshot('heavy-session', 1, '/pages/heavy'), null)
  assert.equal(store.snapshot('heavy-session', 5, '/pages/heavy'), null)
  assert.equal(store.snapshot('heavy-session', 6, '/pages/heavy')?.after, 't6\n')
  assert.equal(store.snapshot('heavy-session', MAX_CONTENT_TURNS_PER_SESSION + 5, '/pages/heavy')?.after, `t${MAX_CONTENT_TURNS_PER_SESSION + 5}\n`)

  // Age/count retention bounds work when triggered
  const boundedStore = new ContentTurnStore().open(db, { maxRows: 100, maxAgeMs: 60_000 })
  const removed = boundedStore.pruneRetention()
  assert.ok(removed > 0)
  const remaining = db.prepare('SELECT COUNT(*) AS cnt FROM content_turns').get() as { cnt: number }
  assert.equal(remaining.cnt, 100)

  // Disposing injected DB does not close caller's DatabaseSync
  boundedStore.dispose()
  store.dispose()
  const stillOpen = db.prepare('SELECT 1 AS ok').get() as { ok: number }
  assert.equal(stillOpen.ok, 1)
  db.close()
})
