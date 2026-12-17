import { isPostgresHandle, unwrapSqliteHandle } from '../sqlite-pool.ts'
import { hasTable, tableColumnNames } from './introspect.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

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
