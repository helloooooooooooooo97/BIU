import type { SqlDriverPort } from '@biu/host-runtime/ports'

/**
 * Idempotent PostgreSQL DDL mirroring BIU's core relational schema.
 * Uses native PostgreSQL types (`BIGINT`, `BIGSERIAL`, `DOUBLE PRECISION`, `TEXT`, `JSONB`).
 */
export const PG_SCHEMA_DDL = `
CREATE SCHEMA IF NOT EXISTS events;

CREATE TABLE IF NOT EXISTS events.events (
  session_id TEXT NOT NULL,
  seq BIGINT NOT NULL,
  ts BIGINT NOT NULL,
  type TEXT NOT NULL,
  event_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (session_id, seq)
);
CREATE INDEX IF NOT EXISTS events_session_seq ON events.events(session_id, seq);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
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
  created_at BIGINT NOT NULL,
  avatar TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at BIGINT NOT NULL,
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
  expires_at BIGINT NOT NULL,
  max_uses INTEGER NOT NULL DEFAULT 1,
  use_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  revoked_at BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS workspace_invites_token ON workspace_invites(token_hash);
CREATE INDEX IF NOT EXISTS workspace_invites_workspace ON workspace_invites(workspace_id, created_at);

CREATE TABLE IF NOT EXISTS guest_sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL UNIQUE,
  workspace_id TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  revoked_at BIGINT,
  created_at BIGINT NOT NULL,
  last_seen_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS guest_sessions_account ON guest_sessions(account_id);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  device_name TEXT NOT NULL DEFAULT '',
  expires_at BIGINT,
  revoked_at BIGINT,
  created_at BIGINT NOT NULL,
  last_seen_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_sessions_account ON auth_sessions(account_id, revoked_at);

CREATE TABLE IF NOT EXISTS mcp_credentials (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  allowed_tools TEXT NOT NULL DEFAULT '',
  expires_at BIGINT,
  revoked_at BIGINT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS mcp_credentials_member ON mcp_credentials(account_id, workspace_id);

CREATE TABLE IF NOT EXISTS mcp_audit_log (
  id BIGSERIAL PRIMARY KEY,
  credential_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  success INTEGER NOT NULL,
  created_at BIGINT NOT NULL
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
  created_at BIGINT NOT NULL,
  PRIMARY KEY (workspace_id, collection, record_id)
);
CREATE INDEX IF NOT EXISTS resource_policies_parent
  ON resource_policies(workspace_id, parent_collection, parent_record_id);
CREATE INDEX IF NOT EXISTS resource_policies_parent_record
  ON resource_policies(workspace_id, parent_record_id);
CREATE INDEX IF NOT EXISTS resource_policies_owner
  ON resource_policies(workspace_id, owner_account_id);
CREATE INDEX IF NOT EXISTS resource_policies_lookup
  ON resource_policies(collection, record_id);

CREATE TABLE IF NOT EXISTS record_grants (
  workspace_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  role TEXT NOT NULL,
  effect TEXT NOT NULL DEFAULT 'allow',
  granted_by TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (workspace_id, collection, record_id, subject_type, subject_id)
);
CREATE INDEX IF NOT EXISTS record_grants_subject
  ON record_grants(workspace_id, subject_type, subject_id);
CREATE INDEX IF NOT EXISTS record_grants_ws_col_subj
  ON record_grants(workspace_id, collection, subject_type);

CREATE TABLE IF NOT EXISTS actor_scopes (
  workspace_id TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  issuer_id TEXT NOT NULL,
  allowed_collections TEXT,
  allowed_views TEXT,
  max_role TEXT NOT NULL DEFAULT 'editor',
  expires_at BIGINT,
  revoked_at BIGINT,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (workspace_id, actor_type, actor_id)
);
CREATE INDEX IF NOT EXISTS actor_scopes_issuer ON actor_scopes(workspace_id, issuer_id);

CREATE TABLE IF NOT EXISTS resource_activations (
  workspace_id TEXT NOT NULL,
  resource_kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  account_id TEXT NOT NULL DEFAULT '',
  agent_id TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 0,
  target_mode TEXT NOT NULL DEFAULT 'all',
  agent_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (workspace_id, resource_kind, resource_id, scope_kind, account_id, agent_id)
);
CREATE INDEX IF NOT EXISTS resource_activations_lookup
  ON resource_activations(workspace_id, resource_kind, resource_id);
CREATE INDEX IF NOT EXISTS resource_activations_agent
  ON resource_activations(workspace_id, agent_id, resource_kind);
CREATE INDEX IF NOT EXISTS resource_activations_account
  ON resource_activations(workspace_id, resource_kind, account_id);

CREATE TABLE IF NOT EXISTS workspace_permission_policies (
  workspace_id TEXT PRIMARY KEY,
  policy_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_activity_log (
  id BIGSERIAL PRIMARY KEY,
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
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_actor
  ON workspace_activity_log(workspace_id, actor_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_actor_record
  ON workspace_activity_log(workspace_id, actor_id, collection, record_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS edit_locks (
  workspace_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  PRIMARY KEY (workspace_id, collection, record_id)
);

CREATE TABLE IF NOT EXISTS presence (
  workspace_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  collection TEXT NOT NULL DEFAULT '',
  record_id TEXT NOT NULL DEFAULT '',
  seen_at BIGINT NOT NULL,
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
  connected_at BIGINT NOT NULL,
  active INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (local_account_id, origin, remote_account_id)
);
CREATE INDEX IF NOT EXISTS cloud_connections_active ON cloud_connections(local_account_id, active);

CREATE TABLE IF NOT EXISTS workspace_place (
  workspace_id TEXT PRIMARY KEY,
  place TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS workspace_place_place ON workspace_place(place);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  project_json JSONB,
  event_count INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT '',
  updated_at BIGINT NOT NULL DEFAULT 0,
  mascot_json JSONB,
  config_json JSONB
);

CREATE TABLE IF NOT EXISTS session_execution_leases (
  session_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  lease_id TEXT NOT NULL UNIQUE,
  executor_id TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS session_execution_leases_expiry ON session_execution_leases(expires_at);

CREATE TABLE IF NOT EXISTS pages (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  parent_id TEXT,
  depends_on_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  emoji TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS pages_updated_at ON pages(updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS pages_created_at ON pages(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS pages_title ON pages(lower(title), id);
CREATE INDEX IF NOT EXISTS pages_parent_id ON pages(parent_id);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'todo',
  priority TEXT NOT NULL DEFAULT 'med',
  difficulty TEXT NOT NULL DEFAULT 'med',
  assignee TEXT NOT NULL DEFAULT '',
  due_at BIGINT,
  notes TEXT NOT NULL DEFAULT '',
  sort DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  creator_json JSONB,
  assignee_json JSONB,
  assigned_at BIGINT,
  reports_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  start_at BIGINT,
  project TEXT NOT NULL DEFAULT '',
  tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  parent_id TEXT DEFAULT '',
  depends_on JSONB NOT NULL DEFAULT '[]'::jsonb,
  depth INTEGER NOT NULL DEFAULT 0,
  trigger_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  report_interval_sec INTEGER NOT NULL DEFAULT 60,
  last_report_prompt_at BIGINT,
  report_prompt_count INTEGER NOT NULL DEFAULT 0,
  tag_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  emoji TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS tasks_status_sort ON tasks(status, sort, updated_at DESC);

CREATE TABLE IF NOT EXISTS tags (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  fields_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL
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
  tag_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (collection, record_id)
);

CREATE TABLE IF NOT EXISTS tag_attr_index (
  collection TEXT NOT NULL,
  pack_id TEXT NOT NULL,
  field_key TEXT NOT NULL,
  record_id TEXT NOT NULL,
  val_text TEXT NOT NULL DEFAULT '',
  val_num DOUBLE PRECISION,
  PRIMARY KEY (collection, pack_id, field_key, record_id)
);
CREATE INDEX IF NOT EXISTS tag_attr_text ON tag_attr_index(collection, pack_id, field_key, val_text, record_id);
CREATE INDEX IF NOT EXISTS tag_attr_num ON tag_attr_index(collection, pack_id, field_key, val_num, record_id);
CREATE INDEX IF NOT EXISTS tag_attr_index_record ON tag_attr_index(collection, record_id);

CREATE TABLE IF NOT EXISTS record_meta (
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  emoji TEXT,
  tags_json JSONB,
  created_by_json JSONB,
  updated_by_json JSONB,
  deleted_at BIGINT,
  PRIMARY KEY (collection, record_id)
);
CREATE INDEX IF NOT EXISTS record_meta_deleted ON record_meta(collection, deleted_at);
CREATE INDEX IF NOT EXISTS record_meta_deleted_at ON record_meta(deleted_at DESC) WHERE deleted_at > 0;

CREATE TABLE IF NOT EXISTS editor_content (
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  updated_at BIGINT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  format TEXT NOT NULL DEFAULT 'markdown',
  doc_json TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (collection, record_id)
);
CREATE INDEX IF NOT EXISTS editor_content_record ON editor_content(collection, record_id);

CREATE TABLE IF NOT EXISTS editor_blocks (
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  block_id TEXT NOT NULL,
  parent_id TEXT NOT NULL DEFAULT '',
  rank INTEGER NOT NULL,
  type TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT '',
  plugin TEXT NOT NULL DEFAULT '',
  attrs_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  content_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  text_plain TEXT NOT NULL DEFAULT '',
  markdown TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  updated_at BIGINT NOT NULL,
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
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS editor_comments_target ON editor_comments(target_path, created_at);
CREATE INDEX IF NOT EXISTS editor_comments_thread ON editor_comments(thread_id, created_at);

CREATE TABLE IF NOT EXISTS page_revisions (
  id BIGSERIAL PRIMARY KEY,
  record_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  op TEXT NOT NULL DEFAULT 'fields',
  actor_kind TEXT NOT NULL DEFAULT 'user',
  actor_id TEXT NOT NULL DEFAULT '',
  actor_name TEXT NOT NULL DEFAULT '',
  session_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  doc_json TEXT NOT NULL DEFAULT '',
  fields_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  changes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  added_lines INTEGER NOT NULL DEFAULT 0,
  removed_lines INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS page_revisions_record_version ON page_revisions(record_id, version DESC);
CREATE INDEX IF NOT EXISTS page_revisions_record_updated ON page_revisions(record_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS page_block_index (
  collection TEXT NOT NULL,
  page_id TEXT NOT NULL,
  block_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  plugin TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  page_title TEXT NOT NULL DEFAULT '',
  data_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  page_created_at BIGINT NOT NULL DEFAULT 0,
  page_updated_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (collection, page_id, block_id)
);
CREATE INDEX IF NOT EXISTS page_block_index_page ON page_block_index(collection, page_id);

CREATE TABLE IF NOT EXISTS page_block_cover (
  collection TEXT NOT NULL,
  page_id TEXT NOT NULL,
  page_updated_at BIGINT NOT NULL,
  PRIMARY KEY (collection, page_id)
);

CREATE TABLE IF NOT EXISTS page_block_index_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS attachments (
  name TEXT PRIMARY KEY,
  etag TEXT NOT NULL,
  mime TEXT NOT NULL,
  bytes BIGINT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'asset',
  storage TEXT NOT NULL DEFAULT 'hash',
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS attachments_storage ON attachments(storage);

CREATE TABLE IF NOT EXISTS content_refs (
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (collection, record_id, name, source)
);
CREATE INDEX IF NOT EXISTS content_refs_record ON content_refs(collection, record_id);
CREATE INDEX IF NOT EXISTS content_refs_name ON content_refs(name);

CREATE TABLE IF NOT EXISTS block_refs (
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  block_id TEXT NOT NULL,
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (collection, record_id, block_id, name, source)
);
CREATE INDEX IF NOT EXISTS block_refs_record ON block_refs(collection, record_id);
CREATE INDEX IF NOT EXISTS block_refs_block ON block_refs(collection, record_id, block_id);
CREATE INDEX IF NOT EXISTS block_refs_name ON block_refs(name);

CREATE TABLE IF NOT EXISTS gc_candidates (
  name TEXT PRIMARY KEY,
  first_seen BIGINT NOT NULL,
  last_seen BIGINT NOT NULL
);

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
  created_at BIGINT NOT NULL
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
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS shares_target ON shares(kind, collection, view_id, record_id, rule_id);
CREATE INDEX IF NOT EXISTS shares_record_lookup ON shares(kind, collection, record_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS shares_workspace_creator ON shares(workspace_id, created_by);

CREATE TABLE IF NOT EXISTS saved_views (
  workspace_id TEXT NOT NULL DEFAULT '',
  collection TEXT NOT NULL,
  view_id TEXT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at BIGINT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (workspace_id, collection, view_id)
);

CREATE TABLE IF NOT EXISTS record_views (
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  views_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  prop_views_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  layouts_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  PRIMARY KEY (collection, record_id)
);

CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'channel',
  dm_key TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT '',
  access_mode TEXT NOT NULL DEFAULT 'private',
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS channels_workspace_updated ON channels(workspace_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS channels_dm_key ON channels(workspace_id, dm_key);

CREATE TABLE IF NOT EXISTS channel_members (
  channel_id TEXT NOT NULL,
  member_type TEXT NOT NULL,
  member_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  context_mode TEXT NOT NULL DEFAULT 'summary',
  last_read_seq BIGINT NOT NULL DEFAULT 0,
  muted INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  hidden_at BIGINT NOT NULL DEFAULT 0,
  added_by TEXT NOT NULL DEFAULT '',
  added_at BIGINT NOT NULL,
  PRIMARY KEY (channel_id, member_type, member_id)
);
CREATE INDEX IF NOT EXISTS channel_members_lookup ON channel_members(member_type, member_id, channel_id);

CREATE TABLE IF NOT EXISTS channel_messages (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  seq BIGINT NOT NULL,
  sender_type TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  reply_to_id TEXT NOT NULL DEFAULT '',
  thread_root_id TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  mentions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  attachments_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  trace_id TEXT NOT NULL DEFAULT '',
  ephemeral_to TEXT NOT NULL DEFAULT '',
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  pinned_at BIGINT NOT NULL DEFAULT 0,
  pinned_by TEXT NOT NULL DEFAULT '',
  edited_at BIGINT NOT NULL DEFAULT 0,
  deleted_at BIGINT NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS channel_messages_channel_seq ON channel_messages(channel_id, seq);
CREATE INDEX IF NOT EXISTS channel_messages_ephemeral ON channel_messages(channel_id, ephemeral_to, seq);
CREATE INDEX IF NOT EXISTS channel_messages_thread ON channel_messages(channel_id, thread_root_id, seq);

CREATE TABLE IF NOT EXISTS channel_message_reactions (
  channel_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (message_id, account_id, emoji)
);
CREATE INDEX IF NOT EXISTS channel_reactions_channel ON channel_message_reactions(channel_id, message_id);

CREATE TABLE IF NOT EXISTS channel_saved_messages (
  account_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (account_id, message_id)
);
CREATE INDEX IF NOT EXISTS channel_saved_account ON channel_saved_messages(account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS channel_thread_follows (
  channel_id TEXT NOT NULL,
  root_message_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'follow',
  updated_at BIGINT NOT NULL,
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
  events_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  error TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  finished_at BIGINT NOT NULL DEFAULT 0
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
  last_used_at BIGINT NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS channel_webhooks_channel ON channel_webhooks(channel_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS channel_webhooks_token ON channel_webhooks(token);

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
  handled_at BIGINT,
  decision_note TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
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

CREATE TABLE IF NOT EXISTS notices (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL DEFAULT '',
  workspace_id TEXT NOT NULL DEFAULT '',
  source_key TEXT NOT NULL DEFAULT '',
  read INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_notices_account_created ON notices(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notices_source ON notices(source_key, workspace_id);
CREATE INDEX IF NOT EXISTS idx_notices_workspace ON notices(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS content_turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  target_path TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_content_turns_session ON content_turns(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_content_turns_path ON content_turns(target_path, created_at DESC);

CREATE TABLE IF NOT EXISTS content_mentions (
  source_collection TEXT NOT NULL,
  source_id TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  occurrence INTEGER NOT NULL DEFAULT 0,
  block_id TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  updated_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (source_collection, source_id, target_kind, target_id, occurrence)
);
CREATE INDEX IF NOT EXISTS content_mentions_target ON content_mentions(target_kind, target_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS content_mentions_source ON content_mentions(source_collection, source_id);

CREATE TABLE IF NOT EXISTS plugin_assignments (
  workspace_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  plugin_version TEXT NOT NULL DEFAULT '',
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (workspace_id, plugin_id, subject_type, subject_id)
);
CREATE INDEX IF NOT EXISTS plugin_assignments_subject
  ON plugin_assignments(workspace_id, subject_type, subject_id);
CREATE INDEX IF NOT EXISTS plugin_assignments_plugin
  ON plugin_assignments(workspace_id, plugin_id);

CREATE TABLE IF NOT EXISTS plugin_workspace_config (
  workspace_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by TEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (workspace_id, plugin_id)
);

CREATE TABLE IF NOT EXISTS plugin_account_config (
  workspace_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (workspace_id, plugin_id, account_id)
);
CREATE INDEX IF NOT EXISTS plugin_account_config_account
  ON plugin_account_config(account_id, workspace_id);

CREATE TABLE IF NOT EXISTS plugin_user_installs (
  workspace_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  version_hash TEXT NOT NULL,
  version_label TEXT NOT NULL DEFAULT '',
  manifest_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  enabled INTEGER NOT NULL DEFAULT 1,
  installed_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (workspace_id, account_id, plugin_id)
);
CREATE INDEX IF NOT EXISTS plugin_user_installs_plugin ON plugin_user_installs(plugin_id, version_hash);
CREATE INDEX IF NOT EXISTS plugin_user_installs_account ON plugin_user_installs(account_id, workspace_id);

CREATE TABLE IF NOT EXISTS plugin_takedowns (
  plugin_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT '',
  by_account_id TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL
);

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
  manifest_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at BIGINT NOT NULL,
  reviewed_at BIGINT NOT NULL DEFAULT 0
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
  manifest_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  approved_by TEXT NOT NULL DEFAULT '',
  approved_at BIGINT NOT NULL,
  PRIMARY KEY (plugin_id, version_hash)
);
CREATE INDEX IF NOT EXISTS plugin_public_releases_plugin
  ON plugin_public_releases(plugin_id, approved_at DESC);
`.trim()

/**
 * Ensures BIU's PostgreSQL schema and indexes exist idempotently.
 */
export async function ensurePostgresSchema(driver: Pick<SqlDriverPort, 'execRaw'>): Promise<void> {
  await driver.execRaw(PG_SCHEMA_DDL)
}
