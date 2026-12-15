import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, existsSync, mkdtempSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSqlite } from '@biu/host-drivers-local/sqlite-raw'
import { DATA_DIR_NAME, LEGACY_DATA_DIR_NAME, LEGACY_PAGE_ROOT, PAGE_DB, PAGE_ROOT, dataHome, isOnlineRuntime, runWithWorkspace } from '@biu/host-runtime/data-paths'
import { adoptPackedUserData, biuSqlitePath, dataDir, dataPath, invalidateDataDirCache, migrateDataDir, migrateLegacyPageDir, profilePath } from './data-dir.ts'
import { adoptCasAssets } from './cas.ts'
import { hashedAssetName, hashedAssetRel } from './asset-cas.ts'

test('runtime mode helpers read BIU_ONLINE lazily', () => {
  const previous = process.env.BIU_ONLINE
  try {
    process.env.BIU_ONLINE = '1'
    assert.equal(isOnlineRuntime(), true)
    process.env.BIU_ONLINE = '0'
    assert.equal(isOnlineRuntime(), false)
  } finally {
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
  }
})

test('migrateDataDir renames .cordis to .biu', () => {
  const root = mkdtempSync(join(tmpdir(), 'biu-dir-'))
  mkdirSync(join(root, LEGACY_DATA_DIR_NAME))
  writeFileSync(join(root, LEGACY_DATA_DIR_NAME, 'sessions.sqlite'), 'old')
  const dest = migrateDataDir(root)
  assert.equal(dest, join(root, DATA_DIR_NAME))
  assert.equal(existsSync(join(root, LEGACY_DATA_DIR_NAME)), false)
  assert.match(readFileSync(join(dest, 'biu.sqlite'), 'utf8'), /^SQLite format 3/)
})

test('migrateDataDir merges leftover .cordis into existing .biu', () => {
  const root = mkdtempSync(join(tmpdir(), 'biu-merge-'))
  mkdirSync(join(root, DATA_DIR_NAME))
  mkdirSync(join(root, LEGACY_DATA_DIR_NAME, 'assets'), { recursive: true })
  writeFileSync(join(root, DATA_DIR_NAME, 'keep.txt'), 'keep')
  writeFileSync(join(root, LEGACY_DATA_DIR_NAME, 'assets', 'pic.png'), 'img')
  writeFileSync(join(root, LEGACY_DATA_DIR_NAME, 'keep.txt'), 'stale')
  migrateDataDir(root)
  assert.equal(readFileSync(join(root, DATA_DIR_NAME, 'keep.txt'), 'utf8'), 'keep')
  const pic = hashedAssetName(Buffer.from('img'), 'pic.png')
  assert.equal(readFileSync(join(root, DATA_DIR_NAME, 'assets', 'hash', hashedAssetRel(pic)), 'utf8'), 'img')
  assert.equal(existsSync(join(root, DATA_DIR_NAME, 'assets', 'pic.png')), false)
  assert.equal(existsSync(join(root, LEGACY_DATA_DIR_NAME)), false)
})

test('dataPath uses .biu after migrate', () => {
  const root = mkdtempSync(join(tmpdir(), 'biu-path-'))
  mkdirSync(join(root, LEGACY_DATA_DIR_NAME))
  writeFileSync(join(root, LEGACY_DATA_DIR_NAME, 'chat-config.json'), '{}')
  assert.equal(dataDir(root), join(root, DATA_DIR_NAME))
  assert.equal(dataPath(root, 'chat-config.json'), join(root, DATA_DIR_NAME, 'chat-config.json'))
})

test('migrateDataDir moves leftover .page into .biu', () => {
  const root = mkdtempSync(join(tmpdir(), 'biu-page-'))
  mkdirSync(join(root, LEGACY_PAGE_ROOT, 'assets'), { recursive: true })
  writeFileSync(join(root, LEGACY_PAGE_ROOT, 'home.md'), 'hello')
  writeFileSync(join(root, LEGACY_PAGE_ROOT, 'pages.sqlite'), 'db')
  writeFileSync(join(root, LEGACY_PAGE_ROOT, 'assets', 'board.json'), '{}')
  migrateDataDir(root)
  assert.equal(readFileSync(join(root, PAGE_ROOT, 'home.md'), 'utf8'), 'hello')
  assert.match(readFileSync(join(root, PAGE_DB), 'utf8'), /^SQLite format 3/)
  const board = hashedAssetName(Buffer.from('{}'), 'board.json')
  assert.equal(readFileSync(join(root, DATA_DIR_NAME, 'assets', 'hash', hashedAssetRel(board)), 'utf8'), '{}')
  assert.equal(existsSync(join(root, DATA_DIR_NAME, 'assets', 'page')), false)
  assert.equal(existsSync(join(root, DATA_DIR_NAME, 'page', 'assets')), false)
  assert.equal(existsSync(join(root, LEGACY_PAGE_ROOT)), false)
})

test('migrateLegacyPageDir can move between workspace roots', () => {
  const from = mkdtempSync(join(tmpdir(), 'page-from-'))
  const to = mkdtempSync(join(tmpdir(), 'page-to-'))
  mkdirSync(join(from, LEGACY_PAGE_ROOT), { recursive: true })
  writeFileSync(join(from, LEGACY_PAGE_ROOT, 'p001.md'), 'body')
  migrateLegacyPageDir(from, to)
  assert.equal(readFileSync(join(to, PAGE_ROOT, 'p001.md'), 'utf8'), 'body')
  assert.equal(existsSync(join(from, LEGACY_PAGE_ROOT)), false)
})

test('dataPath(file) stays inside the active workspace', () => {
  const prevHome = process.env.BIU_HOME
  const prevProfile = process.env.BIU_PROFILE
  const prevUserProfile = process.env.BIU_USER_PROFILE_PATH
  delete process.env.BIU_HOME
  delete process.env.BIU_PROFILE
  delete process.env.BIU_USER_PROFILE_PATH
  const home = mkdtempSync(join(tmpdir(), 'biu-scope-'))
  const other = mkdtempSync(join(tmpdir(), 'biu-other-'))
  try {
    assert.equal(dataPath('biu.sqlite'), biuSqlitePath())
    const scoped = runWithWorkspace({ id: 'ws', root: other }, () => ({
      home: dataHome(),
      sqlite: dataPath('biu.sqlite'),
      profile: profilePath(),
    }))
    assert.equal(scoped.home, other)
    assert.equal(scoped.sqlite, join(other, DATA_DIR_NAME, 'biu.sqlite'))
    assert.equal(scoped.profile, join(other, DATA_DIR_NAME, 'profile.json'))
    assert.equal(dataPath(home, 'biu.sqlite'), join(home, DATA_DIR_NAME, 'biu.sqlite'))
  } finally {
    if (prevHome === undefined) delete process.env.BIU_HOME
    else process.env.BIU_HOME = prevHome
    if (prevProfile === undefined) delete process.env.BIU_PROFILE
    else process.env.BIU_PROFILE = prevProfile
    if (prevUserProfile === undefined) delete process.env.BIU_USER_PROFILE_PATH
    else process.env.BIU_USER_PROFILE_PATH = prevUserProfile
  }
})

test('profilePath prefers BIU_USER_PROFILE_PATH and ignores HostProfile values in BIU_PROFILE', () => {
  const prevProfile = process.env.BIU_PROFILE
  const prevUserProfile = process.env.BIU_USER_PROFILE_PATH
  const root = mkdtempSync(join(tmpdir(), 'biu-profile-path-'))
  try {
    const fallback = join(root, DATA_DIR_NAME, 'profile.json')

    // HostProfile tokens must NOT be treated as file paths
    delete process.env.BIU_USER_PROFILE_PATH
    for (const token of ['desktop', 'cloud-api', 'cloud-worker', 'all', ' Cloud-API ']) {
      process.env.BIU_PROFILE = token
      assert.equal(profilePath(root), fallback, `BIU_PROFILE=${token} should fall back to default profile.json`)
    }

    // Legacy file path in BIU_PROFILE remains supported when BIU_USER_PROFILE_PATH is unset
    const legacyFile = join(root, 'legacy-profile.json')
    process.env.BIU_PROFILE = legacyFile
    assert.equal(profilePath(root), legacyFile)

    // BIU_USER_PROFILE_PATH takes precedence over BIU_PROFILE
    const explicitFile = join(root, 'explicit-profile.json')
    process.env.BIU_USER_PROFILE_PATH = explicitFile
    process.env.BIU_PROFILE = legacyFile
    assert.equal(profilePath(root), explicitFile)

    process.env.BIU_PROFILE = 'cloud-api'
    assert.equal(profilePath(root), explicitFile)
  } finally {
    if (prevProfile === undefined) delete process.env.BIU_PROFILE
    else process.env.BIU_PROFILE = prevProfile
    if (prevUserProfile === undefined) delete process.env.BIU_USER_PROFILE_PATH
    else process.env.BIU_USER_PROFILE_PATH = prevUserProfile
  }
})

test('dataHome prefers BIU_HOME over cwd', () => {
  const prev = process.env.BIU_HOME
  const home = mkdtempSync(join(tmpdir(), 'biu-home-'))
  process.env.BIU_HOME = home
  try {
    assert.equal(dataHome(), home)
    assert.equal(dataDir(), join(home, DATA_DIR_NAME))
  } finally {
    if (prev === undefined) delete process.env.BIU_HOME
    else process.env.BIU_HOME = prev
  }
})

test('adoptPackedUserData moves pack-host leftovers into userData and keeps dest files', () => {
  const pack = mkdtempSync(join(tmpdir(), 'biu-pack-'))
  const home = mkdtempSync(join(tmpdir(), 'biu-ud-'))
  const workspace = join(home, 'workspace')
  mkdirSync(join(pack, DATA_DIR_NAME), { recursive: true })
  mkdirSync(join(home, DATA_DIR_NAME), { recursive: true })
  mkdirSync(join(pack, '.plugin-dev', 'demo'), { recursive: true })
  writeFileSync(join(pack, DATA_DIR_NAME, 'sessions.sqlite'), 'old-sessions')
  writeFileSync(join(pack, DATA_DIR_NAME, 'keep.txt'), 'stale')
  writeFileSync(join(home, DATA_DIR_NAME, 'keep.txt'), 'keep')
  writeFileSync(join(pack, '.plugin-dev', 'demo', 'manifest.json'), '{}')
  adoptPackedUserData(pack, home, workspace)
  assert.equal(readFileSync(join(home, DATA_DIR_NAME, 'keep.txt'), 'utf8'), 'keep')
  assert.equal(readFileSync(join(workspace, '.plugin-dev', 'demo', 'manifest.json'), 'utf8'), '{}')
  assert.equal(existsSync(join(pack, '.plugin-dev', 'demo', 'manifest.json')), true)
  assert.equal(existsSync(join(pack, DATA_DIR_NAME)), false)
})

test('adoptPackedUserData does not create .biu in a dev checkout that has none', () => {
  const pack = mkdtempSync(join(tmpdir(), 'biu-dev-empty-'))
  const home = mkdtempSync(join(tmpdir(), 'biu-home-empty-'))
  mkdirSync(join(pack, 'packages'), { recursive: true })
  writeFileSync(join(pack, 'package.json'), '{}')
  adoptPackedUserData(pack, home, join(home, 'workspace'))
  assert.equal(existsSync(join(pack, DATA_DIR_NAME)), false)
  assert.equal(existsSync(join(pack, LEGACY_DATA_DIR_NAME)), false)
  assert.equal(existsSync(join(pack, LEGACY_PAGE_ROOT)), false)
  assert.equal(existsSync(join(home, DATA_DIR_NAME, 'biu.sqlite')), true)
})

test('adoptPackedUserData skips sqlite shm and wal files that checkpoint removes', () => {
  const pack = mkdtempSync(join(tmpdir(), 'biu-dev-shm-'))
  const home = mkdtempSync(join(tmpdir(), 'biu-home-shm-'))
  mkdirSync(join(pack, 'packages'), { recursive: true })
  mkdirSync(join(pack, DATA_DIR_NAME), { recursive: true })
  writeFileSync(join(pack, 'package.json'), '{}')
  writeFileSync(join(pack, DATA_DIR_NAME, 'marker.txt'), 'keep')
  writeFileSync(join(pack, DATA_DIR_NAME, 'custom.sqlite-shm'), 'shm')
  writeFileSync(join(pack, DATA_DIR_NAME, 'custom.sqlite-wal'), 'wal')
  adoptPackedUserData(pack, home, join(home, 'workspace'))
  assert.equal(readFileSync(join(home, DATA_DIR_NAME, 'marker.txt'), 'utf8'), 'keep')
  assert.equal(existsSync(join(home, DATA_DIR_NAME, 'custom.sqlite-shm')), false)
  assert.equal(existsSync(join(home, DATA_DIR_NAME, 'custom.sqlite-wal')), false)
})

test('adoptPackedUserData keeps the dev checkout database when copying into a desktop home', () => {
  const pack = mkdtempSync(join(tmpdir(), 'biu-dev-'))
  const home = mkdtempSync(join(tmpdir(), 'biu-desktop-'))
  mkdirSync(join(pack, 'packages'), { recursive: true })
  mkdirSync(join(pack, DATA_DIR_NAME), { recursive: true })
  writeFileSync(join(pack, 'package.json'), '{}')
  writeFileSync(join(pack, DATA_DIR_NAME, 'online-marker.txt'), 'keep')
  adoptPackedUserData(pack, home, join(home, 'workspace'))
  assert.equal(readFileSync(join(home, DATA_DIR_NAME, 'online-marker.txt'), 'utf8'), 'keep')
  assert.equal(readFileSync(join(pack, DATA_DIR_NAME, 'online-marker.txt'), 'utf8'), 'keep')
})

test('migrateDataDir folds leftover asset layers into CAS and rewrites refs', () => {
  const root = mkdtempSync(join(tmpdir(), 'biu-cas-'))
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
  db.prepare(`INSERT INTO pages (id, title, notes, created_at, updated_at) VALUES ('p1', '页', ?, 1, 1)`).run('![x](/api/db/file/hero.png)\n')
  db.prepare(`INSERT INTO attachments (name, etag, mime, bytes, kind, created_at) VALUES ('hero.png', 'hero.png', 'image/png', 4, 'asset', 1)`).run()
  db.prepare(`INSERT INTO content_refs (collection, record_id, name, source) VALUES ('/pages', 'p1', 'hero.png', 'content')`).run()
  db.prepare(`INSERT INTO record_banners (collection, record_id, kind, html) VALUES ('/pages', 'p1', 'html', '<img src="/api/page/file/hero.png">')`).run()
  db.close()
  migrateDataDir(root)
  const hashed = hashedAssetName(Buffer.from('hero'), 'hero.png')
  assert.equal(readFileSync(join(biu, 'assets', 'hash', hashedAssetRel(hashed)), 'utf8'), 'hero')
  assert.equal(existsSync(join(biu, 'assets', 'page')), false)
  assert.equal(existsSync(join(biu, 'page', 'assets')), false)
  const again = openSqlite(join(biu, 'biu.sqlite'))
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
  again.close()
})

test('adoptCasAssets ledgers doc files and block_refs from page_block_index', () => {
  const root = mkdtempSync(join(tmpdir(), 'biu-doc-ledger-'))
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
  again.close()
})

test('data directory path reads do not rebuild existing attachment metadata', () => {
  const root = mkdtempSync(join(tmpdir(), 'biu-dir-hot-'))
  const dir = dataDir(root)
  const bytes = Buffer.from('asset')
  const name = hashedAssetName(bytes, 'asset.txt')
  const file = join(dir, 'assets', 'hash', hashedAssetRel(name))
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, bytes)
  const db = openSqlite(join(dir, 'biu.sqlite'))
  try {
    db.prepare(
      'INSERT INTO attachments (name, etag, mime, bytes, kind, storage, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(name, name, 'application/x-custom-text', bytes.length, 'asset', 'hash', 1)
    for (let i = 0; i < 3; i++) {
      assert.equal(dataPath(root, 'profile.json'), join(dir, 'profile.json'))
      assert.equal(dataDir(join(root, '.')), dir)
    }
    const row = db.prepare('SELECT mime FROM attachments WHERE name = ?').get(name) as { mime: string }
    assert.equal(row.mime, 'application/x-custom-text')
  } finally {
    db.close()
  }
})

test('data directory initialization runs again after the SQLite file is replaced', () => {
  const root = mkdtempSync(join(tmpdir(), 'biu-dir-db-replace-'))
  const dir = dataDir(root)
  const file = join(dir, 'biu.sqlite')
  renameSync(file, join(root, 'before.sqlite'))
  openSqlite(file).close()
  assert.equal(dataDir(root), dir)
  const db = openSqlite(file)
  try {
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'editor_content'").get())
  } finally {
    db.close()
  }
})

test('data directory initialization runs again after the directory is replaced', () => {
  const root = mkdtempSync(join(tmpdir(), 'biu-dir-replace-'))
  const dir = dataDir(root)
  renameSync(dir, join(root, 'before-biu'))
  assert.equal(dataDir(root), dir)
  assert.ok(existsSync(join(dir, 'biu.sqlite')))
})

test('data directory initialization adopts legacy files introduced after warmup', () => {
  const root = mkdtempSync(join(tmpdir(), 'biu-dir-late-legacy-'))
  const dir = dataDir(root)
  mkdirSync(join(root, LEGACY_DATA_DIR_NAME))
  writeFileSync(join(root, LEGACY_DATA_DIR_NAME, 'late.txt'), 'late')
  assert.equal(dataDir(root), dir)
  assert.equal(readFileSync(join(dir, 'late.txt'), 'utf8'), 'late')
  assert.equal(existsSync(join(root, LEGACY_DATA_DIR_NAME)), false)
})

test('dataDir skips repeated FS syscalls within BIU_DATA_DIR_REVALIDATE_MS TTL and revalidates after invalidation', () => {
  const prev = process.env.BIU_DATA_DIR_REVALIDATE_MS
  const root = mkdtempSync(join(tmpdir(), 'biu-dir-ttl-'))
  process.env.BIU_DATA_DIR_REVALIDATE_MS = '60000'
  try {
    const dir = dataDir(root)
    // Introduce a legacy dir during TTL window: cached hot-path returns without hitting FS
    mkdirSync(join(root, LEGACY_DATA_DIR_NAME))
    writeFileSync(join(root, LEGACY_DATA_DIR_NAME, 'deferred.txt'), 'ok')
    assert.equal(dataDir(root), dir)
    assert.equal(biuSqlitePath(root), join(dir, 'biu.sqlite'))
    assert.equal(existsSync(join(root, LEGACY_DATA_DIR_NAME)), true, 'TTL fast-path must avoid FS checks')

    // Explicit invalidation forces revalidation and adopts the legacy dir
    invalidateDataDirCache(root)
    assert.equal(dataDir(root), dir)
    assert.equal(existsSync(join(root, LEGACY_DATA_DIR_NAME)), false)
    assert.equal(readFileSync(join(dir, 'deferred.txt'), 'utf8'), 'ok')
  } finally {
    if (prev === undefined) delete process.env.BIU_DATA_DIR_REVALIDATE_MS
    else process.env.BIU_DATA_DIR_REVALIDATE_MS = prev
  }
})

test('data-dir-paths exports pure dialect-neutral path helpers without SQLite imports', async () => {
  const pure = await import('./data-dir-paths.ts')
  const root = mkdtempSync(join(tmpdir(), 'biu-pure-paths-'))
  assert.equal(pure.dataDir(root), join(root, DATA_DIR_NAME))
  assert.equal(pure.dataPath(root, 'foo.json'), join(root, DATA_DIR_NAME, 'foo.json'))
  assert.equal(pure.assetsRootPath(root), join(root, DATA_DIR_NAME, 'assets'))
  assert.equal(pure.biuSqlitePath(root), join(root, DATA_DIR_NAME, 'biu.sqlite'))
  assert.equal(pure.eventsSqlitePath(root), join(root, DATA_DIR_NAME, 'events.sqlite'))
  assert.equal(pure.workspaceDataDir('ws_alpha', root), join(root, DATA_DIR_NAME, 'workspaces', 'ws_alpha'))
  assert.equal(
    pure.scopedBiuSqlitePath('ws_alpha', root),
    join(root, DATA_DIR_NAME, 'workspaces', 'ws_alpha', 'biu.sqlite'),
  )
  assert.equal(
    pure.scopedEventsSqlitePath('ws_alpha', root),
    join(root, DATA_DIR_NAME, 'workspaces', 'ws_alpha', 'events.sqlite'),
  )
})

test('migrateDataDir and dataDir skip SQLite creation and legacy migration in cloud no-SQLite mode', () => {
  const prevDbUrl = process.env.DATABASE_URL
  const root = mkdtempSync(join(tmpdir(), 'biu-cloud-nosqlite-'))
  mkdirSync(join(root, LEGACY_DATA_DIR_NAME), { recursive: true })
  writeFileSync(join(root, LEGACY_DATA_DIR_NAME, 'legacy.txt'), 'untouched')
  try {
    process.env.DATABASE_URL = 'postgres://biu:secret@127.0.0.1:5432/biu'
    const dest = migrateDataDir(root)
    assert.equal(dest, join(root, DATA_DIR_NAME))
    assert.equal(existsSync(join(dest, 'biu.sqlite')), false)
    assert.equal(existsSync(join(root, LEGACY_DATA_DIR_NAME, 'legacy.txt')), true)

    // Subsequent dataDir() calls must also avoid running desktop SQLite initialization
    assert.equal(dataDir(root), dest)
    assert.equal(existsSync(join(dest, 'biu.sqlite')), false)
    assert.equal(existsSync(join(root, LEGACY_DATA_DIR_NAME, 'legacy.txt')), true)
  } finally {
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = prevDbUrl
    invalidateDataDirCache(root)
  }
})

