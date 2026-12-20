import { Suspense, lazy } from 'react'
import type { Context } from 'cordis'
import { CommandLineIcon } from '@heroicons/react/16/solid'
import { disposeSlot, type SlotProps } from '@biu/web-slots'
import { emitAppEvent, onAppEvent, type OpenTerminalTabEventDetail } from '@biu/web-client/app-events'
import { getAgentStatus, subscribeAgentStatuses } from '@biu/web-client/agent-status'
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
  clearTerminalPaneRuntimeState,
  destroyTerminalSessionRemote,
  findTerminalPaneForAgent,
  publishTerminalTakeoverForPane,
  probeTerminalSupport,
  reconcileTerminalSessionsFromHost,
  removeTerminalPaneMeta,
  reportTerminalCaption,
  subscribeTerminalPanes,
  syncAllTerminalPaneCaptions,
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

const openedTerminalPaneIds = new Set<string>()
let hasOpenedPanesSnapshot = false

function extractOpenedTabIds(detail: unknown): string[] | null {
  if (Array.isArray(detail)) {
    return detail.filter((id): id is string => typeof id === 'string')
  }
  if (detail && typeof detail === 'object' && Array.isArray((detail as { opened?: unknown }).opened)) {
    return ((detail as { opened: unknown[] }).opened).filter((id): id is string => typeof id === 'string')
  }
  return null
}

export function openTerminalWorkbenchTab(detail?: OpenTerminalTabEventDetail): string {
  const mode = detail?.mode ?? (detail?.cliId ? 'interactive' : 'shell')
  const launcher = findTerminalCliLauncher(detail?.cliId)
  const boundAgentId = mode === 'interactive' ? detail?.agentId?.trim() || undefined : undefined
  if (boundAgentId && hasOpenedPanesSnapshot) {
    const existing = findTerminalPaneForAgent(boundAgentId, {
      cliId: launcher?.id ?? detail?.cliId,
      openedPaneIds: openedTerminalPaneIds,
    })
    if (existing) {
      focusTerminalTab(existing.paneId, detail?.split)
      return existing.paneId
    }
  }

  const sessionId = generateTerminalSessionId()
  const paneId = buildTerminalPaneId(sessionId)
  const command = resolveTerminalLaunchCommand(detail?.cliId, mode, detail?.initialCommand)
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
  openedTerminalPaneIds.add(paneId)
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
  openedTerminalPaneIds.delete(paneId)
  clearTerminalPaneRuntimeState(paneId)
  removeTerminalPaneMeta(paneId)
  clearTerminalCaption(paneId)
  emitAppEvent('biu:workbench-pane-closed', paneId)
  try {
    await destroyTerminalSessionRemote(sessionId)
  } finally {
    clearTerminalTakeoverByPane(paneId)
  }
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

  // Immediately hydrate captions for all persisted terminal tabs (even unmounted background ones)
  // and keep them live-synced whenever Agent status/title/mascot or pane metadata changes.
  const syncCaptions = () => {
    if (disposed) return
    syncAllTerminalPaneCaptions(tTerminal('title'))
  }
  syncCaptions()
  const offAgentStatuses = subscribeAgentStatuses(syncCaptions)
  const offTerminalPanes = subscribeTerminalPanes(syncCaptions)

  const offOpened = onAppEvent('biu:inspector-opened', (detail) => {
    const ids = extractOpenedTabIds(detail)
    if (!ids) return
    hasOpenedPanesSnapshot = true
    openedTerminalPaneIds.clear()
    for (const id of ids) {
      if (isTerminalPaneId(id)) openedTerminalPaneIds.add(id)
    }
    syncCaptions()
  })

  void probeTerminalSupport().then((status) => {
    if (disposed || !status.supported) return
    registerTerminalSlot()
    void reconcileTerminalSessionsFromHost(tTerminal('title'))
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
    openedTerminalPaneIds.delete(paneId)
    clearTerminalPaneRuntimeState(paneId)
    removeTerminalPaneMeta(paneId)
    clearTerminalCaption(paneId)
    void (async () => {
      try {
        await destroyTerminalSessionRemote(sessionId)
      } finally {
        clearTerminalTakeoverByPane(paneId)
      }
    })()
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
    const terminalPaneIds = [...paneIds].filter(isTerminalPaneId)
    if (terminalPaneIds.length === 0) {
      if (agentId) clearTerminalTakeoverByAgent(agentId)
      return
    }
    for (const paneId of terminalPaneIds) {
      void releaseTerminalPane(paneId)
    }
  })

  ctx.effect(() => {
    return () => {
      disposed = true
      offAgentStatuses()
      offTerminalPanes()
      offOpened()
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
