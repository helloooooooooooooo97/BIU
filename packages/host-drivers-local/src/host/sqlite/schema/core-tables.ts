export const CREATE_CORE_DATA_SQL = `
CREATE TABLE IF NOT EXISTS pages (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  parent_id TEXT,
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  emoji TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pages_updated_at ON pages(updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS pages_created_at ON pages(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS pages_title ON pages(title COLLATE NOCASE, id);
CREATE INDEX IF NOT EXISTS pages_parent_id ON pages(parent_id);
CREATE INDEX IF NOT EXISTS pages_parent_updated ON pages(parent_id, updated_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'todo',
  priority TEXT NOT NULL DEFAULT 'med',
  difficulty TEXT NOT NULL DEFAULT 'med',
  assignee TEXT NOT NULL DEFAULT '',
  due_at INTEGER,
  notes TEXT NOT NULL DEFAULT '',
  sort REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  creator_json TEXT,
  assignee_json TEXT,
  assigned_at INTEGER,
  description TEXT NOT NULL DEFAULT '',
  reports_json TEXT NOT NULL DEFAULT '[]',
  start_at INTEGER,
  project TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  parent_id TEXT DEFAULT '',
  depends_on TEXT NOT NULL DEFAULT '[]',
  depth INTEGER NOT NULL DEFAULT 0,
  trigger_json TEXT NOT NULL DEFAULT '{}',
  report_interval_sec INTEGER NOT NULL DEFAULT 60,
  last_report_prompt_at INTEGER,
  report_prompt_count INTEGER NOT NULL DEFAULT 0,
  tag_json TEXT NOT NULL DEFAULT '{}',
  emoji TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS tasks_status_sort ON tasks(status, sort, updated_at DESC);
CREATE TABLE IF NOT EXISTS tags (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  fields_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tags_label ON tags(label);
CREATE TABLE IF NOT EXISTS tag_stamps (
  tag_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (tag_id, collection, record_id)
);
CREATE INDEX IF NOT EXISTS tag_stamps_tag ON tag_stamps(tag_id);
CREATE INDEX IF NOT EXISTS tag_stamps_record ON tag_stamps(collection, record_id);
CREATE TABLE IF NOT EXISTS tag_record_values (
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  tag_json TEXT NOT NULL,
  PRIMARY KEY (collection, record_id)
);
CREATE TABLE IF NOT EXISTS tag_attr_index (
  collection TEXT NOT NULL,
  pack_id TEXT NOT NULL,
  field_key TEXT NOT NULL,
  record_id TEXT NOT NULL,
  val_text TEXT NOT NULL DEFAULT '',
  val_num REAL,
  PRIMARY KEY (collection, pack_id, field_key, record_id)
);
CREATE INDEX IF NOT EXISTS tag_attr_text ON tag_attr_index(collection, pack_id, field_key, val_text, record_id);
CREATE INDEX IF NOT EXISTS tag_attr_num ON tag_attr_index(collection, pack_id, field_key, val_num, record_id);
CREATE INDEX IF NOT EXISTS tag_attr_pack_field_val ON tag_attr_index(pack_id, field_key, val_text);
CREATE TABLE IF NOT EXISTS record_meta (
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  emoji TEXT,
  sort_order TEXT,
  tags_json TEXT,
  created_by_json TEXT,
  updated_by_json TEXT,
  deleted_at INTEGER,
  PRIMARY KEY (collection, record_id)
);
CREATE INDEX IF NOT EXISTS record_meta_deleted ON record_meta(collection, deleted_at);
CREATE INDEX IF NOT EXISTS record_meta_deleted_cover ON record_meta(collection, deleted_at, record_id);
CREATE INDEX IF NOT EXISTS record_meta_deleted_lookup ON record_meta(collection, record_id) WHERE deleted_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS attachments (
  name TEXT PRIMARY KEY,
  etag TEXT NOT NULL,
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'asset',
  storage TEXT NOT NULL DEFAULT 'hash',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS content_refs (
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (collection, record_id, name, source)
);
CREATE TABLE IF NOT EXISTS block_refs (
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  block_id TEXT NOT NULL,
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (collection, record_id, block_id, name, source)
);
CREATE INDEX IF NOT EXISTS content_refs_record ON content_refs(collection, record_id);
CREATE INDEX IF NOT EXISTS block_refs_record ON block_refs(collection, record_id);
CREATE INDEX IF NOT EXISTS block_refs_block ON block_refs(collection, record_id, block_id);
CREATE TABLE IF NOT EXISTS record_banners (
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  html TEXT NOT NULL,
  PRIMARY KEY (collection, record_id)
);
CREATE TABLE IF NOT EXISTS banner_gallery (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  style TEXT NOT NULL DEFAULT 'mine',
  title TEXT NOT NULL DEFAULT '',
  html TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS shares (
  token TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  collection TEXT NOT NULL,
  view_id TEXT NOT NULL DEFAULT '',
  record_id TEXT NOT NULL DEFAULT '',
  rule_id TEXT NOT NULL DEFAULT '',
  password_salt TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL DEFAULT '',
  share_plugins INTEGER NOT NULL DEFAULT 0,
  allow_copy INTEGER NOT NULL DEFAULT 1,
  workspace_id TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS shares_target ON shares(workspace_id, kind, collection, view_id, record_id, rule_id);
CREATE TABLE IF NOT EXISTS saved_views (
  workspace_id TEXT NOT NULL DEFAULT '',
  collection TEXT NOT NULL,
  view_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (workspace_id, collection, view_id)
);
CREATE TABLE IF NOT EXISTS record_views (
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  views_json TEXT NOT NULL DEFAULT '[]',
  prop_views_json TEXT NOT NULL DEFAULT '[]',
  layouts_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (collection, record_id)
);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  project_json TEXT,
  event_count INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  mascot_json TEXT,
  config_json TEXT,
  last_message_at INTEGER NOT NULL DEFAULT 0,
  first_event_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS agents_last_message_at ON agents(last_message_at DESC, updated_at DESC);
CREATE TABLE IF NOT EXISTS page_block_index (
  page_id TEXT NOT NULL,
  block_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  plugin TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  page_title TEXT NOT NULL DEFAULT '',
  data_json TEXT NOT NULL,
  page_created_at INTEGER NOT NULL DEFAULT 0,
  page_updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (page_id, block_id)
);
CREATE INDEX IF NOT EXISTS page_block_index_page ON page_block_index(page_id);
CREATE TABLE IF NOT EXISTS page_block_cover (
  page_id TEXT PRIMARY KEY,
  page_updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS page_block_index_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS gc_candidates (
  name TEXT PRIMARY KEY,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);`

export const CREATE_PARITY_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS record_place (
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  place TEXT NOT NULL,
  PRIMARY KEY (collection, record_id)
);

CREATE TABLE IF NOT EXISTS tag_group_fields (
  collection TEXT NOT NULL,
  field TEXT NOT NULL,
  signature TEXT NOT NULL,
  PRIMARY KEY (collection, field)
);

CREATE TABLE IF NOT EXISTS tag_group_values (
  collection TEXT NOT NULL,
  field TEXT NOT NULL,
  record_id TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (collection, field, record_id, value)
);
CREATE INDEX IF NOT EXISTS tag_group_lookup ON tag_group_values(collection, field, value, record_id);

CREATE TABLE IF NOT EXISTS workspace_permission_policies (
  workspace_id TEXT PRIMARY KEY,
  policy_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  via TEXT NOT NULL DEFAULT 'user',
  category TEXT NOT NULL,
  action TEXT NOT NULL,
  collection TEXT NOT NULL DEFAULT '',
  record_id TEXT NOT NULL DEFAULT '',
  record_title TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  count INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_actor
  ON workspace_activity_log(workspace_id, actor_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_actor_record
  ON workspace_activity_log(workspace_id, actor_id, collection, record_id, updated_at DESC);
`
