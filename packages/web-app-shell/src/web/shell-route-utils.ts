import { matchesHotkey } from '@biu/biu-ui/hotkeys'
import { matchRegisteredModule, type AppModule } from '@biu/web-slots/app-modules'

export type DirectWorkbenchReveal = {
  collection: string
  viewId?: string
  recordId?: string
  unique: true
}

/** 无需等待快照即支持的内置直达集合路径（兼容 /pages/<id>、/comments/<id>、/automations/<id> 等短链）。 */
export const BUILTIN_DIRECT_COLLECTIONS: ReadonlySet<string> = new Set([
  '/pages',
  '/comments',
  '/automations',
  '/skills',
  '/tags',
  '/notices',
  '/mcp',
  '/plugins',
  '/data',
  '/trash',
  '/views',
  '/workspace-members',
  '/page-blocks',
  '/editor-blocks',
])

const RESERVED_DIRECT_ROUTE_SEGMENTS: ReadonlySet<string> = new Set([
  'home',
  'login',
  'register',
  'signup',
  'share',
  'agents',
  'channels',
  'w',
  'database',
  'api',
  'auth',
  'invite',
  'settings',
  's',
])

function parseCollectionRestParts(collection: string, restParts: string[]): DirectWorkbenchReveal | null {
  if (!restParts.length) return { collection, unique: true }
  const first = restParts[0]
  if ((first === 'record' || first === 'r') && restParts[1] && restParts.length === 2) {
    return { collection, recordId: decodeURIComponent(restParts[1]), unique: true }
  }
  if ((first === 'view' || first === 'v') && restParts[1]) {
    const viewId = decodeURIComponent(restParts[1])
    if ((restParts[2] === 'record' || restParts[2] === 'r') && restParts[3] && restParts.length === 4) {
      return { collection, viewId, recordId: decodeURIComponent(restParts[3]), unique: true }
    }
    if (restParts.length === 2) {
      return { collection, viewId, unique: true }
    }
    return null
  }
  if (restParts.length === 1) {
    return { collection, recordId: decodeURIComponent(restParts[0]!), unique: true }
  }
  return null
}

/** 独立数据页 (/database) 已合并入右侧工作台：解析旧链接，用于在工作台打开对应数据。 */
export function parseLegacyDatabaseReveal(pathname: string): DirectWorkbenchReveal | null {
  const clean = pathname.replace(/\/+$/, '') || '/'
  if (clean === '/database') return { collection: '/data', unique: true }
  if (!clean.startsWith('/database/')) return null
  const rawParts = clean.slice('/database/'.length).split('/').filter(Boolean)
  if (!rawParts.length) return { collection: '/data', unique: true }
  const parts = rawParts[0] === 'c' && rawParts.length > 1 ? rawParts.slice(1) : rawParts
  const collection = `/${decodeURIComponent(parts[0]!)}`
  if (parts.length === 1) return { collection, unique: true }
  return parseCollectionRestParts(collection, parts.slice(1)) ?? {
    collection,
    recordId: decodeURIComponent(parts[1]!),
    unique: true,
  }
}

/**
 * 解析直达集合短链（如 /pages/<id>、/comments/<id>、/automations/<id>、/<collection>/view/<v>/record/<r>），
 * 排除所有顶层保留路由（/agents、/channels、/login、/register、/share、/w、/database、/settings 等）及已注册插件模块。
 */
export function parseDirectCollectionReveal(
  pathname: string,
  knownCollections?: readonly string[],
  pluginModules: AppModule[] = [],
): DirectWorkbenchReveal | null {
  const clean = pathname.replace(/\/+$/, '') || '/'
  if (clean === '/') return null
  if (pluginModules.length > 0 && matchRegisteredModule(clean, pluginModules)) return null
  const parts = clean.slice(1).split('/').filter(Boolean)
  if (!parts.length) return null
  const head = decodeURIComponent(parts[0]!).trim()
  if (!head || RESERVED_DIRECT_ROUTE_SEGMENTS.has(head)) return null
  const collection = `/${head}`
  const isKnown =
    BUILTIN_DIRECT_COLLECTIONS.has(collection) ||
    Boolean(
      knownCollections?.some((item) => {
        const normalized = `/${String(item || '').replace(/^\/+|\/+$/g, '')}`
        return normalized === collection
      }),
    )
  if (!isKnown) return null
  return parseCollectionRestParts(collection, parts.slice(1))
}

/** 统一解析所有历史数据直达链接（/database/... 与 /<collection>/...）。 */
export function parseDirectWorkbenchReveal(
  pathname: string,
  knownCollections?: readonly string[],
  pluginModules: AppModule[] = [],
): DirectWorkbenchReveal | null {
  return (
    parseLegacyDatabaseReveal(pathname) ??
    parseDirectCollectionReveal(pathname, knownCollections, pluginModules)
  )
}

export function isAgentSwitchHotkey(event: KeyboardEvent) {
  return matchesHotkey(event, 'Mod+l', { ignoreRepeat: false })
}
