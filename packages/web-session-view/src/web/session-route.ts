/** 主 URL pathname 归聊天/频道主舞台所有：
 * `/` | `/agents/:id[/debug]` | `/channels/:id` | `/login` | `/register` | `/share/:token[/r/:recordId]` | 插件 path
 * 兼容历史工作台深链：
 * `/w/:workbenchId[/:collection[/view/:viewId][/record/:recordId]]`
 * `/agents/:id/w/:collection[/view/:viewId][/record/:recordId]`
 * 兼容旧 `/database/:type[/view/:viewId][/record/:recordId]`（及 `/c/` `/v/` `/r/`）。
 * `:type` 为集合 path 去掉前导 `/` 再 encode（`/pages` → `pages`）。
 */
import { matchRegisteredModule, type AppModule } from '@biu/web-slots/app-modules'

export type RouteView = 'chat' | 'debug'

export type InspectorCenterKind = 'workbench' | 'session' | 'channel' | 'collection-view' | 'record' | 'task' | 'module'

export type WorkbenchContentRoute = {
  collection: string
  viewId?: string
  recordId?: string
}

export type AppRoute =
  | { kind: 'home' }
  | { kind: 'auth'; mode: 'login' | 'register' }
  | { kind: 'share'; token: string; recordId?: string }
  | { kind: 'workbench'; workbenchId: string; content?: WorkbenchContentRoute }
  | { kind: 'session'; agentId: string; view: RouteView; workbenchContent?: WorkbenchContentRoute }
  | { kind: 'channel'; channelId: string }
  | { kind: 'module'; moduleId: string; path: string }
  | { kind: 'collection-view'; moduleId: string; path: string; collection: string; viewId?: string }
  | { kind: 'record'; moduleId: string; path: string; collection: string; recordId: string; viewId?: string }

const DATABASE_FLAT = /^\/(?:c\/)?([^/]+)(?:\/(?:view|v)\/([^/]+)|\/(?:record|r)\/([^/]+))?$/
const DATABASE_NESTED_RECORD =
  /^\/(?:c\/)?([^/]+)\/(?:view|v)\/([^/]+)\/(?:record|r)\/([^/]+)$/
const SESSION_APP = /^\/agents\/([^/]+)(?:\/(chat|debug|trajectory))?$/
const SESSION_WORKBENCH = /^\/agents\/([^/]+)\/w(\/.+)$/
const WORKBENCH_APP = /^\/w\/([^/]+)(\/.+)?$/
const CHANNEL_APP = /^\/channels\/([^/]+)$/

function parseWorkbenchContentSuffix(suffix: string): WorkbenchContentRoute | undefined {
  const rest = normalizePath(suffix)
  if (!rest || rest === '/') return undefined
  const nested = rest.match(DATABASE_NESTED_RECORD)
  if (nested?.[1] && nested[2] && nested[3]) {
    return {
      collection: decodeCollectionSeg(nested[1]),
      viewId: decodeURIComponent(nested[2]),
      recordId: decodeURIComponent(nested[3]),
    }
  }
  const flat = rest.match(DATABASE_FLAT)
  if (!flat?.[1]) return undefined
  const collection = decodeCollectionSeg(flat[1])
  const viewId = flat[2] ? decodeURIComponent(flat[2]) : undefined
  const recordId = flat[3] ? decodeURIComponent(flat[3]) : undefined
  return {
    collection,
    ...(viewId ? { viewId } : {}),
    ...(recordId ? { recordId } : {}),
  }
}

function buildWorkbenchContentSuffix(content?: WorkbenchContentRoute): string {
  if (!content?.collection || content.collection === '/') return ''
  const col = encodeCollectionSeg(content.collection)
  if (!col) return ''
  if (content.recordId && content.viewId) {
    return `/${col}/view/${encodeURIComponent(content.viewId)}/record/${encodeURIComponent(content.recordId)}`
  }
  if (content.recordId) {
    return `/${col}/record/${encodeURIComponent(content.recordId)}`
  }
  if (content.viewId) {
    return `/${col}/view/${encodeURIComponent(content.viewId)}`
  }
  return `/${col}`
}

export function workbenchAppPath(workbenchId: string, content?: WorkbenchContentRoute) {
  const safeId = encodeURIComponent(workbenchId || 'default')
  return `/w/${safeId}${buildWorkbenchContentSuffix(content)}`
}

export function sessionWorkbenchPath(agentId: string, content?: WorkbenchContentRoute) {
  const base = `/agents/${encodeURIComponent(agentId)}`
  const suffix = buildWorkbenchContentSuffix(content)
  return suffix ? `${base}/w${suffix}` : base
}

export function parseDbPathToWorkbenchContent(dbPath?: string): WorkbenchContentRoute | undefined {
  if (!dbPath) return undefined
  const normalized = normalizePath(dbPath.split('?')[0] || '')
  if (!normalized || normalized === '/' || normalized === '/database') return undefined
  const rest = normalized.startsWith('/database/') ? normalized.slice('/database'.length) : normalized
  return parseWorkbenchContentSuffix(rest)
}

export function buildDbPathFromWorkbenchContent(content?: WorkbenchContentRoute): string {
  const suffix = buildWorkbenchContentSuffix(content)
  return suffix ? `/database${suffix}` : '/database'
}

export function isWorkbenchAppPath(pathname: string) {
  const path = normalizePath(pathname)
  return WORKBENCH_APP.test(path) || SESSION_WORKBENCH.test(path)
}

export function sessionAppPath(agentId: string, view: RouteView = 'chat') {
  const base = `/agents/${encodeURIComponent(agentId)}`
  return view === 'debug' ? `${base}/debug` : base
}

export function channelAppPath(channelId: string) {
  return `/channels/${encodeURIComponent(channelId)}`
}

export function isSessionAppPath(pathname: string) {
  const path = normalizePath(pathname)
  return SESSION_APP.test(path) || SESSION_WORKBENCH.test(path)
}

export function isChannelAppPath(pathname: string) {
  return CHANNEL_APP.test(normalizePath(pathname))
}

function parseWorkbenchApp(path: string): Extract<AppRoute, { kind: 'workbench' }> | null {
  const match = path.match(WORKBENCH_APP)
  if (!match?.[1]) return null
  const workbenchId = decodeURIComponent(match[1])
  const content = match[2] ? parseWorkbenchContentSuffix(match[2]) : undefined
  return {
    kind: 'workbench',
    workbenchId,
    ...(content ? { content } : {}),
  }
}

function parseChannelApp(path: string): Extract<AppRoute, { kind: 'channel' }> | null {
  const match = path.match(CHANNEL_APP)
  if (!match?.[1]) return null
  return {
    kind: 'channel',
    channelId: decodeURIComponent(match[1]),
  }
}

function parseSessionApp(path: string): Extract<AppRoute, { kind: 'session' }> | null {
  const wbMatch = path.match(SESSION_WORKBENCH)
  if (wbMatch?.[1]) {
    const content = parseWorkbenchContentSuffix(wbMatch[2] || '')
    return {
      kind: 'session',
      agentId: decodeURIComponent(wbMatch[1]),
      view: 'chat',
      ...(content ? { workbenchContent: content } : {}),
    }
  }
  const match = path.match(SESSION_APP)
  if (!match?.[1]) return null
  const segment = match[2]
  return {
    kind: 'session',
    agentId: decodeURIComponent(match[1]),
    view: segment === 'debug' || segment === 'trajectory' ? 'debug' : 'chat',
  }
}

export function encodeCollectionSeg(path: string) {
  return encodeURIComponent(normalizeCollectionKey(path).replace(/^\//, ''))
}

export function decodeCollectionSeg(seg: string) {
  const raw = decodeURIComponent(seg).trim()
  if (!raw || raw === '/') return '/'
  return raw.startsWith('/') ? raw.replace(/\/+$/, '') || '/' : `/${raw.replace(/\/+$/, '')}`
}

export function normalizeCollectionKey(path: string) {
  const raw = String(path || '/').trim() || '/'
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`
  if (withSlash === '/') return '/'
  return withSlash.replace(/\/+$/, '') || '/'
}

export function isLegacyDatabasePath(pathname: string, modulePath = '/database') {
  const path = normalizePath(pathname)
  const base = normalizePath(modulePath)
  if (path === base || !path.startsWith(`${base}/`)) return false
  const rest = path.slice(base.length)
  return /^\/c\//.test(rest) || /\/(?:v|r)\//.test(rest)
}

export function parseDatabaseRest(pathname: string, module: AppModule): AppRoute | null {
  const base = normalizePath(module.path)
  const path = normalizePath(pathname)
  if (path === base) return null
  if (!path.startsWith(`${base}/`)) return null
  const rest = path.slice(base.length)
  const nested = rest.match(DATABASE_NESTED_RECORD)
  if (nested?.[1] && nested[2] && nested[3]) {
    return {
      kind: 'record',
      moduleId: module.id,
      path: base,
      collection: decodeCollectionSeg(nested[1]),
      viewId: decodeURIComponent(nested[2]),
      recordId: decodeURIComponent(nested[3]),
    }
  }
  const match = rest.match(DATABASE_FLAT)
  if (!match?.[1]) return { kind: 'module', moduleId: module.id, path: base }
  const collection = decodeCollectionSeg(match[1])
  const viewId = match[2] ? decodeURIComponent(match[2]) : undefined
  const recordId = match[3] ? decodeURIComponent(match[3]) : undefined
  if (recordId) {
    return { kind: 'record', moduleId: module.id, path: base, collection, recordId }
  }
  return { kind: 'collection-view', moduleId: module.id, path: base, collection, viewId }
}

export function parseAppPath(pathname: string, plugins: AppModule[] = []): AppRoute {
  const path = normalizePath(pathname)
  if (path === '/login') return { kind: 'auth', mode: 'login' }
  if (path === '/register' || path === '/signup') return { kind: 'auth', mode: 'register' }
  const workbench = parseWorkbenchApp(path)
  if (workbench) return workbench
  const session = parseSessionApp(path)
  if (session) return session
  const channel = parseChannelApp(path)
  if (channel) return channel
  const hit = matchRegisteredModule(path, plugins)
  if (hit) {
    const nested = parseDatabaseRest(path, hit)
    if (nested) return nested
    return { kind: 'module', moduleId: hit.id, path: hit.path }
  }
  if (path === '/' || path === '/home') return { kind: 'home' }
  const share = path.match(/^\/share\/([^/]+)(?:\/r\/([^/]+))?$/)
  if (share?.[1]) {
    return {
      kind: 'share',
      token: decodeURIComponent(share[1]),
      ...(share[2] ? { recordId: decodeURIComponent(share[2]) } : {}),
    }
  }
  return { kind: 'home' }
}

export function isKnownAppPath(pathname: string, plugins: AppModule[] = []): boolean {
  const path = normalizePath(pathname)
  if (path === '/' || path === '/home' || path === '/login' || path === '/register' || path === '/signup') return true
  if (/^\/share\/[^/]+(?:\/r\/[^/]+)?$/.test(path)) return true
  if (matchRegisteredModule(path, plugins)) return true
  return isWorkbenchAppPath(path) || isSessionAppPath(path) || isChannelAppPath(path)
}

export function buildAppPath(route: AppRoute): string {
  if (route.kind === 'home') return '/'
  if (route.kind === 'auth') return route.mode === 'register' ? '/register' : '/login'
  if (route.kind === 'workbench') return workbenchAppPath(route.workbenchId, route.content)
  if (route.kind === 'channel') return channelAppPath(route.channelId)
  if (route.kind === 'share') {
    const base = `/share/${encodeURIComponent(route.token)}`
    return route.recordId ? `${base}/r/${encodeURIComponent(route.recordId)}` : base
  }
  if (route.kind === 'module') return route.path || `/${route.moduleId}`
  if (route.kind === 'collection-view' || route.kind === 'record') {
    const base = route.path || `/${route.moduleId}`
    const next = `${normalizePath(base)}/${encodeCollectionSeg(route.collection)}`
    if (route.kind === 'record') {
      const rec = `${next}/record/${encodeURIComponent(route.recordId)}`
      if (route.viewId) return `${next}/view/${encodeURIComponent(route.viewId)}/record/${encodeURIComponent(route.recordId)}`
      return rec
    }
    if (route.viewId) return `${next}/view/${encodeURIComponent(route.viewId)}`
    return next
  }
  if (route.workbenchContent) {
    return sessionWorkbenchPath(route.agentId, route.workbenchContent)
  }
  return sessionAppPath(route.agentId, route.view)
}

export function routeFromState(agentId: string | null, view: RouteView): AppRoute {
  if (!agentId) return { kind: 'home' }
  return { kind: 'session', agentId, view }
}

export function normalizePath(pathname: string) {
  if (!pathname || pathname === '/') return '/'
  return pathname.replace(/\/+$/, '') || '/'
}
