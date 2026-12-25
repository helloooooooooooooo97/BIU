import { Suspense, lazy } from 'react'
import type { Context } from 'cordis'
import { CommandLineIcon } from '@heroicons/react/16/solid'
import { disposeSlot, type SlotProps } from '@biu/web-slots'
import { emitAppEvent, onAppEvent, type OpenTerminalTabEventDetail } from '@biu/web-client/app-events'
import { registerWorkspaceCache } from '@biu/web-client/cache'
import {
  getAgentStatus,
  getAgentTerminalBinding,
  subscribeAgentStatuses,
  switchAgentEngine,
} from '@biu/web-client/agent-status'
import {
  findChatInlineTerminalByPaneId,
  getChatInlineTerminal,
  getChatInlineTerminalsSnapshot,
  openChatInlineTerminalSession,
  removeChatInlineTerminal,
  setChatInlineTerminalActive,
} from '@biu/web-client/chat-terminal-mode'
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
  probeTerminalSupport,
  reconcileTerminalSessionsFromHost,
  removeTerminalPaneMeta,
  subscribeTerminalPanes,
  syncAllTerminalPaneCaptions,
  syncTerminalPaneCaption,
  upsertTerminalPaneMeta,
} from './terminal-store.ts'

const LazyTerminalWorkbenchPane = lazy(() => import('./terminal-pane.tsx'))
const LazyChatInlineTerminalPane = lazy(() => import('./chat-inline-terminal-pane.tsx'))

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

function ChatInlineTerminalEntry(props: SlotProps) {
  const paneId = typeof props.paneId === 'string' ? props.paneId : ''
  const agentId = typeof props.agentId === 'string' ? props.agentId : ''
  const active = typeof props.active === 'boolean' ? props.active : true
  const focused = typeof props.focused === 'boolean' ? props.focused : active
  const onBackToChat = typeof props.onBackToChat === 'function' ? (props.onBackToChat as () => void) : undefined
  if (!paneId || !agentId) return null
  return (
    <Suspense fallback={<div className="biu-terminal-loading">{tTerminal('status.connecting')}</div>}>
      <LazyChatInlineTerminalPane
        paneId={paneId}
        agentId={agentId}
        active={active}
        focused={focused}
        onBackToChat={onBackToChat}
      />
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

function openPreparedTerminalPane(
  paneId: string,
  detail: ExtendedOpenTerminalTabDetail | undefined,
  opts: {
    cliId?: string
    agentId?: string
    title?: string
    cwd?: string
    pendingCommand?: string
    incrementLaunchSeq?: boolean
  },
): string {
  const launcher = findTerminalCliLauncher(opts.cliId)
  const agentSnap = opts.agentId ? getAgentStatus(opts.agentId) : null
  const mode = detail?.mode ?? (opts.cliId ? 'interactive' : 'shell')
  const fallbackTitle =
    agentSnap?.title?.trim() ||
    opts.title?.trim() ||
    detail?.title?.trim() ||
    (launcher
      ? mode === 'install'
        ? tTerminal('cli.installTitle', { label: launcher.label })
        : launcher.label
      : tTerminal('title'))
  const cwd = opts.cwd?.trim() || detail?.cwd?.trim() || undefined
  const launchSeq = opts.incrementLaunchSeq ? ++terminalLaunchSeqCounter : undefined

  upsertTerminalPaneMeta(paneId, {
    title: fallbackTitle,
    titleLocked: Boolean(opts.agentId || opts.title?.trim() || detail?.title?.trim() || launcher),
    cliId: launcher?.id ?? opts.cliId,
    cwd,
    agentId: opts.agentId,
    ...(opts.pendingCommand !== undefined ? { pendingCommand: opts.pendingCommand } : {}),
    ...(launchSeq !== undefined ? { launchSeq } : {}),
  })
  openedTerminalPaneIds.add(paneId)
  syncTerminalPaneCaption(paneId, fallbackTitle)
  focusTerminalTab(paneId, detail)
  return paneId
}

export function openTerminalWorkbenchTab(detail?: ExtendedOpenTerminalTabDetail): string {
  const mode = detail?.mode ?? (detail?.cliId ? 'interactive' : 'shell')
  const launcher = findTerminalCliLauncher(detail?.cliId)
  const boundAgentId = mode === 'interactive' ? detail?.agentId?.trim() || undefined : undefined
  const reuseExisting = detail?.reuseExisting !== false
  const requestedTerminalId = detail?.terminalId?.trim() || undefined
  const provisionedSessionId = detail?.terminalSessionId?.trim() || undefined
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

  // Bound external CLI (`agy`, `claude-code`, `codex`, `gemini`, ...):
  // Host `POST /api/agents/:id/engine` owns the atomic transition & PTY provisioning.
  if (boundAgentId && isExternalCliTakeover(boundAgentId, launcher?.id ?? detail?.cliId)) {
    const existingBinding = getAgentTerminalBinding(boundAgentId)
    const existingCliId = normalizeTerminalCliId(existingBinding?.cliId)

    // 1) Already provisioned via `switchAgentEngine`: open/focus the returned pane directly.
    if (provisionedSessionId) {
      const paneId = buildTerminalPaneId(provisionedSessionId)
      const isSameAlreadyOpen =
        reuseExisting &&
        existingBinding?.terminalSessionId === provisionedSessionId &&
        openedTerminalPaneIds.has(paneId) &&
        normalizeTerminalCliId(getTerminalPaneMeta(paneId)?.cliId) === requestedCliId
      return openPreparedTerminalPane(paneId, detail, {
        cliId: launcher?.id ?? detail?.cliId,
        agentId: boundAgentId,
        incrementLaunchSeq: !isSameAlreadyOpen,
      })
    }

    // 2) Same external CLI is already live on Host -> reuse/focus its pane immediately.
    if (reuseExisting && existingBinding && existingCliId && existingCliId === requestedCliId) {
      const paneId = buildTerminalPaneId(existingBinding.terminalSessionId)
      return openPreparedTerminalPane(paneId, detail, {
        cliId: existingBinding.cliId,
        agentId: boundAgentId,
        incrementLaunchSeq: false,
      })
    }

    // 3) Otherwise invoke Host atomic `switchAgentEngine` first, then open/focus the provisioned pane.
    const targetCli = launcher?.id ?? detail?.cliId?.trim() ?? ''
    const expectedPaneId = buildAgentTerminalPaneId(boundAgentId)
    void switchAgentEngine(boundAgentId, {
      kind: 'terminal-cli',
      cliId: targetCli,
      ...(detail?.cwd?.trim() ? { cwd: detail.cwd.trim() } : {}),
      ...(detail?.title?.trim() ? { title: detail.title.trim() } : {}),
    })
      .then((res) => {
        const sid = res.terminalSessionId ?? res.agentState.engine.terminal?.terminalSessionId
        const paneId = sid ? buildTerminalPaneId(sid) : expectedPaneId
        openPreparedTerminalPane(paneId, detail, {
          cliId: res.terminalSession?.cliId ?? targetCli,
          agentId: boundAgentId,
          title: res.terminalSession?.title,
          cwd: res.terminalSession?.cwd,
          incrementLaunchSeq: true,
        })
      })
      .catch((error: unknown) => {
        detail?.onError?.(error instanceof Error ? error.message : String(error))
      })
    return expectedPaneId
  }

  // Plain shell, install command, or collaborative `biu attach`: open local shell/CLI tab directly.
  const sessionId = provisionedSessionId
    ? provisionedSessionId
    : boundAgentId
      ? buildAgentTerminalSessionId(boundAgentId)
      : requestedTerminalId
        ? extractTerminalSessionId(requestedTerminalId)
        : generateTerminalSessionId()
  const paneId = boundAgentId && !provisionedSessionId
    ? buildAgentTerminalPaneId(boundAgentId)
    : buildTerminalPaneId(sessionId)
  const command = resolveTerminalLaunchCommand(detail?.cliId, mode, detail?.initialCommand)
  return openPreparedTerminalPane(paneId, detail, {
    cliId: launcher?.id,
    agentId: boundAgentId,
    pendingCommand: command,
    incrementLaunchSeq: Boolean(boundAgentId),
  })
}

function openPreparedInlineTerminalPane(
  paneId: string,
  agentId: string,
  detail: ExtendedOpenTerminalTabDetail | undefined,
  opts: {
    cliId?: string
    title?: string
    cwd?: string
    pendingCommand?: string
    incrementLaunchSeq?: boolean
  },
): string {
  const launcher = findTerminalCliLauncher(opts.cliId)
  const agentSnap = getAgentStatus(agentId)
  const mode = detail?.mode ?? (opts.cliId ? 'interactive' : 'shell')
  const fallbackTitle =
    agentSnap?.title?.trim() ||
    opts.title?.trim() ||
    detail?.title?.trim() ||
    (launcher
      ? mode === 'install'
        ? tTerminal('cli.installTitle', { label: launcher.label })
        : launcher.label
      : tTerminal('title'))
  const cwd = opts.cwd?.trim() || detail?.cwd?.trim() || undefined
  const launchSeq = opts.incrementLaunchSeq ? ++terminalLaunchSeqCounter : undefined
  const effectiveCliId = launcher?.id ?? opts.cliId

  upsertTerminalPaneMeta(paneId, {
    title: fallbackTitle,
    titleLocked: true,
    cliId: effectiveCliId,
    cwd,
    agentId,
    ...(opts.pendingCommand !== undefined ? { pendingCommand: opts.pendingCommand } : {}),
    ...(launchSeq !== undefined ? { launchSeq } : {}),
  })
  openChatInlineTerminalSession({
    agentId,
    paneId,
    cliId: effectiveCliId,
    cwd,
    title: fallbackTitle,
    active: true,
  })
  detail?.onOpened?.(paneId)
  return paneId
}

export function openChatInlineTerminal(detail?: ExtendedOpenTerminalTabDetail): string {
  const boundAgentId = detail?.agentId?.trim() || ''
  if (!boundAgentId) {
    return openTerminalWorkbenchTab(detail)
  }

  const mode = detail?.mode ?? (detail?.cliId ? 'interactive' : 'shell')
  const launcher = findTerminalCliLauncher(detail?.cliId)
  const reuseExisting = detail?.reuseExisting !== false
  const provisionedSessionId = detail?.terminalSessionId?.trim() || undefined
  const requestedCliId = normalizeTerminalCliId(launcher?.id ?? detail?.cliId)
  const existingInline = getChatInlineTerminal(boundAgentId)

  // Bound external CLI (`agy`, `claude-code`, `codex`, `gemini`, ...):
  // Host `POST /api/agents/:id/engine` owns the atomic transition & PTY provisioning.
  if (isExternalCliTakeover(boundAgentId, launcher?.id ?? detail?.cliId)) {
    const existingBinding = getAgentTerminalBinding(boundAgentId)
    const existingCliId = normalizeTerminalCliId(existingBinding?.cliId)

    if (provisionedSessionId) {
      const paneId = buildTerminalPaneId(provisionedSessionId)
      const isSameAlreadyOpen =
        reuseExisting &&
        existingBinding?.terminalSessionId === provisionedSessionId &&
        existingInline?.paneId === paneId &&
        normalizeTerminalCliId(getTerminalPaneMeta(paneId)?.cliId) === requestedCliId
      return openPreparedInlineTerminalPane(paneId, boundAgentId, detail, {
        cliId: launcher?.id ?? detail?.cliId,
        incrementLaunchSeq: !isSameAlreadyOpen,
      })
    }

    if (reuseExisting && existingBinding && existingCliId && existingCliId === requestedCliId) {
      const paneId = buildTerminalPaneId(existingBinding.terminalSessionId)
      return openPreparedInlineTerminalPane(paneId, boundAgentId, detail, {
        cliId: existingBinding.cliId,
        incrementLaunchSeq: false,
      })
    }

    const targetCli = launcher?.id ?? detail?.cliId?.trim() ?? ''
    const expectedPaneId = buildAgentTerminalPaneId(boundAgentId)
    void switchAgentEngine(boundAgentId, {
      kind: 'terminal-cli',
      cliId: targetCli,
      ...(detail?.cwd?.trim() ? { cwd: detail.cwd.trim() } : {}),
      ...(detail?.title?.trim() ? { title: detail.title.trim() } : {}),
    })
      .then((res) => {
        const sid = res.terminalSessionId ?? res.agentState.engine.terminal?.terminalSessionId
        const paneId = sid ? buildTerminalPaneId(sid) : expectedPaneId
        openPreparedInlineTerminalPane(paneId, boundAgentId, detail, {
          cliId: res.terminalSession?.cliId ?? targetCli,
          title: res.terminalSession?.title,
          cwd: res.terminalSession?.cwd,
          incrementLaunchSeq: true,
        })
      })
      .catch((error: unknown) => {
        detail?.onError?.(error instanceof Error ? error.message : String(error))
      })
    return expectedPaneId
  }

  // Collaborative `biu attach` or local shell bound to this agent: open inline without touching right workbench.
  const sessionId = provisionedSessionId || buildAgentTerminalSessionId(boundAgentId)
  const paneId = provisionedSessionId ? buildTerminalPaneId(sessionId) : buildAgentTerminalPaneId(boundAgentId)
  const isSameInline =
    reuseExisting &&
    existingInline?.paneId === paneId &&
    normalizeTerminalCliId(existingInline.cliId ?? getTerminalPaneMeta(paneId)?.cliId) === requestedCliId
  if (isSameInline) {
    return openPreparedInlineTerminalPane(paneId, boundAgentId, detail, {
      cliId: launcher?.id ?? detail?.cliId,
      incrementLaunchSeq: false,
    })
  }
  const command = resolveTerminalLaunchCommand(detail?.cliId, mode, detail?.initialCommand)
  return openPreparedInlineTerminalPane(paneId, boundAgentId, detail, {
    cliId: launcher?.id ?? detail?.cliId,
    pendingCommand: command,
    incrementLaunchSeq: true,
  })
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
    const inlineHandle = ctx.slots.place('chat-inline-terminal', ChatInlineTerminalEntry, {
      key: 'chat-inline-terminal',
      order: 10,
    })
    slotDispose = () => {
      void disposeSlot(handle)
      void disposeSlot(inlineHandle)
    }
    return true
  }

  const syncCaptions = () => {
    if (disposed) return
    syncAllTerminalPaneCaptions(tTerminal('title'), openedTerminalPaneIds)
  }
  syncCaptions()
  const offAgentStatuses = subscribeAgentStatuses(() => {
    if (disposed) return
    // If an agent's engine switched away from a previously bound terminal-cli pane (or migrated to a new terminalSessionId),
    // close the superseded pane cleanly.
    for (const paneId of [...openedTerminalPaneIds]) {
      const meta = getTerminalPaneMeta(paneId)
      const boundAgentId = meta?.agentId ?? extractAgentIdFromTerminalPaneId(paneId)
      if (!boundAgentId || !isExternalCliTakeover(boundAgentId, meta?.cliId)) continue
      const snap = getAgentStatus(boundAgentId)
      if (!snap) continue
      const binding = getAgentTerminalBinding(boundAgentId)
      const sessionId = meta?.sessionId ?? extractTerminalSessionId(paneId)
      if (!binding || binding.terminalSessionId !== sessionId) {
        openedTerminalPaneIds.delete(paneId)
        clearTerminalPaneRuntimeState(paneId)
        removeTerminalPaneMeta(paneId)
        clearTerminalCaption(paneId)
        emitAppEvent('biu:workbench-pane-closed', paneId)
      }
    }
    for (const entry of [...getChatInlineTerminalsSnapshot().values()]) {
      const meta = getTerminalPaneMeta(entry.paneId)
      const effectiveCliId = entry.cliId ?? meta?.cliId
      if (!isExternalCliTakeover(entry.agentId, effectiveCliId)) continue
      const snap = getAgentStatus(entry.agentId)
      if (!snap) continue
      const binding = getAgentTerminalBinding(entry.agentId)
      const sessionId = meta?.sessionId ?? extractTerminalSessionId(entry.paneId)
      if (!binding || binding.terminalSessionId !== sessionId) {
        removeChatInlineTerminal(entry.agentId)
        clearTerminalPaneRuntimeState(entry.paneId)
        removeTerminalPaneMeta(entry.paneId)
      }
    }
    syncCaptions()
  })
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

  const offOpenChatInline = onAppEvent('biu:open-chat-terminal', (rawDetail) => {
    const detail = rawDetail as ExtendedOpenTerminalTabDetail | undefined
    const cached = getTerminalSupportSnapshot()
    if (cached?.supported) {
      registerTerminalSlot()
      openChatInlineTerminal(detail)
      return
    }
    void probeTerminalSupport().then((status) => {
      if (!status.supported) {
        detail?.onError?.('Terminal is not supported in this environment')
        return
      }
      registerTerminalSlot()
      openChatInlineTerminal(detail)
    })
  })

  const offClosed = onAppEvent('biu:inspector-pane-closed', (rawId) => {
    const paneId = typeof rawId === 'string' ? rawId : ''
    if (!paneId || !isTerminalPaneId(paneId)) return
    const meta = getTerminalPaneMeta(paneId)
    const boundAgentId = meta?.agentId ?? extractAgentIdFromTerminalPaneId(paneId)
    const binding = boundAgentId ? getAgentTerminalBinding(boundAgentId) : null
    const sessionId = meta?.sessionId ?? extractTerminalSessionId(paneId)
    const effectiveCliId =
      meta?.cliId ?? (binding?.terminalSessionId === sessionId ? binding.cliId : undefined)

    openedTerminalPaneIds.delete(paneId)
    clearTerminalPaneRuntimeState(paneId)
    // Bound external CLI (`agy` / `claude-code` / `codex` / `gemini` / ...):
    // Closing the tab ONLY detaches the view so the daemon PTY keeps running in the background.
    if (isExternalCliTakeover(boundAgentId, effectiveCliId)) {
      return
    }

    // Plain shell or `biu attach` tab: destroy PTY & clean up metadata.
    removeTerminalPaneMeta(paneId)
    clearTerminalCaption(paneId)
    void destroyTerminalSessionRemote(sessionId)
  })

  const offFocus = onAppEvent('biu:focus-terminal-tab', (detail) => {
    const paneId = detail?.paneId
    if (!paneId || !isTerminalPaneId(paneId)) return
    const inlineEntry = findChatInlineTerminalByPaneId(paneId)
    if (inlineEntry && !openedTerminalPaneIds.has(paneId)) {
      registerTerminalSlot()
      setChatInlineTerminalActive(inlineEntry.agentId, true)
      return
    }
    openedTerminalPaneIds.add(paneId)
    syncTerminalPaneCaption(paneId, tTerminal('title'))
    focusTerminalTab(paneId)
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
      offOpenChatInline()
      offClosed()
      offFocus()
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
