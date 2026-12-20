import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useT } from '@biu/public-i18n/react'
import { onAppEvent } from '@biu/web-client/app-events'
import { clearTerminalTakeoverByPane } from '@biu/web-client/terminal-takeover'
import { extractTerminalSessionId, type TerminalSessionSummary } from '../shared/index.ts'
import './locales/index.ts'
import './terminal.css'
import { TerminalCanvas, type TerminalCanvasControls } from './terminal-canvas.tsx'
import {
  buildCurrentBiuContextSnippet,
  consumeTerminalPendingCommand,
  getTerminalPaneMeta,
  getTerminalPanesSnapshot,
  isExternalCliTakeover,
  publishTerminalTakeoverForPane,
  renameTerminalSessionRemote,
  reportTerminalCaption,
  subscribeTerminalPanes,
  upsertTerminalPaneMeta,
} from './terminal-store.ts'
import type { TerminalConnectionState } from './terminal-toolbar.tsx'

export interface TerminalWorkbenchPaneProps {
  paneId?: string
  active?: boolean
}

export function TerminalWorkbenchPane({ paneId = 'terminal', active = true }: TerminalWorkbenchPaneProps) {
  const t = useT('terminal')
  const panesMap = useSyncExternalStore(subscribeTerminalPanes, getTerminalPanesSnapshot, getTerminalPanesSnapshot)
  const meta = panesMap.get(paneId)
  const sessionId = meta?.sessionId ?? extractTerminalSessionId(paneId)
  const title = meta?.title || t('title')
  const titleLocked = Boolean(meta?.titleLocked)
  const cliId = meta?.cliId
  const cwd = meta?.cwd
  const takeoverAgentId = meta?.agentId

  const [connState, setConnState] = useState<TerminalConnectionState>('connecting')
  const [exitCode, setExitCode] = useState<number | undefined>(undefined)
  const controlsRef = useRef<TerminalCanvasControls | null>(null)

  useEffect(() => {
    reportTerminalCaption(paneId, title, cliId, connState, cwd)
  }, [paneId, title, cliId, connState, cwd])

  useEffect(() => {
    if (!isExternalCliTakeover(takeoverAgentId, cliId)) return
    if (connState === 'exited' || connState === 'error') {
      clearTerminalTakeoverByPane(paneId)
      return
    }
    publishTerminalTakeoverForPane(paneId)
  }, [paneId, takeoverAgentId, cliId, title, connState])

  const handleRename = useCallback(
    (nextTitle: string) => {
      const trimmed = nextTitle.trim()
      if (!trimmed) return
      upsertTerminalPaneMeta(paneId, { title: trimmed, titleLocked: true })
      const latest = getTerminalPaneMeta(paneId)
      reportTerminalCaption(paneId, trimmed, latest?.cliId, connState, latest?.cwd)
      void renameTerminalSessionRemote(sessionId, trimmed)
    },
    [paneId, sessionId, connState],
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
      const nextTitle = current?.titleLocked ? current.title : session.title || current?.title || t('title')
      upsertTerminalPaneMeta(paneId, {
        title: nextTitle,
        titleLocked: current?.titleLocked ?? session.titleLocked,
        cwd: session.cwd || current?.cwd,
        cliId: current?.cliId ?? session.cliId,
      })
    },
    [paneId, t],
  )

  const handleRemoteTitle = useCallback(
    (remoteTitle: string) => {
      const current = getTerminalPaneMeta(paneId)
      if (current?.titleLocked) return
      const trimmed = remoteTitle.trim()
      if (!trimmed) return
      upsertTerminalPaneMeta(paneId, { title: trimmed, titleLocked: false })
    },
    [paneId],
  )

  const consumeCommand = useCallback(() => consumeTerminalPendingCommand(paneId), [paneId])

  const handleRegisterControls = useCallback((controls: TerminalCanvasControls | null) => {
    controlsRef.current = controls
  }, [])

  useEffect(() => {
    if (!active || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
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
  }, [active])

  return (
    <div className="biu-terminal-pane" data-testid={`terminal-pane-${paneId}`}>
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
        initialTitle={meta?.title}
        initialTitleLocked={titleLocked}
        cliId={cliId}
        cwd={cwd}
        agentId={meta?.agentId}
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
