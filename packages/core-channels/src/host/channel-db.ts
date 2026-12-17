import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'

const channelMessagesFtsReady = new WeakMap<SqlDriverPort, boolean>()
const channelMessagesFtsEnsured = new WeakMap<SqlDriverPort, number>()

async function readSchemaVersionAsync(driver: SqlDriverPort): Promise<number | null> {
  try {
    const row = await driver.queryOne<{ schema_version?: number }>('PRAGMA schema_version')
    const v = Number(row?.schema_version)
    return Number.isFinite(v) ? v : null
  } catch {
    return null
  }
}

async function probeChannelMessagesFtsAsync(driver: SqlDriverPort): Promise<boolean> {
  if (driver.dialect !== 'sqlite') {
    channelMessagesFtsReady.set(driver, false)
    return false
  }
  try {
    const ftsRow = await driver.queryOne<{ sql?: string }>(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'channel_messages_fts' LIMIT 1`,
    )
    const ftsSql = String(ftsRow?.sql ?? '')
    const ready = Boolean(
      ftsRow &&
        /\btrigram\b/i.test(ftsSql) &&
        /\battachments_json\b/i.test(ftsSql) &&
        /\bcontent\s*=\s*['"]?channel_messages['"]?/i.test(ftsSql),
    )
    channelMessagesFtsReady.set(driver, ready)
    const version = await readSchemaVersionAsync(driver)
    if (version !== null) channelMessagesFtsEnsured.set(driver, version)
    return ready
  } catch {
    channelMessagesFtsReady.set(driver, false)
    return false
  }
}

/**
 * Read-only hot-path probe checking whether the SQLite driver provisioned the `channel_messages_fts`
 * trigram FTS5 virtual table (created upfront in `biu-schema.ts` / `biu-migrate.ts`).
 * Memoized per driver (zero SQL on warm calls; `search.ts` calls `invalidateChannelMessagesFtsCache`
 * on any FTS query error). Always returns `false` on PostgreSQL.
 */
export async function hasChannelMessagesFtsAsync(driver: SqlDriverPort): Promise<boolean> {
  const cached = channelMessagesFtsReady.get(driver)
  if (cached !== undefined) return cached
  return probeChannelMessagesFtsAsync(driver)
}

/**
 * Read-only schema-version-validated readiness check for `channel_messages_fts`.
 * All FTS5 virtual table + trigger DDL is owned by the SQLite driver (`biu-schema.ts` / `biu-migrate.ts`).
 */
export async function ensureChannelMessagesFtsAsync(driver: SqlDriverPort): Promise<boolean> {
  const ensuredAt = channelMessagesFtsEnsured.get(driver)
  if (ensuredAt !== undefined) {
    const cached = channelMessagesFtsReady.get(driver)
    if (cached !== undefined && (await readSchemaVersionAsync(driver)) === ensuredAt) return cached
  }
  return probeChannelMessagesFtsAsync(driver)
}

export function invalidateChannelMessagesFtsCache(driver: SqlDriverPort): void {
  channelMessagesFtsReady.delete(driver)
  channelMessagesFtsEnsured.delete(driver)
}

/**
 * Unified `SqlDriverPort` handle for `core-channels` (equal first-class SQLite + PostgreSQL).
 * Requires an injected `SqlDriverPort` (via `ctx.sqlDriver` or explicit constructor argument);
 * both `biu-schema.ts` (SQLite, including FTS5 + triggers) and `pg-schema.ts` (PostgreSQL) create
 * all channel tables upfront on driver open.
 */
export class ChannelDbHandle {
  private readonly override: boolean
  private sqlDriver: SqlDriverPort | null

  constructor(sqlDriver: SqlDriverPort | null = null, opts?: { override?: boolean }) {
    this.sqlDriver = sqlDriver
    this.override = Boolean(opts?.override && sqlDriver)
  }

  hasOverride(): boolean {
    return this.override
  }

  setSqlDriver(driver: SqlDriverPort | null) {
    if (this.override) return
    this.sqlDriver = driver
  }

  hasSqlDriver(): boolean {
    return this.sqlDriver !== null
  }

  rootDriver(): SqlDriverPort | null {
    return this.sqlDriver
  }

  private requireBaseDriver(): SqlDriverPort {
    if (!this.sqlDriver) {
      throw new Error(
        '[core-channels] SqlDriverPort is required; mount a sqlDriver service on Context or pass opts.sqlDriver.',
      )
    }
    return this.sqlDriver
  }

  driver(workspaceId?: string): SqlDriverPort {
    const base = this.requireBaseDriver()
    const wsId = String(workspaceId ?? currentRequestWorkspaceId() ?? '').trim()
    if (wsId && typeof base.forWorkspace === 'function') {
      return base.forWorkspace(wsId)
    }
    return base
  }

  /** No-op: SQLite and PostgreSQL drivers provision all channel tables, indexes, and FTS5 upfront. */
  async ensureReady(_driver: SqlDriverPort): Promise<void> {}

  dispose() {
    // SqlDriverPort lifecycle is owned by the caller / Cordis driver-sql service.
  }
}
