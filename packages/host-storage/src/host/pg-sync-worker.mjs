import { createHash } from 'node:crypto'
import { basename, resolve } from 'node:path'
import { workerData } from 'node:worker_threads'
import pg from 'pg'
import {
  parsePgSchemaTableMeta,
  parseSqliteControlCommand,
  quoteIdent,
  splitStatements,
  tokenizeSql,
  translateSql,
  unquoteIdent,
} from './pg-sql-translate.mjs'

const { Pool, TypeOverrides } = pg

const port = workerData.port
/** @type {Int32Array} */
const signal = workerData.signal
/** @type {string} */
const coreTablesDdl = workerData.coreTablesDdl
/** @type {number} */
const latestBiuSchema = Number(workerData.latestBiuSchema) || 77
/** @type {number} */
const latestEventsSchema = Number(workerData.latestEventsSchema) || 1

const PG_TYPES = new TypeOverrides()
PG_TYPES.setTypeParser(20, (val) => {
  const num = Number(val)
  return Number.isSafeInteger(num) ? num : val
})
PG_TYPES.setTypeParser(114, (val) => val)
PG_TYPES.setTypeParser(3802, (val) => val)

function buildEventsDdl(eventsSchema) {
  const qSchema = eventsSchema === 'events' ? 'events' : quoteIdent(eventsSchema)
  return `
CREATE SCHEMA IF NOT EXISTS ${qSchema};
CREATE TABLE IF NOT EXISTS ${qSchema}.biu_schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${qSchema}.workspace_shard_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${qSchema}.events (
  session_id TEXT NOT NULL,
  seq BIGINT NOT NULL,
  ts BIGINT NOT NULL,
  type TEXT NOT NULL,
  event_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (session_id, seq)
);
CREATE INDEX IF NOT EXISTS events_session_seq ON ${qSchema}.events(session_id, seq);
CREATE INDEX IF NOT EXISTS events_session_ts ON ${qSchema}.events(session_id, ts);
CREATE INDEX IF NOT EXISTS events_type_session_ts ON ${qSchema}.events(type, session_id, ts DESC);
`.trim()
}

const builtinTableMeta = parsePgSchemaTableMeta(`${buildEventsDdl('events')}\n${coreTablesDdl}`)

function pgWorkspaceSchemaName(workspaceDirOrId) {
  const trimmed = String(workspaceDirOrId ?? '').trim()
  if (!trimmed) throw new Error('workspaceId is required for PostgreSQL workspace schema')
  if (/^[a-z0-9_]{1,40}$/.test(trimmed)) {
    return trimmed.startsWith('ws_') ? trimmed : `ws_${trimmed}`
  }
  const slug =
    trimmed
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 28) || 's'
  const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 10)
  return `ws_${slug}_${hash}`
}

function resolveSchemasForPath(dbPath) {
  const raw = String(dbPath ?? '').trim()
  if (!raw || raw === ':memory:') {
    return { mainSchema: 'public', eventsSchema: 'events', isEventsOnly: false }
  }
  const normalized = resolve(raw).replace(/\\/g, '/')
  const file = basename(normalized).toLowerCase()
  const isEventsFile = file === 'events.sqlite' || file.endsWith('.events.sqlite')
  const wsMatch = /\/workspaces\/([^/]+)\/[^/]+$/.exec(normalized)
  if (wsMatch && wsMatch[1]) {
    const wsSchema = pgWorkspaceSchemaName(wsMatch[1])
    const wsEventsSchema = `${wsSchema}_events`
    if (isEventsFile) {
      return { mainSchema: wsEventsSchema, eventsSchema: wsEventsSchema, isEventsOnly: true }
    }
    return { mainSchema: wsSchema, eventsSchema: wsEventsSchema, isEventsOnly: false }
  }
  if (isEventsFile) {
    return { mainSchema: 'events', eventsSchema: 'events', isEventsOnly: true }
  }
  return { mainSchema: 'public', eventsSchema: 'events', isEventsOnly: false }
}

/** @type {Map<string, import('pg').Pool>} */
const pools = new Map()
/** @type {Set<string>} */
const ensuredSchemas = new Set()
/** @type {Map<string, { columns: string[], pkColumns: string[], hasIdColumn: boolean, hasSerialId: boolean }>} */
const dynamicTableMeta = new Map()
/** @type {Map<string, Array<Record<string, unknown>>>} */
const tableInfoCache = new Map()

let nextHandleId = 1
/**
 * @type {Map<number, {
 *   id: number,
 *   connectionString: string,
 *   dbPath: string,
 *   mainSchema: string,
 *   eventsSchema: string,
 *   isEventsOnly: boolean,
 *   attachedDbs: Map<string, { name: string, file: string, schema: string }>,
 *   client: import('pg').PoolClient | null,
 *   inExplicitTx: boolean,
 *   autoSavepointRoot: string | null,
 *   hasTempTable: boolean,
 * }>}
 */
const handles = new Map()

function getPool(connectionString) {
  let pool = pools.get(connectionString)
  if (!pool) {
    const rawMax = Number.parseInt(String(process.env.BIU_PG_POOL_MAX ?? ''), 10)
    const max = Number.isFinite(rawMax) && rawMax > 0 ? Math.max(4, rawMax) : 20
    pool = new Pool({
      connectionString,
      application_name: 'biu-sync',
      max,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      allowExitOnIdle: true,
      types: PG_TYPES,
    })
    pool.on('error', () => {
      // Idle client errors are automatically evicted by pg.Pool
    })
    pools.set(connectionString, pool)
  }
  return pool
}

async function setClientSearchPath(client, schemaName) {
  const desired = quoteIdent(schemaName)
  if (client.__biuSearchPath !== desired) {
    await client.query(`SET search_path TO ${desired}`)
    client.__biuSearchPath = desired
  }
}

async function ensureEventsSchemaReady(pool, connectionString, eventsSchema) {
  const key = `${connectionString}\0events\0${eventsSchema}`
  if (ensuredSchemas.has(key)) return
  const qSchema = eventsSchema === 'events' ? 'events' : quoteIdent(eventsSchema)
  await pool.query(buildEventsDdl(eventsSchema))
  await pool.query(
    `INSERT INTO ${qSchema}.biu_schema_meta (key, value) VALUES ('user_version', $1) ON CONFLICT (key) DO NOTHING`,
    [String(latestEventsSchema)],
  )
  ensuredSchemas.add(key)
}

async function ensureMainSchemaReady(pool, connectionString, mainSchema, eventsSchema, isEventsOnly) {
  if (isEventsOnly) {
    await ensureEventsSchemaReady(pool, connectionString, mainSchema)
    return
  }
  await ensureEventsSchemaReady(pool, connectionString, eventsSchema)
  const key = `${connectionString}\0core\0${mainSchema}`
  if (ensuredSchemas.has(key)) return
  const client = await pool.connect()
  try {
    if (mainSchema !== 'public') {
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(mainSchema)}`)
    }
    await setClientSearchPath(client, mainSchema)
    await client.query(coreTablesDdl)
    await client.query(
      `INSERT INTO ${quoteIdent(mainSchema)}.biu_schema_meta (key, value) VALUES ('user_version', $1) ON CONFLICT (key) DO NOTHING`,
      [String(latestBiuSchema)],
    )
    ensuredSchemas.add(key)
  } finally {
    client.release()
  }
}

function isInTx(handle) {
  return handle.inExplicitTx || handle.autoSavepointRoot !== null
}

function normalizeParam(val) {
  if (val === undefined) return null
  if (typeof val === 'boolean') return val ? 1 : 0
  if (typeof val === 'bigint') {
    const num = Number(val)
    return Number.isSafeInteger(num) ? num : val.toString()
  }
  if (val instanceof Uint8Array && !Buffer.isBuffer(val)) {
    return Buffer.from(val.buffer, val.byteOffset, val.byteLength)
  }
  if (val instanceof ArrayBuffer) {
    return Buffer.from(val)
  }
  return val
}

function normalizeParams(params) {
  if (!Array.isArray(params) || params.length === 0) return undefined
  const out = new Array(params.length)
  for (let i = 0; i < params.length; i++) {
    out[i] = normalizeParam(params[i])
  }
  return out
}

async function resolveTableMetaForHandle(client, handle, rawTableName) {
  const bare = unquoteIdent(rawTableName.includes('.') ? rawTableName.split('.').pop() : rawTableName).toLowerCase()
  const dynKey = `${handle.connectionString}\0${handle.mainSchema}\0${bare}`
  const dynHit = dynamicTableMeta.get(dynKey)
  if (dynHit) return dynHit
  const builtinHit = builtinTableMeta.get(bare)
  if (builtinHit) return builtinHit

  const res = await client.query(
    `SELECT
       a.attname::text AS col_name,
       pg_get_expr(ad.adbin, ad.adrelid)::text AS dflt,
       EXISTS (
         SELECT 1 FROM pg_catalog.pg_index i
         WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)
       ) AS is_pk
     FROM pg_catalog.pg_class c
     INNER JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     INNER JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = c.oid AND ad.adnum = a.attnum
     WHERE (n.nspname = $1 OR n.nspname = $2 OR n.nspname LIKE 'pg_temp%')
       AND c.relname = $3
       AND c.relkind IN ('r', 'p')
     ORDER BY CASE WHEN n.nspname LIKE 'pg_temp%' THEN 0 ELSE 1 END, a.attnum ASC`,
    [handle.mainSchema, handle.eventsSchema, bare],
  )
  if (res.rows.length === 0) return null
  const columns = []
  const pkColumns = []
  let hasIdColumn = false
  let hasSerialId = false
  for (const r of res.rows) {
    if (columns.includes(r.col_name)) continue
    columns.push(r.col_name)
    if (r.is_pk) pkColumns.push(r.col_name)
    if (r.col_name.toLowerCase() === 'id') {
      hasIdColumn = true
      if (typeof r.dflt === 'string' && /nextval\(/i.test(r.dflt)) hasSerialId = true
    }
  }
  const meta = { columns, pkColumns, hasIdColumn, hasSerialId }
  dynamicTableMeta.set(dynKey, meta)
  return meta
}

async function buildMergedTableMeta(client, handle, sql) {
  const m = /\bINSERT\s+(?:OR\s+REPLACE\s+)?INTO\s+((?:(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\.)?(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*))/i.exec(
    sql,
  )
  if (!m) return builtinTableMeta
  const rawTable = m[1]
  const bare = unquoteIdent(rawTable.includes('.') ? rawTable.split('.').pop() : rawTable).toLowerCase()
  if (builtinTableMeta.has(bare)) return builtinTableMeta
  const dyn = await resolveTableMetaForHandle(client, handle, rawTable)
  if (!dyn) return builtinTableMeta
  const merged = new Map(builtinTableMeta)
  merged.set(bare, dyn)
  return merged
}

async function runControlCommand(client, handle, rawSql) {
  const cmd = parseSqliteControlCommand(rawSql)
  if (!cmd) return null

  if (cmd.kind === 'attach') {
    const aliasKey = cmd.alias.toLowerCase()
    const resolved = resolveSchemasForPath(cmd.filePath)
    const pool = getPool(handle.connectionString)
    await ensureMainSchemaReady(
      pool,
      handle.connectionString,
      resolved.mainSchema,
      resolved.eventsSchema,
      resolved.isEventsOnly,
    )
    handle.attachedDbs.set(aliasKey, {
      name: cmd.alias,
      file: cmd.filePath,
      schema: resolved.mainSchema,
    })
    if (aliasKey === 'eventsdb') {
      handle.eventsSchema = resolved.mainSchema
    }
    return { rows: [], changes: 0, lastInsertRowid: 0 }
  }

  if (cmd.kind === 'detach') {
    const aliasKey = cmd.alias.toLowerCase()
    handle.attachedDbs.delete(aliasKey)
    return { rows: [], changes: 0, lastInsertRowid: 0 }
  }

  const schemaKey = cmd.schema.toLowerCase()
  const targetSchema =
    schemaKey === 'eventsdb'
      ? handle.eventsSchema
      : schemaKey && schemaKey !== 'main'
        ? handle.attachedDbs.get(schemaKey)?.schema ?? cmd.schema
        : handle.mainSchema

  switch (cmd.name) {
    case 'database_list': {
      const rows = [{ seq: 0, name: 'main', file: handle.dbPath }]
      let seq = 2
      for (const item of handle.attachedDbs.values()) {
        rows.push({ seq: seq++, name: item.name, file: item.file })
      }
      return { rows, changes: 0, lastInsertRowid: 0 }
    }
    case 'user_version': {
      const qSchema = quoteIdent(targetSchema)
      if (cmd.assignValue !== undefined) {
        const ver = Number.parseInt(String(cmd.assignValue), 10) || 0
        await client.query(
          `INSERT INTO ${qSchema}.biu_schema_meta (key, value) VALUES ('user_version', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [String(ver)],
        )
        return { rows: [], changes: 0, lastInsertRowid: 0 }
      }
      const res = await client.query(`SELECT value FROM ${qSchema}.biu_schema_meta WHERE key = 'user_version'`)
      const ver = Number(res.rows[0]?.value) || 0
      return { rows: [{ user_version: ver }], changes: 0, lastInsertRowid: 0 }
    }
    case 'table_info': {
      if (!cmd.arg) return { rows: [], changes: 0, lastInsertRowid: 0 }
      const cacheKey = `${handle.connectionString}\0${targetSchema}\0${cmd.arg.toLowerCase()}`
      const cachedRows = tableInfoCache.get(cacheKey)
      if (cachedRows) {
        return { rows: cachedRows, changes: 0, lastInsertRowid: 0 }
      }
      const res = await client.query(
        `SELECT
           (a.attnum - 1)::int AS cid,
           a.attname::text AS name,
           CASE
             WHEN t.typname IN ('int2', 'int4', 'int8') THEN 'INTEGER'
             WHEN t.typname IN ('float4', 'float8', 'numeric') THEN 'REAL'
             WHEN t.typname = 'bytea' THEN 'BLOB'
             ELSE 'TEXT'
           END AS type,
           CASE WHEN a.attnotnull THEN 1 ELSE 0 END AS notnull,
           pg_get_expr(ad.adbin, ad.adrelid)::text AS dflt_value,
           COALESCE(pk.pk_pos, 0)::int AS pk
         FROM pg_catalog.pg_class c
         INNER JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         INNER JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
         INNER JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
         LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = c.oid AND ad.adnum = a.attnum
         LEFT JOIN LATERAL (
           SELECT ord.pos::int AS pk_pos
           FROM pg_catalog.pg_index i,
                unnest(i.indkey) WITH ORDINALITY AS ord(attnum, pos)
           WHERE i.indrelid = c.oid AND i.indisprimary AND ord.attnum = a.attnum
           LIMIT 1
         ) pk ON TRUE
         WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'v', 'm')
         ORDER BY a.attnum ASC`,
        [targetSchema, cmd.arg],
      )
      if (res.rows.length > 0) {
        tableInfoCache.set(cacheKey, res.rows)
      }
      return { rows: res.rows, changes: 0, lastInsertRowid: 0 }
    }
    case 'index_info': {
      if (!cmd.arg) return { rows: [], changes: 0, lastInsertRowid: 0 }
      const res = await client.query(
        `SELECT
           (ord.pos - 1)::int AS seqno,
           a.attnum::int AS cid,
           a.attname::text AS name
         FROM pg_catalog.pg_class ic
         INNER JOIN pg_catalog.pg_namespace n ON n.oid = ic.relnamespace
         INNER JOIN pg_catalog.pg_index ix ON ix.indexrelid = ic.oid
         INNER JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS ord(attnum, pos) ON ord.pos <= ix.indnkeyatts
         LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = ord.attnum
         WHERE n.nspname = $1 AND ic.relname = $2
         ORDER BY ord.pos ASC`,
        [targetSchema, cmd.arg],
      )
      return { rows: res.rows, changes: 0, lastInsertRowid: 0 }
    }
    case 'journal_mode':
      return { rows: [{ journal_mode: 'wal' }], changes: 0, lastInsertRowid: 0 }
    case 'wal_checkpoint':
      return { rows: [{ busy: 0, log: 0, checkpointed: 0 }], changes: 0, lastInsertRowid: 0 }
    case 'synchronous':
      return { rows: [{ synchronous: 1 }], changes: 0, lastInsertRowid: 0 }
    case 'busy_timeout':
      return { rows: [{ timeout: 5000 }], changes: 0, lastInsertRowid: 0 }
    case 'foreign_keys':
      return { rows: [{ foreign_keys: 1 }], changes: 0, lastInsertRowid: 0 }
    default:
      return { rows: [], changes: 0, lastInsertRowid: 0 }
  }
}

async function acquireHandleClient(handle, pinClient = false) {
  if (handle.client) {
    if (!isInTx(handle)) {
      await setClientSearchPath(handle.client, handle.mainSchema)
    }
    return { client: handle.client, ephemeral: false }
  }
  const pool = getPool(handle.connectionString)
  const client = await pool.connect()
  try {
    await setClientSearchPath(client, handle.mainSchema)
  } catch (err) {
    client.release(true)
    throw err
  }
  if (pinClient) {
    handle.client = client
    return { client, ephemeral: false }
  }
  return { client, ephemeral: true }
}

function maybeReleasePinnedClient(handle, forceDestroy = false) {
  if (!handle.client) return
  if (isInTx(handle)) return
  if (handle.hasTempTable && !forceDestroy) return
  const c = handle.client
  handle.client = null
  c.release(forceDestroy)
}

function invalidateDynamicTableIfDdl(handle, codeText) {
  const m = /^\s*(?:CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE(?:\s+IF\s+NOT\s+EXISTS)?|ALTER\s+TABLE|DROP\s+TABLE(?:\s+IF\s+EXISTS)?)\s+((?:(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\.)?(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*))/i.exec(
    codeText,
  )
  if (!m) return
  const bare = unquoteIdent(m[1].includes('.') ? m[1].split('.').pop() : m[1]).toLowerCase()
  dynamicTableMeta.delete(`${handle.connectionString}\0${handle.mainSchema}\0${bare}`)
  tableInfoCache.delete(`${handle.connectionString}\0${handle.mainSchema}\0${bare}`)
  tableInfoCache.delete(`${handle.connectionString}\0${handle.eventsSchema}\0${bare}`)
}

async function executeSingleStatement(handle, stmtSql, params, mode) {
  const trimmed = stmtSql.trim().replace(/;+\s*$/, '').trim()
  if (!trimmed) {
    return { rows: [], changes: 0, lastInsertRowid: 0 }
  }

  // Transaction control statements
  if (/^BEGIN(?:\s+(?:IMMEDIATE|EXCLUSIVE|DEFERRED))?(?:\s+(?:TRANSACTION|WORK))?$/i.test(trimmed)) {
    if (isInTx(handle)) {
      throw new Error('cannot start a transaction within a transaction')
    }
    const { client } = await acquireHandleClient(handle, true)
    await client.query('BEGIN')
    handle.inExplicitTx = true
    return { rows: [], changes: 0, lastInsertRowid: 0 }
  }

  if (/^(?:COMMIT|END)(?:\s+(?:TRANSACTION|WORK))?$/i.test(trimmed)) {
    if (!handle.client || !isInTx(handle)) {
      throw new Error('cannot commit - no transaction is active')
    }
    await handle.client.query('COMMIT')
    handle.inExplicitTx = false
    handle.autoSavepointRoot = null
    maybeReleasePinnedClient(handle)
    return { rows: [], changes: 0, lastInsertRowid: 0 }
  }

  if (/^ROLLBACK(?:\s+(?:TRANSACTION|WORK))?$/i.test(trimmed)) {
    if (!handle.client || !isInTx(handle)) {
      throw new Error('cannot rollback - no transaction is active')
    }
    handle.client.__biuSearchPath = undefined
    await handle.client.query('ROLLBACK')
    handle.inExplicitTx = false
    handle.autoSavepointRoot = null
    maybeReleasePinnedClient(handle)
    return { rows: [], changes: 0, lastInsertRowid: 0 }
  }

  const spMatch = /^SAVEPOINT\s+("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)$/i.exec(trimmed)
  if (spMatch) {
    const spRaw = spMatch[1]
    const spName = unquoteIdent(spRaw).toLowerCase()
    const { client } = await acquireHandleClient(handle, true)
    if (!isInTx(handle)) {
      await client.query('BEGIN')
      try {
        await client.query(`SAVEPOINT ${spRaw}`)
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined)
        maybeReleasePinnedClient(handle)
        throw err
      }
      handle.autoSavepointRoot = spName
    } else {
      await client.query(`SAVEPOINT ${spRaw}`)
    }
    return { rows: [], changes: 0, lastInsertRowid: 0 }
  }

  const relMatch = /^RELEASE\s+(?:SAVEPOINT\s+)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)$/i.exec(trimmed)
  if (relMatch) {
    const spRaw = relMatch[1]
    const spName = unquoteIdent(spRaw).toLowerCase()
    if (!handle.client || !isInTx(handle)) {
      throw new Error(`no such savepoint: ${spRaw}`)
    }
    await handle.client.query(`RELEASE SAVEPOINT ${spRaw}`)
    if (!handle.inExplicitTx && handle.autoSavepointRoot === spName) {
      await handle.client.query('COMMIT')
      handle.autoSavepointRoot = null
      maybeReleasePinnedClient(handle)
    }
    return { rows: [], changes: 0, lastInsertRowid: 0 }
  }

  const rbToMatch = /^ROLLBACK\s+(?:TRANSACTION\s+)?TO\s+(?:SAVEPOINT\s+)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)$/i.exec(
    trimmed,
  )
  if (rbToMatch) {
    const spRaw = rbToMatch[1]
    if (!handle.client || !isInTx(handle)) {
      throw new Error(`no such savepoint: ${spRaw}`)
    }
    handle.client.__biuSearchPath = undefined
    await handle.client.query(`ROLLBACK TO SAVEPOINT ${spRaw}`)
    await setClientSearchPath(handle.client, handle.mainSchema)
    return { rows: [], changes: 0, lastInsertRowid: 0 }
  }

  const createsTempTable = /^CREATE\s+TEMP(?:ORARY)?\s+TABLE\b/i.test(trimmed)
  const isOnCommitDrop = createsTempTable && /\bON\s+COMMIT\s+DROP\b/i.test(trimmed)
  const wasPinned = handle.client !== null
  const { client, ephemeral } = await acquireHandleClient(handle, createsTempTable || isInTx(handle))
  let querySucceeded = false

  try {
    const ctrl = await runControlCommand(client, handle, trimmed)
    if (ctrl) {
      querySucceeded = true
      return ctrl
    }

    invalidateDynamicTableIfDdl(handle, trimmed)
    const tableMeta = await buildMergedTableMeta(client, handle, trimmed)
    let translated = translateSql(trimmed, {
      eventsSchema: handle.eventsSchema,
      tableMeta,
    })

    // For StatementSync.run() on INSERT without RETURNING, return id if table has an `id` column
    if (mode === 'run') {
      const insMatch = /^\s*INSERT\s+INTO\s+((?:(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\.)?(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*))/i.exec(
        translated,
      )
      if (insMatch && !/\bRETURNING\b/i.test(translated)) {
        const bare = unquoteIdent(insMatch[1].includes('.') ? insMatch[1].split('.').pop() : insMatch[1]).toLowerCase()
        const meta = tableMeta.get(bare)
        if (meta?.hasIdColumn) {
          translated = `${translated} RETURNING id`
        }
      }
    }

    const res = await client.query(translated, normalizeParams(params))
    querySucceeded = true
    if (createsTempTable && !(isOnCommitDrop && isInTx(handle))) {
      handle.hasTempTable = true
    }
    const changes = res.rowCount ?? 0
    const firstRow = res.rows?.[0]
    const rawId = firstRow?.id ?? firstRow?.rowid
    const lastInsertRowid =
      typeof rawId === 'number'
        ? rawId
        : typeof rawId === 'string' && /^-?[0-9]+$/.test(rawId)
          ? Number(rawId)
          : 0

    return {
      rows: res.rows ?? [],
      changes,
      lastInsertRowid: Number.isSafeInteger(lastInsertRowid) ? lastInsertRowid : 0,
    }
  } finally {
    if (ephemeral) {
      client.release()
    } else if (!querySucceeded && !wasPinned && !isInTx(handle) && !handle.hasTempTable) {
      maybeReleasePinnedClient(handle)
    }
  }
}

async function handleRequest(msg) {
  switch (msg.op) {
    case 'open': {
      const { connectionString, dbPath } = msg
      const pool = getPool(connectionString)
      const resolved = resolveSchemasForPath(dbPath)
      await ensureMainSchemaReady(
        pool,
        connectionString,
        resolved.mainSchema,
        resolved.eventsSchema,
        resolved.isEventsOnly,
      )
      const id = nextHandleId++
      handles.set(id, {
        id,
        connectionString,
        dbPath: String(dbPath ?? ''),
        mainSchema: resolved.mainSchema,
        eventsSchema: resolved.eventsSchema,
        isEventsOnly: resolved.isEventsOnly,
        attachedDbs: new Map(),
        client: null,
        inExplicitTx: false,
        autoSavepointRoot: null,
        hasTempTable: false,
      })
      return {
        handleId: id,
        mainSchema: resolved.mainSchema,
        eventsSchema: resolved.eventsSchema,
        inTx: false,
      }
    }

    case 'close': {
      const handle = handles.get(msg.handleId)
      if (!handle) return { closed: true, inTx: false }
      handles.delete(msg.handleId)
      if (handle.client) {
        const c = handle.client
        let destroyClient = handle.hasTempTable
        handle.client = null
        if (isInTx(handle)) {
          c.__biuSearchPath = undefined
          await c.query('ROLLBACK').catch(() => {
            destroyClient = true
          })
        }
        handle.inExplicitTx = false
        handle.autoSavepointRoot = null
        handle.hasTempTable = false
        c.release(destroyClient)
      }
      return { closed: true, inTx: false }
    }

    case 'exec': {
      const handle = handles.get(msg.handleId)
      if (!handle) throw new Error('database is not open')
      const tokens = tokenizeSql(String(msg.sql ?? ''))
      const stmts = splitStatements(tokens)
      for (const stmtTokens of stmts) {
        const stmtText = stmtTokens.map((t) => t.text).join('')
        if (!stmtText.trim() || stmtText.trim() === ';') continue
        await executeSingleStatement(handle, stmtText, undefined, 'exec')
      }
      return { inTx: isInTx(handle) }
    }

    case 'run': {
      const handle = handles.get(msg.handleId)
      if (!handle) throw new Error('database is not open')
      const res = await executeSingleStatement(handle, String(msg.sql ?? ''), msg.params, 'run')
      return {
        changes: res.changes,
        lastInsertRowid: res.lastInsertRowid,
        inTx: isInTx(handle),
      }
    }

    case 'get': {
      const handle = handles.get(msg.handleId)
      if (!handle) throw new Error('database is not open')
      const res = await executeSingleStatement(handle, String(msg.sql ?? ''), msg.params, 'get')
      return {
        row: res.rows[0] ?? undefined,
        inTx: isInTx(handle),
      }
    }

    case 'all': {
      const handle = handles.get(msg.handleId)
      if (!handle) throw new Error('database is not open')
      const res = await executeSingleStatement(handle, String(msg.sql ?? ''), msg.params, 'all')
      return {
        rows: res.rows,
        inTx: isInTx(handle),
      }
    }

    case 'schemaExists': {
      const pool = getPool(msg.connectionString)
      const res = await pool.query('SELECT 1 AS ok FROM pg_catalog.pg_namespace WHERE nspname = $1 LIMIT 1', [
        msg.schemaName,
      ])
      return { exists: res.rows.length > 0 }
    }

    case 'dropSchemas': {
      const pool = getPool(msg.connectionString)
      const names = Array.isArray(msg.schemas) ? msg.schemas.filter(Boolean) : []
      if (names.length === 0) return { dropped: false }
      const check = await pool.query('SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname = ANY($1::text[])', [
        names,
      ])
      const existed = check.rows.length > 0
      for (const name of names) {
        if (name === 'public' || name === 'events') continue
        await pool.query(`DROP SCHEMA IF EXISTS ${quoteIdent(name)} CASCADE`)
        ensuredSchemas.delete(`${msg.connectionString}\0core\0${name}`)
        ensuredSchemas.delete(`${msg.connectionString}\0events\0${name}`)
        for (const k of [...tableInfoCache.keys()]) {
          if (k.startsWith(`${msg.connectionString}\0${name}\0`)) {
            tableInfoCache.delete(k)
          }
        }
      }
      return { dropped: existed }
    }

    default:
      throw new Error(`pg-sync-worker: unsupported op "${String(msg.op)}"`)
  }
}

function serializeError(err) {
  if (err && typeof err === 'object') {
    return {
      message: typeof err.message === 'string' ? err.message : String(err),
      code: typeof err.code === 'string' || typeof err.code === 'number' ? err.code : undefined,
      detail: typeof err.detail === 'string' ? err.detail : undefined,
    }
  }
  return { message: String(err) }
}

port.on('message', async (msg) => {
  const reqId = msg?.reqId ?? 0
  let response
  try {
    const data = await handleRequest(msg)
    response = { reqId, ok: true, data }
  } catch (err) {
    const handle = msg?.handleId ? handles.get(msg.handleId) : undefined
    response = {
      reqId,
      ok: false,
      error: serializeError(err),
      inTx: handle ? isInTx(handle) : false,
    }
  }
  port.postMessage(response)
  Atomics.store(signal, 1, reqId)
  Atomics.store(signal, 0, 1)
  Atomics.notify(signal, 0, 1)
})
