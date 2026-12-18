import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CREATE_CORE_SQL,
  LATEST_BIU_SCHEMA,
  ensureBiuAssetSchema,
  ensureChannelsSchema,
  ensureConcurrencyPerfIndexes,
  ensureEditorBlockStorageSchema,
  ensurePagesPerfIndexes,
  tableColumnNames,
  tableNames,
} from './biu-schema.ts'
import { assertBiuMigrationLog, BIU_MIGRATIONS, migrateBiu, openAndMigrateBiu } from './biu-migrate.ts'
import { getSchemaVersion, openSqlite, setSchemaVersion } from './sqlite-open.ts'
import { setSqliteObserver } from './sqlite-pool.ts'
import type { SqlMetricEvent } from '@biu/host-runtime/ports'
import { readEditorContentAsync, writeEditorContentAsync } from '@biu/host-storage/editor-content'
import { liveAssetNamesAsync } from '@biu/host-storage/gc'
import { SqliteAsyncDriver } from '../sqlite-async-driver.ts'

function driverFor(db: ReturnType<typeof openSqlite>): SqliteAsyncDriver {
  return new SqliteAsyncDriver({ db, path: ':memory:', ownsDb: false, migrate: false })
}

test('empty database fast path matches upgraded v1 fixture', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-mig-'))
  const fast = openAndMigrateBiu(join(dir, 'fast.sqlite'))
  const staged = openSqlite(join(dir, 'staged.sqlite'))
  staged.exec(CREATE_CORE_SQL)
  staged.exec(`INSERT INTO pages (id, title, notes, parent_id, depends_on_json, emoji, created_at, updated_at)
    VALUES ('p1', 'Home', '![x](/api/db/file/keep.png)', null, '[]', '', 1, 1)`)
  staged.exec(`INSERT INTO tasks (id, title, created_at, updated_at, description)
    VALUES ('t1', 'Do', 1, 1, '![y](/api/db/file/task.png)')`)
  setSchemaVersion(staged, 1)
  migrateBiu(staged)
  assert.equal(getSchemaVersion(fast), LATEST_BIU_SCHEMA)
  assert.equal(getSchemaVersion(staged), LATEST_BIU_SCHEMA)
  const names = (db: typeof fast) => tableNames(db).filter((name) => name !== 'sqlite_sequence').sort()
  assert.deepEqual(names(fast), names(staged))
  assert.deepEqual(tableColumnNames(fast, 'pages').sort(), tableColumnNames(staged, 'pages').sort())
  assert.equal(tableColumnNames(fast, 'pages').includes('notes'), false)
  assert.equal(tableColumnNames(fast, 'tasks').includes('description'), false)
  assert.equal(tableColumnNames(fast, 'facets').includes('notes'), false)
  assert.equal(tableColumnNames(fast, 'editor_content').includes('version'), true)
  assert.equal(tableColumnNames(fast, 'page_block_index').includes('collection'), true)
  assert.equal(tableColumnNames(fast, 'gc_candidates').includes('name'), true)
  assert.deepEqual(tableColumnNames(fast, 'page_block_index').sort(), tableColumnNames(staged, 'page_block_index').sort())
  const stagedDriver = driverFor(staged)
  assert.match(await readEditorContentAsync(stagedDriver, '/pages', 'p1'), /keep\.png/)
  assert.match(await readEditorContentAsync(stagedDriver, '/tasks', 't1'), /task\.png/)
  const live = await liveAssetNamesAsync(stagedDriver)
  assert.equal(live.has('keep.png'), true)
  assert.equal(live.has('task.png'), true)
  fast.close()
  staged.close()
})

test('BIU_MIGRATIONS versions are unique and increasing', () => {
  assertBiuMigrationLog()
  assert.equal(BIU_MIGRATIONS.at(-1)?.version, LATEST_BIU_SCHEMA)
  assert.equal(BIU_MIGRATIONS.at(-1)?.name, 'rename_agent_session_id_columns')
  assert.throws(() => assertBiuMigrationLog([{ version: 2 }, { version: 2 }]), /重复/)
  assert.throws(() => assertBiuMigrationLog([{ version: 3 }, { version: 1 }]), /单调递增/)
})

test('member role migration preserves owner, admin and member', () => {
  const db = openSqlite(':memory:')
  migrateBiu(db, {}, 25)
  db.exec(`
    INSERT INTO accounts (id, name, token, password_hash, created_at, email)
    VALUES ('a1', 'A', 't1', 'p1', 1, 'a@example.com');
    INSERT INTO workspaces (id, name, owner_id, created_at) VALUES ('w1', 'W', 'a1', 1);
    INSERT INTO workspace_members (workspace_id, account_id, role, created_at)
    VALUES ('w1', 'a1', 'admin', 1);
  `)
  migrateBiu(db)
  const row = db.prepare(`SELECT role FROM workspace_members WHERE workspace_id = 'w1'`).get() as { role: string }
  assert.equal(row.role, 'admin')
  db.close()
})

test('viewer role migration preserves workspace viewers', () => {
  const db = openSqlite(':memory:')
  migrateBiu(db, {}, 27)
  db.exec(`
    INSERT INTO accounts (id, name, token, password_hash, created_at, email)
    VALUES ('viewer-a1', 'Viewer', 'viewer-t1', 'p1', 1, 'viewer@example.com');
    INSERT INTO workspaces (id, name, owner_id, created_at) VALUES ('viewer-w1', 'W', 'viewer-a1', 1);
    INSERT INTO workspace_members (workspace_id, account_id, role, created_at)
    VALUES ('viewer-w1', 'viewer-a1', 'viewer', 1);
  `)
  migrateBiu(db)
  const row = db.prepare(`SELECT role FROM workspace_members WHERE workspace_id = 'viewer-w1'`).get() as { role: string }
  assert.equal(row.role, 'viewer')
  db.close()
})

test('snapshotBefore writes a single pre-migration copy per run and prunes backups beyond retention cap', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-snap-'))
  const backupDir = join(dir, 'backup')
  mkdirSync(backupDir, { recursive: true })
  for (let i = 1; i <= 6; i += 1) {
    writeFileSync(join(backupDir, `pre-v${i}-${1000 + i}.sqlite`), 'old')
  }
  const sqlitePath = join(dir, 'biu.sqlite')
  const db = openSqlite(sqlitePath)
  db.exec(CREATE_CORE_SQL)
  setSchemaVersion(db, 1)
  migrateBiu(db, { sqlitePath, dataDir: dir })
  const backups = readdirSync(backupDir).filter((name) => name.startsWith('pre-v'))
  assert.equal(backups.length, 5)
  assert.ok(backups.some((name) => name.startsWith('pre-v2-')))
  assert.equal(backups.includes('pre-v1-1001.sqlite'), false)
  assert.equal(backups.includes('pre-v2-1002.sqlite'), false)
  db.close()
})

test('snapshotBefore aborts migrate when backup cannot be written', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-snap-fail-'))
  const sqlitePath = join(dir, 'biu.sqlite')
  const db = openSqlite(sqlitePath)
  db.exec(CREATE_CORE_SQL)
  setSchemaVersion(db, 1)
  writeFileSync(join(dir, 'backup'), 'not-a-directory')
  assert.throws(() => migrateBiu(db, { sqlitePath, dataDir: dir }), /快照失败/)
  assert.equal(getSchemaVersion(db), 1)
  db.close()
})

test('snapshotBefore skips memory databases', () => {
  const db = openSqlite(':memory:')
  db.exec(CREATE_CORE_SQL)
  setSchemaVersion(db, 1)
  migrateBiu(db, { sqlitePath: ':memory:' })
  assert.equal(getSchemaVersion(db), LATEST_BIU_SCHEMA)
  db.close()
})

test('newer schema version refuses to start', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-new-'))
  const db = openSqlite(join(dir, 'biu.sqlite'))
  db.exec('CREATE TABLE x (id TEXT)')
  setSchemaVersion(db, LATEST_BIU_SCHEMA + 5)
  assert.throws(() => migrateBiu(db), /比代码/)
  db.close()
})

test('skill markdown bodies are copied into editor_content', async () => {
  const root = mkdtempSync(join(tmpdir(), 'biu-skill-mig-'))
  const dataDir = join(root, '.biu')
  mkdirSync(join(dataDir, 'skill'), { recursive: true })
  writeFileSync(
    join(dataDir, 'skill', 'demo.md'),
    '---\nname: Demo\n---\n\n![s](/api/db/file/skill.png)\n',
  )
  const db = openSqlite(join(dataDir, 'biu.sqlite'))
  db.exec(CREATE_CORE_SQL)
  setSchemaVersion(db, 1)
  migrateBiu(db, { dataDir, workspace: root, sqlitePath: join(dataDir, 'biu.sqlite') })
  const driver = driverFor(db)
  assert.match(await readEditorContentAsync(driver, '/skills', 'demo'), /skill\.png/)
  assert.equal((await liveAssetNamesAsync(driver, { dataDir, workspace: root })).has('skill.png'), true)
  db.close()
})

test('v41 remaps stored /sessions collection paths to /agents', () => {
  const db = openSqlite(':memory:')
  migrateBiu(db, {}, 40)
  db.exec(`
    INSERT INTO record_meta (collection, record_id, emoji, tags_json) VALUES ('/sessions', 's1', '', '[]');
    INSERT INTO saved_views (collection, view_id, payload_json, updated_at)
    VALUES ('/sessions', 'builtin-all:/sessions', '{"id":"builtin-all:/sessions","tablePath":"/sessions","name":"全部"}', 1);
  `)
  migrateBiu(db)
  const meta = db.prepare('SELECT collection FROM record_meta WHERE record_id = ?').get('s1') as { collection: string }
  assert.equal(meta.collection, '/agents')
  const view = db.prepare('SELECT collection, view_id, payload_json FROM saved_views').get() as {
    collection: string
    view_id: string
    payload_json: string
  }
  assert.equal(view.collection, '/agents')
  assert.equal(view.view_id, 'all')
  assert.match(view.payload_json, /"tablePath":"\/agents"/)
  db.close()
})

test('v42 renames the sessions table to agents', () => {
  const db = openSqlite(':memory:')
  migrateBiu(db, {}, 41)
  if (tableNames(db).includes('agents') && !tableNames(db).includes('sessions')) {
    db.exec('ALTER TABLE agents RENAME TO sessions')
  }
  db.exec(`INSERT INTO sessions (id, version, title, updated_at) VALUES ('s1', 1, 'Chat', 1)`)
  migrateBiu(db)
  assert.equal(tableNames(db).includes('agents'), true)
  assert.equal(tableNames(db).includes('sessions'), false)
  const row = db.prepare('SELECT title FROM agents WHERE id = ?').get('s1') as { title: string }
  assert.equal(row.title, 'Chat')
  db.close()
})

test('content_refs keep markdown links and drop prose mentions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-refs-'))
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  const driver = driverFor(db)
  await writeEditorContentAsync(
    driver,
    '/plugins',
    'page-excalidraw',
    '落在 .biu/assets/page，页面正文；assets/画板-edd9.json 只是提及。\n![ok](/api/db/file/keep.png)\n',
  )
  const names = (
    db.prepare('SELECT name FROM content_refs WHERE collection = ?').all('/plugins') as Array<{ name: string }>
  ).map((row) => row.name)
  assert.deepEqual(names.sort(), ['keep.png'])
  assert.equal((await liveAssetNamesAsync(driver)).has('keep.png'), true)
  assert.equal((await liveAssetNamesAsync(driver)).has('page'), false)
  db.close()
})

test('facet field identity migration folds label into key and remaps values', () => {
  const db = openSqlite(':memory:')
  migrateBiu(db, {}, 42)
  db.exec(`
    INSERT INTO tags (id, label, fields_json, created_at, updated_at)
    VALUES (
      'dp',
      '动态规划',
      '[{"key":"complexity","type":"string","label":"复杂度"},{"key":"dup","type":"string","label":"复杂度"}]',
      1,
      1
    );
    INSERT INTO tag_record_values (collection, record_id, tag_json)
    VALUES ('/notes', 'n1', '{"tags":["dp"],"values":{"dp":{"complexity":"O(n)"}}}');
    INSERT INTO saved_views (collection, view_id, payload_json, updated_at)
    VALUES ('/notes', 'v1', '{"columns":["title","facet::dp::complexity"],"groupBy":"facet::dp::complexity"}', 1);
  `)
  migrateBiu(db)
  const pack = db.prepare('SELECT fields_json FROM tags WHERE id = ?').get('dp') as { fields_json: string }
  assert.deepEqual(JSON.parse(pack.fields_json), [{ key: '复杂度', type: 'string' }])
  const row = db.prepare('SELECT tag_json FROM tag_record_values WHERE record_id = ?').get('n1') as { tag_json: string }
  assert.deepEqual(JSON.parse(row.tag_json), { tags: ['dp'], values: { dp: { 复杂度: 'O(n)' } } })
  const view = db.prepare('SELECT payload_json FROM saved_views WHERE view_id = ?').get('v1') as { payload_json: string }
  const parsedView = JSON.parse(view.payload_json) as Record<string, unknown>
  assert.deepEqual(parsedView.columns, ['title', 'tag::dp::复杂度'])
  assert.equal(parsedView.groupBy, 'tag::dp::复杂度')
  db.close()
})

test('facet-to-tag migration renames tables, columns, and collection paths', () => {
  const db = openSqlite(':memory:')
  migrateBiu(db, {}, 43)
  db.exec(`
    ALTER TABLE tags RENAME TO facets;
    ALTER TABLE tag_stamps RENAME TO facet_stamps;
    ALTER TABLE tag_record_values RENAME TO facet_record_values;
    ALTER TABLE facet_stamps RENAME COLUMN tag_id TO facet_id;
    ALTER TABLE facet_record_values RENAME COLUMN tag_json TO facet_json;
    INSERT INTO facets (id, label, fields_json, created_at, updated_at)
    VALUES ('need', '需求', '[{"key":"priority","type":"facet"}]', 1, 1);
    INSERT INTO facet_stamps (facet_id, collection, record_id, title) VALUES ('need', '/pages', 'p1', '页');
    INSERT INTO facet_record_values (collection, record_id, facet_json)
    VALUES ('/pages', 'p1', '{"tags":["need"],"values":{}}');
    INSERT INTO editor_content (collection, record_id, body, updated_at, version)
    VALUES ('/facets', 'need', 'note', 1, 1);
  `)
  migrateBiu(db)
  assert.equal(tableNames(db).includes('tags'), true)
  assert.equal(tableNames(db).includes('facets'), false)
  const pack = db.prepare('SELECT fields_json FROM tags WHERE id = ?').get('need') as { fields_json: string }
  assert.deepEqual(JSON.parse(pack.fields_json), [{ key: 'priority', type: 'tag' }])
  const stamp = db.prepare('SELECT tag_id FROM tag_stamps WHERE record_id = ?').get('p1') as { tag_id: string }
  assert.equal(stamp.tag_id, 'need')
  const body = db.prepare('SELECT collection FROM editor_content WHERE record_id = ?').get('need') as { collection: string }
  assert.equal(body.collection, '/tags')
  db.close()
})

test('v61 migrates dynamic groups to locked member views, expands static groups, normalizes views, and drops legacy tables', () => {
  const db = openSqlite(':memory:')
  migrateBiu(db, {}, 60)
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_groups (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'static',
      filter_tree_json TEXT,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS workspace_group_members (
      group_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (group_id, account_id)
    );
    CREATE TABLE IF NOT EXISTS access_rules (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      collection TEXT NOT NULL,
      name TEXT NOT NULL,
      created_by TEXT NOT NULL,
      filter_tree_json TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS access_rule_grants (
      id TEXT PRIMARY KEY,
      rule_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      subject_type TEXT NOT NULL,
      subject_id TEXT NOT NULL,
      role TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    INSERT INTO workspace_groups (id, workspace_id, name, kind, filter_tree_json, created_by, created_at, updated_at)
    VALUES
      ('grp_dyn', 'ws_1', '管理员组', 'dynamic', '{"op":"and","children":[{"field":"role","op":"eq","value":"admin"}]}', 'acc_owner', 100, 100),
      ('grp_sta', 'ws_1', '项目A', 'static', NULL, 'acc_owner', 101, 101);
    INSERT INTO workspace_group_members (group_id, account_id, created_at)
    VALUES ('grp_sta', 'acc_bob', 102), ('grp_sta', 'acc_carol', 102);
    INSERT INTO resource_policies
      (workspace_id, collection, record_id, owner_account_id, access_mode, member_default_role, parent_collection, parent_record_id, created_by, created_at)
    VALUES
      ('ws_1', '/pages', 'p1', 'acc_owner', 'restricted', 'viewer', '', '', 'acc_owner', 103);
    INSERT INTO record_grants
      (workspace_id, collection, record_id, subject_type, subject_id, role, effect, granted_by, created_at)
    VALUES
      ('ws_1', '/pages', 'p1', 'group', 'grp_dyn', 'editor', 'allow', 'acc_owner', 104),
      ('ws_1', '/pages', 'p2', 'group', 'grp_sta', 'manager', 'allow', 'acc_owner', 105),
      ('ws_1', '/pages', 'p2', 'account', 'acc_bob', 'viewer', 'allow', 'acc_owner', 105);
    INSERT INTO saved_views (workspace_id, collection, view_id, payload_json, updated_at)
    VALUES
      ('ws_1', '/pages', 'v_ws', '{"id":"v_ws","name":"空间视图","scope":"workspace","protection":"public","ownerTable":"workspace","filters":{"$ownerTable":"workspace","status":"open"}}', 106),
      ('ws_1', '/pages', 'default:account:acc_owner:/pages', '{"id":"default:account:acc_owner:/pages","name":"私人页面","ownerTable":"account:acc_owner"}', 107);
  `)
  migrateBiu(db, {}, 61)

  const tables = tableNames(db)
  assert.equal(tables.includes('access_rules'), false)
  assert.equal(tables.includes('access_rule_grants'), false)
  assert.equal(tables.includes('workspace_groups'), false)
  assert.equal(tables.includes('workspace_group_members'), false)

  const lockedViewRow = db
    .prepare(`SELECT payload_json FROM saved_views WHERE workspace_id = 'ws_1' AND collection = '/workspace-members' AND view_id = 'mv_grp_dyn'`)
    .get() as { payload_json: string } | undefined
  assert.ok(lockedViewRow)
  const lockedView = JSON.parse(lockedViewRow.payload_json) as Record<string, unknown>
  assert.equal(lockedView.protection, 'locked')
  assert.equal(lockedView.name, '管理员组')

  const p1Grant = db
    .prepare(`SELECT subject_type, subject_id, role FROM record_grants WHERE workspace_id = 'ws_1' AND record_id = 'p1'`)
    .get() as { subject_type: string; subject_id: string; role: string }
  assert.deepEqual({ ...p1Grant }, { subject_type: 'member_view', subject_id: 'mv_grp_dyn', role: 'editor' })

  const p2Grants = db
    .prepare(`SELECT subject_type, subject_id, role FROM record_grants WHERE workspace_id = 'ws_1' AND record_id = 'p2' ORDER BY subject_id`)
    .all() as Array<{ subject_type: string; subject_id: string; role: string }>
  assert.deepEqual(
    p2Grants.map((g) => ({ ...g })),
    [
      { subject_type: 'account', subject_id: 'acc_bob', role: 'manager' },
      { subject_type: 'account', subject_id: 'acc_carol', role: 'manager' },
    ],
  )

  const policy = db
    .prepare(`SELECT access_mode FROM resource_policies WHERE workspace_id = 'ws_1' AND record_id = 'p1'`)
    .get() as { access_mode: string }
  assert.equal(policy.access_mode, 'private')

  const normalizedView = JSON.parse(
    (db.prepare(`SELECT payload_json FROM saved_views WHERE view_id = 'v_ws'`).get() as { payload_json: string }).payload_json,
  ) as Record<string, unknown>
  assert.equal('ownerTable' in normalizedView, false)
  assert.deepEqual(normalizedView.filters, { status: 'open' })

  const removedPersonalDefault = db
    .prepare(`SELECT view_id FROM saved_views WHERE view_id = 'default:account:acc_owner:/pages'`)
    .get()
  assert.equal(removedPersonalDefault, undefined)
  db.close()
})

test('v62 unifies view permissions into resource_policies, replaces protection with locked, and removes builtin shadows', () => {
  const db = openSqlite(':memory:')
  migrateBiu(db, {}, 61)
  db.exec(`
    INSERT INTO workspaces (id, name, owner_id, created_at) VALUES ('ws_1', 'Acme', 'acc_owner', 100);
    INSERT INTO saved_views (workspace_id, collection, view_id, payload_json, updated_at)
    VALUES
      ('ws_1', '/pages', 'v_pub', '{"id":"v_pub","name":"团队页面","scope":"workspace","protection":"public","createdBy":"acc_owner"}', 100),
      ('ws_1', '/pages', 'v_lock', '{"id":"v_lock","name":"看板","scope":"workspace","protection":"locked","createdBy":"acc_owner"}', 101),
      ('ws_1', '/pages', 'v_priv', '{"id":"v_priv","name":"我的草稿","scope":"personal","protection":"personal","createdBy":"acc_bob"}', 102),
      ('ws_1', '/pages', 'builtin-all:/pages::user:acc_owner', '{"id":"builtin-all:/pages","name":"全部页面","builtin":true,"createdBy":"acc_owner"}', 103),
      ('ws_1', '/pages', 'builtin-all:/pages::user:acc_bob', '{"id":"builtin-all:/pages","name":"Bob自定义","builtin":true,"createdBy":"acc_bob","filters":{"status":"done"}}', 104),
      ('ws_1', '/pages', 'builtin-all:/pages::user:acc_cara', '{"id":"builtin-all:/pages","name":"全部页面","builtin":true,"createdBy":"acc_cara"}', 105),
      ('ws_1', '/workspace-members', 'builtin-member:member', '{"id":"builtin-member:member","name":"空间成员","builtin":true,"filters":{"membershipKind":"member"}}', 106);
    INSERT INTO record_grants (workspace_id, collection, record_id, subject_type, subject_id, role, effect, granted_by, created_at)
    VALUES ('ws_1', '/pages', 'p1', 'member_view', 'builtin-member:member', 'viewer', 'allow', 'acc_owner', 107);
  `)
  migrateBiu(db, {}, 62)

  // Check revision column exists
  assert.equal(tableColumnNames(db, 'saved_views').includes('revision'), true)

  // Check v_pub / v_lock / v_priv policies and locked flag
  const readView = (col: string, id: string): Record<string, unknown> | null => {
    const row = db
      .prepare('SELECT payload_json, revision FROM saved_views WHERE workspace_id = ? AND collection = ? AND view_id = ?')
      .get('ws_1', col, id) as { payload_json: string; revision: number } | undefined
    return row ? { ...(JSON.parse(row.payload_json) as Record<string, unknown>), revision: row.revision } : null
  }
  const readPolicy = (recId: string) =>
    db
      .prepare('SELECT owner_account_id, access_mode, member_default_role FROM resource_policies WHERE workspace_id = ? AND collection = ? AND record_id = ?')
      .get('ws_1', '/views', recId) as { owner_account_id: string; access_mode: string; member_default_role: string } | undefined

  const pubView = readView('/pages', 'v_pub')!
  assert.equal(pubView.locked, false)
  assert.equal('protection' in pubView, false)
  assert.equal('scope' in pubView, false)
  assert.equal(pubView.revision, 1)
  assert.deepEqual({ ...readPolicy('pages::v_pub') }, { owner_account_id: 'acc_owner', access_mode: 'members', member_default_role: 'editor' })

  const lockView = readView('/pages', 'v_lock')!
  assert.equal(lockView.locked, true)
  assert.deepEqual({ ...readPolicy('pages::v_lock') }, { owner_account_id: 'acc_owner', access_mode: 'members', member_default_role: 'viewer' })

  const privView = readView('/pages', 'v_priv')!
  assert.equal(privView.locked, false)
  assert.deepEqual({ ...readPolicy('pages::v_priv') }, { owner_account_id: 'acc_bob', access_mode: 'private', member_default_role: 'viewer' })

  // builtin-all shadows collapsed: owner -> 'all' (members/editor), bob's customized shadow -> personal view, cara's unmodified shadow deleted
  assert.ok(readView('/pages', 'all'))
  assert.deepEqual({ ...readPolicy('pages::all') }, { owner_account_id: 'acc_owner', access_mode: 'members', member_default_role: 'editor' })
  assert.ok(readView('/pages', 'personal-acc_bob'))
  assert.deepEqual({ ...readPolicy('pages::personal-acc_bob') }, { owner_account_id: 'acc_bob', access_mode: 'private', member_default_role: 'viewer' })
  assert.equal(readView('/pages', 'personal-acc_car'), null)

  // builtin-member:member renamed to clean 'member' (locked=true) and record_grants remapped
  const memberView = readView('/workspace-members', 'member')!
  assert.equal(memberView.locked, true)
  const grant = db
    .prepare(`SELECT subject_id FROM record_grants WHERE workspace_id = 'ws_1' AND collection = '/pages' AND record_id = 'p1'`)
    .get() as { subject_id: string }
  assert.equal(grant.subject_id, 'member')

  db.close()
})

test('v63 backfills record_owners into resource_policies, normalizes inherit_parent, and drops legacy table/columns', () => {
  const db = openSqlite(':memory:')
  db.exec(CREATE_CORE_SQL)
  setSchemaVersion(db, 1)
  migrateBiu(db, {}, 62)
  db.exec(`
    INSERT INTO record_owners (workspace_id, collection, record_id, owner_id, version, updated_at)
    VALUES ('ws_1', '/pages', 'legacy_only', 'acc_ada', 0, 100);
    INSERT INTO resource_policies
      (workspace_id, collection, record_id, owner_account_id, access_mode, member_default_role,
       parent_collection, parent_record_id, created_by, created_at, inherit_parent)
    VALUES
      ('ws_1', '/pages', 'parent_p', 'acc_ada', 'members', 'editor', '', '', 'acc_ada', 100, 0),
      ('ws_1', '/pages', 'child_p', 'acc_ada', 'private', 'viewer', '/pages', 'parent_p', 'acc_ada', 101, 1);
  `)
  migrateBiu(db, {}, 63)

  assert.equal(tableNames(db).includes('record_owners'), false)
  const rpCols = tableColumnNames(db, 'resource_policies')
  assert.equal(rpCols.includes('inherit_parent'), false)
  assert.equal(rpCols.includes('owner_table'), false)

  const backfilled = db
    .prepare(`SELECT owner_account_id, access_mode, member_default_role FROM resource_policies WHERE record_id = 'legacy_only'`)
    .get() as { owner_account_id: string; access_mode: string; member_default_role: string } | undefined
  assert.deepEqual({ ...backfilled }, { owner_account_id: 'acc_ada', access_mode: 'members', member_default_role: 'editor' })

  const ownerGrant = db
    .prepare(`SELECT role FROM record_grants WHERE record_id = 'legacy_only' AND subject_type = 'account' AND subject_id = 'acc_ada'`)
    .get() as { role: string } | undefined
  assert.equal(ownerGrant?.role, 'owner')

  const childPolicy = db
    .prepare(`SELECT access_mode FROM resource_policies WHERE record_id = 'child_p'`)
    .get() as { access_mode: string } | undefined
  assert.equal(childPolicy?.access_mode, 'inherit')

  db.close()
})

test('v70 concurrency_perf_indexes creates hot secondary indexes on fresh and migrated DBs', () => {
  const fresh = openSqlite(':memory:')
  migrateBiu(fresh)
  const staged = openSqlite(':memory:')
  migrateBiu(staged, {}, 69)
  migrateBiu(staged)

  const expected = [
    'resource_policies_lookup',
    'resource_policies_parent_record',
    'content_refs_name',
    'block_refs_name',
    'tag_attr_index_record',
    'record_meta_deleted_at',
    'shares_record_lookup',
    'shares_workspace_creator',
    'record_grants_ws_col_subj',
  ]
  for (const db of [fresh, staged]) {
    const indexes = new Set(
      (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    )
    for (const idx of expected) {
      assert.equal(indexes.has(idx), true, `missing index: ${idx}`)
    }
    db.close()
  }
})

test('v72 migrates plugin_loads into resource_activations and drops dead tables', () => {
  const db = openSqlite(':memory:')
  db.exec(CREATE_CORE_SQL)
  setSchemaVersion(db, 1)
  migrateBiu(db, {}, 71)
  db.prepare(
    `INSERT INTO plugin_loads (workspace_id, account_id, plugin_id, loaded_at) VALUES (?, ?, ?, ?)`,
  ).run('ws-1', 'acc-1', 'page-toc', 1700000000000)

  migrateBiu(db)

  const tables = new Set(tableNames(db))
  for (const dropped of ['saved_view_tombstones', 'sync_ops', 'plugin_packages', 'plugin_audit_log', 'plugin_loads']) {
    assert.equal(tables.has(dropped), false, `dead table should be dropped: ${dropped}`)
  }
  const migrated = db
    .prepare(
      `SELECT enabled, updated_by, updated_at FROM resource_activations
       WHERE workspace_id = ? AND resource_kind = 'plugin' AND resource_id = ? AND scope_kind = 'account' AND account_id = ?`,
    )
    .get('ws-1', 'page-toc', 'acc-1') as { enabled: number; updated_by: string; updated_at: number } | undefined
  assert.deepEqual({ ...migrated }, { enabled: 1, updated_by: 'acc-1', updated_at: 1700000000000 })
  db.close()
})

test('v73 concurrency_perf_indexes_v2 adds attachments, access_requests, resource_policies, and resource_activations indexes', () => {
  const fresh = openSqlite(':memory:')
  migrateBiu(fresh)
  const staged = openSqlite(':memory:')
  migrateBiu(staged, {}, 72)
  migrateBiu(staged)

  const expected = [
    'attachments_storage',
    'access_requests_workspace_status',
    'resource_policies_owner',
    'resource_activations_account',
  ]
  for (const db of [fresh, staged]) {
    const indexes = new Set(
      (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    )
    for (const idx of expected) {
      assert.equal(indexes.has(idx), true, `missing v73 index: ${idx}`)
    }
    db.close()
  }
})

test('v74 notices_and_content_turns_sqlite creates tables and indexes idempotently on fresh and upgraded DBs', () => {
  const fresh = openSqlite(':memory:')
  migrateBiu(fresh)
  const staged = openSqlite(':memory:')
  staged.exec(CREATE_CORE_SQL)
  setSchemaVersion(staged, 1)
  migrateBiu(staged, {}, 73)
  assert.equal(tableNames(staged).includes('notices'), false)
  assert.equal(tableNames(staged).includes('content_turns'), false)
  migrateBiu(staged)
  // Running migrateBiu again at v74 is an idempotent no-op
  migrateBiu(staged)

  const expectedNoticeCols = [
    'id',
    'account_id',
    'workspace_id',
    'source_key',
    'read',
    'created_at',
    'updated_at',
    'payload_json',
  ].sort()
  const expectedTurnCols = [
    'id',
    'agent_id',
    'workspace_id',
    'target_path',
    'created_at',
    'payload_json',
  ].sort()
  const expectedIndexes = [
    'idx_notices_account_created',
    'idx_notices_source',
    'idx_notices_workspace',
    'idx_content_turns_agent',
    'idx_content_turns_path',
  ]

  for (const db of [fresh, staged]) {
    assert.equal(getSchemaVersion(db), LATEST_BIU_SCHEMA)
    assert.equal(tableNames(db).includes('notices'), true)
    assert.equal(tableNames(db).includes('content_turns'), true)
    assert.deepEqual(tableColumnNames(db, 'notices').sort(), expectedNoticeCols)
    assert.deepEqual(tableColumnNames(db, 'content_turns').sort(), expectedTurnCols)
    const indexes = new Set(
      (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    )
    for (const idx of expectedIndexes) {
      assert.equal(indexes.has(idx), true, `missing v74 index: ${idx}`)
    }
    db.close()
  }
})

test('v75 content_mentions_index creates table and backfills mentions from existing editor_content', () => {
  const staged = openSqlite(':memory:')
  staged.exec(CREATE_CORE_SQL)
  setSchemaVersion(staged, 1)
  migrateBiu(staged, {}, 74)
  assert.equal(tableNames(staged).includes('content_mentions'), false)

  staged
    .prepare(
      `INSERT INTO editor_content (collection, record_id, body, updated_at, version)
       VALUES (?, ?, ?, ?, 1)`,
    )
    .run(
      '/pages',
      'src-1',
      '参考 [@ id="page/target-1" label="目标页"] 与 [@ id="tag/fish"] 规范。\n```md\n[@ id="page/ignored"]\n```',
      Date.now(),
    )
  migrateBiu(staged)
  assert.equal(getSchemaVersion(staged), LATEST_BIU_SCHEMA)
  assert.equal(tableNames(staged).includes('content_mentions'), true)

  const rows = staged
    .prepare('SELECT source_collection, source_id, target_kind, target_id, snippet FROM content_mentions ORDER BY target_kind, target_id')
    .all() as Array<{ source_collection: string; source_id: string; target_kind: string; target_id: string; snippet: string }>
  assert.equal(rows.length, 2)
  assert.equal(rows[0]?.target_kind, 'page')
  assert.equal(rows[0]?.target_id, 'target-1')
  assert.match(rows[0]?.snippet ?? '', /\[@ id="page\/target-1"\]/)
  assert.equal(rows[1]?.target_kind, 'tag')
  assert.equal(rows[1]?.target_id, 'fish')
  staged.close()
})

test('reopening an already-migrated biu.sqlite and re-running idempotent schema helpers emits zero exec errors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-idem-reopen-'))
  const dbPath = join(dir, 'biu.sqlite')
  const first = openAndMigrateBiu(dbPath)
  first.close()

  const events: SqlMetricEvent[] = []
  setSqliteObserver((ev) => events.push(ev))
  try {
    const reopened = openAndMigrateBiu(dbPath)
    try {
      ensureChannelsSchema(reopened)
      ensureEditorBlockStorageSchema(reopened)
      ensureBiuAssetSchema(reopened)
      ensurePagesPerfIndexes(reopened)
      ensureConcurrencyPerfIndexes(reopened)
    } finally {
      reopened.close()
    }
    const execErrors = events.filter((ev) => ev.op === 'exec' && ev.errorCode !== undefined)
    assert.deepEqual(execErrors, [], `expected 0 exec errors on reopen, got: ${JSON.stringify(execErrors)}`)
  } finally {
    setSqliteObserver(null)
  }
})

test('v76 concurrency_perf_indexes_v3 creates covering indexes for record_meta, editor_content, and page_block_cover', () => {
  const fresh = openSqlite(':memory:')
  migrateBiu(fresh)
  const staged = openSqlite(':memory:')
  migrateBiu(staged, {}, 75)
  migrateBiu(staged)

  const expected = [
    'record_meta_deleted_cover',
    'record_meta_deleted_lookup',
    'editor_content_col_updated',
    'page_block_cover_updated',
  ]
  for (const db of [fresh, staged]) {
    const indexes = new Set(
      (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    )
    for (const idx of expected) {
      assert.equal(indexes.has(idx), true, `missing v76 covering index: ${idx}`)
    }
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), 0) AS max_at, COALESCE(SUM(rowid % 1000000000), 0) AS sum_rowid_mod
         FROM editor_content WHERE collection IN ('/pages', '/tags', '/skills', '/plugins')`,
      )
      .all() as Array<{ detail: string }>
    assert.ok(
      plan.some((step) => step.detail.includes('COVERING INDEX editor_content_col_updated')),
      `expected covering index scan on editor_content, got: ${JSON.stringify(plan)}`,
    )
    db.close()
  }
})

test('v77 editor_yjs_tables migrates existing v76 workspace databases cleanly with CHECK constraints', () => {
  const staged = openSqlite(':memory:')
  migrateBiu(staged, {}, 76)
  // Simulate a real pre-Yjs v76 database on disk where user_version=76 already ran before editor_yjs_* existed
  staged.exec('DROP TABLE IF EXISTS editor_yjs_updates; DROP TABLE IF EXISTS editor_yjs_snapshots;')
  assert.equal(tableNames(staged).includes('editor_yjs_snapshots'), false)
  assert.equal(tableNames(staged).includes('editor_yjs_updates'), false)

  // Upgrade to latest (v77)
  migrateBiu(staged)
  assert.equal(tableNames(staged).includes('editor_yjs_snapshots'), true)
  assert.equal(tableNames(staged).includes('editor_yjs_updates'), true)

  // Verify watermark CHECK constraints are active on upgraded DB
  staged
    .prepare(
      `INSERT INTO editor_yjs_snapshots (collection, record_id, snapshot_blob, head_seq, compacted_seq, projected_seq, updated_at)
       VALUES ('/pages', 'p1', ?, 2, 1, 1, 1000)`,
    )
    .run(new Uint8Array([0, 0]))
  assert.throws(() => {
    staged
      .prepare(
        `UPDATE editor_yjs_snapshots SET compacted_seq = 5 WHERE collection = '/pages' AND record_id = 'p1'`,
      )
      .run()
  })
  staged.close()
})

test('v79 account_chat_configs_table creates account_chat_configs cleanly on fresh and upgraded v78 DBs', () => {
  const fresh = openSqlite(':memory:')
  migrateBiu(fresh)
  const staged = openSqlite(':memory:')
  staged.exec(CREATE_CORE_SQL)
  setSchemaVersion(staged, 1)
  migrateBiu(staged, {}, 78)
  assert.equal(tableNames(staged).includes('account_chat_configs'), false)

  migrateBiu(staged)
  for (const db of [fresh, staged]) {
    assert.equal(getSchemaVersion(db), LATEST_BIU_SCHEMA)
    assert.equal(tableNames(db).includes('account_chat_configs'), true)
    assert.deepEqual(tableColumnNames(db, 'account_chat_configs').sort(), ['account_id', 'config_json', 'updated_at'])
    db.prepare(
      `INSERT INTO account_chat_configs (account_id, config_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT (account_id) DO UPDATE SET config_json = EXCLUDED.config_json, updated_at = EXCLUDED.updated_at`,
    ).run('acct-1', '{"provider":"openai"}', 1234)
    const row = db
      .prepare('SELECT account_id, config_json, updated_at FROM account_chat_configs WHERE account_id = ?')
      .get('acct-1') as { account_id: string; config_json: string; updated_at: number } | undefined
    assert.deepEqual({ ...row }, { account_id: 'acct-1', config_json: '{"provider":"openai"}', updated_at: 1234 })
    db.close()
  }
})

test('v81 driver_owned_shares_comments_and_channel_fts upgrades legacy shares_target, editor_comments, and channel_messages_fts', () => {
  const staged = openSqlite(':memory:')
  migrateBiu(staged, {}, 80)

  // Simulate legacy v80 DB state:
  // 1) 5-column shares_target missing workspace_id
  // 2) editor_comments without workspace_id / editor_comments_ws_target
  // 3) channel_messages populated without channel_messages_fts + triggers
  staged.exec(`
    DROP INDEX IF EXISTS shares_target;
    CREATE UNIQUE INDEX shares_target ON shares(kind, collection, view_id, record_id, rule_id);
    DROP INDEX IF EXISTS editor_comments_ws_target;
    DROP TABLE IF EXISTS editor_comments;
    CREATE TABLE editor_comments (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      target_path TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      parent_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      anchor_json TEXT NOT NULL DEFAULT '',
      author TEXT NOT NULL DEFAULT '用户',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    DROP TRIGGER IF EXISTS channel_messages_fts_ai;
    DROP TRIGGER IF EXISTS channel_messages_fts_ad;
    DROP TRIGGER IF EXISTS channel_messages_fts_au;
    DROP TABLE IF EXISTS channel_messages_fts;
    INSERT INTO channel_messages (id, channel_id, seq, sender_type, sender_id, text, attachments_json, created_at)
    VALUES ('m-v80', 'ch-1', 1, 'account', 'u1', '迁移回填验证测试消息', '[]', 1000);
  `)

  migrateBiu(staged)
  assert.equal(getSchemaVersion(staged), LATEST_BIU_SCHEMA)

  const shareIdxCols = (staged.prepare(`PRAGMA index_info('shares_target')`).all() as Array<{ name: string }>).map(
    (c) => c.name,
  )
  assert.deepEqual(shareIdxCols, ['workspace_id', 'kind', 'collection', 'view_id', 'record_id', 'rule_id'])

  assert.equal(tableColumnNames(staged, 'editor_comments').includes('workspace_id'), true)
  const commentsIdx = staged
    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'index' AND name = 'editor_comments_ws_target'`)
    .get()
  assert.ok(commentsIdx)

  const ftsTable = staged
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'channel_messages_fts'`)
    .get() as { sql?: string } | undefined
  assert.ok(ftsTable?.sql && /\btrigram\b/i.test(ftsTable.sql))
  const trigCount = staged
    .prepare(
      `SELECT COUNT(*) AS cnt FROM sqlite_master
       WHERE type = 'trigger'
         AND name IN ('channel_messages_fts_ai', 'channel_messages_fts_ad', 'channel_messages_fts_au')`,
    )
    .get() as { cnt: number }
  assert.equal(trigCount.cnt, 3)

  const hits = staged
    .prepare(
      `SELECT m.id FROM channel_messages_fts f
       JOIN channel_messages m ON m.rowid = f.rowid
       WHERE channel_messages_fts MATCH '"迁移回填验证"'`,
    )
    .all() as Array<{ id: string }>
  assert.deepEqual(
    hits.map((h) => h.id),
    ['m-v80'],
  )
  staged.prepare(`INSERT INTO channel_messages_fts(channel_messages_fts) VALUES('integrity-check')`).run()
  staged.close()
})

test('v82 rename_agent_session_id_columns renames legacy session_id columns, updates indexes, and migrates person JSON safely', () => {
  const staged = openSqlite(':memory:')
  migrateBiu(staged, {}, 81)

  // Simulate real v81 tables that still had session_id columns and idx_content_turns_session
  staged.exec(`
    DROP INDEX IF EXISTS idx_content_turns_agent;
    DROP TABLE IF EXISTS content_turns;
    CREATE TABLE content_turns (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL DEFAULT '',
      target_path TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE INDEX idx_content_turns_session ON content_turns(session_id, created_at DESC);
    CREATE INDEX idx_content_turns_path ON content_turns(target_path, created_at DESC);

    DROP TABLE IF EXISTS page_revisions;
    CREATE TABLE page_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      op TEXT NOT NULL DEFAULT 'fields',
      actor_kind TEXT NOT NULL DEFAULT 'user',
      actor_id TEXT NOT NULL DEFAULT '',
      actor_name TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      body_encoding TEXT NOT NULL DEFAULT 'full',
      doc_json TEXT NOT NULL DEFAULT '',
      doc_encoding TEXT NOT NULL DEFAULT 'full',
      fields_json TEXT NOT NULL DEFAULT '{}',
      changes_json TEXT NOT NULL DEFAULT '[]',
      added_lines INTEGER NOT NULL DEFAULT 0,
      removed_lines INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    DROP TABLE IF EXISTS session_execution_leases;
    CREATE TABLE session_execution_leases (
      session_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      lease_id TEXT NOT NULL UNIQUE,
      executor_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
  `)

  staged
    .prepare(
      `INSERT INTO content_turns (id, session_id, workspace_id, target_path, created_at, payload_json)
       VALUES ('ct-1', 'ag-turn-1', 'ws-1', '/pages/p1', 1000, '{}')`,
    )
    .run()
  staged
    .prepare(
      `INSERT INTO session_execution_leases (session_id, account_id, lease_id, executor_id, expires_at, created_at)
       VALUES ('ag-lease-1', 'acc-1', 'lease-1', 'exec-1', 9999, 1000)`,
    )
    .run()
  staged
    .prepare(
      `INSERT INTO record_meta (collection, record_id, created_by_json, updated_by_json)
       VALUES ('/pages', 'p1', ?, ?)`,
    )
    .run(
      JSON.stringify({ kind: 'agent', name: 'Bot', sessionId: 'ag-creator' }),
      JSON.stringify([{ kind: 'agent', name: 'Bot', sessionId: 'ag-updater' }, { kind: 'user', name: 'Alice', accountId: 'u1' }]),
    )
  staged
    .prepare(
      `INSERT INTO tasks (id, title, created_at, updated_at, creator_json, assignee_json)
       VALUES ('t-1', 'Task', 1000, 1000, ?, ?)`,
    )
    .run(
      JSON.stringify({ kind: 'agent', name: 'Planner', sessionId: 'ag-planner' }),
      JSON.stringify({ kind: 'agent', name: 'Worker', sessionId: 'ag-worker' }),
    )
  staged
    .prepare(
      `INSERT INTO tag_record_values (collection, record_id, tag_json)
       VALUES ('/pages', 'p1', ?)`,
    )
    .run(
      JSON.stringify({
        tags: ['tag-1'],
        values: {
          'tag-1': {
            owner: { kind: 'agent', name: 'OwnerBot', sessionId: 'ag-owner' },
            note: 'literal prose mentioning "sessionId":"keep-me"',
          },
        },
      }),
    )
  staged
    .prepare(
      `INSERT INTO tag_attr_index (collection, pack_id, field_key, record_id, val_text)
       VALUES ('/pages', 'tag-1', 'owner', 'p1', ?), ('/pages', 'tag-1', 'note', 'p1', ?)`,
    )
    .run(
      JSON.stringify({ kind: 'agent', name: 'OwnerBot', sessionId: 'ag-owner' }),
      'plain text mentioning {"sessionId":"not-a-person"}',
    )
  staged
    .prepare(
      `INSERT INTO page_revisions (record_id, version, op, actor_kind, actor_id, actor_name, session_id, title, fields_json, changes_json, created_at, updated_at)
       VALUES ('p1', 1, 'fields', 'agent', 'ag-rev-1', 'RevBot', 'ag-rev-1', 'Title', ?, ?, 1000, 1000)`,
    )
    .run(
      JSON.stringify({
        createdBy: { kind: 'agent', name: 'RevBot', sessionId: 'ag-rev-1' },
        rawNote: 'keep "sessionId":"prose" intact',
      }),
      JSON.stringify([
        { field: 'assignee', after: { kind: 'agent', name: 'Worker', sessionId: 'ag-worker' } },
      ]),
    )

  migrateBiu(staged)
  assert.equal(getSchemaVersion(staged), LATEST_BIU_SCHEMA)

  for (const tbl of ['content_turns', 'page_revisions', 'session_execution_leases']) {
    const cols = tableColumnNames(staged, tbl)
    assert.equal(cols.includes('agent_id'), true, `${tbl} must have agent_id`)
    assert.equal(cols.includes('session_id'), false, `${tbl} must not have session_id`)
  }

  const indexes = new Set(
    (staged.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{ name: string }>).map(
      (r) => r.name,
    ),
  )
  assert.equal(indexes.has('idx_content_turns_agent'), true)
  assert.equal(indexes.has('idx_content_turns_session'), false)

  const ctRow = staged.prepare('SELECT agent_id FROM content_turns WHERE id = ?').get('ct-1') as { agent_id: string }
  assert.equal(ctRow.agent_id, 'ag-turn-1')
  const leaseRow = staged
    .prepare('SELECT agent_id FROM session_execution_leases WHERE lease_id = ?')
    .get('lease-1') as { agent_id: string }
  assert.equal(leaseRow.agent_id, 'ag-lease-1')

  const metaRow = staged
    .prepare(`SELECT created_by_json, updated_by_json FROM record_meta WHERE collection = '/pages' AND record_id = 'p1'`)
    .get() as { created_by_json: string; updated_by_json: string }
  assert.deepEqual(JSON.parse(metaRow.created_by_json), { kind: 'agent', name: 'Bot', agentId: 'ag-creator' })
  assert.deepEqual(JSON.parse(metaRow.updated_by_json), [
    { kind: 'agent', name: 'Bot', agentId: 'ag-updater' },
    { kind: 'user', name: 'Alice', accountId: 'u1' },
  ])

  const taskRow = staged
    .prepare(`SELECT creator_json, assignee_json FROM tasks WHERE id = 't-1'`)
    .get() as { creator_json: string; assignee_json: string }
  assert.deepEqual(JSON.parse(taskRow.creator_json), { kind: 'agent', name: 'Planner', agentId: 'ag-planner' })
  assert.deepEqual(JSON.parse(taskRow.assignee_json), { kind: 'agent', name: 'Worker', agentId: 'ag-worker' })

  const tagValRow = staged
    .prepare(`SELECT tag_json FROM tag_record_values WHERE collection = '/pages' AND record_id = 'p1'`)
    .get() as { tag_json: string }
  assert.deepEqual(JSON.parse(tagValRow.tag_json), {
    tags: ['tag-1'],
    values: {
      'tag-1': {
        owner: { kind: 'agent', name: 'OwnerBot', agentId: 'ag-owner' },
        note: 'literal prose mentioning "sessionId":"keep-me"',
      },
    },
  })

  const attrOwner = staged
    .prepare(`SELECT val_text FROM tag_attr_index WHERE collection = '/pages' AND field_key = 'owner' AND record_id = 'p1'`)
    .get() as { val_text: string }
  assert.deepEqual(JSON.parse(attrOwner.val_text), { kind: 'agent', name: 'OwnerBot', agentId: 'ag-owner' })
  const attrNote = staged
    .prepare(`SELECT val_text FROM tag_attr_index WHERE collection = '/pages' AND field_key = 'note' AND record_id = 'p1'`)
    .get() as { val_text: string }
  assert.equal(attrNote.val_text, 'plain text mentioning {"sessionId":"not-a-person"}')

  const revRow = staged
    .prepare(`SELECT agent_id, fields_json, changes_json FROM page_revisions WHERE record_id = 'p1' AND version = 1`)
    .get() as { agent_id: string; fields_json: string; changes_json: string }
  assert.equal(revRow.agent_id, 'ag-rev-1')
  assert.deepEqual(JSON.parse(revRow.fields_json), {
    createdBy: { kind: 'agent', name: 'RevBot', agentId: 'ag-rev-1' },
    rawNote: 'keep "sessionId":"prose" intact',
  })
  assert.deepEqual(JSON.parse(revRow.changes_json), [
    { field: 'assignee', after: { kind: 'agent', name: 'Worker', agentId: 'ag-worker' } },
  ])

  staged.close()
})
