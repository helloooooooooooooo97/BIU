import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { ChatBubbleLeftRightIcon, CommandLineIcon } from '@heroicons/react/16/solid'
import { ConfirmDialog } from '@biu/biu-ui'
import { useT } from '@biu/public-i18n/react'
import {
  getAgentStatus,
  getAgentTerminalBinding,
  isAgentStateActive,
  subscribeAgentStatuses,
  switchAgentEngine,
} from '@biu/web-client/agent-status'
import { closeChatInlineTerminal, removeChatInlineTerminal } from '@biu/web-client/chat-terminal-mode'
import { findTerminalCliLauncher } from '../shared/index.ts'
import './locales/index.ts'
import './terminal.css'
import { TerminalWorkbenchPane } from './terminal-pane.tsx'
import {
  getTerminalPaneMeta,
  isExternalCliTakeover,
  subscribeTerminalPanes,
} from './terminal-store.ts'
import type { TerminalConnectionState } from './terminal-toolbar.tsx'

export interface ChatInlineTerminalPaneProps {
  paneId: string
  agentId: string
  active?: boolean
  focused?: boolean
  onBackToChat?: () => void
}

export function ChatInlineTerminalPane({
  paneId,
  agentId,
  active = true,
  focused,
  onBackToChat,
}: ChatInlineTerminalPaneProps) {
  const t = useT('terminal')
  const [connState, setConnState] = useState<TerminalConnectionState>('connecting')
  const [releaseConfirmOpen, setReleaseConfirmOpen] = useState(false)
  const [releasing, setReleasing] = useState(false)

  const getPaneMetaSnapshot = useCallback(() => getTerminalPaneMeta(paneId), [paneId])
  const meta = useSyncExternalStore(subscribeTerminalPanes, getPaneMetaSnapshot, getPaneMetaSnapshot)

  const getAgentSnap = useCallback(() => (agentId ? getAgentStatus(agentId) : null), [agentId])
  const agentSnap = useSyncExternalStore(subscribeAgentStatuses, getAgentSnap, getAgentSnap)

  const terminalBinding = agentId ? getAgentTerminalBinding(agentId) : null
  const effectiveCliId = meta?.cliId ?? terminalBinding?.cliId
  const launcher = findTerminalCliLauncher(effectiveCliId)
  const cliLabel =
    launcher?.label ??
    (effectiveCliId?.trim().toLowerCase() === 'biu' ? 'BIU CLI' : effectiveCliId || t('inline.modeBadge'))
  const cwd = meta?.cwd
  const canRelease = Boolean(
    agentId && terminalBinding && isExternalCliTakeover(agentId, terminalBinding.cliId),
  )
  const agentRunning = Boolean(agentSnap && isAgentStateActive(agentSnap.state))

  useEffect(() => {
    if (!canRelease) {
      setReleaseConfirmOpen(false)
      setReleasing(false)
    }
  }, [canRelease, agentId])

  const handleBackToChat = useCallback(() => {
    if (onBackToChat) {
      onBackToChat()
      return
    }
    if (agentId) {
      closeChatInlineTerminal(agentId)
    }
  }, [agentId, onBackToChat])

  const handleConnStateChange = useCallback((next: TerminalConnectionState) => {
    setConnState(next)
  }, [])

  return (
    <div
      className="biu-chat-inline-terminal"
      data-testid={`chat-inline-terminal-${agentId}`}
      data-agent-id={agentId}
      data-pane-id={paneId}
    >
      <div className="biu-chat-terminal-bar" data-testid="chat-inline-terminal-bar">
        <div className="biu-chat-terminal-bar-left">
          <span
            className={`biu-terminal-status-dot is-${connState}`}
            aria-hidden="true"
          />
          <CommandLineIcon className="biu-chat-terminal-cli-icon" aria-hidden="true" />
          <span className="biu-chat-terminal-cli-label">{cliLabel}</span>
          {cwd ? (
            <span className="biu-terminal-cwd" title={t('toolbar.cwd', { cwd })}>
              {cwd}
            </span>
          ) : null}
        </div>
        <div className="biu-chat-terminal-bar-right">
          {canRelease ? (
            <button
              type="button"
              className="biu-chat-terminal-btn is-release"
              data-testid="chat-inline-terminal-release"
              onClick={() => setReleaseConfirmOpen(true)}
            >
              {t('inline.releaseTerminal')}
            </button>
          ) : null}
          <button
            type="button"
            className="biu-chat-terminal-btn is-back"
            data-testid="chat-inline-terminal-back"
            onClick={handleBackToChat}
          >
            <ChatBubbleLeftRightIcon className="size-3.5" aria-hidden="true" />
            <span>{t('inline.backToChat')}</span>
          </button>
        </div>
      </div>

      <div className="biu-chat-inline-terminal-body">
        <TerminalWorkbenchPane
          paneId={paneId}
          active={active}
          focused={focused}
          onConnStateChange={handleConnStateChange}
        />
      </div>

      {releaseConfirmOpen ? (
        <ConfirmDialog
          testId="chat-inline-terminal-release-confirm"
          danger
          confirmDisabled={releasing}
          title={t('inline.releaseConfirmTitle')}
          message={
            agentRunning
              ? t('inline.releaseConfirmMessageWorking', { cli: cliLabel })
              : t('inline.releaseConfirmMessage', { cli: cliLabel })
          }
          confirmLabel={t('inline.releaseConfirmAction')}
          onCancel={() => {
            if (releasing) return
            setReleaseConfirmOpen(false)
          }}
          onConfirm={() => {
            if (releasing || !agentId) return
            setReleasing(true)
            void switchAgentEngine(agentId, { kind: 'release-terminal' })
              .then(() => {
                removeChatInlineTerminal(agentId)
              })
              .catch(() => undefined)
              .finally(() => {
                setReleasing(false)
                setReleaseConfirmOpen(false)
              })
          }}
        />
      ) : null}
    </div>
  )
}

export default ChatInlineTerminalPane
