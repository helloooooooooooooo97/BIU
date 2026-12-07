import './chat-dock.css'
import { apiFetch } from '@biu/web-client/api-client'
import { runWithFinally } from '@biu/web-client/async-utils'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import {
  BoltIcon,
  CommandLineIcon,
  ExclamationCircleIcon,
  CircleStackIcon,
  ChatBubbleLeftRightIcon,
  PauseIcon,
  Squares2X2Icon,
} from '@heroicons/react/16/solid'
import type { SlotProps } from '@biu/web-slots'
import { bindSessionView, useSessionViewValue, type SessionViewService } from '@biu/web-session-view'
import { BrandCornerMascot } from '@biu/public-mascot'
import { HeadlessDismiss } from '@biu/biu-ui'
import { ChatSidebar } from '@biu/web-app-shell/chat-sidebar'
import {
  getChatOverlay,
  getOverlayThread,
  subscribeChatOverlay,
  subscribeOverlayThread,
  toggleOverlayThread,
} from '@biu/web-app-shell/chat-overlay'
import { SessionProjectPanel } from './project-panel.tsx'
import { getChatConfig } from './chat-config.ts'
import { ChatLiveMetrics } from './live-hud.tsx'

type AgentMode = 'minimal' | 'file' | 'standard'

function parseAgentMode(value: unknown): AgentMode {
  if (value === 'minimal' || value === 'file') return value
  return 'standard'
}

/** 最新一条回复里，上下文（更早 turn）占发给模型的输入文字的比例（0..1）。 */
function DockIconMenu<T extends string>({
  label,
  value,
  options,
  disabled,
  align = 'start',
  open,
  wrapRef,
  onOpenChange,
  onSelect,
}: {
  label: string
  value: T
  options: { id: T; label: string; icon: ReactNode; hint?: string }[]
  disabled?: boolean
  align?: 'start' | 'end'
  open: boolean
  wrapRef: RefObject<HTMLDivElement | null>
  onOpenChange: (open: boolean) => void
  onSelect: (id: T) => void
}) {
  const current = options.find((item) => item.id === value) ?? options[0]!
  return (
    <div className={`dock-icon-wrap${align === 'end' ? ' is-end' : ''}`} ref={wrapRef}>
      <button
        type="button"
        className={`dock-icon-btn${open ? ' is-active' : ''}`}
        aria-label={`${label}：${current.label}`}
        data-dock-tip={`${label}：${current.label}`}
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
                {opt.label}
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
  const useSessionView = props.useSessionView as ReturnType<typeof bindSessionView>
  const sessionView = props.sessionView as SessionViewService
  const sessionSource = sessionView ?? useSessionView
  const sessionId = useSessionViewValue(sessionSource, (state) => state.sessionId)
  const sessions = useSessionViewValue(sessionSource, (state) => state.sessions)
  const sessionBusy = useSessionViewValue(sessionSource, (state) => {
    const id = state.sessionId
    if (!id) return false
    return Boolean(state.busySessions[id])
  })
  const approvals = useSessionViewValue(sessionSource, (state) => state.approvals)
  const approvalMode = useSessionViewValue(sessionSource, (state) => state.approvalMode)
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

  return (
    <div className="w-full space-y-2">
      {approvals.length ? (
        <div className="dock-approval-hint" role="status">
          {approvals.map((item) => (
            <div key={item.id} className="dock-approval-card">
              <div className="dock-approval-card-head">
                <span
                  className="dock-approval-mark"
                  data-dock-tip="待确认"
                  data-dock-tip-at="ne"
                  aria-label="待确认"
                >
                  <ExclamationCircleIcon aria-hidden className="size-4" />
                </span>
                <div className="dock-approval-card-title">Approval · {item.name}</div>
              </div>
              <pre className="dock-approval-card-body">
                {JSON.stringify(item.args, null, 2)}
              </pre>
              <div className="dock-approval-card-actions">
                <button
                  type="button"
                  className="rounded-full px-3 py-1 text-(length:--biu-chat-ui-font-size) text-(--biu-color-bg)"
                  style={{ background: 'var(--biu-color-text)' }}
                  onClick={() => void sessionView.decideApproval(item.id, true)}
                >
                  Allow
                </button>
                <button
                  type="button"
                  className="rounded-full border border-(--biu-color-border) px-3 py-1 text-(length:--biu-chat-ui-font-size)"
                  onClick={() => void sessionView.decideApproval(item.id, false)}
                >
                  Deny
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      <div
        className="chat-dock-toolbar bg-transparent px-1 text-(length:--biu-chat-ui-font-size)"
        role="toolbar"
        aria-label="Session controls"
      >
        <div className="chat-dock-toolbar-start flex min-w-0 flex-1 items-center gap-1">
          <SessionProjectPanel {...props} />
          {typeof props.renderSlot === 'function' ? props.renderSlot('header-tools') : null}
          {sessionId ? (
            <BrandCornerMascot
              agents={sessions}
              activeId={sessionId}
              size={28}
              busy={sessionBusy}
              menu={(close) => (
                <ChatSidebar
                  routeSessionId={sessionId}
                  useSessionView={useSessionView}
                  sessionView={sessionView}
                  popoverClose={close}
                />
              )}
            />
          ) : null}
        </div>
        <ChatLiveMetrics useSessionView={useSessionView} />
        <div className="chat-dock-toolbar-end flex min-w-0 flex-1 items-center justify-end gap-1">
          {overlayOpen ? (
            <button
              type="button"
              className={`project-chip project-chip-icon-only${overlayThread ? ' is-active' : ''}`}
              title={overlayThread ? '收起会话' : '查看会话'}
              aria-label={overlayThread ? '收起会话' : '查看会话'}
              aria-pressed={overlayThread}
              data-testid="chat-overlay-thread-toggle"
              onClick={() => toggleOverlayThread()}
            >
              <ChatBubbleLeftRightIcon className="size-4" aria-hidden />
            </button>
          ) : null}
          <DockIconMenu
            label="Agent 模式"
            value={agentMode}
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
                label: '极简',
                icon: <CommandLineIcon className="size-4" aria-hidden />,
                hint: '只开放 bash 和文件编辑。上下文更省，适合改一小段、少打扰。',
              },
              {
                id: 'file',
                label: '数据',
                icon: <CircleStackIcon className="size-4" aria-hidden />,
                hint: '只开放 BIU 数据表的 db 工具，用来查表、改记录。',
              },
              {
                id: 'standard',
                label: '标准',
                icon: <Squares2X2Icon className="size-4" aria-hidden />,
                hint: '内置 Agent 工具和已安装商店插件全开。',
              },
            ]}
          />
          <DockIconMenu
            label="工具审批"
            value={approvalMode === 'hold' ? 'hold' : 'auto'}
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
                label: 'Auto',
                icon: <BoltIcon className="size-4" aria-hidden />,
                hint: '工具直接执行，不弹出确认。适合你信任当前代理、想少打断的时候。',
              },
              {
                id: 'hold',
                label: 'Hold',
                icon: <PauseIcon className="size-4" aria-hidden />,
                hint: '敏感工具先停住等你点允许或拒绝，超时未处理则拒绝。',
              },
            ]}
          />
        </div>
      </div>
    </div>
  )
}
