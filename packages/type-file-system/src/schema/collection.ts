import type { FieldSpec } from './field-values.ts'
import type { BuiltinFieldsConfig, CollectionFields } from './builtins.ts'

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

/**
 * 集合 update/create 返回的后端警告符号键（非枚举，不影响 JSON 序列化、字段投影或 deepEqual）。
 * 由 File System mutation engine 读取并透传至 MCP 工具的 `warnings` 数组。
 */
export const RECORD_WARNINGS = Symbol.for('biu.fsdb.recordWarnings')

export function attachRecordWarnings<T extends DbRecord>(record: T, warnings: readonly string[]): T {
  const clean = [...new Set(warnings.map((w) => String(w ?? '').trim()).filter(Boolean))]
  if (!clean.length) return record
  Object.defineProperty(record, RECORD_WARNINGS, {
    value: clean,
    configurable: true,
    enumerable: false,
    writable: true,
  })
  return record
}

export function getRecordWarnings(record: unknown): string[] {
  if (!record || typeof record !== 'object') return []
  const raw = (record as Record<symbol, unknown>)[RECORD_WARNINGS]
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.map((w) => String(w ?? '').trim()).filter(Boolean))]
}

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
