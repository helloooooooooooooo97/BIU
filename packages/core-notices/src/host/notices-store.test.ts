import { test } from 'vitest'
import assert from 'node:assert/strict'
import { isAllocatedRecordId } from '@biu/type-file-system'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { NoticesStore } from './notices-store.ts'

test('notices store requires injected SqlDriverPort when unmounted', async () => {
  const store = new NoticesStore()
  await assert.rejects(() => store.listAsync(), /NoticesStore requires an injected SqlDriverPort/)
})

test('notices store dedupes unread source keys and marks read', async () => {
  const store = new NoticesStore().attachSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }))
  const first = await store.pushAsync({
    kind: 'task',
    title: '任务完成：A',
    sourceKey: 'task:a:done',
    href: '/database/tasks/record/a',
  })
  assert.equal(isAllocatedRecordId(first!.id), true)
  const again = await store.pushAsync({ kind: 'task', title: '任务完成：A（改）', sourceKey: 'task:a:done' })
  assert.equal(first?.id, again?.id)
  assert.equal((await store.listAsync()).length, 1)
  assert.equal((await store.listAsync())[0]?.title, '任务完成：A（改）')
  await store.updateAsync(first!.id, { read: true })
  const next = await store.pushAsync({ kind: 'task', title: '任务完成：A 再一次', sourceKey: 'task:a:done' })
  assert.notEqual(next?.id, first?.id)
  assert.equal((await store.listAsync()).length, 2)
  assert.equal(await store.markSourceReadAsync('task:a:done'), 1)
  assert.equal((await store.listAsync()).every((row) => row.read), true)
})

test('notice content stays off the summary and survives a refresh of the same source', async () => {
  const store = new NoticesStore().attachSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }))
  const files = [{ name: 'cover.png', href: '/api/db/file/cover.png', image: true }]
  const row = await store.pushAsync({
    kind: 'session',
    title: '有 1 个附件没人用了',
    body: '页面和记录都不再用到下面这些文件。',
    sourceKey: 'asset-gc:candidates',
    content: files,
  })
  assert.equal(row?.body, '页面和记录都不再用到下面这些文件。')
  assert.deepEqual(row?.content, files)
  const again = await store.pushAsync({
    kind: 'session',
    title: '有 2 个附件没人用了',
    body: '页面和记录都不再用到下面这些文件。',
    sourceKey: 'asset-gc:candidates',
    content: [...files, { name: 'notes.pdf', href: '/api/db/file/notes.pdf', image: false }],
  })
  assert.equal(again?.id, row?.id)
  assert.equal(Array.isArray(again?.content) && again.content.length, 2)
})

test('notices store clear drops every row', async () => {
  const store = new NoticesStore().attachSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }))
  await store.pushAsync({ kind: 'task', title: 'A', sourceKey: 'task:a:done' })
  await store.pushAsync({ kind: 'session', title: 'B', sourceKey: 'session:1' })
  assert.equal(await store.clearAsync(), 2)
  assert.equal((await store.listAsync()).length, 0)
  assert.equal(await store.clearAsync(), 0)
})

test('notices store markAllRead preserves history and re-pushed unread floats to top', async () => {
  const store = new NoticesStore().attachSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }))
  const first = (await store.pushAsync({ kind: 'channel', title: '群 A 提及', sourceKey: 'channel-mention:a' }))!
  const second = (await store.pushAsync({ kind: 'channel', title: '群 B 提及', sourceKey: 'channel-mention:b' }))!
  assert.equal((await store.listAsync())[0]?.id, second.id)

  // 群 A 再次被 @，合并更新后按 updatedAt 浮到顶部
  await store.pushAsync({ kind: 'channel', title: '群 A 新提及', sourceKey: 'channel-mention:a' })
  assert.equal((await store.listAsync())[0]?.id, first.id)

  // markAllRead 仅标为已读，不删除历史记录
  assert.equal(await store.markAllReadAsync(), 2)
  assert.equal((await store.listAsync()).length, 2)
  assert.equal((await store.listAsync()).every((row) => row.read), true)
  assert.equal(await store.markAllReadAsync(), 0)
})

test('notices service does not write on turn/end', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const src = readFileSync(resolve(import.meta.dirname, './notices-service.ts'), 'utf8')
  assert.doesNotMatch(src, /session\/event/)
  assert.doesNotMatch(src, /turn\/end/)
  assert.doesNotMatch(src, /回合结束/)
})

test('object notice content persists to disk and updateBySource updates all approvers for a workspace', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { runWithAccount, runWithRequestWorkspace } = await import('@biu/host-runtime/data-paths')
  const dir = mkdtempSync(join(tmpdir(), 'biu-notices-ar-'))
  const file = join(dir, 'notices.sqlite')
  try {
    const store = new NoticesStore().attachSqlDriver(new SqliteAsyncDriver({ path: file }), { ownsDriver: true })
    const payload = {
      type: 'access-request',
      requestId: 'areq_123',
      collection: '/pages',
      recordId: 'doc-1',
      recordTitle: '架构文档',
      requesterId: 'bob',
      requesterName: 'Bob',
      requesterEmail: 'bob@example.com',
      requestedRole: 'editor',
      note: '需要编辑',
      status: 'pending',
    }
    await store.pushAsync({
      kind: 'approval',
      sourceKey: 'access-request:areq_123',
      title: 'Bob 申请权限',
      accountId: 'ada',
      workspaceId: 'ws-1',
      content: payload,
    })
    await store.pushAsync({
      kind: 'approval',
      sourceKey: 'access-request:areq_123',
      title: 'Bob 申请权限',
      accountId: 'cara',
      workspaceId: 'ws-1',
      content: payload,
    })
    const touched = await store.updateBySourceAsync('access-request:areq_123', 'ws-1', (prev) => ({
      read: true,
      content: { ...(prev.content as Record<string, unknown>), status: 'approved', grantedRole: 'viewer' },
    }))
    assert.equal(touched.length, 2)

    const reloaded = new NoticesStore().attachSqlDriver(new SqliteAsyncDriver({ path: file }), { ownsDriver: true })
    const adaList = await runWithAccount('ada', () => runWithRequestWorkspace('ws-1', () => reloaded.listAsync()))
    assert.equal(adaList.length, 1)
    assert.equal(adaList[0]?.read, true)
    assert.deepEqual((adaList[0]?.content as { status?: string; grantedRole?: string })?.status, 'approved')
    assert.deepEqual((adaList[0]?.content as { grantedRole?: string })?.grantedRole, 'viewer')
    reloaded.dispose()
    store.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dedupeRead suppresses duplicate unread notices when read notice content is unchanged', async () => {
  const store = new NoticesStore().attachSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }))
  const files = [{ name: 'orphan.png', href: '/api/db/file/orphan.png', image: true }]
  const first = (await store.pushAsync({
    kind: 'system',
    title: '有 1 个附件没人用了',
    body: '页面和记录都不再用到下面这些文件。',
    sourceKey: 'asset-gc:candidates',
    content: files,
    dedupeRead: true,
  }))!
  assert.equal(first.read, false)
  await store.updateAsync(first.id, { read: true })

  // 内容与标题未变化时不再重复弹出未读
  const dup = await store.pushAsync({
    kind: 'system',
    title: '有 1 个附件没人用了',
    body: '页面和记录都不再用到下面这些文件。',
    sourceKey: 'asset-gc:candidates',
    content: files,
    dedupeRead: true,
  })
  assert.equal(dup, null)
  assert.equal((await store.listAsync()).length, 1)
  assert.equal((await store.listAsync())[0]?.read, true)

  // 候选集合发生变化时再创建新的未读提醒
  const changed = await store.pushAsync({
    kind: 'system',
    title: '有 2 个附件没人用了',
    body: '页面和记录都不再用到下面这些文件。',
    sourceKey: 'asset-gc:candidates',
    content: [...files, { name: 'orphan2.png', href: '/api/db/file/orphan2.png', image: true }],
    dedupeRead: true,
  })
  assert.ok(changed)
  assert.equal(changed.read, false)
  assert.equal((await store.listAsync()).length, 2)
})

test('NoticesStore indexes by accountId/sourceKey for 200 concurrent accounts and persists across SQLite reopen', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { runWithAccount, runWithRequestWorkspace } = await import('@biu/host-runtime/data-paths')
  const dir = mkdtempSync(join(tmpdir(), 'biu-notices-scale-'))
  const file = join(dir, 'notices.sqlite')
  try {
    const store = new NoticesStore().attachSqlDriver(new SqliteAsyncDriver({ path: file }), { ownsDriver: true })
    // Seed 200 accounts x 5 notices = 1000 rows
    for (let u = 0; u < 200; u += 1) {
      for (let k = 0; k < 5; k += 1) {
        await store.pushAsync({
          kind: 'task',
          title: `Task ${k} for user ${u}`,
          sourceKey: `task:${k}`,
          accountId: `acc-${u}`,
          workspaceId: 'ws-main',
        })
      }
    }

    // Per-account operations stay isolated and accurate
    await runWithAccount('acc-42', () =>
      runWithRequestWorkspace('ws-main', async () => {
        const listed = await store.listAsync()
        assert.equal(listed.length, 5)
        assert.equal((await store.getAsync(listed[0]!.id))?.accountId, 'acc-42')
        assert.equal(await store.markSourceReadAsync('task:0'), 1)
        assert.equal(await store.markAllReadAsync(), 4)
        await store.removeAsync(listed[0]!.id)
        assert.equal((await store.listAsync()).length, 4)
      }),
    )

    // Another account is completely unaffected
    await runWithAccount('acc-99', () =>
      runWithRequestWorkspace('ws-main', async () => {
        const listed = await store.listAsync()
        assert.equal(listed.length, 5)
        assert.equal(listed.every((row) => !row.read), true)
      }),
    )

    store.dispose()
    const reopened = new NoticesStore().attachSqlDriver(new SqliteAsyncDriver({ path: file }), { ownsDriver: true })
    await runWithAccount('acc-42', () =>
      runWithRequestWorkspace('ws-main', async () => {
        assert.equal((await reopened.listAsync()).length, 4)
      }),
    )
    await runWithAccount('acc-99', () =>
      runWithRequestWorkspace('ws-main', async () => {
        assert.equal((await reopened.listAsync()).length, 5)
      }),
    )
    reopened.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('NoticesStore SQLite backing auto-imports legacy notices.json once and persists all mutations', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { runWithAccount, runWithRequestWorkspace } = await import('@biu/host-runtime/data-paths')
  const dir = mkdtempSync(join(tmpdir(), 'biu-notices-sql-'))
  const sqliteFile = join(dir, 'biu.sqlite')
  const legacyFile = join(dir, 'notices.json')
  try {
    const attachmentContent = [{ name: 'orphan.png', href: '/api/db/file/orphan.png', image: true }]
    writeFileSync(
      legacyFile,
      JSON.stringify([
        {
          id: 'legacy-1',
          title: '历史审批通知',
          body: '请审批',
          kind: 'approval',
          read: false,
          href: '/database/pages/record/p1',
          sourceKey: 'access-request:legacy-1',
          accountId: 'ada',
          workspaceId: 'ws-1',
          content: { type: 'access-request', requestId: 'legacy-1', status: 'pending' },
          createdAt: 1000,
          updatedAt: 1500,
        },
        {
          id: 'legacy-2',
          title: '有 1 个附件没人用了',
          body: '清理建议',
          kind: 'system',
          read: true,
          href: '',
          sourceKey: 'asset-gc:candidates',
          accountId: 'ada',
          workspaceId: 'ws-1',
          content: attachmentContent,
          createdAt: 900,
          updatedAt: 950,
        },
        {
          id: 'legacy-bob',
          title: 'Bob 任务完成',
          body: '',
          kind: 'task',
          read: false,
          href: '/tasks/t1',
          sourceKey: 'task:t1',
          accountId: 'bob',
          workspaceId: 'ws-1',
          createdAt: 1200,
          updatedAt: 1200,
        },
      ]),
      'utf8',
    )

    const store = new NoticesStore().attachSqlDriver(new SqliteAsyncDriver({ path: sqliteFile }), {
      legacyJsonPath: legacyFile,
      ownsDriver: true,
    })
    const adaInitial = await runWithAccount('ada', () => runWithRequestWorkspace('ws-1', () => store.listAsync()))
    assert.equal(adaInitial.length, 2)
    assert.equal(adaInitial[0]?.id, 'legacy-1')
    assert.equal(adaInitial[0]?.read, false)
    assert.equal(adaInitial[0]?.createdAt, 1000)
    assert.equal(adaInitial[0]?.updatedAt, 1500)
    assert.deepEqual(adaInitial[1]?.content, attachmentContent)
    assert.equal(adaInitial[1]?.read, true)

    // dedupeRead respects imported read notice
    const suppressed = await runWithAccount('ada', () =>
      runWithRequestWorkspace('ws-1', () =>
        store.pushAsync({
          kind: 'system',
          title: '有 1 个附件没人用了',
          body: '清理建议',
          sourceKey: 'asset-gc:candidates',
          content: attachmentContent,
          dedupeRead: true,
        }),
      ),
    )
    assert.equal(suppressed, null)

    // updateBySource updates approver payload & persists across reopen
    const touched = await store.updateBySourceAsync('access-request:legacy-1', 'ws-1', (prev) => ({
      read: true,
      content: { ...(prev.content as Record<string, unknown>), status: 'approved' },
    }))
    assert.equal(touched.length, 1)

    // Bob's notice is isolated and markSourceRead works
    assert.equal(
      await runWithAccount('bob', () => runWithRequestWorkspace('ws-1', () => store.markSourceReadAsync('task:t1'))),
      1,
    )

    store.dispose()

    // Reopen SQLite and verify persistence
    const reopened = new NoticesStore().attachSqlDriver(new SqliteAsyncDriver({ path: sqliteFile }), {
      legacyJsonPath: legacyFile,
      ownsDriver: true,
    })
    const adaAfter = await runWithAccount('ada', () => runWithRequestWorkspace('ws-1', () => reopened.listAsync()))
    assert.equal(adaAfter.length, 2)
    const approved = adaAfter.find((row) => row.id === 'legacy-1')
    assert.equal(approved?.read, true)
    assert.equal((approved?.content as { status?: string })?.status, 'approved')

    // Clear all notices for ada and bob, then reopen — legacy JSON must NOT re-import
    assert.equal(await runWithAccount('ada', () => runWithRequestWorkspace('ws-1', () => reopened.clearAsync())), 2)
    assert.equal(await runWithAccount('bob', () => runWithRequestWorkspace('ws-1', () => reopened.clearAsync())), 1)
    reopened.dispose()

    const reopenedAfterClear = new NoticesStore().attachSqlDriver(new SqliteAsyncDriver({ path: sqliteFile }), {
      legacyJsonPath: legacyFile,
      ownsDriver: true,
    })
    assert.equal(
      (await runWithAccount('ada', () => runWithRequestWorkspace('ws-1', () => reopenedAfterClear.listAsync()))).length,
      0,
    )
    assert.equal(
      (await runWithAccount('bob', () => runWithRequestWorkspace('ws-1', () => reopenedAfterClear.listAsync()))).length,
      0,
    )
    reopenedAfterClear.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('NoticesStore SQLite mode enforces per-account SQL cap (dropping oldest read first) and does not close caller-owned driver', async () => {
  const { openAndMigrateBiu } = await import('@biu/host-drivers-local/sqlite-migrate')
  const { runWithAccount, runWithRequestWorkspace } = await import('@biu/host-runtime/data-paths')
  const { MAX_NOTICES_PER_ACCOUNT } = await import('./notices-store.ts')
  const db = openAndMigrateBiu(':memory:', { foreignKeys: false })
  const driver = new SqliteAsyncDriver({ path: ':memory:', db, ownsDb: false })
  const store = new NoticesStore().attachSqlDriver(driver)

  // Push MAX_NOTICES_PER_ACCOUNT + 10 notices for acct-a (mark the first 20 read)
  await runWithAccount('acct-a', () =>
    runWithRequestWorkspace('ws-1', async () => {
      for (let i = 0; i < MAX_NOTICES_PER_ACCOUNT + 10; i += 1) {
        const row = (await store.pushAsync({
          kind: 'task',
          title: `Notice ${i}`,
          sourceKey: `task:${i}`,
        }))!
        if (i < 20) await store.updateAsync(row.id, { read: true })
      }
      const listed = await store.listAsync()
      assert.equal(listed.length, MAX_NOTICES_PER_ACCOUNT)
      // All unread notices (MAX_NOTICES_PER_ACCOUNT - 10 = 70 of them) survive; oldest read ones were evicted first
      const unreadCount = listed.filter((r) => !r.read).length
      assert.equal(unreadCount, MAX_NOTICES_PER_ACCOUNT - 10)
    }),
  )

  // Another account in the same SQLite DB is unaffected
  await runWithAccount('acct-b', () =>
    runWithRequestWorkspace('ws-1', async () => {
      await store.pushAsync({ kind: 'task', title: 'Bob Notice', sourceKey: 'bob:1' })
      assert.equal((await store.listAsync()).length, 1)
    }),
  )

  // Disposing a store backed by an injected DatabaseSync must not close the caller's DB
  store.dispose()
  const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM notices').get() as { cnt: number }
  assert.equal(countRow.cnt, MAX_NOTICES_PER_ACCOUNT + 1)
  db.close()
})
