import { useCallback, useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react'
import type { NavigateFunction } from 'react-router-dom'
import { useT } from '@biu/public-i18n/react'
import { emitAppEvent, onAppEvent, onAppEvents } from '@biu/web-client/app-events'
import './locales/index.ts'
import { bindHotkeys } from '@biu/biu-ui/hotkeys'
import { hydrateWorkspaceProfile } from '@biu/web-client/workspace-profile'
import { installGlobalWorkspaceTransport, syncWorkspaceEndpoint } from '@biu/web-client/workspace-transport'
import {
  parseAppPath,
  sessionAppPath,
  sessionWorkbenchPath,
  useSessionViewValue,
  workbenchAppPath,
  type AppRoute,
  type SessionViewService,
} from '@biu/web-session-view'
import type { ProjectViewService } from '@biu/web-slots/project-view'
import {
  closeChatOverlay,
  getChatOverlay,
  isAgentPagePath,
  isChatPagePath,
  openOverlayComposer,
  requestComposerFocus,
} from './chat-overlay.ts'
import { hydratePagePrefs } from './data-bridge.ts'
import { parseLegacyDatabaseReveal } from './shell-route-utils.ts'
import { hydrateTheme } from './theme.ts'
import { getWorkbenchState } from './workbench-store.ts'

export type ActiveChatTarget = { kind: 'session'; id?: string } | { kind: 'channel'; id: string }

export function useShellChatTarget({
  appRoute,
  sessionId,
  firstSessionId,
  locationSearch,
  sessionSource,
  sessionView,
  navigate,
  applyChatCollapsed,
}: {
  appRoute: AppRoute
  sessionId: string | null
  firstSessionId: string
  locationSearch: string
  sessionSource: SessionViewService | ReturnType<typeof import('@biu/web-session-view').bindSessionView>
  sessionView: SessionViewService
  navigate: NavigateFunction
  applyChatCollapsed: (next: boolean) => void
}) {
  // 聊天/频道副舞台状态与主 URL 解耦：工作台 URL (/w/...) 切换时不打断右侧当前会话或频道
  const [activeChatTarget, setActiveChatTarget] = useState<ActiveChatTarget>(() =>
    appRoute.kind === 'channel'
      ? { kind: 'channel', id: appRoute.channelId }
      : appRoute.kind === 'session'
        ? { kind: 'session', id: appRoute.sessionId }
        : { kind: 'session' },
  )
  const routeChannelKey = appRoute.kind === 'channel' ? appRoute.channelId : ''
  const routeSessionKey = appRoute.kind === 'session' ? appRoute.sessionId : ''
  useEffect(() => {
    if (appRoute.kind === 'channel') {
      setActiveChatTarget({ kind: 'channel', id: appRoute.channelId })
      applyChatCollapsed(false)
    } else if (appRoute.kind === 'session') {
      setActiveChatTarget({ kind: 'session', id: appRoute.sessionId })
    }
  }, [appRoute.kind, routeChannelKey, routeSessionKey, applyChatCollapsed])

  const routeSessionId =
    appRoute.kind === 'session'
      ? appRoute.sessionId
      : activeChatTarget.kind === 'session'
        ? (activeChatTarget.id ?? sessionId)
        : null
  const routeChannelId =
    appRoute.kind === 'channel'
      ? appRoute.channelId
      : activeChatTarget.kind === 'channel'
        ? activeChatTarget.id
        : null

  const agentHref = sessionId ? sessionAppPath(sessionId) : '/'
  const targetAgentHref = sessionId ? sessionAppPath(sessionId) : firstSessionId ? sessionAppPath(firstSessionId) : '/'

  const activeAgentView: 'chat' | 'trajectory' = useMemo(() => {
    const raw = new URLSearchParams(locationSearch).get('view')
    return raw === 'trajectory' ? raw : 'chat'
  }, [locationSearch])

  const t = useT('shell')
  const currentAgentSession = useSessionViewValue(sessionSource, (state) =>
    activeAgentView !== 'chat' && state.sessionId
      ? state.sessions.find((item) => item.id === state.sessionId) ?? null
      : null,
  )
  const currentAgentTitle = currentAgentSession?.title?.trim() || t('shell.defaultAgentTitle')
  const closeAgentSubView = useCallback(() => {
    sessionView.clearInspectCall()
    const targetId = routeSessionId || sessionId
    navigate(targetId ? sessionAppPath(targetId) : '/')
  }, [navigate, routeSessionId, sessionId, sessionView])

  return {
    setActiveChatTarget,
    routeSessionId,
    routeChannelId,
    agentHref,
    targetAgentHref,
    activeAgentView,
    currentAgentSession,
    currentAgentTitle,
    closeAgentSubView,
  }
}

export function useShellBootstrap() {
  useEffect(() => {
    installGlobalWorkspaceTransport()
    void syncWorkspaceEndpoint()
    return onAppEvents(['biu:account-token', 'biu:workspace-profile'], () => {
      void syncWorkspaceEndpoint()
    })
  }, [])

  useEffect(() => {
    void hydrateWorkspaceProfile()
    const onLibrary = (event: Event) => {
      const detail = (event as CustomEvent<{ scope?: string; path?: string } | undefined>).detail
      if (detail && typeof detail === 'object') {
        if (detail.scope && detail.scope !== 'records') return
        const path = typeof detail.path === 'string' ? detail.path.trim() : ''
        if (path && path !== '/workspace-members' && !path.startsWith('/workspace-members/')) return
      }
      void hydrateWorkspaceProfile()
    }
    const offLibrary = onAppEvent('fsdb:change', (_detail, event) => onLibrary(event))
    const offWorkspaceSwitch = onAppEvent('biu:workspace-switch', () => {
      void hydrateWorkspaceProfile()
      void hydrateTheme()
      void hydratePagePrefs()
      emitAppEvent('fsdb:change', undefined)
    })
    void hydrateTheme()
    void hydratePagePrefs()
    return () => {
      offLibrary()
      offWorkspaceSwitch()
    }
  }, [])
}

export function useShellSearchState() {
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchFocusSeq, setSearchFocusSeq] = useState(0)
  const openSearch = useCallback(() => {
    setSearchOpen(true)
    setSearchFocusSeq((seq) => seq + 1)
  }, [])
  const closeSearch = useCallback(() => {
    setSearchOpen(false)
  }, [])

  useEffect(() => {
    const triggerSearch = (event: KeyboardEvent) => {
      event.preventDefault()
      event.stopPropagation()
      openSearch()
    }
    return bindHotkeys(
      window,
      {
        'Mod+Shift+f': triggerSearch,
        'Mod+f': (event) => {
          const target = event.target
          if (target instanceof Element && target.closest('.page-editor')) return
          triggerSearch(event)
        },
      },
      { capture: true, ignoreRepeat: false },
    )
  }, [openSearch])

  return { searchOpen, searchFocusSeq, openSearch, closeSearch }
}

export function useShellEventBridges({
  activeModule,
  activeAgentView,
  routeChannelId,
  routeSessionId,
  sessionId,
  focusCallId,
  project,
  targetAgentHref,
  locationPathname,
  locationSearch,
  navigate,
  sessionView,
  projectView,
  applyChatCollapsed,
  setActiveChatTarget,
}: {
  activeModule: string
  activeAgentView: 'chat' | 'trajectory'
  routeChannelId: string | null
  routeSessionId: string | null
  sessionId: string | null
  focusCallId: string | null | undefined
  project: Parameters<ProjectViewService['attachSession']>[1]
  targetAgentHref: string
  locationPathname: string
  locationSearch: string
  navigate: NavigateFunction
  sessionView: SessionViewService
  projectView: ProjectViewService
  applyChatCollapsed: (next: boolean) => void
  setActiveChatTarget: Dispatch<SetStateAction<ActiveChatTarget>>
}) {
  // 切入 Agent 原地轨迹视图时按需拉取轨迹事件
  useEffect(() => {
    if (activeModule !== 'agent' || routeChannelId || activeAgentView !== 'trajectory') return
    void sessionView.ensureTrajectory()
  }, [activeAgentView, activeModule, routeChannelId, sessionId, sessionView])

  // 工具检查：在当前 Agent 主区原地切入轨迹视图
  useEffect(() => {
    if (!focusCallId) return
    const targetId = routeSessionId || sessionId
    if (!targetId) return
    void sessionView.ensureTrajectory()
    const targetUrl = `${sessionAppPath(targetId)}?view=trajectory`
    if (`${locationPathname}${locationSearch}` !== targetUrl) {
      navigate(targetUrl)
    }
  }, [focusCallId, locationPathname, locationSearch, navigate, routeSessionId, sessionId, sessionView])

  // 按 ⌘L 或从右侧/消息附带引用（biu:pick-attached）时，将主区切到代理会话并展开聊天框
  useEffect(() => {
    const switchToAgent = () => {
      if (getChatOverlay()) closeChatOverlay()
      applyChatCollapsed(false)
      if (!isAgentPagePath(locationPathname)) {
        navigate(targetAgentHref)
      }
      requestComposerFocus()
    }
    const offHotkey = bindHotkeys(
      window,
      {
        'Mod+l': (event) => {
          event.preventDefault()
          switchToAgent()
        },
      },
      { ignoreRepeat: false },
    )
    const onPickAttached = () => {
      applyChatCollapsed(false)
      if (!isAgentPagePath(locationPathname)) {
        if (getChatOverlay()) closeChatOverlay()
        navigate(targetAgentHref)
        requestComposerFocus()
      }
    }
    const onComposerFocus = () => {
      applyChatCollapsed(false)
    }
    const offApp = onAppEvents(['biu:pick-attached', 'biu:composer-focus', 'biu:expand-chat'], (type) => {
      if (type === 'biu:pick-attached') onPickAttached()
      else onComposerFocus()
    })
    return () => {
      offHotkey()
      offApp()
    }
  }, [applyChatCollapsed, locationPathname, navigate, targetAgentHref])

  // 独立数据页 (/database) 已合并进工作台路由：访问旧链接时自动重定向到对应的工作台 URL
  useEffect(() => {
    const reveal = parseLegacyDatabaseReveal(locationPathname)
    if (!reveal) return
    const wbState = getWorkbenchState()
    const content = {
      collection: reveal.collection,
      ...(reveal.viewId ? { viewId: reveal.viewId } : {}),
      ...(reveal.recordId ? { recordId: reveal.recordId } : {}),
    }
    const targetUrl =
      wbState.mode === 'follow' && sessionId
        ? sessionWorkbenchPath(sessionId, content)
        : workbenchAppPath(wbState.activeWorkbenchId || 'default', content)
    navigate(targetUrl, { replace: true })
  }, [locationPathname, navigate, sessionId])

  useEffect(() => {
    const offSession = onAppEvent('biu:open-session', (detail) => {
      const nextId = String(detail?.sessionId ?? '').trim()
      if (!nextId) return
      setActiveChatTarget({ kind: 'session', id: nextId })
      applyChatCollapsed(false)
      void sessionView.load(nextId, { view: 'chat' })
      if (detail?.keepUrl) return
      if (isChatPagePath(window.location.pathname)) {
        if (getWorkbenchState().mode !== 'independent') {
          navigate(sessionAppPath(nextId))
        }
      } else {
        openOverlayComposer()
      }
    })
    const offChannel = onAppEvent('biu:open-channel', (detail) => {
      const nextChannelId = String(detail?.channelId ?? '').trim()
      if (!nextChannelId) return
      setActiveChatTarget({ kind: 'channel', id: nextChannelId })
      applyChatCollapsed(false)
    })
    const offWorkspaceSwitch = onAppEvent('biu:workspace-switch', () => {
      setActiveChatTarget({ kind: 'session' })
      void sessionView.refreshSessions({ refresh: true })
      void sessionView.refreshApprovals()
    })
    return () => {
      offSession()
      offChannel()
      offWorkspaceSwitch()
    }
  }, [applyChatCollapsed, navigate, sessionView, setActiveChatTarget])

  useEffect(() => {
    if (activeModule === 'agent' && getChatOverlay()) closeChatOverlay()
  }, [activeModule])

  // /debug 兼容：直接重定向到当前 Agent 的原地轨迹视图
  useEffect(() => {
    const route = parseAppPath(locationPathname)
    if (route.kind !== 'session' || route.view !== 'debug') return
    navigate(`${sessionAppPath(route.sessionId)}?view=trajectory`, { replace: true })
  }, [locationPathname, navigate])

  useEffect(() => {
    void projectView.attachSession(sessionId, project)
  }, [sessionId, project, projectView])

  useEffect(() => {
    const unsub = projectView.subscribe(() => {
      const state = projectView.get()
      const current = sessionView.get()
      if (!state.sessionId || state.sessionId !== current.sessionId) return
      // attachSession 回写同内容时会再次进来；setProjectMeta 内部相等则 no-op，打断环
      sessionView.setProjectMeta(state.project)
    })
    return () => {
      unsub()
    }
  }, [projectView, sessionView])
}
