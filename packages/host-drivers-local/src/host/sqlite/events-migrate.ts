import { getSchemaVersion, isEmptyDatabase, setSchemaVersion } from './sqlite-open.ts'
import { openPooledSqlite } from './sqlite-pool.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

export const LATEST_EVENTS_SCHEMA = 4

const CREATE_EVENTS_SQL = `
CREATE TABLE IF NOT EXISTS events (
  agent_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  event_json TEXT NOT NULL,
  PRIMARY KEY (agent_id, seq)
);
CREATE INDEX IF NOT EXISTS events_agent_seq ON events(agent_id, seq);
CREATE INDEX IF NOT EXISTS events_agent_ts ON events(agent_id, ts);
CREATE INDEX IF NOT EXISTS events_type_agent_ts ON events(type, agent_id, ts DESC);
CREATE TABLE IF NOT EXISTS prompt_blobs (
  sha256 TEXT PRIMARY KEY,
  content TEXT NOT NULL
);
`

export function migrateEvents(db: DatabaseSync, opts?: { schema?: string; target?: number }) {
  const schema = opts?.schema
  const target = opts?.target ?? LATEST_EVENTS_SCHEMA
  const from = getSchemaVersion(db, schema)
  if (from > target) throw new Error(`events schema v${from} 比代码 v${target} 新，请升级程序`)
  if (from === target) return
  if (!schema && isEmptyDatabase(db) && from === 0 && target === LATEST_EVENTS_SCHEMA) {
    db.exec(CREATE_EVENTS_SQL)
    setSchemaVersion(db, target)
    return
  }
  const prefix = schema ? `${schema}.` : ''
  if (from < 1 && target >= 1) {
    db.exec(`CREATE TABLE IF NOT EXISTS ${prefix}events (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      ts INTEGER NOT NULL,
      type TEXT NOT NULL,
      event_json TEXT NOT NULL,
      PRIMARY KEY (session_id, seq)
    )`)
    setSchemaVersion(db, 1, schema)
  }
  if (from < 2 && target >= 2) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS ${prefix}events_session_seq ON events(session_id, seq);
      CREATE INDEX IF NOT EXISTS ${prefix}events_session_ts ON events(session_id, ts);
      CREATE INDEX IF NOT EXISTS ${prefix}events_type_session_ts ON events(type, session_id, ts DESC);
    `)
    setSchemaVersion(db, 2, schema)
  }
  if (from < 3 && target >= 3) {
    const cols = (db.prepare(`PRAGMA ${prefix}table_info(events)`).all() as Array<{ name: string }>).map(
      (col) => col.name,
    )
    if (cols.includes('session_id') && !cols.includes('agent_id')) {
      db.exec(`ALTER TABLE ${prefix}events RENAME COLUMN session_id TO agent_id`)
    }
    db.exec(`
      DROP INDEX IF EXISTS ${prefix}events_session_seq;
      DROP INDEX IF EXISTS ${prefix}events_session_ts;
      DROP INDEX IF EXISTS ${prefix}events_type_session_ts;
      CREATE INDEX IF NOT EXISTS ${prefix}events_agent_seq ON events(agent_id, seq);
      CREATE INDEX IF NOT EXISTS ${prefix}events_agent_ts ON events(agent_id, ts);
      CREATE INDEX IF NOT EXISTS ${prefix}events_type_agent_ts ON events(type, agent_id, ts DESC);
    `)
    const legacyRows = db
      .prepare(
        `SELECT agent_id, seq, event_json FROM ${prefix}events WHERE type = 'user/message' AND event_json LIKE '%"sessionId"%'`,
      )
      .all() as Array<{ agent_id: string; seq: number; event_json: string }>
    if (legacyRows.length > 0) {
      const updateStmt = db.prepare(`UPDATE ${prefix}events SET event_json = ? WHERE agent_id = ? AND seq = ?`)
      for (const row of legacyRows) {
        try {
          const ev = JSON.parse(row.event_json) as Record<string, unknown>
          if (
            ev &&
            typeof ev === 'object' &&
            !Array.isArray(ev) &&
            ev.sender &&
            typeof ev.sender === 'object' &&
            !Array.isArray(ev.sender)
          ) {
            const sender = ev.sender as Record<string, unknown>
            if ('sessionId' in sender) {
              if (sender.agentId === undefined && typeof sender.sessionId === 'string') {
                sender.agentId = sender.sessionId
              }
              delete sender.sessionId
              updateStmt.run(JSON.stringify(ev), row.agent_id, row.seq)
            }
          }
        } catch {
          /* skip malformed json */
        }
      }
    }
    setSchemaVersion(db, 3, schema)
  }
  if (from < 4 && target >= 4) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${prefix}prompt_blobs (
        sha256 TEXT PRIMARY KEY,
        content TEXT NOT NULL
      );
    `)
    setSchemaVersion(db, 4, schema)
  }
}

export function openAndMigrateEvents(path: string) {
  return openPooledSqlite(path, { foreignKeys: false, checkpointOnOpen: true }, (db) => {
    migrateEvents(db)
  })
}
