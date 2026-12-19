import { asPerson, asPersonList, type FieldSpec, type FieldType, type PersonValue } from './field-values.ts'
import {
  isReservedSchemaFieldKey,
  isReservedSchemaFieldLabel,
  isSchemaFieldKey,
  resolveBuiltinFieldKeys,
  type BuiltinFieldsConfig,
  type OptionalBuiltinFieldKey,
} from './builtins.ts'

/** 标签包内允许的字段类型，含标签（可再贴标签）。 */
export const ATOMIC_FIELD_TYPES = [
  'string',
  'number',
  'boolean',
  'select',
  'multi-select',
  'datetime',
  'url',
  'image',
  'attachment',
  'document',
  'file',
  'action',
  'tag',
  'person',
  'ref',
  'multi-ref',
] as const satisfies readonly FieldType[]

/** 标签属性可选类型。`file` 是记录正文（db_content），不是标签字段。 */
export const TAG_PROPERTY_TYPES = ATOMIC_FIELD_TYPES.filter((type) => type !== 'file')

export function isTagFieldType(type: unknown): boolean {
  return type === 'tag'
}

export function isRefFieldType(type: unknown): type is 'ref' | 'multi-ref' {
  return type === 'ref' || type === 'multi-ref'
}

export type AtomicFieldType = (typeof ATOMIC_FIELD_TYPES)[number]

function isAtomicFieldType(type: unknown): type is AtomicFieldType {
  return typeof type === 'string' && (ATOMIC_FIELD_TYPES as readonly string[]).includes(type)
}

function generateStableSchemaFieldKey(used: Set<string>): string {
  for (let i = 0; i < 64; i += 1) {
    const key = String(((Math.random() * 0x7fffffff) | 0) || 1)
    if (isSchemaFieldKey(key) && !used.has(key) && !isReservedSchemaFieldKey(key)) return key
  }
  let n = Date.now()
  while (used.has(String(n)) || !isSchemaFieldKey(String(n)) || isReservedSchemaFieldKey(String(n))) {
    n += 1
  }
  return String(n)
}

export type SchemaFieldView = {
  id: string
  name: string
  code: string
}

export type SchemaPackField = FieldSpec & {
  key: string
  type: AtomicFieldType
  deleted?: boolean
  /** 该标签属性可复用的自定义沙箱视图代码列表；表格视图仅通过 columnViews[colKey].activeId 记录当前选择。 */
  views?: SchemaFieldView[]
}

export type CollectionSchemaPack = {
  id: string
  label: string
  fields: SchemaPackField[]
}

function normalizeSchemaFieldViews(raw: unknown): SchemaFieldView[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: SchemaFieldView[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const item = entry as Record<string, unknown>
    const id = String(item.id ?? '').trim()
    if (!id || id === 'default' || seen.has(id)) continue
    seen.add(id)
    const name = String(item.name ?? '').trim() || `沙箱视图 ${out.length + 1}`
    const code = typeof item.code === 'string' ? item.code : ''
    out.push({ id, name, code })
  }
  return out.length ? out : undefined
}

function atomicSchemaField(key: string, row: Record<string, unknown>, fieldLabel: string): SchemaPackField {
  const field: SchemaPackField = {
    key,
    label: fieldLabel,
    type: isTagFieldType(row.type) ? 'tag' : (row.type as AtomicFieldType),
    writable: row.writable !== false,
  }
  if (row.deleted === true) field.deleted = true
  const desc = String(row.description ?? '').trim()
  if (desc) field.description = desc
  if (Array.isArray(row.enum)) field.enum = row.enum.map((option) => String(option)).filter(Boolean)
  if (row.enumLabels && typeof row.enumLabels === 'object' && !Array.isArray(row.enumLabels)) {
    field.enumLabels = Object.fromEntries(
      Object.entries(row.enumLabels as Record<string, unknown>)
        .map(([value, text]) => [value, String(text ?? '').trim()])
        .filter(([value, text]) => Boolean(value && text && field.enum?.includes(value))),
    )
  }
  const views = normalizeSchemaFieldViews(row.views)
  if (views) field.views = views
  return field
}

/** 标签属性写入时允许的规范字段键名。 */
export const SCHEMA_FIELD_ALLOWED_KEYS = [
  'key',
  'label',
  'type',
  'writable',
  'deleted',
  'description',
  'enum',
  'enumLabels',
  'views',
] as const

/** 读取 /tags/<id> 时动态附加的只读回显键；写回时允许透传并自动剥离。 */
export const SCHEMA_FIELD_ECHO_KEYS = [
  'observedOptions',
  'example',
] as const

/** 常见误写键名到规范键名的提示映射。 */
export const SCHEMA_FIELD_KEY_HINTS: Readonly<Record<string, (typeof SCHEMA_FIELD_ALLOWED_KEYS)[number]>> = {
  options: 'enum',
  choices: 'enum',
  optionLabels: 'enumLabels',
  summary: 'description',
  desc: 'description',
  name: 'label',
  title: 'label',
}

const ALLOWED_SCHEMA_FIELD_KEY_SET: ReadonlySet<string> = new Set(SCHEMA_FIELD_ALLOWED_KEYS)
const ECHO_SCHEMA_FIELD_KEY_SET: ReadonlySet<string> = new Set(SCHEMA_FIELD_ECHO_KEYS)

/** 检查单个标签属性定义对象中未被允许（且非只读回显）的未知键名及修正建议。 */
export function findUnknownSchemaFieldKeys(row: Record<string, unknown>): {
  unknownKeys: string[]
  hints: string[]
} {
  const unknownKeys = Object.keys(row).filter(
    (k) => !ALLOWED_SCHEMA_FIELD_KEY_SET.has(k) && !ECHO_SCHEMA_FIELD_KEY_SET.has(k),
  )
  const hints = unknownKeys
    .map((k) => {
      const suggested = SCHEMA_FIELD_KEY_HINTS[k]
      return suggested ? `use "${suggested}" instead of "${k}"` : ''
    })
    .filter(Boolean)
  return { unknownKeys, hints }
}

/** 写入标签属性定义：数组或 JSON 字符串均可；显式区分稳定 key 与展示 label，省略 key 时自动复用或分配稳定 ID。 */
export function parseAtomicFields(
  raw: unknown,
  options: { existingFields?: SchemaPackField[] } = {},
): SchemaPackField[] {
  if (raw == null || raw === '') return []
  let listed: unknown = raw
  if (typeof raw === 'string') {
    try {
      listed = JSON.parse(raw)
    } catch {
      throw new Error('fields 应为 JSON 数组，例如 [{"key":"category","label":"分类","type":"string"}]')
    }
  }
  if (!Array.isArray(listed)) throw new Error('fields 应为数组或 JSON 字符串，例如 [{"key":"category","label":"分类","type":"string"}]')
  const existing = options.existingFields ?? []
  const existingByLabel = new Map<string, string>()
  const reservedKeys = new Set<string>()
  for (const prev of existing) {
    reservedKeys.add(prev.key)
    const prevLabel = String(prev.label ?? prev.key).trim().toLowerCase()
    if (prevLabel && !existingByLabel.has(prevLabel)) existingByLabel.set(prevLabel, prev.key)
  }
  const fields: SchemaPackField[] = []
  const seen = new Set<string>()
  const seenLabels = new Set<string>()
  for (const item of listed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('fields 每一项应为 {key?,label,type} 对象')
    }
    const row = item as Record<string, unknown>
    const rawKey = String(row.key ?? '').trim()
    const rawLabel = String(row.label ?? '').trim()
    const fieldLabel = rawLabel || rawKey
    const { unknownKeys, hints } = findUnknownSchemaFieldKeys(row)
    if (unknownKeys.length) {
      const hintText = hints.length ? ` Hint: ${hints.join('; ')}.` : ''
      const target = fieldLabel || '(unnamed)'
      throw new Error(
        `unknown field key(s) on "${target}": ${unknownKeys.join(', ')}.${hintText} Allowed: ${SCHEMA_FIELD_ALLOWED_KEYS.join(', ')}`,
      )
    }
    if (!fieldLabel) throw new Error('invalid field key: (empty)')
    if (isReservedSchemaFieldLabel(fieldLabel)) throw new Error(`reserved field name: ${fieldLabel}`)
    if (seenLabels.has(fieldLabel.toLowerCase())) throw new Error(`duplicate field name: ${fieldLabel}`)
    if (!isAtomicFieldType(row.type)) {
      throw new Error(`unknown field type: ${String(row.type ?? '')}. allowed: ${ATOMIC_FIELD_TYPES.join(', ')}`)
    }
    let key = rawKey
    if (!key) {
      const reused = existingByLabel.get(fieldLabel.toLowerCase())
      key = reused && !seen.has(reused) ? reused : generateStableSchemaFieldKey(new Set([...seen, ...reservedKeys]))
    }
    if (!isSchemaFieldKey(key)) throw new Error(`invalid field key: ${key || '(empty)'}`)
    if (seen.has(key)) throw new Error(`duplicate field key: ${key}`)
    if (isReservedSchemaFieldKey(key)) throw new Error(`reserved field key: ${key}`)
    seen.add(key)
    reservedKeys.add(key)
    seenLabels.add(fieldLabel.toLowerCase())
    fields.push(atomicSchemaField(key, row, fieldLabel))
  }
  return fields
}

function liveSchemaPackFields(fields: SchemaPackField[] | undefined) {
  return (fields ?? []).filter((field) => field.deleted !== true)
}

export function normalizeSchemaPack(raw: unknown): CollectionSchemaPack | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const id = String(rec.id ?? '').trim()
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(id)) return null
  const label = String(rec.label ?? id).trim() || id
  const fields: SchemaPackField[] = []
  const seen = new Set<string>()
  const seenLabels = new Set<string>()
  const listed = Array.isArray(rec.fields) ? rec.fields : []
  for (const item of listed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const row = item as Record<string, unknown>
    const key = String(row.key ?? row.label ?? '').trim()
    if (!isSchemaFieldKey(key) || seen.has(key) || isReservedSchemaFieldKey(key)) continue
    if (!isAtomicFieldType(row.type)) continue
    const fieldLabel = String(row.label ?? key).trim() || key
    if (isReservedSchemaFieldLabel(fieldLabel) || seenLabels.has(fieldLabel.toLowerCase())) continue
    seen.add(key)
    seenLabels.add(fieldLabel.toLowerCase())
    fields.push(atomicSchemaField(key, row, fieldLabel))
  }
  return { id, label, fields }
}

export type SchemaFieldValue = {
  tags: string[]
  values: Record<string, Record<string, unknown>>
}

export function emptySchemaValue(): SchemaFieldValue {
  return { tags: [], values: {} }
}

export function isEmptySchemaValue(value: SchemaFieldValue): boolean {
  if (value.tags.length) return false
  for (const bag of Object.values(value.values)) {
    if (bag && typeof bag === 'object' && !Array.isArray(bag) && Object.keys(bag).length) return false
  }
  return true
}

/** 只保留仍贴着的标签下的值；从页面拿掉标签时元数据一起丢掉。 */
export function bindSchemaValue(
  tags: string[],
  values: SchemaFieldValue['values'] = {},
): SchemaFieldValue {
  const nextTags = [...new Set(tags.map((item) => String(item).trim()).filter(Boolean))]
  const next: SchemaFieldValue['values'] = {}
  for (const id of nextTags) {
    const bag = values[id]
    if (!bag || typeof bag !== 'object' || Array.isArray(bag)) continue
    next[id] = { ...bag }
  }
  return { tags: nextTags, values: next }
}

/** 丢掉已删属性的残留 key。存储仍用字段 id，源码不应再看到删掉的空位。 */
export function pruneSchemaValue(raw: unknown, packs: CollectionSchemaPack[] = []): SchemaFieldValue {
  const parsed = normalizeSchemaValue(raw)
  if (!packs.length) return parsed
  const byId = new Map(packs.map((pack) => [pack.id, pack]))
  const values: SchemaFieldValue['values'] = {}
  for (const id of parsed.tags) {
    const pack = byId.get(id)
    const bag = parsed.values[id] ?? {}
    if (!pack) {
      values[id] = { ...bag }
      continue
    }
    const keep = new Set(liveSchemaPackFields(pack.fields).map((field) => field.key))
    const next: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(bag)) {
      if (!keep.has(key)) continue
      next[key] = item
    }
    values[id] = next
  }
  return bindSchemaValue(parsed.tags, values)
}

/** 仍贴着的标签保留原值；新贴上的标签从空开始。 */
export function retagSchemaValue(prev: SchemaFieldValue, nextTags: string[]): SchemaFieldValue {
  const attached = new Set(prev.tags)
  const carried: SchemaFieldValue['values'] = {}
  for (const id of nextTags) {
    const want = String(id).trim()
    if (!want || !attached.has(want)) continue
    const bag = prev.values[want]
    if (!bag || typeof bag !== 'object' || Array.isArray(bag)) continue
    carried[want] = bag
  }
  return bindSchemaValue(nextTags, carried)
}

export function normalizeSchemaValue(raw: unknown): SchemaFieldValue {
  if (raw == null || raw === '') return emptySchemaValue()
  if (typeof raw === 'string') {
    try {
      return normalizeSchemaValue(JSON.parse(raw) as unknown)
    } catch {
      return emptySchemaValue()
    }
  }
  if (Array.isArray(raw)) {
    return bindSchemaValue(raw.map((item) => String(item).trim()))
  }
  if (typeof raw !== 'object') return emptySchemaValue()
  const rec = raw as Record<string, unknown>
  const tags = Array.isArray(rec.tags)
    ? rec.tags.map((item) => String(item).trim())
    : []
  const values: SchemaFieldValue['values'] = {}
  if (rec.values && typeof rec.values === 'object' && !Array.isArray(rec.values)) {
    for (const [key, item] of Object.entries(rec.values as Record<string, unknown>)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      values[key] = { ...(item as Record<string, unknown>) }
    }
  }
  return bindSchemaValue(tags, values)
}

function commitPersons(list: PersonValue[]): unknown {
  if (!list.length) return null
  if (list.length === 1) return list[0]
  return list
}

export function recordBuiltinValues(
  row: Record<string, unknown> = {},
  builtins?: BuiltinFieldsConfig,
) {
  const createdAt = Number(row.createdAt)
  const updatedAt = Number(row.updatedAt)
  const created = Number.isFinite(createdAt) && createdAt > 0 ? createdAt : 0
  const updated = Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : created
  const enabled = builtins !== undefined ? resolveBuiltinFieldKeys(builtins) : null
  const want = (key: OptionalBuiltinFieldKey) => enabled === null || enabled.has(key)
  const out: Record<string, unknown> = {
    createdAt: created,
    updatedAt: updated,
  }
  if (want('emoji')) out.emoji = String(row.emoji ?? '')
  if (want('tag')) out.tag = normalizeSchemaValue(row.tag)
  if (want('parentId')) out.parentId = row.parentId == null || row.parentId === '' ? '' : String(row.parentId)
  if (want('sortOrder')) out.sortOrder = row.sortOrder == null || row.sortOrder === '' ? '' : String(row.sortOrder)
  if (want('dependsOn')) {
    out.dependsOn = Array.isArray(row.dependsOn)
      ? [...new Set(row.dependsOn.map((item) => String(item).trim()).filter(Boolean))]
      : []
  }
  if (want('createdBy')) out.createdBy = asPerson(row.createdBy)
  if (want('updatedBy')) out.updatedBy = commitPersons(asPersonList(row.updatedBy))
  return out as {
    createdAt: number
    updatedAt: number
    emoji?: string
    tag?: SchemaFieldValue
    parentId?: string
    sortOrder?: string
    dependsOn?: string[]
    createdBy?: PersonValue | null
    updatedBy?: PersonValue | PersonValue[] | null
  }
}

/** 全文检索：Tag id、显示名、以及包内已填的值。 */
export function schemaSearchHaystack(raw: unknown, packs: CollectionSchemaPack[] = []): string {
  const parsed = normalizeSchemaValue(raw)
  const labelOf = (id: string) => packs.find((pack) => pack.id === id)?.label ?? id
  const parts: string[] = []
  for (const id of parsed.tags) {
    parts.push(id, labelOf(id))
  }
  for (const [tagId, bag] of Object.entries(parsed.values)) {
    parts.push(tagId, labelOf(tagId))
    for (const [key, item] of Object.entries(bag)) {
      parts.push(key)
      if (item == null || item === '') continue
      if (Array.isArray(item)) parts.push(...item.map(String))
      else if (typeof item === 'object') parts.push(JSON.stringify(item))
      else parts.push(String(item))
    }
  }
  return parts.join(' ')
}
