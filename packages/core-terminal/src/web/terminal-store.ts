import { createExternalStore } from '@biu/web-client/external-store'
import { registerWorkspaceCache } from '@biu/web-client/cache'
import { readStorageJson, writeStorageJson } from '@biu/web-client/client-storage'
import { apiJson } from '@biu/web-client/api-client'
import { emitAppEvent } from '@biu/web-client/app-events'
import {
  getAgentStatus,
  type AgentActivityState,
  type AgentStatusMascot,
} from '@biu/web-client/agent-status'
import {
  clearTerminalTakeoverByAgent,
  clearTerminalTakeoverByPane,
  getTerminalTakeoverForAgent,
  getTerminalTakeoversSnapshot,
  resetTerminalTakeovers,
  setTerminalTakeover,
} from '@biu/web-client/terminal-takeover'
import {
  buildTerminalPaneId,
  extractAgentIdFromTerminalPaneId,
  extractTerminalSessionId,
  findTerminalCliLauncher,
  formatBiuContextSnippet,
  normalizeTerminalCliId,
  type BiuContextSnippetInput,
  type TerminalSessionSummary,
  type TerminalStatusResponse,
} from '../shared/index.ts'

export interface TerminalPaneMeta {
  paneId: string
  sessionId: string
  title: string
  titleLocked: boolean
  cliId?: string
  cwd?: string
  agentId?: string
  /** 仅内存中一次性消费，不持久化到 localStorage，防止刷新页面重复执行安装或启动命令 */
  pendingCommand?: string
  /** 仅内存中的启动代次；同 paneId 切换不同 CLI 时递增，触发 TerminalCanvas 干净重建 */
  launchSeq?: number
  updatedAt: number
}

interface PersistedTerminalPaneMeta {
  paneId: string
  sessionId: string
  title: string
  titleLocked: boolean
  cliId?: string
  cwd?: string
  agentId?: string
  updatedAt: number
}

const STORAGE_KEY = 'biu.terminal.panes.v1'
const MAX_PERSISTED_PANES = 40

function loadPersistedPanes(): Map<string, TerminalPaneMeta> {
  const raw = readStorageJson<PersistedTerminalPaneMeta[] | null>(STORAGE_KEY, null)
  const map = new Map<string, TerminalPaneMeta>()
  if (!Array.isArray(raw)) return map
  for (const item of raw) {
    if (!item || typeof item.paneId !== 'string' || !item.paneId.trim()) continue
    map.set(item.paneId, {
      paneId: item.paneId,
      sessionId: typeof item.sessionId === 'string' && item.sessionId ? item.sessionId : extractTerminalSessionId(item.paneId),
      title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : '终端',
      titleLocked: Boolean(item.titleLocked),
      cliId: typeof item.cliId === 'string' && item.cliId.trim() ? item.cliId.trim() : undefined,
      cwd: typeof item.cwd === 'string' && item.cwd.trim() ? item.cwd.trim() : undefined,
      agentId:
        (typeof item.agentId === 'string' && item.agentId.trim() ? item.agentId.trim() : undefined) ??
        extractAgentIdFromTerminalPaneId(item.paneId),
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : Date.now(),
    })
  }
  return map
}

function persistPanes(map: ReadonlyMap<string, TerminalPaneMeta>): void {
  const items: PersistedTerminalPaneMeta[] = Array.from(map.values())
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_PERSISTED_PANES)
    .map(({ pendingCommand: _omitCmd, launchSeq: _omitSeq, ...rest }) => rest)
  writeStorageJson(STORAGE_KEY, items)
}

const paneStore = createExternalStore<ReadonlyMap<string, TerminalPaneMeta>>(loadPersistedPanes())
const supportStore = createExternalStore<TerminalStatusResponse | null>(null)
const runtimeStateByPane = new Map<string, { connState: TerminalCaptionStatusDot; exitCode?: number }>()

/** Single source of truth for deriving a bound terminal tab's Agent status from runtime + agent snapshot. */
export function deriveBoundAgentStatus(
  agentState: AgentActivityState | undefined,
  runtime?: { connState: TerminalCaptionStatusDot; exitCode?: number },
): AgentActivityState {
  if (
    runtime &&
    (runtime.connState === 'error' ||
      (runtime.connState === 'exited' && runtime.exitCode !== undefined && runtime.exitCode !== 0))
  ) {
    return 'error'
  }
  return agentState ?? 'idle'
}

export function setTerminalPaneRuntimeState(
  paneId: string,
  state: { connState: TerminalCaptionStatusDot; exitCode?: number },
  fallbackTitle = '终端',
): void {
  runtimeStateByPane.set(paneId, state)
  syncTerminalPaneCaption(paneId, fallbackTitle)
}

export function clearTerminalPaneRuntimeState(paneId: string): void {
  runtimeStateByPane.delete(paneId)
}

export function getTerminalPaneRuntimeState(
  paneId: string,
): { connState: TerminalCaptionStatusDot; exitCode?: number } | undefined {
  return runtimeStateByPane.get(paneId)
}

export function subscribeTerminalPanes(fn: () => void): () => void {
  return paneStore.subscribe(fn)
}

export function getTerminalPanesSnapshot(): ReadonlyMap<string, TerminalPaneMeta> {
  return paneStore.getSnapshot()
}

export function getTerminalPaneMeta(paneId: string): TerminalPaneMeta | undefined {
  return paneStore.getSnapshot().get(paneId)
}

export function upsertTerminalPaneMeta(
  paneId: string,
  patch: Partial<Omit<TerminalPaneMeta, 'paneId' | 'sessionId'>>,
): TerminalPaneMeta {
  const prevMap = paneStore.getSnapshot()
  const existing = prevMap.get(paneId)
  const sessionId = existing?.sessionId ?? extractTerminalSessionId(paneId)
  const next: TerminalPaneMeta = {
    paneId,
    sessionId,
    title: patch.title !== undefined ? patch.title.trim() || existing?.title || '终端' : (existing?.title ?? '终端'),
    titleLocked: patch.titleLocked !== undefined ? patch.titleLocked : (existing?.titleLocked ?? false),
    cliId: patch.cliId !== undefined ? patch.cliId || undefined : existing?.cliId,
    cwd: patch.cwd !== undefined ? patch.cwd || undefined : existing?.cwd,
    agentId:
      patch.agentId !== undefined
        ? patch.agentId.trim() || undefined
        : (existing?.agentId ?? extractAgentIdFromTerminalPaneId(paneId)),
    pendingCommand: patch.pendingCommand !== undefined ? patch.pendingCommand : existing?.pendingCommand,
    launchSeq: patch.launchSeq !== undefined ? patch.launchSeq : existing?.launchSeq,
    updatedAt: Date.now(),
  }
  const nextMap = new Map(prevMap)
  nextMap.set(paneId, next)
  paneStore.set(nextMap)
  persistPanes(nextMap)
  return next
}

export function peekTerminalPendingCommand(paneId: string): string | undefined {
  return paneStore.getSnapshot().get(paneId)?.pendingCommand
}

export function consumeTerminalPendingCommand(paneId: string, expectedCommand?: string): string | undefined {
  const existing = paneStore.getSnapshot().get(paneId)
  if (!existing?.pendingCommand) return undefined
  if (expectedCommand !== undefined && existing.pendingCommand !== expectedCommand) return undefined
  const cmd = existing.pendingCommand
  const nextMap = new Map(paneStore.getSnapshot())
  nextMap.set(paneId, { ...existing, pendingCommand: undefined })
  paneStore.set(nextMap)
  return cmd
}

export function removeTerminalPaneMeta(paneId: string): void {
  const prevMap = paneStore.getSnapshot()
  if (!prevMap.has(paneId)) return
  const nextMap = new Map(prevMap)
  nextMap.delete(paneId)
  paneStore.set(nextMap)
  persistPanes(nextMap)
}

/** External CLI terminal (NOT `biu`, which supports simultaneous Web + CLI dual-view) bound to an agent. */
export function isExternalCliTakeover(agentId?: string, cliId?: string): boolean {
  const normalizedCli = cliId?.trim().toLowerCase() ?? ''
  return Boolean(agentId?.trim() && normalizedCli && normalizedCli !== 'biu')
}

export function findTerminalPaneForAgent(
  agentId: string,
  opts?: { cliId?: string; openedPaneIds?: ReadonlySet<string> },
): TerminalPaneMeta | undefined {
  const targetAgent = agentId.trim()
  if (!targetAgent) return undefined
  const targetCli = opts?.cliId ? normalizeTerminalCliId(opts.cliId) : undefined
  let best: TerminalPaneMeta | undefined
  for (const meta of paneStore.getSnapshot().values()) {
    if (meta.agentId !== targetAgent) continue
    if (opts?.openedPaneIds && !opts.openedPaneIds.has(meta.paneId)) continue
    if (targetCli && normalizeTerminalCliId(meta.cliId) !== targetCli) continue
    if (!best || meta.updatedAt > best.updatedAt) best = meta
  }
  return best
}

let syncingCaptionsDepth = 0

/**
 * Push a terminal pane's latest caption (title, engine icon, and bound Agent status ring/mascot)
 * to `inspector-captions` even when the tab is currently unmounted in the background.
 */
export function syncTerminalPaneCaption(paneId: string, fallbackTitle = '终端'): void {
  const meta = paneStore.getSnapshot().get(paneId)
  const boundAgentId = meta?.agentId?.trim() || extractAgentIdFromTerminalPaneId(paneId) || ''
  if (!meta && !boundAgentId) return
  syncingCaptionsDepth += 1
  try {
    const runtime = runtimeStateByPane.get(paneId)
    const agentSnap = boundAgentId ? getAgentStatus(boundAgentId) : null
    const takeover = boundAgentId ? getTerminalTakeoverForAgent(boundAgentId) : null
    const effectiveCliId = meta?.cliId ?? (takeover?.paneId === paneId ? takeover.cliId : undefined)
    const boundTitle = agentSnap?.title?.trim() || ''
    const effectiveTitle =
      (boundAgentId ? boundTitle : '') || meta?.title || (takeover?.paneId === paneId ? takeover.title : '') || fallbackTitle
    if (meta && boundAgentId && boundTitle && (meta.title !== boundTitle || !meta.titleLocked)) {
      upsertTerminalPaneMeta(paneId, { title: boundTitle, titleLocked: true })
    }
    const boundStatus: AgentActivityState | undefined = boundAgentId
      ? deriveBoundAgentStatus(agentSnap?.state, runtime)
      : undefined
    reportTerminalCaption(
      paneId,
      effectiveTitle,
      effectiveCliId,
      boundAgentId ? undefined : runtime?.connState,
      meta?.cwd,
      boundAgentId && boundStatus
        ? {
            agentId: boundAgentId,
            status: boundStatus,
            mascot: agentSnap?.mascot,
            summary: agentSnap?.summary,
          }
        : undefined,
    )
  } finally {
    syncingCaptionsDepth -= 1
  }
}

export function syncAllTerminalPaneCaptions(fallbackTitle = '终端', extraPaneIds?: Iterable<string>): void {
  if (syncingCaptionsDepth > 0) return
  syncingCaptionsDepth += 1
  try {
    const paneIds = new Set<string>(paneStore.getSnapshot().keys())
    if (extraPaneIds) {
      for (const id of extraPaneIds) {
        if (id) paneIds.add(id)
      }
    }
    for (const paneId of paneIds) {
      syncTerminalPaneCaption(paneId, fallbackTitle)
    }
  } finally {
    syncingCaptionsDepth -= 1
  }
}

/**
 * Handle a Host WS `terminal/session-exit` broadcast even when the terminal pane is detached/unmounted:
 * immediately unlocks external CLI takeovers and marks runtime state as `exited` (preserving `exitCode`).
 */
export function handleTerminalSessionExit(
  detail: { sessionId?: string; agentId?: string; exitCode?: number },
  fallbackTitle = '终端',
): void {
  const sessionId = typeof detail.sessionId === 'string' ? detail.sessionId.trim() : ''
  const agentId = typeof detail.agentId === 'string' ? detail.agentId.trim() : ''
  const exitCode =
    typeof detail.exitCode === 'number' && Number.isFinite(detail.exitCode)
      ? detail.exitCode
      : undefined
  if (!sessionId && !agentId) return

  const matchedPaneIds = new Set<string>()
  const panes = paneStore.getSnapshot()
  if (sessionId) {
    const directPaneId = buildTerminalPaneId(sessionId)
    if (panes.has(directPaneId) || runtimeStateByPane.has(directPaneId) || extractAgentIdFromTerminalPaneId(directPaneId)) {
      matchedPaneIds.add(directPaneId)
    }
    for (const meta of panes.values()) {
      if (meta.sessionId === sessionId) matchedPaneIds.add(meta.paneId)
    }
    for (const takeover of getTerminalTakeoversSnapshot().values()) {
      if (takeover.sessionId === sessionId) {
        matchedPaneIds.add(takeover.paneId)
      }
    }
  }
  if (agentId) {
    const takeover = getTerminalTakeoverForAgent(agentId)
    if (takeover && (!sessionId || takeover.sessionId === sessionId)) {
      matchedPaneIds.add(takeover.paneId)
      clearTerminalTakeoverByAgent(agentId)
    }
  }

  for (const paneId of matchedPaneIds) {
    clearTerminalTakeoverByPane(paneId)
    setTerminalPaneRuntimeState(paneId, { connState: 'exited', exitCode }, fallbackTitle)
  }
}

/**
 * Reconcile persisted terminal panes & takeover locks against the Host's authoritative PTY list
 * (`GET /api/terminal/sessions`) so hard-refreshed background tabs immediately show bound Agent
 * info and restore external CLI takeover locks without waiting for the user to click each tab.
 */
export async function reconcileTerminalSessionsFromHost(
  fallbackTitle = '终端',
  openedPaneIds?: ReadonlySet<string>,
): Promise<TerminalSessionSummary[]> {
  try {
    const res = await apiJson<{ sessions?: TerminalSessionSummary[] }>('/api/terminal/sessions')
    const sessions = Array.isArray(res?.sessions) ? res.sessions : []
    const liveByPane = new Map<string, TerminalSessionSummary>()
    for (const session of sessions) {
      if (!session || typeof session.id !== 'string' || !session.id.trim()) continue
      const paneId = buildTerminalPaneId(session.id)
      liveByPane.set(paneId, session)
      const existing = paneStore.getSnapshot().get(paneId)
      const agentId = existing?.agentId ?? session.agentId?.trim() ?? extractAgentIdFromTerminalPaneId(paneId)
      const cliId = existing?.cliId ?? session.cliId?.trim() ?? undefined
      const agentSnap = agentId ? getAgentStatus(agentId) : null
      const nextTitle =
        (agentId ? agentSnap?.title?.trim() : '') ||
        (existing?.titleLocked ? existing.title : '') ||
        session.title?.trim() ||
        existing?.title ||
        fallbackTitle
      upsertTerminalPaneMeta(paneId, {
        title: nextTitle,
        titleLocked: Boolean(agentId || existing?.titleLocked || session.titleLocked),
        cliId,
        cwd: session.cwd?.trim() || existing?.cwd,
        agentId,
      })
      if (!session.exited && isExternalCliTakeover(agentId, cliId)) {
        publishTerminalTakeoverForPane(paneId)
      } else {
        clearTerminalTakeoverByPane(paneId)
      }
    }
    for (const [paneId, meta] of [...paneStore.getSnapshot().entries()]) {
      const liveSession = liveByPane.get(paneId)
      if (!liveSession) {
        clearTerminalTakeoverByPane(paneId)
        // Drop stale persisted meta when the session no longer exists on Host and is not an active open tab / pending launch.
        if (!meta.pendingCommand && !(openedPaneIds && openedPaneIds.has(paneId))) {
          removeTerminalPaneMeta(paneId)
        }
      } else if (liveSession.exited && !meta.pendingCommand && openedPaneIds && !openedPaneIds.has(paneId)) {
        clearTerminalTakeoverByPane(paneId)
        removeTerminalPaneMeta(paneId)
      }
    }
    syncAllTerminalPaneCaptions(fallbackTitle)
    return sessions
  } catch {
    syncAllTerminalPaneCaptions(fallbackTitle)
    return []
  }
}

/** Publish (or clear) the takeover entry for a pane according to its current meta. */
export function publishTerminalTakeoverForPane(paneId: string): void {
  const meta = paneStore.getSnapshot().get(paneId)
  if (!meta || !meta.agentId || !meta.cliId || !isExternalCliTakeover(meta.agentId, meta.cliId)) {
    clearTerminalTakeoverByPane(paneId)
    return
  }
  setTerminalTakeover({
    agentId: meta.agentId,
    paneId,
    sessionId: meta.sessionId,
    cliId: meta.cliId,
    cliLabel: findTerminalCliLauncher(meta.cliId)?.label ?? meta.cliId,
    title: meta.title,
  })
}

export type TerminalCaptionStatusDot = 'connected' | 'connecting' | 'reconnecting' | 'exited' | 'error'

export interface TerminalCaptionAgentBinding {
  agentId: string
  status: AgentActivityState
  mascot?: AgentStatusMascot
  summary?: string
}

export function reportTerminalCaption(
  paneId: string,
  title: string,
  cliId?: string,
  statusDot?: TerminalCaptionStatusDot,
  cwd?: string,
  agentBinding?: TerminalCaptionAgentBinding,
): void {
  const launcher = findTerminalCliLauncher(cliId)
  const trimmedCwd = typeof cwd === 'string' ? cwd.trim() : ''
  const boundAgentId = agentBinding?.agentId?.trim() || ''
  emitAppEvent('biu:inspector-caption', {
    id: paneId,
    label: title,
    icon: launcher ? launcher.iconKey : 'terminal',
    ...(boundAgentId
      ? {
          agentId: boundAgentId,
          agentStatus: agentBinding!.status,
          ...(agentBinding!.mascot ? { agentMascot: agentBinding!.mascot } : {}),
          ...(agentBinding!.summary ? { statusSummary: agentBinding!.summary } : {}),
        }
      : statusDot
        ? { statusDot }
        : {}),
    ...(trimmedCwd ? { subtitle: trimmedCwd } : {}),
  })
}

export function clearTerminalCaption(paneId: string): void {
  emitAppEvent('biu:inspector-caption', {
    id: paneId,
    label: '',
  })
}

export function subscribeTerminalSupport(fn: () => void): () => void {
  return supportStore.subscribe(fn)
}

export function getTerminalSupportSnapshot(): TerminalStatusResponse | null {
  return supportStore.getSnapshot()
}

let statusPromise: Promise<TerminalStatusResponse> | null = null

export async function probeTerminalSupport(force = false): Promise<TerminalStatusResponse> {
  if (!force && statusPromise) return statusPromise
  statusPromise = apiJson<TerminalStatusResponse>('/api/terminal/status')
    .then((res) => {
      supportStore.set(res)
      return res
    })
    .catch(() => {
      const fallback: TerminalStatusResponse = {
        supported: false,
        platform: '',
        defaultShell: '',
        activeCount: 0,
        maxSessions: 0,
      }
      supportStore.set(fallback)
      return fallback
    })
  return statusPromise
}

export async function renameTerminalSessionRemote(sessionId: string, title: string): Promise<void> {
  try {
    await apiJson(`/api/terminal/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title, titleLocked: true }),
    })
  } catch {
    /* ignore if session has not been created yet */
  }
}

export function buildCurrentBiuContextSnippet(overrides?: BiuContextSnippetInput): string {
  const route =
    overrides?.route?.trim() ||
    (typeof window !== 'undefined' && window.location ? window.location.pathname || '/' : '/')
  const title =
    overrides?.title?.trim() ||
    (typeof document !== 'undefined' && typeof document.title === 'string' ? document.title.trim() : '')
  return formatBiuContextSnippet({
    route,
    title,
    workspaceId: overrides?.workspaceId,
    recordPath: overrides?.recordPath,
    text: overrides?.text,
  })
}

const pendingDestroyBySession = new Map<string, Promise<void>>()

export async function waitForPendingTerminalDestroy(sessionId: string): Promise<void> {
  const pending = pendingDestroyBySession.get(sessionId)
  if (pending) {
    try {
      await pending
    } catch {
      /* ignore */
    }
  }
}

export async function destroyTerminalSessionRemote(
  sessionId: string,
  extraPendingSessionIds?: readonly string[],
): Promise<void> {
  const keys = new Set<string>([sessionId])
  if (extraPendingSessionIds) {
    for (const extra of extraPendingSessionIds) {
      if (extra) keys.add(extra)
    }
  }
  const task = (async () => {
    try {
      await apiJson(`/api/terminal/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
      })
    } catch {
      /* ignore cleanup errors */
    }
  })()
  for (const key of keys) {
    pendingDestroyBySession.set(key, task)
  }
  try {
    await task
  } finally {
    for (const key of keys) {
      if (pendingDestroyBySession.get(key) === task) {
        pendingDestroyBySession.delete(key)
      }
    }
  }
}

registerWorkspaceCache('core-terminal-store', () => {
  runtimeStateByPane.clear()
  statusPromise = null
  supportStore.set(null)
  if (paneStore.getSnapshot().size > 0) {
    paneStore.set(new Map())
  }
  resetTerminalTakeovers()
})
