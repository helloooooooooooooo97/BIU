import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { SESSION_FORMAT_VERSION, type SessionRecord } from '@biu/types/session'
import {
  AsyncSqlSessionStore,
  SESSION_DIRTY_SEQS,
  SESSION_FORCE_REPLACE,
} from './sql-session-store.ts'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { setSqliteObserver } from '@biu/host-drivers-local/sqlite-raw'
import type { SqlMetricEvent } from '@biu/host-runtime/ports'
import { rebuildHealedEvents } from '@biu/host-sessions'

const require = createRequire(import.meta.url)
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite')

async function openAsyncSessionStore(biuPath: string) {
  const driver = new SqliteAsyncDriver({ path: biuPath })
  const store = new AsyncSqlSessionStore(driver, true)
  await store.prepare()
  return store
}

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('AsyncSqlSessionStore.loadEvent fetches a single event by (agentId, seq)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-session-event-'))
  dirs.push(dir)
  const store = await openAsyncSessionStore(join(dir, 'biu.sqlite'))
  try {
    await store.save({
      id: 'sess-1',
      version: SESSION_FORMAT_VERSION,
      events: [
        { seq: 1, ts: 1000, type: 'user/message', text: 'first', kind: 'wake' },
        { seq: 2, ts: 2000, type: 'assistant/message', text: 'second' },
        { seq: 3, ts: 3000, type: 'user/message', text: 'third', kind: 'wake' },
      ],
    })

    const ev2 = await store.loadEvent('sess-1', 2)
    assert.deepEqual(ev2, { seq: 2, ts: 2000, type: 'assistant/message', text: 'second' })

    assert.equal(await store.loadEvent('sess-1', 99), undefined)
    assert.equal(await store.loadEvent('missing-session', 1), undefined)
  } finally {
    store.close()
  }
})

test('AsyncSqlSessionStore.save rewrites in-place mutated trailing and dirty events keeping same count and seq', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-session-mutate-'))
  dirs.push(dir)
  const biuPath = join(dir, 'biu.sqlite')
  const store = await openAsyncSessionStore(biuPath)
  try {
    const record: SessionRecord & { [SESSION_DIRTY_SEQS]?: Set<number> } = {
      id: 'sess-mut',
      version: SESSION_FORMAT_VERSION,
      events: [
        { seq: 0, ts: 1000, type: 'session/open', version: SESSION_FORMAT_VERSION },
        { seq: 1, ts: 1001, type: 'tool/result', id: 't1', name: 'bash', ok: true, detail: 'part-1', partial: true },
        { seq: 2, ts: 1002, type: 'tool/result', id: 't2', name: 'bash', ok: true, detail: 'part-2', partial: true },
      ],
    }
    await store.save(record)

    // Mutate trailing event (seq=2) in-place (same count, same last seq) WITHOUT dirty hint
    const last = record.events[2]!
    if (last.type === 'tool/result') {
      last.detail = 'final-2'
      last.ts = 2002
      delete last.partial
    }
    await store.save(record)

    const loaded1 = await store.load('sess-mut')
    const ev2 = loaded1?.events[2]
    assert.equal(ev2?.type, 'tool/result')
    if (ev2?.type === 'tool/result') {
      assert.equal(ev2.detail, 'final-2')
      assert.equal(ev2.partial, undefined)
    }

    // Mutate non-trailing event (seq=1) in-place with dirty hint AND append a new event
    const mid = record.events[1]!
    if (mid.type === 'tool/result') {
      mid.detail = 'final-1'
      mid.ts = 2001
      delete mid.partial
    }
    record[SESSION_DIRTY_SEQS] = new Set([1])
    record.events.push({ seq: 3, ts: 2003, type: 'step/end', turn: 1, step: 0 })
    await store.save(record)

    const loaded2 = await store.load('sess-mut')
    const ev1 = loaded2?.events[1]
    assert.equal(ev1?.type, 'tool/result')
    if (ev1?.type === 'tool/result') {
      assert.equal(ev1.detail, 'final-1')
      assert.equal(ev1.partial, undefined)
    }
    assert.equal(loaded2?.events.length, 4)
    assert.equal(record[SESSION_DIRTY_SEQS]?.size, 0)

    // Shifted seqs (seq !== array index): dirty seq sitting in the appendTail slice must NOT collide with INSERT INTO
    const shifted: SessionRecord & { [SESSION_DIRTY_SEQS]?: Set<number> } = {
      id: 'sess-shifted',
      version: SESSION_FORMAT_VERSION,
      events: [
        { seq: 10, ts: 1000, type: 'user/message', text: 'a', kind: 'wake' },
        { seq: 20, ts: 1001, type: 'assistant/message', text: 'b' },
      ],
    }
    await store.save(shifted)
    shifted.events.push({ seq: 30, ts: 1002, type: 'tool/result', id: 't3', name: 'bash', ok: true, detail: 'ok' })
    shifted[SESSION_DIRTY_SEQS] = new Set([30])
    await store.save(shifted)
    const loadedShifted = await store.load('sess-shifted')
    assert.deepEqual(
      loadedShifted?.events.map((e) => e.seq),
      [10, 20, 30],
    )
  } finally {
    store.close()
  }
})

test('AsyncSqlSessionStore.listSummaries pushes workspace_id filtering down into SQL via resource_policies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-session-ws-sql-'))
  dirs.push(dir)
  const biuPath = join(dir, 'biu.sqlite')
  const store = await openAsyncSessionStore(biuPath)
  try {
    await store.save({
      id: 'sess-a',
      version: SESSION_FORMAT_VERSION,
      events: [{ seq: 0, ts: 1000, type: 'session/open', version: SESSION_FORMAT_VERSION }],
    })
    await store.save({
      id: 'sess-b',
      version: SESSION_FORMAT_VERSION,
      events: [{ seq: 0, ts: 2000, type: 'session/open', version: SESSION_FORMAT_VERSION }],
    })
    await store.save({
      id: 'sess-legacy',
      version: SESSION_FORMAT_VERSION,
      events: [{ seq: 0, ts: 3000, type: 'session/open', version: SESSION_FORMAT_VERSION }],
    })

    const db = new DatabaseSync(biuPath)
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS resource_policies (
          workspace_id TEXT NOT NULL,
          collection TEXT NOT NULL,
          record_id TEXT NOT NULL,
          owner_account_id TEXT NOT NULL,
          access_mode TEXT NOT NULL,
          member_default_role TEXT NOT NULL DEFAULT 'viewer',
          parent_collection TEXT NOT NULL DEFAULT '',
          parent_record_id TEXT NOT NULL DEFAULT '',
          created_by TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (workspace_id, collection, record_id)
        );
      `)
      const ins = db.prepare(
        `INSERT INTO resource_policies (workspace_id, collection, record_id, owner_account_id, access_mode, created_by, created_at)
         VALUES (?, '/agents', ?, 'acc-1', 'workspace', 'acc-1', 1000)`,
      )
      ins.run('ws-a', 'sess-a')
      ins.run('ws-b', 'sess-b')
    } finally {
      db.close()
    }

    // Backward-compatible: no filter returns all
    const all = await store.listSummaries()
    assert.deepEqual(new Set(all.map((s) => s.id)), new Set(['sess-a', 'sess-b', 'sess-legacy']))

    // Workspace-scoped SQL filter excludes other tenants and unclaimed legacy
    const wsA = await store.listSummaries({ workspaceId: 'ws-a', includeUnclaimed: false })
    assert.deepEqual(wsA.map((s) => s.id), ['sess-a'])

    // Home workspace with includeUnclaimed includes unclaimed legacy but still excludes ws-b
    const wsAWithLegacy = await store.listSummaries({ workspaceId: 'ws-a', includeUnclaimed: true })
    assert.deepEqual(new Set(wsAWithLegacy.map((s) => s.id)), new Set(['sess-a', 'sess-legacy']))
  } finally {
    store.close()
  }
})

test('D1: AsyncSqlSessionStore.save persists full rewritten/reordered/shifted logs after rebuildHealedEvents and force-replace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-session-d1-'))
  dirs.push(dir)
  const store = await openAsyncSessionStore(join(dir, 'biu.sqlite'))
  try {
    // 1. Equal-length reorder: tool/result(c2) then tool/result(c1) -> healed to c1 then c2
    const reordered: SessionRecord = {
      id: 'sess-d1-reorder',
      version: SESSION_FORMAT_VERSION,
      events: [
        { seq: 0, ts: 1000, type: 'session/open', version: SESSION_FORMAT_VERSION },
        { seq: 1, ts: 1001, type: 'user/message', text: 'run both', kind: 'wake' },
        {
          seq: 2,
          ts: 1002,
          type: 'assistant/message',
          text: '',
          tool_calls: [
            { id: 'c1', name: 'bash', arguments: '{}' },
            { id: 'c2', name: 'bash', arguments: '{}' },
          ],
        },
        { seq: 3, ts: 1003, type: 'tool/result', id: 'c2', name: 'bash', ok: true, detail: 'res-c2' },
        { seq: 4, ts: 1004, type: 'tool/result', id: 'c1', name: 'bash', ok: true, detail: 'res-c1' },
      ],
    }
    await store.save(reordered)
    const healedReorder = rebuildHealedEvents(reordered.events, 2000)
    assert.ok(healedReorder)
    assert.equal(healedReorder.length, reordered.events.length)
    reordered.events = healedReorder
    await store.save(reordered)

    const loadedReorder = await store.load('sess-d1-reorder')
    assert.deepEqual(loadedReorder?.events, reordered.events)
    assert.equal((loadedReorder?.events[3] as { id?: string }).id, 'c1')
    assert.equal((loadedReorder?.events[4] as { id?: string }).id, 'c2')
    assert.equal(
      (reordered.events as unknown as Record<symbol, unknown>)[SESSION_FORCE_REPLACE],
      undefined,
      'force-replace marker should be cleared after commit',
    )

    // 2. Mid-log insertion shifting subsequent events (eventCount > storedCount with same seq numbering)
    const shifted: SessionRecord = {
      id: 'sess-d1-shift',
      version: SESSION_FORMAT_VERSION,
      events: [
        { seq: 0, ts: 1000, type: 'session/open', version: SESSION_FORMAT_VERSION },
        { seq: 1, ts: 1001, type: 'user/message', text: 'turn 1', kind: 'wake' },
        {
          seq: 2,
          ts: 1002,
          type: 'assistant/message',
          text: '',
          tool_calls: [
            { id: 'c1', name: 'bash', arguments: '{}' },
            { id: 'c2', name: 'bash', arguments: '{}' },
          ],
        },
        { seq: 3, ts: 1003, type: 'tool/result', id: 'c1', name: 'bash', ok: true, detail: 'ok-1' },
        // Missing tool/result for c2; turn 2 already appended after it
        { seq: 4, ts: 1004, type: 'user/message', text: 'turn 2', kind: 'wake' },
        { seq: 5, ts: 1005, type: 'assistant/message', text: 'done 2' },
      ],
    }
    await store.save(shifted)
    const healedShift = rebuildHealedEvents(shifted.events, 2000)
    assert.ok(healedShift)
    assert.equal(healedShift.length, 7)
    shifted.events = healedShift
    await store.save(shifted)

    const loadedShift = await store.load('sess-d1-shift')
    assert.deepEqual(loadedShift?.events, shifted.events)
    assert.equal(loadedShift?.events[4]?.type, 'tool/result')
    assert.equal((loadedShift?.events[4] as { id?: string }).id, 'c2')

    // 3. Explicit SESSION_FORCE_REPLACE marker on record (e.g. SessionsService.replace)
    const replaced: SessionRecord & { [SESSION_FORCE_REPLACE]?: boolean } = {
      id: 'sess-d1-shift',
      version: SESSION_FORMAT_VERSION,
      events: loadedShift!.events.map((ev, idx) =>
        idx === 1 && ev.type === 'user/message' ? { ...ev, text: 'replaced turn 1' } : ev,
      ),
      [SESSION_FORCE_REPLACE]: true,
    }
    await store.save(replaced)
    const loadedReplaced = await store.load('sess-d1-shift')
    assert.equal((loadedReplaced?.events[1] as { text?: string }).text, 'replaced turn 1')
    assert.equal(replaced[SESSION_FORCE_REPLACE], undefined)
  } finally {
    store.close()
  }
})

test('AsyncSqlSessionStore.save and delete use SAVEPOINT cleanly when outer transaction is active on shared biu.sqlite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-session-nested-tx-'))
  const biuPath = join(dir, 'biu.sqlite')
  const store = await openAsyncSessionStore(biuPath)
  const sharedHandle = openAndMigrateBiu(biuPath)
  try {
    // 模拟 DatabaseService.create('/agents') 外层 runInSqliteTx 在共享 biu.sqlite 连接上先开启 BEGIN IMMEDIATE
    sharedHandle.exec('BEGIN IMMEDIATE')
    try {
      await store.save({
        id: 'sess-nested-1',
        version: SESSION_FORMAT_VERSION,
        config: { title: '深潜考证钓手 · 需求池塘', createdAt: 1000 },
        events: [{ seq: 0, ts: 1000, type: 'session/open', version: SESSION_FORMAT_VERSION }],
      })
      sharedHandle.exec('COMMIT')
    } catch (err) {
      try {
        sharedHandle.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      throw err
    }

    const loaded = await store.load('sess-nested-1')
    assert.equal(loaded?.config?.title, '深潜考证钓手 · 需求池塘')

    sharedHandle.exec('BEGIN IMMEDIATE')
    try {
      const removed = await store.delete('sess-nested-1')
      assert.equal(removed, true)
      sharedHandle.exec('COMMIT')
    } catch (err) {
      try {
        sharedHandle.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      throw err
    }
    assert.equal(await store.load('sess-nested-1'), undefined)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('AsyncSqlSessionStore ensures covering indexes and uses index scans in EXPLAIN QUERY PLAN', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-session-indexes-'))
  dirs.push(dir)
  const biuPath = join(dir, 'biu.sqlite')
  const eventsPath = join(dir, 'events.sqlite')
  const store = await openAsyncSessionStore(biuPath)
  try {
    // Seed sessions & events
    for (let i = 0; i < 20; i += 1) {
      await store.save({
        id: `sess-idx-${i}`,
        version: SESSION_FORMAT_VERSION,
        project: { name: 'demo', path: '/tmp/demo', boundAt: 1000 + i },
        mascot: { shape: 'blob', color: 'blue', eye: 1 },
        config: { title: `Session ${i}`, createdAt: 1000 + i, pinned: i % 2 === 0 },
        events: [
          { seq: 0, ts: 1000 + i * 10, type: 'session/open', version: SESSION_FORMAT_VERSION },
          { seq: 1, ts: 1005 + i * 10, type: 'user/message', text: `hello ${i}`, kind: 'wake' },
          { seq: 2, ts: 1009 + i * 10, type: 'assistant/message', text: `world ${i}` },
        ],
      })
    }

    // Trigger resource_policies index check on a table without manual secondary indexes
    const db = new DatabaseSync(biuPath)
    try {
      db.exec(`ATTACH DATABASE '${eventsPath.replace(/'/g, "''")}' AS eventsdb`)
      db.exec(`
        CREATE TABLE IF NOT EXISTS resource_policies (
          workspace_id TEXT NOT NULL,
          collection TEXT NOT NULL,
          record_id TEXT NOT NULL,
          owner_account_id TEXT NOT NULL,
          access_mode TEXT NOT NULL,
          member_default_role TEXT NOT NULL DEFAULT 'viewer',
          parent_collection TEXT NOT NULL DEFAULT '',
          parent_record_id TEXT NOT NULL DEFAULT '',
          created_by TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (workspace_id, collection, record_id)
        );
      `)
      db.prepare(
        `INSERT OR IGNORE INTO resource_policies (workspace_id, collection, record_id, owner_account_id, access_mode, created_by, created_at)
         VALUES ('ws-idx', '/agents', 'sess-idx-0', 'acc-1', 'workspace', 'acc-1', 1000)`,
      ).run()

      // Calling listSummaries with workspaceId ensures resource_policies_lookup lazily
      const scoped = await store.listSummaries({ workspaceId: 'ws-idx', includeUnclaimed: true })
      assert.equal(scoped.length, 20)

      const agentIndexes = (db.prepare('PRAGMA index_list(agents)').all() as Array<{ name: string }>).map((r) => r.name)
      assert.ok(agentIndexes.includes('agents_updated_at'), `expected agents_updated_at in ${agentIndexes.join(',')}`)
      assert.ok(
        agentIndexes.includes('agents_last_message_at'),
        `expected agents_last_message_at in ${agentIndexes.join(',')}`,
      )

      const eventIndexes = (db.prepare('PRAGMA eventsdb.index_list(events)').all() as Array<{ name: string }>).map(
        (r) => r.name,
      )
      assert.ok(eventIndexes.includes('events_agent_seq'))
      assert.ok(eventIndexes.includes('events_agent_ts'))
      assert.ok(eventIndexes.includes('events_type_agent_ts'))

      const rpIndexes = (db.prepare('PRAGMA index_list(resource_policies)').all() as Array<{ name: string }>).map(
        (r) => r.name,
      )
      assert.ok(rpIndexes.includes('resource_policies_lookup'))

      const planDetails = (sql: string, ...params: Array<string | number>) =>
        (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
          .map((r) => r.detail)
          .join(' | ')

      // 1. list() uses covering index on agents_updated_at without TEMP B-TREE
      const listPlan = planDetails('SELECT id FROM agents ORDER BY updated_at DESC')
      assert.match(listPlan, /USING COVERING INDEX agents_updated_at/i)
      assert.doesNotMatch(listPlan, /TEMP B-TREE/i)

      // 2. listSummaries() uses agents_updated_at index without TEMP B-TREE
      const summariesPlan = planDetails(
        'SELECT id, version, project_json, mascot_json, config_json, event_count, title, updated_at, last_message_at, first_event_at FROM agents ORDER BY updated_at DESC',
      )
      assert.match(summariesPlan, /USING INDEX agents_updated_at/i)
      assert.doesNotMatch(summariesPlan, /TEMP B-TREE/i)

      // 3. listSummaries({ workspaceId, includeUnclaimed: true }) uses covering indexes on both resource_policies subqueries
      const wsUnclaimedPlan = planDetails(
        `SELECT a.id FROM agents a
         WHERE EXISTS (SELECT 1 FROM resource_policies rp WHERE rp.workspace_id = ? AND rp.collection = '/agents' AND rp.record_id = a.id)
            OR NOT EXISTS (SELECT 1 FROM resource_policies rp2 WHERE rp2.collection = '/agents' AND rp2.record_id = a.id)
         ORDER BY a.updated_at DESC`,
        'ws-idx',
      )
      assert.match(wsUnclaimedPlan, /SEARCH rp USING COVERING INDEX/i)
      assert.match(wsUnclaimedPlan, /SEARCH rp2 USING COVERING INDEX resource_policies_lookup/i)

      // 4. loadEventsAfter / latestSeq use index SEARCH on (agent_id, seq)
      const afterPlan = planDetails(
        'SELECT event_json FROM eventsdb.events WHERE agent_id = ? AND seq > ? ORDER BY seq ASC',
        'sess-idx-0',
        0,
      )
      assert.match(afterPlan, /SEARCH .*events USING (COVERING )?INDEX/i)

      // 5. Event type + agent aggregation uses covering index events_type_agent_ts (SEARCH, not full table SCAN)
      const typeAggPlan = planDetails(
        `SELECT agent_id, MAX(ts) FROM eventsdb.events WHERE type = 'user/message' GROUP BY agent_id`,
      )
      assert.match(typeAggPlan, /SEARCH .*events USING COVERING INDEX events_type_agent_ts/i)

      // 6. Agent timestamp aggregation uses covering index events_agent_ts (skips event_json blobs)
      const tsAggPlan = planDetails('SELECT agent_id, MIN(ts) FROM eventsdb.events GROUP BY agent_id')
      assert.match(tsAggPlan, /USING COVERING INDEX events_agent_ts/i)
    } finally {
      db.close()
    }

    // 7. Behavior parity & mutation isolation for cached JSON summary parsing
    const firstList = await store.listSummaries()
    const firstItem = firstList.find((s) => s.id === 'sess-idx-0')!
    assert.equal(firstItem.title, 'Session 0')
    assert.equal(firstItem.project?.name, 'demo')
    assert.equal(firstItem.mascot?.shape, 'blob')
    assert.equal(firstItem.lastMessageAt, 1005)
    // Mutate returned summary objects to verify cached entries are cloned cleanly
    firstItem.project!.name = 'mutated'
    firstItem.mascot!.color = 'mutated'
    firstItem.config!.title = 'mutated'

    const secondList = await store.listSummaries()
    const secondItem = secondList.find((s) => s.id === 'sess-idx-0')!
    assert.equal(secondItem.project?.name, 'demo')
    assert.equal(secondItem.mascot?.color, 'blue')
    assert.equal(secondItem.mascot?.shape, 'blob')
    assert.equal(secondItem.config?.title, 'Session 0')

    const peeked = store.peekSummary('sess-idx-0')
    assert.equal(peeked?.project?.name, 'demo')
    assert.equal(peeked?.mascot?.color, 'blue')
    assert.equal(peeked?.lastMessageAt, 1005)
  } finally {
    store.close()
  }
})

test('AsyncSqlSessionStore open and reopen produce zero SQLite exec errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-session-idempotent-'))
  dirs.push(dir)
  const biuPath = join(dir, 'biu.sqlite')

  const events: SqlMetricEvent[] = []
  setSqliteObserver((ev) => events.push(ev))
  try {
    // 1. Fresh open (migrates + adds last_message_at/first_event_at)
    const first = await openAsyncSessionStore(biuPath)
    await first.save({
      id: 'sess-idem-1',
      version: SESSION_FORMAT_VERSION,
      events: [{ seq: 0, ts: 1000, type: 'session/open', version: SESSION_FORMAT_VERSION }],
    })
    first.close()

    const freshExecErrors = events.filter((ev) => ev.op === 'exec' && ev.errorCode !== undefined)
    assert.deepEqual(freshExecErrors, [], `expected 0 exec errors on fresh open, got: ${JSON.stringify(freshExecErrors)}`)

    // 2. Reopen already-migrated DB (base + workspace shard)
    events.length = 0
    const reopened = await openAsyncSessionStore(biuPath)
    try {
      await reopened.listSummaries({ workspaceId: 'ws-idem-1' })
      const reopenExecErrors = events.filter((ev) => ev.op === 'exec' && ev.errorCode !== undefined)
      assert.deepEqual(reopenExecErrors, [], `expected 0 exec errors on reopen, got: ${JSON.stringify(reopenExecErrors)}`)
    } finally {
      reopened.close()
    }
  } finally {
    setSqliteObserver(null)
  }
})

test('AsyncSqlSessionStore.findHealCandidateIds and loadMany avoid N+1 queries across many sessions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-session-batch-heal-'))
  dirs.push(dir)
  const biuPath = join(dir, 'biu.sqlite')
  const store = await openAsyncSessionStore(biuPath)
  try {
    for (let i = 0; i < 37; i += 1) {
      await store.save({
        id: `healthy-${i}`,
        version: SESSION_FORMAT_VERSION,
        events: [
          { seq: 0, ts: 1000 + i, type: 'session/open', version: SESSION_FORMAT_VERSION },
          { seq: 1, ts: 1001 + i, type: 'turn/start', turn: 1 },
          { seq: 2, ts: 1002 + i, type: 'step/start', turn: 1, step: 0 },
          {
            seq: 3,
            ts: 1003 + i,
            type: 'assistant/message',
            text: '',
            tool_calls: [{ id: `c-${i}`, name: 'bash', arguments: '{}' }],
          },
          { seq: 4, ts: 1004 + i, type: 'tool/result', id: `c-${i}`, name: 'bash', ok: true, detail: 'ok' },
          { seq: 5, ts: 1005 + i, type: 'step/end', turn: 1, step: 0 },
          { seq: 6, ts: 1006 + i, type: 'turn/end', turn: 1, reason: 'complete' },
        ],
      })
    }

    await store.save({
      id: 'crashed-open-turn',
      version: SESSION_FORMAT_VERSION,
      events: [
        { seq: 0, ts: 2000, type: 'session/open', version: SESSION_FORMAT_VERSION },
        { seq: 1, ts: 2001, type: 'turn/start', turn: 1 },
        { seq: 2, ts: 2002, type: 'step/start', turn: 1, step: 0 },
        { seq: 3, ts: 2003, type: 'user/message', text: 'still running', kind: 'wake' },
      ],
    })
    await store.save({
      id: 'crashed-partial-tool',
      version: SESSION_FORMAT_VERSION,
      events: [
        { seq: 0, ts: 2100, type: 'session/open', version: SESSION_FORMAT_VERSION },
        {
          seq: 1,
          ts: 2101,
          type: 'assistant/message',
          text: '',
          tool_calls: [{ id: 'p1', name: 'bash', arguments: '{}' }],
        },
        { seq: 2, ts: 2102, type: 'tool/result', id: 'p1', name: 'bash', ok: true, detail: 'streaming', partial: true },
      ],
    })
    await store.save({
      id: 'crashed-orphan-call',
      version: SESSION_FORMAT_VERSION,
      events: [
        { seq: 0, ts: 2200, type: 'session/open', version: SESSION_FORMAT_VERSION },
        {
          seq: 1,
          ts: 2201,
          type: 'assistant/message',
          text: '',
          tool_calls: [{ id: 'o1', name: 'read', arguments: '{}' }],
        },
      ],
    })

    const sqlLog: SqlMetricEvent[] = []
    setSqliteObserver((ev) => sqlLog.push(ev))
    try {
      const candidates = await store.findHealCandidateIds()
      assert.ok(sqlLog.length <= 3, `findHealCandidateIds must run in O(1) SQL queries (<=3), got ${sqlLog.length}`)
      assert.deepEqual(
        new Set(candidates),
        new Set(['crashed-open-turn', 'crashed-partial-tool', 'crashed-orphan-call']),
      )

      sqlLog.length = 0
      const batch = await store.loadMany(candidates)
      assert.equal(sqlLog.length, 2, `loadMany must run 1 agents + 1 events batch query, got ${sqlLog.length}`)
      assert.equal(batch.size, 3)
      assert.equal(batch.get('crashed-open-turn')?.events.length, 4)
      assert.equal(batch.get('crashed-partial-tool')?.events.length, 3)
      assert.equal(batch.get('crashed-orphan-call')?.events.length, 2)
      assert.deepEqual(
        batch.get('crashed-open-turn')?.events.map((e) => e.seq),
        [0, 1, 2, 3],
      )
    } finally {
      setSqliteObserver(null)
    }
  } finally {
    store.close()
  }
})

test('AsyncSqlSessionStore.save caches SQLite persisted state to eliminate redundant SELECTs and tx overhead on incremental appends', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-session-save-opt-'))
  dirs.push(dir)
  const biuPath = join(dir, 'biu.sqlite')
  const store = await openAsyncSessionStore(biuPath)
  try {
    const record: SessionRecord & { updatedAt?: number; [SESSION_DIRTY_SEQS]?: Set<number> } = {
      id: 'sess-hot',
      version: SESSION_FORMAT_VERSION,
      config: { title: 'Hot Session' },
      events: [{ seq: 0, ts: 1000, type: 'session/open', version: SESSION_FORMAT_VERSION }],
    }
    await store.save(record)

    const sqlLog: SqlMetricEvent[] = []
    setSqliteObserver((ev) => sqlLog.push(ev))
    try {
      // 1. Five incremental appends (simulating multi-step agent turn)
      const appends = [
        { seq: 1, ts: 1010, type: 'turn/start', turn: 1 },
        { seq: 2, ts: 1020, type: 'user/message', text: 'hello', kind: 'wake' },
        { seq: 3, ts: 1030, type: 'step/start', turn: 1, step: 0 },
        { seq: 4, ts: 1040, type: 'assistant/message', text: 'world' },
        { seq: 5, ts: 1050, type: 'turn/end', turn: 1, reason: 'complete' },
      ] as SessionRecord['events']

      for (const ev of appends) {
        record.events.push(ev)
        await store.save(record)
      }

      const selectAgents = sqlLog.filter((e) => /SELECT\s+event_count/i.test(e.sql))
      const selectLastEvent = sqlLog.filter((e) => /SELECT\s+seq,\s*event_json\s+FROM\s+events/i.test(e.sql))
      const txOps = sqlLog.filter((e) => /^(BEGIN|COMMIT|ROLLBACK)/i.test(e.sql.trim()))
      const fullAgentUpserts = sqlLog.filter((e) => /INSERT INTO agents/i.test(e.sql))
      const lightAgentUpdates = sqlLog.filter((e) => /UPDATE agents SET event_count/i.test(e.sql))
      const eventWrites = sqlLog.filter((e) => /INSERT INTO events/i.test(e.sql))
      assert.equal(selectAgents.length, 0, `expected 0 redundant agents SELECTs, got ${selectAgents.length}`)
      assert.equal(selectLastEvent.length, 0, `expected 0 redundant events tail SELECTs, got ${selectLastEvent.length}`)
      assert.equal(txOps.length, 0, `expected 0 BEGIN/COMMIT statements on single-chunk SQLite appends, got ${txOps.length}`)
      assert.equal(fullAgentUpserts.length, 0, 'stats-only appends must never run full INSERT INTO agents UPSERT')
      assert.equal(eventWrites.length, appends.length, 'each incremental append writes its new event row')
      assert.equal(
        lightAgentUpdates.length,
        3,
        `expected 3 lightweight UPDATE agents writes (turn/start, user/message, turn/end) with step/start & assistant/message throttled, got ${lightAgentUpdates.length}`,
      )

      // 2. Metadata-only update skips events queries completely
      sqlLog.length = 0
      record.config = { title: 'Renamed Hot Session' }
      record.updatedAt = 5000
      await store.save(record)
      assert.equal(sqlLog.length, 1, `metadata-only save should run 1 agents upsert and 0 events queries, got ${sqlLog.length}`)
      assert.match(sqlLog[0]!.sql, /INSERT INTO agents/i)

      // 3. Exact no-op re-save (same updatedAt, same meta, same events) runs 0 SQL queries
      sqlLog.length = 0
      await store.save(record)
      assert.equal(sqlLog.length, 0, `exact no-op re-save should run 0 SQL queries, got ${sqlLog.length}`)
    } finally {
      setSqliteObserver(null)
    }

    // Verify full persisted state and preserved createdAt (1000 from firstEventAt despite config omitting createdAt)
    const reloaded = await store.load('sess-hot')
    assert.ok(reloaded)
    assert.equal(reloaded.events.length, 6)
    assert.equal(reloaded.config?.title, 'Renamed Hot Session')
    assert.equal(reloaded.config?.createdAt, 1000)

    // 4. Fresh store instance: load() warms persisted state cache so the very first save() skips redundant SELECTs
    store.close()
    const store2 = await openAsyncSessionStore(biuPath)
    try {
      const loaded2 = await store2.load('sess-hot')
      assert.ok(loaded2)
      loaded2.events.push({ seq: 6, ts: 1060, type: 'user/message', text: 'after reopen', kind: 'wake' })

      sqlLog.length = 0
      setSqliteObserver((ev) => sqlLog.push(ev))
      try {
        await store2.save(loaded2)
      } finally {
        setSqliteObserver(null)
      }
      assert.equal(
        sqlLog.filter((e) => /^SELECT\b/i.test(e.sql.trim())).length,
        0,
        `first save() after load() should execute 0 SELECTs, got: ${JSON.stringify(sqlLog.map((e) => e.sql))}`,
      )
      assert.equal(sqlLog.length, 2)
      const verified = await store2.load('sess-hot')
      assert.equal(verified?.events.length, 7)
      assert.equal(verified?.config?.createdAt, 1000)
    } finally {
      store2.close()
    }
  } finally {
    store.close()
  }
})

test('AsyncSqlSessionStore persisted-state cache preserves in-place mutations, truncation, forceReplace, delete, and error recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-session-cache-edges-'))
  dirs.push(dir)
  const biuPath = join(dir, 'biu.sqlite')
  const store = await openAsyncSessionStore(biuPath)
  try {
    const record: SessionRecord & { [SESSION_DIRTY_SEQS]?: Set<number>; [SESSION_FORCE_REPLACE]?: boolean } = {
      id: 'sess-edge',
      version: SESSION_FORMAT_VERSION,
      config: { title: 'Edge' },
      events: [
        { seq: 0, ts: 2000, type: 'session/open', version: SESSION_FORMAT_VERSION },
        { seq: 1, ts: 2001, type: 'tool/result', id: 't1', name: 'bash', ok: true, detail: 'v1', partial: true },
        { seq: 2, ts: 2002, type: 'tool/result', id: 't2', name: 'bash', ok: true, detail: 'v1', partial: true },
      ],
    }
    await store.save(record)

    // 1. In-place mutation of trailing event WITHOUT changing ts or setting dirtySeqs
    const tail = record.events[2]!
    if (tail.type === 'tool/result') {
      tail.detail = 'v2-same-ts'
      delete tail.partial
    }
    await store.save(record)
    const afterTailMut = await store.load('sess-edge')
    assert.equal((afterTailMut?.events[2] as { detail?: string }).detail, 'v2-same-ts')
    assert.equal((afterTailMut?.events[2] as { partial?: boolean }).partial, undefined)

    // 2. Truncation (eventCount < storedCount) -> replaceAll
    record.events = record.events.slice(0, 1)
    await store.save(record)
    const afterTrunc = await store.load('sess-edge')
    assert.equal(afterTrunc?.events.length, 1)

    // 3. Truncation to 0 events, then re-appending
    record.events = []
    await store.save(record)
    assert.equal((await store.load('sess-edge'))?.events.length, 0)
    record.events = [{ seq: 0, ts: 3000, type: 'session/open', version: SESSION_FORMAT_VERSION }]
    await store.save(record)
    const afterReappend = await store.load('sess-edge')
    assert.equal(afterReappend?.events.length, 1)
    assert.equal(afterReappend?.config?.createdAt, 2000, 'createdAt must remain preserved across truncation')

    // 4. Tail seq mismatch (same count, different seq without forceReplace) -> replaceAll
    record.events = [{ seq: 99, ts: 3100, type: 'session/open', version: SESSION_FORMAT_VERSION }]
    await store.save(record)
    assert.deepEqual(
      (await store.load('sess-edge'))?.events.map((e) => e.seq),
      [99],
    )

    // 5. Force replace on warm cached session
    record.events = [{ seq: 99, ts: 3100, type: 'user/message', text: 'forced', kind: 'wake' }]
    record[SESSION_FORCE_REPLACE] = true
    await store.save(record)
    assert.equal((await store.load('sess-edge'))?.events[0]?.type, 'user/message')

    // 6. Delete invalidates cache: recreating same id gets fresh createdAt and fresh storedCount
    assert.equal(await store.delete('sess-edge'), true)
    await store.save({
      id: 'sess-edge',
      version: SESSION_FORMAT_VERSION,
      events: [{ seq: 0, ts: 9000, type: 'session/open', version: SESSION_FORMAT_VERSION }],
    })
    const recreated = await store.load('sess-edge')
    assert.equal(recreated?.config?.createdAt, 9000, 'recreated session after delete must NOT inherit stale createdAt')
    assert.deepEqual(
      recreated?.events.map((e) => e.seq),
      [0],
    )
  } finally {
    store.close()
  }
})

test('AsyncSqlSessionStore invalidates cache on failed save, wraps unified single driver in one tx, and skips local cache on distributed drivers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-session-driver-modes-'))
  dirs.push(dir)
  const biuPath = join(dir, 'biu.sqlite')
  const baseDriver = new SqliteAsyncDriver({ path: biuPath })

  // 1. Failed save invalidates cache so subsequent save recovers cleanly
  let failNextEventWrite = false
  const origForEvents = baseDriver.forEvents.bind(baseDriver)
  const flakyDriver: import('@biu/host-runtime/ports').SqlDriverPort = {
    driver: baseDriver.driver,
    dialect: baseDriver.dialect,
    isDistributed: false,
    query: baseDriver.query.bind(baseDriver),
    queryOne: baseDriver.queryOne.bind(baseDriver),
    execute: baseDriver.execute.bind(baseDriver),
    execRaw: baseDriver.execRaw.bind(baseDriver),
    transaction: baseDriver.transaction.bind(baseDriver),
    queryNative: baseDriver.queryNative.bind(baseDriver),
    queryOneNative: baseDriver.queryOneNative.bind(baseDriver),
    executeNative: baseDriver.executeNative.bind(baseDriver),
    forWorkspace: () => flakyDriver,
    forEvents: (wsId) => {
      const inner = origForEvents(wsId)
      const wrapped: import('@biu/host-runtime/ports').SqlDriverPort = {
        driver: inner.driver,
        dialect: inner.dialect,
        isDistributed: false,
        query: inner.query.bind(inner),
        queryOne: inner.queryOne.bind(inner),
        execute: async (sql, params) => {
          if (failNextEventWrite) {
            failNextEventWrite = false
            throw new Error('injected events write failure')
          }
          return inner.execute(sql, params)
        },
        executeNative: async (sql, params) => {
          if (failNextEventWrite) {
            failNextEventWrite = false
            throw new Error('injected events write failure')
          }
          return inner.executeNative!(sql, params)
        },
        execRaw: inner.execRaw.bind(inner),
        transaction: inner.transaction.bind(inner),
        queryNative: inner.queryNative?.bind(inner),
        queryOneNative: inner.queryOneNative?.bind(inner),
        forWorkspace: inner.forWorkspace.bind(inner),
        forEvents: inner.forEvents.bind(inner),
        hasWorkspace: inner.hasWorkspace.bind(inner),
        dropWorkspace: inner.dropWorkspace.bind(inner),
        healthCheck: inner.healthCheck.bind(inner),
        close: inner.close.bind(inner),
      }
      return wrapped
    },
    hasWorkspace: baseDriver.hasWorkspace.bind(baseDriver),
    dropWorkspace: baseDriver.dropWorkspace.bind(baseDriver),
    healthCheck: baseDriver.healthCheck.bind(baseDriver),
    close: baseDriver.close.bind(baseDriver),
  }

  const flakyStore = new AsyncSqlSessionStore(flakyDriver, false)
  try {
    const rec: SessionRecord = {
      id: 'sess-fail',
      version: SESSION_FORMAT_VERSION,
      events: [{ seq: 0, ts: 1000, type: 'session/open', version: SESSION_FORMAT_VERSION }],
    }
    await flakyStore.save(rec)
    rec.events.push({ seq: 1, ts: 1001, type: 'user/message', text: 'fails once', kind: 'wake' })
    failNextEventWrite = true
    await assert.rejects(() => flakyStore.save(rec), /injected events write failure/)

    // Next save must recover (re-queries DB after invalidation and writes seq 1 cleanly)
    await flakyStore.save(rec)
    const recovered = await flakyStore.load('sess-fail')
    assert.deepEqual(
      recovered?.events.map((e) => e.seq),
      [0, 1],
    )
  } finally {
    flakyStore.close()
  }

  // 2. Unified single driver (wsDriver === evDriver) wraps agents + events in one transaction
  //    AND distributed driver (isDistributed: true) always re-reads DB instead of trusting local cache
  const createUnifiedDriver = (isDistributed: boolean) => {
    const mem = new DatabaseSync(':memory:')
    mem.exec(`
      CREATE TABLE agents (
        id TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        project_json TEXT,
        mascot_json TEXT,
        config_json TEXT,
        event_count INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT 0,
        last_message_at INTEGER NOT NULL DEFAULT 0,
        first_event_at INTEGER NOT NULL DEFAULT 0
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
    let txCalls = 0
    const executedSql: string[] = []
    const runQuery = <T>(sql: string, params?: readonly unknown[]) => {
      executedSql.push(sql)
      const stmt = mem.prepare(sql)
      return (params?.length ? stmt.all(...(params as never[])) : stmt.all()) as T[]
    }
    const runQueryOne = <T>(sql: string, params?: readonly unknown[]) => {
      executedSql.push(sql)
      const stmt = mem.prepare(sql)
      return ((params?.length ? stmt.get(...(params as never[])) : stmt.get()) as T | undefined) ?? null
    }
    const runExec = (sql: string, params?: readonly unknown[]) => {
      executedSql.push(sql)
      const stmt = mem.prepare(sql)
      const res = params?.length ? stmt.run(...(params as never[])) : stmt.run()
      return { changes: Number(res.changes ?? 0) }
    }
    const driver: import('@biu/host-runtime/ports').SqlDriverPort = {
      driver: isDistributed ? 'pg-mock' : 'sqlite-unified',
      dialect: 'sqlite',
      isDistributed,
      query: async (sql, params) => runQuery(sql, params),
      queryOne: async (sql, params) => runQueryOne(sql, params),
      execute: async (sql, params) => runExec(sql, params),
      execRaw: async (sql) => {
        mem.exec(sql)
      },
      transaction: async (fn) => {
        txCalls += 1
        mem.exec('BEGIN IMMEDIATE')
        try {
          const tx: import('@biu/host-runtime/ports').SqlTx = {
            dialect: 'sqlite',
            query: async (sql, params) => runQuery(sql, params),
            queryOne: async (sql, params) => runQueryOne(sql, params),
            execute: async (sql, params) => runExec(sql, params),
            execRaw: async (sql) => {
              mem.exec(sql)
            },
          }
          const out = await fn(tx)
          mem.exec('COMMIT')
          return out
        } catch (err) {
          mem.exec('ROLLBACK')
          throw err
        }
      },
      forWorkspace: () => driver,
      forEvents: () => driver,
      hasWorkspace: async () => false,
      dropWorkspace: async () => {},
      healthCheck: async () => ({ ok: true, dialect: 'sqlite', latencyMs: 0 }),
      close: async () => {
        mem.close()
      },
    }
    return { driver, executedSql, getTxCalls: () => txCalls, resetCounts: () => { txCalls = 0; executedSql.length = 0 } }
  }

  const unified = createUnifiedDriver(false)
  const unifiedStore = new AsyncSqlSessionStore(unified.driver, true)
  try {
    const rec: SessionRecord = {
      id: 'sess-uni',
      version: SESSION_FORMAT_VERSION,
      events: [{ seq: 0, ts: 1000, type: 'session/open', version: SESSION_FORMAT_VERSION }],
    }
    await unifiedStore.save(rec)
    unified.resetCounts()
    rec.events.push({ seq: 1, ts: 1001, type: 'user/message', text: 'hi', kind: 'wake' })
    await unifiedStore.save(rec)
    assert.equal(unified.getTxCalls(), 1, 'unified single driver should wrap agents + events in a single transaction')
    assert.equal(unified.executedSql.filter((s) => /^SELECT\b/i.test(s.trim())).length, 0)
    assert.equal(unified.executedSql.length, 2, 'only agents upsert + events upsert inside the single transaction')
  } finally {
    unifiedStore.close()
  }

  const distributed = createUnifiedDriver(true)
  const distributedStore = new AsyncSqlSessionStore(distributed.driver, true)
  try {
    const rec: SessionRecord = {
      id: 'sess-dist',
      version: SESSION_FORMAT_VERSION,
      events: [{ seq: 0, ts: 1000, type: 'session/open', version: SESSION_FORMAT_VERSION }],
    }
    await distributedStore.save(rec)
    distributed.resetCounts()
    rec.events.push({ seq: 1, ts: 1001, type: 'user/message', text: 'hi', kind: 'wake' })
    await distributedStore.save(rec)
    assert.equal(
      distributed.executedSql.filter((s) => /SELECT\s+event_count/i.test(s)).length,
      1,
      'distributed driver must NOT skip agents SELECT',
    )
    assert.equal(
      distributed.executedSql.filter((s) => /SELECT\s+seq,\s*event_json\s+FROM\s+events/i.test(s)).length,
      1,
      'distributed driver must NOT skip events tail SELECT',
    )
  } finally {
    distributedStore.close()
    await baseDriver.close()
  }
})

test('lastTurnEndReason and lastTurnEndedAt survive service restart without full event-stream reads', async () => {
  const { Context } = await import('cordis')
  const sessionStorePlugin = await import('./index.ts')
  const sessionsPlugin = await import('../index.ts')

  const dir = mkdtempSync(join(tmpdir(), 'biu-session-restart-end-'))
  dirs.push(dir)
  const dbPath = join(dir, 'biu.sqlite')
  const okEndTs = 1_700_000_010_000
  const errEndTs = 1_700_000_020_000

  // Boot #1: persist sessions with completed, errored, open, and empty timelines
  {
    const driver = new SqliteAsyncDriver({ path: dbPath })
    const ctx = new Context()
    await ctx.plugin(sessionStorePlugin, { driver: 'sqlite', sqlDriver: driver, ownsSqlDriver: false })
    await ctx.plugin(sessionsPlugin)
    try {
      await ctx.sessionStore.save({
        id: 's-ok',
        version: SESSION_FORMAT_VERSION,
        events: [
          { seq: 0, ts: 1000, type: 'session/open', version: SESSION_FORMAT_VERSION },
          { seq: 1, ts: 1001, type: 'turn/start', turn: 1 },
          { seq: 2, ts: 1002, type: 'user/message', text: 'hello', kind: 'wake' },
          { seq: 3, ts: 1003, type: 'assistant/message', text: 'hi' },
          { seq: 4, ts: okEndTs, type: 'turn/end', turn: 1, reason: 'complete' },
        ],
      })
      await ctx.sessionStore.save({
        id: 's-err',
        version: SESSION_FORMAT_VERSION,
        events: [
          { seq: 0, ts: 2000, type: 'session/open', version: SESSION_FORMAT_VERSION },
          { seq: 1, ts: 2001, type: 'turn/start', turn: 1 },
          { seq: 2, ts: 2002, type: 'user/message', text: 'boom', kind: 'wake' },
          { seq: 3, ts: errEndTs, type: 'turn/end', turn: 1, reason: 'rate_limit' },
        ],
      })
      await ctx.sessionStore.save({
        id: 's-open',
        version: SESSION_FORMAT_VERSION,
        events: [
          { seq: 0, ts: 3000, type: 'session/open', version: SESSION_FORMAT_VERSION },
          { seq: 1, ts: 3001, type: 'turn/start', turn: 1 },
          { seq: 2, ts: 3002, type: 'user/message', text: 'still running', kind: 'wake' },
        ],
      })
      await ctx.sessionStore.save({
        id: 's-empty',
        version: SESSION_FORMAT_VERSION,
        events: [{ seq: 0, ts: 4000, type: 'session/open', version: SESSION_FORMAT_VERSION }],
      })
    } finally {
      await ctx.fiber.dispose()
      await driver.close()
    }
  }

  // Boot #2: brand-new Context / cold caches (simulating full service restart)
  const executedSql: string[] = []
  setSqliteObserver((ev: SqlMetricEvent) => {
    executedSql.push(ev.sql)
  })
  const driver2 = new SqliteAsyncDriver({ path: dbPath })
  const ctx2 = new Context()
  const registeredSpecs: Array<ReturnType<typeof sessionsPlugin.sessionsCollection>> = []
  ctx2.provide('database' as never)
  ctx2.set('database' as never, {
    register: (s: ReturnType<typeof sessionsPlugin.sessionsCollection>) => {
      registeredSpecs.push(s)
      return () => {}
    },
  } as never)
  await ctx2.plugin(sessionStorePlugin, { driver: 'sqlite', sqlDriver: driver2, ownsSqlDriver: false })
  await ctx2.plugin(sessionsPlugin)
  try {
    const spec = registeredSpecs[0]
    assert.ok(spec)

    // 1. Cold db_list /agents (listPage path) hydrates lastTurnEndedAt & lastTurnEndReason
    const page = await spec.listPage?.({
      sortField: 'updatedAt',
      sortDir: 'desc',
      offset: 0,
      limit: 20,
    })
    assert.ok(page)
    const pageById = new Map(page.rows.map((r) => [r.id, r]))
    assert.equal(pageById.get('s-ok')?.lastTurnEndedAt, okEndTs)
    assert.equal(pageById.get('s-ok')?.lastTurnEndReason, 'complete')
    assert.equal(pageById.get('s-ok')?.activityState, 'review')
    assert.equal(pageById.get('s-err')?.lastTurnEndedAt, errEndTs)
    assert.equal(pageById.get('s-err')?.lastTurnEndReason, 'rate_limit')
    assert.equal(pageById.get('s-err')?.activityState, 'error')
    assert.equal(pageById.get('s-open')?.lastTurnEndedAt, undefined)
    assert.equal(pageById.get('s-open')?.lastTurnEndReason, undefined)
    assert.equal(pageById.get('s-empty')?.lastTurnEndedAt, undefined)
    assert.equal(pageById.get('s-empty')?.lastTurnEndReason, undefined)

    // 2. Cold spec.list() (listSummaries path) matches identically
    const listed = await spec.list()
    const listById = new Map(listed.map((r) => [r.id, r]))
    assert.equal(listById.get('s-ok')?.lastTurnEndReason, 'complete')
    assert.equal(listById.get('s-err')?.lastTurnEndReason, 'rate_limit')
    assert.equal(listById.get('s-err')?.activityState, 'error')

    // 3. Cold peekSummaryAsync (db_read /agents/<id> path) matches identically
    const readErr = await spec.get('s-err')
    assert.equal(readErr?.lastTurnEndedAt, errEndTs)
    assert.equal(readErr?.lastTurnEndReason, 'rate_limit')
    assert.equal(readErr?.activityState, 'error')

    // 4. Verify NO full event-stream scan (`ORDER BY seq ASC`) ever ran
    const fullScans = executedSql.filter((sql) => /FROM\s+events.*ORDER\s+BY\s+seq\s+ASC/i.test(sql))
    assert.equal(fullScans.length, 0, `expected zero full event-stream reads, saw: ${fullScans.join('; ')}`)
  } finally {
    setSqliteObserver(null)
    await ctx2.fiber.dispose()
    await driver2.close()
  }
})

test('AsyncSqlSessionStore persists monotonic per-account agent_read_cursors across restart and cleans up on delete', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-read-cursors-'))
  dirs.push(dir)
  const dbPath = join(dir, 'biu.sqlite')
  const { runWithAccount } = await import('@biu/host-runtime/data-paths')
  const { Context } = await import('cordis')
  const sessionStorePlugin = await import('./index.ts')
  const sessionsPlugin = await import('../index.ts')

  const biuDb = openAndMigrateBiu(dbPath)
  biuDb.close()

  const driver1 = new SqliteAsyncDriver({ path: dbPath })
  const store1 = new AsyncSqlSessionStore(driver1, false)
  await store1.prepare()
  await store1.save({
    id: 'cur-1',
    version: SESSION_FORMAT_VERSION,
    events: [
      { seq: 1, ts: 1000, type: 'turn/start', turn: 1 },
      { seq: 2, ts: 5000, type: 'turn/end', turn: 1, reason: 'complete' },
    ],
  })
  // Monotonic MAX: higher value wins, older value never regresses
  assert.equal(await store1.markReviewed('cur-1', 3000, 'acc-a'), 3000)
  assert.equal(await store1.markReviewed('cur-1', 6000, 'acc-a'), 6000)
  assert.equal(await store1.markReviewed('cur-1', 2000, 'acc-a'), 6000)
  assert.equal(await store1.markReviewed('cur-1', 4000, 'acc-b'), 4000)
  store1.close()
  await driver1.close()

  // Restart with completely fresh driver + Context + SessionsService
  const driver2 = new SqliteAsyncDriver({ path: dbPath })
  const ctx2 = new Context()
  const registeredSpecs: Array<ReturnType<typeof sessionsPlugin.sessionsCollection>> = []
  ctx2.provide('database' as never)
  ctx2.set('database' as never, {
    register: (s: ReturnType<typeof sessionsPlugin.sessionsCollection>) => {
      registeredSpecs.push(s)
      return () => {}
    },
  } as never)
  await ctx2.plugin(sessionStorePlugin, { driver: 'sqlite', sqlDriver: driver2, ownsSqlDriver: false })
  await ctx2.plugin(sessionsPlugin)
  try {
    const spec = registeredSpecs[0]!
    // acc-a reviewed at 6000 >= turn/end 5000 => idle
    const recA = await runWithAccount('acc-a', () => spec.get?.('cur-1'))
    assert.equal(recA?.activityState, 'idle')
    // acc-b reviewed at 4000 < turn/end 5000 => review
    const recB = await runWithAccount('acc-b', () => spec.get?.('cur-1'))
    assert.equal(recB?.activityState, 'review')

    // SQL pushdown refuses activityState sort (returns null so caller sorts in memory)
    const noPush = await spec.listPage?.({
      sortField: 'activityState',
      sortDir: 'asc',
      offset: 0,
      limit: 20,
    })
    assert.equal(noPush, null)

    // Delete cleans up agent_read_cursors
    assert.equal(await ctx2.sessionStore.delete('cur-1'), true)
    assert.equal(await ctx2.sessionStore.getReviewedAtAsync?.('cur-1', 'acc-a'), undefined)
    assert.equal(await ctx2.sessionStore.getReviewedAtAsync?.('cur-1', 'acc-b'), undefined)
  } finally {
    await ctx2.fiber.dispose()
    await driver2.close()
  }
})

test('AsyncSqlSessionStore deduplicates large system/prompt events in prompt_blobs and transparently hydrates on all read paths', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-prompt-blobs-'))
  dirs.push(dir)
  const biuPath = join(dir, 'biu.sqlite')
  const eventsPath = join(dir, 'events.sqlite')
  const store = await openAsyncSessionStore(biuPath)
  try {
    const bigPrompt = `SYSTEM_PROMPT_HEADER\n${'P'.repeat(4096)}\nSYSTEM_PROMPT_FOOTER`
    const rec: SessionRecord = {
      id: 'sess-blobs',
      version: SESSION_FORMAT_VERSION,
      events: [
        { seq: 0, ts: 1000, type: 'session/open', version: SESSION_FORMAT_VERSION },
        { seq: 1, ts: 1001, type: 'system/prompt', text: bigPrompt },
        { seq: 2, ts: 1002, type: 'user/message', text: 'turn 1', kind: 'wake' },
        { seq: 3, ts: 1003, type: 'system/prompt', text: bigPrompt },
        { seq: 4, ts: 1004, type: 'user/message', text: 'turn 2', kind: 'wake' },
        { seq: 5, ts: 1005, type: 'system/prompt', text: bigPrompt },
      ],
    }
    await store.save(rec)

    // Verify only 1 blob row was stored and events.event_json holds lightweight sha256 stub
    const rawEvDb = new DatabaseSync(eventsPath)
    try {
      const blobs = rawEvDb.prepare('SELECT sha256, content FROM prompt_blobs').all() as Array<{
        sha256: string
        content: string
      }>
      assert.equal(blobs.length, 1, 'identical system/prompt across 3 turns must deduplicate to 1 prompt_blobs row')
      assert.equal(blobs[0]!.content, bigPrompt)

      const rawEv = rawEvDb
        .prepare(`SELECT event_json FROM events WHERE agent_id = 'sess-blobs' AND seq = 1`)
        .get() as { event_json: string }
      const parsedRaw = JSON.parse(rawEv.event_json) as { text: string; promptBlobSha256?: string }
      assert.equal(parsedRaw.text, '')
      assert.equal(parsedRaw.promptBlobSha256, blobs[0]!.sha256)
    } finally {
      rawEvDb.close()
    }

    // Reopen with cold cache and verify transparent hydration across load, loadMany, loadEvent, loadEventsAfter, loadTail
    store.close()
    const store2 = await openAsyncSessionStore(biuPath)
    try {
      const loaded = await store2.load('sess-blobs')
      assert.equal(loaded?.events[1]?.type === 'system/prompt' && loaded.events[1].text, bigPrompt)
      assert.equal(loaded?.events[5]?.type === 'system/prompt' && loaded.events[5].text, bigPrompt)
      assert.equal('promptBlobSha256' in (loaded!.events[1] as unknown as Record<string, unknown>), false)

      const ev3 = await store2.loadEvent('sess-blobs', 3)
      assert.equal(ev3?.type === 'system/prompt' && ev3.text, bigPrompt)

      const delta = await store2.loadEventsAfter('sess-blobs', 4)
      assert.equal(delta?.events[0]?.type === 'system/prompt' && delta.events[0].text, bigPrompt)

      const many = await store2.loadMany(['sess-blobs'])
      const manyEv1 = many.get('sess-blobs')?.events[1]
      assert.equal(manyEv1?.type === 'system/prompt' && manyEv1.text, bigPrompt)

      const tail = await store2.loadTail('sess-blobs', 2)
      assert.equal(tail?.events.length, 2)
      assert.equal(tail?.events[1]?.type === 'system/prompt' && tail.events[1].text, bigPrompt)
      assert.equal(tail?.hasMore, true)

      const meta = await store2.loadMeta('sess-blobs')
      assert.equal(meta?.id, 'sess-blobs')
      assert.equal(meta?.eventCount, 6)
    } finally {
      store2.close()
    }
  } finally {
    store.close()
  }
})

test('AsyncSqlSessionStore write-through agent_read_cursors cache eliminates repeat SQL queries and supports clean invalidation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-cursor-cache-'))
  dirs.push(dir)
  const biuPath = join(dir, 'biu.sqlite')
  const store = await openAsyncSessionStore(biuPath)
  try {
    await store.markReviewed('ag-1', 5000, 'acc-1')
    await store.markReviewed('ag-2', 7000, 'acc-1')

    const sqlLog: SqlMetricEvent[] = []
    setSqliteObserver((ev) => sqlLog.push(ev))
    try {
      // First hydrate warms the (wsId:accountId) scope in 1 SQL query
      const first = await store.hydrateReviewedAts(['ag-1', 'ag-2'], 'acc-1')
      assert.equal(first.get('ag-1'), 5000)
      assert.equal(first.get('ag-2'), 7000)
      assert.equal(sqlLog.length, 1)

      // Subsequent hydrates serve 100% from write-through cache (0 SQL)
      sqlLog.length = 0
      const second = await store.hydrateReviewedAts(['ag-1', 'ag-2'], 'acc-1')
      assert.equal(second.get('ag-1'), 5000)
      assert.equal(second.get('ag-2'), 7000)
      assert.equal(sqlLog.length, 0, 'warm hydrateReviewedAts must execute 0 SQL queries')

      // Monotonic lower-timestamp markReviewed short-circuits in memory (0 SQL)
      assert.equal(await store.markReviewed('ag-1', 4000, 'acc-1'), 5000)
      assert.equal(sqlLog.length, 0, 'non-advancing markReviewed must execute 0 SQL queries')

      // Advancing markReviewed writes through in 1 SQL (no follow-up SELECT when scope is hydrated)
      assert.equal(await store.markReviewed('ag-1', 9000, 'acc-1'), 9000)
      assert.equal(sqlLog.length, 1)
      assert.equal(store.getReviewedAt('ag-1', 'acc-1'), 9000)

      // Explicit invalidation forces next hydrate to re-read from SQLite
      store.invalidateReviewedCursors('', 'acc-1')
      sqlLog.length = 0
      const reloaded = await store.hydrateReviewedAts(['ag-1'], 'acc-1')
      assert.equal(reloaded.get('ag-1'), 9000)
      assert.equal(sqlLog.length, 1)
    } finally {
      setSqliteObserver(null)
    }
  } finally {
    store.close()
  }
})
