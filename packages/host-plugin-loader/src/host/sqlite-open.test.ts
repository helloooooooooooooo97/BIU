import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureBiuAssetSchema } from './biu-schema.ts'
import {
  SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_CACHE_SIZE_KB,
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

test('openSqlite sets WAL, busy_timeout, cache_size, and wal_autocheckpoint', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-sqlite-open-'))
  const db = openSqlite(join(dir, 'biu.sqlite'))
  const journal = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string }
  const timeout = db.prepare('PRAGMA busy_timeout').get() as { timeout?: number; busy_timeout?: number }
  const auto = db.prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint?: number }
  const cache = db.prepare('PRAGMA cache_size').get() as { cache_size?: number }
  db.close()
  assert.equal(String(journal.journal_mode ?? '').toLowerCase(), 'wal')
  assert.equal(Number(timeout.timeout ?? timeout.busy_timeout), SQLITE_BUSY_TIMEOUT_MS)
  assert.equal(Number(auto.wal_autocheckpoint), SQLITE_WAL_AUTOCHECKPOINT)
  assert.equal(Number(cache.cache_size), -SQLITE_CACHE_SIZE_KB)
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
