import type { SqlDialect, SqlDriverPort } from '@biu/host-runtime/ports'
import {
  caseInsensitiveOrderSql,
  createSqlParams,
  inListSql,
  placeholder,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import type {
  CollectionGroupBucket,
  CollectionGroupQuery,
  CollectionListPageQuery,
  CollectionListPageResult,
} from '@biu/type-file-system'
import { emptySchemaValue } from '@biu/type-file-system'
import type { PageRow } from './store.ts'

export type SqlPageRow = {
  id: string
  title: string
  parent_id: string | null
  depends_on_json: string
  emoji: string
  created_at: number
  updated_at: number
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

const ID_RE = /^[A-Za-z0-9._-]+$/
const TAG_FLAT_PREFIX = 'tag::'
const GROUP_GRAIN_SUFFIX_RE = /::(?:day|week|month|quarter|year|relative)$/
const SQL_SINGLE_GROUPABLE_TAG_TYPES = new Set(['select', 'ref'])
const SQL_MULTI_GROUPABLE_TAG_TYPES = new Set(['multi-select', 'multi-ref', 'person', 'tag'])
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
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u

type SqlParamAtom =
  | { kind: 'param'; value: unknown }
  | { kind: 'inList'; values: readonly unknown[]; pgType?: 'text' | 'bigint' | 'int' | 'double precision' }

type SqlFrag = {
  /** Text fragments; length is always `atoms.length + 1`. */
  parts: string[]
  atoms: SqlParamAtom[]
}

function rawFrag(sql: string): SqlFrag {
  return { parts: [sql], atoms: [] }
}

function pVal(value: unknown): SqlParamAtom {
  return { kind: 'param', value }
}

function pInList(values: readonly unknown[], pgType: 'text' | 'bigint' | 'int' | 'double precision' = 'text'): SqlParamAtom {
  return { kind: 'inList', values, pgType }
}

function frag(strings: TemplateStringsArray, ...subs: Array<string | SqlFrag | SqlParamAtom>): SqlFrag {
  const parts: string[] = [strings[0] ?? '']
  const atoms: SqlParamAtom[] = []
  for (let i = 0; i < subs.length; i++) {
    const sub = subs[i]!
    const nextText = strings[i + 1] ?? ''
    if (typeof sub === 'string') {
      parts[parts.length - 1] += sub + nextText
    } else if ('parts' in sub) {
      parts[parts.length - 1] += sub.parts[0] ?? ''
      for (let j = 0; j < sub.atoms.length; j++) {
        atoms.push(sub.atoms[j]!)
        parts.push(sub.parts[j + 1] ?? '')
      }
      parts[parts.length - 1] += nextText
    } else {
      atoms.push(sub)
      parts.push(nextText)
    }
  }
  return { parts, atoms }
}

function joinFrags(list: readonly SqlFrag[], sep: string): SqlFrag {
  if (list.length === 0) return rawFrag('')
  const parts: string[] = [list[0]!.parts[0] ?? '']
  const atoms: SqlParamAtom[] = []
  for (let i = 0; i < list.length; i++) {
    const f = list[i]!
    if (i > 0) {
      parts[parts.length - 1] += sep + (f.parts[0] ?? '')
    }
    for (let j = 0; j < f.atoms.length; j++) {
      atoms.push(f.atoms[j]!)
      parts.push(f.parts[j + 1] ?? '')
    }
  }
  return { parts, atoms }
}

function compileFrag(dialect: SqlDialect, f: SqlFrag): { sql: string; params: unknown[] } {
  const params: unknown[] = []
  let out = f.parts[0] ?? ''
  for (let i = 0; i < f.atoms.length; i++) {
    const atom = f.atoms[i]!
    if (atom.kind === 'param') {
      params.push(atom.value)
      out += placeholder(dialect, params.length)
    } else if (dialect === 'sqlite' && atom.values.length > 250 && (atom.pgType ?? 'text') === 'text') {
      params.push(JSON.stringify(atom.values))
      out += `IN (SELECT value FROM json_each(${placeholder(dialect, params.length)}))`
    } else {
      const res = inListSql(dialect, atom.values, params.length + 1, atom.pgType ?? 'text')
      for (const item of res.params) params.push(item)
      out += res.sql
    }
    out += f.parts[i + 1] ?? ''
  }
  return { sql: out, params }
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

function escapeLike(raw: string): string {
  return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
}

function tokenizeSearchQuery(raw: string): string[] {
  return raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'*^():-]/g, '').trim())
    .filter((t) => t.length > 0 && /[\p{L}\p{N}]/u.test(t))
}

function buildLegacyUnicode61MatchQuery(raw: string): string | null {
  if (CJK_RE.test(raw)) return null
  const tokens = tokenizeSearchQuery(raw)
  if (!tokens.length) return null
  return tokens.map((t) => `"${t}"*`).join(' ')
}

function withinSpanMs(value: string): number {
  if (value === '1h') return 3600e3
  if (value === '24h') return 86400e3
  if (value === '7d') return 7 * 86400e3
  if (value === '30d') return 30 * 86400e3
  return 0
}

type KeysetCursor = { value: number | string; id: string }

function parseKeysetCursor(raw: unknown): KeysetCursor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as { value?: unknown; id?: unknown }
  const id = typeof rec.id === 'string' ? rec.id.trim() : ''
  if (!id || !ID_RE.test(id)) return null
  if (typeof rec.value === 'number' && Number.isFinite(rec.value)) return { value: rec.value, id }
  if (typeof rec.value === 'string') return { value: rec.value, id }
  return null
}

const driverTableExistsCache = new WeakMap<SqlDriverPort, Map<string, boolean>>()
const driverFtsModeCache = new WeakMap<SqlDriverPort, 'trigram' | 'unicode61' | 'none'>()

async function hasTableAsync(driver: SqlDriverPort, name: string): Promise<boolean> {
  let cache = driverTableExistsCache.get(driver)
  if (!cache) {
    cache = new Map<string, boolean>()
    driverTableExistsCache.set(driver, cache)
  }
  const cached = cache.get(name)
  if (cached !== undefined) return cached
  let exists = false
  try {
    if (driver.dialect === 'postgres') {
      const row = await queryOneNativeOrFallback<{ reg?: string | null }>(
        driver,
        `SELECT to_regclass(current_schema() || '.' || $1)::text AS reg`,
        [name],
      )
      exists = Boolean(row?.reg)
    } else {
      const row = await queryOneNativeOrFallback<{ ok?: number }>(
        driver,
        `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`,
        [name],
      )
      exists = Boolean(row)
    }
  } catch {
    exists = false
  }
  if (exists || (name !== 'tag_group_fields' && name !== 'tag_group_values')) {
    cache.set(name, exists)
  }
  return exists
}

async function getPagesFtsModeAsync(driver: SqlDriverPort): Promise<'trigram' | 'unicode61' | 'none'> {
  if (driver.dialect === 'postgres') return 'none'
  const cached = driverFtsModeCache.get(driver)
  if (cached !== undefined) return cached
  let mode: 'trigram' | 'unicode61' | 'none' = 'none'
  try {
    const row = await queryOneNativeOrFallback<{ sql?: string }>(
      driver,
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'pages_fts' LIMIT 1`,
    )
    if (row?.sql) {
      mode = /\btrigram\b/i.test(row.sql) ? 'trigram' : 'unicode61'
    }
  } catch {
    mode = 'none'
  }
  driverFtsModeCache.set(driver, mode)
  return mode
}

async function hasGroupIndexFieldAsync(driver: SqlDriverPort, field: string): Promise<boolean> {
  if (!(await hasTableAsync(driver, 'tag_group_fields')) || !(await hasTableAsync(driver, 'tag_group_values'))) {
    return false
  }
  try {
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<{ ok?: number }>(
      driver,
      `SELECT 1 AS ok FROM tag_group_fields WHERE collection = '/pages' AND field = ${p.add(field)} LIMIT 1`,
      p.params,
    )
    return Boolean(row)
  } catch {
    return false
  }
}

async function isCanonicalPersonKeyForFieldAsync(driver: SqlDriverPort, field: string, want: string): Promise<boolean> {
  if (want === 'user' || want === 'system' || want.startsWith('user:')) return true
  try {
    const p = createSqlParams(driver.dialect)
    const hit = await queryOneNativeOrFallback<{ ok?: number }>(
      driver,
      `SELECT 1 AS ok FROM tag_group_values WHERE collection = '/pages' AND field = ${p.add(field)} AND value = ${p.add(want)} LIMIT 1`,
      p.params,
    )
    return Boolean(hit)
  } catch {
    return false
  }
}

async function lookupTagFieldTypeAsync(driver: SqlDriverPort, packId: string, fieldKey: string): Promise<string | null> {
  if (!(await hasTableAsync(driver, 'tags'))) return null
  try {
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<{ fields_json?: string }>(
      driver,
      `SELECT fields_json FROM tags WHERE id = ${p.add(packId)} LIMIT 1`,
      p.params,
    )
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

function compileStringRuleFrag(colExpr: string, op: string, want: string): SqlFrag | null {
  if (op === 'is_empty') return rawFrag(`trim(${colExpr}) = ''`)
  if (op === 'not_empty') return rawFrag(`trim(${colExpr}) != ''`)
  if (op === 'eq') return frag`${colExpr} = ${pVal(want)}`
  if (op === 'neq') return frag`${colExpr} != ${pVal(want)}`
  if (op === 'contains') return frag`lower(${colExpr}) LIKE ${pVal(`%${escapeLike(want.toLowerCase())}%`)} ESCAPE '\\'`
  if (op === 'not_contains') return frag`lower(${colExpr}) NOT LIKE ${pVal(`%${escapeLike(want.toLowerCase())}%`)} ESCAPE '\\'`
  return null
}

function compileDatetimeRuleFrag(colExpr: string, op: string, want: string): SqlFrag | null {
  if (op === 'is_empty') return rawFrag('0 = 1')
  if (op === 'not_empty') return rawFrag('1 = 1')
  if (op === 'within' || (op === 'eq' && withinSpanMs(want) > 0)) {
    const span = withinSpanMs(want)
    if (!span) return rawFrag('0 = 1')
    return frag`(${colExpr} > 0 AND (${pVal(Date.now())} - ${colExpr}) <= ${pVal(span)})`
  }
  const num = Number(want)
  if (op === 'gt') return Number.isFinite(num) ? frag`${colExpr} > ${pVal(num)}` : rawFrag('0 = 1')
  if (op === 'lt') return Number.isFinite(num) ? frag`${colExpr} < ${pVal(num)}` : rawFrag('0 = 1')
  if (op === 'eq') return Number.isFinite(num) ? frag`${colExpr} = ${pVal(num)}` : frag`CAST(${colExpr} AS TEXT) = ${pVal(want)}`
  if (op === 'neq') return Number.isFinite(num) ? frag`${colExpr} != ${pVal(num)}` : frag`CAST(${colExpr} AS TEXT) != ${pVal(want)}`
  if (op === 'contains') return frag`CAST(${colExpr} AS TEXT) LIKE ${pVal(`%${escapeLike(want)}%`)} ESCAPE '\\'`
  if (op === 'not_contains') return frag`CAST(${colExpr} AS TEXT) NOT LIKE ${pVal(`%${escapeLike(want)}%`)} ESCAPE '\\'`
  return null
}

async function compileTreeRuleFrag(
  driver: SqlDriverPort,
  rule: { field: string; op: string; value: string },
): Promise<SqlFrag | null> {
  const field = rule.field.trim()
  const op = rule.op
  const want = rule.value
  if (!field || !VALID_FILTER_OPS.has(op)) return null
  if (field === 'shareScope' || field === '$scope') return rawFrag('1 = 1')

  if (field === 'id') return compileStringRuleFrag('p.id', op, want)
  if (field === 'title') return compileStringRuleFrag('p.title', op, want)
  if (field === 'parentId') return compileStringRuleFrag(`COALESCE(p.parent_id, '')`, op, want)
  if (field === 'emoji') return compileStringRuleFrag(`COALESCE(p.emoji, '')`, op, want)
  if (field === 'createdAt') return compileDatetimeRuleFrag('p.created_at', op, want)
  if (field === 'updatedAt') return compileDatetimeRuleFrag('p.updated_at', op, want)

  if (field === 'tag') {
    if (!(await hasTableAsync(driver, 'tag_stamps'))) return null
    if (op === 'is_empty') {
      return rawFrag(`NOT EXISTS (SELECT 1 FROM tag_stamps ts_f WHERE ts_f.collection = '/pages' AND ts_f.record_id = p.id)`)
    }
    if (op === 'not_empty') {
      return rawFrag(`EXISTS (SELECT 1 FROM tag_stamps ts_f WHERE ts_f.collection = '/pages' AND ts_f.record_id = p.id)`)
    }
    if (op === 'eq' || op === 'neq') {
      const hasTags = await hasTableAsync(driver, 'tags')
      const existsFrag = hasTags
        ? frag`EXISTS (SELECT 1 FROM tag_stamps ts_f LEFT JOIN tags tg_f ON tg_f.id = ts_f.tag_id WHERE ts_f.collection = '/pages' AND ts_f.record_id = p.id AND (ts_f.tag_id = ${pVal(want)} OR tg_f.label = ${pVal(want)}))`
        : frag`EXISTS (SELECT 1 FROM tag_stamps ts_f WHERE ts_f.collection = '/pages' AND ts_f.record_id = p.id AND ts_f.tag_id = ${pVal(want)})`
      return op === 'eq' ? existsFrag : frag`NOT ${existsFrag}`
    }
    return null
  }

  const flat = parseTagFlatKey(field)
  if (flat) {
    if (!(await hasTableAsync(driver, 'tag_attr_index'))) return null
    const fieldType = await lookupTagFieldTypeAsync(driver, flat.packId, flat.fieldKey)
    const isGroupIndexedMulti = fieldType !== null && SQL_MULTI_GROUPABLE_TAG_TYPES.has(fieldType)
    if (isGroupIndexedMulti && (await hasGroupIndexFieldAsync(driver, field))) {
      if (op === 'is_empty') {
        return frag`NOT EXISTS (SELECT 1 FROM tag_group_values tgv WHERE tgv.collection = '/pages' AND tgv.field = ${pVal(field)} AND tgv.record_id = p.id)`
      }
      if (op === 'not_empty') {
        return frag`EXISTS (SELECT 1 FROM tag_group_values tgv WHERE tgv.collection = '/pages' AND tgv.field = ${pVal(field)} AND tgv.record_id = p.id)`
      }
      if (op === 'eq' || op === 'neq') {
        if (fieldType === 'person' && !(await isCanonicalPersonKeyForFieldAsync(driver, field, want))) return null
        const match = frag`EXISTS (SELECT 1 FROM tag_group_values tgv WHERE tgv.collection = '/pages' AND tgv.field = ${pVal(field)} AND tgv.value = ${pVal(want)} AND tgv.record_id = p.id)`
        return op === 'eq' ? match : frag`NOT ${match}`
      }
      if (fieldType === 'person') return null
    }
    const base = () =>
      frag`SELECT 1 FROM tag_attr_index ai WHERE ai.collection = '/pages' AND ai.pack_id = ${pVal(flat.packId)} AND ai.field_key = ${pVal(flat.fieldKey)} AND ai.record_id = p.id`
    if (op === 'is_empty') return frag`NOT EXISTS (${base()} AND trim(ai.val_text) != '')`
    if (op === 'not_empty') return frag`EXISTS (${base()} AND trim(ai.val_text) != '')`
    if (fieldType === 'person') return null
    if (op === 'within' || (op === 'eq' && fieldType === 'datetime' && withinSpanMs(want) > 0)) {
      const span = withinSpanMs(want)
      if (!span) return rawFrag('0 = 1')
      return frag`EXISTS (${base()} AND ai.val_num IS NOT NULL AND ai.val_num > 0 AND (${pVal(Date.now())} - ai.val_num) <= ${pVal(span)})`
    }
    if (fieldType === 'boolean') {
      if (op === 'eq') return frag`EXISTS (${base()} AND ai.val_text = ${pVal(want === 'true' ? 'true' : 'false')})`
      if (op === 'neq') return frag`EXISTS (${base()} AND ai.val_text = ${pVal(want === 'true' ? 'false' : 'true')})`
      return null
    }
    const isMulti = fieldType === 'multi-select' || fieldType === 'string[]' || fieldType === 'multi-ref'
    if (op === 'eq') {
      if (isMulti) {
        return frag`EXISTS (${base()} AND (', ' || ai.val_text || ', ') LIKE ${pVal(`%, ${escapeLike(want)}, %`)} ESCAPE '\\')`
      }
      return frag`EXISTS (${base()} AND ai.val_text = ${pVal(want)})`
    }
    if (op === 'neq') {
      if (isMulti) {
        return frag`NOT EXISTS (${base()} AND (', ' || ai.val_text || ', ') LIKE ${pVal(`%, ${escapeLike(want)}, %`)} ESCAPE '\\')`
      }
      return frag`NOT EXISTS (${base()} AND ai.val_text = ${pVal(want)})`
    }
    if (op === 'contains') {
      return frag`EXISTS (${base()} AND lower(ai.val_text) LIKE ${pVal(`%${escapeLike(want.toLowerCase())}%`)} ESCAPE '\\')`
    }
    if (op === 'not_contains') {
      return frag`NOT EXISTS (${base()} AND lower(ai.val_text) LIKE ${pVal(`%${escapeLike(want.toLowerCase())}%`)} ESCAPE '\\')`
    }
    if (op === 'gt' || op === 'lt') {
      const num = Number(want)
      if (!Number.isFinite(num)) return rawFrag('0 = 1')
      return frag`EXISTS (${base()} AND ai.val_num IS NOT NULL AND ai.val_num ${op === 'gt' ? '>' : '<'} ${pVal(num)})`
    }
    return null
  }
  return null
}

async function compileFilterTreeFrag(driver: SqlDriverPort, raw: unknown): Promise<SqlFrag | null> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>

  if (rec.kind === 'rule' || typeof rec.field === 'string') {
    const field = String(rec.field ?? '').trim()
    if (!field) return null
    const op = typeof rec.op === 'string' && VALID_FILTER_OPS.has(rec.op) ? rec.op : 'eq'
    const value = rec.value == null ? '' : String(rec.value)
    if (op !== 'is_empty' && op !== 'not_empty' && value.trim() === '') return rawFrag('1 = 1')
    return compileTreeRuleFrag(driver, { field, op, value })
  }

  if (rec.kind !== 'group' && !Array.isArray(rec.children)) return null

  const children = Array.isArray(rec.children) ? rec.children : []
  const combinator = rec.combinator === 'or' ? 'OR' : 'AND'
  const compiledParts: SqlFrag[] = []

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
    const sub = await compileFilterTreeFrag(driver, child)
    if (!sub) return null
    if (sub.atoms.length === 0 && sub.parts[0] === '1 = 1' && combinator === 'AND') continue
    compiledParts.push(frag`(${sub})`)
  }

  if (!compiledParts.length) return rawFrag('1 = 1')
  if (compiledParts.length === 1) return compiledParts[0]!
  return frag`(${joinFrags(compiledParts, ` ${combinator} `)})`
}

async function findCyclicParentRootIdsAsync(driver: SqlDriverPort): Promise<string[]> {
  const rows = await queryNativeOrFallback<{ id: string; parent_id: string }>(
    driver,
    `SELECT id, parent_id FROM pages WHERE parent_id IS NOT NULL AND parent_id != '' AND parent_id != id`,
  )
  const roots: string[] = []
  if (rows.length >= 2) {
    const parentOf = new Map<string, string>()
    for (const r of rows) parentOf.set(r.id, r.parent_id)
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
  return roots
}

type AsyncWherePlan = {
  joins: SqlFrag[]
  where: SqlFrag[]
  treeRoot: boolean
  hasSimpleTreeRootOnly: boolean
  hasDeletedFilter: boolean
  trash: boolean
  validIds?: string[]
  emptyResult?: boolean
  cursor?: KeysetCursor | null
}

async function buildPagesWherePlanAsync(
  driver: SqlDriverPort,
  opts: {
    ids?: string[]
    q?: string
    filter?: Record<string, unknown>
    trash?: boolean
    tagId?: string
  },
): Promise<AsyncWherePlan | null> {
  const joins: SqlFrag[] = []
  const where: SqlFrag[] = []
  let hasDeletedFilter = false
  let validIds: string[] | undefined
  let hasExtraPredicates = false
  let treeRoot = false
  let cursor: KeysetCursor | null = null

  const hasMeta = await hasTableAsync(driver, 'record_meta')
  if (opts.trash) {
    if (!hasMeta) {
      return {
        joins: [],
        where: [rawFrag('1 = 0')],
        treeRoot: false,
        hasSimpleTreeRootOnly: false,
        hasDeletedFilter: false,
        trash: true,
        emptyResult: true,
      }
    }
    hasDeletedFilter = true
    joins.push(
      rawFrag(
        `INNER JOIN record_meta rm ON rm.collection = '/pages' AND rm.record_id = p.id AND rm.deleted_at IS NOT NULL`,
      ),
    )
  } else if (hasMeta) {
    const anyDeleted = await queryOneNativeOrFallback<{ ok?: number }>(
      driver,
      `SELECT 1 AS ok FROM record_meta WHERE collection = '/pages' AND deleted_at IS NOT NULL LIMIT 1`,
    )
    if (anyDeleted) {
      hasDeletedFilter = true
      where.push(
        rawFrag(
          `p.id NOT IN (SELECT rm.record_id FROM record_meta rm WHERE rm.collection = '/pages' AND rm.deleted_at IS NOT NULL)`,
        ),
      )
    }
  }

  if (opts.tagId) {
    if (!(await hasTableAsync(driver, 'tag_stamps'))) return null
    hasExtraPredicates = true
    joins.push(
      frag`INNER JOIN tag_stamps ts ON ts.collection = '/pages' AND ts.record_id = p.id AND ts.tag_id = ${pVal(opts.tagId)}`,
    )
  }

  if (opts.ids?.length) {
    const valid = opts.ids.filter((id) => ID_RE.test(id))
    if (!valid.length) {
      return {
        joins: [],
        where: [rawFrag('1 = 0')],
        treeRoot: false,
        hasSimpleTreeRootOnly: false,
        hasDeletedFilter,
        trash: Boolean(opts.trash),
        emptyResult: true,
      }
    }
    validIds = valid
    where.push(frag`p.id ${pInList(valid, 'text')}`)
  }

  const q = String(opts.q ?? '').trim()
  if (q) {
    hasExtraPredicates = true
    const ftsMode = await getPagesFtsModeAsync(driver)
    const hasEditorContent = await hasTableAsync(driver, 'editor_content')
    if (ftsMode === 'trigram') {
      const tokens = tokenizeSearchQuery(q)
      const trigramTokens = tokens.filter((t) => [...t].length >= 3)
      const shortTokens = tokens.filter((t) => [...t].length < 3)
      if (trigramTokens.length > 0) {
        joins.push(rawFrag(`INNER JOIN pages_fts fts ON fts.id = p.id`))
        where.push(frag`pages_fts MATCH ${pVal(trigramTokens.map((t) => `"${t}"`).join(' '))}`)
        for (const tok of shortTokens) {
          const pat = `%${escapeLike(tok.toLowerCase())}%`
          if (hasEditorContent) {
            where.push(
              frag`(lower(p.title) LIKE ${pVal(pat)} ESCAPE '\\' OR EXISTS (SELECT 1 FROM editor_content ec_q WHERE ec_q.collection = '/pages' AND ec_q.record_id = p.id AND lower(ec_q.body) LIKE ${pVal(pat)} ESCAPE '\\'))`,
            )
          } else {
            where.push(frag`lower(p.title) LIKE ${pVal(pat)} ESCAPE '\\'`)
          }
        }
      } else {
        const pat = `%${escapeLike(q.toLowerCase())}%`
        if (hasEditorContent) {
          where.push(
            frag`(lower(p.title) LIKE ${pVal(pat)} ESCAPE '\\' OR EXISTS (SELECT 1 FROM editor_content ec_q WHERE ec_q.collection = '/pages' AND ec_q.record_id = p.id AND lower(ec_q.body) LIKE ${pVal(pat)} ESCAPE '\\'))`,
          )
        } else {
          where.push(frag`lower(p.title) LIKE ${pVal(pat)} ESCAPE '\\'`)
        }
      }
    } else if (ftsMode === 'unicode61') {
      const ftsExpr = buildLegacyUnicode61MatchQuery(q)
      if (ftsExpr) {
        joins.push(rawFrag(`INNER JOIN pages_fts fts ON fts.id = p.id`))
        where.push(frag`pages_fts MATCH ${pVal(ftsExpr)}`)
      } else {
        const pat = `%${escapeLike(q.toLowerCase())}%`
        where.push(frag`lower(p.title) LIKE ${pVal(pat)} ESCAPE '\\'`)
      }
    } else {
      const pat = `%${escapeLike(q.toLowerCase())}%`
      if (hasEditorContent) {
        where.push(
          frag`(lower(p.title) LIKE ${pVal(pat)} ESCAPE '\\' OR EXISTS (SELECT 1 FROM editor_content ec_q WHERE ec_q.collection = '/pages' AND ec_q.record_id = p.id AND lower(ec_q.body) LIKE ${pVal(pat)} ESCAPE '\\'))`,
        )
      } else {
        where.push(frag`lower(p.title) LIKE ${pVal(pat)} ESCAPE '\\'`)
      }
    }
  }

  const filter = opts.filter
  if (filter) {
    let attrJoinIdx = 0
    for (const [key, rawVal] of Object.entries(filter)) {
      if (rawVal === undefined || rawVal === '') continue
      if (key === 'tag') continue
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
        const compiled = await compileFilterTreeFrag(driver, rawVal)
        if (!compiled) return null
        if (!(compiled.atoms.length === 0 && compiled.parts[0] === '1 = 1')) {
          hasExtraPredicates = true
          where.push(compiled)
        }
        continue
      }

      hasExtraPredicates = true

      if (key === 'id') {
        if (typeof rawVal !== 'string') return null
        where.push(frag`p.id = ${pVal(rawVal)}`)
        continue
      }
      if (key === 'title') {
        if (typeof rawVal !== 'string') return null
        where.push(frag`p.title = ${pVal(rawVal)}`)
        continue
      }
      if (key === 'parentId') {
        if (rawVal === null) {
          where.push(rawFrag(`(p.parent_id IS NULL OR p.parent_id = '')`))
        } else if (typeof rawVal === 'string') {
          where.push(frag`p.parent_id = ${pVal(rawVal)}`)
        } else {
          return null
        }
        continue
      }
      if (key === 'emoji') {
        if (typeof rawVal !== 'string') return null
        where.push(frag`COALESCE(p.emoji, '') = ${pVal(rawVal)}`)
        continue
      }
      if (key === 'createdAt' || key === 'updatedAt') {
        const num = Number(rawVal)
        if (!Number.isFinite(num)) return null
        where.push(frag`${key === 'createdAt' ? 'p.created_at' : 'p.updated_at'} = ${pVal(num)}`)
        continue
      }

      const flat = parseTagFlatKey(key)
      if (flat) {
        if (typeof rawVal !== 'string' && typeof rawVal !== 'number' && typeof rawVal !== 'boolean') {
          return null
        }
        const fieldType = await lookupTagFieldTypeAsync(driver, flat.packId, flat.fieldKey)
        if (fieldType !== null && SQL_MULTI_GROUPABLE_TAG_TYPES.has(fieldType)) {
          const want = typeof rawVal === 'boolean' ? (rawVal ? 'true' : 'false') : String(rawVal)
          if (!(await hasGroupIndexFieldAsync(driver, key))) return null
          if (fieldType === 'person' && !(await isCanonicalPersonKeyForFieldAsync(driver, key, want))) return null
          const alias = `tgv_${attrJoinIdx++}`
          joins.push(
            frag`INNER JOIN tag_group_values ${alias} ON ${alias}.collection = '/pages' AND ${alias}.field = ${pVal(key)} AND ${alias}.value = ${pVal(want)} AND ${alias}.record_id = p.id`,
          )
          continue
        }
        if (!(await hasTableAsync(driver, 'tag_attr_index'))) return null
        const alias = `ai_${attrJoinIdx++}`
        joins.push(
          frag`INNER JOIN tag_attr_index ${alias} ON ${alias}.collection = '/pages' AND ${alias}.pack_id = ${pVal(flat.packId)} AND ${alias}.field_key = ${pVal(flat.fieldKey)} AND ${alias}.record_id = p.id`,
        )
        if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
          where.push(frag`${alias}.val_num = ${pVal(rawVal)}`)
        } else {
          where.push(frag`${alias}.val_text = ${pVal(typeof rawVal === 'boolean' ? (rawVal ? 'true' : 'false') : String(rawVal))}`)
        }
        continue
      }
      return null
    }
  }

  return {
    joins,
    where,
    treeRoot,
    hasSimpleTreeRootOnly: treeRoot && !hasExtraPredicates,
    hasDeletedFilter,
    trash: Boolean(opts.trash),
    validIds,
    cursor,
  }
}

type AsyncOrderPlan = {
  joins: SqlFrag[]
  orderSql: string
  primaryKeysetCol?: string
  primaryKeysetCaseInsensitive?: boolean
  primaryDir?: 'ASC' | 'DESC'
  primaryIsNumeric?: boolean
}

async function buildPagesOrderPlanAsync(
  driver: SqlDriverPort,
  sortField: string,
  sortDir: 'asc' | 'desc',
  sorts?: Array<{ field: string; dir: 'asc' | 'desc' }>,
): Promise<AsyncOrderPlan | null> {
  const dialect: SqlDialect = driver.dialect
  const specs = sorts?.length ? sorts : [{ field: sortField, dir: sortDir }]
  const joins: SqlFrag[] = []
  const terms: string[] = []
  let sortAttrIdx = 0
  let primaryKeysetCol: string | undefined
  let primaryKeysetCaseInsensitive = false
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
      terms.push(caseInsensitiveOrderSql(dialect, 'p.title', dir))
      if (i === 0 && specs.length === 1) {
        primaryKeysetCol = 'p.title'
        primaryKeysetCaseInsensitive = true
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
      if (!(await hasTableAsync(driver, 'tag_attr_index'))) return null
      const alias = `ais_${sortAttrIdx++}`
      joins.push(
        frag`LEFT JOIN tag_attr_index ${alias} ON ${alias}.collection = '/pages' AND ${alias}.pack_id = ${pVal(flat.packId)} AND ${alias}.field_key = ${pVal(flat.fieldKey)} AND ${alias}.record_id = p.id`,
      )
      terms.push(`CASE WHEN ${alias}.record_id IS NULL THEN 1 ELSE 0 END ASC`)
      terms.push(`CASE WHEN ${alias}.val_num IS NOT NULL THEN 0 ELSE 1 END ASC`)
      terms.push(`${alias}.val_num ${dir}`)
      terms.push(caseInsensitiveOrderSql(dialect, `${alias}.val_text`, dir))
      continue
    }
    return null
  }

  const tieDir = specs[0]?.dir === 'desc' ? 'DESC' : 'ASC'
  terms.push(`p.id ${tieDir}`)
  return {
    joins,
    orderSql: terms.join(', '),
    primaryKeysetCol,
    primaryKeysetCaseInsensitive,
    primaryDir,
    primaryIsNumeric,
  }
}

function buildKeysetPredFrag(
  dialect: SqlDialect,
  cursor: KeysetCursor,
  orderPlan: AsyncOrderPlan,
): SqlFrag | null {
  if (!orderPlan.primaryKeysetCol || !orderPlan.primaryDir) return null
  const op = orderPlan.primaryDir === 'DESC' ? '<' : '>'
  if (orderPlan.primaryKeysetCol === 'p.id') {
    return frag`p.id ${op} ${pVal(cursor.id)}`
  }
  if (orderPlan.primaryIsNumeric && typeof cursor.value !== 'number') return null
  const col = orderPlan.primaryKeysetCol
  if (orderPlan.primaryKeysetCaseInsensitive) {
    if (dialect === 'postgres') {
      return frag`(lower(${col}) ${op} lower(${pVal(cursor.value)}) OR (lower(${col}) = lower(${pVal(cursor.value)}) AND p.id ${op} ${pVal(cursor.id)}))`
    }
    return frag`(${col} COLLATE NOCASE ${op} ${pVal(cursor.value)} OR (${col} COLLATE NOCASE = ${pVal(cursor.value)} AND p.id ${op} ${pVal(cursor.id)}))`
  }
  return frag`(${col} ${op} ${pVal(cursor.value)} OR (${col} = ${pVal(cursor.value)} AND p.id ${op} ${pVal(cursor.id)}))`
}

export async function queryPagesListPageAsync(
  driver: SqlDriverPort,
  query: CollectionListPageQuery,
): Promise<CollectionListPageResult | null> {
  const dialect = driver.dialect
  const wherePlan = await buildPagesWherePlanAsync(driver, {
    ids: query.ids,
    q: query.q,
    filter: query.filter,
    trash: query.trash,
    tagId: query.tagId,
  })
  if (!wherePlan) return null
  if (wherePlan.emptyResult) return { rows: [], total: 0 }

  const orderPlan = await buildPagesOrderPlanAsync(driver, query.sortField, query.sortDir, query.sorts)
  if (!orderPlan) return null

  const keysetFrag = wherePlan.cursor ? buildKeysetPredFrag(dialect, wherePlan.cursor, orderPlan) : null
  if (wherePlan.cursor && !keysetFrag) return null

  // Complex $treeRoot
  if (wherePlan.treeRoot && !wherePlan.hasSimpleTreeRootOnly) {
    const whereJoinFrag = joinFrags(wherePlan.joins, '\n')
    const whereClauseFrag = wherePlan.where.length ? frag`WHERE ${joinFrags(wherePlan.where, ' AND ')}` : rawFrag('')
    const cteFrag = frag`
      WITH _matched(id, parent_id) AS (
        SELECT p.id, p.parent_id FROM pages p ${whereJoinFrag} ${whereClauseFrag}
      )
    `
    const cycleRoots = await findCyclicParentRootIdsAsync(driver)
    const cycleFrag = cycleRoots.length > 0 ? frag` OR _m.id ${pInList(cycleRoots, 'text')}` : rawFrag('')
    const rootFilterFrag = frag`(_m.parent_id IS NULL OR _m.parent_id = '' OR _m.parent_id = _m.id OR NOT EXISTS (SELECT 1 FROM _matched _mp WHERE _mp.id = _m.parent_id)${cycleFrag})`

    const countCompiled = compileFrag(
      dialect,
      frag`${cteFrag} SELECT COUNT(*) AS total FROM _matched _m WHERE ${rootFilterFrag}`,
    )
    const countRow = await queryOneNativeOrFallback<{ total?: number }>(driver, countCompiled.sql, countCompiled.params)
    const total = Number(countRow?.total ?? 0)
    if (total === 0 || (!keysetFrag && query.offset >= total)) {
      return { rows: [], total }
    }

    const orderJoinFrag = joinFrags(orderPlan.joins, '\n')
    const extraWhereFrag = keysetFrag ? frag`AND ${keysetFrag}` : rawFrag('')
    const listCompiled = compileFrag(
      dialect,
      frag`${cteFrag}
        SELECT p.id, p.title, p.parent_id, p.depends_on_json, p.emoji, p.created_at, p.updated_at
        FROM _matched _m
        INNER JOIN pages p ON p.id = _m.id
        ${orderJoinFrag}
        WHERE ${rootFilterFrag} ${extraWhereFrag}
        ORDER BY ${orderPlan.orderSql}
        LIMIT ${pVal(query.limit)} OFFSET ${pVal(keysetFrag ? 0 : query.offset)}`,
    )
    const sqlRows = await queryNativeOrFallback<SqlPageRow>(driver, listCompiled.sql, listCompiled.params)
    return { rows: sqlRows.map(rowFromSql), total }
  }

  const effectiveWhere = [...wherePlan.where]
  if (wherePlan.hasSimpleTreeRootOnly) {
    const parentConds: SqlFrag[] = [rawFrag('p_par.id = p.parent_id')]
    if (wherePlan.trash) {
      parentConds.push(
        rawFrag(
          `p_par.id IN (SELECT rm_p.record_id FROM record_meta rm_p WHERE rm_p.collection = '/pages' AND rm_p.deleted_at IS NOT NULL)`,
        ),
      )
    } else if (wherePlan.hasDeletedFilter) {
      parentConds.push(
        rawFrag(
          `p_par.id NOT IN (SELECT rm_p.record_id FROM record_meta rm_p WHERE rm_p.collection = '/pages' AND rm_p.deleted_at IS NOT NULL)`,
        ),
      )
    }
    if (wherePlan.validIds?.length) {
      parentConds.push(frag`p_par.id ${pInList(wherePlan.validIds, 'text')}`)
    }
    const cycleRoots = await findCyclicParentRootIdsAsync(driver)
    const cycleFrag = cycleRoots.length > 0 ? frag` OR p.id ${pInList(cycleRoots, 'text')}` : rawFrag('')
    effectiveWhere.push(
      frag`(p.parent_id IS NULL OR p.parent_id = '' OR p.parent_id = p.id OR NOT EXISTS (SELECT 1 FROM pages p_par WHERE ${joinFrags(parentConds, ' AND ')})${cycleFrag})`,
    )
  }

  const whereJoinFrag = joinFrags(wherePlan.joins, '\n')
  const whereClauseFrag = effectiveWhere.length ? frag`WHERE ${joinFrags(effectiveWhere, ' AND ')}` : rawFrag('')

  const isSimpleDeletedOnlyCount =
    wherePlan.hasDeletedFilter &&
    !wherePlan.trash &&
    !wherePlan.treeRoot &&
    !wherePlan.hasSimpleTreeRootOnly &&
    !wherePlan.validIds &&
    wherePlan.joins.length === 0 &&
    effectiveWhere.length === 1 &&
    effectiveWhere[0]!.atoms.length === 0

  let total: number
  if (isSimpleDeletedOnlyCount) {
    const countRow = await queryOneNativeOrFallback<{ total?: number }>(
      driver,
      `SELECT (SELECT COUNT(*) FROM pages) - (
         SELECT COUNT(*) FROM record_meta rm
         INNER JOIN pages p ON p.id = rm.record_id
         WHERE rm.collection = '/pages' AND rm.deleted_at IS NOT NULL
       ) AS total`,
    )
    total = Math.max(0, Number(countRow?.total ?? 0))
  } else {
    const countCompiled = compileFrag(
      dialect,
      frag`SELECT COUNT(*) AS total FROM pages p ${whereJoinFrag} ${whereClauseFrag}`,
    )
    const countRow = await queryOneNativeOrFallback<{ total?: number }>(driver, countCompiled.sql, countCompiled.params)
    total = Number(countRow?.total ?? 0)
  }
  if (total === 0 || (!keysetFrag && query.offset >= total)) {
    return { rows: [], total }
  }

  const listWhere = keysetFrag ? [...effectiveWhere, keysetFrag] : effectiveWhere
  const listWhereFrag = listWhere.length ? frag`WHERE ${joinFrags(listWhere, ' AND ')}` : rawFrag('')
  const effectiveOffset = keysetFrag ? 0 : query.offset

  if (effectiveOffset >= 100 && orderPlan.joins.length === 0) {
    const compiled = compileFrag(
      dialect,
      frag`SELECT p.id, p.title, p.parent_id, p.depends_on_json, p.emoji, p.created_at, p.updated_at
       FROM pages p
       INNER JOIN (
         SELECT p.id FROM pages p
         ${whereJoinFrag}
         ${listWhereFrag}
         ORDER BY ${orderPlan.orderSql}
         LIMIT ${pVal(query.limit)} OFFSET ${pVal(effectiveOffset)}
       ) _pg ON _pg.id = p.id
       ORDER BY ${orderPlan.orderSql}`,
    )
    const sqlRows = await queryNativeOrFallback<SqlPageRow>(driver, compiled.sql, compiled.params)
    return { rows: sqlRows.map(rowFromSql), total }
  }

  const allJoinsFrag = joinFrags([...wherePlan.joins, ...orderPlan.joins], '\n')
  const compiled = compileFrag(
    dialect,
    frag`SELECT p.id, p.title, p.parent_id, p.depends_on_json, p.emoji, p.created_at, p.updated_at
     FROM pages p
     ${allJoinsFrag}
     ${listWhereFrag}
     ORDER BY ${orderPlan.orderSql}
     LIMIT ${pVal(query.limit)} OFFSET ${pVal(effectiveOffset)}`,
  )
  const sqlRows = await queryNativeOrFallback<SqlPageRow>(driver, compiled.sql, compiled.params)
  return { rows: sqlRows.map(rowFromSql), total }
}

export async function queryPagesGroupPageAsync(
  driver: SqlDriverPort,
  query: CollectionGroupQuery,
): Promise<CollectionGroupBucket[] | null> {
  if (GROUP_GRAIN_SUFFIX_RE.test(query.field)) return null
  const flat = parseTagFlatKey(query.field)
  if (!flat) return null
  const fieldType = await lookupTagFieldTypeAsync(driver, flat.packId, flat.fieldKey)
  const isMultiGroup = fieldType !== null && SQL_MULTI_GROUPABLE_TAG_TYPES.has(fieldType)
  if (fieldType !== null && !SQL_SINGLE_GROUPABLE_TAG_TYPES.has(fieldType) && !isMultiGroup) {
    return null
  }
  if (isMultiGroup) {
    if (!(await hasGroupIndexFieldAsync(driver, query.field))) return null
  } else if (!(await hasTableAsync(driver, 'tag_attr_index'))) {
    return null
  }

  const wherePlan = await buildPagesWherePlanAsync(driver, {
    ids: query.ids,
    q: query.q,
    filter: query.filter,
    trash: query.trash,
    tagId: query.tagId,
  })
  if (!wherePlan) return null
  if (wherePlan.emptyResult) return []

  const whereClauseFrag = wherePlan.where.length ? frag`WHERE ${joinFrags(wherePlan.where, ' AND ')}` : rawFrag('')
  if (isMultiGroup) {
    const joinsFrag = joinFrags(
      [
        ...wherePlan.joins,
        frag`LEFT JOIN tag_group_values tgv ON tgv.collection = '/pages' AND tgv.field = ${pVal(query.field)} AND tgv.record_id = p.id`,
      ],
      '\n',
    )
    const compiled = compileFrag(
      driver.dialect,
      frag`SELECT COALESCE(tgv.value, '') AS bucket_key, COUNT(*) AS cnt
       FROM pages p
       ${joinsFrag}
       ${whereClauseFrag}
       GROUP BY bucket_key
       ORDER BY cnt DESC, bucket_key ASC`,
    )
    const rows = await queryNativeOrFallback<{ bucket_key: string; cnt: number }>(
      driver,
      compiled.sql,
      compiled.params,
    )
    return rows.map((row) => ({ key: String(row.bucket_key ?? ''), count: Number(row.cnt ?? 0) }))
  }

  const joinsFrag = joinFrags(
    [
      ...wherePlan.joins,
      frag`LEFT JOIN tag_attr_index aig ON aig.collection = '/pages' AND aig.pack_id = ${pVal(flat.packId)} AND aig.field_key = ${pVal(flat.fieldKey)} AND aig.record_id = p.id`,
    ],
    '\n',
  )
  const compiled = compileFrag(
    driver.dialect,
    frag`SELECT COALESCE(aig.val_text, '') AS bucket_key, COUNT(*) AS cnt
     FROM pages p
     ${joinsFrag}
     ${whereClauseFrag}
     GROUP BY bucket_key
     ORDER BY cnt DESC, bucket_key ASC`,
  )
  const rows = await queryNativeOrFallback<{ bucket_key: string; cnt: number }>(driver, compiled.sql, compiled.params)
  return rows.map((row) => ({ key: String(row.bucket_key ?? ''), count: Number(row.cnt ?? 0) }))
}
