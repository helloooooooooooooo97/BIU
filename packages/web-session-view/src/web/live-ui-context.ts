import { sanitizeLiveUiContext, type LiveUiContext } from '@biu/types/session'
import { decodeCollectionSeg, normalizePath } from './session-route.ts'

export interface WorkbenchLiveContextSnapshot {
  workbenchMode?: 'follow' | 'independent'
  workbenchId?: string
  workbenchOpen?: boolean
  workbenchSummary?: string
}

type WorkbenchLiveContextProvider = () => WorkbenchLiveContextSnapshot | undefined

let tabClientId: string | null = null
let liveContextProvider: WorkbenchLiveContextProvider | null = null

function generateClientId(): string {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
      return `web-${globalThis.crypto.randomUUID()}`
    }
  } catch {
    /* fallback below */
  }
  return `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/** Per-tab in-memory client ID used to route Host -> Web workbench commands to the active tab. */
export function getWorkbenchClientId(): string {
  if (!tabClientId) {
    tabClientId = generateClientId()
  }
  return tabClientId
}

export function resetWorkbenchClientIdForTests(next?: string): void {
  tabClientId = next ?? null
}

/**
 * Registers the active workbench live-context provider (called by `@biu/web-app-shell`'s Workbench)
 * so `captureLiveUiContext` can attach workbench mode, id, open state, and layout summary without
 * introducing a circular package dependency from `web-session-view` to `web-app-shell`.
 */
export function registerWorkbenchLiveContextProvider(provider: WorkbenchLiveContextProvider): () => void {
  liveContextProvider = provider
  return () => {
    if (liveContextProvider === provider) {
      liveContextProvider = null
    }
  }
}

type LiveView = {
  get(): {
    agentId: string | null
    sessions: Array<{ id: string; title: string }>
    sessionInspector?: { tab?: string }
  }
}

const DATABASE_RECORD =
  /^(?:\/database|\/w\/[^/]+|\/agents\/[^/]+\/w)\/([^/]+)(?:\/view\/[^/]+)?\/record\/([^/]+)\/?$/

export function captureLiveUiContext(view: LiveView): LiveUiContext | undefined {
  const state = view.get()
  const agentId = state.agentId?.trim() || undefined
  const sessionTitle = state.sessions.find((item) => item.id === agentId)?.title?.trim() || undefined
  const route = typeof location === 'undefined' ? undefined : normalizePath(location.pathname)
  const inspectorTab = state.sessionInspector?.tab?.trim() || undefined
  const inspectorTabLabel = inspectorTabLabelFromDom(inspectorTab)
  const fromRoute = focusFromRoute(route)
  const fromDom = focusFromDom()
  let wb: WorkbenchLiveContextSnapshot | undefined
  try {
    wb = liveContextProvider?.()
  } catch {
    wb = undefined
  }
  const clientId = getWorkbenchClientId()
  const live = sanitizeLiveUiContext({
    agentId,
    sessionTitle,
    route,
    inspectorTab,
    inspectorTabLabel,
    focusPath: fromDom.path || fromRoute.path,
    focusTitle: fromDom.title || fromRoute.title,
    caretLine: fromDom.caretLine,
    caretInsert: fromDom.caretInsert,
    clientId,
    workbenchMode: wb?.workbenchMode,
    workbenchId: wb?.workbenchId,
    workbenchOpen: wb?.workbenchOpen,
    workbenchSummary: wb?.workbenchSummary,
  })
  return live
}

function inspectorTabLabelFromDom(tabId?: string) {
  if (typeof document === 'undefined') return undefined
  const selected = document.querySelector('.session-inspector [role="tab"][aria-selected="true"]')
  const label = selected?.textContent?.replace(/\s+/g, ' ').trim()
  if (label) return label
  if (!tabId) return undefined
  const slot = tabId.startsWith('database:') ? tabId.slice('database:'.length) : tabId
  const leaf = slot.split('/').filter(Boolean).pop()
  return leaf || undefined
}

function focusFromRoute(pathname?: string) {
  if (!pathname) return {}
  const match = pathname.match(DATABASE_RECORD)
  if (!match?.[1] || !match[2]) return {}
  const collection = decodeCollectionSeg(match[1])
  const recordId = decodeURIComponent(match[2])
  const path = `${collection.replace(/\/$/, '')}/${recordId}`.replace(/\/{2,}/g, '/')
  return { path, title: undefined as string | undefined }
}

function focusFromDom() {
  if (typeof document === 'undefined') return {}
  const editors = [...document.querySelectorAll<HTMLElement>('.page-editor[data-live-path], .page-editor[data-live-title]')]
  const stamped = editors.sort((a, b) => Number(b.dataset.liveAt ?? 0) - Number(a.dataset.liveAt ?? 0))[0]
  const titleInput = document.querySelector<HTMLTextAreaElement | HTMLInputElement>('.fsdb-detail-title-input')
  const titleHead = document.querySelector('.fsdb-detail-title')
  const title = titleInput?.value.trim() || titleHead?.textContent?.trim() || stamped?.dataset.liveTitle
  const path = stamped?.dataset.livePath
  const caretLine = Number(stamped?.dataset.liveLine)
  const caretInsert = Number(stamped?.dataset.liveInsert)
  return {
    path,
    title,
    caretLine: Number.isInteger(caretLine) && caretLine >= 1 ? caretLine : undefined,
    caretInsert: Number.isInteger(caretInsert) && caretInsert >= 0 ? caretInsert : undefined,
  }
}
