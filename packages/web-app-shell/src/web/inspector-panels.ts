import { getLocale, t } from '@biu/public-i18n'
import type { InspectorCenterKind } from '@biu/web-session-view'
import './locales/index.ts'

type InspectorPanelExtra = {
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
export function inspectorPanelMatches(extra: InspectorPanelExtra, agentId: string | null): boolean {
  if (extra.requiresSession === false) return true
  const kinds = Array.isArray(extra.centerKinds)
    ? extra.centerKinds.filter((item): item is InspectorCenterKind => typeof item === 'string')
    : []
  if (!agentId) return false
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
  'tabLeadingMascot',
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
  '/automations',
  '/notices',
  '/comments',
  '/editor-blocks',
  '/trash',
] as const

type InspectorCollectionGroupTone = 'overview' | 'core' | 'public' | 'system' | 'custom'

type InspectorCollectionMeta = {
  path: string
  label: string
  group: string
  groupTone: InspectorCollectionGroupTone
  description: string
}

const INSPECTOR_COLLECTION_META_KEYS: Record<
  string,
  {
    labelKey: string
    zhDefault: string
    groupKey: string
    groupTone: InspectorCollectionGroupTone
    descKey: string
  }
> = {
  '/data': {
    labelKey: 'workbench.store.col.data',
    zhDefault: '数据',
    groupKey: 'workbench.inspector.group.overview',
    groupTone: 'overview',
    descKey: 'workbench.inspector.desc.data',
  },
  '/channels': {
    labelKey: 'workbench.store.col.channels',
    zhDefault: '频道',
    groupKey: 'workbench.inspector.group.core',
    groupTone: 'core',
    descKey: 'workbench.inspector.desc.channels',
  },
  '/agents': {
    labelKey: 'workbench.store.col.agents',
    zhDefault: '代理',
    groupKey: 'workbench.inspector.group.core',
    groupTone: 'core',
    descKey: 'workbench.inspector.desc.agents',
  },
  '/pages': {
    labelKey: 'workbench.store.col.pages',
    zhDefault: '页面',
    groupKey: 'workbench.inspector.group.core',
    groupTone: 'core',
    descKey: 'workbench.inspector.desc.pages',
  },
  '/editor-blocks': {
    labelKey: 'workbench.store.col.editorBlocks',
    zhDefault: '组件',
    groupKey: 'workbench.inspector.group.system',
    groupTone: 'system',
    descKey: 'workbench.inspector.desc.editorBlocks',
  },
  '/tags': {
    labelKey: 'workbench.store.col.tags',
    zhDefault: '标签',
    groupKey: 'workbench.inspector.group.public',
    groupTone: 'public',
    descKey: 'workbench.inspector.desc.tags',
  },
  '/plugins': {
    labelKey: 'workbench.store.col.plugins',
    zhDefault: '插件',
    groupKey: 'workbench.inspector.group.public',
    groupTone: 'public',
    descKey: 'workbench.inspector.desc.plugins',
  },
  '/skills': {
    labelKey: 'workbench.store.col.skills',
    zhDefault: '技能',
    groupKey: 'workbench.inspector.group.public',
    groupTone: 'public',
    descKey: 'workbench.inspector.desc.skills',
  },
  '/mcp': {
    labelKey: 'workbench.store.col.mcp',
    zhDefault: 'MCP',
    groupKey: 'workbench.inspector.group.public',
    groupTone: 'public',
    descKey: 'workbench.inspector.desc.mcp',
  },
  '/workspace-members': {
    labelKey: 'workbench.store.col.members',
    zhDefault: '成员',
    groupKey: 'workbench.inspector.group.system',
    groupTone: 'system',
    descKey: 'workbench.inspector.desc.workspaceMembers',
  },
  '/views': {
    labelKey: 'workbench.store.col.views',
    zhDefault: '视图',
    groupKey: 'workbench.inspector.group.system',
    groupTone: 'system',
    descKey: 'workbench.inspector.desc.views',
  },
  '/automations': {
    labelKey: 'workbench.store.col.automations',
    zhDefault: '自动化',
    groupKey: 'workbench.inspector.group.system',
    groupTone: 'system',
    descKey: 'workbench.inspector.desc.automations',
  },
  '/notices': {
    labelKey: 'workbench.store.col.notices',
    zhDefault: '通知',
    groupKey: 'workbench.inspector.group.system',
    groupTone: 'system',
    descKey: 'workbench.inspector.desc.notices',
  },
  '/comments': {
    labelKey: 'workbench.store.col.comments',
    zhDefault: '批注',
    groupKey: 'workbench.inspector.group.system',
    groupTone: 'system',
    descKey: 'workbench.inspector.desc.comments',
  },
  '/trash': {
    labelKey: 'workbench.store.col.trash',
    zhDefault: '回收站',
    groupKey: 'workbench.inspector.group.system',
    groupTone: 'system',
    descKey: 'workbench.inspector.desc.trash',
  },
}

const ZH_DEFAULT_COLLECTION_BY_NAME = new Map<string, string>([
  ...Object.entries(INSPECTOR_COLLECTION_META_KEYS).map(([path, entry]) => [entry.zhDefault, path] as const),
  ['聊天', '/channels'],
  ['会话', '/agents'],
  ['编辑块', '/editor-blocks'],
  ['页面块', '/editor-blocks'],
])

export function localizeInspectorCollectionLabel(path: string, rawLabel?: string, locale?: string): string {
  const trimmed = String(rawLabel ?? '').trim()
  const known = path ? INSPECTOR_COLLECTION_META_KEYS[path] : undefined
  const opts = locale ? { locale: locale as 'zh-CN' | 'en-US' } : undefined
  if (
    known &&
    (!trimmed ||
      trimmed === known.zhDefault ||
      trimmed === path.replace(/^\//, '') ||
      (path === '/channels' && trimmed === '聊天') ||
      (path === '/agents' && trimmed === '会话') ||
      (path === '/editor-blocks' && (trimmed === '编辑块' || trimmed === '页面块')))
  ) {
    return t(`shell:${known.labelKey}`, undefined, opts)
  }
  return trimmed || path.replace(/^\//, '') || t('shell:workbench.store.col.data', undefined, opts)
}

export function localizeBuiltinViewTitle(
  rawTitle: string,
  tablePath?: string,
  viewId?: string,
  locale?: string,
): string {
  const trimmed = String(rawTitle ?? '').trim()
  if (!trimmed) return trimmed
  const opts = locale ? { locale: locale as 'zh-CN' | 'en-US' } : undefined
  if (trimmed === '数据目录') {
    return t('shell:workbench.tabs.directory', undefined, opts)
  }
  if (trimmed === '空间成员') {
    return t('shell:workbench.store.seedView.member', undefined, opts)
  }
  if (trimmed === '外部成员') {
    return t('shell:workbench.store.seedView.external', undefined, opts)
  }
  if (trimmed === '临时访客') {
    return t('shell:workbench.store.seedView.guest', undefined, opts)
  }
  if (trimmed === '默认视图') {
    return t('shell:workbench.store.seedView.default', undefined, opts)
  }
  if (trimmed === '新视图') {
    return t('shell:workbench.store.seedView.new', undefined, opts)
  }
  if (tablePath && INSPECTOR_COLLECTION_META_KEYS[tablePath]) {
    const known = INSPECTOR_COLLECTION_META_KEYS[tablePath]
    if (
      viewId === 'all' &&
      (trimmed === `全部${known.zhDefault}` ||
        trimmed === '全部' ||
        (tablePath === '/channels' && trimmed === '全部聊天') ||
        (tablePath === '/agents' && trimmed === '全部会话'))
    ) {
      return t('shell:workbench.store.allView', { name: t(`shell:${known.labelKey}`, undefined, opts) }, opts)
    }
  }
  if (trimmed.startsWith('全部')) {
    const rest = trimmed.slice(2).trim()
    const matchedPath = ZH_DEFAULT_COLLECTION_BY_NAME.get(rest)
    if (matchedPath) {
      const known = INSPECTOR_COLLECTION_META_KEYS[matchedPath]
      return t('shell:workbench.store.allView', { name: t(`shell:${known.labelKey}`, undefined, opts) }, opts)
    }
  }
  return trimmed
}

const AGENT_PROMPT_HINT = /\bdb_(?:list|read|create|update|delete|action|content|file|media)\b/i

function cleanFallbackDescription(raw: string | undefined, label: string, path: string): string {
  const trimmed = String(raw ?? '').trim()
  if (trimmed && !AGENT_PROMPT_HINT.test(trimmed)) {
    const first = trimmed.split(/[。\n]/)[0]?.trim() || trimmed
    const compact = first.length > 72 ? `${first.slice(0, 72)}…` : first
    if (getLocale() === 'zh-CN') {
      return compact.endsWith('。') || compact.endsWith('…') ? compact : `${compact}。`
    }
    return compact.endsWith('.') || compact.endsWith('。') || compact.endsWith('…') ? compact : `${compact}.`
  }
  const name = (label || path.replace(/^\//, '') || t('shell:workbench.store.col.data')).trim()
  return t('shell:workbench.inspector.desc.fallback', { name })
}

/** 返回右侧检查器文件列表表格中每个数据项的分类与作用说明。 */
export function inspectorCollectionMeta(
  tabId: string,
  label = '',
  fallbackDescription?: string,
  locale?: string,
): InspectorCollectionMeta {
  const path = inspectorTabCollectionPath(tabId) ?? ''
  const known = path ? INSPECTOR_COLLECTION_META_KEYS[path] : undefined
  const opts = locale ? { locale: locale as 'zh-CN' | 'en-US' } : undefined
  if (known) {
    return {
      path,
      label: localizeInspectorCollectionLabel(path, label, locale),
      group: t(`shell:${known.groupKey}`, undefined, opts),
      groupTone: known.groupTone,
      description: t(`shell:${known.descKey}`, undefined, opts),
    }
  }
  return {
    path,
    label: localizeInspectorCollectionLabel(path, label, locale),
    group: t('shell:workbench.inspector.group.custom', undefined, opts),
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
