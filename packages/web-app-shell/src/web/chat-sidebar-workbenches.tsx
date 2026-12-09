import { memo, useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { useI18n, useT } from '@biu/public-i18n/react'
import { overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import './locales/index.ts'
import {
  ChevronRightIcon,
  DocumentTextIcon,
  HomeIcon,
  PencilSquareIcon,
  PlusIcon,
  Squares2X2Icon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import { ChatCount } from '@biu/biu-ui/chat-count'
import { RecordIconView } from '@biu/biu-ui/record-icon'
import { SidebarFold } from '@biu/biu-ui/sidebar-fold'
import { SIDEBAR_ROW_MAIN_CLASS, SidebarRow, SidebarRowMain } from '@biu/web-session-view/sidebar-row'
import { TrashGlyph } from '@biu/web-session-view/trash-glyph'
import { chromeIcon } from './chrome-icon.ts'
import { setMoveDragPayload } from './chat-sidebar-helpers.ts'
import { getInspectorCaptionVersion, subscribeInspectorCaptions } from './inspector-captions.ts'
import {
  DuplicateTabIcon,
  PinTabIcon,
  SplitDownIcon,
  SplitRightIcon,
  UnpinTabIcon,
} from './workbench-split-view.tsx'
import {
  addCatalogTabToWorkbench,
  closeCustomWorkbenchTab,
  closeCustomWorkbenchTabsAfter,
  closeOtherCustomWorkbenchTabs,
  createCustomWorkbench,
  deleteCustomWorkbench,
  duplicateCustomWorkbenchTab,
  orderOpenedTabsWithPinned,
  renameCustomWorkbench,
  reorderCustomWorkbenchTabs,
  selectCustomWorkbench,
  splitCustomWorkbenchTab,
  toggleCustomWorkbenchTabPin,
  useWorkbenchState,
  workbenchTabCaption,
  workbenchTabLabel,
} from './workbench-store.ts'

type SidebarTabContextState = {
  x: number
  y: number
  wbId: string
  paneId: string
  isPinned: boolean
  canClose: boolean
  canCloseOthers: boolean
  canCloseAfter: boolean
}

const ChatSidebarTabContextMenu = memo(function ChatSidebarTabContextMenu({
  ctx,
  onClose,
}: {
  ctx: SidebarTabContextState
  onClose: () => void
}) {
  const t = useT('shell')
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && event.target === event.currentTarget) {
        onClose()
      }
    }
    window.addEventListener('keydown', onWindowKeyDown, true)
    return () => window.removeEventListener('keydown', onWindowKeyDown, true)
  }, [onClose])

  if (typeof document === 'undefined') return null

  return (
    <DropdownMenu.Root
      key={`${ctx.wbId}:${ctx.paneId}:${ctx.x}:${ctx.y}`}
      open
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
      modal={false}
    >
      <DropdownMenu.Trigger asChild>
        <span
          aria-hidden
          style={{
            position: 'fixed',
            left: ctx.x,
            top: ctx.y,
            width: 0,
            height: 0,
            pointerEvents: 'none',
          }}
        />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal container={overlayPortalRoot() ?? undefined}>
        <DropdownMenu.Content
          align="start"
          side="bottom"
          collisionPadding={8}
          aria-label={t('workbench.tabMenu.aria')}
          className="inspector-tab-context-menu"
          data-testid="sidebar-workbench-tab-context-menu"
          style={{ zIndex: overlayZ(340) }}
          onContextMenu={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          <DropdownMenu.Item
            className="inspector-tab-context-item"
            onSelect={() => {
              toggleCustomWorkbenchTabPin(ctx.wbId, ctx.paneId)
              onClose()
            }}
          >
            {ctx.isPinned ? <UnpinTabIcon className="size-3.5" /> : <PinTabIcon className="size-3.5" />}
            <span>{ctx.isPinned ? t('workbench.tabMenu.unpin') : t('workbench.tabMenu.pin')}</span>
          </DropdownMenu.Item>
          <DropdownMenu.Item
            className="inspector-tab-context-item"
            onSelect={() => {
              duplicateCustomWorkbenchTab(ctx.wbId, ctx.paneId)
              onClose()
            }}
          >
            <DuplicateTabIcon className="size-3.5" />
            <span>{t('workbench.tabMenu.duplicate')}</span>
          </DropdownMenu.Item>
          <DropdownMenu.Separator className="inspector-tab-context-sep" />
          <DropdownMenu.Item
            className="inspector-tab-context-item"
            onSelect={() => {
              splitCustomWorkbenchTab(ctx.wbId, ctx.paneId, 'row')
              onClose()
            }}
          >
            <SplitRightIcon className="size-3.5" />
            <span>{t('workbench.tabMenu.splitRight')}</span>
          </DropdownMenu.Item>
          <DropdownMenu.Item
            className="inspector-tab-context-item"
            onSelect={() => {
              splitCustomWorkbenchTab(ctx.wbId, ctx.paneId, 'column')
              onClose()
            }}
          >
            <SplitDownIcon className="size-3.5" />
            <span>{t('workbench.tabMenu.splitDown')}</span>
          </DropdownMenu.Item>
          {ctx.canClose || ctx.canCloseOthers || ctx.canCloseAfter ? (
            <DropdownMenu.Separator className="inspector-tab-context-sep" />
          ) : null}
          {ctx.canClose ? (
            <DropdownMenu.Item
              className="inspector-tab-context-item"
              onSelect={() => {
                closeCustomWorkbenchTab(ctx.wbId, ctx.paneId)
                onClose()
              }}
            >
              <XMarkIcon className="size-3.5" />
              <span>{t('workbench.tabMenu.closeTab')}</span>
            </DropdownMenu.Item>
          ) : null}
          {ctx.canCloseOthers ? (
            <DropdownMenu.Item
              className="inspector-tab-context-item"
              onSelect={() => {
                closeOtherCustomWorkbenchTabs(ctx.wbId, ctx.paneId)
                onClose()
              }}
            >
              <span>{t('workbench.tabMenu.closeOthers')}</span>
            </DropdownMenu.Item>
          ) : null}
          {ctx.canCloseAfter ? (
            <DropdownMenu.Item
              className="inspector-tab-context-item"
              onSelect={() => {
                closeCustomWorkbenchTabsAfter(ctx.wbId, ctx.paneId)
                onClose()
              }}
            >
              <span>{t('workbench.tabMenu.closeBelow')}</span>
            </DropdownMenu.Item>
          ) : null}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
})

export const ChatSidebarWorkbenches = memo(function ChatSidebarWorkbenches({
  popoverClose,
}: {
  popoverClose?: () => void
}) {
  const { t, locale } = useI18n('shell')
  const workbenchState = useWorkbenchState()
  const captionVersion = useSyncExternalStore(subscribeInspectorCaptions, getInspectorCaptionVersion, () => 0)
  const [editingWorkbenchId, setEditingWorkbenchId] = useState<string | null>(null)
  const [editingWorkbenchDraft, setEditingWorkbenchDraft] = useState('')
  const [sidebarTabDrag, setSidebarTabDrag] = useState<{ wbId: string; sourceId: string } | null>(null)
  const [sidebarTabDrop, setSidebarTabDrop] = useState<{
    wbId: string
    targetId: string
    position: 'before' | 'after'
  } | null>(null)
  const [sidebarTabCtx, setSidebarTabCtx] = useState<SidebarTabContextState | null>(null)
  const [expandedWorkbenches, setExpandedWorkbenches] = useState<Record<string, boolean>>({})

  const closeTabCtx = useCallback(() => {
    setSidebarTabCtx(null)
  }, [])
  const toggleWorkbenchExpand = useCallback((id: string) => {
    setExpandedWorkbenches((prev) => ({ ...prev, [id]: !prev[id] }))
  }, [])
  const commitWorkbenchRename = useCallback(
    (id: string) => {
      const next = editingWorkbenchDraft.trim()
      if (next) renameCustomWorkbench(id, next)
      setEditingWorkbenchId(null)
    },
    [editingWorkbenchDraft],
  )
  const handleCreateWorkbench = useCallback(() => {
    createCustomWorkbench()
  }, [])
  const handleSelectCustomWorkbench = useCallback(
    (id: string, targetTabId?: string) => {
      selectCustomWorkbench(id, targetTabId)
      popoverClose?.()
    },
    [popoverClose],
  )
  const handleAddWorkbenchCatalogTab = useCallback(
    (id: string) => {
      setExpandedWorkbenches((prev) => (prev[id] ? prev : { ...prev, [id]: true }))
      addCatalogTabToWorkbench(id)
      popoverClose?.()
    },
    [popoverClose],
  )

  return (
    <>
      <section className="min-w-0" data-testid="sidebar-browse-section">
        <div className="sidebar-section-head min-w-0">
          <span className="flex h-full min-h-8 min-w-0 flex-1 items-center text-left text-[12px] font-bold tracking-wider">
            <span className="min-w-0 flex-1 truncate tracking-normal">{t('sidebar.browse')}</span>
          </span>
          <ChatCount count={workbenchState.workbenches.length} />
          <button
            type="button"
            className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md border-0 bg-transparent p-0 text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
            title={t('sidebar.newWorkbench')}
            aria-label={t('sidebar.newWorkbench')}
            data-testid="sidebar-create-workbench"
            onClick={(event) => {
              event.stopPropagation()
              handleCreateWorkbench()
            }}
          >
            <PlusIcon className="size-4 shrink-0" />
          </button>
        </div>

        <div className="sidebar-section-rows flex min-w-0 flex-col pt-0.5" data-testid="sidebar-browse-list">
          {workbenchState.workbenches.map((wb) => {
            const isActive =
              workbenchState.mode === 'independent' && workbenchState.activeWorkbenchId === wb.id
            const isEditing = editingWorkbenchId === wb.id
            const wbExpanded = Boolean(expandedWorkbenches[wb.id])
            const rawOpenedTabs = wb.bind?.opened?.length ? wb.bind.opened : ['catalog']
            const orderedWbTabs = orderOpenedTabsWithPinned(rawOpenedTabs, wb.bind?.pinned ?? [])
            const openedTabs = orderedWbTabs.opened
            const pinnedTabSet = new Set(orderedWbTabs.pinned)
            const activeTabId = wb.bind?.tab || openedTabs[0] || 'catalog'
            return (
              <div key={`wb-custom-${wb.id}`} className="min-w-0">
                <SidebarRow
                  active={isActive}
                  attrs={{
                    'data-biu-kind': 'workbench',
                    'data-biu-id': wb.id,
                    'data-biu-label': wb.name,
                  }}
                  main={
                    isEditing ? (
                      <div className={SIDEBAR_ROW_MAIN_CLASS}>
                        <span className="grid size-6 shrink-0 place-items-center" aria-hidden>
                          <span className="sidebar-rail-icon">
                            <Squares2X2Icon className="size-4 shrink-0" />
                          </span>
                        </span>
                        <input
                          type="text"
                          autoFocus
                          value={editingWorkbenchDraft}
                          data-testid={`sidebar-workbench-rename-input-${wb.id}`}
                          className="h-6 min-w-0 flex-1 rounded border border-(--biu-color-border-strong) bg-(--biu-color-bg) px-1.5 text-[13px] text-(--biu-color-text) outline-none"
                          onChange={(event) => setEditingWorkbenchDraft(event.target.value)}
                          onBlur={() => commitWorkbenchRename(wb.id)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault()
                              commitWorkbenchRename(wb.id)
                            } else if (event.key === 'Escape') {
                              event.preventDefault()
                              setEditingWorkbenchId(null)
                            }
                          }}
                          onClick={(event) => event.stopPropagation()}
                        />
                      </div>
                    ) : (
                      <SidebarRowMain>
                        <button
                          type="button"
                          className="group/fold relative grid size-6 shrink-0 cursor-pointer place-items-center border-0 bg-transparent p-0 text-inherit"
                          title={wbExpanded ? t('sidebar.collapseTabs', { name: wb.name }) : t('sidebar.expandTabs', { name: wb.name })}
                          aria-label={wbExpanded ? t('sidebar.collapseTabs', { name: wb.name }) : t('sidebar.expandTabs', { name: wb.name })}
                          aria-expanded={wbExpanded}
                          data-testid={`sidebar-workbench-fold-${wb.id}`}
                          onClick={(event) => {
                            event.preventDefault()
                            event.stopPropagation()
                            toggleWorkbenchExpand(wb.id)
                          }}
                        >
                          <span className="sidebar-rail-icon sidebar-group-fold">
                            <span className="sidebar-group-fold-face relative group-hover:hidden! group-hover/fold:hidden!">
                              <Squares2X2Icon className="size-4 shrink-0" />
                            </span>
                            <span className="sidebar-group-fold-chevron group-hover:grid! group-hover/fold:grid!">
                              <ChevronRightIcon
                                className={`size-4 shrink-0 opacity-80 sidebar-chevron${wbExpanded ? ' is-open' : ''}`}
                              />
                            </span>
                          </span>
                        </button>
                        <button
                          type="button"
                          data-testid={`sidebar-workbench-custom-${wb.id}`}
                          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left text-inherit"
                          title={t('sidebar.independentHint', { name: wb.name })}
                          onClick={() => handleSelectCustomWorkbench(wb.id)}
                        >
                          <span className="sidebar-label min-w-0 flex-1 truncate font-medium">{wb.name}</span>
                        </button>
                      </SidebarRowMain>
                    )
                  }
                  trail={
                    isEditing ? undefined : (
                      <button
                        type="button"
                        className="sidebar-add"
                        title={t('sidebar.newTab')}
                        aria-label={t('sidebar.newTabIn', { name: wb.name })}
                        data-testid={`sidebar-workbench-add-tab-${wb.id}`}
                        onClick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          handleAddWorkbenchCatalogTab(wb.id)
                        }}
                      >
                        <PlusIcon {...chromeIcon} />
                      </button>
                    )
                  }
                  menuItems={
                    isEditing
                      ? undefined
                      : [
                          {
                            id: 'rename',
                            label: t('sidebar.rename'),
                            icon: <PencilSquareIcon className="size-3.5 shrink-0" />,
                            onSelect: () => {
                              setEditingWorkbenchId(wb.id)
                              setEditingWorkbenchDraft(wb.name)
                            },
                          },
                          {
                            id: 'delete',
                            label: t('sidebar.delete'),
                            icon: <TrashGlyph className="size-3.5 shrink-0" />,
                            danger: true,
                            onSelect: () => {
                              deleteCustomWorkbench(wb.id)
                            },
                          },
                        ]
                  }
                  moreLabel={t('sidebar.moreActions', { name: wb.name })}
                />
                <SidebarFold open={wbExpanded} className="sidebar-session-list min-w-0">
                  <div className="flex min-w-0 flex-col pl-[11px]" data-testid={`sidebar-workbench-tabs-${wb.id}`}>
                    {openedTabs.map((paneId, tabIdx) => {
                      const tabLabel = captionVersion >= 0 && locale ? workbenchTabLabel(paneId) : ''
                      const tabCaption = captionVersion >= 0 ? workbenchTabCaption(paneId) : undefined
                      const isTabPinned = pinnedTabSet.has(paneId)
                      const isTabActive = isActive && activeTabId === paneId
                      const hasPinnedAndRegular =
                        orderedWbTabs.pinned.length > 0 && orderedWbTabs.pinned.length < openedTabs.length
                      const showPinSepAfter =
                        hasPinnedAndRegular && isTabPinned && tabIdx === orderedWbTabs.pinned.length - 1
                      const canCloseThis = !isTabPinned && Boolean(wb.bind?.opened?.includes(paneId))
                      const canCloseOthers = (wb.bind?.opened ?? []).some((id) => id !== paneId && !pinnedTabSet.has(id))
                      const canCloseAfter = openedTabs
                        .slice(tabIdx + 1)
                        .some((id) => !pinnedTabSet.has(id) && Boolean(wb.bind?.opened?.includes(id)))
                      const dropPos =
                        sidebarTabDrop?.wbId === wb.id && sidebarTabDrop?.targetId === paneId
                          ? sidebarTabDrop.position
                          : null
                      return (
                        <div
                          key={`wb-tab-${wb.id}-${paneId}`}
                          className={`sidebar-workbench-tab-slot relative min-w-0${
                            dropPos === 'before' ? ' is-drop-before' : dropPos === 'after' ? ' is-drop-after' : ''
                          }`}
                          draggable={openedTabs.length >= 2}
                          onContextMenu={(event) => {
                            event.preventDefault()
                            event.stopPropagation()
                            setSidebarTabCtx({
                              x: event.clientX,
                              y: event.clientY,
                              wbId: wb.id,
                              paneId,
                              isPinned: isTabPinned,
                              canClose: canCloseThis,
                              canCloseOthers,
                              canCloseAfter,
                            })
                          }}
                          onMouseDown={(event) => {
                            if (event.button === 1) event.preventDefault()
                          }}
                          onAuxClick={(event) => {
                            if (event.button === 1 && canCloseThis) {
                              event.preventDefault()
                              event.stopPropagation()
                              closeCustomWorkbenchTab(wb.id, paneId)
                            }
                          }}
                          onDragStart={(event) => {
                            setSidebarTabDrag({ wbId: wb.id, sourceId: paneId })
                            setMoveDragPayload(event.dataTransfer, paneId)
                          }}
                          onDragOver={(event) => {
                            if (!sidebarTabDrag || sidebarTabDrag.wbId !== wb.id || sidebarTabDrag.sourceId === paneId) return
                            if (pinnedTabSet.has(sidebarTabDrag.sourceId) !== isTabPinned) return
                            event.preventDefault()
                            if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
                            const rect = event.currentTarget.getBoundingClientRect()
                            const pos: 'before' | 'after' =
                              rect.height > 0 && event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
                            setSidebarTabDrop((prev) =>
                              prev?.wbId === wb.id && prev?.targetId === paneId && prev.position === pos
                                ? prev
                                : { wbId: wb.id, targetId: paneId, position: pos },
                            )
                          }}
                          onDragLeave={(event) => {
                            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                              setSidebarTabDrop((prev) =>
                                prev?.wbId === wb.id && prev?.targetId === paneId ? null : prev,
                              )
                            }
                          }}
                          onDrop={(event) => {
                            event.preventDefault()
                            event.stopPropagation()
                            const src = sidebarTabDrag?.wbId === wb.id ? sidebarTabDrag.sourceId : ''
                            const pos =
                              sidebarTabDrop?.wbId === wb.id && sidebarTabDrop?.targetId === paneId
                                ? sidebarTabDrop.position
                                : 'after'
                            setSidebarTabDrag(null)
                            setSidebarTabDrop(null)
                            if (src && src !== paneId) {
                              reorderCustomWorkbenchTabs(wb.id, src, paneId, pos)
                            }
                          }}
                          onDragEnd={() => {
                            setSidebarTabDrag(null)
                            setSidebarTabDrop(null)
                          }}
                        >
                          <SidebarRow
                            active={isTabActive}
                            attrs={{
                              'data-biu-kind': 'workbench-tab',
                              'data-biu-id': `${wb.id}:${paneId}`,
                              'data-biu-label': tabLabel,
                            }}
                            main={
                              <SidebarRowMain>
                                <button
                                  type="button"
                                  data-testid={`sidebar-workbench-tab-${wb.id}-${paneId}`}
                                  className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left text-inherit"
                                  title={isTabPinned ? t('sidebar.pinnedSuffix', { label: tabLabel }) : tabLabel}
                                  onClick={() => handleSelectCustomWorkbench(wb.id, paneId)}
                                >
                                  <span className="grid size-6 shrink-0 place-items-center" aria-hidden>
                                    <span className="sidebar-rail-icon">
                                      {tabCaption?.emoji ? (
                                        <RecordIconView value={tabCaption.emoji} className="fsdb-record-emoji" />
                                      ) : paneId === 'catalog' || paneId.startsWith('catalog#') ? (
                                        <HomeIcon className="size-4 shrink-0" />
                                      ) : (
                                        <DocumentTextIcon className="size-4 shrink-0" />
                                      )}
                                    </span>
                                  </span>
                                  <span className="sidebar-label min-w-0 flex-1 truncate font-medium">{tabLabel}</span>
                                </button>
                              </SidebarRowMain>
                            }
                            trail={
                              isTabPinned ? (
                                <span
                                  className="grid size-5 shrink-0 place-items-center text-(--biu-color-text-subtle)"
                                  title={t('sidebar.pinned')}
                                  aria-label={t('sidebar.pinned')}
                                >
                                  <PinTabIcon className="size-3" />
                                </span>
                              ) : undefined
                            }
                            menuItems={[
                              {
                                id: 'pin',
                                label: isTabPinned ? t('workbench.tabMenu.unpin') : t('workbench.tabMenu.pin'),
                                icon: isTabPinned ? (
                                  <UnpinTabIcon className="size-3.5 shrink-0" />
                                ) : (
                                  <PinTabIcon className="size-3.5 shrink-0" />
                                ),
                                onSelect: () => toggleCustomWorkbenchTabPin(wb.id, paneId),
                              },
                              {
                                id: 'duplicate',
                                label: t('workbench.tabMenu.duplicate'),
                                icon: <DuplicateTabIcon className="size-3.5 shrink-0" />,
                                onSelect: () => duplicateCustomWorkbenchTab(wb.id, paneId),
                              },
                              {
                                id: 'split-right',
                                label: t('workbench.tabMenu.splitRight'),
                                icon: <SplitRightIcon className="size-3.5 shrink-0" />,
                                onSelect: () => splitCustomWorkbenchTab(wb.id, paneId, 'row'),
                              },
                              {
                                id: 'split-down',
                                label: t('workbench.tabMenu.splitDown'),
                                icon: <SplitDownIcon className="size-3.5 shrink-0" />,
                                onSelect: () => splitCustomWorkbenchTab(wb.id, paneId, 'column'),
                              },
                              ...(canCloseThis
                                ? [
                                    {
                                      id: 'close',
                                      label: t('workbench.tabMenu.closeTab'),
                                      icon: <XMarkIcon className="size-3.5 shrink-0" />,
                                      danger: true,
                                      onSelect: () => closeCustomWorkbenchTab(wb.id, paneId),
                                    },
                                  ]
                                : []),
                              ...(canCloseOthers
                                ? [
                                    {
                                      id: 'close-others',
                                      label: t('workbench.tabMenu.closeOthers'),
                                      onSelect: () => closeOtherCustomWorkbenchTabs(wb.id, paneId),
                                    },
                                  ]
                                : []),
                              ...(canCloseAfter
                                ? [
                                    {
                                      id: 'close-after',
                                      label: t('workbench.tabMenu.closeBelow'),
                                      onSelect: () => closeCustomWorkbenchTabsAfter(wb.id, paneId),
                                    },
                                  ]
                                : []),
                            ]}
                            moreLabel={t('sidebar.moreActions', { name: tabLabel })}
                          />
                          {showPinSepAfter ? (
                            <div
                              className="my-1 mx-2 h-px bg-(--biu-color-border)"
                              data-testid={`sidebar-workbench-pin-sep-${wb.id}`}
                              aria-hidden
                            />
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                </SidebarFold>
              </div>
            )
          })}
        </div>
      </section>
      {sidebarTabCtx ? <ChatSidebarTabContextMenu ctx={sidebarTabCtx} onClose={closeTabCtx} /> : null}
    </>
  )
})
