import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { DATA_DIR_NAME } from '@biu/host-runtime/data-paths'
import { hashedAssetName, hashedAssetRel } from '@biu/host-storage/cas'
import { SqliteAsyncDriver } from '../sqlite-async-driver.ts'
import { adoptCasAssets } from './adopt-cas-assets.ts'
import { migrateDesktopDataDir } from './data-dir-migrate.ts'
import { openSqlite } from './sqlite-open.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migrateDesktopDataDir folds leftover asset layers into CAS and rewrites SQLite refs', () => {
  const root = mkdtempSync(join(tmpdir(), 'biu-desktop-cas-'))
  dirs.push(root)
  const biu = join(root, DATA_DIR_NAME)
  mkdirSync(join(biu, 'assets', 'page'), { recursive: true })
  mkdirSync(join(biu, 'assets', 'db'), { recursive: true })
  mkdirSync(join(biu, 'page', 'assets'), { recursive: true })
  writeFileSync(join(biu, 'assets', 'page', 'hero.png'), 'hero')
  writeFileSync(join(biu, 'assets', 'db', 'board.json'), '{}')
  writeFileSync(join(biu, 'page', 'assets', 'hero.png'), 'hero')

  const db = openSqlite(join(biu, 'biu.sqlite'))
  db.exec(`
    CREATE TABLE pages (id TEXT PRIMARY KEY, title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', parent_id TEXT, depends_on_json TEXT NOT NULL DEFAULT '[]', emoji TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE attachments (name TEXT PRIMARY KEY, etag TEXT NOT NULL, mime TEXT NOT NULL, bytes INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'asset', created_at INTEGER NOT NULL);
    CREATE TABLE content_refs (collection TEXT NOT NULL, record_id TEXT NOT NULL, name TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY (collection, record_id, name, source));
    CREATE TABLE record_banners (collection TEXT NOT NULL, record_id TEXT NOT NULL, kind TEXT NOT NULL, html TEXT NOT NULL);
  `)
  db.prepare(`INSERT INTO pages (id, title, notes, created_at, updated_at) VALUES ('p1', '页', ?, 1, 1)`).run(
    '![x](/api/db/file/hero.png)\n',
  )
  db.prepare(
    `INSERT INTO attachments (name, etag, mime, bytes, kind, created_at) VALUES ('hero.png', 'hero.png', 'image/png', 4, 'asset', 1)`,
  ).run()
  db.prepare(`INSERT INTO content_refs (collection, record_id, name, source) VALUES ('/pages', 'p1', 'hero.png', 'content')`).run()
  db.prepare(
    `INSERT INTO record_banners (collection, record_id, kind, html) VALUES ('/pages', 'p1', 'html', '<img src="/api/page/file/hero.png">')`,
  ).run()
  db.close()

  migrateDesktopDataDir(root)

  const hashed = hashedAssetName(Buffer.from('hero'), 'hero.png')
  assert.equal(readFileSync(join(biu, 'assets', 'hash', hashedAssetRel(hashed)), 'utf8'), 'hero')
  assert.equal(existsSync(join(biu, 'assets', 'page')), false)
  assert.equal(existsSync(join(biu, 'page', 'assets')), false)

  const again = openSqlite(join(biu, 'biu.sqlite'))
  try {
    const body = (again.prepare('SELECT body FROM editor_content WHERE record_id = ?').get('p1') as { body: string }).body
    assert.match(body, new RegExp(`/api/db/file/${hashed}`))
    assert.equal(body.includes('hero.png'), false)
    const banner = (again.prepare('SELECT html FROM record_banners WHERE record_id = ?').get('p1') as { html: string }).html
    assert.match(banner, new RegExp(hashed))
    const ref = again.prepare('SELECT name FROM content_refs WHERE record_id = ?').get('p1') as { name: string }
    assert.equal(ref.name, hashed)
    const att = again.prepare('SELECT name, storage, kind FROM attachments WHERE name = ?').get(hashed) as {
      name: string
      storage: string
      kind: string
    }
    assert.equal(att.name, hashed)
    assert.equal(att.storage, 'hash')
  } finally {
    again.close()
  }
})

test('adoptCasAssets ledgers doc files and block_refs from page_block_index', () => {
  const root = mkdtempSync(join(tmpdir(), 'biu-adopt-cas-'))
  dirs.push(root)
  const biu = join(root, DATA_DIR_NAME)
  mkdirSync(join(biu, 'assets', 'doc'), { recursive: true })
  writeFileSync(join(biu, 'assets', 'doc', '画板-edd9.json'), '{"ok":1}')

  const db = openSqlite(join(biu, 'biu.sqlite'))
  db.exec(`
    CREATE TABLE pages (id TEXT PRIMARY KEY, title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', parent_id TEXT, depends_on_json TEXT NOT NULL DEFAULT '[]', emoji TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE page_block_index (
      page_id TEXT NOT NULL, block_id TEXT NOT NULL, kind TEXT NOT NULL, plugin TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL, page_title TEXT NOT NULL DEFAULT '', data_json TEXT NOT NULL,
      page_created_at INTEGER NOT NULL DEFAULT 0, page_updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (page_id, block_id)
    );
  `)
  db.prepare(
    `INSERT INTO page_block_index(page_id, block_id, kind, plugin, title, page_title, data_json, page_created_at, page_updated_at)
     VALUES ('p000', 'edd9aaaa', 'excalidraw', 'page-excalidraw', '草图', '页', ?, 1, 1)`,
  ).run(JSON.stringify({ assets: ['画板-edd9.json'] }))
  db.close()

  adoptCasAssets(biu)

  const again = openSqlite(join(biu, 'biu.sqlite'))
  try {
    const att = again.prepare('SELECT storage, kind, bytes FROM attachments WHERE name = ?').get('画板-edd9.json') as {
      storage: string
      kind: string
      bytes: number
    }
    assert.equal(att.storage, 'name')
    assert.equal(existsSync(join(biu, 'assets', 'doc')), false)
    assert.equal(existsSync(join(biu, 'assets', 'name', '画板-edd9.json')), true)
    assert.equal(att.kind, 'core')
    assert.ok(att.bytes > 0)
    const ref = again.prepare('SELECT source FROM block_refs WHERE name = ?').get('画板-edd9.json') as { source: string }
    assert.equal(ref.source, 'block:edd9aaaa:core')
  } finally {
    again.close()
  }
})

test('SqliteAsyncDriver.adoptLegacyAssets adopts legacy assets for file-backed drivers and no-ops for :memory:', async () => {
  const memDriver = new SqliteAsyncDriver({ path: ':memory:' })
  try {
    assert.doesNotThrow(() => memDriver.adoptLegacyAssets())
  } finally {
    await memDriver.close()
  }

  const root = mkdtempSync(join(tmpdir(), 'biu-driver-adopt-'))
  dirs.push(root)
  const biu = join(root, DATA_DIR_NAME)
  mkdirSync(join(biu, 'assets', 'page'), { recursive: true })
  writeFileSync(join(biu, 'assets', 'page', 'legacy.png'), 'png-bytes')

  const driver = new SqliteAsyncDriver({ path: join(biu, 'biu.sqlite') })
  try {
    await driver.healthCheck()
    driver.adoptLegacyAssets()
    const hashed = hashedAssetName(Buffer.from('png-bytes'), 'legacy.png')
    assert.equal(readFileSync(join(biu, 'assets', 'hash', hashedAssetRel(hashed)), 'utf8'), 'png-bytes')
    assert.equal(existsSync(join(biu, 'assets', 'page')), false)
    const row = await driver.queryOne<{ name: string; storage: string }>(
      'SELECT name, storage FROM attachments WHERE name = ?',
      [hashed],
    )
    assert.deepEqual({ ...row }, { name: hashed, storage: 'hash' })
  } finally {
    await driver.close()
  }
})
