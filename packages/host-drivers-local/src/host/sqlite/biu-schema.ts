import { isPostgresHandle, unwrapSqliteHandle } from './sqlite-pool.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

export const LATEST_BIU_SCHEMA = 81

export const CREATE_CORE_SQL = `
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
);
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  email TEXT,
  active_workspace_id TEXT NOT NULL DEFAULT '',
  must_change_password INTEGER NOT NULL DEFAULT 0,
  password_recall TEXT NOT NULL DEFAULT '',
  avatar TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS accounts_token ON accounts(token);
CREATE UNIQUE INDEX IF NOT EXISTS accounts_email ON accounts(email) WHERE email IS NOT NULL AND length(email) > 0;
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  avatar TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  avatar TEXT NOT NULL DEFAULT '',
  member_kind TEXT NOT NULL DEFAULT 'member',
  PRIMARY KEY (workspace_id, account_id)
);
CREATE INDEX IF NOT EXISTS workspace_members_account ON workspace_members(account_id);
CREATE TABLE IF NOT EXISTS workspace_invites (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  workspace_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  role TEXT NOT NULL,
  collection TEXT NOT NULL DEFAULT '',
  record_id TEXT NOT NULL DEFAULT '',
  view_id TEXT NOT NULL DEFAULT '',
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
CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  device_name TEXT NOT NULL DEFAULT '',
  expires_at INTEGER,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_sessions_account ON auth_sessions(account_id, revoked_at);
CREATE TABLE IF NOT EXISTS mcp_credentials (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  allowed_tools TEXT NOT NULL DEFAULT '',
  expires_at INTEGER,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mcp_credentials_member ON mcp_credentials(account_id, workspace_id);
CREATE TABLE IF NOT EXISTS mcp_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  credential_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  success INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mcp_audit_workspace ON mcp_audit_log(workspace_id, created_at);
CREATE TABLE IF NOT EXISTS resource_policies (
  workspace_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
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
CREATE INDEX IF NOT EXISTS resource_policies_owner
  ON resource_policies(workspace_id, owner_account_id);
CREATE TABLE IF NOT EXISTS record_grants (
  workspace_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  role TEXT NOT NULL,
  effect TEXT NOT NULL DEFAULT 'allow',
  granted_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, collection, record_id, subject_type, subject_id)
);
CREATE INDEX IF NOT EXISTS record_grants_subject
  ON record_grants(workspace_id, subject_type, subject_id);
CREATE TABLE IF NOT EXISTS actor_scopes (
  workspace_id TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  issuer_id TEXT NOT NULL,
  allowed_collections TEXT,
  allowed_views TEXT,
  max_role TEXT NOT NULL DEFAULT 'editor',
  expires_at INTEGER,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, actor_type, actor_id)
);
CREATE INDEX IF NOT EXISTS actor_scopes_issuer
  ON actor_scopes(workspace_id, issuer_id);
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
CREATE TABLE IF NOT EXISTS collab_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cloud_connections (
  local_account_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  remote_account_id TEXT NOT NULL,
  remote_name TEXT NOT NULL DEFAULT '',
  remote_email TEXT NOT NULL DEFAULT '',
  token TEXT NOT NULL,
  connected_at INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (local_account_id, origin, remote_account_id)
);
CREATE INDEX IF NOT EXISTS cloud_connections_active ON cloud_connections(local_account_id, active);
CREATE TABLE IF NOT EXISTS workspace_place (
  workspace_id TEXT PRIMARY KEY,
  place TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS workspace_place_place ON workspace_place(place);
CREATE TABLE IF NOT EXISTS session_execution_leases (
  session_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  lease_id TEXT NOT NULL UNIQUE,
  executor_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS session_execution_leases_expiry ON session_execution_leases(expires_at);
CREATE TABLE IF NOT EXISTS plugin_assignments (
  workspace_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  plugin_version TEXT NOT NULL DEFAULT '',
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, plugin_id, subject_type, subject_id)
);
CREATE INDEX IF NOT EXISTS plugin_assignments_subject
  ON plugin_assignments(workspace_id, subject_type, subject_id);
CREATE INDEX IF NOT EXISTS plugin_assignments_plugin
  ON plugin_assignments(workspace_id, plugin_id);
CREATE TABLE IF NOT EXISTS plugin_workspace_config (
  workspace_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, plugin_id)
);
CREATE TABLE IF NOT EXISTS plugin_account_config (
  workspace_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, plugin_id, account_id)
);
CREATE INDEX IF NOT EXISTS plugin_account_config_account
  ON plugin_account_config(account_id, workspace_id);
`

const CREATE_EDITOR_SQL = `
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

export const CREATE_CHANNELS_SQL = `
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'channel',
  dm_key TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT '',
  access_mode TEXT NOT NULL DEFAULT 'private',
  config_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS channels_workspace_updated ON channels(workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS channel_members (
  channel_id TEXT NOT NULL,
  member_type TEXT NOT NULL,
  member_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  context_mode TEXT NOT NULL DEFAULT 'summary',
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  muted INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  hidden_at INTEGER NOT NULL DEFAULT 0,
  added_by TEXT NOT NULL DEFAULT '',
  added_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, member_type, member_id)
);
CREATE INDEX IF NOT EXISTS channel_members_lookup ON channel_members(member_type, member_id, channel_id);

CREATE TABLE IF NOT EXISTS channel_messages (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  sender_type TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  reply_to_id TEXT NOT NULL DEFAULT '',
  thread_root_id TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  mentions_json TEXT NOT NULL DEFAULT '[]',
  attachments_json TEXT NOT NULL DEFAULT '[]',
  trace_id TEXT NOT NULL DEFAULT '',
  ephemeral_to TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}',
  pinned_at INTEGER NOT NULL DEFAULT 0,
  pinned_by TEXT NOT NULL DEFAULT '',
  edited_at INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS channel_messages_channel_seq ON channel_messages(channel_id, seq);
CREATE INDEX IF NOT EXISTS channel_messages_ephemeral ON channel_messages(channel_id, ephemeral_to, seq);

CREATE TABLE IF NOT EXISTS channel_message_reactions (
  channel_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, account_id, emoji)
);
CREATE INDEX IF NOT EXISTS channel_reactions_channel ON channel_message_reactions(channel_id, message_id);

CREATE TABLE IF NOT EXISTS channel_saved_messages (
  account_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, message_id)
);
CREATE INDEX IF NOT EXISTS channel_saved_account ON channel_saved_messages(account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS channel_thread_follows (
  channel_id TEXT NOT NULL,
  root_message_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'follow',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (root_message_id, account_id)
);
CREATE INDEX IF NOT EXISTS channel_thread_follows_lookup ON channel_thread_follows(channel_id, account_id, state);

CREATE TABLE IF NOT EXISTS channel_agent_runs (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_owner_id TEXT NOT NULL DEFAULT '',
  invoker_id TEXT NOT NULL DEFAULT '',
  origin_message_id TEXT NOT NULL DEFAULT '',
  reply_message_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  events_json TEXT NOT NULL DEFAULT '[]',
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS channel_agent_runs_channel ON channel_agent_runs(channel_id, created_at DESC);

CREATE TABLE IF NOT EXISTS channel_webhooks (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  auto_trigger_agent_id TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  last_used_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS channel_webhooks_channel ON channel_webhooks(channel_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS channel_webhooks_token ON channel_webhooks(token);
`

export const CREATE_ACCESS_REQUESTS_SQL = `
CREATE TABLE IF NOT EXISTS access_requests (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  requester_id TEXT NOT NULL,
  requested_role TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  granted_role TEXT,
  handled_by TEXT,
  handled_at INTEGER,
  decision_note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS access_requests_target
  ON access_requests(workspace_id, collection, record_id, status);
CREATE INDEX IF NOT EXISTS access_requests_requester
  ON access_requests(workspace_id, requester_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS access_requests_workspace_status
  ON access_requests(workspace_id, status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS access_requests_pending_uniq
  ON access_requests(workspace_id, collection, record_id, requester_id)
  WHERE status = 'pending';
`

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

export const CREATE_RESOURCE_ACTIVATIONS_SQL = `
CREATE TABLE IF NOT EXISTS resource_activations (
  workspace_id TEXT NOT NULL,
  resource_kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  account_id TEXT NOT NULL DEFAULT '',
  agent_id TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 0,
  target_mode TEXT NOT NULL DEFAULT 'all',
  agent_ids_json TEXT NOT NULL DEFAULT '[]',
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, resource_kind, resource_id, scope_kind, account_id, agent_id)
);
CREATE INDEX IF NOT EXISTS resource_activations_lookup
  ON resource_activations(workspace_id, resource_kind, resource_id);
CREATE INDEX IF NOT EXISTS resource_activations_agent
  ON resource_activations(workspace_id, agent_id, resource_kind);
CREATE INDEX IF NOT EXISTS resource_activations_account
  ON resource_activations(workspace_id, resource_kind, account_id);
`

export const CREATE_PLUGIN_VERSION_STATE_SQL = `
CREATE TABLE IF NOT EXISTS plugin_user_installs (
  workspace_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  version_hash TEXT NOT NULL,
  version_label TEXT NOT NULL DEFAULT '',
  manifest_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  installed_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, account_id, plugin_id)
);
CREATE INDEX IF NOT EXISTS plugin_user_installs_plugin
  ON plugin_user_installs(plugin_id, version_hash);
CREATE INDEX IF NOT EXISTS plugin_user_installs_account
  ON plugin_user_installs(account_id, workspace_id);
CREATE TABLE IF NOT EXISTS plugin_takedowns (
  plugin_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT '',
  by_account_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
`

export const CREATE_PLUGIN_PUBLIC_SQL = `
CREATE TABLE IF NOT EXISTS plugin_public_submissions (
  id TEXT PRIMARY KEY,
  plugin_id TEXT NOT NULL,
  version_hash TEXT NOT NULL,
  version_label TEXT NOT NULL DEFAULT '',
  workspace_id TEXT NOT NULL DEFAULT '',
  submitted_by TEXT NOT NULL,
  submitter_name TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  promote_builtin INTEGER NOT NULL DEFAULT 0,
  reviewed_by TEXT NOT NULL DEFAULT '',
  review_note TEXT NOT NULL DEFAULT '',
  manifest_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  reviewed_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS plugin_public_submissions_status
  ON plugin_public_submissions(status, created_at DESC);
CREATE INDEX IF NOT EXISTS plugin_public_submissions_plugin
  ON plugin_public_submissions(plugin_id, version_hash);
CREATE TABLE IF NOT EXISTS plugin_public_releases (
  plugin_id TEXT NOT NULL,
  version_hash TEXT NOT NULL,
  version_label TEXT NOT NULL DEFAULT '',
  author_account_id TEXT NOT NULL DEFAULT '',
  author_name TEXT NOT NULL DEFAULT '',
  manifest_json TEXT NOT NULL DEFAULT '{}',
  approved_by TEXT NOT NULL DEFAULT '',
  approved_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, version_hash)
);
CREATE INDEX IF NOT EXISTS plugin_public_releases_plugin
  ON plugin_public_releases(plugin_id, approved_at DESC);
`

export const CREATE_NOTICES_AND_CONTENT_TURNS_SQL = `
CREATE TABLE IF NOT EXISTS notices (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL DEFAULT '',
  workspace_id TEXT NOT NULL DEFAULT '',
  source_key TEXT NOT NULL DEFAULT '',
  read INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notices_account_created ON notices(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notices_source ON notices(source_key);
CREATE INDEX IF NOT EXISTS idx_notices_workspace ON notices(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS content_turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  target_path TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_content_turns_session ON content_turns(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_content_turns_path ON content_turns(target_path, created_at DESC);
`

export const CREATE_CONTENT_MENTIONS_SQL = `
CREATE TABLE IF NOT EXISTS content_mentions (
  source_collection TEXT NOT NULL,
  source_id TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  occurrence INTEGER NOT NULL DEFAULT 0,
  block_id TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (source_collection, source_id, target_kind, target_id, occurrence)
);
CREATE INDEX IF NOT EXISTS content_mentions_target ON content_mentions(target_kind, target_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS content_mentions_source ON content_mentions(source_collection, source_id);
`

export const CREATE_MCP_SERVERS_SQL = `
CREATE TABLE IF NOT EXISTS mcp_servers (
  workspace_id TEXT NOT NULL,
  server_id TEXT NOT NULL,
  config_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, server_id)
);
CREATE INDEX IF NOT EXISTS mcp_servers_workspace ON mcp_servers(workspace_id, server_id);

CREATE TABLE IF NOT EXISTS mcp_user_enabled (
  workspace_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  server_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, account_id, server_id)
);
CREATE INDEX IF NOT EXISTS mcp_user_enabled_account ON mcp_user_enabled(workspace_id, account_id);
`

export const CREATE_ACCOUNT_CHAT_CONFIGS_SQL = `
CREATE TABLE IF NOT EXISTS account_chat_configs (
  account_id TEXT PRIMARY KEY,
  config_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`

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

const CREATE_LATEST_SQL = `${CREATE_CORE_SQL}\n${CREATE_EDITOR_SQL}\n${CREATE_EDITOR_V2_SQL}\n${CREATE_CHANNELS_SQL}\n${CREATE_ACCESS_REQUESTS_SQL}\n${CREATE_PAGE_REVISIONS_SQL}\n${CREATE_RESOURCE_ACTIVATIONS_SQL}\n${CREATE_PLUGIN_VERSION_STATE_SQL}\n${CREATE_PLUGIN_PUBLIC_SQL}\n${CREATE_NOTICES_AND_CONTENT_TURNS_SQL}\n${CREATE_CONTENT_MENTIONS_SQL}\n${CREATE_MCP_SERVERS_SQL}\n${CREATE_ACCOUNT_CHAT_CONFIGS_SQL}\n${CREATE_PARITY_TABLES_SQL}`

function hasTable(db: DatabaseSync, name: string) {
  return tableNames(db).includes(name)
}

function dropSqliteColumn(db: DatabaseSync, table: string, name: string) {
  if (!hasTable(db, table)) return
  if (!tableColumnNames(db, table).includes(name)) return
  db.exec(`ALTER TABLE ${table} DROP COLUMN ${name}`)
}

/** Recreate page-block tables with collection in the primary key. Idempotent. */
export function rebuildPageBlockCollectionKeys(db: DatabaseSync) {
  if (!hasTable(db, 'page_block_index')) {
    db.exec(`
      CREATE TABLE page_block_index (
        collection TEXT NOT NULL,
        page_id TEXT NOT NULL,
        block_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        plugin TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        page_title TEXT NOT NULL DEFAULT '',
        data_json TEXT NOT NULL,
        page_created_at INTEGER NOT NULL DEFAULT 0,
        page_updated_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (collection, page_id, block_id)
      );
      CREATE INDEX IF NOT EXISTS page_block_index_page ON page_block_index(collection, page_id);
    `)
  } else if (!tableColumnNames(db, 'page_block_index').includes('collection')) {
    db.exec('DROP INDEX IF EXISTS page_block_index_page')
    db.exec(`
      CREATE TABLE page_block_index_new (
        collection TEXT NOT NULL,
        page_id TEXT NOT NULL,
        block_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        plugin TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        page_title TEXT NOT NULL DEFAULT '',
        data_json TEXT NOT NULL,
        page_created_at INTEGER NOT NULL DEFAULT 0,
        page_updated_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (collection, page_id, block_id)
      );
      INSERT INTO page_block_index_new (
        collection, page_id, block_id, kind, plugin, title, page_title, data_json, page_created_at, page_updated_at
      )
      SELECT '/pages', page_id, block_id, kind, plugin, title, page_title, data_json, page_created_at, page_updated_at
      FROM page_block_index;
      DROP TABLE page_block_index;
      ALTER TABLE page_block_index_new RENAME TO page_block_index;
      CREATE INDEX IF NOT EXISTS page_block_index_page ON page_block_index(collection, page_id);
    `)
  }
  if (!hasTable(db, 'page_block_cover')) {
    db.exec(`
      CREATE TABLE page_block_cover (
        collection TEXT NOT NULL,
        page_id TEXT NOT NULL,
        page_updated_at INTEGER NOT NULL,
        PRIMARY KEY (collection, page_id)
      );
    `)
  } else if (!tableColumnNames(db, 'page_block_cover').includes('collection')) {
    db.exec(`
      CREATE TABLE page_block_cover_new (
        collection TEXT NOT NULL,
        page_id TEXT NOT NULL,
        page_updated_at INTEGER NOT NULL,
        PRIMARY KEY (collection, page_id)
      );
      INSERT INTO page_block_cover_new (collection, page_id, page_updated_at)
      SELECT '/pages', page_id, page_updated_at FROM page_block_cover;
      DROP TABLE page_block_cover;
      ALTER TABLE page_block_cover_new RENAME TO page_block_cover;
    `)
  }
}

export function dropLegacyEditorColumns(db: DatabaseSync) {
  dropSqliteColumn(db, 'pages', 'notes')
  dropSqliteColumn(db, 'tasks', 'description')
  dropSqliteColumn(db, 'tags', 'notes')
}

export function ensurePagesPerfIndexes(db: DatabaseSync) {
  if (hasTable(db, 'pages')) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS pages_updated_at ON pages(updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS pages_created_at ON pages(created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS pages_title ON pages(title COLLATE NOCASE, id);
      CREATE INDEX IF NOT EXISTS pages_parent_id ON pages(parent_id);
      CREATE INDEX IF NOT EXISTS pages_parent_updated ON pages(parent_id, updated_at DESC, id DESC);
    `)
    if (!isPostgresHandle(db)) {
      const ftsRow = db
        .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'pages_fts' LIMIT 1`)
        .get() as { sql?: string } | undefined
      const ftsSql = String(ftsRow?.sql ?? '')
      const hasTrigramBodyFts = Boolean(ftsRow && /\btrigram\b/i.test(ftsSql) && /\bbody\b/i.test(ftsSql))
      const hasEditorContentTable = hasTable(db, 'editor_content')
      try {
        if (!hasTrigramBodyFts) {
          db.exec(`
            DROP TRIGGER IF EXISTS pages_fts_ai;
            DROP TRIGGER IF EXISTS pages_fts_ad;
            DROP TRIGGER IF EXISTS pages_fts_au;
            DROP TRIGGER IF EXISTS pages_fts_ec_ai;
            DROP TRIGGER IF EXISTS pages_fts_ec_au;
            DROP TRIGGER IF EXISTS pages_fts_ec_ad;
            DROP TABLE IF EXISTS pages_fts;
          `)
        }
        db.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
            id UNINDEXED,
            title,
            body,
            tokenize='trigram'
          );
        `)
        if (hasEditorContentTable) {
          db.exec(`
            CREATE TRIGGER IF NOT EXISTS pages_fts_ai AFTER INSERT ON pages BEGIN
              INSERT INTO pages_fts(id, title, body)
              VALUES (
                new.id,
                new.title,
                COALESCE((SELECT substr(body, 1, 8000) FROM editor_content WHERE collection = '/pages' AND record_id = new.id), '')
              );
            END;
            CREATE TRIGGER IF NOT EXISTS pages_fts_ad AFTER DELETE ON pages BEGIN
              DELETE FROM pages_fts WHERE id = old.id;
            END;
            CREATE TRIGGER IF NOT EXISTS pages_fts_au AFTER UPDATE OF title ON pages BEGIN
              DELETE FROM pages_fts WHERE id = old.id;
              INSERT INTO pages_fts(id, title, body)
              VALUES (
                new.id,
                new.title,
                COALESCE((SELECT substr(body, 1, 8000) FROM editor_content WHERE collection = '/pages' AND record_id = new.id), '')
              );
            END;
            CREATE TRIGGER IF NOT EXISTS pages_fts_ec_ai AFTER INSERT ON editor_content
            WHEN new.collection = '/pages' BEGIN
              DELETE FROM pages_fts WHERE id = new.record_id;
              INSERT INTO pages_fts(id, title, body)
              SELECT id, title, substr(new.body, 1, 8000) FROM pages WHERE id = new.record_id;
            END;
            CREATE TRIGGER IF NOT EXISTS pages_fts_ec_au AFTER UPDATE OF body ON editor_content
            WHEN new.collection = '/pages' BEGIN
              DELETE FROM pages_fts WHERE id = new.record_id;
              INSERT INTO pages_fts(id, title, body)
              SELECT id, title, substr(new.body, 1, 8000) FROM pages WHERE id = new.record_id;
            END;
            CREATE TRIGGER IF NOT EXISTS pages_fts_ec_ad AFTER DELETE ON editor_content
            WHEN old.collection = '/pages' BEGIN
              DELETE FROM pages_fts WHERE id = old.record_id;
              INSERT INTO pages_fts(id, title, body)
              SELECT id, title, '' FROM pages WHERE id = old.record_id;
            END;
          `)
        } else {
          db.exec(`
            CREATE TRIGGER IF NOT EXISTS pages_fts_ai AFTER INSERT ON pages BEGIN
              INSERT INTO pages_fts(id, title, body) VALUES (new.id, new.title, '');
            END;
            CREATE TRIGGER IF NOT EXISTS pages_fts_ad AFTER DELETE ON pages BEGIN
              DELETE FROM pages_fts WHERE id = old.id;
            END;
            CREATE TRIGGER IF NOT EXISTS pages_fts_au AFTER UPDATE OF title ON pages BEGIN
              DELETE FROM pages_fts WHERE id = old.id;
              INSERT INTO pages_fts(id, title, body) VALUES (new.id, new.title, '');
            END;
          `)
        }
        if (!hasTrigramBodyFts) {
          const hasPages = db.prepare('SELECT 1 FROM pages LIMIT 1').get()
          if (hasPages) {
            if (hasEditorContentTable) {
              db.exec(`
                INSERT INTO pages_fts(id, title, body)
                SELECT p.id, p.title, COALESCE(substr(ec.body, 1, 8000), '')
                FROM pages p
                LEFT JOIN editor_content ec ON ec.collection = '/pages' AND ec.record_id = p.id
              `)
            } else {
              db.exec(`INSERT INTO pages_fts(id, title, body) SELECT id, title, '' FROM pages`)
            }
          }
        }
      } catch {
        /* FTS5 unavailable in custom SQLite build */
      }
    }
  }
  if (hasTable(db, 'record_meta')) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS record_meta_deleted ON record_meta(collection, deleted_at);
      CREATE INDEX IF NOT EXISTS record_meta_deleted_cover ON record_meta(collection, deleted_at, record_id);
      CREATE INDEX IF NOT EXISTS record_meta_deleted_lookup ON record_meta(collection, record_id) WHERE deleted_at IS NOT NULL;
    `)
  }
  if (hasTable(db, 'agents')) {
    db.exec(`CREATE INDEX IF NOT EXISTS agents_updated_at ON agents(updated_at DESC, id DESC);`)
  }
  if (hasTable(db, 'page_block_index') && tableColumnNames(db, 'page_block_index').includes('collection')) {
    db.exec(`CREATE INDEX IF NOT EXISTS page_block_index_updated ON page_block_index(page_updated_at DESC, collection, page_id, block_id);`)
  }
  db.exec(`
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
  `)
}

const CHANNEL_SCHEMA_TABLES = [
  'channels',
  'channel_members',
  'channel_messages',
  'channel_message_reactions',
  'channel_saved_messages',
  'channel_thread_follows',
  'channel_agent_runs',
  'channel_webhooks',
] as const

const CHANNEL_SCHEMA_BASE_INDEXES = [
  'channels_workspace_updated',
  'channel_members_lookup',
  'channel_messages_channel_seq',
  'channel_messages_ephemeral',
  'channel_reactions_channel',
  'channel_saved_account',
  'channel_thread_follows_lookup',
  'channel_agent_runs_channel',
  'channel_webhooks_channel',
  'channel_webhooks_token',
] as const

const CHANNEL_SCHEMA_LATE_INDEXES = ['channels_dm_key', 'channel_messages_thread'] as const

const CHANNEL_SCHEMA_LATE_INDEX_SQL = `
    CREATE INDEX IF NOT EXISTS channels_dm_key ON channels(workspace_id, dm_key);
    CREATE INDEX IF NOT EXISTS channel_messages_thread ON channel_messages(channel_id, thread_root_id, seq);
  `

const CHANNEL_MESSAGES_FTS_TRIGGERS = [
  'channel_messages_fts_ai',
  'channel_messages_fts_ad',
  'channel_messages_fts_au',
] as const

const CHANNEL_MESSAGES_FTS_TRIGGERS_SQL = `
  CREATE TRIGGER IF NOT EXISTS channel_messages_fts_ai AFTER INSERT ON channel_messages BEGIN
    INSERT INTO channel_messages_fts(rowid, text, attachments_json)
    VALUES (new.rowid, new.text, new.attachments_json);
  END;
  CREATE TRIGGER IF NOT EXISTS channel_messages_fts_ad AFTER DELETE ON channel_messages BEGIN
    INSERT INTO channel_messages_fts(channel_messages_fts, rowid, text, attachments_json)
    VALUES ('delete', old.rowid, old.text, old.attachments_json);
  END;
  CREATE TRIGGER IF NOT EXISTS channel_messages_fts_au AFTER UPDATE OF text, attachments_json ON channel_messages BEGIN
    INSERT INTO channel_messages_fts(channel_messages_fts, rowid, text, attachments_json)
    VALUES ('delete', old.rowid, old.text, old.attachments_json);
    INSERT INTO channel_messages_fts(rowid, text, attachments_json)
    VALUES (new.rowid, new.text, new.attachments_json);
  END;
`

function isValidChannelMessagesFtsSql(ftsSql: string | undefined): boolean {
  if (!ftsSql) return false
  return (
    /\btrigram\b/i.test(ftsSql) &&
    /\battachments_json\b/i.test(ftsSql) &&
    /\bcontent\s*=\s*['"]?channel_messages['"]?/i.test(ftsSql)
  )
}

/**
 * Idempotently ensures the SQLite external-content FTS5 trigram virtual table (`channel_messages_fts`),
 * its INSERT/UPDATE/DELETE sync triggers, and one-time backfill for existing channel messages.
 */
export function ensureChannelMessagesFtsSchema(db: DatabaseSync): boolean {
  if (isPostgresHandle(db) || !hasTable(db, 'channel_messages')) return false
  try {
    const ftsRow = db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'channel_messages_fts' LIMIT 1`)
      .get() as { sql?: string } | undefined
    if (isValidChannelMessagesFtsSql(ftsRow?.sql)) {
      const trigRow = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM sqlite_master
           WHERE type = 'trigger'
             AND name IN ('channel_messages_fts_ai', 'channel_messages_fts_ad', 'channel_messages_fts_au')`,
        )
        .get() as { cnt?: number } | undefined
      if (Number(trigRow?.cnt ?? 0) < CHANNEL_MESSAGES_FTS_TRIGGERS.length) {
        db.exec(CHANNEL_MESSAGES_FTS_TRIGGERS_SQL)
      }
      return true
    }
    db.exec(`
      DROP TRIGGER IF EXISTS channel_messages_fts_ai;
      DROP TRIGGER IF EXISTS channel_messages_fts_ad;
      DROP TRIGGER IF EXISTS channel_messages_fts_au;
      DROP TABLE IF EXISTS channel_messages_fts;
      CREATE VIRTUAL TABLE channel_messages_fts USING fts5(
        text,
        attachments_json,
        content='channel_messages',
        content_rowid='rowid',
        tokenize='trigram'
      );
      ${CHANNEL_MESSAGES_FTS_TRIGGERS_SQL}
      INSERT INTO channel_messages_fts(rowid, text, attachments_json)
      SELECT rowid, text, attachments_json FROM channel_messages;
    `)
    return true
  } catch {
    /* FTS5 unavailable in custom SQLite build */
    return false
  }
}

/** 旧库可能缺失、需按需 ALTER 补齐的聊天列（table, column, ddl）。 */
const CHANNEL_SCHEMA_PATCH_COLUMNS: ReadonlyArray<readonly [string, string, string]> = [
  ['channels', 'kind', `TEXT NOT NULL DEFAULT 'channel'`],
  ['channels', 'dm_key', `TEXT NOT NULL DEFAULT ''`],
  ['channels', 'config_json', `TEXT NOT NULL DEFAULT '{}'`],
  ['channel_members', 'context_mode', `TEXT NOT NULL DEFAULT 'summary'`],
  ['channel_members', 'last_read_seq', `INTEGER NOT NULL DEFAULT 0`],
  ['channel_members', 'muted', `INTEGER NOT NULL DEFAULT 0`],
  ['channel_members', 'pinned', `INTEGER NOT NULL DEFAULT 0`],
  ['channel_members', 'hidden_at', `INTEGER NOT NULL DEFAULT 0`],
  ['channel_messages', 'attachments_json', `TEXT NOT NULL DEFAULT '[]'`],
  ['channel_messages', 'thread_root_id', `TEXT NOT NULL DEFAULT ''`],
  ['channel_messages', 'pinned_at', `INTEGER NOT NULL DEFAULT 0`],
  ['channel_messages', 'pinned_by', `TEXT NOT NULL DEFAULT ''`],
  ['channel_messages', 'edited_at', `INTEGER NOT NULL DEFAULT 0`],
  ['channel_messages', 'deleted_at', `INTEGER NOT NULL DEFAULT 0`],
]

/**
 * 已确认聊天 schema 就绪的底层连接 → 确认时的 `PRAGMA schema_version`（按 `unwrapSqliteHandle` 解包后的原始句柄记忆）。
 * 同一物理连接会被 `openPooledSqlite` / `wrapPreparedStmtCache` 包成多个代理，按原始句柄去重才能真正命中；
 * 任何 DDL（含外部 DROP / 重建旧表）都会递增 schema_version，从而自动触发重新校验。
 * PostgreSQL 适配层不支持 schema_version，记为 -1（仅按连接记忆）。
 */
const ensuredChannelsSchemaDbs = new WeakMap<DatabaseSync, number>()

function sqliteSchemaVersion(db: DatabaseSync): number | null {
  try {
    const row = db.prepare('PRAGMA schema_version').get() as { schema_version?: number } | undefined
    const v = Number(row?.schema_version)
    return Number.isFinite(v) ? v : null
  } catch {
    return null
  }
}

function isInsideTransaction(raw: DatabaseSync): boolean {
  try {
    return Boolean((raw as unknown as { isTransaction?: boolean }).isTransaction)
  } catch {
    return false
  }
}

/** 测试 / 外部 DROP 聊天表后可显式清除记忆，令下一次 `ensureChannelsSchema` 重新校验。 */
export function invalidateChannelsSchemaCache(db: DatabaseSync) {
  ensuredChannelsSchemaDbs.delete(db)
  ensuredChannelsSchemaDbs.delete(unwrapSqliteHandle(db))
}

function ensureChannelsSchemaLegacy(db: DatabaseSync) {
  db.exec(CREATE_CHANNELS_SQL)
  const addColumnIfMissing = (table: string, col: string, ddl: string) => {
    if (!hasTable(db, table)) return
    if (tableColumnNames(db, table).includes(col)) return
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`)
  }
  for (const [table, col, ddl] of CHANNEL_SCHEMA_PATCH_COLUMNS) addColumnIfMissing(table, col, ddl)
  db.exec(CHANNEL_SCHEMA_LATE_INDEX_SQL)
}

/**
 * 幂等确保聊天相关表、新增列与索引就绪（先建表、再补齐旧库缺失列、最后建依赖新列的索引）。
 *
 * 性能：按原始连接记忆（schema 未变时仅 1 次 `PRAGMA schema_version`）；首次校验仅 1 次 `sqlite_master` + 每张需补列的表 1 次
 * `PRAGMA table_info`，全部就绪时不执行任何 DDL（避免请求路径上的 14x sqlite_master / 15x PRAGMA 风暴）。
 */
export function ensureChannelsSchema(db: DatabaseSync) {
  const raw = unwrapSqliteHandle(db)
  const pg = isPostgresHandle(db)
  const memo = ensuredChannelsSchemaDbs.get(raw)
  if (memo !== undefined) {
    if (pg || memo < 0) return
    if (sqliteSchemaVersion(db) === memo) return
  }

  if (pg) {
    ensureChannelsSchemaLegacy(db)
    if (!isInsideTransaction(raw)) ensuredChannelsSchemaDbs.set(raw, -1)
    return
  }

  const masterRows = db
    .prepare(`SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger') AND name NOT LIKE 'sqlite_%'`)
    .all() as Array<{ type: string; name: string; sql?: string | null }>
  const tables = new Set<string>()
  const indexes = new Set<string>()
  const triggers = new Set<string>()
  let ftsSql = ''
  for (const row of masterRows) {
    if (row.type === 'table') {
      tables.add(row.name)
      if (row.name === 'channel_messages_fts') ftsSql = String(row.sql ?? '')
    } else if (row.type === 'index') {
      indexes.add(row.name)
    } else if (row.type === 'trigger') {
      triggers.add(row.name)
    }
  }

  const missingBase =
    CHANNEL_SCHEMA_TABLES.some((name) => !tables.has(name)) ||
    CHANNEL_SCHEMA_BASE_INDEXES.some((name) => !indexes.has(name))
  if (missingBase) db.exec(CREATE_CHANNELS_SQL)

  // 仅对建表前已存在的旧表读取一次列信息（新建表已含全部列，无需 PRAGMA）。
  const columnsByTable = new Map<string, Set<string>>()
  for (const [table, col, ddl] of CHANNEL_SCHEMA_PATCH_COLUMNS) {
    if (!tables.has(table)) continue
    let cols = columnsByTable.get(table)
    if (!cols) {
      cols = new Set(tableColumnNames(db, table))
      columnsByTable.set(table, cols)
    }
    if (cols.has(col)) continue
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`)
    cols.add(col)
  }

  if (CHANNEL_SCHEMA_LATE_INDEXES.some((name) => !indexes.has(name))) {
    db.exec(CHANNEL_SCHEMA_LATE_INDEX_SQL)
  }

  if (isValidChannelMessagesFtsSql(ftsSql)) {
    if (CHANNEL_MESSAGES_FTS_TRIGGERS.some((name) => !triggers.has(name))) {
      try {
        db.exec(CHANNEL_MESSAGES_FTS_TRIGGERS_SQL)
      } catch {
        /* FTS5 unavailable in custom SQLite build */
      }
    }
  } else {
    try {
      db.exec(`
        DROP TRIGGER IF EXISTS channel_messages_fts_ai;
        DROP TRIGGER IF EXISTS channel_messages_fts_ad;
        DROP TRIGGER IF EXISTS channel_messages_fts_au;
        DROP TABLE IF EXISTS channel_messages_fts;
        CREATE VIRTUAL TABLE channel_messages_fts USING fts5(
          text,
          attachments_json,
          content='channel_messages',
          content_rowid='rowid',
          tokenize='trigram'
        );
        ${CHANNEL_MESSAGES_FTS_TRIGGERS_SQL}
      `)
      if (tables.has('channel_messages')) {
        db.exec(`
          INSERT INTO channel_messages_fts(rowid, text, attachments_json)
          SELECT rowid, text, attachments_json FROM channel_messages;
        `)
      }
    } catch {
      /* FTS5 unavailable in custom SQLite build */
    }
  }

  // 位于外层迁移事务内时不记忆：事务回滚后 DDL 会丢失，下次需重新校验。
  if (!isInsideTransaction(raw)) {
    const version = sqliteSchemaVersion(db)
    if (version !== null) ensuredChannelsSchemaDbs.set(raw, version)
  }
}

/** 幂等补齐多用户并发场景高频查询所需二级索引。 */
export function ensureConcurrencyPerfIndexes(db: DatabaseSync) {
  if (hasTable(db, 'attachments')) {
    const cols = tableColumnNames(db, 'attachments')
    if (cols.includes('storage')) {
      db.exec(`CREATE INDEX IF NOT EXISTS attachments_storage ON attachments(storage);`)
    }
  }
  if (hasTable(db, 'access_requests')) {
    db.exec(`CREATE INDEX IF NOT EXISTS access_requests_workspace_status ON access_requests(workspace_id, status, created_at DESC);`)
  }
  if (hasTable(db, 'resource_policies')) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS resource_policies_lookup ON resource_policies(collection, record_id);
      CREATE INDEX IF NOT EXISTS resource_policies_parent_record ON resource_policies(workspace_id, parent_record_id);
      CREATE INDEX IF NOT EXISTS resource_policies_owner ON resource_policies(workspace_id, owner_account_id);
    `)
  }
  if (hasTable(db, 'resource_activations')) {
    db.exec(`CREATE INDEX IF NOT EXISTS resource_activations_account ON resource_activations(workspace_id, resource_kind, account_id);`)
  }
  if (hasTable(db, 'content_refs')) {
    db.exec(`CREATE INDEX IF NOT EXISTS content_refs_name ON content_refs(name);`)
  }
  if (hasTable(db, 'block_refs')) {
    db.exec(`CREATE INDEX IF NOT EXISTS block_refs_name ON block_refs(name);`)
  }
  if (hasTable(db, 'tag_attr_index')) {
    db.exec(`CREATE INDEX IF NOT EXISTS tag_attr_index_record ON tag_attr_index(collection, record_id);`)
  }
  if (hasTable(db, 'record_meta')) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS record_meta_deleted_at ON record_meta(deleted_at DESC) WHERE deleted_at > 0;
      CREATE INDEX IF NOT EXISTS record_meta_deleted_cover ON record_meta(collection, deleted_at, record_id);
      CREATE INDEX IF NOT EXISTS record_meta_deleted_lookup ON record_meta(collection, record_id) WHERE deleted_at IS NOT NULL;
    `)
  }
  if (hasTable(db, 'editor_content')) {
    db.exec(`CREATE INDEX IF NOT EXISTS editor_content_col_updated ON editor_content(collection, updated_at);`)
  }
  if (hasTable(db, 'page_block_cover')) {
    db.exec(`CREATE INDEX IF NOT EXISTS page_block_cover_updated ON page_block_cover(page_updated_at);`)
  }
  if (hasTable(db, 'shares')) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS shares_record_lookup ON shares(kind, collection, record_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS shares_workspace_creator ON shares(workspace_id, created_by);
    `)
  }
  if (hasTable(db, 'record_grants')) {
    db.exec(`CREATE INDEX IF NOT EXISTS record_grants_ws_col_subj ON record_grants(workspace_id, collection, subject_type);`)
  }
}

/** 幂等补齐 `shares` 新增列及 6 列租户隔离唯一索引 `shares_target`。 */
export function ensureSharesSchema(db: DatabaseSync) {
  if (!hasTable(db, 'shares')) return
  const cols = new Set(tableColumnNames(db, 'shares'))
  if (!cols.has('share_plugins')) db.exec('ALTER TABLE shares ADD COLUMN share_plugins INTEGER NOT NULL DEFAULT 0')
  if (!cols.has('allow_copy')) db.exec('ALTER TABLE shares ADD COLUMN allow_copy INTEGER NOT NULL DEFAULT 1')
  if (!cols.has('workspace_id')) db.exec(`ALTER TABLE shares ADD COLUMN workspace_id TEXT NOT NULL DEFAULT ''`)
  if (!cols.has('created_by')) db.exec(`ALTER TABLE shares ADD COLUMN created_by TEXT NOT NULL DEFAULT ''`)
  if (!cols.has('rule_id')) db.exec(`ALTER TABLE shares ADD COLUMN rule_id TEXT NOT NULL DEFAULT ''`)
  if (!isPostgresHandle(db)) {
    const idxCols = (db.prepare(`PRAGMA index_info('shares_target')`).all() as Array<{ name: string }>).map(
      (col) => col.name,
    )
    const idxNames = new Set(idxCols)
    if (idxNames.size === 0 || !idxNames.has('workspace_id') || !idxNames.has('rule_id')) {
      db.exec('DROP INDEX IF EXISTS shares_target')
      db.exec(
        'CREATE UNIQUE INDEX IF NOT EXISTS shares_target ON shares(workspace_id, kind, collection, view_id, record_id, rule_id)',
      )
    }
  }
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

function applyLatestSchemaPatches(db: DatabaseSync) {
  rebuildPageBlockCollectionKeys(db)
  dropLegacyEditorColumns(db)
  ensurePagesPerfIndexes(db)
  ensureSharesSchema(db)
  ensureChannelsSchema(db)
  ensureConcurrencyPerfIndexes(db)
  ensureEditorBlockStorageSchema(db)
}

const ensuredAssetSchemaDbs = new WeakSet<DatabaseSync>()
const REQUIRED_ASSET_TABLES = ['attachments', 'banner_gallery', 'block_refs', 'content_refs', 'record_banners'] as const

export function markBiuAssetSchemaReady(db: DatabaseSync) {
  ensuredAssetSchemaDbs.add(db)
  const raw = unwrapSqliteHandle(db)
  if (raw !== db) ensuredAssetSchemaDbs.add(raw)
}

function isBiuAssetSchemaReady(db: DatabaseSync): boolean {
  if (ensuredAssetSchemaDbs.has(db)) return true
  const raw = unwrapSqliteHandle(db)
  return raw !== db && ensuredAssetSchemaDbs.has(raw)
}

export function hasRequiredAssetTables(db: DatabaseSync): boolean {
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('attachments', 'banner_gallery', 'block_refs', 'content_refs', 'record_banners')`,
    )
    .all() as Array<{ name: string }>
  return rows.length === REQUIRED_ASSET_TABLES.length
}

export function createLatestSchema(db: DatabaseSync) {
  db.exec(CREATE_LATEST_SQL)
  applyLatestSchemaPatches(db)
  markBiuAssetSchemaReady(db)
}

export function tableNames(db: DatabaseSync) {
  return (
    db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as Array<{
      name: string
    }>
  ).map((row) => row.name)
}

export function tableColumnNames(db: DatabaseSync, table: string) {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name)
}

/** Shared tables used by assets. Prefer migrateBiu(); kept for adopt paths that only need refs. */
export function ensureBiuAssetSchema(db: DatabaseSync) {
  if (isBiuAssetSchemaReady(db)) return
  if (!hasRequiredAssetTables(db)) {
    db.exec(CREATE_LATEST_SQL)
  }
  try {
    const cols = tableColumnNames(db, 'attachments')
    if (cols.length > 0 && !cols.includes('storage')) {
      db.exec(`ALTER TABLE attachments ADD COLUMN storage TEXT NOT NULL DEFAULT 'hash'`)
    }
    db.exec(`CREATE INDEX IF NOT EXISTS attachments_storage ON attachments(storage)`)
    const legacy = db
      .prepare(`SELECT 1 AS ok FROM attachments WHERE storage IN ('cas', '', 'doc') LIMIT 1`)
      .get() as { ok?: number } | undefined
    if (legacy) {
      db.exec(`UPDATE attachments SET storage = 'hash' WHERE storage IN ('cas', '')`)
      db.exec(`UPDATE attachments SET storage = 'name' WHERE storage = 'doc'`)
    }
    markBiuAssetSchemaReady(db)
  } catch {
    /* dummy sqlite */
  }
}
