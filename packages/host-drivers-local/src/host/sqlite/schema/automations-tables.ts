export const CREATE_AUTOMATIONS_SQL = `
CREATE TABLE IF NOT EXISTS automations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT '',
  collection_path TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT 'personal',
  status TEXT NOT NULL DEFAULT 'enabled',
  condition_mode TEXT NOT NULL DEFAULT 'independent',
  scope_view_id TEXT NOT NULL DEFAULT '',
  trigger_type TEXT NOT NULL,
  trigger_json TEXT NOT NULL DEFAULT '{}',
  condition_json TEXT NOT NULL DEFAULT '{}',
  actions_json TEXT NOT NULL DEFAULT '[]',
  cooldown_sec INTEGER NOT NULL DEFAULT 10,
  created_by TEXT NOT NULL DEFAULT '',
  run_as_account_id TEXT NOT NULL DEFAULT '',
  last_run_at INTEGER NOT NULL DEFAULT 0,
  last_run_status TEXT NOT NULL DEFAULT '',
  consecutive_errors INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_automations_ws_col
  ON automations (workspace_id, collection_path, status);
CREATE INDEX IF NOT EXISTS idx_automations_ws_view
  ON automations (workspace_id, collection_path, scope_view_id);

CREATE TABLE IF NOT EXISTS automation_webhooks (
  id TEXT PRIMARY KEY,
  automation_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL UNIQUE,
  token_enc TEXT NOT NULL,
  auth_mode TEXT NOT NULL DEFAULT 'token_only',
  secret_enc TEXT NOT NULL DEFAULT '',
  signature_preset TEXT NOT NULL DEFAULT 'biu',
  last_used_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_automation_webhooks_auto
  ON automation_webhooks (automation_id);

CREATE TABLE IF NOT EXISTS automation_schedules (
  automation_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT '',
  cron_expr TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  next_run_at INTEGER NOT NULL,
  lease_owner TEXT NOT NULL DEFAULT '',
  lease_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_automation_schedules_due
  ON automation_schedules (next_run_at);

CREATE TABLE IF NOT EXISTS automation_runs (
  id TEXT PRIMARY KEY,
  automation_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collection_path TEXT NOT NULL,
  trigger_type TEXT NOT NULL,
  trigger_record_id TEXT NOT NULL DEFAULT '',
  trigger_payload_json TEXT NOT NULL DEFAULT '{}',
  cause_root_event_id TEXT NOT NULL DEFAULT '',
  cause_depth INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  error_message TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_automation_runs_auto_time
  ON automation_runs (automation_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_automation_runs_ws_time
  ON automation_runs (workspace_id, started_at DESC);

CREATE TABLE IF NOT EXISTS automation_step_logs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  step_index INTEGER NOT NULL,
  action_type TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  input_json TEXT NOT NULL DEFAULT '{}',
  output_json TEXT NOT NULL DEFAULT '{}',
  error_message TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_automation_step_logs_run
  ON automation_step_logs (run_id, step_index);
CREATE INDEX IF NOT EXISTS idx_automation_step_logs_retry
  ON automation_step_logs (status, next_retry_at);
`
