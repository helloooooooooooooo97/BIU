import { dropSqliteColumn, hasTable, tableColumnNames } from './introspect.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

export const CREATE_EDITOR_SQL = `
CREATE TABLE IF NOT EXISTS editor_content (
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  format TEXT NOT NULL DEFAULT 'markdown',
  doc_json TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (collection, record_id)
);
CREATE INDEX IF NOT EXISTS editor_content_record ON editor_content(collection, record_id);
`

export const CREATE_EDITOR_YJS_SQL = `
CREATE TABLE IF NOT EXISTS editor_yjs_snapshots (
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  snapshot_blob BLOB NOT NULL,
  head_seq INTEGER NOT NULL DEFAULT 0,
  compacted_seq INTEGER NOT NULL DEFAULT 0,
  projected_seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (collection, record_id),
  CHECK (compacted_seq >= 0 AND compacted_seq <= head_seq),
  CHECK (projected_seq >= 0 AND projected_seq <= head_seq)
);

CREATE TABLE IF NOT EXISTS editor_yjs_updates (
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  doc_seq INTEGER NOT NULL,
  origin TEXT NOT NULL DEFAULT '',
  update_blob BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (collection, record_id, doc_seq)
);
`

export const CREATE_EDITOR_V2_SQL = `
CREATE TABLE IF NOT EXISTS editor_blocks (
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  block_id TEXT NOT NULL,
  parent_id TEXT NOT NULL DEFAULT '',
  rank INTEGER NOT NULL,
  type TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT '',
  plugin TEXT NOT NULL DEFAULT '',
  attrs_json TEXT NOT NULL DEFAULT '{}',
  content_json TEXT NOT NULL DEFAULT '[]',
  text_plain TEXT NOT NULL DEFAULT '',
  markdown TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (collection, record_id, block_id)
);
CREATE INDEX IF NOT EXISTS editor_blocks_order ON editor_blocks(collection, record_id, rank);
CREATE INDEX IF NOT EXISTS editor_blocks_kind ON editor_blocks(collection, kind, plugin);

CREATE TABLE IF NOT EXISTS editor_comments (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  target_path TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  parent_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  anchor_json TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT '用户',
  workspace_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS editor_comments_target ON editor_comments(target_path, created_at);
CREATE INDEX IF NOT EXISTS editor_comments_thread ON editor_comments(thread_id, created_at);
CREATE INDEX IF NOT EXISTS editor_comments_ws_target ON editor_comments(workspace_id, target_path, created_at);
${CREATE_EDITOR_YJS_SQL}`

export const CREATE_PAGE_REVISIONS_SQL = `
CREATE TABLE IF NOT EXISTS page_revisions (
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
CREATE INDEX IF NOT EXISTS page_revisions_record_version
  ON page_revisions(record_id, version DESC);
CREATE INDEX IF NOT EXISTS page_revisions_record_updated
  ON page_revisions(record_id, updated_at DESC);
`

export function dropLegacyEditorColumns(db: DatabaseSync) {
  dropSqliteColumn(db, 'pages', 'notes')
  dropSqliteColumn(db, 'tasks', 'description')
  dropSqliteColumn(db, 'tags', 'notes')
}

/** 幂等补齐 Route A 编辑器块表、结构化 AST 列、record_meta 列与 SQLite 批注表。 */
export function ensureEditorBlockStorageSchema(db: DatabaseSync) {
  const addColumnIfMissing = (table: string, col: string, ddl: string) => {
    if (!hasTable(db, table)) return
    if (tableColumnNames(db, table).includes(col)) return
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`)
  }
  addColumnIfMissing('editor_comments', 'workspace_id', `TEXT NOT NULL DEFAULT ''`)
  db.exec(CREATE_EDITOR_V2_SQL)
  addColumnIfMissing('editor_content', 'format', `TEXT NOT NULL DEFAULT 'markdown'`)
  addColumnIfMissing('editor_content', 'doc_json', `TEXT NOT NULL DEFAULT ''`)
  addColumnIfMissing('page_revisions', 'doc_json', `TEXT NOT NULL DEFAULT ''`)
  addColumnIfMissing('page_revisions', 'body_encoding', `TEXT NOT NULL DEFAULT 'full'`)
  addColumnIfMissing('page_revisions', 'doc_encoding', `TEXT NOT NULL DEFAULT 'full'`)
  addColumnIfMissing('record_meta', 'created_by_json', `TEXT`)
  addColumnIfMissing('record_meta', 'updated_by_json', `TEXT`)
  addColumnIfMissing('record_meta', 'deleted_at', `INTEGER`)
  addColumnIfMissing('record_meta', 'sort_order', `TEXT`)
  if (hasTable(db, 'record_meta')) {
    db.exec('CREATE INDEX IF NOT EXISTS record_meta_deleted ON record_meta(collection, deleted_at)')
  }
}
