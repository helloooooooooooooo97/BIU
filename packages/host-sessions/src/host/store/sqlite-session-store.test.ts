import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { SESSION_FORMAT_VERSION, type SessionRecord } from '@biu/types/session'
import {
  ensureSqliteSessionStore,
  SESSION_DIRTY_SEQS,
  SESSION_FORCE_REPLACE,
} from './sqlite-session-store.ts'
import { openAndMigrateBiu } from '@biu/host-storage/migrate'
import { setSqliteObserver } from '@biu/host-storage/sqlite'
import type { SqlMetricEvent } from '@biu/host-runtime/ports'
import { rebuildHealedEvents } from '@biu/host-sessions'

const require = createRequire(import.meta.url)
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite')

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('SqliteSessionStore.loadEvent fetches a single event by (sessionId, seq)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-session-event-'))
  dirs.push(dir)
  const store = await ensureSqliteSessionStore(join(dir, 'biu.sqlite'), join(dir, 'events.sqlite'))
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

test('SqliteSessionStore.save rewrites in-place mutated trailing and dirty events keeping same count and seq', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-session-mutate-'))
  dirs.push(dir)
  const biuPath = join(dir, 'biu.sqlite')
  const eventsPath = join(dir, 'events.sqlite')
  const store = await ensureSqliteSessionStore(biuPath, eventsPath)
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

test('SqliteSessionStore.listSummaries pushes workspace_id filtering down into SQL via resource_policies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-session-ws-sql-'))
  dirs.push(dir)
  const biuPath = join(dir, 'biu.sqlite')
  const eventsPath = join(dir, 'events.sqlite')
  const store = await ensureSqliteSessionStore(biuPath, eventsPath)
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

test('D1: SqliteSessionStore.save persists full rewritten/reordered/shifted logs after rebuildHealedEvents and force-replace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-session-d1-'))
  dirs.push(dir)
  const store = await ensureSqliteSessionStore(join(dir, 'biu.sqlite'), join(dir, 'events.sqlite'))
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

test('SqliteSessionStore.save and delete use SAVEPOINT cleanly when outer transaction is active on shared biu.sqlite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-session-nested-tx-'))
  const biuPath = join(dir, 'biu.sqlite')
  const eventsPath = join(dir, 'events.sqlite')
  const store = await ensureSqliteSessionStore(biuPath, eventsPath)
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

test('SqliteSessionStore ensures covering indexes and uses index scans in EXPLAIN QUERY PLAN', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-session-indexes-'))
  dirs.push(dir)
  const biuPath = join(dir, 'biu.sqlite')
  const eventsPath = join(dir, 'events.sqlite')
  const store = await ensureSqliteSessionStore(biuPath, eventsPath)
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
      assert.ok(eventIndexes.includes('events_session_seq'))
      assert.ok(eventIndexes.includes('events_session_ts'))
      assert.ok(eventIndexes.includes('events_type_session_ts'))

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

      // 4. loadEventsAfter / latestSeq use index SEARCH on (session_id, seq)
      const afterPlan = planDetails(
        'SELECT event_json FROM eventsdb.events WHERE session_id = ? AND seq > ? ORDER BY seq ASC',
        'sess-idx-0',
        0,
      )
      assert.match(afterPlan, /SEARCH .*events USING (COVERING )?INDEX/i)

      // 5. Event type + session aggregation uses covering index events_type_session_ts (SEARCH, not full table SCAN)
      const typeAggPlan = planDetails(
        `SELECT session_id, MAX(ts) FROM eventsdb.events WHERE type = 'user/message' GROUP BY session_id`,
      )
      assert.match(typeAggPlan, /SEARCH .*events USING COVERING INDEX events_type_session_ts/i)

      // 6. Session timestamp aggregation uses covering index events_session_ts (skips event_json blobs)
      const tsAggPlan = planDetails('SELECT session_id, MIN(ts) FROM eventsdb.events GROUP BY session_id')
      assert.match(tsAggPlan, /USING COVERING INDEX events_session_ts/i)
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

test('SqliteSessionStore open and reopen produce zero SQLite exec errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-session-idempotent-'))
  dirs.push(dir)
  const biuPath = join(dir, 'biu.sqlite')
  const eventsPath = join(dir, 'events.sqlite')

  const events: SqlMetricEvent[] = []
  setSqliteObserver((ev) => events.push(ev))
  try {
    // 1. Fresh open (migrates + adds last_message_at/first_event_at)
    const first = await ensureSqliteSessionStore(biuPath, eventsPath)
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
    const reopened = await ensureSqliteSessionStore(biuPath, eventsPath)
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

test('SqliteSessionStore.findHealCandidateIds and loadMany avoid N+1 queries across many sessions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-session-batch-heal-'))
  dirs.push(dir)
  const biuPath = join(dir, 'biu.sqlite')
  const eventsPath = join(dir, 'events.sqlite')
  const store = await ensureSqliteSessionStore(biuPath, eventsPath)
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
      assert.equal(sqlLog.length, 1, `findHealCandidateIds must run in 1 SQL query, got ${sqlLog.length}`)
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
