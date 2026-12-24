import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent } from '@biu/web-client/app-events'
import {
  getAgentStatusesSnapshot,
  isAgentStateActive,
  subscribeAgentStatuses,
} from '@biu/web-client/agent-status'
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import {
  AdjustmentsHorizontalIcon,
  ArrowRightCircleIcon,
  ArrowUpTrayIcon,
  ChatBubbleLeftRightIcon,
  EllipsisHorizontalIcon,
  MagnifyingGlassIcon,
  PencilIcon,
  PlusIcon,
  ShareIcon,
  SparklesIcon,
  StarIcon,
} from '@heroicons/react/16/solid'
import { AcpCliIcon } from '@biu/biu-ui/acp-cli-icon'
import { TimelineGanttIcon } from '@biu/biu-ui/timeline-icon'
import { BiuOfficialAvatar } from '@biu/biu-ui/workspace-avatar'
import { HeadlessDismiss } from '@biu/biu-ui/headless-dismiss'
import { useFloatingPosition } from '@biu/biu-ui/floating-position'
import { overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { useI18n, useT } from '@biu/public-i18n/react'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { localizeSessionMascotTitle } from '@biu/types/session'
import {
  bindSessionView,
  useSessionViewValue,
  type SessionListItem,
  type SessionViewService,
} from '@biu/web-session-view'
import { FolderGlyph } from '@biu/web-session-view/folder-glyph'
import { chromeIcon } from './chrome-icon.ts'
import './locales/index.ts'
import { BiuImportTrigger, getPagePrefs, LayoutPrefsMenu, ShareButton } from './data-bridge.ts'
import { MergePanesIcon, SplitDownIcon, SplitRightIcon } from './workbench-split-view.tsx'

export async function requestModelSessionRename(
  agentId: string,
  sessionView: SessionViewService,
  onNamed: (next: string) => void,
  onSettled: () => void,
) {
  try {
    const res = await apiFetch('/api/db/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: `/agents/${agentId}`, action: 'rename' }),
    })
    const body = (await res.json().catch(() => ({}))) as { title?: string; error?: string }
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
    const next = String(body.title ?? '').trim()
    if (next) {
      onNamed(next)
      await sessionView.setSessionTitle(agentId, next)
    } else {
      await sessionView.refreshSessions({ refresh: true })
    }
  } catch {
    await sessionView.refreshSessions({ refresh: true }).catch(() => undefined)
  } finally {
    onSettled()
  }
}

export const ChatSessionTitle = memo(function ChatSessionTitle({
  useSessionView,
  sessionView,
}: {
  useSessionView: ReturnType<typeof bindSessionView>
  sessionView: SessionViewService
}) {
  const { t, locale } = useI18n('shell')
  const sessionSource = sessionView ?? useSessionView
  const agentId = useSessionViewValue(sessionSource, (state) => state.agentId)
  const activeSession = useSessionViewValue(sessionSource, (state) => {
    const id = state.agentId
    if (!id) return undefined
    return state.sessions.find((item) => item.id === id)
  })
  const title = activeSession
    ? localizeSessionMascotTitle(activeSession.title, activeSession.mascot, locale) || activeSession.title || ''
    : ''
  const [draft, setDraft] = useState(title)
  const [editing, setEditing] = useState(false)
  const [naming, setNaming] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!editing) setDraft(title)
  }, [agentId, title, editing])

  function commit() {
    if (!agentId) return
    setEditing(false)
    const next = draft.trim()
    if (next === title.trim()) {
      setDraft(title)
      return
    }
    void sessionView.setSessionTitle(agentId, next).catch(() => {
      setDraft(title)
    })
  }

  async function nameWithModel() {
    if (!agentId || naming) return
    setNaming(true)
    await requestModelSessionRename(
      agentId,
      sessionView,
      (next) => {
        setDraft(next)
        setEditing(false)
      },
      () => setNaming(false),
    )
  }

  if (!agentId) return null

  const unnamed = t('sessionTitle.unnamed')
  return (
    <div className="chat-view-session-title-wrap">
      <button
        type="button"
        className="chat-view-session-title-magic"
        aria-label={t('sessionTitle.nameAria')}
        title={t('sessionTitle.nameTitle')}
        disabled={naming}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => void nameWithModel()}
      >
        <SparklesIcon aria-hidden className="size-[14px]" />
      </button>
      <input
        ref={inputRef}
        className={`chat-view-session-title${editing ? ' is-editing' : ''}`}
        value={draft}
        placeholder={unnamed}
        aria-label={t('sessionTitle.label')}
        data-testid="chat-session-title"
        title={title || t('sessionTitle.label')}
        disabled={naming}
        size={Math.max(4, (editing ? draft : title || unnamed).length)}
        onFocus={() => {
          setEditing(true)
          requestAnimationFrame(() => inputRef.current?.select())
        }}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            setDraft(title)
            setEditing(false)
            inputRef.current?.blur()
            return
          }
          if (event.key !== 'Enter') return
          event.preventDefault()
          inputRef.current?.blur()
        }}
      />
    </div>
  )
})

export const ChatSessionShare = memo(function ChatSessionShare({
  useSessionView,
  localOnly,
}: {
  useSessionView: ReturnType<typeof bindSessionView>
  localOnly: boolean
}) {
  const t = useT('shell')
  const agentId = useSessionViewValue(useSessionView, (state) => state.agentId)
  const title = useSessionViewValue(useSessionView, (state) => {
    const id = state.agentId
    if (!id) return ''
    return state.sessions.find((item) => item.id === id)?.title ?? ''
  })
  if (!agentId) return null
  return (
    <ShareButton
      localOnly={localOnly}
      target={{
        kind: 'record',
        collection: '/agents',
        recordId: agentId,
        title: title.trim() || t('sessionTitle.unnamed'),
      }}
    />
  )
})

function InlineAgentRenameInput({
  initialTitle,
  placeholder,
  ariaLabel,
  onCommit,
  onCancel,
}: {
  initialTitle: string
  placeholder: string
  ariaLabel: string
  onCommit: (next: string) => void
  onCancel: () => void
}) {
  const [draft, setDraft] = useState(initialTitle)
  const inputRef = useRef<HTMLInputElement>(null)
  const settledRef = useRef(false)

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.focus()
    el.select()
  }, [])

  const finishCommit = () => {
    if (settledRef.current) return
    settledRef.current = true
    onCommit(draft.trim())
  }

  const finishCancel = () => {
    if (settledRef.current) return
    settledRef.current = true
    onCancel()
  }

  return (
    <input
      ref={inputRef}
      type="text"
      className="chat-view-session-title is-editing"
      value={draft}
      placeholder={placeholder}
      aria-label={ariaLabel}
      data-testid="chat-session-title"
      size={Math.max(4, (draft || placeholder).length)}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={finishCommit}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          finishCancel()
        } else if (event.key === 'Enter') {
          event.preventDefault()
          finishCommit()
        }
      }}
    />
  )
}

interface CrumbOption {
  id: string
  label: string
  kind: 'root-agents' | 'root-channels' | 'project' | 'agent'
  agentId: string
  mascot?: Parameters<typeof resolveSessionMascot>[1]
  runtime?: SessionListItem['runtime']
  acp?: SessionListItem['acp']
  active: boolean
}

const CrumbAgentMascot = memo(function CrumbAgentMascot({
  sessionSource,
  agentId,
  identity,
}: {
  sessionSource: SessionViewService | ReturnType<typeof bindSessionView>
  agentId: string
  identity: ReturnType<typeof resolveSessionMascot>
}) {
  const viewStatus = useSessionViewValue(sessionSource, (state) => (agentId ? state.agentStates?.[agentId] : undefined))
  const storeStatus = useSyncExternalStore(
    subscribeAgentStatuses,
    () => (agentId ? getAgentStatusesSnapshot().get(agentId)?.state : undefined),
    () => undefined,
  )
  const effectiveStatus = viewStatus ?? storeStatus
  return (
    <SidebarMascot
      size={16}
      agentId={agentId}
      identity={identity}
      status={effectiveStatus}
      busy={isAgentStateActive(effectiveStatus)}
      animate={false}
      title=""
    />
  )
})

function ChatCrumbPopover({
  anchorEl,
  trailRef,
  options,
  sessionSource,
  onSelect,
  onCreateAgent,
  onClose,
}: {
  anchorEl: HTMLElement | null
  trailRef: React.RefObject<HTMLElement | null>
  options: CrumbOption[]
  sessionSource: SessionViewService | ReturnType<typeof bindSessionView>
  onSelect: (option: CrumbOption) => void
  onCreateAgent?: () => void
  onClose: () => void
}) {
  const t = useT('shell')
  const [query, setQuery] = useState('')
  const panelRef = useRef<HTMLDivElement>(null)
  const pos = useFloatingPosition(anchorEl, panelRef, {
    placement: 'bottom-start',
    offset: 4,
    padding: 8,
    fallbackWidth: 240,
    fallbackHeight: 280,
    enabled: Boolean(anchorEl),
  })

  const q = query.trim().toLowerCase()
  const filtered = useMemo(
    () => options.filter((item) => !q || item.label.toLowerCase().includes(q)),
    [options, q],
  )

  return (
    <HeadlessDismiss onDismiss={onClose} insideRef={trailRef}>
      <div
        ref={panelRef}
        className="chat-crumb-menu"
        role="menu"
        data-testid="chat-crumb-menu"
        data-no-drag=""
        style={{
          left: pos.left,
          top: pos.top,
          zIndex: overlayZ(340, anchorEl),
        }}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <label className="chat-crumb-search">
          <MagnifyingGlassIcon aria-hidden className="size-[14px] shrink-0" />
          <input
            type="text"
            value={query}
            placeholder={t('shell.searchPlaceholder')}
            aria-label={t('shell.searchPlaceholder')}
            autoFocus
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                onClose()
              }
            }}
          />
        </label>
        <div className="chat-crumb-list">
          {filtered.length === 0 ? (
            <div className="chat-crumb-empty">{t('search.empty')}</div>
          ) : (
            filtered.map((item) => (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                className={`chat-crumb-option${item.active ? ' is-active' : ''}`}
                data-testid={`chat-crumb-option-${item.id}`}
                onClick={() => {
                  onSelect(item)
                  onClose()
                }}
              >
                {item.kind === 'root-agents' ? (
                  <SparklesIcon className="chat-view-project-icon" aria-hidden />
                ) : item.kind === 'root-channels' ? (
                  <ChatBubbleLeftRightIcon className="chat-view-project-icon" aria-hidden />
                ) : item.kind === 'project' ? (
                  <FolderGlyph className="chat-view-project-icon" />
                ) : (
                  <CrumbAgentMascot
                    sessionSource={sessionSource}
                    agentId={item.agentId}
                    identity={resolveSessionMascot(item.agentId, item.mascot)}
                  />
                )}
                <span className="chat-view-project-name">{item.label}</span>
                {item.kind === 'agent' ? (
                  <span
                    className="chat-crumb-engine-icon ml-auto inline-flex size-4 shrink-0 items-center justify-center"
                    data-testid={`chat-crumb-option-engine-${item.id}`}
                    aria-hidden
                  >
                    {item.runtime === 'acp' && (item.acp?.preset?.trim() || item.acp?.command?.trim()) ? (
                      <AcpCliIcon preset={item.acp?.preset} command={item.acp?.command} size={14} />
                    ) : (
                      <BiuOfficialAvatar size={14} className="shrink-0" />
                    )}
                  </span>
                ) : null}
              </button>
            ))
          )}
        </div>
        {onCreateAgent ? (
          <div className="chat-crumb-foot">
            <button
              type="button"
              className="chat-crumb-create"
              data-testid="chat-crumb-create-agent"
              onClick={() => {
                onClose()
                onCreateAgent()
              }}
            >
              <PlusIcon className="size-3.5 shrink-0" aria-hidden />
              <span>{t('sidebar.addAgent')}</span>
            </button>
          </div>
        ) : null}
      </div>
    </HeadlessDismiss>
  )
}

export const ChatHeaderBreadcrumb = memo(function ChatHeaderBreadcrumb({
  useSessionView,
  sessionView,
  project,
  targetAgentId,
  onSelectAgent,
  onCreateAgent: onCreateAgentOverride,
  renaming = false,
  onRenameDone,
}: {
  useSessionView: ReturnType<typeof bindSessionView>
  sessionView: SessionViewService
  project?: { name: string; path?: string } | null
  targetAgentId?: string | null
  onSelectAgent?: (agentId: string) => void
  onCreateAgent?: (projectPath?: string) => void
  renaming?: boolean
  onRenameDone?: () => void
}) {
  const { t, locale } = useI18n('shell')
  const sessionSource = sessionView ?? useSessionView
  const storeAgentId = useSessionViewValue(sessionSource, (state) => state.agentId)
  const agentId = targetAgentId !== undefined ? (targetAgentId || null) : storeAgentId
  const sessions = useSessionViewValue(sessionSource, (state) => state.sessions)
  const activeSession = useMemo(
    () => (agentId ? sessions.find((item) => item.id === agentId) : undefined),
    [sessions, agentId],
  )
  const effectiveProject = project ?? activeSession?.project ?? null
  const title = activeSession
    ? localizeSessionMascotTitle(activeSession.title, activeSession.mascot, locale) || activeSession.title || ''
    : ''
  const unnamed = t('sessionTitle.unnamed')
  const displayTitle = title.trim() || unnamed

  const [openMenu, setOpenMenu] = useState<'root' | 'project' | 'agent' | null>(null)
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null)
  const trailRef = useRef<HTMLElement>(null)

  const currentProjectKey = effectiveProject?.path?.trim() || effectiveProject?.name?.trim() || ''
  const projectDisplayLabel = effectiveProject?.name?.trim() || t('shell.ungrouped')

  const rootOptions = useMemo<CrumbOption[]>(
    () => [
      {
        id: 'agents',
        label: t('sidebar.agents'),
        kind: 'root-agents',
        agentId: agentId ?? '',
        active: true,
      },
      {
        id: 'channels',
        label: t('shell.channels'),
        kind: 'root-channels',
        agentId: '',
        active: false,
      },
    ],
    [t, agentId],
  )

  const projectOptions = useMemo<CrumbOption[]>(() => {
    const groups = new Map<string, { label: string; agentId: string; updatedAt: number }>()
    for (const item of sessions) {
      const key = item.project?.path?.trim() || item.project?.name?.trim() || '__ungrouped__'
      const label = item.project?.name?.trim() || (key === '__ungrouped__' ? t('shell.ungrouped') : key)
      const prev = groups.get(key)
      if (!prev || (item.updatedAt ?? 0) > prev.updatedAt) {
        groups.set(key, { label, agentId: item.id, updatedAt: item.updatedAt ?? 0 })
      }
    }
    return Array.from(groups.entries()).map(([key, info]) => ({
      id: key,
      label: info.label,
      kind: 'project',
      agentId: info.agentId,
      active: currentProjectKey ? key === currentProjectKey : key === '__ungrouped__',
    }))
  }, [sessions, currentProjectKey, t])

  const agentOptions = useMemo<CrumbOption[]>(() => {
    const inGroup = currentProjectKey
      ? sessions.filter((item) => (item.project?.path?.trim() || item.project?.name?.trim() || '') === currentProjectKey)
      : sessions
    const list = inGroup.length > 0 ? inGroup : sessions
    return list.map((item) => ({
      id: item.id,
      label:
        localizeSessionMascotTitle(item.title, item.mascot, locale) ||
        item.title?.trim() ||
        unnamed,
      kind: 'agent',
      agentId: item.id,
      mascot: item.mascot,
      runtime: item.runtime,
      acp: item.acp,
      active: item.id === agentId,
    }))
  }, [sessions, currentProjectKey, locale, unnamed, agentId])

  if (!agentId) return null

  const activeIdentity = resolveSessionMascot(agentId, activeSession?.mascot)

  const handleSelectOption = (option: CrumbOption) => {
    if (option.kind === 'root-channels') {
      emitAppEvent('biu:open-channel', { channelId: '__latest__' })
      return
    }
    if (option.kind === 'root-agents') return
    if (option.agentId && option.agentId !== agentId) {
      if (onSelectAgent) {
        onSelectAgent(option.agentId)
      } else {
        emitAppEvent('biu:open-agent', { agentId: option.agentId })
      }
    }
  }

  const handleCreateAgent = () => {
    if (onCreateAgentOverride) {
      onCreateAgentOverride(effectiveProject?.path)
      return
    }
    void sessionView.newSession({ projectPath: effectiveProject?.path })
  }

  const activeOptions =
    openMenu === 'root' ? rootOptions : openMenu === 'project' ? projectOptions : agentOptions

  return (
    <nav
      ref={trailRef}
      className="chat-crumb-trail"
      aria-label={t('shell.breadcrumbAria')}
      data-testid="agent-chat-breadcrumb"
    >
      <span className="chat-crumb chat-crumb-root" data-crumb="root">
        <button
          type="button"
          className={`chat-crumb-btn${openMenu === 'root' ? ' is-open' : ''}`}
          data-testid="chat-crumb-root"
          aria-haspopup="menu"
          aria-expanded={openMenu === 'root'}
          onClick={(event) => {
            event.stopPropagation()
            if (openMenu === 'root') {
              setOpenMenu(null)
              setAnchorEl(null)
            } else {
              setAnchorEl(event.currentTarget)
              setOpenMenu('root')
            }
          }}
        >
          <SparklesIcon className="chat-view-project-icon" aria-hidden />
          <span className="chat-view-project-name">{t('sidebar.agents')}</span>
        </button>
        <span className="chat-crumb-sep" aria-hidden>/</span>
      </span>

      <span className="chat-crumb chat-crumb-project" data-crumb="project">
        <button
          type="button"
          className={`chat-crumb-btn${openMenu === 'project' ? ' is-open' : ''}`}
          data-testid="chat-crumb-project"
          title={effectiveProject?.path ?? projectDisplayLabel}
          aria-haspopup="menu"
          aria-expanded={openMenu === 'project'}
          onClick={(event) => {
            event.stopPropagation()
            if (openMenu === 'project') {
              setOpenMenu(null)
              setAnchorEl(null)
            } else {
              setAnchorEl(event.currentTarget)
              setOpenMenu('project')
            }
          }}
        >
          <FolderGlyph className="chat-view-project-icon" />
          <span className="chat-view-project-name">{projectDisplayLabel}</span>
        </button>
        <span className="chat-crumb-sep" aria-hidden>/</span>
      </span>

      <span className="chat-crumb chat-crumb-leaf" data-crumb="agent">
        {renaming ? (
          <div className="chat-view-session-title-wrap">
            <CrumbAgentMascot sessionSource={sessionSource} agentId={agentId} identity={activeIdentity} />
            <InlineAgentRenameInput
              initialTitle={title}
              placeholder={unnamed}
              ariaLabel={t('sessionTitle.label')}
              onCommit={(next) => {
                onRenameDone?.()
                if (next && next !== title.trim()) {
                  void sessionView.setSessionTitle(agentId, next)
                }
              }}
              onCancel={() => onRenameDone?.()}
            />
          </div>
        ) : (
          <button
            type="button"
            className={`chat-crumb-btn${openMenu === 'agent' ? ' is-open' : ''}`}
            data-testid="chat-crumb-agent"
            title={displayTitle}
            aria-haspopup="menu"
            aria-expanded={openMenu === 'agent'}
            onClick={(event) => {
              event.stopPropagation()
              if (openMenu === 'agent') {
                setOpenMenu(null)
                setAnchorEl(null)
              } else {
                setAnchorEl(event.currentTarget)
                setOpenMenu('agent')
              }
            }}
          >
            <CrumbAgentMascot sessionSource={sessionSource} agentId={agentId} identity={activeIdentity} />
            <span className="chat-view-project-name">{displayTitle}</span>
          </button>
        )}
      </span>

      {openMenu && anchorEl && typeof document !== 'undefined'
        ? createPortal(
            <ChatCrumbPopover
              anchorEl={anchorEl}
              trailRef={trailRef}
              options={activeOptions}
              sessionSource={sessionSource}
              onSelect={handleSelectOption}
              onCreateAgent={openMenu === 'agent' ? handleCreateAgent : undefined}
              onClose={() => {
                setOpenMenu(null)
                setAnchorEl(null)
              }}
            />,
            overlayPortalRoot(anchorEl) ?? document.body,
          )
        : null}
    </nav>
  )
})

export const ChatHeaderMoreMenu = memo(function ChatHeaderMoreMenu({
  useSessionView,
  sessionView,
  localOnly,
  targetAgentId,
  onStartRename,
  onOpenConfig,
  isSplit = false,
  onSplitRight,
  onSplitDown,
  onCollapseSplits,
}: {
  useSessionView: ReturnType<typeof bindSessionView>
  sessionView: SessionViewService
  localOnly: boolean
  targetAgentId?: string | null
  onStartRename: () => void
  onOpenConfig: () => void
  isSplit?: boolean
  onSplitRight?: () => void
  onSplitDown?: () => void
  onCollapseSplits?: () => void
}) {
  const t = useT('shell')
  const sessionSource = sessionView ?? useSessionView
  const storeAgentId = useSessionViewValue(sessionSource, (state) => state.agentId)
  const agentId = targetAgentId !== undefined ? (targetAgentId || null) : storeAgentId
  const sessions = useSessionViewValue(sessionSource, (state) => state.sessions)
  const activeSession = useMemo(
    () => (agentId ? sessions.find((item) => item.id === agentId) : undefined),
    [agentId, sessions],
  )
  const title = activeSession?.title ?? ''
  const hasPipelineLink = useMemo(() => {
    if (!agentId) return false
    if (activeSession?.dependsOn?.length) return true
    return sessions.some((item) => item.dependsOn?.includes(agentId))
  }, [activeSession?.dependsOn, agentId, sessions])
  const [menuOpen, setMenuOpen] = useState(false)
  const [shareOpen, setShareOpen] = useState(false)
  const [naming, setNaming] = useState(false)
  const importBiuRef = useRef<(() => void) | null>(null)
  const isStarred = Boolean(activeSession?.pinned)

  const handleAutoName = () => {
    if (!agentId || naming) return
    setNaming(true)
    void requestModelSessionRename(
      agentId,
      sessionView,
      () => undefined,
      () => setNaming(false),
    )
  }

  const handleOpenTrajectory = () => {
    if (!agentId) return
    if (storeAgentId && agentId !== storeAgentId) {
      void sessionView.load(agentId, { view: 'chat' }).then(() => sessionView.ensureTrajectory())
    } else {
      void sessionView.ensureTrajectory()
    }
    emitAppEvent('biu:workbench-open')
    emitAppEvent('biu:workbench-tab', { tabId: 'trajectory', focus: true })
  }

  const handleOpenHandoff = () => {
    if (!agentId) return
    emitAppEvent('biu:open-handoff-dialog', { sourceAgentId: agentId })
  }

  const handleOpenPipeline = () => {
    if (!agentId) return
    emitAppEvent('biu:open-pipeline-tab', {
      rootAgentId: agentId,
      title: activeSession?.pipelineTitle?.trim() || title.trim() || undefined,
    })
  }

  return (
    <div className="relative inline-flex items-center">
      <BiuImportTrigger
        hideTrigger
        triggerRef={importBiuRef}
        targetCollection="/agents"
        testId="chat-more-import-biu-trigger"
        onImported={(res) => {
          if (res.collection === '/agents') {
            void sessionView.refreshSessions({ refresh: true }).catch(() => undefined)
            void sessionView.load(res.recordId)
          } else if (typeof window !== 'undefined') {
            window.history.pushState(null, '', `/pages/${encodeURIComponent(res.recordId)}`)
            window.dispatchEvent(new PopStateEvent('popstate'))
          }
        }}
      />
      {agentId ? (
        <ShareButton
          hideTrigger
          open={shareOpen}
          onOpenChange={setShareOpen}
          localOnly={localOnly}
          target={{
            kind: 'record',
            collection: '/agents',
            recordId: agentId,
            title: title.trim() || t('sessionTitle.unnamed'),
          }}
        />
      ) : null}
      <DropdownMenu.Root open={menuOpen} onOpenChange={setMenuOpen} modal={false}>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className={`chat-view-header-expand${menuOpen ? ' is-active' : ''}`}
            title={t('shell.more')}
            aria-label={t('shell.more')}
            data-testid="chat-header-more"
            data-no-drag=""
          >
            <EllipsisHorizontalIcon {...chromeIcon} />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal container={overlayPortalRoot() ?? undefined}>
          <DropdownMenu.Content
            align="end"
            sideOffset={6}
            collisionPadding={8}
            className="inspector-tab-context-menu inspector-pane-more-menu"
            data-testid="chat-header-more-menu"
            style={{ zIndex: overlayZ(340) }}
            onClick={(event) => event.stopPropagation()}
            onCloseAutoFocus={(event) => event.preventDefault()}
          >
            {agentId ? (
              <>
                <DropdownMenu.Item
                  className="inspector-tab-context-item"
                  data-testid="chat-more-rename"
                  onSelect={() => onStartRename()}
                >
                  <PencilIcon className="size-3.5" aria-hidden />
                  <span>{t('workbench.tabMenu.rename')}</span>
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className="inspector-tab-context-item"
                  data-testid="chat-more-auto-name"
                  disabled={naming}
                  onSelect={() => handleAutoName()}
                >
                  <SparklesIcon className="size-3.5" aria-hidden />
                  <span>{t('sessionTitle.nameAria')}</span>
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className="inspector-tab-context-item"
                  data-testid="chat-more-star"
                  onSelect={() => {
                    if (agentId) void sessionView.setSessionPinned(agentId, !isStarred)
                  }}
                >
                  <StarIcon
                    className={`size-3.5${isStarred ? ' text-amber-400' : ''}`}
                    aria-hidden
                  />
                  <span>{isStarred ? t('sidebar.unstarAction') : t('sidebar.starAction')}</span>
                </DropdownMenu.Item>
                <DropdownMenu.Separator className="inspector-tab-context-sep" />
                <DropdownMenu.Item
                  className="inspector-tab-context-item"
                  data-testid="chat-more-trajectory"
                  onSelect={() => handleOpenTrajectory()}
                >
                  <TimelineGanttIcon className="size-3.5" aria-hidden />
                  <span>{t('shell.trajectory')}</span>
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className="inspector-tab-context-item"
                  data-testid="chat-more-handoff"
                  onSelect={() => handleOpenHandoff()}
                >
                  <ArrowRightCircleIcon className="size-3.5" aria-hidden />
                  <span>{t('shell.handoff')}</span>
                </DropdownMenu.Item>
                {hasPipelineLink ? (
                  <DropdownMenu.Item
                    className="inspector-tab-context-item"
                    data-testid="chat-more-pipeline"
                    onSelect={() => handleOpenPipeline()}
                  >
                    <ArrowRightCircleIcon className="size-3.5" aria-hidden />
                    <span>{t('shell.pipeline')}</span>
                  </DropdownMenu.Item>
                ) : null}
                <DropdownMenu.Item
                  className="inspector-tab-context-item"
                  data-testid="chat-more-share"
                  onSelect={() => setShareOpen(true)}
                >
                  <ShareIcon className="size-3.5" aria-hidden />
                  <span>{t('shell.share')}</span>
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className="inspector-tab-context-item"
                  data-testid="chat-more-import-biu"
                  onSelect={() => importBiuRef.current?.()}
                >
                  <ArrowUpTrayIcon className="size-3.5" aria-hidden />
                  <span>{t('shell.importBiu')}</span>
                </DropdownMenu.Item>
              </>
            ) : null}
            <DropdownMenu.Item
              className="inspector-tab-context-item"
              data-testid="chat-more-config"
              onSelect={() => onOpenConfig()}
            >
              <AdjustmentsHorizontalIcon className="size-3.5" aria-hidden />
              <span>{t('shell.config')}</span>
            </DropdownMenu.Item>
            {onSplitRight || onSplitDown || (isSplit && onCollapseSplits) ? (
              <>
                <DropdownMenu.Separator className="inspector-tab-context-sep" />
                {onSplitRight ? (
                  <DropdownMenu.Item
                    className="inspector-tab-context-item"
                    data-testid="chat-more-split-right"
                    onSelect={() => onSplitRight()}
                  >
                    <SplitRightIcon className="size-3.5" />
                    <span>{t('workbench.tabMenu.splitRight')}</span>
                  </DropdownMenu.Item>
                ) : null}
                {onSplitDown ? (
                  <DropdownMenu.Item
                    className="inspector-tab-context-item"
                    data-testid="chat-more-split-down"
                    onSelect={() => onSplitDown()}
                  >
                    <SplitDownIcon className="size-3.5" />
                    <span>{t('workbench.tabMenu.splitDown')}</span>
                  </DropdownMenu.Item>
                ) : null}
                {isSplit && onCollapseSplits ? (
                  <DropdownMenu.Item
                    className="inspector-tab-context-item"
                    data-testid="chat-more-collapse-splits"
                    onSelect={() => onCollapseSplits()}
                  >
                    <MergePanesIcon className="size-3.5" />
                    <span>{t('workbench.tabMenu.collapseAll')}</span>
                  </DropdownMenu.Item>
                ) : null}
              </>
            ) : null}
            <DropdownMenu.Separator className="inspector-tab-context-sep" />
            <div className="inspector-pane-layout-prefs" data-testid="chat-more-layout-prefs">
              <LayoutPrefsMenu prefs={getPagePrefs()} className="is-anchored" />
            </div>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  )
})
