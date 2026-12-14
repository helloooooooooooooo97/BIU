import type { SqliteDbHandle } from '@biu/host-runtime/sqlite-bridge'

type DatabaseSync = SqliteDbHandle

import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import {
  isEditorDoc,
  parseMarkdownBlocks,
  type EditorDoc,
} from '@biu/type-file-system/editor-doc'
import * as Y from 'yjs'
import {
  inspectTableColumnNames as tableColumnNames,
  inspectTableNames as tableNames,
  isDbInTransaction as isSqliteInTransaction,
  runDbSyncTx as runSqliteSyncTx,
  unwrapHandle as unwrapSqliteHandle,
} from './bridge-helpers.ts'
import {
  executeNativeOrFallback,
  placeholders,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
  toByteParam,
  toUint8Array as portableToUint8Array,
} from './sql-portable.ts'
import { editorDocToYDoc } from './yjs-doc-codec.ts'

export type YjsSqlConn = SqlDriverPort | SqlTx

function runYjsReadSnapshot<T>(db: DatabaseSync, run: () => T): T {
  if (isSqliteInTransaction(db)) return run()
  db.exec('BEGIN')
  try {
    const res = run()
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

const yjsTablesReady = new WeakSet<DatabaseSync>()

export function hasEditorYjsTables(db: DatabaseSync): boolean {
  const raw = unwrapSqliteHandle(db)
  if (yjsTablesReady.has(raw)) return true
  const names = tableNames(db)
  if (!names.includes('editor_yjs_snapshots') || !names.includes('editor_yjs_updates')) {
    return false
  }
  yjsTablesReady.add(raw)
  return true
}

function toUint8Array(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) {
    return Uint8Array.from(raw)
  }
  if (ArrayBuffer.isView(raw)) {
    return Uint8Array.from(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength))
  }
  if (raw instanceof ArrayBuffer || Object.prototype.toString.call(raw) === '[object ArrayBuffer]') {
    return new Uint8Array((raw as ArrayBuffer).slice(0))
  }
  return new Uint8Array(0)
}

function toSqliteBlob(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function readLegacyGenesisDoc(
  db: DatabaseSync,
  collection: string,
  recordId: string,
): EditorDoc {
  const names = tableNames(db)
  if (names.includes('editor_content')) {
    const cols = tableColumnNames(db, 'editor_content')
    if (cols.includes('doc_json')) {
      const row = db
        .prepare('SELECT body, doc_json FROM editor_content WHERE collection = ? AND record_id = ?')
        .get(collection, recordId) as { body?: string; doc_json?: string } | undefined
      if (row) {
        const rawDocJson = String(row.doc_json ?? '').trim()
        if (rawDocJson) {
          try {
            const parsed = JSON.parse(rawDocJson) as unknown
            if (isEditorDoc(parsed)) return parsed
          } catch {
            /* fall back to body */
          }
        }
        const body = String(row.body ?? '')
        if (body) return parseMarkdownBlocks(body).doc
      }
    } else {
      const row = db
        .prepare('SELECT body FROM editor_content WHERE collection = ? AND record_id = ?')
        .get(collection, recordId) as { body?: string } | undefined
      const body = String(row?.body ?? '')
      if (body) return parseMarkdownBlocks(body).doc
    }
  }
  return { type: 'doc', content: [] }
}

type SnapshotRow = {
  snapshot_blob: Uint8Array
  head_seq: number
  compacted_seq: number
  projected_seq: number
}

function readSnapshotRow(
  db: DatabaseSync,
  collection: string,
  recordId: string,
): SnapshotRow | null {
  const row = db
    .prepare(
      `SELECT snapshot_blob, head_seq, compacted_seq, projected_seq
       FROM editor_yjs_snapshots
       WHERE collection = ? AND record_id = ?`,
    )
    .get(collection, recordId) as SnapshotRow | undefined
  if (!row) return null
  return {
    snapshot_blob: toUint8Array(row.snapshot_blob),
    head_seq: Number(row.head_seq) || 0,
    compacted_seq: Number(row.compacted_seq) || 0,
    projected_seq: Number(row.projected_seq) || 0,
  }
}

export type YjsWatermarks = {
  headSeq: number
  compactedSeq: number
  projectedSeq: number
}

export type EnsureYjsGenesisResult = YjsWatermarks & {
  created: boolean
  snapshotBlob: Uint8Array
}

export type LoadYjsDocStateResult = YjsWatermarks & {
  ydoc: Y.Doc
  mergedSnapshot: Uint8Array
}

export type AppendYjsUpdateResult = YjsWatermarks & {
  docSeq: number
}

export type CompactYjsDocResult = {
  compacted: boolean
  compactedSeq: number
  headSeq: number
  deletedUpdates: number
}

export function hasYjsSnapshot(
  db: DatabaseSync,
  collection: string,
  recordId: string,
): boolean {
  if (!hasEditorYjsTables(db)) return false
  const row = db
    .prepare('SELECT 1 AS ok FROM editor_yjs_snapshots WHERE collection = ? AND record_id = ? LIMIT 1')
    .get(collection, recordId) as { ok?: number } | undefined
  return Boolean(row)
}

/**
 * Guarantee a single genesis Yjs snapshot row exists for `(collection, recordId)` (Invariant I6: SingleGenesis).
 *
 * When no snapshot exists, reads legacy `editor_content` (`doc_json` or `body`), encodes a genesis `Y.Doc`
 * with a standard random `clientID`, and executes `INSERT OR IGNORE INTO editor_yjs_snapshots` with
 * `head_seq = 0, compacted_seq = 0, projected_seq = 0`.
 */
export function ensureYjsGenesis(
  db: DatabaseSync,
  collection: string,
  recordId: string,
  opts?: { transaction?: boolean; initialDoc?: EditorDoc },
): EnsureYjsGenesisResult {
  if (!hasEditorYjsTables(db)) {
    throw new Error('editor_yjs_snapshots / editor_yjs_updates tables missing')
  }
  return runSqliteSyncTx(db, opts?.transaction, () => {
    const existing = readSnapshotRow(db, collection, recordId)
    if (existing) {
      return {
        created: false,
        headSeq: existing.head_seq,
        compactedSeq: existing.compacted_seq,
        projectedSeq: existing.projected_seq,
        snapshotBlob: existing.snapshot_blob,
      }
    }

    const legacyDoc = opts?.initialDoc ?? readLegacyGenesisDoc(db, collection, recordId)
    const ydoc = editorDocToYDoc(legacyDoc, { origin: 'genesis' })
    let encoded: Uint8Array
    try {
      encoded = Y.encodeStateAsUpdate(ydoc)
    } finally {
      ydoc.destroy()
    }

    const now = Date.now()
    const insertRes = db
      .prepare(
        `INSERT OR IGNORE INTO editor_yjs_snapshots (
           collection, record_id, snapshot_blob, head_seq, compacted_seq, projected_seq, updated_at
         ) VALUES (?, ?, ?, 0, 0, 0, ?)`,
      )
      .run(collection, recordId, toSqliteBlob(encoded), now)

    const created = Number(insertRes.changes) > 0
    const persisted = readSnapshotRow(db, collection, recordId)
    if (!persisted) {
      throw new Error(`Failed to persist Yjs genesis snapshot for ${collection}/${recordId}`)
    }
    return {
      created,
      headSeq: persisted.head_seq,
      compactedSeq: persisted.compacted_seq,
      projectedSeq: persisted.projected_seq,
      snapshotBlob: persisted.snapshot_blob,
    }
  })
}

/**
 * Load the full current `Y.Doc` state by applying `snapshot_blob` followed by all updates
 * with `doc_seq > compacted_seq` in `doc_seq ASC` order.
 */
export function loadYjsDocState(
  db: DatabaseSync,
  collection: string,
  recordId: string,
  opts?: { autoGenesis?: boolean },
): LoadYjsDocStateResult {
  if (!hasEditorYjsTables(db)) {
    throw new Error('editor_yjs_snapshots / editor_yjs_updates tables missing')
  }

  const autoGenesis = opts?.autoGenesis !== false
  if (autoGenesis && !hasYjsSnapshot(db, collection, recordId)) {
    ensureYjsGenesis(db, collection, recordId)
  }

  const loaded = runYjsReadSnapshot(db, () => {
    const snap = readSnapshotRow(db, collection, recordId)
    if (!snap) return null
    const updates = db
      .prepare(
        `SELECT doc_seq, update_blob
         FROM editor_yjs_updates
         WHERE collection = ? AND record_id = ? AND doc_seq > ?
         ORDER BY doc_seq ASC`,
      )
      .all(collection, recordId, snap.compacted_seq) as Array<{
      doc_seq: number
      update_blob: Uint8Array
    }>
    return {
      snap,
      updateBlobs: updates.map((row) => toUint8Array(row.update_blob)),
    }
  })

  if (!loaded) {
    const ydoc = new Y.Doc({ gc: true })
    return {
      ydoc,
      headSeq: 0,
      compactedSeq: 0,
      projectedSeq: 0,
      mergedSnapshot: Y.encodeStateAsUpdate(ydoc),
    }
  }

  const ydoc = new Y.Doc({ gc: true })
  const blobs: Uint8Array[] = []
  if (loaded.snap.snapshot_blob.byteLength > 0) {
    Y.applyUpdate(ydoc, loaded.snap.snapshot_blob, 'storage-load')
    blobs.push(loaded.snap.snapshot_blob)
  }
  for (const blob of loaded.updateBlobs) {
    if (blob.byteLength > 0) {
      Y.applyUpdate(ydoc, blob, 'storage-load')
      blobs.push(blob)
    }
  }
  const mergedSnapshot =
    blobs.length === 0
      ? Y.encodeStateAsUpdate(ydoc)
      : blobs.length === 1
        ? blobs[0]!
        : Y.mergeUpdates(blobs)

  return {
    ydoc,
    headSeq: loaded.snap.head_seq,
    compactedSeq: loaded.snap.compacted_seq,
    projectedSeq: loaded.snap.projected_seq,
    mergedSnapshot,
  }
}

/**
 * Append a binary Yjs update atomically:
 * ensures the genesis snapshot row exists, increments `head_seq = head_seq + 1`,
 * and inserts the update into `editor_yjs_updates` with `doc_seq = head_seq`.
 */
export function appendYjsUpdate(
  db: DatabaseSync,
  collection: string,
  recordId: string,
  updateBlob: Uint8Array,
  origin = '',
  opts?: { transaction?: boolean },
): AppendYjsUpdateResult {
  if (!hasEditorYjsTables(db)) {
    throw new Error('editor_yjs_snapshots / editor_yjs_updates tables missing')
  }
  const blob = toUint8Array(updateBlob)
  const originText = String(origin ?? '')

  return runSqliteSyncTx(db, opts?.transaction, () => {
    ensureYjsGenesis(db, collection, recordId, { transaction: false })
    const now = Date.now()
    const updated = db
      .prepare(
        `UPDATE editor_yjs_snapshots
         SET head_seq = head_seq + 1, updated_at = ?
         WHERE collection = ? AND record_id = ?
         RETURNING head_seq, compacted_seq, projected_seq`,
      )
      .get(now, collection, recordId) as
      | { head_seq: number; compacted_seq: number; projected_seq: number }
      | undefined
    if (!updated) {
      throw new Error(`Yjs snapshot row missing during append for ${collection}/${recordId}`)
    }
    const headSeq = Number(updated.head_seq)
    const compactedSeq = Number(updated.compacted_seq) || 0
    const projectedSeq = Number(updated.projected_seq) || 0

    db.prepare(
      `INSERT INTO editor_yjs_updates (collection, record_id, doc_seq, origin, update_blob, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(collection, recordId, headSeq, originText, toSqliteBlob(blob), now)

    return {
      docSeq: headSeq,
      headSeq,
      compactedSeq,
      projectedSeq,
    }
  })
}

/**
 * Monotonically compact uncompacted updates (`doc_seq > compacted_seq`) into `snapshot_blob`
 * via `Y.mergeUpdates([snapshot_blob, ...updates])` (Invariant I7: MonotonicCompaction & NoLostUpdate).
 *
 * Advances `compacted_seq = maxSeq`, strictly deletes ONLY `doc_seq <= maxSeq`,
 * and never alters `head_seq` or `projected_seq`.
 */
export function compactYjsDoc(
  db: DatabaseSync,
  collection: string,
  recordId: string,
  opts?: { minUpdates?: number; transaction?: boolean },
): CompactYjsDocResult {
  if (!hasEditorYjsTables(db)) {
    return { compacted: false, compactedSeq: 0, headSeq: 0, deletedUpdates: 0 }
  }
  const minUpdates = Math.max(1, Math.floor(opts?.minUpdates ?? 1))

  return runSqliteSyncTx(db, opts?.transaction, () => {
    const snap = readSnapshotRow(db, collection, recordId)
    if (!snap) {
      return { compacted: false, compactedSeq: 0, headSeq: 0, deletedUpdates: 0 }
    }

    const updates = db
      .prepare(
        `SELECT doc_seq, update_blob
         FROM editor_yjs_updates
         WHERE collection = ? AND record_id = ? AND doc_seq > ?
         ORDER BY doc_seq ASC`,
      )
      .all(collection, recordId, snap.compacted_seq) as Array<{
      doc_seq: number
      update_blob: Uint8Array
    }>

    if (updates.length < minUpdates) {
      return {
        compacted: false,
        compactedSeq: snap.compacted_seq,
        headSeq: snap.head_seq,
        deletedUpdates: 0,
      }
    }

    const maxSeq = Number(updates[updates.length - 1]!.doc_seq)
    if (maxSeq <= snap.compacted_seq || maxSeq > snap.head_seq) {
      return {
        compacted: false,
        compactedSeq: snap.compacted_seq,
        headSeq: snap.head_seq,
        deletedUpdates: 0,
      }
    }

    const blobs: Uint8Array[] = []
    if (snap.snapshot_blob.byteLength > 0) {
      blobs.push(snap.snapshot_blob)
    }
    for (const row of updates) {
      const b = toUint8Array(row.update_blob)
      if (b.byteLength > 0) blobs.push(b)
    }
    const mergedBlob =
      blobs.length === 0
        ? snap.snapshot_blob
        : blobs.length === 1
          ? blobs[0]!
          : Y.mergeUpdates(blobs)

    const now = Date.now()
    db.prepare(
      `UPDATE editor_yjs_snapshots
       SET snapshot_blob = ?, compacted_seq = ?, updated_at = ?
       WHERE collection = ? AND record_id = ? AND compacted_seq < ?`,
    ).run(toSqliteBlob(mergedBlob), maxSeq, now, collection, recordId, maxSeq)

    const delRes = db
      .prepare(
        `DELETE FROM editor_yjs_updates
         WHERE collection = ? AND record_id = ? AND doc_seq <= ?`,
      )
      .run(collection, recordId, maxSeq)

    return {
      compacted: true,
      compactedSeq: maxSeq,
      headSeq: snap.head_seq,
      deletedUpdates: Number(delRes.changes) || 0,
    }
  })
}

export function readYjsWatermarks(
  db: DatabaseSync,
  collection: string,
  recordId: string,
): YjsWatermarks | null {
  if (!hasEditorYjsTables(db)) return null
  const row = db
    .prepare(
      `SELECT head_seq, compacted_seq, projected_seq
       FROM editor_yjs_snapshots
       WHERE collection = ? AND record_id = ?`,
    )
    .get(collection, recordId) as
    | { head_seq: number; compacted_seq: number; projected_seq: number }
    | undefined
  if (!row) return null
  return {
    headSeq: Number(row.head_seq) || 0,
    compactedSeq: Number(row.compacted_seq) || 0,
    projectedSeq: Number(row.projected_seq) || 0,
  }
}

/**
 * Monotonically advance `projected_seq` to `targetSeq` iff `targetSeq > projected_seq AND targetSeq <= head_seq`
 * (Invariant I8: MonotonicProjection).
 */
export function markYjsProjected(
  db: DatabaseSync,
  collection: string,
  recordId: string,
  targetSeq: number,
): boolean {
  if (!hasEditorYjsTables(db)) return false
  if (!Number.isInteger(targetSeq) || targetSeq <= 0) return false
  const res = db
    .prepare(
      `UPDATE editor_yjs_snapshots
       SET projected_seq = ?
       WHERE collection = ? AND record_id = ?
         AND projected_seq < ?
         AND head_seq >= ?`,
    )
    .run(targetSeq, collection, recordId, targetSeq, targetSeq)
  return Number(res.changes) > 0
}

export function deleteYjsDoc(
  db: DatabaseSync,
  collection: string,
  recordId: string,
  opts?: { transaction?: boolean },
): void {
  if (!hasEditorYjsTables(db)) return
  runSqliteSyncTx(db, opts?.transaction, () => {
    db.prepare('DELETE FROM editor_yjs_updates WHERE collection = ? AND record_id = ?').run(
      collection,
      recordId,
    )
    db.prepare('DELETE FROM editor_yjs_snapshots WHERE collection = ? AND record_id = ?').run(
      collection,
      recordId,
    )
  })
}

// ============================================================================
// Native Async `SqlDriverPort` / `SqlTx` Yjs Storage APIs (Zero `Atomics.wait`)
// ============================================================================

function hasTransaction(conn: YjsSqlConn): conn is SqlDriverPort {
  return 'transaction' in conn && typeof (conn as SqlDriverPort).transaction === 'function'
}

async function runAsyncOptionalTx<T>(
  conn: YjsSqlConn,
  useTx: boolean,
  fn: (tx: SqlTx) => Promise<T>,
): Promise<T> {
  if (useTx && hasTransaction(conn)) {
    return conn.transaction(fn)
  }
  return fn(conn as SqlTx)
}

async function readLegacyGenesisDocAsync(
  conn: YjsSqlConn,
  collection: string,
  recordId: string,
): Promise<EditorDoc> {
  const sql =
    conn.dialect === 'postgres'
      ? 'SELECT body, doc_json FROM editor_content WHERE collection = $1 AND record_id = $2'
      : 'SELECT body, doc_json FROM editor_content WHERE collection = ? AND record_id = ?'
  const row = await queryOneNativeOrFallback<{ body?: string; doc_json?: string }>(conn, sql, [
    collection,
    recordId,
  ])
  if (row) {
    const rawDocJson = String(row.doc_json ?? '').trim()
    if (rawDocJson) {
      try {
        const parsed = JSON.parse(rawDocJson) as unknown
        if (isEditorDoc(parsed)) return parsed
      } catch {
        /* fall back to body */
      }
    }
    const body = String(row.body ?? '')
    if (body) return parseMarkdownBlocks(body).doc
  }
  return { type: 'doc', content: [] }
}

async function readSnapshotRowAsync(
  conn: YjsSqlConn,
  collection: string,
  recordId: string,
): Promise<SnapshotRow | null> {
  const sql =
    conn.dialect === 'postgres'
      ? `SELECT snapshot_blob, head_seq, compacted_seq, projected_seq
         FROM editor_yjs_snapshots
         WHERE collection = $1 AND record_id = $2`
      : `SELECT snapshot_blob, head_seq, compacted_seq, projected_seq
         FROM editor_yjs_snapshots
         WHERE collection = ? AND record_id = ?`
  const row = await queryOneNativeOrFallback<SnapshotRow>(conn, sql, [collection, recordId])
  if (!row) return null
  return {
    snapshot_blob: portableToUint8Array(row.snapshot_blob),
    head_seq: Number(row.head_seq) || 0,
    compacted_seq: Number(row.compacted_seq) || 0,
    projected_seq: Number(row.projected_seq) || 0,
  }
}

export async function hasYjsSnapshotAsync(
  conn: YjsSqlConn,
  collection: string,
  recordId: string,
): Promise<boolean> {
  const sql =
    conn.dialect === 'postgres'
      ? 'SELECT 1 AS ok FROM editor_yjs_snapshots WHERE collection = $1 AND record_id = $2 LIMIT 1'
      : 'SELECT 1 AS ok FROM editor_yjs_snapshots WHERE collection = ? AND record_id = ? LIMIT 1'
  const row = await queryOneNativeOrFallback<{ ok?: number }>(conn, sql, [collection, recordId])
  return Boolean(row)
}

/**
 * Native async version of `ensureYjsGenesis` operating directly on `SqlDriverPort` / `SqlTx`
 * with raw `BYTEA`/`BLOB` storage and standard `ON CONFLICT (collection, record_id) DO NOTHING`.
 */
export async function ensureYjsGenesisAsync(
  driver: YjsSqlConn,
  collection: string,
  recordId: string,
  opts?: { transaction?: boolean; initialDoc?: EditorDoc },
): Promise<EnsureYjsGenesisResult> {
  return runAsyncOptionalTx(driver, opts?.transaction !== false, async (tx) => {
    const existing = await readSnapshotRowAsync(tx, collection, recordId)
    if (existing) {
      return {
        created: false,
        headSeq: existing.head_seq,
        compactedSeq: existing.compacted_seq,
        projectedSeq: existing.projected_seq,
        snapshotBlob: existing.snapshot_blob,
      }
    }

    const legacyDoc = opts?.initialDoc ?? (await readLegacyGenesisDocAsync(tx, collection, recordId))
    const ydoc = editorDocToYDoc(legacyDoc, { origin: 'genesis' })
    let encoded: Uint8Array
    try {
      encoded = Y.encodeStateAsUpdate(ydoc)
    } finally {
      ydoc.destroy()
    }

    const now = Date.now()
    const d = tx.dialect
    const insertSql =
      d === 'postgres'
        ? `INSERT INTO editor_yjs_snapshots (
             collection, record_id, snapshot_blob, head_seq, compacted_seq, projected_seq, updated_at
           ) VALUES ($1, $2, $3, 0, 0, 0, $4)
           ON CONFLICT (collection, record_id) DO NOTHING`
        : `INSERT INTO editor_yjs_snapshots (
             collection, record_id, snapshot_blob, head_seq, compacted_seq, projected_seq, updated_at
           ) VALUES (?, ?, ?, 0, 0, 0, ?)
           ON CONFLICT (collection, record_id) DO NOTHING`
    const insertRes = await executeNativeOrFallback(tx, insertSql, [
      collection,
      recordId,
      toByteParam(encoded),
      now,
    ])

    if (insertRes.changes > 0) {
      return {
        created: true,
        headSeq: 0,
        compactedSeq: 0,
        projectedSeq: 0,
        snapshotBlob: encoded,
      }
    }

    const persisted = await readSnapshotRowAsync(tx, collection, recordId)
    if (!persisted) {
      throw new Error(`Failed to persist Yjs genesis snapshot for ${collection}/${recordId}`)
    }
    return {
      created: false,
      headSeq: persisted.head_seq,
      compactedSeq: persisted.compacted_seq,
      projectedSeq: persisted.projected_seq,
      snapshotBlob: persisted.snapshot_blob,
    }
  })
}

/**
 * Native async version of `loadYjsDocState` operating on `SqlDriverPort` / `SqlTx`.
 * Loads snapshot + uncompacted updates inside a consistent transaction on a single connection.
 */
export async function loadYjsDocStateAsync(
  driver: YjsSqlConn,
  collection: string,
  recordId: string,
  opts?: { autoGenesis?: boolean },
): Promise<LoadYjsDocStateResult> {
  const autoGenesis = opts?.autoGenesis !== false

  const loaded = await runAsyncOptionalTx(driver, true, async (tx) => {
    let snap = await readSnapshotRowAsync(tx, collection, recordId)
    if (!snap && autoGenesis) {
      const gen = await ensureYjsGenesisAsync(tx, collection, recordId, { transaction: false })
      snap = {
        snapshot_blob: gen.snapshotBlob,
        head_seq: gen.headSeq,
        compacted_seq: gen.compactedSeq,
        projected_seq: gen.projectedSeq,
      }
    }
    if (!snap) return null

    if (snap.head_seq <= snap.compacted_seq) {
      return { snap, updateBlobs: [] as Uint8Array[] }
    }

    const updatesSql =
      tx.dialect === 'postgres'
        ? `SELECT doc_seq, update_blob
           FROM editor_yjs_updates
           WHERE collection = $1 AND record_id = $2 AND doc_seq > $3
           ORDER BY doc_seq ASC`
        : `SELECT doc_seq, update_blob
           FROM editor_yjs_updates
           WHERE collection = ? AND record_id = ? AND doc_seq > ?
           ORDER BY doc_seq ASC`
    const updates = await queryNativeOrFallback<{
      doc_seq: number
      update_blob: unknown
    }>(tx, updatesSql, [collection, recordId, snap.compacted_seq])
    return {
      snap,
      updateBlobs: updates.map((row) => portableToUint8Array(row.update_blob)),
    }
  })

  if (!loaded) {
    const ydoc = new Y.Doc({ gc: true })
    return {
      ydoc,
      headSeq: 0,
      compactedSeq: 0,
      projectedSeq: 0,
      mergedSnapshot: Y.encodeStateAsUpdate(ydoc),
    }
  }

  const ydoc = new Y.Doc({ gc: true })
  const blobs: Uint8Array[] = []
  if (loaded.snap.snapshot_blob.byteLength > 0) {
    Y.applyUpdate(ydoc, loaded.snap.snapshot_blob, 'storage-load')
    blobs.push(loaded.snap.snapshot_blob)
  }
  for (const blob of loaded.updateBlobs) {
    if (blob.byteLength > 0) {
      Y.applyUpdate(ydoc, blob, 'storage-load')
      blobs.push(blob)
    }
  }
  const mergedSnapshot =
    blobs.length === 0
      ? Y.encodeStateAsUpdate(ydoc)
      : blobs.length === 1
        ? blobs[0]!
        : Y.mergeUpdates(blobs)

  return {
    ydoc,
    headSeq: loaded.snap.head_seq,
    compactedSeq: loaded.snap.compacted_seq,
    projectedSeq: loaded.snap.projected_seq,
    mergedSnapshot,
  }
}

/**
 * Native async version of `appendYjsUpdate` operating on `SqlDriverPort` / `SqlTx`.
 * Fast-path executes just 2 statements (`UPDATE ... RETURNING` + `INSERT`) inside ONE transaction
 * when genesis already exists, and transparently bootstraps genesis if missing.
 */
export async function appendYjsUpdateAsync(
  driver: YjsSqlConn,
  collection: string,
  recordId: string,
  updateBlob: Uint8Array,
  origin = '',
  opts?: { transaction?: boolean },
): Promise<AppendYjsUpdateResult> {
  const blob = portableToUint8Array(updateBlob)
  const originText = String(origin ?? '')

  return runAsyncOptionalTx(driver, opts?.transaction !== false, async (tx) => {
    const d = tx.dialect
    const now = Date.now()
    const updateSql =
      d === 'postgres'
        ? `UPDATE editor_yjs_snapshots
           SET head_seq = head_seq + 1, updated_at = $1
           WHERE collection = $2 AND record_id = $3
           RETURNING head_seq, compacted_seq, projected_seq`
        : `UPDATE editor_yjs_snapshots
           SET head_seq = head_seq + 1, updated_at = ?
           WHERE collection = ? AND record_id = ?
           RETURNING head_seq, compacted_seq, projected_seq`

    let updated = await queryOneNativeOrFallback<{
      head_seq: number
      compacted_seq: number
      projected_seq: number
    }>(tx, updateSql, [now, collection, recordId])

    if (!updated) {
      await ensureYjsGenesisAsync(tx, collection, recordId, { transaction: false })
      updated = await queryOneNativeOrFallback<{
        head_seq: number
        compacted_seq: number
        projected_seq: number
      }>(tx, updateSql, [now, collection, recordId])
      if (!updated) {
        throw new Error(`Yjs snapshot row missing during append for ${collection}/${recordId}`)
      }
    }

    const headSeq = Number(updated.head_seq)
    const compactedSeq = Number(updated.compacted_seq) || 0
    const projectedSeq = Number(updated.projected_seq) || 0

    const insertSql = `INSERT INTO editor_yjs_updates (collection, record_id, doc_seq, origin, update_blob, created_at)
       VALUES (${placeholders(d, 6)})`
    await executeNativeOrFallback(tx, insertSql, [
      collection,
      recordId,
      headSeq,
      originText,
      toByteParam(blob),
      now,
    ])

    return {
      docSeq: headSeq,
      headSeq,
      compactedSeq,
      projectedSeq,
    }
  })
}

/**
 * Native async version of `compactYjsDoc` operating on `SqlDriverPort` / `SqlTx`.
 */
export async function compactYjsDocAsync(
  driver: YjsSqlConn,
  collection: string,
  recordId: string,
  opts?: { minUpdates?: number; transaction?: boolean },
): Promise<CompactYjsDocResult> {
  const minUpdates = Math.max(1, Math.floor(opts?.minUpdates ?? 1))

  return runAsyncOptionalTx(driver, opts?.transaction !== false, async (tx) => {
    const snap = await readSnapshotRowAsync(tx, collection, recordId)
    if (!snap) {
      return { compacted: false, compactedSeq: 0, headSeq: 0, deletedUpdates: 0 }
    }
    if (snap.head_seq - snap.compacted_seq < minUpdates) {
      return {
        compacted: false,
        compactedSeq: snap.compacted_seq,
        headSeq: snap.head_seq,
        deletedUpdates: 0,
      }
    }

    const d = tx.dialect
    const updatesSql =
      d === 'postgres'
        ? `SELECT doc_seq, update_blob
           FROM editor_yjs_updates
           WHERE collection = $1 AND record_id = $2 AND doc_seq > $3
           ORDER BY doc_seq ASC`
        : `SELECT doc_seq, update_blob
           FROM editor_yjs_updates
           WHERE collection = ? AND record_id = ? AND doc_seq > ?
           ORDER BY doc_seq ASC`
    const updates = await queryNativeOrFallback<{
      doc_seq: number
      update_blob: unknown
    }>(tx, updatesSql, [collection, recordId, snap.compacted_seq])

    if (updates.length < minUpdates) {
      return {
        compacted: false,
        compactedSeq: snap.compacted_seq,
        headSeq: snap.head_seq,
        deletedUpdates: 0,
      }
    }

    const maxSeq = Number(updates[updates.length - 1]!.doc_seq)
    if (maxSeq <= snap.compacted_seq || maxSeq > snap.head_seq) {
      return {
        compacted: false,
        compactedSeq: snap.compacted_seq,
        headSeq: snap.head_seq,
        deletedUpdates: 0,
      }
    }

    const blobs: Uint8Array[] = []
    if (snap.snapshot_blob.byteLength > 0) {
      blobs.push(snap.snapshot_blob)
    }
    for (const row of updates) {
      const b = portableToUint8Array(row.update_blob)
      if (b.byteLength > 0) blobs.push(b)
    }
    const mergedBlob =
      blobs.length === 0
        ? snap.snapshot_blob
        : blobs.length === 1
          ? blobs[0]!
          : Y.mergeUpdates(blobs)

    const now = Date.now()
    const updateSnapSql =
      d === 'postgres'
        ? `UPDATE editor_yjs_snapshots
           SET snapshot_blob = $1, compacted_seq = $2, updated_at = $3
           WHERE collection = $4 AND record_id = $5 AND compacted_seq < $6`
        : `UPDATE editor_yjs_snapshots
           SET snapshot_blob = ?, compacted_seq = ?, updated_at = ?
           WHERE collection = ? AND record_id = ? AND compacted_seq < ?`
    await executeNativeOrFallback(tx, updateSnapSql, [
      toByteParam(mergedBlob),
      maxSeq,
      now,
      collection,
      recordId,
      maxSeq,
    ])

    const delSql =
      d === 'postgres'
        ? `DELETE FROM editor_yjs_updates
           WHERE collection = $1 AND record_id = $2 AND doc_seq <= $3`
        : `DELETE FROM editor_yjs_updates
           WHERE collection = ? AND record_id = ? AND doc_seq <= ?`
    const delRes = await executeNativeOrFallback(tx, delSql, [collection, recordId, maxSeq])

    return {
      compacted: true,
      compactedSeq: maxSeq,
      headSeq: snap.head_seq,
      deletedUpdates: Number(delRes.changes) || 0,
    }
  })
}

export async function readYjsWatermarksAsync(
  conn: YjsSqlConn,
  collection: string,
  recordId: string,
): Promise<YjsWatermarks | null> {
  const sql =
    conn.dialect === 'postgres'
      ? `SELECT head_seq, compacted_seq, projected_seq
         FROM editor_yjs_snapshots
         WHERE collection = $1 AND record_id = $2`
      : `SELECT head_seq, compacted_seq, projected_seq
         FROM editor_yjs_snapshots
         WHERE collection = ? AND record_id = ?`
  const row = await queryOneNativeOrFallback<{
    head_seq: number
    compacted_seq: number
    projected_seq: number
  }>(conn, sql, [collection, recordId])
  if (!row) return null
  return {
    headSeq: Number(row.head_seq) || 0,
    compactedSeq: Number(row.compacted_seq) || 0,
    projectedSeq: Number(row.projected_seq) || 0,
  }
}

export async function markYjsProjectedAsync(
  conn: YjsSqlConn,
  collection: string,
  recordId: string,
  targetSeq: number,
): Promise<boolean> {
  if (!Number.isInteger(targetSeq) || targetSeq <= 0) return false
  const sql =
    conn.dialect === 'postgres'
      ? `UPDATE editor_yjs_snapshots
         SET projected_seq = $1
         WHERE collection = $2 AND record_id = $3
           AND projected_seq < $4
           AND head_seq >= $5`
      : `UPDATE editor_yjs_snapshots
         SET projected_seq = ?
         WHERE collection = ? AND record_id = ?
           AND projected_seq < ?
           AND head_seq >= ?`
  const res = await executeNativeOrFallback(conn, sql, [
    targetSeq,
    collection,
    recordId,
    targetSeq,
    targetSeq,
  ])
  return Number(res.changes) > 0
}

export async function deleteYjsDocAsync(
  driver: YjsSqlConn,
  collection: string,
  recordId: string,
  opts?: { transaction?: boolean },
): Promise<void> {
  await runAsyncOptionalTx(driver, opts?.transaction !== false, async (tx) => {
    const d = tx.dialect
    const delUpdates =
      d === 'postgres'
        ? 'DELETE FROM editor_yjs_updates WHERE collection = $1 AND record_id = $2'
        : 'DELETE FROM editor_yjs_updates WHERE collection = ? AND record_id = ?'
    const delSnaps =
      d === 'postgres'
        ? 'DELETE FROM editor_yjs_snapshots WHERE collection = $1 AND record_id = $2'
        : 'DELETE FROM editor_yjs_snapshots WHERE collection = ? AND record_id = ?'
    await executeNativeOrFallback(tx, delUpdates, [collection, recordId])
    await executeNativeOrFallback(tx, delSnaps, [collection, recordId])
  })
}
