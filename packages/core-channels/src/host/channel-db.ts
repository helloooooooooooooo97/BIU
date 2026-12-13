import { statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { LRUCache } from 'lru-cache'
import { biuSqlitePath, scopedBiuSqlitePath } from '@biu/host-storage/data-dir'
import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { ensureChannelsSchema, isPostgresHandle, unwrapSqliteHandle } from '@biu/host-storage/sqlite'
import { maxOpenWorkspaceShards, openWorkspaceBiuForBase } from '@biu/host-storage/shards'

const PROD_INODE_RECHECK_MS = 60_000
let savepointSeq = 0
const activeTxDepth = new WeakMap<DatabaseSync, number>()
/**
 * FTS5 可用性按「原始连接」记忆：同一物理连接会被连接池 / 语句缓存包成多个代理对象，
 * 以代理为键会导致每个新代理都重新查询 sqlite_master。
 */
const channelMessagesFtsReady = new WeakMap<DatabaseSync, boolean>()
/** 已完成 `ensureChannelMessagesFts` 校验的原始连接 → 校验时的 `PRAGMA schema_version`（DDL 变化后自动重新校验）。 */
const channelMessagesFtsEnsured = new WeakMap<DatabaseSync, number>()

function readSchemaVersion(db: DatabaseSync): number | null {
  try {
    const row = db.prepare('PRAGMA schema_version').get() as { schema_version?: number } | undefined
    const v = Number(row?.schema_version)
    return Number.isFinite(v) ? v : null
  } catch {
    return null
  }
}

function rawHandle(db: DatabaseSync): DatabaseSync {
  try {
    return unwrapSqliteHandle(db)
  } catch {
    return db
  }
}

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

/**
 * Idempotently ensures the external-content FTS5 trigram virtual table (`channel_messages_fts`),
 * its real-time INSERT/UPDATE/DELETE sync triggers, and one-time backfill for existing messages.
 * Returns `false` if SQLite FTS5 trigram is unavailable or the database is read-only.
 */
export function ensureChannelMessagesFts(db: DatabaseSync): boolean {
  const raw = rawHandle(db)
  if (isPostgresHandle(db)) {
    channelMessagesFtsReady.set(raw, false)
    return false
  }
  const ensuredAt = channelMessagesFtsEnsured.get(raw)
  if (ensuredAt !== undefined) {
    const cached = channelMessagesFtsReady.get(raw)
    if (cached !== undefined && readSchemaVersion(db) === ensuredAt) return cached
  }
  const ready = ensureChannelMessagesFtsUncached(db, raw)
  const version = readSchemaVersion(db)
  if (version !== null) channelMessagesFtsEnsured.set(raw, version)
  return ready
}

function ensureChannelMessagesFtsUncached(db: DatabaseSync, raw: DatabaseSync): boolean {
  try {
    const hasMessagesTable = Boolean(
      db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'channel_messages' LIMIT 1`).get(),
    )
    if (!hasMessagesTable) {
      channelMessagesFtsReady.set(raw, false)
      return false
    }

    const ftsRow = db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'channel_messages_fts' LIMIT 1`)
      .get() as { sql?: string } | undefined
    const ftsSql = String(ftsRow?.sql ?? '')
    const hasValidTrigramFts = Boolean(
      ftsRow &&
        /\btrigram\b/i.test(ftsSql) &&
        /\battachments_json\b/i.test(ftsSql) &&
        /\bcontent\s*=\s*['"]?channel_messages['"]?/i.test(ftsSql),
    )

    if (hasValidTrigramFts) {
      const trigRow = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM sqlite_master
           WHERE type = 'trigger'
             AND name IN ('channel_messages_fts_ai', 'channel_messages_fts_ad', 'channel_messages_fts_au')`,
        )
        .get() as { cnt?: number } | undefined
      if (Number(trigRow?.cnt ?? 0) < 3) {
        db.exec(CHANNEL_MESSAGES_FTS_TRIGGERS_SQL)
      }
      channelMessagesFtsReady.set(raw, true)
      return true
    }

    runInImmediateTransaction(db, () => {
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
    })
    channelMessagesFtsReady.set(raw, true)
    return true
  } catch {
    channelMessagesFtsReady.set(raw, false)
    return false
  }
}

/** Returns whether `channel_messages_fts` (trigram) is available on `db`. */
export function hasChannelMessagesFts(db: DatabaseSync): boolean {
  const raw = rawHandle(db)
  if (isPostgresHandle(db)) {
    channelMessagesFtsReady.set(raw, false)
    return false
  }
  const cached = channelMessagesFtsReady.get(raw)
  if (cached !== undefined) return cached
  try {
    const ftsRow = db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'channel_messages_fts' LIMIT 1`)
      .get() as { sql?: string } | undefined
    const ready = Boolean(ftsRow?.sql && /\btrigram\b/i.test(ftsRow.sql))
    channelMessagesFtsReady.set(raw, ready)
    return ready
  } catch {
    channelMessagesFtsReady.set(raw, false)
    return false
  }
}

/** Clears the cached FTS5 availability flag for `db` (e.g. if the virtual table was dropped externally). */
export function invalidateChannelMessagesFtsCache(db: DatabaseSync): void {
  const raw = rawHandle(db)
  channelMessagesFtsReady.delete(raw)
  channelMessagesFtsEnsured.delete(raw)
  if (raw !== db) {
    channelMessagesFtsReady.delete(db)
    channelMessagesFtsEnsured.delete(db)
  }
}

/** Runs `fn` inside a single `BEGIN IMMEDIATE ... COMMIT` transaction (or SAVEPOINT if already in a transaction). */
export function runInImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const runWithSavepoint = (): T => {
    const sp = `ch_sp_${++savepointSeq}`
    db.exec(`SAVEPOINT ${sp}`)
    try {
      const result = fn()
      db.exec(`RELEASE SAVEPOINT ${sp}`)
      return result
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
        db.exec(`RELEASE SAVEPOINT ${sp}`)
      } catch {
        /* ignore rollback failure */
      }
      throw error
    }
  }

  const depth = activeTxDepth.get(db) ?? 0
  if (depth > 0 || Boolean((db as unknown as { isTransaction?: boolean }).isTransaction)) {
    return runWithSavepoint()
  }

  let started = false
  try {
    db.exec('BEGIN IMMEDIATE')
    started = true
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (/within a transaction/i.test(msg)) {
      return runWithSavepoint()
    }
    throw error
  }

  activeTxDepth.set(db, depth + 1)
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (started) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore rollback failure */
      }
    }
    throw error
  } finally {
    const cur = activeTxDepth.get(db) ?? 1
    if (cur <= 1) activeTxDepth.delete(db)
    else activeTxDepth.set(db, cur - 1)
  }
}

type CachedChannelDb = {
  conn: DatabaseSync
  ino: number
  checkedAt: number
  checking?: boolean
  stale?: boolean
}

/** Manages SQLite connection caching (by path + inode) and one-time channel schema/index bootstrap. */
export class ChannelDbHandle {
  /** 已完成聊天 schema + 索引 + FTS 引导的原始连接（按解包后的句柄记忆，连接池重开的新代理直接命中）。 */
  private schemaReady = new WeakSet<DatabaseSync>()
  private cachedDbByPath = new LRUCache<string, CachedChannelDb>({
    max: Math.max(256, maxOpenWorkspaceShards()),
    dispose: (entry) => {
      try {
        entry.conn.close()
      } catch {
        /* ignore */
      }
    },
  })
  private disposed = false

  constructor(
    private dbOverride: DatabaseSync | null,
    private sqlDriver: SqlDriverPort | null = null,
  ) {}

  hasOverride(): boolean {
    return this.dbOverride !== null
  }

  setSqlDriver(driver: SqlDriverPort | null) {
    this.sqlDriver = driver
  }

  hasSqlDriver(): boolean {
    return this.dbOverride === null && this.sqlDriver !== null
  }

  rootDriver(): SqlDriverPort | null {
    return this.dbOverride === null ? this.sqlDriver : null
  }

  driver(workspaceId?: string): SqlDriverPort {
    if (!this.sqlDriver) {
      throw new Error('ChannelDbHandle: sqlDriver not configured')
    }
    const wsId = String(workspaceId ?? currentRequestWorkspaceId() ?? '').trim()
    if (wsId && typeof this.sqlDriver.forWorkspace === 'function') {
      return this.sqlDriver.forWorkspace(wsId)
    }
    return this.sqlDriver
  }

  private scheduleAsyncInodeRecheck(sqlitePath: string, entry: CachedChannelDb, now: number) {
    entry.checking = true
    entry.checkedAt = now
    void stat(sqlitePath)
      .then((st) => {
        if (this.disposed || this.cachedDbByPath.peek(sqlitePath) !== entry) return
        if (st.ino !== 0 && entry.ino !== 0 && st.ino !== entry.ino) {
          entry.stale = true
        }
      })
      .catch(() => {
        if (this.disposed || this.cachedDbByPath.peek(sqlitePath) !== entry) return
        entry.stale = true
      })
      .finally(() => {
        entry.checking = false
      })
  }

  db(): DatabaseSync {
    let conn: DatabaseSync
    if (this.dbOverride) {
      conn = this.dbOverride
    } else {
      const wsId = currentRequestWorkspaceId().trim()
      const basePath = biuSqlitePath()
      const sqlitePath = scopedBiuSqlitePath(wsId)
      const cached = this.cachedDbByPath.get(sqlitePath)
      const now = Date.now()
      const isVitest = Boolean(process.env.VITEST)
      if (cached && !cached.stale && cached.ino === -1) {
        conn = cached.conn
      } else if (!isVitest && cached && !cached.stale) {
        if (!cached.checking && now - cached.checkedAt >= PROD_INODE_RECHECK_MS) {
          this.scheduleAsyncInodeRecheck(sqlitePath, cached, now)
        }
        conn = cached.conn
      } else {
        let ino = 0
        try {
          ino = statSync(sqlitePath).ino
        } catch {
          ino = 0
        }
        if (cached && !cached.stale && ino !== 0 && cached.ino === ino) {
          cached.checkedAt = now
          conn = cached.conn
        } else {
          if (cached) {
            this.cachedDbByPath.delete(sqlitePath)
          }
          const maxOpen = maxOpenWorkspaceShards()
          while (this.cachedDbByPath.size >= maxOpen) {
            if (!this.cachedDbByPath.pop()) break
          }
          conn = openWorkspaceBiuForBase(basePath, wsId)
          if (isPostgresHandle(conn)) {
            this.cachedDbByPath.set(sqlitePath, { conn, ino: -1, checkedAt: now })
          } else {
            let finalIno = ino
            if (!finalIno) {
              try {
                finalIno = statSync(sqlitePath).ino
              } catch {
                finalIno = 0
              }
            }
            if (finalIno !== 0) this.cachedDbByPath.set(sqlitePath, { conn, ino: finalIno, checkedAt: now })
          }
        }
      }
    }
    const raw = rawHandle(conn)
    if (!this.schemaReady.has(raw)) {
      // ensureChannelsSchema 已负责补齐 channels.config_json 等旧库缺失列，并按原始连接 + schema_version 记忆。
      ensureChannelsSchema(conn)
      conn.exec(
        `CREATE INDEX IF NOT EXISTS idx_channel_messages_ch_created ON channel_messages(channel_id, created_at DESC, seq DESC)`,
      )
      ensureChannelMessagesFts(conn)
      this.schemaReady.add(raw)
    }
    return conn
  }

  dispose() {
    this.disposed = true
    this.cachedDbByPath.clear()
  }
}
