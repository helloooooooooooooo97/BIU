export const CREATE_COLLAB_SQL = `CREATE TABLE IF NOT EXISTS accounts (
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
