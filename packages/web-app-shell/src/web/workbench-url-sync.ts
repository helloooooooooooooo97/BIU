import {
  parseAppPath,
  parseDbPathToWorkbenchContent,
  sessionWorkbenchPath,
  workbenchAppPath,
  type WorkbenchContentRoute,
} from '@biu/web-session-view'
import { slotTabId } from './inspector-panels.ts'
import {
  DEFAULT_CUSTOM_WORKBENCH_ID,
  getWorkbenchState,
  type InspectorFollowMode,
} from './workbench-store.ts'

/**
 * 仅当当前 URL 确实停留在独立工作台路由（/w/...）且工作台处于 independent 模式时，
 * 切换右侧代理才保留当前工作台 URL；在频道路由（/channels/...）或普通代理路由（/agents/...）下必须正常切换 URL。
 */
export function shouldKeepWorkbenchUrl(
  pathname: string,
  mode: InspectorFollowMode = getWorkbenchState().mode,
): boolean {
  return mode === 'independent' && parseAppPath(pathname).kind === 'workbench'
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
  | { kind: 'noop'; syncedPath?: string }
  | {
      kind: 'switch-workbench'
      workbenchId: string
      pendingContent?: WorkbenchContentRoute
      suppressUrlSync: boolean
      syncedPath: string
    }
  | {
      kind: 'switch-to-follow'
      pendingContent?: WorkbenchContentRoute
      suppressUrlSync: boolean
      syncedPath: string
    }
  | {
      kind: 'open-content'
      content: WorkbenchContentRoute
      suppressUrlSync: boolean
      syncedPath: string
    }
  | {
      kind: 'reset-to-catalog'
      suppressUrlSync: boolean
      syncedPath: string
    }
  | {
      kind: 'open-directory'
      suppressUrlSync: boolean
      syncedPath: string
    }

interface UrlToWorkbenchInput {
  pathname: string
  lastSyncedUrl: string | null
  didInit: boolean
  inspectorMode: InspectorFollowMode
  activeWorkbenchId: string
  knownWorkbenchIds: readonly string[]
  currentAgentId: string | null
  activeTabId: string
}

/**
 * 纯函数决策：URL 变更（深链进入 / 浏览器前进后退 / 侧栏 Link 点击）应如何驱动工作台状态。
 * 将防环与分支规则收敛为单一确定性状态机，彻底隔离 React effect 时序干扰。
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
      }
    }
    if (route.content?.collection === WORKBENCH_HOME_COLLECTION) {
      if (input.activeTabId && slotTabId(input.activeTabId) !== 'catalog') {
        return {
          kind: 'reset-to-catalog',
          suppressUrlSync,
          syncedPath: normalized,
        }
      }
      return { kind: 'noop', syncedPath: normalized }
    }
    if (route.content?.collection === WORKBENCH_DIRECTORY_COLLECTION) {
      if (input.activeTabId && slotTabId(input.activeTabId) === 'directory') {
        return { kind: 'noop', syncedPath: normalized }
      }
      return {
        kind: 'open-directory',
        suppressUrlSync,
        syncedPath: normalized,
      }
    }
    if (route.content) {
      return {
        kind: 'open-content',
        content: route.content,
        suppressUrlSync,
        syncedPath: normalized,
      }
    }
    if (input.didInit && slotTabId(input.activeTabId) !== 'catalog') {
      return {
        kind: 'reset-to-catalog',
        suppressUrlSync,
        syncedPath: normalized,
      }
    }
    return { kind: 'noop', syncedPath: normalized }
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
        }
      }
      if (route.workbenchContent.collection === WORKBENCH_HOME_COLLECTION) {
        if (input.activeTabId && slotTabId(input.activeTabId) !== 'catalog') {
          return {
            kind: 'reset-to-catalog',
            suppressUrlSync: true,
            syncedPath: normalized,
          }
        }
        return { kind: 'noop', syncedPath: normalized }
      }
      if (route.workbenchContent.collection === WORKBENCH_DIRECTORY_COLLECTION) {
        if (input.activeTabId && slotTabId(input.activeTabId) === 'directory') {
          return { kind: 'noop', syncedPath: normalized }
        }
        return {
          kind: 'open-directory',
          suppressUrlSync: true,
          syncedPath: normalized,
        }
      }
      return {
        kind: 'open-content',
        content: route.workbenchContent,
        suppressUrlSync: true,
        syncedPath: normalized,
      }
    }
    // 仅当停留在同一代理下从 /agents/:id/w/... 后退回 /agents/:id 时，才重置当前标签回首页；
    // 切换不同代理（route.agentId !== currentAgentId）时绝不误改上一个代理的激活标签。
    const sameSession = !input.currentAgentId || route.agentId === input.currentAgentId
    if (
      input.didInit &&
      sameSession &&
      input.inspectorMode === 'follow' &&
      slotTabId(input.activeTabId) !== 'catalog'
    ) {
      return {
        kind: 'reset-to-catalog',
        suppressUrlSync: true,
        syncedPath: normalized,
      }
    }
    return { kind: 'noop', syncedPath: normalized }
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
  locationPathname?: string
  locationSearch?: string
  inspectorMode: InspectorFollowMode
  activeWorkbenchId: string
  agentId: string | null
  tab: string
  content?: WorkbenchContentRoute
  lastWorkbenchKey: string
}

/**
 * 纯函数决策：工作台状态变更（切换模式/工作台/标签页/表记录）是否应同步到 URL。
 * 强制单向保护：
 * - auth/share 路由永不接管；
 * - 跟随模式下当 URL 正在切往另一个代理（curRoute.agentId !== agentId）时绝不回顶旧 agentId；
 * - 频道路由 /channels/:id 仅在用户主动操作工作台后才接管。
 */
export function resolveWorkbenchToUrlAction(input: WorkbenchToUrlInput): WorkbenchToUrlAction {
  if (!input.open || !input.locationPathname) return { kind: 'noop' }
  if (input.hydrating || input.urlHydrating) return { kind: 'noop' }

  const curPath = normalizeSyncPath(input.locationPathname)
  const curRoute = parseAppPath(curPath)
  if (curRoute.kind === 'auth' || curRoute.kind === 'share') return { kind: 'noop' }

  if (
    input.inspectorMode === 'follow' &&
    curRoute.kind === 'session' &&
    curRoute.agentId !== input.agentId
  ) {
    return { kind: 'noop' }
  }

  const nextWorkbenchKey = buildWorkbenchSyncKey({
    inspectorMode: input.inspectorMode,
    activeWorkbenchId: input.activeWorkbenchId,
    agentId: input.agentId,
    tab: input.tab,
    content: input.content,
  })
  const wbActuallyChanged = input.lastWorkbenchKey !== '' && input.lastWorkbenchKey !== nextWorkbenchKey

  if (curRoute.kind === 'channel' && !wbActuallyChanged) {
    return { kind: 'noop', nextWorkbenchKey }
  }

  let nextPath = ''
  if (input.inspectorMode === 'independent') {
    nextPath = workbenchAppPath(input.activeWorkbenchId || DEFAULT_CUSTOM_WORKBENCH_ID, input.content)
  } else if (input.agentId) {
    nextPath = sessionWorkbenchPath(input.agentId, input.content)
  } else {
    return { kind: 'noop', nextWorkbenchKey }
  }

  if (!nextPath || nextPath === curPath) {
    return { kind: 'noop', nextWorkbenchKey, syncedPath: nextPath || curPath }
  }

  const keepTrajectory =
    curRoute.kind === 'session' &&
    (!input.content || input.content.collection === WORKBENCH_HOME_COLLECTION) &&
    Boolean(input.locationSearch && input.locationSearch.includes('view=trajectory'))
  const nextUrl = keepTrajectory ? `${nextPath}${input.locationSearch}` : nextPath
  const shouldReplace =
    curRoute.kind === 'home' ||
    !wbActuallyChanged ||
    (curRoute.kind === 'workbench' &&
      curRoute.workbenchId !== (input.activeWorkbenchId || DEFAULT_CUSTOM_WORKBENCH_ID))

  return {
    kind: 'navigate',
    path: nextPath,
    url: nextUrl,
    replace: shouldReplace,
    nextWorkbenchKey,
  }
}
