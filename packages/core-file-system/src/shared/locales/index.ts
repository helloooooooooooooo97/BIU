import {
  createTranslator,
  ensureNamespaceLoaded,
  getLocale,
  registerSyncNamespace,
  type Locale,
} from '@biu/public-i18n'
import { fsSharedZhCN } from './zh-CN.ts'
import { fsSharedEnUS } from './en-US.ts'

export const FS_SHARED_NAMESPACE = 'fs-shared'

// Register synchronously (no dynamic import) because isomorphic shared modules
// (`fields.ts`, `column-summary.ts`) are bundled into IIFE Web Workers (`table-compute.worker.ts`)
// where Rollup does not support code-splitting chunks.
registerSyncNamespace(FS_SHARED_NAMESPACE, {
  'zh-CN': fsSharedZhCN,
  'en-US': fsSharedEnUS,
})

export const fsSharedT = createTranslator(FS_SHARED_NAMESPACE)

export function ensureFsSharedLocaleLoaded(locale: Locale = getLocale()): Promise<boolean> {
  return ensureNamespaceLoaded(FS_SHARED_NAMESPACE, locale)
}

const BUILTIN_FIELD_ZH_DEFAULTS: Record<string, string> = {
  id: 'ID',
  title: '标题',
  createdAt: '创建时间',
  updatedAt: '更新时间',
  content: '内容',
  emoji: '图标',
  tag: '标签',
  parentId: '父级',
  sortOrder: '手动顺序',
  dependsOn: '依赖',
  createdBy: '创建人',
  updatedBy: '编辑人',
  views: '内容视图',
  propViews: '属性视图',
  layouts: '全局视图',
  actions: '动作',
  shareScope: '分享',
  shareRole: '权限',
}

/**
 * Localize a built-in schema field label when the stored label matches the default Chinese label
 * (or is empty), preserving any user-customized label.
 */
export function localizeBuiltinFieldLabel(key: string, rawLabel?: string, locale?: Locale): string {
  const trimmed = String(rawLabel ?? '').trim()
  const zhDefault = BUILTIN_FIELD_ZH_DEFAULTS[key]
  if (
    zhDefault &&
    (!trimmed || trimmed === zhDefault || (key === 'createdBy' && trimmed === '创建者'))
  ) {
    return fsSharedT(`builtinField.${key}`, undefined, locale ? { locale } : undefined)
  }
  return trimmed || key
}

const BUILTIN_FIELD_DESC_KEYS = new Set(['shareScope', 'shareRole', 'tag', 'views', 'propViews', 'layouts'])

/**
 * Localize a built-in schema field description when the field key is a standard system field
 * whose schema description is the Chinese host default.
 */
export function localizeBuiltinFieldDescription(key: string, rawDescription?: string, locale?: Locale): string {
  const trimmed = String(rawDescription ?? '').trim()
  if (!trimmed) return ''
  if (BUILTIN_FIELD_DESC_KEYS.has(key) && /[\u4e00-\u9fff]/.test(trimmed)) {
    return fsSharedT(`builtinFieldDesc.${key}`, undefined, { fallback: trimmed, ...(locale ? { locale } : {}) })
  }
  return trimmed
}

const SYSTEM_COLLECTION_KEYS: Record<string, { key: string; zhDefault: string }> = {
  '/pages': { key: 'collection.pages', zhDefault: '页面' },
  '/agents': { key: 'collection.agents', zhDefault: '代理' },
  '/channels': { key: 'collection.channels', zhDefault: '频道' },
  '/plugins': { key: 'collection.plugins', zhDefault: '插件' },
  '/notices': { key: 'collection.notices', zhDefault: '通知' },
  '/skills': { key: 'collection.skills', zhDefault: '技能' },
  '/mcp': { key: 'collection.mcp', zhDefault: 'MCP' },
  '/data': { key: 'collection.data', zhDefault: '数据' },
  '/views': { key: 'collection.views', zhDefault: '视图' },
  '/tags': { key: 'collection.tags', zhDefault: '标签' },
  '/workspace-members': { key: 'collection.workspaceMembers', zhDefault: '成员' },
  '/editor-blocks': { key: 'collection.editorBlocks', zhDefault: '组件' },
  '/comments': { key: 'collection.comments', zhDefault: '批注' },
  '/trash': { key: 'collection.trash', zhDefault: '回收站' },
}

export function localizeSystemCollectionName(path: string, rawLabel?: string, locale?: Locale): string {
  const normalized = path.startsWith('/') ? path : `/${path}`
  const trimmed = String(rawLabel ?? '').trim()
  const entry = SYSTEM_COLLECTION_KEYS[normalized]
  if (
    entry &&
    (!trimmed ||
      trimmed === entry.zhDefault ||
      trimmed === normalized.slice(1) ||
      (normalized === '/editor-blocks' && trimmed === '编辑块'))
  ) {
    return fsSharedT(entry.key, undefined, locale ? { locale } : undefined)
  }
  return trimmed || normalized.replace(/^\//, '') || fsSharedT('collection.defaultNoun', undefined, locale ? { locale } : undefined)
}
