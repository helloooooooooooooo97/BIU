import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LATEST_EVENTS_SCHEMA, migrateEvents, openAndMigrateEvents } from './events-migrate.ts'
import { getSchemaVersion, openSqlite } from './sqlite-open.ts'

test('empty events database fast path sets user_version and covering indexes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'events-mig-'))
  const db = openAndMigrateEvents(join(dir, 'events.sqlite'))
  assert.equal(getSchemaVersion(db), LATEST_EVENTS_SCHEMA)
  const names = (
    db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as Array<{
      name: string
    }>
  ).map((row) => row.name)
  assert.equal(names.includes('events'), true)
  assert.equal(names.includes('prompt_blobs'), true)
  const cols = (db.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>).map((row) => row.name)
  assert.equal(cols.includes('agent_id'), true)
  assert.equal(cols.includes('session_id'), false)
  const indexes = (db.prepare('PRAGMA index_list(events)').all() as Array<{ name: string }>).map((row) => row.name)
  assert.equal(indexes.includes('events_agent_seq'), true)
  assert.equal(indexes.includes('events_agent_ts'), true)
  assert.equal(indexes.includes('events_type_agent_ts'), true)
  db.close()
})

test('existing events table is upgraded to latest schema with covering indexes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'events-old-'))
  const db = openSqlite(join(dir, 'events.sqlite'), { foreignKeys: false })
  db.exec(`CREATE TABLE events (session_id TEXT, seq INTEGER, ts INTEGER, type TEXT, event_json TEXT, PRIMARY KEY (session_id, seq))`)
  assert.equal(getSchemaVersion(db), 0)
  migrateEvents(db)
  assert.equal(getSchemaVersion(db), LATEST_EVENTS_SCHEMA)
  const cols = (db.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>).map((row) => row.name)
  assert.equal(cols.includes('agent_id'), true)
  assert.equal(cols.includes('session_id'), false)
  const indexes = (db.prepare('PRAGMA index_list(events)').all() as Array<{ name: string }>).map((row) => row.name)
  assert.equal(indexes.includes('events_agent_seq'), true)
  assert.equal(indexes.includes('events_agent_ts'), true)
  assert.equal(indexes.includes('events_type_agent_ts'), true)
  assert.equal(indexes.includes('events_session_seq'), false)
  assert.equal(indexes.includes('events_session_ts'), false)
  assert.equal(indexes.includes('events_type_session_ts'), false)
  db.close()
})

test('events v2 -> v3 renames session_id to agent_id, swaps indexes, and rewrites sender.sessionId without corrupting prose', () => {
  const dir = mkdtempSync(join(tmpdir(), 'events-v2-v3-'))
  const db = openSqlite(join(dir, 'events.sqlite'), { foreignKeys: false })
  migrateEvents(db, { target: 2 })
  assert.equal(getSchemaVersion(db), 2)
  const v2Cols = (db.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>).map((r) => r.name)
  assert.equal(v2Cols.includes('session_id'), true)

  db.prepare(`INSERT INTO events (session_id, seq, ts, type, event_json) VALUES (?, ?, ?, ?, ?)`).run(
    'ag-1',
    0,
    1000,
    'user/message',
    JSON.stringify({
      type: 'user/message',
      text: 'keep literal "sessionId":"prose" untouched',
      sender: { kind: 'agent', name: 'Helper', sessionId: 'ag-sender-1' },
    }),
  )
  db.prepare(`INSERT INTO events (session_id, seq, ts, type, event_json) VALUES (?, ?, ?, ?, ?)`).run(
    'ag-1',
    1,
    1001,
    'user/message',
    JSON.stringify({
      type: 'user/message',
      text: 'just mentioning "sessionId":"abc" in text without sender',
    }),
  )
  db.prepare(`INSERT INTO events (session_id, seq, ts, type, event_json) VALUES (?, ?, ?, ?, ?)`).run(
    'ag-1',
    2,
    1002,
    'assistant/message',
    JSON.stringify({
      type: 'assistant/message',
      text: '{"sessionId":"do-not-touch"}',
    }),
  )

  migrateEvents(db)
  assert.equal(getSchemaVersion(db), LATEST_EVENTS_SCHEMA)

  const v3Cols = (db.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>).map((r) => r.name)
  assert.equal(v3Cols.includes('agent_id'), true)
  assert.equal(v3Cols.includes('session_id'), false)
  const tables = (
    db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>
  ).map((r) => r.name)
  assert.equal(tables.includes('prompt_blobs'), true)

  const indexes = (db.prepare('PRAGMA index_list(events)').all() as Array<{ name: string }>).map((r) => r.name)
  assert.equal(indexes.includes('events_agent_seq'), true)
  assert.equal(indexes.includes('events_agent_ts'), true)
  assert.equal(indexes.includes('events_type_agent_ts'), true)
  assert.equal(indexes.includes('events_session_seq'), false)
  assert.equal(indexes.includes('events_session_ts'), false)
  assert.equal(indexes.includes('events_type_session_ts'), false)

  const rows = db
    .prepare('SELECT agent_id, seq, event_json FROM events ORDER BY seq ASC')
    .all() as Array<{ agent_id: string; seq: number; event_json: string }>
  assert.equal(rows.length, 3)

  const ev0 = JSON.parse(rows[0]!.event_json) as { text: string; sender: Record<string, unknown> }
  assert.equal(rows[0]!.agent_id, 'ag-1')
  assert.equal(ev0.text, 'keep literal "sessionId":"prose" untouched')
  assert.deepEqual(ev0.sender, { kind: 'agent', name: 'Helper', agentId: 'ag-sender-1' })

  const ev1 = JSON.parse(rows[1]!.event_json) as { text: string }
  assert.equal(ev1.text, 'just mentioning "sessionId":"abc" in text without sender')

  const ev2 = JSON.parse(rows[2]!.event_json) as { text: string }
  assert.equal(ev2.text, '{"sessionId":"do-not-touch"}')

  // Idempotent re-run at latest schema
  migrateEvents(db)
  assert.equal(getSchemaVersion(db), LATEST_EVENTS_SCHEMA)
  db.close()
})

test('events v3 -> v4 creates prompt_blobs content-addressed table', () => {
  const dir = mkdtempSync(join(tmpdir(), 'events-v3-v4-'))
  const db = openSqlite(join(dir, 'events.sqlite'), { foreignKeys: false })
  migrateEvents(db, { target: 3 })
  assert.equal(getSchemaVersion(db), 3)
  const before = (
    db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'prompt_blobs'`).all() as Array<{ name: string }>
  )
  assert.equal(before.length, 0)

  migrateEvents(db)
  assert.equal(getSchemaVersion(db), 4)
  const cols = (db.prepare('PRAGMA table_info(prompt_blobs)').all() as Array<{ name: string }>).map((r) => r.name)
  assert.deepEqual(cols, ['sha256', 'content'])
  db.close()
})
