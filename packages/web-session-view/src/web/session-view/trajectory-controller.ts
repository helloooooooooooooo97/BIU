import { t } from '@biu/public-i18n'
import { SESSION_VIEW_I18N_NS } from '../locales/index.ts'
import type { DerivedMessage, SessionEvent } from '../session-project.ts'
import {
  fetchSessionEventDetailApi,
  fetchSessionEventRequestApi,
  fetchSessionTrajectoryApi,
  fetchSessionUsageTrendApi,
} from '../session-http-api.ts'
import {
  TRAJECTORY_TAIL_TURNS,
  type ConversationView,
  type UsageTrend,
} from '../session-state-helpers.ts'
import type { SessionTrajectoryHost } from './types.ts'

export class SessionTrajectoryController {
  /** 右侧检查器或 debug 路由要实时轨迹：与 ConversationView 解耦 */
  private trajectoryLive = false
  private trajGen = 0
  private trajFetchSessionId: string | null = null
  private trajInflight: Promise<void> | null = null

  constructor(private readonly host: SessionTrajectoryHost) {}

  wantsTrajectory(view: ConversationView = this.host.getState().view) {
    return this.trajectoryLive || view === 'debug'
  }

  bumpGen() {
    this.trajGen += 1
  }

  /** 进入 Trajectory：只拉轻量 rows 索引，不拉全文 events。不改 ConversationView，避免 /agents/:id 把 debug 打回 chat。 */
  async ensureTrajectory() {
    const state = this.host.getState()
    const sessionId = state.sessionId
    if (!sessionId) return
    this.trajectoryLive = true
    if (state.trajectoryLoading && this.trajFetchSessionId === sessionId) return
    const gen = ++this.trajGen
    this.trajFetchSessionId = sessionId
    this.host.replace({ trajectoryLoading: true })
    try {
      const got = await fetchSessionTrajectoryApi(sessionId, { turns: TRAJECTORY_TAIL_TURNS })
      if (gen !== this.trajGen || this.host.getState().sessionId !== sessionId) return
      if (!got.ok || !got.body) {
        throw new Error(t('error.loadTrajectory', { status: got.status }, { ns: SESSION_VIEW_I18N_NS }))
      }
      this.host.replace({
        trajectory: Array.isArray(got.body.rows) ? got.body.rows : [],
        trajectoryHasMore: Boolean(got.body.hasMore),
        trajectoryLoading: false,
        totalTurns:
          typeof got.body.totalTurns === 'number' ? got.body.totalTurns : this.host.getState().totalTurns,
      })
    } catch (error) {
      if (gen !== this.trajGen || this.host.getState().sessionId !== sessionId) return
      this.host.replace({ trajectoryLoading: false, error: String(error) })
    }
  }

  /** 离开轨迹页后停止跟着每条事件刷新。debug 路由仍由 view 决定。 */
  releaseTrajectory() {
    if (!this.trajectoryLive) return
    this.trajectoryLive = false
    if (this.wantsTrajectory()) return
    this.trajGen += 1
    this.trajFetchSessionId = null
    if (this.host.getState().trajectoryLoading) {
      this.host.replace({ trajectoryLoading: false })
    }
  }

  async refreshTrajectoryIndex() {
    const sessionId = this.host.getState().sessionId
    if (!sessionId || !this.wantsTrajectory()) return
    if (this.trajInflight) return this.trajInflight
    const run = this.pullTrajectoryIndex(sessionId)
    this.trajInflight = run
    try {
      await run
    } finally {
      if (this.trajInflight === run) this.trajInflight = null
    }
  }

  private async pullTrajectoryIndex(sessionId: string) {
    const gen = this.trajGen
    try {
      const got = await fetchSessionTrajectoryApi(sessionId, { turns: TRAJECTORY_TAIL_TURNS })
      if (gen !== this.trajGen || this.host.getState().sessionId !== sessionId || !this.wantsTrajectory()) {
        return
      }
      if (!got.ok || !got.body) return
      const state = this.host.getState()
      const trajectory = Array.isArray(got.body.rows) ? got.body.rows : []
      const trajectoryHasMore = Boolean(got.body.hasMore)
      const totalTurns = typeof got.body.totalTurns === 'number' ? got.body.totalTurns : state.totalTurns
      const prev = state.trajectory
      const sameRows =
        prev.length === trajectory.length &&
        prev.every((row, index) => row.seq === trajectory[index]?.seq && row.type === trajectory[index]?.type)
      if (sameRows && state.trajectoryHasMore === trajectoryHasMore && state.totalTurns === totalTurns) return
      this.host.replace({ trajectory, trajectoryHasMore, totalTurns })
    } catch {
      /* ignore */
    }
  }

  async loadOlderTrajectory(): Promise<boolean> {
    const { sessionId, trajectoryHasMore, trajectoryLoading, trajectory } = this.host.getState()
    if (!sessionId || !trajectoryHasMore || trajectoryLoading) return false
    const beforeSeq = trajectory[0]?.seq
    if (beforeSeq == null) return false
    this.host.replace({ trajectoryLoading: true })
    try {
      const got = await fetchSessionTrajectoryApi(sessionId, { beforeSeq, turns: TRAJECTORY_TAIL_TURNS })
      if (!got.ok || !got.body) {
        throw new Error(t('error.loadOlderTrajectory', { status: got.status }, { ns: SESSION_VIEW_I18N_NS }))
      }
      const older = Array.isArray(got.body.rows) ? got.body.rows : []
      if (!older.length) {
        this.host.replace({ trajectoryHasMore: false, trajectoryLoading: false })
        return false
      }
      const seen = new Set(trajectory.map((row) => row.seq))
      const merged = [...older.filter((row) => !seen.has(row.seq)), ...trajectory].sort(
        (a, b) => a.seq - b.seq,
      )
      this.host.replace({
        trajectory: merged,
        trajectoryHasMore: Boolean(got.body.hasMore),
        trajectoryLoading: false,
        totalTurns:
          typeof got.body.totalTurns === 'number' ? got.body.totalTurns : this.host.getState().totalTurns,
      })
      return true
    } catch (error) {
      this.host.replace({ trajectoryLoading: false, error: String(error) })
      return false
    }
  }

  /** 详情懒加载：单条事件全文 */
  async fetchEventDetail(seq: number): Promise<SessionEvent | null> {
    const sessionId = this.host.getState().sessionId
    if (!sessionId) return null
    return fetchSessionEventDetailApi(sessionId, seq)
  }

  /** 拉取全量 usage 趋势（所有 step 的 input/output/cacheRead + 压缩点 seq），供用量面板折线图使用。 */
  async fetchUsageTrend(): Promise<UsageTrend> {
    const sessionId = this.host.getState().sessionId
    if (!sessionId) return { points: [], compactions: [] }
    return fetchSessionUsageTrendApi(sessionId)
  }

  async fetchEventRequest(seq: number): Promise<{ messages: DerivedMessage[]; toolsTokens: number }> {
    const sessionId = this.host.getState().sessionId
    if (!sessionId) return { messages: [], toolsTokens: 0 }
    return fetchSessionEventRequestApi(sessionId, seq)
  }
}
