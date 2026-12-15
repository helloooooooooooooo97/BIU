import { quotePgIdentifier } from './pg-schema.ts'

export const PG_SCHEMA_VERSION_KEY = 'pg_schema_version'

export interface PgQueryResultLike {
  rows: Array<Record<string, unknown>>
  rowCount?: number | null
}

export interface PgQueryable {
  query(sql: string, params?: unknown[]): Promise<PgQueryResultLike>
}

export interface PgMigration {
  readonly version: number
  readonly name: string
  /** Build schema-qualified, idempotent PostgreSQL DDL for `qSchema` (already quoted/safe). */
  readonly buildSql: (qSchema: string) => string
}

export interface EnsurePgMigrationsResult {
  schema: string
  fromVersion: number
  toVersion: number
  appliedVersions: number[]
}

function formatSchemaPrefix(schema: string): string {
  const trimmed = String(schema ?? '').trim() || 'public'
  return trimmed === 'public' ? 'public' : quotePgIdentifier(trimmed)
}

/**
 * Ordered, idempotent incremental migrations for PostgreSQL core / workspace schemas.
 * Every statement is schema-qualified and safe to re-run under concurrent startup so
 * existing PostgreSQL databases upgrade seamlessly without manual intervention.
 */
export const PG_CORE_MIGRATIONS: readonly PgMigration[] = [
  {
    version: 1,
    name: 'agents_activity_timestamps',
    buildSql: (qSchema) =>
      `
ALTER TABLE ${qSchema}.agents ADD COLUMN IF NOT EXISTS last_message_at BIGINT NOT NULL DEFAULT 0;
ALTER TABLE ${qSchema}.agents ADD COLUMN IF NOT EXISTS first_event_at BIGINT NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS agents_last_message_at ON ${qSchema}.agents(last_message_at DESC, updated_at DESC);
`.trim(),
  },
  {
    version: 2,
    name: 'page_revisions_encodings',
    buildSql: (qSchema) =>
      `
ALTER TABLE ${qSchema}.page_revisions ADD COLUMN IF NOT EXISTS body_encoding TEXT NOT NULL DEFAULT 'full';
ALTER TABLE ${qSchema}.page_revisions ADD COLUMN IF NOT EXISTS doc_encoding TEXT NOT NULL DEFAULT 'full';
`.trim(),
  },
  {
    version: 3,
    name: 'record_meta_sort_order',
    buildSql: (qSchema) => `ALTER TABLE ${qSchema}.record_meta ADD COLUMN IF NOT EXISTS sort_order TEXT;`,
  },
  {
    version: 4,
    name: 'editor_yjs_tables',
    buildSql: (qSchema) =>
      `
CREATE TABLE IF NOT EXISTS ${qSchema}.editor_yjs_snapshots (
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  snapshot_blob BYTEA NOT NULL,
  head_seq BIGINT NOT NULL DEFAULT 0,
  compacted_seq BIGINT NOT NULL DEFAULT 0,
  projected_seq BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (collection, record_id),
  CHECK (compacted_seq >= 0 AND compacted_seq <= head_seq),
  CHECK (projected_seq >= 0 AND projected_seq <= head_seq)
);
CREATE TABLE IF NOT EXISTS ${qSchema}.editor_yjs_updates (
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  doc_seq BIGINT NOT NULL,
  origin TEXT NOT NULL DEFAULT '',
  update_blob BYTEA NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (collection, record_id, doc_seq)
);
`.trim(),
  },
  {
    version: 5,
    name: 'mcp_servers_tables',
    buildSql: (qSchema) =>
      `
CREATE TABLE IF NOT EXISTS ${qSchema}.mcp_servers (
  workspace_id TEXT NOT NULL,
  server_id TEXT NOT NULL,
  config_json TEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (workspace_id, server_id)
);
CREATE INDEX IF NOT EXISTS mcp_servers_workspace ON ${qSchema}.mcp_servers(workspace_id, server_id);
CREATE TABLE IF NOT EXISTS ${qSchema}.mcp_user_enabled (
  workspace_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  server_id TEXT NOT NULL,
  enabled BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (workspace_id, account_id, server_id)
);
CREATE INDEX IF NOT EXISTS mcp_user_enabled_account ON ${qSchema}.mcp_user_enabled(workspace_id, account_id);
`.trim(),
  },
  {
    version: 6,
    name: 'pg_trgm_search_indexes',
    buildSql: (qSchema) =>
      `
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public;
EXCEPTION
  WHEN insufficient_privilege OR undefined_file OR feature_not_supported OR duplicate_object OR unique_violation THEN
    NULL;
END $$;
DO $$
DECLARE
  prev_search_path TEXT;
  trgm_nsp TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    SELECT n.nspname INTO trgm_nsp
    FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'pg_trgm';
    prev_search_path := current_setting('search_path');
    PERFORM set_config(
      'search_path',
      CASE WHEN prev_search_path = '' THEN quote_ident(trgm_nsp) ELSE quote_ident(trgm_nsp) || ', ' || prev_search_path END,
      true
    );
    CREATE INDEX IF NOT EXISTS pages_title_trgm_idx ON ${qSchema}.pages USING GIN (lower(title) gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS editor_content_body_trgm_idx ON ${qSchema}.editor_content USING GIN (lower(body) gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS channel_messages_text_trgm_idx ON ${qSchema}.channel_messages USING GIN (lower(text) gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS channel_messages_attachments_trgm_idx ON ${qSchema}.channel_messages USING GIN (lower(attachments_json) gin_trgm_ops);
    PERFORM set_config('search_path', prev_search_path, true);
  END IF;
END $$;
`.trim(),
  },
  {
    version: 7,
    name: 'tag_attr_btree_prefix_indexes',
    buildSql: (qSchema) =>
      `
DROP INDEX IF EXISTS ${qSchema}.tag_attr_text;
DROP INDEX IF EXISTS ${qSchema}.tag_attr_pack_field_val;
CREATE INDEX IF NOT EXISTS tag_attr_text ON ${qSchema}.tag_attr_index(collection, pack_id, field_key, left(val_text, 256), record_id);
CREATE INDEX IF NOT EXISTS tag_attr_pack_field_val ON ${qSchema}.tag_attr_index(pack_id, field_key, left(val_text, 256));
`.trim(),
  },
  {
    version: 8,
    name: 'account_chat_configs_table',
    buildSql: (qSchema) =>
      `
CREATE TABLE IF NOT EXISTS ${qSchema}.account_chat_configs (
  account_id TEXT PRIMARY KEY,
  config_json TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);
`.trim(),
  },
] as const

export const LATEST_PG_SCHEMA_VERSION = PG_CORE_MIGRATIONS[PG_CORE_MIGRATIONS.length - 1]!.version

export function assertPgMigrationLog(
  migrations: ReadonlyArray<{ version: number; name?: string }> = PG_CORE_MIGRATIONS,
): void {
  const seen = new Set<number>()
  let prev = 0
  for (const item of migrations) {
    if (!Number.isInteger(item.version) || item.version <= 0) {
      throw new Error(`Invalid PostgreSQL migration version: ${String(item.version)}`)
    }
    if (seen.has(item.version)) {
      throw new Error(`Duplicate PostgreSQL migration version: ${item.version}`)
    }
    if (item.version <= prev) {
      throw new Error(`PostgreSQL migration versions must be strictly increasing (${prev} -> ${item.version})`)
    }
    seen.add(item.version)
    prev = item.version
  }
}

function isUndefinedTableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: unknown; message?: unknown }
  return e.code === '42P01' || /relation .*biu_schema_meta.* does not exist/i.test(String(e.message ?? ''))
}

export async function getPgSchemaVersion(queryable: PgQueryable, schema = 'public'): Promise<number> {
  const qSchema = formatSchemaPrefix(schema)
  const res = await queryable.query(`SELECT value FROM ${qSchema}.biu_schema_meta WHERE key = $1`, [
    PG_SCHEMA_VERSION_KEY,
  ])
  const parsed = Number.parseInt(String(res.rows?.[0]?.value ?? ''), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

export async function setPgSchemaVersion(
  queryable: PgQueryable,
  version: number,
  schema = 'public',
): Promise<void> {
  const safeVer = Number.isInteger(version) && version >= 0 ? version : 0
  const qSchema = formatSchemaPrefix(schema)
  await queryable.query(
    `INSERT INTO ${qSchema}.biu_schema_meta (key, value)
     VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE
     SET value = CASE
       WHEN ${qSchema}.biu_schema_meta.value ~ '^[0-9]+$'
         AND ${qSchema}.biu_schema_meta.value::bigint > EXCLUDED.value::bigint
       THEN ${qSchema}.biu_schema_meta.value
       ELSE EXCLUDED.value
     END`,
    [PG_SCHEMA_VERSION_KEY, String(safeVer)],
  )
}

/**
 * Runs all pending versioned PostgreSQL core migrations on `schema` up to `targetVersion`
 * and records progress in `<schema>.biu_schema_meta` (`key = 'pg_schema_version'`).
 */
export async function ensurePgCoreMigrations(
  queryable: PgQueryable,
  schema = 'public',
  targetVersion = LATEST_PG_SCHEMA_VERSION,
): Promise<EnsurePgMigrationsResult> {
  assertPgMigrationLog(PG_CORE_MIGRATIONS)
  const normalizedSchema = String(schema ?? '').trim() || 'public'
  const qSchema = formatSchemaPrefix(normalizedSchema)

  let fromVersion: number
  try {
    fromVersion = await getPgSchemaVersion(queryable, normalizedSchema)
  } catch (err) {
    if (!isUndefinedTableError(err)) throw err
    await queryable.query(
      `CREATE TABLE IF NOT EXISTS ${qSchema}.biu_schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    )
    fromVersion = 0
  }

  if (fromVersion >= targetVersion) {
    return {
      schema: normalizedSchema,
      fromVersion,
      toVersion: fromVersion,
      appliedVersions: [],
    }
  }

  const appliedVersions: number[] = []
  let currentVersion = fromVersion
  for (const migration of PG_CORE_MIGRATIONS) {
    if (migration.version <= currentVersion) continue
    if (migration.version > targetVersion) break
    await queryable.query(migration.buildSql(qSchema))
    await setPgSchemaVersion(queryable, migration.version, normalizedSchema)
    appliedVersions.push(migration.version)
    currentVersion = migration.version
  }

  return {
    schema: normalizedSchema,
    fromVersion,
    toVersion: currentVersion,
    appliedVersions,
  }
}
