import { statSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { dataDir, ensureChannelsSchema, openAndMigrateBiu } from '@biu/host-plugin-loader/data-dir'

/** Manages SQLite connection caching (by path + inode) and one-time channel schema/index bootstrap. */
export class ChannelDbHandle {
  private schemaReady = new WeakSet<DatabaseSync>()
  private cachedDbByPath = new Map<string, { conn: DatabaseSync; ino: number; checkedAt: number }>()

  constructor(private dbOverride: DatabaseSync | null) {}

  hasOverride(): boolean {
    return this.dbOverride !== null
  }

  db(): DatabaseSync {
    let conn: DatabaseSync
    if (this.dbOverride) {
      conn = this.dbOverride
    } else {
      const sqlitePath = join(dataDir(), 'biu.sqlite')
      const cached = this.cachedDbByPath.get(sqlitePath)
      const now = Date.now()
      const recheckMs = process.env.VITEST ? 0 : 2000
      if (cached && recheckMs > 0 && now - cached.checkedAt < recheckMs) {
        conn = cached.conn
      } else {
        let ino = 0
        try {
          ino = statSync(sqlitePath).ino
        } catch {
          ino = 0
        }
        if (cached && ino !== 0 && cached.ino === ino) {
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
          conn = openAndMigrateBiu(sqlitePath)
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
