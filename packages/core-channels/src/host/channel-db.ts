import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { requireLocalSqliteBridge, type SqliteDbHandle } from '@biu/host-runtime/sqlite-bridge'
import { biuSqlitePath } from '@biu/host-storage/data-dir'
import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'

const channelMessagesFtsReady = new WeakMap<SqlDriverPort, boolean>()
const channelMessagesFtsEnsured = new WeakMap<SqlDriverPort, number>()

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

async function readSchemaVersionAsync(driver: SqlDriverPort): Promise<number | null> {
  try {
    const row = await driver.queryOne<{ schema_version?: number }>('PRAGMA schema_version')
    const v = Number(row?.schema_version)
    return Number.isFinite(v) ? v : null
  } catch {
    return null
  }
}

/**
 * Idempotently ensures the SQLite external-content FTS5 trigram virtual table (`channel_messages_fts`),
 * its real-time INSERT/UPDATE/DELETE sync triggers, and one-time backfill for existing messages.
 * Always returns `false` on PostgreSQL (zero DDL, zero FTS5 attempts).
 */
export async function ensureChannelMessagesFtsAsync(driver: SqlDriverPort): Promise<boolean> {
  if (driver.dialect !== 'sqlite') {
    channelMessagesFtsReady.set(driver, false)
    return false
  }
  const ensuredAt = channelMessagesFtsEnsured.get(driver)
  if (ensuredAt !== undefined) {
    const cached = channelMessagesFtsReady.get(driver)
    if (cached !== undefined && (await readSchemaVersionAsync(driver)) === ensuredAt) return cached
  }
  const ready = await ensureChannelMessagesFtsUncachedAsync(driver)
  const version = await readSchemaVersionAsync(driver)
  if (version !== null) channelMessagesFtsEnsured.set(driver, version)
  return ready
}

async function ensureChannelMessagesFtsUncachedAsync(driver: SqlDriverPort): Promise<boolean> {
  try {
    const hasMessagesTable = Boolean(
      await driver.queryOne(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'channel_messages' LIMIT 1`),
    )
    if (!hasMessagesTable) {
      channelMessagesFtsReady.set(driver, false)
      return false
    }
    const ftsRow = await driver.queryOne<{ sql?: string }>(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'channel_messages_fts' LIMIT 1`,
    )
    const ftsSql = String(ftsRow?.sql ?? '')
    const hasValidTrigramFts = Boolean(
      ftsRow &&
        /\btrigram\b/i.test(ftsSql) &&
        /\battachments_json\b/i.test(ftsSql) &&
        /\bcontent\s*=\s*['"]?channel_messages['"]?/i.test(ftsSql),
    )

    if (hasValidTrigramFts) {
      const trigRow = await driver.queryOne<{ cnt?: number }>(
        `SELECT COUNT(*) AS cnt FROM sqlite_master
         WHERE type = 'trigger'
           AND name IN ('channel_messages_fts_ai', 'channel_messages_fts_ad', 'channel_messages_fts_au')`,
      )
      if (Number(trigRow?.cnt ?? 0) < 3) {
        await driver.execRaw(CHANNEL_MESSAGES_FTS_TRIGGERS_SQL)
      }
      channelMessagesFtsReady.set(driver, true)
      return true
    }

    await driver.transaction(async (tx) => {
      await tx.execRaw(`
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
    })
    channelMessagesFtsReady.set(driver, true)
    return true
  } catch {
    channelMessagesFtsReady.set(driver, false)
    return false
  }
}

export async function hasChannelMessagesFtsAsync(driver: SqlDriverPort): Promise<boolean> {
  if (driver.dialect !== 'sqlite') {
    channelMessagesFtsReady.set(driver, false)
    return false
  }
  const cached = channelMessagesFtsReady.get(driver)
  if (cached !== undefined) return cached
  try {
    const ftsRow = await driver.queryOne<{ sql?: string }>(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'channel_messages_fts' LIMIT 1`,
    )
    const ready = Boolean(ftsRow?.sql && /\btrigram\b/i.test(ftsRow.sql))
    channelMessagesFtsReady.set(driver, ready)
    return ready
  } catch {
    channelMessagesFtsReady.set(driver, false)
    return false
  }
}

export function invalidateChannelMessagesFtsCache(driver: SqlDriverPort): void {
  channelMessagesFtsReady.delete(driver)
  channelMessagesFtsEnsured.delete(driver)
}

/**
 * Unified `SqlDriverPort` handle for `core-channels` (equal first-class SQLite + PostgreSQL).
 * Desktop tests may pass a raw `SqliteDbHandle`, which is transparently wrapped via the local SQLite bridge.
 */
export class ChannelDbHandle {
  private readonly override: boolean
  private sqlDriver: SqlDriverPort | null
  private ownsDriver = false
  private sqliteSchemaReady = new WeakSet<SqlDriverPort>()

  constructor(dbOverride: SqliteDbHandle | null, sqlDriver: SqlDriverPort | null = null) {
    if (dbOverride) {
      const bridge = requireLocalSqliteBridge('core-channels')
      bridge.ensureChannelsSchema(dbOverride)
      this.sqlDriver = bridge.createDriver({ path: ':memory:', db: dbOverride, ownsDb: false })
      this.override = true
    } else {
      this.sqlDriver = sqlDriver
      this.override = false
    }
  }

  hasOverride(): boolean {
    return this.override
  }

  setSqlDriver(driver: SqlDriverPort | null) {
    if (this.override) return
    if (this.ownsDriver && this.sqlDriver && this.sqlDriver !== driver) {
      void this.sqlDriver.close().catch(() => undefined)
      this.ownsDriver = false
    }
    this.sqlDriver = driver
  }

  hasSqlDriver(): boolean {
    return this.sqlDriver !== null
  }

  rootDriver(): SqlDriverPort | null {
    return this.ensureBaseDriver()
  }

  private ensureBaseDriver(): SqlDriverPort {
    if (!this.sqlDriver) {
      this.sqlDriver = requireLocalSqliteBridge('core-channels').createDriver({ path: biuSqlitePath() })
      this.ownsDriver = true
    }
    return this.sqlDriver
  }

  driver(workspaceId?: string): SqlDriverPort {
    const base = this.ensureBaseDriver()
    const wsId = String(workspaceId ?? currentRequestWorkspaceId() ?? '').trim()
    if (wsId && typeof base.forWorkspace === 'function') {
      return base.forWorkspace(wsId)
    }
    return base
  }

  async ensureReady(driver: SqlDriverPort): Promise<void> {
    if (driver.dialect !== 'sqlite' || this.sqliteSchemaReady.has(driver)) return
    const { createChannelsSql } = requireLocalSqliteBridge('core-channels')
    await driver.execRaw(createChannelsSql)
    await ensureChannelMessagesFtsAsync(driver)
    this.sqliteSchemaReady.add(driver)
  }

  dispose() {
    if (this.ownsDriver && this.sqlDriver) {
      void this.sqlDriver.close().catch(() => undefined)
      this.sqlDriver = null
      this.ownsDriver = false
    }
  }
}
