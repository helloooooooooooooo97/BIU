import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import {
  bindSql,
  executeBatchInsert,
  executeNativeOrFallback,
  inListSql,
  upsertSql,
} from './sql-portable.ts'

type SqlConn = SqlDriverPort | SqlTx

export const ASSET_NAME_RE = /^[\p{L}\p{N}._-]+$/u

export const UPSERT_ATTACHMENT_SQL = `INSERT INTO attachments (name, etag, mime, bytes, kind, storage, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET
       etag = excluded.etag,
       mime = excluded.mime,
       bytes = excluded.bytes,
       storage = excluded.storage,
       kind = CASE WHEN attachments.kind = 'core' OR excluded.kind = 'core' THEN 'core' ELSE excluded.kind END`

export async function upsertAttachmentRowAsync(
  conn: SqlConn,
  row: { name: string; etag: string; mime: string; bytes: number; kind?: string; storage?: string },
): Promise<void> {
  const kind = row.kind === 'core' ? 'core' : 'asset'
  const storage = row.storage === 'name' || row.storage === 'doc' ? 'name' : 'hash'
  const sql = upsertSql({
    table: 'attachments',
    columns: ['name', 'etag', 'mime', 'bytes', 'kind', 'storage', 'created_at'],
    dialect: conn.dialect,
    conflictColumns: ['name'],
    updateColumns: ['etag', 'mime', 'bytes', 'storage', 'kind'],
    updateExpressions: {
      kind: "CASE WHEN attachments.kind = 'core' OR EXCLUDED.kind = 'core' THEN 'core' ELSE EXCLUDED.kind END",
    },
  })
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
  if (!opts?.skipDelete) {
    const del = bindSql(conn.dialect)`DELETE FROM block_refs WHERE collection = ${collection} AND record_id = ${pageId}`
    await executeNativeOrFallback(conn, del.sql, del.params)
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
    const inClause = inListSql(conn.dialect, coreList, 1, 'text')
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
