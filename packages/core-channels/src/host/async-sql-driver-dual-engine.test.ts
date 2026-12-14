import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from 'cordis'
import { describe, test } from 'vitest'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { PostgresSqlDriver } from '@biu/host-drivers-cloud/pg-driver'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { PagesStore, PageBlocksIndex } from '@biu/core-page/host'
import { NoticesStore } from '@biu/core-notices/host'
import { AsyncSqlSessionStore } from '@biu/host-sessions/store'
import { queryAgentsListPageAsync } from '../../../host-sessions/src/host/sessions-collection.ts'
import { SESSION_FORMAT_VERSION } from '@biu/types/session'
import { ChannelService } from './channels.ts'

function findSqliteFiles(root: string): string[] {
  const out: string[] = []
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()!
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name)
      if (ent.isDirectory()) stack.push(full)
      else if (/\.(?:sqlite|db)(?:-(?:wal|shm))?$/i.test(ent.name)) out.push(full)
    }
  }
  return out
}

async function runFullSuiteAgainstDriver(driver: SqlDriverPort, tmpDir: string, wsId: string) {

  // 1. core-page: PagesStore CRUD + listPage + groupPage + PageBlocksIndex
  const pageFs = {
    resolve: (rel: string) => join(tmpDir, rel),
    read: async () => '',
    write: async () => undefined,
    list: async () => [] as string[],
  }
  const pagesStore = new PagesStore(pageFs, join(tmpDir, 'assets'), undefined, driver)
  const blocksIndex = new PageBlocksIndex(pagesStore)

  await runWithRequestWorkspace(wsId, async () => {
    const p1 = await pagesStore.create({
      title: 'Alpha Architecture',
      notes: 'Hello dual engine\n\n```biu-block {"id":"blk-1","kind":"html","plugin":"demo"}\n<div>hi</div>\n```',
    })
    const p2 = await pagesStore.create({ title: 'Beta Notes', parentId: p1.id, notes: 'Child body text' })
    assert.ok(await pagesStore.has(p1.id))
    const fetched = await pagesStore.get(p1.id)
    assert.equal(fetched?.title, 'Alpha Architecture')
    assert.ok(fetched?.notes.includes('Hello dual engine'))

    const updated = await pagesStore.update(p2.id, { title: 'Beta Updated' })
    assert.equal(updated.title, 'Beta Updated')
    assert.equal(updated.notes, 'Child body text')

    const listed = await pagesStore.list([p1.id, p2.id])
    assert.equal(listed.length, 2)

    const pageRes = await pagesStore.listPage({
      q: 'dual engine',
      sortField: 'title',
      sortDir: 'asc',
      limit: 10,
      offset: 0,
    })
    assert.ok(pageRes)
    assert.equal(pageRes.total, 1)
    assert.equal(pageRes.rows[0]?.id, p1.id)

    const rootRes = await pagesStore.listPage({
      filter: { $treeRoot: 'parentId' },
      sortField: 'title',
      sortDir: 'asc',
      limit: 10,
      offset: 0,
    })
    assert.ok(rootRes)
    assert.equal(rootRes.total, 1)
    assert.equal(rootRes.rows[0]?.id, p1.id)

    // PageBlocksIndex sync + reindex + listPage (zero rowid!)
    await blocksIndex.reindexPage(p1)
    const sync1 = await blocksIndex.sync()
    assert.equal(typeof sync1.scanned, 'number')
    const sync2 = await blocksIndex.sync()
    assert.equal(sync2.scanned, 0)
    const blkPage = await blocksIndex.listPage({
      sortField: 'title',
      sortDir: 'asc',
      limit: 10,
      offset: 0,
    })
    assert.ok(blkPage)

    await pagesStore.remove(p2.id)
    assert.equal(await pagesStore.has(p2.id), false)
  })

  // 2. core-notices: NoticesStore native async CRUD + listPageAsync (zero rowid!)
  const notices = new NoticesStore().attachSqlDriver(driver)
  await runWithAccount('acct-1', () =>
    runWithRequestWorkspace(wsId, async () => {
      const n1 = await notices.pushAsync({
        kind: 'channel',
        sourceKey: 'ch:1',
        title: 'Mention Alpha',
        body: 'ping',
        accountId: 'acct-1',
        workspaceId: wsId,
      })
      assert.ok(n1)
      const n2 = await notices.pushAsync({
        kind: 'system',
        sourceKey: 'sys:1',
        title: 'System Beta',
        body: 'info',
        accountId: 'acct-1',
        workspaceId: wsId,
      })
      assert.ok(n2)
      const list = await notices.listAsync()
      assert.equal(list.length, 2)
      const paged = await notices.listPageAsync({
        filter: { kind: 'channel', read: false },
        sortField: 'title',
        sortDir: 'asc',
        limit: 10,
        offset: 0,
      })
      assert.ok(paged)
      assert.equal(paged.total, 1)
      assert.equal(paged.rows[0]?.id, n1.id)
      const marked = await notices.markSourceReadAsync('ch:1')
      assert.equal(marked, 1)
      const cleared = await notices.clearAsync()
      assert.equal(cleared, 2)
    }),
  )

  // 3. host-sessions: AsyncSqlSessionStore (forWorkspace + forEvents, ZERO ATTACH DATABASE!) + queryAgentsListPageAsync
  const sessionStore = new AsyncSqlSessionStore(driver)
  await runWithRequestWorkspace(wsId, async () => {
    const now = Date.now()
    await sessionStore.save({
      id: 'sess-alpha',
      version: SESSION_FORMAT_VERSION,
      config: { title: 'Agent Alpha', provider: 'openai', model: 'gpt-4o', createdAt: now },
      project: { path: '/repo/alpha', name: 'alpha', boundAt: now },
      events: [
        { seq: 0, ts: now, type: 'turn/start', turn: 1 } as never,
        { seq: 1, ts: now + 1, type: 'user/message', text: 'hello' } as never,
      ],
    })
    const loaded = await sessionStore.load('sess-alpha')
    assert.ok(loaded)
    assert.equal(loaded.events.length, 2)
    const after = await sessionStore.loadEventsAfter('sess-alpha', 0)
    assert.equal(after?.events.length, 1)
    const many = await sessionStore.loadMany(['sess-alpha'])
    assert.equal(many.size, 1)
    const healIds = await sessionStore.findHealCandidateIds()
    assert.deepEqual(healIds, ['sess-alpha'])
    const summaries = await sessionStore.listSummaries({ workspaceId: wsId })
    assert.equal(summaries.length, 1)
    const peeked = await sessionStore.peekSummaryAsync('sess-alpha')
    assert.equal(peeked?.title, 'Agent Alpha')

    const agentsPage = await queryAgentsListPageAsync(sessionStore.sqlDriverForWorkspace(wsId), {
      filter: { provider: 'openai', projectPath: '/repo/alpha' },
      sortField: 'createdAt',
      sortDir: 'desc',
      limit: 10,
      offset: 0,
    })
    assert.ok(agentsPage)
    assert.equal(agentsPage.total, 1)
    assert.equal(agentsPage.rows[0]?.id, 'sess-alpha')

    assert.equal(await sessionStore.delete('sess-alpha'), true)
  })

  // 4. core-channels: ChannelService *Async (create, list, sendMessage, thread, reaction, search, markRead, webhook, delete)
  const ctx = new Context()
  class SqlDriverStub extends Service {
    constructor(c: Context) {
      super(c, 'sqlDriver')
    }
    dialect = driver.dialect
    query = driver.query.bind(driver)
    queryOne = driver.queryOne.bind(driver)
    execute = driver.execute.bind(driver)
    execRaw = driver.execRaw.bind(driver)
    transaction = driver.transaction.bind(driver)
    close = driver.close.bind(driver)
    forWorkspace = driver.forWorkspace.bind(driver)
    forEvents = driver.forEvents.bind(driver)
    hasWorkspace = driver.hasWorkspace.bind(driver)
    dropWorkspace = driver.dropWorkspace.bind(driver)
    queryNative = driver.queryNative?.bind(driver)
    queryOneNative = driver.queryOneNative?.bind(driver)
    executeNative = driver.executeNative?.bind(driver)
  }
  new SqlDriverStub(ctx)
  const channels = new ChannelService(ctx, () => ({
    chat: async () => ({ content: 'ok', toolCalls: [] }),
  }))

  await runWithAccount('local', () =>
    runWithRequestWorkspace(wsId, async () => {
      const created = await channels.createChannelAsync({ name: 'Dual Engine Room', topic: 'Async PG + SQLite' })
      const chId = created.channel.id
      const listed = await channels.listChannelsAsync()
      assert.ok(listed.some((c) => c.id === chId))

      const sent = await channels.sendMessageAsync(chId, { text: 'Hello portable async SQL!' })
      assert.equal(sent.message.seq, 1)

      const reply = await channels.sendMessageAsync(chId, {
        text: 'Thread reply here',
        threadRootId: sent.message.id,
      })
      assert.equal(reply.message.threadRootId, sent.message.id)

      const thread = await channels.getThreadAsync(chId, sent.message.id)
      assert.equal(thread.replies.length, 1)

      const react = await channels.toggleReactionAsync(chId, sent.message.id, '🔥')
      assert.equal(react.reactions[0]?.count, 1)

      const pinned = await channels.togglePinMessageAsync(chId, sent.message.id)
      assert.ok((pinned.pinnedAt ?? 0) > 0)

      const saved = await channels.toggleSaveMessageAsync(chId, sent.message.id)
      assert.equal(saved.saved, true)
      const savedList = await channels.listSavedMessagesAsync()
      assert.equal(savedList.length, 1)

      const hits = await channels.searchMessagesAsync({ q: 'portable async', channelId: chId })
      assert.equal(hits.length, 1)
      assert.equal(hits[0]?.id, sent.message.id)

      const readRes = await channels.markReadAsync(chId, sent.message.seq)
      assert.equal(readRes.lastReadSeq, sent.message.seq)

      const hook = await channels.createWebhookAsync(chId, { name: 'CI Hook' })
      assert.ok(hook.token)
      const delivered = await channels.receiveWebhookByTokenAsync(hook.token, { text: 'Build green!' })
      assert.equal(delivered.ok, true)

      const del = await channels.deleteChannelAsync(chId)
      assert.equal(del.ok, true)
    }),
  )

  channels.dispose()
  if (driver.dialect === 'postgres') {
    assert.deepEqual(findSqliteFiles(tmpDir), [], 'PostgreSQL mode must create ZERO .sqlite/-wal/-shm files')
  }
}

describe('Dual-engine native async SqlDriverPort parity (core-page, core-notices, host-sessions, core-channels)', () => {
  test('SQLite SqliteAsyncDriver executes all 4 packages natively async', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-dual-sqlite-'))
    const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
    try {
      await runFullSuiteAgainstDriver(driver, dir, 'ws_dual_sqlite')
    } finally {
      await driver.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  const pgUrl = process.env.BIU_TEST_PG_URL?.trim()
  test.skipIf(!pgUrl)(
    'PostgreSQL 16 PostgresSqlDriver executes all 4 packages natively async with ZERO .sqlite files',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'biu-dual-pg-'))
      const driver = new PostgresSqlDriver(pgUrl!)
      const wsId = `ws_dual_${Date.now().toString(36)}`
      try {
        await runFullSuiteAgainstDriver(driver, dir, wsId)
      } finally {
        await driver.dropWorkspace(wsId).catch(() => undefined)
        await driver.close()
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
})
