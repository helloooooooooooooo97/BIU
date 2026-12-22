import {
  parseViewRecordTemplates,
  type ViewRecordTemplate,
} from '@biu/type-file-system/record-templates'
import { allocateRecordId as allocId } from '@biu/type-file-system'
import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent } from '@biu/web-client/app-events'
import { currentStorageWorkspaceId, readStorageString } from '@biu/web-client/client-storage'
import {
  agentTemplateToViewTemplate,
  listBuiltinAgentTemplates,
  sortAgentTemplates,
  viewTemplateToAgentTemplate,
  type AgentTemplate,
} from '../shared/builtin-agent-templates.ts'

export const VIEW_TEMPLATES_TAB_ID = 'view-templates'
export const DEFAULT_AGENTS_COLLECTION_PATH = '/agents'
export const DEFAULT_AGENTS_VIEW_ID = 'all'

export interface ViewSummary {
  id: string
  name: string
  collectionPath: string
  locked: boolean
  viewRole?: 'owner' | 'manager' | 'editor' | 'commenter' | 'viewer'
  revision?: number
  recordTemplates: ViewRecordTemplate[]
}

export function normalizeCollectionPath(raw: string | undefined): string {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed || trimmed === '/') return DEFAULT_AGENTS_COLLECTION_PATH
  return trimmed.startsWith('/') ? trimmed.replace(/\/+$/, '') || '/' : `/${trimmed.replace(/\/+$/, '')}`
}

export function viewTemplatesPaneId(collectionPath: string, viewId: string): string {
  const table = normalizeCollectionPath(collectionPath).replace(/^\/+/, '') || 'agents'
  const vid = String(viewId ?? '').trim() || DEFAULT_AGENTS_VIEW_ID
  return `${VIEW_TEMPLATES_TAB_ID}::${table}::${vid}`
}

export function parseViewTemplatesPaneId(paneId: string | undefined): {
  collectionPath: string
  viewId: string
  explicit: boolean
} {
  const raw = String(paneId ?? '').trim()
  if (raw.startsWith(`${VIEW_TEMPLATES_TAB_ID}::`)) {
    const rest = raw.slice(`${VIEW_TEMPLATES_TAB_ID}::`.length)
    const cut = rest.indexOf('::')
    if (cut > 0) {
      const table = rest.slice(0, cut).trim()
      const viewId = rest.slice(cut + 2).trim()
      if (table && viewId) {
        return {
          collectionPath: normalizeCollectionPath(`/${table}`),
          viewId,
          explicit: true,
        }
      }
    }
  }
  return {
    collectionPath: DEFAULT_AGENTS_COLLECTION_PATH,
    viewId: readStoredActiveViewId(DEFAULT_AGENTS_COLLECTION_PATH) || DEFAULT_AGENTS_VIEW_ID,
    explicit: false,
  }
}

export function readStoredActiveViewId(collectionPath: string): string | null {
  try {
    const ws = currentStorageWorkspaceId()
    const prefix = ws ? `${ws}:` : ''
    const key = `fsdb.activeView:${prefix}${normalizeCollectionPath(collectionPath)}`
    const stored = readStorageString(key)
    return stored && stored.trim() ? stored.trim() : null
  } catch {
    return null
  }
}

export function canEditViewTemplates(view: Pick<ViewSummary, 'locked' | 'viewRole'> | null | undefined): boolean {
  if (!view || view.locked) return false
  if (!view.viewRole) return true
  return view.viewRole === 'owner' || view.viewRole === 'manager' || view.viewRole === 'editor'
}

function normalizeViewSummary(collectionPath: string, raw: unknown): ViewSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const id = String(rec.id ?? '').trim()
  if (!id) return null
  const role =
    rec.viewRole === 'owner' ||
    rec.viewRole === 'manager' ||
    rec.viewRole === 'editor' ||
    rec.viewRole === 'commenter' ||
    rec.viewRole === 'viewer'
      ? rec.viewRole
      : undefined
  const isAgents = normalizeCollectionPath(collectionPath) === DEFAULT_AGENTS_COLLECTION_PATH
  return {
    id,
    name: String(rec.name ?? rec.title ?? id).trim() || id,
    collectionPath: normalizeCollectionPath(collectionPath),
    locked: Boolean(rec.locked),
    ...(role ? { viewRole: role } : {}),
    ...(typeof rec.revision === 'number' && Number.isFinite(rec.revision) ? { revision: rec.revision } : {}),
    recordTemplates: parseViewRecordTemplates(rec.recordTemplates, {
      allowBuiltin: false,
      rejectAgentBuiltinIds: isAgents,
    }),
  }
}

export function pickTargetView(
  views: readonly ViewSummary[],
  collectionPath: string,
  preferredViewId?: string | null,
): ViewSummary | null {
  if (!views.length) return null
  const want = String(preferredViewId ?? '').trim()
  if (want) {
    const exact = views.find((v) => v.id === want)
    if (exact) return exact
  }
  const active = readStoredActiveViewId(collectionPath)
  if (active) {
    const hit = views.find((v) => v.id === active)
    if (hit) return hit
  }
  return views.find((v) => v.id === DEFAULT_AGENTS_VIEW_ID) ?? views[0] ?? null
}

export async function fetchCollectionViews(collectionPath: string): Promise<ViewSummary[] | null> {
  const path = normalizeCollectionPath(collectionPath)
  try {
    const res = await apiFetch(`/api/db/saved-views?path=${encodeURIComponent(path)}`)
    if (!res.ok) return null
    const data = (await res.json().catch(() => null)) as { views?: unknown[] } | null
    if (!data || !Array.isArray(data.views)) return null
    return data.views
      .map((item) => normalizeViewSummary(path, item))
      .filter((item): item is ViewSummary => item !== null)
  } catch {
    return null
  }
}

export async function saveViewRecordTemplates(
  collectionPath: string,
  viewId: string,
  recordTemplates: ViewRecordTemplate[],
): Promise<{ ok: true; views: ViewSummary[] } | { ok: false; error: string; status: number }> {
  const path = normalizeCollectionPath(collectionPath)
  try {
    const res = await apiFetch('/api/db/saved-views', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        path,
        upsert: [{ id: viewId, recordTemplates }],
      }),
    })
    const body = (await res.json().catch(() => null)) as { views?: unknown[]; error?: unknown } | null
    if (!res.ok) {
      const msg =
        typeof body?.error === 'string' && body.error.trim()
          ? body.error.trim()
          : `HTTP ${res.status}`
      return { ok: false, error: msg, status: res.status }
    }
    const views = Array.isArray(body?.views)
      ? body.views
          .map((item) => normalizeViewSummary(path, item))
          .filter((item): item is ViewSummary => item !== null)
      : []
    emitAppEvent('fsdb:change', { scope: 'views', path })
    return { ok: true, views }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      status: 0,
    }
  }
}

export function listViewAgentTemplates(
  view: ViewSummary | null,
  locale?: string | null,
): { builtins: AgentTemplate[]; custom: AgentTemplate[]; all: AgentTemplate[] } {
  const builtins =
    !view || view.collectionPath === DEFAULT_AGENTS_COLLECTION_PATH
      ? listBuiltinAgentTemplates(locale)
      : []
  const custom = (view?.recordTemplates ?? [])
    .map((vt) =>
      viewTemplateToAgentTemplate(vt, {
        viewId: view?.id,
        viewName: view?.name,
      }),
    )
    .sort((a, b) => {
      if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
      return a.id.localeCompare(b.id)
    })
  return {
    builtins,
    custom,
    all: sortAgentTemplates([...builtins, ...custom]),
  }
}

export function createNewCustomTemplateId(): string {
  return `tpl_${allocId()}`
}

export function toStoredRecordTemplates(templates: readonly AgentTemplate[]): ViewRecordTemplate[] {
  return templates
    .filter((item) => !item.builtin)
    .map((item) => agentTemplateToViewTemplate(item))
}

// ---------------------------------------------------------------------------
// Pending template selection store (bridges `biu:open-view-templates` to tab)
// ---------------------------------------------------------------------------

const pendingSelectionByPane = new Map<string, string>()
const selectionListeners = new Set<(paneId: string, templateId: string) => void>()

export function setPendingViewTemplateSelection(paneId: string, templateId: string | undefined) {
  const cleanPane = String(paneId ?? '').trim()
  const cleanTpl = String(templateId ?? '').trim()
  if (!cleanPane || !cleanTpl) return
  pendingSelectionByPane.set(cleanPane, cleanTpl)
  for (const fn of selectionListeners) fn(cleanPane, cleanTpl)
}

export function consumePendingViewTemplateSelection(paneId: string): string | null {
  const cleanPane = String(paneId ?? '').trim()
  if (!cleanPane) return null
  const val = pendingSelectionByPane.get(cleanPane) ?? null
  if (val) pendingSelectionByPane.delete(cleanPane)
  return val
}

export function subscribeViewTemplateSelection(
  listener: (paneId: string, templateId: string) => void,
): () => void {
  selectionListeners.add(listener)
  return () => {
    selectionListeners.delete(listener)
  }
}
