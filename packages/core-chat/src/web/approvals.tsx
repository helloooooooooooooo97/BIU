import './chat-dock.css'
import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { runWithFinally } from '@biu/web-client/async-utils'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  memo,
  Fragment,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  ArrowDownIcon,
  ArrowTopRightOnSquareIcon,
  BoltIcon,
  CheckIcon,
  ClipboardDocumentListIcon,
  CommandLineIcon,
  ExclamationCircleIcon,
  CircleStackIcon,
  ChatBubbleLeftRightIcon,
  PauseIcon,
  PencilSquareIcon,
  PlusIcon,
  SparklesIcon,
  Squares2X2Icon,
} from '@heroicons/react/16/solid'
import { getAgentStatusesSnapshot, isAgentStateActive, subscribeAgentStatuses } from '@biu/web-client/agent-status'
import type { SlotProps } from '@biu/web-slots'
import type { SessionProjectMeta } from '@biu/web-slots/project-view'
import {
  bindSessionView,
  useSessionViewValue,
  type ApprovalMode,
  type ApprovalScope,
  type SessionListItem,
  type SessionViewService,
} from '@biu/web-session-view'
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
import { SaveTemplateDialog } from './save-template-dialog.tsx'
import {
  mainChatScrollBottomStore,
  type ChatScrollBottomStore,
} from './thread/scroll-bottom-store.ts'
import { useT } from '@biu/public-i18n/react'
import { CHAT_I18N_NS } from './locales/index.ts'

const ScrollToBottomButton = memo(function ScrollToBottomButton({
  agentId,
  scrollStore = mainChatScrollBottomStore,
}: {
  agentId: string | null
  scrollStore?: ChatScrollBottomStore
}) {
  const t = useT(CHAT_I18N_NS)
  const away = useSyncExternalStore(scrollStore.subscribeAway, scrollStore.getAway, () => false)
  const unread = useSyncExternalStore(scrollStore.subscribeUnread, scrollStore.getUnread, () => false)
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
    scrollStore.setUnread(false)
  }, [agentId, scrollStore])
  useEffect(() => {
    if (away && busy) scrollStore.setUnread(true)
  }, [away, busy, scrollStore])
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
      onClick={() => scrollStore.requestScrollToBottom()}
    >
      <ArrowDownIcon className="size-4" aria-hidden />
    </button>
  )
})

type AgentMode = 'minimal' | 'file' | 'plan' | 'standard'

interface AgentTemplateRecord {
  id: string
  title: string
  emoji?: string
  description?: string
  builtin: boolean
  baseMode: AgentMode
  updatedAt?: number
}

const BUILTIN_PRIMARY_IDS = ['minimal', 'file', 'standard'] as const
const BUILTIN_PRIMARY_RANK: Readonly<Record<string, number>> = {
  minimal: 0,
  file: 1,
  standard: 2,
}

const FALLBACK_BUILTIN_TEMPLATES: readonly AgentTemplateRecord[] = [
  { id: 'minimal', title: 'Minimal', builtin: true, baseMode: 'minimal' },
  { id: 'file', title: 'Data', builtin: true, baseMode: 'file' },
  { id: 'standard', title: 'Standard', builtin: true, baseMode: 'standard' },
]

function parseAgentMode(value: unknown): AgentMode {
  if (value === 'minimal' || value === 'file' || value === 'plan') return value
  return 'standard'
}

function normalizeTemplateRecord(raw: unknown): AgentTemplateRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const outer = raw as Record<string, unknown>
  const rec =
    outer.value && typeof outer.value === 'object' && !Array.isArray(outer.value)
      ? (outer.value as Record<string, unknown>)
      : outer
  const id = typeof rec.id === 'string' ? rec.id.trim() : ''
  if (!id) return null
  const builtin = Boolean(rec.builtin) || id === 'minimal' || id === 'file' || id === 'standard' || id === 'plan'
  const baseMode = parseAgentMode(rec.baseMode ?? (builtin ? id : 'standard'))
  const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : id
  const emoji = typeof rec.emoji === 'string' && rec.emoji.trim() ? rec.emoji.trim() : undefined
  const description =
    typeof rec.description === 'string' && rec.description.trim() ? rec.description.trim() : undefined
  const updatedAt = typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : undefined
  return {
    id,
    title,
    ...(emoji ? { emoji } : {}),
    ...(description ? { description } : {}),
    builtin,
    baseMode,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  }
}

function mergeAndSortTemplates(fetched: readonly AgentTemplateRecord[]): AgentTemplateRecord[] {
  const byId = new Map<string, AgentTemplateRecord>()
  for (const fallback of FALLBACK_BUILTIN_TEMPLATES) {
    byId.set(fallback.id, fallback)
  }
  for (const item of fetched) {
    if (item.id === 'plan') continue
    byId.set(item.id, item)
  }
  const primary: AgentTemplateRecord[] = []
  for (const id of BUILTIN_PRIMARY_IDS) {
    const item = byId.get(id)
    if (item) primary.push(item)
  }
  const custom = [...byId.values()]
    .filter((item) => !item.builtin && !(item.id in BUILTIN_PRIMARY_RANK) && item.id !== 'plan')
    .sort((a, b) => {
      const diff = (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
      return diff !== 0 ? diff : a.id.localeCompare(b.id)
    })
  return [...primary, ...custom]
}

interface DockIconMenuOption<T extends string> {
  id: T
  label: string
  labelKey?: string
  icon: ReactNode
  hint?: string
  dividerBefore?: boolean
  onInspect?: () => void
  inspectLabel?: string
  inspectTip?: string
  testId?: string
  inspectTestId?: string
}

interface DockIconMenuFooterAction {
  id: string
  label: string
  icon: ReactNode
  onClick: () => void
  testId?: string
}

/** 最新一条回复里，上下文（更早 turn）占发给模型的输入文字的比例（0..1）。 */
function DockIconMenu<T extends string>({
  label,
  value,
  fallbackCurrent,
  options,
  footerActions,
  wide,
  showCheck,
  triggerTestId,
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
  options: DockIconMenuOption<T>[]
  footerActions?: DockIconMenuFooterAction[]
  wide?: boolean
  showCheck?: boolean
  triggerTestId?: string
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
        data-testid={triggerTestId}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => onOpenChange(!open)}
      >
        {current.icon}
      </button>
      {open ? (
        <HeadlessDismiss onDismiss={() => onOpenChange(false)} insideRef={wrapRef}>
          <div className={`dock-icon-menu${wide ? ' is-wide' : ''}`} role="menu">
            <div className="dock-icon-head">{label}</div>
            {options.map((opt) => {
              const isSelected = opt.id === value
              const optLabel = resolveLabel(opt)
              return (
                <Fragment key={opt.id}>
                  {opt.dividerBefore ? <div className="dock-icon-divider" role="separator" /> : null}
                  {opt.onInspect ? (
                    <div className={`dock-icon-row${isSelected ? ' is-active' : ''}`}>
                      <button
                        type="button"
                        className={`dock-icon-item${isSelected ? ' is-active' : ''}`}
                        role="menuitemradio"
                        aria-checked={isSelected}
                        data-testid={opt.testId}
                        onClick={() => {
                          onSelect(opt.id)
                          onOpenChange(false)
                        }}
                      >
                        <span className="dock-icon-item-label">
                          <span className="dock-icon-item-ico">{opt.icon}</span>
                          <span className="dock-icon-item-text">{optLabel}</span>
                        </span>
                        {showCheck && isSelected ? (
                          <span className="dock-icon-item-end">
                            <CheckIcon className="size-3.5 dock-icon-check" aria-hidden />
                          </span>
                        ) : null}
                      </button>
                      <button
                        type="button"
                        className="dock-icon-hint is-clickable"
                        data-dock-tip={opt.inspectTip ?? opt.hint}
                        aria-label={opt.inspectLabel ?? opt.hint ?? optLabel}
                        data-testid={opt.inspectTestId}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation()
                          onOpenChange(false)
                          opt.onInspect?.()
                        }}
                      >
                        <ExclamationCircleIcon className="size-3.5" aria-hidden />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className={`dock-icon-item${isSelected ? ' is-active' : ''}`}
                      role="menuitemradio"
                      aria-checked={isSelected}
                      data-testid={opt.testId}
                      onClick={() => {
                        onSelect(opt.id)
                        onOpenChange(false)
                      }}
                    >
                      <span className="dock-icon-item-label">
                        <span className="dock-icon-item-ico">{opt.icon}</span>
                        <span className="dock-icon-item-text">{optLabel}</span>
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
                  )}
                </Fragment>
              )
            })}
            {footerActions?.length ? (
              <>
                <div className="dock-icon-divider" role="separator" />
                {footerActions.map((action) => (
                  <button
                    key={action.id}
                    type="button"
                    className="dock-icon-item is-footer"
                    role="menuitem"
                    data-testid={action.testId}
                    onClick={() => {
                      onOpenChange(false)
                      action.onClick()
                    }}
                  >
                    <span className="dock-icon-item-label">
                      <span className="dock-icon-item-ico">{action.icon}</span>
                      <span className="dock-icon-item-text">{action.label}</span>
                    </span>
                  </button>
                ))}
              </>
            ) : null}
          </div>
        </HeadlessDismiss>
      ) : null}
    </div>
  )
}

async function fetchTemplatesSafe(): Promise<AgentTemplateRecord[] | null> {
  try {
    const res = await apiFetch('/api/db/list?path=/agent-templates&includeSchema=0')
    if (!res.ok) return null
    const data = (await res.json()) as { items?: unknown[] } | null
    if (!data || !Array.isArray(data.items)) return null
    const parsed = data.items
      .map((item) => normalizeTemplateRecord(item))
      .filter((item): item is AgentTemplateRecord => item !== null)
    return mergeAndSortTemplates(parsed)
  } catch {
    return null
  }
}

function isBuiltinTemplateId(id: string): boolean {
  return id === 'minimal' || id === 'file' || id === 'standard' || id === 'plan'
}

async function fetchActiveTemplateSafe(
  agentId: string | null,
): Promise<{ templateId: string; agentMode: AgentMode } | null> {
  if (agentId) {
    try {
      const res = await apiFetch(`/api/agents/${encodeURIComponent(agentId)}/inspector`)
      if (res.ok) {
        const data = (await res.json()) as {
          agentMode?: string
          templateId?: string | null
          effective?: { agentMode?: string; templateId?: string | null }
          config?: { agentMode?: string; templateId?: string | null }
        } | null
        if (data && typeof data === 'object') {
          const rawMode = data.effective?.agentMode ?? data.config?.agentMode ?? data.agentMode
          const rawTpl = data.templateId ?? data.effective?.templateId ?? data.config?.templateId
          if (rawMode !== undefined || (typeof rawTpl === 'string' && rawTpl.trim())) {
            const mode = parseAgentMode(rawMode)
            const templateId = typeof rawTpl === 'string' && rawTpl.trim() ? rawTpl.trim() : mode
            return { templateId, agentMode: mode }
          }
        }
      }
    } catch {
      /* fallback to global chat config */
    }
  }
  try {
    const data = await getChatConfig<{ agentMode?: string; templateId?: string | null }>()
    if (!data) return null
    const mode = parseAgentMode(data.agentMode)
    const templateId = typeof data.templateId === 'string' && data.templateId.trim() ? data.templateId.trim() : mode
    return { templateId, agentMode: mode }
  } catch {
    /* host 未就绪 */
    return null
  }
}

async function postGlobalTemplate(
  templateId: string,
  baseMode: AgentMode,
  includeTemplateId: boolean,
): Promise<{ templateId: string; agentMode: AgentMode } | null> {
  const payload = includeTemplateId
    ? { templateId, agentMode: baseMode }
    : { agentMode: baseMode }
  const res = await apiFetch('/api/chat/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) return null
  const data = (await res.json().catch(() => null)) as { agentMode?: string; templateId?: string | null } | null
  const mode = parseAgentMode(data?.agentMode ?? baseMode)
  const nextTpl = typeof data?.templateId === 'string' && data.templateId.trim() ? data.templateId.trim() : templateId
  return { templateId: nextTpl, agentMode: mode }
}

async function patchSessionTemplate(
  agentId: string,
  templateId: string,
  baseMode: AgentMode,
): Promise<boolean> {
  const res = await apiFetch(`/api/agents/${encodeURIComponent(agentId)}/config`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ templateId, agentMode: baseMode, applyTemplateDefaults: true }),
  })
  return res.ok
}

export type ApprovalsRailProps = SlotProps & {
  /** 详情页等内嵌场景显式绑定到指定代理，严禁读写主栏 sessionView.agentId 或全局模板默认值。 */
  targetAgentId?: string | null
  /** 内嵌场景下显式提供的会话元数据（标题、runtime、acp、project 等）。 */
  targetSession?: SessionListItem | null
  /** 内嵌场景下项目绑定变更回调。 */
  onTargetProjectChange?: (project: SessionProjectMeta | undefined) => void
  /** 内嵌模式：隐藏悬浮层专属按钮，不监听全局另存为模板事件，不改写全局 chat/config。 */
  embed?: boolean
  /** 隔离的回到底部状态源（未传则默认主聊天栏全局 store）。 */
  scrollStore?: ChatScrollBottomStore
}

const EMPTY_APPROVALS: readonly never[] = []

export function ApprovalsRail(props: ApprovalsRailProps) {
  const t = useT(CHAT_I18N_NS)
  const useSessionView = props.useSessionView as ReturnType<typeof bindSessionView> | undefined
  const sessionView = props.sessionView as SessionViewService | undefined
  const sessionSource = sessionView ?? useSessionView
  const isEmbed = Boolean(props.embed)
  const isScoped = props.targetAgentId !== undefined
  const rawApprovals = useSessionViewValue(sessionSource, (state) => state.approvals) ?? EMPTY_APPROVALS
  const storeApprovalMode = useSessionViewValue(sessionSource, (state) => state.approvalMode)
  const storeAgentId = useSessionViewValue(sessionSource, (state) => state.agentId)
  const agentId = isScoped ? (props.targetAgentId ?? null) : storeAgentId
  const storeActiveSession = useSessionViewValue(
    sessionSource,
    (state) =>
      (Array.isArray(state.sessions) ? state.sessions : []).find(
        (item) => item.id === (isScoped ? props.targetAgentId : state.agentId),
      ) ?? null,
  )
  const activeSession = props.targetSession ?? storeActiveSession
  const approvals = useMemo(
    () => (isScoped ? rawApprovals.filter((item) => Boolean(agentId && item.agentId === agentId)) : rawApprovals),
    [agentId, isScoped, rawApprovals],
  )
  const [fallbackApprovalMode, setFallbackApprovalMode] = useState<ApprovalMode | null>(null)
  const approvalMode = sessionSource ? storeApprovalMode : (fallbackApprovalMode ?? 'auto')
  const overlayOpen = useSyncExternalStore(subscribeChatOverlay, getChatOverlay, () => false)
  const overlayThread = useSyncExternalStore(subscribeOverlayThread, getOverlayThread, () => false)
  const [agentMode, setAgentMode] = useState<AgentMode>('standard')
  const [activeTemplateId, setActiveTemplateId] = useState<string>('standard')
  const [templates, setTemplates] = useState<AgentTemplateRecord[]>(() => [...FALLBACK_BUILTIN_TEMPLATES])
  const [modeBusy, setModeBusy] = useState(false)
  const [agentMenuOpen, setAgentMenuOpen] = useState(false)
  const [approvalMenuOpen, setApprovalMenuOpen] = useState(false)
  const [saveDialogOpen, setSaveDialogOpen] = useState(false)
  const [saveDialogTarget, setSaveDialogTarget] = useState<{ agentId: string | null; defaultTitle?: string }>({
    agentId: null,
  })
  const agentMenuRef = useRef<HTMLDivElement>(null)
  const approvalMenuRef = useRef<HTMLDivElement>(null)
  const templateReqSeqRef = useRef(0)

  const refreshTemplates = useCallback(async () => {
    const next = await fetchTemplatesSafe()
    if (next) setTemplates(next)
  }, [])

  const refreshActiveTemplate = useCallback(async () => {
    const reqSeq = (templateReqSeqRef.current += 1)
    const next = await fetchActiveTemplateSafe(agentId)
    if (next && templateReqSeqRef.current === reqSeq) {
      setAgentMode(next.agentMode)
      setActiveTemplateId(next.templateId)
    }
  }, [agentId])

  useEffect(() => {
    void refreshTemplates()
  }, [refreshTemplates])

  useEffect(() => {
    void refreshActiveTemplate()
  }, [refreshActiveTemplate])

  useEffect(() => {
    const offFsdb = onAppEvent('fsdb:change', (detail) => {
      const path = detail?.path
      if (!path || path === '/agent-templates' || path.startsWith('/agent-templates/')) {
        void refreshTemplates()
      }
    })
    const offConfig = onAppEvent('biu:chat-config-changed', () => {
      void refreshTemplates()
      void refreshActiveTemplate()
    })
    return () => {
      offFsdb()
      offConfig()
    }
  }, [refreshTemplates, refreshActiveTemplate])

  useEffect(() => {
    if (isEmbed || isScoped || typeof window === 'undefined') return
    const onOpenSaveTemplate = (event: Event) => {
      if (event.defaultPrevented) return
      const detail = (event as CustomEvent<{ agentId?: string | null; defaultTitle?: string }>).detail
      event.preventDefault()
      setSaveDialogTarget({
        agentId: detail?.agentId !== undefined ? detail.agentId : agentId,
        defaultTitle: detail?.defaultTitle ?? activeSession?.title,
      })
      setSaveDialogOpen(true)
    }
    window.addEventListener('biu:open-save-template-dialog', onOpenSaveTemplate)
    return () => window.removeEventListener('biu:open-save-template-dialog', onOpenSaveTemplate)
  }, [agentId, activeSession?.title, isEmbed, isScoped])

  async function selectTemplate(tpl: AgentTemplateRecord) {
    if (tpl.id === activeTemplateId || modeBusy) return
    const includeTemplateId = !tpl.builtin || !isBuiltinTemplateId(activeTemplateId)
    setModeBusy(true)
    await runWithFinally(
      async () => {
        if (isEmbed || isScoped) {
          if (!agentId) return
          const sessionOk = await patchSessionTemplate(agentId, tpl.id, tpl.baseMode)
          if (sessionOk) {
            setActiveTemplateId(tpl.id)
            setAgentMode(tpl.baseMode)
            void sessionView?.refreshSessions?.({ refresh: true })
          }
          return
        }
        if (agentId) {
          const [sessionOk, globalUpdated] = await Promise.all([
            patchSessionTemplate(agentId, tpl.id, tpl.baseMode),
            postGlobalTemplate(tpl.id, tpl.baseMode, includeTemplateId),
          ])
          if (sessionOk || globalUpdated) {
            setActiveTemplateId(tpl.id)
            setAgentMode(tpl.baseMode)
            void sessionView?.refreshSessions?.({ refresh: true })
          }
          return
        }
        const updated = await postGlobalTemplate(tpl.id, tpl.baseMode, includeTemplateId)
        if (updated) {
          setActiveTemplateId(updated.templateId)
          setAgentMode(updated.agentMode)
        }
      },
      () => setModeBusy(false),
    )
  }

  async function handleSetApprovalMode(mode: ApprovalMode) {
    if (typeof sessionView?.setApprovalMode === 'function') {
      await sessionView.setApprovalMode(mode)
      return
    }
    try {
      const res = await apiFetch('/api/approvals/mode', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode }),
      })
      if (!res.ok) return
      const body = (await res.json().catch(() => null)) as { mode?: string } | null
      const next: ApprovalMode =
        body?.mode === 'hold' || body?.mode === 'accept-edits' || body?.mode === 'auto' ? body.mode : mode
      setFallbackApprovalMode(next)
    } catch {
      /* host 未就绪 */
    }
  }

  async function handleDecideApproval(id: string, allow: boolean, opts?: { scope?: ApprovalScope }) {
    if (typeof sessionView?.decideApproval === 'function') {
      if (opts) await sessionView.decideApproval(id, allow, opts)
      else await sessionView.decideApproval(id, allow)
      return
    }
    try {
      await apiFetch(`/api/approvals/${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ allow, ...(opts?.scope ? { scope: opts.scope } : {}) }),
      })
    } catch {
      /* host 未就绪 */
    }
  }

  const templateMenuOptions = useMemo<DockIconMenuOption<string>[]>(() => {
    const builtinMap: Record<string, { id: string; label: string; icon: ReactNode; hint: string }> = {
      minimal: {
        id: 'minimal',
        label: t('agentMode.minimal'),
        icon: <CommandLineIcon className="size-4" aria-hidden />,
        hint: t('agentMode.minimalHint'),
      },
      file: {
        id: 'file',
        label: t('agentMode.file'),
        icon: <CircleStackIcon className="size-4" aria-hidden />,
        hint: t('agentMode.fileHint'),
      },
      standard: {
        id: 'standard',
        label: t('agentMode.standard'),
        icon: <Squares2X2Icon className="size-4" aria-hidden />,
        hint: t('agentMode.standardHint'),
      },
    }

    let seenCustom = false
    return templates.map((tpl) => {
      const builtin = builtinMap[tpl.id]
      const isCustom = !tpl.builtin && !builtin
      const dividerBefore = isCustom && !seenCustom
      if (isCustom) seenCustom = true
      const label = builtin ? builtin.label : tpl.title || tpl.id
      const baseHint = builtin
        ? builtin.hint
        : tpl.description || t('agentMode.customFallbackDesc')
      const icon = builtin ? (
        builtin.icon
      ) : tpl.emoji ? (
        <span className="dock-template-emoji" aria-hidden>
          {tpl.emoji}
        </span>
      ) : (
        <SparklesIcon className="size-4" aria-hidden />
      )
      return {
        id: tpl.id,
        label,
        icon,
        hint: baseHint,
        dividerBefore,
        testId: `agent-template-option-${tpl.id}`,
        inspectTestId: `agent-template-inspect-${tpl.id}`,
        inspectLabel: t('agentMode.inspectAria', { name: label }),
        inspectTip: baseHint ? t('agentMode.inspectHint', { hint: baseHint }) : t('agentMode.inspectOnly'),
        onInspect: () => {
          emitAppEvent('biu:inspector-reveal', {
            collection: '/agent-templates',
            recordId: tpl.id,
            unique: true,
          })
        },
      }
    })
  }, [templates, t])

  const templateFooterActions = useMemo<DockIconMenuFooterAction[]>(
    () => [
      {
        id: 'save-as-template',
        label: t('agentMode.saveAsTemplate'),
        icon: <PlusIcon className="size-4" aria-hidden />,
        testId: 'agent-mode-save-template',
        onClick: () => {
          setSaveDialogTarget({ agentId, defaultTitle: activeSession?.title })
          setSaveDialogOpen(true)
        },
      },
      {
        id: 'manage-templates',
        label: t('agentMode.manageAll'),
        icon: <ArrowTopRightOnSquareIcon className="size-4" aria-hidden />,
        testId: 'agent-mode-manage-templates',
        onClick: () => {
          emitAppEvent('biu:inspector-reveal', {
            collection: '/agent-templates',
            unique: true,
          })
        },
      },
    ],
    [agentId, activeSession?.title, t],
  )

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
                  onClick={() => void handleDecideApproval(item.id, true, { scope: 'once' })}
                >
                  {t('approval.allowOnce')}
                </button>
                <button
                  type="button"
                  className="rounded-full border border-(--biu-color-border) px-3 py-1 text-(length:--biu-chat-ui-font-size)"
                  data-testid="approval-allow-session"
                  onClick={() => void handleDecideApproval(item.id, true, { scope: 'session' })}
                >
                  {t('approval.allowSession')}
                </button>
                <button
                  type="button"
                  className="rounded-full border border-(--biu-color-border) px-3 py-1 text-(length:--biu-chat-ui-font-size)"
                  data-testid="approval-deny"
                  onClick={() => void handleDecideApproval(item.id, false)}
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
          {isScoped ? (
            <SessionProjectPanel
              renderSlot={props.renderSlot}
              targetAgentId={agentId}
              targetProject={activeSession?.project}
              onTargetProjectChange={props.onTargetProjectChange}
            />
          ) : (
            <SessionProjectPanel {...props} />
          )}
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
          <ScrollToBottomButton agentId={agentId} scrollStore={props.scrollStore} />
          {!isEmbed && overlayOpen ? (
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
          <DockIconMenu<string>
            label={t('agentMode.label')}
            value={activeTemplateId}
            triggerTestId="agent-mode-trigger"
            wide
            showCheck
            fallbackCurrent={
              agentMode === 'plan' || activeTemplateId === 'plan'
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
            onSelect={(id) => {
              const target = templates.find((item) => item.id === id)
              if (target) void selectTemplate(target)
            }}
            options={templateMenuOptions}
            footerActions={templateFooterActions}
          />
          <DockIconMenu
            label={t('approvalMode.label')}
            value={approvalMode === 'hold' || approvalMode === 'accept-edits' ? approvalMode : 'auto'}
            triggerTestId="approval-mode-trigger"
            align="end"
            open={approvalMenuOpen}
            wrapRef={approvalMenuRef}
            onOpenChange={(next) => {
              setApprovalMenuOpen(next)
              if (next) setAgentMenuOpen(false)
            }}
            onSelect={(mode) => void handleSetApprovalMode(mode)}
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

      <SaveTemplateDialog
        open={saveDialogOpen}
        agentId={saveDialogTarget.agentId}
        defaultTitle={saveDialogTarget.defaultTitle}
        onClose={() => setSaveDialogOpen(false)}
        onSaved={() => {
          void refreshTemplates()
        }}
      />
    </div>
  )
}
