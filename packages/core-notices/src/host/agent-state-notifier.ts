import type { Context } from 'cordis'
import { currentTenantScope } from '@biu/host-runtime/data-paths'
import { getAccountPort, getSessionsPort } from '@biu/host-runtime/ports'
import { isCancelledTurnEndReason } from '@biu/types/session'
import type { NoticeKind } from './notices-store.ts'
import type { NoticesService, NoticeToastLevel } from './notices-service.ts'

export const MIN_IDLE_NOTIFY_TURN_MS = 10_000

const MAX_TRACKED_AGENTS = 4096
const MAX_DEDUPE_KEYS = 8192
const MAX_ERROR_BODY_LEN = 240
const WAITING_TOAST_DURATION_MS = 6500
const ERROR_TOAST_DURATION_MS = 6500
const IDLE_TOAST_DURATION_MS = 4500

export type AgentStateNotifySnapshot = {
  agentId: string
  revision: number
  state: 'idle' | 'working' | 'waiting' | 'error'
  waitingCount?: number
  waitingSource?: 'approval' | 'terminal-prompt'
  errorReason?: string
  lastTurnEndedAt?: number
  lastTurnEndReason?: string
  lastCompletedRevision?: number
  updatedAt: number
}

interface TrackedAgentState {
  state: AgentStateNotifySnapshot['state']
  revision: number
  waitingSource?: AgentStateNotifySnapshot['waitingSource']
  lastCompletedRevision?: number
  workingStartedAt?: number
}

export interface AgentStateNotifierOptions {
  minIdleTurnMs?: number
  resolveTitle?: (agentId: string) => string | Promise<string>
  resolveScope?: (agentId: string) => { accountId?: string; workspaceId?: string } | Promise<{ accountId?: string; workspaceId?: string }>
}

interface PendingNotification {
  agentId: string
  state: 'waiting' | 'error' | 'idle'
  kind: NoticeKind
  level: NoticeToastLevel
  durationMs: number
  sourceKey: string
  dedupeKey: string
  toastFallbackId: string
  href: string
  body: string
  waitingSource?: AgentStateNotifySnapshot['waitingSource']
  waitingCount?: number
  durationMsElapsed?: number
  initialAccountId: string
  initialWorkspaceId: string
  buildTitle: (agentTitle: string) => string
}

function recordDedupeKey(seen: Set<string>, key: string): boolean {
  if (seen.has(key)) return false
  if (seen.size >= MAX_DEDUPE_KEYS) {
    const oldest = seen.values().next().value
    if (oldest !== undefined) seen.delete(oldest)
  }
  seen.add(key)
  return true
}

function defaultTimestamp(snapshot: AgentStateNotifySnapshot): number {
  return typeof snapshot.updatedAt === 'number' && Number.isFinite(snapshot.updatedAt) && snapshot.updatedAt > 0
    ? snapshot.updatedAt
    : Date.now()
}

function buildDedupeKey(snapshot: AgentStateNotifySnapshot): string {
  if (snapshot.state === 'waiting') {
    return `${snapshot.agentId}\0waiting\0${snapshot.waitingSource ?? 'approval'}:${snapshot.revision}`
  }
  const completedToken =
    typeof snapshot.lastCompletedRevision === 'number' ? snapshot.lastCompletedRevision : snapshot.revision
  return `${snapshot.agentId}\0${snapshot.state}\0${completedToken}`
}

function isValidSnapshot(raw: unknown): raw is AgentStateNotifySnapshot {
  if (!raw || typeof raw !== 'object') return false
  const rec = raw as Record<string, unknown>
  if (typeof rec.agentId !== 'string' || !rec.agentId.trim()) return false
  if (typeof rec.revision !== 'number' || !Number.isFinite(rec.revision)) return false
  return rec.state === 'idle' || rec.state === 'working' || rec.state === 'waiting' || rec.state === 'error'
}

async function resolveDefaultAgentTitle(ctx: Context, agentId: string): Promise<string> {
  const sessions = getSessionsPort(ctx) as
    | {
        peek?: (id: string) => { config?: { title?: string } } | undefined
        peekSummary?: (id: string) => { title?: string } | null | undefined
        peekSummaryAsync?: (id: string) => Promise<{ title?: string } | null | undefined>
      }
    | undefined
  const fromPeek = sessions?.peek?.(agentId)?.config?.title?.trim()
  if (fromPeek) return fromPeek
  const fromSummary = sessions?.peekSummary?.(agentId)?.title?.trim()
  if (fromSummary) return fromSummary
  if (typeof sessions?.peekSummaryAsync === 'function') {
    try {
      const summary = await sessions.peekSummaryAsync(agentId)
      const fromAsync = summary?.title?.trim()
      if (fromAsync) return fromAsync
    } catch {
      /* fall back to generic label */
    }
  }
  return '代理'
}

async function resolveDefaultAgentScope(
  ctx: Context,
  agentId: string,
  initialAccountId: string,
  initialWorkspaceId: string,
): Promise<{ accountId: string; workspaceId: string }> {
  let accountId = initialAccountId
  let workspaceId = initialWorkspaceId
  if (accountId && workspaceId) {
    return { accountId, workspaceId }
  }
  const accStore = getAccountPort(ctx)?.store
  if (typeof accStore?.tenantForRecordAsync === 'function') {
    try {
      const tenant = await accStore.tenantForRecordAsync('/agents', agentId)
      if (!accountId && tenant?.accountId?.trim()) accountId = tenant.accountId.trim()
      if (!workspaceId && tenant?.workspaceId?.trim()) workspaceId = tenant.workspaceId.trim()
    } catch {
      /* keep initial scope */
    }
  }
  return { accountId, workspaceId }
}

/**
 * Watches Host-authoritative `agent/state` edge transitions and emits inbox notices + toasts
 * across native / ACP / terminal-cli engines with strict dedup and startup hydration protection.
 */
export function attachAgentStateNotifier(
  ctx: Context,
  service: NoticesService,
  options?: AgentStateNotifierOptions,
): { dispose: () => void } {
  const minIdleTurnMs =
    typeof options?.minIdleTurnMs === 'number' && Number.isFinite(options.minIdleTurnMs) && options.minIdleTurnMs >= 0
      ? options.minIdleTurnMs
      : MIN_IDLE_NOTIFY_TURN_MS
  const prevByAgent = new Map<string, TrackedAgentState>()
  const seenKeys = new Set<string>()
  let disposed = false

  const rememberAgent = (agentId: string, next: TrackedAgentState) => {
    if (prevByAgent.has(agentId)) {
      prevByAgent.delete(agentId)
    } else if (prevByAgent.size >= MAX_TRACKED_AGENTS) {
      for (const [id, entry] of prevByAgent) {
        if (prevByAgent.size < MAX_TRACKED_AGENTS) break
        if (entry.state === 'working' || entry.state === 'waiting') continue
        prevByAgent.delete(id)
      }
      if (prevByAgent.size >= MAX_TRACKED_AGENTS) {
        const oldest = prevByAgent.keys().next().value
        if (oldest !== undefined) prevByAgent.delete(oldest)
      }
    }
    prevByAgent.set(agentId, next)
  }

  const dispatch = async (pending: PendingNotification) => {
    if (disposed) return
    const [rawTitle, scope] = await Promise.all([
      options?.resolveTitle
        ? Promise.resolve(options.resolveTitle(pending.agentId)).catch(() => '代理')
        : resolveDefaultAgentTitle(ctx, pending.agentId),
      options?.resolveScope
        ? Promise.resolve(options.resolveScope(pending.agentId))
            .then((resolved) => ({
              accountId: resolved.accountId?.trim() || pending.initialAccountId,
              workspaceId: resolved.workspaceId?.trim() || pending.initialWorkspaceId,
            }))
            .catch(() => ({
              accountId: pending.initialAccountId,
              workspaceId: pending.initialWorkspaceId,
            }))
        : resolveDefaultAgentScope(ctx, pending.agentId, pending.initialAccountId, pending.initialWorkspaceId),
    ])
    if (disposed) return
    const agentTitle = rawTitle?.trim() || '代理'
    const title = pending.buildTitle(agentTitle)

    let noticeId: string | undefined
    if (service.store.hasSqlDriver()) {
      try {
        const row = await service.pushAsync({
          title,
          ...(pending.body ? { body: pending.body } : {}),
          kind: pending.kind,
          level: pending.level,
          href: pending.href,
          sourceKey: pending.sourceKey,
          ...(scope.accountId ? { accountId: scope.accountId } : {}),
          ...(scope.workspaceId ? { workspaceId: scope.workspaceId } : {}),
        })
        noticeId = row?.id
      } catch (error) {
        console.warn('[notices-agent-state] failed to push notice', error)
      }
    }

    if (disposed) return
    service.emitToast(
      {
        id: noticeId ?? pending.toastFallbackId,
        title,
        ...(pending.body ? { body: pending.body } : {}),
        level: pending.level,
        href: pending.href,
        durationMs: pending.durationMs,
        createdAt: Date.now(),
        agentId: pending.agentId,
        silentIfFocused: true,
      },
      scope.workspaceId,
      scope.accountId,
    )
  }

  const onAgentState = (raw: unknown) => {
    if (disposed || !isValidSnapshot(raw)) return
    const agentId = raw.agentId.trim()
    const ts = defaultTimestamp(raw)
    const prev = prevByAgent.get(agentId)

    // Never emit notifications for the first snapshot seen for an agent (startup / hydration baseline).
    if (!prev) {
      rememberAgent(agentId, {
        state: raw.state,
        revision: raw.revision,
        waitingSource: raw.waitingSource,
        lastCompletedRevision: raw.lastCompletedRevision,
        ...(raw.state === 'working' ? { workingStartedAt: ts } : {}),
      })
      return
    }

    // Drop stale or duplicate revisions.
    if (raw.revision <= prev.revision) return

    let nextWorkingStartedAt = prev.workingStartedAt
    if (raw.state === 'working') {
      // Preserve turn start timestamp across working -> waiting -> working approval pauses.
      if (prev.state !== 'working' && prev.state !== 'waiting') {
        nextWorkingStartedAt = ts
      } else if (nextWorkingStartedAt === undefined) {
        nextWorkingStartedAt = ts
      }
    } else if (raw.state === 'idle' || raw.state === 'error') {
      nextWorkingStartedAt = undefined
    }

    const prevState = prev.state
    const prevWorkingStartedAt = prev.workingStartedAt

    rememberAgent(agentId, {
      state: raw.state,
      revision: raw.revision,
      waitingSource: raw.waitingSource,
      lastCompletedRevision: raw.lastCompletedRevision,
      ...(nextWorkingStartedAt !== undefined ? { workingStartedAt: nextWorkingStartedAt } : {}),
    })

    // Strictly edge-triggered from `working` to (`waiting` | `error` | `idle`).
    if (prevState !== 'working' || raw.state === 'working') return

    const dedupeKey = buildDedupeKey({ ...raw, agentId })
    const scope = currentTenantScope()
    const href = `/agents/${encodeURIComponent(agentId)}`

    if (raw.state === 'waiting') {
      if (!recordDedupeKey(seenKeys, dedupeKey)) return
      const waitingSource = raw.waitingSource === 'terminal-prompt' ? 'terminal-prompt' : 'approval'
      const waitingCount =
        typeof raw.waitingCount === 'number' && Number.isFinite(raw.waitingCount) && raw.waitingCount > 0
          ? Math.floor(raw.waitingCount)
          : 1
      void dispatch({
        agentId,
        state: 'waiting',
        kind: waitingSource === 'terminal-prompt' ? 'session' : 'approval',
        level: 'warning',
        durationMs: WAITING_TOAST_DURATION_MS,
        sourceKey: `agent-state:${agentId}:waiting:${waitingSource}`,
        dedupeKey,
        toastFallbackId: `agent-state-${agentId}-waiting-${raw.revision}`,
        href,
        body:
          waitingSource === 'terminal-prompt'
            ? '终端进程正在等待你的输入或确认'
            : waitingCount > 1
              ? `有 ${waitingCount} 项操作等待你的审批`
              : '有操作等待你的审批',
        waitingSource,
        waitingCount,
        initialAccountId: scope.accountId,
        initialWorkspaceId: scope.workspaceId,
        buildTitle: (agentTitle) =>
          waitingSource === 'terminal-prompt' ? `${agentTitle} 等待输入` : `${agentTitle} 需要审批`,
      })
      return
    }

    if (raw.state === 'error') {
      if (isCancelledTurnEndReason(raw.errorReason) || isCancelledTurnEndReason(raw.lastTurnEndReason)) {
        return
      }
      if (!recordDedupeKey(seenKeys, dedupeKey)) return
      const reason = typeof raw.errorReason === 'string' ? raw.errorReason.trim().slice(0, MAX_ERROR_BODY_LEN) : ''
      void dispatch({
        agentId,
        state: 'error',
        kind: 'session',
        level: 'error',
        durationMs: ERROR_TOAST_DURATION_MS,
        sourceKey: `agent-state:${agentId}:error`,
        dedupeKey,
        toastFallbackId: `agent-state-${agentId}-error-${raw.lastCompletedRevision ?? raw.revision}`,
        href,
        body: reason || '代理执行过程中遇到错误',
        initialAccountId: scope.accountId,
        initialWorkspaceId: scope.workspaceId,
        buildTitle: (agentTitle) => `${agentTitle} 执行出错`,
      })
      return
    }

    // working -> idle: cancelled/aborted turns return quietly to idle; otherwise only notify when duration >= threshold.
    if (isCancelledTurnEndReason(raw.lastTurnEndReason)) return
    const endedAt =
      typeof raw.lastTurnEndedAt === 'number' && Number.isFinite(raw.lastTurnEndedAt) && raw.lastTurnEndedAt > 0
        ? raw.lastTurnEndedAt
        : ts
    const durationMsElapsed =
      typeof prevWorkingStartedAt === 'number' && Number.isFinite(prevWorkingStartedAt)
        ? Math.max(0, endedAt - prevWorkingStartedAt)
        : 0
    if (durationMsElapsed < minIdleTurnMs) return
    if (!recordDedupeKey(seenKeys, dedupeKey)) return
    const seconds = Math.max(1, Math.round(durationMsElapsed / 1000))
    void dispatch({
      agentId,
      state: 'idle',
      kind: 'session',
      level: 'success',
      durationMs: IDLE_TOAST_DURATION_MS,
      sourceKey: `agent-state:${agentId}:idle`,
      dedupeKey,
      toastFallbackId: `agent-state-${agentId}-idle-${raw.lastCompletedRevision ?? raw.revision}`,
      href,
      body: `耗时 ${seconds}s`,
      durationMsElapsed,
      initialAccountId: scope.accountId,
      initialWorkspaceId: scope.workspaceId,
      buildTitle: (agentTitle) => `${agentTitle} 已完成`,
    })
  }

  const onSessionDeleted = (raw: unknown) => {
    const aid =
      raw && typeof raw === 'object' && typeof (raw as { agentId?: unknown }).agentId === 'string'
        ? (raw as { agentId: string }).agentId.trim()
        : ''
    if (!aid) return
    prevByAgent.delete(aid)
  }

  const offState = typeof ctx.on === 'function' ? ctx.on('agent/state' as never, onAgentState as never) : undefined
  const offDeleted =
    typeof ctx.on === 'function' ? ctx.on('session/deleted' as never, onSessionDeleted as never) : undefined

  return {
    dispose() {
      disposed = true
      offState?.()
      offDeleted?.()
      prevByAgent.clear()
      seenKeys.clear()
    },
  }
}
