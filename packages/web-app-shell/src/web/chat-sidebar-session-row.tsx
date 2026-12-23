import { memo, useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent } from 'react'
import { Link } from 'react-router-dom'
import { useI18n, useT } from '@biu/public-i18n/react'
import {
  AdjustmentsHorizontalIcon,
  ChevronRightIcon,
  FolderMinusIcon,
  PencilIcon,
  PlusIcon,
  SparklesIcon,
  StarIcon,
} from '@heroicons/react/16/solid'
import './locales/index.ts'
import { SidebarMascot, resolveMascotStatus, resolveSessionMascot, type AgentActivityState } from '@biu/public-mascot'
import { localizeSessionMascotTitle, type PipelineHandoffMode } from '@biu/types/session'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { AcpCliIcon } from '@biu/biu-ui/acp-cli-icon'
import { BiuOfficialAvatar } from '@biu/biu-ui/workspace-avatar'
import { emitAppEvent } from '@biu/web-client/app-events'
import { SidebarFilterMenu } from '@biu/biu-ui/sidebar-filter-menu'
import {
  sessionAppPath,
  type SessionListItem,
  type SessionSidebarGroup,
} from '@biu/web-session-view'
import { FolderGlyph } from '@biu/web-session-view/folder-glyph'
import { SidebarRow, type SidebarRowMenuItem } from '@biu/web-session-view/sidebar-row'
import { TrashGlyph } from '@biu/web-session-view/trash-glyph'
import { chromeIcon, chromeIconClass } from './chrome-icon.ts'
import {
  formatSessionFullTime,
  formatSessionTime,
  useMinuteTick,
  type AgentSidebarPrefs,
  type ChatMemberInfo,
} from './chat-sidebar-helpers.ts'
import { shouldKeepWorkbenchUrl } from './workbench-url-sync.ts'

/** Lucide `Pin` 几何轮廓 */
export function PinGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : 'size-4 shrink-0'}
    >
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
    </svg>
  )
}

/** Lucide `PinOff` 几何轮廓 */
export function PinOffGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : 'size-4 shrink-0'}
    >
      <path d="M12 17v5" />
      <path d="M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89" />
      <path d="m2 2 20 20" />
      <path d="M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11" />
    </svg>
  )
}

export type SessionRowMainProps = {
  readonly draggable: false
  readonly onDragStart: (event: DragEvent<HTMLElement>) => void
  readonly className: string
  readonly 'data-dock-tip-at': 'e'
}

export const SessionRowMascot = memo(function SessionRowMascot({
  item,
  displayTitle,
  size = 16,
  status,
  busy,
  dancing,
}: {
  item: SessionListItem
  displayTitle?: string
  size?: number
  status?: AgentActivityState
  busy: boolean
  dancing: boolean
}) {
  const mascotShape = item.mascot?.shape
  const mascotColor = item.mascot?.color
  const mascotEye = item.mascot?.eye
  const identity = useMemo(
    () =>
      resolveSessionMascot(
        item.id,
        mascotShape && mascotColor ? { shape: mascotShape, color: mascotColor, eye: mascotEye } : undefined,
      ),
    [item.id, mascotShape, mascotColor, mascotEye],
  )
  return (
    <SidebarMascot
      size={size}
      agentId={item.id}
      identity={identity}
      status={status}
      busy={busy}
      animate={false}
      dancing={dancing}
      title={displayTitle ?? item.title}
    />
  )
})

export function GitWorktreeGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : 'size-4 shrink-0'}
    >
      <circle cx="4.5" cy="3.5" r="1.5" />
      <circle cx="4.5" cy="12.5" r="1.5" />
      <circle cx="11.5" cy="6" r="1.5" />
      <path d="M4.5 5v6M11.5 7.5c0 2.2-1.8 3.5-4.5 3.5H6" />
    </svg>
  )
}

export function RaceFlagGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : 'size-4 shrink-0'}
    >
      <path d="M3.25 13.75V2.75" />
      <path d="M3.25 3h9.5v6.5h-9.5" />
      <rect x="4" y="3.75" width="2.5" height="2.5" fill="currentColor" stroke="none" />
      <rect x="9" y="3.75" width="2.5" height="2.5" fill="currentColor" stroke="none" />
      <rect x="6.5" y="6.25" width="2.5" height="2.5" fill="currentColor" stroke="none" />
    </svg>
  )
}

export function PipelineFlowGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : 'size-4 shrink-0'}
    >
      <rect x="2" y="2" width="5" height="5" rx="1.25" />
      <path d="M4.5 7v2.75A1.75 1.75 0 0 0 6.25 11.5H9" />
      <rect x="9" y="9" width="5" height="5" rx="1.25" />
    </svg>
  )
}

export function PipelineLoopGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : 'size-4 shrink-0'}
    >
      <path d="M3 7.5A4.75 4.75 0 0 1 11.2 4.3" />
      <path d="M9.75 4.45h2v-2" />
      <path d="M13 8.5a4.75 4.75 0 0 1-8.2 3.2" />
      <path d="M6.25 11.55h-2v2" />
      <circle cx="8" cy="8" r="1.15" fill="currentColor" stroke="none" />
    </svg>
  )
}

export function PipelineLoopIterGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : 'size-4 shrink-0'}
    >
      <circle cx="8" cy="8" r="3.75" />
      <circle cx="8" cy="8" r="1.25" fill="currentColor" stroke="none" />
    </svg>
  )
}

export function PipelineTopologyGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : 'size-4 shrink-0'}
    >
      <rect x="2" y="6" width="3.5" height="4" rx="1" />
      <rect x="10.5" y="2.5" width="3.5" height="4" rx="1" />
      <rect x="10.5" y="9.5" width="3.5" height="4" rx="1" />
      <path d="M5.5 8h2c.8 0 1-.5 1-1.5v-1c0-.7.3-1 1-1h1M7.5 8c.8 0 1 .5 1 1.5v1c0 .7.3 1 1 1h1" />
    </svg>
  )
}

export function PipelineZapGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      fillOpacity="0.22"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : 'sidebar-pipeline-step-zap shrink-0'}
    >
      <path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z" />
    </svg>
  )
}

export interface SessionRowPipelineStepMeta {
  layer: number
  completed: boolean
  blocked: boolean
  prereqCompleted: number
  prereqTotal: number
  /** 仅下游节点（prereqTotal > 0）区分 manual / auto；缺省按 manual 处理 */
  handoffMode?: PipelineHandoffMode
  /** 可选：点击下游节点 step badge 切换 manual ↔ auto */
  onToggleHandoffMode?: () => void
  togglingHandoffMode?: boolean
}

export interface SessionRowSpawnMeta {
  /** 0-indexed logical spawn depth within the visible spawn tree (0 = root, >= 1 = spawned child). */
  depth: number
  /** Capped visual indent depth relative to the list container. */
  visualDepth: number
  /** Effective total indentation depth (baseDepth + visualDepth), capped at 5. */
  effectiveDepth: number
  /** Visible parent agent ID when nested (depth > 0). */
  parentId?: string
  /** Number of visible descendants under this agent. */
  descendantCount: number
  /** Whether spawned children are currently collapsed. */
  collapsed: boolean
  /** Aggregated status of descendants when collapsed. */
  collapsedStatus?: AgentActivityState
  /** Toggle collapse/expand of spawned children. */
  onToggleChildren?: () => void
  /** Concise worktree/branch badge when running in a different linked worktree than its parent. */
  worktreeBadge?: string
  /** Full tooltip text for worktreeBadge. */
  worktreeTooltip?: string
}

function buildBiuCliCommand(agentId?: string): string {
  const id = agentId?.trim() || ''
  return id && /^[A-Za-z0-9._:-]+$/.test(id) ? `biu attach ${id}` : 'biu'
}

function acpRowBadgeLabel(item: SessionListItem): string {
  if (item.runtime !== 'acp' || !item.acp?.command) return ''
  const preset = item.acp.preset?.toLowerCase()
  if (preset === 'gemini') return 'Gemini'
  if (preset === 'claude-code') return 'Claude'
  if (preset === 'codex') return 'Codex'
  if (preset === 'cursor') return 'Cursor'
  if (preset === 'agy') return 'Antigravity'
  if (preset === 'opencode') return 'OpenCode'
  return item.acp.command.split(/[\\/]/).pop() ?? 'ACP'
}

export const SessionRow = memo(function SessionRow({
  item,
  active,
  iconRail = false,
  status,
  statusSummary,
  busy,
  dancing,
  creator,
  showTime = true,
  pipelineStep,
  spawnMeta,
  rowMainProps,
  onDelete,
  onPin,
  onOpen,
  onConfig,
  onRename,
  onAutoName,
  autoNaming = false,
  canEdit = true,
  canDelete = true,
}: {
  item: SessionListItem
  active: boolean
  iconRail?: boolean
  status?: AgentActivityState
  statusSummary?: string
  busy: boolean
  dancing: boolean
  creator?: ChatMemberInfo | null
  showTime?: boolean
  pipelineStep?: SessionRowPipelineStepMeta
  spawnMeta?: SessionRowSpawnMeta
  rowMainProps: SessionRowMainProps
  onDelete?: (item: SessionListItem) => void
  onPin: (item: SessionListItem) => void
  onOpen?: (item: SessionListItem) => void
  onConfig?: (item: SessionListItem) => void
  onRename?: (item: SessionListItem, nextTitle: string) => void
  onAutoName?: (item: SessionListItem) => void
  autoNaming?: boolean
  canEdit?: boolean
  canDelete?: boolean
}) {
  const { t, locale } = useI18n('shell')
  const pinned = Boolean(item.pinned)
  const displayTitle = localizeSessionMascotTitle(item.title, item.mascot, locale) || item.title
  const [renaming, setRenaming] = useState(false)
  const [renameDraft, setRenameDraft] = useState(displayTitle)
  const renameInputRef = useRef<HTMLInputElement>(null)
  const renameSettledRef = useRef(false)

  useEffect(() => {
    if (!renaming) return
    const el = renameInputRef.current
    if (!el) return
    el.focus()
    el.select()
  }, [renaming])

  const startRename = useCallback(() => {
    if (!canEdit || autoNaming) return
    renameSettledRef.current = false
    setRenameDraft(displayTitle)
    setRenaming(true)
  }, [autoNaming, canEdit, displayTitle])

  const commitRename = () => {
    if (renameSettledRef.current) return
    renameSettledRef.current = true
    setRenaming(false)
    const next = renameDraft.trim()
    if (!next || next === displayTitle.trim()) return
    onRename?.(item, next)
  }

  const cancelRename = () => {
    if (renameSettledRef.current) return
    renameSettledRef.current = true
    setRenaming(false)
    setRenameDraft(displayTitle)
  }
  const isBlockedStep = Boolean(pipelineStep?.blocked)
  const resolvedStatus = isBlockedStep ? 'idle' : resolveMascotStatus(status, busy)
  const showsTimeNode =
    showTime &&
    !isBlockedStep &&
    resolvedStatus !== 'waiting' &&
    resolvedStatus !== 'error' &&
    Boolean(item.updatedAt)
  const nowTick = useMinuteTick(showsTimeNode)
  const timeLabel = showsTimeNode && locale ? formatSessionTime(item.updatedAt, nowTick || undefined, locale) : ''
  const timeTooltip = showsTimeNode && locale ? formatSessionFullTime(item.updatedAt, locale) : ''
  const acpBadge = acpRowBadgeLabel(item)
  const label = (
    <>
      <span className={`sidebar-label min-w-0 flex-1 truncate font-medium${autoNaming ? ' opacity-70' : ''}`}>
        {displayTitle}
      </span>
      {spawnMeta?.worktreeBadge && !iconRail ? (
        <span
          className="sidebar-spawn-worktree-badge"
          data-testid="sidebar-spawn-worktree-badge"
          title={spawnMeta.worktreeTooltip ?? spawnMeta.worktreeBadge}
        >
          <GitWorktreeGlyph className="size-2.5 shrink-0 opacity-75" />
          <span className="min-w-0 truncate">{spawnMeta.worktreeBadge}</span>
        </span>
      ) : null}
      {autoNaming ? (
        <SparklesIcon
          className="size-3.5 shrink-0 text-(--biu-color-accent)"
          data-testid="sidebar-session-auto-naming"
          title={t('sidebar.autoNaming')}
          aria-label={t('sidebar.autoNaming')}
        />
      ) : null}
    </>
  )
  const blockedHintText =
    pipelineStep && pipelineStep.blocked
      ? pipelineStep.prereqTotal > 1
        ? t('sidebar.pipelineWaitingPrereqsCount', {
            done: pipelineStep.prereqCompleted,
            total: pipelineStep.prereqTotal,
          })
        : t('sidebar.pipelineWaitingPrereqs')
      : ''
  const timeNode =
    isBlockedStep ? (
      <span
        className="sidebar-session-time sidebar-pipeline-blocked-hint shrink-0 text-[11px] font-medium leading-none tabular-nums"
        data-testid="sidebar-pipeline-blocked"
        title={blockedHintText}
      >
        {blockedHintText}
      </span>
    ) : resolvedStatus === 'waiting' ? (
      <span
        className="sidebar-session-time is-status-waiting shrink-0 text-[11px] font-semibold leading-none tabular-nums"
        data-testid="sidebar-session-status-hint"
        data-agent-status="waiting"
        title={statusSummary || t('sidebar.statusWaiting')}
      >
        {t('sidebar.statusWaiting')}
      </span>
    ) : resolvedStatus === 'error' ? (
      <span
        className="sidebar-session-time is-status-error shrink-0 text-[11px] font-semibold leading-none tabular-nums"
        data-testid="sidebar-session-status-hint"
        data-agent-status="error"
        title={statusSummary || t('sidebar.statusError')}
      >
        {t('sidebar.statusError')}
      </span>
    ) : timeLabel ? (
      <span
        className="sidebar-session-time shrink-0 whitespace-nowrap text-[11.5px] font-medium leading-none text-(--biu-color-text-subtle) tabular-nums"
        data-testid="sidebar-session-time"
        title={timeTooltip || undefined}
      >
        {timeLabel}
      </span>
    ) : null
  const mascotSize = iconRail ? 18 : 16
  const leadingGlyph = (
    <SessionRowMascot
      item={item}
      displayTitle={displayTitle}
      size={mascotSize}
      status={resolvedStatus}
      busy={isBlockedStep ? false : busy}
      dancing={dancing}
    />
  )
  const isDownstreamStep = Boolean(pipelineStep && pipelineStep.prereqTotal > 0)
  const stepHandoffMode: PipelineHandoffMode | undefined = isDownstreamStep
    ? (pipelineStep?.handoffMode === 'auto' ? 'auto' : 'manual')
    : undefined
  const isAutoStep = stepHandoffMode === 'auto'
  const pipelineStepTitle = pipelineStep
    ? isDownstreamStep
      ? t(isAutoStep ? 'sidebar.pipelineStepLayerAuto' : 'sidebar.pipelineStepLayerManual', {
          layer: pipelineStep.layer,
        })
      : t('sidebar.pipelineStepLayer', { layer: pipelineStep.layer })
    : ''
  const pipelineStepClassName = pipelineStep
    ? `sidebar-pipeline-step-badge${
        isAutoStep ? ' is-auto' : ''
      }${
        pipelineStep.completed
          ? ' is-completed'
          : pipelineStep.blocked
            ? ' is-blocked'
            : ''
      }`
    : ''
  const pipelineStepContent = pipelineStep ? (
    <>
      {isAutoStep ? <PipelineZapGlyph className="sidebar-pipeline-step-zap" /> : null}
      {pipelineStep.layer}
    </>
  ) : null
  const pipelineStepBadge =
    pipelineStep && !iconRail ? (
      isDownstreamStep && pipelineStep.onToggleHandoffMode ? (
        <button
          type="button"
          className={pipelineStepClassName}
          data-testid="sidebar-pipeline-step-badge"
          data-pipeline-layer={pipelineStep.layer}
          data-handoff-mode={stepHandoffMode}
          aria-label={pipelineStepTitle}
          aria-pressed={isAutoStep}
          disabled={Boolean(pipelineStep.togglingHandoffMode)}
          title={pipelineStepTitle}
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            pipelineStep.onToggleHandoffMode?.()
          }}
        >
          {pipelineStepContent}
        </button>
      ) : (
        <span
          className={pipelineStepClassName}
          data-testid="sidebar-pipeline-step-badge"
          data-pipeline-layer={pipelineStep.layer}
          {...(stepHandoffMode ? { 'data-handoff-mode': stepHandoffMode } : {})}
          title={pipelineStepTitle}
        >
          {pipelineStepContent}
        </span>
      )
    ) : null
  const main = renaming ? (
    <div
      className={rowMainProps.className}
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
      }}
    >
      {leadingGlyph}
      <input
        ref={renameInputRef}
        type="text"
        className="sidebar-session-rename-input min-w-0 flex-1 rounded bg-(--biu-color-bg) px-1 py-0.5 text-[13.5px] font-medium text-(--biu-color-text) outline-none ring-1 ring-(--biu-color-accent)"
        value={renameDraft}
        placeholder={t('sidebar.renamePlaceholder')}
        aria-label={t('sidebar.rename')}
        data-testid="sidebar-session-rename-input"
        onClick={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        onChange={(event) => setRenameDraft(event.target.value)}
        onBlur={commitRename}
        onKeyDown={(event) => {
          event.stopPropagation()
          if (event.nativeEvent.isComposing) return
          if (event.key === 'Escape') {
            event.preventDefault()
            cancelRename()
            return
          }
          if (event.key === 'Enter') {
            event.preventDefault()
            commitRename()
          }
        }}
      />
    </div>
  ) : onOpen ? (
    <button type="button" {...rowMainProps} data-dock-tip={displayTitle} onClick={() => onOpen(item)}>
      {leadingGlyph}
      {label}
      {timeNode}
    </button>
  ) : (
    <Link
      to={sessionAppPath(item.id)}
      {...rowMainProps}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        if (shouldKeepWorkbenchUrl(window.location.pathname)) {
          event.preventDefault()
          emitAppEvent('biu:open-agent', { agentId: item.id, keepUrl: true })
        } else {
          emitAppEvent('biu:expand-chat')
        }
      }}
      data-dock-tip={displayTitle}
    >
      {leadingGlyph}
      {label}
      {timeNode}
    </Link>
  )
  const handleOpenRuntimeTerminal = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault()
    event.stopPropagation()
    const cwd = item.project?.path?.trim() || undefined
    const resolvedAgentId = item.id?.trim() || undefined
    const agentTitle = displayTitle?.trim() || undefined
    const activeAcp = item.runtime === 'acp' ? item.acp : undefined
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
      title: agentTitle || 'BIU CLI',
      initialCommand: buildBiuCliCommand(resolvedAgentId),
      ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
    })
  }
  const runtimeLabel = acpBadge || 'BIU CLI'
  const runtimeTooltip = t('sidebar.openCliTerminal', { name: runtimeLabel })
  const runtimeButton = !iconRail ? (
    acpBadge ? (
      <button
        type="button"
        className="ml-0.5 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded border-0 bg-transparent p-0 transition-transform hover:scale-110"
        data-testid="sidebar-session-acp-badge"
        title={runtimeTooltip}
        aria-label={runtimeTooltip}
        onClick={handleOpenRuntimeTerminal}
      >
        <AcpCliIcon preset={item.acp?.preset} command={item.acp?.command} size={14} />
      </button>
    ) : (
      <button
        type="button"
        className="ml-0.5 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded border-0 bg-transparent p-0 transition-transform hover:scale-110"
        data-testid="sidebar-session-native-badge"
        title={runtimeTooltip}
        aria-label={runtimeTooltip}
        onClick={handleOpenRuntimeTerminal}
      >
        <BiuOfficialAvatar size={14} className="shrink-0" />
      </button>
    )
  ) : null
  const runtimeTrail = !iconRail ? (
    pipelineStepBadge ? (
      <>
        {pipelineStepBadge}
        {runtimeButton}
      </>
    ) : (
      runtimeButton
    )
  ) : null
  const spawnToggleLabel =
    spawnMeta && spawnMeta.descendantCount > 0
      ? t(spawnMeta.collapsed ? 'sidebar.expandSpawnedChildren' : 'sidebar.collapseSpawnedChildren', {
          title: displayTitle,
          count: spawnMeta.descendantCount,
        })
      : ''
  const spawnToggleButton =
    spawnMeta && spawnMeta.descendantCount > 0 && spawnMeta.onToggleChildren && !iconRail ? (
      <button
        type="button"
        className={`sidebar-spawn-toggle${spawnMeta.collapsed ? ' is-collapsed' : ''}`}
        data-testid="sidebar-spawn-toggle"
        data-spawn-toggle-for={item.id}
        aria-expanded={!spawnMeta.collapsed}
        aria-label={spawnToggleLabel}
        title={spawnToggleLabel}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          spawnMeta.onToggleChildren?.()
        }}
      >
        {spawnMeta.collapsed && spawnMeta.collapsedStatus && spawnMeta.collapsedStatus !== 'idle' ? (
          <span
            className={`sidebar-spawn-status-dot is-${spawnMeta.collapsedStatus}`}
            data-testid="sidebar-spawn-collapsed-status"
            data-spawn-status={spawnMeta.collapsedStatus}
            aria-hidden="true"
          />
        ) : null}
        <ChevronRightIcon
          className={`size-3 shrink-0 sidebar-chevron${spawnMeta.collapsed ? '' : ' is-open'}`}
          aria-hidden="true"
        />
        <span className="tabular-nums">{spawnMeta.descendantCount}</span>
      </button>
    ) : null
  const creatorTrail = creator ? (
    <span
      className="sidebar-creator-avatar ml-1.5"
      data-testid="sidebar-session-creator-avatar"
      title={t('sidebar.creator', { name: creator.name })}
      aria-label={t('sidebar.creator', { name: creator.name })}
    >
      {creator.avatar ? <img src={creator.avatar} alt="" /> : <AiAvatar seed={creator.id} size={16} />}
    </span>
  ) : null
  const combinedTrail =
    spawnToggleButton && creatorTrail ? (
      <>
        {spawnToggleButton}
        {creatorTrail}
      </>
    ) : (
      spawnToggleButton ?? creatorTrail
    )
  const menuItems = useMemo<SidebarRowMenuItem[]>(() => {
    const items: SidebarRowMenuItem[] = []
    if (onConfig) {
      items.push({
        id: 'config',
        label: t('sidebar.config'),
        icon: <AdjustmentsHorizontalIcon {...chromeIcon} />,
        onSelect: () => onConfig(item),
      })
    } else {
      items.push({
        id: 'config',
        label: t('sidebar.config'),
        icon: <AdjustmentsHorizontalIcon {...chromeIcon} />,
        onSelect: () => emitAppEvent('biu:open-agent-config', { agentId: item.id }),
      })
    }
    if (canEdit && onRename && !iconRail) {
      items.push({
        id: 'rename',
        label: t('sidebar.rename'),
        icon: <PencilIcon {...chromeIcon} />,
        disabled: autoNaming,
        onSelect: startRename,
      })
    }
    if (canEdit && onAutoName) {
      items.push({
        id: 'auto-name',
        label: autoNaming ? t('sidebar.autoNaming') : t('sidebar.autoName'),
        icon: (
          <SparklesIcon
            className={chromeIconClass(autoNaming ? 'text-(--biu-color-accent)' : undefined)}
          />
        ),
        disabled: autoNaming,
        onSelect: () => onAutoName(item),
      })
    }
    items.push({
      id: 'pin',
      label: pinned ? t('sidebar.unpin') : t('sidebar.pin'),
      icon: pinned ? <PinOffGlyph {...chromeIcon} /> : <PinGlyph {...chromeIcon} />,
      onSelect: () => onPin(item),
    })
    return items
  }, [autoNaming, canEdit, iconRail, item, onAutoName, onConfig, onPin, onRename, pinned, startRename, t])
  const rowActive = active
  const spawnIndentClass =
    spawnMeta && spawnMeta.visualDepth > 0 && !iconRail
      ? ` sidebar-spawn-row is-spawn-indent-${Math.min(5, Math.max(1, spawnMeta.effectiveDepth))}`
      : ''
  return (
    <div
      className={`min-w-0${isBlockedStep ? ' is-pipeline-blocked' : ''}${spawnIndentClass}`}
      {...(spawnMeta && spawnMeta.depth > 0 ? { 'data-spawn-depth': String(spawnMeta.depth) } : {})}
      {...(spawnMeta && spawnMeta.visualDepth > 0 ? { 'data-spawn-visual-depth': String(spawnMeta.visualDepth) } : {})}
      {...(spawnMeta?.parentId ? { 'data-spawn-parent': spawnMeta.parentId } : {})}
    >
      <SidebarRow
        active={rowActive}
        pinned={pinned}
        main={main}
        trail={combinedTrail}
        endTrail={runtimeTrail}
        menuItems={menuItems}
        onDelete={canDelete && onDelete ? () => onDelete(item) : undefined}
        deleteLabel={t('sidebar.deleteSession', { title: displayTitle })}
        deleteIcon={<TrashGlyph {...chromeIcon} />}
        onStar={() => onPin(item)}
        starOn={pinned}
        starLabel={pinned ? t('sidebar.unstar', { title: displayTitle }) : t('sidebar.star', { title: displayTitle })}
        starIcon={<StarIcon {...chromeIcon} />}
        attrs={{
          'data-biu-kind': 'agent',
          'data-biu-id': item.id,
          'data-biu-path': `/agents/${item.id}`,
          'data-biu-label': displayTitle,
          'data-agent-status': resolvedStatus,
          'data-dock-tip': displayTitle,
          'data-dock-tip-at': 'e',
          ...(spawnMeta && spawnMeta.depth > 0 ? { 'data-spawn-depth': String(spawnMeta.depth) } : {}),
          ...(spawnMeta && spawnMeta.visualDepth > 0 ? { 'data-spawn-visual-depth': String(spawnMeta.visualDepth) } : {}),
          ...(spawnMeta?.parentId ? { 'data-spawn-parent': spawnMeta.parentId } : {}),
          ...(spawnMeta && spawnMeta.descendantCount > 0
            ? { 'data-spawn-children-count': String(spawnMeta.descendantCount) }
            : {}),
          ...(pipelineStep ? { 'data-pipeline-layer': String(pipelineStep.layer) } : {}),
          ...(stepHandoffMode ? { 'data-handoff-mode': stepHandoffMode } : {}),
          ...(pipelineStep?.blocked ? { 'data-pipeline-blocked': 'true' } : {}),
          ...(pipelineStep?.completed ? { 'data-pipeline-completed': 'true' } : {}),
        }}
      />
    </div>
  )
})

/** 分组头的「脸 + 折叠箭头」：hover/聚焦时脸让位给箭头。 */
export const GroupFoldGlyph = memo(function GroupFoldGlyph({
  group,
  collapsed,
}: {
  group: SessionSidebarGroup
  collapsed: boolean
}) {
  const chevron = (
    <ChevronRightIcon
      className={chromeIconClass(`opacity-80 sidebar-chevron${collapsed ? '' : ' is-open'}`)}
    />
  )
  return (
    <span className="sidebar-rail-icon sidebar-group-fold" aria-hidden>
      <span className="sidebar-group-fold-face">
        {group.kind === 'ungrouped' ? (
          <FolderMinusIcon className={chromeIconClass('opacity-80')} />
        ) : (
          <FolderGlyph />
        )}
      </span>
      <span className="sidebar-group-fold-chevron">{chevron}</span>
    </span>
  )
})

/** 二级 worktree 目录头的「分叉图标 + 折叠箭头」：与一级目录图标尺寸/交互风格一致。 */
export const WorktreeFoldGlyph = memo(function WorktreeFoldGlyph({
  collapsed,
}: {
  collapsed: boolean
}) {
  return (
    <span className="sidebar-rail-icon sidebar-group-fold" aria-hidden>
      <span className="sidebar-group-fold-face">
        <GitWorktreeGlyph className={chromeIconClass()} />
      </span>
      <span className="sidebar-group-fold-chevron">
        <ChevronRightIcon
          className={chromeIconClass(`opacity-80 sidebar-chevron${collapsed ? '' : ' is-open'}`)}
        />
      </span>
    </span>
  )
})

/** 二级赛马组目录头的「赛马旗帜图标 + 折叠箭头」：与一级目录和 worktree 图标尺寸/交互风格一致。 */
export const RaceFoldGlyph = memo(function RaceFoldGlyph({
  collapsed,
}: {
  collapsed: boolean
}) {
  return (
    <span className="sidebar-rail-icon sidebar-group-fold" aria-hidden>
      <span className="sidebar-group-fold-face">
        <RaceFlagGlyph className={chromeIconClass()} />
      </span>
      <span className="sidebar-group-fold-chevron">
        <ChevronRightIcon
          className={chromeIconClass(`opacity-80 sidebar-chevron${collapsed ? '' : ' is-open'}`)}
        />
      </span>
    </span>
  )
})

/** 流水线折叠头的「DAG 节点图标 + 折叠箭头」：与一级目录和 worktree 图标尺寸/交互风格一致。 */
export const PipelineFoldGlyph = memo(function PipelineFoldGlyph({
  collapsed,
}: {
  collapsed: boolean
}) {
  return (
    <span className="sidebar-rail-icon sidebar-group-fold" aria-hidden>
      <span className="sidebar-group-fold-face">
        <PipelineFlowGlyph className={chromeIconClass()} />
      </span>
      <span className="sidebar-group-fold-chevron">
        <ChevronRightIcon
          className={chromeIconClass(`opacity-80 sidebar-chevron${collapsed ? '' : ' is-open'}`)}
        />
      </span>
    </span>
  )
})

/** Loop 根组折叠头的「循环箭环图标 + 折叠箭头」。 */
export const PipelineLoopFoldGlyph = memo(function PipelineLoopFoldGlyph({
  collapsed,
}: {
  collapsed: boolean
}) {
  return (
    <span className="sidebar-rail-icon sidebar-group-fold" aria-hidden>
      <span className="sidebar-group-fold-face">
        <PipelineLoopGlyph className={chromeIconClass()} />
      </span>
      <span className="sidebar-group-fold-chevron">
        <ChevronRightIcon
          className={chromeIconClass(`opacity-80 sidebar-chevron${collapsed ? '' : ' is-open'}`)}
        />
      </span>
    </span>
  )
})

/** Loop 轮次折叠头的「轮次圆点图标 + 折叠箭头」。 */
export const PipelineLoopIterFoldGlyph = memo(function PipelineLoopIterFoldGlyph({
  collapsed,
}: {
  collapsed: boolean
}) {
  return (
    <span className="sidebar-rail-icon sidebar-group-fold" aria-hidden>
      <span className="sidebar-group-fold-face">
        <PipelineLoopIterGlyph className={chromeIconClass('opacity-80')} />
      </span>
      <span className="sidebar-group-fold-chevron">
        <ChevronRightIcon
          className={chromeIconClass(`opacity-80 sidebar-chevron${collapsed ? '' : ' is-open'}`)}
        />
      </span>
    </span>
  )
})

export const AgentSectionActions = memo(function AgentSectionActions({
  agentPrefs,
  onPatchPrefs,
  onResetPrefs,
  onCreateChat,
}: {
  agentPrefs: AgentSidebarPrefs
  onPatchPrefs: (patch: Partial<AgentSidebarPrefs>) => void
  onResetPrefs: () => void
  onCreateChat: () => void
}) {
  const t = useT('shell')
  return (
    <>
      <SidebarFilterMenu
        testId="sidebar-agents-filter"
        title={t('sidebar.filterTitle')}
        grouping={{
          id: 'groupBy',
          label: t('sidebar.groupBy'),
          value: agentPrefs.groupBy,
          defaultValue: 'none',
          options: [
            { value: 'none', label: t('sidebar.groupNone') },
            { value: 'project', label: t('sidebar.groupProject') },
            { value: 'updated', label: t('sidebar.groupUpdated') },
          ],
          onChange: (value) => onPatchPrefs({ groupBy: value }),
        }}
        ordering={{
          id: 'orderBy',
          label: t('sidebar.orderBy'),
          value: agentPrefs.orderBy,
          defaultValue: 'updated',
          options: [
            { value: 'updated', label: t('sidebar.orderUpdated') },
            { value: 'name', label: t('sidebar.orderName') },
          ],
          onChange: (value) => onPatchPrefs({ orderBy: value }),
        }}
        shows={[
          {
            id: 'showTime',
            label: t('sidebar.showTime'),
            checked: agentPrefs.showTime,
            onChange: (checked) => onPatchPrefs({ showTime: checked }),
          },
          {
            id: 'showTreeGuides',
            label: t('sidebar.showTreeGuides'),
            checked: agentPrefs.showTreeGuides,
            onChange: (checked) => onPatchPrefs({ showTreeGuides: checked }),
          },
        ]}
        filters={[
          {
            id: 'status',
            label: t('sidebar.status'),
            value: agentPrefs.status,
            defaultValue: 'all',
            options: [
              { value: 'all', label: t('sidebar.statusAll') },
              { value: 'nonIdle', label: t('sidebar.statusNonIdle') },
              { value: 'busy', label: t('sidebar.statusBusy') },
              { value: 'idle', label: t('sidebar.statusIdle') },
            ],
            onChange: (value) => onPatchPrefs({ status: value }),
          },
          {
            id: 'starred',
            label: t('sidebar.starred'),
            value: agentPrefs.starred,
            defaultValue: 'all',
            options: [
              { value: 'all', label: t('sidebar.starredAll') },
              { value: 'starred', label: t('sidebar.starredOnly') },
            ],
            onChange: (value) => onPatchPrefs({ starred: value }),
          },
        ]}
        onResetFilters={onResetPrefs}
      />
      <button
        type="button"
        className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md border-0 bg-transparent p-0 text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
        title={t('sidebar.addAgent')}
        aria-label={t('sidebar.addAgent')}
        data-testid="sidebar-create-agent"
        onClick={(event) => {
          event.stopPropagation()
          onCreateChat()
        }}
      >
        <PlusIcon className="size-4 shrink-0" />
      </button>
    </>
  )
})
