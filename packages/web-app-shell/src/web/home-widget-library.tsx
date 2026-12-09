import { useEffect, useState, type DragEvent, type ReactNode } from 'react'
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
  HOME_WIDGET_DND_MIME,
  decodeHomeWidgetDragPayload,
  encodeHomeWidgetDragPayload,
  resolveHomeWidgetText,
  type HomeWidgetCategory,
  type HomeWidgetDefinition,
  type HomeWidgetDragPayload,
  type HomeWidgetLayoutItem,
  type HomeWidgetSpan,
} from './home-widgets.ts'

function readDragPayload(
  event: DragEvent,
  fallback: HomeWidgetDragPayload | null,
): HomeWidgetDragPayload | null {
  const raw =
    event.dataTransfer?.getData(HOME_WIDGET_DND_MIME) ||
    event.dataTransfer?.getData('text/plain') ||
    ''
  return decodeHomeWidgetDragPayload(raw) ?? fallback
}

function writeDragPayload(event: DragEvent, payload: HomeWidgetDragPayload): void {
  const encoded = encodeHomeWidgetDragPayload(payload)
  if (!event.dataTransfer) return
  event.dataTransfer.effectAllowed = payload.origin === 'library' ? 'copyMove' : 'move'
  event.dataTransfer.setData(HOME_WIDGET_DND_MIME, encoded)
  event.dataTransfer.setData('text/plain', encoded)
}

export function HomeWidgetSlot({
  def,
  span,
  isDragging,
  dropSide,
  activeDrag,
  onDragStartWidget,
  onDragEndWidget,
  onDragOverWidget,
  onDragLeaveWidget,
  onDropOnWidget,
  onToggleSpan,
  onHide,
  children,
}: {
  def: HomeWidgetDefinition
  span: HomeWidgetSpan
  isDragging: boolean
  dropSide: 'before' | 'after' | null
  activeDrag: HomeWidgetDragPayload | null
  onDragStartWidget: (payload: HomeWidgetDragPayload) => void
  onDragEndWidget: () => void
  onDragOverWidget: (targetId: string, side: 'before' | 'after') => void
  onDragLeaveWidget: (targetId: string) => void
  onDropOnWidget: (payload: HomeWidgetDragPayload, targetId: string, side: 'before' | 'after') => void
  onToggleSpan: (id: string) => void
  onHide: (id: string) => void
  children: ReactNode
}) {
  const { t } = useI18n('shell')
  const title = resolveHomeWidgetText(def.title) || def.id
  const Icon = def.icon ?? Squares2X2Icon
  const resizable = def.resizable !== false

  const resolveDropSide = (event: DragEvent<HTMLDivElement>): 'before' | 'after' => {
    const rect = event.currentTarget.getBoundingClientRect()
    if (!rect.width && !rect.height) return 'before'
    if (span === 2) {
      return event.clientY >= rect.top + rect.height / 2 ? 'after' : 'before'
    }
    return event.clientX >= rect.left + rect.width / 2 ? 'after' : 'before'
  }

  return (
    <div
      className={`workbench-home-widget-slot is-span-${span}${isDragging ? ' is-dragging' : ''}${dropSide === 'before' ? ' is-drop-before' : ''}${dropSide === 'after' ? ' is-drop-after' : ''}`}
      data-testid={`workbench-home-widget-slot-${def.id}`}
      data-widget-id={def.id}
      data-widget-span={span}
      draggable
      onDragStart={(event) => {
        const target = event.target as HTMLElement | null
        if (target?.closest('input, textarea, [contenteditable="true"]')) {
          event.preventDefault()
          return
        }
        const payload: HomeWidgetDragPayload = { id: def.id, origin: 'canvas' }
        writeDragPayload(event, payload)
        onDragStartWidget(payload)
      }}
      onDragEnd={() => onDragEndWidget()}
      onDragOver={(event) => {
        if (activeDrag?.id === def.id) return
        event.preventDefault()
        if (event.dataTransfer) {
          event.dataTransfer.dropEffect = activeDrag?.origin === 'library' ? 'copy' : 'move'
        }
        onDragOverWidget(def.id, resolveDropSide(event))
      }}
      onDragLeave={(event) => {
        const related = event.relatedTarget as Node | null
        if (related && event.currentTarget.contains(related)) return
        onDragLeaveWidget(def.id)
      }}
      onDrop={(event) => {
        event.preventDefault()
        event.stopPropagation()
        const payload = readDragPayload(event, activeDrag)
        if (!payload || payload.id === def.id) {
          onDragEndWidget()
          return
        }
        onDropOnWidget(payload, def.id, resolveDropSide(event))
      }}
    >
      <div
        className="workbench-home-widget-chrome"
        data-testid={`workbench-home-widget-chrome-${def.id}`}
      >
        <span
          className="workbench-home-widget-grip"
          title={t('workbench.home.widgets.dragHint')}
          aria-hidden
        >
          <Bars2Icon className="size-3.5 shrink-0" />
        </span>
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
  onDragStartWidget,
  onDragEndWidget,
}: {
  open: boolean
  defs: readonly HomeWidgetDefinition[]
  layout: readonly HomeWidgetLayoutItem[]
  onClose: () => void
  onAddWidget: (id: string) => void
  onRemoveWidget: (id: string) => void
  onResetLayout: () => void
  onDragStartWidget: (payload: HomeWidgetDragPayload) => void
  onDragEndWidget: () => void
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
        {filtered.map((def) => {
          const added = visibleIds.has(def.id)
          const title = resolveHomeWidgetText(def.title) || def.id
          const description = resolveHomeWidgetText(def.description)
          const Icon = def.icon ?? Squares2X2Icon
          const toneClass = def.tone ? ` is-tone-${def.tone}` : ''
          return (
            <div
              key={def.id}
              className={`workbench-home-library-item${added ? ' is-added' : ''}`}
              data-testid={`workbench-home-library-item-${def.id}`}
              draggable
              onDragStart={(event) => {
                const payload: HomeWidgetDragPayload = { id: def.id, origin: 'library' }
                writeDragPayload(event, payload)
                onDragStartWidget(payload)
              }}
              onDragEnd={() => onDragEndWidget()}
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
                onClick={() => (added ? onRemoveWidget(def.id) : onAddWidget(def.id))}
              >
                {added ? <CheckIcon className="size-3.5 shrink-0" /> : <PlusIcon className="size-3.5 shrink-0" />}
                <span>{added ? t('workbench.home.widgets.added') : t('workbench.home.widgets.add')}</span>
              </button>
            </div>
          )
        })}
      </div>
    </aside>
  )
}
