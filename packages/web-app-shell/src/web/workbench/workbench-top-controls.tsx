import { Suspense, lazy, memo, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  BookmarkSquareIcon,
  CheckIcon,
  ChevronDoubleRightIcon,
  LinkIcon,
  LinkSlashIcon,
  PencilIcon,
  PlusIcon,
  TrashIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import { overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { RecordIconView } from '@biu/biu-ui/record-icon'
import { useI18n } from '@biu/public-i18n/react'
import { SidebarMascot, type AgentActivityState, type resolveSessionMascot } from '@biu/public-mascot'
import { WORKBENCH_KINDS, WORKBENCH_PRESETS, type WorkbenchKind } from '@biu/types/workbench'
import { chromeIcon } from '../chrome-icon.ts'
import type { SplitDirection, SplitLeafNode } from '../workbench-split-tree.ts'
import { WorkbenchPaneMoreMenu } from '../workbench-split-view.tsx'
import { WorkbenchPaneMenuSlot } from '../workbench-stage-pane.tsx'
import { WorkbenchTabBar, areTabBarPropsEqual, type WorkbenchTabBarProps } from '../workbench-tab-bar.tsx'
import {
  DEFAULT_CUSTOM_WORKBENCH_ID,
  type CustomWorkbench,
  type InspectorFollowMode,
} from '../workbench-store.ts'

const RecordEmojiBoard = lazy(() =>
  import('@biu/biu-ui/emoji-board').then((m) => ({ default: m.RecordEmojiBoard })),
)

export type WorkbenchTopLeftControlsProps = {
  leftHidden: boolean
  onExpandSidebar?: () => void
  inspectorMode: InspectorFollowMode
  agentId: string | null
  sessionIdentity: ReturnType<typeof resolveSessionMascot> | null
  sessionLabel: string
  sessionStatus?: AgentActivityState
  sessionBusy: boolean
  activeCustomWorkbenchName?: string
  activeWorkbenchId?: string
  workbenches?: CustomWorkbench[]
  onToggleInspectorMode: () => void
  onSelectFollowMode?: () => void
  onSelectWorkbench?: (id: string) => void
  onCreateWorkbench?: (kind: WorkbenchKind, name?: string) => void
  onSaveCurrentAsWorkbench?: (name: string) => void
  onRenameWorkbench?: (id: string, name: string) => void
  onUpdateWorkbenchIcon?: (id: string, icon: string | null) => void
  onDeleteWorkbench?: (id: string) => void
}

type SwitcherSubPanel = 'none' | 'create' | 'save'

function WorkbenchSwitcherMenu({
  anchor,
  inspectorMode,
  agentId,
  sessionIdentity,
  sessionLabel,
  sessionStatus,
  sessionBusy,
  activeWorkbenchId,
  workbenches,
  onClose,
  onSelectFollowMode,
  onSelectWorkbench,
  onCreateWorkbench,
  onSaveCurrentAsWorkbench,
  onRenameWorkbench,
  onUpdateWorkbenchIcon,
  onDeleteWorkbench,
}: {
  anchor: { left: number; top: number }
  inspectorMode: InspectorFollowMode
  agentId: string | null
  sessionIdentity: ReturnType<typeof resolveSessionMascot> | null
  sessionLabel: string
  sessionStatus?: AgentActivityState
  sessionBusy: boolean
  activeWorkbenchId: string
  workbenches: CustomWorkbench[]
  onClose: () => void
  onSelectFollowMode: () => void
  onSelectWorkbench: (id: string) => void
  onCreateWorkbench: (kind: WorkbenchKind, name?: string) => void
  onSaveCurrentAsWorkbench: (name: string) => void
  onRenameWorkbench: (id: string, name: string) => void
  onUpdateWorkbenchIcon: (id: string, icon: string | null) => void
  onDeleteWorkbench: (id: string) => void
}) {
  const { t } = useI18n('shell')
  const menuRef = useRef<HTMLDivElement>(null)
  const [subPanel, setSubPanel] = useState<SwitcherSubPanel>('none')
  const [newName, setNewName] = useState('')
  const [saveName, setSaveName] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingDraft, setEditingDraft] = useState('')
  const [iconPicker, setIconPicker] = useState<{ workbenchId: string; anchorEl: HTMLElement } | null>(null)

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (menuRef.current?.contains(target)) return
      const el = target instanceof Element ? target : target.parentElement
      if (el?.closest('[data-testid="workbench-switcher-trigger"]')) return
      if (el?.closest('.biu-icon-board, .fsdb-emoji-picker')) return
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (iconPicker) {
          setIconPicker(null)
          return
        }
        if (editingId) {
          setEditingId(null)
          return
        }
        if (subPanel !== 'none') {
          setSubPanel('none')
          return
        }
        onClose()
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [editingId, iconPicker, onClose, subPanel])

  const commitRename = (id: string) => {
    const trimmed = editingDraft.trim()
    setEditingId(null)
    if (trimmed) onRenameWorkbench(id, trimmed)
  }

  const handleSaveCurrent = () => {
    const trimmed = saveName.trim()
    if (!trimmed) return
    onSaveCurrentAsWorkbench(trimmed)
    setSaveName('')
    setSubPanel('none')
    onClose()
  }

  const handleCreatePreset = (kind: WorkbenchKind) => {
    const customName = newName.trim()
    onCreateWorkbench(kind, customName || t(`workbench.switcher.preset.${kind}`))
    setNewName('')
    setSubPanel('none')
    onClose()
  }

  const portalTarget = overlayPortalRoot() ?? (typeof document !== 'undefined' ? document.body : null)
  if (!portalTarget) return null

  return createPortal(
    <div
      ref={menuRef}
      role="dialog"
      aria-label={t('workbench.switcher.popoverAria')}
      className="workbench-switcher-popover"
      data-testid="workbench-switcher-popover"
      style={{
        left: `${Math.max(8, anchor.left)}px`,
        top: `${Math.max(8, anchor.top)}px`,
        zIndex: overlayZ(340),
      }}
      onClick={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        className={`workbench-switcher-row${inspectorMode === 'follow' ? ' is-active' : ''}`}
        data-testid="workbench-switcher-follow"
        onClick={() => {
          onSelectFollowMode()
          onClose()
        }}
      >
        <span className="workbench-switcher-row-icon" aria-hidden>
          {agentId && sessionIdentity ? (
            <SidebarMascot
              size={16}
              agentId={agentId}
              identity={sessionIdentity}
              status={sessionStatus}
              busy={sessionBusy}
              animate={false}
              title=""
            />
          ) : (
            <LinkIcon className="size-4" />
          )}
        </span>
        <span className="workbench-switcher-row-body">
          <span className="workbench-switcher-row-name">
            {(agentId && sessionLabel.trim()) || t('workbench.switcher.followAgent')}
          </span>
          <span className="workbench-switcher-row-desc">{t('workbench.switcher.followDesc')}</span>
        </span>
        {inspectorMode === 'follow' ? <CheckIcon aria-hidden className="workbench-switcher-check-icon" /> : null}
      </button>

      <div className="workbench-switcher-sep" />
      <div className="workbench-switcher-section-label">{t('workbench.switcher.customSection')}</div>

      <div className="workbench-switcher-list" data-testid="workbench-switcher-list">
        {workbenches.map((wb) => {
          const isActive = inspectorMode === 'independent' && activeWorkbenchId === wb.id
          const canDelete = wb.id !== DEFAULT_CUSTOM_WORKBENCH_ID && workbenches.length > 1
          const isEditing = editingId === wb.id
          const iconValue = wb.icon || WORKBENCH_PRESETS[wb.kind]?.icon || '🏠'
          const openIconPicker = (anchorEl: HTMLElement) => {
            setIconPicker((prev) =>
              prev?.workbenchId === wb.id ? null : { workbenchId: wb.id, anchorEl },
            )
          }

          if (isEditing) {
            return (
              <div key={wb.id} className="workbench-switcher-row is-editing">
                <button
                  type="button"
                  className="workbench-switcher-row-icon workbench-switcher-icon-trigger"
                  title={t('workbench.switcher.changeIcon')}
                  aria-label={t('workbench.switcher.changeIcon')}
                  data-testid={`workbench-switcher-icon-${wb.id}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    event.stopPropagation()
                    openIconPicker(event.currentTarget)
                  }}
                >
                  <RecordIconView value={iconValue} className="workbench-switcher-record-icon" />
                </button>
                <input
                  type="text"
                  autoFocus
                  className="workbench-switcher-inline-input"
                  data-testid="workbench-switcher-rename-input"
                  placeholder={t('workbench.switcher.renamePlaceholder')}
                  value={editingDraft}
                  onChange={(event) => setEditingDraft(event.target.value)}
                  onKeyDown={(event) => {
                    event.stopPropagation()
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      commitRename(wb.id)
                    } else if (event.key === 'Escape') {
                      event.preventDefault()
                      setEditingId(null)
                    }
                  }}
                  onBlur={() => commitRename(wb.id)}
                />
              </div>
            )
          }

          return (
            <div
              key={wb.id}
              className={`workbench-switcher-item-wrap${isActive ? ' is-active' : ''}`}
              data-testid={`workbench-switcher-item-${wb.id}`}
            >
              <button
                type="button"
                className="workbench-switcher-row-icon workbench-switcher-icon-trigger"
                title={t('workbench.switcher.changeIcon')}
                aria-label={t('workbench.switcher.changeIcon')}
                data-testid={`workbench-switcher-icon-${wb.id}`}
                onClick={(event) => {
                  event.stopPropagation()
                  openIconPicker(event.currentTarget)
                }}
              >
                <RecordIconView value={iconValue} className="workbench-switcher-record-icon" />
              </button>
              <button
                type="button"
                className="workbench-switcher-item-main"
                onClick={() => {
                  onSelectWorkbench(wb.id)
                  onClose()
                }}
              >
                <span className="workbench-switcher-row-name">{wb.name}</span>
                {isActive ? <CheckIcon aria-hidden className="workbench-switcher-check-icon" /> : null}
              </button>
              <span className="workbench-switcher-item-actions">
                <button
                  type="button"
                  className="workbench-switcher-icon-btn"
                  title={t('workbench.switcher.rename')}
                  aria-label={t('workbench.switcher.rename')}
                  data-testid={`workbench-switcher-rename-${wb.id}`}
                  onClick={(event) => {
                    event.stopPropagation()
                    setEditingId(wb.id)
                    setEditingDraft(wb.name)
                  }}
                >
                  <PencilIcon aria-hidden className="size-3.5" />
                </button>
                {canDelete ? (
                  <button
                    type="button"
                    className="workbench-switcher-icon-btn is-danger"
                    title={t('workbench.switcher.delete')}
                    aria-label={t('workbench.switcher.delete')}
                    data-testid={`workbench-switcher-delete-${wb.id}`}
                    onClick={(event) => {
                      event.stopPropagation()
                      onDeleteWorkbench(wb.id)
                    }}
                  >
                    <TrashIcon aria-hidden className="size-3.5" />
                  </button>
                ) : null}
              </span>
            </div>
          )
        })}
      </div>

      <div className="workbench-switcher-sep" />

      {subPanel === 'create' ? (
        <div className="workbench-switcher-subpanel" data-testid="workbench-switcher-create-panel">
          <div className="workbench-switcher-subpanel-head">
            <span>{t('workbench.switcher.choosePreset')}</span>
            <button
              type="button"
              className="workbench-switcher-icon-btn"
              aria-label={t('workbench.switcher.cancel')}
              onClick={() => setSubPanel('none')}
            >
              <XMarkIcon aria-hidden className="size-3.5" />
            </button>
          </div>
          <input
            type="text"
            className="workbench-switcher-inline-input"
            data-testid="workbench-switcher-create-name"
            placeholder={t('workbench.switcher.createPlaceholder')}
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
            onKeyDown={(event) => event.stopPropagation()}
          />
          <div className="workbench-switcher-preset-grid">
            {WORKBENCH_KINDS.map((kind) => {
              const preset = WORKBENCH_PRESETS[kind]
              return (
                <button
                  key={kind}
                  type="button"
                  className="workbench-switcher-preset-btn"
                  data-testid={`workbench-preset-${kind}`}
                  onClick={() => handleCreatePreset(kind)}
                >
                  <span aria-hidden>{preset.icon}</span>
                  <span>{t(`workbench.switcher.preset.${kind}`)}</span>
                </button>
              )
            })}
          </div>
        </div>
      ) : subPanel === 'save' ? (
        <div className="workbench-switcher-subpanel" data-testid="workbench-switcher-save-panel">
          <input
            type="text"
            autoFocus
            className="workbench-switcher-inline-input"
            data-testid="workbench-switcher-save-input"
            placeholder={t('workbench.switcher.savePlaceholder')}
            value={saveName}
            onChange={(event) => setSaveName(event.target.value)}
            onKeyDown={(event) => {
              event.stopPropagation()
              if (event.key === 'Enter') {
                event.preventDefault()
                handleSaveCurrent()
              } else if (event.key === 'Escape') {
                event.preventDefault()
                setSubPanel('none')
              }
            }}
          />
          <div className="workbench-switcher-subpanel-actions">
            <button
              type="button"
              className="workbench-switcher-action-btn"
              onClick={() => setSubPanel('none')}
            >
              {t('workbench.switcher.cancel')}
            </button>
            <button
              type="button"
              className="workbench-switcher-action-btn is-primary"
              data-testid="workbench-switcher-save-confirm"
              disabled={!saveName.trim()}
              onClick={handleSaveCurrent}
            >
              {t('workbench.switcher.saveConfirm')}
            </button>
          </div>
        </div>
      ) : (
        <div className="workbench-switcher-footer">
          <button
            type="button"
            className="workbench-switcher-row"
            data-testid="workbench-switcher-new"
            onClick={() => {
              setNewName('')
              setSubPanel('create')
            }}
          >
            <span className="workbench-switcher-row-icon" aria-hidden>
              <PlusIcon className="size-4" />
            </span>
            <span className="workbench-switcher-row-name">{t('workbench.switcher.newWorkbench')}</span>
          </button>
          <button
            type="button"
            className="workbench-switcher-row"
            data-testid="workbench-switcher-save-current"
            onClick={() => {
              setSaveName('')
              setSubPanel('save')
            }}
          >
            <span className="workbench-switcher-row-icon" aria-hidden>
              <BookmarkSquareIcon className="size-4" />
            </span>
            <span className="workbench-switcher-row-name">{t('workbench.switcher.saveCurrent')}</span>
          </button>
        </div>
      )}
      {iconPicker ? (
        <Suspense fallback={null}>
          <RecordEmojiBoard
            anchor={iconPicker.anchorEl}
            value={
              workbenches.find((item) => item.id === iconPicker.workbenchId)?.icon ??
              WORKBENCH_PRESETS[
                workbenches.find((item) => item.id === iconPicker.workbenchId)?.kind ?? 'general'
              ]?.icon
            }
            resourcePath={`/workbenches/${iconPicker.workbenchId}`}
            onPick={(nextIcon) => {
              onUpdateWorkbenchIcon(iconPicker.workbenchId, nextIcon)
              setIconPicker(null)
            }}
            onClear={() => {
              onUpdateWorkbenchIcon(iconPicker.workbenchId, null)
              setIconPicker(null)
            }}
            onClose={() => setIconPicker(null)}
          />
        </Suspense>
      ) : null}
    </div>,
    portalTarget,
  )
}

export const WorkbenchTopLeftControls = memo(function WorkbenchTopLeftControls({
  leftHidden,
  onExpandSidebar,
  inspectorMode,
  agentId,
  sessionIdentity,
  sessionLabel,
  sessionStatus,
  sessionBusy,
  activeCustomWorkbenchName,
  activeWorkbenchId = DEFAULT_CUSTOM_WORKBENCH_ID,
  workbenches = [],
  onToggleInspectorMode,
  onSelectFollowMode,
  onSelectWorkbench,
  onCreateWorkbench,
  onSaveCurrentAsWorkbench,
  onRenameWorkbench,
  onUpdateWorkbenchIcon,
  onDeleteWorkbench,
}: WorkbenchTopLeftControlsProps) {
  const { t } = useI18n('shell')
  const [menuOpen, setMenuOpen] = useState(false)
  const [anchor, setAnchor] = useState<{ left: number; top: number }>({ left: 12, top: 44 })
  const activeWb = workbenches.find((item) => item.id === activeWorkbenchId)
  const activeIcon =
    activeWb?.icon ||
    (activeWb ? WORKBENCH_PRESETS[activeWb.kind]?.icon : undefined) ||
    WORKBENCH_PRESETS.general.icon
  const followLabel = (agentId && sessionLabel.trim()) || t('workbench.switcher.followAgent')
  const switcherLabel =
    inspectorMode === 'follow'
      ? followLabel
      : activeCustomWorkbenchName || activeWb?.name || t('workbench.tabs.home')
  const showSwitcher = Boolean(onSelectWorkbench && onCreateWorkbench && onSaveCurrentAsWorkbench)

  return (
    <>
      {leftHidden && onExpandSidebar ? (
        <button
          type="button"
          className="chat-view-header-expand shrink-0"
          title={t('shell.expandLeftSidebar')}
          aria-label={t('shell.expandLeftSidebar')}
          data-testid="inspector-sidebar-expand"
          onClick={onExpandSidebar}
        >
          <ChevronDoubleRightIcon {...chromeIcon} />
        </button>
      ) : null}
      <div className="workbench-switcher-group shrink-0">
        {showSwitcher ? (
          <button
            type="button"
            className={`workbench-switcher-pill${menuOpen ? ' is-open' : ''}`}
            title={switcherLabel}
            aria-label={`${t('workbench.switcher.aria')}: ${switcherLabel}`}
            aria-expanded={menuOpen}
            aria-haspopup="dialog"
            data-testid="workbench-switcher-trigger"
            data-mode={inspectorMode}
            data-workbench-id={inspectorMode === 'independent' ? activeWorkbenchId : 'follow'}
            data-workbench-name={switcherLabel}
            onClick={(event) => {
              event.stopPropagation()
              if (menuOpen) {
                setMenuOpen(false)
                return
              }
              const rect = event.currentTarget.getBoundingClientRect()
              setAnchor({ left: rect.left, top: rect.bottom + 6 })
              setMenuOpen(true)
            }}
          >
            {inspectorMode === 'follow' ? (
              agentId && sessionIdentity ? (
                <SidebarMascot
                  size={16}
                  agentId={agentId}
                  identity={sessionIdentity}
                  status={sessionStatus}
                  busy={sessionBusy}
                  animate={false}
                  title=""
                />
              ) : (
                <LinkIcon className="size-3.5 shrink-0 opacity-75" aria-hidden />
              )
            ) : (
              <span className="workbench-switcher-pill-icon" aria-hidden>
                <RecordIconView value={activeIcon} className="workbench-switcher-record-icon" />
              </span>
            )}
          </button>
        ) : (
          <button
            type="button"
            className="chat-view-header-expand shrink-0"
            title={
              inspectorMode === 'follow'
                ? t('workbench.mode.followTitle', { session: sessionLabel || t('workbench.mode.currentAgent') })
                : t('workbench.mode.independentTitle', { name: activeCustomWorkbenchName || t('workbench.tabs.home') })
            }
            aria-label={inspectorMode === 'follow' ? t('workbench.mode.followAria') : t('workbench.mode.independentAria')}
            aria-pressed={inspectorMode === 'independent'}
            data-testid="inspector-mode-toggle"
            data-mode={inspectorMode}
            onClick={onToggleInspectorMode}
          >
            {inspectorMode === 'follow' ? (
              agentId && sessionIdentity ? (
                <SidebarMascot
                  size={22}
                  agentId={agentId}
                  identity={sessionIdentity}
                  status={sessionStatus}
                  busy={sessionBusy}
                  animate={false}
                  title=""
                />
              ) : (
                <LinkIcon {...chromeIcon} />
              )
            ) : (
              <LinkSlashIcon {...chromeIcon} />
            )}
          </button>
        )}
      </div>
      {showSwitcher && menuOpen ? (
        <WorkbenchSwitcherMenu
          anchor={anchor}
          inspectorMode={inspectorMode}
          agentId={agentId}
          sessionIdentity={sessionIdentity}
          sessionLabel={sessionLabel}
          sessionStatus={sessionStatus}
          sessionBusy={sessionBusy}
          activeWorkbenchId={activeWorkbenchId}
          workbenches={workbenches}
          onClose={() => setMenuOpen(false)}
          onSelectFollowMode={() => onSelectFollowMode?.()}
          onSelectWorkbench={(id) => onSelectWorkbench?.(id)}
          onCreateWorkbench={(kind, name) => onCreateWorkbench?.(kind, name)}
          onSaveCurrentAsWorkbench={(name) => onSaveCurrentAsWorkbench?.(name)}
          onRenameWorkbench={(id, name) => onRenameWorkbench?.(id, name)}
          onUpdateWorkbenchIcon={(id, icon) => onUpdateWorkbenchIcon?.(id, icon)}
          onDeleteWorkbench={(id) => onDeleteWorkbench?.(id)}
        />
      ) : null}
    </>
  )
})

export type WorkbenchLeafHeaderProps = {
  leaf: SplitLeafNode
  activeTab: string
  splitActive: boolean
  isTopEdge: boolean
  showTopLeftControls: boolean
  topLeftControls: ReactNode
  tabBar?: ReactNode
  tabBarProps?: WorkbenchTabBarProps
  expandChatAction?: () => void
  closeWorkbenchAction?: () => void
  onSplitDuplicate: (leafId: string, direction: SplitDirection) => void
  onCloseSplitLeaf: (leafId: string) => void
  onCollapseAll: () => void
}

function areLeafHeaderPropsEqual(
  prev: WorkbenchLeafHeaderProps,
  next: WorkbenchLeafHeaderProps,
): boolean {
  if (
    prev.leaf !== next.leaf ||
    prev.activeTab !== next.activeTab ||
    prev.splitActive !== next.splitActive ||
    prev.isTopEdge !== next.isTopEdge ||
    prev.showTopLeftControls !== next.showTopLeftControls ||
    prev.topLeftControls !== next.topLeftControls ||
    prev.tabBar !== next.tabBar ||
    prev.expandChatAction !== next.expandChatAction ||
    prev.closeWorkbenchAction !== next.closeWorkbenchAction ||
    prev.onSplitDuplicate !== next.onSplitDuplicate ||
    prev.onCloseSplitLeaf !== next.onCloseSplitLeaf ||
    prev.onCollapseAll !== next.onCollapseAll
  ) {
    return false
  }
  if (prev.tabBarProps !== next.tabBarProps) {
    if (!prev.tabBarProps || !next.tabBarProps || !areTabBarPropsEqual(prev.tabBarProps, next.tabBarProps)) {
      return false
    }
  }
  return true
}

export const WorkbenchLeafHeader = memo(function WorkbenchLeafHeader({
  leaf,
  activeTab,
  splitActive,
  isTopEdge,
  showTopLeftControls,
  topLeftControls,
  tabBar,
  tabBarProps,
  expandChatAction,
  closeWorkbenchAction,
  onSplitDuplicate,
  onCloseSplitLeaf,
  onCollapseAll,
}: WorkbenchLeafHeaderProps) {
  const { t } = useI18n('shell')
  const renderedTabBar = tabBarProps ? <WorkbenchTabBar {...tabBarProps} /> : tabBar

  if (!splitActive) {
    return (
      <div className="app-side-bar-head" data-biu-ignore>
        {topLeftControls}
        {renderedTabBar}
        <WorkbenchPaneMenuSlot paneId={activeTab} className="inspector-head-tools">
          <div
            className="inspector-pane-presence-slot"
            data-presence-slot-leaf={leaf.id}
            data-testid="inspector-pane-presence"
          />
          <WorkbenchPaneMoreMenu
            leafId={leaf.id}
            isSplit={false}
            onExpandChat={expandChatAction}
            onSplitRight={() => onSplitDuplicate(leaf.id, 'row')}
            onSplitDown={() => onSplitDuplicate(leaf.id, 'column')}
          />
          {closeWorkbenchAction ? (
            <button
              type="button"
              className="chat-view-header-expand"
              title={t('workbench.closeWorkbench')}
              aria-label={t('workbench.closeWorkbench')}
              data-testid="workbench-close"
              onClick={closeWorkbenchAction}
            >
              <XMarkIcon {...chromeIcon} />
            </button>
          ) : null}
        </WorkbenchPaneMenuSlot>
      </div>
    )
  }

  return (
    <div className={`inspector-pane-head${isTopEdge ? ' is-top-edge' : ''}`} data-biu-ignore>
      {showTopLeftControls ? topLeftControls : null}
      {renderedTabBar}
      <WorkbenchPaneMenuSlot paneId={leaf.activeTab} className="inspector-pane-tools">
        <div
          className="inspector-pane-presence-slot"
          data-presence-slot-leaf={leaf.id}
          data-testid={`inspector-pane-presence-${leaf.id}`}
        />
        <WorkbenchPaneMoreMenu
          leafId={leaf.id}
          isSplit
          compact={!isTopEdge}
          onExpandChat={expandChatAction}
          onSplitRight={() => onSplitDuplicate(leaf.id, 'row')}
          onSplitDown={() => onSplitDuplicate(leaf.id, 'column')}
          onCloseLeaf={() => onCloseSplitLeaf(leaf.id)}
          onCollapseAll={onCollapseAll}
        />
        <button
          type="button"
          className="chat-view-header-expand inspector-split-btn"
          title={t('workbench.closeSplitPane')}
          aria-label={t('workbench.closeSplitPane')}
          data-testid={`workbench-pane-close-${leaf.id}`}
          onClick={(event) => {
            event.stopPropagation()
            onCloseSplitLeaf(leaf.id)
          }}
        >
          <XMarkIcon aria-hidden className={isTopEdge ? 'size-4' : 'size-3.5'} />
        </button>
      </WorkbenchPaneMenuSlot>
    </div>
  )
}, areLeafHeaderPropsEqual)
