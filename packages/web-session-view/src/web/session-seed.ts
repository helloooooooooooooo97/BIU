/** 打开会话只拉最近 100 轮。和 SESSION_TAIL_TURNS 同值，单独放这个文件是为了入口能早打 GET。 */
import { isStorageAvailable, readStorageString } from '@biu/web-client/client-storage'
import { apiFetch } from '@biu/web-client/api-client'
import { KeyedSingleflight, registerWorkspaceCache } from '@biu/web-client/cache'

export const SESSION_LOAD_TURNS = 100

const SESSIONS_LIST_HOLD_MS = 400
const SESSION_TURNS_HOLD_MS = 400

const sessionsListSingleflight = new KeyedSingleflight<string, unknown[] | null>()
const sessionTurnsSingleflight = new KeyedSingleflight<string, { status: number; body: unknown } | null>()

export function invalidateSessionTurnsCache(sessionId?: string) {
  if (sessionId) {
    sessionTurnsSingleflight.delete(sessionId)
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
  if (opts?.refresh) sessionsListSingleflight.delete('list')
  return sessionsListSingleflight.run(
    'list',
    async () => {
      const res = await apiFetch('/api/agents')
      if (!res.ok) return null
      const body = (await res.json()) as { sessions?: unknown[] }
      return Array.isArray(body.sessions) ? body.sessions : []
    },
    {
      holdMs: SESSIONS_LIST_HOLD_MS,
      shouldHold: (body) => body !== null,
    },
  ) as Promise<T[] | null>
}

export async function getSessionTurns<T = Record<string, unknown>>(
  sessionId: string,
  opts?: { refresh?: boolean },
): Promise<{ status: number; body: T } | null> {
  if (!sessionId) return null
  if (opts?.refresh) sessionTurnsSingleflight.delete(sessionId)
  return sessionTurnsSingleflight.run(
    sessionId,
    async () => {
      const res = await apiFetch(`/api/agents/${sessionId}?turns=${SESSION_LOAD_TURNS}`)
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
    return Boolean(readStorageString('biu.account.token'))
  } catch {
    return true
  }
}

function pickMostRecentSessionId(sessions: Array<{ id?: unknown; updatedAt?: unknown }>): string | undefined {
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

function parseDeepLinkedSessionId(pathname: string): string | undefined {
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
  const deepLinkedId = parseDeepLinkedSessionId(path)
  if (deepLinkedId) {
    void getSessionTurns(deepLinkedId)
    void getSessionsList()
    return
  }
  void getSessionsList().then((sessions) => {
    const id = pickMostRecentSessionId(sessions ?? [])
    if (id) void getSessionTurns(id)
  })
}
