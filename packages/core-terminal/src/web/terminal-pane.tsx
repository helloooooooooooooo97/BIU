import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useT } from '@biu/public-i18n/react'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import {
  REVIEW_DWELL_MS,
  getAgentStatus,
  subscribeAgentStatuses,
} from '@biu/web-client/agent-status'
import { clearTerminalTakeoverByPane } from '@biu/web-client/terminal-takeover'
import {
  extractAgentIdFromTerminalPaneId,
  extractTerminalSessionId,
  type TerminalSessionSummary,
} from '../shared/index.ts'
import './locales/index.ts'
import './terminal.css'
import { TerminalCanvas, type TerminalCanvasControls } from './terminal-canvas.tsx'
import {
  buildCurrentBiuContextSnippet,
  clearTerminalPaneRuntimeState,
  consumeTerminalPendingCommand,
  getTerminalPaneMeta,
  isExternalCliTakeover,
  peekTerminalPendingCommand,
  publishTerminalTakeoverForPane,
  renameTerminalSessionRemote,
  setTerminalPaneRuntimeState,
  subscribeTerminalPanes,
  syncTerminalPaneCaption,
  upsertTerminalPaneMeta,
} from './terminal-store.ts'
import type { TerminalConnectionState } from './terminal-toolbar.tsx'

export interface TerminalWorkbenchPaneProps {
  paneId?: string
  active?: boolean
  focused?: boolean
}

const MODIFIER_ONLY_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'NumLock', 'ScrollLock'])
const noopUnsubscribe = () => {}
const subscribeNoop = () => noopUnsubscribe

export function TerminalWorkbenchPane({
  paneId = 'terminal',
  active = true,
  focused,
}: TerminalWorkbenchPaneProps) {
  const t = useT('terminal')
  const isFocused = focused ?? active
  const getPaneMetaSnapshot = useCallback(() => getTerminalPaneMeta(paneId), [paneId])
  const meta = useSyncExternalStore(subscribeTerminalPanes, getPaneMetaSnapshot, getPaneMetaSnapshot)
  const sessionId = meta?.sessionId ?? extractTerminalSessionId(paneId)
  const title = meta?.title || t('title')
  const titleLocked = Boolean(meta?.titleLocked)
  const cliId = meta?.cliId
  const cwd = meta?.cwd
  const takeoverAgentId = meta?.agentId ?? extractAgentIdFromTerminalPaneId(paneId)
  const subscribeBoundAgent = takeoverAgentId ? subscribeAgentStatuses : subscribeNoop
  const getBoundAgentSnapshot = useCallback(
    () => (takeoverAgentId ? getAgentStatus(takeoverAgentId) : null),
    [takeoverAgentId],
  )
  const agentSnap = useSyncExternalStore(subscribeBoundAgent, getBoundAgentSnapshot, getBoundAgentSnapshot)
  const boundAgentTitle = agentSnap?.title?.trim() || ''
  const effectiveTitle = (takeoverAgentId ? boundAgentTitle : '') || title
  const agentState = agentSnap?.state

  const [connState, setConnState] = useState<TerminalConnectionState>('connecting')
  const [exitCode, setExitCode] = useState<number | undefined>(undefined)
  const [docVisible, setDocVisible] = useState<boolean>(
    () => typeof document === 'undefined' || document.visibilityState === 'visible',
  )
  const controlsRef = useRef<TerminalCanvasControls | null>(null)
  const lastSyncedRemoteTitleRef = useRef<{ sessionId: string; title: string } | null>(
    meta?.title ? { sessionId, title: meta.title } : null,
  )

  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
    const onVisibilityChange = () => {
      setDocVisible(document.visibilityState === 'visible')
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => document.removeEventListener('visibilitychange', onVisibilityChange)
  }, [])

  useEffect(() => {
    if (!takeoverAgentId || !boundAgentTitle) return
    if (
      sessionId &&
      connState === 'connected' &&
      (lastSyncedRemoteTitleRef.current?.sessionId !== sessionId ||
        lastSyncedRemoteTitleRef.current?.title !== boundAgentTitle)
    ) {
      lastSyncedRemoteTitleRef.current = { sessionId, title: boundAgentTitle }
      void renameTerminalSessionRemote(sessionId, boundAgentTitle)
    }
  }, [sessionId, takeoverAgentId, boundAgentTitle, connState])

  // Report runtime connection state to terminal-store (single owner of boundAgentStatus & caption publishing).
  useEffect(() => {
    setTerminalPaneRuntimeState(paneId, { connState, exitCode }, t('title'))
  }, [paneId, connState, exitCode, t])

  // Keep standalone/unplugged mounts in sync when pane metadata or agent status changes.
  useEffect(() => {
    syncTerminalPaneCaption(paneId, t('title'))
  }, [paneId, meta, agentSnap, t])

  useEffect(() => () => clearTerminalPaneRuntimeState(paneId), [paneId])

  // Auto-clear `'review'` ONLY after dwelling on a focused, active, visible pane.
  // Never auto-clear `'error'` after 500ms without explicit user interaction.
  useEffect(() => {
    if (!active || !isFocused || !docVisible || !takeoverAgentId) return
    if (agentState !== 'review') return
    const timer = setTimeout(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      emitAppEvent('biu:agent-reviewed', { agentId: takeoverAgentId })
    }, REVIEW_DWELL_MS)
    return () => clearTimeout(timer)
  }, [active, isFocused, docVisible, takeoverAgentId, agentState])

  const handleUserInteraction = useCallback(() => {
    if (!takeoverAgentId || agentState !== 'error') return
    emitAppEvent('biu:agent-reviewed', { agentId: takeoverAgentId })
  }, [takeoverAgentId, agentState])

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (MODIFIER_ONLY_KEYS.has(event.key)) return
      handleUserInteraction()
    },
    [handleUserInteraction],
  )

  useEffect(() => {
    if (!isExternalCliTakeover(takeoverAgentId, cliId)) return
    if (connState === 'exited' || connState === 'error') {
      clearTerminalTakeoverByPane(paneId)
      return
    }
    publishTerminalTakeoverForPane(paneId)
  }, [paneId, takeoverAgentId, cliId, effectiveTitle, connState])

  const handleRename = useCallback(
    (nextTitle: string) => {
      const trimmed = nextTitle.trim()
      if (!trimmed) return
      upsertTerminalPaneMeta(paneId, { title: trimmed, titleLocked: true })
      const latest = getTerminalPaneMeta(paneId)
      const latestAgentId = latest?.agentId
      const latestSnap = latestAgentId ? getAgentStatus(latestAgentId) : null
      const captionTitle = latestSnap?.title?.trim() || trimmed
      syncTerminalPaneCaption(paneId, t('title'))
      lastSyncedRemoteTitleRef.current = { sessionId, title: captionTitle }
      void renameTerminalSessionRemote(sessionId, captionTitle)
    },
    [paneId, sessionId, t],
  )

  useEffect(() => {
    return onAppEvent('biu:workbench-rename-tab', (detail) => {
      if (!detail || detail.paneId !== paneId) return
      handleRename(detail.label)
    })
  }, [paneId, handleRename])

  const handleStateChange = useCallback((next: TerminalConnectionState, code?: number) => {
    setConnState(next)
    setExitCode(code)
  }, [])

  const handleSessionMeta = useCallback(
    (session: TerminalSessionSummary) => {
      const current = getTerminalPaneMeta(paneId)
      const currentAgentId =
        current?.agentId ?? session.agentId?.trim() ?? extractAgentIdFromTerminalPaneId(paneId)
      const boundTitle = currentAgentId ? getAgentStatus(currentAgentId)?.title?.trim() : ''
      const locked = Boolean(currentAgentId || current?.titleLocked)
      const nextTitle = boundTitle || (locked ? current?.title || t('title') : session.title || current?.title || t('title'))
      upsertTerminalPaneMeta(paneId, {
        title: nextTitle,
        titleLocked: currentAgentId ? true : (current?.titleLocked ?? session.titleLocked),
        cwd: session.cwd || current?.cwd,
        cliId: current?.cliId ?? session.cliId,
        agentId: currentAgentId,
      })
    },
    [paneId, t],
  )

  const handleRemoteTitle = useCallback(
    (remoteTitle: string) => {
      if (takeoverAgentId) return
      const current = getTerminalPaneMeta(paneId)
      if (current?.agentId || current?.titleLocked) return
      const trimmed = remoteTitle.trim()
      if (!trimmed) return
      upsertTerminalPaneMeta(paneId, { title: trimmed, titleLocked: false })
    },
    [paneId, takeoverAgentId],
  )

  const peekCommand = useCallback(() => peekTerminalPendingCommand(paneId), [paneId])
  const consumeCommand = useCallback(
    (expectedCommand?: string) => consumeTerminalPendingCommand(paneId, expectedCommand),
    [paneId],
  )

  const handleRegisterControls = useCallback((controls: TerminalCanvasControls | null) => {
    controlsRef.current = controls
  }, [])

  useEffect(() => {
    if (!active || !isFocused || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return
    }
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail
      let snippet = ''
      if (typeof detail === 'string') {
        snippet = detail
      } else if (detail && typeof detail === 'object') {
        const obj = detail as {
          text?: string
          snippet?: string
          route?: string
          title?: string
          workspaceId?: string
          recordPath?: string
        }
        if (typeof obj.text === 'string' && obj.text) {
          snippet = obj.text
        } else if (typeof obj.snippet === 'string' && obj.snippet) {
          snippet = obj.snippet
        } else {
          snippet = buildCurrentBiuContextSnippet({
            route: obj.route,
            title: obj.title,
            workspaceId: obj.workspaceId,
            recordPath: obj.recordPath,
          })
        }
      } else {
        snippet = buildCurrentBiuContextSnippet()
      }
      if (snippet) {
        controlsRef.current?.sendInput(snippet)
      }
    }
    window.addEventListener('biu:terminal-send-context', listener)
    return () => window.removeEventListener('biu:terminal-send-context', listener)
  }, [active, isFocused])

  return (
    <div
      className="biu-terminal-pane"
      data-testid={`terminal-pane-${paneId}`}
      onPointerDown={handleUserInteraction}
      onKeyDown={handleKeyDown}
    >
      {connState === 'exited' ? (
        <div className="biu-terminal-banner" data-testid="terminal-exited-banner">
          <span>{t('banner.exited', { code: exitCode ?? 0 })}</span>
          <button
            type="button"
            className="biu-terminal-banner-btn"
            onClick={() => {
              void controlsRef.current?.restart()
            }}
          >
            {t('banner.restartNow')}
          </button>
        </div>
      ) : null}
      <TerminalCanvas
        sessionId={sessionId}
        active={active}
        initialTitle={takeoverAgentId ? effectiveTitle : meta?.title}
        initialTitleLocked={Boolean(takeoverAgentId) || titleLocked}
        cliId={cliId}
        cwd={cwd}
        agentId={takeoverAgentId}
        launchSeq={meta?.launchSeq ?? 0}
        peekInitialCommand={peekCommand}
        consumeInitialCommand={consumeCommand}
        onStateChange={handleStateChange}
        onSessionMeta={handleSessionMeta}
        onRemoteTitle={handleRemoteTitle}
        onRegisterControls={handleRegisterControls}
      />
    </div>
  )
}

export default TerminalWorkbenchPane
