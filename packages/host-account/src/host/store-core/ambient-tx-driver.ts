import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import { superAdminEmail, superAdminPassword } from '@biu/host-runtime/env'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { hashPasswordAsync, id } from '../store-types.ts'

/**
 * Wraps a `SqlDriverPort` so that any queries/writes/nested transactions executed
 * within an active `transaction()` async context reuse the live `SqlTx` instead of
 * re-entering `SqliteAsyncDriver`'s exclusive queue (avoiding self-deadlock) or
 * checking out a second PostgreSQL pool connection.
 */
export function wrapAmbientTxDriver(rawSql: SqlDriverPort): SqlDriverPort {
  const txStorage = new AsyncLocalStorage<{ tx: SqlTx; active: boolean }>()
  const activeTx = (): SqlTx | null => {
    const entry = txStorage.getStore()
    return entry?.active ? entry.tx : null
  }
  const wrapped: SqlDriverPort = {
    get driver() {
      return rawSql.driver
    },
    get dialect() {
      return rawSql.dialect
    },
    get isDistributed() {
      return rawSql.isDistributed
    },
    query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      const tx = activeTx()
      return tx ? tx.query<T>(sql, params) : rawSql.query<T>(sql, params)
    },
    queryOne<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      const tx = activeTx()
      return tx ? tx.queryOne<T>(sql, params) : rawSql.queryOne<T>(sql, params)
    },
    execute(sql: string, params?: readonly unknown[]) {
      const tx = activeTx()
      return tx ? tx.execute(sql, params) : rawSql.execute(sql, params)
    },
    execRaw(sql: string) {
      const tx = activeTx()
      return tx ? tx.execRaw(sql) : rawSql.execRaw(sql)
    },
    async transaction<T>(fn: (tx: SqlTx) => Promise<T>): Promise<T> {
      const existing = activeTx()
      if (existing) return fn(existing)
      return rawSql.transaction(async (tx) => {
        const entry = { tx, active: true }
        try {
          return await txStorage.run(entry, () => fn(tx))
        } finally {
          entry.active = false
        }
      })
    },
    forWorkspace(workspaceId: string) {
      const ws = rawSql.forWorkspace(workspaceId)
      return ws === rawSql ? wrapped : ws
    },
    forEvents(workspaceId?: string) {
      return rawSql.forEvents(workspaceId)
    },
    hasWorkspace(workspaceId: string) {
      return rawSql.hasWorkspace(workspaceId)
    },
    dropWorkspace(workspaceId: string) {
      return rawSql.dropWorkspace(workspaceId)
    },
    ...(rawSql.queryBatch
      ? {
          queryBatch: (queries) => {
            const tx = activeTx()
            if (!tx) return rawSql.queryBatch!(queries)
            return Promise.all(
              queries.map((q) => (q.single ? tx.queryOne(q.sql, q.params) : tx.query(q.sql, q.params))),
            )
          },
        }
      : {}),
    ...(rawSql.executeBatch
      ? {
          executeBatch: (statements) => {
            const tx = activeTx()
            if (!tx) return rawSql.executeBatch!(statements)
            return (async () => {
              const out = []
              for (const stmt of statements) out.push(await tx.execute(stmt.sql, stmt.params))
              return out
            })()
          },
        }
      : {}),
    queryNative<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      const tx = activeTx()
      if (tx) return tx.queryNative ? tx.queryNative<T>(sql, params) : tx.query<T>(sql, params)
      return rawSql.queryNative ? rawSql.queryNative<T>(sql, params) : rawSql.query<T>(sql, params)
    },
    queryOneNative<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      const tx = activeTx()
      if (tx) return tx.queryOneNative ? tx.queryOneNative<T>(sql, params) : tx.queryOne<T>(sql, params)
      return rawSql.queryOneNative ? rawSql.queryOneNative<T>(sql, params) : rawSql.queryOne<T>(sql, params)
    },
    executeNative(sql: string, params?: readonly unknown[]) {
      const tx = activeTx()
      if (tx) return tx.executeNative ? tx.executeNative(sql, params) : tx.execute(sql, params)
      return rawSql.executeNative ? rawSql.executeNative(sql, params) : rawSql.execute(sql, params)
    },
    healthCheck() {
      return rawSql.healthCheck()
    },
    close() {
      return rawSql.close()
    },
  }
  return wrapped
}

export async function ensureBuiltInRootAsync(sql: SqlDriverPort, now = Date.now()): Promise<boolean> {
  if (!getRuntimeCapabilities().isCloudMode) return false
  const email = superAdminEmail()
  const existing = await sql.queryOne<{ id?: string }>(
    `SELECT id FROM accounts WHERE lower(email) = ? LIMIT 1`,
    [email],
  )
  const reserved = 'acc_super'
  const accountId =
    existing?.id ??
    ((await sql.queryOne<{ ok?: number }>(`SELECT 1 AS ok FROM accounts WHERE id = ?`, [reserved]))
      ? id('acc')
      : reserved)
  const name = email.split('@')[0] || 'BIU'
  const passwordHash = existing ? '' : await hashPasswordAsync(superAdminPassword())
  return sql.transaction(async (tx) => {
    if (!existing) {
      await tx.execute(
        `INSERT INTO accounts
          (id, name, token, password_hash, created_at, email, active_workspace_id, must_change_password)
         VALUES (?, ?, ?, ?, ?, ?, '', 0)
         ON CONFLICT(id) DO NOTHING`,
        [accountId, name, randomBytes(24).toString('hex'), passwordHash, now, email],
      )
    } else {
      await tx.execute('UPDATE accounts SET must_change_password = 0 WHERE id = ?', [accountId])
    }
    return !existing
  })
}

export async function ensureReadyTablesAndRootAsync(sql: SqlDriverPort, isPostgres: boolean): Promise<void> {
  if (!isPostgres) {
    await sql.execRaw(`
      CREATE TABLE IF NOT EXISTS workspace_permission_policies (
        workspace_id TEXT PRIMARY KEY,
        policy_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspace_activity_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        via TEXT NOT NULL DEFAULT 'user',
        category TEXT NOT NULL,
        action TEXT NOT NULL,
        collection TEXT NOT NULL DEFAULT '',
        record_id TEXT NOT NULL DEFAULT '',
        record_title TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        count INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_activity_actor
        ON workspace_activity_log(workspace_id, actor_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_activity_actor_record
        ON workspace_activity_log(workspace_id, actor_id, collection, record_id, updated_at DESC);
    `)
    try {
      const wsCols = (await sql.query<{ name: string }>('PRAGMA table_info(workspaces)')).map((c) => c.name)
      if (wsCols.length > 0 && !wsCols.includes('avatar')) {
        await sql.execRaw(`ALTER TABLE workspaces ADD COLUMN avatar TEXT NOT NULL DEFAULT ''`)
      }
    } catch {
      /* ignore if workspaces table is not yet present */
    }
  }
  await ensureBuiltInRootAsync(sql)
}
