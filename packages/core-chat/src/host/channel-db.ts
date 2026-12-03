import { statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  biuSqlitePath,
  currentRequestWorkspaceId,
  ensureChannelsSchema,
  maxOpenWorkspaceShards,
  openWorkspaceBiuForBase,
  scopedBiuSqlitePath,
} from '@biu/host-plugin-loader/data-dir'

const PROD_INODE_RECHECK_MS = 60_000
let savepointSeq = 0
const activeTxDepth = new WeakMap<DatabaseSync, number>()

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
  if (depth > 0) {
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
  private schemaReady = new WeakSet<DatabaseSync>()
  private cachedDbByPath = new Map<string, CachedChannelDb>()
  private disposed = false

  constructor(private dbOverride: DatabaseSync | null) {}

  hasOverride(): boolean {
    return this.dbOverride !== null
  }

  private scheduleAsyncInodeRecheck(sqlitePath: string, entry: CachedChannelDb, now: number) {
    entry.checking = true
    entry.checkedAt = now
    void stat(sqlitePath)
      .then((st) => {
        if (this.disposed || this.cachedDbByPath.get(sqlitePath) !== entry) return
        if (st.ino !== 0 && entry.ino !== 0 && st.ino !== entry.ino) {
          entry.stale = true
        }
      })
      .catch(() => {
        if (this.disposed || this.cachedDbByPath.get(sqlitePath) !== entry) return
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
      if (!isVitest && cached && !cached.stale) {
        this.cachedDbByPath.delete(sqlitePath)
        this.cachedDbByPath.set(sqlitePath, cached)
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
          this.cachedDbByPath.delete(sqlitePath)
          this.cachedDbByPath.set(sqlitePath, cached)
          cached.checkedAt = now
          conn = cached.conn
        } else {
          if (cached) {
            this.cachedDbByPath.delete(sqlitePath)
            try {
              cached.conn.close()
            } catch {
              /* ignore */
            }
          }
          const maxOpen = maxOpenWorkspaceShards()
          while (this.cachedDbByPath.size >= maxOpen) {
            const oldestKey = this.cachedDbByPath.keys().next().value
            if (!oldestKey) break
            const oldest = this.cachedDbByPath.get(oldestKey)
            this.cachedDbByPath.delete(oldestKey)
            try {
              oldest?.conn.close()
            } catch {
              /* ignore */
            }
          }
          conn = openWorkspaceBiuForBase(basePath, wsId)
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
    if (!this.schemaReady.has(conn)) {
      ensureChannelsSchema(conn)
      const cols = (conn.prepare(`PRAGMA table_info(channels)`).all() as Array<{ name: string }>).map((c) => c.name)
      if (!cols.includes('config_json')) {
        conn.exec(`ALTER TABLE channels ADD COLUMN config_json TEXT NOT NULL DEFAULT '{}'`)
      }
      conn.exec(
        `CREATE INDEX IF NOT EXISTS idx_channel_messages_ch_created ON channel_messages(channel_id, created_at DESC, seq DESC)`,
      )
      this.schemaReady.add(conn)
    }
    return conn
  }

  dispose() {
    this.disposed = true
    for (const cached of this.cachedDbByPath.values()) {
      try {
        cached.conn.close()
      } catch {
        /* ignore */
      }
    }
    this.cachedDbByPath.clear()
  }
}
