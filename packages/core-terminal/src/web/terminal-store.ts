import { createExternalStore } from '@biu/web-client/external-store'
import { readStorageJson, writeStorageJson } from '@biu/web-client/client-storage'
import { apiJson } from '@biu/web-client/api-client'
import { emitAppEvent } from '@biu/web-client/app-events'
import type { AgentActivityState, AgentStatusMascot } from '@biu/web-client/agent-status'
import { clearTerminalTakeoverByPane, setTerminalTakeover } from '@biu/web-client/terminal-takeover'
import {
  extractTerminalSessionId,
  findTerminalCliLauncher,
  formatBiuContextSnippet,
  type BiuContextSnippetInput,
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
      agentId: typeof item.agentId === 'string' && item.agentId.trim() ? item.agentId.trim() : undefined,
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : Date.now(),
    })
  }
  return map
}

function persistPanes(map: ReadonlyMap<string, TerminalPaneMeta>): void {
  const items: PersistedTerminalPaneMeta[] = Array.from(map.values())
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_PERSISTED_PANES)
    .map(({ pendingCommand: _omit, ...rest }) => rest)
  writeStorageJson(STORAGE_KEY, items)
}

const paneStore = createExternalStore<ReadonlyMap<string, TerminalPaneMeta>>(loadPersistedPanes())
const supportStore = createExternalStore<TerminalStatusResponse | null>(null)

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
    agentId: patch.agentId !== undefined ? patch.agentId.trim() || undefined : existing?.agentId,
    pendingCommand: patch.pendingCommand !== undefined ? patch.pendingCommand : existing?.pendingCommand,
    updatedAt: Date.now(),
  }
  const nextMap = new Map(prevMap)
  nextMap.set(paneId, next)
  paneStore.set(nextMap)
  persistPanes(nextMap)
  return next
}

export function consumeTerminalPendingCommand(paneId: string): string | undefined {
  const existing = paneStore.getSnapshot().get(paneId)
  if (!existing?.pendingCommand) return undefined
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
  return Boolean(agentId?.trim() && cliId?.trim() && cliId.trim() !== 'biu')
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

export async function destroyTerminalSessionRemote(sessionId: string): Promise<void> {
  try {
    await apiJson(`/api/terminal/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    })
  } catch {
    /* ignore cleanup errors */
  }
}
