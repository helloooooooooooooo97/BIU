import { unlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { assetNamesFromMarkdown, collectAssetNames } from '@biu/type-file-system/asset-ref'
import { collectBlockDataAssetNames, extractDocAssets, isEditorDoc } from '@biu/type-file-system/editor-doc'
import { listCasAssetFiles, listDocAssetFiles } from './adopt-cas-assets.ts'
import { isHashedAssetName } from './asset-cas.ts'
import { parseFrontmatterBody } from './content-refs.ts'
import { hasEditorContent } from './editor-content.ts'
import { tableColumnNames, tableNames } from './biu-schema.ts'
import type { BlobStorePort, SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import { openSqlite } from './sqlite-open.ts'
import { isPostgresHandle, unwrapSqliteHandle } from './sqlite-pool.ts'
import { WORKSPACES_DIR_NAME } from './workspace-name.ts'

function quotePgIdentifier(ident: string): string {
  return `"${String(ident).replace(/"/g, '""')}"`
}

export { parseFrontmatterBody }

type DatabaseSync = import('node:sqlite').DatabaseSync

const ensuredCandidatesDbs = new WeakSet<DatabaseSync>()
const ensuredCandidatesDrivers = new WeakSet<SqlDriverPort>()
const ensuringCandidatesDrivers = new WeakMap<SqlDriverPort, Promise<void>>()
const BLOCK_ASSET_KEY_RE = /"(?:file|dataFile|src|href|bgm|poster|cover|url|audio|video|image|script|tracks)"/
const HASHED_ASSET_PATTERN = /\b[0-9a-f]{64}\.[a-z0-9]{1,12}\b/gi
let gcSavepointSeq = 0

function mayContainAssetUrl(text: string): boolean {
  return text.includes('assets/') || text.includes('/api/')
}

function addHashedAssetPatterns(live: Set<string>, text: string) {
  for (const match of text.matchAll(HASHED_ASSET_PATTERN)) {
    if (match[0]) live.add(match[0])
  }
}

function applyCompactDiff(base: string, encoded: string): string {
  let ops: unknown
  try {
    ops = JSON.parse(encoded)
  } catch {
    return encoded
  }
  if (!Array.isArray(ops)) return encoded
  let pos = 0
  const out: string[] = []
  for (const op of ops) {
    if (typeof op === 'number') {
      if (op > 0) {
        out.push(base.slice(pos, pos + op))
        pos += op
      } else if (op < 0) {
        pos += -op
      }
    } else if (typeof op === 'string') {
      out.push(op)
    }
  }
  return out.join('')
}

function scanDocJsonAssets(docJson: string, live: Set<string>) {
  if (!docJson) return
  if (mayContainAssetUrl(docJson) || docJson.includes('"editorBlock"')) {
    try {
      const parsed = JSON.parse(docJson) as unknown
      if (isEditorDoc(parsed)) {
        for (const name of extractDocAssets(parsed).contentAssets) live.add(name)
      }
    } catch {
      /* ignore */
    }
  }
}

function isRawDbInTransaction(db: DatabaseSync): boolean {
  const raw = unwrapSqliteHandle(db)
  try {
    return Boolean((raw as unknown as { isTransaction?: boolean }).isTransaction)
  } catch {
    return false
  }
}

async function runGcDbTx<T>(
  db: DatabaseSync,
  runInDbTx: (<R>(targetDb: DatabaseSync, fn: () => R | Promise<R>) => Promise<R>) | undefined,
  fn: () => T,
): Promise<T> {
  if (runInDbTx) {
    return runInDbTx(db, fn)
  }
  if (isRawDbInTransaction(db)) {
    const sp = `biu_gc_${++gcSavepointSeq}`
    db.exec(`SAVEPOINT ${sp}`)
    try {
      const res = fn()
      db.exec(`RELEASE SAVEPOINT ${sp}`)
      return res
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
        db.exec(`RELEASE SAVEPOINT ${sp}`)
      } catch {
        /* ignore */
      }
      throw error
    }
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    const res = fn()
    db.exec('COMMIT')
    return res
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* ignore */
    }
    throw error
  }
}

function resolveDbFilePath(db: DatabaseSync): string {
  try {
    const rows = db.prepare('PRAGMA database_list').all() as Array<{ name?: string; file?: string }>
    const main = rows.find((r) => r.name === 'main') ?? rows[0]
    if (main && typeof main.file === 'string' && main.file.trim()) {
      return resolve(main.file.trim())
    }
  } catch {
    /* ignore */
  }
  return ''
}

function resolveRootDataDir(db: DatabaseSync, dataDir?: string): string | undefined {
  const dbFile = resolveDbFilePath(db)
  const candidate = dataDir?.trim() || (dbFile ? dirname(dbFile) : '')
  if (!candidate) return undefined
  const resolved = resolve(candidate)
  if (basename(dirname(resolved)) === WORKSPACES_DIR_NAME) {
    return dirname(dirname(resolved))
  }
  return resolved
}

function discoverShardSqlitePaths(rootDataDir: string | undefined, excludePath: string): string[] {
  if (!rootDataDir) return []
  const excluded = excludePath ? resolve(excludePath) : ''
  const found = new Set<string>()
  const globalPath = resolve(join(rootDataDir, 'biu.sqlite'))
  if (globalPath !== excluded && existsSync(globalPath)) {
    found.add(globalPath)
  }
  const workspacesDir = join(rootDataDir, WORKSPACES_DIR_NAME)
  if (existsSync(workspacesDir)) {
    try {
      if (statSync(workspacesDir).isDirectory()) {
        for (const entry of readdirSync(workspacesDir, { withFileTypes: true })) {
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
          const shardPath = resolve(join(workspacesDir, entry.name, 'biu.sqlite'))
          if (shardPath !== excluded && existsSync(shardPath)) {
            found.add(shardPath)
          }
        }
      }
    } catch (error) {
      throw new Error(`[asset-gc] failed to list workspace shards in ${workspacesDir}: ${String(error)}`)
    }
  }
  return [...found].sort()
}

function scanExternalSqlitePath(filePath: string, live: Set<string>): void {
  let extDb: DatabaseSync | null = null
  try {
    try {
      const { DatabaseSync: NodeDatabaseSync } = createRequire(import.meta.url)(
        'node:sqlite',
      ) as typeof import('node:sqlite')
      extDb = new NodeDatabaseSync(filePath, { readOnly: true })
      extDb.exec('PRAGMA busy_timeout = 5000')
    } catch {
      extDb = openSqlite(filePath, { foreignKeys: false, checkpointOnOpen: false })
    }
    scanBodies(extDb, live)
  } catch (error) {
    throw new Error(`[asset-gc] failed to scan sqlite db ${filePath}: ${String(error)}`)
  } finally {
    try {
      extDb?.close()
    } catch {
      /* ignore */
    }
  }
}

export const ASSET_GC_GRACE_MS = 24 * 60 * 60 * 1000
export const ASSET_GC_CANDIDATE_MS = 30 * 24 * 60 * 60 * 1000
const ASSET_GC_FUSE_RATIO = 0.2
const ASSET_GC_FUSE_MIN = 8
export const ASSET_GC_INTERVAL_MS = 6 * 60 * 60 * 1000

function addPrecise(live: Set<string>, markdown: string) {
  for (const name of assetNamesFromMarkdown(markdown)) live.add(name)
}

function scanSkillFiles(dataDir: string | undefined, live: Set<string>) {
  const root = dataDir ? join(dataDir, 'skill') : ''
  if (!root || !existsSync(root)) return
  for (const name of readdirSync(root)) {
    if (!name.endsWith('.md')) continue
    const path = join(root, name)
    if (!statSync(path).isFile()) continue
    addPrecise(live, parseFrontmatterBody(readFileSync(path, 'utf8')))
  }
}

function scanPluginReadmes(workspace: string | undefined, live: Set<string>) {
  if (!workspace) return
  for (const tree of ['.plugin-dev', '.plugin']) {
    const root = join(workspace, tree)
    if (!existsSync(root) || !statSync(root).isDirectory()) continue
    for (const id of readdirSync(root)) {
      const readme = join(root, id, 'README.md')
      if (!existsSync(readme) || !statSync(readme).isFile()) continue
      addPrecise(live, readFileSync(readme, 'utf8'))
    }
  }
}

function discoverPostgresWorkspaceSchemas(db: DatabaseSync): string[] {
  try {
    const rows = db
      .prepare(
        `SELECT nspname FROM pg_catalog.pg_namespace
         WHERE nspname = 'public' OR (nspname LIKE 'ws\\_%' ESCAPE '\\' AND nspname NOT LIKE '%\\_events' ESCAPE '\\')
         ORDER BY nspname ASC`,
      )
      .all() as Array<{ nspname?: string }>
    const schemas = new Set<string>()
    for (const row of rows) {
      const name = typeof row?.nspname === 'string' ? row.nspname.trim() : ''
      if (name) schemas.add(name)
    }
    return [...schemas].sort()
  } catch (error) {
    throw new Error(`[asset-gc] failed to list PostgreSQL workspace schemas: ${String(error)}`)
  }
}

function schemaTableNames(db: DatabaseSync, pgSchema?: string): Set<string> {
  if (!pgSchema) return new Set(tableNames(db))
  const rows = db
    .prepare(`SELECT tablename AS name FROM pg_catalog.pg_tables WHERE schemaname = ?`)
    .all(pgSchema) as Array<{ name?: string }>
  const out = new Set<string>()
  for (const row of rows) {
    if (typeof row?.name === 'string' && row.name) out.add(row.name)
  }
  return out
}

function schemaTableColumnNames(db: DatabaseSync, table: string, pgSchema?: string): string[] {
  if (!pgSchema) return tableColumnNames(db, table)
  const rows = db
    .prepare(
      `SELECT a.attname AS name
       FROM pg_catalog.pg_class c
       INNER JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       INNER JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
       WHERE n.nspname = ? AND c.relname = ?
       ORDER BY a.attnum ASC`,
    )
    .all(pgSchema, table) as Array<{ name?: string }>
  return rows.map((r) => String(r.name ?? '')).filter(Boolean)
}

function scanBodies(db: DatabaseSync, live: Set<string>, pgSchema?: string) {
  const tables = schemaTableNames(db, pgSchema)
  const tbl = (name: string) => (pgSchema ? `${quotePgIdentifier(pgSchema)}.${quotePgIdentifier(name)}` : name)

  if (tables.has('content_refs')) {
    for (const row of db.prepare(`SELECT name FROM ${tbl('content_refs')}`).iterate() as Iterable<{ name: string }>) {
      live.add(row.name)
    }
  }
  if (pgSchema ? tables.has('editor_content') : hasEditorContent(db)) {
    const cols = schemaTableColumnNames(db, 'editor_content', pgSchema)
    if (cols.includes('doc_json')) {
      for (const row of db
        .prepare(`SELECT body, doc_json FROM ${tbl('editor_content')} WHERE length(body) > 0 OR length(doc_json) > 0`)
        .iterate() as Iterable<{ body?: string; doc_json?: string }>) {
        if (row.body && mayContainAssetUrl(row.body)) addPrecise(live, row.body)
        if (row.doc_json && (mayContainAssetUrl(row.doc_json) || row.doc_json.includes('"editorBlock"'))) {
          try {
            const parsed = JSON.parse(row.doc_json) as unknown
            if (isEditorDoc(parsed)) {
              for (const name of extractDocAssets(parsed).contentAssets) live.add(name)
            }
          } catch {
            /* ignore */
          }
        }
      }
    } else if (cols.includes('body')) {
      for (const row of db
        .prepare(`SELECT body FROM ${tbl('editor_content')} WHERE length(body) > 0`)
        .iterate() as Iterable<{ body?: string }>) {
        if (row.body && mayContainAssetUrl(row.body)) addPrecise(live, row.body)
      }
    }
  }
  if (tables.has('pages')) {
    const pageCols = schemaTableColumnNames(db, 'pages', pgSchema)
    if (pageCols.includes('notes')) {
      for (const row of db
        .prepare(`SELECT notes FROM ${tbl('pages')} WHERE length(notes) > 0`)
        .iterate() as Iterable<{ notes?: string }>) {
        if (row.notes && mayContainAssetUrl(row.notes)) addPrecise(live, row.notes)
      }
    }
  }
  if (tables.has('editor_blocks')) {
    for (const row of db
      .prepare(
        `SELECT kind, plugin, attrs_json, content_json FROM ${tbl('editor_blocks')}
         WHERE attrs_json NOT IN ('', '{}') OR content_json NOT IN ('', '[]')`,
      )
      .iterate() as Iterable<{ kind?: string; plugin?: string; attrs_json?: string; content_json?: string }>) {
      if (
        row.attrs_json &&
        row.attrs_json !== '{}' &&
        (Boolean(row.kind) || Boolean(row.plugin) || mayContainAssetUrl(row.attrs_json) || BLOCK_ASSET_KEY_RE.test(row.attrs_json))
      ) {
        try {
          const attrs = JSON.parse(row.attrs_json) as Record<string, unknown>
          for (const name of collectBlockDataAssetNames(row.kind ?? '', row.plugin ?? '', attrs.data ?? attrs)) {
            live.add(name)
          }
        } catch {
          /* ignore */
        }
      }
      if (row.content_json && mayContainAssetUrl(row.content_json)) {
        for (const name of collectAssetNames(row.content_json)) live.add(name)
      }
    }
  }
  if (tables.has('page_revisions')) {
    const revCols = schemaTableColumnNames(db, 'page_revisions', pgSchema)
    const hasDocJson = revCols.includes('doc_json')
    const hasBodyEnc = revCols.includes('body_encoding')
    const hasDocEnc = revCols.includes('doc_encoding')
    const hasRecordId = revCols.includes('record_id')
    const hasVersion = revCols.includes('version')
    const hasId = revCols.includes('id')
    const selectParts = [
      hasRecordId ? 'record_id' : `'' AS record_id`,
      'body',
      hasBodyEnc ? 'body_encoding' : `'full' AS body_encoding`,
      hasDocJson ? 'doc_json' : `'' AS doc_json`,
      hasDocEnc ? 'doc_encoding' : `'full' AS doc_encoding`,
    ]
    const orderBy = hasRecordId && hasVersion ? `ORDER BY record_id ASC, version ASC${hasId ? ', id ASC' : ''}` : ''
    const sql = `SELECT ${selectParts.join(', ')} FROM ${tbl('page_revisions')} ${orderBy}`
    let curRecordId = ''
    let curBody = ''
    let curDoc = ''
    for (const row of db.prepare(sql).iterate() as Iterable<{
      record_id?: string
      body?: string
      body_encoding?: string
      doc_json?: string
      doc_encoding?: string
    }>) {
      const recId = String(row.record_id ?? '')
      if (recId !== curRecordId) {
        curRecordId = recId
        curBody = ''
        curDoc = ''
      }
      const rawBody = row.body ?? ''
      const bodyEnc = row.body_encoding || 'full'
      if (bodyEnc === 'same') {
        // unchanged from curBody (already scanned)
      } else if (bodyEnc === 'diff') {
        addHashedAssetPatterns(live, rawBody)
        curBody = applyCompactDiff(curBody, rawBody)
        if (curBody && mayContainAssetUrl(curBody)) addPrecise(live, curBody)
      } else {
        curBody = rawBody
        if (curBody && mayContainAssetUrl(curBody)) addPrecise(live, curBody)
      }
      if (hasDocJson) {
        const rawDoc = row.doc_json ?? ''
        const docEnc = row.doc_encoding || 'full'
        if (docEnc === 'same') {
          // unchanged from curDoc (already scanned)
        } else if (docEnc === 'diff') {
          addHashedAssetPatterns(live, rawDoc)
          curDoc = applyCompactDiff(curDoc, rawDoc)
          scanDocJsonAssets(curDoc, live)
        } else {
          curDoc = rawDoc
          scanDocJsonAssets(curDoc, live)
        }
      }
    }
  }
  if (tables.has('channel_messages')) {
    const chCols = schemaTableColumnNames(db, 'channel_messages', pgSchema)
    const hasText = chCols.includes('text')
    const hasAttachments = chCols.includes('attachments_json')
    const hasDeletedAt = chCols.includes('deleted_at')
    if (hasText || hasAttachments) {
      const selectCols = [
        hasText ? 'text' : `'' AS text`,
        hasAttachments ? 'attachments_json' : `'[]' AS attachments_json`,
      ].join(', ')
      const conds: string[] = []
      if (hasText) conds.push('length(text) > 0')
      if (hasAttachments) conds.push(`attachments_json NOT IN ('', '[]')`)
      const filterSql = hasDeletedAt ? `deleted_at = 0 AND (${conds.join(' OR ')})` : conds.join(' OR ')
      for (const row of db
        .prepare(`SELECT ${selectCols} FROM ${tbl('channel_messages')} WHERE ${filterSql}`)
        .iterate() as Iterable<{ text?: string; attachments_json?: string }>) {
        if (row.text && mayContainAssetUrl(row.text)) addPrecise(live, row.text)
        if (row.attachments_json && row.attachments_json !== '[]') {
          for (const name of collectAssetNames(row.attachments_json)) live.add(name)
          addHashedAssetPatterns(live, row.attachments_json)
        }
      }
    }
  }
  if (tables.has('record_banners')) {
    for (const row of db
      .prepare(`SELECT html FROM ${tbl('record_banners')} WHERE length(html) > 0`)
      .iterate() as Iterable<{ html?: string }>) {
      if (row.html && mayContainAssetUrl(row.html)) {
        for (const name of collectAssetNames(row.html)) live.add(name)
      }
    }
  }
  if (tables.has('banner_gallery')) {
    for (const row of db
      .prepare(`SELECT html FROM ${tbl('banner_gallery')} WHERE length(html) > 0`)
      .iterate() as Iterable<{ html?: string }>) {
      if (row.html && mayContainAssetUrl(row.html)) {
        for (const name of collectAssetNames(row.html)) live.add(name)
      }
    }
  }
  if (tables.has('block_refs')) {
    for (const row of db.prepare(`SELECT name FROM ${tbl('block_refs')}`).iterate() as Iterable<{ name: string }>) {
      live.add(row.name)
    }
  }
  if (tables.has('attachments')) {
    for (const row of db.prepare(`SELECT name FROM ${tbl('attachments')} WHERE kind = 'core'`).iterate() as Iterable<{ name: string }>) {
      live.add(row.name)
    }
  }
  if (tables.has('record_views')) {
    for (const row of db
      .prepare(
        `SELECT views_json, prop_views_json FROM ${tbl('record_views')}
         WHERE views_json NOT IN ('', '[]') OR prop_views_json NOT IN ('', '[]')`,
      )
      .iterate() as Iterable<{ views_json?: string; prop_views_json?: string }>) {
      for (const name of collectAssetNames({ views: row.views_json, propViews: row.prop_views_json })) live.add(name)
    }
  }
  if (tables.has('saved_views')) {
    for (const row of db
      .prepare(
        `SELECT payload_json FROM ${tbl('saved_views')}
         WHERE payload_json LIKE '%detailViews%' OR payload_json LIKE '%detailPropViews%'`,
      )
      .iterate() as Iterable<{ payload_json?: string }>) {
      if (!row.payload_json) continue
      try {
        const parsed = JSON.parse(row.payload_json) as { detailViews?: unknown; detailPropViews?: unknown }
        for (const name of collectAssetNames({ views: parsed.detailViews, propViews: parsed.detailPropViews })) {
          live.add(name)
        }
      } catch {
        /* ignore malformed saved_views payload */
      }
    }
  }
}

export function liveAssetNames(
  db: DatabaseSync,
  opts?: { dataDir?: string; workspace?: string; extraDbs?: DatabaseSync[] },
) {
  const live = new Set<string>()
  scanBodies(db, live)
  for (const extra of opts?.extraDbs ?? []) {
    if (extra && extra !== db) scanBodies(extra, live)
  }
  const rootDataDir = resolveRootDataDir(db, opts?.dataDir)
  if (isPostgresHandle(db)) {
    const rawMainSchema = (unwrapSqliteHandle(db) as unknown as { mainSchema?: unknown }).mainSchema
    const currentSchema = typeof rawMainSchema === 'string' ? rawMainSchema.trim() : ''
    for (const schema of discoverPostgresWorkspaceSchemas(db)) {
      if (schema === currentSchema) continue
      try {
        scanBodies(db, live, schema)
      } catch (error) {
        throw new Error(`[asset-gc] failed to scan PostgreSQL schema ${schema}: ${String(error)}`)
      }
    }
  } else {
    const dbFile = resolveDbFilePath(db)
    for (const shardPath of discoverShardSqlitePaths(rootDataDir, dbFile)) {
      scanExternalSqlitePath(shardPath, live)
    }
  }
  scanSkillFiles(opts?.dataDir, live)
  if (rootDataDir && (!opts?.dataDir || resolve(opts.dataDir) !== rootDataDir)) {
    scanSkillFiles(rootDataDir, live)
  }
  scanPluginReadmes(opts?.workspace, live)
  return live
}

function ensureCandidates(db: DatabaseSync) {
  const raw = unwrapSqliteHandle(db)
  if (ensuredCandidatesDbs.has(db) || (raw !== db && ensuredCandidatesDbs.has(raw))) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS gc_candidates (
      name TEXT PRIMARY KEY,
      first_seen INTEGER NOT NULL,
      last_seen INTEGER NOT NULL
    )
  `)
  ensuredCandidatesDbs.add(db)
  if (raw !== db) ensuredCandidatesDbs.add(raw)
}

export function listGcCandidates(db: DatabaseSync) {
  ensureCandidates(db)
  return db.prepare('SELECT name, first_seen, last_seen FROM gc_candidates ORDER BY first_seen').all() as Array<{
    name: string
    first_seen: number
    last_seen: number
  }>
}

async function ensureCandidatesAsync(sql: SqlDriverPort): Promise<void> {
  if (ensuredCandidatesDrivers.has(sql)) return
  const inflight = ensuringCandidatesDrivers.get(sql)
  if (inflight) return inflight
  const intType = sql.dialect === 'postgres' ? 'BIGINT' : 'INTEGER'
  const task = sql
    .execRaw(`
      CREATE TABLE IF NOT EXISTS gc_candidates (
        name TEXT PRIMARY KEY,
        first_seen ${intType} NOT NULL,
        last_seen ${intType} NOT NULL
      )
    `)
    .then(() => {
      ensuredCandidatesDrivers.add(sql)
    })
    .finally(() => {
      ensuringCandidatesDrivers.delete(sql)
    })
  ensuringCandidatesDrivers.set(sql, task)
  return task
}

export async function listGcCandidatesAsync(sql: SqlDriverPort): Promise<
  Array<{
    name: string
    first_seen: number
    last_seen: number
  }>
> {
  await ensureCandidatesAsync(sql)
  const rows = await sql.query<{ name: string; first_seen: number | string; last_seen: number | string }>(
    'SELECT name, first_seen, last_seen FROM gc_candidates ORDER BY first_seen',
  )
  return rows.map((row) => ({
    name: String(row.name),
    first_seen: Number(row.first_seen),
    last_seen: Number(row.last_seen),
  }))
}

async function discoverPostgresWorkspaceSchemasAsync(sql: SqlDriverPort): Promise<string[]> {
  const rows = await sql.query<{ nspname?: string }>(
    `SELECT nspname FROM pg_catalog.pg_namespace
     WHERE nspname = 'public' OR (nspname LIKE 'ws\\_%' ESCAPE '\\' AND nspname NOT LIKE '%\\_events' ESCAPE '\\')
     ORDER BY nspname ASC`,
  )
  const schemas = new Set<string>()
  for (const row of rows) {
    const name = typeof row?.nspname === 'string' ? row.nspname.trim() : ''
    if (name) schemas.add(name)
  }
  return [...schemas].sort()
}

async function schemaTableNamesAsync(sql: SqlDriverPort, pgSchema?: string): Promise<Set<string>> {
  if (pgSchema) {
    const rows = await sql.query<{ name?: string }>(
      `SELECT tablename AS name FROM pg_catalog.pg_tables WHERE schemaname = ?`,
      [pgSchema],
    )
    const out = new Set<string>()
    for (const row of rows) {
      if (typeof row?.name === 'string' && row.name) out.add(row.name)
    }
    return out
  }
  const rows = await sql.query<{ name?: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`)
  const out = new Set<string>()
  for (const row of rows) {
    if (typeof row?.name === 'string' && row.name) out.add(row.name)
  }
  return out
}

async function schemaTableColumnNamesAsync(sql: SqlDriverPort, table: string, pgSchema?: string): Promise<string[]> {
  if (pgSchema) {
    const rows = await sql.query<{ name?: string }>(
      `SELECT a.attname AS name
       FROM pg_catalog.pg_class c
       INNER JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       INNER JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
       WHERE n.nspname = ? AND c.relname = ?
       ORDER BY a.attnum ASC`,
      [pgSchema, table],
    )
    return rows.map((r) => String(r.name ?? '')).filter(Boolean)
  }
  const rows = await sql.query<{ name?: string }>(`PRAGMA table_info(${table})`)
  return rows.map((r) => String(r.name ?? '')).filter(Boolean)
}

async function scanBodiesAsync(sql: SqlDriverPort, live: Set<string>, pgSchema?: string): Promise<void> {
  const tables = await schemaTableNamesAsync(sql, pgSchema)
  const tbl = (name: string) => (pgSchema ? `${quotePgIdentifier(pgSchema)}.${quotePgIdentifier(name)}` : name)

  if (tables.has('content_refs')) {
    const rows = await sql.query<{ name: string }>(`SELECT name FROM ${tbl('content_refs')}`)
    for (const row of rows) live.add(row.name)
  }
  if (tables.has('editor_content')) {
    const cols = await schemaTableColumnNamesAsync(sql, 'editor_content', pgSchema)
    if (cols.includes('doc_json')) {
      const rows = await sql.query<{ body?: string; doc_json?: string }>(
        `SELECT body, doc_json FROM ${tbl('editor_content')} WHERE length(body) > 0 OR length(doc_json) > 0`,
      )
      for (const row of rows) {
        if (row.body && mayContainAssetUrl(row.body)) addPrecise(live, row.body)
        if (row.doc_json) scanDocJsonAssets(row.doc_json, live)
      }
    } else if (cols.includes('body')) {
      const rows = await sql.query<{ body?: string }>(
        `SELECT body FROM ${tbl('editor_content')} WHERE length(body) > 0`,
      )
      for (const row of rows) {
        if (row.body && mayContainAssetUrl(row.body)) addPrecise(live, row.body)
      }
    }
  }
  if (tables.has('pages')) {
    const pageCols = await schemaTableColumnNamesAsync(sql, 'pages', pgSchema)
    if (pageCols.includes('notes')) {
      const rows = await sql.query<{ notes?: string }>(`SELECT notes FROM ${tbl('pages')} WHERE length(notes) > 0`)
      for (const row of rows) {
        if (row.notes && mayContainAssetUrl(row.notes)) addPrecise(live, row.notes)
      }
    }
  }
  if (tables.has('editor_blocks')) {
    const rows = await sql.query<{ kind?: string; plugin?: string; attrs_json?: string; content_json?: string }>(
      `SELECT kind, plugin, attrs_json, content_json FROM ${tbl('editor_blocks')}
       WHERE attrs_json NOT IN ('', '{}') OR content_json NOT IN ('', '[]')`,
    )
    for (const row of rows) {
      if (
        row.attrs_json &&
        row.attrs_json !== '{}' &&
        (Boolean(row.kind) || Boolean(row.plugin) || mayContainAssetUrl(row.attrs_json) || BLOCK_ASSET_KEY_RE.test(row.attrs_json))
      ) {
        try {
          const attrs = JSON.parse(row.attrs_json) as Record<string, unknown>
          for (const name of collectBlockDataAssetNames(row.kind ?? '', row.plugin ?? '', attrs.data ?? attrs)) {
            live.add(name)
          }
        } catch {
          /* ignore */
        }
      }
      if (row.content_json && mayContainAssetUrl(row.content_json)) {
        for (const name of collectAssetNames(row.content_json)) live.add(name)
      }
    }
  }
  if (tables.has('page_revisions')) {
    const revCols = await schemaTableColumnNamesAsync(sql, 'page_revisions', pgSchema)
    const hasDocJson = revCols.includes('doc_json')
    const hasBodyEnc = revCols.includes('body_encoding')
    const hasDocEnc = revCols.includes('doc_encoding')
    const hasRecordId = revCols.includes('record_id')
    const hasVersion = revCols.includes('version')
    const hasId = revCols.includes('id')
    const selectParts = [
      hasRecordId ? 'record_id' : `'' AS record_id`,
      'body',
      hasBodyEnc ? 'body_encoding' : `'full' AS body_encoding`,
      hasDocJson ? 'doc_json' : `'' AS doc_json`,
      hasDocEnc ? 'doc_encoding' : `'full' AS doc_encoding`,
    ]
    const orderBy = hasRecordId && hasVersion ? `ORDER BY record_id ASC, version ASC${hasId ? ', id ASC' : ''}` : ''
    const rows = await sql.query<{
      record_id?: string
      body?: string
      body_encoding?: string
      doc_json?: string
      doc_encoding?: string
    }>(`SELECT ${selectParts.join(', ')} FROM ${tbl('page_revisions')} ${orderBy}`)
    let curRecordId = ''
    let curBody = ''
    let curDoc = ''
    for (const row of rows) {
      const recId = String(row.record_id ?? '')
      if (recId !== curRecordId) {
        curRecordId = recId
        curBody = ''
        curDoc = ''
      }
      const rawBody = row.body ?? ''
      const bodyEnc = row.body_encoding || 'full'
      if (bodyEnc === 'diff') {
        addHashedAssetPatterns(live, rawBody)
        curBody = applyCompactDiff(curBody, rawBody)
        if (curBody && mayContainAssetUrl(curBody)) addPrecise(live, curBody)
      } else if (bodyEnc !== 'same') {
        curBody = rawBody
        if (curBody && mayContainAssetUrl(curBody)) addPrecise(live, curBody)
      }
      if (hasDocJson) {
        const rawDoc = row.doc_json ?? ''
        const docEnc = row.doc_encoding || 'full'
        if (docEnc === 'diff') {
          addHashedAssetPatterns(live, rawDoc)
          curDoc = applyCompactDiff(curDoc, rawDoc)
          scanDocJsonAssets(curDoc, live)
        } else if (docEnc !== 'same') {
          curDoc = rawDoc
          scanDocJsonAssets(curDoc, live)
        }
      }
    }
  }
  if (tables.has('channel_messages')) {
    const chCols = await schemaTableColumnNamesAsync(sql, 'channel_messages', pgSchema)
    const hasText = chCols.includes('text')
    const hasAttachments = chCols.includes('attachments_json')
    const hasDeletedAt = chCols.includes('deleted_at')
    if (hasText || hasAttachments) {
      const selectCols = [
        hasText ? 'text' : `'' AS text`,
        hasAttachments ? 'attachments_json' : `'[]' AS attachments_json`,
      ].join(', ')
      const conds: string[] = []
      if (hasText) conds.push('length(text) > 0')
      if (hasAttachments) conds.push(`attachments_json NOT IN ('', '[]')`)
      const filterSql = hasDeletedAt ? `deleted_at = 0 AND (${conds.join(' OR ')})` : conds.join(' OR ')
      const rows = await sql.query<{ text?: string; attachments_json?: string }>(
        `SELECT ${selectCols} FROM ${tbl('channel_messages')} WHERE ${filterSql}`,
      )
      for (const row of rows) {
        if (row.text && mayContainAssetUrl(row.text)) addPrecise(live, row.text)
        if (row.attachments_json && row.attachments_json !== '[]') {
          for (const name of collectAssetNames(row.attachments_json)) live.add(name)
          addHashedAssetPatterns(live, row.attachments_json)
        }
      }
    }
  }
  if (tables.has('record_banners')) {
    const rows = await sql.query<{ html?: string }>(`SELECT html FROM ${tbl('record_banners')} WHERE length(html) > 0`)
    for (const row of rows) {
      if (row.html && mayContainAssetUrl(row.html)) {
        for (const name of collectAssetNames(row.html)) live.add(name)
      }
    }
  }
  if (tables.has('banner_gallery')) {
    const rows = await sql.query<{ html?: string }>(`SELECT html FROM ${tbl('banner_gallery')} WHERE length(html) > 0`)
    for (const row of rows) {
      if (row.html && mayContainAssetUrl(row.html)) {
        for (const name of collectAssetNames(row.html)) live.add(name)
      }
    }
  }
  if (tables.has('block_refs')) {
    const rows = await sql.query<{ name: string }>(`SELECT name FROM ${tbl('block_refs')}`)
    for (const row of rows) live.add(row.name)
  }
  if (tables.has('attachments')) {
    const rows = await sql.query<{ name: string }>(`SELECT name FROM ${tbl('attachments')} WHERE kind = 'core'`)
    for (const row of rows) live.add(row.name)
  }
  if (tables.has('record_views')) {
    const rows = await sql.query<{ views_json?: string; prop_views_json?: string }>(
      `SELECT views_json, prop_views_json FROM ${tbl('record_views')}
       WHERE views_json NOT IN ('', '[]') OR prop_views_json NOT IN ('', '[]')`,
    )
    for (const row of rows) {
      for (const name of collectAssetNames({ views: row.views_json, propViews: row.prop_views_json })) live.add(name)
    }
  }
  if (tables.has('saved_views')) {
    const rows = await sql.query<{ payload_json?: string }>(
      `SELECT payload_json FROM ${tbl('saved_views')}
       WHERE payload_json LIKE '%detailViews%' OR payload_json LIKE '%detailPropViews%'`,
    )
    for (const row of rows) {
      if (!row.payload_json) continue
      try {
        const parsed = JSON.parse(row.payload_json) as { detailViews?: unknown; detailPropViews?: unknown }
        for (const name of collectAssetNames({ views: parsed.detailViews, propViews: parsed.detailPropViews })) {
          live.add(name)
        }
      } catch {
        /* ignore malformed saved_views payload */
      }
    }
  }
}

export async function liveAssetNamesAsync(
  sql: SqlDriverPort,
  opts?: { dataDir?: string; workspace?: string },
): Promise<Set<string>> {
  const live = new Set<string>()
  if (sql.dialect === 'postgres') {
    for (const schema of await discoverPostgresWorkspaceSchemasAsync(sql)) {
      await scanBodiesAsync(sql, live, schema)
    }
  } else {
    await scanBodiesAsync(sql, live)
  }
  scanSkillFiles(opts?.dataDir, live)
  scanPluginReadmes(opts?.workspace, live)
  return live
}

async function loadExistingCandidatesAsync(sql: SqlDriverPort): Promise<Map<string, number>> {
  await ensureCandidatesAsync(sql)
  const rows = await sql.query<{ name: string; first_seen: number | string }>(
    'SELECT name, first_seen FROM gc_candidates',
  )
  const map = new Map<string, number>()
  for (const row of rows) map.set(String(row.name), Number(row.first_seen))
  return map
}

async function deleteGcCandidatesBatchAsync(tx: SqlTx, names: readonly string[]): Promise<void> {
  if (!names.length) return
  for (let i = 0; i < names.length; i += GC_BATCH_CHUNK) {
    const slice = names.slice(i, i + GC_BATCH_CHUNK)
    const ph = slice.map(() => '?').join(', ')
    await tx.execute(`DELETE FROM gc_candidates WHERE name IN (${ph})`, slice)
  }
}

async function upsertGcCandidatesBatchAsync(
  tx: SqlTx,
  items: ReadonlyArray<{ name: string; firstSeen: number }>,
  now: number,
): Promise<void> {
  if (!items.length) return
  for (let i = 0; i < items.length; i += GC_BATCH_CHUNK) {
    const slice = items.slice(i, i + GC_BATCH_CHUNK)
    const values = slice.map(() => '(?, ?, ?)').join(', ')
    const params: Array<string | number> = []
    for (const item of slice) {
      params.push(item.name, item.firstSeen, now)
    }
    await tx.execute(
      `INSERT INTO gc_candidates(name, first_seen, last_seen) VALUES ${values}
       ON CONFLICT(name) DO UPDATE SET last_seen = excluded.last_seen`,
      params,
    )
  }
}

export interface GcAssetsOptions {
  db?: DatabaseSync
  /** Native async SqlDriverPort (preferred in both desktop SQLite and cloud PostgreSQL 16). */
  sql?: SqlDriverPort
  /** Additional SQLite handles (e.g. other workspace shards) to scan for live asset references. */
  extraDbs?: DatabaseSync[]
  /** Optional transaction coordinator to serialize gc_candidates updates with async writers. */
  runInDbTx?: <T>(db: DatabaseSync, fn: () => T | Promise<T>) => Promise<T>
  assetsDir?: string
  /** Optional BlobStorePort (e.g. S3/object storage) used instead of local filesystem scanning/deletion. */
  blob?: BlobStorePort
  /** Optional rootDir override forwarded to `blob.list/head/delete`. */
  blobRootDir?: string
  dataDir?: string
  workspace?: string
  graceMs?: number
  now?: number
  candidateMs?: number
  fuseRatio?: number
  fuseMin?: number
}

type ListedFile = {
  name: string
  path: string
  mtimeMs: number
  graceMs: number
  blobKey?: string
}

type GcPlan = {
  live: Set<string>
  files: ListedFile[]
  pending: ListedFile[]
  doomed: ListedFile[]
  toDrop: string[]
  toUpsert: Array<{ name: string; firstSeen: number }>
  fused: boolean
}

function loadExistingCandidates(db: DatabaseSync): Map<string, number> {
  ensureCandidates(db)
  const existingCandidates = new Map<string, number>()
  for (const row of db.prepare('SELECT name, first_seen FROM gc_candidates').all() as Array<{
    name: string
    first_seen: number
  }>) {
    existingCandidates.set(row.name, Number(row.first_seen))
  }
  return existingCandidates
}

function listLocalAssetFiles(assetsDir: string | undefined, graceMs: number): ListedFile[] {
  if (!assetsDir) return []
  return [
    ...listCasAssetFiles(join(assetsDir, 'hash')).map((file) => ({ ...file, graceMs: 0 })),
    ...listDocAssetFiles(join(assetsDir, 'name')).map((file) => ({ ...file, graceMs })),
  ]
}

function resolveGcBlobRootDir(
  opts: Pick<GcAssetsOptions, 'blob' | 'blobRootDir' | 'assetsDir'>,
): string | undefined {
  if (opts.blobRootDir !== undefined) return opts.blobRootDir || undefined
  // On S3, assets live under canonical hash/ and name/ keys directly under the bucket prefix (no pod-local rootDir).
  if (opts.blob?.driver === 's3') return undefined
  return opts.assetsDir || undefined
}

async function listBlobAssetFiles(
  blob: BlobStorePort,
  opts: {
    rootDir?: string
    graceMs: number
    now: number
    live: Set<string>
    existingCandidates: Map<string, number>
  },
): Promise<ListedFile[]> {
  const blobOpts = opts.rootDir ? { rootDir: opts.rootDir } : undefined
  const keys = await blob.list('', blobOpts)
  const files: ListedFile[] = []
  for (const rawKey of keys) {
    const key = String(rawKey ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
    if (!key || key.endsWith('/')) continue
    // Skip non-asset S3 namespaces (plugin staging roots/, cloud skills/, and cloud plugin releases/)
    if (key.startsWith('roots/') || key.startsWith('skills/') || key.startsWith('plugins/')) continue
    let name: string
    if (key.startsWith('name/')) {
      name = key.slice('name/'.length)
      if (!name || name.includes('/')) continue
    } else if (key.startsWith('hash/')) {
      name = basename(key)
    } else {
      name = basename(key)
    }
    if (!name || name === '.gitkeep' || name.includes('.biu-tmp-')) continue
    if (isHashedAssetName(name)) {
      files.push({
        name,
        path: key,
        mtimeMs: 0,
        graceMs: 0,
        blobKey: key,
      })
      continue
    }
    let mtimeMs = opts.now
    if (!opts.live.has(name) && !opts.existingCandidates.has(name)) {
      try {
        const meta = await blob.head(key, blobOpts)
        if (meta?.updatedAt !== undefined && Number.isFinite(meta.updatedAt) && meta.updatedAt > 0) {
          mtimeMs = meta.updatedAt
        }
      } catch {
        /* keep conservative default mtimeMs = now */
      }
    }
    files.push({
      name,
      path: key,
      mtimeMs,
      graceMs: opts.graceMs,
      blobKey: key,
    })
  }
  return files
}

function buildGcPlanFromFiles(
  files: ListedFile[],
  live: Set<string>,
  existingCandidates: Map<string, number>,
  opts: { now: number; candidateMs: number; fuseRatio: number; fuseMin: number },
): GcPlan {
  const pending: ListedFile[] = []
  const doomed: ListedFile[] = []
  const toDrop: string[] = []
  const toUpsert: Array<{ name: string; firstSeen: number }> = []
  for (const file of files) {
    if (live.has(file.name)) {
      if (existingCandidates.has(file.name)) toDrop.push(file.name)
      continue
    }
    const existingFirst = existingCandidates.get(file.name)
    const first = existingFirst || Math.max(opts.now, file.mtimeMs + file.graceMs)
    if (first > opts.now) continue
    toUpsert.push({ name: file.name, firstSeen: first })
    if (opts.now - first < opts.candidateMs) {
      pending.push({ ...file, mtimeMs: first })
      continue
    }
    doomed.push(file)
  }
  const fused = doomed.length > 0 && files.length >= opts.fuseMin && doomed.length / files.length > opts.fuseRatio
  return { live, files, pending, doomed, toDrop, toUpsert, fused }
}

function planGc(opts: GcAssetsOptions): GcPlan {
  if (!opts.db) throw new Error('previewGcCasAssets requires a sync DatabaseSync handle; use previewGcCasAssetsAsync with sql')
  const graceMs = opts.graceMs ?? ASSET_GC_GRACE_MS
  const candidateMs = opts.candidateMs ?? ASSET_GC_CANDIDATE_MS
  const fuseRatio = opts.fuseRatio ?? ASSET_GC_FUSE_RATIO
  const fuseMin = opts.fuseMin ?? ASSET_GC_FUSE_MIN
  const now = opts.now ?? Date.now()
  const live = liveAssetNames(opts.db, { dataDir: opts.dataDir, workspace: opts.workspace, extraDbs: opts.extraDbs })
  const existingCandidates = loadExistingCandidates(opts.db)
  const files = listLocalAssetFiles(opts.assetsDir, graceMs)
  return buildGcPlanFromFiles(files, live, existingCandidates, { now, candidateMs, fuseRatio, fuseMin })
}

async function planGcAsync(opts: GcAssetsOptions): Promise<GcPlan> {
  const graceMs = opts.graceMs ?? ASSET_GC_GRACE_MS
  const candidateMs = opts.candidateMs ?? ASSET_GC_CANDIDATE_MS
  const fuseRatio = opts.fuseRatio ?? ASSET_GC_FUSE_RATIO
  const fuseMin = opts.fuseMin ?? ASSET_GC_FUSE_MIN
  const now = opts.now ?? Date.now()
  if (opts.sql) {
    const liveOpts = { dataDir: opts.dataDir, workspace: opts.workspace }
    const liveBefore = await liveAssetNamesAsync(opts.sql, liveOpts)
    const existingCandidates = await loadExistingCandidatesAsync(opts.sql)
    const files = opts.blob
      ? await listBlobAssetFiles(opts.blob, {
          rootDir: resolveGcBlobRootDir(opts),
          graceMs,
          now,
          live: liveBefore,
          existingCandidates,
        })
      : listLocalAssetFiles(opts.assetsDir, graceMs)
    const live = opts.blob ? await liveAssetNamesAsync(opts.sql, liveOpts) : liveBefore
    return buildGcPlanFromFiles(files, live, existingCandidates, { now, candidateMs, fuseRatio, fuseMin })
  }
  if (!opts.db) throw new Error('gcCasAssetsAsync requires either sql (SqlDriverPort) or db (DatabaseSync)')
  const liveOpts = { dataDir: opts.dataDir, workspace: opts.workspace, extraDbs: opts.extraDbs }
  const liveBefore = liveAssetNames(opts.db, liveOpts)
  const existingCandidates = loadExistingCandidates(opts.db)
  const files = opts.blob
    ? await listBlobAssetFiles(opts.blob, {
        rootDir: resolveGcBlobRootDir(opts),
        graceMs,
        now,
        live: liveBefore,
        existingCandidates,
      })
    : listLocalAssetFiles(opts.assetsDir, graceMs)
  // Re-scan live references after async blob listing so concurrent uploads during listing are never doomed.
  const live = opts.blob ? liveAssetNames(opts.db, liveOpts) : liveBefore
  return buildGcPlanFromFiles(files, live, existingCandidates, { now, candidateMs, fuseRatio, fuseMin })
}

export function previewGcCasAssets(opts: GcAssetsOptions) {
  const plan = planGc(opts)
  return {
    live: [...plan.live].sort(),
    pending: plan.pending.map((file) => file.name).sort(),
    doomed: plan.doomed.map((file) => file.name).sort(),
    fused: plan.fused,
    files: plan.files.length,
  }
}

export async function previewGcCasAssetsAsync(opts: GcAssetsOptions) {
  const plan = await planGcAsync(opts)
  return {
    live: [...plan.live].sort(),
    pending: plan.pending.map((file) => file.name).sort(),
    doomed: plan.doomed.map((file) => file.name).sort(),
    fused: plan.fused,
    files: plan.files.length,
  }
}

function dbMutationFingerprint(db: DatabaseSync): string {
  if (isPostgresHandle(db)) {
    try {
      const row = db
        .prepare(
          `SELECT
             (COALESCE(xact_commit, 0) + COALESCE(xact_rollback, 0)) AS xacts,
             (COALESCE(tup_inserted, 0) + COALESCE(tup_updated, 0) + COALESCE(tup_deleted, 0)) AS tups
           FROM pg_catalog.pg_stat_database
           WHERE datname = current_database()`,
        )
        .get() as { xacts?: number | string; tups?: number | string } | undefined
      if (row && (row.xacts !== undefined || row.tups !== undefined)) {
        return `pg:${row.xacts ?? 0}:${row.tups ?? 0}`
      }
    } catch {
      /* fall through to unique token so PG re-scans safely on every yield */
    }
    return `pg-uncached:${Date.now()}:${Math.random()}`
  }
  try {
    const row = db
      .prepare('SELECT (SELECT data_version FROM pragma_data_version) AS dv, total_changes() AS tc')
      .get() as { dv?: number; tc?: number } | undefined
    return `${Number(row?.dv ?? 0)}:${Number(row?.tc ?? 0)}`
  } catch {
    return `${Date.now()}:${Math.random()}`
  }
}

function fileStatStamp(path: string): string {
  try {
    const st = statSync(path)
    return `${st.ino}:${st.size}:${Math.trunc(st.mtimeMs)}`
  } catch {
    return ''
  }
}

function liveScanFingerprint(
  db: DatabaseSync,
  opts: { dataDir?: string; workspace?: string; extraDbs?: DatabaseSync[] },
  shardPaths: readonly string[],
): string {
  const parts: string[] = [dbMutationFingerprint(db)]
  for (const extra of opts.extraDbs ?? []) {
    if (extra && extra !== db) parts.push(dbMutationFingerprint(extra))
  }
  for (const shardPath of shardPaths) {
    parts.push(`${shardPath}=${fileStatStamp(shardPath)}|${fileStatStamp(`${shardPath}-wal`)}`)
  }
  return parts.join('\n')
}

const GC_BATCH_CHUNK = 200

function deleteGcCandidatesBatch(db: DatabaseSync, names: readonly string[]) {
  if (!names.length) return
  for (let i = 0; i < names.length; i += GC_BATCH_CHUNK) {
    const slice = names.slice(i, i + GC_BATCH_CHUNK)
    const ph = slice.map(() => '?').join(', ')
    db.prepare(`DELETE FROM gc_candidates WHERE name IN (${ph})`).run(...slice)
  }
}

function upsertGcCandidatesBatch(
  db: DatabaseSync,
  items: ReadonlyArray<{ name: string; firstSeen: number }>,
  now: number,
) {
  if (!items.length) return
  for (let i = 0; i < items.length; i += GC_BATCH_CHUNK) {
    const slice = items.slice(i, i + GC_BATCH_CHUNK)
    const values = slice.map(() => '(?, ?, ?)').join(', ')
    const params: Array<string | number> = []
    for (const item of slice) {
      params.push(item.name, item.firstSeen, now)
    }
    db.prepare(
      `INSERT INTO gc_candidates(name, first_seen, last_seen) VALUES ${values}
       ON CONFLICT(name) DO UPDATE SET last_seen = excluded.last_seen`,
    ).run(...params)
  }
}

export async function gcCasAssetsAsync(opts: GcAssetsOptions) {
  const now = opts.now ?? Date.now()
  const plan = await planGcAsync(opts)
  if (opts.sql) {
    const sql = opts.sql
    if (plan.toDrop.length > 0 || plan.toUpsert.length > 0) {
      await ensureCandidatesAsync(sql)
      await sql.transaction(async (tx) => {
        await deleteGcCandidatesBatchAsync(tx, plan.toDrop)
        await upsertGcCandidatesBatchAsync(tx, plan.toUpsert, now)
      })
    }
    if (plan.fused) {
      console.warn(
        `[asset-gc] fuse: skip deleting ${plan.doomed.length}/${plan.files.length} files (${plan.doomed.map((file) => file.name).join(', ')})`,
      )
      return { deleted: [] as string[], fused: true, pending: plan.pending.map((file) => file.name) }
    }
    const deleted: string[] = []
    const resurrected: string[] = []
    const resolvedBlobRootDir = resolveGcBlobRootDir(opts)
    const blobOpts = resolvedBlobRootDir ? { rootDir: resolvedBlobRootDir } : undefined
    if (plan.doomed.length > 0) {
      const liveOpts = { dataDir: opts.dataDir, workspace: opts.workspace }
      for (const file of plan.doomed) {
        const latestLive = await liveAssetNamesAsync(sql, liveOpts)
        if (latestLive.has(file.name)) {
          resurrected.push(file.name)
          continue
        }
        try {
          if (opts.blob && file.blobKey !== undefined) {
            const removed = await opts.blob.delete(file.blobKey, blobOpts)
            if (removed) {
              deleted.push(file.name)
              console.info(`[asset-gc] deleted ${file.name} blobKey=${file.blobKey}`)
            }
          } else {
            await unlink(file.path)
            deleted.push(file.name)
            console.info(`[asset-gc] deleted ${file.name} path=${file.path}`)
          }
        } catch {
          /* gone */
        }
      }
    }
    const toClear = [...deleted, ...resurrected]
    if (toClear.length > 0) {
      await sql.transaction(async (tx) => {
        await deleteGcCandidatesBatchAsync(tx, toClear)
      })
    }
    return { deleted, fused: false, pending: plan.pending.map((file) => file.name) }
  }

  if (!opts.db) throw new Error('gcCasAssetsAsync requires either sql (SqlDriverPort) or db (DatabaseSync)')
  const liveOpts = { dataDir: opts.dataDir, workspace: opts.workspace, extraDbs: opts.extraDbs }
  if (plan.toDrop.length > 0 || plan.toUpsert.length > 0) {
    await runGcDbTx(opts.db, opts.runInDbTx, () => {
      deleteGcCandidatesBatch(opts.db!, plan.toDrop)
      upsertGcCandidatesBatch(opts.db!, plan.toUpsert, now)
    })
  }
  if (plan.fused) {
    console.warn(
      `[asset-gc] fuse: skip deleting ${plan.doomed.length}/${plan.files.length} files (${plan.doomed.map((file) => file.name).join(', ')})`,
    )
    return { deleted: [] as string[], fused: true, pending: plan.pending.map((file) => file.name) }
  }
  const deleted: string[] = []
  const resurrected: string[] = []
  const resolvedBlobRootDir = resolveGcBlobRootDir(opts)
  const blobOpts = resolvedBlobRootDir ? { rootDir: resolvedBlobRootDir } : undefined
  if (plan.doomed.length > 0) {
    const shardPaths = isPostgresHandle(opts.db)
      ? []
      : discoverShardSqlitePaths(resolveRootDataDir(opts.db, opts.dataDir), resolveDbFilePath(opts.db))
    // Snapshot live references once right before the delete loop, then only re-scan if any DB/shard actually mutates
    // across async unlink/blob.delete yields (eliminating O(D*N) full-database scans while preserving TOCTOU safety).
    let lastFingerprint = liveScanFingerprint(opts.db, liveOpts, shardPaths)
    let latestLive = liveAssetNames(opts.db, liveOpts)
    for (const file of plan.doomed) {
      const curFingerprint = liveScanFingerprint(opts.db, liveOpts, shardPaths)
      if (curFingerprint !== lastFingerprint) {
        lastFingerprint = curFingerprint
        latestLive = liveAssetNames(opts.db, liveOpts)
      }
      if (latestLive.has(file.name)) {
        resurrected.push(file.name)
        continue
      }
      try {
        if (opts.blob && file.blobKey !== undefined) {
          const removed = await opts.blob.delete(file.blobKey, blobOpts)
          if (removed) {
            deleted.push(file.name)
            console.info(`[asset-gc] deleted ${file.name} blobKey=${file.blobKey}`)
          }
        } else {
          await unlink(file.path)
          deleted.push(file.name)
          console.info(`[asset-gc] deleted ${file.name} path=${file.path}`)
        }
      } catch {
        /* gone */
      }
    }
  }
  const toClear = [...deleted, ...resurrected]
  if (toClear.length > 0) {
    await runGcDbTx(opts.db, opts.runInDbTx, () => {
      deleteGcCandidatesBatch(opts.db!, toClear)
    })
  }
  return { deleted, fused: false, pending: plan.pending.map((file) => file.name) }
}

export async function gcCasAssets(opts: GcAssetsOptions) {
  return gcCasAssetsAsync(opts)
}

export function workspaceFromSqlite(path: string) {
  if (!path || path === ':memory:') return { dataDir: undefined, workspace: undefined }
  const dataDir = dirname(path)
  return { dataDir, workspace: dirname(dataDir) }
}
