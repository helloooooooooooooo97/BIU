/** @vitest-environment node */
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { openSqlite } from '@biu/host-drivers-local/sqlite-raw'
import { migrateEvents, openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { PG_CORE_MIGRATIONS } from './pg-migrate.ts'
import { PG_CORE_TABLES_DDL, PG_SCHEMA_DDL, buildPgEventsSchemaDdl } from './pg-schema.ts'

interface TableSchema {
  columns: string[]
  pkColumns: string[]
}

/**
 * Genuine engine-specific internal tables that exist only in SQLite (SQLite internals + FTS5
 * virtual/shadow tables; PostgreSQL uses `pg_trgm` GIN indexes instead of FTS5 tables).
 */
function isEngineSpecificSqliteTable(tableName: string): boolean {
  return (
    tableName === 'sqlite_sequence' ||
    tableName.startsWith('sqlite_') ||
    tableName === 'pages_fts' ||
    tableName.startsWith('pages_fts_') ||
    tableName === 'channel_messages_fts' ||
    tableName.startsWith('channel_messages_fts_')
  )
}

/**
 * Genuine engine-specific internal metadata tables that exist in PostgreSQL DDL upfront:
 * - `biu_schema_meta`: replaces SQLite's built-in `PRAGMA user_version`
 * - `workspace_shard_meta`: pre-provisioned in PG schemas; in SQLite only created lazily on sharded workspace files
 */
const ENGINE_SPECIFIC_PG_TABLES: ReadonlySet<string> = new Set([
  'biu_schema_meta',
  'workspace_shard_meta',
])

function unquotePgIdent(raw: string): string {
  const s = raw.trim()
  if (s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/""/g, '"')
  }
  return s.toLowerCase()
}

function splitTopLevelComma(text: string): string[] {
  const out: string[] = []
  let depth = 0
  let start = 0
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (inSingle) {
      if (ch === "'" && text[i + 1] === "'") {
        i += 1
      } else if (ch === "'") {
        inSingle = false
      }
      continue
    }
    if (inDouble) {
      if (ch === '"' && text[i + 1] === '"') {
        i += 1
      } else if (ch === '"') {
        inDouble = false
      }
      continue
    }
    if (ch === "'") {
      inSingle = true
    } else if (ch === '"') {
      inDouble = true
    } else if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      if (depth > 0) depth -= 1
    } else if (ch === ',' && depth === 0) {
      out.push(text.slice(start, i))
      start = i + 1
    }
  }
  if (start < text.length) out.push(text.slice(start))
  return out
}

function matchDollarQuoteTag(sql: string, pos: number): string | null {
  if (sql[pos] !== '$') return null
  const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(pos))
  return m ? m[0] : null
}

/**
 * Strips `--` line comments and nested `/* ... *\/` block comments while preserving string literals,
 * quoted identifiers, and `$tag$...$tag$` dollar-quoted blocks verbatim.
 */
function stripSqlComments(sql: string): string {
  let out = ''
  let i = 0
  let inSingle = false
  let inDouble = false
  let dollarTag: string | null = null
  const n = sql.length

  while (i < n) {
    const ch = sql[i]!
    const next = sql[i + 1]

    if (dollarTag) {
      if (sql.startsWith(dollarTag, i)) {
        out += dollarTag
        i += dollarTag.length
        dollarTag = null
      } else {
        out += ch
        i += 1
      }
      continue
    }
    if (inSingle) {
      out += ch
      if (ch === "'" && next === "'") {
        out += next
        i += 2
      } else {
        if (ch === "'") inSingle = false
        i += 1
      }
      continue
    }
    if (inDouble) {
      out += ch
      if (ch === '"' && next === '"') {
        out += next
        i += 2
      } else {
        if (ch === '"') inDouble = false
        i += 1
      }
      continue
    }

    if (ch === '-' && next === '-') {
      i += 2
      while (i < n && sql[i] !== '\n') i += 1
      out += '\n'
      continue
    }
    if (ch === '/' && next === '*') {
      let depth = 1
      i += 2
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1
          i += 2
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1
          i += 2
        } else {
          i += 1
        }
      }
      out += ' '
      continue
    }
    if (ch === "'") {
      inSingle = true
      out += ch
      i += 1
      continue
    }
    if (ch === '"') {
      inDouble = true
      out += ch
      i += 1
      continue
    }
    const tag = matchDollarQuoteTag(sql, i)
    if (tag) {
      dollarTag = tag
      out += tag
      i += tag.length
      continue
    }
    out += ch
    i += 1
  }
  return out
}

function splitSqlStatements(sql: string): string[] {
  const cleaned = stripSqlComments(sql)
  const stmts: string[] = []
  let start = 0
  let depth = 0
  let inSingle = false
  let inDouble = false
  let dollarTag: string | null = null
  const n = cleaned.length

  for (let i = 0; i < n; i += 1) {
    const ch = cleaned[i]!
    const next = cleaned[i + 1]
    if (dollarTag) {
      if (cleaned.startsWith(dollarTag, i)) {
        i += dollarTag.length - 1
        dollarTag = null
      }
      continue
    }
    if (inSingle) {
      if (ch === "'" && next === "'") {
        i += 1
      } else if (ch === "'") {
        inSingle = false
      }
      continue
    }
    if (inDouble) {
      if (ch === '"' && next === '"') {
        i += 1
      } else if (ch === '"') {
        inDouble = false
      }
      continue
    }
    if (ch === "'") {
      inSingle = true
    } else if (ch === '"') {
      inDouble = true
    } else if (ch === '$') {
      const tag = matchDollarQuoteTag(cleaned, i)
      if (tag) {
        dollarTag = tag
        i += tag.length - 1
      }
    } else if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      if (depth > 0) depth -= 1
    } else if (ch === ';' && depth === 0) {
      const s = cleaned.slice(start, i).trim()
      if (s) stmts.push(s)
      start = i + 1
    }
  }
  const tail = cleaned.slice(start).trim()
  if (tail) stmts.push(tail)
  return stmts
}

function extractBalancedParenBody(sql: string, openParenIdx: number): string {
  assert.equal(sql[openParenIdx], '(', 'expected "(" at start of table definition body')
  let depth = 0
  let inSingle = false
  let inDouble = false
  for (let i = openParenIdx; i < sql.length; i += 1) {
    const ch = sql[i]!
    const next = sql[i + 1]
    if (inSingle) {
      if (ch === "'" && next === "'") i += 1
      else if (ch === "'") inSingle = false
      continue
    }
    if (inDouble) {
      if (ch === '"' && next === '"') i += 1
      else if (ch === '"') inDouble = false
      continue
    }
    if (ch === "'") inSingle = true
    else if (ch === '"') inDouble = true
    else if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return sql.slice(openParenIdx + 1, i)
    }
  }
  throw new Error(`Unbalanced parenthesis in PostgreSQL DDL statement: ${sql.slice(0, 120)}`)
}

function parseTableRef(rawRef: string): { schema: string | null; table: string } {
  const m = /^(?:("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)$/.exec(rawRef.trim())
  if (!m) throw new Error(`Unable to parse PostgreSQL table reference: ${rawRef}`)
  return {
    schema: m[1] ? unquotePgIdent(m[1]) : null,
    table: unquotePgIdent(m[2]!),
  }
}

/**
 * Statically applies PostgreSQL `CREATE TABLE`, `ALTER TABLE`, and `DROP TABLE` statements
 * (from both base DDL and `PG_CORE_MIGRATIONS`) into an in-memory schema table map.
 */
function applyPgDdlStatements(
  ddl: string,
  tables: Map<string, TableSchema>,
  opts?: { onlySchema?: string },
): void {
  const onlySchema = opts?.onlySchema?.toLowerCase() ?? null

  for (const stmt of splitSqlStatements(ddl)) {
    // 1. CREATE TABLE [IF NOT EXISTS] [schema.]table ( ... )
    const createMatch =
      /^CREATE\s+(?:UNLOGGED\s+|TEMP(?:ORARY)?\s+)?TABLE\s+(IF\s+NOT\s+EXISTS\s+)?((?:(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*))\s*\(/i.exec(
        stmt,
      )
    if (createMatch) {
      const ifNotExists = Boolean(createMatch[1])
      const { schema, table } = parseTableRef(createMatch[2]!)
      if (onlySchema && schema && schema !== onlySchema) continue

      const openIdx = createMatch[0].length - 1
      const body = extractBalancedParenBody(stmt, openIdx)
      const columns: string[] = []
      let pkColumns: string[] = []

      for (const rawPart of splitTopLevelComma(body)) {
        const part = rawPart.trim()
        if (!part) continue
        const tablePk =
          /^(?:CONSTRAINT\s+(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)/i.exec(part)
        if (tablePk) {
          pkColumns = tablePk[1]!
            .split(',')
            .map((c) => unquotePgIdent(c))
            .filter(Boolean)
          continue
        }
        if (/^(?:CONSTRAINT|UNIQUE|CHECK|FOREIGN\s+KEY|EXCLUDE|LIKE)\b/i.test(part)) {
          continue
        }
        const colMatch = /^("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+([\s\S]+)$/.exec(part)
        if (!colMatch) continue
        const colName = unquotePgIdent(colMatch[1]!)
        const colRest = colMatch[2]!
        columns.push(colName)
        if (/\bPRIMARY\s+KEY\b/i.test(colRest)) {
          pkColumns.push(colName)
        }
      }

      if (!ifNotExists || !tables.has(table)) {
        tables.set(table, { columns, pkColumns })
      }
      continue
    }

    // 2. ALTER TABLE [IF EXISTS] [ONLY] [schema.]table <actions>
    const alterMatch =
      /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?((?:(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*))\s+([\s\S]+)$/i.exec(
        stmt,
      )
    if (alterMatch) {
      const { schema, table } = parseTableRef(alterMatch[1]!)
      if (onlySchema && schema && schema !== onlySchema) continue
      const existing = tables.get(table)
      if (!existing) {
        throw new Error(`ALTER TABLE references unknown table "${table}": ${stmt}`)
      }
      for (const rawAction of splitTopLevelComma(alterMatch[2]!)) {
        const action = rawAction.trim()
        if (!action) continue

        // ADD [COLUMN] [IF NOT EXISTS] col_name col_type ...
        const addCol =
          /^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+([\s\S]+)$/i.exec(action)
        if (addCol && !/^(?:CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|EXCLUDE)$/i.test(addCol[1]!)) {
          const colName = unquotePgIdent(addCol[1]!)
          if (!existing.columns.includes(colName)) {
            existing.columns.push(colName)
          }
          if (/\bPRIMARY\s+KEY\b/i.test(addCol[2]!) && !existing.pkColumns.includes(colName)) {
            existing.pkColumns.push(colName)
          }
          continue
        }

        // DROP [COLUMN] [IF EXISTS] col_name [CASCADE|RESTRICT]
        const dropCol =
          /^DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)(?:\s+(?:CASCADE|RESTRICT))?$/i.exec(
            action,
          )
        if (dropCol && !/^(?:CONSTRAINT)$/i.test(dropCol[1]!)) {
          const colName = unquotePgIdent(dropCol[1]!)
          existing.columns = existing.columns.filter((c) => c !== colName)
          existing.pkColumns = existing.pkColumns.filter((c) => c !== colName)
          continue
        }

        // RENAME [COLUMN] old_col TO new_col
        const renameCol =
          /^RENAME\s+(?:COLUMN\s+)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+TO\s+("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)$/i.exec(
            action,
          )
        if (renameCol && !/^CONSTRAINT$/i.test(renameCol[1]!)) {
          const oldCol = unquotePgIdent(renameCol[1]!)
          const newCol = unquotePgIdent(renameCol[2]!)
          existing.columns = existing.columns.map((c) => (c === oldCol ? newCol : c))
          existing.pkColumns = existing.pkColumns.map((c) => (c === oldCol ? newCol : c))
          continue
        }

        // RENAME TO new_table
        const renameTable = /^RENAME\s+TO\s+("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)$/i.exec(action)
        if (renameTable) {
          const newTable = unquotePgIdent(renameTable[1]!)
          tables.delete(table)
          tables.set(newTable, existing)
          continue
        }

        // ADD [CONSTRAINT name] PRIMARY KEY (col1, col2)
        const addPk =
          /^ADD\s+(?:CONSTRAINT\s+(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)/i.exec(action)
        if (addPk) {
          existing.pkColumns = addPk[1]!
            .split(',')
            .map((c) => unquotePgIdent(c))
            .filter(Boolean)
          continue
        }
      }
      continue
    }

    // 3. DROP TABLE [IF EXISTS] t1 [, t2 ...] [CASCADE|RESTRICT]
    const dropMatch = /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT))?$/i.exec(stmt)
    if (dropMatch) {
      for (const rawRef of splitTopLevelComma(dropMatch[1]!)) {
        const cleanedRef = rawRef.replace(/\s+(?:CASCADE|RESTRICT)$/i, '').trim()
        if (!cleanedRef) continue
        const { schema, table } = parseTableRef(cleanedRef)
        if (onlySchema && schema && schema !== onlySchema) continue
        tables.delete(table)
      }
      continue
    }
  }
}

function parsePgFullSchema(): {
  coreFresh: Map<string, TableSchema>
  coreMigrated: Map<string, TableSchema>
  events: Map<string, TableSchema>
  combined: Map<string, TableSchema>
} {
  const coreFresh = new Map<string, TableSchema>()
  applyPgDdlStatements(PG_CORE_TABLES_DDL, coreFresh)

  const coreMigrated = new Map<string, TableSchema>()
  applyPgDdlStatements(PG_CORE_TABLES_DDL, coreMigrated)
  for (const migration of PG_CORE_MIGRATIONS) {
    applyPgDdlStatements(migration.buildSql('public'), coreMigrated)
  }

  const events = new Map<string, TableSchema>()
  applyPgDdlStatements(buildPgEventsSchemaDdl('events'), events)

  const combined = new Map<string, TableSchema>()
  // Parse PG_SCHEMA_DDL (which embeds events + public tables) and apply migrations on top
  applyPgDdlStatements(PG_SCHEMA_DDL, combined)
  for (const migration of PG_CORE_MIGRATIONS) {
    applyPgDdlStatements(migration.buildSql('public'), combined)
  }

  return { coreFresh, coreMigrated, events, combined }
}

function inspectSqliteLiveSchema(): {
  biu: Map<string, TableSchema>
  events: Map<string, TableSchema>
  combined: Map<string, TableSchema>
} {
  const readTables = (db: ReturnType<typeof openSqlite>): Map<string, TableSchema> => {
    const map = new Map<string, TableSchema>()
    const rows = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
      .all() as Array<{ name: string }>
    for (const { name } of rows) {
      const escaped = name.replace(/"/g, '""')
      const info = db.prepare(`PRAGMA table_info("${escaped}")`).all() as Array<{
        name: string
        pk: number
      }>
      map.set(name, {
        columns: info.map((r) => r.name),
        pkColumns: info
          .filter((r) => r.pk > 0)
          .sort((a, b) => a.pk - b.pk)
          .map((r) => r.name),
      })
    }
    return map
  }

  const biuDb = openAndMigrateBiu(':memory:')
  let biu: Map<string, TableSchema>
  try {
    biu = readTables(biuDb)
  } finally {
    biuDb.close()
  }

  const evDb = openSqlite(':memory:')
  let events: Map<string, TableSchema>
  try {
    migrateEvents(evDb)
    events = readTables(evDb)
  } finally {
    evDb.close()
  }

  const combined = new Map<string, TableSchema>([...biu, ...events])
  return { biu, events, combined }
}

describe('SQLite vs PostgreSQL schema parity', () => {
  test('static PostgreSQL DDL + migration parser accurately handles CREATE, ALTER, DROP, comments, and DO blocks', () => {
    const tables = new Map<string, TableSchema>()
    applyPgDdlStatements(
      `
      -- line comment with fake CREATE TABLE nope (x TEXT);
      /* nested /* comment */ CREATE TABLE nope2 (x TEXT); */
      CREATE TABLE IF NOT EXISTS "public".sample_items (
        id TEXT PRIMARY KEY,
        amount NUMERIC(10, 2) NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT 'a, b; c',
        CHECK (amount >= 0)
      );
      CREATE TABLE IF NOT EXISTS public.legacy_tmp (k TEXT PRIMARY KEY);
      DO $$
      BEGIN
        CREATE INDEX IF NOT EXISTS sample_idx ON public.sample_items(id);
      END $$;
      ALTER TABLE public.sample_items
        ADD COLUMN IF NOT EXISTS extra_col BIGINT NOT NULL DEFAULT 0,
        ADD COLUMN legacy_col TEXT;
      ALTER TABLE "public".sample_items RENAME COLUMN legacy_col TO renamed_col;
      ALTER TABLE public.sample_items DROP COLUMN IF EXISTS note;
      DROP TABLE IF EXISTS public.legacy_tmp CASCADE;
      `,
      tables,
    )

    assert.deepEqual([...tables.keys()], ['sample_items'])
    assert.deepEqual(tables.get('sample_items'), {
      columns: ['id', 'amount', 'extra_col', 'renamed_col'],
      pkColumns: ['id'],
    })
  })

  test('PG_CORE_TABLES_DDL and PG_CORE_MIGRATIONS stay internally consistent with PG_SCHEMA_DDL', () => {
    const { coreFresh, coreMigrated, events, combined } = parsePgFullSchema()

    // Every table/column created or altered by PG_CORE_MIGRATIONS must already be present in PG_CORE_TABLES_DDL
    assert.deepEqual(
      [...coreMigrated.keys()].sort(),
      [...coreFresh.keys()].sort(),
      'PG_CORE_MIGRATIONS introduces tables missing from PG_CORE_TABLES_DDL',
    )
    for (const [table, migrated] of coreMigrated.entries()) {
      const fresh = coreFresh.get(table)!
      assert.deepEqual(
        [...migrated.columns].sort(),
        [...fresh.columns].sort(),
        `PG_CORE_MIGRATIONS column drift vs PG_CORE_TABLES_DDL on table "${table}"`,
      )
      assert.deepEqual(
        migrated.pkColumns,
        fresh.pkColumns,
        `PG_CORE_MIGRATIONS primary key drift vs PG_CORE_TABLES_DDL on table "${table}"`,
      )
    }

    // PG_SCHEMA_DDL must be the exact union of core tables + events tables
    const expectedUnion = new Set([...coreMigrated.keys(), ...events.keys()])
    assert.deepEqual(
      [...combined.keys()].sort(),
      [...expectedUnion].sort(),
      'PG_SCHEMA_DDL must cover all core and events tables',
    )
  })

  test('every non-engine-specific SQLite table (openAndMigrateBiu + migrateEvents) exists in PostgreSQL and vice versa', () => {
    const sqlite = inspectSqliteLiveSchema()
    const pg = parsePgFullSchema()

    const sqliteUserTables = new Set(
      [...sqlite.combined.keys()].filter((t) => !isEngineSpecificSqliteTable(t)),
    )
    const pgUserTables = new Set(
      [...pg.combined.keys()].filter((t) => !ENGINE_SPECIFIC_PG_TABLES.has(t)),
    )

    const onlyInSqlite = [...sqliteUserTables].filter((t) => !pgUserTables.has(t)).sort()
    const onlyInPg = [...pgUserTables].filter((t) => !sqliteUserTables.has(t)).sort()

    assert.deepEqual(
      onlyInSqlite,
      [],
      `SQLite tables missing from PostgreSQL (pg-schema.ts + pg-migrate.ts):\n${onlyInSqlite.join('\n')}`,
    )
    assert.deepEqual(
      onlyInPg,
      [],
      `PostgreSQL tables missing from SQLite (biu-schema.ts + events-migrate.ts):\n${onlyInPg.join('\n')}`,
    )
  })

  test('every shared table between SQLite and PostgreSQL has identical columns and primary key', () => {
    const sqlite = inspectSqliteLiveSchema()
    const pg = parsePgFullSchema()

    const columnDrift: string[] = []
    const pkDrift: string[] = []

    const sharedTables = [...sqlite.combined.keys()]
      .filter((t) => !isEngineSpecificSqliteTable(t) && pg.combined.has(t))
      .sort()

    assert.ok(sharedTables.length > 50, `Expected >50 shared tables, got ${sharedTables.length}`)

    for (const table of sharedTables) {
      const s = sqlite.combined.get(table)!
      const p = pg.combined.get(table)!
      const sCols = new Set(s.columns)
      const pCols = new Set(p.columns)
      const onlyInSqlite = [...sCols].filter((c) => !pCols.has(c)).sort()
      const onlyInPg = [...pCols].filter((c) => !sCols.has(c)).sort()

      if (onlyInSqlite.length > 0) {
        columnDrift.push(`${table}: only in SQLite -> [${onlyInSqlite.join(', ')}]`)
      }
      if (onlyInPg.length > 0) {
        columnDrift.push(`${table}: only in PostgreSQL -> [${onlyInPg.join(', ')}]`)
      }
      if (JSON.stringify(s.pkColumns) !== JSON.stringify(p.pkColumns)) {
        pkDrift.push(
          `${table}: SQLite PK (${s.pkColumns.join(', ')}) !== PostgreSQL PK (${p.pkColumns.join(', ')})`,
        )
      }
    }

    assert.deepEqual(
      columnDrift,
      [],
      `Column parity drift detected between SQLite and PostgreSQL:\n${columnDrift.join('\n')}`,
    )
    assert.deepEqual(
      pkDrift,
      [],
      `Primary key parity drift detected between SQLite and PostgreSQL:\n${pkDrift.join('\n')}`,
    )
  })
})
