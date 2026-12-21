import { memo, type DragEvent, type MouseEvent } from 'react'
import { Link } from 'react-router-dom'
import { useI18n, useT } from '@biu/public-i18n/react'
import { ChevronRightIcon, FolderMinusIcon, MapIcon, PlusIcon, StarIcon } from '@heroicons/react/16/solid'
import './locales/index.ts'
import { SidebarMascot, resolveMascotStatus, resolveSessionMascot, type AgentActivityState } from '@biu/public-mascot'
import { localizeSessionMascotTitle } from '@biu/types/session'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { AcpCliIcon } from '@biu/biu-ui/acp-cli-icon'
import { BiuOfficialAvatar } from '@biu/biu-ui/workspace-avatar'
import { emitAppEvent } from '@biu/web-client/app-events'
import { SidebarFilterMenu } from '@biu/biu-ui/sidebar-filter-menu'
import { SidebarFold } from '@biu/biu-ui/sidebar-fold'
import {
  resolveSessionWorktreeMeta,
  sessionAppPath,
  type SessionListItem,
  type SessionSidebarGroup,
} from '@biu/web-session-view'
import { FolderGlyph } from '@biu/web-session-view/folder-glyph'
import { SIDEBAR_ROW_MAIN_CLASS, SidebarRow, SidebarRowMain } from '@biu/web-session-view/sidebar-row'
import { TrashGlyph } from '@biu/web-session-view/trash-glyph'
import { chromeIcon, chromeIconClass } from './chrome-icon.ts'
import {
  formatSessionTime,
  type AgentSidebarPrefs,
  type AgentSubView,
  type ChatMemberInfo,
} from './chat-sidebar-helpers.ts'
import { shouldKeepWorkbenchUrl } from './workbench-url-sync.ts'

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
  return (
    <SidebarMascot
      size={size}
      agentId={item.id}
      identity={resolveSessionMascot(item.id, item.mascot)}
      status={status}
      busy={busy}
      animate={false}
      dancing={dancing}
      title={displayTitle ?? item.title}
    />
  )
})

function GitWorktreeGlyph() {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="sidebar-worktree-icon size-3 shrink-0"
    >
      <circle cx="4.5" cy="3.5" r="1.5" />
      <circle cx="4.5" cy="12.5" r="1.5" />
      <circle cx="11.5" cy="6" r="1.5" />
      <path d="M4.5 5v6M11.5 7.5c0 2.2-1.8 3.5-4.5 3.5H6" />
    </svg>
  )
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
  activeView = '',
  expanded = false,
  canExpand = false,
  iconRail = false,
  status,
  statusSummary,
  busy,
  dancing,
  creator,
  showTime = true,
  showWorktree = false,
  rowMainProps,
  onToggleExpand,
  onDelete,
  onPin,
  onOpen,
}: {
  item: SessionListItem
  active: boolean
  activeView?: AgentSubView
  expanded?: boolean
  canExpand?: boolean
  iconRail?: boolean
  status?: AgentActivityState
  statusSummary?: string
  busy: boolean
  dancing: boolean
  creator?: ChatMemberInfo | null
  showTime?: boolean
  showWorktree?: boolean
  rowMainProps: SessionRowMainProps
  onToggleExpand?: (id: string) => void
  onDelete: (item: SessionListItem) => void
  onPin: (item: SessionListItem) => void
  onOpen?: (item: SessionListItem) => void
}) {
  const { t, locale } = useI18n('shell')
  const pinned = Boolean(item.pinned)
  const displayTitle = localizeSessionMascotTitle(item.title, item.mascot, locale) || item.title
  const resolvedStatus = resolveMascotStatus(status, busy)
  const timeLabel = showTime && locale ? formatSessionTime(item.updatedAt) : ''
  const acpBadge = acpRowBadgeLabel(item)
  const worktreeMeta = showWorktree && !iconRail ? resolveSessionWorktreeMeta(item.project) : null
  const worktreeLabel = worktreeMeta?.isWorktree ? worktreeMeta.worktreeLabel : undefined
  const worktreeTooltip = worktreeLabel
    ? [
        worktreeMeta?.branch && worktreeMeta.worktreeName && worktreeMeta.branch !== worktreeMeta.worktreeName
          ? `${worktreeMeta.branch} (${worktreeMeta.worktreeName})`
          : worktreeLabel,
        item.project?.path?.trim() || '',
      ]
        .filter(Boolean)
        .join(' · ')
    : undefined
  const label = (
    <span className={`sidebar-label min-w-0 flex-1 truncate font-medium${worktreeLabel ? ' leading-[18px]' : ''}`}>
      {displayTitle}
    </span>
  )
  const timeNode =
    resolvedStatus === 'waiting' ? (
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
        className="sidebar-session-time shrink-0 text-[11.5px] font-medium leading-none text-(--biu-color-text-subtle) tabular-nums"
        data-testid="sidebar-session-time"
      >
        {timeLabel}
      </span>
    ) : null
  const rowContent = worktreeLabel ? (
    <span className="sidebar-session-text flex min-w-0 flex-1 flex-col justify-center">
      <span className="flex min-w-0 items-center gap-1.5">
        {label}
        {timeNode}
      </span>
      <span
        className="sidebar-worktree-sub flex min-w-0 items-center gap-1 text-[11px] leading-[14px] text-(--biu-color-text-subtle)"
        data-testid="sidebar-session-worktree"
        data-worktree-name={worktreeMeta?.worktreeName ?? ''}
        data-worktree-branch={worktreeMeta?.branch ?? ''}
        title={worktreeTooltip}
      >
        <GitWorktreeGlyph />
        <span className="min-w-0 truncate">{worktreeLabel}</span>
      </span>
    </span>
  ) : (
    <>
      {label}
      {timeNode}
    </>
  )
  const mascotSize = iconRail ? 18 : 16
  const main = onOpen ? (
    <button type="button" {...rowMainProps} data-dock-tip={displayTitle} onClick={() => onOpen(item)}>
      <SessionRowMascot item={item} displayTitle={displayTitle} size={mascotSize} status={resolvedStatus} busy={busy} dancing={dancing} />
      {rowContent}
    </button>
  ) : canExpand && onToggleExpand ? (
    <SidebarRowMain>
      <button
        type="button"
        className="group/fold relative grid size-6 shrink-0 cursor-pointer place-items-center border-0 bg-transparent p-0 text-inherit"
        title={expanded ? t('sidebar.collapseTrajectory', { title: displayTitle }) : t('sidebar.expandTrajectory', { title: displayTitle })}
        aria-label={expanded ? t('sidebar.collapseTrajectory', { title: displayTitle }) : t('sidebar.expandTrajectory', { title: displayTitle })}
        aria-expanded={expanded}
        data-testid={`sidebar-session-fold-${item.id}`}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          onToggleExpand(item.id)
        }}
      >
        <span className="sidebar-rail-icon sidebar-group-fold">
          <span className="sidebar-group-fold-face relative group-hover:hidden! group-hover/fold:hidden!">
            <SessionRowMascot item={item} displayTitle={displayTitle} size={mascotSize} status={resolvedStatus} busy={busy} dancing={dancing} />
          </span>
          <span className="sidebar-group-fold-chevron group-hover:grid! group-hover/fold:grid!">
            <ChevronRightIcon
              className={`size-4 shrink-0 opacity-80 sidebar-chevron${expanded ? ' is-open' : ''}`}
            />
          </span>
        </span>
      </button>
      <Link
        to={sessionAppPath(item.id)}
        draggable={false}
        onDragStart={(event: DragEvent<HTMLElement>) => event.preventDefault()}
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
          if (shouldKeepWorkbenchUrl(window.location.pathname)) {
            event.preventDefault()
            emitAppEvent('biu:open-agent', { agentId: item.id, keepUrl: true })
          } else {
            emitAppEvent('biu:expand-chat')
          }
        }}
        className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-inherit no-underline"
        data-dock-tip={displayTitle}
        data-dock-tip-at="e"
      >
        {rowContent}
      </Link>
    </SidebarRowMain>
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
      <SessionRowMascot item={item} displayTitle={displayTitle} size={mascotSize} status={resolvedStatus} busy={busy} dancing={dancing} />
      {rowContent}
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
  const runtimeTrail = !iconRail ? (
    acpBadge ? (
      <button
        type="button"
        className="ml-1.5 inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded border-0 bg-transparent p-0 transition-transform hover:scale-110"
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
        className="ml-1.5 inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded border-0 bg-transparent p-0 transition-transform hover:scale-110"
        data-testid="sidebar-session-native-badge"
        title={runtimeTooltip}
        aria-label={runtimeTooltip}
        onClick={handleOpenRuntimeTerminal}
      >
        <BiuOfficialAvatar size={14} className="shrink-0" />
      </button>
    )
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
  const rowActive = active
  return (
    <div className="min-w-0">
      <SidebarRow
        active={rowActive}
        pinned={pinned}
        main={main}
        trail={creatorTrail}
        endTrail={runtimeTrail}
        onDelete={() => onDelete(item)}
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
          ...(worktreeLabel ? { 'data-has-worktree': 'true' } : {}),
          'data-dock-tip': displayTitle,
          'data-dock-tip-at': 'e',
        }}
      />
      {canExpand && expanded ? (
        <SidebarFold open animate={false} className="sidebar-session-list min-w-0">
          <div className="flex min-w-0 flex-col" data-testid={`sidebar-session-subviews-${item.id}`}>
            <SidebarRow
              active={active && activeView === 'trajectory'}
              attrs={{
                'data-biu-kind': 'trajectory',
                'data-biu-id': item.id,
                'data-biu-label': t('sidebar.trajectoryLabel', { title: displayTitle }),
              }}
              main={
                <Link
                  to={`${sessionAppPath(item.id)}?view=trajectory`}
                  data-testid={`sidebar-session-trajectory-${item.id}`}
                  className={SIDEBAR_ROW_MAIN_CLASS}
                  title={t('sidebar.viewTrajectory', { title: displayTitle })}
                >
                  <span className="grid size-6 shrink-0 place-items-center" aria-hidden>
                    <span className="sidebar-rail-icon">
                      <MapIcon className="size-4 shrink-0" />
                    </span>
                  </span>
                  <span className="sidebar-label min-w-0 flex-1 truncate font-medium">{t('shell.trajectory')}</span>
                </Link>
              }
            />
          </div>
        </SidebarFold>
      ) : null}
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
        ]}
        filters={[
          {
            id: 'status',
            label: t('sidebar.status'),
            value: agentPrefs.status,
            defaultValue: 'all',
            options: [
              { value: 'all', label: t('sidebar.statusAll') },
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
