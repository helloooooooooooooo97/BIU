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

type InspectorCollectionGroupTone = 'overview' | 'core' | 'public' | 'system' | 'custom'

type InspectorCollectionMeta = {
  path: string
  group: string
  groupTone: InspectorCollectionGroupTone
  description: string
}

const INSPECTOR_COLLECTION_META_KEYS: Record<
  string,
  { groupKey: string; groupTone: InspectorCollectionGroupTone; descKey: string }
> = {
  '/data': {
    groupKey: 'workbench.inspector.group.overview',
    groupTone: 'overview',
    descKey: 'workbench.inspector.desc.data',
  },
  '/channels': {
    groupKey: 'workbench.inspector.group.core',
    groupTone: 'core',
    descKey: 'workbench.inspector.desc.channels',
  },
  '/agents': {
    groupKey: 'workbench.inspector.group.core',
    groupTone: 'core',
    descKey: 'workbench.inspector.desc.agents',
  },
  '/pages': {
    groupKey: 'workbench.inspector.group.core',
    groupTone: 'core',
    descKey: 'workbench.inspector.desc.pages',
  },
  '/editor-blocks': {
    groupKey: 'workbench.inspector.group.system',
    groupTone: 'system',
    descKey: 'workbench.inspector.desc.editorBlocks',
  },
  '/tags': {
    groupKey: 'workbench.inspector.group.public',
    groupTone: 'public',
    descKey: 'workbench.inspector.desc.tags',
  },
  '/plugins': {
    groupKey: 'workbench.inspector.group.public',
    groupTone: 'public',
    descKey: 'workbench.inspector.desc.plugins',
  },
  '/skills': {
    groupKey: 'workbench.inspector.group.public',
    groupTone: 'public',
    descKey: 'workbench.inspector.desc.skills',
  },
  '/mcp': {
    groupKey: 'workbench.inspector.group.public',
    groupTone: 'public',
    descKey: 'workbench.inspector.desc.mcp',
  },
  '/workspace-members': {
    groupKey: 'workbench.inspector.group.system',
    groupTone: 'system',
    descKey: 'workbench.inspector.desc.workspaceMembers',
  },
  '/views': {
    groupKey: 'workbench.inspector.group.system',
    groupTone: 'system',
    descKey: 'workbench.inspector.desc.views',
  },
  '/notices': {
    groupKey: 'workbench.inspector.group.system',
    groupTone: 'system',
    descKey: 'workbench.inspector.desc.notices',
  },
  '/comments': {
    groupKey: 'workbench.inspector.group.system',
    groupTone: 'system',
    descKey: 'workbench.inspector.desc.comments',
  },
  '/trash': {
    groupKey: 'workbench.inspector.group.system',
    groupTone: 'system',
    descKey: 'workbench.inspector.desc.trash',
  },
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
): InspectorCollectionMeta {
  const path = inspectorTabCollectionPath(tabId) ?? ''
  const known = path ? INSPECTOR_COLLECTION_META_KEYS[path] : undefined
  if (known) {
    return {
      path,
      group: t(`shell:${known.groupKey}`),
      groupTone: known.groupTone,
      description: t(`shell:${known.descKey}`),
    }
  }
  return {
    path,
    group: t('shell:workbench.inspector.group.custom'),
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
