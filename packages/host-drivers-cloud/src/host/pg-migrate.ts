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

function unquotePgSchemaName(qSchema: string): string {
  const s = String(qSchema ?? '').trim() || 'public'
  if (s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/""/g, '"')
  }
  return s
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
  {
    version: 9,
    name: 'rename_agent_session_id_columns',
    buildSql: (qSchema) => {
      const schemaLit = `'${unquotePgSchemaName(qSchema).replace(/'/g, "''")}'`
      return `
DO $$
DECLARE
  tbl TEXT;
  rec RECORD;
  jb JSONB;
  sender_jb JSONB;
  rewritten JSONB;
  has_temp_fn BOOLEAN := FALSE;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['events', 'content_turns', 'page_revisions', 'session_execution_leases'] LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = ${schemaLit} AND table_name = tbl AND column_name = 'session_id'
    ) AND NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = ${schemaLit} AND table_name = tbl AND column_name = 'agent_id'
    ) THEN
      BEGIN
        EXECUTE format('ALTER TABLE %I.%I RENAME COLUMN session_id TO agent_id', ${schemaLit}, tbl);
      EXCEPTION
        WHEN undefined_column OR duplicate_column THEN NULL;
      END;
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = ${schemaLit} AND table_name = 'events'
  ) THEN
    EXECUTE format('DROP INDEX IF EXISTS %I.events_session_seq', ${schemaLit});
    EXECUTE format('DROP INDEX IF EXISTS %I.events_session_ts', ${schemaLit});
    EXECUTE format('DROP INDEX IF EXISTS %I.events_type_session_ts', ${schemaLit});
    EXECUTE format('CREATE INDEX IF NOT EXISTS events_agent_seq ON %I.events(agent_id, seq)', ${schemaLit});
    EXECUTE format('CREATE INDEX IF NOT EXISTS events_agent_ts ON %I.events(agent_id, ts)', ${schemaLit});
    EXECUTE format('CREATE INDEX IF NOT EXISTS events_type_agent_ts ON %I.events(type, agent_id, ts DESC)', ${schemaLit});
    FOR rec IN EXECUTE format(
      'SELECT agent_id, seq, event_json FROM %I.events WHERE type = ''user/message'' AND event_json LIKE ''%%"sessionId"%%''',
      ${schemaLit}
    ) LOOP
      BEGIN
        jb := rec.event_json::jsonb;
        IF jsonb_typeof(jb) = 'object' AND jsonb_typeof(jb -> 'sender') = 'object' AND (jb -> 'sender') ? 'sessionId' THEN
          sender_jb := jb -> 'sender';
          IF sender_jb ? 'agentId' THEN
            sender_jb := sender_jb - 'sessionId';
          ELSE
            sender_jb := (sender_jb - 'sessionId') || jsonb_build_object('agentId', sender_jb -> 'sessionId');
          END IF;
          EXECUTE format('UPDATE %I.events SET event_json = $1 WHERE agent_id = $2 AND seq = $3', ${schemaLit})
            USING jsonb_set(jb, '{sender}', sender_jb)::text, rec.agent_id, rec.seq;
        END IF;
      EXCEPTION
        WHEN invalid_text_representation THEN
          NULL;
      END;
    END LOOP;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = ${schemaLit} AND table_name = 'content_turns'
  ) THEN
    EXECUTE format('DROP INDEX IF EXISTS %I.idx_content_turns_session', ${schemaLit});
    EXECUTE format('CREATE INDEX IF NOT EXISTS idx_content_turns_agent ON %I.content_turns(agent_id, created_at DESC)', ${schemaLit});
  END IF;

  BEGIN
    CREATE OR REPLACE FUNCTION pg_temp._biu_v9_rewrite_person_json(val jsonb, strict_person boolean)
    RETURNS jsonb LANGUAGE sql IMMUTABLE AS $fn$
      SELECT CASE
        WHEN jsonb_typeof(val) = 'array' THEN
          COALESCE(
            (SELECT jsonb_agg(pg_temp._biu_v9_rewrite_person_json(elem, strict_person)) FROM jsonb_array_elements(val) AS elem),
            '[]'::jsonb
          )
        WHEN jsonb_typeof(val) = 'object' THEN
          (
            SELECT COALESCE(
              jsonb_object_agg(
                CASE
                  WHEN k = 'sessionId'
                    AND jsonb_typeof(val -> 'sessionId') = 'string'
                    AND (
                      strict_person
                      OR (val ->> 'kind') IN ('agent', 'user', 'system')
                      OR (jsonb_typeof(val -> 'name') = 'string' AND (val ? 'mascot' OR val ? 'accountId'))
                    )
                  THEN 'agentId'
                  ELSE k
                END,
                pg_temp._biu_v9_rewrite_person_json(v, false)
              ),
              '{}'::jsonb
            )
            FROM jsonb_each(val) AS kv(k, v)
            WHERE NOT (
              k = 'sessionId'
              AND val ? 'agentId'
              AND jsonb_typeof(val -> 'sessionId') = 'string'
              AND (
                strict_person
                OR (val ->> 'kind') IN ('agent', 'user', 'system')
                OR (jsonb_typeof(val -> 'name') = 'string' AND (val ? 'mascot' OR val ? 'accountId'))
              )
            )
          )
        ELSE val
      END
    $fn$;
    has_temp_fn := TRUE;
  EXCEPTION
    WHEN insufficient_privilege THEN
      has_temp_fn := FALSE;
  END;

  IF has_temp_fn THEN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = ${schemaLit} AND table_name = 'record_meta') THEN
      FOR rec IN EXECUTE format(
        'SELECT ctid, created_by_json, updated_by_json FROM %I.record_meta WHERE created_by_json LIKE ''%%"sessionId"%%'' OR updated_by_json LIKE ''%%"sessionId"%%''',
        ${schemaLit}
      ) LOOP
        IF rec.created_by_json IS NOT NULL AND rec.created_by_json LIKE '%"sessionId"%' THEN
          BEGIN
            jb := rec.created_by_json::jsonb;
            rewritten := pg_temp._biu_v9_rewrite_person_json(jb, true);
            IF rewritten IS DISTINCT FROM jb THEN
              EXECUTE format('UPDATE %I.record_meta SET created_by_json = $1 WHERE ctid = $2', ${schemaLit}) USING rewritten::text, rec.ctid;
            END IF;
          EXCEPTION WHEN invalid_text_representation THEN NULL;
          END;
        END IF;
        IF rec.updated_by_json IS NOT NULL AND rec.updated_by_json LIKE '%"sessionId"%' THEN
          BEGIN
            jb := rec.updated_by_json::jsonb;
            rewritten := pg_temp._biu_v9_rewrite_person_json(jb, true);
            IF rewritten IS DISTINCT FROM jb THEN
              EXECUTE format('UPDATE %I.record_meta SET updated_by_json = $1 WHERE ctid = $2', ${schemaLit}) USING rewritten::text, rec.ctid;
            END IF;
          EXCEPTION WHEN invalid_text_representation THEN NULL;
          END;
        END IF;
      END LOOP;
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = ${schemaLit} AND table_name = 'tasks') THEN
      FOR rec IN EXECUTE format(
        'SELECT ctid, creator_json, assignee_json FROM %I.tasks WHERE creator_json LIKE ''%%"sessionId"%%'' OR assignee_json LIKE ''%%"sessionId"%%''',
        ${schemaLit}
      ) LOOP
        IF rec.creator_json IS NOT NULL AND rec.creator_json LIKE '%"sessionId"%' THEN
          BEGIN
            jb := rec.creator_json::jsonb;
            rewritten := pg_temp._biu_v9_rewrite_person_json(jb, true);
            IF rewritten IS DISTINCT FROM jb THEN
              EXECUTE format('UPDATE %I.tasks SET creator_json = $1 WHERE ctid = $2', ${schemaLit}) USING rewritten::text, rec.ctid;
            END IF;
          EXCEPTION WHEN invalid_text_representation THEN NULL;
          END;
        END IF;
        IF rec.assignee_json IS NOT NULL AND rec.assignee_json LIKE '%"sessionId"%' THEN
          BEGIN
            jb := rec.assignee_json::jsonb;
            rewritten := pg_temp._biu_v9_rewrite_person_json(jb, true);
            IF rewritten IS DISTINCT FROM jb THEN
              EXECUTE format('UPDATE %I.tasks SET assignee_json = $1 WHERE ctid = $2', ${schemaLit}) USING rewritten::text, rec.ctid;
            END IF;
          EXCEPTION WHEN invalid_text_representation THEN NULL;
          END;
        END IF;
      END LOOP;
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = ${schemaLit} AND table_name = 'tag_record_values') THEN
      FOR rec IN EXECUTE format(
        'SELECT ctid, tag_json FROM %I.tag_record_values WHERE tag_json LIKE ''%%"sessionId"%%''',
        ${schemaLit}
      ) LOOP
        BEGIN
          jb := rec.tag_json::jsonb;
          rewritten := pg_temp._biu_v9_rewrite_person_json(jb, false);
          IF rewritten IS DISTINCT FROM jb THEN
            EXECUTE format('UPDATE %I.tag_record_values SET tag_json = $1 WHERE ctid = $2', ${schemaLit}) USING rewritten::text, rec.ctid;
          END IF;
        EXCEPTION WHEN invalid_text_representation THEN NULL;
        END;
      END LOOP;
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = ${schemaLit} AND table_name = 'tag_attr_index') THEN
      FOR rec IN EXECUTE format(
        'SELECT ctid, val_text FROM %I.tag_attr_index WHERE val_text LIKE ''%%"sessionId"%%''',
        ${schemaLit}
      ) LOOP
        BEGIN
          jb := rec.val_text::jsonb;
          rewritten := pg_temp._biu_v9_rewrite_person_json(jb, false);
          IF rewritten IS DISTINCT FROM jb THEN
            EXECUTE format('UPDATE %I.tag_attr_index SET val_text = $1 WHERE ctid = $2', ${schemaLit}) USING rewritten::text, rec.ctid;
          END IF;
        EXCEPTION WHEN invalid_text_representation THEN NULL;
        END;
      END LOOP;
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = ${schemaLit} AND table_name = 'page_revisions') THEN
      FOR rec IN EXECUTE format(
        'SELECT ctid, fields_json, changes_json FROM %I.page_revisions WHERE fields_json LIKE ''%%"sessionId"%%'' OR changes_json LIKE ''%%"sessionId"%%''',
        ${schemaLit}
      ) LOOP
        IF rec.fields_json IS NOT NULL AND rec.fields_json LIKE '%"sessionId"%' THEN
          BEGIN
            jb := rec.fields_json::jsonb;
            rewritten := pg_temp._biu_v9_rewrite_person_json(jb, false);
            IF rewritten IS DISTINCT FROM jb THEN
              EXECUTE format('UPDATE %I.page_revisions SET fields_json = $1 WHERE ctid = $2', ${schemaLit}) USING rewritten::text, rec.ctid;
            END IF;
          EXCEPTION WHEN invalid_text_representation THEN NULL;
          END;
        END IF;
        IF rec.changes_json IS NOT NULL AND rec.changes_json LIKE '%"sessionId"%' THEN
          BEGIN
            jb := rec.changes_json::jsonb;
            rewritten := pg_temp._biu_v9_rewrite_person_json(jb, false);
            IF rewritten IS DISTINCT FROM jb THEN
              EXECUTE format('UPDATE %I.page_revisions SET changes_json = $1 WHERE ctid = $2', ${schemaLit}) USING rewritten::text, rec.ctid;
            END IF;
          EXCEPTION WHEN invalid_text_representation THEN NULL;
          END;
        END IF;
      END LOOP;
    END IF;
  END IF;
END $$;
`.trim()
    },
  },
  {
    version: 10,
    name: 'agent_read_cursors_table',
    buildSql: (qSchema) =>
      `
CREATE TABLE IF NOT EXISTS ${qSchema}.agent_read_cursors (
  account_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  reviewed_at BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, agent_id)
);
CREATE INDEX IF NOT EXISTS agent_read_cursors_agent ON ${qSchema}.agent_read_cursors(agent_id);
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
