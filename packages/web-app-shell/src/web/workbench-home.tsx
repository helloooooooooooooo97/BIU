import { memo, useRef, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { DndContext, DragOverlay, MeasuringStrategy } from '@dnd-kit/core'
import { useI18n } from '@biu/public-i18n/react'
import './locales/index.ts'
import {
  AdjustmentsHorizontalIcon,
  CheckIcon,
  PlusIcon,
} from '@heroicons/react/16/solid'
import { useWorkspaceProfile } from '@biu/biu-ui/use-workspace-profile'
import { getPagePrefs, subscribePageWidth } from './data-bridge.ts'
import type { HomeWidgetSpan } from './home-widgets.ts'
import {
  HomeWidgetCanvas,
  HomeWidgetDragPreview,
  HomeWidgetLibraryDrawer,
  HomeWidgetSlot,
  homeWidgetCollisionDetection,
} from './home-widget-library.tsx'
import { WorkbenchDirectoryView } from './workbench-home/directory-view.tsx'
import { extractCreatedId, greetingKeyForHour } from './workbench-home/helpers.ts'
import { HomeSearchBar } from './workbench-home/home-search-bar.tsx'
import type { HomeSection, WorkbenchHomeProps } from './workbench-home/types.ts'
import { useHomeData } from './workbench-home/use-home-data.ts'
import { useHomeWidgetBoard } from './workbench-home/use-home-widget-board.tsx'
import { HomeBackdropLayer } from './workbench-home/visual-layers.tsx'
import './workbench-home.css'

export { WorkbenchDirectoryView, extractCreatedId }
export type { HomeSection, WorkbenchHomeProps }

const DND_MEASURING_IDLE = { droppable: { strategy: MeasuringStrategy.BeforeDragging } } as const
const DND_MEASURING_EDIT = { droppable: { strategy: MeasuringStrategy.Always } } as const

export const WorkbenchHome = memo(function WorkbenchHome({
  leafId,
  active = true,
  homeOffers,
  sessions,
  onNavigate,
  onPickOffer,
  onOpenDirectory,
}: WorkbenchHomeProps) {
  const { t } = useI18n('shell')
  const workspaceProfile = useWorkspaceProfile()
  const isFullWidth = useSyncExternalStore(
    subscribePageWidth,
    () => Boolean(getPagePrefs().wide),
    () => false,
  )
  const scrollRef = useRef<HTMLDivElement>(null)

  const homeData = useHomeData({
    leafId,
    active,
    homeOffers,
    sessions,
    onNavigate,
    onPickOffer,
    onOpenDirectory,
  })

  const board = useHomeWidgetBoard({
    leafId,
    sessions,
    onOpenDirectory,
    data: homeData,
  })

  const greetingName = (workspaceProfile.name || workspaceProfile.fallbackName || '').trim()
  const greetingBase = t(greetingKeyForHour(new Date().getHours()))
  const greetingText = greetingName
    ? t('workbench.home.greetingWithName', { greeting: greetingBase, name: greetingName })
    : greetingBase

  const dragOverlayNode = (
    <DragOverlay dropAnimation={null} zIndex={260}>
      {board.activeDragDef ? (
        <HomeWidgetDragPreview def={board.activeDragDef} span={board.activeDragSpan} />
      ) : null}
    </DragOverlay>
  )

  return (
    <DndContext
      sensors={board.dndSensors}
      collisionDetection={homeWidgetCollisionDetection}
      measuring={board.libraryOpen ? DND_MEASURING_EDIT : DND_MEASURING_IDLE}
      onDragStart={board.handleDndStart}
      onDragOver={board.handleDndOver}
      onDragEnd={board.handleDndEnd}
      onDragCancel={board.handleDndCancel}
    >
      <div
        className={`workbench-home${isFullWidth ? ' is-full-width' : ''}${board.libraryOpen ? ' is-library-open is-edit-mode' : ''}${board.activeDrag ? ' is-dnd-active' : ''}${board.resolvedBackdrop.isActive ? ' has-backdrop' : ''}${board.resolvedBackdrop.isImage ? ' has-backdrop-image' : ''}${board.resolvedBackdrop.isActive && board.resolvedBackdrop.mode === 'full' ? ' is-backdrop-full' : ''}`}
        data-testid="workbench-home"
      >
        <HomeBackdropLayer backdrop={board.resolvedBackdrop} />
        <div className="workbench-home-scroll" ref={scrollRef}>
          <div className="workbench-home-inner">
            {/* Fixed Skeleton: Greeting + Unified Search Bar + Customize trigger */}
            <header className="workbench-home-hero" data-testid="workbench-home-skeleton">
              <div className="workbench-home-hero-bar">
                <button
                  type="button"
                  className={`workbench-home-widgets-btn${board.libraryOpen ? ' is-active' : ''}`}
                  aria-expanded={board.libraryOpen}
                  data-testid="workbench-home-widgets-toggle"
                  onClick={board.handleToggleLibrary}
                >
                  {board.libraryOpen ? (
                    <CheckIcon className="size-3.5 shrink-0" />
                  ) : (
                    <AdjustmentsHorizontalIcon className="size-3.5 shrink-0" />
                  )}
                  <span>
                    {board.libraryOpen
                      ? t('workbench.home.widgets.done')
                      : t('workbench.home.widgets.customize')}
                  </span>
                </button>
              </div>
              <h1 className="workbench-home-greeting" data-testid="workbench-home-greeting">
                {greetingText}
              </h1>
              <HomeSearchBar
                sessions={sessions}
                enrichedOffers={homeData.enrichedOffers}
                creatingPage={homeData.creatingPage}
                onNavigate={onNavigate}
                onOpenOffer={homeData.openOffer}
                onCreatePage={homeData.handleCreatePage}
              />
            </header>

            {/* Modular @dnd-kit Sortable Home Widgets Canvas (strictly editable in Edit Mode) */}
            <HomeWidgetCanvas
              visibleIds={board.visibleWidgetIds}
              isLibraryDragActive={board.activeDrag?.origin === 'library'}
            >
              {board.visibleLayoutItems.length ? (
                board.visibleLayoutItems.map((item) => {
                  const def = board.defsById.get(item.id)
                  if (!def) return null
                  const span: HomeWidgetSpan = item.span === 2 ? 2 : 1
                  return (
                    <HomeWidgetSlot
                      key={def.id}
                      def={def}
                      span={span}
                      editMode={board.libraryOpen}
                      isLibraryOver={
                        board.activeDrag?.origin === 'library' && board.libraryOverTargetId === def.id
                      }
                      onToggleSpan={board.handleToggleWidgetSpan}
                      onHide={board.handleHideWidget}
                    >
                      {def.render(board.widgetContext, { span })}
                    </HomeWidgetSlot>
                  )
                })
              ) : (
                <div className="workbench-home-canvas-empty" data-testid="workbench-home-canvas-empty">
                  <p>{t('workbench.home.widgets.emptyCanvas')}</p>
                  <button
                    type="button"
                    className="workbench-home-widgets-btn"
                    onClick={board.handleOpenLibrary}
                  >
                    <PlusIcon className="size-3.5 shrink-0" />
                    <span>{t('workbench.home.widgets.openLibrary')}</span>
                  </button>
                </div>
              )}
            </HomeWidgetCanvas>
          </div>
        </div>

        {board.libraryOpen ? (
          <HomeWidgetLibraryDrawer
            open
            defs={board.allWidgetDefs}
            layout={board.effectiveLayout}
            backdrop={board.backdropConfig}
            onChangeBackdrop={board.handleChangeBackdrop}
            onClose={board.handleCloseLibrary}
            onAddWidget={board.handleAddWidget}
            onRemoveWidget={board.handleHideWidget}
            onResetLayout={board.handleResetLayout}
          />
        ) : null}
      </div>
      {typeof document !== 'undefined' ? createPortal(dragOverlayNode, document.body) : dragOverlayNode}
    </DndContext>
  )
})
