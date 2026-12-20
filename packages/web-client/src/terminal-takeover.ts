/**
 * Terminal takeover bridge: tells chat UI that an external CLI terminal (agy / claude-code / ...)
 * is currently driving an agent, so the Web composer can lock / focus / release it.
 * Zero React dependency; consumers use `useSyncExternalStore` with the exports below.
 */
import { registerWorkspaceCache } from './cache.ts'
import { createExternalStore } from './external-store.ts'

export interface TerminalTakeoverInfo {
  agentId: string
  paneId: string
  sessionId: string
  cliId: string
  cliLabel: string
  title: string
}

const takeoverStore = createExternalStore<ReadonlyMap<string, TerminalTakeoverInfo>>(new Map())

registerWorkspaceCache('web-terminal-takeover', () => {
  if (takeoverStore.getSnapshot().size > 0) {
    takeoverStore.set(new Map())
  }
})

function sameInfo(a: TerminalTakeoverInfo, b: TerminalTakeoverInfo): boolean {
  return (
    a.agentId === b.agentId &&
    a.paneId === b.paneId &&
    a.sessionId === b.sessionId &&
    a.cliId === b.cliId &&
    a.cliLabel === b.cliLabel &&
    a.title === b.title
  )
}

export function subscribeTerminalTakeovers(fn: () => void): () => void {
  return takeoverStore.subscribe(fn)
}

export function getTerminalTakeoversSnapshot(): ReadonlyMap<string, TerminalTakeoverInfo> {
  return takeoverStore.getSnapshot()
}

export function getTerminalTakeoverForAgent(agentId?: string | null): TerminalTakeoverInfo | null {
  const id = typeof agentId === 'string' ? agentId.trim() : ''
  if (!id) return null
  return takeoverStore.getSnapshot().get(id) ?? null
}

export function setTerminalTakeover(info: TerminalTakeoverInfo): void {
  const agentId = info.agentId.trim()
  if (!agentId || !info.paneId) return
  const prev = takeoverStore.getSnapshot()
  const normalized = agentId === info.agentId ? info : { ...info, agentId }
  const existing = prev.get(agentId)
  let staleAgentKey: string | undefined
  for (const [key, value] of prev) {
    if (value.paneId === normalized.paneId && key !== agentId) {
      staleAgentKey = key
      break
    }
  }
  if (!staleAgentKey && existing && sameInfo(existing, normalized)) return
  const next = new Map(prev)
  if (staleAgentKey) next.delete(staleAgentKey)
  next.set(agentId, normalized)
  takeoverStore.set(next)
}

export function clearTerminalTakeoverByPane(paneId: string): void {
  const prev = takeoverStore.getSnapshot()
  let changed = false
  const next = new Map(prev)
  for (const [key, value] of prev) {
    if (value.paneId === paneId) {
      next.delete(key)
      changed = true
    }
  }
  if (changed) takeoverStore.set(next)
}

export function clearTerminalTakeoverByAgent(agentId: string): void {
  const prev = takeoverStore.getSnapshot()
  if (!prev.has(agentId)) return
  const next = new Map(prev)
  next.delete(agentId)
  takeoverStore.set(next)
}

/** For tests. */
export function resetTerminalTakeovers(): void {
  takeoverStore.reset(new Map())
}
