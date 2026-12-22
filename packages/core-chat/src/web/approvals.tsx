import './chat-dock.css'
import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent } from '@biu/web-client/app-events'
import { runWithFinally } from '@biu/web-client/async-utils'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, memo, type ReactNode, type RefObject } from 'react'
import {
  ArrowDownIcon,
  BoltIcon,
  ClipboardDocumentListIcon,
  CommandLineIcon,
  ExclamationCircleIcon,
  CircleStackIcon,
  ChatBubbleLeftRightIcon,
  PauseIcon,
  PencilSquareIcon,
  Squares2X2Icon,
} from '@heroicons/react/16/solid'
import { getAgentStatusesSnapshot, isAgentStateActive, subscribeAgentStatuses } from '@biu/web-client/agent-status'
import type { SlotProps } from '@biu/web-slots'
import { bindSessionView, useSessionViewValue, type SessionViewService } from '@biu/web-session-view'
import { HeadlessDismiss } from '@biu/biu-ui'
import {
  getChatOverlay,
  getOverlayThread,
  subscribeChatOverlay,
  subscribeOverlayThread,
  toggleOverlayThread,
} from '@biu/web-app-shell/chat-overlay'
import { SessionProjectPanel } from './project-panel.tsx'
import { biuCliCommand } from './composer-model-menu.tsx'
import { getChatConfig } from './chat-config.ts'
import {
  getChatScrollAway,
  getChatScrollUnread,
  requestChatScrollToBottom,
  setChatScrollUnread,
  subscribeChatScrollAway,
  subscribeChatScrollUnread,
} from './thread/scroll-bottom-store.ts'
import { useT } from '@biu/public-i18n/react'
import { CHAT_I18N_NS } from './locales/index.ts'

const ScrollToBottomButton = memo(function ScrollToBottomButton({ agentId }: { agentId: string | null }) {
  const t = useT(CHAT_I18N_NS)
  const away = useSyncExternalStore(subscribeChatScrollAway, getChatScrollAway, () => false)
  const unread = useSyncExternalStore(subscribeChatScrollUnread, getChatScrollUnread, () => false)
  const busy = useSyncExternalStore(
    subscribeAgentStatuses,
    () => Boolean(agentId && isAgentStateActive(getAgentStatusesSnapshot().get(agentId)?.state)),
    () => false,
  )
  const review = useSyncExternalStore(
    subscribeAgentStatuses,
    () => Boolean(agentId && getAgentStatusesSnapshot().get(agentId)?.state === 'review'),
    () => false,
  )
  const prevAgentIdRef = useRef(agentId)
  useEffect(() => {
    if (prevAgentIdRef.current === agentId) return
    prevAgentIdRef.current = agentId
    setChatScrollUnread(false)
  }, [agentId])
  useEffect(() => {
    if (away && busy) setChatScrollUnread(true)
  }, [away, busy])
  const hasNewContent = away && (busy || review || unread)
  const label = t('dock.scrollToBottom')
  return (
    <button
      type="button"
      className={`dock-icon-btn dock-scroll-bottom-btn${away ? ' is-visible' : ''}${hasNewContent ? ' is-streaming' : ''}`}
      data-testid="chat-scroll-to-bottom"
      aria-label={label}
      data-dock-tip={label}
      aria-hidden={!away}
      tabIndex={away ? 0 : -1}
      onClick={() => requestChatScrollToBottom()}
    >
      <ArrowDownIcon className="size-4" aria-hidden />
    </button>
  )
})

type AgentMode = 'minimal' | 'file' | 'plan' | 'standard'
type DockAgentScopeMode = 'minimal' | 'file' | 'standard'

function parseAgentMode(value: unknown): AgentMode {
  if (value === 'minimal' || value === 'file' || value === 'plan') return value
  return 'standard'
}

/** 最新一条回复里，上下文（更早 turn）占发给模型的输入文字的比例（0..1）。 */
function DockIconMenu<T extends string>({
  label,
  value,
  fallbackCurrent,
  options,
  disabled,
  align = 'start',
  open,
  wrapRef,
  onOpenChange,
  onSelect,
}: {
  label: string
  value: string
  fallbackCurrent?: { label: string; labelKey?: string; icon: ReactNode }
  options: { id: T; label: string; labelKey?: string; icon: ReactNode; hint?: string }[]
  disabled?: boolean
  align?: 'start' | 'end'
  open: boolean
  wrapRef: RefObject<HTMLDivElement | null>
  onOpenChange: (open: boolean) => void
  onSelect: (id: T) => void
}) {
  const t = useT(CHAT_I18N_NS)
  const resolveLabel = (opt: { label: string; labelKey?: string }) =>
    opt.labelKey ? t(opt.labelKey, undefined, { fallback: opt.label }) : opt.label
  const current = options.find((item) => item.id === value) ?? fallbackCurrent ?? options[0]!
  const menuAria = t('dock.menuAria', { label, current: resolveLabel(current) })
  return (
    <div className={`dock-icon-wrap${align === 'end' ? ' is-end' : ''}`} ref={wrapRef}>
      <button
        type="button"
        className={`dock-icon-btn${open ? ' is-active' : ''}`}
        aria-label={menuAria}
        data-dock-tip={menuAria}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => onOpenChange(!open)}
      >
        {current.icon}
      </button>
      {open ? (
        <HeadlessDismiss onDismiss={() => onOpenChange(false)} insideRef={wrapRef}>
        <div className="dock-icon-menu" role="menu">
          <div className="dock-icon-head">{label}</div>
          {options.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={`dock-icon-item${opt.id === value ? ' is-active' : ''}`}
              role="menuitemradio"
              aria-checked={opt.id === value}
              onClick={() => {
                onSelect(opt.id)
                onOpenChange(false)
              }}
            >
              <span className="dock-icon-item-label">
                <span className="dock-icon-item-ico">{opt.icon}</span>
                {resolveLabel(opt)}
              </span>
              <span className="dock-icon-item-end">
                {opt.hint ? (
                  <span
                    className="dock-icon-hint"
                    data-dock-tip={opt.hint}
                    aria-label={opt.hint}
                    onClick={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                  >
                    <ExclamationCircleIcon className="size-3.5" aria-hidden />
                  </span>
                ) : null}
              </span>
            </button>
          ))}
        </div>
        </HeadlessDismiss>
      ) : null}
    </div>
  )
}

async function fetchAgentModeSafe(): Promise<AgentMode | null> {
  try {
    const data = await getChatConfig<{ agentMode?: string }>()
    return data ? parseAgentMode(data.agentMode) : null
  } catch {
    /* host 未就绪 */
    return null
  }
}

async function postAgentMode(next: AgentMode): Promise<AgentMode | null> {
  const res = await apiFetch('/api/chat/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agentMode: next }),
  })
  if (!res.ok) return null
  const data = (await res.json()) as { agentMode?: string }
  return parseAgentMode(data.agentMode)
}

export function ApprovalsRail(props: SlotProps) {
  const t = useT(CHAT_I18N_NS)
  const useSessionView = props.useSessionView as ReturnType<typeof bindSessionView>
  const sessionView = props.sessionView as SessionViewService
  const sessionSource = sessionView ?? useSessionView
  const approvals = useSessionViewValue(sessionSource, (state) => state.approvals)
  const approvalMode = useSessionViewValue(sessionSource, (state) => state.approvalMode)
  const agentId = useSessionViewValue(sessionSource, (state) => state.agentId)
  const activeSession = useSessionViewValue(
    sessionSource,
    (state) => state.sessions.find((item) => item.id === state.agentId) ?? null,
  )
  const overlayOpen = useSyncExternalStore(subscribeChatOverlay, getChatOverlay, () => false)
  const overlayThread = useSyncExternalStore(subscribeOverlayThread, getOverlayThread, () => false)
  const [agentMode, setAgentMode] = useState<AgentMode>('standard')
  const [modeBusy, setModeBusy] = useState(false)
  const [agentMenuOpen, setAgentMenuOpen] = useState(false)
  const [approvalMenuOpen, setApprovalMenuOpen] = useState(false)
  const agentMenuRef = useRef<HTMLDivElement>(null)
  const approvalMenuRef = useRef<HTMLDivElement>(null)

  const refreshAgentMode = useCallback(async () => {
    const next = await fetchAgentModeSafe()
    if (next) setAgentMode(next)
  }, [])

  useEffect(() => {
    void refreshAgentMode()
  }, [refreshAgentMode])

  async function setMode(next: AgentMode) {
    if (next === agentMode || modeBusy) return
    setModeBusy(true)
    await runWithFinally(
      async () => {
        const updated = await postAgentMode(next)
        if (updated) setAgentMode(updated)
      },
      () => setModeBusy(false),
    )
  }

  function handleOpenInTerminal() {
    const cwd = activeSession?.project?.path?.trim() || undefined
    const resolvedAgentId = agentId?.trim() || undefined
    const agentTitle = activeSession?.title?.trim() || undefined
    const activeAcp = activeSession?.runtime === 'acp' ? activeSession.acp : undefined
    const acpCliId = activeAcp?.preset?.trim() || activeAcp?.command?.trim() || ''
    if (activeAcp && acpCliId) {
      emitAppEvent('biu:open-terminal-tab', {
        cliId: acpCliId,
        mode: 'interactive',
        cwd,
        ...(agentTitle ? { title: agentTitle } : {}),
        ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
      })
      return
    }
    emitAppEvent('biu:open-terminal-tab', {
      cliId: 'biu',
      mode: 'interactive',
      cwd,
      title: agentTitle || t('modelMenu.nativeAgentLabel'),
      initialCommand: biuCliCommand(resolvedAgentId),
      ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
    })
  }

  return (
    <div className="w-full space-y-2">
      {approvals.length ? (
        <div className="dock-approval-hint" role="status">
          {approvals.map((item) => (
            <div key={item.id} className="dock-approval-card">
              <div className="dock-approval-card-head">
                <span
                  className="dock-approval-mark"
                  data-dock-tip={t('approval.pending')}
                  data-dock-tip-at="ne"
                  aria-label={t('approval.pending')}
                >
                  <ExclamationCircleIcon aria-hidden className="size-4" />
                </span>
                <div className="dock-approval-card-title">{t('approval.title', { name: item.name })}</div>
              </div>
              <pre className="dock-approval-card-body">
                {JSON.stringify(item.args, null, 2)}
              </pre>
              <div className="dock-approval-card-actions">
                <button
                  type="button"
                  className="rounded-full px-3 py-1 text-(length:--biu-chat-ui-font-size) text-(--biu-color-bg)"
                  style={{ background: 'var(--biu-color-text)' }}
                  data-testid="approval-allow-once"
                  onClick={() => void sessionView.decideApproval(item.id, true, { scope: 'once' })}
                >
                  {t('approval.allowOnce')}
                </button>
                <button
                  type="button"
                  className="rounded-full border border-(--biu-color-border) px-3 py-1 text-(length:--biu-chat-ui-font-size)"
                  data-testid="approval-allow-session"
                  onClick={() => void sessionView.decideApproval(item.id, true, { scope: 'session' })}
                >
                  {t('approval.allowSession')}
                </button>
                <button
                  type="button"
                  className="rounded-full border border-(--biu-color-border) px-3 py-1 text-(length:--biu-chat-ui-font-size)"
                  data-testid="approval-deny"
                  onClick={() => void sessionView.decideApproval(item.id, false)}
                >
                  {t('approval.deny')}
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      <div
        className="chat-dock-toolbar bg-transparent px-1 text-(length:--biu-chat-ui-font-size)"
        role="toolbar"
        aria-label={t('dock.sessionControls')}
      >
        <div className="chat-dock-toolbar-start flex min-w-0 flex-1 items-center gap-1">
          <SessionProjectPanel {...props} />
          {typeof props.renderSlot === 'function' ? props.renderSlot('header-tools') : null}
          <button
            type="button"
            className="dock-icon-btn"
            data-testid="dock-open-terminal"
            aria-label={t('modelMenu.openInTerminal')}
            data-dock-tip={t('modelMenu.openInTerminal')}
            onClick={handleOpenInTerminal}
          >
            <CommandLineIcon className="size-4" aria-hidden />
          </button>
        </div>
        <div className="chat-dock-toolbar-end flex min-w-0 flex-1 items-center justify-end gap-1">
          <ScrollToBottomButton agentId={agentId} />
          {overlayOpen ? (
            <button
              type="button"
              className={`project-chip project-chip-icon-only${overlayThread ? ' is-active' : ''}`}
              title={overlayThread ? t('dock.collapseSession') : t('dock.viewSession')}
              aria-label={overlayThread ? t('dock.collapseSession') : t('dock.viewSession')}
              aria-pressed={overlayThread}
              data-testid="chat-overlay-thread-toggle"
              onClick={() => toggleOverlayThread()}
            >
              <ChatBubbleLeftRightIcon className="size-4" aria-hidden />
            </button>
          ) : null}
          <DockIconMenu<DockAgentScopeMode>
            label={t('agentMode.label')}
            value={agentMode}
            fallbackCurrent={
              agentMode === 'plan'
                ? {
                    label: t('agentMode.plan'),
                    icon: <ClipboardDocumentListIcon className="size-4" aria-hidden />,
                  }
                : undefined
            }
            disabled={modeBusy}
            align="end"
            open={agentMenuOpen}
            wrapRef={agentMenuRef}
            onOpenChange={(next) => {
              setAgentMenuOpen(next)
              if (next) setApprovalMenuOpen(false)
            }}
            onSelect={(mode) => void setMode(mode)}
            options={[
              {
                id: 'minimal',
                label: t('agentMode.minimal'),
                icon: <CommandLineIcon className="size-4" aria-hidden />,
                hint: t('agentMode.minimalHint'),
              },
              {
                id: 'file',
                label: t('agentMode.file'),
                icon: <CircleStackIcon className="size-4" aria-hidden />,
                hint: t('agentMode.fileHint'),
              },
              {
                id: 'standard',
                label: t('agentMode.standard'),
                icon: <Squares2X2Icon className="size-4" aria-hidden />,
                hint: t('agentMode.standardHint'),
              },
            ]}
          />
          <DockIconMenu
            label={t('approvalMode.label')}
            value={approvalMode === 'hold' || approvalMode === 'accept-edits' ? approvalMode : 'auto'}
            align="end"
            open={approvalMenuOpen}
            wrapRef={approvalMenuRef}
            onOpenChange={(next) => {
              setApprovalMenuOpen(next)
              if (next) setAgentMenuOpen(false)
            }}
            onSelect={(mode) => void sessionView.setApprovalMode(mode)}
            options={[
              {
                id: 'auto',
                label: t('approvalMode.auto'),
                icon: <BoltIcon className="size-4" aria-hidden />,
                hint: t('approvalMode.autoHint'),
              },
              {
                id: 'accept-edits',
                label: t('approvalMode.acceptEdits'),
                icon: <PencilSquareIcon className="size-4" aria-hidden />,
                hint: t('approvalMode.acceptEditsHint'),
              },
              {
                id: 'hold',
                label: t('approvalMode.hold'),
                icon: <PauseIcon className="size-4" aria-hidden />,
                hint: t('approvalMode.holdHint'),
              },
            ]}
          />
        </div>
      </div>
    </div>
  )
}
