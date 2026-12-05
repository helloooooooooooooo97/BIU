export { isAssetFileName, assetNameFromUrl, assetNamesFromMarkdown, assetNamesFromHtml, collectAssetNames, registerBlockAssets, assetNamesFromBlock } from './asset-ref.ts'
export type { BlockAssetsDecl } from './asset-ref.ts'
export {
  ALLOCATED_RECORD_ID_LENGTH,
  ALLOCATED_RECORD_ID_RE,
  allocateRecordId,
  isAllocatedRecordId,
  isAssignableRecordId,
} from './record-id.ts'

/** 列类型：登记时声明，Core-File System 按类型渲染。string[] 视为 multi-select。 */
export type FieldType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'select'
  | 'multi-select'
  | 'datetime'
  | 'url'
  | 'image'
  | 'attachment'
  | 'document'
  | 'file'
  | 'string[]'
  | 'tag'
  | 'action'
  | 'person'
  | 'ref'
  | 'multi-ref'

export type FieldSpec = {
  type: FieldType
  label?: string
  writable?: boolean
  sortable?: boolean
  format?: 'datetime' | 'url' | 'image' | 'attachment' | 'document' | 'file'
  /** select / multi-select 的选项 */
  enum?: string[]
  /** enum 存储值对应的展示文案；未配置时直接显示存储值。 */
  enumLabels?: Record<string, string>
  /** 给 Agent / db_stat：这个字段怎么写。不进单元格 UI。 */
  description?: string
  /** 给 Agent / db_stat：写入时该传的形状示例（数组、JSON 字符串等）。 */
  example?: unknown
  /** action 字段绑定的动作 id，缺省为字段 key */
  action?: string
  /** 由 list/get 计算写入记录，不能 PATCH。例如任务消耗。 */
  computed?: boolean
  /** person：创建人一人；编辑人可多人。 */
  multiple?: boolean
  /** ref / multi-ref 指向的表路径，缺省为本表。 */
  collection?: string
}

export type AttachmentValue = { name: string; href: string; bytes?: number }

export type PersonKind = 'user' | 'agent' | 'system'

export type PersonValue = {
  kind: PersonKind
  name: string
  accountId?: string
  sessionId?: string
  url?: string
  avatar?: string
  mascot?: { shape: string; color: string; eye?: number }
}

function personMascot(raw: unknown): PersonValue['mascot'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as { shape?: unknown; color?: unknown; eye?: unknown }
  if (typeof rec.shape !== 'string' || typeof rec.color !== 'string') return undefined
  return {
    shape: rec.shape,
    color: rec.color,
    ...(typeof rec.eye === 'number' ? { eye: rec.eye } : {}),
  }
}

export function asPerson(value: unknown): PersonValue | null {
  if (value == null || value === '') return null
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return null
    if (text === 'user' || text === '用户') return { kind: 'user', name: '用户' }
    if (text === 'system' || text === '系统') return { kind: 'system', name: '系统' }
    return { kind: 'agent', name: text, sessionId: text }
  }
  if (typeof value !== 'object' || Array.isArray(value)) return null
  const rec = value as Record<string, unknown>
  const accountId = String(rec.accountId ?? '').trim()
  const sessionId = String(rec.sessionId ?? rec.id ?? '').trim()
  const kind: PersonKind =
    rec.kind === 'system' || rec.kind === 'agent' || rec.kind === 'user'
      ? rec.kind
      : sessionId
        ? 'agent'
        : 'user'
  const name =
    String(rec.name ?? rec.title ?? '').trim() ||
    (kind === 'system' ? '系统' : kind === 'user' ? '用户' : sessionId.slice(0, 8) || '')
  if (!name && !sessionId) return null
  const mascot = personMascot(rec.mascot)
  const url = typeof rec.url === 'string' && /^https?:\/\//.test(rec.url.trim()) ? rec.url.trim() : ''
  return {
    kind,
    name: name || 'Agent',
    ...(accountId ? { accountId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(url ? { url } : {}),
    ...(mascot ? { mascot } : {}),
  }
}

export function personKey(person: PersonValue | null | undefined): string {
  if (!person) return ''
  if (person.kind === 'user') return person.accountId ? `user:${person.accountId}` : 'user'
  if (person.kind === 'system') return 'system'
  return person.sessionId || person.name
}

export function asPersonList(value: unknown): PersonValue[] {
  if (value == null || value === '') return []
  if (Array.isArray(value)) {
    const out: PersonValue[] = []
    const seen = new Set<string>()
    for (const item of value) {
      const person = asPerson(item)
      const key = personKey(person)
      if (!person || !key || seen.has(key)) continue
      seen.add(key)
      out.push(person)
    }
    return out
  }
  const one = asPerson(value)
  return one ? [one] : []
}

export function appendPerson(existing: unknown, actor: PersonValue | null | undefined): PersonValue[] {
  const next = asPersonList(existing)
  if (!actor) return next
  const key = personKey(actor)
  if (!key) return next
  const idx = next.findIndex((item) => personKey(item) === key)
  if (idx < 0) next.push(actor)
  else next[idx] = actor
  return next
}

function commitPersons(list: PersonValue[]): unknown {
  if (!list.length) return null
  if (list.length === 1) return list[0]
  return list
}

function hrefFromRecord(value: Record<string, unknown>) {
  return value.href ?? value.url ?? value.src
}

/** http(s) 链接；对象取 href / url。其它协议（javascript: 等）一律空。 */
export function asHttpHref(value: unknown): string {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return asHttpHref(hrefFromRecord(value as Record<string, unknown>))
  }
  const text = String(value ?? '').trim()
  return /^https?:\/\//i.test(text) ? text : ''
}

const SAME_ORIGIN_IMAGE = /^\/(?!\/)[^\s]*\.(?:png|jpe?g|gif|webp|svg|avif|bmp)(?:[?#][^\s]*)?$/i

/** 图片地址：http(s)、data:image，或同源相对路径（如 /page-covers/red.svg）。数组取第一张。 */
export function asImageSrc(value: unknown): string {
  if (Array.isArray(value)) return asImageSrc(value[0])
  if (value && typeof value === 'object') {
    return asImageSrc(hrefFromRecord(value as Record<string, unknown>))
  }
  const text = String(value ?? '').trim()
  if (/^https?:\/\//i.test(text)) return text
  if (/^data:image\//i.test(text)) return text
  if (SAME_ORIGIN_IMAGE.test(text)) return text
  return ''
}

/** 图片字段可存多张；单字符串仍当一张。非法地址丢掉。 */
export function asImageSrcList(value: unknown): string[] {
  if (value == null || value === '') return []
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (Array.isArray(parsed)) return asImageSrcList(parsed)
      } catch {
        /* one path */
      }
    }
  }
  if (Array.isArray(value)) {
    const out: string[] = []
    for (const item of value) {
      const src = asImageSrc(item)
      if (src) out.push(src)
    }
    return out
  }
  const src = asImageSrc(value)
  return src ? [src] : []
}

function asLocalHref(text: string) {
  const value = text.trim()
  if (/^https?:\/\//i.test(value)) return value
  if (/^\/(?!\/)[^\s]+$/.test(value)) return value
  if (/^(?:(?:\.page|\.biu\/page)\/)?assets\/[^\s/]+$/.test(value)) return value
  return ''
}

export function asAttachment(value: unknown): AttachmentValue | null {
  if (value == null || value === '') return null
  if (Array.isArray(value)) return asAttachment(value[0])
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>
    const href = asLocalHref(String(rec.href ?? rec.url ?? ''))
    if (!href) return null
    const name = String(rec.name ?? rec.filename ?? '').trim()
    const bytes = Number(rec.bytes)
    return {
      name: name || href.split('/').filter(Boolean).pop() || href,
      href,
      ...(Number.isFinite(bytes) && bytes > 0 ? { bytes } : {}),
    }
  }
  const href = asLocalHref(String(value ?? ''))
  if (!href) return null
  return { name: href.split('/').filter(Boolean).pop() || href, href }
}

/** 附件字段可存多个；单对象仍当一个。非法地址丢掉。 */
export function asAttachmentList(value: unknown): AttachmentValue[] {
  if (value == null || value === '') return []
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (Array.isArray(parsed)) return asAttachmentList(parsed)
      } catch {
        /* one path */
      }
    }
    const one = asAttachment(trimmed)
    return one ? [one] : []
  }
  if (Array.isArray(value)) {
    const out: AttachmentValue[] = []
    for (const item of value) {
      const file = asAttachment(item)
      if (file) out.push(file)
    }
    return out
  }
  const one = asAttachment(value)
  return one ? [one] : []
}

export function commitAttachments(list: AttachmentValue[]): unknown {
  if (!list.length) return ''
  if (list.length === 1) return list[0]
  return list
}

/** 每张表都有。id / 时间列默认不可写，表格默认不展开 id 与时间列。标题列始终存在。 */
export const BUILTIN_FIELDS = {
  id: { type: 'string', label: 'ID' },
  title: { type: 'string', label: '标题', writable: true },
  createdAt: { type: 'datetime', label: '创建时间' },
  updatedAt: { type: 'datetime', label: '更新时间' },
  content: { type: 'file', label: '内容' },
  emoji: { type: 'string', label: '图标', writable: true },
  tag: {
    type: 'tag',
    label: '标签',
    writable: true,
    description:
      '贴标签并填属性。统一按标签 id 分组写 values：{tags:["tag-2"],values:{"tag-2":{导演:"查泽雷"}}}（多标签同理，单标签兼容扁平 values，未知属性会直接报错）。省略 tags 只合并属性，不撕掉其它标签。读属性列：db_list columns=["tag::<标签id>::<字段key>"]，例如 tag::need::category。',
  },
  parentId: { type: 'ref', label: '父级', writable: true },
  sortOrder: { type: 'string', label: '手动顺序', writable: true },
  dependsOn: { type: 'multi-ref', label: '依赖', writable: true },
  createdBy: { type: 'person', label: '创建人', writable: false },
  updatedBy: { type: 'person', label: '编辑人', writable: false, multiple: true },
  views: {
    type: 'string',
    label: '内容视图',
    writable: true,
    description: '这条记录的内容沙盒视图。JSON 数组：id、name、kind=sandbox、file、dataFile。所有表的记录都有。内置内容模式不写在这里。',
  },
  propViews: {
    type: 'string',
    label: '属性视图',
    writable: true,
    description: '这条记录的属性沙盒视图，与内容视图独立。JSON 数组：id、name、kind=sandbox、file、dataFile。内置默认是属性表。所有表的记录都有。',
  },
  layouts: {
    type: 'string',
    label: '全局视图',
    writable: true,
    description: '这条记录保存的全局视图：组合内容展示、属性展示、筛选、排序。内置「默认视图」不写在这里。同时画属性和正文用内容沙盒。所有表的记录都有。',
  },
} as const satisfies Record<string, FieldSpec>

/** 每张表最小的内置内核字段（始终存在，不可关闭）。标题列（labelField）也始终存在。 */
export const CORE_RECORD_FIELD_KEYS = ['createdAt', 'updatedAt'] as const

export type CoreRecordFieldKey = (typeof CORE_RECORD_FIELD_KEYS)[number]

export type CoreRecordFields = { [K in CoreRecordFieldKey]: FieldSpec }

/** 可按集合按需开启的通用内置字段（默认极简不注入）。 */
export const OPTIONAL_BUILTIN_FIELD_KEYS = [
  'content',
  'emoji',
  'tag',
  'parentId',
  'sortOrder',
  'dependsOn',
  'createdBy',
  'updatedBy',
  'views',
  'propViews',
  'layouts',
] as const

export type OptionalBuiltinFieldKey = (typeof OPTIONAL_BUILTIN_FIELD_KEYS)[number]

/** 通用字段功能组：集合可按功能组批量开启，也可按单字段或对象开关组合覆盖。 */
export const BUILTIN_FIELD_GROUPS = {
  /** 外观：图标 */
  appearance: ['emoji'],
  /** 标签体系 */
  tag: ['tag'],
  /** 正文内容 */
  content: ['content'],
  /** 树形层级 */
  tree: ['parentId'],
  /** 依赖关系 */
  deps: ['dependsOn'],
  /** 手动拖拽排序 */
  order: ['sortOrder'],
  /** 审计人（创建人 / 编辑人） */
  audit: ['createdBy', 'updatedBy'],
  /** 记录级自定义视图（内容视图 / 属性视图 / 全局视图） */
  recordViews: ['views', 'propViews', 'layouts'],
  /** 预设：富文档型记录（图标 + 标签 + 树形 + 排序 + 审计 + 记录视图） */
  document: ['emoji', 'tag', 'parentId', 'sortOrder', 'createdBy', 'updatedBy', 'views', 'propViews', 'layouts'],
  /** 预设：全部可选通用字段 */
  all: [
    'content',
    'emoji',
    'tag',
    'parentId',
    'sortOrder',
    'dependsOn',
    'createdBy',
    'updatedBy',
    'views',
    'propViews',
    'layouts',
  ],
} as const satisfies Record<string, readonly OptionalBuiltinFieldKey[]>

export type BuiltinFieldGroupKey = keyof typeof BUILTIN_FIELD_GROUPS
export type BuiltinFieldToken = OptionalBuiltinFieldKey | BuiltinFieldGroupKey
export type BuiltinFieldsConfig =
  | readonly BuiltinFieldToken[]
  | Partial<Record<BuiltinFieldToken, boolean>>

const OPTIONAL_BUILTIN_FIELD_SET = new Set<string>(OPTIONAL_BUILTIN_FIELD_KEYS)

/**
 * 解析集合启用的可选通用字段：
 * 1. 默认极简（空集合）；
 * 2. 集合在 schema.fields 中显式声明的可选内置字段自动启用；
 * 3. 按 builtins 数组（可混用功能组与单字段）或对象开关（先功能组，后单字段覆盖）增删。
 */
export function resolveBuiltinFieldKeys(
  builtins?: BuiltinFieldsConfig,
  explicitFields?: Record<string, FieldSpec>,
): Set<OptionalBuiltinFieldKey> {
  const enabled = new Set<OptionalBuiltinFieldKey>()
  if (explicitFields) {
    for (const key of Object.keys(explicitFields)) {
      if (OPTIONAL_BUILTIN_FIELD_SET.has(key)) enabled.add(key as OptionalBuiltinFieldKey)
    }
  }
  if (Array.isArray(builtins)) {
    for (const token of builtins) {
      const group = BUILTIN_FIELD_GROUPS[token as BuiltinFieldGroupKey]
      if (group) {
        for (const key of group) enabled.add(key)
      } else if (OPTIONAL_BUILTIN_FIELD_SET.has(token)) {
        enabled.add(token as OptionalBuiltinFieldKey)
      }
    }
  } else if (builtins && typeof builtins === 'object') {
    const record = builtins as Partial<Record<BuiltinFieldToken, boolean>>
    for (const [token, flag] of Object.entries(record)) {
      const group = BUILTIN_FIELD_GROUPS[token as BuiltinFieldGroupKey]
      if (!group) continue
      if (flag === true) {
        for (const key of group) enabled.add(key)
      } else if (flag === false) {
        for (const key of group) enabled.delete(key)
      }
    }
    for (const [token, flag] of Object.entries(record)) {
      if (!OPTIONAL_BUILTIN_FIELD_SET.has(token)) continue
      if (flag === true) enabled.add(token as OptionalBuiltinFieldKey)
      else if (flag === false) enabled.delete(token as OptionalBuiltinFieldKey)
    }
  }
  return enabled
}

/** 规范化后的内核公共记录列（时间列；其余通用字段按集合 builtins 选配）。 */
export const REQUIRED_RECORD_FIELD_KEYS = CORE_RECORD_FIELD_KEYS

export type RequiredRecordFieldKey = CoreRecordFieldKey

export type RequiredRecordFields = CoreRecordFields

export type OptionalBuiltinFields = Partial<Record<OptionalBuiltinFieldKey, FieldSpec>>

export type CollectionFields = CoreRecordFields & OptionalBuiltinFields & Record<string, FieldSpec>

export const REQUIRED_RECORD_FIELDS: RequiredRecordFields = {
  createdAt: BUILTIN_FIELDS.createdAt,
  updatedAt: BUILTIN_FIELDS.updatedAt,
}

/** 全部通用字段定义集合（含内核 + 全部可选通用字段），便于测试夹具或总览表引用。 */
export const ALL_BUILTIN_RECORD_FIELDS: Record<CoreRecordFieldKey | Exclude<OptionalBuiltinFieldKey, 'content'>, FieldSpec> = {
  createdAt: BUILTIN_FIELDS.createdAt,
  updatedAt: BUILTIN_FIELDS.updatedAt,
  emoji: BUILTIN_FIELDS.emoji,
  tag: BUILTIN_FIELDS.tag,
  parentId: BUILTIN_FIELDS.parentId,
  sortOrder: BUILTIN_FIELDS.sortOrder,
  dependsOn: BUILTIN_FIELDS.dependsOn,
  createdBy: BUILTIN_FIELDS.createdBy,
  updatedBy: BUILTIN_FIELDS.updatedBy,
  views: BUILTIN_FIELDS.views,
  propViews: BUILTIN_FIELDS.propViews,
  layouts: BUILTIN_FIELDS.layouts,
}

/** 表格默认不展开这些内置列（标题除外）。分面作为默认业务列留下。 */
export const BUILTIN_FIELD_KEYS = ['id', 'createdAt', 'updatedAt', 'content', 'emoji', 'parentId', 'sortOrder', 'dependsOn', 'createdBy', 'updatedBy', 'views', 'propViews', 'layouts'] as const

/** 已去掉的 tags 记录列，禁止再登记同名列。 */
const DROPPED_SCHEMA_FIELDS: Record<string, string> = { tags: '标签' }

/** 标签属性 key：可与显示名相同（含中文）。禁止空、控制符、路径分隔和 tag:: 列分隔。 */
export function isSchemaFieldKey(key: string) {
  const next = String(key ?? '').trim()
  if (!next || next.length > 64) return false
  if (next.includes('::') || /[/\\]/.test(next)) return false
  if (/[\u0000-\u001f]/.test(next)) return false
  return true
}

export function isReservedSchemaFieldKey(key: string) {
  const next = String(key ?? '').trim()
  return Object.prototype.hasOwnProperty.call(BUILTIN_FIELDS, next) || Object.prototype.hasOwnProperty.call(DROPPED_SCHEMA_FIELDS, next)
}

export function isReservedSchemaFieldLabel(label: string) {
  const want = String(label ?? '').trim().toLowerCase()
  if (!want) return false
  if (isReservedSchemaFieldKey(want)) return true
  if (Object.values(DROPPED_SCHEMA_FIELDS).some((text) => text.toLowerCase() === want)) return true
  return Object.values(BUILTIN_FIELDS).some((field) => String(field.label ?? '').trim().toLowerCase() === want)
}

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

function liveSchemaPackFields(fields: SchemaPackField[] | undefined) {
  return (fields ?? []).filter((field) => field.deleted !== true)
}

export type CollectionSchemaPack = {
  id: string
  label: string
  fields: SchemaPackField[]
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

export function withBuiltinFields(
  fields: Record<string, FieldSpec>,
  contentField?: string,
  labelField = 'title',
  builtins?: BuiltinFieldsConfig,
): CollectionFields {
  const next = { ...fields }
  const enabled = resolveBuiltinFieldKeys(builtins, fields)
  next.id = { ...BUILTIN_FIELDS.id, ...next.id, writable: false }
  if (!next[labelField]) next[labelField] = { ...BUILTIN_FIELDS.title, label: labelField === 'title' ? '标题' : labelField }
  if (!next.createdAt) next.createdAt = BUILTIN_FIELDS.createdAt
  if (!next.updatedAt) next.updatedAt = BUILTIN_FIELDS.updatedAt
  delete next.tags

  if (enabled.has('emoji')) {
    if (!next.emoji) next.emoji = BUILTIN_FIELDS.emoji
    else if (!next.emoji.computed) next.emoji = { ...BUILTIN_FIELDS.emoji, ...next.emoji, writable: true }
  } else {
    delete next.emoji
  }

  if (enabled.has('tag')) {
    if (!next.tag) next.tag = BUILTIN_FIELDS.tag
    else next.tag = { ...BUILTIN_FIELDS.tag, ...next.tag, type: 'tag' }
  } else {
    delete next.tag
  }

  if (enabled.has('parentId')) {
    if (!next.parentId) next.parentId = BUILTIN_FIELDS.parentId
    else if (!next.parentId.computed) next.parentId = { ...BUILTIN_FIELDS.parentId, ...next.parentId, type: 'ref', writable: true }
  } else {
    delete next.parentId
  }

  if (enabled.has('sortOrder')) {
    if (!next.sortOrder) next.sortOrder = BUILTIN_FIELDS.sortOrder
    else if (!next.sortOrder.computed) next.sortOrder = { ...BUILTIN_FIELDS.sortOrder, ...next.sortOrder, type: 'string', writable: true }
  } else {
    delete next.sortOrder
  }

  if (enabled.has('dependsOn')) {
    if (!next.dependsOn) next.dependsOn = BUILTIN_FIELDS.dependsOn
    else if (!next.dependsOn.computed) next.dependsOn = { ...BUILTIN_FIELDS.dependsOn, ...next.dependsOn, type: 'multi-ref', writable: true }
  } else {
    delete next.dependsOn
  }

  if (enabled.has('createdBy')) {
    if (!next.createdBy) next.createdBy = BUILTIN_FIELDS.createdBy
    else next.createdBy = { ...BUILTIN_FIELDS.createdBy, ...next.createdBy, type: 'person', writable: false }
  } else {
    delete next.createdBy
  }

  if (enabled.has('updatedBy')) {
    if (!next.updatedBy) next.updatedBy = BUILTIN_FIELDS.updatedBy
    else next.updatedBy = { ...BUILTIN_FIELDS.updatedBy, ...next.updatedBy, type: 'person', writable: false, multiple: true }
  } else {
    delete next.updatedBy
  }

  if (enabled.has('views')) {
    next.views = { ...BUILTIN_FIELDS.views, ...next.views, type: 'string', writable: true, label: BUILTIN_FIELDS.views.label }
  } else {
    delete next.views
  }

  if (enabled.has('propViews')) {
    next.propViews = { ...BUILTIN_FIELDS.propViews, ...next.propViews, type: 'string', writable: true, label: BUILTIN_FIELDS.propViews.label }
  } else {
    delete next.propViews
  }

  if (enabled.has('layouts')) {
    next.layouts = { ...BUILTIN_FIELDS.layouts, ...next.layouts, type: 'string', writable: true, label: BUILTIN_FIELDS.layouts.label }
  } else {
    delete next.layouts
  }

  if (enabled.has('content') && (!contentField || contentField === 'content')) {
    if (!next.content) next.content = BUILTIN_FIELDS.content
  } else if (!enabled.has('content')) {
    delete next.content
  }

  const ordered: Record<string, FieldSpec> = {
    id: next.id,
    [labelField]: next[labelField]!,
  }
  for (const [key, field] of Object.entries(next)) {
    if (key === 'id' || key === labelField) continue
    ordered[key] = field
  }
  return ordered as CollectionFields
}

/** 登记方可序列化的动作声明。图标与按钮长什么样由前端 decorate，不进这份契约。 */
export type CollectionActionAudience = 'both' | 'agent' | 'user'
export type CollectionPermissionAction =
  | 'resource:read'
  | 'resource:create'
  | 'resource:update'
  | 'resource:delete'
  | 'resource:share'
  | 'resource:manage-permissions'

export type CollectionActionInfo = {
  id: string
  label: string
  /** 给 Agent 看：这个动作何时用、args 怎么填、不要用错成别的动作。db_stat schema.actions 会带上。 */
  description?: string
  tone?: 'danger'
  /** 谁能用。缺省 both。前端只画 user 与 both。 */
  for?: CollectionActionAudience
  placement?: Array<'row' | 'detail'>
  confirm?: string
  /** 记录字段等值时才显示，例如 { enabled: false } */
  when?: Record<string, unknown>
  /** 给 db_action 的 args；不进按钮 UI。 */
  parameters?: Record<string, unknown>
  /** 记录还不存在时也能跑（例如新建插件）。 */
  allowMissing?: boolean
  /** 此动作要求的统一授权能力。缺省按修改记录处理。 */
  requiredAction?: CollectionPermissionAction
  /** 全部数据把各表动作摊平后，用来认这颗按钮属于哪张表。同一 id 在不同表含义不同。 */
  collection?: string
}

export function actionVisibleToUser(action: { for?: CollectionActionAudience }) {
  const audience = action.for ?? 'both'
  return audience === 'both' || audience === 'user'
}

export type CollectionSchema = {
  /** 标题列。缺省为 `title`；Core-File System 会补上该字段，且界面不可隐藏。 */
  labelField?: string
  /** 记录正文：真正存的文件内容。未启用 content 且未指定时为 undefined。结构由登记方自定。 */
  contentField?: string
  /** 正文后端：sqlite 旁表 / 文件 / 只读投影。 */
  contentBackend?: 'editorContent' | 'file' | 'computed'
  /**
   * 集合选配的通用内置字段（支持功能组名、单字段名数组，或布尔开关对象）。
   * 缺省极简，只保留 id / title(labelField) / createdAt / updatedAt。
   */
  builtins?: BuiltinFieldsConfig
  /** Core 补齐公共字段后的完整字段定义。 */
  fields: CollectionFields
  /** 表格默认可见列（须为 fields 的键）。不写则列出全部列表列。详情仍显示全部字段。 */
  columns?: string[]
  /** 指向本表另一条记录 id 的字段。有则表格可按树展示；不写则按 parentId / parent 或数据里的父子引用推断。 */
  parentField?: string
  actions?: CollectionActionInfo[]
  /** 记录权限，来自登记时的 records。list/get 始终有；update/create/delete 缺省为 false。 */
  records?: CollectionRecordCaps
}

/** 登记时显式声明。list / get 是表的基本能力；update / create 是改已有行和新建行，不要再用 write。 */
export type CollectionRecordCaps = {
  update?: boolean
  create?: boolean
  delete?: boolean
  /**
   * 新建时是否由文件系统分配短随机 id。缺省 true。
   * 标签 slug、代理 session、成员账号、MCP、技能、视图等有自己身份的表设 false。
   */
  allocateId?: boolean
  /** 是否允许通过文件系统做分享/协作者权限设置（缺省按路径规则判定，如系统表/索引表/私人表为 false）。 */
  share?: boolean
  /** 是否允许工具栏与多选的批量权限设置（缺省跟随 share，成员表为 false）。 */
  batchPermissions?: boolean
}

export type DbRecord = { id: string } & Record<string, unknown>

/** delete / trash 可由宿主统一执行；其它动作必须提供处理函数。 */
export type CollectionAction = CollectionActionInfo & (
  | { run: (id: string, record: DbRecord, args?: Record<string, unknown>) => unknown | Promise<unknown> }
  | { id: 'delete' | 'trash'; run?: never }
)

/** 登记方自己选定的前端导航：路由、图标、显示名。Core-File System 按此在 Dock 挂入口，不代为生成路由。 */
export type CollectionView = {
  moduleId: string
  /** 调用方选定的前端路由，例如 /tasks；不得与已有导航冲突。 */
  route: string
  title?: string
  /** 给 Agent 看的表说明书：这张表是什么、用哪条 db_*、下一步常见动作、不要做什么。会出现在 db_list / 的 items[].view.blurb。 */
  blurb?: string
  order?: number
  /** 导航图标名（实现侧映射），例如 clipboard-document-list、puzzle-piece、document。 */
  icon?: string
  /** 登记后出现在 Session 检查器加号里，用 title 作为「添加××」。 */
  inspector?: boolean
  /** 是否在左侧边栏展示，默认 true；设为 false 时仍注册到文件系统但不出现在左侧边栏。 */
  sidebar?: boolean
}

export type CollectionListQuery = {
  /** 只取这些 id。File System 在分面筛选时传入，避免整表 list。 */
  ids?: string[]
  q?: string
  filter?: Record<string, unknown>
  /** 只看已进回收站的行。 */
  trash?: boolean
  /** 从回收站彻底删除，不再保留。 */
  purge?: boolean
}

export type CollectionListPageQuery = {
  ids?: string[]
  q?: string
  filter?: Record<string, unknown>
  trash?: boolean
  tagId?: string
  sortField: string
  sortDir: 'asc' | 'desc'
  sorts?: Array<{ field: string; dir: 'asc' | 'desc' }>
  limit: number
  offset: number
}

export type CollectionListPageResult = {
  rows: DbRecord[]
  total: number
}

export type CollectionGroupBucket = {
  key: string
  count: number
}

export type CollectionGroupQuery = {
  field: string
  ids?: string[]
  q?: string
  filter?: Record<string, unknown>
  trash?: boolean
  tagId?: string
}

export function hasCollectionDeleteQuery(query?: CollectionListQuery | null): boolean {
  if (!query) return false
  if (Array.isArray(query.ids) && query.ids.some((id) => String(id).trim())) return true
  if (String(query.q ?? '').trim()) return true
  if (query.filter && Object.keys(query.filter).some((key) => query.filter?.[key] != null && query.filter[key] !== '')) {
    return true
  }
  return false
}

/** 集合只声明业务字段及公共字段的定制；宿主统一补齐公共字段。 */
export type CollectionSchemaInput = Omit<CollectionSchema, 'fields'> & {
  fields: Record<string, FieldSpec>
}

/** 宿主已持久化正文时，集合只同步业务副作用，避免再次写入 editor_content。 */
export type CollectionUpdateOptions = { persistContent?: boolean }

export type CollectionTableMode = 'standard' | 'workspace-only' | 'personal-only' | 'derived'

export type CollectionSpec = {
  id: string
  path: string
  label?: string
  /** 集合的逻辑表形态：业务表默认单逻辑表 standard。 */
  tableMode?: CollectionTableMode
  schema: CollectionSchemaInput
  view?: CollectionView
  /**
   * 记录权限。list / get 始终可用。
   * update / create / delete 为 true 时必须提供对应实现；不写则不能改、不能新建、不能删。
   */
  records?: CollectionRecordCaps
  /** 可接收查询；不认 ids 时 File System 仍会在内存里收窄。 */
  list: (query?: CollectionListQuery) => DbRecord[] | Promise<DbRecord[]>
  /** 可选：SQL 下推分页查询。返回 null 时优雅回退到内存全量扫描。 */
  listPage?: (query: CollectionListPageQuery) => CollectionListPageResult | null | Promise<CollectionListPageResult | null>
  /** 可选：SQL 下推分组聚合。返回 null 时回退到内存分组。 */
  groupPage?: (query: CollectionGroupQuery) => CollectionGroupBucket[] | null | Promise<CollectionGroupBucket[] | null>
  get: (id: string) => DbRecord | null | undefined | Promise<DbRecord | null | undefined>
  /** 更新已有记录的可写字段。不要叫 write。 */
  update?: (id: string, patch: Record<string, unknown>, options?: CollectionUpdateOptions) => DbRecord | Promise<DbRecord>
  create?: (rows: Record<string, unknown>[]) => DbRecord[] | Promise<DbRecord[]>
  remove?: (query: CollectionListQuery) => string[] | void | boolean | Promise<string[] | void | boolean>
  actions?: CollectionAction[]
}

export type CollectionCaps = {
  create?: boolean
  update?: boolean
  delete?: boolean
  /** 是否允许在「全部数据」总览的「新建」菜单中直接新建（缺省跟随 create && view?.sidebar !== false）。 */
  overviewCreate?: boolean
  /** 是否支持文件系统级分享（公开链接/协作者权限）。 */
  share?: boolean
  /** 是否支持批量权限设置。 */
  batchPermissions?: boolean
}

export type CollectionInfo = {
  id: string
  path: string
  kind: 'collection'
  label: string
  view: CollectionView | null
  caps?: CollectionCaps
}

export {
  DATABASE_CHANNEL,
  FSDB_CHANGE_EVENT,
  BIU_ASSET_CHANGED_EVENT,
  compactRecordDelta,
  databaseChannelPayload,
  parseDatabaseChannel,
  fsdbChangeDetail,
  channelNeedsCollectionSync,
  emitFsdbChange,
  fsdbChangeHitsCollection,
  fsdbRecordChangeReloadsList,
  fsdbChangeHitsPane,
  parseFsdbChange,
  emitAssetChanged,
} from './database-channel.ts'
export type {
  DatabaseChannelScope,
  DatabaseChannelAsset,
  FsdbRecordDelta,
  DatabaseChannelPayload,
  ParsedDatabaseChannel,
  FsdbChangeDetail,
} from './database-channel.ts'
export const CONTENT_JUMP_EVENT = 'biu:content-jump' as const

export type ContentJumpHunk = {
  start_line: number
  end_line: number
  text?: string
  before_text?: string
  prefix?: string
  suffix?: string
}

export type ContentJump = {
  path: string
  start_line: number
  end_line: number
  text?: string
  before_text?: string
  prefix?: string
  suffix?: string
  hunks?: ContentJumpHunk[]
  navigate?: boolean
}

function parseJumpContext(raw: unknown, edge: 'prefix' | 'suffix'): string {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  const max = 200
  if (raw.length <= max) return raw
  return edge === 'prefix' ? raw.slice(-max) : raw.slice(0, max)
}

function parseContentJumpHunk(raw: unknown): ContentJumpHunk | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as {
    start_line?: unknown
    end_line?: unknown
    text?: unknown
    before_text?: unknown
    prefix?: unknown
    suffix?: unknown
  }
  const start = Number(rec.start_line)
  if (!Number.isInteger(start) || start < 1) return null
  const endRaw = Number(rec.end_line)
  const end = Number.isInteger(endRaw) && endRaw >= start ? endRaw : start
  const text = typeof rec.text === 'string' ? rec.text.trim() : ''
  const beforeText = typeof rec.before_text === 'string' ? rec.before_text.trim() : ''
  const prefix = parseJumpContext(rec.prefix, 'prefix')
  const suffix = parseJumpContext(rec.suffix, 'suffix')
  return {
    start_line: start,
    end_line: end,
    ...(text ? { text } : {}),
    ...(beforeText ? { before_text: beforeText } : {}),
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
  }
}

export function parseContentJump(raw: unknown): ContentJump | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as {
    path?: unknown
    start_line?: unknown
    end_line?: unknown
    text?: unknown
    before_text?: unknown
    prefix?: unknown
    suffix?: unknown
    hunks?: unknown
    navigate?: unknown
  }
  const start = Number(rec.start_line)
  if (!Number.isInteger(start) || start < 1) return null
  const endRaw = Number(rec.end_line)
  const end = Number.isInteger(endRaw) && endRaw >= start ? endRaw : start
  const text = typeof rec.text === 'string' ? rec.text.trim() : ''
  const beforeText = typeof rec.before_text === 'string' ? rec.before_text.trim() : ''
  const prefix = parseJumpContext(rec.prefix, 'prefix')
  const suffix = parseJumpContext(rec.suffix, 'suffix')
  const hunks = Array.isArray(rec.hunks)
    ? rec.hunks.map((item) => parseContentJumpHunk(item)).filter((item): item is ContentJumpHunk => item !== null)
    : []
  return {
    path: String(rec.path ?? ''),
    start_line: start,
    end_line: end,
    ...(text ? { text } : {}),
    ...(beforeText ? { before_text: beforeText } : {}),
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
    ...(hunks.length ? { hunks } : {}),
    ...(rec.navigate === true ? { navigate: true } : {}),
  }
}

export type ListPage = {
  q?: string
  sortField?: string
  sortDir?: 'asc' | 'desc'
  /** 缺省 50，最大 200；列表接口不会一次返回整表。 */
  limit?: number
  offset?: number
  /** 多列排序；有值时优先于 sortField/sortDir。 */
  sorts?: Array<{ field: string; dir: 'asc' | 'desc' }>
  /** 只返回这些列；空或不传则除 content 外全返回。id 始终带上。 */
  columns?: string[]
}

/** File System 实现必须满足的服务面。换实现时只要还叫 ctx.database 并遵守这套方法。 */
export interface Database {
  register(spec: CollectionSpec): unknown
  list(path: string, filter?: Record<string, unknown>, page?: ListPage): Promise<unknown>
  read(path: string): Promise<unknown>
  update(path: string, content: unknown): Promise<unknown>
  create(path: string, records: unknown): Promise<unknown>
  remove(path: string, query: CollectionListQuery): Promise<unknown>
  restore(path: string, query: CollectionListQuery): Promise<unknown>
  action(path: string, actionId: string, args?: Record<string, unknown>): Promise<unknown>
  stat(path: string): Promise<unknown>
  /** 单独读写记录正文（content 字段），不走 list/read。 */
  content(path: string): Promise<unknown>
  writeContent(path: string, value: unknown): Promise<unknown>
}

function sandboxStringList(value: unknown) {
  if (value == null || value === '') return []
  if (Array.isArray(value)) return value.map((item) => String(item)).filter((item) => item !== '')
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return []
    if (text.startsWith('[')) {
      try {
        const parsed = JSON.parse(text) as unknown
        if (Array.isArray(parsed)) return parsed.map((item) => String(item)).filter((item) => item !== '')
      } catch {
        /* csv */
      }
    }
    return text.split(',').map((item) => item.trim()).filter(Boolean)
  }
  return [String(value)]
}

function sandboxFieldKind(field: FieldSpec) {
  if (field.type === 'string[]') return 'multi-select'
  if (field.type === 'string' && field.enum?.length) return 'select'
  if (field.format && field.type === 'string') return field.format
  return field.type
}

/** Same writability rule as db update: must be explicitly writable and not computed. */
export function fieldIsWritable(field: FieldSpec | undefined) {
  return Boolean(field && field.writable && !field.computed)
}

/** 自定义属性的存储 key 常是数字 id；显示名在 label。按 key 或 label 找字段。 */
export function matchSchemaField<T extends { key: string; label?: string; deleted?: boolean }>(
  fields: readonly T[] | undefined,
  name: string,
): T | undefined {
  const want = String(name ?? '').trim()
  if (!want) return undefined
  const list = (fields ?? []).filter((item) => !item.deleted)
  const byKey = list.find((item) => item.key === want)
  if (byKey) return byKey
  const byLabel = list.find((item) => String(item.label ?? '').trim() === want)
  if (byLabel) return byLabel
  const lower = want.toLowerCase()
  return list.find((item) => String(item.label ?? item.key).trim().toLowerCase() === lower)
}

export function resolveSchemaFieldKey(
  fields: ReadonlyArray<{ key: string; label?: string; deleted?: boolean }> | CollectionSchema | undefined,
  name: string,
) {
  const list = !fields
    ? []
    : Array.isArray(fields)
      ? fields
      : Object.entries((fields as CollectionSchema).fields ?? {}).map(([key, field]) => ({ key, label: field.label }))
  return matchSchemaField(list, name)?.key ?? String(name ?? '').trim()
}

function coerceSandboxValue(field: FieldSpec, value: unknown): unknown {
  const kind = sandboxFieldKind(field)
  if (kind === 'boolean') return value === true || value === 'true'
  if (kind === 'multi-select') {
    const list = sandboxStringList(value)
    if (field.enum?.length && list.some((item) => !field.enum!.includes(item))) throw new Error('value not in enum')
    return list
  }
  if (kind === 'select') {
    const selected = String(value ?? '')
    if (selected && field.enum?.length && !field.enum.includes(selected)) throw new Error('value not in enum')
    return selected
  }
  if (kind === 'number' || kind === 'datetime') {
    if (value == null || value === '') return null
    const n = Number(value)
    if (!Number.isFinite(n)) throw new Error(`expected ${kind}`)
    return n
  }
  if (kind === 'url') {
    if (value == null || value === '') return ''
    const href = asHttpHref(value)
    if (!href) throw new Error('expected url')
    return href
  }
  if (kind === 'person') {
    if (value == null || value === '') return field.multiple ? [] : null
    if (field.multiple) return asPersonList(value)
    const person = asPerson(value)
    if (!person) throw new Error('expected person')
    return person
  }
  if (kind === 'ref') {
    if (value == null || value === '') return ''
    if (Array.isArray(value)) return String(value[0] ?? '').trim()
    return String(value).trim()
  }
  if (kind === 'multi-ref') {
    return [...new Set(sandboxStringList(value).map((item) => item.trim()).filter(Boolean))]
  }
  if (kind === 'image') {
    if (value == null || value === '') return ''
    const list = asImageSrcList(value)
    if (!list.length) throw new Error('expected image')
    return list.length === 1 ? list[0] : list
  }
  if (kind === 'attachment' || kind === 'document') {
    if (value == null || value === '') return ''
    const list = asAttachmentList(value)
    if (!list.length) return ''
    return list.length === 1 ? list[0] : list
  }
  if (kind === 'file') {
    if (value == null) return null
    if (value === '') return ''
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
    if (typeof value === 'object') return value
    throw new Error('expected file')
  }
  if (kind === 'action') return value == null ? '' : value
  if (isTagFieldType(kind)) return normalizeSchemaValue(value)
  if (Array.isArray(value)) return JSON.stringify(value)
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>
    if (typeof rec.sessionId === 'string' || rec.kind === 'agent' || rec.kind === 'user') return value
    return JSON.stringify(value)
  }
  return String(value ?? '')
}

export function sanitizeRecordPatch(schema: CollectionSchema, patch: unknown): Record<string, unknown> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('patch values must be an object')
  const bag = patch as Record<string, unknown>
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(bag)) {
    if (key === 'id' || key === 'ID') throw new Error('field not writable: id')
    const resolved = resolveSchemaFieldKey(schema, key)
    const field = schema.fields[resolved]
    if (!field) {
      const keys = Object.entries(schema.fields)
        .filter(([, item]) => fieldIsWritable(item))
        .map(([item, spec]) => (spec.label && spec.label !== item ? `${spec.label} (${item})` : item))
      throw new Error(`unknown field: ${key}. writable: ${keys.length ? keys.join(', ') : '(none)'}`)
    }
    if (!fieldIsWritable(field)) throw new Error(`field not writable: ${resolved}`)
    next[resolved] = coerceSandboxValue(field, value)
  }
  return next
}

export function sanitizeTagValuesPatch(pack: CollectionSchemaPack, values: unknown): Record<string, unknown> {
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('patch values must be an object')
  const bag = values as Record<string, unknown>
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(bag)) {
    const want = String(key ?? '').trim()
    const field = pack.fields.find((item) => !item.deleted && (item.key === want || item.label === want))
    if (!field) throw new Error(`unknown tag field: ${key}`)
    if (!fieldIsWritable(field)) throw new Error(`field not writable: ${field.key}`)
    next[field.key] = coerceSandboxValue(field, value)
  }
  return next
}

export {
  compareOrderKeys,
  generateOrderKeyBetween,
  generateOrderKeysBetween,
  normalizeOrderKey,
} from './fractional-order.ts'

declare module 'cordis' {
  interface Context {
    database: Database
  }
  interface Events {
    'database/change'(path?: string): void
  }
}
