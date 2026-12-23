import { mkdtemp, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { mkdtempSync } from 'node:fs'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { currentAgentId, runWithAccount, runWithAgent, runWithAgentTokenContext } from '@biu/host-runtime/data-paths'
import { CollabStore } from '@biu/host-account/store'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from './index.ts'
import { SESSION_FORMAT_VERSION, deriveMessages, applyContextBudget, estimateTokens, statInputComposition } from './index.ts'
import type { SessionEvent } from './index.ts'
import type { LlmMessage } from '@biu/host-llm'

test('creating a session stamps createdBy through the database service', async () => {
  const ctx = new Context()
  const stamped: string[] = []
  class DatabaseTouch extends Service {
    constructor(ctx: Context) {
      super(ctx, 'database')
    }
    touchActor(collection: string, recordId: string) {
      stamped.push(`${collection}/${recordId}`)
      return Promise.resolve()
    }
  }
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(DatabaseTouch)
  await ctx.plugin(sessions)
  const record = await ctx.sessions.create()
  assert.deepEqual(stamped, [`/agents/${record.id}`])
})

test('append-only log projects model history; version is 1', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  const record = await ctx.sessions.create()
  assert.equal(record.version, SESSION_FORMAT_VERSION)
  assert.ok(Number(record.config?.createdAt) > 0)
  await ctx.sessions.append(record.id, { type: 'system/prompt', text: 'sys' })
  await ctx.sessions.append(record.id, { type: 'user/message', text: 'hi', kind: 'wake' })
  await ctx.sessions.append(record.id, { type: 'assistant/message', text: 'yo' })
  assert.deepEqual(deriveMessages((await ctx.sessions.require(record.id)).events), [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'yo' },
  ])
})

test('tool_calls assistant uses null content for API history', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  const record = await ctx.sessions.create()
  await ctx.sessions.append(record.id, { type: 'user/message', text: 'run', kind: 'wake' })
  await ctx.sessions.append(record.id, {
    type: 'assistant/message',
    text: '',
    tool_calls: [{ id: '1', name: 'clock_now', arguments: '{}' }],
  })
  await ctx.sessions.append(record.id, { type: 'tool/result', id: '1', name: 'clock_now', ok: true, detail: 'now' })
  assert.deepEqual(deriveMessages((await ctx.sessions.require(record.id)).events), [
    { role: 'user', content: 'run' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: '1', type: 'function', function: { name: 'clock_now', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: '1', content: 'now' },
  ])
})

test('lastMessageAt stays on the user message while the agent keeps writing', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  const older = await ctx.sessions.create('older')
  const newer = await ctx.sessions.create('newer')
  await ctx.sessions.append(older.id, { type: 'user/message', text: '先问', kind: 'wake' })
  const spoken = (await ctx.sessions.require(older.id)).events.find((event) => event.type === 'user/message')
  assert.ok(spoken && spoken.type === 'user/message')
  await ctx.sessions.append(newer.id, { type: 'user/message', text: '后问', kind: 'wake' })
  await ctx.sessions.append(older.id, {
    type: 'assistant/message',
    text: '',
    tool_calls: [{ id: '1', name: 'clock_now', arguments: '{}' }],
  })
  await ctx.sessions.append(older.id, { type: 'tool/result', id: '1', name: 'clock_now', ok: true, detail: 'now' })
  await ctx.sessions.append(older.id, { type: 'assistant/message', text: '答完了' })
  const listed = await ctx.sessions.listSummaries()
  const row = listed.find((item) => item.id === older.id)
  assert.equal(row?.lastMessageAt, spoken.ts)
  assert.ok((row?.updatedAt ?? 0) >= spoken.ts)
  const dir = await mkdtemp(join(tmpdir(), 'cordis-spoken-'))
  const path = join(dir, 'sessions.sqlite')
  const sql = new Context()
  await sql.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  await sql.plugin(sessions)
  const sqlOlder = await sql.sessions.create('sql-older')
  await sql.sessions.append(sqlOlder.id, { type: 'user/message', text: '先问', kind: 'wake' })
  const sqlSpoken = (await sql.sessions.require(sqlOlder.id)).events.find((event) => event.type === 'user/message')
  assert.ok(sqlSpoken && sqlSpoken.type === 'user/message')
  await sql.sessions.append(sqlOlder.id, { type: 'assistant/message', text: '还在干活' })
  await sql.sessions.append(sqlOlder.id, { type: 'tool/call', id: '2', name: 'bash', arguments: '{}' })
  const sqlRow = (await sql.sessions.listSummaries()).find((item) => item.id === sqlOlder.id)
  assert.equal(sqlRow?.lastMessageAt, sqlSpoken.ts)
  assert.ok((sqlRow?.updatedAt ?? 0) >= sqlSpoken.ts)
})

test('sqlite session store round-trips and listSummaries skips full reload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cordis-sqlite-'))
  const path = join(dir, 'sessions.sqlite')
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  await ctx.plugin(sessions)
  const record = await ctx.sessions.create('sql1')
  await ctx.sessions.append('sql1', { type: 'user/message', text: 'sqlite hi', kind: 'wake' })
  await ctx.sessions.append('sql1', { type: 'assistant/message', text: 'ok' })
  await ctx.sessions.append('sql1', { type: 'turn/end', turn: 1, reason: 'complete' })
  const summaries = await ctx.sessions.listSummaries()
  assert.equal(summaries[0]?.id, 'sql1')
  assert.match(summaries[0]?.title ?? '', /^[墨栗赤橙金翠青蓝紫玫灰]/)
  assert.notEqual(summaries[0]?.title, 'sql1')
  assert.equal(summaries[0]?.eventCount, 4)
  assert.ok(Number(summaries[0]?.config?.createdAt) > 0)

  const ctx2 = new Context()
  await ctx2.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  const throughStore = await ctx2.sessionStore.peekSummaryAsync('sql1')
  assert.equal(throughStore?.id, 'sql1')
  assert.equal(throughStore?.title, summaries[0]?.title)
  assert.deepEqual(throughStore?.mascot, summaries[0]?.mascot)
  assert.equal(await ctx2.sessionStore.peekSummaryAsync('missing'), undefined)
  await ctx2.plugin(sessions)
  const throughSessions = await ctx2.sessions.peekSummaryAsync('sql1')
  assert.equal(throughSessions?.id, 'sql1')
  assert.equal(throughSessions?.title, throughStore?.title)
  const loaded = await ctx2.sessions.get('sql1')
  assert.equal(loaded?.id, record.id)
  assert.equal(loaded?.events.length, 4)
  assert.equal(loaded?.events.some((item) => item.type === 'assistant/message' && item.text === 'ok'), true)
})

test('reload heals open step/turn left by crash', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cordis-heal-'))
  const path = join(dir, 'sessions.sqlite')
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  await ctx.plugin(sessions)
  await ctx.sessions.create('heal1')
  await ctx.sessions.append('heal1', { type: 'user/message', text: 'go', kind: 'wake' })
  await ctx.sessions.append('heal1', { type: 'turn/start', turn: 1 })
  await ctx.sessions.append('heal1', { type: 'step/start', turn: 1, step: 0 })
  // simulate crash: no step/end, no turn/end

  const ctx2 = new Context()
  await ctx2.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  await ctx2.plugin(sessions)
  const loaded = await ctx2.sessions.get('heal1')
  assert.ok(loaded)
  const types = loaded!.events.map((item) => item.type)
  assert.equal(types.includes('step/end'), true)
  assert.equal(types.at(-1), 'turn/end')
  const end = loaded!.events.at(-1)
  assert.equal(end?.type, 'turn/end')
  if (end?.type === 'turn/end') {
    assert.equal(end.reason, 'host-restart')
    assert.equal(end.turn, 1)
  }
  // second get should not append again
  const again = await ctx2.sessions.get('heal1')
  assert.equal(again?.events.length, loaded!.events.length)

  const ctx3 = new Context()
  await ctx3.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  await ctx3.plugin(sessions)
  const persisted = await ctx3.sessions.get('heal1')
  assert.equal(persisted?.events.filter((item) => item.type === 'turn/end').length, 1)
  assert.equal(persisted?.events.filter((item) => item.type === 'step/end').length, 1)
})

test('reload heals orphan tool_calls so next LLM round is valid', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cordis-heal-tools-'))
  const path = join(dir, 'sessions.sqlite')
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  await ctx.plugin(sessions)
  await ctx.sessions.create('heal-tools')
  await ctx.sessions.append('heal-tools', { type: 'user/message', text: 'wake workers', kind: 'wake' })
  await ctx.sessions.append('heal-tools', { type: 'turn/start', turn: 1 })
  await ctx.sessions.append('heal-tools', { type: 'step/start', turn: 1, step: 0 })
  await ctx.sessions.append('heal-tools', {
    type: 'assistant/message',
    text: '',
    tool_calls: [{ id: 'call_1', name: 'session_wake', arguments: '{"text":"hi"}' }],
  })
  // crash before tool/result

  const ctx2 = new Context()
  await ctx2.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  await ctx2.plugin(sessions)
  const loaded = await ctx2.sessions.get('heal-tools')
  assert.ok(loaded)
  const result = loaded!.events.find((item) => item.type === 'tool/result')
  assert.equal(result?.type, 'tool/result')
  if (result?.type === 'tool/result') {
    assert.equal(result.id, 'call_1')
    assert.equal(result.ok, false)
  }
  const history = ctx2.sessions.deriveMessages('heal-tools')
  const assistant = history.find((item) => item.role === 'assistant' && item.tool_calls?.length)
  const tool = history.find((item) => item.role === 'tool' && item.tool_call_id === 'call_1')
  assert.ok(assistant)
  assert.ok(tool)
})

test('startup reload promotes stuck partial tool/result instead of leaving it skipped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cordis-heal-partial-'))
  const path = join(dir, 'sessions.sqlite')
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  await ctx.plugin(sessions)
  await ctx.sessions.create('chestnut')
  await ctx.sessions.append('chestnut', { type: 'user/message', text: 'ls', kind: 'wake' })
  await ctx.sessions.append('chestnut', { type: 'turn/start', turn: 2 })
  await ctx.sessions.append('chestnut', {
    type: 'assistant/message',
    text: '',
    tool_calls: [{ id: 'call_00_partial', name: 'bash', arguments: '{}' }],
  })
  await ctx.sessions.append('chestnut', {
    type: 'tool/result',
    id: 'call_00_partial',
    name: 'bash',
    ok: true,
    detail: 'file-a\n',
    partial: true,
  })
  await new Promise((resolve) => setTimeout(resolve, 120))

  const ctx2 = new Context()
  await ctx2.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  await ctx2.plugin(sessions)
  const loaded = await ctx2.sessions.get('chestnut')
  const results = loaded!.events.filter((item) => item.type === 'tool/result')
  assert.equal(results.length, 1)
  if (results[0]?.type === 'tool/result') {
    assert.equal(results[0].partial, undefined)
    assert.equal(results[0].detail, 'file-a\n')
    assert.equal(results[0].id, 'call_00_partial')
  }
  const history = ctx2.sessions.deriveMessages('chestnut')
  const assistantAt = history.findIndex((item) => item.role === 'assistant' && item.tool_calls?.[0]?.id === 'call_00_partial')
  assert.ok(assistantAt >= 0)
  assert.equal(history[assistantAt + 1]?.role, 'tool')
  assert.equal(history[assistantAt + 1]?.content, 'file-a\n')
})

test('fork copies the append-only log into a child session', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  const parent = await ctx.sessions.create()
  await ctx.sessions.append(parent.id, { type: 'user/message', text: 'keep', kind: 'wake' })
  await ctx.sessions.patchConfig(parent.id, {
    inspector: { tab: 'database:/pages', dbPaths: { 'database:/pages': '/database/pages' } },
  })
  const child = await ctx.sessions.fork(parent.id)
  assert.notEqual(child.id, parent.id)
  assert.equal(ctx.sessions.deriveMessages(child.id).some((item) => item.content === 'keep'), true)
  assert.equal(child.config?.inspector, undefined)
  await ctx.sessions.append(child.id, { type: 'assistant/message', text: 'child-only' })
  assert.equal((await ctx.sessions.require(parent.id)).events.some((item) => item.type === 'assistant/message'), false)
})

test('fork with upToSeq slices events at the chosen turn and names child as "<title>的副本"', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  const parent = await ctx.sessions.create(undefined, { title: '第一个' })
  await ctx.sessions.append(parent.id, { type: 'user/message', text: '第一条消息', kind: 'wake' })
  await ctx.sessions.append(parent.id, { type: 'turn/start', turn: 1 })
  await ctx.sessions.append(parent.id, { type: 'assistant/message', text: '第一条回复' })
  const turn1End = await ctx.sessions.append(parent.id, { type: 'turn/end', turn: 1, reason: 'complete' })
  await ctx.sessions.append(parent.id, { type: 'user/message', text: '第二条消息', kind: 'wake' })
  await ctx.sessions.append(parent.id, { type: 'turn/start', turn: 2 })
  await ctx.sessions.append(parent.id, { type: 'assistant/message', text: '第二条回复' })
  await ctx.sessions.append(parent.id, { type: 'turn/end', turn: 2, reason: 'complete' })

  const child = await ctx.sessions.fork(parent.id, undefined, { upToSeq: turn1End.seq })
  assert.equal(child.config?.title, '第一个的副本')
  const msgs = ctx.sessions.deriveMessages(child.id).map((item) => item.content)
  assert.equal(msgs.includes('第一条消息'), true)
  assert.equal(msgs.includes('第一条回复'), true)
  assert.equal(msgs.includes('第二条消息'), false)
  assert.equal(msgs.includes('第二条回复'), false)
  assert.deepEqual(
    child.events.map((event) => event.seq),
    child.events.map((_, idx) => idx),
  )
})

test('setProject binds host absolute path and clears it', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  const record = await ctx.sessions.create()
  const dir = await mkdtemp(join(tmpdir(), 'cordis-proj-'))
  const project = await ctx.sessions.setProject(record.id, { path: dir })
  assert.equal(project?.name, basename(dir))
  assert.equal(project?.path, await realpath(dir))
  assert.equal((await ctx.sessions.require(record.id)).project?.path, project?.path)
  const child = await ctx.sessions.fork(record.id)
  assert.equal(child.project?.path, project?.path)
  assert.equal(await ctx.sessions.setProject(record.id, null), undefined)
  assert.equal((await ctx.sessions.require(record.id)).project, undefined)
})

test('sqlite listSummaries keeps bound project for the sidebar', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cordis-sqlite-proj-'))
  const path = join(dir, 'sessions.sqlite')
  const projectDir = await mkdtemp(join(tmpdir(), 'cordis-proj-'))
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  await ctx.plugin(sessions)
  const record = await ctx.sessions.create()
  const project = await ctx.sessions.setProject(record.id, { path: projectDir })
  const listed = (await ctx.sessions.listSummaries()).find((item) => item.id === record.id)
  assert.equal(listed?.project?.path, project?.path)
  assert.equal(listed?.project?.name, project?.name)

  const ctx2 = new Context()
  await ctx2.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  await ctx2.plugin(sessions)
  const again = (await ctx2.sessions.listSummaries()).find((item) => item.id === record.id)
  assert.equal(again?.project?.path, project?.path)
})

test('delete removes session from store and cache', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  const record = await ctx.sessions.create()
  assert.equal(await ctx.sessions.delete(record.id), true)
  assert.equal(await ctx.sessions.get(record.id), undefined)
  assert.equal((await ctx.sessions.list()).includes(record.id), false)
  assert.equal(await ctx.sessions.delete(record.id), false)
})

test('listSummaries only returns sessions of the active workspace', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  const kept = await ctx.sessions.create('kept')
  const other = await ctx.sessions.create('other')
  const mine = new Set([`/agents\t${kept.id}`])
  const any = new Set([`/agents\t${kept.id}`, `/agents\t${other.id}`])
  let active = 'ws-a'
  const home = 'ws-home'
  class FakeAccount extends Service {
    store = {
      peekActiveWorkspaceId: () => active,
      activeWorkspaceIdAsync: async () => active,
      membershipAsync: async () => ({ active, home, mine, any }),
      attachAsync: async (workspaceId: string, collection: string, recordId: string) => {
        const key = `${collection}\t${recordId}`
        any.add(key)
        if (workspaceId === active) mine.add(key)
      },
    }
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(FakeAccount)
  assert.deepEqual(
    (await ctx.sessions.listSummaries()).map((item) => item.id),
    [kept.id],
  )
  assert.equal(await ctx.sessions.inWorkspaceAsync(other.id), false)
  active = 'ws-b'
  mine.clear()
  const created = await ctx.sessions.create('fresh')
  assert.equal(await ctx.sessions.inWorkspaceAsync(created.id), true)
  assert.deepEqual(
    (await ctx.sessions.listSummaries()).map((item) => item.id),
    [created.id],
  )
  active = home
  mine.clear()
  const legacy = await ctx.sessions.create('legacy')
  any.delete(`/agents\t${legacy.id}`)
  mine.delete(`/agents\t${legacy.id}`)
  assert.equal(await ctx.sessions.inWorkspaceAsync(legacy.id), true)
  assert.equal(await ctx.sessions.inWorkspaceAsync(other.id), false)
})

test('ensureDefaultSession creates exactly one session when the store is empty', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  const [first, second] = await Promise.all([
    ctx.sessions.ensureDefaultSession(),
    ctx.sessions.ensureDefaultSession(),
  ])
  assert.equal(first, second)
  assert.deepEqual(await ctx.sessions.list(), [first])
  assert.equal(await ctx.sessions.ensureDefaultSession(), first)
  assert.deepEqual(await ctx.sessions.list(), [first])
})

test('create/listSummaries/fork round-trip without a session type field', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  const chat = await ctx.sessions.create()
  const other = await ctx.sessions.create()
  assert.equal('type' in chat, false)
  assert.equal('type' in other, false)
  const summaries = await ctx.sessions.listSummaries()
  assert.equal(summaries.every((item) => !('type' in item)), true)
  const forked = await ctx.sessions.fork(other.id)
  assert.equal('type' in forked, false)
})

test('sqlite persists session records across reopen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cordis-type-'))
  const path = join(dir, 'sessions.sqlite')
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  await ctx.plugin(sessions)
  await ctx.sessions.create('persist-sql', { title: 'saved' })
  const ctx2 = new Context()
  await ctx2.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  await ctx2.plugin(sessions)
  const loaded = await ctx2.sessions.get('persist-sql')
  assert.equal(loaded?.id, 'persist-sql')
  assert.equal('type' in (loaded ?? {}), false)
  assert.equal((await ctx2.sessions.listSummaries())[0]?.id, 'persist-sql')
})

test('sqlite split sessions and events stay consistent across files', async () => {
  const { createRequire } = await import('node:module')
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  const dir = await mkdtemp(join(tmpdir(), 'cordis-split-sql-'))
  const path = join(dir, 'biu.sqlite')
  const eventsPath = join(dir, 'events.sqlite')
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  await ctx.plugin(sessions)
  await ctx.sessions.create('split1')
  await ctx.sessions.append('split1', { type: 'user/message', text: 'hi', kind: 'wake' })
  const sessionsDb = new DatabaseSync(path)
  const eventsDb = new DatabaseSync(eventsPath)
  const sessionRow = sessionsDb.prepare('SELECT event_count FROM agents WHERE id = ?').get('split1') as
    | { event_count: number }
    | undefined
  const eventRows = eventsDb.prepare('SELECT COUNT(*) AS n FROM events WHERE agent_id = ?').get('split1') as
    | { n: number }
    | undefined
  sessionsDb.close()
  eventsDb.close()
  assert.equal(sessionRow?.event_count, 2)
  assert.equal(Number(eventRows?.n), 2)
})

test('sqlite drops leftover sessions.type column', async () => {
  const { createRequire } = await import('node:module')
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  const dir = await mkdtemp(join(tmpdir(), 'cordis-drop-type-'))
  const path = join(dir, 'sessions.sqlite')
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      project_json TEXT,
      event_count INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0,
      type TEXT NOT NULL DEFAULT 'live'
    );
    CREATE TABLE events (
      agent_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      ts INTEGER NOT NULL,
      type TEXT NOT NULL,
      event_json TEXT NOT NULL,
      PRIMARY KEY (agent_id, seq)
    );
  `)
  db.prepare(
    'INSERT INTO sessions (id, version, title, type, event_count, updated_at) VALUES (?, 1, ?, ?, 0, 1)',
  ).run('legacy', 'old', 'live')
  db.close()

  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  await ctx.plugin(sessions)
  const opened = new DatabaseSync(path)
  const cols = (opened.prepare('PRAGMA table_info(agents)').all() as Array<{ name: string }>).map((row) => row.name)
  opened.close()
  assert.equal(cols.includes('type'), false)
  assert.equal('type' in ((await ctx.sessions.get('legacy')) ?? {}), false)
})


test('estimateTokens approximates ascii and cjk', () => {
  // 英文 ~1/4 字符；800 英文 → ~200 token
  const ascii = estimateTokens('a'.repeat(800))
  assert.ok(ascii >= 150 && ascii <= 250, `ascii tokens=${ascii}`)
  // 中文 ~1/1.5 字符；150 中文 → ~100 token
  const cjk = estimateTokens('测'.repeat(150))
  assert.ok(cjk >= 70 && cjk <= 130, `cjk tokens=${cjk}`)
})

test('applyContextBudget: within budget returns unchanged (cache-friendly)', () => {
  const msgs: LlmMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hello'.repeat(100) },
    { role: 'assistant', content: 'hi' },
  ]
  const out = applyContextBudget(msgs, 1_000_000)
  assert.equal(out, msgs) // 引用相同 → 原样返回
})

test('applyContextBudget: over budget keeps head + recent tail', () => {
  const mk = (i: number): LlmMessage => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: ('block-' + i).padEnd(400, 'x') })
  const msgs: LlmMessage[] = [{ role: 'system', content: 'SYS' }, ...Array.from({ length: 20 }, (_, i) => mk(i))]
  const out = applyContextBudget(msgs, 100, 4)
  // 保留 system + 最近 4 条，其余丢弃
  assert.equal(out[0]?.role, 'system')
  assert.ok(out.length <= 5)
  assert.equal(out[out.length - 1], msgs[msgs.length - 1]) // 最新保留
  // 中间的旧消息被丢弃
  assert.ok(out.length < msgs.length)
})

test('applyContextBudget does not split assistant tool_calls from their tool results', () => {
  const msgs: LlmMessage[] = [
    { role: 'system', content: 'SYS' },
    { role: 'user', content: 'old-'.padEnd(400, 'x') },
    { role: 'assistant', content: 'old-a'.padEnd(400, 'x') },
    { role: 'user', content: 'run' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'call_x', type: 'function', function: { name: 'bash', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'call_x', content: 'out' },
    { role: 'user', content: 'wake' },
  ]
  const out = applyContextBudget(msgs, 80, 2)
  const assistant = out.find((item) => item.role === 'assistant' && item.tool_calls?.length)
  const toolAt = out.findIndex((item) => item.role === 'tool' && item.tool_call_id === 'call_x')
  assert.ok(assistant)
  assert.ok(toolAt > 0)
  assert.equal(out[toolAt - 1], assistant)
})

test('deriveMessages projects pasted images as multimodal content', () => {
  const events: SessionEvent[] = [
    { type: 'session/open', version: 1, seq: 0, ts: 0 },
    {
      type: 'user/message',
      text: '看看这张图',
      kind: 'wake',
      seq: 1,
      ts: 1,
      images: [{ name: 'shot.png', mime: 'image/png', url: 'data:image/png;base64,abc' }],
    },
  ]
  const out = deriveMessages(events)
  const user = out.find((item) => item.role === 'user')
  assert.ok(Array.isArray(user?.content))
  const parts = user?.content as Array<{ type: string; text?: string; image_url?: { url: string } }>
  assert.equal(parts[0]?.type, 'text')
  assert.equal(parts[0]?.text, '看看这张图')
  assert.equal(parts[1]?.type, 'image_url')
  assert.equal(parts[1]?.image_url?.url, 'data:image/png;base64,abc')
})

test('quarantineLlmImages only flags the model projection and keeps pictures in the log', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  const record = await ctx.sessions.create()
  await ctx.sessions.append(record.id, {
    type: 'user/message',
    text: '看看',
    kind: 'wake',
    images: [{ name: 'shot.png', mime: 'image/png', url: 'data:image/png;base64,abc' }],
  })
  await ctx.sessions.quarantineLlmImages(record.id)
  assert.equal(ctx.sessions.llmImagesBlocked(record.id), true)
  const stored = (await ctx.sessions.require(record.id)).events.find((item) => item.type === 'user/message')
  assert.equal(stored?.type === 'user/message' && stored.images?.length, 1)
})

test('quarantineLlmImages with seqs only omits those pictures from the projection', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  const record = await ctx.sessions.create()
  const first = await ctx.sessions.append(record.id, {
    type: 'user/message',
    text: '旧图',
    kind: 'wake',
    images: [{ name: 'old.png', mime: 'image/png', url: 'data:image/png;base64,old' }],
  })
  await ctx.sessions.append(record.id, { type: 'assistant/message', text: '上次已经回过了' })
  const second = await ctx.sessions.append(record.id, {
    type: 'user/message',
    text: '新图',
    kind: 'wake',
    images: [{ name: 'new.png', mime: 'image/png', url: 'data:image/png;base64,new' }],
  })
  await ctx.sessions.quarantineLlmImages(record.id, [second.seq])
  assert.equal(ctx.sessions.llmImagesBlocked(record.id), true)
  const derived = ctx.sessions.deriveMessages(record.id)
  const users = derived.filter((item) => item.role === 'user')
  assert.equal(Array.isArray(users[0]?.content), true)
  assert.equal(users[1]?.content, '新图')
  assert.equal((await ctx.sessions.require(record.id)).config?.skipLlmImages, undefined)
  await ctx.sessions.allowLlmImages(record.id)
  assert.equal((await ctx.sessions.require(record.id)).config?.omitImageSeqs?.includes(second.seq), true)
  assert.equal(first.seq !== second.seq, true)
})

test('deriveMessages does not project svg data URLs as image_url', () => {
  const events: SessionEvent[] = [
    { type: 'session/open', version: 1, seq: 0, ts: 0 },
    {
      type: 'user/message',
      text: 'logo',
      kind: 'wake',
      seq: 1,
      ts: 1,
      images: [{ name: 'logo.svg', mime: 'image/png', url: 'data:image/svg+xml;base64,PHN2Zz4=' }],
    },
  ]
  const out = deriveMessages(events)
  const user = out.find((item) => item.role === 'user')
  assert.equal(user?.content, 'logo')
})

test('deriveMessages honors db_action compact as new prefix', () => {
  const events: SessionEvent[] = [
    { type: 'session/open', version: 1, seq: 0, ts: 0 },
    { type: 'system/prompt', text: 'SYS', seq: 1, ts: 1 },
    { type: 'user/message', text: '旧的早期消息A', kind: 'wake', seq: 2, ts: 2 },
    { type: 'assistant/message', text: '早期回答B', seq: 3, ts: 3 },
    {
      type: 'tool/call',
      id: 't1',
      name: 'db_action',
      arguments: JSON.stringify({
        path: '/agents/s1',
        action: 'compact',
        args: { text: '摘要：聊了早期内容' },
      }),
      seq: 4,
      ts: 4,
    },
    { type: 'user/message', text: '压缩后的新问题', kind: 'wake', seq: 5, ts: 5 },
  ]
  const out = deriveMessages(events as any)
  const joined = out.map((m) => (typeof m.content === 'string' ? m.content : '')).join('|')
  assert.ok(joined.includes('压缩后的新问题'))
  assert.ok(joined.includes('摘要：聊了早期内容'))
  assert.ok(!joined.includes('旧的早期消息A'))
  assert.ok(!joined.includes('早期回答B'))
})

test('deriveMessages honors context_compact_submit tool/call as new prefix', () => {
  const events: SessionEvent[] = [
    { type: 'session/open', version: 1, seq: 0, ts: 0 },
    { type: 'system/prompt', text: 'SYS', seq: 1, ts: 1 },
    { type: 'user/message', text: '旧的早期消息A', kind: 'wake', seq: 2, ts: 2 },
    { type: 'assistant/message', text: '早期回答B', seq: 3, ts: 3 },
    { type: 'tool/call', id: 't1', name: 'context_compact_submit', arguments: JSON.stringify({ text: '摘要：聊了早期内容' }), seq: 4, ts: 4 },
    { type: 'user/message', text: '压缩后的新问题', kind: 'wake', seq: 5, ts: 5 },
  ]
  const out = deriveMessages(events as any)
  const joined = out.map((m) => typeof m.content === 'string' ? m.content : '').join('|')
  // 压缩点后的新对话保留；摘要作为前缀；旧历史不重复出现
  assert.ok(joined.includes('压缩后的新问题'))
  assert.ok(joined.includes('摘要：聊了早期内容'))
  assert.ok(!joined.includes('旧早期消息A'))
  assert.ok(!joined.includes('早期回答B'))
})

test('deriveMessages context_clear wipes history with no summary prefix', () => {
  const events: SessionEvent[] = [
    { type: 'session/open', version: 1, seq: 0, ts: 0 },
    { type: 'system/prompt', text: 'SYS', seq: 1, ts: 1 },
    { type: 'user/message', text: '旧的早期消息A', kind: 'wake', seq: 2, ts: 2 },
    { type: 'assistant/message', text: '早期回答B', seq: 3, ts: 3 },
    { type: 'tool/call', id: 't1', name: 'context_clear', arguments: '{}', seq: 4, ts: 4 },
    { type: 'user/message', text: '清空后的新问题', kind: 'wake', seq: 5, ts: 5 },
  ]
  const out = deriveMessages(events as any)
  const joined = out.map((m) => typeof m.content === 'string' ? m.content : '').join('|')
  // 清空后：旧历史与任何摘要前缀都不该出现，只保留清空点之后的新消息
  assert.ok(joined.includes('清空后的新问题'))
  assert.ok(!joined.includes('旧的早期消息A'))
  assert.ok(!joined.includes('早期回答B'))
  assert.ok(!joined.includes('摘要'))
})

function ev(partial: Partial<SessionEvent> & { type: string; seq: number }): SessionEvent {
  return { ...(partial as SessionEvent), ts: partial.seq ?? partial.ts ?? 0 }
}

test('statInputComposition: empty events returns zeros', () => {
  assert.deepEqual(statInputComposition([]), { totalChars: 0, histChars: 0, curChars: 0, histPct: 0 })
})

test('statInputComposition: pure current turn (hist=0, cur=1)', () => {
  const events = [
    ev({ type: 'system/prompt', text: 'sys-prompt', seq: 0 }),
    ev({ type: 'turn/start', turn: 2, seq: 1 }),
    ev({ type: 'user/message', text: 'hello', kind: 'wake', seq: 2 }),
    ev({ type: 'assistant/message', text: 'hi!', seq: 3 }),
    // 无更早 turn，turn2 进行中（未 end）：全部计入本次(cur)
  ]
  const out = statInputComposition(events)
  assert.equal(out.histChars, 0)
  assert.equal(out.curChars, 'sys-prompt'.length + 'hello'.length + 'hi!'.length)
  assert.equal(out.histPct, 0)
  assert.equal(1 - out.histPct, 1) // curPct 由 1-histPct 推出
  assert.equal(out.curChars, out.totalChars)
})

test('statInputComposition: idle single completed turn -> that turn is "this" (not all hist)', () => {
  const events = [
    ev({ type: 'turn/start', turn: 1, seq: 0 }),
    ev({ type: 'user/message', text: 'what-is-this', kind: 'wake', seq: 1 }),
    ev({ type: 'assistant/message', text: 'answer', seq: 2 }),
    ev({ type: 'turn/end', turn: 1, reason: 'complete', seq: 3 }),
  ]
  const out = statInputComposition(events)
  // idle 时最近一次已完成 turn 即「本次」，而非全部算历史（否则 histPct 失真≈99%）
  assert.equal(out.curChars, 'what-is-this'.length + 'answer'.length)
  assert.equal(out.histChars, 0)
  assert.equal(out.histPct, 0)
  assert.equal(1 - out.histPct, 1)
})

test('statInputComposition: mixed history + current turn (sum to 1)', () => {
  const events = [
    ev({ type: 'turn/start', turn: 1, seq: 0 }),
    ev({ type: 'user/message', text: 'old-question', kind: 'wake', seq: 1 }),
    ev({ type: 'tool/call', id: 'c1', name: 'clock_now', arguments: '{"a":1}', seq: 2 }),
    ev({ type: 'tool/result', id: 'c1', name: 'clock_now', ok: true, detail: '2024', seq: 3 }),
    ev({ type: 'assistant/message', text: 'old-answer', tool_calls: [{ id: 'c1', name: 'clock_now', arguments: '{"a":1}' }], seq: 4 }),
    ev({ type: 'turn/end', turn: 1, reason: 'complete', seq: 5 }),
    // 当前进行中的 turn 2（未 end）
    ev({ type: 'turn/start', turn: 2, seq: 6 }),
    ev({ type: 'system/prompt', text: 'SYS', seq: 7 }),
    ev({ type: 'user/message', text: 'new-question', kind: 'wake', seq: 8 }),
  ]
  const out = statInputComposition(events)
  assert.equal(out.histChars, 'old-question'.length + '{"a":1}'.length + '2024'.length + 'old-answer'.length + '{"a":1}'.length)
  assert.equal(out.curChars, 'SYS'.length + 'new-question'.length)
  assert.equal(out.totalChars, out.histChars + out.curChars)
  assert.ok(out.histPct > 0 && out.histPct < 1) // curPct=1-histPct 亦 >0
})

test('statInputComposition: system prompt counts toward current turn and system/compact resets prior history', () => {
  const promptEvents = [
    ev({ type: 'turn/start', turn: 1, seq: 0 }),
    ev({ type: 'user/message', text: 'u', kind: 'wake', seq: 1 }),
    ev({ type: 'turn/end', turn: 1, reason: 'complete', seq: 2 }),
    ev({ type: 'system/prompt', text: 'SYS-PROMPT', seq: 3 }),
  ]
  const outPrompt = statInputComposition(promptEvents)
  assert.equal(outPrompt.curChars, 'SYS-PROMPT'.length + 'u'.length)
  assert.equal(outPrompt.histChars, 0)

  const compactEvents = [
    ev({ type: 'turn/start', turn: 1, seq: 0 }),
    ev({ type: 'user/message', text: 'old-turn-content', kind: 'wake', seq: 1 }),
    ev({ type: 'turn/end', turn: 1, reason: 'complete', seq: 2 }),
    ev({ type: 'system/compact', text: 'COMPACTED-META', seq: 3 }),
  ]
  // system/compact 作为压缩点裁掉更早 turn，同时摘要文本计入本次(cur)
  const outCompact = statInputComposition(compactEvents)
  assert.equal(outCompact.curChars, 'COMPACTED-META'.length)
  assert.equal(outCompact.histChars, 0)
})

test('deriveMessages honors system/compact summary and hard clear (empty text)', () => {
  const withSummary = deriveMessages([
    ev({ type: 'system/prompt', text: 'SYS', seq: 0 }),
    ev({ type: 'user/message', text: 'old-q', kind: 'wake', seq: 1 }),
    ev({ type: 'assistant/message', text: 'old-a', seq: 2 }),
    ev({ type: 'system/compact', text: 'SUMMARY-1', seq: 3 }),
    ev({ type: 'user/message', text: 'new-q', kind: 'wake', seq: 4 }),
  ])
  assert.deepEqual(
    withSummary.map((m) => [m.role, m.content]),
    [
      ['system', 'SYS'],
      ['system', '[已压缩的历史摘要] SUMMARY-1'],
      ['user', 'new-q'],
    ],
  )

  const afterClear = deriveMessages([
    ev({ type: 'system/prompt', text: 'SYS', seq: 0 }),
    ev({ type: 'user/message', text: 'old-q', kind: 'wake', seq: 1 }),
    ev({ type: 'system/compact', text: 'OLD-SUMMARY', seq: 2 }),
    ev({ type: 'system/compact', text: '', seq: 3 }),
    ev({ type: 'user/message', text: 'fresh-q', kind: 'wake', seq: 4 }),
  ])
  assert.deepEqual(
    afterClear.map((m) => [m.role, m.content]),
    [
      ['system', 'SYS'],
      ['user', 'fresh-q'],
    ],
  )
})

test('statInputComposition: idle with multiple turns -> latest turn is "this", earlier are hist', () => {
  const events = [
    // 更早的历史 turn 1（已完成）
    ev({ type: 'turn/start', turn: 1, seq: 0 }),
    ev({ type: 'user/message', text: 'early-qq', kind: 'wake', seq: 1 }),
    ev({ type: 'assistant/message', text: 'early-aa', seq: 2 }),
    ev({ type: 'turn/end', turn: 1, reason: 'complete', seq: 3 }),
    // 最近一次 turn 2（已完成，idle）
    ev({ type: 'turn/start', turn: 2, seq: 4 }),
    ev({ type: 'user/message', text: 'latest-qq', kind: 'wake', seq: 5 }),
    ev({ type: 'assistant/message', text: 'latest-aa', seq: 6 }),
    ev({ type: 'turn/end', turn: 2, reason: 'complete', seq: 7 }),
    ev({ type: 'system/prompt', text: 'SYS', seq: 8 }),
  ]
  const out = statInputComposition(events)
  // 本次(cur) = turn2 + system；历史 = turn1
  assert.equal(out.histChars, 'early-qq'.length + 'early-aa'.length)
  assert.equal(out.curChars, 'SYS'.length + 'latest-qq'.length + 'latest-aa'.length)
  assert.ok(out.totalChars > out.histChars) // 本次占比 >50%（最近一次交互为主），非 99% 历史
  assert.ok(out.histPct < 0.5) // curPct=1-histPct > 0.5
})

test('append coalesces live partial tool/result for the same id', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  const record = await ctx.sessions.create()
  await ctx.sessions.append(record.id, {
    type: 'assistant/message',
    text: '',
    tool_calls: [{ id: 'c1', name: 'web_search', arguments: '{}' }],
  })
  const first = await ctx.sessions.append(record.id, {
    type: 'tool/result',
    id: 'c1',
    name: 'web_search',
    ok: true,
    detail: '{"sources":[]}',
    partial: true,
  })
  const second = await ctx.sessions.append(record.id, {
    type: 'tool/result',
    id: 'c1',
    name: 'web_search',
    ok: true,
    detail: '{"sources":[{"url":"https://example.com"}]}',
    partial: true,
  })
  const final = await ctx.sessions.append(record.id, {
    type: 'tool/result',
    id: 'c1',
    name: 'web_search',
    ok: true,
    detail: '{"sources":[{"url":"https://example.com"}]}',
  })
  const events = (await ctx.sessions.require(record.id)).events
  const results = events.filter((event) => event.type === 'tool/result')
  assert.equal(results.length, 1)
  assert.equal(second.seq, first.seq)
  assert.equal(final.seq, first.seq)
  assert.equal(results[0]?.partial, undefined)
  assert.deepEqual(
    deriveMessages(events).filter((item) => item.role === 'tool'),
    [{ role: 'tool', tool_call_id: 'c1', content: '{"sources":[{"url":"https://example.com"}]}' }],
  )
})

test('append coalesces live tool/call arguments for the same id', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  const record = await ctx.sessions.create()
  const first = await ctx.sessions.append(record.id, {
    type: 'tool/call',
    id: 'c1',
    name: 'db_update',
    arguments: '{',
  })
  const second = await ctx.sessions.append(record.id, {
    type: 'tool/call',
    id: 'c1',
    name: 'db_update',
    arguments: '{"title":"hi"}',
  })
  const events = (await ctx.sessions.require(record.id)).events
  const calls = events.filter((event) => event.type === 'tool/call')
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.arguments, '{"title":"hi"}')
  assert.equal(second.seq, first.seq)
})

test('statInputComposition: honors compact point (starts counting after it)', () => {
  const events = [
    ev({ type: 'turn/start', turn: 1, seq: 0 }),
    ev({ type: 'user/message', text: 'early-msg-aaaa', kind: 'wake', seq: 1 }),
    ev({ type: 'tool/call', id: 't1', name: 'context_compact_submit', arguments: JSON.stringify({ text: '摘要' }), seq: 2 }),
    ev({ type: 'turn/start', turn: 2, seq: 3 }),
    ev({ type: 'user/message', text: 'after-compact', kind: 'wake', seq: 4 }),
  ]
  const out = statInputComposition(events)
  // 压缩点前的 early-msg-aaaa 不计入；只从压缩点后开算
  assert.equal(out.histChars + out.curChars, 'after-compact'.length)
  assert.equal(out.curChars, 'after-compact'.length)
})

test('two accounts do not see each others sessions', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  const dir = mkdtempSync(join(tmpdir(), 'biu-account-sessions-'))
  const collabDriver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  const collab = new CollabStore(collabDriver)
  try {
    class AccountBridge extends Service {
      store = collab
      constructor(inner: Context) {
        super(inner, 'account')
      }
    }
    await ctx.plugin(AccountBridge)
    const ada = await collab.registerAsync('', Date.now(), 'secret1', 'ada@example.com')
    const bob = await collab.registerAsync('', Date.now(), 'secret1', 'bob@example.com')
    await collab.enterAsync(ada.id)
    await collab.enterAsync(bob.id)
    const adaSession = await runWithAccount(ada.id, () => ctx.sessions.create('ada-session'))
    const bobSession = await runWithAccount(bob.id, () => ctx.sessions.create('bob-session'))
    const adaList = await runWithAccount(ada.id, () => ctx.sessions.listSummaries())
    const bobList = await runWithAccount(bob.id, () => ctx.sessions.listSummaries())
    assert.deepEqual(adaList.map((item) => item.id), [adaSession.id])
    assert.deepEqual(bobList.map((item) => item.id), [bobSession.id])
    assert.equal(await runWithAccount(bob.id, () => ctx.sessions.inWorkspaceAsync(adaSession.id)), false)
    assert.equal(await runWithAccount(ada.id, () => ctx.sessions.inWorkspaceAsync(bobSession.id)), false)
  } finally {
    await collabDriver.close()
  }
})

test('a view grant lets the other member see an inherited session', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  const dir = mkdtempSync(join(tmpdir(), 'biu-view-sessions-'))
  const collabDriver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  const collab = new CollabStore(collabDriver)
  try {
    class AccountBridge extends Service {
      store = collab
      constructor(inner: Context) {
        super(inner, 'account')
      }
    }
    await ctx.plugin(AccountBridge)
    const ada = await collab.registerAsync('', Date.now(), 'secret1', 'view-ada@example.com')
    const bob = await collab.registerAsync('', Date.now(), 'secret1', 'view-bob@example.com')
    await collab.enterAsync(ada.id)
    await collab.enterAsync(bob.id)
    const adaSession = await runWithAccount(ada.id, () => ctx.sessions.create('ada-shared'))
    const sharedId = adaSession.id
    ctx.sessions.viewAccess = (id) => id === sharedId
    const bobList = await runWithAccount(bob.id, () => ctx.sessions.listSummaries())
    assert.deepEqual(bobList.map((item) => item.id), [sharedId])
    assert.equal(await runWithAccount(bob.id, () => ctx.sessions.inWorkspaceAsync(sharedId)), true)
  } finally {
    await collabDriver.close()
  }
})

test('deriveMessages projects raster artifact image URLs and rejects svg artifact URLs', () => {
  const events: SessionEvent[] = [
    { type: 'session/open', version: 1, seq: 0, ts: 0 },
    {
      type: 'user/message',
      text: '看图',
      kind: 'wake',
      seq: 1,
      ts: 1,
      images: [
        { name: 'shot.png', mime: 'image/png', url: '/api/agents/s1/artifacts/shot.png' },
        { name: 'logo.svg', mime: 'image/svg+xml', url: '/api/agents/s1/artifacts/logo.svg' },
      ],
    },
  ]
  const out = deriveMessages(events)
  const user = out.find((item) => item.role === 'user')
  assert.ok(Array.isArray(user?.content))
  const parts = user?.content as Array<{ type: string; text?: string; image_url?: { url: string } }>
  assert.equal(parts.length, 2)
  assert.equal(parts[1]?.image_url?.url, '/api/agents/s1/artifacts/shot.png')
})

test('append persists system/prompt without broadcasting full text over agent/event WS', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  const emitted: Array<{ agentId: string; type: string }> = []
  ctx.on('agent/event', (payload) => {
    emitted.push({ agentId: payload.agentId, type: payload.event.type })
  })
  const record = await ctx.sessions.create()
  const promptText = 'SYSTEM PROMPT '.repeat(2000)
  const appended = await ctx.sessions.append(record.id, { type: 'system/prompt', text: promptText })
  await ctx.sessions.append(record.id, { type: 'user/message', text: 'hello', kind: 'wake' })

  assert.equal(emitted.some((item) => item.type === 'system/prompt'), false)
  assert.equal(emitted.some((item) => item.type === 'user/message'), true)
  const fetched = await ctx.sessions.getEvent(record.id, appended.seq)
  assert.equal(fetched?.type, 'system/prompt')
  assert.equal(fetched?.type === 'system/prompt' && fetched.text, promptText)
})

test('assistant/chunk streaming skips SQLite writes, coalesces in memory, and compacts once assistant/message persists', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cordis-stream-storm-'))
  const path = join(dir, 'biu.sqlite')
  const eventsPath = join(dir, 'events.sqlite')
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  await ctx.plugin(sessions)

  const record = await ctx.sessions.create('stream-1')
  let saves = 0
  const origSave = ctx.sessionStore.save.bind(ctx.sessionStore)
  ctx.sessionStore.save = async (rec) => {
    saves += 1
    return origSave(rec)
  }

  const emitted: SessionEvent[] = []
  ctx.on('agent/event', (payload) => {
    emitted.push(payload.event)
  })

  // Stream reasoning + text chunks: ZERO SQLite writes during streaming
  await ctx.sessions.append(record.id, { type: 'assistant/chunk', text: '先', channel: 'reasoning' })
  await ctx.sessions.append(record.id, { type: 'assistant/chunk', text: '想', channel: 'reasoning' })
  await ctx.sessions.append(record.id, { type: 'assistant/chunk', text: '你' })
  await ctx.sessions.append(record.id, { type: 'assistant/chunk', text: '好' })
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(saves, 0)

  // WS emitted each delta with distinct seqs so frontend upsertEvent never drops deltas
  assert.equal(emitted.length, 4)
  assert.equal(new Set(emitted.map((e) => e.seq)).size, 4)

  // In-memory events coalesced into 1 reasoning chunk + 1 transient text chunk
  const midStream = (await ctx.sessions.get(record.id))!.events
  const midChunks = midStream.filter((e) => e.type === 'assistant/chunk')
  assert.equal(midChunks.length, 2)
  assert.equal(midChunks[0]?.type === 'assistant/chunk' && midChunks[0].text, '先想')
  assert.equal(midChunks[1]?.type === 'assistant/chunk' && midChunks[1].text, '你好')

  // Persisting assistant/message triggers ONE save, compacts transient text chunk, preserves reasoning chunk
  const msg = await ctx.sessions.append(record.id, { type: 'assistant/message', text: '你好' })
  assert.equal(saves, 1)
  assert.ok(msg.seq >= 0)
  const finalEvents = (await ctx.sessions.get(record.id))!.events
  assert.equal(finalEvents.some((e) => e.type === 'assistant/chunk' && e.channel !== 'reasoning'), false)
  const reasoningChunks = finalEvents.filter((e) => e.type === 'assistant/chunk' && e.channel === 'reasoning')
  assert.equal(reasoningChunks.length, 1)
  assert.equal(reasoningChunks[0]?.type === 'assistant/chunk' && reasoningChunks[0].text, '先想')

  // Reopen from SQLite: exact same compacted log with sequential non-negative seqs
  const ctx2 = new Context()
  await ctx2.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  await ctx2.plugin(sessions)
  const reloaded = (await ctx2.sessions.get(record.id))!.events
  assert.deepEqual(
    reloaded.map((e) => e.type),
    ['session/open', 'assistant/chunk', 'assistant/message'],
  )
  assert.deepEqual(
    reloaded.map((e) => e.seq),
    [0, 1, 2],
  )

  // Interleaved text chunk followed by reasoning chunk must promote the earlier text chunk
  // so no negative seq is ever trapped in the middle of record.events
  const r2 = await ctx.sessions.create('stream-interleaved')
  await ctx.sessions.append(r2.id, { type: 'assistant/chunk', text: 'draft' })
  await ctx.sessions.append(r2.id, { type: 'assistant/chunk', text: 'rethink', channel: 'reasoning' })
  await ctx.sessions.append(r2.id, { type: 'assistant/chunk', text: 'final' })
  await ctx.sessions.append(r2.id, { type: 'assistant/message', text: 'final' })
  const interleavedEvents = (await ctx.sessions.get(r2.id))!.events
  assert.equal(interleavedEvents.every((e) => e.seq >= 0), true)
  assert.deepEqual(
    interleavedEvents.map((e) => e.seq),
    [0, 1, 2, 3],
  )
})

test('tool/result partial persisted then finalized in-place rewrites SQLite cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cordis-partial-res-'))
  const path = join(dir, 'biu.sqlite')
  const eventsPath = join(dir, 'events.sqlite')
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  await ctx.plugin(sessions)

  const record = await ctx.sessions.create('tool-res-1')
  await ctx.sessions.append(record.id, {
    type: 'assistant/message',
    text: '',
    tool_calls: [{ id: 'tc1', name: 'bash', arguments: '{}' }],
  })
  await ctx.sessions.append(record.id, {
    type: 'tool/result',
    id: 'tc1',
    name: 'bash',
    ok: true,
    detail: 'running...',
    partial: true,
  })
  // Wait for scheduled persist of partial tool/result
  await new Promise((r) => setTimeout(r, 120))
  // Finalize in-place (same eventCount & seq)
  await ctx.sessions.append(record.id, {
    type: 'tool/result',
    id: 'tc1',
    name: 'bash',
    ok: true,
    detail: 'done!',
  })

  const ctx2 = new Context()
  await ctx2.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path }), ownsSqlDriver: true })
  await ctx2.plugin(sessions)
  const loaded = await ctx2.sessions.get(record.id)
  const res = loaded?.events.find((e) => e.type === 'tool/result')
  assert.equal(res?.type, 'tool/result')
  if (res?.type === 'tool/result') {
    assert.equal(res.detail, 'done!')
    assert.equal(res.partial, undefined)
  }
})

test('SessionsService.cache evicts idle heavy sessions under byte budget', async () => {
  const prevBytes = process.env.BIU_SESSION_CACHE_MAX_BYTES
  process.env.BIU_SESSION_CACHE_MAX_BYTES = '4096'
  try {
    const ctx = new Context()
    await ctx.plugin(sessionStore, { driver: 'memory' })
    await ctx.plugin(sessions)

    const s1 = await ctx.sessions.create('heavy-1')
    await ctx.sessions.append(s1.id, {
      type: 'user/message',
      text: 'img',
      kind: 'wake',
      images: [{ name: 'a.png', mime: 'image/png', url: `data:image/png;base64,${'A'.repeat(3000)}` }],
    })
    assert.ok(ctx.sessions.peek(s1.id))

    const s2 = await ctx.sessions.create('heavy-2')
    await ctx.sessions.append(s2.id, {
      type: 'user/message',
      text: 'img2',
      kind: 'wake',
      images: [{ name: 'b.png', mime: 'image/png', url: `data:image/png;base64,${'B'.repeat(3000)}` }],
    })
    // s1 should be evicted to keep total cache bytes within 4096 while s2 remains cached
    assert.equal(ctx.sessions.peek(s1.id), undefined)
    assert.ok(ctx.sessions.peek(s2.id))
    // Reloading s1 from store still works seamlessly
    const reloaded = await ctx.sessions.get(s1.id)
    assert.equal(reloaded?.id, s1.id)
  } finally {
    if (prevBytes === undefined) delete process.env.BIU_SESSION_CACHE_MAX_BYTES
    else process.env.BIU_SESSION_CACHE_MAX_BYTES = prevBytes
  }
})

test('SessionsService.patchConfig and delete emit session/config-changed & session/deleted handled by AcpRuntimeService without ctx.get(agentLoop)', async () => {
  const { AcpRuntimeService } = await import('./acp/runtime.ts')
  const ctx = new Context()
  const disposed: string[] = []
  const modelUpdates: Array<[string, string]> = []
  const optionUpdates: Array<[string, string, string]> = []
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  const acpRuntime = new AcpRuntimeService(ctx)
  acpRuntime.disposeSession = (id: string) => {
    disposed.push(id)
    return true
  }
  acpRuntime.setModel = async (id: string, model: string) => {
    modelUpdates.push([id, model])
    return true
  }
  acpRuntime.setConfigOption = async (id: string, configId: string, value: string) => {
    optionUpdates.push([id, configId, value])
    return true
  }

  const record = await ctx.sessions.create('acp-switch')
  // 1. native -> codex ACP
  await ctx.sessions.patchConfig(record.id, {
    runtime: 'acp',
    acp: { preset: 'codex', command: 'npx', args: ['-y', '@zed-industries/codex-acp'] },
  })
  // 2. same ACP engine, change sub-model + configOption AFTER cache eviction -> hot sync still sees true prev!
  ctx.sessions.invalidateCache(record.id)
  assert.equal(ctx.sessions.peek(record.id), undefined)
  await ctx.sessions.patchConfig(record.id, {
    runtime: 'acp',
    acp: {
      preset: 'codex',
      command: 'npx',
      args: ['-y', '@zed-industries/codex-acp'],
      model: 'gpt-5.4',
      configOptions: { thought_level: 'high' },
    },
  })
  assert.deepEqual(modelUpdates, [[record.id, 'gpt-5.4']])
  assert.deepEqual(optionUpdates, [[record.id, 'thought_level', 'high']])
  // 3. codex ACP -> claude-code ACP AFTER cache eviction -> still disposes old ACP process!
  ctx.sessions.invalidateCache(record.id)
  assert.equal(ctx.sessions.peek(record.id), undefined)
  await ctx.sessions.patchConfig(record.id, {
    runtime: 'acp',
    acp: { preset: 'claude-code', command: 'npx', args: ['-y', '@zed-industries/claude-code-acp'] },
  })
  // 4. claude-code ACP -> native -> disposes ACP process
  const backToNative = await ctx.sessions.patchConfig(record.id, { runtime: 'native' })
  assert.equal(backToNative.config?.runtime, undefined)
  // 5. delete -> disposes ACP process via session/deleted
  const deleted = await ctx.sessions.delete(record.id)
  assert.equal(deleted, true)
  assert.deepEqual(disposed, [record.id, record.id, record.id])
  await ctx.fiber.dispose()
})

test('getLastTurnEnd tracks latest turn/end across append, cache eviction, turn/start, and persisted reload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-last-turn-end-'))
  const dbPath = join(dir, 'biu.sqlite')
  const ctx = new Context()
  await ctx.plugin(sessionStore, {
    driver: 'sqlite',
    sqlDriver: new SqliteAsyncDriver({ path: dbPath }),
    ownsSqlDriver: true,
  })
  await ctx.plugin(sessions)

  const rec = await ctx.sessions.create('turn-end-track')
  assert.equal(ctx.sessions.getLastTurnEnd(rec.id), undefined)

  // Normal turn completes -> recorded with endedAt & reason
  await ctx.sessions.append(rec.id, { type: 'turn/start', turn: 1 })
  const end1 = await ctx.sessions.append(rec.id, { type: 'turn/end', turn: 1, reason: 'complete' })
  assert.deepEqual(ctx.sessions.getLastTurnEnd(rec.id), {
    endedAt: end1.ts,
    reason: 'complete',
  })

  // Turn 2 starts -> clears previous turn/end while running
  await ctx.sessions.append(rec.id, { type: 'turn/start', turn: 2 })
  assert.equal(ctx.sessions.getLastTurnEnd(rec.id), undefined)

  // Turn 2 ends in error -> recorded with error reason
  const end2 = await ctx.sessions.append(rec.id, { type: 'turn/end', turn: 2, reason: 'rate_limit' })
  assert.deepEqual(ctx.sessions.getLastTurnEnd(rec.id), {
    endedAt: end2.ts,
    reason: 'rate_limit',
  })

  // Active terminal runtime in AgentStateService masks lastTurnEnd while working
  ctx.agentState.setTerminalBinding(rec.id, {
    cliId: 'claude-code',
    terminalSessionId: `agent-${rec.id}`,
    fallbackKind: 'native',
  })
  ctx.agentState.reportTerminalState(rec.id, { working: true })
  assert.equal(ctx.sessions.getLastTurnEnd(rec.id), undefined)
  ctx.agentState.reportTerminalState(rec.id, { working: false })
  assert.deepEqual(ctx.sessions.getLastTurnEnd(rec.id), {
    endedAt: end2.ts,
    reason: 'rate_limit',
  })

  // Fresh context loading persisted record hydrates lastTurnEnd from events tail
  const ctx2 = new Context()
  await ctx2.plugin(sessionStore, {
    driver: 'sqlite',
    sqlDriver: new SqliteAsyncDriver({ path: dbPath }),
    ownsSqlDriver: true,
  })
  await ctx2.plugin(sessions)
  await ctx2.sessions.get(rec.id)
  assert.deepEqual(ctx2.sessions.getLastTurnEnd(rec.id), {
    endedAt: end2.ts,
    reason: 'rate_limit',
  })
  await ctx2.fiber.dispose()
  await ctx.fiber.dispose()
})

test('sessions.create and fork persist spawnedBy/spawnDepth from agent context and stamp actor as parent agent', async () => {
  const ctx = new Context()
  const stamped: Array<{ collection: string; recordId: string; actorAgentId?: string }> = []
  class DatabaseTouch extends Service {
    constructor(c: Context) {
      super(c, 'database')
    }
    touchActor(collection: string, recordId: string) {
      stamped.push({ collection, recordId, actorAgentId: currentAgentId() })
      return Promise.resolve()
    }
  }
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(DatabaseTouch)
  await ctx.plugin(sessions)

  // Human creates root agent
  const root = await ctx.sessions.create('root-1', { title: 'Root' })
  assert.equal(root.config?.spawnedBy, undefined)
  assert.equal(root.config?.spawnDepth, undefined)
  assert.equal(stamped.at(-1)?.actorAgentId, undefined)

  // Agent creates child via AgentTokenContext
  const child = await runWithAgentTokenContext(
    { callerAgentId: 'root-1', spawnDepth: 0, callChain: ['root-1'] },
    () => ctx.sessions.create('child-1', { title: 'Child' }),
  )
  assert.equal(child.config?.spawnedBy, 'root-1')
  assert.equal(child.config?.spawnDepth, 1)

  // Explicit spawnedBy outside ALS still stamps actor under spawning agent
  const explicitChild = await ctx.sessions.create('child-2', {
    title: 'Explicit Child',
    config: { spawnedBy: 'root-1' },
  })
  assert.equal(explicitChild.config?.spawnedBy, 'root-1')
  assert.equal(explicitChild.config?.spawnDepth, 1)
  assert.equal(stamped.at(-1)?.recordId, 'child-2')
  assert.equal(stamped.at(-1)?.actorAgentId, 'root-1')

  // Human fork does NOT inherit spawnedBy / spawnDepth from source
  const humanFork = await ctx.sessions.fork('child-1', 'human-fork-1')
  assert.equal(humanFork.config?.spawnedBy, undefined)
  assert.equal(humanFork.config?.spawnDepth, undefined)
  assert.equal(stamped.at(-1)?.actorAgentId, undefined)

  // Agent fork records the forking agent as spawnedBy
  const agentFork = await runWithAgent('child-1', () => ctx.sessions.fork('child-1', 'agent-fork-1'))
  assert.equal(agentFork.config?.spawnedBy, 'child-1')
  assert.equal(agentFork.config?.spawnDepth, 2)
  assert.equal(stamped.at(-1)?.actorAgentId, 'child-1')

  await ctx.fiber.dispose()
})



