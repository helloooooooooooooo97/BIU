import { createContext, useContext, type ReactNode } from 'react'
import { createExternalStore } from '@biu/web-client/external-store'
import type { CollectionSchema, CollectionSchemaPack, DbRecord } from '@biu/type-file-system'
import {
  DEFAULT_RECORD_LAYOUT_ID,
  DEFAULT_RECORD_PROP_VIEW_ID,
  HIDDEN_CONTENT_VIEW_ID,
  SOURCE_RECORD_PROP_VIEW_ID,
  createRecordViewId,
  defaultContentSandboxSource,
  defaultPropSandboxSource,
  defaultRecordLayout,
  parseRecordLayoutInherit,
  parseRecordSandboxes,
  uniqueViewName,
  type RecordLayoutView,
  type RecordSandboxView,
} from '@biu/type-file-system/record-views'
import { VIEWS_COLLECTION_PATH, normalizeCollectionPath } from '../paths.ts'
import { encodeListFilter, matchListFilterRecord, resolveViewFilterTree } from '../query-logic.ts'
import { canEditSavedView, type SavedView } from '../shared/saved-view.ts'
import { BoundedMap } from './bounded-map.ts'
import { fsT } from './locales/index.ts'
import { putRecordViewFile, readRecordViewFile } from './record-sandboxes.ts'
import { setRecordInheritExternalView, useActiveRecordLayout, useRecordLayouts } from './record-layouts.ts'
import { hasRecordViewCatalog, useRecordViewCatalog } from './record-view-catalog.ts'
import { registerWorkspaceCache } from './workspace-client-store.ts'

export type ExternalDetailViewContextValue = {
  collectionPath: string
  viewId: string
  viewName: string
  /** `/views/<tableId>::<viewId>` */
  ownerPath: string
  /** `<tableId>::<viewId>` */
  ownerRecordId: string
  canEdit: boolean
  locked?: boolean
  detailViews: RecordSandboxView[]
  detailPropViews: RecordSandboxView[]
  detailLayouts: RecordLayoutView[]
  defaultDetailLayoutId: string
  patchView?: (patch: Partial<SavedView>) => void
}

export type DetailSessionOverride = {
  layoutId?: string
  propViewId?: string
  contentViewId?: string
}

const ExternalDetailViewContext = createContext<ExternalDetailViewContextValue | null>(null)

export function ExternalDetailViewProvider({
  value,
  children,
}: {
  value: ExternalDetailViewContextValue | null
  children: ReactNode
}) {
  return <ExternalDetailViewContext.Provider value={value}>{children}</ExternalDetailViewContext.Provider>
}

export function useExternalDetailView(): ExternalDetailViewContextValue | null {
  return useContext(ExternalDetailViewContext)
}

export function viewOwnerRecordId(collectionPath: string, viewId: string): string {
  const table = normalizeCollectionPath(collectionPath).replace(/^\/+/, '')
  const id = String(viewId ?? '').trim()
  return table && id ? `${table}::${id}` : ''
}

/**
 * 校验完整记录是否满足外部视图的筛选条件；视图无筛选或记录未加载完整时放行。
 */
export function recordMatchesExternalView(
  record: DbRecord | null | undefined,
  activeView: SavedView | undefined,
  schema?: CollectionSchema,
  tagCatalog: CollectionSchemaPack[] = [],
): boolean {
  if (!record || !activeView) return true
  const filter = encodeListFilter(activeView.filters ?? {}, resolveViewFilterTree(activeView))
  if (!Object.keys(filter).length) return true
  return matchListFilterRecord(record, filter, schema, tagCatalog)
}

export function buildExternalDetailViewContext(
  collectionPath: string,
  activeView: SavedView | undefined,
  patchView?: (patch: Partial<SavedView>) => void,
): ExternalDetailViewContextValue | null {
  const path = normalizeCollectionPath(collectionPath)
  if (!path || !activeView || activeView.ephemeral || !activeView.id) return null
  const ownerRecordId = viewOwnerRecordId(path, activeView.id)
  if (!ownerRecordId) return null
  const ownerPath = `${VIEWS_COLLECTION_PATH}/${ownerRecordId}`
  const detailViews = (activeView.detailViews ?? []).map((item) => ({
    ...item,
    source: 'view' as const,
    ownerPath,
  }))
  const detailPropViews = (activeView.detailPropViews ?? []).map((item) => ({
    ...item,
    source: 'view' as const,
    ownerPath,
  }))
  const detailLayouts = (activeView.detailLayouts ?? []).map((item) => ({
    ...item,
    source: 'view' as const,
  }))
  return {
    collectionPath: path,
    viewId: activeView.id,
    viewName: activeView.name || activeView.id,
    ownerPath,
    ownerRecordId,
    canEdit: canEditSavedView(activeView),
    locked: Boolean(activeView.locked),
    detailViews,
    detailPropViews,
    detailLayouts,
    defaultDetailLayoutId: String(activeView.defaultDetailLayoutId ?? '').trim(),
    patchView,
  }
}

const sessionOverrides = new BoundedMap<string, DetailSessionOverride>(200)
const sessionTick = createExternalStore(0)

registerWorkspaceCache('detail-session-overrides', () => {
  if (sessionOverrides.size === 0) return
  sessionOverrides.clear()
  sessionTick.set((v) => v + 1)
})

function sessionKey(viewId: string, collectionPath: string, recordId: string) {
  return `${String(viewId ?? '').trim()}\0${normalizeCollectionPath(collectionPath)}\0${String(recordId ?? '').trim()}`
}

export function getDetailSessionOverride(
  viewId: string,
  collectionPath: string,
  recordId: string,
): DetailSessionOverride | undefined {
  if (!viewId || !collectionPath || !recordId) return undefined
  return sessionOverrides.get(sessionKey(viewId, collectionPath, recordId))
}

export function setDetailSessionOverride(
  viewId: string,
  collectionPath: string,
  recordId: string,
  patch: DetailSessionOverride,
) {
  if (!viewId || !collectionPath || !recordId) return
  const key = sessionKey(viewId, collectionPath, recordId)
  const prev = sessionOverrides.get(key) ?? {}
  sessionOverrides.set(key, { ...prev, ...patch })
  sessionTick.set((v) => v + 1)
}

export function clearDetailSessionOverride(viewId: string, collectionPath: string, recordId: string) {
  if (!viewId || !collectionPath || !recordId) return
  const key = sessionKey(viewId, collectionPath, recordId)
  if (!sessionOverrides.has(key)) return
  sessionOverrides.delete(key)
  sessionTick.set((v) => v + 1)
}

export function resetDetailSessionOverrides() {
  sessionOverrides.clear()
  sessionTick.set((v) => v + 1)
}

function mergeSandboxes(primary: RecordSandboxView[], secondary: RecordSandboxView[]): RecordSandboxView[] {
  const seen = new Set<string>()
  const out: RecordSandboxView[] = []
  for (const item of [...primary, ...secondary]) {
    if (!item.id || seen.has(item.id)) continue
    seen.add(item.id)
    out.push(item)
  }
  return out
}

export type EffectiveRecordDetailViews = {
  externalView: ExternalDetailViewContextValue | null
  inheritExternalView: boolean
  isInheriting: boolean
  layouts: RecordLayoutView[]
  activeLayout: RecordLayoutView
  propViews: RecordSandboxView[]
  contentViews: RecordSandboxView[]
  propViewId: string
  contentViewId: string
}

export function resolveEffectiveRecordDetailViews(params: {
  recordLayouts: RecordLayoutView[]
  recordActiveLayout: RecordLayoutView
  recordPropViews: RecordSandboxView[]
  recordContentViews: RecordSandboxView[]
  recordPropViewId: string
  recordContentViewId: string
  inheritExternalView: boolean
  externalView: ExternalDetailViewContextValue | null
  sessionOverride?: DetailSessionOverride
  fallbackContent?: string
}): EffectiveRecordDetailViews {
  const {
    recordLayouts,
    recordActiveLayout,
    recordPropViews,
    recordContentViews,
    recordPropViewId,
    recordContentViewId,
    inheritExternalView,
    externalView,
    sessionOverride,
    fallbackContent = 'doc',
  } = params

  const isInheriting = Boolean(externalView && inheritExternalView)
  const builtin = recordLayouts.find((item) => item.builtin || item.id === DEFAULT_RECORD_LAYOUT_ID) ?? defaultRecordLayout(fallbackContent)
  const recordCustom = recordLayouts
    .filter((item) => !item.builtin && item.id !== DEFAULT_RECORD_LAYOUT_ID)
    .map((item) => ({ ...item, source: 'record' as const }))

  const viewLayouts = isInheriting && externalView ? externalView.detailLayouts : []
  const viewDefaultLayout = viewLayouts.find((item) => item.id === DEFAULT_RECORD_LAYOUT_ID)
  const effectiveBuiltin: RecordLayoutView =
    isInheriting && externalView
      ? {
          ...builtin,
          propViewId: viewDefaultLayout?.propViewId || DEFAULT_RECORD_PROP_VIEW_ID,
          contentViewId: viewDefaultLayout?.contentViewId || fallbackContent,
          source: 'view',
        }
      : builtin
  const seenLayoutIds = new Set<string>([effectiveBuiltin.id])
  const mergedCustomLayouts: RecordLayoutView[] = []
  for (const item of [...viewLayouts, ...recordCustom]) {
    if (!item.id || seenLayoutIds.has(item.id)) continue
    seenLayoutIds.add(item.id)
    mergedCustomLayouts.push(item)
  }
  const layouts: RecordLayoutView[] = [effectiveBuiltin, ...mergedCustomLayouts]

  let activeLayout: RecordLayoutView = recordActiveLayout
  if (isInheriting && externalView) {
    const manualId = String(sessionOverride?.layoutId ?? '').trim()
    const manualHit = manualId ? layouts.find((item) => item.id === manualId) : undefined
    const inheritedId = externalView.defaultDetailLayoutId
    const inheritedHit = inheritedId ? layouts.find((item) => item.id === inheritedId) : undefined
    if (manualHit) {
      activeLayout = manualHit
    } else if (inheritedHit) {
      activeLayout = inheritedHit
    } else {
      activeLayout = effectiveBuiltin
    }
  } else {
    activeLayout = layouts.find((item) => item.id === recordActiveLayout.id) ?? effectiveBuiltin
  }

  const propViews =
    isInheriting && externalView
      ? activeLayout.source === 'view'
        ? externalView.detailPropViews
        : mergeSandboxes(externalView.detailPropViews, recordPropViews)
      : recordPropViews
  const contentViews =
    isInheriting && externalView
      ? activeLayout.source === 'view'
        ? externalView.detailViews
        : mergeSandboxes(externalView.detailViews, recordContentViews)
      : recordContentViews

  let propViewId: string
  let contentViewId: string
  if (isInheriting && externalView) {
    const hasSessionProp = Boolean(sessionOverride?.propViewId)
    const hasSessionContent = Boolean(sessionOverride?.contentViewId)
    const activeFromView = activeLayout.source === 'view' || Boolean(sessionOverride?.layoutId)
    propViewId = hasSessionProp
      ? sessionOverride!.propViewId!
      : activeFromView
        ? (activeLayout.propViewId || DEFAULT_RECORD_PROP_VIEW_ID)
        : (recordPropViewId || activeLayout.propViewId || DEFAULT_RECORD_PROP_VIEW_ID)
    contentViewId = hasSessionContent
      ? sessionOverride!.contentViewId!
      : activeFromView
        ? (activeLayout.contentViewId || fallbackContent)
        : (recordContentViewId || activeLayout.contentViewId || fallbackContent)
  } else {
    propViewId = recordPropViewId || activeLayout.propViewId || DEFAULT_RECORD_PROP_VIEW_ID
    contentViewId = recordContentViewId || activeLayout.contentViewId || fallbackContent
  }

  return {
    externalView,
    inheritExternalView,
    isInheriting,
    layouts,
    activeLayout,
    propViews,
    contentViews,
    propViewId,
    contentViewId,
  }
}

export function useEffectiveRecordDetailViews(
  collectionPath: string,
  record: { id: string; views?: unknown; propViews?: unknown; layouts?: unknown },
  fallbackContent = 'doc',
): EffectiveRecordDetailViews {
  const path = String(collectionPath ?? '').trim()
  const id = String(record.id ?? '').trim()
  const externalView = useExternalDetailView()
  const recordLayouts = useRecordLayouts(path, id, fallbackContent)
  const recordActiveLayout = useActiveRecordLayout(path, id, fallbackContent)
  const catalog = useRecordViewCatalog(path, id)
  const overrideTick = sessionTick.useSnapshot()
  const sessionOverride =
    overrideTick >= 0 && externalView ? getDetailSessionOverride(externalView.viewId, path, id) : undefined

  const hasCatalog = hasRecordViewCatalog(path, id)
  const recordPropViews = hasCatalog ? catalog.propViews : parseRecordSandboxes(record.propViews)
  const recordContentViews = hasCatalog ? catalog.views : parseRecordSandboxes(record.views)
  const inheritExternalView = hasCatalog
    ? catalog.inheritExternalView !== false
    : record.layouts !== undefined && record.layouts !== null && record.layouts !== ''
      ? parseRecordLayoutInherit(record.layouts)
      : true

  return resolveEffectiveRecordDetailViews({
    recordLayouts,
    recordActiveLayout,
    recordPropViews,
    recordContentViews,
    recordPropViewId: catalog.propViewId.trim(),
    recordContentViewId: catalog.contentViewId.trim(),
    inheritExternalView,
    externalView,
    sessionOverride,
    fallbackContent,
  })
}

export function createViewDetailLayout(opts: {
  activeView: SavedView
  name?: string
  fallbackContent?: string
  patchView: (patch: Partial<SavedView>) => void
}): RecordLayoutView {
  const existingLayouts = opts.activeView.detailLayouts ?? []
  const customLayouts = existingLayouts.filter((item) => item.id !== DEFAULT_RECORD_LAYOUT_ID)
  const id = createRecordViewId()
  const baseName = opts.name?.trim() || fsT('view.detailTemplate.defaultLayoutName')
  const name = uniqueViewName(baseName, customLayouts.map((item) => item.name))
  const fallbackContent = opts.fallbackContent ?? 'doc'
  const layout: RecordLayoutView = {
    id,
    name,
    contentViewId: fallbackContent,
    propViewId: DEFAULT_RECORD_PROP_VIEW_ID,
    sort: fallbackContent === 'chat' ? 'time-asc' : 'doc',
    filterKinds: [],
  }
  opts.patchView({
    detailLayouts: [...existingLayouts, layout],
    defaultDetailLayoutId: layout.id,
  })
  return layout
}

export function patchViewDetailLayout(
  activeView: SavedView,
  layoutId: string,
  patch: { propViewId?: string; contentViewId?: string },
  patchView: (patch: Partial<SavedView>) => void,
  fallbackContent = 'doc',
) {
  const layouts = activeView.detailLayouts ?? []
  const target = layouts.find((item) => item.id === layoutId)
  if (!target) {
    if (layoutId !== DEFAULT_RECORD_LAYOUT_ID) return
    const nextPropViewId = patch.propViewId ?? DEFAULT_RECORD_PROP_VIEW_ID
    const nextContentViewId = patch.contentViewId ?? fallbackContent
    if (nextPropViewId === DEFAULT_RECORD_PROP_VIEW_ID && nextContentViewId === fallbackContent) return
    const defaultLayout: RecordLayoutView = {
      id: DEFAULT_RECORD_LAYOUT_ID,
      name: fsT('view.defaultName'),
      propViewId: nextPropViewId,
      contentViewId: nextContentViewId,
      sort: fallbackContent === 'chat' ? 'time-asc' : 'doc',
      filterKinds: [],
    }
    patchView({ detailLayouts: [...layouts, defaultLayout] })
    return
  }
  const nextPropViewId = patch.propViewId ?? target.propViewId
  const nextContentViewId = patch.contentViewId ?? target.contentViewId
  if (nextPropViewId === target.propViewId && nextContentViewId === target.contentViewId) return
  patchView({
    detailLayouts: layouts.map((item) =>
      item.id === layoutId
        ? { ...item, propViewId: nextPropViewId, contentViewId: nextContentViewId }
        : item,
    ),
  })
}

export async function createViewDetailSlotSandbox(opts: {
  collectionPath: string
  activeView: SavedView
  layoutId: string
  kind: 'prop' | 'content'
  name?: string
  fallbackContent?: string
  patchView: (patch: Partial<SavedView>) => void
}): Promise<RecordSandboxView> {
  const ownerRecordId = viewOwnerRecordId(opts.collectionPath, opts.activeView.id)
  if (!ownerRecordId) throw new Error('missing view id')
  const existingLayouts = opts.activeView.detailLayouts ?? []
  const targetLayout = existingLayouts.find((item) => item.id === opts.layoutId)
  if (!targetLayout && opts.layoutId !== DEFAULT_RECORD_LAYOUT_ID) throw new Error('missing detail layout')
  const fallbackContent = opts.fallbackContent ?? 'doc'
  const existingPropViews = opts.activeView.detailPropViews ?? []
  const existingViews = opts.activeView.detailViews ?? []
  const id = createRecordViewId()
  const list = opts.kind === 'prop' ? existingPropViews : existingViews
  const baseName =
    opts.name?.trim() ||
    (opts.kind === 'prop' ? fsT('view.detailTemplate.customProp') : fsT('view.detailTemplate.customContent'))
  const name = uniqueViewName(baseName, list.map((item) => item.name))
  const file = opts.kind === 'prop' ? `view-prop-${id}.jsx` : `view-content-${id}.jsx`
  const source =
    opts.kind === 'prop'
      ? defaultPropSandboxSource(opts.activeView.name || name)
      : defaultContentSandboxSource(opts.activeView.name || name)
  await putRecordViewFile(VIEWS_COLLECTION_PATH, ownerRecordId, file, source, 'text/plain; charset=utf-8')
  const sandbox: RecordSandboxView = {
    id,
    name,
    kind: 'sandbox',
    file,
    dataFile: '',
  }
  const nextLayouts = targetLayout
    ? existingLayouts.map((item) =>
        item.id === opts.layoutId
          ? {
              ...item,
              ...(opts.kind === 'prop' ? { propViewId: id } : { contentViewId: id }),
            }
          : item,
      )
    : [
        ...existingLayouts,
        {
          id: DEFAULT_RECORD_LAYOUT_ID,
          name: fsT('view.defaultName'),
          propViewId: opts.kind === 'prop' ? id : DEFAULT_RECORD_PROP_VIEW_ID,
          contentViewId: opts.kind === 'content' ? id : fallbackContent,
          sort: fallbackContent === 'chat' ? 'time-asc' : 'doc',
          filterKinds: [],
        } satisfies RecordLayoutView,
      ]
  opts.patchView({
    ...(opts.kind === 'prop'
      ? { detailPropViews: [...existingPropViews, sandbox] }
      : { detailViews: [...existingViews, sandbox] }),
    detailLayouts: nextLayouts,
  })
  return sandbox
}

export function askAgentEditViewDetailSandbox(opts: {
  collectionPath: string
  activeView: SavedView
  kind: 'prop' | 'content'
  sandbox: RecordSandboxView
}) {
  const ownerRecordId = viewOwnerRecordId(opts.collectionPath, opts.activeView.id)
  if (!ownerRecordId) return
  const ownerPath = `${VIEWS_COLLECTION_PATH}/${ownerRecordId}`
  const viewName = opts.activeView.name || opts.activeView.id
  const kindLabel = opts.kind === 'prop' ? fsT('view.settings.propView') : fsT('view.settings.contentView')
  const draft = fsT('sandbox.detail.askAgent.draft', {
    viewName,
    kindLabel,
    sandboxName: opts.sandbox.name,
    ownerPath,
    file: opts.sandbox.file,
  })
  void import('@biu/core-pick/web').then((mod) => {
    mod.getPick()?.attach(
      [
        {
          kind: 'record',
          id: ownerRecordId,
          path: ownerPath,
          label: `${viewName} · ${opts.sandbox.name}`,
          title: `${viewName} / ${kindLabel} · ${opts.sandbox.name}`,
          route: typeof window === 'undefined' ? '' : window.location.pathname,
        },
      ],
      { text: draft },
    )
  })
}

export function deleteViewDetailSlotSandbox(
  activeView: SavedView,
  kind: 'prop' | 'content',
  sandboxId: string,
  fallbackContent: string,
  patchView: (patch: Partial<SavedView>) => void,
) {
  const layouts = activeView.detailLayouts ?? []
  if (kind === 'prop') {
    const nextPropViews = (activeView.detailPropViews ?? []).filter((item) => item.id !== sandboxId)
    const nextLayouts = layouts.map((item) =>
      item.propViewId === sandboxId ? { ...item, propViewId: DEFAULT_RECORD_PROP_VIEW_ID } : item,
    )
    patchView({
      detailPropViews: nextPropViews.length ? nextPropViews : undefined,
      detailLayouts: nextLayouts.length ? nextLayouts : undefined,
    })
    return
  }
  const nextViews = (activeView.detailViews ?? []).filter((item) => item.id !== sandboxId)
  const nextLayouts = layouts.map((item) =>
    item.contentViewId === sandboxId ? { ...item, contentViewId: fallbackContent } : item,
  )
  patchView({
    detailViews: nextViews.length ? nextViews : undefined,
    detailLayouts: nextLayouts.length ? nextLayouts : undefined,
  })
}

export async function createViewDetailSandboxTemplate(opts: {
  collectionPath: string
  activeView: SavedView
  kind: 'prop' | 'content'
  name?: string
  fallbackContent?: string
  patchView: (patch: Partial<SavedView>) => void
}): Promise<RecordLayoutView> {
  const ownerRecordId = viewOwnerRecordId(opts.collectionPath, opts.activeView.id)
  if (!ownerRecordId) throw new Error('missing view id')
  const existingLayouts = opts.activeView.detailLayouts ?? []
  const existingPropViews = opts.activeView.detailPropViews ?? []
  const existingViews = opts.activeView.detailViews ?? []
  const id = createRecordViewId()
  const baseName =
    opts.name?.trim() ||
    (opts.kind === 'prop'
      ? fsT('view.detailTemplate.customPropTemplate')
      : fsT('view.detailTemplate.customContentTemplate'))
  const name = uniqueViewName(baseName, existingLayouts.map((item) => item.name))
  const file = opts.kind === 'prop' ? `view-prop-${id}.jsx` : `view-content-${id}.jsx`
  const source =
    opts.kind === 'prop'
      ? defaultPropSandboxSource(opts.activeView.name || name)
      : defaultContentSandboxSource(opts.activeView.name || name)
  await putRecordViewFile(VIEWS_COLLECTION_PATH, ownerRecordId, file, source, 'text/plain; charset=utf-8')
  const sandbox: RecordSandboxView = {
    id,
    name,
    kind: 'sandbox',
    file,
    dataFile: '',
  }
  const fallbackContent = opts.fallbackContent ?? 'doc'
  const layout: RecordLayoutView = {
    id,
    name,
    contentViewId: opts.kind === 'content' ? id : fallbackContent,
    propViewId: opts.kind === 'prop' ? id : DEFAULT_RECORD_PROP_VIEW_ID,
    sort: fallbackContent === 'chat' ? 'time-asc' : 'doc',
    filterKinds: [],
  }
  opts.patchView({
    ...(opts.kind === 'prop'
      ? { detailPropViews: [...existingPropViews, sandbox] }
      : { detailViews: [...existingViews, sandbox] }),
    detailLayouts: [...existingLayouts, layout],
    defaultDetailLayoutId: layout.id,
  })
  return layout
}

export function renameViewDetailLayout(
  activeView: SavedView,
  layoutId: string,
  nextName: string,
  patchView: (patch: Partial<SavedView>) => void,
) {
  const trimmed = nextName.trim()
  if (!trimmed) return
  const layouts = activeView.detailLayouts ?? []
  const target = layouts.find((item) => item.id === layoutId)
  if (!target || target.name === trimmed) return
  const nextLayouts = layouts.map((item) => (item.id === layoutId ? { ...item, name: trimmed } : item))
  const nextPropViews = (activeView.detailPropViews ?? []).map((item) =>
    item.id === target.propViewId && item.name === target.name ? { ...item, name: trimmed } : item,
  )
  const nextViews = (activeView.detailViews ?? []).map((item) =>
    item.id === target.contentViewId && item.name === target.name ? { ...item, name: trimmed } : item,
  )
  patchView({
    detailLayouts: nextLayouts,
    ...(activeView.detailPropViews?.length ? { detailPropViews: nextPropViews } : {}),
    ...(activeView.detailViews?.length ? { detailViews: nextViews } : {}),
  })
}

function stripSandboxMeta(list: RecordSandboxView[]): RecordSandboxView[] {
  return list.map(({ source: _s, ownerPath: _o, ...rest }) => rest)
}

function stripLayoutMeta(list: RecordLayoutView[]): RecordLayoutView[] {
  return list.map(({ source: _s, ...rest }) => rest)
}

function externalViewAsSavedSlice(externalView: ExternalDetailViewContextValue): SavedView {
  return {
    id: externalView.viewId,
    name: externalView.viewName,
    mode: 'table',
    sortField: '',
    sortDir: 'asc',
    filters: {},
    columns: [],
    detailViews: stripSandboxMeta(externalView.detailViews),
    detailPropViews: stripSandboxMeta(externalView.detailPropViews),
    detailLayouts: stripLayoutMeta(externalView.detailLayouts),
    defaultDetailLayoutId: externalView.defaultDetailLayoutId || undefined,
  }
}

export function patchExternalDetailLayout(
  externalView: ExternalDetailViewContextValue,
  layoutId: string,
  patch: { propViewId?: string; contentViewId?: string },
  fallbackContent = 'doc',
): boolean {
  if (!externalView.canEdit || !externalView.patchView) return false
  patchViewDetailLayout(externalViewAsSavedSlice(externalView), layoutId, patch, externalView.patchView, fallbackContent)
  return true
}

export function setExternalDefaultDetailLayout(
  externalView: ExternalDetailViewContextValue,
  layoutId: string,
): boolean {
  if (!externalView.canEdit || !externalView.patchView) return false
  const nextId = layoutId === DEFAULT_RECORD_LAYOUT_ID ? undefined : layoutId
  const currentId = externalView.defaultDetailLayoutId || undefined
  if (nextId === currentId) return true
  externalView.patchView({ defaultDetailLayoutId: nextId })
  return true
}

export async function createExternalDetailSlotSandbox(opts: {
  externalView: ExternalDetailViewContextValue
  layoutId: string
  kind: 'prop' | 'content'
  name?: string
  fallbackContent?: string
}): Promise<RecordSandboxView | null> {
  if (!opts.externalView.canEdit || !opts.externalView.patchView) return null
  return createViewDetailSlotSandbox({
    collectionPath: opts.externalView.collectionPath,
    activeView: externalViewAsSavedSlice(opts.externalView),
    layoutId: opts.layoutId,
    kind: opts.kind,
    name: opts.name,
    fallbackContent: opts.fallbackContent,
    patchView: opts.externalView.patchView,
  })
}

export function renameExternalDetailSlotSandbox(
  externalView: ExternalDetailViewContextValue,
  kind: 'prop' | 'content',
  sandboxId: string,
  nextName: string,
): boolean {
  if (!externalView.canEdit || !externalView.patchView) return false
  const trimmed = nextName.trim()
  if (!trimmed) return false
  if (kind === 'prop') {
    const list = stripSandboxMeta(externalView.detailPropViews)
    const target = list.find((item) => item.id === sandboxId)
    if (!target || target.name === trimmed) return false
    externalView.patchView({
      detailPropViews: list.map((item) => (item.id === sandboxId ? { ...item, name: trimmed } : item)),
    })
    return true
  }
  const list = stripSandboxMeta(externalView.detailViews)
  const target = list.find((item) => item.id === sandboxId)
  if (!target || target.name === trimmed) return false
  externalView.patchView({
    detailViews: list.map((item) => (item.id === sandboxId ? { ...item, name: trimmed } : item)),
  })
  return true
}

export function deleteExternalDetailSlotSandbox(
  externalView: ExternalDetailViewContextValue,
  kind: 'prop' | 'content',
  sandboxId: string,
  fallbackContent = 'doc',
): boolean {
  if (!externalView.canEdit || !externalView.patchView) return false
  deleteViewDetailSlotSandbox(
    externalViewAsSavedSlice(externalView),
    kind,
    sandboxId,
    fallbackContent,
    externalView.patchView,
  )
  return true
}

export function askAgentEditExternalDetailSandbox(
  externalView: ExternalDetailViewContextValue,
  kind: 'prop' | 'content',
  sandbox: RecordSandboxView,
): void {
  askAgentEditViewDetailSandbox({
    collectionPath: externalView.collectionPath,
    activeView: externalViewAsSavedSlice(externalView),
    kind,
    sandbox,
  })
}

export function deleteViewDetailLayout(
  activeView: SavedView,
  layoutId: string,
  patchView: (patch: Partial<SavedView>) => void,
) {
  if (layoutId === DEFAULT_RECORD_LAYOUT_ID) return
  const nextLayouts = (activeView.detailLayouts ?? []).filter((item) => item.id !== layoutId)
  const usedPropIds = new Set(nextLayouts.map((item) => item.propViewId))
  const usedContentIds = new Set(nextLayouts.map((item) => item.contentViewId))
  const nextPropViews = (activeView.detailPropViews ?? []).filter((item) => usedPropIds.has(item.id))
  const nextViews = (activeView.detailViews ?? []).filter((item) => usedContentIds.has(item.id))
  const nextDefault =
    activeView.defaultDetailLayoutId === layoutId ? undefined : activeView.defaultDetailLayoutId
  patchView({
    detailLayouts: nextLayouts.length ? nextLayouts : undefined,
    detailPropViews: nextPropViews.length ? nextPropViews : undefined,
    detailViews: nextViews.length ? nextViews : undefined,
    defaultDetailLayoutId: nextDefault,
  })
}

function isBuiltinPropView(id: string) {
  return !id || id === DEFAULT_RECORD_PROP_VIEW_ID || id === SOURCE_RECORD_PROP_VIEW_ID || id === HIDDEN_CONTENT_VIEW_ID
}

function isBuiltinContentView(id: string) {
  return !id || ['doc', 'outline', 'source', 'chat', HIDDEN_CONTENT_VIEW_ID].includes(id)
}

/** 反向同步：把单条记录内部的布局与引用的沙箱视图同步到当前外部视图，作为该视图的共享详情模板。 */
export async function syncRecordLayoutToExternalView(opts: {
  collectionPath: string
  record: DbRecord
  externalView: ExternalDetailViewContextValue
  layout: RecordLayoutView
  propViewId: string
  contentViewId: string
  recordPropViews: RecordSandboxView[]
  recordContentViews: RecordSandboxView[]
  fallbackContent?: string
}): Promise<{ layoutId: string; layoutName: string }> {
  const {
    collectionPath,
    record,
    externalView,
    layout,
    propViewId,
    contentViewId,
    recordPropViews,
    recordContentViews,
    fallbackContent = 'doc',
  } = opts
  if (!externalView.canEdit || !externalView.patchView) {
    throw new Error(fsT('view.detailTemplate.noEditPermission'))
  }

  const recordId = String(record.id ?? '').trim()
  const existingPropViews: RecordSandboxView[] = externalView.detailPropViews.map(({ source: _s, ownerPath: _o, ...rest }) => rest)
  const existingViews: RecordSandboxView[] = externalView.detailViews.map(({ source: _s, ownerPath: _o, ...rest }) => rest)
  const existingLayouts: RecordLayoutView[] = externalView.detailLayouts.map(({ source: _s, ...rest }) => rest)

  const effectivePropId = propViewId || layout.propViewId || DEFAULT_RECORD_PROP_VIEW_ID
  const effectiveContentId = contentViewId || layout.contentViewId || fallbackContent

  // 如果当前是纯默认视图（未自定义属性/内容视图），直接把外部视图恢复为默认详情布局
  if (
    layout.id === DEFAULT_RECORD_LAYOUT_ID &&
    effectivePropId === DEFAULT_RECORD_PROP_VIEW_ID &&
    effectiveContentId === fallbackContent &&
    !(layout.filterKinds?.length)
  ) {
    externalView.patchView({ defaultDetailLayoutId: undefined })
    await setRecordInheritExternalView(collectionPath, recordId, true)
    clearDetailSessionOverride(externalView.viewId, collectionPath, recordId)
    return { layoutId: DEFAULT_RECORD_LAYOUT_ID, layoutName: fsT('view.defaultName') }
  }

  let nextPropViews = [...existingPropViews]
  let syncedPropId = effectivePropId
  let syncedPropName = ''
  if (!isBuiltinPropView(effectivePropId)) {
    const alreadyOnView = existingPropViews.find((item) => item.id === effectivePropId)
    const fromRecord = recordPropViews.find((item) => item.id === effectivePropId)
    if (fromRecord) {
      const targetId = alreadyOnView ? alreadyOnView.id : fromRecord.id
      const targetFile = alreadyOnView?.file || `view-prop-${createRecordViewId()}.jsx`
      const jsx = await readRecordViewFile(
        collectionPath,
        recordId,
        fromRecord.file,
        defaultPropSandboxSource(fromRecord.name),
      )
      await putRecordViewFile(
        VIEWS_COLLECTION_PATH,
        externalView.ownerRecordId,
        targetFile,
        jsx,
        'text/plain; charset=utf-8',
      )
      const nextSandbox: RecordSandboxView = {
        id: targetId,
        name: fromRecord.name,
        kind: 'sandbox',
        file: targetFile,
        dataFile: '',
      }
      nextPropViews = alreadyOnView
        ? nextPropViews.map((item) => (item.id === targetId ? nextSandbox : item))
        : [...nextPropViews, nextSandbox]
      syncedPropId = targetId
      syncedPropName = fromRecord.name
    } else if (alreadyOnView) {
      syncedPropId = alreadyOnView.id
      syncedPropName = alreadyOnView.name
    }
  }

  let nextViews = [...existingViews]
  let syncedContentId = effectiveContentId
  let syncedContentName = ''
  if (!isBuiltinContentView(effectiveContentId)) {
    const alreadyOnView = existingViews.find((item) => item.id === effectiveContentId)
    const fromRecord = recordContentViews.find((item) => item.id === effectiveContentId)
    if (fromRecord) {
      const targetId = alreadyOnView ? alreadyOnView.id : fromRecord.id
      const targetFile = alreadyOnView?.file || `view-content-${createRecordViewId()}.jsx`
      const jsx = await readRecordViewFile(
        collectionPath,
        recordId,
        fromRecord.file,
        defaultContentSandboxSource(fromRecord.name),
      )
      await putRecordViewFile(
        VIEWS_COLLECTION_PATH,
        externalView.ownerRecordId,
        targetFile,
        jsx,
        'text/plain; charset=utf-8',
      )
      const nextSandbox: RecordSandboxView = {
        id: targetId,
        name: fromRecord.name,
        kind: 'sandbox',
        file: targetFile,
        dataFile: '',
      }
      nextViews = alreadyOnView
        ? nextViews.map((item) => (item.id === targetId ? nextSandbox : item))
        : [...nextViews, nextSandbox]
      syncedContentId = targetId
      syncedContentName = fromRecord.name
    } else if (alreadyOnView) {
      syncedContentId = alreadyOnView.id
      syncedContentName = alreadyOnView.name
    }
  }

  const isBuiltinSource = layout.builtin || layout.id === DEFAULT_RECORD_LAYOUT_ID
  const existingTarget = !isBuiltinSource ? existingLayouts.find((item) => item.id === layout.id) : undefined
  const targetLayoutId = existingTarget
    ? existingTarget.id
    : !isBuiltinSource
      ? layout.id
      : createRecordViewId()
  const suggestedName = !isBuiltinSource
    ? layout.name
    : syncedPropName || syncedContentName || fsT('view.detailTemplate.viewDetailName', { name: externalView.viewName })
  const targetLayoutName = existingTarget
    ? layout.name || existingTarget.name
    : uniqueViewName(suggestedName, existingLayouts.map((item) => item.name))

  const nextLayout: RecordLayoutView = {
    id: targetLayoutId,
    name: targetLayoutName,
    contentViewId: syncedContentId,
    propViewId: syncedPropId,
    sort: layout.sort || (fallbackContent === 'chat' ? 'time-asc' : 'doc'),
    filterKinds: [...(layout.filterKinds ?? [])],
    ...(layout.group ? { group: layout.group } : {}),
  }

  const nextLayouts = existingTarget
    ? existingLayouts.map((item) => (item.id === targetLayoutId ? nextLayout : item))
    : [...existingLayouts, nextLayout]

  externalView.patchView({
    ...(nextViews.length ? { detailViews: nextViews } : {}),
    ...(nextPropViews.length ? { detailPropViews: nextPropViews } : {}),
    detailLayouts: nextLayouts,
    defaultDetailLayoutId: nextLayout.id,
  })

  await setRecordInheritExternalView(collectionPath, recordId, true)
  clearDetailSessionOverride(externalView.viewId, collectionPath, recordId)
  return { layoutId: nextLayout.id, layoutName: nextLayout.name }
}
