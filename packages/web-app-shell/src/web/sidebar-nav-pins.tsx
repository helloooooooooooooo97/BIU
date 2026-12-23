import { useSyncExternalStore } from 'react'
import {
  currentStorageWorkspaceId,
  readStorageString,
  writeStorageString,
} from '@biu/web-client/client-storage'
import { onAppEvents } from '@biu/web-client/app-events'

export const NAV_PINNED_AGENTS_STORAGE_KEY = 'biu.sidebar.navPinnedAgents'

const EMPTY_IDS: readonly string[] = Object.freeze([])

const listeners = new Set<() => void>()
let unbindExternal: (() => void) | null = null

let cacheWorkspaceKey = ''
let cacheRaw: string | null = null
let cacheIds: readonly string[] = EMPTY_IDS

function normalizeIds(raw: string | null): readonly string[] {
  if (!raw) return EMPTY_IDS
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return EMPTY_IDS
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of parsed) {
      if (typeof item !== 'string') continue
      const id = item.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      out.push(id)
    }
    return out.length > 0 ? out : EMPTY_IDS
  } catch {
    return EMPTY_IDS
  }
}

export function getNavPinnedAgentIds(): readonly string[] {
  const ws = currentStorageWorkspaceId()
  const raw = readStorageString(NAV_PINNED_AGENTS_STORAGE_KEY, { area: 'local', scope: 'workspace' })
  if (ws === cacheWorkspaceKey && raw === cacheRaw) {
    return cacheIds
  }
  cacheWorkspaceKey = ws
  cacheRaw = raw
  cacheIds = normalizeIds(raw)
  return cacheIds
}

function emitChange() {
  for (const listener of listeners) listener()
}

function writeIds(next: readonly string[]) {
  const ws = currentStorageWorkspaceId()
  const serialized = JSON.stringify(next)
  writeStorageString(NAV_PINNED_AGENTS_STORAGE_KEY, serialized, { area: 'local', scope: 'workspace' })
  cacheWorkspaceKey = ws
  cacheRaw = serialized
  cacheIds = next.length > 0 ? next : EMPTY_IDS
  emitChange()
}

export function isAgentNavPinned(agentId: string): boolean {
  const id = agentId.trim()
  if (!id) return false
  return getNavPinnedAgentIds().includes(id)
}

export function setAgentNavPinned(agentId: string, pinned: boolean): void {
  const id = agentId.trim()
  if (!id) return
  const current = getNavPinnedAgentIds()
  const exists = current.includes(id)
  if (pinned) {
    if (exists) return
    writeIds([...current, id])
    return
  }
  if (!exists) return
  writeIds(current.filter((entry) => entry !== id))
}

export function toggleAgentNavPinned(agentId: string): boolean {
  const next = !isAgentNavPinned(agentId)
  setAgentNavPinned(agentId, next)
  return next
}

function bindExternalListeners() {
  if (unbindExternal || typeof window === 'undefined') return
  const onStorage = (event: StorageEvent) => {
    if (event.key && !event.key.includes(NAV_PINNED_AGENTS_STORAGE_KEY)) return
    emitChange()
  }
  window.addEventListener('storage', onStorage)
  const offApp = onAppEvents(['biu:workspace-profile', 'biu:account-token'], () => {
    emitChange()
  })
  unbindExternal = () => {
    window.removeEventListener('storage', onStorage)
    offApp()
  }
}

export function subscribeNavPinnedAgents(listener: () => void): () => void {
  listeners.add(listener)
  bindExternalListeners()
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && unbindExternal) {
      unbindExternal()
      unbindExternal = null
    }
  }
}

export function useNavPinnedAgentIds(): readonly string[] {
  return useSyncExternalStore(
    subscribeNavPinnedAgents,
    getNavPinnedAgentIds,
    () => EMPTY_IDS,
  )
}

/** Lucide `Pin` 几何轮廓 */
export function PinGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : 'size-4 shrink-0'}
    >
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
    </svg>
  )
}

/** Lucide `PinOff` 几何轮廓 */
export function PinOffGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : 'size-4 shrink-0'}
    >
      <path d="M12 17v5" />
      <path d="M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89" />
      <path d="m2 2 20 20" />
      <path d="M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11" />
    </svg>
  )
}
