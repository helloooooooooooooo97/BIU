import { t } from '@biu/public-i18n'
import { isAgentBusy } from '@biu/web-client/agent-status'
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
    const busy = isAgentBusy(agentId)
    const hasWake = state.inbox.some((item) => item.kind === 'wake')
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
        if (data.agentState) this.host.applyAgentState(data.agentState)
        if (Array.isArray(data.inbox)) this.setInbox(data.inbox, agentId)
      } catch (error) {
        if (localId) this.removeLocalInbox(localId)
        throw error
      }
      return
    }

    this.host.replace({ error: undefined })
    if (!busy) this.host.paintOutgoingUser(agentId, content || imageFallbackText, pics)
    try {
      const { ok, status, data } = await postSessionMessageApi(agentId, body)
      if (localId) this.removeLocalInbox(localId)
      if (!ok) throw new Error(data.error || t('error.sendFailed', { status }, { ns: SESSION_VIEW_I18N_NS }))
      if (data.agentState) this.host.applyAgentState(data.agentState)
      if (Array.isArray(data.inbox)) this.setInbox(data.inbox, data.agentId ?? agentId)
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
      this.host.replace({ error: String(error) })
      throw error
    }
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
    const agentState = await aborting
    if (agentState) this.host.applyAgentState(agentState)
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
    if (data.agentState) this.host.applyAgentState(data.agentState)
    const state = this.host.getState()
    const goal = data.goal ?? undefined
    const sessions = state.sessions.map((item) =>
      item.id === agentId ? { ...item, goal } : item,
    )
    this.host.replace({
      sessions,
      error: undefined,
    })
  }

  steer(text: string, extraTools: string[] = [], images: Array<{ name: string; mime: string; url: string }> = []) {
    return this.send(text, 'steer', extraTools, images)
  }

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

  async flushInbox() {
    const state = this.host.getState()
    const agentId = state.agentId
    if (!agentId) return false
    if (!state.inbox.length) return false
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
