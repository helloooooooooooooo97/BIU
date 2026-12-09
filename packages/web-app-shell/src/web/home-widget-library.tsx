import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import {
  PointerSensor,
  closestCenter,
  pointerWithin,
  rectIntersection,
  useDraggable,
  useDroppable,
  type CollisionDetection,
  type PointerSensorOptions,
} from '@dnd-kit/core'
import { SortableContext, rectSortingStrategy, useSortable } from '@dnd-kit/sortable'
import { CSS as DndCSS } from '@dnd-kit/utilities'
import { useI18n } from '@biu/public-i18n/react'
import {
  ArrowPathIcon,
  ArrowsPointingInIcon,
  ArrowsPointingOutIcon,
  Bars2Icon,
  CheckIcon,
  PlusIcon,
  Squares2X2Icon,
  XMarkIcon,
} from '@heroicons/react/16/solid'
import {
  HOME_CANVAS_DROPPABLE_ID,
  HOME_LIBRARY_DRAG_PREFIX,
  resolveHomeWidgetText,
  type HomeWidgetCategory,
  type HomeWidgetDefinition,
  type HomeWidgetLayoutItem,
  type HomeWidgetSpan,
} from './home-widgets.ts'

const INTERACTIVE_DRAG_IGNORE =
  'input, textarea, select, [contenteditable="true"], a, button:not([data-widget-drag-handle]), [role="button"], .workbench-home-recent-rail'

function isIgnoredDragTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target.closest('[data-widget-drag-handle]')) return false
  return Boolean(target.closest(INTERACTIVE_DRAG_IGNORE))
}

/**
 * PointerSensor that allows dragging from widget handles or empty header surfaces
 * while never hijacking clicks, buttons, inputs, or horizontal scroll rails.
 */
export class HomeWidgetPointerSensor extends PointerSensor {
  static activators = [
    {
      eventName: 'onPointerDown' as const,
      handler: ({ nativeEvent: event }: { nativeEvent: PointerEvent }, { onActivation }: PointerSensorOptions) => {
        if (!event.isPrimary || event.button !== 0) return false
        if (isIgnoredDragTarget(event.target)) return false
        onActivation?.({ event })
        return true
      },
    },
  ]
}

/**
 * Stable zero-jitter collision detection:
 * - Library drags: check pointerWithin first (then rectIntersection) so dropping onto
 *   either a specific widget or the empty canvas dropzone is exact and predictable.
 * - Canvas sorting: use closestCenter strictly across canvas widget slots, ignoring
 *   the outer canvas dropzone so crossing gaps never flickers.
 */
export const homeWidgetCollisionDetection: CollisionDetection = (args) => {
  const activeId = String(args.active.id)
  if (activeId.startsWith(HOME_LIBRARY_DRAG_PREFIX)) {
    const inside = pointerWithin(args)
    if (inside.length) {
      const widgetHit = inside.find((item) => String(item.id) !== HOME_CANVAS_DROPPABLE_ID)
      return widgetHit ? [widgetHit] : inside
    }
    const intersected = rectIntersection(args)
    const widgetHit = intersected.find((item) => String(item.id) !== HOME_CANVAS_DROPPABLE_ID)
    return widgetHit ? [widgetHit] : intersected
  }
  const widgetContainers = args.droppableContainers.filter(
    (container) => String(container.id) !== HOME_CANVAS_DROPPABLE_ID,
  )
  return closestCenter({ ...args, droppableContainers: widgetContainers })
}

export function HomeWidgetCanvas({
  visibleIds,
  isLibraryDragActive,
  children,
}: {
  visibleIds: string[]
  isLibraryDragActive: boolean
  children: ReactNode
}) {
  const { t } = useI18n('shell')
  const { setNodeRef, isOver } = useDroppable({ id: HOME_CANVAS_DROPPABLE_ID })

  return (
    <SortableContext items={visibleIds} strategy={rectSortingStrategy}>
      <div
        ref={setNodeRef}
        className={`workbench-home-canvas${isLibraryDragActive && isOver ? ' is-drop-active' : ''}`}
        data-testid="workbench-home-canvas"
        aria-label={t('workbench.home.widgets.canvasAria')}
      >
        {children}
      </div>
    </SortableContext>
  )
}

export function HomeWidgetSlot({
  def,
  span,
  isLibraryOver,
  onToggleSpan,
  onHide,
  children,
}: {
  def: HomeWidgetDefinition
  span: HomeWidgetSpan
  isLibraryOver: boolean
  onToggleSpan: (id: string) => void
  onHide: (id: string) => void
  children: ReactNode
}) {
  const { t } = useI18n('shell')
  const title = resolveHomeWidgetText(def.title) || def.id
  const Icon = def.icon ?? Squares2X2Icon
  const resizable = def.resizable !== false

  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: def.id,
    data: { origin: 'canvas', widgetId: def.id },
  })

  // Use Translate (never scaleX/scaleY) so mixed 1-col and 2-col widgets never stretch or oscillate.
  const style: CSSProperties = {
    transform: DndCSS.Translate.toString(transform),
    transition: transition ?? undefined,
  }

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`workbench-home-widget-slot is-span-${span}${isDragging ? ' is-dragging' : ''}${isLibraryOver ? ' is-library-target' : ''}`}
      data-testid={`workbench-home-widget-slot-${def.id}`}
      data-widget-id={def.id}
      data-widget-span={span}
      {...listeners}
    >
      <div
        className="workbench-home-widget-chrome"
        data-testid={`workbench-home-widget-chrome-${def.id}`}
      >
        <button
          type="button"
          className="workbench-home-widget-grip"
          data-widget-drag-handle=""
          data-testid={`workbench-home-widget-grip-${def.id}`}
          title={t('workbench.home.widgets.dragHint')}
          aria-label={`${title} · ${t('workbench.home.widgets.dragHint')}`}
          {...attributes}
          {...listeners}
        >
          <Bars2Icon className="size-3.5 shrink-0" />
        </button>
        {resizable ? (
          <button
            type="button"
            className="workbench-home-widget-chrome-btn"
            title={span === 2 ? t('workbench.home.widgets.halfWidth') : t('workbench.home.widgets.fullWidth')}
            aria-label={
              span === 2
                ? t('workbench.home.widgets.halfWidthAria', { title })
                : t('workbench.home.widgets.fullWidthAria', { title })
            }
            data-testid={`workbench-home-widget-resize-${def.id}`}
            onClick={(event) => {
              event.stopPropagation()
              onToggleSpan(def.id)
            }}
          >
            {span === 2 ? (
              <ArrowsPointingInIcon className="size-3 shrink-0" />
            ) : (
              <ArrowsPointingOutIcon className="size-3 shrink-0" />
            )}
          </button>
        ) : null}
        <button
          type="button"
          className="workbench-home-widget-chrome-btn"
          title={t('workbench.home.widgets.hide')}
          aria-label={t('workbench.home.widgets.hideAria', { title })}
          data-testid={`workbench-home-widget-hide-${def.id}`}
          onClick={(event) => {
            event.stopPropagation()
            onHide(def.id)
          }}
        >
          <XMarkIcon className="size-3.5 shrink-0" />
        </button>
      </div>

      {def.framed !== false ? (
        <section className="workbench-home-widget" aria-label={title}>
          <div className="workbench-home-widget-head">
            <span className="workbench-home-section-label">
              <Icon className="size-3.5 shrink-0" />
              <span>{title}</span>
            </span>
          </div>
          <div className="workbench-home-widget-custom-body">{children}</div>
        </section>
      ) : (
        children
      )}
    </div>
  )
}

export function HomeWidgetDragPreview({
  def,
  span,
}: {
  def: HomeWidgetDefinition
  span: HomeWidgetSpan
}) {
  const { t } = useI18n('shell')
  const title = resolveHomeWidgetText(def.title) || def.id
  const description = resolveHomeWidgetText(def.description)
  const Icon = def.icon ?? Squares2X2Icon
  const toneClass = def.tone ? ` is-tone-${def.tone}` : ''

  return (
    <div
      className={`workbench-home-drag-preview is-span-${span}`}
      data-testid="workbench-home-drag-preview"
    >
      <span className={`workbench-home-library-icon${toneClass}`} aria-hidden>
        <Icon className="size-4 shrink-0" />
      </span>
      <div className="workbench-home-drag-preview-copy">
        <span className="workbench-home-drag-preview-title">{title}</span>
        {description ? <span className="workbench-home-drag-preview-desc">{description}</span> : null}
      </div>
      <span className="workbench-home-drag-preview-badge">
        {span === 2 ? t('workbench.home.widgets.fullWidth') : t('workbench.home.widgets.halfWidth')}
      </span>
    </div>
  )
}

function HomeWidgetLibraryItem({
  def,
  added,
  onAddWidget,
  onRemoveWidget,
}: {
  def: HomeWidgetDefinition
  added: boolean
  onAddWidget: (id: string) => void
  onRemoveWidget: (id: string) => void
}) {
  const { t } = useI18n('shell')
  const title = resolveHomeWidgetText(def.title) || def.id
  const description = resolveHomeWidgetText(def.description)
  const Icon = def.icon ?? Squares2X2Icon
  const toneClass = def.tone ? ` is-tone-${def.tone}` : ''

  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `${HOME_LIBRARY_DRAG_PREFIX}${def.id}`,
    data: { origin: 'library', widgetId: def.id },
  })

  return (
    <div
      ref={setNodeRef}
      className={`workbench-home-library-item${added ? ' is-added' : ''}${isDragging ? ' is-dragging' : ''}`}
      data-testid={`workbench-home-library-item-${def.id}`}
      {...attributes}
      {...listeners}
    >
      <span className={`workbench-home-library-icon${toneClass}`} aria-hidden>
        <Icon className="size-4 shrink-0" />
      </span>
      <div className="workbench-home-library-copy">
        <span className="workbench-home-library-name">{title}</span>
        {description ? <span className="workbench-home-library-desc">{description}</span> : null}
      </div>
      <button
        type="button"
        className={`workbench-home-library-toggle${added ? ' is-added' : ''}`}
        data-testid={`workbench-home-library-toggle-${def.id}`}
        aria-label={
          added
            ? t('workbench.home.widgets.hideAria', { title })
            : t('workbench.home.widgets.addAria', { title })
        }
        onClick={(event) => {
          event.stopPropagation()
          if (added) onRemoveWidget(def.id)
          else onAddWidget(def.id)
        }}
      >
        {added ? <CheckIcon className="size-3.5 shrink-0" /> : <PlusIcon className="size-3.5 shrink-0" />}
        <span>{added ? t('workbench.home.widgets.added') : t('workbench.home.widgets.add')}</span>
      </button>
    </div>
  )
}

const CATEGORY_TABS: Array<{ id: 'all' | HomeWidgetCategory; labelKey: string }> = [
  { id: 'all', labelKey: 'workbench.home.widgets.catAll' },
  { id: 'workspace', labelKey: 'workbench.home.widgets.catWorkspace' },
  { id: 'activity', labelKey: 'workbench.home.widgets.catActivity' },
  { id: 'navigation', labelKey: 'workbench.home.widgets.catNavigation' },
  { id: 'plugin', labelKey: 'workbench.home.widgets.catPlugin' },
]

export function HomeWidgetLibraryDrawer({
  open,
  defs,
  layout,
  onClose,
  onAddWidget,
  onRemoveWidget,
  onResetLayout,
}: {
  open: boolean
  defs: readonly HomeWidgetDefinition[]
  layout: readonly HomeWidgetLayoutItem[]
  onClose: () => void
  onAddWidget: (id: string) => void
  onRemoveWidget: (id: string) => void
  onResetLayout: () => void
}) {
  const { t } = useI18n('shell')
  const [category, setCategory] = useState<'all' | HomeWidgetCategory>('all')

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  if (!open) return null

  const visibleIds = new Set(layout.filter((item) => item.visible).map((item) => item.id))
  const pluginCount = defs.filter((def) => def.category === 'plugin').length
  const visibleTabs = CATEGORY_TABS.filter((tab) => tab.id !== 'plugin' || pluginCount > 0)
  const filtered = defs.filter((def) => category === 'all' || (def.category ?? 'plugin') === category)

  return (
    <aside
      className="workbench-home-library"
      role="region"
      aria-label={t('workbench.home.widgets.libraryTitle')}
      data-testid="workbench-home-widget-library"
    >
      <div className="workbench-home-library-head">
        <div className="workbench-home-library-title-wrap">
          <span className="workbench-home-library-title">
            <Squares2X2Icon className="size-3.5 shrink-0" />
            <span>{t('workbench.home.widgets.libraryTitle')}</span>
          </span>
          <p className="workbench-home-library-sub">{t('workbench.home.widgets.librarySubtitle')}</p>
        </div>
        <div className="workbench-home-library-head-actions">
          <button
            type="button"
            className="workbench-home-subtle-btn"
            title={t('workbench.home.widgets.reset')}
            data-testid="workbench-home-widget-reset"
            onClick={onResetLayout}
          >
            <ArrowPathIcon className="size-3.5 shrink-0" />
            <span>{t('workbench.home.widgets.reset')}</span>
          </button>
          <button
            type="button"
            className="workbench-home-library-close"
            aria-label={t('workbench.home.widgets.closeLibrary')}
            data-testid="workbench-home-widget-library-close"
            onClick={onClose}
          >
            <XMarkIcon className="size-4 shrink-0" />
          </button>
        </div>
      </div>

      <div className="workbench-home-library-tabs" role="tablist">
        {visibleTabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={category === tab.id}
            className={`workbench-home-scope-tab${category === tab.id ? ' is-active' : ''}`}
            onClick={() => setCategory(tab.id)}
          >
            {t(tab.labelKey)}
          </button>
        ))}
      </div>

      <div className="workbench-home-library-list">
        {filtered.map((def) => (
          <HomeWidgetLibraryItem
            key={def.id}
            def={def}
            added={visibleIds.has(def.id)}
            onAddWidget={onAddWidget}
            onRemoveWidget={onRemoveWidget}
          />
        ))}
      </div>
    </aside>
  )
}
