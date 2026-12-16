import { emitAppEvent } from '@biu/web-client/app-events'
import { compactSessionEvents } from '../session-project.ts'
import type { AppRoute } from '../session-route.ts'
import { mostRecentSessionId } from '../session-groups.ts'
import { invalidateSessionTurnsCache } from '../sessions-list.ts'
import { fetchOlderSessionEventsApi, invalidateSessionInboxCache } from '../session-http-api.ts'
import {
  SESSION_TAIL_TURNS,
  emptyThreadResetPatch,
  pendingInspectorPatch,
} from '../session-state-helpers.ts'
import type { SessionNavigationHost } from './types.ts'

export class SessionNavigationController {
  constructor(private readonly host: SessionNavigationHost) {}

  /** URL → 状态：只由路由层调用，不回写 URL。
   * 只有 `/agents/:id` 才换成主 Session。搜索把页面/其它记录开到左侧、进数据模块，都不改全局会话。
   * 聊天首页冷启动拉最近一条；数据页只绑 sessionId，不拉 turns，等悬浮窗打开再补正文。 */
  async applyRoute(route: AppRoute) {
    if (route.kind === 'auth') return
    if (route.kind === 'session') {
      const state = this.host.getState()
      if (state.sessionId !== route.sessionId) {
        try {
          await this.host.load(route.sessionId, { view: route.view })
        } catch (error) {
          this.host.replace({
            error: String(error),
            sessionId: null,
            ...emptyThreadResetPatch(),
          })
          throw error
        }
      } else if (!state.nodes.length && !this.host.isThreadHydrated(route.sessionId)) {
        await this.ensureSessionThread()
      } else if (state.view !== route.view) {
        this.host.replace({
          view: route.view,
          focusCallId: route.view === 'chat' ? undefined : state.focusCallId,
        })
      }
      if (this.host.wantsTrajectory(route.view)) void this.host.ensureTrajectory()
      return
    }
    if (route.kind === 'home' || route.kind === 'workbench') {
      if (!this.host.getState().sessionId) await this.loadMostRecentSession()
      else await this.ensureSessionThread()
      return
    }
    if (!this.host.getState().sessionId) await this.bindMostRecentSession()
  }

  private async bindMostRecentSession(skipId?: string) {
    if (!this.host.getState().sessions.length) await this.host.refreshSessions()
    const state = this.host.getState()
    const latest = mostRecentSessionId(state.sessions.filter((item) => item.id !== skipId))
    if (!latest || state.sessionId === latest) return
    this.host.unmarkThreadHydrated(latest)
    const listedProject = state.sessions.find((item) => item.id === latest)?.project
    this.host.replace({
      sessionId: latest,
      project: listedProject,
      error: undefined,
      ...emptyThreadResetPatch(),
    })
  }

  async loadMostRecentSession(skipId?: string) {
    if (!this.host.getState().sessions.length) await this.host.refreshSessions()
    const state = this.host.getState()
    const latest = mostRecentSessionId(state.sessions.filter((item) => item.id !== skipId))
    if (!latest) return
    if (state.sessionId === latest && (state.nodes.length || this.host.isThreadHydrated(latest))) {
      return
    }
    const inflight = state.sessionId === latest ? this.host.getInflightRevalidate(latest) : undefined
    if (inflight) {
      await inflight
      return
    }
    await this.host.load(latest, { view: 'chat' })
  }

  /** 悬浮窗 / 发消息前补齐当前会话正文。数据页冷启动只绑了 id。 */
  async ensureSessionThread() {
    const state = this.host.getState()
    if (!state.sessionId) {
      await this.loadMostRecentSession()
      return
    }
    const sessionId = state.sessionId
    if (state.nodes.length || this.host.isThreadHydrated(sessionId)) return
    const inflight = this.host.getInflightRevalidate(sessionId)
    if (inflight) {
      await inflight
      return
    }
    await this.host.load(sessionId, { view: state.view || 'chat' })
  }

  /** 路由指向已删除/不存在的会话：不报 404，回首页并打开最近一条。 */
  async leaveMissingSession(sessionId: string) {
    this.host.dropCache(sessionId)
    this.host.clearBusyHold()
    const busySessions = { ...this.host.getState().busySessions }
    delete busySessions[sessionId]
    this.host.replace({
      error: undefined,
      sessionId: null,
      busySessions,
      pending: false,
      agentStatus: 'idle',
      ...emptyThreadResetPatch(),
      ...pendingInspectorPatch(),
    })
    if (typeof window !== 'undefined') {
      emitAppEvent('biu:session-missing', { sessionId })
    }
    await this.host.refreshSessions({ refresh: true })
    await this.loadMostRecentSession(sessionId)
  }

  onSocketReconnect() {
    invalidateSessionTurnsCache()
    invalidateSessionInboxCache()
    void this.host.refreshSessions({ refresh: true })
    const state = this.host.getState()
    if (!state.sessionId || state.switchingSession) return
    void this.host.revalidate(state.sessionId, state.view)
  }

  /** 上滑加载更早 chat turn；返回是否真正拉到了数据 */
  async loadOlder(): Promise<boolean> {
    this.host.flushChunkFrame()
    const { sessionId, hasMoreOlder, loadingOlder, events } = this.host.getState()
    if (!sessionId || !hasMoreOlder || loadingOlder) return false
    const beforeSeq = events[0]?.seq
    if (beforeSeq == null) return false
    this.host.replace({ loadingOlder: true })
    try {
      const body = await fetchOlderSessionEventsApi(sessionId, beforeSeq, SESSION_TAIL_TURNS)
      const older = compactSessionEvents(Array.isArray(body.events) ? body.events : [])
      if (!older.length) {
        this.host.replace({ hasMoreOlder: false, loadingOlder: false })
        return false
      }
      const seen = new Set(events.map((event) => event.seq))
      const merged = [...older.filter((event) => !seen.has(event.seq)), ...events].sort(
        (a, b) => a.seq - b.seq,
      )
      this.host.replace({
        events: merged,
        nodes: this.host.buildNodes(merged),
        hasMoreOlder: Boolean(body.hasMore),
        loadingOlder: false,
        totalTurns:
          typeof body.totalTurns === 'number' ? body.totalTurns : this.host.getState().totalTurns,
      })
      return true
    } catch (error) {
      this.host.replace({ loadingOlder: false, error: String(error) })
      return false
    }
  }
}
