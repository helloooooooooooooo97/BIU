import { lazy, memo, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import './composer.css'
import { ArrowUpIcon, ChevronDownIcon, PlusIcon } from '@heroicons/react/16/solid'
import { ConfirmDialog } from '@biu/biu-ui'
import { AcpCliIcon } from '@biu/biu-ui/acp-cli-icon'
import { BiuOfficialAvatar } from '@biu/biu-ui/workspace-avatar'
import { emitAppEvent, onAppEvents } from '@biu/web-client/app-events'
import {
  getAgentStatusesSnapshot,
  isAgentStateActive,
  subscribeAgentStatuses,
  switchAgentEngine,
} from '@biu/web-client/agent-status'
import type { SlotProps } from '@biu/web-slots'
import { bindSessionView, useSessionViewValue, type SessionViewService } from '@biu/web-session-view'
import { usePickState, type PickService } from '@biu/core-pick/web'
import { isComposerFocusPending, requestComposerFocus } from '@biu/web-app-shell/chat-overlay'
import { useT } from '@biu/public-i18n/react'
import { readDraftMap, readNativeModelPreview, requestComposerModelMenuOpen } from './composer-drafts.ts'
import { CHAT_I18N_NS } from './locales/index.ts'
import { resolveAcpTriggerPreview, terminalCliDisplayLabel } from './use-composer-acp.ts'

const FullChatComposer = lazy(() =>
  import('./composer.tsx').then((m) => ({ default: m.ChatComposer })),
)

/**
 * 渐进式轻壳聊天输入框：
 * 首屏零 Tiptap 依赖秒开，同时直接展示当前执行引擎 logo 与模型名；
 * 当用户点击/聚焦/点模型按钮/拖入、存在草稿/Pick 引用/审批队列/活跃 Goal、
 * 或触发 `biu:composer-focus` / `biu:open-model-menu` 事件时无缝水合完整的 Tiptap `ChatComposer`。
 */
export const LazyChatComposerShell = memo(function LazyChatComposerShell(props: SlotProps) {
  const t = useT(CHAT_I18N_NS)
  const useSessionView = props.useSessionView as ReturnType<typeof bindSessionView>
  const sessionView = props.sessionView as SessionViewService
  const pick = props.pick as PickService | undefined
  const sessionSource = sessionView ?? useSessionView

  const agentId = useSessionViewValue(sessionSource, (state) => state.agentId)
  const activeSession = useSessionViewValue(
    sessionSource,
    (state) => state.sessions.find((item) => item.id === state.agentId) ?? null,
  )
  const inboxLen = useSessionViewValue(sessionSource, (state) => state.inbox.length)
  const hasGoal = Boolean(
    activeSession?.goal && (activeSession.goal.status === 'pursuing' || activeSession.goal.status === 'paused'),
  )
  const pickState = usePickState(pick)
  const pending = useSyncExternalStore(
    subscribeAgentStatuses,
    () => Boolean(agentId && isAgentStateActive(getAgentStatusesSnapshot().get(agentId)?.state)),
    () => false,
  )
  const terminalBinding = useSyncExternalStore(
    subscribeAgentStatuses,
    () => {
      const snap = agentId ? getAgentStatusesSnapshot().get(agentId) : undefined
      return snap?.engine.kind === 'terminal-cli' && snap.engine.terminal?.terminalSessionId
        ? snap.engine.terminal
        : null
    },
    () => null,
  )
  const terminalTakeover = terminalBinding && agentId
    ? {
        agentId,
        paneId: `terminal::${terminalBinding.terminalSessionId}`,
        sessionId: terminalBinding.terminalSessionId,
        cliId: terminalBinding.cliId,
        cliLabel: terminalCliDisplayLabel(terminalBinding.cliId),
      }
    : null
  const takeoverAgentRunning = pending
  const [releaseConfirmOpen, setReleaseConfirmOpen] = useState(false)
  const [releasingTakeover, setReleasingTakeover] = useState(false)

  useEffect(() => {
    if (!terminalTakeover) {
      setReleaseConfirmOpen(false)
      setReleasingTakeover(false)
    }
  }, [terminalTakeover, agentId])

  const [hydrated, setHydrated] = useState(
    () =>
      pending ||
      inboxLen > 0 ||
      hasGoal ||
      pickState.refs.length > 0 ||
      pickState.picking ||
      isComposerFocusPending(),
  )
  const activatedRef = useRef(false)

  const hasDraft = useMemo(() => {
    if (hydrated || !agentId) return false
    const draft = readDraftMap()[agentId]
    return Boolean(draft && draft.trim())
  }, [agentId, hydrated])

  const shouldHydrate =
    hydrated ||
    pending ||
    inboxLen > 0 ||
    hasGoal ||
    pickState.refs.length > 0 ||
    pickState.picking ||
    isComposerFocusPending() ||
    hasDraft

  useEffect(() => {
    if (shouldHydrate) {
      activatedRef.current = true
      if (!hydrated) setHydrated(true)
      return
    }
    return onAppEvents(['biu:composer-focus', 'biu:open-model-menu', 'biu:open-model-config'], (type) => {
      activatedRef.current = true
      if (type === 'biu:open-model-menu') requestComposerModelMenuOpen()
      setHydrated(true)
    })
  }, [shouldHydrate, hydrated])

  const activate = (focusAfter = true) => {
    if (shouldHydrate || activatedRef.current) return
    activatedRef.current = true
    if (focusAfter) requestComposerFocus()
    setHydrated(true)
  }

  const lazyAcp = activeSession?.runtime === 'acp' && activeSession.acp?.command ? activeSession.acp : null
  const lazyIsAcp = Boolean(lazyAcp)
  const lazyModelLabel = shouldHydrate
    ? ''
    : lazyIsAcp
      ? resolveAcpTriggerPreview(lazyAcp)
      : (readNativeModelPreview() || 'DeepSeek Flash')

  const shellFallback = terminalTakeover ? (
    <div className="composer-stack" data-biu-ignore>
      <div
        className="composer-pill is-takeover"
        role="status"
        aria-disabled="true"
        data-testid="composer-takeover"
        data-cli-id={terminalTakeover.cliId}
      >
        <div className="composer-pill-row">
          <span className="composer-plus is-disabled" aria-hidden>
            <AcpCliIcon preset={terminalTakeover.cliId} size={14} />
          </span>
          <div className="composer-editor">
            <div className="composer-tiptap composer-takeover-placeholder" title={t('composer.takeoverHint')}>
              {t('composer.takeoverTitle', { cli: terminalTakeover.cliLabel })}
            </div>
          </div>
          <div className="composer-pill-right">
            <button
              type="button"
              className="composer-takeover-action is-focus"
              data-testid="composer-takeover-focus"
              onClick={() =>
                emitAppEvent('biu:focus-terminal-tab', {
                  paneId: terminalTakeover.paneId,
                })
              }
            >
              {t('composer.takeoverOpenTerminal')}
            </button>
            <button
              type="button"
              className="composer-takeover-action is-release"
              data-testid="composer-takeover-release"
              onClick={() => setReleaseConfirmOpen(true)}
            >
              {t('composer.takeoverRelease')}
            </button>
          </div>
        </div>
      </div>
      {releaseConfirmOpen ? (
        <ConfirmDialog
          testId="composer-takeover-release-confirm"
          danger
          confirmDisabled={releasingTakeover}
          title={t('composer.takeoverReleaseConfirmTitle')}
          message={
            takeoverAgentRunning
              ? t('composer.takeoverReleaseConfirmMessageWorking', { cli: terminalTakeover.cliLabel })
              : t('composer.takeoverReleaseConfirmMessage', { cli: terminalTakeover.cliLabel })
          }
          confirmLabel={t('composer.takeoverReleaseConfirmAction')}
          onCancel={() => {
            if (releasingTakeover) return
            setReleaseConfirmOpen(false)
          }}
          onConfirm={() => {
            if (releasingTakeover) return
            const targetId = terminalTakeover.agentId
            setReleasingTakeover(true)
            void switchAgentEngine(targetId, { kind: 'release-terminal' })
              .catch(() => undefined)
              .finally(() => {
                setReleasingTakeover(false)
                setReleaseConfirmOpen(false)
              })
          }}
        />
      ) : null}
    </div>
  ) : (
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
            title={t('composer.addToolTitle')}
            aria-label={t('composer.addToolAria')}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => activate(true)}
          >
            <PlusIcon className="size-4" aria-hidden />
          </button>
          <div className="composer-editor">
            <input
              type="text"
              readOnly
              className="composer-tiptap composer-lazy-input"
              placeholder={t('composer.placeholder')}
              aria-label={t('composer.lazyInputAria')}
              onFocus={() => activate(true)}
            />
          </div>
          <div className="composer-pill-right">
            <div className="composer-model">
              <button
                type="button"
                className={`composer-model-trigger${lazyIsAcp ? ' is-acp' : ''}`}
                aria-haspopup="listbox"
                aria-expanded={false}
                title={t('composer.selectModel')}
                data-testid="composer-model-trigger"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() => {
                  requestComposerModelMenuOpen()
                  activate(false)
                }}
              >
                {lazyIsAcp ? (
                  <AcpCliIcon preset={lazyAcp?.preset} command={lazyAcp?.command} size={14} />
                ) : (
                  <BiuOfficialAvatar size={14} className="shrink-0" />
                )}
                <span className="composer-model-label">{lazyModelLabel}</span>
                <ChevronDownIcon className="size-3.5" />
              </button>
            </div>
            <button
              type="button"
              className="composer-send"
              disabled
              aria-label={t('composer.send')}
              title={t('composer.send')}
            >
              <ArrowUpIcon className="size-3.5" aria-hidden />
            </button>
          </div>
        </div>
      </div>
    </div>
  )

  if (!shouldHydrate) return shellFallback

  return (
    <Suspense fallback={shellFallback}>
      <FullChatComposer {...props} />
    </Suspense>
  )
})
