import { tableColumnNames, tableNames } from '../schema/introspect.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

export type Migration = {
  version: number
  module: string
  name: string
  up: (db: DatabaseSync, ctx: MigrateCtx) => void
}

export type MigrateCtx = {
  sqlitePath?: string
  dataDir?: string
  workspace?: string
}

export function hasTable(db: DatabaseSync, name: string) {
  return tableNames(db).includes(name)
}

export function addColumn(db: DatabaseSync, table: string, name: string, ddl: string) {
  if (!hasTable(db, table)) return
  if (tableColumnNames(db, table).includes(name)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`)
}

export function dropColumn(db: DatabaseSync, table: string, name: string) {
  if (!hasTable(db, table)) return
  if (!tableColumnNames(db, table).includes(name)) return
  db.exec(`ALTER TABLE ${table} DROP COLUMN ${name}`)
}

export function renameTable(db: DatabaseSync, from: string, to: string) {
  if (!hasTable(db, from) || hasTable(db, to)) return
  db.exec(`ALTER TABLE ${from} RENAME TO ${to}`)
}

export function renameColumn(db: DatabaseSync, table: string, from: string, to: string) {
  if (!hasTable(db, table)) return
  const cols = tableColumnNames(db, table)
  if (!cols.includes(from) || cols.includes(to)) return
  db.exec(`ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`)
}

export function renameSessionsTableToAgents(db: DatabaseSync) {
  if (hasTable(db, 'agents')) return
  if (!hasTable(db, 'sessions')) return
  db.exec('ALTER TABLE sessions RENAME TO agents')
}

export function remapSessionsCollectionToAgents(db: DatabaseSync) {
  remapCollectionPath(db, '/' + 'sessions', '/agents')
}

export function remapCollectionPath(db: DatabaseSync, from: string, to: string) {
  for (const table of tableNames(db)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) continue
    const cols = tableColumnNames(db, table)
    for (const col of ['collection', 'parent_collection']) {
      if (!cols.includes(col)) continue
      db.exec(
        `UPDATE ${table} SET ${col} = '${to}' || substr(${col}, ${from.length + 1})
         WHERE ${col} = '${from}' OR ${col} LIKE '${from}/%'`,
      )
    }
  }
  if (!hasTable(db, 'saved_views') || !tableColumnNames(db, 'saved_views').includes('payload_json')) return
  const rows = db.prepare('SELECT collection, view_id, payload_json FROM saved_views').all() as Array<{
    collection: string
    view_id: string
    payload_json: string
  }>
  const update = db.prepare('UPDATE saved_views SET view_id = ?, payload_json = ? WHERE collection = ? AND view_id = ?')
  const legacyAll = `builtin-all:${from}`
  const nextAll = `builtin-all:${to}`
  for (const row of rows) {
    let payload = row.payload_json
    try {
      const parsed = JSON.parse(row.payload_json) as { tablePath?: unknown; id?: unknown }
      if (typeof parsed.tablePath === 'string' && (parsed.tablePath === from || parsed.tablePath.startsWith(`${from}/`))) {
        parsed.tablePath = `${to}${parsed.tablePath.slice(from.length)}`
      }
      if (typeof parsed.id === 'string') parsed.id = parsed.id.replace(legacyAll, nextAll)
      payload = JSON.stringify(parsed)
    } catch {
      /* keep raw */
    }
    const nextViewId = row.view_id.replace(legacyAll, nextAll)
    if (payload === row.payload_json && nextViewId === row.view_id) continue
    update.run(nextViewId, payload, row.collection, row.view_id)
  }
}
