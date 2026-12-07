import { lazy, memo, Suspense, useEffect, useState } from 'react'
import './composer.css'
import { ArrowUpIcon, PlusIcon } from '@heroicons/react/16/solid'
import { readStorageString } from '@biu/web-client/client-storage'
import { onAppEvent } from '@biu/web-client/app-events'
import type { SlotProps } from '@biu/web-slots'
import { bindSessionView, useSessionViewValue, type SessionViewService } from '@biu/web-session-view'
import { usePickState, type PickService } from '@biu/core-pick/web'
import { isComposerFocusPending, requestComposerFocus } from '@biu/web-app-shell/chat-overlay'

const DRAFT_KEY = 'chat.draft'

const FullChatComposer = lazy(() =>
  import('./composer.tsx').then((m) => ({ default: m.ChatComposer })),
)

function hasStoredDraft(sessionId: string | null): boolean {
  if (!sessionId) return false
  try {
    const raw = readStorageString(DRAFT_KEY)
    if (!raw) return false
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    return Boolean(parsed && typeof parsed[sessionId] === 'string' && String(parsed[sessionId]).trim())
  } catch {
    return false
  }
}

/**
 * 渐进式轻壳聊天输入框：
 * 首屏零 Tiptap 依赖秒开；当用户点击/聚焦/拖入、存在草稿/Pick 引用/审批队列/活跃 Goal、
 * 或触发 `biu:composer-focus` 事件时无缝水合完整的 Tiptap `ChatComposer`。
 */
export const LazyChatComposerShell = memo(function LazyChatComposerShell(props: SlotProps) {
  const useSessionView = props.useSessionView as ReturnType<typeof bindSessionView>
  const sessionView = props.sessionView as SessionViewService
  const pick = props.pick as PickService | undefined
  const sessionSource = sessionView ?? useSessionView

  const sessionId = useSessionViewValue(sessionSource, (state) => state.sessionId)
  const pending = useSessionViewValue(sessionSource, (state) => state.pending)
  const inboxLen = useSessionViewValue(sessionSource, (state) => state.inbox.length)
  const hasGoal = useSessionViewValue(sessionSource, (state) => {
    const goal = state.sessions.find((item) => item.id === state.sessionId)?.goal
    return Boolean(goal && (goal.status === 'pursuing' || goal.status === 'paused'))
  })
  const pickState = usePickState(pick)

  const [hydrated, setHydrated] = useState(
    () =>
      pending ||
      inboxLen > 0 ||
      hasGoal ||
      pickState.refs.length > 0 ||
      pickState.picking ||
      isComposerFocusPending() ||
      hasStoredDraft(sessionId),
  )

  const mustHydrateNow =
    !hydrated &&
    (pending ||
      inboxLen > 0 ||
      hasGoal ||
      pickState.refs.length > 0 ||
      pickState.picking ||
      isComposerFocusPending() ||
      hasStoredDraft(sessionId))

  if (mustHydrateNow) {
    setHydrated(true)
  }

  useEffect(() => {
    if (hydrated) return
    return onAppEvent('biu:composer-focus', () => {
      setHydrated(true)
    })
  }, [hydrated])

  const activate = (focusAfter = true) => {
    if (focusAfter) requestComposerFocus()
    setHydrated(true)
  }

  const shellFallback = (
    <div className="composer-stack" data-biu-ignore>
      <div
        className="composer-pill"
        data-testid="composer-lazy-shell"
        onPointerDown={() => activate(true)}
        onDragEnter={() => activate(false)}
      >
        <div className="composer-pill-row">
          <button
            type="button"
            className="composer-plus"
            title="添加工具 (/)"
            aria-label="添加工具"
            onClick={() => activate(true)}
          >
            <PlusIcon className="size-4" aria-hidden />
          </button>
          <div className="composer-editor">
            <input
              type="text"
              readOnly
              className="composer-tiptap composer-lazy-input"
              placeholder="Add a follow up"
              aria-label="输入消息"
              onFocus={() => activate(true)}
            />
          </div>
          <div className="composer-pill-right">
            <button
              type="button"
              className="composer-send"
              disabled
              aria-label="发送"
              title="发送"
            >
              <ArrowUpIcon className="size-3.5" aria-hidden />
            </button>
          </div>
        </div>
      </div>
    </div>
  )

  if (!hydrated) return shellFallback

  return (
    <Suspense fallback={shellFallback}>
      <FullChatComposer {...props} />
    </Suspense>
  )
})
