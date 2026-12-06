import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { SESSION_FORMAT_VERSION, type SessionRecord } from '@biu/type-session'
import {
  ensureSqliteSessionStore,
  SESSION_DIRTY_SEQS,
  SESSION_FORCE_REPLACE,
} from './sqlite-session-store.ts'
import { openAndMigrateBiu } from '@biu/host-plugin-loader/data-dir'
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
