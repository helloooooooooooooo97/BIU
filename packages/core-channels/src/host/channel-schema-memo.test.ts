import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite'
import { afterEach, test } from 'vitest'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { ensureChannelsSchema } from '@biu/host-drivers-local/sqlite-raw'
import {
  ChannelDbHandle,
  ensureChannelMessagesFtsAsync,
  hasChannelMessagesFtsAsync,
  invalidateChannelMessagesFtsCache,
} from './channel-db.ts'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function counting(db: DatabaseSyncType) {
  const sqls: string[] = []
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === 'exec') {
        return (sql: string) => {
          sqls.push(sql.trim())
          return target.exec(sql)
        }
      }
      if (prop === 'prepare') {
        return (sql: string) => {
          sqls.push(sql.trim())
          return target.prepare(sql)
        }
      }
      const val = Reflect.get(target, prop, target)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })
  return { db: proxy, sqls, reset: () => (sqls.length = 0) }
}

test('ChannelDbHandle memoizes channel schema & FTS bootstrap per SqlDriverPort', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-ch-schema-memo-'))
  dirs.push(dir)
  const path = join(dir, 'biu.sqlite')
  const first = openAndMigrateBiu(path)
  const firstCounted = counting(first)
  const firstDriver = new SqliteAsyncDriver({ path: ':memory:', db: firstCounted.db, ownsDb: false })
  const handle = new ChannelDbHandle(firstDriver, { override: true })
  const driver = handle.driver()
  await handle.ensureReady(driver)
  firstCounted.reset()
  for (let i = 0; i < 5; i += 1) await handle.ensureReady(driver)
  assert.deepEqual(firstCounted.sqls, [], 'warm ChannelDbHandle.ensureReady() must execute zero SQL')

  // A second pooled proxy for the SAME physical connection: no DDL, no transactions.
  const second = openAndMigrateBiu(path)
  assert.notEqual(second, first, 'openAndMigrateBiu returns a fresh proxy per call')
  const secondCounted = counting(second)
  const secondDriver = new SqliteAsyncDriver({ path: ':memory:', db: secondCounted.db, ownsDb: false })
  const handle2 = new ChannelDbHandle(secondDriver, { override: true })
  await handle2.ensureReady(handle2.driver())
  assert.equal(secondCounted.sqls.filter((s) => /^(ALTER|BEGIN|COMMIT|DROP)/i.test(s)).length, 0)

  first.close()
  second.close()
})

test('ensureChannelsSchema re-validates after external DDL on the same connection (legacy table rebuild)', () => {
  const raw = new DatabaseSync(':memory:')
  ensureChannelsSchema(raw)
  raw.exec(`
    DROP TABLE channels;
    CREATE TABLE channels (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL DEFAULT '', name TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  `)
  ensureChannelsSchema(raw)
  const cols = (raw.prepare(`PRAGMA table_info(channels)`).all() as Array<{ name: string }>).map((c) => c.name)
  assert.ok(cols.includes('kind') && cols.includes('dm_key') && cols.includes('config_json'))
  raw.close()
})

test('ensureChannelsSchema upgrades legacy tables once, then executes zero SQL on repeat calls', () => {
  const raw = new DatabaseSync(':memory:')
  raw.exec(`
    CREATE TABLE channels (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL DEFAULT '', name TEXT NOT NULL,
      topic TEXT NOT NULL DEFAULT '', access_mode TEXT NOT NULL DEFAULT 'private', created_by TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE channel_members (channel_id TEXT NOT NULL, member_type TEXT NOT NULL, member_id TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member', added_by TEXT NOT NULL DEFAULT '', added_at INTEGER NOT NULL,
      PRIMARY KEY (channel_id, member_type, member_id));
    CREATE TABLE channel_messages (id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, seq INTEGER NOT NULL,
      sender_type TEXT NOT NULL, sender_id TEXT NOT NULL, reply_to_id TEXT NOT NULL DEFAULT '', text TEXT NOT NULL DEFAULT '',
      mentions_json TEXT NOT NULL DEFAULT '[]', trace_id TEXT NOT NULL DEFAULT '', ephemeral_to TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL);
  `)
  const counted = counting(raw)
  ensureChannelsSchema(counted.db)
  const cols = (table: string) =>
    (raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)
  assert.ok(cols('channels').includes('config_json'))
  assert.ok(cols('channels').includes('dm_key'))
  assert.ok(cols('channel_members').includes('hidden_at'))
  assert.ok(cols('channel_messages').includes('thread_root_id'))
  assert.ok(cols('channel_messages').includes('deleted_at'))
  const masterQueries = counted.sqls.filter((s) => s.includes('sqlite_master')).length
  const pragmaQueries = counted.sqls.filter((s) => s.startsWith('PRAGMA table_info')).length
  assert.equal(masterQueries, 1, 'first run reads sqlite_master exactly once')
  assert.equal(pragmaQueries, 3, 'first run reads PRAGMA table_info once per legacy table')

  counted.reset()
  ensureChannelsSchema(counted.db)
  ensureChannelsSchema(raw)
  assert.deepEqual(
    counted.sqls,
    ['PRAGMA schema_version'],
    'memoized ensureChannelsSchema only validates PRAGMA schema_version (no sqlite_master / table_info / DDL)',
  )
  raw.close()
})

test('ensureChannelsSchema on an already-current database issues no DDL or transactions', () => {
  const raw = new DatabaseSync(':memory:')
  ensureChannelsSchema(raw)
  // Fresh connection to a fully migrated file-backed DB: only one sqlite_master + three PRAGMA reads.
  const dir = mkdtempSync(join(tmpdir(), 'biu-ch-schema-current-'))
  dirs.push(dir)
  const path = join(dir, 'biu.sqlite')
  const seeded = new DatabaseSync(path)
  ensureChannelsSchema(seeded)
  seeded.close()
  const reopened = new DatabaseSync(path)
  const counted = counting(reopened)
  ensureChannelsSchema(counted.db)
  assert.equal(counted.sqls.filter((s) => /^(CREATE|ALTER|BEGIN|COMMIT)/i.test(s)).length, 0)
  assert.equal(counted.sqls.filter((s) => s.includes('sqlite_master')).length, 1)
  reopened.close()
  raw.close()
})

test('ensureChannelMessagesFtsAsync memoizes read-only FTS state per driver and does not issue runtime DDL', async () => {
  const raw = new DatabaseSync(':memory:')
  const counted = counting(raw)
  ensureChannelsSchema(counted.db)
  const driver = new SqliteAsyncDriver({ path: ':memory:', db: counted.db, ownsDb: false })
  const ok = await ensureChannelMessagesFtsAsync(driver)
  if (!ok) {
    raw.close()
    return // SQLite build without FTS5 trigram
  }
  counted.reset()
  assert.equal(await ensureChannelMessagesFtsAsync(driver), true)
  assert.equal(await hasChannelMessagesFtsAsync(driver), true)
  assert.deepEqual(
    counted.sqls,
    ['PRAGMA schema_version'],
    'memoized FTS checks skip sqlite_master introspection',
  )

  raw.exec('DROP TABLE channel_messages_fts')
  invalidateChannelMessagesFtsCache(driver)
  counted.reset()
  assert.equal(await ensureChannelMessagesFtsAsync(driver), false)
  assert.equal(
    counted.sqls.filter((s) => /^(CREATE|ALTER|DROP|BEGIN|COMMIT)/i.test(s)).length,
    0,
    'business-layer FTS check must execute zero runtime DDL',
  )

  // Driver-owned schema helper rebuilds the FTS5 virtual table + triggers
  ensureChannelsSchema(raw)
  invalidateChannelMessagesFtsCache(driver)
  assert.equal(await hasChannelMessagesFtsAsync(driver), true)
  const ftsRow = raw.prepare(`SELECT 1 AS ok FROM sqlite_master WHERE name = 'channel_messages_fts'`).get()
  assert.ok(ftsRow, 'FTS table is rebuilt by driver-owned ensureChannelsSchema')
  raw.close()
})
