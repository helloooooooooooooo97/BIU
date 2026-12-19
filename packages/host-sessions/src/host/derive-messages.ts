import { assistantContentForApi, isVisionImageUrl, stampMessageSeqs, type LlmMessage } from '@biu/host-llm'
import {
  isSessionCompactPoint,
  sessionCompactSummaryText,
  type SessionEvent,
} from '@biu/types/session'
import { isVisionArtifactUrl } from './artifacts.ts'
import { dedupeToolCalls } from './session-heal.ts'

const VALID_LLM_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/

function sanitizeToolCallNameForApi(name: string): string {
  if (VALID_LLM_TOOL_NAME.test(name)) return name
  const cleaned = name
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64)
  return cleaned || 'acp_tool'
}

function pushDerived(messages: LlmMessage[], message: LlmMessage, seq: number) {
  messages.push(stampMessageSeqs(message, [seq]))
}

export interface DerivedState {
  system: string
  body: LlmMessage[]
  pendingOrder: string[]
  pendingNames: Map<string, string>
  readyDetail: Map<string, { detail: string; seq: number }>
  partialToolDetail: Map<string, string>
}

export function createDerivedState(): DerivedState {
  return {
    system: '',
    body: [],
    pendingOrder: [],
    pendingNames: new Map(),
    readyDetail: new Map(),
    partialToolDetail: new Map(),
  }
}

export function advanceDerivedState(
  state: DerivedState,
  events: readonly SessionEvent[],
  omit: Set<number>,
): void {
  const emitReadyTools = () => {
    while (state.pendingOrder.length && state.readyDetail.has(state.pendingOrder[0]!)) {
      const id = state.pendingOrder.shift()!
      const ready = state.readyDetail.get(id)!
      pushDerived(state.body, { role: 'tool', tool_call_id: id, content: ready.detail }, ready.seq)
      state.readyDetail.delete(id)
      state.pendingNames.delete(id)
      state.partialToolDetail.delete(id)
    }
  }

  const flushOrphanTools = () => {
    if (!state.pendingOrder.length) return
    for (const id of state.pendingOrder) {
      const name = state.pendingNames.get(id) || id
      const content =
        state.readyDetail.get(id)?.detail ||
        state.partialToolDetail.get(id) ||
        `interrupted: missing tool result for ${name}`
      pushDerived(state.body, { role: 'tool', tool_call_id: id, content }, state.readyDetail.get(id)?.seq ?? 0)
    }
    state.pendingOrder = []
    state.pendingNames.clear()
    state.readyDetail.clear()
    state.partialToolDetail.clear()
  }

  for (const event of events) {
    // 压缩点：sessions 的 compact/clear（含旧独立工具名）。从此处重起，摘要取调用参数。
    if (isSessionCompactPoint(event)) {
      state.body.length = 0
      state.pendingOrder = []
      state.pendingNames.clear()
      state.readyDetail.clear()
      state.partialToolDetail.clear()
      const text = sessionCompactSummaryText(event)
      if (text) {
        pushDerived(state.body, { role: 'system', content: `[已压缩的历史摘要] ${text}` }, event.seq)
      }
    } else if (event.type === 'system/prompt') {
      state.system = event.text
    } else if (event.type === 'user/message') {
      flushOrphanTools()
      const images = omit.has(event.seq)
        ? []
        : event.images?.filter(
            (item) => item?.url && (isVisionImageUrl(item.url) || isVisionArtifactUrl(item.url)),
          ) ?? []
      const liveContext = event.liveContext?.trim() || ''
      if (images.length) {
        pushDerived(
          state.body,
          {
            role: 'user',
            content: [
              ...(event.text.trim() ? [{ type: 'text' as const, text: event.text }] : []),
              ...images.map((item) => ({ type: 'image_url' as const, image_url: { url: item.url } })),
              ...(liveContext ? [{ type: 'text' as const, text: liveContext }] : []),
            ],
          },
          event.seq,
        )
      } else {
        const content = liveContext
          ? event.text
            ? `${event.text}\n\n${liveContext}`
            : liveContext
          : event.text
        pushDerived(state.body, { role: 'user', content }, event.seq)
      }
    } else if (event.type === 'assistant/message') {
      flushOrphanTools()
      const uniqueToolCalls = event.tool_calls?.length ? dedupeToolCalls(event.tool_calls).items : []
      const hasToolCalls = uniqueToolCalls.length > 0
      pushDerived(
        state.body,
        {
          role: 'assistant',
          content: assistantContentForApi(event.text, hasToolCalls),
          ...(hasToolCalls
            ? {
                tool_calls: uniqueToolCalls.map((call) => ({
                  id: call.id,
                  type: 'function',
                  function: { name: sanitizeToolCallNameForApi(call.name), arguments: call.arguments },
                })),
              }
            : {}),
        },
        event.seq,
      )
      if (hasToolCalls) {
        state.pendingOrder = uniqueToolCalls.map((call) => call.id)
        for (const call of uniqueToolCalls) state.pendingNames.set(call.id, call.name)
      }
    } else if (event.type === 'tool/result') {
      // 错位/重复的 tool/result 不能进 LLM（否则报 tool 必须跟在 tool_calls 后）
      if (!state.pendingNames.has(event.id)) continue
      if (event.partial) {
        state.partialToolDetail.set(event.id, event.detail)
        continue
      }
      state.readyDetail.set(event.id, { detail: event.detail, seq: event.seq })
      emitReadyTools()
    }
  }
}

export function finalizeDerivedMessages(state: DerivedState): LlmMessage[] {
  const out: LlmMessage[] = state.system
    ? [stampMessageSeqs({ role: 'system', content: state.system }, [0]), ...state.body]
    : [...state.body]
  if (state.pendingOrder.length > 0) {
    for (const id of state.pendingOrder) {
      const name = state.pendingNames.get(id) || id
      const content =
        state.readyDetail.get(id)?.detail ||
        state.partialToolDetail.get(id) ||
        `interrupted: missing tool result for ${name}`
      pushDerived(out, { role: 'tool', tool_call_id: id, content }, state.readyDetail.get(id)?.seq ?? 0)
    }
  }
  return out
}

export function deriveMessages(events: SessionEvent[], omitImageSeqs?: Iterable<number>): LlmMessage[] {
  const state = createDerivedState()
  advanceDerivedState(state, events, new Set(omitImageSeqs))
  return finalizeDerivedMessages(state)
}
