import type { WebSocket } from 'ws'
import { isLoopbackHttpRequest } from '../observability.ts'

export const SESSION_TENANT_CACHE_TTL_MS = 30_000
export const SESSION_READ_CACHE_TTL_MS = 30_000
export const SESSION_CACHE_MAX_ENTRIES = 65_536
export const SESSION_VISIBILITY_CACHE_MAX_ENTRIES = 16_384
export const SWEEP_REAUTH_INTERVAL_MS = 90_000
export const SWEEP_MAX_REAUTH_PER_TICK = 32
export const RECENT_AUTH_CACHE_MAX_ENTRIES = 8_192
export const WS_SEQ_RING_CAPACITY = 2_048
export const WS_SEQ_RING_MAX_BYTES = 8 * 1024 * 1024
export const WS_SEQ_MAX_WORKSPACES = 512
export const GLOBAL_RING_KEY = '__global__'

export const MAX_SUBSCRIBED_AGENTS_PER_SOCKET = 32
export const WS_MAX_CONTROL_FRAME_BYTES = 16 * 1024
export const AGENT_STATE_BATCH_MS = 250
export const AGENT_STATE_FAST_FLUSH_MS = 50
export const CHUNK_COALESCER_BASE_MS = 25
export const CHUNK_COALESCER_BUSY_MS = 50
export const CHUNK_COALESCER_BUSY_THRESHOLD = 5

export const WS_PER_MESSAGE_DEFLATE = {
  threshold: 1024,
  serverNoContextTakeover: true,
  clientNoContextTakeover: true,
  zlibDeflateOptions: { level: 3 },
} as const

export interface SocketSubscriptionState {
  /** True once the client connects with `?protocol=v2` or sends `subscriptions/set`. */
  explicit: boolean
  agents: Set<string>
  stateSummary: boolean
  stateBatchCap: boolean
}

export interface CoarseAgentStateItem {
  agentId: string
  state: string
  revision: number
  waitingCount?: number
  waitingSource?: string
  errorReason?: string
  lastTurnEndedAt?: number
  lastTurnEndReason?: string
  lastCompletedRevision?: number
  engine?: unknown
  updatedAt?: number
}

export function shouldEnableWsDeflate(req: {
  socket?: { remoteAddress?: string }
  headers?: Record<string, string | string[] | undefined>
}): boolean {
  if (process.env.BIU_WS_DEFLATE_LOOPBACK === '1') return true
  return !isLoopbackHttpRequest(req)
}

export function isWsSubscriptionFilterEnabled(): boolean {
  return process.env.BIU_WS_SUBSCRIPTION_FILTER !== '0'
}

export function isTierAAgentEvent(type: string): boolean {
  return type === 'session' || type === 'inbox' || type === 'agent/state'
}

/**
 * Only cache Tier B (`agent/state-batch`) and Tier C (`database`, `notices`, `plugins/changed`, etc.)
 * in `WorkspaceSeqRing`. High-frequency `session` streams (and `clock` / detailed `agent/state`)
 * are excluded so 100 concurrent streaming agents never evict the 2048-frame ring.
 */
export function shouldCacheFrameInSeqRing(type: string): boolean {
  return type !== 'clock' && type !== 'session' && type !== 'agent/state'
}

export function parseProtocolVersionParam(urlRaw: string | undefined): string | null {
  if (!urlRaw) return null
  try {
    const u = new URL(urlRaw, 'http://localhost')
    const raw = u.searchParams.get('protocol')?.trim()
    return raw || null
  } catch {
    return null
  }
}

export interface WsRingFrame {
  seq: number
  type: string
  payload: unknown
  ts: number
  workspaceId: string
  accountId: string
  agentId: string
  accountScopedDb: boolean
  isGlobal: boolean
  serialized: string | null
  approxBytes: number
}

export type SessionVisibility =
  | { kind: 'private'; ownerAccountId: string; expiresAt: number }
  | { kind: 'shared-accounts'; allowedAccounts: Set<string>; expiresAt: number }
  | { kind: 'dynamic'; expiresAt: number }

export interface RecordAccessSnapshot {
  private?: boolean
  scope?: 'personal' | 'shared' | 'workspace'
  ownerId?: string
  people?: Array<{ id?: string }>
  memberViews?: unknown[]
  channels?: unknown[]
  inheritance?: {
    mode?: 'inherit' | 'custom'
    hasParent?: boolean
    ancestors?: Array<{ scope?: string }>
  }
}

export interface SessionChunkBufferEntry {
  payload: Record<string, unknown>
  event: { type: 'assistant/chunk'; text: string; channel?: string; seq?: number; ts?: number }
  workspaceId: string
  accountId: string
  timer: ReturnType<typeof setTimeout>
}

export type TenantPredicate = (meta: { accountId?: string; workspaceId?: string }) => boolean

export function safeWsStringify(value: unknown): string | null {
  try {
    return JSON.stringify(value) ?? 'null'
  } catch {
    return null
  }
}

export function parseAfterSeqParam(urlRaw: string | undefined): number | null {
  if (!urlRaw) return null
  try {
    const u = new URL(urlRaw, 'http://localhost')
    const raw = u.searchParams.get('afterSeq')
    if (raw == null || raw === '') return null
    const parsed = Number(raw)
    if (!Number.isInteger(parsed) || parsed < 0) return null
    return parsed
  } catch {
    return null
  }
}

export function terminateSocketSafely(socket: WebSocket): void {
  try {
    socket.terminate()
  } catch {
    /* ignore */
  }
}

export function closeOrTerminateSocket(socket: WebSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason)
  } catch {
    terminateSocketSafely(socket)
  }
}
