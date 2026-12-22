import { useCallback, useSyncExternalStore } from 'react'
import {
  SlotEvent,
  useOptionalCordisContext,
  type SlotEntry,
  type SlotsService,
} from '@biu/web-slots'
import type {
  HomeWidgetCategory,
  HomeWidgetDefinition,
  HomeWidgetTone,
} from '../home-widgets.ts'

const EMPTY_SLOT_ENTRIES: readonly SlotEntry[] = []

export function useOptionalHomeSlotEntries(): readonly SlotEntry[] {
  const cordis = useOptionalCordisContext() as { slots?: SlotsService } | null
  const slots = cordis?.slots
  const subscribe = useCallback(
    (fn: () => void) => (slots ? slots.subscribe('home-widgets', SlotEvent.Entries, fn) : () => {}),
    [slots],
  )
  const getVersion = useCallback(
    () => (slots ? slots.getVersion('home-widgets') : -1),
    [slots],
  )
  const version = useSyncExternalStore(subscribe, getVersion, getVersion)
  if (!slots || version < 0) return EMPTY_SLOT_ENTRIES
  return typeof slots.snapshot === 'function' ? slots.snapshot('home-widgets') : slots.list('home-widgets')
}

export function slotEntryToHomeWidget(entry: SlotEntry): HomeWidgetDefinition {
  const meta = (entry.props?.() ?? {}) as Record<string, unknown>
  const Component = entry.Component
  const title =
    typeof meta.title === 'string' || typeof meta.title === 'function'
      ? (meta.title as string | (() => string))
      : entry.id
  const description =
    typeof meta.description === 'string' || typeof meta.description === 'function'
      ? (meta.description as string | (() => string))
      : undefined
  const category =
    meta.category === 'workspace' ||
    meta.category === 'activity' ||
    meta.category === 'navigation' ||
    meta.category === 'wellness' ||
    meta.category === 'plugin'
      ? (meta.category as HomeWidgetCategory)
      : 'plugin'
  const tone =
    meta.tone === 'blue' ||
    meta.tone === 'purple' ||
    meta.tone === 'green' ||
    meta.tone === 'orange' ||
    meta.tone === 'pink' ||
    meta.tone === 'red' ||
    meta.tone === 'emphasis'
      ? (meta.tone as HomeWidgetTone)
      : 'emphasis'
  return {
    id: `slot:${entry.id}`,
    title,
    description,
    category,
    tone,
    defaultSpan: meta.defaultSpan === 2 ? 2 : 1,
    resizable: meta.resizable !== false,
    defaultVisible: meta.defaultVisible !== false,
    framed: meta.framed !== false,
    order: entry.order,
    render: (widgetCtx, opts) => (
      <Component
        {...meta}
        widgetCtx={widgetCtx}
        span={opts.span}
        renderSlot={() => null}
      />
    ),
  }
}
