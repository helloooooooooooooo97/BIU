import fastDiff from 'fast-diff'
import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import { unwrapSqliteHandle } from '@biu/host-storage/sqlite'
import {
  createSqlParams,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import { diffLineStats } from './line-diff.ts'
import { runInSqliteSyncTx } from './sqlite-tx.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

export type PageRevisionOp = 'create' | 'content' | 'fields' | 'mixed' | 'restore'
type PageRevisionActorKind = 'user' | 'agent'

export type PageRevisionActor = {
  kind: PageRevisionActorKind
  id: string
  name: string
  sessionId?: string
}

export type PageRevisionFieldChange = {
  field: string
  label: string
  before: unknown
  after: unknown
}

export type PageRevisionSummary = {
  id: number
  recordId: string
  version: number
  op: PageRevisionOp
  actorKind: PageRevisionActorKind
  actorId: string
  actorName: string
  sessionId: string
  title: string
  changes: PageRevisionFieldChange[]
  addedLines: number
  removedLines: number
  summary: string
  createdAt: number
  updatedAt: number
}

export type PageRevisionDetail = PageRevisionSummary & {
  body: string
  docJson?: string
  prevBody: string
  fields: Record<string, unknown>
  prevFields: Record<string, unknown>
  prevVersion: number | null
}

type ContentEncoding = 'full' | 'same' | 'diff'
type CompactDiffOp = number | string

type RawRevisionRow = {
  id: number
  record_id: string
  version: number
  op: string
  actor_kind: string
  actor_id: string
  actor_name: string
  session_id: string
  title: string
  body: string
  body_encoding?: string
  doc_json?: string
  doc_encoding?: string
  fields_json: string
  changes_json: string
  added_lines: number
  removed_lines: number
  summary: string
  created_at: number
  updated_at: number
}

type RecordPageRevisionInput = {
  recordId: string
  op: PageRevisionOp
  actor: PageRevisionActor
  title: string
  body: string
  docJson?: string
  fields: Record<string, unknown>
  changes?: PageRevisionFieldChange[]
  restoreFromVersion?: number
  now?: number
}

const USER_COALESCE_WINDOW_MS = 5 * 60 * 1000
const AGENT_COALESCE_WINDOW_MS = 15 * 1000
const MAX_REVISIONS_PER_PAGE = 150
const CHECKPOINT_INTERVAL = 20

function encodeCompactDiff(prev: string, next: string): string {
  const diffs = fastDiff(prev, next)
  const ops: CompactDiffOp[] = []
  for (const [op, text] of diffs) {
    if (!text.length) continue
    if (op === 0) ops.push(text.length)
    else if (op === -1) ops.push(-text.length)
    else ops.push(text)
  }
  return JSON.stringify(ops)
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

function encodeContentForStorage(
  prev: string | null,
  next: string,
  forceFull: boolean,
): { stored: string; encoding: ContentEncoding } {
  if (forceFull || prev === null) {
    return { stored: next, encoding: 'full' }
  }
  if (prev === next) {
    return { stored: '', encoding: 'same' }
  }
  const delta = encodeCompactDiff(prev, next)
  if (delta.length < next.length) {
    return { stored: delta, encoding: 'diff' }
  }
  return { stored: next, encoding: 'full' }
}

function isFullEncoding(enc?: string | null): boolean {
  return !enc || enc === 'full'
}

function normalizeText(value: string) {
  return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function stableJson(value: unknown): string {
  if (value === undefined) return 'undefined'
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    /* ignore */
  }
  return {}
}

function parseJsonChanges(raw: string): PageRevisionFieldChange[] {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item) => ({
        field: String(item.field ?? ''),
        label: String(item.label ?? item.field ?? ''),
        before: item.before ?? null,
        after: item.after ?? null,
      }))
      .filter((item) => Boolean(item.field))
  } catch {
    return []
  }
}

function asOp(raw: string): PageRevisionOp {
  if (raw === 'create' || raw === 'content' || raw === 'fields' || raw === 'mixed' || raw === 'restore') return raw
  return 'fields'
}

function asActorKind(raw: string): PageRevisionActorKind {
  return raw === 'agent' ? 'agent' : 'user'
}

function rowToSummary(row: RawRevisionRow): PageRevisionSummary {
  return {
    id: Number(row.id),
    recordId: row.record_id,
    version: Number(row.version),
    op: asOp(row.op),
    actorKind: asActorKind(row.actor_kind),
    actorId: row.actor_id,
    actorName: row.actor_name,
    sessionId: row.session_id,
    title: row.title,
    changes: parseJsonChanges(row.changes_json),
    addedLines: Number(row.added_lines) || 0,
    removedLines: Number(row.removed_lines) || 0,
    summary: row.summary,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

function mergeFieldChanges(
  existing: PageRevisionFieldChange[],
  incoming: PageRevisionFieldChange[],
): PageRevisionFieldChange[] {
  const byField = new Map<string, PageRevisionFieldChange>()
  for (const item of existing) {
    byField.set(item.field, { ...item })
  }
  for (const next of incoming) {
    const prev = byField.get(next.field)
    if (!prev) {
      if (stableJson(next.before) !== stableJson(next.after)) {
        byField.set(next.field, { ...next })
      }
      continue
    }
    if (stableJson(prev.before) === stableJson(next.after)) {
      byField.delete(next.field)
    } else {
      byField.set(next.field, {
        field: next.field,
        label: next.label || prev.label,
        before: prev.before,
        after: next.after,
      })
    }
  }
  return [...byField.values()]
}

function buildRevisionSummary(opts: {
  op: PageRevisionOp
  changes: PageRevisionFieldChange[]
  addedLines: number
  removedLines: number
  bodyChanged: boolean
  restoreFromVersion?: number
}): string {
  if (opts.op === 'create') return '创建了页面'
  if (opts.op === 'restore') {
    return opts.restoreFromVersion ? `恢复到版本 #${opts.restoreFromVersion}` : '恢复历史版本'
  }
  const parts: string[] = []
  if (opts.changes.length) {
    const labels = opts.changes.map((item) => item.label || item.field)
    if (labels.length === 1) {
      parts.push(`修改了${labels[0]}`)
    } else if (labels.length <= 3) {
      parts.push(`修改了${labels.join('、')}`)
    } else {
      parts.push(`修改了${labels.slice(0, 2).join('、')}等 ${labels.length} 项`)
    }
  }
  if (opts.bodyChanged) {
    if (opts.addedLines > 0 || opts.removedLines > 0) {
      const diffBits: string[] = []
      if (opts.addedLines > 0) diffBits.push(`+${opts.addedLines}`)
      if (opts.removedLines > 0) diffBits.push(`-${opts.removedLines}`)
      parts.push(`编辑了正文（${diffBits.join(' ')} 行）`)
    } else {
      parts.push('编辑了正文')
    }
  }
  return parts.join(' · ') || '更新了页面'
}

function ensureTable(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS page_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      op TEXT NOT NULL DEFAULT 'fields',
      actor_kind TEXT NOT NULL DEFAULT 'user',
      actor_id TEXT NOT NULL DEFAULT '',
      actor_name TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      body_encoding TEXT NOT NULL DEFAULT 'full',
      doc_json TEXT NOT NULL DEFAULT '',
      doc_encoding TEXT NOT NULL DEFAULT 'full',
      fields_json TEXT NOT NULL DEFAULT '{}',
      changes_json TEXT NOT NULL DEFAULT '[]',
      added_lines INTEGER NOT NULL DEFAULT 0,
      removed_lines INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS page_revisions_record_version
      ON page_revisions(record_id, version DESC);
    CREATE INDEX IF NOT EXISTS page_revisions_record_updated
      ON page_revisions(record_id, updated_at DESC);
  `)
}

export class PageRevisionStore {
  private ensuredDbs = new WeakSet<DatabaseSync>()
  private ensuredDrivers = new WeakSet<SqlDriverPort>()
  private ensuringDrivers = new WeakMap<SqlDriverPort, Promise<void>>()

  private async ensureDriverSchemaAsync(driver: SqlDriverPort): Promise<void> {
    if (driver.dialect === 'postgres' || this.ensuredDrivers.has(driver)) return
    let pending = this.ensuringDrivers.get(driver)
    if (!pending) {
      pending = (async () => {
        const cols = (await driver.query<{ name: string }>('PRAGMA table_info(page_revisions)')).map((r) => r.name)
        if (cols.length > 0) {
          if (!cols.includes('doc_json')) {
            await driver.execRaw(`ALTER TABLE page_revisions ADD COLUMN doc_json TEXT NOT NULL DEFAULT ''`)
          }
          if (!cols.includes('body_encoding')) {
            await driver.execRaw(`ALTER TABLE page_revisions ADD COLUMN body_encoding TEXT NOT NULL DEFAULT 'full'`)
          }
          if (!cols.includes('doc_encoding')) {
            await driver.execRaw(`ALTER TABLE page_revisions ADD COLUMN doc_encoding TEXT NOT NULL DEFAULT 'full'`)
          }
        }
        this.ensuredDrivers.add(driver)
      })().finally(() => {
        this.ensuringDrivers.delete(driver)
      })
      this.ensuringDrivers.set(driver, pending)
    }
    await pending
  }

  private prepareDb(db: DatabaseSync) {
    const raw = unwrapSqliteHandle(db)
    if (!this.ensuredDbs.has(raw)) {
      ensureTable(db)
      const cols = (db.prepare('PRAGMA table_info(page_revisions)').all() as Array<{ name: string }>).map((r) => r.name)
      if (!cols.includes('doc_json')) {
        db.exec(`ALTER TABLE page_revisions ADD COLUMN doc_json TEXT NOT NULL DEFAULT ''`)
      }
      if (!cols.includes('body_encoding')) {
        db.exec(`ALTER TABLE page_revisions ADD COLUMN body_encoding TEXT NOT NULL DEFAULT 'full'`)
      }
      if (!cols.includes('doc_encoding')) {
        db.exec(`ALTER TABLE page_revisions ADD COLUMN doc_encoding TEXT NOT NULL DEFAULT 'full'`)
      }
      this.ensuredDbs.add(raw)
    }
    return db
  }

  private materializeFieldAt(
    db: DatabaseSync,
    recordId: string,
    targetVersion: number,
    field: 'body' | 'doc_json',
  ): { current: string; prev: string } {
    const encCol = field === 'body' ? 'body_encoding' : 'doc_encoding'
    const checkpoint = db
      .prepare(
        `SELECT version FROM page_revisions
         WHERE record_id = ? AND version <= ? AND ${encCol} = 'full'
         ORDER BY version DESC, id DESC
         LIMIT 1`,
      )
      .get(recordId, targetVersion) as { version?: number } | undefined
    const startVersion = checkpoint?.version != null ? Number(checkpoint.version) : 0
    const chain = db
      .prepare(
        `SELECT version, ${field} AS val, ${encCol} AS enc
         FROM page_revisions
         WHERE record_id = ? AND version >= ? AND version <= ?
         ORDER BY version ASC, id ASC`,
      )
      .all(recordId, startVersion, targetVersion) as Array<{ version: number; val: string; enc: string }>
    let prevVal = ''
    let curVal = ''
    for (const step of chain) {
      prevVal = curVal
      const raw = step.val ?? ''
      if (step.enc === 'same') {
        // unchanged from prevVal
      } else if (step.enc === 'diff') {
        curVal = applyCompactDiff(curVal, raw)
      } else {
        curVal = raw
      }
    }
    return { current: curVal, prev: prevVal }
  }

  private latestTwo(db: DatabaseSync, recordId: string): RawRevisionRow[] {
    return db
      .prepare(
        `SELECT id, record_id, version, op, actor_kind, actor_id, actor_name, session_id,
                title, body, body_encoding, doc_json, doc_encoding, fields_json, changes_json,
                added_lines, removed_lines, summary, created_at, updated_at
         FROM page_revisions
         WHERE record_id = ?
         ORDER BY version DESC, id DESC
         LIMIT 2`,
      )
      .all(recordId) as unknown as RawRevisionRow[]
  }

  record(db: DatabaseSync, input: RecordPageRevisionInput): PageRevisionSummary | null {
    this.prepareDb(db)
    const recordId = input.recordId.trim()
    if (!recordId) return null
    return runInSqliteSyncTx(db, () => this.recordInTx(db, recordId, input))
  }

  private recordInTx(db: DatabaseSync, recordId: string, input: RecordPageRevisionInput): PageRevisionSummary | null {
    const now = input.now ?? Date.now()
    const body = normalizeText(input.body ?? '')
    const title = String(input.title ?? '').trim()
    const actorKind: PageRevisionActorKind = input.actor.kind === 'agent' ? 'agent' : 'user'
    const actorId = String(input.actor.id ?? '').trim()
    const actorName = String(input.actor.name ?? '').trim() || (actorKind === 'agent' ? 'Agent' : '本地账户')
    const sessionId = String(input.actor.sessionId ?? '').trim()
    const incomingChanges = (input.changes ?? []).filter((item) => stableJson(item.before) !== stableJson(item.after))

    const topTwo = this.latestTwo(db, recordId)
    const latest = topTwo[0] ?? null
    const beforeLatest = topTwo[1] ?? null

    const prevBody = latest
      ? normalizeText(
          isFullEncoding(latest.body_encoding)
            ? latest.body
            : this.materializeFieldAt(db, recordId, Number(latest.version), 'body').current,
        )
      : ''
    const latestDoc = latest
      ? isFullEncoding(latest.doc_encoding)
        ? String(latest.doc_json ?? '')
        : this.materializeFieldAt(db, recordId, Number(latest.version), 'doc_json').current
      : ''
    const docJson = input.docJson !== undefined ? String(input.docJson) : latestDoc
    const bodyChangedFromLatest = latest ? prevBody !== body : body.length > 0
    if (
      input.op !== 'create' &&
      input.op !== 'restore' &&
      !bodyChangedFromLatest &&
      incomingChanges.length === 0
    ) {
      return null
    }

    const windowMs = actorKind === 'agent' ? AGENT_COALESCE_WINDOW_MS : USER_COALESCE_WINDOW_MS
    const canCoalesce =
      Boolean(latest) &&
      input.op !== 'create' &&
      input.op !== 'restore' &&
      latest!.op !== 'create' &&
      latest!.op !== 'restore' &&
      latest!.actor_kind === actorKind &&
      latest!.actor_id === actorId &&
      latest!.session_id === sessionId &&
      now - Number(latest!.updated_at) <= windowMs &&
      now >= Number(latest!.updated_at)

    if (canCoalesce && latest) {
      const baselineBody = beforeLatest
        ? normalizeText(
            isFullEncoding(beforeLatest.body_encoding)
              ? beforeLatest.body
              : this.materializeFieldAt(db, recordId, Number(beforeLatest.version), 'body').current,
          )
        : ''
      const baselineDoc = beforeLatest
        ? isFullEncoding(beforeLatest.doc_encoding)
          ? String(beforeLatest.doc_json ?? '')
          : this.materializeFieldAt(db, recordId, Number(beforeLatest.version), 'doc_json').current
        : null
      const forceFull = !beforeLatest || Number(latest.version) % CHECKPOINT_INTERVAL === 0
      const storedBody = encodeContentForStorage(beforeLatest ? baselineBody : null, body, forceFull)
      const storedDoc = encodeContentForStorage(baselineDoc, docJson, forceFull)

      const bodyStats = diffLineStats(baselineBody, body)
      const bodyChanged = beforeLatest ? baselineBody !== body : body.length > 0
      const mergedChanges = mergeFieldChanges(parseJsonChanges(latest.changes_json), incomingChanges)
      const nextOp: PageRevisionOp =
        bodyChanged && mergedChanges.length > 0
          ? 'mixed'
          : bodyChanged
            ? 'content'
            : mergedChanges.length > 0
              ? 'fields'
              : asOp(latest.op)
      const summary = buildRevisionSummary({
        op: nextOp,
        changes: mergedChanges,
        addedLines: bodyStats.added,
        removedLines: bodyStats.removed,
        bodyChanged,
      })
      db.prepare(
        `UPDATE page_revisions
         SET op = ?, actor_name = ?, title = ?, body = ?, body_encoding = ?, doc_json = ?, doc_encoding = ?,
             fields_json = ?, changes_json = ?, added_lines = ?, removed_lines = ?, summary = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        nextOp,
        actorName,
        title,
        storedBody.stored,
        storedBody.encoding,
        storedDoc.stored,
        storedDoc.encoding,
        JSON.stringify(input.fields ?? {}),
        JSON.stringify(mergedChanges),
        bodyStats.added,
        bodyStats.removed,
        summary,
        now,
        latest.id,
      )
      return {
        id: Number(latest.id),
        recordId,
        version: Number(latest.version),
        op: nextOp,
        actorKind,
        actorId,
        actorName,
        sessionId,
        title,
        changes: mergedChanges,
        addedLines: bodyStats.added,
        removedLines: bodyStats.removed,
        summary,
        createdAt: Number(latest.created_at),
        updatedAt: now,
      }
    }

    const version = (latest ? Number(latest.version) : 0) + 1
    const forceFull = !latest || version % CHECKPOINT_INTERVAL === 0
    const prevDoc = latest ? latestDoc : null
    const storedBody = encodeContentForStorage(latest ? prevBody : null, body, forceFull)
    const storedDoc = encodeContentForStorage(prevDoc, docJson, forceFull)

    const bodyStats = diffLineStats(prevBody, body)
    const effectiveOp: PageRevisionOp =
      input.op === 'create' || input.op === 'restore'
        ? input.op
        : bodyChangedFromLatest && incomingChanges.length > 0
          ? 'mixed'
          : bodyChangedFromLatest
            ? 'content'
            : 'fields'
    const summary = buildRevisionSummary({
      op: effectiveOp,
      changes: incomingChanges,
      addedLines: bodyStats.added,
      removedLines: bodyStats.removed,
      bodyChanged: bodyChangedFromLatest,
      restoreFromVersion: input.restoreFromVersion,
    })

    const res = db
      .prepare(
        `INSERT INTO page_revisions
          (record_id, version, op, actor_kind, actor_id, actor_name, session_id,
           title, body, body_encoding, doc_json, doc_encoding, fields_json, changes_json,
           added_lines, removed_lines, summary, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        recordId,
        version,
        effectiveOp,
        actorKind,
        actorId,
        actorName,
        sessionId,
        title,
        storedBody.stored,
        storedBody.encoding,
        storedDoc.stored,
        storedDoc.encoding,
        JSON.stringify(input.fields ?? {}),
        JSON.stringify(incomingChanges),
        bodyStats.added,
        bodyStats.removed,
        summary,
        now,
        now,
      )
    this.prune(db, recordId)
    return {
      id: Number(res.lastInsertRowid),
      recordId,
      version,
      op: effectiveOp,
      actorKind,
      actorId,
      actorName,
      sessionId,
      title,
      changes: incomingChanges,
      addedLines: bodyStats.added,
      removedLines: bodyStats.removed,
      summary,
      createdAt: now,
      updatedAt: now,
    }
  }

  list(db: DatabaseSync, recordId: string, opts?: { limit?: number; offset?: number }) {
    this.prepareDb(db)
    const id = recordId.trim()
    const limit = Math.min(Math.max(Number(opts?.limit) || 50, 1), 200)
    const offset = Math.max(Number(opts?.offset) || 0, 0)
    const totalRow = db
      .prepare('SELECT COUNT(*) AS n FROM page_revisions WHERE record_id = ?')
      .get(id) as { n?: number } | undefined
    const rows = db
      .prepare(
        `SELECT id, record_id, version, op, actor_kind, actor_id, actor_name, session_id,
                title, '' AS body, '{}' AS fields_json, changes_json, added_lines, removed_lines, summary,
                created_at, updated_at
         FROM page_revisions
         WHERE record_id = ?
         ORDER BY version DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(id, limit, offset) as unknown as RawRevisionRow[]
    return {
      items: rows.map(rowToSummary),
      total: Number(totalRow?.n ?? 0),
    }
  }

  get(db: DatabaseSync, recordId: string, revisionId: number): PageRevisionDetail | null {
    this.prepareDb(db)
    const id = recordId.trim()
    const row = db
      .prepare(
        `SELECT id, record_id, version, op, actor_kind, actor_id, actor_name, session_id,
                title, body, body_encoding, doc_json, doc_encoding, fields_json, changes_json,
                added_lines, removed_lines, summary, created_at, updated_at
         FROM page_revisions
         WHERE record_id = ? AND id = ?`,
      )
      .get(id, revisionId) as unknown as RawRevisionRow | undefined
    if (!row) return null
    const prev = db
      .prepare(
        `SELECT version, body, body_encoding, fields_json
         FROM page_revisions
         WHERE record_id = ? AND version < ?
         ORDER BY version DESC, id DESC
         LIMIT 1`,
      )
      .get(id, row.version) as
      | { version?: number; body?: string; body_encoding?: string; fields_json?: string }
      | undefined

    let resolvedBody: string
    let resolvedPrevBody: string
    if (isFullEncoding(row.body_encoding)) {
      resolvedBody = row.body
      resolvedPrevBody = !prev
        ? ''
        : isFullEncoding(prev.body_encoding)
          ? (prev.body ?? '')
          : this.materializeFieldAt(db, id, Number(prev.version), 'body').current
    } else {
      const mat = this.materializeFieldAt(db, id, Number(row.version), 'body')
      resolvedBody = mat.current
      resolvedPrevBody = prev ? mat.prev : ''
    }

    const resolvedDocJson = isFullEncoding(row.doc_encoding)
      ? String(row.doc_json ?? '')
      : this.materializeFieldAt(db, id, Number(row.version), 'doc_json').current

    return {
      ...rowToSummary(row),
      body: resolvedBody,
      ...(resolvedDocJson ? { docJson: resolvedDocJson } : {}),
      prevBody: resolvedPrevBody,
      fields: parseJsonObject(row.fields_json),
      prevFields: prev?.fields_json ? parseJsonObject(prev.fields_json) : {},
      prevVersion: prev?.version != null ? Number(prev.version) : null,
    }
  }

  deleteForRecord(db: DatabaseSync, recordId: string) {
    this.prepareDb(db)
    db.prepare('DELETE FROM page_revisions WHERE record_id = ?').run(recordId.trim())
  }

  private prune(db: DatabaseSync, recordId: string) {
    const countRow = db
      .prepare('SELECT COUNT(*) AS n FROM page_revisions WHERE record_id = ?')
      .get(recordId) as { n?: number } | undefined
    if (Number(countRow?.n ?? 0) <= MAX_REVISIONS_PER_PAGE) return

    // Materialize the new oldest surviving row to 'full' before pruning older revisions
    // so delta chains are never orphaned.
    const oldestKept = db
      .prepare(
        `SELECT id, version, body_encoding, doc_encoding
         FROM page_revisions
         WHERE record_id = ?
         ORDER BY version DESC, id DESC
         LIMIT 1 OFFSET ?`,
      )
      .get(recordId, MAX_REVISIONS_PER_PAGE - 1) as
      | { id: number; version: number; body_encoding?: string; doc_encoding?: string }
      | undefined
    if (oldestKept && (!isFullEncoding(oldestKept.body_encoding) || !isFullEncoding(oldestKept.doc_encoding))) {
      const fullBody = isFullEncoding(oldestKept.body_encoding)
        ? null
        : this.materializeFieldAt(db, recordId, Number(oldestKept.version), 'body').current
      const fullDoc = isFullEncoding(oldestKept.doc_encoding)
        ? null
        : this.materializeFieldAt(db, recordId, Number(oldestKept.version), 'doc_json').current
      if (fullBody !== null) {
        db.prepare(`UPDATE page_revisions SET body = ?, body_encoding = 'full' WHERE id = ?`).run(
          fullBody,
          oldestKept.id,
        )
      }
      if (fullDoc !== null) {
        db.prepare(`UPDATE page_revisions SET doc_json = ?, doc_encoding = 'full' WHERE id = ?`).run(
          fullDoc,
          oldestKept.id,
        )
      }
    }

    db.prepare(
      `DELETE FROM page_revisions
       WHERE record_id = ?
         AND id NOT IN (
           SELECT id FROM page_revisions
           WHERE record_id = ?
           ORDER BY version DESC, id DESC
           LIMIT ?
         )`,
    ).run(recordId, recordId, MAX_REVISIONS_PER_PAGE)
  }

  // ---- Native Async SqlDriverPort APIs (equal SQLite & PostgreSQL, zero Atomics.wait) ----

  private async materializeFieldAtAsync(
    conn: SqlDriverPort | SqlTx,
    recordId: string,
    targetVersion: number,
    field: 'body' | 'doc_json',
  ): Promise<{ current: string; prev: string }> {
    const encCol = field === 'body' ? 'body_encoding' : 'doc_encoding'
    const p1 = createSqlParams(conn.dialect)
    const checkpoint = await queryOneNativeOrFallback<{ version?: number }>(
      conn,
      `SELECT version FROM page_revisions
       WHERE record_id = ${p1.add(recordId)} AND version <= ${p1.add(targetVersion)} AND ${encCol} = 'full'
       ORDER BY version DESC, id DESC
       LIMIT 1`,
      p1.params,
    )
    const startVersion = checkpoint?.version != null ? Number(checkpoint.version) : 0
    const p2 = createSqlParams(conn.dialect)
    const chain = await queryNativeOrFallback<{ version: number; val: string; enc: string }>(
      conn,
      `SELECT version, ${field} AS val, ${encCol} AS enc
       FROM page_revisions
       WHERE record_id = ${p2.add(recordId)} AND version >= ${p2.add(startVersion)} AND version <= ${p2.add(targetVersion)}
       ORDER BY version ASC, id ASC`,
      p2.params,
    )
    let prevVal = ''
    let curVal = ''
    for (const step of chain) {
      prevVal = curVal
      const raw = step.val ?? ''
      if (step.enc === 'same') {
        // unchanged from prevVal
      } else if (step.enc === 'diff') {
        curVal = applyCompactDiff(curVal, raw)
      } else {
        curVal = raw
      }
    }
    return { current: curVal, prev: prevVal }
  }

  private async latestTwoAsync(conn: SqlDriverPort | SqlTx, recordId: string): Promise<RawRevisionRow[]> {
    const p = createSqlParams(conn.dialect)
    return queryNativeOrFallback<RawRevisionRow>(
      conn,
      `SELECT id, record_id, version, op, actor_kind, actor_id, actor_name, session_id,
              title, body, body_encoding, doc_json, doc_encoding, fields_json, changes_json,
              added_lines, removed_lines, summary, created_at, updated_at
       FROM page_revisions
       WHERE record_id = ${p.add(recordId)}
       ORDER BY version DESC, id DESC
       LIMIT 2`,
      p.params,
    )
  }

  async recordAsync(driver: SqlDriverPort, input: RecordPageRevisionInput): Promise<PageRevisionSummary | null> {
    const recordId = input.recordId.trim()
    if (!recordId) return null
    await this.ensureDriverSchemaAsync(driver)
    return driver.transaction((tx) => this.recordInTxAsync(tx, recordId, input))
  }

  private async recordInTxAsync(
    tx: SqlTx,
    recordId: string,
    input: RecordPageRevisionInput,
  ): Promise<PageRevisionSummary | null> {
    const now = input.now ?? Date.now()
    const body = normalizeText(input.body ?? '')
    const title = String(input.title ?? '').trim()
    const actorKind: PageRevisionActorKind = input.actor.kind === 'agent' ? 'agent' : 'user'
    const actorId = String(input.actor.id ?? '').trim()
    const actorName = String(input.actor.name ?? '').trim() || (actorKind === 'agent' ? 'Agent' : '本地账户')
    const sessionId = String(input.actor.sessionId ?? '').trim()
    const incomingChanges = (input.changes ?? []).filter((item) => stableJson(item.before) !== stableJson(item.after))

    const topTwo = await this.latestTwoAsync(tx, recordId)
    const latest = topTwo[0] ?? null
    const beforeLatest = topTwo[1] ?? null

    const prevBody = latest
      ? normalizeText(
          isFullEncoding(latest.body_encoding)
            ? latest.body
            : (await this.materializeFieldAtAsync(tx, recordId, Number(latest.version), 'body')).current,
        )
      : ''
    const latestDoc = latest
      ? isFullEncoding(latest.doc_encoding)
        ? String(latest.doc_json ?? '')
        : (await this.materializeFieldAtAsync(tx, recordId, Number(latest.version), 'doc_json')).current
      : ''
    const docJson = input.docJson !== undefined ? String(input.docJson) : latestDoc
    const bodyChangedFromLatest = latest ? prevBody !== body : body.length > 0
    if (
      input.op !== 'create' &&
      input.op !== 'restore' &&
      !bodyChangedFromLatest &&
      incomingChanges.length === 0
    ) {
      return null
    }

    const windowMs = actorKind === 'agent' ? AGENT_COALESCE_WINDOW_MS : USER_COALESCE_WINDOW_MS
    const canCoalesce =
      Boolean(latest) &&
      input.op !== 'create' &&
      input.op !== 'restore' &&
      latest!.op !== 'create' &&
      latest!.op !== 'restore' &&
      latest!.actor_kind === actorKind &&
      latest!.actor_id === actorId &&
      latest!.session_id === sessionId &&
      now - Number(latest!.updated_at) <= windowMs &&
      now >= Number(latest!.updated_at)

    if (canCoalesce && latest) {
      const baselineBody = beforeLatest
        ? normalizeText(
            isFullEncoding(beforeLatest.body_encoding)
              ? beforeLatest.body
              : (await this.materializeFieldAtAsync(tx, recordId, Number(beforeLatest.version), 'body')).current,
          )
        : ''
      const baselineDoc = beforeLatest
        ? isFullEncoding(beforeLatest.doc_encoding)
          ? String(beforeLatest.doc_json ?? '')
          : (await this.materializeFieldAtAsync(tx, recordId, Number(beforeLatest.version), 'doc_json')).current
        : null
      const forceFull = !beforeLatest || Number(latest.version) % CHECKPOINT_INTERVAL === 0
      const storedBody = encodeContentForStorage(beforeLatest ? baselineBody : null, body, forceFull)
      const storedDoc = encodeContentForStorage(baselineDoc, docJson, forceFull)

      const bodyStats = diffLineStats(baselineBody, body)
      const bodyChanged = beforeLatest ? baselineBody !== body : body.length > 0
      const mergedChanges = mergeFieldChanges(parseJsonChanges(latest.changes_json), incomingChanges)
      const nextOp: PageRevisionOp =
        bodyChanged && mergedChanges.length > 0
          ? 'mixed'
          : bodyChanged
            ? 'content'
            : mergedChanges.length > 0
              ? 'fields'
              : asOp(latest.op)
      const summary = buildRevisionSummary({
        op: nextOp,
        changes: mergedChanges,
        addedLines: bodyStats.added,
        removedLines: bodyStats.removed,
        bodyChanged,
      })
      const p = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `UPDATE page_revisions
         SET op = ${p.add(nextOp)}, actor_name = ${p.add(actorName)}, title = ${p.add(title)},
             body = ${p.add(storedBody.stored)}, body_encoding = ${p.add(storedBody.encoding)},
             doc_json = ${p.add(storedDoc.stored)}, doc_encoding = ${p.add(storedDoc.encoding)},
             fields_json = ${p.add(JSON.stringify(input.fields ?? {}))},
             changes_json = ${p.add(JSON.stringify(mergedChanges))},
             added_lines = ${p.add(bodyStats.added)}, removed_lines = ${p.add(bodyStats.removed)},
             summary = ${p.add(summary)}, updated_at = ${p.add(now)}
         WHERE id = ${p.add(latest.id)}`,
        p.params,
      )
      return {
        id: Number(latest.id),
        recordId,
        version: Number(latest.version),
        op: nextOp,
        actorKind,
        actorId,
        actorName,
        sessionId,
        title,
        changes: mergedChanges,
        addedLines: bodyStats.added,
        removedLines: bodyStats.removed,
        summary,
        createdAt: Number(latest.created_at),
        updatedAt: now,
      }
    }

    const version = (latest ? Number(latest.version) : 0) + 1
    const forceFull = !latest || version % CHECKPOINT_INTERVAL === 0
    const prevDoc = latest ? latestDoc : null
    const storedBody = encodeContentForStorage(latest ? prevBody : null, body, forceFull)
    const storedDoc = encodeContentForStorage(prevDoc, docJson, forceFull)

    const bodyStats = diffLineStats(prevBody, body)
    const effectiveOp: PageRevisionOp =
      input.op === 'create' || input.op === 'restore'
        ? input.op
        : bodyChangedFromLatest && incomingChanges.length > 0
          ? 'mixed'
          : bodyChangedFromLatest
            ? 'content'
            : 'fields'
    const summary = buildRevisionSummary({
      op: effectiveOp,
      changes: incomingChanges,
      addedLines: bodyStats.added,
      removedLines: bodyStats.removed,
      bodyChanged: bodyChangedFromLatest,
      restoreFromVersion: input.restoreFromVersion,
    })

    const p = createSqlParams(tx.dialect)
    const inserted = await queryOneNativeOrFallback<{ id: number }>(
      tx,
      `INSERT INTO page_revisions
        (record_id, version, op, actor_kind, actor_id, actor_name, session_id,
         title, body, body_encoding, doc_json, doc_encoding, fields_json, changes_json,
         added_lines, removed_lines, summary, created_at, updated_at)
       VALUES (${p.addMany([
         recordId,
         version,
         effectiveOp,
         actorKind,
         actorId,
         actorName,
         sessionId,
         title,
         storedBody.stored,
         storedBody.encoding,
         storedDoc.stored,
         storedDoc.encoding,
         JSON.stringify(input.fields ?? {}),
         JSON.stringify(incomingChanges),
         bodyStats.added,
         bodyStats.removed,
         summary,
         now,
         now,
       ])})
       RETURNING id`,
      p.params,
    )
    await this.pruneAsync(tx, recordId)
    return {
      id: Number(inserted?.id ?? 0),
      recordId,
      version,
      op: effectiveOp,
      actorKind,
      actorId,
      actorName,
      sessionId,
      title,
      changes: incomingChanges,
      addedLines: bodyStats.added,
      removedLines: bodyStats.removed,
      summary,
      createdAt: now,
      updatedAt: now,
    }
  }

  async listAsync(driver: SqlDriverPort, recordId: string, opts?: { limit?: number; offset?: number }) {
    await this.ensureDriverSchemaAsync(driver)
    const id = recordId.trim()
    const limit = Math.min(Math.max(Number(opts?.limit) || 50, 1), 200)
    const offset = Math.max(Number(opts?.offset) || 0, 0)
    const p1 = createSqlParams(driver.dialect)
    const totalRow = await queryOneNativeOrFallback<{ n?: number }>(
      driver,
      `SELECT COUNT(*) AS n FROM page_revisions WHERE record_id = ${p1.add(id)}`,
      p1.params,
    )
    const p2 = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<RawRevisionRow>(
      driver,
      `SELECT id, record_id, version, op, actor_kind, actor_id, actor_name, session_id,
              title, '' AS body, '{}' AS fields_json, changes_json, added_lines, removed_lines, summary,
              created_at, updated_at
       FROM page_revisions
       WHERE record_id = ${p2.add(id)}
       ORDER BY version DESC, id DESC
       LIMIT ${p2.add(limit)} OFFSET ${p2.add(offset)}`,
      p2.params,
    )
    return {
      items: rows.map(rowToSummary),
      total: Number(totalRow?.n ?? 0),
    }
  }

  async getAsync(driver: SqlDriverPort, recordId: string, revisionId: number): Promise<PageRevisionDetail | null> {
    await this.ensureDriverSchemaAsync(driver)
    const id = recordId.trim()
    const p1 = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<RawRevisionRow>(
      driver,
      `SELECT id, record_id, version, op, actor_kind, actor_id, actor_name, session_id,
              title, body, body_encoding, doc_json, doc_encoding, fields_json, changes_json,
              added_lines, removed_lines, summary, created_at, updated_at
       FROM page_revisions
       WHERE record_id = ${p1.add(id)} AND id = ${p1.add(revisionId)}`,
      p1.params,
    )
    if (!row) return null
    const p2 = createSqlParams(driver.dialect)
    const prev = await queryOneNativeOrFallback<{
      version?: number
      body?: string
      body_encoding?: string
      fields_json?: string
    }>(
      driver,
      `SELECT version, body, body_encoding, fields_json
       FROM page_revisions
       WHERE record_id = ${p2.add(id)} AND version < ${p2.add(row.version)}
       ORDER BY version DESC, id DESC
       LIMIT 1`,
      p2.params,
    )

    let resolvedBody: string
    let resolvedPrevBody: string
    if (isFullEncoding(row.body_encoding)) {
      resolvedBody = row.body
      resolvedPrevBody = !prev
        ? ''
        : isFullEncoding(prev.body_encoding)
          ? (prev.body ?? '')
          : (await this.materializeFieldAtAsync(driver, id, Number(prev.version), 'body')).current
    } else {
      const mat = await this.materializeFieldAtAsync(driver, id, Number(row.version), 'body')
      resolvedBody = mat.current
      resolvedPrevBody = prev ? mat.prev : ''
    }

    const resolvedDocJson = isFullEncoding(row.doc_encoding)
      ? String(row.doc_json ?? '')
      : (await this.materializeFieldAtAsync(driver, id, Number(row.version), 'doc_json')).current

    return {
      ...rowToSummary(row),
      body: resolvedBody,
      ...(resolvedDocJson ? { docJson: resolvedDocJson } : {}),
      prevBody: resolvedPrevBody,
      fields: parseJsonObject(row.fields_json),
      prevFields: prev?.fields_json ? parseJsonObject(prev.fields_json) : {},
      prevVersion: prev?.version != null ? Number(prev.version) : null,
    }
  }

  async deleteForRecordAsync(driver: SqlDriverPort, recordId: string): Promise<void> {
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `DELETE FROM page_revisions WHERE record_id = ${p.add(recordId.trim())}`,
      p.params,
    )
  }

  private async pruneAsync(tx: SqlTx, recordId: string): Promise<void> {
    const pCount = createSqlParams(tx.dialect)
    const countRow = await queryOneNativeOrFallback<{ n?: number }>(
      tx,
      `SELECT COUNT(*) AS n FROM page_revisions WHERE record_id = ${pCount.add(recordId)}`,
      pCount.params,
    )
    if (Number(countRow?.n ?? 0) <= MAX_REVISIONS_PER_PAGE) return

    const pOld = createSqlParams(tx.dialect)
    const oldestKept = await queryOneNativeOrFallback<{
      id: number
      version: number
      body_encoding?: string
      doc_encoding?: string
    }>(
      tx,
      `SELECT id, version, body_encoding, doc_encoding
       FROM page_revisions
       WHERE record_id = ${pOld.add(recordId)}
       ORDER BY version DESC, id DESC
       LIMIT 1 OFFSET ${pOld.add(MAX_REVISIONS_PER_PAGE - 1)}`,
      pOld.params,
    )
    if (oldestKept && (!isFullEncoding(oldestKept.body_encoding) || !isFullEncoding(oldestKept.doc_encoding))) {
      const fullBody = isFullEncoding(oldestKept.body_encoding)
        ? null
        : (await this.materializeFieldAtAsync(tx, recordId, Number(oldestKept.version), 'body')).current
      const fullDoc = isFullEncoding(oldestKept.doc_encoding)
        ? null
        : (await this.materializeFieldAtAsync(tx, recordId, Number(oldestKept.version), 'doc_json')).current
      if (fullBody !== null) {
        const pUp = createSqlParams(tx.dialect)
        await executeNativeOrFallback(
          tx,
          `UPDATE page_revisions SET body = ${pUp.add(fullBody)}, body_encoding = 'full' WHERE id = ${pUp.add(oldestKept.id)}`,
          pUp.params,
        )
      }
      if (fullDoc !== null) {
        const pUp = createSqlParams(tx.dialect)
        await executeNativeOrFallback(
          tx,
          `UPDATE page_revisions SET doc_json = ${pUp.add(fullDoc)}, doc_encoding = 'full' WHERE id = ${pUp.add(oldestKept.id)}`,
          pUp.params,
        )
      }
    }

    const pDel = createSqlParams(tx.dialect)
    await executeNativeOrFallback(
      tx,
      `DELETE FROM page_revisions
       WHERE record_id = ${pDel.add(recordId)}
         AND id NOT IN (
           SELECT id FROM page_revisions
           WHERE record_id = ${pDel.add(recordId)}
           ORDER BY version DESC, id DESC
           LIMIT ${pDel.add(MAX_REVISIONS_PER_PAGE)}
         )`,
      pDel.params,
    )
  }
}
