/**
 * Single authoritative Web store for Agent activity state and active execution engine.
 *
 * - Consumes Host-authoritative `HostAgentStateSnapshot` (`agent/state`, `agent/state-batch` WS + HTTP responses)
 *   with strict monotonic `revision > prev.revision` gating.
 * - Computes the orthogonal local `'review'` dimension (`lastCompletedRevision > lastReviewedRevision`
 *   with cross-reload `lastTurnEndedAt > lastReviewedAt` fallback) using the unified priority:
 *   `waiting > working > error > review > idle`.
 * - Provides per-agent atomic listener buckets (`Map<string, Set<Listener>>`) + `useAgentStatus`,
 *   `useAgentCoarseState`, `useWaitingAgentCount` hooks so status updates only re-render affected consumers.
 * - Provides the single `switchAgentEngine()` entry point calling `POST /api/agents/:id/engine`.
 */
import { useCallback, useSyncExternalStore } from 'react'
import { SESSION_CONTRACTS } from '@biu/types/api-contracts'
import {
  isAgentStateActive,
  isCancelledTurnEndReason,
  isErrorTurnEndReason,
  type AgentActivityState,
  type AgentEngineSpec,
  type AgentRuntimeKind,
  type AgentTerminalEngineBinding,
  type AgentWaitingSource,
  type HostAgentState,
  type HostAgentStateSnapshot,
  type SessionAcpConfig,
  type SessionRuntime,
  type SwitchEngineRequest,
  type SwitchEngineResponse,
} from '@biu/types/session'
import { registerWorkspaceCache } from './cache.ts'
import { callApiResult } from './typed-api.ts'

export {
  isAgentStateActive,
  isCancelledTurnEndReason,
  isErrorTurnEndReason,
  type AgentActivityState,
  type AgentEngineSpec,
  type AgentRuntimeKind,
  type AgentTerminalEngineBinding,
  type AgentWaitingSource,
  type HostAgentState,
  type HostAgentStateSnapshot,
  type SessionAcpConfig,
  type SessionRuntime,
  type SwitchEngineRequest,
  type SwitchEngineResponse,
}

/** Minimum dwell time (ms) a focused, visible pane stays open before auto-clearing `'review'`. */
export const REVIEW_DWELL_MS = 500
/** Debounce window (ms) for coalescing monotonic review cursor writes to the server. */
export const REVIEW_SYNC_DEBOUNCE_MS = 250
export const AGENT_REVIEWED_STORAGE_KEY = 'biu:agent-reviewed:v2'
const MAX_REVIEWED_ENTRIES = 200

export interface AgentStatusMascot {
  shape: string
  color: string
  eye?: number
}

export interface AgentStatusSnapshot {
  agentId: string
  revision: number
  /** Host-authoritative 4-state (`idle | working | waiting | error`). */
  hostState: HostAgentState
  /** Derived 5-state with orthogonal client-side review (`waiting > working > error > review > idle`). */
  state: AgentActivityState
  step?: number
  waitingCount?: number
  waitingSource?: AgentWaitingSource
  errorReason?: string
  lastTurnEndedAt?: number
  lastTurnEndReason?: string
  lastCompletedRevision?: number
  engine: AgentEngineSpec
  summary?: string
  updatedAt: number
  title?: string
  mascot?: AgentStatusMascot
}

/** Coarse per-agent status slice for sidebar rows (ignores step/title/engine/updatedAt churn). */
export interface AgentCoarseStateSnapshot {
  agentId: string
  hostState: HostAgentState
  state: AgentActivityState
  waitingCount?: number
  waitingSource?: AgentWaitingSource
  errorReason?: string
  summary?: string
  lastTurnEndReason?: string
}

/** Coarse item delivered inside WS `agent/state-batch` frames (Tier B summary channel). */
export interface AgentStateBatchItem {
  agentId: string
  revision: number
  state: HostAgentState
  step?: number
  waitingCount?: number
  waitingSource?: AgentWaitingSource
  errorReason?: string
  lastTurnEndedAt?: number
  lastTurnEndReason?: string
  lastCompletedRevision?: number
  engine?: AgentEngineSpec
  updatedAt?: number
}

interface ReviewedWatermark {
  rev?: number
  at?: number
  errorRev?: number
  errorAt?: number
}

type Listener = () => void

const DEFAULT_ENGINE: AgentEngineSpec = { kind: 'native' }
const EMPTY_MAP: ReadonlyMap<string, AgentStatusSnapshot> = new Map()
const NOOP_SUBSCRIBE = () => () => {}
const RETURN_NULL = () => null

/** Authoritative per-agent snapshots (mutated in-place; lazy Map clone for legacy readers). */
const statusById = new Map<string, AgentStatusSnapshot>()
const coarseById = new Map<string, AgentCoarseStateSnapshot>()
/** Per-agent atomic listener buckets (`Map<agentId, Set<Listener>>`). */
const agentListeners = new Map<string, Set<Listener>>()
const agentCoarseListeners = new Map<string, Set<Listener>>()
const waitingCountListeners = new Set<Listener>()
const coarseSummaryListeners = new Set<Listener>()
const globalListeners = new Set<Listener>()

let mapVersion = 0
let cachedMapVersion = -1
let cachedSnapshotMap: ReadonlyMap<string, AgentStatusSnapshot> = EMPTY_MAP
let waitingAgentCount = 0
let coarseSummaryVersion = 0

let currentOwner: object | undefined
let activeAgentIdForReview: string | null = null
/** Per-agent raw Host snapshots retained so local review updates can re-derive deterministically. */
const hostSnapshots = new Map<string, HostAgentStateSnapshot>()

function safeNotifySet(listeners: Set<Listener> | undefined): void {
  if (!listeners || listeners.size === 0) return
  for (const fn of [...listeners]) {
    try {
      fn()
    } catch {
      /* isolate subscriber errors */
    }
  }
}

function buildCoarseSnapshot(snap: AgentStatusSnapshot): AgentCoarseStateSnapshot {
  return {
    agentId: snap.agentId,
    hostState: snap.hostState,
    state: snap.state,
    ...(snap.waitingCount !== undefined ? { waitingCount: snap.waitingCount } : {}),
    ...(snap.waitingSource ? { waitingSource: snap.waitingSource } : {}),
    ...(snap.errorReason ? { errorReason: snap.errorReason } : {}),
    ...(snap.summary ? { summary: snap.summary } : {}),
    ...(snap.lastTurnEndReason ? { lastTurnEndReason: snap.lastTurnEndReason } : {}),
  }
}

function sameCoarseSnapshot(a: AgentCoarseStateSnapshot, b: AgentCoarseStateSnapshot): boolean {
  return (
    a.agentId === b.agentId &&
    a.hostState === b.hostState &&
    a.state === b.state &&
    (a.waitingCount ?? 0) === (b.waitingCount ?? 0) &&
    a.waitingSource === b.waitingSource &&
    (a.errorReason ?? '') === (b.errorReason ?? '') &&
    (a.summary ?? '') === (b.summary ?? '') &&
    (a.lastTurnEndReason ?? '') === (b.lastTurnEndReason ?? '')
  )
}

interface PendingCommit {
  changedIds: Set<string>
  coarseChangedIds: Set<string>
  summaryChanged: boolean
  prevWaitingCount: number
}

function beginCommit(): PendingCommit {
  return {
    changedIds: new Set<string>(),
    coarseChangedIds: new Set<string>(),
    summaryChanged: false,
    prevWaitingCount: waitingAgentCount,
  }
}

function stageSetSnapshot(commit: PendingCommit, id: string, next: AgentStatusSnapshot): void {
  const prev = statusById.get(id)
  if (prev?.state === 'waiting') waitingAgentCount -= 1
  if (next.state === 'waiting') waitingAgentCount += 1
  statusById.set(id, next)
  commit.changedIds.add(id)

  const prevCoarse = coarseById.get(id)
  const nextCoarse = buildCoarseSnapshot(next)
  if (!prevCoarse || !sameCoarseSnapshot(prevCoarse, nextCoarse)) {
    coarseById.set(id, nextCoarse)
    commit.coarseChangedIds.add(id)
  }
  if (
    !prev ||
    prev.state !== next.state ||
    (prev.lastTurnEndReason ?? '') !== (next.lastTurnEndReason ?? '')
  ) {
    commit.summaryChanged = true
  }
}

function stageDeleteSnapshot(commit: PendingCommit, id: string): boolean {
  const prev = statusById.get(id)
  if (!prev) return false
  if (prev.state === 'waiting') waitingAgentCount -= 1
  statusById.delete(id)
  coarseById.delete(id)
  commit.changedIds.add(id)
  commit.coarseChangedIds.add(id)
  commit.summaryChanged = true
  return true
}

function flushCommit(commit: PendingCommit): void {
  if (commit.changedIds.size === 0) return
  mapVersion += 1
  if (commit.summaryChanged) coarseSummaryVersion += 1
  for (const id of commit.changedIds) {
    safeNotifySet(agentListeners.get(id))
  }
  for (const id of commit.coarseChangedIds) {
    safeNotifySet(agentCoarseListeners.get(id))
  }
  if (waitingAgentCount !== commit.prevWaitingCount) {
    safeNotifySet(waitingCountListeners)
  }
  if (commit.summaryChanged) {
    safeNotifySet(coarseSummaryListeners)
  }
  safeNotifySet(globalListeners)
}
/** In-memory review cache (mirrors localStorage when available, works seamlessly in non-DOM tests too). */
let reviewedMemory = new Map<string, ReviewedWatermark>()
let reviewedHydratedFromStorage = false
/** Highest timestamp confirmed sent/received from the server per agentId (monotonic gating). */
const lastSyncedReviewedAt = new Map<string, number>()
/** Pending debounced review cursor pushes keyed by agentId. */
const pendingReviewSync = new Map<string, { ts: number; timer: ReturnType<typeof setTimeout> | null }>()

function clearPendingReviewSyncs(): void {
  for (const entry of pendingReviewSync.values()) {
    if (entry.timer !== null) clearTimeout(entry.timer)
  }
  pendingReviewSync.clear()
  lastSyncedReviewedAt.clear()
}

function sendReviewedAtToServer(agentId: string, ts: number): void {
  if (!agentId || !Number.isFinite(ts) || ts <= 0) return
  if (ts <= (lastSyncedReviewedAt.get(agentId) ?? 0)) return
  lastSyncedReviewedAt.set(agentId, ts)
  try {
    const promise = callApiResult(SESSION_CONTRACTS.markReviewed, {
      params: { id: agentId },
      body: { reviewedAt: Math.floor(ts) },
    })
    if (promise && typeof promise.then === 'function') {
      void promise.then(
        (res) => {
          if (res?.ok && res.data && typeof (res.data as { reviewedAt?: unknown }).reviewedAt === 'number') {
            const saved = (res.data as { reviewedAt: number }).reviewedAt
            if (saved > (lastSyncedReviewedAt.get(agentId) ?? 0)) {
              lastSyncedReviewedAt.set(agentId, saved)
            }
          } else if (!res?.ok) {
            // Allow retry on next review/reconnect if server write failed (e.g. offline)
            if ((lastSyncedReviewedAt.get(agentId) ?? 0) === ts) {
              lastSyncedReviewedAt.delete(agentId)
            }
          }
        },
        () => {
          if ((lastSyncedReviewedAt.get(agentId) ?? 0) === ts) {
            lastSyncedReviewedAt.delete(agentId)
          }
        },
      )
    }
  } catch {
    if ((lastSyncedReviewedAt.get(agentId) ?? 0) === ts) {
      lastSyncedReviewedAt.delete(agentId)
    }
  }
}

function scheduleAgentReviewedSync(agentId: string, ts: number): void {
  const id = agentId.trim()
  if (!id || !Number.isFinite(ts) || ts <= 0) return
  if (ts <= (lastSyncedReviewedAt.get(id) ?? 0)) return
  const existing = pendingReviewSync.get(id)
  if (existing && ts <= existing.ts) return
  if (existing?.timer !== null && existing?.timer !== undefined) {
    clearTimeout(existing.timer)
  }
  const entry = {
    ts: Math.max(existing?.ts ?? 0, ts),
    timer: null as ReturnType<typeof setTimeout> | null,
  }
  entry.timer = setTimeout(() => {
    const cur = pendingReviewSync.get(id)
    if (cur !== entry) return
    pendingReviewSync.delete(id)
    sendReviewedAtToServer(id, cur.ts)
  }, REVIEW_SYNC_DEBOUNCE_MS)
  pendingReviewSync.set(id, entry)
}

/** Immediately flush pending debounced server review syncs (optional single agentId). */
export function flushAgentReviewedSync(agentId?: string): void {
  if (agentId !== undefined) {
    const id = agentId.trim()
    const entry = pendingReviewSync.get(id)
    if (!entry) return
    if (entry.timer !== null) clearTimeout(entry.timer)
    pendingReviewSync.delete(id)
    sendReviewedAtToServer(id, entry.ts)
    return
  }
  for (const [id, entry] of [...pendingReviewSync.entries()]) {
    if (entry.timer !== null) clearTimeout(entry.timer)
    pendingReviewSync.delete(id)
    sendReviewedAtToServer(id, entry.ts)
  }
}

/**
 * Merge a server-persisted `reviewedAt` cursor monotonically (`Math.max`) into local cache.
 * Returns `true` when the local watermark advanced.
 */
export function mergeAgentReviewedFromServer(agentId: string, serverReviewedAt?: number | null): boolean {
  const id = typeof agentId === 'string' ? agentId.trim() : ''
  if (!id || typeof serverReviewedAt !== 'number' || !Number.isFinite(serverReviewedAt) || serverReviewedAt <= 0) {
    return false
  }
  const prev = getReviewedEntry(id) ?? {}
  if (serverReviewedAt > (lastSyncedReviewedAt.get(id) ?? 0)) {
    lastSyncedReviewedAt.set(id, serverReviewedAt)
  }
  const nextAt = Math.max(prev.at ?? 0, serverReviewedAt)
  const nextErrorAt = Math.max(prev.errorAt ?? 0, serverReviewedAt)
  if (nextAt === prev.at && nextErrorAt === prev.errorAt) {
    return false
  }
  reviewedMemory.set(id, {
    ...prev,
    at: nextAt,
    errorAt: nextErrorAt,
  })
  persistReviewedMap()
  return true
}

function readStorageReviewedMap(): Map<string, ReviewedWatermark> {
  if (typeof localStorage === 'undefined') return reviewedMemory
  try {
    const raw = localStorage.getItem(AGENT_REVIEWED_STORAGE_KEY)
    if (!raw) {
      reviewedHydratedFromStorage = true
      return reviewedMemory
    }
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      reviewedHydratedFromStorage = true
      return reviewedMemory
    }
    const out = new Map<string, ReviewedWatermark>()
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key) continue
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        out.set(key, { at: value, errorAt: value })
        continue
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      const row = value as Record<string, unknown>
      const entry: ReviewedWatermark = {}
      if (typeof row.rev === 'number' && Number.isFinite(row.rev) && row.rev > 0) entry.rev = row.rev
      if (typeof row.at === 'number' && Number.isFinite(row.at) && row.at > 0) entry.at = row.at
      if (typeof row.errorRev === 'number' && Number.isFinite(row.errorRev) && row.errorRev > 0) {
        entry.errorRev = row.errorRev
      }
      if (typeof row.errorAt === 'number' && Number.isFinite(row.errorAt) && row.errorAt > 0) {
        entry.errorAt = row.errorAt
      }
      if (
        entry.rev !== undefined ||
        entry.at !== undefined ||
        entry.errorRev !== undefined ||
        entry.errorAt !== undefined
      ) {
        out.set(key, entry)
      }
    }
    reviewedMemory = out
    reviewedHydratedFromStorage = true
    return out
  } catch {
    reviewedHydratedFromStorage = true
    return reviewedMemory
  }
}

function getReviewedEntry(agentId: string): ReviewedWatermark | undefined {
  if (!agentId) return undefined
  if (!reviewedHydratedFromStorage && typeof localStorage !== 'undefined') {
    readStorageReviewedMap()
  }
  return reviewedMemory.get(agentId)
}

function persistReviewedMap(): void {
  if (typeof localStorage === 'undefined') return
  try {
    const entries = [...reviewedMemory.entries()]
    const trimmed =
      entries.length > MAX_REVIEWED_ENTRIES
        ? entries
            .sort((a, b) => Math.max(b[1].at ?? 0, b[1].errorAt ?? 0) - Math.max(a[1].at ?? 0, a[1].errorAt ?? 0))
            .slice(0, MAX_REVIEWED_ENTRIES)
        : entries
    if (trimmed.length !== entries.length) {
      reviewedMemory = new Map(trimmed)
    }
    localStorage.setItem(AGENT_REVIEWED_STORAGE_KEY, JSON.stringify(Object.fromEntries(trimmed)))
  } catch {
    /* ignore storage quota / privacy errors */
  }
}

export function readAgentReviewedAt(agentId: string): number | undefined {
  return getReviewedEntry(agentId)?.at
}

export function readAgentReviewedRevision(agentId: string): number | undefined {
  return getReviewedEntry(agentId)?.rev
}

export function writeAgentReviewedAt(agentId: string, ts = Date.now()): void {
  const id = agentId.trim()
  if (!id || !Number.isFinite(ts) || ts <= 0) return
  const prev = getReviewedEntry(id) ?? {}
  reviewedMemory.set(id, {
    ...prev,
    at: Math.max(prev.at ?? 0, ts),
    errorAt: Math.max(prev.errorAt ?? 0, ts),
  })
  persistReviewedMap()
}

export function clearAgentReviewedForTests(): void {
  clearPendingReviewSyncs()
  reviewedMemory = new Map()
  reviewedHydratedFromStorage = false
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem(AGENT_REVIEWED_STORAGE_KEY)
    } catch {
      /* ignore */
    }
  }
}

/**
 * Pure 5-state priority reducer matching Host `AgentStateService`:
 * `waiting > working > error > review > idle`
 */
export function deriveAgentActivityState(input: {
  hostState: HostAgentState
  hasUnreadReview?: boolean
  errorReviewed?: boolean
}): AgentActivityState {
  if (input.hostState === 'waiting') return 'waiting'
  if (input.hostState === 'working') return 'working'
  if (input.hostState === 'error') return input.errorReviewed ? 'idle' : 'error'
  if (input.hasUnreadReview) return 'review'
  return 'idle'
}

export function formatAgentActivitySummary(input: {
  state: AgentActivityState
  waitingCount?: number
  waitingSource?: AgentWaitingSource
  errorReason?: string | null
}): string | undefined {
  switch (input.state) {
    case 'waiting': {
      const count = typeof input.waitingCount === 'number' && input.waitingCount > 0 ? input.waitingCount : 1
      if (input.waitingSource === 'terminal-prompt' && count <= 1) {
        return 'Waiting for terminal input'
      }
      return count > 1 ? `Waiting for ${count} approvals` : 'Waiting for approval'
    }
    case 'error': {
      const reason = typeof input.errorReason === 'string' ? input.errorReason.trim() : ''
      return reason ? `Stopped (${reason})` : 'Error'
    }
    case 'working':
      return 'Working'
    case 'review':
      return 'Ready for review'
    case 'idle':
    default:
      return undefined
  }
}

function isHostErrorReviewed(host: HostAgentStateSnapshot, reviewed: ReviewedWatermark | undefined): boolean {
  if (!reviewed) return false
  const endedAt =
    typeof host.lastTurnEndedAt === 'number' && Number.isFinite(host.lastTurnEndedAt) && host.lastTurnEndedAt > 0
      ? host.lastTurnEndedAt
      : 0
  if (endedAt > 0 && typeof reviewed.errorAt === 'number') {
    // Wall-clock timestamp beats Host-epoch revision across Host restarts (where revision restarts at 1).
    if (endedAt > reviewed.errorAt) return false
    if (endedAt < reviewed.errorAt) return true
    if (typeof reviewed.errorRev === 'number' && host.revision > 0) {
      return reviewed.errorRev >= host.revision
    }
    return true
  }
  if (typeof reviewed.errorRev === 'number' && host.revision > 0 && reviewed.errorRev >= host.revision) {
    return true
  }
  return false
}

function hasHostUnreadReview(host: HostAgentStateSnapshot, reviewed: ReviewedWatermark | undefined): boolean {
  if (host.state !== 'idle') return false
  if (isErrorTurnEndReason(host.lastTurnEndReason) || isCancelledTurnEndReason(host.lastTurnEndReason)) return false
  const completedRev =
    typeof host.lastCompletedRevision === 'number' && host.lastCompletedRevision > 0
      ? host.lastCompletedRevision
      : 0
  const endedAt =
    typeof host.lastTurnEndedAt === 'number' && Number.isFinite(host.lastTurnEndedAt) && host.lastTurnEndedAt > 0
      ? host.lastTurnEndedAt
      : 0
  if (!completedRev && !endedAt) return false
  if (endedAt > 0 && typeof reviewed?.at === 'number') {
    // Wall-clock timestamp beats Host-epoch revision across Host restarts (where revision restarts at 1).
    if (endedAt > reviewed.at) return true
    if (endedAt < reviewed.at) return false
    if (completedRev > 0 && typeof reviewed.rev === 'number') {
      return completedRev > reviewed.rev
    }
    return false
  }
  if (completedRev > 0 && typeof reviewed?.rev === 'number' && reviewed.rev >= completedRev) {
    return false
  }
  return true
}

function normalizeEngine(engine?: AgentEngineSpec | null): AgentEngineSpec {
  if (!engine || typeof engine !== 'object') return DEFAULT_ENGINE
  if (engine.kind === 'terminal-cli' && engine.terminal?.terminalSessionId) {
    return {
      kind: 'terminal-cli',
      ...(engine.provider ? { provider: engine.provider } : {}),
      ...(engine.model ? { model: engine.model } : {}),
      ...(engine.acp ? { acp: engine.acp } : {}),
      terminal: { ...engine.terminal },
    }
  }
  if (engine.kind === 'acp' && engine.acp?.command) {
    return {
      kind: 'acp',
      acp: { ...engine.acp },
    }
  }
  return {
    kind: 'native',
    ...(engine.provider ? { provider: engine.provider } : {}),
    ...(engine.model ? { model: engine.model } : {}),
  }
}

function sameMascot(a?: AgentStatusMascot, b?: AgentStatusMascot): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.shape === b.shape && a.color === b.color && a.eye === b.eye
}

function sameEngine(a: AgentEngineSpec, b: AgentEngineSpec): boolean {
  if (a === b) return true
  if (a.kind !== b.kind || (a.provider ?? '') !== (b.provider ?? '') || (a.model ?? '') !== (b.model ?? '')) {
    return false
  }
  if (Boolean(a.terminal) !== Boolean(b.terminal)) return false
  if (a.terminal && b.terminal) {
    if (
      a.terminal.cliId !== b.terminal.cliId ||
      a.terminal.terminalSessionId !== b.terminal.terminalSessionId ||
      a.terminal.fallbackKind !== b.terminal.fallbackKind
    ) {
      return false
    }
  }
  if (Boolean(a.acp) !== Boolean(b.acp)) return false
  if (a.acp && b.acp) {
    return JSON.stringify(a.acp) === JSON.stringify(b.acp)
  }
  return true
}

function sameSnapshot(a: AgentStatusSnapshot, b: AgentStatusSnapshot): boolean {
  return (
    a.agentId === b.agentId &&
    a.revision === b.revision &&
    a.hostState === b.hostState &&
    a.state === b.state &&
    a.step === b.step &&
    (a.waitingCount ?? 0) === (b.waitingCount ?? 0) &&
    a.waitingSource === b.waitingSource &&
    (a.errorReason ?? '') === (b.errorReason ?? '') &&
    (a.lastTurnEndedAt ?? 0) === (b.lastTurnEndedAt ?? 0) &&
    (a.lastTurnEndReason ?? '') === (b.lastTurnEndReason ?? '') &&
    (a.lastCompletedRevision ?? 0) === (b.lastCompletedRevision ?? 0) &&
    (a.summary ?? '') === (b.summary ?? '') &&
    (a.title ?? '') === (b.title ?? '') &&
    sameMascot(a.mascot, b.mascot) &&
    sameEngine(a.engine, b.engine)
  )
}

function buildSnapshot(
  host: HostAgentStateSnapshot,
  meta?: { title?: string; mascot?: AgentStatusMascot },
  existing?: AgentStatusSnapshot,
): AgentStatusSnapshot {
  const reviewed = getReviewedEntry(host.agentId)
  const state = deriveAgentActivityState({
    hostState: host.state,
    hasUnreadReview: hasHostUnreadReview(host, reviewed),
    errorReviewed: isHostErrorReviewed(host, reviewed),
  })
  const summary = formatAgentActivitySummary({
    state,
    waitingCount: host.waitingCount,
    waitingSource: host.waitingSource,
    errorReason: host.errorReason,
  })
  const title = meta?.title !== undefined ? meta.title : existing?.title
  const mascot = meta?.mascot !== undefined ? meta.mascot : existing?.mascot
  const engine = normalizeEngine(host.engine)
  return {
    agentId: host.agentId,
    revision: host.revision,
    hostState: host.state,
    state,
    ...(typeof host.step === 'number' ? { step: host.step } : {}),
    ...(typeof host.waitingCount === 'number' && host.waitingCount > 0 ? { waitingCount: host.waitingCount } : {}),
    ...(host.waitingSource ? { waitingSource: host.waitingSource } : {}),
    ...(host.errorReason ? { errorReason: host.errorReason } : {}),
    ...(typeof host.lastTurnEndedAt === 'number' ? { lastTurnEndedAt: host.lastTurnEndedAt } : {}),
    ...(host.lastTurnEndReason ? { lastTurnEndReason: host.lastTurnEndReason } : {}),
    ...(typeof host.lastCompletedRevision === 'number' ? { lastCompletedRevision: host.lastCompletedRevision } : {}),
    engine,
    ...(summary ? { summary } : {}),
    updatedAt: host.updatedAt,
    ...(title ? { title } : {}),
    ...(mascot ? { mascot } : {}),
  }
}

function isDocumentVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible'
}

function maybeAutoSuppressFocusedReview(
  host: HostAgentStateSnapshot,
  prevHost: HostAgentStateSnapshot | undefined,
  activeAgentId: string | null | undefined,
  visible: boolean,
): void {
  if (!visible || !activeAgentId || host.agentId !== activeAgentId) return
  if (
    host.state !== 'idle' ||
    isErrorTurnEndReason(host.lastTurnEndReason) ||
    isCancelledTurnEndReason(host.lastTurnEndReason)
  ) {
    return
  }
  const completedRev = host.lastCompletedRevision ?? 0
  const endedAt = host.lastTurnEndedAt ?? 0
  if (!completedRev && !endedAt) return
  // Auto-suppress only when this focused visible agent just finished a turn (or was hydrated as already-active)
  const prevActive = prevHost ? isAgentStateActive(prevHost.state) : false
  if (!prevActive && prevHost !== undefined) return
  const prev = getReviewedEntry(host.agentId) ?? {}
  const nextAt = Math.max(prev.at ?? 0, endedAt)
  reviewedMemory.set(host.agentId, {
    ...prev,
    ...(completedRev > 0 ? { rev: Math.max(prev.rev ?? 0, completedRev) } : {}),
    ...(endedAt > 0 ? { at: nextAt } : {}),
  })
  persistReviewedMap()
  if (endedAt > 0) {
    scheduleAgentReviewedSync(host.agentId, nextAt)
  }
}

function clearAllStatusesInternal(notify: boolean): void {
  hostSnapshots.clear()
  if (statusById.size === 0) {
    waitingAgentCount = 0
    return
  }
  const prevWaiting = waitingAgentCount
  const removedIds = [...statusById.keys()]
  statusById.clear()
  coarseById.clear()
  waitingAgentCount = 0
  mapVersion += 1
  coarseSummaryVersion += 1
  cachedSnapshotMap = EMPTY_MAP
  cachedMapVersion = mapVersion
  if (!notify) return
  for (const id of removedIds) {
    safeNotifySet(agentListeners.get(id))
    safeNotifySet(agentCoarseListeners.get(id))
  }
  if (prevWaiting !== 0) {
    safeNotifySet(waitingCountListeners)
  }
  safeNotifySet(coarseSummaryListeners)
  safeNotifySet(globalListeners)
}

registerWorkspaceCache('web-agent-status', () => {
  clearPendingReviewSyncs()
  activeAgentIdForReview = null
  clearAllStatusesInternal(true)
})

export function subscribeAgentStatuses(fn: () => void): () => void {
  globalListeners.add(fn)
  return () => {
    globalListeners.delete(fn)
  }
}

export function subscribeAgentStatus(agentId: string, fn: () => void): () => void {
  const id = typeof agentId === 'string' ? agentId.trim() : ''
  if (!id) return () => {}
  let bucket = agentListeners.get(id)
  if (!bucket) {
    bucket = new Set()
    agentListeners.set(id, bucket)
  }
  bucket.add(fn)
  return () => {
    bucket.delete(fn)
    if (bucket.size === 0 && agentListeners.get(id) === bucket) {
      agentListeners.delete(id)
    }
  }
}

export function subscribeAgentCoarseState(agentId: string, fn: () => void): () => void {
  const id = typeof agentId === 'string' ? agentId.trim() : ''
  if (!id) return () => {}
  let bucket = agentCoarseListeners.get(id)
  if (!bucket) {
    bucket = new Set()
    agentCoarseListeners.set(id, bucket)
  }
  bucket.add(fn)
  return () => {
    bucket.delete(fn)
    if (bucket.size === 0 && agentCoarseListeners.get(id) === bucket) {
      agentCoarseListeners.delete(id)
    }
  }
}

export function subscribeWaitingAgentCount(fn: () => void): () => void {
  waitingCountListeners.add(fn)
  return () => {
    waitingCountListeners.delete(fn)
  }
}

export function subscribeAgentCoarseSummary(fn: () => void): () => void {
  coarseSummaryListeners.add(fn)
  return () => {
    coarseSummaryListeners.delete(fn)
  }
}

export function getAgentCoarseSummaryVersion(): number {
  return coarseSummaryVersion
}

export function getAgentStatusesSnapshot(): ReadonlyMap<string, AgentStatusSnapshot> {
  if (statusById.size === 0) return EMPTY_MAP
  if (cachedMapVersion !== mapVersion) {
    cachedSnapshotMap = new Map(statusById)
    cachedMapVersion = mapVersion
  }
  return cachedSnapshotMap
}

export function getAgentStatus(agentId?: string | null): AgentStatusSnapshot | null {
  const id = typeof agentId === 'string' ? agentId.trim() : ''
  if (!id) return null
  return statusById.get(id) ?? null
}

export function getAgentCoarseState(agentId?: string | null): AgentCoarseStateSnapshot | null {
  const id = typeof agentId === 'string' ? agentId.trim() : ''
  if (!id) return null
  return coarseById.get(id) ?? null
}

export function getWaitingAgentCount(): number {
  return waitingAgentCount
}

/** Per-agent React hook backed by atomic listener bucket (only re-renders when this agentId changes). */
export function useAgentStatus(agentId?: string | null): AgentStatusSnapshot | null {
  const id = typeof agentId === 'string' ? agentId.trim() : ''
  const subscribe = useCallback(
    (listener: () => void) => (id ? subscribeAgentStatus(id, listener) : NOOP_SUBSCRIBE()),
    [id],
  )
  const getSnapshot = useCallback(() => (id ? statusById.get(id) ?? null : null), [id])
  return useSyncExternalStore(subscribe, getSnapshot, RETURN_NULL)
}

/** Per-agent coarse status React hook (ignores step/title/engine/updatedAt ticks). */
export function useAgentCoarseState(agentId?: string | null): AgentCoarseStateSnapshot | null {
  const id = typeof agentId === 'string' ? agentId.trim() : ''
  const subscribe = useCallback(
    (listener: () => void) => (id ? subscribeAgentCoarseState(id, listener) : NOOP_SUBSCRIBE()),
    [id],
  )
  const getSnapshot = useCallback(() => (id ? coarseById.get(id) ?? null : null), [id])
  return useSyncExternalStore(subscribe, getSnapshot, RETURN_NULL)
}

/** Reactive waiting-agent counter (only re-renders when the waiting agent count changes). */
export function useWaitingAgentCount(): number {
  return useSyncExternalStore(subscribeWaitingAgentCount, getWaitingAgentCount, () => 0)
}

export function getAgentEngine(agentId?: string | null): AgentEngineSpec | null {
  return getAgentStatus(agentId)?.engine ?? null
}

export function getAgentTerminalBinding(agentId?: string | null): AgentTerminalEngineBinding | null {
  const engine = getAgentStatus(agentId)?.engine
  if (engine?.kind !== 'terminal-cli' || !engine.terminal?.terminalSessionId) return null
  return engine.terminal
}

export function isAgentBusy(agentId?: string | null): boolean {
  return isAgentStateActive(getAgentStatus(agentId)?.state)
}

export function setActiveAgentForReview(agentId: string | null): void {
  activeAgentIdForReview = typeof agentId === 'string' && agentId.trim() ? agentId.trim() : null
}

/**
 * When a snapshot arrives with the exact same `revision` and `state` as our cached snapshot
 * (e.g. after a Host restart resets revision to 1 and an earlier stub lacked turn-end metadata),
 * allow backfilling missing or strictly newer terminal turn metadata (`lastTurnEndReason`,
 * `lastTurnEndedAt`, `lastCompletedRevision`) without overwriting state or engine.
 */
function mergeSameRevisionTerminalMeta(
  prevHost: HostAgentStateSnapshot | undefined,
  existing: AgentStatusSnapshot,
  incoming: HostAgentStateSnapshot,
): HostAgentStateSnapshot | null {
  if (incoming.state !== existing.hostState) return null

  const incomingReason = typeof incoming.lastTurnEndReason === 'string' ? incoming.lastTurnEndReason.trim() : ''
  const existingReason = typeof existing.lastTurnEndReason === 'string' ? existing.lastTurnEndReason.trim() : ''
  const incomingEndedAt =
    typeof incoming.lastTurnEndedAt === 'number' &&
    Number.isFinite(incoming.lastTurnEndedAt) &&
    incoming.lastTurnEndedAt > 0
      ? incoming.lastTurnEndedAt
      : 0
  const existingEndedAt =
    typeof existing.lastTurnEndedAt === 'number' &&
    Number.isFinite(existing.lastTurnEndedAt) &&
    existing.lastTurnEndedAt > 0
      ? existing.lastTurnEndedAt
      : 0
  const incomingCompletedRev =
    typeof incoming.lastCompletedRevision === 'number' &&
    Number.isFinite(incoming.lastCompletedRevision) &&
    incoming.lastCompletedRevision > 0
      ? incoming.lastCompletedRevision
      : 0
  const existingCompletedRev =
    typeof existing.lastCompletedRevision === 'number' &&
    Number.isFinite(existing.lastCompletedRevision) &&
    existing.lastCompletedRevision > 0
      ? existing.lastCompletedRevision
      : 0

  const shouldFillReason = Boolean(incomingReason) && (!existingReason || incomingEndedAt > existingEndedAt)
  const shouldFillEndedAt = incomingEndedAt > existingEndedAt
  const shouldFillCompletedRev = incomingCompletedRev > existingCompletedRev

  if (!shouldFillReason && !shouldFillEndedAt && !shouldFillCompletedRev) {
    return null
  }

  const baseHost: HostAgentStateSnapshot = prevHost ?? {
    agentId: existing.agentId,
    revision: existing.revision,
    state: existing.hostState,
    ...(typeof existing.step === 'number' ? { step: existing.step } : {}),
    ...(typeof existing.waitingCount === 'number' ? { waitingCount: existing.waitingCount } : {}),
    ...(existing.waitingSource ? { waitingSource: existing.waitingSource } : {}),
    ...(existing.errorReason ? { errorReason: existing.errorReason } : {}),
    ...(existingEndedAt ? { lastTurnEndedAt: existingEndedAt } : {}),
    ...(existingReason ? { lastTurnEndReason: existingReason } : {}),
    ...(existingCompletedRev ? { lastCompletedRevision: existingCompletedRev } : {}),
    engine: existing.engine,
    updatedAt: existing.updatedAt,
  }

  return {
    ...baseHost,
    ...(shouldFillReason ? { lastTurnEndReason: incomingReason } : {}),
    ...(shouldFillEndedAt ? { lastTurnEndedAt: incomingEndedAt } : {}),
    ...(shouldFillCompletedRev ? { lastCompletedRevision: incomingCompletedRev } : {}),
  }
}

function applySingleIntoCommit(
  commit: PendingCommit,
  snapshot: HostAgentStateSnapshot,
  opts?: {
    title?: string
    mascot?: AgentStatusMascot
    activeAgentId?: string | null
    isVisible?: boolean
    force?: boolean
    preserveMissingStep?: boolean
  },
): boolean {
  if (!snapshot || typeof snapshot !== 'object') return false
  const id = typeof snapshot.agentId === 'string' ? snapshot.agentId.trim() : ''
  if (!id || typeof snapshot.revision !== 'number' || !Number.isFinite(snapshot.revision)) return false

  const existing = statusById.get(id)
  const prevHost = hostSnapshots.get(id)

  if (!opts?.force && existing) {
    if (snapshot.revision < existing.revision) return false
    if (snapshot.revision === existing.revision) {
      const mergedHost = mergeSameRevisionTerminalMeta(prevHost, existing, snapshot)
      if (mergedHost) {
        hostSnapshots.set(id, mergedHost)
        const rebuilt = buildSnapshot(
          mergedHost,
          opts ? { title: opts.title, mascot: opts.mascot } : undefined,
          existing,
        )
        if (sameSnapshot(existing, rebuilt)) {
          return false
        }
        stageSetSnapshot(commit, id, rebuilt)
        return true
      }
      const nextTitle = opts?.title !== undefined ? opts.title : existing.title
      const nextMascot = opts?.mascot !== undefined ? opts.mascot : existing.mascot
      if ((nextTitle ?? '') === (existing.title ?? '') && sameMascot(nextMascot, existing.mascot)) {
        return false
      }
      stageSetSnapshot(commit, id, {
        ...existing,
        ...(nextTitle ? { title: nextTitle } : {}),
        ...(nextMascot ? { mascot: nextMascot } : {}),
      })
      return true
    }
  }

  const normalizedHost: HostAgentStateSnapshot = {
    ...snapshot,
    agentId: id,
    ...(opts?.preserveMissingStep && snapshot.step === undefined && prevHost?.step !== undefined
      ? { step: prevHost.step }
      : {}),
    engine: normalizeEngine(snapshot.engine),
  }
  const activeId = opts?.activeAgentId !== undefined ? opts.activeAgentId : activeAgentIdForReview
  const visible = opts?.isVisible !== undefined ? opts.isVisible : isDocumentVisible()
  maybeAutoSuppressFocusedReview(normalizedHost, prevHost, activeId, visible)
  hostSnapshots.set(id, normalizedHost)

  const built = buildSnapshot(
    normalizedHost,
    opts ? { title: opts.title, mascot: opts.mascot } : undefined,
    existing,
  )
  if (existing && sameSnapshot(existing, built)) {
    return false
  }
  stageSetSnapshot(commit, id, built)
  return true
}

/**
 * Ingest a single Host-authoritative `HostAgentStateSnapshot`.
 * Drops updates with `snapshot.revision < existing.revision` (and never overwrites state/engine
 * when `snapshot.revision === existing.revision`, only allowing metadata & missing terminal turn backfill).
 */
export function applyHostAgentState(
  snapshot: HostAgentStateSnapshot,
  opts?: {
    title?: string
    mascot?: AgentStatusMascot
    activeAgentId?: string | null
    isVisible?: boolean
    force?: boolean
    owner?: object
  },
): boolean {
  if (!snapshot || typeof snapshot !== 'object') return false
  if (opts?.owner !== undefined) currentOwner = opts.owner
  const commit = beginCommit()
  const changed = applySingleIntoCommit(commit, snapshot, opts)
  if (changed) flushCommit(commit)
  return changed
}

/**
 * Batch-ingest coarse `agent/state-batch` items in a single pass.
 * Only notifies per-agent buckets whose specific `agentId` (or waiting count) actually changed.
 * Returns the list of agentIds whose status snapshot changed.
 */
export function applyHostAgentStateBatch(
  items: ReadonlyArray<AgentStateBatchItem>,
  opts?: {
    activeAgentId?: string | null
    isVisible?: boolean
    owner?: object
  },
): string[] {
  if (!Array.isArray(items) || items.length === 0) return []
  if (opts?.owner !== undefined) currentOwner = opts.owner
  const commit = beginCommit()
  const now = Date.now()
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const id = typeof item.agentId === 'string' ? item.agentId.trim() : ''
    if (!id || typeof item.revision !== 'number' || !Number.isFinite(item.revision)) continue
    if (item.state !== 'idle' && item.state !== 'working' && item.state !== 'waiting' && item.state !== 'error') {
      continue
    }
    const existing = statusById.get(id)
    const normalized: HostAgentStateSnapshot = {
      agentId: id,
      revision: item.revision,
      state: item.state,
      ...(typeof item.step === 'number' ? { step: item.step } : {}),
      ...(typeof item.waitingCount === 'number' ? { waitingCount: item.waitingCount } : {}),
      ...(item.waitingSource ? { waitingSource: item.waitingSource } : {}),
      ...(item.errorReason ? { errorReason: item.errorReason } : {}),
      ...(typeof item.lastTurnEndedAt === 'number' ? { lastTurnEndedAt: item.lastTurnEndedAt } : {}),
      ...(item.lastTurnEndReason ? { lastTurnEndReason: item.lastTurnEndReason } : {}),
      ...(typeof item.lastCompletedRevision === 'number'
        ? { lastCompletedRevision: item.lastCompletedRevision }
        : {}),
      engine: item.engine ? normalizeEngine(item.engine) : existing?.engine ?? DEFAULT_ENGINE,
      updatedAt:
        typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)
          ? item.updatedAt
          : existing?.updatedAt ?? now,
    }
    applySingleIntoCommit(commit, normalized, {
      activeAgentId: opts?.activeAgentId,
      isVisible: opts?.isVisible,
      preserveMissingStep: true,
    })
  }
  flushCommit(commit)
  return [...commit.changedIds]
}

/**
 * Batch-hydrate all agents from `GET /api/agents` in a single store notification.
 */
export function hydrateHostAgentStates(
  items: ReadonlyArray<{
    id: string
    agentState?: HostAgentStateSnapshot
    reviewedAt?: number
    title?: string
    mascot?: AgentStatusMascot
  }>,
  opts?: {
    activeAgentId?: string | null
    isVisible?: boolean
    pruneMissing?: boolean
    resetRevisions?: boolean
    owner?: object
  },
): void {
  if (opts?.owner !== undefined) currentOwner = opts.owner
  const commit = beginCommit()
  const presentIds = new Set<string>()
  const activeId = opts?.activeAgentId !== undefined ? opts.activeAgentId : activeAgentIdForReview
  const visible = opts?.isVisible !== undefined ? opts.isVisible : isDocumentVisible()

  for (const item of items) {
    const id = typeof item?.id === 'string' ? item.id.trim() : ''
    if (!id) continue
    presentIds.add(id)
    const serverReviewedAt =
      typeof item.reviewedAt === 'number' && Number.isFinite(item.reviewedAt) && item.reviewedAt > 0
        ? item.reviewedAt
        : undefined
    const reviewAdvanced = serverReviewedAt !== undefined && mergeAgentReviewedFromServer(id, serverReviewedAt)
    // If local cursor is strictly ahead of server (e.g. reviewed offline), push it back up monotonically.
    const localAt = getReviewedEntry(id)?.at
    const hostForSync = item.agentState ?? hostSnapshots.get(id)
    if (
      localAt !== undefined &&
      localAt > (serverReviewedAt ?? 0) &&
      hostForSync?.state !== 'error'
    ) {
      scheduleAgentReviewedSync(id, localAt)
    }
    const existing = statusById.get(id)
    const incoming = item.agentState
    if (incoming && typeof incoming.revision === 'number' && Number.isFinite(incoming.revision)) {
      const prevHost = hostSnapshots.get(id)
      const acceptState =
        opts?.resetRevisions === true || !existing || incoming.revision > existing.revision
      if (acceptState) {
        const normalizedHost: HostAgentStateSnapshot = {
          ...incoming,
          agentId: id,
          engine: normalizeEngine(incoming.engine),
        }
        maybeAutoSuppressFocusedReview(normalizedHost, prevHost, activeId, visible)
        hostSnapshots.set(id, normalizedHost)
        const built = buildSnapshot(
          normalizedHost,
          { title: item.title, mascot: item.mascot },
          existing,
        )
        if (!existing || !sameSnapshot(existing, built)) {
          stageSetSnapshot(commit, id, built)
        }
      } else if (existing && incoming.revision === existing.revision) {
        const mergedHost = mergeSameRevisionTerminalMeta(prevHost, existing, incoming)
        if (mergedHost) {
          hostSnapshots.set(id, mergedHost)
          const rebuilt = buildSnapshot(mergedHost, { title: item.title, mascot: item.mascot }, existing)
          if (!sameSnapshot(existing, rebuilt)) {
            stageSetSnapshot(commit, id, rebuilt)
          }
        } else if (reviewAdvanced && prevHost) {
          const rebuilt = buildSnapshot(prevHost, { title: item.title, mascot: item.mascot }, existing)
          if (!sameSnapshot(existing, rebuilt)) {
            stageSetSnapshot(commit, id, rebuilt)
          }
        } else {
          const nextTitle = item.title !== undefined ? item.title : existing.title
          const nextMascot = item.mascot !== undefined ? item.mascot : existing.mascot
          if ((nextTitle ?? '') !== (existing.title ?? '') || !sameMascot(nextMascot, existing.mascot)) {
            stageSetSnapshot(commit, id, {
              ...existing,
              ...(nextTitle ? { title: nextTitle } : {}),
              ...(nextMascot ? { mascot: nextMascot } : {}),
            })
          }
        }
      }
      continue
    }

    // Session item without agentState (e.g., freshly created local stub): keep or seed idle metadata
    if (existing) {
      const nextTitle = item.title !== undefined ? item.title : existing.title
      const nextMascot = item.mascot !== undefined ? item.mascot : existing.mascot
      if ((nextTitle ?? '') !== (existing.title ?? '') || !sameMascot(nextMascot, existing.mascot)) {
        stageSetSnapshot(commit, id, {
          ...existing,
          ...(nextTitle ? { title: nextTitle } : {}),
          ...(nextMascot ? { mascot: nextMascot } : {}),
        })
      }
    } else {
      const fallbackHost: HostAgentStateSnapshot = {
        agentId: id,
        revision: 0,
        state: 'idle',
        engine: DEFAULT_ENGINE,
        updatedAt: Date.now(),
      }
      hostSnapshots.set(id, fallbackHost)
      stageSetSnapshot(commit, id, buildSnapshot(fallbackHost, { title: item.title, mascot: item.mascot }))
    }
  }

  if (opts?.pruneMissing) {
    for (const id of [...statusById.keys()]) {
      if (!presentIds.has(id)) {
        hostSnapshots.delete(id)
        stageDeleteSnapshot(commit, id)
      }
    }
  }

  flushCommit(commit)
}

export function syncAgentMetadata(
  agentId: string,
  meta: { title?: string; mascot?: AgentStatusMascot },
): void {
  const id = agentId.trim()
  if (!id) return
  const existing = statusById.get(id)
  if (!existing) return
  const nextTitle = meta.title !== undefined ? meta.title : existing.title
  const nextMascot = meta.mascot !== undefined ? meta.mascot : existing.mascot
  if ((nextTitle ?? '') === (existing.title ?? '') && sameMascot(nextMascot, existing.mascot)) {
    return
  }
  const commit = beginCommit()
  stageSetSnapshot(commit, id, {
    ...existing,
    ...(nextTitle ? { title: nextTitle } : {}),
    ...(nextMascot ? { mascot: nextMascot } : {}),
  })
  flushCommit(commit)
}

export function removeAgentStatus(agentId: string): AgentStatusSnapshot | null {
  const id = agentId.trim()
  if (!id) return null
  const existing = statusById.get(id) ?? null
  if (!existing) return null
  hostSnapshots.delete(id)
  const commit = beginCommit()
  stageDeleteSnapshot(commit, id)
  flushCommit(commit)
  return existing
}

export function restoreAgentStatus(snapshot: AgentStatusSnapshot): void {
  if (!snapshot?.agentId) return
  hostSnapshots.set(snapshot.agentId, {
    agentId: snapshot.agentId,
    revision: snapshot.revision,
    state: snapshot.hostState,
    ...(snapshot.step !== undefined ? { step: snapshot.step } : {}),
    ...(snapshot.waitingCount !== undefined ? { waitingCount: snapshot.waitingCount } : {}),
    ...(snapshot.waitingSource ? { waitingSource: snapshot.waitingSource } : {}),
    ...(snapshot.errorReason ? { errorReason: snapshot.errorReason } : {}),
    ...(snapshot.lastTurnEndedAt !== undefined ? { lastTurnEndedAt: snapshot.lastTurnEndedAt } : {}),
    ...(snapshot.lastTurnEndReason ? { lastTurnEndReason: snapshot.lastTurnEndReason } : {}),
    ...(snapshot.lastCompletedRevision !== undefined
      ? { lastCompletedRevision: snapshot.lastCompletedRevision }
      : {}),
    engine: snapshot.engine,
    updatedAt: snapshot.updatedAt,
  })
  const commit = beginCommit()
  stageSetSnapshot(commit, snapshot.agentId, snapshot)
  flushCommit(commit)
}

/**
 * Reset stored revision floors on WS reconnect so snapshots from a restarted Host
 * (whose revisions restart from 1) are never rejected as stale.
 */
export function resetAgentStateRevisions(): void {
  // Drop Host-epoch revision watermarks while preserving wall-clock timestamps so
  // restarts (where revisions restart at 1) never suppress new 'review' or 'error' turns.
  if (!reviewedHydratedFromStorage && typeof localStorage !== 'undefined') {
    readStorageReviewedMap()
  }
  let reviewedChanged = false
  for (const [id, entry] of [...reviewedMemory.entries()]) {
    if (entry.rev !== undefined || entry.errorRev !== undefined) {
      const nextEntry: ReviewedWatermark = {}
      if (entry.at !== undefined) nextEntry.at = entry.at
      if (entry.errorAt !== undefined) nextEntry.errorAt = entry.errorAt
      if (nextEntry.at !== undefined || nextEntry.errorAt !== undefined) {
        reviewedMemory.set(id, nextEntry)
      } else {
        reviewedMemory.delete(id)
      }
      reviewedChanged = true
    }
  }
  if (reviewedChanged) persistReviewedMap()

  if (statusById.size === 0) return
  const commit = beginCommit()
  for (const [id, snap] of [...statusById.entries()]) {
    if (snap.revision !== 0) {
      stageSetSnapshot(commit, id, { ...snap, revision: 0 })
    }
    const host = hostSnapshots.get(id)
    if (host && host.revision !== 0) hostSnapshots.set(id, { ...host, revision: 0 })
  }
  flushCommit(commit)
}

/**
 * Mark an agent's current completion (and optionally current error) as reviewed locally.
 * Orthogonal to Host state: persists reviewed revision/timestamp and re-derives the 5-state snapshot.
 */
export function markAgentReviewed(agentId: string, opts?: { includeError?: boolean }): void {
  const id = typeof agentId === 'string' ? agentId.trim() : ''
  if (!id) return
  const includeError = opts?.includeError !== false
  const existing = statusById.get(id)
  const host = hostSnapshots.get(id)
  const prevReviewed = getReviewedEntry(id) ?? {}
  const hostEndedAt = host?.lastTurnEndedAt ?? existing?.lastTurnEndedAt ?? 0
  const fallbackAt = host?.updatedAt ?? existing?.updatedAt ?? Date.now()
  const baseAt = hostEndedAt > 0 ? hostEndedAt : fallbackAt
  const nextRev = Math.max(prevReviewed.rev ?? 0, host?.lastCompletedRevision ?? existing?.lastCompletedRevision ?? 0)
  const nextAt = Math.max(prevReviewed.at ?? 0, baseAt)
  const nextEntry: ReviewedWatermark = {
    ...prevReviewed,
    ...(nextRev > 0 ? { rev: nextRev } : {}),
    at: nextAt,
    ...(includeError
      ? {
          ...(host?.revision || existing?.revision
            ? { errorRev: Math.max(prevReviewed.errorRev ?? 0, host?.revision ?? existing?.revision ?? 0) }
            : {}),
          errorAt: Math.max(prevReviewed.errorAt ?? 0, baseAt),
        }
      : {}),
  }
  reviewedMemory.set(id, nextEntry)
  persistReviewedMap()
  // Never push a single-column server cursor update that would prematurely clear an unreviewed error
  // when a dwell timer calls markAgentReviewed(id, { includeError: false }).
  const hostIsError = (host?.state ?? existing?.hostState) === 'error'
  if (includeError || !hostIsError) {
    const syncTs = includeError ? Math.max(nextAt, nextEntry.errorAt ?? 0) : nextAt
    scheduleAgentReviewedSync(id, syncTs)
  }

  if (!existing || !host) return
  const rebuilt = buildSnapshot(host, undefined, existing)
  if (sameSnapshot(existing, rebuilt)) return
  const commit = beginCommit()
  stageSetSnapshot(commit, id, rebuilt)
  flushCommit(commit)
}

/** Re-read reviewed watermarks from localStorage (e.g. cross-tab `storage` event) and recompute affected snapshots. */
export function reconcileReviewedAgentsFromStorage(): void {
  readStorageReviewedMap()
  if (statusById.size === 0) return
  const commit = beginCommit()
  for (const [id, existing] of [...statusById.entries()]) {
    const host = hostSnapshots.get(id)
    if (!host) continue
    const rebuilt = buildSnapshot(host, undefined, existing)
    if (!sameSnapshot(existing, rebuilt)) {
      stageSetSnapshot(commit, id, rebuilt)
    }
  }
  flushCommit(commit)
}

/** Derives sparse `Record<agentId, AgentActivityState>` containing only non-idle entries. */
export function deriveAgentStatesRecord(
  map: ReadonlyMap<string, AgentStatusSnapshot> = statusById,
): Record<string, AgentActivityState> {
  const out: Record<string, AgentActivityState> = {}
  for (const [id, snap] of map) {
    if (snap.state !== 'idle') out[id] = snap.state
  }
  return out
}

export function agentStatesEqual(
  a: Record<string, AgentActivityState>,
  b: Record<string, AgentActivityState>,
): boolean {
  if (a === b) return true
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (a[key] !== b[key]) return false
  }
  return true
}

/**
 * Single authoritative frontend entry point for all engine transitions:
 * Native <-> ACP <-> Terminal CLI <-> Release Terminal.
 * Calls `POST /api/agents/:id/engine` and immediately applies the returned `agentState` snapshot.
 */
export async function switchAgentEngine(
  agentId: string,
  req: SwitchEngineRequest,
): Promise<SwitchEngineResponse> {
  const id = agentId.trim()
  if (!id) throw new Error('missing agentId')
  const res = await callApiResult(SESSION_CONTRACTS.switchEngine, {
    params: { id },
    body: req as unknown as import('@biu/types/api-contracts').ContractBody<typeof SESSION_CONTRACTS.switchEngine>,
  })
  if (!res.ok) {
    const message =
      (res.body && typeof res.body.error === 'string' && res.body.error) ||
      `switch engine failed (HTTP ${res.status})`
    throw new Error(message)
  }
  const data = res.data as unknown as SwitchEngineResponse
  if (data.agentState) {
    applyHostAgentState(data.agentState)
  }
  return data
}

/** Reset the status map when the owning view service disposes or switches workspace. */
export function resetAgentStatuses(owner?: object): void {
  if (owner !== undefined && currentOwner !== undefined && currentOwner !== owner) return
  clearAllStatusesInternal(true)
  if (owner === undefined || currentOwner === owner) currentOwner = undefined
}

/** For tests: resets store, host snapshots, and reviewed watermarks. */
export function clearAgentStatusesForTests(): void {
  currentOwner = undefined
  activeAgentIdForReview = null
  clearAgentReviewedForTests()
  clearAllStatusesInternal(true)
}
