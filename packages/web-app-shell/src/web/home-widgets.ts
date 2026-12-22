import type { ComponentType, ReactNode } from 'react'
import type { Locale } from '@biu/public-i18n'
import { createExternalStore } from '@biu/web-client/external-store'
import { readStorageString, writeStorageString } from '@biu/web-client/client-storage'
import type { SessionHint } from './shell-search.tsx'
import type { WorkbenchTabMeta } from './workbench-stage-pane.tsx'

export type HomeWidgetSpan = 1 | 2
export type HomeWidgetCategory = 'workspace' | 'activity' | 'navigation' | 'wellness' | 'plugin'
export type HomeWidgetTone = 'blue' | 'purple' | 'green' | 'orange' | 'pink' | 'red' | 'emphasis'

export interface HomeWidgetPageSummary {
  id: string
  title: string
  emoji?: string
  updatedAt: number
}

export interface HomeWidgetViewSummary {
  id: string
  title: string
  tablePath: string
  viewId: string
  updatedAt: number
}

export interface HomeWidgetNoticeSummary {
  id: string
  title: string
  read: boolean
  updatedAt: number
}

export interface HomeWidgetOfferSummary {
  item: WorkbenchTabMeta
  path: string
  group: string
  groupTone: 'overview' | 'core' | 'public' | 'system' | 'custom'
  description: string
}

export interface HomeWidgetContext {
  locale: Locale
  leafId: string
  sessions: SessionHint[]
  recentPages: HomeWidgetPageSummary[]
  recentViews: HomeWidgetViewSummary[]
  recentNotices: HomeWidgetNoticeSummary[]
  enrichedOffers: HomeWidgetOfferSummary[]
  creatingPage: boolean
  openCollectionByPath: (path: string, opts?: { newTab?: boolean }) => void
  openOffer: (item: WorkbenchTabMeta, opts?: { newTab?: boolean; split?: 'right' }) => void
  openDirectory: (opts?: { newTab?: boolean }) => void
  createPage: (title?: string) => Promise<void>
}

export interface HomeWidgetDefinition {
  /** Unique stable widget identifier, e.g. 'recently-visited' or 'agent-pond:summary' */
  id: string
  /** Display title shown in the widget header and library */
  title: string | (() => string)
  /** Short description shown in the Widget Library */
  description?: string | (() => string)
  /** Grouping category inside the Widget Library */
  category?: HomeWidgetCategory
  /** Optional icon component */
  icon?: ComponentType<{ className?: string }>
  /** Subtle accent tone for icon badge */
  tone?: HomeWidgetTone
  /** Default grid column span in the 2-column home canvas: 1 (half) or 2 (full) */
  defaultSpan?: HomeWidgetSpan
  /** Whether users may toggle between half-width and full-width (default: true) */
  resizable?: boolean
  /** Whether visible by default on a fresh workspace (default: true) */
  defaultVisible?: boolean
  /** Initial order weight (smaller appears earlier) */
  order?: number
  /**
   * When true (default for externally registered widgets), WorkbenchHome wraps the rendered
   * content in a standard card with title header. Built-in sections that render their own
   * section/card chrome set `framed: false`.
   */
  framed?: boolean
  /** Render the widget content */
  render: (ctx: HomeWidgetContext, opts: { span: HomeWidgetSpan }) => ReactNode
}

export interface HomeWidgetLayoutItem {
  id: string
  span: HomeWidgetSpan
  visible: boolean
}

export const HOME_WIDGET_LAYOUT_STORAGE_KEY = 'biu:home-widget-layout:v1'
export const HOME_CANVAS_DROPPABLE_ID = 'home-canvas-dropzone'
export const HOME_LIBRARY_DRAG_PREFIX = 'library:'

export function parseHomeWidgetDndId(rawId: string): { id: string; origin: 'canvas' | 'library' } | null {
  const value = String(rawId ?? '').trim()
  if (!value || value === HOME_CANVAS_DROPPABLE_ID) return null
  if (value.startsWith(HOME_LIBRARY_DRAG_PREFIX)) {
    const id = value.slice(HOME_LIBRARY_DRAG_PREFIX.length).trim()
    return id ? { id, origin: 'library' } : null
  }
  return { id: value, origin: 'canvas' }
}

const registry = new Map<string, HomeWidgetDefinition>()
let cachedList: HomeWidgetDefinition[] = []

function rebuildList(): HomeWidgetDefinition[] {
  const next = [...registry.values()].sort(
    (a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id),
  )
  cachedList = next
  return next
}

const widgetStore = createExternalStore<HomeWidgetDefinition[]>(() => cachedList)

function notifyRegistry() {
  widgetStore.reset(rebuildList())
}

/**
 * Register a custom Home Widget (usable by built-in modules and third-party/store plugins).
 * Returns a disposer function that unregisters the widget.
 */
export function registerHomeWidget(def: HomeWidgetDefinition): () => void {
  const id = String(def?.id ?? '').trim()
  if (!id || typeof def.render !== 'function') {
    throw new Error('registerHomeWidget requires a non-empty id and render function')
  }
  const normalized: HomeWidgetDefinition = {
    ...def,
    id,
    category: def.category ?? 'plugin',
    defaultSpan: def.defaultSpan === 2 ? 2 : 1,
    resizable: def.resizable !== false,
    defaultVisible: def.defaultVisible !== false,
    framed: def.framed !== false,
    order: typeof def.order === 'number' && Number.isFinite(def.order) ? def.order : 100,
  }
  registry.set(id, normalized)
  notifyRegistry()
  return () => {
    if (registry.get(id) === normalized) {
      registry.delete(id)
      notifyRegistry()
    }
  }
}

export function unregisterHomeWidget(id: string): void {
  if (!registry.delete(id)) return
  notifyRegistry()
}

export function getHomeWidget(id: string): HomeWidgetDefinition | undefined {
  return registry.get(id)
}

export function listHomeWidgets(): HomeWidgetDefinition[] {
  return cachedList
}

export function subscribeHomeWidgets(listener: () => void): () => void {
  return widgetStore.subscribe(listener)
}

export function useRegisteredHomeWidgets(): HomeWidgetDefinition[] {
  return widgetStore.useSnapshot()
}

export function resolveHomeWidgetText(value: string | (() => string) | undefined): string {
  if (!value) return ''
  return typeof value === 'function' ? value() : value
}

export function buildDefaultHomeWidgetLayout(
  defs: readonly HomeWidgetDefinition[],
): HomeWidgetLayoutItem[] {
  return [...defs]
    .sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id))
    .map((def) => ({
      id: def.id,
      span: def.defaultSpan === 2 ? 2 : 1,
      visible: def.defaultVisible !== false,
    }))
}

export function normalizeStoredHomeWidgetLayout(raw: unknown): HomeWidgetLayoutItem[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: HomeWidgetLayoutItem[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const id = String(rec.id ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      span: rec.span === 2 ? 2 : 1,
      visible: rec.visible !== false,
    })
  }
  return out
}

export function reconcileHomeWidgetLayout(
  defs: readonly HomeWidgetDefinition[],
  saved: readonly HomeWidgetLayoutItem[],
): HomeWidgetLayoutItem[] {
  const byId = new Map<string, HomeWidgetDefinition>()
  for (const def of defs) byId.set(def.id, def)

  const out: HomeWidgetLayoutItem[] = []
  const placed = new Set<string>()

  for (const item of saved) {
    const def = byId.get(item.id)
    if (!def || placed.has(item.id)) continue
    placed.add(item.id)
    out.push({
      id: item.id,
      span: def.resizable === false ? (def.defaultSpan === 2 ? 2 : 1) : item.span === 2 ? 2 : 1,
      visible: item.visible,
    })
  }

  const missing = [...defs]
    .filter((def) => !placed.has(def.id))
    .sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id))

  for (const def of missing) {
    const entry: HomeWidgetLayoutItem = {
      id: def.id,
      span: def.defaultSpan === 2 ? 2 : 1,
      visible: def.defaultVisible !== false,
    }
    if (def.id === 'recent-visits') {
      const anchorIdx = out.findIndex((item) => item.id === 'recently-visited')
      if (anchorIdx !== -1) {
        out.splice(anchorIdx, 0, entry)
        continue
      }
      out.unshift(entry)
      continue
    }
    out.push(entry)
  }

  return out
}

export function loadHomeWidgetLayout(defs: readonly HomeWidgetDefinition[]): HomeWidgetLayoutItem[] {
  let parsed: HomeWidgetLayoutItem[] = []
  try {
    const raw = readStorageString(HOME_WIDGET_LAYOUT_STORAGE_KEY, { area: 'local', scope: 'workspace' })
    if (raw) parsed = normalizeStoredHomeWidgetLayout(JSON.parse(raw))
  } catch {
    parsed = []
  }
  return parsed.length ? reconcileHomeWidgetLayout(defs, parsed) : buildDefaultHomeWidgetLayout(defs)
}

export function saveHomeWidgetLayout(layout: readonly HomeWidgetLayoutItem[]): void {
  try {
    writeStorageString(HOME_WIDGET_LAYOUT_STORAGE_KEY, JSON.stringify(layout), {
      area: 'local',
      scope: 'workspace',
    })
  } catch {
    /* ignore storage failures */
  }
}

/**
 * Whether the user has explicitly placed widget `id` on their Home canvas (saved layout, visible).
 * Used by opt-in widgets (e.g. reminders) to stay silent once hidden from Home.
 */
export function isHomeWidgetVisibleInSavedLayout(id: string): boolean {
  try {
    const raw = readStorageString(HOME_WIDGET_LAYOUT_STORAGE_KEY, { area: 'local', scope: 'workspace' })
    if (!raw) return false
    return normalizeStoredHomeWidgetLayout(JSON.parse(raw)).some((item) => item.id === id && item.visible)
  } catch {
    return false
  }
}

export function moveHomeWidgetInLayout(
  layout: readonly HomeWidgetLayoutItem[],
  activeId: string,
  overId: string,
): HomeWidgetLayoutItem[] {
  if (!activeId || !overId || activeId === overId) return [...layout]
  const oldIndex = layout.findIndex((item) => item.id === activeId)
  const newIndex = layout.findIndex((item) => item.id === overId)
  if (oldIndex === -1 || newIndex === -1) return [...layout]
  const next = [...layout]
  const [moved] = next.splice(oldIndex, 1)
  if (!moved) return [...layout]
  next.splice(newIndex, 0, moved)
  return next
}

export function reorderHomeWidgetLayout(
  layout: readonly HomeWidgetLayoutItem[],
  sourceId: string,
  targetId: string,
  position: 'before' | 'after' = 'before',
): HomeWidgetLayoutItem[] {
  if (!sourceId || !targetId || sourceId === targetId) return [...layout]
  const srcIdx = layout.findIndex((item) => item.id === sourceId)
  const dstIdx = layout.findIndex((item) => item.id === targetId)
  if (srcIdx === -1 || dstIdx === -1) return [...layout]

  const next = [...layout]
  const [moved] = next.splice(srcIdx, 1)
  if (!moved) return [...layout]
  const adjustedTarget = next.findIndex((item) => item.id === targetId)
  if (adjustedTarget === -1) {
    next.push(moved)
    return next
  }
  const insertAt = position === 'after' ? adjustedTarget + 1 : adjustedTarget
  next.splice(insertAt, 0, moved)
  return next
}

export function addHomeWidgetToLayout(
  layout: readonly HomeWidgetLayoutItem[],
  defs: readonly HomeWidgetDefinition[],
  widgetId: string,
  targetId?: string,
  position: 'before' | 'after' = 'before',
): HomeWidgetLayoutItem[] {
  const def = defs.find((item) => item.id === widgetId)
  if (!def) return [...layout]

  const existing = layout.find((item) => item.id === widgetId)
  const entry: HomeWidgetLayoutItem = existing
    ? { ...existing, visible: true }
    : { id: def.id, span: def.defaultSpan === 2 ? 2 : 1, visible: true }

  const without = layout.filter((item) => item.id !== widgetId)
  if (targetId && targetId !== widgetId) {
    const idx = without.findIndex((item) => item.id === targetId)
    if (idx !== -1) {
      const insertAt = position === 'after' ? idx + 1 : idx
      without.splice(insertAt, 0, entry)
      return without
    }
  }
  without.push(entry)
  return without
}

export function setHomeWidgetVisible(
  layout: readonly HomeWidgetLayoutItem[],
  id: string,
  visible: boolean,
): HomeWidgetLayoutItem[] {
  return layout.map((item) => (item.id === id ? { ...item, visible } : item))
}

export function toggleHomeWidgetSpan(
  layout: readonly HomeWidgetLayoutItem[],
  defs: readonly HomeWidgetDefinition[],
  id: string,
): HomeWidgetLayoutItem[] {
  const def = defs.find((item) => item.id === id)
  if (def && def.resizable === false) return [...layout]
  return layout.map((item) => (item.id === id ? { ...item, span: item.span === 2 ? 1 : 2 } : item))
}

export interface HomeWidgetDragPayload {
  id: string
  origin: 'canvas' | 'library'
}
