import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import { requireLocalSqliteBridge, type SqliteDbHandle } from '@biu/host-runtime/sqlite-bridge'
import {
  executeBatchInsert,
  executeNativeOrFallback,
  inListSql,
  placeholders,
} from './sql-portable.ts'

type DatabaseSync = SqliteDbHandle
type SqlConn = SqlDriverPort | SqlTx

export const ASSET_NAME_RE = /^[\p{L}\p{N}._-]+$/u

export function ensureRefTables(db: DatabaseSync) {
  requireLocalSqliteBridge('ensureRefTables').ensureBiuAssetSchema(db)
}

export const UPSERT_ATTACHMENT_SQL = `INSERT INTO attachments (name, etag, mime, bytes, kind, storage, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET
       etag = excluded.etag,
       mime = excluded.mime,
       bytes = excluded.bytes,
       storage = excluded.storage,
       kind = CASE WHEN attachments.kind = 'core' OR excluded.kind = 'core' THEN 'core' ELSE excluded.kind END`

export function upsertAttachmentRow(
  db: DatabaseSync,
  row: { name: string; etag: string; mime: string; bytes: number; kind?: string; storage?: string },
  opts?: { skipEnsureSchema?: boolean },
) {
  if (!opts?.skipEnsureSchema) ensureRefTables(db)
  const kind = row.kind === 'core' ? 'core' : 'asset'
  const storage = row.storage === 'name' || row.storage === 'doc' ? 'name' : 'hash'
  db.prepare(UPSERT_ATTACHMENT_SQL).run(row.name, row.etag, row.mime, row.bytes, kind, storage, Date.now())
}

export function replacePageBlockRefs(
  db: DatabaseSync,
  collection: string,
  pageId: string,
  blocks: Array<{ blockId: string; names: Iterable<string> }>,
  opts?: { skipEnsureSchema?: boolean },
) {
  if (!opts?.skipEnsureSchema) ensureRefTables(db)
  db.prepare(`DELETE FROM block_refs WHERE collection = ? AND record_id = ?`).run(collection, pageId)
  const insert = db.prepare(
    'INSERT INTO block_refs (collection, record_id, block_id, name, source) VALUES (?, ?, ?, ?, ?)',
  )
  const core = new Set<string>()
  for (const block of blocks) {
    for (const raw of block.names) {
      const name = String(raw).replace(/^assets\//, '')
      if (!ASSET_NAME_RE.test(name)) continue
      insert.run(collection, pageId, block.blockId, name, `block:${block.blockId}:core`)
      core.add(name)
    }
  }
  if (core.size > 0) {
    const markCore = db.prepare(`UPDATE attachments SET kind = 'core' WHERE name = ?`)
    for (const name of core) markCore.run(name)
  }
}

export async function upsertAttachmentRowAsync(
  conn: SqlConn,
  row: { name: string; etag: string; mime: string; bytes: number; kind?: string; storage?: string },
): Promise<void> {
  const kind = row.kind === 'core' ? 'core' : 'asset'
  const storage = row.storage === 'name' || row.storage === 'doc' ? 'name' : 'hash'
  const ph = placeholders(conn.dialect, 7)
  const sql = `INSERT INTO attachments (name, etag, mime, bytes, kind, storage, created_at)
     VALUES (${ph})
     ON CONFLICT (name) DO UPDATE SET
       etag = EXCLUDED.etag,
       mime = EXCLUDED.mime,
       bytes = EXCLUDED.bytes,
       storage = EXCLUDED.storage,
       kind = CASE WHEN attachments.kind = 'core' OR EXCLUDED.kind = 'core' THEN 'core' ELSE EXCLUDED.kind END`
  await executeNativeOrFallback(conn, sql, [
    row.name,
    row.etag,
    row.mime,
    row.bytes,
    kind,
    storage,
    Date.now(),
  ])
}

export async function replacePageBlockRefsAsync(
  conn: SqlConn,
  collection: string,
  pageId: string,
  blocks: Array<{ blockId: string; names: Iterable<string> }>,
  opts?: { skipDelete?: boolean },
): Promise<void> {
  const d = conn.dialect
  if (!opts?.skipDelete) {
    const delSql =
      d === 'postgres'
        ? 'DELETE FROM block_refs WHERE collection = $1 AND record_id = $2'
        : 'DELETE FROM block_refs WHERE collection = ? AND record_id = ?'
    await executeNativeOrFallback(conn, delSql, [collection, pageId])
  }

  const rows: Array<readonly [string, string, string, string, string]> = []
  const seenKey = new Set<string>()
  const core = new Set<string>()
  for (const block of blocks) {
    const source = `block:${block.blockId}:core`
    for (const raw of block.names) {
      const name = String(raw).replace(/^assets\//, '')
      if (!ASSET_NAME_RE.test(name)) continue
      const dedupKey = `${block.blockId}\0${name}`
      if (seenKey.has(dedupKey)) continue
      seenKey.add(dedupKey)
      rows.push([collection, pageId, block.blockId, name, source])
      core.add(name)
    }
  }

  if (rows.length > 0) {
    await executeBatchInsert(conn, {
      table: 'block_refs',
      columns: ['collection', 'record_id', 'block_id', 'name', 'source'],
      rows,
      conflictColumns: ['collection', 'record_id', 'block_id', 'name', 'source'],
      onConflict: 'nothing',
    })
  }

  if (core.size > 0) {
    const coreList = [...core]
    const inClause = inListSql(d, coreList, 1, 'text')
    await executeNativeOrFallback(
      conn,
      `UPDATE attachments SET kind = 'core' WHERE name ${inClause.sql}`,
      inClause.params,
    )
  }
}

export function parseFrontmatterBody(text: string) {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return normalized
  const end = normalized.indexOf('\n---', 3)
  if (end < 0) return normalized
  return normalized.slice(end + 4).replace(/^[^\n]*\n?/, '').trim()
}
