import type { IncomingMessage } from 'node:http'
import type { Context } from 'cordis'
import type { WebSocket } from 'ws'
import { runWithAccount } from '@biu/host-runtime/data-paths'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { getAccountPort, getRealtimePort } from '@biu/host-runtime/ports'
import { consumeWsTicket } from './ws-ticket.ts'
import { extractRequestTokens } from './http-router.ts'

/**
 * 默认所有 WS 事件在已绑定空间的连接上均按租户隔离（fail-closed）；
 * 仅明确声明为无敏感载荷的全局广播事件允许跨租户推送。
 */
export const GLOBAL_BROADCAST_EVENTS = new Set(['plugins/changed', 'clock'])

/** 已绑定空间的连接只接收同一空间的租户事件。非 database 事件还要落到同一账号。数据变更要给同空间的其他成员，否则详情里的正文无法互相刷新。未绑定的本机连接仍接收全部。 */
export function deliverTenantEvent(
  socket: { workspaceId?: string; accountId?: string },
  type: string,
  event: { workspaceId?: string; accountId?: string } = {},
) {
  if (!socket.workspaceId) return true
  if (type === 'plugins/changed') {
    if (!event.workspaceId && !event.accountId) return true
    if (event.workspaceId && event.workspaceId !== socket.workspaceId) return false
    if (event.accountId && event.accountId !== socket.accountId) return false
    return true
  }
  if (GLOBAL_BROADCAST_EVENTS.has(type)) return true
  if (!event.workspaceId || event.workspaceId !== socket.workspaceId) return false
  if (type !== 'database' && event.accountId && event.accountId !== socket.accountId) return false
  return true
}

export const WS_HEARTBEAT_INTERVAL_MS = 30_000
export const WS_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_WS_PER_ACCOUNT = 20
const WS_BACKPRESSURE_DROP_BYTES = 1 * 1024 * 1024
const WS_BACKPRESSURE_KILL_BYTES = 8 * 1024 * 1024

export interface SocketMeta {
  accountId: string
  workspaceId: string
  token: string
}

export function maxWsPerAccount(): number {
  const configured = Number(process.env.BIU_WS_MAX_PER_ACCOUNT)
  if (Number.isInteger(configured) && configured > 0) return configured
  return DEFAULT_MAX_WS_PER_ACCOUNT
}

export function upgradePath(req: IncomingMessage) {
  try {
    return new URL(req.url ?? '/', 'http://localhost').pathname
  } catch {
    return '/'
  }
}

export function isDroppableStreamEvent(type: string, payload: unknown): boolean {
  if (type === 'channel/run-event' || type === 'channel/typing' || type === 'event' || type === 'clock') return true
  if (type === 'session' && payload && typeof payload === 'object') {
    const ev = (payload as { event?: { type?: string; partial?: unknown } }).event
    if (ev?.type === 'assistant/chunk') return true
    if ((ev?.type === 'tool/call' || ev?.type === 'tool/result') && ev.partial === true) return true
  }
  return false
}

export function isAccountScopedDatabaseEvent(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false
  const rec = payload as { scope?: unknown; private?: unknown }
  return rec.private === true || rec.scope === 'notices'
}

export type SocketSendOutcome = 'sent' | 'dropped' | 'kicked' | 'closed'

export function safeSocketSend(socket: WebSocket, data: string, droppable = false): SocketSendOutcome {
  if (socket.readyState !== socket.OPEN) return 'closed'
  const buffered = socket.bufferedAmount
  if (buffered > WS_BACKPRESSURE_KILL_BYTES) {
    try {
      socket.terminate()
    } catch {
      /* ignore */
    }
    return 'kicked'
  }
  if (droppable && buffered > WS_BACKPRESSURE_DROP_BYTES) return 'dropped'
  try {
    socket.send(data, (err) => {
      if (err) {
        try {
          socket.terminate()
        } catch {
          /* ignore */
        }
      }
    })
    return 'sent'
  } catch {
    try {
      socket.terminate()
    } catch {
      /* ignore */
    }
    return 'closed'
  }
}

export async function authenticateSocket(ctx: Context, request: IncomingMessage) {
  const url = new URL(request.url ?? '/', 'http://localhost')
  const { bearerToken, cookieToken } = extractRequestTokens(request)
  const preview = url.searchParams.get('landingPreview') === '1'
  const wsTicketRaw = preview ? '' : String(url.searchParams.get('wsTicket') ?? '').trim()
  let token = preview ? '' : (url.searchParams.get('token') ?? (bearerToken || cookieToken))
  let workspaceId = preview ? '' : (url.searchParams.get('workspaceId') ?? '')
  let accountId = ''
  const store = getAccountPort(ctx)?.store as
    | (NonNullable<ReturnType<typeof getAccountPort>>['store'] & {
        accountByTokenAsync?: (token: string) => Promise<{ id: string } | null>
        activeWorkspaceIdAsync?: () => Promise<string | null>
        isMemberAsync?: (accountId: string, workspaceId: string) => Promise<boolean>
      })
    | undefined
  const resolveAccountIdByToken = async (rawToken: string): Promise<string> => {
    if (!rawToken) return ''
    const acc = store?.accountByTokenAsync ? await store.accountByTokenAsync(rawToken) : store?.accountByToken?.(rawToken)
    return acc?.id ?? ''
  }
  if (wsTicketRaw) {
    const realtime = getRealtimePort(ctx)
    let consumed
    try {
      consumed = realtime ? await realtime.consumeWsTicket(wsTicketRaw) : consumeWsTicket(wsTicketRaw)
    } catch (err) {
      ctx.logger?.('http')?.warn(`ws ticket consume failed: ${String(err)}`)
      return { accountId: '', workspaceId: '', token: '', error: 4401 as const }
    }
    if (!consumed) {
      return { accountId: '', workspaceId: '', token: '', error: 4401 as const }
    }
    if (workspaceId && workspaceId !== consumed.workspaceId) {
      return { accountId: consumed.accountId, workspaceId, token: consumed.sessionToken, error: 4403 as const }
    }
    accountId = consumed.accountId
    workspaceId = consumed.workspaceId
    token = consumed.sessionToken
    // Verify underlying session is still active when sessionToken is present
    if (
      token &&
      (store?.accountByTokenAsync || store?.accountByToken) &&
      (await resolveAccountIdByToken(token)) !== accountId
    ) {
      return { accountId: '', workspaceId, token: '', error: 4401 as const }
    }
  } else {
    try {
      accountId = token ? await resolveAccountIdByToken(token) : ''
    } catch {
      accountId = ''
    }
  }
  if (!workspaceId && accountId) {
    workspaceId = await runWithAccount(accountId, async () => {
      const ws = store?.activeWorkspaceIdAsync ? await store.activeWorkspaceIdAsync() : store?.activeWorkspaceId?.()
      return String(ws ?? '').trim()
    })
  }
  if (
    accountId &&
    workspaceId &&
    (store?.isMemberAsync || store?.isMember) &&
    !(store.isMemberAsync ? await store.isMemberAsync(accountId, workspaceId) : store.isMember!(accountId, workspaceId))
  ) {
    return { accountId, workspaceId, token, error: 4403 as const }
  }
  if (getRuntimePolicy().authzMode === 'rbac' && (!accountId || !workspaceId)) {
    return { accountId, workspaceId, token, error: 4401 as const }
  }
  return { accountId, workspaceId, token, error: 0 as const }
}
