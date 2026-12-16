import { randomBytes, createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { dataHome } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { dataPath } from '@biu/host-storage/data-dir'
import {
  executeNativeOrFallback,
  insertOrIgnoreSql,
  placeholder,
  queryOneNativeOrFallback,
  upsertSql,
} from '@biu/host-storage/sql-portable'

export const MCP_HOST_TOKEN_STATE_KEY = 'mcp_host_token'

type McpHostConfig = {
  token: string
}

const ensuredCollabStateDrivers = new WeakSet<SqlDriverPort>()
const ensuringCollabStateDrivers = new WeakMap<SqlDriverPort, Promise<void>>()
let ephemeralCloudMcpToken = ''

async function ensureCollabStateTableAsync(sql: SqlDriverPort): Promise<void> {
  if (ensuredCollabStateDrivers.has(sql)) return
  const inflight = ensuringCollabStateDrivers.get(sql)
  if (inflight) return inflight
  const task = sql
    .execRaw(`
      CREATE TABLE IF NOT EXISTS collab_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)
    .then(() => {
      ensuredCollabStateDrivers.add(sql)
    })
    .finally(() => {
      ensuringCollabStateDrivers.delete(sql)
    })
  ensuringCollabStateDrivers.set(sql, task)
  return task
}

export function mcpHostConfigPath(cwd = dataHome()) {
  return process.env.BIU_MCP_HOST || dataPath(cwd, 'mcp-host.json')
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

export function generateMcpToken() {
  return `biu_mcp_${randomBytes(24).toString('base64url')}`
}

function readMcpHostConfig(path = mcpHostConfigPath()): McpHostConfig | null {
  if (!existsSync(path)) return null
  try {
    const raw = asRecord(JSON.parse(readFileSync(path, 'utf8')))
    const token = String(raw.token ?? '').trim()
    if (!token) return null
    return { token }
  } catch {
    return null
  }
}

function writeMcpHostConfig(config: McpHostConfig, path = mcpHostConfigPath()) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify({ token: config.token }, null, 2)}\n`)
}

/** 环境变量优先；桌面端回退读盘并写进 .biu/mcp-host.json；云端模式绝不写本地磁盘。 */
export function loadOrCreateMcpToken(path = mcpHostConfigPath()) {
  const fromEnv = String(process.env.BIU_MCP_TOKEN ?? '').trim()
  if (fromEnv) return fromEnv
  if (!getRuntimeCapabilities().allowLocalDiskState) {
    if (!ephemeralCloudMcpToken) ephemeralCloudMcpToken = generateMcpToken()
    return ephemeralCloudMcpToken
  }
  const existing = readMcpHostConfig(path)
  if (existing?.token) return existing.token
  const token = generateMcpToken()
  writeMcpHostConfig({ token }, path)
  return token
}

export function rotateMcpToken(path = mcpHostConfigPath()) {
  const token = generateMcpToken()
  if (!getRuntimeCapabilities().allowLocalDiskState) {
    ephemeralCloudMcpToken = token
    if (process.env.BIU_MCP_TOKEN) process.env.BIU_MCP_TOKEN = token
    return token
  }
  writeMcpHostConfig({ token }, path)
  if (process.env.BIU_MCP_TOKEN) process.env.BIU_MCP_TOKEN = token
  return token
}

/**
 * Distributed-safe MCP host token loader:
 * 1. `BIU_MCP_TOKEN` env var always wins.
 * 2. When `sqlDriver` is available, atomically reads/inserts `collab_state['mcp_host_token']`
 *    (`ON CONFLICT DO NOTHING` then `SELECT`) so all cloud replicas share the exact same token
 *    with zero pod-local disk writes.
 * 3. In cloud mode without `sqlDriver`, stays strictly in-memory (zero `.biu/mcp-host.json` writes).
 * 4. In desktop mode without `sqlDriver`, preserves `.biu/mcp-host.json` compatibility.
 */
export async function loadOrCreateMcpTokenAsync(
  sqlDriver?: SqlDriverPort | null,
  path = mcpHostConfigPath(),
): Promise<string> {
  const fromEnv = String(process.env.BIU_MCP_TOKEN ?? '').trim()
  if (fromEnv) return fromEnv
  if (sqlDriver) {
    await ensureCollabStateTableAsync(sqlDriver)
    const p1 = placeholder(sqlDriver.dialect, 1)
    const existing = await queryOneNativeOrFallback<{ value?: string }>(
      sqlDriver,
      `SELECT value FROM collab_state WHERE key = ${p1}`,
      [MCP_HOST_TOKEN_STATE_KEY],
    )
    const existingToken = String(existing?.value ?? '').trim()
    if (existingToken) return existingToken
    const candidate = generateMcpToken()
    await executeNativeOrFallback(
      sqlDriver,
      insertOrIgnoreSql({
        table: 'collab_state',
        columns: ['key', 'value'],
        dialect: sqlDriver.dialect,
        conflictColumns: ['key'],
      }),
      [MCP_HOST_TOKEN_STATE_KEY, candidate],
    )
    const persisted = await queryOneNativeOrFallback<{ value?: string }>(
      sqlDriver,
      `SELECT value FROM collab_state WHERE key = ${p1}`,
      [MCP_HOST_TOKEN_STATE_KEY],
    )
    return String(persisted?.value ?? '').trim() || candidate
  }
  if (!getRuntimeCapabilities().allowLocalDiskState) {
    if (!ephemeralCloudMcpToken) ephemeralCloudMcpToken = generateMcpToken()
    return ephemeralCloudMcpToken
  }
  return loadOrCreateMcpToken(path)
}

export async function rotateMcpTokenAsync(
  sqlDriver?: SqlDriverPort | null,
  path = mcpHostConfigPath(),
): Promise<string> {
  const token = generateMcpToken()
  if (sqlDriver) {
    await ensureCollabStateTableAsync(sqlDriver)
    await executeNativeOrFallback(
      sqlDriver,
      upsertSql({
        table: 'collab_state',
        columns: ['key', 'value'],
        dialect: sqlDriver.dialect,
        conflictColumns: ['key'],
      }),
      [MCP_HOST_TOKEN_STATE_KEY, token],
    )
    if (process.env.BIU_MCP_TOKEN) process.env.BIU_MCP_TOKEN = token
    return token
  }
  if (!getRuntimeCapabilities().allowLocalDiskState) {
    ephemeralCloudMcpToken = token
    if (process.env.BIU_MCP_TOKEN) process.env.BIU_MCP_TOKEN = token
    return token
  }
  return rotateMcpToken(path)
}

export function bearerToken(header: string | string[] | undefined) {
  const raw = Array.isArray(header) ? header[0] : header
  const value = String(raw ?? '').trim()
  const match = /^Bearer\s+(\S+)/i.exec(value)
  return match?.[1] ?? ''
}

export function tokensMatch(got: string, expected: string) {
  if (!got || !expected) return false
  const a = createHash('sha256').update(got).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

export function mcpClientSnippets(url: string, token: string, workspaceId?: string) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` }
  if (workspaceId) headers['x-biu-workspace-id'] = workspaceId
  return {
    cursor: { mcpServers: { biu: { url, headers } } },
    claude: { mcpServers: { biu: { url, headers } } },
    chatgpt: { url, headers },
  }
}
