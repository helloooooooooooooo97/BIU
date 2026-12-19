import type { ComponentType, MouseEventHandler, ReactElement, ReactNode } from 'react'
import type { CollectionActionInfo, CollectionInfo, CollectionSchema, DbRecord, FieldSpec } from './index.ts'
import type { EditorContentConflictState, EditorDoc } from './editor-doc.ts'

/** 单元格：不传则 File System 按 FieldSpec.type 默认画。 */
export type FsCellProps = {
  field: string
  spec: FieldSpec
  value: unknown
  record: DbRecord
  fallback: string
}

/** 单条动作：不传则 File System 画带 label 的文字按钮。 */
export type FsActionProps = {
  action: CollectionActionInfo
  record: DbRecord
  busy: boolean
  run: () => void
  /** 按 File System 默认样式渲染该动作按钮；可覆写 onClick（例如改作浮窗触发器）。 */
  renderDefault?: (overrides?: { onClick?: MouseEventHandler<HTMLButtonElement> }) => ReactElement
}

/** 整组动作。有则宿主只挂这一次，长什么样由登记方自己决定。 */
export type FsActionsProps = {
  actions: CollectionActionInfo[]
  record: DbRecord
  busy: boolean
  place: 'row' | 'detail'
  run: (action: CollectionActionInfo) => void
}

export type FsDetailPaneProps = {
  record: DbRecord
  openRecord?: (recordId: string, collection?: string) => void
}

export type FsDetailPane = {
  id: string
  label: string
  badge?: (record: DbRecord) => number | string | undefined
  /** properties：紧挨属性列表下方。默认跟在正文后面。 */
  place?: 'properties' | 'body'
  Pane: ComponentType<FsDetailPaneProps>
}

export type FsDetailTabProps = {
  record: DbRecord
  collectionPath?: string
  openRecord?: (recordId: string, collection?: string) => void
  active: boolean
}

export type FsDetailTab = {
  id: string
  label: string | ((record: DbRecord) => string)
  Icon?: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>
  badge?: (record: DbRecord) => number | string | null | undefined
  Badge?: ComponentType<{ record: DbRecord; collectionPath?: string }>
  when?: (record: DbRecord) => boolean
  /** 'browser' for full-bleed CollectionBrowser tables (default), 'custom' for centered content panels. */
  kind?: 'browser' | 'custom'
  Panel: ComponentType<FsDetailTabProps>
}

export type CollectionChrome = {
  cells?: Partial<Record<string, ComponentType<FsCellProps>>>
  Action?: ComponentType<FsActionProps>
  /** 整组动作。有则宿主不再按条 map，前端完全由登记方 decorate。 */
  Actions?: ComponentType<FsActionsProps>
  /** 当该记录没有任何可见动作按钮时，在动作列展示的占位提示（如未安装且无安装权限的内置插件）。 */
  EmptyActions?: ComponentType<{ record: DbRecord; place: 'row' | 'detail' }>
  /** 详情侧栏「⋯」菜单里的额外操作。 */
  DetailTools?: ComponentType<{ record: DbRecord; onDone?: () => void }>
  /** 标题/属性下方、正文上方的页面操作栏。 */
  DetailBar?: ComponentType<FsDetailBarProps>
  /** 详情属性区。不传则画默认属性表。 */
  Properties?: ComponentType<FsPropertiesProps>
  /** 记录独立图标属性。有 emoji 用 emoji；不传则详情/侧栏/面包屑用集合 glyph。 */
  Icon?: ComponentType<{ record: DbRecord; size?: number }>
  Title?: ComponentType<{ record: DbRecord; label: string }>
  /** 详情标题下的主舞台（例如标签收集表）。当 boardPlacement 为 'top' 时通过 children 接收详情与正文板块。 */
  Board?: ComponentType<{ record: DbRecord; openRecord?: (recordId: string, collection?: string) => void; children?: ReactNode }>
  /** Board 摆放位置：默认 'bottom'（位于正文下方）；'top' 表示位于标题下方并直接负责顶层内容板块切换。 */
  boardPlacement?: 'top' | 'bottom'
  /** 正文。不传则把 content 当文件默认渲染。结构由登记方自己解析。 */
  Content?: ComponentType<FsContentProps>
  /** 详情弹窗额外分区（概况之外）。旧任务详情的脚本/进度汇报走这里。 */
  panes?: FsDetailPane[]
  /** 详情标题下方的统一顶层板块 tabs（首项恒为「详情」）。 */
  detailTabs?: FsDetailTab[]
  /** 点行：集合自己决定跳到哪。不传则打开本表记录详情。 */
  openRow?: (row: DbRecord) => FsOpenRow | null | undefined | false
  /** 覆盖该集合侧栏/下拉里的视图列表（例如视图目录）。 */
  listViews?: (tables: CollectionInfo[], user: unknown[]) => unknown[]
  /** 从当前 URL search 解析锁定筛选（例如视图目录 ?source=）。 */
  lockedFiltersFromSearch?: (search: string) => Record<string, string>
}

export type FsOpenRow =
  | { kind: 'table'; path: string; viewId?: string }
  | { kind: 'record'; recordId: string; collection?: string }

export type FsPropertiesProps = {
  record: DbRecord
  schema?: CollectionSchema
  collectionPath?: string
  writable?: boolean
  children: ReactNode
}

export type FsDetailBarProps = {
  record: DbRecord
  schema?: CollectionSchema
  collectionPath?: string
  hiddenPropertyKeys?: string[]
  onHiddenPropertyKeys?: (keys: string[]) => void
  visiblePropertyKeys?: string[]
  onVisiblePropertyKeys?: (keys: string[]) => void
  columnMenu?: ReactNode
  onRetry?: () => void
  onHistory?: () => void
  configMenu?: ReactNode
  share?: ReactNode
  shareLabel?: string
  onPrev?: () => void
  onNext?: () => void
  canPrev?: boolean
  canNext?: boolean
}

export type FsContentStatus = 'loading' | 'ready' | 'failed'

export type FsContentProps = {
  record: DbRecord
  field: string
  spec: FieldSpec
  value: unknown
  /** Canonical structured AST (Route A) when available; lossless Source of Truth. */
  doc?: EditorDoc | null
  /** Base64-encoded Yjs document snapshot from GET /api/db/content?includeYjs=1 for 0 RTT bootstrap. */
  yjsSnapshot?: string | null
  /** Enable collaborative Yjs session mode for persisted editor_content resources (disabled for static/public share views). */
  collaborativeYjs?: boolean
  /** Current server version of the content record. */
  contentVersion?: number
  /** Active non-destructive conflict state when 3-way merge hits a same-block collision. */
  conflict?: EditorContentConflictState | null
  /** Resolve an active content conflict without losing local work. */
  onResolveConflict?: (strategy: 'keep-local' | 'take-remote' | 'apply-merged') => void
  writable?: boolean
  /** 记录详情是否处于只读态（例如公开分享页或仅查看权限）。 */
  readOnly?: boolean
  onChange?: (next: unknown) => void
  /** 记录路径，如 /pages/p002，给选区 pick 注入 db_content 句柄。 */
  path?: string
  /** 缺省视为 ready，避免旧调用把未加载当成空正文。 */
  status?: FsContentStatus
  onRetry?: () => void
  schema?: CollectionSchema
}

/** 集合自定义呈现：谁 registerView(path)，谁才能在该 path 用这个 mode。整页自己画。 */
export type FsViewProps = {
  path: string
  rows: DbRecord[]
  schema?: CollectionSchema
  onOpen: (row: DbRecord) => void
}

/** 行渲染：外壳只负责列表；插件只画这一行。fields 是当前视图勾上的可见列。 */
export type FsRowViewProps = {
  record: DbRecord
  fields: Array<{ key: string; spec?: FieldSpec; value: unknown; label: string }>
  onOpen: () => void
}

export type CollectionViewType = {
  id: string
  label: string
  Icon?: ComponentType<{ className?: string }>
  /** 登记该呈现的插件 id，pick 时注入 data-biu-plugin。 */
  plugin?: string
  View: ComponentType<FsViewProps>
}

/** 记录详情「内容模式」：正文插件向文件系统登记工具栏项和正文，hidden 除外。 */
export type FsRecordContentView = {
  id: string
  label: string
  Icon?: ComponentType<{ className?: string }>
  /** 该模式的正文。不传则回退集合 chrome.Content。文件系统按当前 contentViewId 选用；hidden 不渲染正文。 */
  Body?: ComponentType<FsContentProps>
  plugin?: string
}

export type FsDetailSearchProps = {
  record: DbRecord
  collectionPath?: string
}

/** 正文插件向详情栏登记的搜索/排序/筛选。没登记则不画对应按钮。 */
export type FsDetailTools = {
  Search?: ComponentType<FsDetailSearchProps>
  sorts?: Array<{ id: string; label: string }>
  filters?: Array<{ id: string; label: string }>
  filterAllLabel?: string
}

/** 所有表共用的默认 chrome。具体表再 decorate 时后写覆盖。 */
export const DEFAULT_CHROME_PATH = '/*'

export type CollectionRowViewType = {
  id: string
  label: string
  Icon?: ComponentType<{ className?: string }>
  plugin?: string
  Row: ComponentType<FsRowViewProps>
}

export interface DatabaseUi {
  decorate(path: string, chrome: CollectionChrome): { dispose: () => void }
  /** 给指定集合登记一种查看模式。其它集合看不到、也不能选。整页自己画。 */
  registerView(path: string, view: CollectionViewType): { dispose: () => void }
  /** 登记一行的样子。path 为 * 时所有表都能用。外壳仍由 File System 画。 */
  registerRowView(path: string, view: CollectionRowViewType): { dispose: () => void }
  /** 正文插件给该 path 登记记录内容模式（含 Body）。hidden 不用登记。有本 path 登记时不继承 /*。 */
  registerContentView(path: string, view: FsRecordContentView): { dispose: () => void }
  /** 正文插件给详情栏登记排序/筛选。有本 path 的内容模式登记时不继承 /*。 */
  registerDetailTools(path: string, tools: FsDetailTools): { dispose: () => void }
  chrome(path: string): CollectionChrome
  views(path: string): CollectionViewType[]
  rowViews(path: string): CollectionRowViewType[]
  contentViews(path: string): FsRecordContentView[]
  detailTools(path: string): FsDetailTools
  subscribe(listener: () => void): () => void
}

declare module 'cordis' {
  interface Context {
    databaseUi: DatabaseUi
  }
}
