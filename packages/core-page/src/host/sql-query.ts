import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { isPostgresHandle, unwrapSqliteHandle } from '@biu/host-storage/sqlite'
import type {
  CollectionGroupBucket,
  CollectionGroupQuery,
  CollectionListPageQuery,
  CollectionListPageResult,
} from '@biu/type-file-system'
import { emptySchemaValue } from '@biu/type-file-system'
import type { PageRow } from './store.ts'

const ID_RE = /^[A-Za-z0-9._-]+$/
const TAG_FLAT_PREFIX = 'tag::'
const INLINE_SQL_IN_IDS = 250
const TEMP_ID_BATCH_CHUNK = 500

export type SqlPageRow = {
  id: string
  title: string
  parent_id: string | null
  depends_on_json: string
  emoji: string
  created_at: number
  updated_at: number
}

function parseTagFlatKey(key: string): { packId: string; fieldKey: string } | null {
  if (!key.startsWith(TAG_FLAT_PREFIX)) return null
  const rest = key.slice(TAG_FLAT_PREFIX.length)
  const split = rest.indexOf('::')
  if (split <= 0) return null
  const packId = rest.slice(0, split)
  const fieldKey = rest.slice(split + 2)
  return packId && fieldKey ? { packId, fieldKey } : null
}

function parseJsonList(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : []
  } catch {
    return []
  }
}

export function rowFromSql(row: SqlPageRow): PageRow {
  return {
    id: row.id,
    title: row.title,
    tags: [],
    notes: '',
    parentId: row.parent_id == null || row.parent_id === '' ? null : String(row.parent_id),
    dependsOn: parseJsonList(row.depends_on_json ?? '[]'),
    tag: emptySchemaValue(),
    emoji: row.emoji ?? '',
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  }
}

const tableExistsCache = new WeakMap<DatabaseSync, Map<string, boolean>>()
const ftsModeCache = new WeakMap<DatabaseSync, 'trigram' | 'unicode61' | 'none'>()
const perfIndexesEnsured = new WeakSet<DatabaseSync>()

function ensureIndexesOnce(db: DatabaseSync): void {
  const raw = unwrapSqliteHandle(db)
  if (perfIndexesEnsured.has(raw)) return
  try {
    const hasPages = Boolean(
      db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pages' LIMIT 1`).get(),
    )
    if (!hasPages) return
    perfIndexesEnsured.add(raw)
    db.exec(`CREATE INDEX IF NOT EXISTS pages_parent_updated ON pages(parent_id, updated_at DESC, id DESC)`)
    if (hasTable(db, 'record_meta')) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS record_meta_deleted_cover ON record_meta(collection, deleted_at, record_id);
        CREATE INDEX IF NOT EXISTS record_meta_deleted_lookup ON record_meta(collection, record_id) WHERE deleted_at IS NOT NULL;
      `)
    }
    if (isPostgresHandle(db)) {
      ftsModeCache.set(raw, 'none')
      return
    }
    const ftsRow = db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'pages_fts' LIMIT 1`)
      .get() as { sql?: string } | undefined
    const ftsSql = String(ftsRow?.sql ?? '')
    const hasTrigramBody = Boolean(ftsRow && /\btrigram\b/i.test(ftsSql) && /\bbody\b/i.test(ftsSql))
    if (!hasTrigramBody) {
      const hasEc = Boolean(
        db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'editor_content' LIMIT 1`).get(),
      )
      db.exec(`
        DROP TRIGGER IF EXISTS pages_fts_ai;
        DROP TRIGGER IF EXISTS pages_fts_ad;
        DROP TRIGGER IF EXISTS pages_fts_au;
        DROP TRIGGER IF EXISTS pages_fts_ec_ai;
        DROP TRIGGER IF EXISTS pages_fts_ec_au;
        DROP TRIGGER IF EXISTS pages_fts_ec_ad;
        DROP TABLE IF EXISTS pages_fts;
        CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
          id UNINDEXED,
          title,
          body,
          tokenize='trigram'
        );
      `)
      if (hasEc) {
        db.exec(`
          CREATE TRIGGER IF NOT EXISTS pages_fts_ai AFTER INSERT ON pages BEGIN
            INSERT INTO pages_fts(id, title, body)
            VALUES (
              new.id,
              new.title,
              COALESCE((SELECT substr(body, 1, 8000) FROM editor_content WHERE collection = '/pages' AND record_id = new.id), '')
            );
          END;
          CREATE TRIGGER IF NOT EXISTS pages_fts_ad AFTER DELETE ON pages BEGIN
            DELETE FROM pages_fts WHERE id = old.id;
          END;
          CREATE TRIGGER IF NOT EXISTS pages_fts_au AFTER UPDATE OF title ON pages BEGIN
            DELETE FROM pages_fts WHERE id = old.id;
            INSERT INTO pages_fts(id, title, body)
            VALUES (
              new.id,
              new.title,
              COALESCE((SELECT substr(body, 1, 8000) FROM editor_content WHERE collection = '/pages' AND record_id = new.id), '')
            );
          END;
          CREATE TRIGGER IF NOT EXISTS pages_fts_ec_ai AFTER INSERT ON editor_content
          WHEN new.collection = '/pages' BEGIN
            DELETE FROM pages_fts WHERE id = new.record_id;
            INSERT INTO pages_fts(id, title, body)
            SELECT id, title, substr(new.body, 1, 8000) FROM pages WHERE id = new.record_id;
          END;
          CREATE TRIGGER IF NOT EXISTS pages_fts_ec_au AFTER UPDATE OF body ON editor_content
          WHEN new.collection = '/pages' BEGIN
            DELETE FROM pages_fts WHERE id = new.record_id;
            INSERT INTO pages_fts(id, title, body)
            SELECT id, title, substr(new.body, 1, 8000) FROM pages WHERE id = new.record_id;
          END;
          CREATE TRIGGER IF NOT EXISTS pages_fts_ec_ad AFTER DELETE ON editor_content
          WHEN old.collection = '/pages' BEGIN
            DELETE FROM pages_fts WHERE id = old.record_id;
            INSERT INTO pages_fts(id, title, body)
            SELECT id, title, '' FROM pages WHERE id = old.record_id;
          END;
          INSERT INTO pages_fts(id, title, body)
          SELECT p.id, p.title, COALESCE(substr(ec.body, 1, 8000), '')
          FROM pages p
          LEFT JOIN editor_content ec ON ec.collection = '/pages' AND ec.record_id = p.id;
        `)
      } else {
        db.exec(`
          CREATE TRIGGER IF NOT EXISTS pages_fts_ai AFTER INSERT ON pages BEGIN
            INSERT INTO pages_fts(id, title, body) VALUES (new.id, new.title, '');
          END;
          CREATE TRIGGER IF NOT EXISTS pages_fts_ad AFTER DELETE ON pages BEGIN
            DELETE FROM pages_fts WHERE id = old.id;
          END;
          CREATE TRIGGER IF NOT EXISTS pages_fts_au AFTER UPDATE OF title ON pages BEGIN
            DELETE FROM pages_fts WHERE id = old.id;
            INSERT INTO pages_fts(id, title, body) VALUES (new.id, new.title, '');
          END;
          INSERT INTO pages_fts(id, title, body) SELECT id, title, '' FROM pages;
        `)
      }
      tableExistsCache.delete(raw)
      ftsModeCache.delete(raw)
    }
  } catch {
    /* read-only or minimal mock db */
  }
}

function hasTable(db: DatabaseSync, name: string): boolean {
  const raw = unwrapSqliteHandle(db)
  let cache = tableExistsCache.get(raw)
  if (!cache) {
    cache = new Map<string, boolean>()
    tableExistsCache.set(raw, cache)
  }
  const cached = cache.get(name)
  if (cached !== undefined) return cached
  const row = db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`)
    .get(name)
  const exists = Boolean(row)
  // tag_group_fields / tag_group_values 由 TagStore 按需懒建表，仅缓存 true 避免永久误判缺失
  if (exists || (name !== 'tag_group_fields' && name !== 'tag_group_values')) {
    cache.set(name, exists)
  }
  return exists
}

function getPagesFtsMode(db: DatabaseSync): 'trigram' | 'unicode61' | 'none' {
  const raw = unwrapSqliteHandle(db)
  if (isPostgresHandle(db)) return 'none'
  const cached = ftsModeCache.get(raw)
  if (cached !== undefined) return cached
  const row = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'pages_fts' LIMIT 1`)
    .get() as { sql?: string } | undefined
  let mode: 'trigram' | 'unicode61' | 'none' = 'none'
  if (row?.sql) {
    mode = /\btrigram\b/i.test(row.sql) ? 'trigram' : 'unicode61'
  }
  ftsModeCache.set(raw, mode)
  return mode
}

function escapeLike(raw: string): string {
  return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
}

type TempIdCacheEntry = {
  ref: readonly string[]
  len: number
  first: string | undefined
  mid: string | undefined
  last: string | undefined
  validCount: number
}

const tempIdCache = new WeakMap<DatabaseSync, TempIdCacheEntry>()
const tempTableReady = new WeakSet<DatabaseSync>()

function ensureTempPushdownIds(db: DatabaseSync, ids: readonly string[]): number {
  // Key by underlying raw connection (not wrapper proxy) because temp._biu_pushdown_ids lives on the raw connection.
  const raw = unwrapSqliteHandle(db)
  const mid = ids[ids.length >> 1]
  const cached = tempIdCache.get(raw)
  if (
    cached &&
    cached.ref === ids &&
    cached.len === ids.length &&
    cached.first === ids[0] &&
    cached.mid === mid &&
    cached.last === ids[ids.length - 1]
  ) {
    return cached.validCount
  }

  const valid: string[] = []
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i]!
    if (ID_RE.test(id)) valid.push(id)
  }

  if (!tempTableReady.has(raw)) {
    db.exec('CREATE TEMP TABLE IF NOT EXISTS _biu_pushdown_ids (id TEXT PRIMARY KEY) WITHOUT ROWID')
    tempTableReady.add(raw)
  }

  db.exec('SAVEPOINT _biu_pids_fill')
  try {
    db.exec('DELETE FROM temp._biu_pushdown_ids')
    if (valid.length > 0) {
      let i = 0
      if (valid.length >= TEMP_ID_BATCH_CHUNK) {
        const fullSql = `INSERT OR IGNORE INTO temp._biu_pushdown_ids(id) VALUES ${Array(TEMP_ID_BATCH_CHUNK).fill('(?)').join(',')}`
        const fullStmt = db.prepare(fullSql)
        for (; i + TEMP_ID_BATCH_CHUNK <= valid.length; i += TEMP_ID_BATCH_CHUNK) {
          fullStmt.run(...valid.slice(i, i + TEMP_ID_BATCH_CHUNK))
        }
      }
      const rem = valid.length - i
      if (rem > 0) {
        const remSql = `INSERT OR IGNORE INTO temp._biu_pushdown_ids(id) VALUES ${Array(rem).fill('(?)').join(',')}`
        db.prepare(remSql).run(...valid.slice(i))
      }
    }
    db.exec('RELEASE SAVEPOINT _biu_pids_fill')
  } catch (err) {
    try {
      db.exec('ROLLBACK TO SAVEPOINT _biu_pids_fill')
      db.exec('RELEASE SAVEPOINT _biu_pids_fill')
    } catch {
      /* ignore */
    }
    throw err
  }

  tempIdCache.set(raw, {
    ref: ids,
    len: ids.length,
    first: ids[0],
    mid,
    last: ids[ids.length - 1],
    validCount: valid.length,
  })
  return valid.length
}

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u

function tokenizeSearchQuery(raw: string): string[] {
  return raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'*^():-]/g, '').trim())
    .filter((t) => t.length > 0 && /[\p{L}\p{N}]/u.test(t))
}

/**
 * 将搜索词转成安全的 FTS5 `trigram` 查询表达式（支持中英文 / CJK 任意子串）。
 * FTS5 trigram 要求每个词项长度 >= 3；含更短词项时返回 null（调用方可拆分或回退 LIKE）。
 */
export function buildFtsMatchQuery(raw: string): string | null {
  const tokens = tokenizeSearchQuery(raw)
  if (!tokens.length) return null
  if (tokens.some((t) => [...t].length < 3)) return null
  return tokens.map((t) => `"${t}"`).join(' ')
}

function buildLegacyUnicode61MatchQuery(raw: string): string | null {
  if (CJK_RE.test(raw)) return null
  const tokens = tokenizeSearchQuery(raw)
  if (!tokens.length) return null
  return tokens.map((t) => `"${t}"*`).join(' ')
}

const GROUP_GRAIN_SUFFIX_RE = /::(?:day|week|month|quarter|year|relative)$/
const SQL_SINGLE_GROUPABLE_TAG_TYPES = new Set(['select', 'ref'])
const SQL_MULTI_GROUPABLE_TAG_TYPES = new Set(['multi-select', 'multi-ref', 'person', 'tag'])

function hasGroupIndexField(db: DatabaseSync, field: string): boolean {
  if (!hasTable(db, 'tag_group_fields') || !hasTable(db, 'tag_group_values')) return false
  try {
    const row = db
      .prepare(`SELECT 1 FROM tag_group_fields WHERE collection = '/pages' AND field = ? LIMIT 1`)
      .get(field)
    return Boolean(row)
  } catch {
    return false
  }
}

function isCanonicalPersonKeyForField(db: DatabaseSync, field: string, want: string): boolean {
  if (want === 'user' || want === 'system' || want.startsWith('user:')) return true
  try {
    const hit = db
      .prepare(`SELECT 1 FROM tag_group_values WHERE collection = '/pages' AND field = ? AND value = ? LIMIT 1`)
      .get(field, want)
    return Boolean(hit)
  } catch {
    return false
  }
}

function lookupTagFieldType(db: DatabaseSync, packId: string, fieldKey: string): string | null {
  if (!hasTable(db, 'tags')) return null
  try {
    const row = db
      .prepare('SELECT fields_json FROM tags WHERE id = ? LIMIT 1')
      .get(packId) as { fields_json?: string } | undefined
    if (!row?.fields_json) return null
    const parsed = JSON.parse(row.fields_json) as unknown
    if (!Array.isArray(parsed)) return null
    for (const item of parsed) {
      if (item && typeof item === 'object' && (item as { key?: unknown }).key === fieldKey) {
        return typeof (item as { type?: unknown }).type === 'string' ? (item as { type: string }).type : null
      }
    }
  } catch {
    /* ignore */
  }
  return null
}

function withinSpanMs(value: string): number {
  if (value === '1h') return 3600e3
  if (value === '24h') return 86400e3
  if (value === '7d') return 7 * 86400e3
  if (value === '30d') return 30 * 86400e3
  return 0
}

type CompiledPredicate = {
  sql: string
  params: SQLInputValue[]
}

const VALID_FILTER_OPS = new Set([
  'eq',
  'neq',
  'contains',
  'not_contains',
  'is_empty',
  'not_empty',
  'gt',
  'lt',
  'within',
])

function compileStringColumnRule(
  colExpr: string,
  op: string,
  want: string,
): CompiledPredicate | null {
  if (op === 'is_empty') return { sql: `trim(${colExpr}) = ''`, params: [] }
  if (op === 'not_empty') return { sql: `trim(${colExpr}) != ''`, params: [] }
  if (op === 'eq') return { sql: `${colExpr} = ?`, params: [want] }
  if (op === 'neq') return { sql: `${colExpr} != ?`, params: [want] }
  if (op === 'contains') {
    return { sql: `lower(${colExpr}) LIKE ? ESCAPE '\\'`, params: [`%${escapeLike(want.toLowerCase())}%`] }
  }
  if (op === 'not_contains') {
    return { sql: `lower(${colExpr}) NOT LIKE ? ESCAPE '\\'`, params: [`%${escapeLike(want.toLowerCase())}%`] }
  }
  return null
}

function compileDatetimeColumnRule(
  colExpr: string,
  op: string,
  want: string,
): CompiledPredicate | null {
  if (op === 'is_empty') return { sql: '0 = 1', params: [] }
  if (op === 'not_empty') return { sql: '1 = 1', params: [] }
  if (op === 'within' || (op === 'eq' && withinSpanMs(want) > 0)) {
    const span = withinSpanMs(want)
    if (!span) return { sql: '0 = 1', params: [] }
    return { sql: `(${colExpr} > 0 AND (? - ${colExpr}) <= ?)`, params: [Date.now(), span] }
  }
  const num = Number(want)
  if (op === 'gt') {
    return Number.isFinite(num) ? { sql: `${colExpr} > ?`, params: [num] } : { sql: '0 = 1', params: [] }
  }
  if (op === 'lt') {
    return Number.isFinite(num) ? { sql: `${colExpr} < ?`, params: [num] } : { sql: '0 = 1', params: [] }
  }
  if (op === 'eq') {
    return Number.isFinite(num)
      ? { sql: `${colExpr} = ?`, params: [num] }
      : { sql: `CAST(${colExpr} AS TEXT) = ?`, params: [want] }
  }
  if (op === 'neq') {
    return Number.isFinite(num)
      ? { sql: `${colExpr} != ?`, params: [num] }
      : { sql: `CAST(${colExpr} AS TEXT) != ?`, params: [want] }
  }
  if (op === 'contains') {
    return { sql: `CAST(${colExpr} AS TEXT) LIKE ? ESCAPE '\\'`, params: [`%${escapeLike(want)}%`] }
  }
  if (op === 'not_contains') {
    return { sql: `CAST(${colExpr} AS TEXT) NOT LIKE ? ESCAPE '\\'`, params: [`%${escapeLike(want)}%`] }
  }
  return null
}

function compileTreeRule(
  db: DatabaseSync,
  rule: { field: string; op: string; value: string },
): CompiledPredicate | null {
  const field = rule.field.trim()
  const op = rule.op
  const want = rule.value
  if (!field || !VALID_FILTER_OPS.has(op)) return null
  if (field === 'shareScope' || field === '$scope') return { sql: '1 = 1', params: [] }

  if (field === 'id') return compileStringColumnRule('p.id', op, want)
  if (field === 'title') return compileStringColumnRule('p.title', op, want)
  if (field === 'parentId') return compileStringColumnRule(`COALESCE(p.parent_id, '')`, op, want)
  if (field === 'emoji') return compileStringColumnRule(`COALESCE(p.emoji, '')`, op, want)
  if (field === 'createdAt') return compileDatetimeColumnRule('p.created_at', op, want)
  if (field === 'updatedAt') return compileDatetimeColumnRule('p.updated_at', op, want)

  if (field === 'tag') {
    if (!hasTable(db, 'tag_stamps')) return null
    if (op === 'is_empty') {
      return {
        sql: `NOT EXISTS (SELECT 1 FROM tag_stamps ts_f WHERE ts_f.collection = '/pages' AND ts_f.record_id = p.id)`,
        params: [],
      }
    }
    if (op === 'not_empty') {
      return {
        sql: `EXISTS (SELECT 1 FROM tag_stamps ts_f WHERE ts_f.collection = '/pages' AND ts_f.record_id = p.id)`,
        params: [],
      }
    }
    if (op === 'eq' || op === 'neq') {
      const hasTags = hasTable(db, 'tags')
      const existsSql = hasTags
        ? `EXISTS (SELECT 1 FROM tag_stamps ts_f LEFT JOIN tags tg_f ON tg_f.id = ts_f.tag_id WHERE ts_f.collection = '/pages' AND ts_f.record_id = p.id AND (ts_f.tag_id = ? OR tg_f.label = ?))`
        : `EXISTS (SELECT 1 FROM tag_stamps ts_f WHERE ts_f.collection = '/pages' AND ts_f.record_id = p.id AND ts_f.tag_id = ?)`
      const params: SQLInputValue[] = hasTags ? [want, want] : [want]
      return { sql: op === 'eq' ? existsSql : `NOT ${existsSql}`, params }
    }
    return null
  }

  const flat = parseTagFlatKey(field)
  if (flat) {
    if (!hasTable(db, 'tag_attr_index')) return null
    const fieldType = lookupTagFieldType(db, flat.packId, flat.fieldKey)
    const base = `SELECT 1 FROM tag_attr_index ai WHERE ai.collection = '/pages' AND ai.pack_id = ? AND ai.field_key = ? AND ai.record_id = p.id`
    const baseParams: SQLInputValue[] = [flat.packId, flat.fieldKey]

    const isGroupIndexedMulti = fieldType !== null && SQL_MULTI_GROUPABLE_TAG_TYPES.has(fieldType)
    if (isGroupIndexedMulti && hasGroupIndexField(db, field)) {
      const tgvAny = `SELECT 1 FROM tag_group_values tgv WHERE tgv.collection = '/pages' AND tgv.field = ? AND tgv.record_id = p.id`
      if (op === 'is_empty') {
        return { sql: `NOT EXISTS (${tgvAny})`, params: [field] }
      }
      if (op === 'not_empty') {
        return { sql: `EXISTS (${tgvAny})`, params: [field] }
      }
      if (op === 'eq' || op === 'neq') {
        // person 规范键为 user:<id> / user / system 或已索引的 agent sessionId；
        // 若传入未索引的纯显示名（如 '97'），回退到内存名称匹配以保持 item.name === want 语义一致。
        if (fieldType === 'person' && !isCanonicalPersonKeyForField(db, field, want)) return null
        const matchSql = `EXISTS (SELECT 1 FROM tag_group_values tgv WHERE tgv.collection = '/pages' AND tgv.field = ? AND tgv.value = ? AND tgv.record_id = p.id)`
        return { sql: op === 'eq' ? matchSql : `NOT ${matchSql}`, params: [field, want] }
      }
      if (fieldType === 'person') return null
    }
    if (op === 'is_empty') {
      return { sql: `NOT EXISTS (${base} AND trim(ai.val_text) != '')`, params: baseParams }
    }
    if (op === 'not_empty') {
      return { sql: `EXISTS (${base} AND trim(ai.val_text) != '')`, params: baseParams }
    }
    if (fieldType === 'person') return null
    if (op === 'within' || (op === 'eq' && fieldType === 'datetime' && withinSpanMs(want) > 0)) {
      const span = withinSpanMs(want)
      if (!span) return { sql: '0 = 1', params: [] }
      return {
        sql: `EXISTS (${base} AND ai.val_num IS NOT NULL AND ai.val_num > 0 AND (? - ai.val_num) <= ?)`,
        params: [...baseParams, Date.now(), span],
      }
    }
    if (fieldType === 'boolean') {
      if (op === 'eq') {
        const target = want === 'true' ? 'true' : 'false'
        return { sql: `EXISTS (${base} AND ai.val_text = ?)`, params: [...baseParams, target] }
      }
      if (op === 'neq') {
        const target = want === 'true' ? 'false' : 'true'
        return { sql: `EXISTS (${base} AND ai.val_text = ?)`, params: [...baseParams, target] }
      }
      return null
    }
    const isMulti = fieldType === 'multi-select' || fieldType === 'string[]' || fieldType === 'multi-ref'
    if (op === 'eq') {
      if (isMulti) {
        return {
          sql: `EXISTS (${base} AND (', ' || ai.val_text || ', ') LIKE ? ESCAPE '\\')`,
          params: [...baseParams, `%, ${escapeLike(want)}, %`],
        }
      }
      return { sql: `EXISTS (${base} AND ai.val_text = ?)`, params: [...baseParams, want] }
    }
    if (op === 'neq') {
      if (isMulti) {
        return {
          sql: `NOT EXISTS (${base} AND (', ' || ai.val_text || ', ') LIKE ? ESCAPE '\\')`,
          params: [...baseParams, `%, ${escapeLike(want)}, %`],
        }
      }
      return { sql: `NOT EXISTS (${base} AND ai.val_text = ?)`, params: [...baseParams, want] }
    }
    if (op === 'contains') {
      return {
        sql: `EXISTS (${base} AND lower(ai.val_text) LIKE ? ESCAPE '\\')`,
        params: [...baseParams, `%${escapeLike(want.toLowerCase())}%`],
      }
    }
    if (op === 'not_contains') {
      return {
        sql: `NOT EXISTS (${base} AND lower(ai.val_text) LIKE ? ESCAPE '\\')`,
        params: [...baseParams, `%${escapeLike(want.toLowerCase())}%`],
      }
    }
    if (op === 'gt' || op === 'lt') {
      const num = Number(want)
      if (!Number.isFinite(num)) return { sql: '0 = 1', params: [] }
      return {
        sql: `EXISTS (${base} AND ai.val_num IS NOT NULL AND ai.val_num ${op === 'gt' ? '>' : '<'} ?)`,
        params: [...baseParams, num],
      }
    }
    return null
  }

  return null
}

function compileFilterTreeNode(db: DatabaseSync, raw: unknown): CompiledPredicate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>

  if (rec.kind === 'rule' || typeof rec.field === 'string') {
    const field = String(rec.field ?? '').trim()
    if (!field) return null
    const op = typeof rec.op === 'string' && VALID_FILTER_OPS.has(rec.op) ? rec.op : 'eq'
    const value = rec.value == null ? '' : String(rec.value)
    if (op !== 'is_empty' && op !== 'not_empty' && value.trim() === '') {
      return { sql: '1 = 1', params: [] }
    }
    return compileTreeRule(db, { field, op, value })
  }

  if (rec.kind !== 'group' && !Array.isArray(rec.children)) {
    return null
  }

  const children = Array.isArray(rec.children) ? rec.children : []
  const combinator = rec.combinator === 'or' ? 'OR' : 'AND'
  const compiledParts: string[] = []
  const params: SQLInputValue[] = []

  for (const child of children) {
    if (!child || typeof child !== 'object' || Array.isArray(child)) continue
    const c = child as Record<string, unknown>
    if (c.kind === 'rule' || typeof c.field === 'string') {
      const op = typeof c.op === 'string' ? c.op : 'eq'
      const val = c.value == null ? '' : String(c.value)
      if (op !== 'is_empty' && op !== 'not_empty' && val.trim() === '') continue
    } else if (c.kind === 'group' || Array.isArray(c.children)) {
      if (!Array.isArray(c.children) || c.children.length === 0) continue
    } else {
      return null
    }
    const sub = compileFilterTreeNode(db, child)
    if (!sub) return null
    if (sub.sql === '1 = 1' && combinator === 'AND') continue
    compiledParts.push(`(${sub.sql})`)
    params.push(...sub.params)
  }

  if (!compiledParts.length) return { sql: '1 = 1', params: [] }
  if (compiledParts.length === 1) return { sql: compiledParts[0]!, params }
  return { sql: `(${compiledParts.join(` ${combinator} `)})`, params }
}

type KeysetCursor = {
  value: number | string
  id: string
}

function parseKeysetCursor(raw: unknown): KeysetCursor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as { value?: unknown; id?: unknown }
  const id = typeof rec.id === 'string' ? rec.id.trim() : ''
  if (!id || !ID_RE.test(id)) return null
  if (typeof rec.value === 'number' && Number.isFinite(rec.value)) return { value: rec.value, id }
  if (typeof rec.value === 'string') return { value: rec.value, id }
  return null
}

type WherePlan = {
  joins: string[]
  joinParams: SQLInputValue[]
  where: string[]
  whereParams: SQLInputValue[]
  treeRoot: boolean
  hasSimpleTreeRootOnly: boolean
  hasDeletedFilter: boolean
  trash: boolean
  idsMode: 'none' | 'inline' | 'temp' | 'json'
  inlineIds?: string[]
  jsonIds?: string
  cursor?: KeysetCursor | null
}

function buildPagesWherePlan(
  db: DatabaseSync,
  opts: {
    ids?: string[]
    q?: string
    filter?: Record<string, unknown>
    trash?: boolean
    tagId?: string
  },
): WherePlan | null {
  const joins: string[] = []
  const joinParams: SQLInputValue[] = []
  const where: string[] = []
  const whereParams: SQLInputValue[] = []
  let hasDeletedFilter = false
    let idsMode: 'none' | 'inline' | 'temp' | 'json' = 'none'
  let inlineIds: string[] | undefined
  let jsonIds: string | undefined
  let hasExtraPredicates = false
  let treeRoot = false
  let cursor: KeysetCursor | null = null

  // 1. 软删除过滤：仅当 record_meta 表存在时启用；回收站模式 INNER JOIN，常规模式用 NOT IN 走 record_meta_deleted_cover 覆盖索引 + Bloom 过滤
  const hasMeta = hasTable(db, 'record_meta')
  if (opts.trash) {
    if (!hasMeta) {
      return {
        joins: [],
        joinParams: [],
        where: ['1 = 0'],
        whereParams: [],
        treeRoot: false,
        hasSimpleTreeRootOnly: false,
        hasDeletedFilter: false,
        trash: true,
        idsMode: 'none',
      }
    }
    hasDeletedFilter = true
    joins.push(
      `INNER JOIN record_meta rm ON rm.collection = '/pages' AND rm.record_id = p.id AND rm.deleted_at IS NOT NULL`,
    )
  } else if (hasMeta) {
    const anyDeleted = db
      .prepare(`SELECT 1 FROM record_meta WHERE collection = '/pages' AND deleted_at IS NOT NULL LIMIT 1`)
      .get()
    if (anyDeleted) {
      hasDeletedFilter = true
      where.push(
        `p.id NOT IN (SELECT rm.record_id FROM record_meta rm WHERE rm.collection = '/pages' AND rm.deleted_at IS NOT NULL)`,
      )
    }
  }

  // 2. 标签 stamp 过滤
  if (opts.tagId) {
    if (!hasTable(db, 'tag_stamps')) return null
    hasExtraPredicates = true
    joins.push(
      `INNER JOIN tag_stamps ts ON ts.collection = '/pages' AND ts.record_id = p.id AND ts.tag_id = ?`,
    )
    joinParams.push(opts.tagId)
  }

  // 3. 显式 ID 过滤（>250 条走缓存的 TEMP TABLE WITHOUT ROWID，消除每请求 25MB JSON.stringify + json_each + TEMP B-TREE 排序）
  if (opts.ids?.length) {
    if (opts.ids.length <= INLINE_SQL_IN_IDS) {
      const valid = opts.ids.filter((id) => ID_RE.test(id))
      if (!valid.length) {
        return {
          joins: [],
          joinParams: [],
          where: ['1 = 0'],
          whereParams: [],
          treeRoot: false,
          hasSimpleTreeRootOnly: false,
          hasDeletedFilter,
          trash: Boolean(opts.trash),
          idsMode: 'none',
        }
      }
      idsMode = 'inline'
      inlineIds = valid
      where.push(`p.id IN (${valid.map(() => '?').join(', ')})`)
      whereParams.push(...valid)
    } else if (isPostgresHandle(db)) {
      const valid = opts.ids.filter((id) => ID_RE.test(id))
      if (!valid.length) {
        return {
          joins: [],
          joinParams: [],
          where: ['1 = 0'],
          whereParams: [],
          treeRoot: false,
          hasSimpleTreeRootOnly: false,
          hasDeletedFilter,
          trash: Boolean(opts.trash),
          idsMode: 'none',
        }
      }
      idsMode = 'json'
      jsonIds = JSON.stringify(valid)
      where.push(`p.id IN (SELECT value FROM json_each(?))`)
      whereParams.push(jsonIds)
    } else {
      const validCount = ensureTempPushdownIds(db, opts.ids)
      if (validCount === 0) {
        return {
          joins: [],
          joinParams: [],
          where: ['1 = 0'],
          whereParams: [],
          treeRoot: false,
          hasSimpleTreeRootOnly: false,
          hasDeletedFilter,
          trash: Boolean(opts.trash),
          idsMode: 'none',
        }
      }
      idsMode = 'temp'
      where.push(`EXISTS (SELECT 1 FROM temp._biu_pushdown_ids _pids WHERE _pids.id = p.id)`)
    }
  }

  // 4. 全文搜索 q（优先走 FTS5 trigram 倒排索引，覆盖 title + synced body，支持中文/CJK 子串）
  const q = String(opts.q ?? '').trim()
  if (q) {
    hasExtraPredicates = true
    const ftsMode = getPagesFtsMode(db)
    const hasEditorContent = hasTable(db, 'editor_content')
    if (ftsMode === 'trigram') {
      const tokens = tokenizeSearchQuery(q)
      const trigramTokens = tokens.filter((t) => [...t].length >= 3)
      const shortTokens = tokens.filter((t) => [...t].length < 3)
      if (trigramTokens.length > 0) {
        joins.push(`INNER JOIN pages_fts fts ON fts.id = p.id`)
        where.push(`pages_fts MATCH ?`)
        whereParams.push(trigramTokens.map((t) => `"${t}"`).join(' '))
        for (const tok of shortTokens) {
          const pat = `%${escapeLike(tok.toLowerCase())}%`
          if (hasEditorContent) {
            where.push(
              `(lower(p.title) LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM editor_content ec_q WHERE ec_q.collection = '/pages' AND ec_q.record_id = p.id AND lower(ec_q.body) LIKE ? ESCAPE '\\'))`,
            )
            whereParams.push(pat, pat)
          } else {
            where.push(`lower(p.title) LIKE ? ESCAPE '\\'`)
            whereParams.push(pat)
          }
        }
      } else {
        const pat = `%${escapeLike(q.toLowerCase())}%`
        if (hasEditorContent) {
          where.push(
            `(lower(p.title) LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM editor_content ec_q WHERE ec_q.collection = '/pages' AND ec_q.record_id = p.id AND lower(ec_q.body) LIKE ? ESCAPE '\\'))`,
          )
          whereParams.push(pat, pat)
        } else {
          where.push(`lower(p.title) LIKE ? ESCAPE '\\'`)
          whereParams.push(pat)
        }
      }
    } else if (ftsMode === 'unicode61') {
      const ftsExpr = buildLegacyUnicode61MatchQuery(q)
      if (ftsExpr) {
        joins.push(`INNER JOIN pages_fts fts ON fts.id = p.id`)
        where.push(`pages_fts MATCH ?`)
        whereParams.push(ftsExpr)
      } else {
        where.push(`lower(p.title) LIKE ? ESCAPE '\\'`)
        whereParams.push(`%${escapeLike(q.toLowerCase())}%`)
      }
    } else {
      where.push(`lower(p.title) LIKE ? ESCAPE '\\'`)
      whereParams.push(`%${escapeLike(q.toLowerCase())}%`)
    }
  }

  // 5. 结构化筛选（支持 $tree 组合树、$treeRoot 树根下推与可选 $cursor 键集分页）
  const filter = opts.filter
  if (filter) {
    let attrJoinIdx = 0
    for (const [key, rawVal] of Object.entries(filter)) {
      if (rawVal === undefined || rawVal === '') continue
      if (key === 'tag') continue // 已由 tagId 处理
      if (key === '$treeRoot') {
        if (rawVal === 'parentId') {
          treeRoot = true
          continue
        }
        return null
      }
      if (key === '$cursor') {
        cursor = parseKeysetCursor(rawVal)
        if (!cursor) return null
        continue
      }
      if (key === '$tree') {
        const compiled = compileFilterTreeNode(db, rawVal)
        if (!compiled) return null
        if (compiled.sql !== '1 = 1') {
          hasExtraPredicates = true
          where.push(compiled.sql)
          whereParams.push(...compiled.params)
        }
        continue
      }

      hasExtraPredicates = true

      if (key === 'id') {
        if (typeof rawVal !== 'string') return null
        where.push('p.id = ?')
        whereParams.push(rawVal)
        continue
      }
      if (key === 'title') {
        if (typeof rawVal !== 'string') return null
        where.push('p.title = ?')
        whereParams.push(rawVal)
        continue
      }
      if (key === 'parentId') {
        if (rawVal === null) {
          where.push(`(p.parent_id IS NULL OR p.parent_id = '')`)
        } else if (typeof rawVal === 'string') {
          where.push('p.parent_id = ?')
          whereParams.push(rawVal)
        } else {
          return null
        }
        continue
      }
      if (key === 'emoji') {
        if (typeof rawVal !== 'string') return null
        where.push(`COALESCE(p.emoji, '') = ?`)
        whereParams.push(rawVal)
        continue
      }
      if (key === 'createdAt' || key === 'updatedAt') {
        const num = Number(rawVal)
        if (!Number.isFinite(num)) return null
        where.push(`${key === 'createdAt' ? 'p.created_at' : 'p.updated_at'} = ?`)
        whereParams.push(num)
        continue
      }

      const flat = parseTagFlatKey(key)
      if (flat) {
        if (typeof rawVal !== 'string' && typeof rawVal !== 'number' && typeof rawVal !== 'boolean') {
          return null
        }
        const fieldType = lookupTagFieldType(db, flat.packId, flat.fieldKey)
        if (fieldType !== null && SQL_MULTI_GROUPABLE_TAG_TYPES.has(fieldType)) {
          const want = typeof rawVal === 'boolean' ? (rawVal ? 'true' : 'false') : String(rawVal)
          if (!hasGroupIndexField(db, key)) return null
          if (fieldType === 'person' && !isCanonicalPersonKeyForField(db, key, want)) return null
          // PRIMARY KEY (collection, field, record_id, value) 保证单值 JOIN 严格 1:1 不重行，
          // 用 INNER JOIN 让 SQLite 直接从覆盖索引 tag_group_lookup(collection, field, value, record_id) 驱动。
          const alias = `tgv_${attrJoinIdx++}`
          joins.push(
            `INNER JOIN tag_group_values ${alias} ON ${alias}.collection = '/pages' AND ${alias}.field = ? AND ${alias}.value = ? AND ${alias}.record_id = p.id`,
          )
          joinParams.push(key, want)
          continue
        }
        if (!hasTable(db, 'tag_attr_index')) return null
        const alias = `ai_${attrJoinIdx++}`
        joins.push(
          `INNER JOIN tag_attr_index ${alias} ON ${alias}.collection = '/pages' AND ${alias}.pack_id = ? AND ${alias}.field_key = ? AND ${alias}.record_id = p.id`,
        )
        joinParams.push(flat.packId, flat.fieldKey)
        if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
          where.push(`${alias}.val_num = ?`)
          whereParams.push(rawVal)
        } else {
          where.push(`${alias}.val_text = ?`)
          whereParams.push(typeof rawVal === 'boolean' ? (rawVal ? 'true' : 'false') : String(rawVal))
        }
        continue
      }

      // 未知/自定义计算字段：回退到全量内存过滤保证语义 100% 一致
      return null
    }
  }

  return {
    joins,
    joinParams,
    where,
    whereParams,
    treeRoot,
    hasSimpleTreeRootOnly: treeRoot && !hasExtraPredicates,
    hasDeletedFilter,
    trash: Boolean(opts.trash),
    idsMode,
    inlineIds,
    jsonIds,
    cursor,
  }
}

type OrderPlan = {
  joins: string[]
  joinParams: SQLInputValue[]
  orderSql: string
  primaryKeysetCol?: string
  primaryDir?: 'ASC' | 'DESC'
  primaryIsNumeric?: boolean
}

function buildPagesOrderPlan(
  db: DatabaseSync,
  sortField: string,
  sortDir: 'asc' | 'desc',
  sorts?: Array<{ field: string; dir: 'asc' | 'desc' }>,
): OrderPlan | null {
  const specs = sorts?.length ? sorts : [{ field: sortField, dir: sortDir }]
  const joins: string[] = []
  const joinParams: SQLInputValue[] = []
  const terms: string[] = []
  let sortAttrIdx = 0
  let primaryKeysetCol: string | undefined
  let primaryDir: 'ASC' | 'DESC' | undefined
  let primaryIsNumeric: boolean | undefined

  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!
    const dir = spec.dir === 'desc' ? 'DESC' : 'ASC'
    const field = spec.field.trim() || 'title'
    if (field === 'updatedAt') {
      terms.push(`p.updated_at ${dir}`)
      if (i === 0 && specs.length === 1) {
        primaryKeysetCol = 'p.updated_at'
        primaryDir = dir
        primaryIsNumeric = true
      }
      continue
    }
    if (field === 'createdAt') {
      terms.push(`p.created_at ${dir}`)
      if (i === 0 && specs.length === 1) {
        primaryKeysetCol = 'p.created_at'
        primaryDir = dir
        primaryIsNumeric = true
      }
      continue
    }
    if (field === 'title') {
      terms.push(`p.title COLLATE NOCASE ${dir}`)
      if (i === 0 && specs.length === 1) {
        primaryKeysetCol = 'p.title COLLATE NOCASE'
        primaryDir = dir
        primaryIsNumeric = false
      }
      continue
    }
    if (field === 'id') {
      terms.push(`p.id ${dir}`)
      if (i === 0 && specs.length === 1) {
        primaryKeysetCol = 'p.id'
        primaryDir = dir
        primaryIsNumeric = false
      }
      continue
    }
    if (field === 'parentId') {
      terms.push(`COALESCE(p.parent_id, '') ${dir}`)
      continue
    }

    const flat = parseTagFlatKey(field)
    if (flat) {
      if (!hasTable(db, 'tag_attr_index')) return null
      const alias = `ais_${sortAttrIdx++}`
      joins.push(
        `LEFT JOIN tag_attr_index ${alias} ON ${alias}.collection = '/pages' AND ${alias}.pack_id = ? AND ${alias}.field_key = ? AND ${alias}.record_id = p.id`,
      )
      joinParams.push(flat.packId, flat.fieldKey)
      // 有数值优先按数值排，否则按文本排；空值置后
      terms.push(`CASE WHEN ${alias}.record_id IS NULL THEN 1 ELSE 0 END ASC`)
      terms.push(`CASE WHEN ${alias}.val_num IS NOT NULL THEN 0 ELSE 1 END ASC`)
      terms.push(`${alias}.val_num ${dir}`)
      terms.push(`${alias}.val_text COLLATE NOCASE ${dir}`)
      continue
    }

    return null
  }

  const tieDir = specs[0]?.dir === 'desc' ? 'DESC' : 'ASC'
  terms.push(`p.id ${tieDir}`)
  return { joins, joinParams, orderSql: terms.join(', '), primaryKeysetCol, primaryDir, primaryIsNumeric }
}

function buildKeysetPredicate(
  cursor: KeysetCursor,
  orderPlan: OrderPlan,
): { sql: string; params: SQLInputValue[] } | null {
  if (!orderPlan.primaryKeysetCol || !orderPlan.primaryDir) return null
  const op = orderPlan.primaryDir === 'DESC' ? '<' : '>'
  if (orderPlan.primaryKeysetCol === 'p.id') {
    return { sql: `p.id ${op} ?`, params: [cursor.id] }
  }
  if (orderPlan.primaryIsNumeric && typeof cursor.value !== 'number') return null
  const col = orderPlan.primaryKeysetCol
  return {
    sql: `(${col} ${op} ? OR (${col} = ? AND p.id ${op} ?))`,
    params: [cursor.value, cursor.value, cursor.id],
  }
}

const cycleRootCache = new WeakMap<DatabaseSync, { fp: string; roots: string[] }>()

function dbCycleFingerprint(db: DatabaseSync): string {
  if (isPostgresHandle(db)) return ''
  try {
    const row = db
      .prepare('SELECT (SELECT data_version FROM pragma_data_version) AS dv, total_changes() AS tc')
      .get() as { dv?: number; tc?: number } | undefined
    return `${Number(row?.dv ?? 0)}:${Number(row?.tc ?? 0)}`
  } catch {
    return ''
  }
}

/**
 * Finds deterministic cycle-representative IDs for any cyclic `parent_id` chains in `pages`
 * (cached per DB mutation fingerprint so acyclic DBs incur 0 extra SQL on subsequent reads).
 */
function findCyclicParentRootIds(db: DatabaseSync): string[] {
  const raw = unwrapSqliteHandle(db)
  const fp = dbCycleFingerprint(db)
  const cached = fp ? cycleRootCache.get(raw) : undefined
  if (cached && cached.fp === fp) return cached.roots

  const rows = db
    .prepare(`SELECT id, parent_id FROM pages WHERE parent_id IS NOT NULL AND parent_id != '' AND parent_id != id`)
    .all() as Array<{ id: string; parent_id: string }>
  const roots: string[] = []
  if (rows.length >= 2) {
    const parentOf = new Map<string, string>()
    for (const r of rows) parentOf.set(r.id, r.parent_id)
    // 0 = unvisited, 1 = on current path, 2 = resolved
    const state = new Map<string, number>()
    for (const r of rows) {
      if (state.get(r.id) === 2) continue
      const trail: string[] = []
      let cur: string | undefined = r.id
      while (cur && !state.has(cur)) {
        state.set(cur, 1)
        trail.push(cur)
        const next = parentOf.get(cur)
        cur = next && parentOf.has(next) ? next : undefined
      }
      if (cur && state.get(cur) === 1) {
        const cycleSlice = trail.slice(trail.indexOf(cur))
        let rep = cycleSlice[0]!
        for (let i = 1; i < cycleSlice.length; i += 1) {
          if (cycleSlice[i]! < rep) rep = cycleSlice[i]!
        }
        roots.push(rep)
      }
      for (const visited of trail) state.set(visited, 2)
    }
    roots.sort()
  }
  if (fp) cycleRootCache.set(raw, { fp, roots })
  return roots
}

function buildSimpleTreeRootPredicate(
  db: DatabaseSync,
  plan: WherePlan,
): { sql: string; params: SQLInputValue[] } {
  const parentConds: string[] = ['p_par.id = p.parent_id']
  const params: SQLInputValue[] = []

  if (plan.trash) {
    parentConds.push(
      `p_par.id IN (SELECT rm_p.record_id FROM record_meta rm_p WHERE rm_p.collection = '/pages' AND rm_p.deleted_at IS NOT NULL)`,
    )
  } else if (plan.hasDeletedFilter) {
    parentConds.push(
      `p_par.id NOT IN (SELECT rm_p.record_id FROM record_meta rm_p WHERE rm_p.collection = '/pages' AND rm_p.deleted_at IS NOT NULL)`,
    )
  }

  if (plan.idsMode === 'temp') {
    parentConds.push(`EXISTS (SELECT 1 FROM temp._biu_pushdown_ids _pids_p WHERE _pids_p.id = p_par.id)`)
  } else if (plan.idsMode === 'json' && plan.jsonIds) {
    parentConds.push(`p_par.id IN (SELECT value FROM json_each(?))`)
    params.push(plan.jsonIds)
  } else if (plan.idsMode === 'inline' && plan.inlineIds?.length) {
    parentConds.push(`p_par.id IN (${plan.inlineIds.map(() => '?').join(', ')})`)
    params.push(...plan.inlineIds)
  }

  const cycleRoots = findCyclicParentRootIds(db)
  let cycleClause = ''
  if (cycleRoots.length > 0) {
    if (cycleRoots.length <= INLINE_SQL_IN_IDS) {
      cycleClause = ` OR p.id IN (${cycleRoots.map(() => '?').join(', ')})`
      params.push(...cycleRoots)
    } else {
      cycleClause = ` OR p.id IN (SELECT value FROM json_each(?))`
      params.push(JSON.stringify(cycleRoots))
    }
  }

  return {
    sql: `(p.parent_id IS NULL OR p.parent_id = '' OR p.parent_id = p.id OR NOT EXISTS (SELECT 1 FROM pages p_par WHERE ${parentConds.join(' AND ')})${cycleClause})`,
    params,
  }
}

/**
 * `/pages` 集合的 SQL 下推分页查询：
 * 过滤（含 `$tree` 与 `$treeRoot`）、排序、FTS5 trigram 搜索（含 CJK 与正文）、
 * 标签属性过滤/排序、键集分页与偏移分页全部在 SQLite 索引层完成，
 * 仅将命中的 limit 行实例化为 JS 对象。
 */
export function queryPagesListPage(
  db: DatabaseSync,
  query: CollectionListPageQuery,
): CollectionListPageResult | null {
  ensureIndexesOnce(db)

  const wherePlan = buildPagesWherePlan(db, {
    ids: query.ids,
    q: query.q,
    filter: query.filter,
    trash: query.trash,
    tagId: query.tagId,
  })
  if (!wherePlan) return null

  const orderPlan = buildPagesOrderPlan(db, query.sortField, query.sortDir, query.sorts)
  if (!orderPlan) return null

  // Keyset cursor predicate (if $cursor was supplied)
  const keysetPred = wherePlan.cursor ? buildKeysetPredicate(wherePlan.cursor, orderPlan) : null
  if (wherePlan.cursor && !keysetPred) return null

  // Complex $treeRoot (with search q / tagId / filters): use CTE over matched subset
  if (wherePlan.treeRoot && !wherePlan.hasSimpleTreeRootOnly) {
    const whereJoinSql = wherePlan.joins.join('\n')
    const whereSql = wherePlan.where.length ? `WHERE ${wherePlan.where.join(' AND ')}` : ''
    const cteSql = `
      WITH _matched(id, parent_id) AS (
        SELECT p.id, p.parent_id FROM pages p ${whereJoinSql} ${whereSql}
      )
    `
    const cycleRoots = findCyclicParentRootIds(db)
    const cycleParams: SQLInputValue[] = []
    let cycleClause = ''
    if (cycleRoots.length > 0) {
      if (cycleRoots.length <= INLINE_SQL_IN_IDS) {
        cycleClause = ` OR _m.id IN (${cycleRoots.map(() => '?').join(', ')})`
        cycleParams.push(...cycleRoots)
      } else {
        cycleClause = ` OR _m.id IN (SELECT value FROM json_each(?))`
        cycleParams.push(JSON.stringify(cycleRoots))
      }
    }
    const rootFilter = `(_m.parent_id IS NULL OR _m.parent_id = '' OR _m.parent_id = _m.id OR NOT EXISTS (SELECT 1 FROM _matched _mp WHERE _mp.id = _m.parent_id)${cycleClause})`
    const countRow = db
      .prepare(`${cteSql} SELECT COUNT(*) AS total FROM _matched _m WHERE ${rootFilter}`)
      .get(...wherePlan.joinParams, ...wherePlan.whereParams, ...cycleParams) as { total?: number } | undefined
    const total = Number(countRow?.total ?? 0)
    if (total === 0 || (!keysetPred && query.offset >= total)) {
      return { rows: [], total }
    }
    const orderJoinSql = orderPlan.joins.join('\n')
    const extraWhere = keysetPred ? `AND ${keysetPred.sql}` : ''
    const listParams: SQLInputValue[] = [
      ...wherePlan.joinParams,
      ...wherePlan.whereParams,
      ...orderPlan.joinParams,
      ...cycleParams,
      ...(keysetPred ? keysetPred.params : []),
      query.limit,
      keysetPred ? 0 : query.offset,
    ]
    const sqlRows = db
      .prepare(
        `${cteSql}
         SELECT p.id, p.title, p.parent_id, p.depends_on_json, p.emoji, p.created_at, p.updated_at
         FROM _matched _m
         INNER JOIN pages p ON p.id = _m.id
         ${orderJoinSql}
         WHERE ${rootFilter} ${extraWhere}
         ORDER BY ${orderPlan.orderSql}
         LIMIT ? OFFSET ?`,
      )
      .all(...listParams) as SqlPageRow[]
    return { rows: sqlRows.map(rowFromSql), total }
  }

  // Simple $treeRoot (no search/extra filter): directly append indexed parent_id root predicate
  const effectiveWhere = [...wherePlan.where]
  const effectiveWhereParams = [...wherePlan.whereParams]
  if (wherePlan.hasSimpleTreeRootOnly) {
    const rootPred = buildSimpleTreeRootPredicate(db, wherePlan)
    effectiveWhere.push(rootPred.sql)
    effectiveWhereParams.push(...rootPred.params)
  }

  const whereJoinSql = wherePlan.joins.join('\n')
  const whereSql = effectiveWhere.length ? `WHERE ${effectiveWhere.join(' AND ')}` : ''

  // COUNT(*) 不需要排序 JOIN；
  // 1) 无筛选常规分页：直接用 O(deleted) 差值计数（总页数 - 已删页数），走 record_meta_deleted_cover 覆盖索引，零表回查
  // 2) 当使用 temp._biu_pushdown_ids 时用 INNER JOIN 驱动计数避免扫全表
  const isSimpleDeletedOnlyCount =
    wherePlan.hasDeletedFilter &&
    !wherePlan.trash &&
    !wherePlan.treeRoot &&
    !wherePlan.hasSimpleTreeRootOnly &&
    wherePlan.idsMode === 'none' &&
    wherePlan.joins.length === 0 &&
    effectiveWhere.length === 1 &&
    effectiveWhereParams.length === 0
  let total: number
  if (isSimpleDeletedOnlyCount) {
    const countRow = db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM pages) - (
           SELECT COUNT(*) FROM record_meta rm
           INNER JOIN pages p ON p.id = rm.record_id
           WHERE rm.collection = '/pages' AND rm.deleted_at IS NOT NULL
         ) AS total`,
      )
      .get() as { total?: number } | undefined
    total = Math.max(0, Number(countRow?.total ?? 0))
  } else {
    const tempExistsClause = `EXISTS (SELECT 1 FROM temp._biu_pushdown_ids _pids WHERE _pids.id = p.id)`
    const useTempJoinForCount = wherePlan.idsMode === 'temp' && effectiveWhere.includes(tempExistsClause)
    const countWhere = useTempJoinForCount
      ? effectiveWhere.filter((w) => w !== tempExistsClause)
      : effectiveWhere
    const countJoinSql = useTempJoinForCount
      ? [`INNER JOIN temp._biu_pushdown_ids _pids ON _pids.id = p.id`, ...wherePlan.joins].join('\n')
      : whereJoinSql
    const countWhereSql = countWhere.length ? `WHERE ${countWhere.join(' AND ')}` : ''
    const countRow = db
      .prepare(`SELECT COUNT(*) AS total FROM pages p ${countJoinSql} ${countWhereSql}`)
      .get(...wherePlan.joinParams, ...effectiveWhereParams) as { total?: number } | undefined
    total = Number(countRow?.total ?? 0)
  }
  if (total === 0 || (!keysetPred && query.offset >= total)) {
    return { rows: [], total }
  }

  const listWhere = keysetPred ? [...effectiveWhere, keysetPred.sql] : effectiveWhere
  const listWhereParams = keysetPred ? [...effectiveWhereParams, ...keysetPred.params] : effectiveWhereParams
  const listWhereSql = listWhere.length ? `WHERE ${listWhere.join(' AND ')}` : ''
  const allJoins = [...wherePlan.joins, ...orderPlan.joins].join('\n')
  const effectiveOffset = keysetPred ? 0 : query.offset

  // Deferred join for deep OFFSET pagination without order JOINs to avoid reading full rows while skipping
  if (effectiveOffset >= 100 && orderPlan.joins.length === 0) {
    const innerParams: SQLInputValue[] = [
      ...wherePlan.joinParams,
      ...listWhereParams,
      query.limit,
      effectiveOffset,
    ]
    const sqlRows = db
      .prepare(
        `SELECT p.id, p.title, p.parent_id, p.depends_on_json, p.emoji, p.created_at, p.updated_at
         FROM pages p
         INNER JOIN (
           SELECT p.id FROM pages p
           ${whereJoinSql}
           ${listWhereSql}
           ORDER BY ${orderPlan.orderSql}
           LIMIT ? OFFSET ?
         ) _pg ON _pg.id = p.id
         ORDER BY ${orderPlan.orderSql}`,
      )
      .all(...innerParams) as SqlPageRow[]
    return { rows: sqlRows.map(rowFromSql), total }
  }

  const listParams: SQLInputValue[] = [
    ...wherePlan.joinParams,
    ...orderPlan.joinParams,
    ...listWhereParams,
    query.limit,
    effectiveOffset,
  ]
  const sqlRows = db
    .prepare(
      `SELECT p.id, p.title, p.parent_id, p.depends_on_json, p.emoji, p.created_at, p.updated_at
       FROM pages p
       ${allJoins}
       ${listWhereSql}
       ORDER BY ${orderPlan.orderSql}
       LIMIT ? OFFSET ?`,
    )
    .all(...listParams) as SqlPageRow[]

  return {
    rows: sqlRows.map(rowFromSql),
    total,
  }
}

/**
 * `/pages` 集合的 SQL 下推分组聚合查询：
 * - 单值离散字段（`select` / `ref`，或无元数据的测试表）：直接通过 `tag_attr_index` 做 SQL `GROUP BY`；
 * - 多值 / 人员字段（`multi-select` / `multi-ref` / `person` / `tag`）：直接通过持久化倒排表 `tag_group_values`
 *   做 SQL `GROUP BY`（多值精确拆分 + 零百万级 ID 拉回 Node.js）；
 * - 含时间粒度后缀（`::day` 等）或 `datetime` / `number` / `boolean` 等非离散字段返回 `null` 交由策略分桶。
 */
export function queryPagesGroupPage(
  db: DatabaseSync,
  query: CollectionGroupQuery,
): CollectionGroupBucket[] | null {
  ensureIndexesOnce(db)
  if (GROUP_GRAIN_SUFFIX_RE.test(query.field)) return null
  const flat = parseTagFlatKey(query.field)
  if (!flat) return null
  const fieldType = lookupTagFieldType(db, flat.packId, flat.fieldKey)
  const isMultiGroup = fieldType !== null && SQL_MULTI_GROUPABLE_TAG_TYPES.has(fieldType)
  if (fieldType !== null && !SQL_SINGLE_GROUPABLE_TAG_TYPES.has(fieldType) && !isMultiGroup) {
    return null
  }
  if (isMultiGroup) {
    if (!hasGroupIndexField(db, query.field)) return null
  } else if (!hasTable(db, 'tag_attr_index')) {
    return null
  }

  const wherePlan = buildPagesWherePlan(db, {
    ids: query.ids,
    q: query.q,
    filter: query.filter,
    trash: query.trash,
    tagId: query.tagId,
  })
  if (!wherePlan) return null

  const whereSql = wherePlan.where.length ? `WHERE ${wherePlan.where.join(' AND ')}` : ''
  if (isMultiGroup) {
    const joins = [
      ...wherePlan.joins,
      `LEFT JOIN tag_group_values tgv ON tgv.collection = '/pages' AND tgv.field = ? AND tgv.record_id = p.id`,
    ].join('\n')
    const params: SQLInputValue[] = [
      ...wherePlan.joinParams,
      query.field,
      ...wherePlan.whereParams,
    ]
    const rows = db
      .prepare(
        `SELECT COALESCE(tgv.value, '') AS bucket_key, COUNT(*) AS cnt
         FROM pages p
         ${joins}
         ${whereSql}
         GROUP BY bucket_key
         ORDER BY cnt DESC, bucket_key ASC`,
      )
      .all(...params) as Array<{ bucket_key: string; cnt: number }>
    return rows.map((row) => ({ key: String(row.bucket_key ?? ''), count: Number(row.cnt ?? 0) }))
  }

  const joins = [
    ...wherePlan.joins,
    `LEFT JOIN tag_attr_index aig ON aig.collection = '/pages' AND aig.pack_id = ? AND aig.field_key = ? AND aig.record_id = p.id`,
  ].join('\n')
  const params: SQLInputValue[] = [
    ...wherePlan.joinParams,
    flat.packId,
    flat.fieldKey,
    ...wherePlan.whereParams,
  ]

  const rows = db
    .prepare(
      `SELECT COALESCE(aig.val_text, '') AS bucket_key, COUNT(*) AS cnt
       FROM pages p
       ${joins}
       ${whereSql}
       GROUP BY bucket_key
       ORDER BY cnt DESC, bucket_key ASC`,
    )
    .all(...params) as Array<{ bucket_key: string; cnt: number }>

  return rows.map((row) => ({ key: String(row.bucket_key ?? ''), count: Number(row.cnt ?? 0) }))
}
