import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureBiuAssetSchema } from './biu-schema.ts'
import { openAndMigrateBiu } from './biu-migrate.ts'
import { replacePageBlockRefs, upsertAttachmentRow } from './adopt-cas-assets.ts'
import {
  SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_CACHE_SIZE_KB,
  SQLITE_JOURNAL_SIZE_LIMIT_BYTES,
  SQLITE_MMAP_SIZE_BYTES,
  SQLITE_WAL_AUTOCHECKPOINT,
  openSqlite,
} from './sqlite-open.ts'

test('openSqlite creates a missing parent directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-sqlite-open-'))
  const db = openSqlite(join(dir, 'nested', 'biu.sqlite'))
  const row = db.prepare('SELECT 1 AS ok').get() as { ok?: number }
  db.close()
  assert.equal(row.ok, 1)
})

test('openSqlite sets WAL, journal_size_limit, busy_timeout, cache_size, mmap_size, and wal_autocheckpoint=0 with env rollback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-sqlite-open-'))
  const db = openSqlite(join(dir, 'biu.sqlite'))
  const journal = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string }
  const timeout = db.prepare('PRAGMA busy_timeout').get() as { timeout?: number; busy_timeout?: number }
  const auto = db.prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint?: number }
  const cache = db.prepare('PRAGMA cache_size').get() as { cache_size?: number }
  const limit = db.prepare('PRAGMA journal_size_limit').get() as { journal_size_limit?: number }
  const mmap = db.prepare('PRAGMA mmap_size').get() as { mmap_size?: number }
  db.close()
  assert.equal(String(journal.journal_mode ?? '').toLowerCase(), 'wal')
  assert.equal(Number(timeout.timeout ?? timeout.busy_timeout), SQLITE_BUSY_TIMEOUT_MS)
  assert.equal(SQLITE_WAL_AUTOCHECKPOINT, 0)
  assert.equal(Number(auto.wal_autocheckpoint), 0)
  assert.equal(SQLITE_CACHE_SIZE_KB, 8_192)
  assert.equal(Number(cache.cache_size), -SQLITE_CACHE_SIZE_KB)
  assert.equal(SQLITE_JOURNAL_SIZE_LIMIT_BYTES, 16 * 1024 * 1024)
  assert.equal(Number(limit.journal_size_limit), SQLITE_JOURNAL_SIZE_LIMIT_BYTES)
  assert.equal(SQLITE_MMAP_SIZE_BYTES, 32 * 1024 * 1024)
  assert.equal(Number(mmap.mmap_size), SQLITE_MMAP_SIZE_BYTES)

  const prev = process.env.BIU_SQLITE_WAL_AUTOCHECKPOINT
  process.env.BIU_SQLITE_WAL_AUTOCHECKPOINT = '1000'
  try {
    const dbRollback = openSqlite(join(dir, 'biu-rollback.sqlite'))
    const autoRollback = dbRollback.prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint?: number }
    dbRollback.close()
    assert.equal(Number(autoRollback.wal_autocheckpoint), 1000)
  } finally {
    if (prev === undefined) delete process.env.BIU_SQLITE_WAL_AUTOCHECKPOINT
    else process.env.BIU_SQLITE_WAL_AUTOCHECKPOINT = prev
  }
})

test('a malformed database is moved aside and replaced', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-sqlite-corrupt-'))
  const path = join(dir, 'biu.sqlite')
  writeFileSync(path, 'this is not a sqlite database')
  const db = openSqlite(path)
  const row = db.prepare('SELECT 1 AS ok').get() as { ok?: number }
  db.close()
  assert.equal(row.ok, 1)
  assert.equal(readdirSync(dir).some((name) => name.startsWith('biu.sqlite.corrupt-')), true)
})

test('ensureBiuAssetSchema creates attachments and banner tables once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-schema-'))
  const db = openSqlite(join(dir, 'biu.sqlite'))
  ensureBiuAssetSchema(db)
  ensureBiuAssetSchema(db)
  const names = (
    db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as Array<{ name: string }>
  ).map((row) => row.name)
  db.close()
  assert.deepEqual(
    names.filter((name) =>
      ['attachments', 'banner_gallery', 'block_refs', 'content_refs', 'record_banners'].includes(name),
    ),
    ['attachments', 'banner_gallery', 'block_refs', 'content_refs', 'record_banners'],
  )
})

test('ensureBiuAssetSchema skips repeat DDL/PRAGMA/UPDATE via WeakSet per handle and after migrate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-schema-once-'))
  const rawDb = openSqlite(join(dir, 'raw.sqlite'))
  const execSqls: string[] = []
  const trackedDb = new Proxy(rawDb, {
    get(target, prop, receiver) {
      if (prop === 'exec') {
        return (sql: string) => {
          execSqls.push(sql)
          return target.exec(sql)
        }
      }
      const val = Reflect.get(target, prop, receiver)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })
  try {
    ensureBiuAssetSchema(trackedDb)
    assert.ok(execSqls.length > 0, 'first call on empty DB should initialize schema')
    execSqls.length = 0
    ensureBiuAssetSchema(trackedDb)
    replacePageBlockRefs(trackedDb, '/pages', 'p1', [{ blockId: 'b1', names: ['hero.png'] }])
    upsertAttachmentRow(trackedDb, { name: 'hero.png', etag: 'e1', mime: 'image/png', bytes: 12 })
    assert.equal(execSqls.length, 0, 'subsequent calls on the same handle must execute zero DDL/UPDATE execs')
  } finally {
    rawDb.close()
  }

  // Migrated pooled DB is pre-marked ready so even the first save runs zero DDL
  const migrated = openAndMigrateBiu(join(dir, 'migrated.sqlite'))
  const migratedExecs: string[] = []
  const trackedMigrated = new Proxy(migrated, {
    get(target, prop, receiver) {
      if (prop === 'exec') {
        return (sql: string) => {
          migratedExecs.push(sql)
          return target.exec(sql)
        }
      }
      const val = Reflect.get(target, prop, receiver)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })
  try {
    ensureBiuAssetSchema(trackedMigrated)
    replacePageBlockRefs(trackedMigrated, '/pages', 'p2', [{ blockId: 'b2', names: ['pic.png'] }])
    assert.equal(migratedExecs.length, 0, 'openAndMigrateBiu handle must skip DDL on first ensureBiuAssetSchema')
  } finally {
    migrated.close()
  }
})
