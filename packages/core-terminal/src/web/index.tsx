import { Suspense, lazy } from 'react'
import type { Context } from 'cordis'
import { CommandLineIcon } from '@heroicons/react/16/solid'
import { disposeSlot, type SlotProps } from '@biu/web-slots'
import { emitAppEvent, onAppEvent, type OpenTerminalTabEventDetail } from '@biu/web-client/app-events'
import { registerWorkspaceCache } from '@biu/web-client/cache'
import { getAgentStatus, subscribeAgentStatuses } from '@biu/web-client/agent-status'
import {
  clearTerminalTakeoverByAgent,
  clearTerminalTakeoverByPane,
  getTerminalTakeoverForAgent,
} from '@biu/web-client/terminal-takeover'
import {
  TERMINAL_TAB_ID,
  buildAgentTerminalPaneId,
  buildAgentTerminalSessionId,
  buildTerminalPaneId,
  extractAgentIdFromTerminalPaneId,
  extractTerminalSessionId,
  findTerminalCliLauncher,
  isTerminalPaneId,
  normalizeTerminalCliId,
  resolveTerminalLaunchCommand,
} from '../shared/index.ts'
import './locales/index.ts'
import { tTerminal } from './locales/index.ts'
import {
  clearTerminalCaption,
  clearTerminalPaneRuntimeState,
  destroyTerminalSessionRemote,
  getTerminalPaneMeta,
  getTerminalSupportSnapshot,
  handleTerminalSessionExit,
  isExternalCliTakeover,
  publishTerminalTakeoverForPane,
  probeTerminalSupport,
  reconcileTerminalSessionsFromHost,
  removeTerminalPaneMeta,
  subscribeTerminalPanes,
  syncAllTerminalPaneCaptions,
  syncTerminalPaneCaption,
  upsertTerminalPaneMeta,
} from './terminal-store.ts'

const LazyTerminalWorkbenchPane = lazy(() => import('./terminal-pane.tsx'))

function TerminalPaneEntry(props: SlotProps) {
  const paneId = typeof props.paneId === 'string' ? props.paneId : undefined
  const active = typeof props.active === 'boolean' ? props.active : true
  const focused = typeof props.focused === 'boolean' ? props.focused : active
  return (
    <Suspense fallback={<div className="biu-terminal-loading">{tTerminal('status.connecting')}</div>}>
      <LazyTerminalWorkbenchPane paneId={paneId} active={active} focused={focused} />
    </Suspense>
  )
}

function generateTerminalSessionId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

const openedTerminalPaneIds = new Set<string>()
let terminalLaunchSeqCounter = 0

registerWorkspaceCache('core-terminal-opened-panes', () => {
  openedTerminalPaneIds.clear()
})

function extractOpenedTabIds(detail: unknown): string[] | null {
  if (Array.isArray(detail)) {
    return detail.filter((id): id is string => typeof id === 'string')
  }
  if (detail && typeof detail === 'object' && Array.isArray((detail as { opened?: unknown }).opened)) {
    return ((detail as { opened: unknown[] }).opened).filter((id): id is string => typeof id === 'string')
  }
  return null
}

export type TerminalSplitDirection = 'right' | 'left' | 'top' | 'bottom' | 'up' | 'down'

export type ExtendedOpenTerminalTabDetail = Omit<OpenTerminalTabEventDetail, 'split'> & {
  split?: TerminalSplitDirection
  ratio?: number
  sourcePaneId?: string
  focus?: boolean
  pin?: boolean
  terminalId?: string
  reuseExisting?: boolean
  onOpened?: (paneId: string) => void
  onError?: (error: string) => void
}

function normalizeTerminalSplit(split?: TerminalSplitDirection): 'right' | 'left' | 'top' | 'bottom' | undefined {
  if (!split) return undefined
  if (split === 'up') return 'top'
  if (split === 'down') return 'bottom'
  if (split === 'right' || split === 'left' || split === 'top' || split === 'bottom') return split
  return undefined
}

export function openTerminalWorkbenchTab(detail?: ExtendedOpenTerminalTabDetail): string {
  const mode = detail?.mode ?? (detail?.cliId ? 'interactive' : 'shell')
  const launcher = findTerminalCliLauncher(detail?.cliId)
  const boundAgentId = mode === 'interactive' ? detail?.agentId?.trim() || undefined : undefined
  const reuseExisting = detail?.reuseExisting !== false
  const requestedTerminalId = detail?.terminalId?.trim() || undefined
  const requestedCliId = normalizeTerminalCliId(launcher?.id ?? detail?.cliId)

  if (requestedTerminalId) {
    const requestedPaneId = isTerminalPaneId(requestedTerminalId)
      ? requestedTerminalId
      : buildTerminalPaneId(requestedTerminalId)
    if (reuseExisting && openedTerminalPaneIds.has(requestedPaneId)) {
      focusTerminalTab(requestedPaneId, detail)
      return requestedPaneId
    }
  }

  const sessionId = boundAgentId
    ? buildAgentTerminalSessionId(boundAgentId)
    : requestedTerminalId
      ? extractTerminalSessionId(requestedTerminalId)
      : generateTerminalSessionId()
  const paneId = boundAgentId ? buildAgentTerminalPaneId(boundAgentId) : buildTerminalPaneId(sessionId)

  let nextLaunchSeq: number | undefined
  let pendingLegacyDestroy: Promise<void> | null = null
  if (boundAgentId) {
    const existingTakeover = getTerminalTakeoverForAgent(boundAgentId)
    const reuseTargetPaneId = existingTakeover?.paneId || paneId
    const existingMeta = getTerminalPaneMeta(reuseTargetPaneId)
    const deterministicMeta = reuseTargetPaneId === paneId ? existingMeta : getTerminalPaneMeta(paneId)
    const existingCliId = normalizeTerminalCliId(existingTakeover?.cliId ?? existingMeta?.cliId)
    const isSameCli = Boolean(requestedCliId && existingCliId && requestedCliId === existingCliId)
    const isLiveOrOpen = Boolean(existingTakeover) || openedTerminalPaneIds.has(reuseTargetPaneId)

    // Same CLI already live (even if tab was closed/detached or uses a legacy random sessionId) or open ->
    // focus/re-attach the ACTUAL existing pane without spawning an empty bare shell on a new paneId!
    if (reuseExisting && isSameCli && isLiveOrOpen) {
      if (!existingMeta?.cliId || !existingMeta?.agentId) {
        upsertTerminalPaneMeta(reuseTargetPaneId, {
          title: existingMeta?.title || existingTakeover?.title || detail?.title?.trim() || tTerminal('title'),
          titleLocked: true,
          cliId: launcher?.id ?? existingTakeover?.cliId,
          cwd: existingMeta?.cwd ?? (detail?.cwd?.trim() || undefined),
          agentId: boundAgentId,
        })
      }
      openedTerminalPaneIds.add(reuseTargetPaneId)
      syncTerminalPaneCaption(reuseTargetPaneId, tTerminal('title'))
      focusTerminalTab(reuseTargetPaneId, detail)
      return reuseTargetPaneId
    }

    // Switching to a different CLI while an existing live takeover (or open tab) exists for this Agent:
    // destroy/release the old PTY first before restarting on the deterministic `terminal::agent-<agentId>` pane.
    if (existingTakeover && existingCliId && requestedCliId !== existingCliId) {
      clearTerminalTakeoverByAgent(boundAgentId)
      clearTerminalPaneRuntimeState(existingTakeover.paneId)
      if (existingTakeover.paneId !== paneId) {
        openedTerminalPaneIds.delete(existingTakeover.paneId)
        removeTerminalPaneMeta(existingTakeover.paneId)
        clearTerminalCaption(existingTakeover.paneId)
        emitAppEvent('biu:workbench-pane-closed', existingTakeover.paneId)
      }
      const isLegacySessionSwitch = existingTakeover.sessionId !== sessionId
      const destroyTask = destroyTerminalSessionRemote(
        existingTakeover.sessionId,
        isLegacySessionSwitch ? [sessionId] : undefined,
      )
      if (isLegacySessionSwitch) {
        pendingLegacyDestroy = destroyTask
      }
    } else if (
      deterministicMeta &&
      requestedCliId &&
      (!normalizeTerminalCliId(deterministicMeta.cliId) ||
        normalizeTerminalCliId(deterministicMeta.cliId) !== requestedCliId) &&
      openedTerminalPaneIds.has(paneId)
    ) {
      clearTerminalPaneRuntimeState(paneId)
      void destroyTerminalSessionRemote(
        deterministicMeta.sessionId,
        deterministicMeta.sessionId !== sessionId ? [sessionId] : undefined,
      )
    }

    // Always assign a strictly monotonic module-level launchSeq so releasing + immediately
    // re-opening the same deterministic paneId (e.g. engine-switch confirm dialog) still
    // forces TerminalCanvas to remount cleanly even if React batches close + open.
    nextLaunchSeq = ++terminalLaunchSeqCounter
  }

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
    ...(nextLaunchSeq !== undefined ? { launchSeq: nextLaunchSeq } : {}),
  })
  openedTerminalPaneIds.add(paneId)
  syncTerminalPaneCaption(paneId, fallbackTitle)
  // Lock the Web composer immediately (before the WS connects) for external CLI takeovers.
  publishTerminalTakeoverForPane(paneId)

  if (pendingLegacyDestroy) {
    const expectedLaunchSeq = nextLaunchSeq
    void (async () => {
      await pendingLegacyDestroy
      if (expectedLaunchSeq !== undefined && getTerminalPaneMeta(paneId)?.launchSeq !== expectedLaunchSeq) {
        return
      }
      focusTerminalTab(paneId, detail)
    })()
  } else {
    focusTerminalTab(paneId, detail)
  }
  return paneId
}

function focusTerminalTab(paneId: string, detail?: ExtendedOpenTerminalTabDetail): void {
  const split = normalizeTerminalSplit(detail?.split)
  const payload: Record<string, unknown> = { tabId: paneId }
  if (split) payload.split = split
  if (typeof detail?.ratio === 'number' && Number.isFinite(detail.ratio)) payload.ratio = detail.ratio
  if (typeof detail?.sourcePaneId === 'string' && detail.sourcePaneId.trim()) {
    payload.sourcePaneId = detail.sourcePaneId.trim()
  }
  if (typeof detail?.focus === 'boolean') payload.focus = detail.focus
  if (typeof detail?.pin === 'boolean') payload.pin = detail.pin
  emitAppEvent('biu:workbench-open')
  emitAppEvent('biu:workbench-tab', payload as { tabId: string })
  detail?.onOpened?.(paneId)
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
    syncAllTerminalPaneCaptions(tTerminal('title'), openedTerminalPaneIds)
  }
  syncCaptions()
  const offAgentStatuses = subscribeAgentStatuses(syncCaptions)
  const offTerminalPanes = subscribeTerminalPanes(syncCaptions)

  const offOpened = onAppEvent('biu:inspector-opened', (detail) => {
    const ids = extractOpenedTabIds(detail)
    if (!ids) return
    openedTerminalPaneIds.clear()
    for (const id of ids) {
      if (isTerminalPaneId(id)) openedTerminalPaneIds.add(id)
    }
    syncCaptions()
  })

  void probeTerminalSupport().then((status) => {
    if (disposed || !status.supported) return
    registerTerminalSlot()
    void reconcileTerminalSessionsFromHost(tTerminal('title'), openedTerminalPaneIds)
  })

  const offOpen = onAppEvent('biu:open-terminal-tab', (rawDetail) => {
    const detail = rawDetail as ExtendedOpenTerminalTabDetail | undefined
    const cached = getTerminalSupportSnapshot()
    if (cached?.supported) {
      const newlyRegistered = registerTerminalSlot()
      if (newlyRegistered && typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => openTerminalWorkbenchTab(detail))
      } else {
        openTerminalWorkbenchTab(detail)
      }
      return
    }
    void probeTerminalSupport().then((status) => {
      if (!status.supported) {
        detail?.onError?.('Terminal is not supported in this environment')
        return
      }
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
    const meta = getTerminalPaneMeta(paneId)
    const boundAgentId = meta?.agentId ?? extractAgentIdFromTerminalPaneId(paneId)
    const takeover = boundAgentId ? getTerminalTakeoverForAgent(boundAgentId) : null
    const effectiveCliId = meta?.cliId ?? (takeover?.paneId === paneId ? takeover.cliId : undefined)

    openedTerminalPaneIds.delete(paneId)
    clearTerminalPaneRuntimeState(paneId)
    // Bound external CLI (agy / claude-code / codex / gemini / ...):
    // Closing the tab ONLY detaches the view so the CLI keeps running in the background daemon,
    // sidebar status ring stays live, and Web composer stays in takeover mode.
    if (isExternalCliTakeover(boundAgentId, effectiveCliId)) {
      return
    }

    // Unbound plain shell OR `biu` (`biu attach`) tab: destroy PTY & clean up metadata.
    const sessionId = meta?.sessionId ?? extractTerminalSessionId(paneId)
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
    openedTerminalPaneIds.add(paneId)
    // Re-sync caption before focusing so re-opening a previously closed/detached tab
    // immediately displays the bound Agent's mascot, status ring, title, and CLI icon.
    syncTerminalPaneCaption(paneId, tTerminal('title'))
    focusTerminalTab(paneId)
  })

  const offRelease = onAppEvent('biu:release-terminal-takeover', (detail) => {
    const agentId = detail?.agentId?.trim()
    const paneIds = new Set<string>()
    if (detail?.paneId) paneIds.add(detail.paneId)
    if (agentId) {
      const info = getTerminalTakeoverForAgent(agentId)
      if (info) paneIds.add(info.paneId)
      const deterministicPaneId = buildAgentTerminalPaneId(agentId)
      if (getTerminalPaneMeta(deterministicPaneId)) {
        paneIds.add(deterministicPaneId)
      }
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

  const offSessionExit = onAppEvent('biu:terminal-session-exit', (detail) => {
    if (disposed || !detail) return
    handleTerminalSessionExit(detail, tTerminal('title'))
  })

  if (typeof ctx.inject === 'function') {
    ctx.inject(['snapshot' as never], (inner) => {
      const snap = inner.get('snapshot' as never) as
        | { onMessage?: (type: string, handler: (payload: unknown) => void) => () => void }
        | undefined
      if (typeof snap?.onMessage !== 'function') return
      return snap.onMessage('terminal/session-exit', (payload) => {
        if (disposed || !payload || typeof payload !== 'object') return
        const p = payload as { sessionId?: string; agentId?: string; exitCode?: number }
        handleTerminalSessionExit(p, tTerminal('title'))
      })
    })
  }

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
      offSessionExit()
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
