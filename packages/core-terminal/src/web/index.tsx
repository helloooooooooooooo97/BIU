import { Suspense, lazy } from 'react'
import type { Context } from 'cordis'
import { CommandLineIcon } from '@heroicons/react/16/solid'
import { disposeSlot, type SlotProps } from '@biu/web-slots'
import { emitAppEvent, onAppEvent, type OpenTerminalTabEventDetail } from '@biu/web-client/app-events'
import { getAgentStatus } from '@biu/web-client/agent-status'
import {
  clearTerminalTakeoverByAgent,
  clearTerminalTakeoverByPane,
  getTerminalTakeoverForAgent,
} from '@biu/web-client/terminal-takeover'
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
  publishTerminalTakeoverForPane,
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
  const boundAgentId = mode === 'interactive' ? detail?.agentId?.trim() || undefined : undefined
  const agentSnap = boundAgentId ? getAgentStatus(boundAgentId) : null
  const fallbackTitle =
    agentSnap?.title?.trim() ||
    detail?.title?.trim() ||
    (launcher
      ? mode === 'install'
        ? tTerminal('cli.installTitle', { label: launcher.label })
        : launcher.label
      : tTerminal('title'))
  const cwd = detail?.cwd?.trim() || undefined

  upsertTerminalPaneMeta(paneId, {
    title: fallbackTitle,
    titleLocked: Boolean(boundAgentId || detail?.title?.trim() || launcher),
    cliId: launcher?.id,
    cwd,
    agentId: boundAgentId,
    pendingCommand: command,
  })
  reportTerminalCaption(
    paneId,
    fallbackTitle,
    launcher?.id,
    undefined,
    cwd,
    boundAgentId
      ? {
          agentId: boundAgentId,
          status: agentSnap?.state ?? 'idle',
          mascot: agentSnap?.mascot,
          summary: agentSnap?.summary,
        }
      : undefined,
  )
  // Lock the Web composer immediately (before the WS connects) for external CLI takeovers.
  publishTerminalTakeoverForPane(paneId)

  focusTerminalTab(paneId, detail?.split)
  return paneId
}

function focusTerminalTab(paneId: string, split?: OpenTerminalTabEventDetail['split']): void {
  emitAppEvent('biu:workbench-open')
  emitAppEvent('biu:workbench-tab', { tabId: paneId, split })
}

/** Flush & close an external CLI terminal: DELETE session (host flushes transcript), drop meta, close the tab. */
async function releaseTerminalPane(paneId: string): Promise<void> {
  const sessionId = extractTerminalSessionId(paneId)
  clearTerminalTakeoverByPane(paneId)
  removeTerminalPaneMeta(paneId)
  clearTerminalCaption(paneId)
  emitAppEvent('biu:workbench-pane-closed', paneId)
  await destroyTerminalSessionRemote(sessionId)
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
    clearTerminalTakeoverByPane(paneId)
    removeTerminalPaneMeta(paneId)
    clearTerminalCaption(paneId)
    void destroyTerminalSessionRemote(sessionId)
  })

  const offFocus = onAppEvent('biu:focus-terminal-tab', (detail) => {
    const paneId = detail?.paneId
    if (!paneId || !isTerminalPaneId(paneId)) return
    // Re-activate via the real workbench tab event; title/icon come from the pane meta/caption.
    focusTerminalTab(paneId)
  })

  const offRelease = onAppEvent('biu:release-terminal-takeover', (detail) => {
    const agentId = detail?.agentId?.trim()
    const paneIds = new Set<string>()
    if (detail?.paneId) paneIds.add(detail.paneId)
    if (agentId) {
      const info = getTerminalTakeoverForAgent(agentId)
      if (info) paneIds.add(info.paneId)
    }
    if (agentId) clearTerminalTakeoverByAgent(agentId)
    for (const paneId of paneIds) {
      if (!isTerminalPaneId(paneId)) continue
      void releaseTerminalPane(paneId)
    }
  })

  ctx.effect(() => {
    return () => {
      disposed = true
      offOpen()
      offClosed()
      offFocus()
      offRelease()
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
