import { useEffect, useRef, useState } from 'react'
import {
  ArrowPathIcon,
  ChevronDownIcon,
  CommandLineIcon,
  DocumentTextIcon,
  PlusIcon,
  TrashIcon,
} from '@heroicons/react/16/solid'
import { AcpCliIcon } from '@biu/biu-ui/acp-cli-icon'
import { useT } from '@biu/public-i18n/react'
import { emitAppEvent } from '@biu/web-client/app-events'
import { TERMINAL_CLI_LAUNCHERS, findTerminalCliLauncher } from '../shared/index.ts'
import './locales/index.ts'

export type TerminalConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'exited' | 'error'

export interface TerminalToolbarProps {
  title: string
  cliId?: string
  cwd?: string
  state: TerminalConnectionState
  exitCode?: number
  onRename: (nextTitle: string) => void
  onInjectContext?: () => void
  onClear: () => void
  onRestart: () => void
}

function formatCompactCwd(cwd?: string): string {
  if (!cwd) return ''
  const normalized = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normalized) return '/'
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length <= 2) return normalized
  return `…/${parts.slice(-2).join('/')}`
}

export function TerminalToolbar({
  title,
  cliId,
  cwd,
  state,
  exitCode,
  onRename,
  onInjectContext,
  onClear,
  onRestart,
}: TerminalToolbarProps) {
  const t = useT('terminal')
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(title)
  const [cliMenuOpen, setCliMenuOpen] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const menuWrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!editing) return
    const el = inputRef.current
    if (!el) return
    el.focus()
    el.select()
  }, [editing])

  useEffect(() => {
    if (!cliMenuOpen) return
    const onPointerDown = (event: MouseEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(event.target as Node)) {
        setCliMenuOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setCliMenuOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [cliMenuOpen])

  const beginEdit = () => {
    setDraft(title)
    setEditing(true)
  }

  const commitEdit = () => {
    const trimmed = draft.trim()
    setEditing(false)
    if (trimmed && trimmed !== title) {
      onRename(trimmed)
    }
  }

  const cancelEdit = () => {
    setEditing(false)
    setDraft(title)
  }

  const launcher = findTerminalCliLauncher(cliId)
  const statusLabel =
    state === 'connected'
      ? t('status.connected')
      : state === 'connecting'
        ? t('status.connecting')
        : state === 'reconnecting'
          ? t('status.reconnecting')
          : state === 'exited'
            ? t('status.exited', { code: exitCode ?? 0 })
            : t('status.error')

  const statusTone =
    state === 'connected'
      ? 'is-connected'
      : state === 'connecting' || state === 'reconnecting'
        ? 'is-connecting'
        : state === 'exited'
          ? 'is-exited'
          : 'is-error'

  const compactCwd = formatCompactCwd(cwd)

  return (
    <div className="biu-terminal-toolbar" data-testid="terminal-toolbar">
      <div className="biu-terminal-toolbar-left">
        <span className={`biu-terminal-status-dot ${statusTone}`} title={statusLabel} aria-label={statusLabel} />
        {editing ? (
          <input
            ref={inputRef}
            type="text"
            className="biu-terminal-title-input"
            data-testid="terminal-title-input"
            value={draft}
            placeholder={t('toolbar.renamePlaceholder')}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commitEdit}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                commitEdit()
              } else if (event.key === 'Escape') {
                event.preventDefault()
                cancelEdit()
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="biu-terminal-title-btn"
            data-testid="terminal-title-btn"
            title={t('toolbar.rename')}
            onClick={beginEdit}
          >
            {launcher ? (
              <AcpCliIcon preset={launcher.id} size={14} />
            ) : (
              <CommandLineIcon className="size-3.5 shrink-0" aria-hidden />
            )}
            <span className="biu-terminal-title-text">{title}</span>
          </button>
        )}
        {compactCwd ? (
          <>
            <span className="biu-terminal-crumb-sep" aria-hidden>/</span>
            <span className="biu-terminal-cwd" title={t('toolbar.cwd', { cwd: cwd ?? '' })}>
              {compactCwd}
            </span>
          </>
        ) : null}
      </div>

      <div className="biu-terminal-toolbar-right">
        <button
          type="button"
          className="biu-terminal-action-btn"
          data-testid="terminal-inject-context"
          title={t('toolbar.injectContextTitle')}
          onClick={() => onInjectContext?.()}
        >
          <DocumentTextIcon className="size-3.5 shrink-0" aria-hidden />
          <span>{t('toolbar.injectContext')}</span>
        </button>

        <div className="biu-terminal-cli-menu-wrap" ref={menuWrapRef}>
          <button
            type="button"
            className="biu-terminal-action-btn"
            data-testid="terminal-launch-cli-btn"
            title={t('toolbar.launchCliTitle')}
            aria-expanded={cliMenuOpen}
            onClick={() => setCliMenuOpen((prev) => !prev)}
          >
            <span>{t('toolbar.launchCli')}</span>
            <ChevronDownIcon className="size-3" aria-hidden />
          </button>
          {cliMenuOpen ? (
            <div className="biu-terminal-cli-menu" role="menu" data-testid="terminal-launch-cli-menu">
              {TERMINAL_CLI_LAUNCHERS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="menuitem"
                  className="biu-terminal-cli-row"
                  data-testid={`terminal-launch-cli-${item.id}`}
                  onClick={() => {
                    setCliMenuOpen(false)
                    emitAppEvent('biu:open-terminal-tab', {
                      cliId: item.id,
                      mode: 'interactive',
                      cwd,
                      title: item.label,
                    })
                  }}
                >
                  <span className="biu-terminal-cli-row-main">
                    <AcpCliIcon preset={item.id} size={14} />
                    <span>{item.label}</span>
                  </span>
                  <span className="biu-terminal-cli-row-cmd">{item.runCommand}</span>
                </button>
              ))}
            </div>
          ) : null}
        </div>

        <button
          type="button"
          className="chat-view-header-expand"
          data-testid="terminal-new-btn"
          title={t('toolbar.newTerminal')}
          aria-label={t('toolbar.newTerminal')}
          onClick={() => emitAppEvent('biu:open-terminal-tab', { mode: 'shell', cwd })}
        >
          <PlusIcon className="size-4" aria-hidden />
        </button>

        <button
          type="button"
          className="chat-view-header-expand"
          data-testid="terminal-clear-btn"
          title={t('toolbar.clear')}
          aria-label={t('toolbar.clear')}
          onClick={onClear}
        >
          <TrashIcon className="size-4" aria-hidden />
        </button>

        <button
          type="button"
          className="chat-view-header-expand"
          data-testid="terminal-restart-btn"
          title={t('toolbar.restart')}
          aria-label={t('toolbar.restart')}
          onClick={onRestart}
        >
          <ArrowPathIcon className="size-4" aria-hidden />
        </button>
      </div>
    </div>
  )
}
