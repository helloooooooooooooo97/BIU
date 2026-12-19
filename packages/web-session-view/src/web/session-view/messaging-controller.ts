import { t } from '@biu/public-i18n'
import { captureLiveUiContext } from '../live-ui-context.ts'
import { SESSION_VIEW_I18N_NS } from '../locales/index.ts'
import {
  fetchSessionInboxApi,
  postCancelSessionApi,
  postControlGoalApi,
  postDropInboxItemApi,
  postFlushInboxApi,
  postPatchInboxItemApi,
  postSessionMessageApi,
  postSteerInboxApi,
} from '../session-http-api.ts'
import { reconcileInboxWithLocals, type InboxKind, type InboxQueueItem } from '../session-state-helpers.ts'
import type { SessionMessagingHost } from './types.ts'

export class SessionMessagingController {
  constructor(private readonly host: SessionMessagingHost) {}

  async send(
    text: string,
    kind: InboxKind = 'wake',
    extraTools: string[] = [],
    images: Array<{ name: string; mime: string; url: string }> = [],
  ) {
    this.host.flushChunkFrame()
    const content = text.trim()
    const pics = images
      .filter((item) => item?.url && /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i.test(item.url))
      .slice(0, 6)
    if (!content && !pics.length) return
    const agentId = await this.host.ensureSession()
    const tools = [...new Set(extraTools.map((name) => name.trim()).filter(Boolean))]
    const liveContext = captureLiveUiContext(this.host.liveView)
    const state = this.host.getState()
    const busy = state.pending || state.agentStatus === 'running'
    const hasWake = state.inbox.some((item) => item.kind === 'wake')
    // 忙碌且已有 wake：再发 → inject；否则 wake。
    // 空闲 wake 也必须 wait:false：否则 POST 会卡到整段生成完（背长文会空等七八秒，
    // 轨迹里也没有 assistant/chunk），HTTP/1 还可能堵住同域 WS。
    // steer：忙碌时步间纠偏（下一步注入、不中断当前回合）；空闲时退化为普通 wake，避免被搁置。
    const effectiveKind: InboxKind =
      kind === 'steer'
        ? busy
          ? 'steer'
          : 'wake'
        : kind === 'inject' || (kind === 'wake' && busy && hasWake)
          ? 'inject'
          : 'wake'
    const imagePayload = pics.length ? { images: pics } : {}
    const imageFallbackText = t('message.imageFallback', undefined, { ns: SESSION_VIEW_I18N_NS })
    const body: Record<string, unknown> =
      effectiveKind !== 'wake'
        ? {
            text: content || imageFallbackText,
            kind: effectiveKind,
            ...(tools.length ? { extraTools: tools } : {}),
            ...(liveContext ? { liveContext } : {}),
            ...imagePayload,
          }
        : {
            text: content || imageFallbackText,
            wait: false,
            ...(tools.length ? { extraTools: tools } : {}),
            ...(liveContext ? { liveContext } : {}),
            ...imagePayload,
          }

    const localId = busy ? this.enqueueLocalInbox(effectiveKind, content || imageFallbackText) : null

    if (effectiveKind !== 'wake') {
      try {
        const { ok, status, data } = await postSessionMessageApi(agentId, body)
        if (localId) this.removeLocalInbox(localId)
        if (!ok) {
          const errMsg = data.error || t('error.injectFailed', { status }, { ns: SESSION_VIEW_I18N_NS })
          this.host.replace({ error: errMsg })
          throw new Error(errMsg)
        }
        if (Array.isArray(data.inbox)) this.setInbox(data.inbox, agentId)
      } catch (error) {
        if (localId) this.removeLocalInbox(localId)
        throw error
      }
      return
    }

    this.host.markBusyHold()
    this.host.setAgentStatus('running', undefined, agentId)
    this.host.replace({ error: undefined })
    if (!busy) this.host.paintOutgoingUser(agentId, content || imageFallbackText, pics)
    try {
      const { ok, status, data } = await postSessionMessageApi(agentId, body)
      if (localId) this.removeLocalInbox(localId)
      if (!ok) throw new Error(data.error || t('error.sendFailed', { status }, { ns: SESSION_VIEW_I18N_NS }))
      if (Array.isArray(data.inbox)) this.setInbox(data.inbox, data.agentId ?? agentId)
      // 服务端同步执行完（如 /goal 斜杠命令或瞬间结束）且明确回报 busy:false 时，立即结束乐观呼吸态
      if (data.busy === false) {
        this.host.setAgentStatus('idle', undefined, data.agentId ?? agentId)
      }
      // wait:false：HTTP 立刻返回，token / 状态走 WS。不要 GET 整页，会和首包 chunk 抢，看起来像先卡再整段弹出。
      if (
        typeof data.text === 'string' &&
        (data.text.startsWith('模型调用失败：') || data.text.startsWith('Model call failed:'))
      ) {
        this.host.replace({ error: data.text })
      }
    } catch (error) {
      if (localId) this.removeLocalInbox(localId)
      try {
        await this.host.load(agentId, { view: this.host.getState().view, wait: true })
      } catch {
        /* 加载失败时仍展示下方 error */
      }
      this.host.setAgentStatus('idle', undefined, agentId)
      this.host.replace({ error: String(error) })
      throw error
    }
    // 成功后不要在 finally 里强行 idle：agent 仍在跑，状态交给 WS agent/status
  }

  private enqueueLocalInbox(kind: InboxKind, text: string) {
    const id = `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    this.host.replace({ inbox: [...this.host.getState().inbox, { id, kind, text }] })
    return id
  }

  private removeLocalInbox(localId: string) {
    const inbox = this.host.getState().inbox
    if (!inbox.some((item) => item.id === localId)) return
    this.host.replace({ inbox: inbox.filter((item) => item.id !== localId) })
  }

  setInbox(inbox: InboxQueueItem[], agentId?: string) {
    const state = this.host.getState()
    const id = agentId ?? state.agentId
    if (id && state.agentId && id !== state.agentId) return
    const next = reconcileInboxWithLocals(state.inbox, inbox)
    if (JSON.stringify(next) === JSON.stringify(state.inbox)) return
    this.host.replace({ inbox: next })
  }

  async dropInboxItem(itemId: string) {
    const agentId = this.host.getState().agentId
    if (!agentId || !itemId) return false
    if (itemId.startsWith('local-')) {
      this.removeLocalInbox(itemId)
      return true
    }
    try {
      const { ok, status, data } = await postDropInboxItemApi(agentId, itemId)
      if (!ok) {
        // 404 (unknown inbox item): item was already claimed or dropped on the server — resync silently.
        if (status === 404 || data.error === 'unknown inbox item') {
          if (Array.isArray(data.inbox)) this.setInbox(data.inbox, agentId)
          else {
            this.host.replace({ inbox: this.host.getState().inbox.filter((item) => item.id !== itemId) })
            void this.refreshInbox(agentId)
          }
          if (this.host.getState().error === 'unknown inbox item') this.host.replace({ error: undefined })
          return false
        }
        this.host.replace({
          error: data.error || t('error.dropInboxFailed', { status }, { ns: SESSION_VIEW_I18N_NS }),
        })
        return false
      }
      if (Array.isArray(data.inbox)) this.setInbox(data.inbox, agentId)
      return true
    } catch (error) {
      this.host.replace({ error: String(error) })
      return false
    }
  }

  async patchInboxItem(itemId: string, text: string) {
    const agentId = this.host.getState().agentId
    if (!agentId || !itemId) return false
    if (itemId.startsWith('local-')) {
      const trimmed = text.trim()
      if (!trimmed) return false
      this.host.replace({
        inbox: this.host.getState().inbox.map((item) => (item.id === itemId ? { ...item, text: trimmed } : item)),
      })
      return true
    }
    try {
      const { ok, status, data } = await postPatchInboxItemApi(agentId, itemId, text)
      if (!ok) {
        if (status === 404 || data.error === 'unknown inbox item') {
          if (Array.isArray(data.inbox)) this.setInbox(data.inbox, agentId)
          else void this.refreshInbox(agentId)
          if (this.host.getState().error === 'unknown inbox item') this.host.replace({ error: undefined })
          return false
        }
        this.host.replace({
          error: data.error || t('error.patchInboxFailed', { status }, { ns: SESSION_VIEW_I18N_NS }),
        })
        return false
      }
      if (Array.isArray(data.inbox)) this.setInbox(data.inbox, agentId)
      return true
    } catch (error) {
      this.host.replace({ error: String(error) })
      return false
    }
  }

  async refreshInbox(agentId = this.host.getState().agentId) {
    if (!agentId) {
      this.host.replace({ inbox: [] })
      return
    }
    try {
      const inbox = await fetchSessionInboxApi(agentId)
      if (!inbox || this.host.getState().agentId !== agentId) return
      this.setInbox(inbox, agentId)
    } catch {
      /* 静默 */
    }
  }

  async cancel() {
    this.host.flushChunkFrame()
    const state = this.host.getState()
    const agentId = state.agentId
    if (!agentId) return
    const goal = state.sessions.find((item) => item.id === agentId)?.goal
    const aborting = postCancelSessionApi(agentId)
    if (goal?.status === 'pursuing') void this.controlGoal('pause')
    await aborting
    this.host.setAgentStatus('idle', undefined, agentId)
  }

  async controlGoal(action: 'pause' | 'resume' | 'clear') {
    const agentId = this.host.getState().agentId
    if (!agentId) return
    const { ok, data } = await postControlGoalApi(agentId, action)
    if (!ok) {
      this.host.replace({
        error: data.error || t('error.goalControlFailed', { action }, { ns: SESSION_VIEW_I18N_NS }),
      })
      return
    }
    const state = this.host.getState()
    const goal = data.goal ?? undefined
    const busyAgents = { ...state.busyAgents }
    if (action === 'resume') {
      this.host.markLocalRun(agentId)
      busyAgents[agentId] = true
      this.host.markBusyHold()
    } else {
      this.host.markLocalIdle(agentId)
      delete busyAgents[agentId]
    }
    const sessions = state.sessions.map((item) =>
      item.id === agentId ? { ...item, goal, busy: action === 'resume' } : item,
    )
    this.host.replace({
      sessions,
      busyAgents,
      ...(action === 'pause' || action === 'clear' ? { pending: false, agentStatus: 'idle' as const } : {}),
      ...(action === 'resume' ? { pending: true, agentStatus: 'running' as const } : {}),
      error: undefined,
    })
  }

  /** 步间纠偏：忙碌时下一步注入且不中断当前回合；空闲时等同 wake。 */
  steer(text: string, extraTools: string[] = [], images: Array<{ name: string; mime: string; url: string }> = []) {
    return this.send(text, 'steer', extraTools, images)
  }

  /** 真·步间 Steer：把排队中的指定项（或全部项）提升为 steer，下一步无损注入，不 abort 当前回合。 */
  async steerInbox(itemId?: string) {
    const state = this.host.getState()
    const agentId = state.agentId
    if (!agentId || !state.inbox.length) return false
    if (itemId && itemId.startsWith('local-')) {
      this.host.replace({
        inbox: state.inbox.map((item) => (item.id === itemId ? { ...item, kind: 'steer' as const } : item)),
      })
      return true
    }
    try {
      const { ok, status, data } = await postSteerInboxApi(agentId, itemId)
      if (!ok) {
        if (status === 404 || data.error === 'unknown inbox item') {
          if (Array.isArray(data.inbox)) this.setInbox(data.inbox, agentId)
          else void this.refreshInbox(agentId)
          return false
        }
        this.host.replace({
          error: data.error || t('error.flushInboxFailed', { status }, { ns: SESSION_VIEW_I18N_NS }),
        })
        return false
      }
      if (Array.isArray(data.inbox)) this.setInbox(data.inbox, agentId)
      return Boolean(data.steered)
    } catch (error) {
      this.host.replace({ error: String(error) })
      return false
    }
  }

  /** 空回车：abort 当前回合并立刻 claim 队列（队列非空即可，服务端会把首项提升为 wake） */
  async flushInbox() {
    const state = this.host.getState()
    const agentId = state.agentId
    if (!agentId) return false
    if (!state.inbox.length) return false
    this.host.markBusyHold()
    this.host.setAgentStatus('running', undefined, agentId)
    try {
      const { ok, status, data } = await postFlushInboxApi(agentId)
      if (!ok) {
        this.host.replace({
          error: data.error || t('error.flushInboxFailed', { status }, { ns: SESSION_VIEW_I18N_NS }),
        })
        return false
      }
      if (Array.isArray(data.inbox)) this.setInbox(data.inbox, agentId)
      return Boolean(data.flushed)
    } catch (error) {
      this.host.replace({ error: String(error) })
      return false
    }
  }
}
