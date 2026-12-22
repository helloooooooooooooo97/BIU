/** 打开会话只拉最近 100 轮。和 SESSION_TAIL_TURNS 同值，单独放这个文件是为了入口能早打 GET。 */
import { isStorageAvailable, readAccountToken, readActiveWorkspaceId } from '@biu/web-client/storage'
import { apiFetch } from '@biu/web-client/api-client'
import { KeyedSingleflight, registerWorkspaceCache } from '@biu/web-client/cache'
import { rememberRecordTitles } from '@biu/web-client/record-title-cache'
import { getWorkspaceEndpoint } from '@biu/web-client/workspace-transport'

export const SESSION_LOAD_TURNS = 100

const SESSIONS_LIST_HOLD_MS = 400
const SESSION_TURNS_HOLD_MS = 400

const sessionsListSingleflight = new KeyedSingleflight<string, unknown[] | null>()
const sessionTurnsSingleflight = new KeyedSingleflight<string, { status: number; body: unknown } | null>()

function isLandingPreview(): boolean {
  if (typeof window === 'undefined') return false
  return new URLSearchParams(window.location?.search ?? '').get('landingPreview') === '1'
}

function currentSessionSeedScopeKey(): string {
  const ep = getWorkspaceEndpoint()
  const ws = ep.workspaceId || readActiveWorkspaceId()
  return `${ep.mode}|${ep.origin}|${ws}`
}

/** 入口预取比 shell 的 fetch 拦截器更早执行；主动带上当前标签页的空间与令牌，避免冷启动/硬刷新回落到账号默认空间。 */
function sessionSeedHeaders(): HeadersInit | undefined {
  if (typeof window === 'undefined' || isLandingPreview()) return undefined
  const headers: Record<string, string> = {}
  try {
    const workspaceId = getWorkspaceEndpoint().workspaceId || readActiveWorkspaceId()
    if (workspaceId) headers['x-biu-workspace-id'] = workspaceId
    const token = readAccountToken()
    if (token) headers.authorization = `Bearer ${token}`
  } catch {
    /* ignore */
  }
  return Object.keys(headers).length ? headers : undefined
}

export function invalidateSessionTurnsCache(agentId?: string) {
  if (agentId) {
    sessionTurnsSingleflight.delete(`${currentSessionSeedScopeKey()}|${agentId}`)
    sessionTurnsSingleflight.delete(agentId)
    return
  }
  sessionTurnsSingleflight.clear()
}

export function resetSessionsListGet() {
  sessionsListSingleflight.clear()
  sessionTurnsSingleflight.clear()
}

registerWorkspaceCache('web-session-view-list', resetSessionsListGet)

/** One in-flight GET /api/agents for boot seed, constructor, applyRoute, and fsdb:change. */
export async function getSessionsList<T = Record<string, unknown>>(opts?: {
  refresh?: boolean
}): Promise<T[] | null> {
  const key = `${currentSessionSeedScopeKey()}|list`
  if (opts?.refresh) sessionsListSingleflight.delete(key)
  return sessionsListSingleflight.run(
    key,
    async () => {
      const headers = sessionSeedHeaders()
      const res = await apiFetch('/api/agents', headers ? { headers } : undefined)
      if (!res.ok) return null
      const body = (await res.json()) as { sessions?: unknown[] }
      const list = Array.isArray(body.sessions) ? body.sessions : []
      const seedEntries: Array<readonly [string, string]> = []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const rec = item as { id?: unknown; title?: unknown }
        const id = typeof rec.id === 'string' ? rec.id.trim() : ''
        const title = typeof rec.title === 'string' ? rec.title.trim() : ''
        if (id && title) seedEntries.push([`/agents/${id}`, title])
      }
      if (seedEntries.length > 0) rememberRecordTitles(seedEntries)
      return list
    },
    {
      holdMs: SESSIONS_LIST_HOLD_MS,
      shouldHold: (body) => body !== null,
    },
  ) as Promise<T[] | null>
}

export async function getSessionTurns<T = Record<string, unknown>>(
  agentId: string,
  opts?: { refresh?: boolean },
): Promise<{ status: number; body: T } | null> {
  if (!agentId) return null
  const key = `${currentSessionSeedScopeKey()}|${agentId}`
  if (opts?.refresh) sessionTurnsSingleflight.delete(key)
  return sessionTurnsSingleflight.run(
    key,
    async () => {
      const headers = sessionSeedHeaders()
      const res = await apiFetch(`/api/agents/${agentId}?turns=${SESSION_LOAD_TURNS}`, headers ? { headers } : undefined)
      const body = (await res.json().catch(() => ({}))) as unknown
      return { status: res.status, body }
    },
    {
      holdMs: SESSION_TURNS_HOLD_MS,
      shouldHold: (got) => Boolean(got && got.status >= 200 && got.status < 300),
    },
  ) as Promise<{ status: number; body: T } | null>
}

export function hasAccountToken() {
  if (!isStorageAvailable()) return true
  try {
    return Boolean(readAccountToken())
  } catch {
    return true
  }
}

function pickMostRecentAgentId(sessions: Array<{ id?: unknown; updatedAt?: unknown }>): string | undefined {
  let best: { id: string; updatedAt: number } | undefined
  for (const item of sessions) {
    const id = typeof item.id === 'string' ? item.id : ''
    if (!id) continue
    const updatedAt = typeof item.updatedAt === 'number' ? item.updatedAt : 0
    if (
      !best ||
      updatedAt > best.updatedAt ||
      (updatedAt === best.updatedAt && id.localeCompare(best.id) < 0)
    ) {
      best = { id, updatedAt }
    }
  }
  return best?.id
}

function parseDeepLinkedAgentId(pathname: string): string | undefined {
  const match = /^\/agents\/([^/?#]+)/.exec(pathname)
  if (!match?.[1]) return undefined
  try {
    const id = decodeURIComponent(match[1]).trim()
    return id || undefined
  } catch {
    return undefined
  }
}

/** 入口在插件图加载前先打列表和目标会话 turns：深链 /agents/:id 时并行预取目标会话，首页再回退最近一条。 */
export function seedHomeSessionFetches(pathname?: string) {
  if (typeof window === 'undefined') return
  if (!hasAccountToken()) return
  const path = pathname ?? window.location?.pathname ?? ''
  const deepLinkedId = parseDeepLinkedAgentId(path)
  if (deepLinkedId) {
    void getSessionTurns(deepLinkedId)
    void getSessionsList()
    return
  }
  void getSessionsList().then((sessions) => {
    const id = pickMostRecentAgentId(sessions ?? [])
    if (id) void getSessionTurns(id)
  })
}
