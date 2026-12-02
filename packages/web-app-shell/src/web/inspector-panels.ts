import type { InspectorCenterKind } from '@biu/web-session-view'

export type InspectorPanelExtra = {
  centerKinds?: unknown
  requiresSession?: unknown
  common?: unknown
  action?: unknown
  repeatable?: unknown
  catalog?: unknown
  placeholder?: unknown
  pluginId?: unknown
}

/** 工作台标签准入：声明 requiresSession: false 的独立标签（如插件应用、独立工作台面板）不依赖当前会话。 */
export function inspectorPanelMatches(extra: InspectorPanelExtra, sessionId: string | null): boolean {
  if (extra.requiresSession === false) return true
  const kinds = Array.isArray(extra.centerKinds)
    ? extra.centerKinds.filter((item): item is InspectorCenterKind => typeof item === 'string')
    : []
  if (!sessionId) return false
  if (kinds.length) return kinds.includes('session')
  if (extra.common) return false
  return Boolean(extra.requiresSession)
}

/** 检查器槽位上的元数据不要摊到 React 组件 props 上（Cordis 服务一碰 $$typeof 就会炸）。 */
const INSPECTOR_VIEW_OMIT = new Set([
  'tabId',
  'tabLabel',
  'tabIcon',
  'tabIconName',
  'tabDescription',
  'inspectorPinned',
  'Tab',
  'centerKinds',
  'common',
  'action',
  'ensureTrajectory',
  'focusOnCall',
  'requiresSession',
  'databaseUi',
  'useSnapshot',
  'slots',
  'repeatable',
  'catalog',
  'placeholder',
  'pluginId',
  'keepAlive',
])

const inspectorViewPropsCache = new WeakMap<object, Record<string, unknown>>()

export function inspectorViewProps(raw: Record<string, unknown>) {
  if (!raw || typeof raw !== 'object') return raw
  const cached = inspectorViewPropsCache.get(raw)
  if (cached) return cached
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (INSPECTOR_VIEW_OMIT.has(key)) continue
    next[key] = value
  }
  inspectorViewPropsCache.set(raw, next)
  return next
}
export function slotTabId(openedId: string) {
  const split = openedId.indexOf('::')
  return split === -1 ? openedId : openedId.slice(0, split)
}

export function inspectorTabCollectionPath(tabId: string) {
  const slot = slotTabId(tabId)
  return slot.startsWith('database:') ? slot.slice('database:'.length) : null
}

export function inspectorTabPluginId(tabId: string) {
  const slot = slotTabId(tabId)
  return slot.startsWith('plugin:') ? slot.slice('plugin:'.length) : null
}

const INSPECTOR_HOME_PATHS = [
  '/data',
  '/channels',
  '/agents',
  '/pages',
  '/tags',
  '/plugins',
  '/skills',
  '/mcp',
  '/workspace-members',
  '/views',
  '/notices',
  '/comments',
  '/editor-blocks',
  '/trash',
] as const

export type InspectorCollectionGroup = '总览' | '核心数据' | '公共数据' | '系统数据' | '扩展数据'
export type InspectorCollectionGroupTone = 'overview' | 'core' | 'public' | 'system' | 'custom'

export type InspectorCollectionMeta = {
  path: string
  group: InspectorCollectionGroup
  groupTone: InspectorCollectionGroupTone
  description: string
}

const INSPECTOR_COLLECTION_META: Record<string, Omit<InspectorCollectionMeta, 'path'>> = {
  '/data': {
    group: '总览',
    groupTone: 'overview',
    description: '汇总工作区全部业务数据记录，方便跨表统一浏览、检索、筛选与快速跳转。',
  },
  '/channels': {
    group: '核心数据',
    groupTone: 'core',
    description: '管理工作区群聊、私聊与公告频道，承载成员与代理的协作沟通和消息留存。',
  },
  '/agents': {
    group: '核心数据',
    groupTone: 'core',
    description: '管理所有 AI 代理会话，可配置模型、系统提示词、工作模式与项目路径，并查看对话上下文。',
  },
  '/pages': {
    group: '核心数据',
    groupTone: 'core',
    description: '存放文档、笔记与知识库页面，支持树形层级组织、富文本编辑、标签归类与分享协作。',
  },
  '/editor-blocks': {
    group: '系统数据',
    groupTone: 'system',
    description: '索引页面正文中嵌入的画板、HTML、数据库等交互块，便于集中查看与更新组件数据。',
  },
  '/tags': {
    group: '公共数据',
    groupTone: 'public',
    description: '定义全局标签与自定义属性字段，可贴到任意记录上实现多维分类与结构化扩展。',
  },
  '/plugins': {
    group: '公共数据',
    groupTone: 'public',
    description: '管理已安装与开发中的扩展插件，为工作区提供自定义界面、页面块与扩展工具能力。',
  },
  '/skills': {
    group: '公共数据',
    groupTone: 'public',
    description: '沉淀可复用的代理技能与工作流规范，配置适用场景与启用范围，引导代理按规执行。',
  },
  '/mcp': {
    group: '公共数据',
    groupTone: 'public',
    description: '配置外部 MCP 服务器连接（stdio / HTTP / SSE），为代理接入第三方工具与外部数据源。',
  },
  '/workspace-members': {
    group: '系统数据',
    groupTone: 'system',
    description: '管理当前工作区成员与协作者，查看在线状态并配置所有者、管理员、成员或访客权限。',
  },
  '/views': {
    group: '系统数据',
    groupTone: 'system',
    description: '保存各数据表的自定义视图配置，管理展示方式、筛选条件、排序规则与显示列。',
  },
  '/notices': {
    group: '系统数据',
    groupTone: 'system',
    description: '汇集权限审批、任务提醒、频道提及与系统消息，便于跟踪待处理事项与已读状态。',
  },
  '/comments': {
    group: '系统数据',
    groupTone: 'system',
    description: '记录文档页面上的划词批注与讨论回复，方便围绕具体段落进行评审与状态跟进。',
  },
  '/trash': {
    group: '系统数据',
    groupTone: 'system',
    description: '暂存已软删除的各类数据记录，支持随时一键恢复回原表，或按需彻底清理释放空间。',
  },
}

const AGENT_PROMPT_HINT = /\bdb_(?:list|read|create|update|delete|action|content|file|media)\b/i

function cleanFallbackDescription(raw: string | undefined, label: string, path: string): string {
  const trimmed = String(raw ?? '').trim()
  if (trimmed && !AGENT_PROMPT_HINT.test(trimmed)) {
    const first = trimmed.split(/[。\n]/)[0]?.trim() || trimmed
    const compact = first.length > 72 ? `${first.slice(0, 72)}…` : first
    return compact.endsWith('。') || compact.endsWith('…') ? compact : `${compact}。`
  }
  const name = (label || path.replace(/^\//, '') || '数据').trim()
  return `管理「${name}」数据集合，用于在工作台中浏览、筛选与编辑该类记录。`
}

/** 返回右侧检查器文件列表表格中每个数据项的分类与中文作用说明。 */
export function inspectorCollectionMeta(
  tabId: string,
  label = '',
  fallbackDescription?: string,
): InspectorCollectionMeta {
  const path = inspectorTabCollectionPath(tabId) ?? ''
  const known = path ? INSPECTOR_COLLECTION_META[path] : undefined
  if (known) {
    return { path, ...known }
  }
  return {
    path,
    group: '扩展数据',
    groupTone: 'custom',
    description: cleanFallbackDescription(fallbackDescription, label, path),
  }
}

const INSPECTOR_PLUS_PIN: readonly string[] = []

/** 轨迹与用量已移至左侧 Agent 展开子项（原地浏览）；保留排序函数兼容扩展置顶项。 */
export function inspectorPlusPinRank(tabId: string) {
  const i = INSPECTOR_PLUS_PIN.indexOf(slotTabId(tabId))
  return i === -1 ? INSPECTOR_PLUS_PIN.length : i
}

/** 检查器默认页顺序：总览 → 核心数据 → 公共数据 → 系统数据 → 扩展数据。 */
export function inspectorHomeRank(tabId: string) {
  const path = inspectorTabCollectionPath(tabId)
  const i = path ? INSPECTOR_HOME_PATHS.indexOf(path as (typeof INSPECTOR_HOME_PATHS)[number]) : -1
  return i === -1 ? INSPECTOR_HOME_PATHS.length : i
}

/** 检查器默认页展示所有数据集合（仅排除非数据面板）。 */
export function isInspectorHomeOffer(tabId: string) {
  return Boolean(inspectorTabCollectionPath(tabId))
}

export function pruneOpenedForCollections(opened: string[], collections: Array<{ path: string }> | undefined) {
  if (!collections?.length) return opened
  const live = new Set(collections.map((item) => item.path))
  return opened.filter((id) => {
    const path = inspectorTabCollectionPath(id)
    return !path || live.has(path)
  })
}

export function nextRepeatableTabId(tabId: string) {
  return `${tabId}::${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

export function resolveInspectorTab(current: string, allowed: string[], opened: string[] = []) {
  if (current && opened.includes(current)) return current
  const currentSlot = current ? slotTabId(current) : ''
  const bySlot = currentSlot ? opened.find((id) => slotTabId(id) === currentSlot) : undefined
  if (bySlot) return bySlot
  const hanging = allowed.length
    ? opened.filter((id) => allowed.includes(id) || allowed.includes(slotTabId(id)))
    : [...opened]
  return hanging[0] ?? ''
}

/** 右侧检查器最多常驻保活的面板数量（LRU）。超出后自动卸载最久未访问的非激活面板。 */
export const INSPECTOR_KEEP_ALIVE_LIMIT = 5

/** 维护最近访问的检查器面板 LRU 列表：仅懒挂载访问过的面板，且最多保活 limit 个。 */
export function touchInspectorMountedPanes(
  current: readonly string[],
  activeId: string,
  openedIds: readonly string[],
  limit = INSPECTOR_KEEP_ALIVE_LIMIT,
): string[] {
  const openSet = new Set(openedIds)
  const kept = current.filter((id) => openSet.has(id) && id !== activeId)
  if (activeId && openSet.has(activeId)) kept.push(activeId)
  const max = Math.max(1, limit)
  return kept.length > max ? kept.slice(kept.length - max) : kept
}
