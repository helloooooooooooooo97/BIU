import { Suspense, lazy } from 'react'
import type { Context } from 'cordis'
import { CommandLineIcon } from '@heroicons/react/16/solid'
import { disposeSlot, type SlotProps } from '@biu/web-slots'
import { emitAppEvent, onAppEvent, type OpenTerminalTabEventDetail } from '@biu/web-client/app-events'
import {
  TERMINAL_TAB_ID,
  buildTerminalPaneId,
  extractTerminalSessionId,
  findTerminalCliLauncher,
  isTerminalPaneId,
  resolveTerminalLaunchCommand,
} from '../shared/index.ts'
import './locales/index.ts'
import { tTerminal } from './locales/index.ts'
import {
  clearTerminalCaption,
  destroyTerminalSessionRemote,
  probeTerminalSupport,
  removeTerminalPaneMeta,
  reportTerminalCaption,
  upsertTerminalPaneMeta,
} from './terminal-store.ts'

const LazyTerminalWorkbenchPane = lazy(() => import('./terminal-pane.tsx'))

function TerminalPaneEntry(props: SlotProps) {
  const paneId = typeof props.paneId === 'string' ? props.paneId : undefined
  const active = typeof props.active === 'boolean' ? props.active : true
  return (
    <Suspense fallback={<div className="biu-terminal-loading">{tTerminal('status.connecting')}</div>}>
      <LazyTerminalWorkbenchPane paneId={paneId} active={active} />
    </Suspense>
  )
}

function generateTerminalSessionId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

export function openTerminalWorkbenchTab(detail?: OpenTerminalTabEventDetail): string {
  const sessionId = generateTerminalSessionId()
  const paneId = buildTerminalPaneId(sessionId)
  const mode = detail?.mode ?? (detail?.cliId ? 'interactive' : 'shell')
  const launcher = findTerminalCliLauncher(detail?.cliId)
  const command = resolveTerminalLaunchCommand(detail?.cliId, mode, detail?.initialCommand)
  const fallbackTitle =
    detail?.title?.trim() ||
    (launcher
      ? mode === 'install'
        ? tTerminal('cli.installTitle', { label: launcher.label })
        : launcher.label
      : tTerminal('title'))

  upsertTerminalPaneMeta(paneId, {
    title: fallbackTitle,
    titleLocked: Boolean(detail?.title?.trim() || launcher),
    cliId: launcher?.id,
    cwd: detail?.cwd?.trim() || undefined,
    agentId: mode === 'interactive' ? detail?.agentId?.trim() || undefined : undefined,
    pendingCommand: command,
  })
  reportTerminalCaption(paneId, fallbackTitle, launcher?.id)

  emitAppEvent('biu:workbench-open')
  emitAppEvent('biu:workbench-tab', {
    tabId: paneId,
    split: detail?.split,
  })
  return paneId
}

export const name = 'core-terminal-web'
export const inject = ['slots'] as const

export function apply(ctx: Context) {
  let slotDispose: (() => void) | null = null
  let disposed = false

  const registerTerminalSlot = (): boolean => {
    if (disposed || slotDispose) return false
    const handle = ctx.slots.place('workbench-tabs', TerminalPaneEntry, {
      key: TERMINAL_TAB_ID,
      order: 45,
      props: () => ({
        tabId: TERMINAL_TAB_ID,
        tabLabelKey: 'terminal:title',
        tabLabel: tTerminal('title'),
        tabDescriptionKey: 'terminal:description',
        tabDescription: tTerminal('description'),
        tabIcon: CommandLineIcon,
        repeatable: true,
        requiresSession: false,
      }),
    })
    slotDispose = () => {
      void disposeSlot(handle)
    }
    return true
  }

  void probeTerminalSupport().then((status) => {
    if (status.supported) {
      registerTerminalSlot()
    }
  })

  const offOpen = onAppEvent('biu:open-terminal-tab', (detail) => {
    void probeTerminalSupport().then((status) => {
      if (!status.supported) return
      const newlyRegistered = registerTerminalSlot()
      if (newlyRegistered && typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => openTerminalWorkbenchTab(detail))
      } else {
        openTerminalWorkbenchTab(detail)
      }
    })
  })

  const offClosed = onAppEvent('biu:inspector-pane-closed', (rawId) => {
    const paneId = typeof rawId === 'string' ? rawId : ''
    if (!paneId || !isTerminalPaneId(paneId)) return
    const sessionId = extractTerminalSessionId(paneId)
    removeTerminalPaneMeta(paneId)
    clearTerminalCaption(paneId)
    void destroyTerminalSessionRemote(sessionId)
  })

  ctx.effect(() => {
    return () => {
      disposed = true
      offOpen()
      offClosed()
      slotDispose?.()
      slotDispose = null
    }
  }, 'core-terminal-web.lifecycle')
}

export {
  getTerminalPaneMeta,
  getTerminalSupportSnapshot,
  probeTerminalSupport,
  subscribeTerminalSupport,
} from './terminal-store.ts'
