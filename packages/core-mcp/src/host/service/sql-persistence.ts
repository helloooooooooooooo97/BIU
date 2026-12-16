import {
  bigIntTypeSql,
  bindSql,
  executeNativeOrFallback,
  queryNativeOrFallback,
  upsertSql,
} from '@biu/host-storage/sql-portable'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { normalizeServerConfig, type McpServerConfig } from '../config.ts'
import type { PersistedConfigMutation, UserEnabledScope } from './types-and-constants.ts'

const ensuredMcpSqlDrivers = new WeakSet<SqlDriverPort>()
const ensuringMcpSqlDrivers = new WeakMap<SqlDriverPort, Promise<void>>()

export async function ensureMcpSqlTablesAsync(sql: SqlDriverPort): Promise<void> {
  if (ensuredMcpSqlDrivers.has(sql)) return
  const inflight = ensuringMcpSqlDrivers.get(sql)
  if (inflight) return inflight
  const intType = bigIntTypeSql(sql.dialect)
  const task = sql
    .execRaw(`
      CREATE TABLE IF NOT EXISTS mcp_servers (
        workspace_id TEXT NOT NULL,
        server_id TEXT NOT NULL,
        config_json TEXT NOT NULL,
        updated_at ${intType} NOT NULL,
        PRIMARY KEY (workspace_id, server_id)
      );
      CREATE INDEX IF NOT EXISTS mcp_servers_workspace ON mcp_servers(workspace_id, server_id);

      CREATE TABLE IF NOT EXISTS mcp_user_enabled (
        workspace_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        server_id TEXT NOT NULL,
        enabled ${intType} NOT NULL DEFAULT 0,
        updated_at ${intType} NOT NULL,
        PRIMARY KEY (workspace_id, account_id, server_id)
      );
      CREATE INDEX IF NOT EXISTS mcp_user_enabled_account ON mcp_user_enabled(workspace_id, account_id);
    `)
    .then(() => {
      ensuredMcpSqlDrivers.add(sql)
    })
    .finally(() => {
      ensuringMcpSqlDrivers.delete(sql)
    })
  ensuringMcpSqlDrivers.set(sql, task)
  return task
}

export async function queryWorkspaceConfigsSqlAsync(
  sql: SqlDriverPort,
  wsId: string,
): Promise<Map<string, McpServerConfig>> {
  await ensureMcpSqlTablesAsync(sql)
  const q = bindSql(sql.dialect)`SELECT server_id, config_json FROM mcp_servers WHERE workspace_id = ${wsId} ORDER BY server_id ASC`
  const rows = await queryNativeOrFallback<{ server_id: string; config_json: string }>(sql, q.sql, q.params)
  const fresh = new Map<string, McpServerConfig>()
  for (const row of rows) {
    if (!row.server_id || row.server_id === 'echo') continue
    try {
      const parsed = JSON.parse(row.config_json) as unknown
      const cfg = normalizeServerConfig(row.server_id, parsed)
      if (cfg) fresh.set(cfg.id, cfg)
    } catch {
      /* ignore malformed row */
    }
  }
  return fresh
}

export async function queryUserEnabledSqlAsync(
  sql: SqlDriverPort,
  wsId: string,
  accountId: string,
): Promise<Map<string, boolean>> {
  await ensureMcpSqlTablesAsync(sql)
  const q = bindSql(sql.dialect)`SELECT server_id, enabled FROM mcp_user_enabled WHERE workspace_id = ${wsId} AND account_id = ${accountId}`
  const rows = await queryNativeOrFallback<{ server_id: string; enabled: number }>(sql, q.sql, q.params)
  const map = new Map<string, boolean>()
  for (const row of rows) {
    if (row.server_id) map.set(row.server_id, Number(row.enabled) !== 0)
  }
  return map
}

export async function upsertUserEnabledSqlAsync(
  sql: SqlDriverPort,
  wsId: string,
  accountId: string,
  serverId: string,
  enabled: boolean,
): Promise<void> {
  await ensureMcpSqlTablesAsync(sql)
  const now = Date.now()
  await executeNativeOrFallback(
    sql,
    upsertSql({
      table: 'mcp_user_enabled',
      columns: ['workspace_id', 'account_id', 'server_id', 'enabled', 'updated_at'],
      dialect: sql.dialect,
      conflictColumns: ['workspace_id', 'account_id', 'server_id'],
    }),
    [wsId, accountId, serverId, enabled ? 1 : 0, now],
  )
}

export async function mutateConfigsSqlTxAsync(
  sql: SqlDriverPort,
  wsId: string,
  op: PersistedConfigMutation,
  scope: UserEnabledScope | null,
): Promise<void> {
  await ensureMcpSqlTablesAsync(sql)
  const now = Date.now()
  await sql.transaction(async (tx) => {
    const q = bindSql(tx.dialect)
    if (op.deleteId) {
      const del = q`DELETE FROM mcp_servers WHERE workspace_id = ${wsId} AND server_id = ${op.deleteId}`
      await executeNativeOrFallback(tx, del.sql, del.params)
    }
    if (op.set) {
      await executeNativeOrFallback(
        tx,
        upsertSql({
          table: 'mcp_servers',
          columns: ['workspace_id', 'server_id', 'config_json', 'updated_at'],
          dialect: tx.dialect,
          conflictColumns: ['workspace_id', 'server_id'],
        }),
        [wsId, op.set.id, JSON.stringify(op.set.config), now],
      )
    }
    if (op.migrateEnabledFromId && op.set) {
      const upd = q`UPDATE mcp_user_enabled SET server_id = ${op.set.id}, updated_at = ${now}
         WHERE workspace_id = ${wsId} AND server_id = ${op.migrateEnabledFromId}`
      await executeNativeOrFallback(tx, upd.sql, upd.params)
    } else if (op.deleteId && !op.set) {
      const del = q`DELETE FROM mcp_user_enabled WHERE workspace_id = ${wsId} AND server_id = ${op.deleteId}`
      await executeNativeOrFallback(tx, del.sql, del.params)
    }
    if (op.set?.initialUserEnabled !== undefined && scope) {
      await executeNativeOrFallback(
        tx,
        upsertSql({
          table: 'mcp_user_enabled',
          columns: ['workspace_id', 'account_id', 'server_id', 'enabled', 'updated_at'],
          dialect: tx.dialect,
          conflictColumns: ['workspace_id', 'account_id', 'server_id'],
        }),
        [scope.wsId, scope.accountId, op.set.id, op.set.initialUserEnabled ? 1 : 0, now],
      )
    }
  })
}
