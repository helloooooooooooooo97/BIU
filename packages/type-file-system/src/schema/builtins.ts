import type { FieldSpec } from './field-values.ts'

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
export const BUILTIN_FIELD_KEYS = [
  'id',
  'createdAt',
  'updatedAt',
  'content',
  'emoji',
  'parentId',
  'sortOrder',
  'dependsOn',
  'createdBy',
  'updatedBy',
  'views',
  'propViews',
  'layouts',
] as const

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
