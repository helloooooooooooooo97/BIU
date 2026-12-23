import { memo, useCallback, useMemo, useSyncExternalStore } from 'react'
import { Link } from 'react-router-dom'
import { useI18n } from '@biu/public-i18n/react'
import {
  isMascotDancing,
  resolveMascotStatus,
  subscribeMascotDance,
  type AgentActivityState,
} from '@biu/public-mascot'
import {
  getAgentStatusesSnapshot,
  isAgentStateActive,
  subscribeAgentStatuses,
} from '@biu/web-client/agent-status'
import { emitAppEvent } from '@biu/web-client/app-events'
import { localizeSessionMascotTitle } from '@biu/types/session'
import {
  bindSessionView,
  sessionAppPath,
  useSessionViewValue,
  type SessionListItem,
  type SessionViewService,
} from '@biu/web-session-view'
import './locales/index.ts'
import { SessionRowMascot } from './chat-sidebar-session-row.tsx'
import {
  PinOffGlyph,
  setAgentNavPinned,
  useNavPinnedAgentIds,
} from './sidebar-nav-pins.tsx'
import { shouldKeepWorkbenchUrl } from './workbench-url-sync.ts'

export type ShellNavPinnedAgentsProps = {
  routeAgentId: string | null
  routeChannelId?: string | null
  useSessionView: ReturnType<typeof bindSessionView>
  sessionView: SessionViewService
  iconRail?: boolean
  onOpenAgent?: () => void
}

/** 固定到顶部导航「设置」下方的代理快捷入口；无有效已固定代理时不占任何空间。 */
export const ShellNavPinnedAgents = memo(function ShellNavPinnedAgents({
  routeAgentId,
  routeChannelId,
  useSessionView,
  sessionView,
  iconRail = false,
  onOpenAgent,
}: ShellNavPinnedAgentsProps) {
  const { t, locale } = useI18n('shell')
  const pinnedIds = useNavPinnedAgentIds()
  const sessionSource = sessionView ?? useSessionView
  const sessions = useSessionViewValue(sessionSource, (state) => state.sessions)
  const hasAgentStates = useSessionViewValue(sessionSource, (state) => state.agentStates != null)
  const agentStatesSignature = useSessionViewValue(sessionSource, (state) => {
    const map = state.agentStates
    if (!map) return ''
    return Object.entries(map)
      .filter(([, value]) => value && value !== 'idle')
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, value]) => `${id}:${value}`)
      .join(',')
  })
  const agentStatusSnapshots = useSyncExternalStore(
    subscribeAgentStatuses,
    getAgentStatusesSnapshot,
    getAgentStatusesSnapshot,
  )
  const dancing = useSyncExternalStore(
    subscribeMascotDance,
    () => isMascotDancing(),
    () => false,
  )

  const pinnedSessions = useMemo<SessionListItem[]>(() => {
    if (pinnedIds.length === 0 || sessions.length === 0) return []
    const byId = new Map<string, SessionListItem>()
    for (const item of sessions) byId.set(item.id, item)
    const out: SessionListItem[] = []
    for (const id of pinnedIds) {
      const hit = byId.get(id)
      if (hit) out.push(hit)
    }
    return out
  }, [pinnedIds, sessions])

  const stateMap = useMemo<Record<string, AgentActivityState>>(() => {
    const map: Record<string, AgentActivityState> = {}
    if (hasAgentStates) {
      if (!agentStatesSignature) return map
      for (const pair of agentStatesSignature.split(',')) {
        const idx = pair.lastIndexOf(':')
        if (idx <= 0) continue
        const id = pair.slice(0, idx)
        const val = pair.slice(idx + 1) as AgentActivityState
        if (id && val) map[id] = val
      }
      return map
    }
    for (const [id, snap] of agentStatusSnapshots.entries()) {
      if (snap.state && snap.state !== 'idle') map[id] = snap.state
    }
    return map
  }, [agentStatesSignature, agentStatusSnapshots, hasAgentStates])

  const statusLabel = useCallback(
    (status: AgentActivityState) => {
      if (status === 'waiting') return t('sidebar.statusWaiting')
      if (status === 'error') return t('sidebar.statusError')
      if (status === 'working') return t('sidebar.statusWorking')
      if (status === 'review') return t('sidebar.statusReview')
      return t('sidebar.statusIdle')
    },
    [t],
  )

  if (pinnedSessions.length === 0) return null

  return (
    <div
      className="shell-nav-pinned"
      role="navigation"
      aria-label={t('sidebar.navPinnedAria')}
      data-testid="shell-nav-pinned"
    >
      {pinnedSessions.map((item) => {
        const displayTitle = localizeSessionMascotTitle(item.title, item.mascot, locale) || item.title
        const rawState = stateMap[item.id]
        const busy = isAgentStateActive(rawState)
        const resolvedStatus = resolveMascotStatus(rawState, busy)
        const active = !routeChannelId && item.id === routeAgentId
        const unpinLabel = t('sidebar.unpinFromNav')

        return (
          <div
            key={item.id}
            className={`shell-nav-pinned-row${active ? ' is-active' : ''}`}
            data-testid="shell-nav-pinned-item"
            data-biu-kind="agent"
            data-biu-id={item.id}
            data-biu-path={`/agents/${item.id}`}
            data-biu-label={displayTitle}
            data-agent-status={resolvedStatus}
            data-dock-tip={displayTitle}
            data-dock-tip-at="e"
          >
            <Link
              to={sessionAppPath(item.id)}
              draggable={false}
              onDragStart={(event) => event.preventDefault()}
              className="shell-nav-pinned-main"
              data-dock-tip={displayTitle}
              data-dock-tip-at="e"
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
                if (typeof sessionView?.load === 'function') {
                  void sessionView.load(item.id, { view: 'chat' })
                }
                if (shouldKeepWorkbenchUrl(window.location.pathname)) {
                  event.preventDefault()
                  emitAppEvent('biu:open-agent', { agentId: item.id, keepUrl: true })
                } else {
                  emitAppEvent('biu:expand-chat')
                }
                onOpenAgent?.()
              }}
            >
              <SessionRowMascot
                item={item}
                displayTitle={displayTitle}
                size={iconRail ? 18 : 16}
                status={resolvedStatus}
                busy={busy}
                dancing={dancing}
              />
              <span className="sidebar-label min-w-0 flex-1 truncate font-medium">{displayTitle}</span>
            </Link>
            {!iconRail && resolvedStatus !== 'idle' ? (
              <span
                className={`shell-nav-pinned-dot is-${resolvedStatus}`}
                data-testid="shell-nav-pinned-status"
                data-agent-status={resolvedStatus}
                title={statusLabel(resolvedStatus)}
                aria-label={statusLabel(resolvedStatus)}
              />
            ) : null}
            {!iconRail ? (
              <button
                type="button"
                className="shell-nav-pinned-unpin"
                data-testid="shell-nav-pinned-unpin"
                title={unpinLabel}
                aria-label={`${unpinLabel} ${displayTitle}`}
                onClick={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  setAgentNavPinned(item.id, false)
                }}
              >
                <PinOffGlyph className="size-3.5" />
              </button>
            ) : null}
          </div>
        )
      })}
    </div>
  )
})
