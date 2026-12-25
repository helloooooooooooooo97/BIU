import { createExternalStore } from './external-store.ts'
import { registerWorkspaceCache } from './cache.ts'

export interface ChatInlineTerminalSession {
  agentId: string
  paneId: string
  cliId?: string
  cwd?: string
  title?: string
  /** Whether the chat area for this agent is currently showing the inline terminal view. */
  active: boolean
  updatedAt: number
}

const inlineTerminalStore = createExternalStore<ReadonlyMap<string, ChatInlineTerminalSession>>(new Map())

registerWorkspaceCache('web-client-chat-inline-terminal', () => {
  inlineTerminalStore.set(new Map())
})

export function subscribeChatInlineTerminals(fn: () => void): () => void {
  return inlineTerminalStore.subscribe(fn)
}

export function getChatInlineTerminalsSnapshot(): ReadonlyMap<string, ChatInlineTerminalSession> {
  return inlineTerminalStore.getSnapshot()
}

export function getChatInlineTerminal(agentId?: string | null): ChatInlineTerminalSession | null {
  const key = agentId?.trim()
  if (!key) return null
  return inlineTerminalStore.getSnapshot().get(key) ?? null
}

export function isChatInlineTerminalActive(agentId?: string | null): boolean {
  return Boolean(getChatInlineTerminal(agentId)?.active)
}

export function findChatInlineTerminalByPaneId(paneId?: string | null): ChatInlineTerminalSession | null {
  const target = paneId?.trim()
  if (!target) return null
  for (const entry of inlineTerminalStore.getSnapshot().values()) {
    if (entry.paneId === target) return entry
  }
  return null
}

export function openChatInlineTerminalSession(
  session: Omit<ChatInlineTerminalSession, 'active' | 'updatedAt'> & { active?: boolean },
): ChatInlineTerminalSession {
  const agentId = session.agentId.trim()
  const next: ChatInlineTerminalSession = {
    agentId,
    paneId: session.paneId,
    cliId: session.cliId?.trim() || undefined,
    cwd: session.cwd?.trim() || undefined,
    title: session.title?.trim() || undefined,
    active: session.active ?? true,
    updatedAt: Date.now(),
  }
  const map = new Map(inlineTerminalStore.getSnapshot())
  map.set(agentId, next)
  inlineTerminalStore.set(map)
  return next
}

export function setChatInlineTerminalActive(agentId: string, active: boolean): boolean {
  const key = agentId.trim()
  if (!key) return false
  const prev = inlineTerminalStore.getSnapshot().get(key)
  if (!prev) return false
  if (prev.active === active) return true
  const map = new Map(inlineTerminalStore.getSnapshot())
  map.set(key, { ...prev, active, updatedAt: Date.now() })
  inlineTerminalStore.set(map)
  return true
}

export function closeChatInlineTerminal(agentId: string): boolean {
  return setChatInlineTerminalActive(agentId, false)
}

export function removeChatInlineTerminal(agentId: string): void {
  const key = agentId.trim()
  if (!key) return
  const prev = inlineTerminalStore.getSnapshot()
  if (!prev.has(key)) return
  const map = new Map(prev)
  map.delete(key)
  inlineTerminalStore.set(map)
}

export function clearChatInlineTerminals(): void {
  if (inlineTerminalStore.getSnapshot().size === 0) return
  inlineTerminalStore.set(new Map())
}
