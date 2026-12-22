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
  agent_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  target_path TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_content_turns_agent ON content_turns(agent_id, created_at DESC);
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

export const CREATE_AGENT_READ_CURSORS_SQL = `
CREATE TABLE IF NOT EXISTS agent_read_cursors (
  account_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  reviewed_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, agent_id)
);
CREATE INDEX IF NOT EXISTS agent_read_cursors_agent ON agent_read_cursors(agent_id);
`
