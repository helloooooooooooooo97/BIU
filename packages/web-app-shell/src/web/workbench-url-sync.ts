import {
  parseAppPath,
  parseDbPathToWorkbenchContent,
  sessionAppPath,
  type WorkbenchContentRoute,
} from '@biu/web-session-view'
import { slotTabId } from './inspector-panels.ts'
import { parseDirectWorkbenchReveal } from './shell-route-utils.ts'
import {
  DEFAULT_CUSTOM_WORKBENCH_ID,
  type InspectorFollowMode,
} from './workbench-store.ts'

/**
 * 主 URL pathname 永远归聊天/频道所有（/agents/:id、/channels/:id）；
 * 右侧工作台为辅助状态，不再锁死或拦截左侧栏切换代理/频道时的 URL 跳转。
 */
export function shouldKeepWorkbenchUrl(
  _pathname?: string,
  _mode?: InspectorFollowMode,
): boolean {
  return false
}

function normalizeSyncPath(pathname: string): string {
  return pathname.replace(/\/+$/, '') || '/'
}

export const WORKBENCH_HOME_COLLECTION = '/home'
export const WORKBENCH_DIRECTORY_COLLECTION = '/directory'

export function resolveWorkbenchTabContent(
  tabId: string,
  dbPath: string | undefined,
  catalogTabId: string,
  directoryTabId = 'directory',
): WorkbenchContentRoute | undefined {
  if (!tabId || slotTabId(tabId) === catalogTabId) return { collection: WORKBENCH_HOME_COLLECTION }
  if (slotTabId(tabId) === directoryTabId) return { collection: WORKBENCH_DIRECTORY_COLLECTION }
  if (dbPath) {
    const parsed = parseDbPathToWorkbenchContent(dbPath)
    if (parsed) return parsed
  }
  const base = slotTabId(tabId)
  if (base.startsWith('database:')) {
    const col = base.slice('database:'.length)
    if (col && col !== '/') return { collection: col }
  }
  return undefined
}

export function buildWorkbenchSyncKey(params: {
  inspectorMode: InspectorFollowMode
  activeWorkbenchId: string
  agentId: string | null
  tab: string
  content?: WorkbenchContentRoute
}): string {
  const contentKey = params.content
    ? `${params.content.collection}|${params.content.viewId ?? ''}|${params.content.recordId ?? ''}`
    : ''
  return `${params.inspectorMode}|${params.activeWorkbenchId}|${params.agentId ?? ''}|${params.tab}|${contentKey}`
}

type UrlToWorkbenchIntent =
  | { kind: 'noop'; syncedPath?: string; openWorkbench?: boolean }
  | {
      kind: 'switch-workbench'
      workbenchId: string
      pendingContent?: WorkbenchContentRoute
      suppressUrlSync: boolean
      syncedPath: string
      openWorkbench: true
    }
  | {
      kind: 'switch-to-follow'
      pendingContent?: WorkbenchContentRoute
      suppressUrlSync: boolean
      syncedPath: string
      openWorkbench: true
    }
  | {
      kind: 'open-content'
      content: WorkbenchContentRoute
      suppressUrlSync: boolean
      syncedPath: string
      openWorkbench: true
    }
  | {
      kind: 'reset-to-catalog'
      suppressUrlSync: boolean
      syncedPath: string
      openWorkbench: true
    }
  | {
      kind: 'open-directory'
      suppressUrlSync: boolean
      syncedPath: string
      openWorkbench: true
    }

interface UrlToWorkbenchInput {
  pathname: string
  lastSyncedUrl: string | null
  didInit: boolean
  inspectorMode: InspectorFollowMode
  activeWorkbenchId: string
  knownWorkbenchIds: readonly string[]
  knownCollections?: readonly string[]
  currentAgentId: string | null
  activeTabId: string
}

/**
 * 纯函数决策：历史/直达 URL（/w/...、/agents/:id/w/...、/database/...、/pages/<id> 等）
 * 应如何展开并定位右侧工作台。
 * 普通主路由（/agents/:id、/channels/:id、/）不再反向重置工作台标签。
 */
export function resolveUrlToWorkbenchIntent(input: UrlToWorkbenchInput): UrlToWorkbenchIntent {
  if (!input.pathname) return { kind: 'noop' }
  const normalized = normalizeSyncPath(input.pathname)
  if (normalized === input.lastSyncedUrl) return { kind: 'noop' }

  const route = parseAppPath(normalized)
  if (route.kind === 'workbench') {
    const exists = input.knownWorkbenchIds.includes(route.workbenchId)
    const targetWbId = exists ? route.workbenchId : DEFAULT_CUSTOM_WORKBENCH_ID
    const switchingWorkbench =
      input.inspectorMode !== 'independent' || input.activeWorkbenchId !== targetWbId
    const suppressUrlSync = exists && !switchingWorkbench
    if (switchingWorkbench) {
      return {
        kind: 'switch-workbench',
        workbenchId: targetWbId,
        ...(route.content ? { pendingContent: route.content } : {}),
        suppressUrlSync,
        syncedPath: normalized,
        openWorkbench: true,
      }
    }
    if (route.content?.collection === WORKBENCH_HOME_COLLECTION) {
      if (input.activeTabId && slotTabId(input.activeTabId) !== 'catalog') {
        return {
          kind: 'reset-to-catalog',
          suppressUrlSync,
          syncedPath: normalized,
          openWorkbench: true,
        }
      }
      return { kind: 'noop', syncedPath: normalized, openWorkbench: true }
    }
    if (route.content?.collection === WORKBENCH_DIRECTORY_COLLECTION) {
      if (input.activeTabId && slotTabId(input.activeTabId) === 'directory') {
        return { kind: 'noop', syncedPath: normalized, openWorkbench: true }
      }
      return {
        kind: 'open-directory',
        suppressUrlSync,
        syncedPath: normalized,
        openWorkbench: true,
      }
    }
    if (route.content) {
      return {
        kind: 'open-content',
        content: route.content,
        suppressUrlSync,
        syncedPath: normalized,
        openWorkbench: true,
      }
    }
    if (input.didInit && slotTabId(input.activeTabId) !== 'catalog') {
      return {
        kind: 'reset-to-catalog',
        suppressUrlSync,
        syncedPath: normalized,
        openWorkbench: true,
      }
    }
    return { kind: 'noop', syncedPath: normalized, openWorkbench: true }
  }

  if (route.kind === 'session') {
    if (route.workbenchContent) {
      const switchingMode = input.inspectorMode !== 'follow'
      if (switchingMode) {
        return {
          kind: 'switch-to-follow',
          pendingContent: route.workbenchContent,
          suppressUrlSync: false,
          syncedPath: normalized,
          openWorkbench: true,
        }
      }
      if (route.workbenchContent.collection === WORKBENCH_HOME_COLLECTION) {
        if (input.activeTabId && slotTabId(input.activeTabId) !== 'catalog') {
          return {
            kind: 'reset-to-catalog',
            suppressUrlSync: true,
            syncedPath: normalized,
            openWorkbench: true,
          }
        }
        return { kind: 'noop', syncedPath: normalized, openWorkbench: true }
      }
      if (route.workbenchContent.collection === WORKBENCH_DIRECTORY_COLLECTION) {
        if (input.activeTabId && slotTabId(input.activeTabId) === 'directory') {
          return { kind: 'noop', syncedPath: normalized, openWorkbench: true }
        }
        return {
          kind: 'open-directory',
          suppressUrlSync: true,
          syncedPath: normalized,
          openWorkbench: true,
        }
      }
      return {
        kind: 'open-content',
        content: route.workbenchContent,
        suppressUrlSync: true,
        syncedPath: normalized,
        openWorkbench: true,
      }
    }
    return { kind: 'noop', syncedPath: normalized }
  }

  const directReveal = parseDirectWorkbenchReveal(normalized, input.knownCollections)
  if (directReveal) {
    return {
      kind: 'open-content',
      content: {
        collection: directReveal.collection,
        ...(directReveal.viewId ? { viewId: directReveal.viewId } : {}),
        ...(directReveal.recordId ? { recordId: directReveal.recordId } : {}),
      },
      suppressUrlSync: true,
      syncedPath: normalized,
      openWorkbench: true,
    }
  }

  return { kind: 'noop' }
}

type WorkbenchToUrlAction =
  | { kind: 'noop'; nextWorkbenchKey?: string; syncedPath?: string }
  | { kind: 'navigate'; path: string; url: string; replace: boolean; nextWorkbenchKey: string }

interface WorkbenchToUrlInput {
  open: boolean
  hydrating: boolean
  urlHydrating: boolean
  hasPendingUrlContent?: boolean
  locationPathname?: string
  locationSearch?: string
  primaryChatPathname?: string | null
  knownCollections?: readonly string[]
  inspectorMode: InspectorFollowMode
  activeWorkbenchId: string
  agentId: string | null
  tab: string
  content?: WorkbenchContentRoute
  lastWorkbenchKey: string
}

/**
 * 纯函数决策：工作台状态不再劫持浏览器主 URL pathname。
 * - 主聊天/频道/首页/登录/分享路由一律保持原样（noop）；
 * - 仅当当前位于历史直达工作台/数据路径（/w/...、/agents/:id/w/...、/database/...、/pages/<id> 等）
 *   且工作台已消费完该直达目标后，平滑 replace 规范化回主聊天/频道 pathname。
 */
export function resolveWorkbenchToUrlAction(input: WorkbenchToUrlInput): WorkbenchToUrlAction {
  if (!input.locationPathname) return { kind: 'noop' }
  if (input.hydrating || input.urlHydrating || input.hasPendingUrlContent) return { kind: 'noop' }

  const curPath = normalizeSyncPath(input.locationPathname)
  const curRoute = parseAppPath(curPath)
  const nextWorkbenchKey = buildWorkbenchSyncKey({
    inspectorMode: input.inspectorMode,
    activeWorkbenchId: input.activeWorkbenchId,
    agentId: input.agentId,
    tab: input.tab,
    content: input.content,
  })

  if (curRoute.kind === 'auth' || curRoute.kind === 'share' || curRoute.kind === 'channel') {
    return { kind: 'noop', nextWorkbenchKey }
  }
  if (curPath === '/' || curPath === '/home') {
    return { kind: 'noop', nextWorkbenchKey }
  }

  if (curRoute.kind === 'session') {
    if (!curRoute.workbenchContent) {
      return { kind: 'noop', nextWorkbenchKey, syncedPath: curPath }
    }
    const nextPath = sessionAppPath(curRoute.agentId)
    const nextUrl = input.locationSearch ? `${nextPath}${input.locationSearch}` : nextPath
    return {
      kind: 'navigate',
      path: nextPath,
      url: nextUrl,
      replace: true,
      nextWorkbenchKey,
    }
  }

  const isLegacyWorkbench = curRoute.kind === 'workbench'
  const isDirectDataLink = !isLegacyWorkbench && Boolean(parseDirectWorkbenchReveal(curPath, input.knownCollections))
  if (!isLegacyWorkbench && !isDirectDataLink) {
    return { kind: 'noop', nextWorkbenchKey }
  }

  const preferred = input.primaryChatPathname ? normalizeSyncPath(input.primaryChatPathname) : null
  const fallback = input.agentId ? sessionAppPath(input.agentId) : null
  const targetPath = preferred && preferred !== '/' ? preferred : fallback
  if (!targetPath) {
    if (!input.open && isLegacyWorkbench) {
      return {
        kind: 'navigate',
        path: '/',
        url: '/',
        replace: true,
        nextWorkbenchKey,
      }
    }
    return { kind: 'noop', nextWorkbenchKey }
  }

  return {
    kind: 'navigate',
    path: targetPath,
    url: targetPath,
    replace: true,
    nextWorkbenchKey,
  }
}
