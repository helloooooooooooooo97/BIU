import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseFrontmatterBody } from '@biu/host-storage/cas'
import { assertSqliteVersion } from '../sqlite-open.ts'
import {
  CREATE_CORE_SQL,
  dropLegacyEditorColumns,
  rebuildPageBlockCollectionKeys,
  tableColumnNames,
} from '../biu-schema.ts'
import { copyLegacyBodies, rebuildContentRefs } from '../legacy-content-migrate.ts'
import { addColumn, dropColumn, hasTable, type MigrateCtx, type Migration } from './helpers.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

function baseline(db: DatabaseSync) {
  assertSqliteVersion(db)
  db.exec(CREATE_CORE_SQL)
  addColumn(db, 'pages', 'notes', `notes TEXT NOT NULL DEFAULT ''`)
  addColumn(db, 'pages', 'depends_on_json', `depends_on_json TEXT NOT NULL DEFAULT '[]'`)
  addColumn(db, 'pages', 'emoji', `emoji TEXT NOT NULL DEFAULT ''`)
  dropColumn(db, 'pages', 'tags_json')
  dropColumn(db, 'pages', 'facet_json')
  for (const [name, ddl] of [
    ['creator_json', 'creator_json TEXT'],
    ['assignee_json', 'assignee_json TEXT'],
    ['assigned_at', 'assigned_at INTEGER'],
    ['description', `description TEXT NOT NULL DEFAULT ''`],
    ['reports_json', `reports_json TEXT NOT NULL DEFAULT '[]'`],
    ['start_at', 'start_at INTEGER'],
    ['project', `project TEXT NOT NULL DEFAULT ''`],
    ['tags_json', `tags_json TEXT NOT NULL DEFAULT '[]'`],
    ['parent_id', `parent_id TEXT DEFAULT ''`],
    ['depends_on', `depends_on TEXT NOT NULL DEFAULT '[]'`],
    ['depth', 'depth INTEGER NOT NULL DEFAULT 0'],
    ['difficulty', `difficulty TEXT NOT NULL DEFAULT 'med'`],
    ['trigger_json', `trigger_json TEXT NOT NULL DEFAULT '{}'`],
    ['report_interval_sec', 'report_interval_sec INTEGER NOT NULL DEFAULT 60'],
    ['last_report_prompt_at', 'last_report_prompt_at INTEGER'],
    ['report_prompt_count', 'report_prompt_count INTEGER NOT NULL DEFAULT 0'],
    ['facet_json', `facet_json TEXT NOT NULL DEFAULT '{}'`],
    ['emoji', `emoji TEXT NOT NULL DEFAULT ''`],
  ] as Array<[string, string]>) {
    addColumn(db, 'tasks', name, ddl)
  }
  addColumn(db, 'facets', 'notes', `notes TEXT NOT NULL DEFAULT ''`)
  addColumn(db, 'facets', 'created_at', 'created_at INTEGER NOT NULL DEFAULT 0')
  addColumn(db, 'record_meta', 'created_by_json', 'created_by_json TEXT')
  addColumn(db, 'record_meta', 'updated_by_json', 'updated_by_json TEXT')
  addColumn(db, 'attachments', 'storage', `storage TEXT NOT NULL DEFAULT 'hash'`)
  addColumn(db, 'shares', 'share_plugins', 'share_plugins INTEGER NOT NULL DEFAULT 0')
  addColumn(db, 'shares', 'allow_copy', 'allow_copy INTEGER NOT NULL DEFAULT 1')
  addColumn(db, 'page_block_index', 'page_title', `page_title TEXT NOT NULL DEFAULT ''`)
  addColumn(db, 'sessions', 'mascot_json', 'mascot_json TEXT')
  addColumn(db, 'sessions', 'config_json', 'config_json TEXT')
  if (hasTable(db, 'sessions') && tableColumnNames(db, 'sessions').includes('type')) {
    dropColumn(db, 'sessions', 'type')
  }
  addColumn(db, 'agents', 'mascot_json', 'mascot_json TEXT')
  addColumn(db, 'agents', 'config_json', 'config_json TEXT')
  if (hasTable(db, 'agents') && tableColumnNames(db, 'agents').includes('type')) {
    dropColumn(db, 'agents', 'type')
  }
  if (hasTable(db, 'attachments')) {
    db.exec(`UPDATE attachments SET storage = 'hash' WHERE storage IN ('cas', '')`)
    db.exec(`UPDATE attachments SET storage = 'name' WHERE storage = 'doc'`)
  }
  db.exec('DROP TABLE IF EXISTS task_views')
}

function upsertBodies(db: DatabaseSync, collection: string, rows: Array<{ id: string; body: string }>) {
  const upsert = db.prepare(
    `INSERT INTO editor_content (collection, record_id, body, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(collection, record_id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
  )
  const now = Date.now()
  for (const row of rows) upsert.run(collection, row.id, row.body, now)
}

function skillBodies(ctx: MigrateCtx): Array<{ id: string; body: string }> {
  const root = ctx.dataDir ? join(ctx.dataDir, 'skill') : ''
  if (!root || !existsSync(root)) return []
  const out: Array<{ id: string; body: string }> = []
  for (const name of readdirSync(root)) {
    if (!name.endsWith('.md')) continue
    const path = join(root, name)
    if (!statSync(path).isFile()) continue
    out.push({ id: name.slice(0, -3), body: parseFrontmatterBody(readFileSync(path, 'utf8')) })
  }
  return out
}

function pluginReadmes(ctx: MigrateCtx): Array<{ id: string; body: string }> {
  const workspace = ctx.workspace ?? (ctx.dataDir ? dirname(ctx.dataDir) : '')
  if (!workspace) return []
  const out: Array<{ id: string; body: string }> = []
  for (const tree of ['.plugin-dev', '.plugin']) {
    const root = join(workspace, tree)
    if (!existsSync(root) || !statSync(root).isDirectory()) continue
    for (const id of readdirSync(root)) {
      const readme = join(root, id, 'README.md')
      if (!existsSync(readme) || !statSync(readme).isFile()) continue
      if (!out.some((row) => row.id === id)) out.push({ id, body: readFileSync(readme, 'utf8') })
    }
  }
  return out
}

function rewritePageBlockMentions(db: DatabaseSync) {
  if (!hasTable(db, 'editor_content') || !hasTable(db, 'page_block_index')) return
  if (!tableColumnNames(db, 'page_block_index').includes('collection')) return
  const rows = db.prepare('SELECT DISTINCT collection, page_id, block_id FROM page_block_index').all() as Array<{
    collection: string
    page_id: string
    block_id: string
  }>
  const bodies = db.prepare('SELECT collection, record_id, body FROM editor_content').all() as Array<{
    collection: string
    record_id: string
    body?: string
  }>
  const update = db.prepare('UPDATE editor_content SET body = ? WHERE collection = ? AND record_id = ?')
  for (const row of bodies) {
    let next = String(row.body ?? '')
    for (const block of rows) {
      const from = `/editor-blocks/${block.page_id}::${block.block_id}`
      const to = `/editor-blocks/${block.collection}::${block.page_id}::${block.block_id}`
      if (from !== to) next = next.split(from).join(to)
    }
    if (next !== (row.body ?? '')) update.run(next, row.collection, row.record_id)
  }
}

export const MIGRATIONS_V01_V30: Migration[] = [
  { version: 1, module: 'core', name: 'baseline', up: (db) => baseline(db) },
  { version: 2, module: 'tasks', name: 'drop.task_views', up: (db) => db.exec('DROP TABLE IF EXISTS task_views') },
  { version: 3, module: 'facets', name: 'ensure.facet.columns', up: (db) => {
    addColumn(db, 'facets', 'notes', `notes TEXT NOT NULL DEFAULT ''`)
    addColumn(db, 'facets', 'created_at', 'created_at INTEGER NOT NULL DEFAULT 0')
  } },
  { version: 4, module: 'core-page', name: 'ensure.page.columns', up: (db) => {
    addColumn(db, 'pages', 'depends_on_json', `depends_on_json TEXT NOT NULL DEFAULT '[]'`)
    dropColumn(db, 'pages', 'tags_json')
    dropColumn(db, 'pages', 'facet_json')
  } },
  { version: 5, module: 'core-file-system', name: 'create.editor_content', up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS editor_content (
        collection TEXT NOT NULL,
        record_id TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (collection, record_id)
      );
      CREATE INDEX IF NOT EXISTS editor_content_record ON editor_content(collection, record_id);
    `)
  } },
  { version: 6, module: 'core-file-system', name: 'copy.pages.notes', up: (db) => copyLegacyBodies(db, '/pages') },
  { version: 7, module: 'core-file-system', name: 'copy.tasks.description', up: (db) => copyLegacyBodies(db, '/tasks') },
  { version: 8, module: 'core-file-system', name: 'copy.facets.notes', up: (db) => copyLegacyBodies(db, '/facets') },
  { version: 9, module: 'core-skills', name: 'copy.skills.files', up: (db, ctx) => upsertBodies(db, '/skills', skillBodies(ctx)) },
  { version: 10, module: 'core-plugin-system', name: 'copy.plugins.readme', up: (db, ctx) => upsertBodies(db, '/plugins', pluginReadmes(ctx)) },
  { version: 11, module: 'core-file-system', name: 'rebuild.content_refs', up: (db) => rebuildContentRefs(db) },
  { version: 12, module: 'core-page', name: 'page.block.collection', up: (db) => {
    rebuildPageBlockCollectionKeys(db)
    rewritePageBlockMentions(db)
  } },
  { version: 13, module: 'core', name: 'drop.legacy.editor.columns', up: (db) => dropLegacyEditorColumns(db) },
  { version: 14, module: 'core-file-system', name: 'rebuild.content_refs.v2', up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS gc_candidates (
        name TEXT PRIMARY KEY,
        first_seen INTEGER NOT NULL,
        last_seen INTEGER NOT NULL
      );
    `)
    rebuildContentRefs(db)
  } },
  { version: 15, module: 'core-file-system', name: 'rebuild.content_refs.v3', up: (db) => rebuildContentRefs(db) },
  { version: 16, module: 'core-file-system', name: 'record.meta.deleted_at', up: (db) => {
    addColumn(db, 'record_meta', 'deleted_at', 'deleted_at INTEGER')
    db.exec('CREATE INDEX IF NOT EXISTS record_meta_deleted ON record_meta(collection, deleted_at)')
  } },
  { version: 17, module: 'core-file-system', name: 'editor_content.version', up: (db) => {
    addColumn(db, 'editor_content', 'version', 'version INTEGER NOT NULL DEFAULT 1')
  } },
  { version: 18, module: 'host-account', name: 'collab.tables', up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS accounts_token ON accounts(token);
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspace_members (
        workspace_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, account_id)
      );
      CREATE INDEX IF NOT EXISTS workspace_members_account ON workspace_members(account_id);
      CREATE TABLE IF NOT EXISTS record_owners (
        workspace_id TEXT NOT NULL,
        collection TEXT NOT NULL,
        record_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, collection, record_id)
      );
      CREATE TABLE IF NOT EXISTS sync_ops (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        collection TEXT NOT NULL,
        record_id TEXT NOT NULL,
        field TEXT NOT NULL,
        value_json TEXT NOT NULL,
        version INTEGER NOT NULL,
        author_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sync_ops_ws ON sync_ops(workspace_id, id);
      CREATE TABLE IF NOT EXISTS edit_locks (
        workspace_id TEXT NOT NULL,
        collection TEXT NOT NULL,
        record_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, collection, record_id)
      );
      CREATE TABLE IF NOT EXISTS presence (
        workspace_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        collection TEXT NOT NULL DEFAULT '',
        record_id TEXT NOT NULL DEFAULT '',
        seen_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, account_id)
      );
    `)
  } },
  { version: 19, module: 'host-account', name: 'collab.bootstrap', up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS collab_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)
  } },
  { version: 20, module: 'host-account', name: 'account.password', up: (db) => {
    addColumn(db, 'accounts', 'password_hash', `password_hash TEXT NOT NULL DEFAULT ''`)
    if (hasTable(db, 'accounts')) {
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS accounts_name ON accounts(name)`)
    }
  } },
  { version: 21, module: 'host-account', name: 'account.workspace-profile', up: (db) => {
    addColumn(db, 'workspace_members', 'display_name', `display_name TEXT NOT NULL DEFAULT ''`)
    addColumn(db, 'workspace_members', 'avatar', `avatar TEXT NOT NULL DEFAULT ''`)
  } },
  { version: 22, module: 'host-account', name: 'account.email', up: (db) => {
    db.exec('DROP INDEX IF EXISTS accounts_name')
    addColumn(db, 'accounts', 'email', `email TEXT`)
    if (hasTable(db, 'accounts')) {
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS accounts_email ON accounts(email) WHERE email IS NOT NULL AND length(email) > 0`)
    }
  } },
  { version: 23, module: 'host-account', name: 'account.active-workspace', up: (db) => {
    addColumn(db, 'accounts', 'active_workspace_id', `active_workspace_id TEXT NOT NULL DEFAULT ''`)
  } },
  { version: 24, module: 'host-account', name: 'account.record-grants', up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS record_grants (
        workspace_id TEXT NOT NULL,
        collection TEXT NOT NULL,
        record_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, collection, record_id, account_id)
      );
    `)
  } },
  { version: 25, module: 'host-account', name: 'account.authorization-model', up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_groups (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        name TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS workspace_groups_workspace ON workspace_groups(workspace_id);
      CREATE TABLE IF NOT EXISTS workspace_group_members (
        group_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (group_id, account_id)
      );
      CREATE INDEX IF NOT EXISTS workspace_group_members_account ON workspace_group_members(account_id);
      CREATE TABLE IF NOT EXISTS resource_policies (
        workspace_id TEXT NOT NULL,
        collection TEXT NOT NULL,
        record_id TEXT NOT NULL,
        ownership TEXT NOT NULL,
        owner_account_id TEXT NOT NULL,
        access_mode TEXT NOT NULL,
        member_default_role TEXT NOT NULL DEFAULT 'viewer',
        parent_collection TEXT NOT NULL DEFAULT '',
        parent_record_id TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, collection, record_id)
      );
      CREATE INDEX IF NOT EXISTS resource_policies_parent
        ON resource_policies(workspace_id, parent_collection, parent_record_id);
    `)
    const columns = tableColumnNames(db, 'record_grants')
    if (columns.includes('account_id')) {
      db.exec(`
        ALTER TABLE record_grants RENAME TO record_grants_v24;
        CREATE TABLE record_grants (
          workspace_id TEXT NOT NULL,
          collection TEXT NOT NULL,
          record_id TEXT NOT NULL,
          subject_type TEXT NOT NULL,
          subject_id TEXT NOT NULL,
          role TEXT NOT NULL,
          granted_by TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (workspace_id, collection, record_id, subject_type, subject_id)
        );
        INSERT INTO record_grants
          (workspace_id, collection, record_id, subject_type, subject_id, role, granted_by, created_at)
        SELECT workspace_id, collection, record_id, 'account', account_id, role, account_id, created_at
        FROM record_grants_v24;
        DROP TABLE record_grants_v24;
      `)
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS record_grants_subject
        ON record_grants(workspace_id, subject_type, subject_id);
    `)
  } },
  { version: 26, module: 'host-account', name: 'account.member-roles', up: (db) => {
    db.exec(`UPDATE workspace_members SET role = 'member' WHERE role NOT IN ('owner', 'admin', 'member')`)
  } },
  { version: 27, module: 'host-account', name: 'account.admin-role', up: (db) => {
    db.exec(`UPDATE workspace_members SET role = 'member' WHERE role NOT IN ('owner', 'admin', 'member')`)
  } },
  { version: 28, module: 'host-account', name: 'account.viewer-role', up: (db) => {
    db.exec(`UPDATE workspace_members SET role = 'member' WHERE role NOT IN ('owner', 'admin', 'member', 'viewer')`)
  } },
  { version: 29, module: 'host-account', name: 'account.external-members', up: (db) => {
    addColumn(db, 'workspace_members', 'member_kind', `member_kind TEXT NOT NULL DEFAULT 'member'`)
  } },
  { version: 30, module: 'host-account', name: 'account.invites-and-guests', up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_invites (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        workspace_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        role TEXT NOT NULL,
        collection TEXT NOT NULL DEFAULT '',
        record_id TEXT NOT NULL DEFAULT '',
        resource_role TEXT NOT NULL DEFAULT 'viewer',
        expires_at INTEGER NOT NULL,
        max_uses INTEGER NOT NULL DEFAULT 1,
        use_count INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS workspace_invites_token ON workspace_invites(token_hash);
      CREATE INDEX IF NOT EXISTS workspace_invites_workspace ON workspace_invites(workspace_id, created_at);
      CREATE TABLE IF NOT EXISTS guest_sessions (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL UNIQUE,
        workspace_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS guest_sessions_account ON guest_sessions(account_id);
    `)
  } },
]
