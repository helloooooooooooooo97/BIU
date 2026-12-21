import { registerWorkspaceCache, resetWorkspaceClientCaches } from './cache.ts'
import { readStorageJson, removeStorageKey, writeStorageJson } from './client-storage.ts'
import { readAccountToken, readActiveWorkspaceId } from './storage.ts'
import {
  applyApiRequestInterceptors,
  registerWorkspaceTransportHooks,
  triggerAbortApiScope,
} from './transport-hooks.ts'

export type AssetTicket = {
  uid: string
  ws: string
  exp: number
  sig: string
}

export type WorkspaceEndpoint = {
  mode: 'local' | 'cloud'
  /** Empty string for same-origin local host; e.g. "https://cloud.biu.dev" for direct cloud transport. */
  origin: string
  workspaceId: string
  /** In-memory cloud Bearer token (never persisted to localStorage). */
  token?: string
  assetTicket?: AssetTicket | null
}

const PERSISTED_ENDPOINT_KEY = 'biu.workspace.endpoint.v1'
const ENDPOINT_SYNC_TTL_MS = 10_000
const ASSET_TICKET_REFRESH_MARGIN_MS = 10_000

type PersistedWorkspaceEndpoint = {
  mode: 'local' | 'cloud'
  origin: string
  workspaceId: string
  updatedAt: number
}

const DEFAULT_ENDPOINT: WorkspaceEndpoint = {
  mode: 'local',
  origin: '',
  workspaceId: '',
  assetTicket: null,
}

let activeEndpoint: WorkspaceEndpoint = { ...DEFAULT_ENDPOINT }
const endpointListeners = new Set<(endpoint: WorkspaceEndpoint) => void>()

function readPersistedEndpoint(): PersistedWorkspaceEndpoint | null {
  const raw = readStorageJson<Partial<PersistedWorkspaceEndpoint> | null>(PERSISTED_ENDPOINT_KEY, null)
  if (!raw || (raw.mode !== 'local' && raw.mode !== 'cloud')) return null
  return {
    mode: raw.mode,
    origin: typeof raw.origin === 'string' ? raw.origin.replace(/\/+$/, '') : '',
    workspaceId: typeof raw.workspaceId === 'string' ? raw.workspaceId.trim() : '',
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
  }
}

function persistEndpoint(ep: WorkspaceEndpoint): void {
  // Never persist cloud Bearer token or assetTicket to localStorage.
  writeStorageJson(PERSISTED_ENDPOINT_KEY, {
    mode: ep.mode,
    origin: ep.origin,
    workspaceId: ep.workspaceId,
    updatedAt: Date.now(),
  })
}

function hydrateWarmLocalEndpoint(targetWorkspaceId = readActiveWorkspaceId()): boolean {
  const persisted = readPersistedEndpoint()
  if (!persisted || persisted.mode !== 'local') return false
  if (targetWorkspaceId && persisted.workspaceId && persisted.workspaceId !== targetWorkspaceId) {
    return false
  }
  const nextWsId = persisted.workspaceId || targetWorkspaceId
  if (
    activeEndpoint.mode === 'local' &&
    activeEndpoint.origin === '' &&
    activeEndpoint.workspaceId === nextWsId
  ) {
    return true
  }
  activeEndpoint = {
    mode: 'local',
    origin: '',
    workspaceId: nextWsId,
    assetTicket: null,
  }
  return true
}

hydrateWarmLocalEndpoint()

export interface HostControlRoutePattern {
  readonly pattern: string
  readonly match: 'exact' | 'prefix'
  /** Why this route belongs to the local host Control Plane rather than the workspace Data Plane. */
  readonly reason: string
}

/**
 * Canonical Control Plane route table for the local desktop host (port 3151).
 *
 * Control Plane routes ALWAYS stay on the local host even when the active workspace is hosted on a
 * remote cloud origin. Every other `/api/*` route belongs to the workspace Data Plane and routes
 * directly to the active workspace's cloud origin — including workspace-scoped management routes
 * under `/api/account/workspaces/:id/*` (`PATCH|DELETE /api/account/workspaces/:id`,
 * `GET|PATCH /api/account/workspaces/:id/permissions`, `/members`, `/invites`, `/actor-scopes`),
 * `/api/account/access*`, `/api/account/workspace-profile`, `/api/account/starred`,
 * `/api/account/member-activity`, `/api/account/presence`, `/api/account/mcp/*`, `/api/db/*`,
 * `/api/agents/*`, `/api/pages/*`, and `/api/mcp`.
 *
 * Exported so contract tests can verify every backend `{ scope: 'host' }` route matches `isHostControlPath`.
 */
export const HOST_CONTROL_ROUTE_PATTERNS: readonly HostControlRoutePattern[] = [
  { pattern: '/api/runtime', match: 'exact', reason: 'Local host runtime policy and active workspace probe (scope: host)' },
  { pattern: '/api/ops', match: 'prefix', reason: 'Host runtime observability and SuperAdmin diagnostics (scope: host)' },
  { pattern: '/api/account/me', match: 'exact', reason: 'Local host account identity (scope: host)' },
  { pattern: '/api/account/active', match: 'exact', reason: 'Local host active workspace pointer (scope: host)' },
  { pattern: '/api/account/login', match: 'exact', reason: 'Local host authentication (scope: host)' },
  { pattern: '/api/account/register', match: 'exact', reason: 'Local host registration (scope: host)' },
  { pattern: '/api/account/logout', match: 'exact', reason: 'Local host session revocation (scope: host)' },
  { pattern: '/api/account/password', match: 'exact', reason: 'Local host password update (scope: host)' },
  { pattern: '/api/account/profile', match: 'exact', reason: 'Local host account profile (scope: host)' },
  { pattern: '/api/account/workspaces', match: 'exact', reason: 'Unified device + linked cloud workspace listing and creation (scope: host)' },
  { pattern: '/api/account/cloud', match: 'prefix', reason: 'Desktop cloud-bridge linking and endpoint discovery (scope: host)' },
  { pattern: '/api/account/invites/', match: 'prefix', reason: 'Workspace invite acceptance bridged by local host (scope: host)' },
  { pattern: '/api/terminal', match: 'prefix', reason: 'Desktop local PTY terminal sessions (scope: host)' },
] as const

const HOST_CONTROL_EXACT_PATHS = new Set(
  HOST_CONTROL_ROUTE_PATTERNS.filter((entry) => entry.match === 'exact').map((entry) => entry.pattern),
)

const HOST_CONTROL_PREFIX_PATTERNS = HOST_CONTROL_ROUTE_PATTERNS.filter((entry) => entry.match === 'prefix').map(
  (entry) => entry.pattern,
)

export function isHostControlPath(pathname: string): boolean {
  const clean = pathname.split('?')[0] || ''
  if (HOST_CONTROL_EXACT_PATHS.has(clean)) return true
  for (const prefix of HOST_CONTROL_PREFIX_PATTERNS) {
    if (prefix.endsWith('/')) {
      if (clean.startsWith(prefix)) return true
    } else if (clean === prefix || clean.startsWith(`${prefix}/`)) {
      return true
    }
  }
  return false
}

const AGENT_ARTIFACT_PATH_RE = /^\/api\/agents\/[^/]+\/artifacts\/[^/]+$/
const CHANNEL_UPLOAD_PATH_RE = /^\/api\/channels\/[^/]+\/uploads\/[^/]+$/

function isSignedAssetPath(pathname: string): boolean {
  const clean = pathname.split('?')[0] || ''
  return (
    clean.startsWith('/api/db/file/') ||
    clean.startsWith('/api/page/file/') ||
    clean.startsWith('/api/doc/file/') ||
    clean.startsWith('/api/account/avatar/') ||
    AGENT_ARTIFACT_PATH_RE.test(clean) ||
    CHANNEL_UPLOAD_PATH_RE.test(clean)
  )
}

export function getWorkspaceEndpoint(): WorkspaceEndpoint {
  return activeEndpoint
}

export function subscribeWorkspaceEndpoint(listener: (endpoint: WorkspaceEndpoint) => void): () => void {
  endpointListeners.add(listener)
  return () => {
    endpointListeners.delete(listener)
  }
}

export function setWorkspaceEndpoint(next: WorkspaceEndpoint): void {
  const normalized: WorkspaceEndpoint = {
    mode: next.mode === 'cloud' && next.origin ? 'cloud' : 'local',
    origin: next.mode === 'cloud' ? next.origin.replace(/\/+$/, '') : '',
    workspaceId: next.workspaceId.trim(),
    ...(next.token ? { token: next.token } : {}),
    assetTicket: next.assetTicket ?? null,
  }
  const scopeChanged =
    normalized.mode !== activeEndpoint.mode ||
    normalized.origin !== activeEndpoint.origin ||
    normalized.workspaceId !== activeEndpoint.workspaceId
  const changed = scopeChanged || normalized.token !== activeEndpoint.token
  activeEndpoint = normalized
  if (scopeChanged) {
    if (ticketRefreshTimer) {
      clearInterval(ticketRefreshTimer)
      ticketRefreshTimer = null
    }
    resetWorkspaceClientCaches()
  } else if (changed) {
    triggerAbortApiScope('workspace-endpoint-changed')
  }
  for (const fn of endpointListeners) {
    try {
      fn(activeEndpoint)
    } catch {
      /* isolate subscriber errors */
    }
  }
}

export function updateWorkspaceAssetTicket(ticket: AssetTicket | null): void {
  activeEndpoint = { ...activeEndpoint, assetTicket: ticket }
  for (const fn of endpointListeners) {
    try {
      fn(activeEndpoint)
    } catch {
      /* ignore */
    }
  }
}

export function resetWorkspaceEndpoint(): void {
  if (ticketRefreshTimer) {
    clearInterval(ticketRefreshTimer)
    ticketRefreshTimer = null
  }
  assetTicketInflight = null
  assetTicketInflightKey = null
  lastSyncedKey = null
  lastSyncedAt = 0
  removeStorageKey(PERSISTED_ENDPOINT_KEY)
  setWorkspaceEndpoint(DEFAULT_ENDPOINT)
}

function applyCloudHeaders(base: HeadersInit | undefined, extra: Record<string, string>): Headers {
  const headers = new Headers(base)
  // Always override local host credentials (e.g. local 3151 Bearer token injected by
  // registerApiRequestInterceptor) with the cloud workspace's credentials.
  for (const [k, v] of Object.entries(extra)) {
    headers.set(k, v)
  }
  return headers
}

/**
 * Resolve an `/api/*` request against the active WorkspaceEndpoint.
 * In cloud mode, all non-host-shell workspace APIs go directly to the cloud origin
 * with Bearer token and `X-Biu-Workspace-Id` headers attached.
 */
export function resolveApiRequest(
  path: string,
  init: RequestInit = {},
): { url: string; init: RequestInit } {
  if (!path.startsWith('/api/')) return { url: path, init }
  const ep = activeEndpoint
  if (ep.mode !== 'cloud' || !ep.origin) {
    if (isHostControlPath(path)) return { url: path, init }
    const preview =
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location?.search ?? '').get('landingPreview') === '1'
    if (preview) return { url: path, init }
    const token = readAccountToken()
    const wsId = resolveLocalWorkspaceId(ep)
    if (!token && !wsId) return { url: path, init }
    const headers = new Headers(init.headers)
    if (token && !headers.has('authorization')) headers.set('authorization', `Bearer ${token}`)
    if (wsId && !headers.has('x-biu-workspace-id')) headers.set('x-biu-workspace-id', wsId)
    return { url: path, init: { ...init, headers } }
  }
  if (isHostControlPath(path)) return { url: path, init }

  const sameOrigin =
    typeof window !== 'undefined' &&
    Boolean(window.location?.origin) &&
    ep.origin.toLowerCase() === window.location.origin.toLowerCase()

  const extra: Record<string, string> = {}
  if (ep.token) extra.Authorization = `Bearer ${ep.token}`
  if (ep.workspaceId) extra['X-Biu-Workspace-Id'] = ep.workspaceId
  const headers = applyCloudHeaders(init.headers, extra)
  if (sameOrigin) {
    return {
      url: path,
      init: { ...init, headers },
    }
  }
  return {
    url: `${ep.origin}${path}`,
    // Direct cross-origin cloud calls authenticate via Bearer token, never cookies.
    // Using 'omit' guarantees compatibility with `Access-Control-Allow-Origin: *`.
    init: { ...init, credentials: 'omit', headers },
  }
}

/**
 * Mint a short-lived, single-use WebSocket handshake ticket from the active workspace origin
 * (`POST /api/ws-ticket`) so long-lived Bearer session tokens never appear in WS URLs and
 * same-origin browsers where `Secure` HttpOnly cookies are not sent over plain `http://localhost`
 * (e.g. Safari/WebKit) still authenticate `/ws` and `/ws/yjs` reliably.
 */
export async function mintWsTicket(
  ep: WorkspaceEndpoint = activeEndpoint,
  explicitWorkspaceId?: string,
): Promise<string | null> {
  if (ep.mode === 'cloud' && ep.origin) {
    if (!ep.token || !ep.workspaceId) return null
    try {
      const res = await globalThis.fetch(`${ep.origin}/api/ws-ticket`, {
        method: 'POST',
        credentials: 'omit',
        headers: {
          Authorization: `Bearer ${ep.token}`,
          'X-Biu-Workspace-Id': ep.workspaceId,
        },
      })
      if (!res.ok) return null
      const body = (await res.json().catch(() => ({}))) as { ticket?: unknown }
      return typeof body.ticket === 'string' && body.ticket.trim() ? body.ticket.trim() : null
    } catch {
      return null
    }
  }
  const token = readAccountToken()
  if (!token) return null
  const wsId = (explicitWorkspaceId ?? '').trim() || ep.workspaceId || readActiveWorkspaceId()
  try {
    const res = await globalThis.fetch('/api/ws-ticket', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(wsId ? { 'X-Biu-Workspace-Id': wsId } : {}),
      },
    })
    if (!res.ok) return null
    const body = (await res.json().catch(() => ({}))) as { ticket?: unknown }
    return typeof body.ticket === 'string' && body.ticket.trim() ? body.ticket.trim() : null
  } catch {
    return null
  }
}

function extractWorkspaceIdFromPath(path: string): string {
  const qIdx = path.indexOf('?')
  if (qIdx < 0) return ''
  try {
    return new URLSearchParams(path.slice(qIdx + 1)).get('workspaceId')?.trim() ?? ''
  } catch {
    return ''
  }
}

/**
 * Resolve a WebSocket URL asynchronously for the active workspace endpoint:
 * - When `preview` is true (`?landingPreview=1`), always keeps the connection on the same-origin local host.
 * - In cloud mode, automatically mints a single-use `wsTicket` via `POST /api/ws-ticket` before building the `wss://` URL.
 * - In same-origin local/online mode, also mints a single-use `wsTicket` when an account Bearer token is present
 *   so WebSocket auth does not depend on `Secure` cookies over `http://localhost` (e.g. Safari/WebKit).
 *
 * Architecture note: `workspace-transport` does NOT open its own background WebSocket connection;
 * it provides the shared URL/ticket/interception layer while `@biu/web-app-shell/snapshot`'s `SnapshotService`
 * owns the single multiplexed `/ws` connection for the client.
 */
export async function resolveWorkspaceWsUrl(
  path = '/ws',
  opts?: { preview?: boolean; endpoint?: WorkspaceEndpoint; sameOriginTicket?: boolean },
): Promise<string> {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  if (opts?.preview) {
    if (typeof window !== 'undefined' && window.location) {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      return `${proto}//${window.location.host}${normalizedPath}`
    }
    return normalizedPath
  }
  if (!opts?.endpoint && blockingEndpointSyncPromise) {
    await waitForWorkspaceEndpointReady()
  }
  const ep = opts?.endpoint ?? activeEndpoint
  if (ep.mode === 'cloud' && ep.origin) {
    const wsTicket = await mintWsTicket(ep)
    return resolveWsUrl(normalizedPath, { wsTicket, endpoint: ep })
  }
  if (opts?.sameOriginTicket) {
    const explicitWsId = extractWorkspaceIdFromPath(normalizedPath)
    const wsTicket = await mintWsTicket(ep, explicitWsId)
    return resolveWsUrl(normalizedPath, { wsTicket, endpoint: ep })
  }
  return resolveWsUrl(normalizedPath, { endpoint: ep })
}

/**
 * Resolve a WebSocket path (`/ws` or any custom `ctx.http.ws(path)`) to the active endpoint.
 * Prefers a single-use `wsTicket` when provided (keeping long-lived Bearer tokens out of URL
 * query strings); falls back to `token` only in cross-origin cloud mode when no ticket is supplied.
 */
export function resolveWsUrl(
  path = '/ws',
  opts?: { wsTicket?: string | null; endpoint?: WorkspaceEndpoint },
): string {
  const ep = opts?.endpoint ?? activeEndpoint
  if (ep.mode === 'cloud' && ep.origin) {
    const wsOrigin = ep.origin.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://')
    const url = new URL(path.startsWith('/') ? path : `/${path}`, wsOrigin)
    if (ep.workspaceId && !url.searchParams.has('workspaceId')) {
      url.searchParams.set('workspaceId', ep.workspaceId)
    }
    const ticket = opts?.wsTicket?.trim()
    if (ticket) {
      url.searchParams.delete('token')
      url.searchParams.set('wsTicket', ticket)
    } else if (ep.token && !url.searchParams.has('token') && !url.searchParams.has('wsTicket')) {
      url.searchParams.set('token', ep.token)
    }
    return url.toString()
  }
  if (typeof window !== 'undefined' && window.location) {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = new URL(path.startsWith('/') ? path : `/${path}`, `${proto}//${window.location.host}`)
    const wsId = ep.workspaceId || readActiveWorkspaceId()
    if (wsId && !url.searchParams.has('workspaceId')) {
      url.searchParams.set('workspaceId', wsId)
    }
    const ticket = opts?.wsTicket?.trim()
    if (ticket && !url.searchParams.has('wsTicket')) {
      url.searchParams.delete('token')
      url.searchParams.set('wsTicket', ticket)
    }
    return url.toString()
  }
  return path
}

function resolveLocalWorkspaceId(ep: WorkspaceEndpoint = activeEndpoint): string {
  return ep.workspaceId || readActiveWorkspaceId()
}

function hasValidAssetTicket(ep: WorkspaceEndpoint = activeEndpoint, expectedWorkspaceId?: string): boolean {
  if (!ep.assetTicket || ep.assetTicket.exp <= Date.now()) return false
  if (expectedWorkspaceId && ep.assetTicket.ws !== expectedWorkspaceId) return false
  return true
}

function isAvatarAssetPath(rawUrl: string): boolean {
  return (rawUrl.split('?')[0] || '').startsWith('/api/account/avatar/')
}

/**
 * Rewrite relative binary/media URLs (`/api/db/file/*`, `/api/page/file/*`, `/api/doc/file/*`,
 * `/api/agents/:id/artifacts/:name`, `/api/channels/:id/uploads/:file`) so `<img>`, `<video>`,
 * and downloads always carry workspace scoping and authentication:
 * - Cloud mode: direct cloud origin URL signed with the short-lived HMAC asset ticket.
 * - Local mode: relative URL signed with a local HMAC asset ticket when minted, or scoped with
 *   `?workspaceId=<ws>` immediately (for multi-workspace cookie tabs) while lazily minting a
 *   local ticket when an account Bearer token is present (for cookie-less / Safari HTTP tabs).
 */
export function resolveAssetUrl(rawUrl: string): string {
  if (!rawUrl) return rawUrl
  if (/^(?:https?:|data:|blob:)/i.test(rawUrl)) return rawUrl
  if (!isSignedAssetPath(rawUrl)) return rawUrl
  const ep = activeEndpoint
  if (ep.mode !== 'cloud' || !ep.origin) {
    if (isAvatarAssetPath(rawUrl)) return rawUrl
    const wsId = resolveLocalWorkspaceId(ep)
    if (!wsId) return rawUrl
    let url: URL
    try {
      url = new URL(rawUrl, 'http://biu.local')
    } catch {
      return rawUrl
    }
    const ticket = ep.assetTicket
    if (ticket && ticket.exp > Date.now() && ticket.ws === wsId) {
      url.searchParams.delete('workspaceId')
      url.searchParams.set('uid', ticket.uid)
      url.searchParams.set('ws', ticket.ws)
      url.searchParams.set('exp', String(ticket.exp))
      url.searchParams.set('sig', ticket.sig)
    } else {
      if (readAccountToken()) {
        void ensureWorkspaceAssetTicket(ep)
      }
      if (!url.searchParams.has('workspaceId')) {
        url.searchParams.set('workspaceId', wsId)
      }
    }
    return `${url.pathname}${url.search}${url.hash}`
  }
  let url: URL
  try {
    url = new URL(rawUrl, ep.origin)
  } catch {
    return rawUrl
  }
  if (isAvatarAssetPath(rawUrl)) {
    return url.toString()
  }
  const ticket = ep.assetTicket
  if (ticket && ticket.exp > Date.now()) {
    url.searchParams.set('uid', ticket.uid)
    url.searchParams.set('ws', ticket.ws)
    url.searchParams.set('exp', String(ticket.exp))
    url.searchParams.set('sig', ticket.sig)
  } else if (ep.token && ep.workspaceId) {
    void ensureWorkspaceAssetTicket(ep)
  }
  return url.toString()
}

const ASSET_SRC_ATTR = 'data-biu-asset-src'
const ASSET_HREF_ATTR = 'data-biu-asset-href'
const ASSET_SRC_REWRITTEN_ATTR = 'data-biu-asset-src-rewritten'
const ASSET_HREF_REWRITTEN_ATTR = 'data-biu-asset-href-rewritten'

function isEditorManagedElement(el: Element): boolean {
  return typeof el.closest === 'function' && Boolean(el.closest('.ProseMirror, [contenteditable="true"]'))
}

function isCloudEndpoint(ep: WorkspaceEndpoint = activeEndpoint): boolean {
  return ep.mode === 'cloud' && Boolean(ep.origin)
}

function shouldRewriteDomAssets(ep: WorkspaceEndpoint = activeEndpoint): boolean {
  return isCloudEndpoint(ep) || Boolean(resolveLocalWorkspaceId(ep))
}

function normalizeNonTicketSearch(url: URL): string {
  const entries: Array<[string, string]> = []
  url.searchParams.forEach((value, key) => {
    if (key === 'uid' || key === 'exp' || key === 'sig') return
    entries.push([key === 'workspaceId' ? 'ws' : key, value])
  })
  entries.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
  return entries.map(([k, v]) => `${k}=${v}`).join('&')
}

function isLoadedImageElement(el: Element): boolean {
  if (typeof HTMLImageElement !== 'undefined') {
    return el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0
  }
  const candidate = el as unknown as { complete?: unknown; naturalWidth?: unknown }
  return (
    el.tagName?.toUpperCase() === 'IMG' &&
    candidate.complete === true &&
    typeof candidate.naturalWidth === 'number' &&
    candidate.naturalWidth > 0
  )
}

function isSameSignedAssetTarget(current: string, next: string): boolean {
  const currentAbs = /^https?:\/\//i.test(current)
  const nextAbs = /^https?:\/\//i.test(next)
  if (currentAbs !== nextAbs) return false
  try {
    const curUrl = currentAbs ? new URL(current) : new URL(current, 'http://biu.local')
    const nextUrl = nextAbs ? new URL(next) : new URL(next, 'http://biu.local')
    if (curUrl.origin !== nextUrl.origin || curUrl.pathname !== nextUrl.pathname) return false
    return normalizeNonTicketSearch(curUrl) === normalizeNonTicketSearch(nextUrl)
  } catch {
    return false
  }
}

/**
 * Rewrite relative asset `src` / `href` attributes on DOM elements (`<img>`, `<video>`, `<audio>`,
 * `<source>`, `<a>`) to direct signed cloud URLs or workspace-scoped local URLs, tracking the
 * original logical path so ticket rotations can re-sign live elements transparently without
 * busting immutable browser cache for already-loaded `<img>` elements.
 */
export function rewriteElementAssetUrls(root: { querySelectorAll?: (selector: string) => Iterable<Element> } | Element): void {
  if (!shouldRewriteDomAssets()) return
  const cloud = isCloudEndpoint()
  const clearAttr = (el: Element, name: string) => {
    if (typeof el.removeAttribute === 'function') {
      el.removeAttribute(name)
    } else if (el.hasAttribute(name)) {
      el.setAttribute(name, '')
    }
  }
  const applyAttr = (el: Element, attr: 'src' | 'href', logicalAttr: string, rewrittenAttr: string) => {
    const current = el.getAttribute(attr) || ''
    const storedLogical = el.getAttribute(logicalAttr) || ''
    const lastRewritten = el.getAttribute(rewrittenAttr) || ''
    // If React/DOM mutated `src`/`href` to a new value distinct from our last rewritten URL,
    // adopt `current` as the new logical source instead of reverting back to a stale `data-biu-asset-*`.
    const externallyChanged = Boolean(lastRewritten && current !== lastRewritten)
    let logical: string
    if (externallyChanged) {
      logical = current
    } else if (!lastRewritten && storedLogical && isSignedAssetPath(current)) {
      logical = current
    } else {
      logical = storedLogical || current
    }
    if (!isSignedAssetPath(logical)) {
      if (externallyChanged) {
        clearAttr(el, logicalAttr)
        clearAttr(el, rewrittenAttr)
      }
      return
    }
    if (externallyChanged || (storedLogical && storedLogical !== logical)) {
      el.setAttribute(logicalAttr, logical)
      if (externallyChanged) clearAttr(el, rewrittenAttr)
    }
    if (cloud && !isAvatarAssetPath(logical) && !hasValidAssetTicket(activeEndpoint)) {
      if (activeEndpoint.token && activeEndpoint.workspaceId) {
        void ensureWorkspaceAssetTicket(activeEndpoint)
      }
      return
    }
    const next = resolveAssetUrl(logical)
    if (next === current) {
      if (el.getAttribute(rewrittenAttr) !== next) el.setAttribute(rewrittenAttr, next)
      return
    }
    if (attr === 'src' && isLoadedImageElement(el) && isSameSignedAssetTarget(current, next)) {
      return
    }
    if (el.getAttribute(logicalAttr) !== logical) el.setAttribute(logicalAttr, logical)
    el.setAttribute(rewrittenAttr, next)
    el.setAttribute(attr, next)
  }
  const apply = (el: Element) => {
    // Never mutate attributes on elements owned by ProseMirror / contenteditable editors:
    // ProseMirror's DOMObserver reverts external attribute writes back to its model value,
    // causing a synchronous MutationObserver <-> ProseMirror infinite loop that freezes the tab.
    if (isEditorManagedElement(el)) return
    const tag = el.tagName?.toUpperCase()
    if (tag === 'IMG' || tag === 'VIDEO' || tag === 'AUDIO' || tag === 'SOURCE') {
      applyAttr(el, 'src', ASSET_SRC_ATTR, ASSET_SRC_REWRITTEN_ATTR)
    } else if (tag === 'A') {
      applyAttr(el, 'href', ASSET_HREF_ATTR, ASSET_HREF_REWRITTEN_ATTR)
    }
  }
  if ('tagName' in root && typeof root.tagName === 'string') {
    if (isEditorManagedElement(root as Element)) return
    apply(root as Element)
  }
  if (typeof root.querySelectorAll === 'function') {
    for (const el of root.querySelectorAll('img,video,audio,source,a')) {
      apply(el)
    }
  }
}

let assetObserverCleanup: (() => void) | null = null

function installAssetUrlObserver(): () => void {
  if (assetObserverCleanup || typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
    return () => {}
  }
  let observing = false
  const observer = new MutationObserver((mutations) => {
    if (!shouldRewriteDomAssets()) return
    for (const m of mutations) {
      if (m.type === 'attributes' && m.target instanceof Element) {
        rewriteElementAssetUrls(m.target)
      } else if (m.type === 'childList') {
        for (const node of m.addedNodes) {
          if (node instanceof Element) rewriteElementAssetUrls(node)
        }
      }
    }
  })
  const syncObserver = (ep: WorkspaceEndpoint) => {
    if (shouldRewriteDomAssets(ep)) {
      if (!observing && document.documentElement) {
        observer.observe(document.documentElement, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['src', 'href'],
        })
        observing = true
      }
      rewriteElementAssetUrls(document)
    } else if (observing) {
      observer.disconnect()
      observing = false
    }
  }
  syncObserver(activeEndpoint)
  const unsub = subscribeWorkspaceEndpoint(syncObserver)
  assetObserverCleanup = () => {
    if (observing) {
      observer.disconnect()
      observing = false
    }
    unsub()
    assetObserverCleanup = null
  }
  return assetObserverCleanup
}

let globalTransportInstalled = false

/**
 * Install an idempotent global `fetch` & `WebSocket` router on `globalThis` so
 * all plugins (including third-party plugins using bare `/api/*` fetch calls or `new WebSocket('/ws')`)
 * transparently route directly to the active cloud workspace origin without a local proxy hop.
 */
export function installGlobalWorkspaceTransport(): () => void {
  if (globalTransportInstalled || typeof globalThis === 'undefined') return () => {}
  hydrateWarmLocalEndpoint()
  const origFetch = globalThis.fetch?.bind(globalThis)
  const OrigWebSocket = globalThis.WebSocket
  if (!origFetch) return () => {}
  globalTransportInstalled = true

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof input === 'string' && input.startsWith('/api/')) {
      if (!isHostControlPath(input) && blockingEndpointSyncPromise) {
        return waitForWorkspaceEndpointReady().then(() => {
          const resolved = resolveApiRequest(input, init)
          return origFetch(resolved.url, resolved.init)
        })
      }
      const resolved = resolveApiRequest(input, init)
      return origFetch(resolved.url, resolved.init)
    }
    return origFetch(input, init)
  }) as typeof globalThis.fetch

  if (OrigWebSocket) {
    const WrappedWebSocket = function (this: unknown, url: string | URL, protocols?: string | string[]) {
      const raw = typeof url === 'string' ? url : url.toString()
      let target = raw
      const isLandingPreviewWs = raw.includes('landingPreview=1')
      if (!isLandingPreviewWs && typeof window !== 'undefined' && window.location) {
        const localWsPrefix = `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}`
        if (raw.startsWith('/ws')) {
          target = resolveWsUrl(raw)
        } else if (raw.startsWith(`${localWsPrefix}/ws`)) {
          target = resolveWsUrl(raw.slice(localWsPrefix.length))
        }
      } else if (!isLandingPreviewWs && raw.startsWith('/ws')) {
        target = resolveWsUrl(raw)
      }
      return protocols !== undefined ? new OrigWebSocket(target, protocols) : new OrigWebSocket(target)
    } as unknown as typeof WebSocket
    WrappedWebSocket.prototype = OrigWebSocket.prototype
    Object.assign(WrappedWebSocket, {
      CONNECTING: OrigWebSocket.CONNECTING,
      OPEN: OrigWebSocket.OPEN,
      CLOSING: OrigWebSocket.CLOSING,
      CLOSED: OrigWebSocket.CLOSED,
    })
    globalThis.WebSocket = WrappedWebSocket
  }

  const stopObserver = installAssetUrlObserver()

  return () => {
    stopObserver()
    globalThis.fetch = origFetch
    if (OrigWebSocket) globalThis.WebSocket = OrigWebSocket
    globalTransportInstalled = false
  }
}

let ticketRefreshTimer: ReturnType<typeof setInterval> | null = null
let endpointSyncPromise: Promise<WorkspaceEndpoint> | null = null
let blockingEndpointSyncPromise: Promise<WorkspaceEndpoint> | null = null
let endpointSyncKey: string | null = null
let endpointSyncSeq = 0
let lastSyncedKey: string | null = null
let lastSyncedAt = 0
let assetTicketInflight: Promise<AssetTicket | null> | null = null
let assetTicketInflightKey: string | null = null

registerWorkspaceCache('workspace-transport-sync', () => {
  lastSyncedKey = null
  lastSyncedAt = 0
  assetTicketInflight = null
  assetTicketInflightKey = null
})

/**
 * Returns the currently in-flight blocking `syncWorkspaceEndpoint()` promise if one is pending,
 * or `null` when a valid warm endpoint is already usable (allowing `/api/*` requests to run at 0ms).
 */
export function getPendingWorkspaceEndpointSync(): Promise<WorkspaceEndpoint> | null {
  return blockingEndpointSyncPromise
}

/**
 * Wait for any in-flight blocking `syncWorkspaceEndpoint()` call to finish before dispatching
 * workspace-scoped `/api/*` requests, preventing cold-boot and workspace-switch races.
 */
async function waitForWorkspaceEndpointReady(): Promise<WorkspaceEndpoint> {
  if (blockingEndpointSyncPromise) {
    try {
      await blockingEndpointSyncPromise
    } catch {
      /* ignore sync errors; fall back to current activeEndpoint */
    }
  }
  return activeEndpoint
}

function localControlHeaders(): Record<string, string> {
  const headers: Record<string, string> = {}
  const token = readAccountToken()
  if (token) headers.Authorization = `Bearer ${token}`
  const ws = readActiveWorkspaceId()
  if (ws) headers['X-Biu-Workspace-Id'] = ws
  return headers
}

async function fetchAssetTicket(
  origin: string,
  workspaceId: string,
  token?: string,
): Promise<AssetTicket | null> {
  const cleanOrigin = origin.replace(/\/+$/, '')
  const url = cleanOrigin ? `${cleanOrigin}/api/asset-ticket` : '/api/asset-ticket'
  try {
    const tRes = await globalThis.fetch(url, {
      ...(cleanOrigin ? { credentials: 'omit' as const } : {}),
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(workspaceId ? { 'X-Biu-Workspace-Id': workspaceId } : {}),
      },
    })
    if (!tRes.ok) return null
    const ticket = (await tRes.json()) as AssetTicket
    return ticket?.sig && ticket?.exp ? ticket : null
  } catch {
    return null
  }
}

function assetTicketScopeKey(ep: WorkspaceEndpoint): string {
  if (ep.mode === 'cloud' && ep.origin) {
    return `cloud\0${ep.origin}\0${ep.workspaceId}\0${ep.token ?? ''}`
  }
  const wsId = resolveLocalWorkspaceId(ep)
  const token = readAccountToken()
  return `local\0${wsId}\0${token}`
}

function ensureAssetTicketRefreshTimer(scopeKey: string): void {
  if (ticketRefreshTimer) return
  ticketRefreshTimer = setInterval(() => {
    const ep = getWorkspaceEndpoint()
    if (assetTicketScopeKey(ep) !== scopeKey) {
      if (ticketRefreshTimer) {
        clearInterval(ticketRefreshTimer)
        ticketRefreshTimer = null
      }
      return
    }
    void ensureWorkspaceAssetTicket(ep, { force: true })
  }, 10 * 60 * 1000)
}

/**
 * Lazily mints a short-lived HMAC asset ticket on demand for protected static/media assets
 * (both cross-origin cloud workspaces and same-origin local workspaces with Bearer/multi-workspace auth).
 * Decoupled from `syncWorkspaceEndpoint()` so `/api/db/*`, `/api/agents`, and `/api/snapshot`
 * never block behind `/api/asset-ticket`.
 */
export async function ensureWorkspaceAssetTicket(
  ep: WorkspaceEndpoint = activeEndpoint,
  opts?: { force?: boolean },
): Promise<AssetTicket | null> {
  const isCloud = ep.mode === 'cloud' && Boolean(ep.origin)
  const workspaceId = isCloud ? ep.workspaceId : resolveLocalWorkspaceId(ep)
  const token = isCloud ? ep.token : readAccountToken()
  if (!workspaceId) return null
  if (isCloud && !ep.origin) return null
  if (!isCloud && !token) return null
  if (
    !opts?.force &&
    ep.assetTicket &&
    ep.assetTicket.ws === workspaceId &&
    ep.assetTicket.exp > Date.now() + ASSET_TICKET_REFRESH_MARGIN_MS
  ) {
    return ep.assetTicket
  }
  const scopeKey = assetTicketScopeKey(ep)
  if (!opts?.force && assetTicketInflight && assetTicketInflightKey === scopeKey) {
    return assetTicketInflight
  }
  const run = (async (): Promise<AssetTicket | null> => {
    const ticket = await fetchAssetTicket(isCloud ? ep.origin : '', workspaceId, token)
    const cur = getWorkspaceEndpoint()
    if (ticket && assetTicketScopeKey(cur) === scopeKey) {
      updateWorkspaceAssetTicket(ticket)
      ensureAssetTicketRefreshTimer(scopeKey)
    }
    return ticket
  })()
  assetTicketInflight = run
  assetTicketInflightKey = scopeKey
  try {
    return await run
  } finally {
    if (assetTicketInflight === run) {
      assetTicketInflight = null
      assetTicketInflightKey = null
    }
  }
}

/**
 * Fetch active workspace endpoint from local desktop host (`/api/account/cloud/endpoint`).
 * - Synchronously reuses persisted local endpoint on warm reload so `/api/*` requests run at 0ms
 *   while validating in the background.
 * - Deduplicates concurrent and back-to-back boot calls within `ENDPOINT_SYNC_TTL_MS`.
 * - Decouples `/api/asset-ticket` completely: tickets are fetched lazily only when protected
 *   cloud assets are requested.
 */
export async function syncWorkspaceEndpoint(
  workspaceId = '',
  opts?: { force?: boolean; ticketTimeoutMs?: number },
): Promise<WorkspaceEndpoint> {
  const effectiveWorkspaceId = workspaceId.trim() || readActiveWorkspaceId()
  const token = readAccountToken()
  const flightKey = `${effectiveWorkspaceId}\0${token}`
  if (!opts?.force) {
    if (endpointSyncPromise && endpointSyncKey === flightKey) {
      return endpointSyncPromise
    }
    if (lastSyncedKey === flightKey && Date.now() - lastSyncedAt < ENDPOINT_SYNC_TTL_MS) {
      return getWorkspaceEndpoint()
    }
  }
  const hasWarmLocal = !opts?.force && hydrateWarmLocalEndpoint(effectiveWorkspaceId)
  const hasWarmCloud =
    !opts?.force &&
    activeEndpoint.mode === 'cloud' &&
    Boolean(activeEndpoint.origin) &&
    Boolean(activeEndpoint.token) &&
    activeEndpoint.workspaceId === effectiveWorkspaceId
  const shouldBlock = !(hasWarmLocal || hasWarmCloud)

  const seq = ++endpointSyncSeq
  if (ticketRefreshTimer) {
    clearInterval(ticketRefreshTimer)
    ticketRefreshTimer = null
  }
  const qs = effectiveWorkspaceId ? `?workspaceId=${encodeURIComponent(effectiveWorkspaceId)}` : ''
  const run = (async (): Promise<WorkspaceEndpoint> => {
    try {
      const endpointPath = `/api/account/cloud/endpoint${qs}`
      const prepared = applyApiRequestInterceptors(endpointPath, {
        headers: localControlHeaders(),
      })
      const res = await globalThis.fetch(endpointPath, prepared)
      if (seq !== endpointSyncSeq) return getWorkspaceEndpoint()
      if (!res.ok) {
        resetWorkspaceEndpoint()
        return getWorkspaceEndpoint()
      }
      const data = (await res.json()) as {
        mode?: 'local' | 'cloud'
        origin?: string
        workspaceId?: string
        token?: string
      }
      if (seq !== endpointSyncSeq) return getWorkspaceEndpoint()
      if (data.mode === 'cloud' && data.origin && data.workspaceId) {
        const prev = getWorkspaceEndpoint()
        const reusableTicket =
          prev.mode === 'cloud' &&
          prev.origin === data.origin.replace(/\/+$/, '') &&
          prev.workspaceId === data.workspaceId.trim() &&
          prev.assetTicket &&
          prev.assetTicket.exp > Date.now()
            ? prev.assetTicket
            : null
        setWorkspaceEndpoint({
          mode: 'cloud',
          origin: data.origin,
          workspaceId: data.workspaceId,
          token: data.token,
          assetTicket: reusableTicket,
        })
        const updated = getWorkspaceEndpoint()
        persistEndpoint(updated)
        lastSyncedKey = flightKey
        lastSyncedAt = Date.now()
        return updated
      }
      const prev = getWorkspaceEndpoint()
      const nextWsId = data.workspaceId ?? ''
      const reusableLocalTicket =
        prev.mode === 'local' &&
        prev.workspaceId === nextWsId &&
        prev.assetTicket &&
        prev.assetTicket.ws === nextWsId &&
        prev.assetTicket.exp > Date.now()
          ? prev.assetTicket
          : null
      setWorkspaceEndpoint({
        mode: 'local',
        origin: '',
        workspaceId: nextWsId,
        assetTicket: reusableLocalTicket,
      })
      const updated = getWorkspaceEndpoint()
      persistEndpoint(updated)
      lastSyncedKey = flightKey
      lastSyncedAt = Date.now()
      return updated
    } catch {
      if (seq === endpointSyncSeq) resetWorkspaceEndpoint()
      return getWorkspaceEndpoint()
    }
  })()
  endpointSyncPromise = run
  endpointSyncKey = flightKey
  if (shouldBlock) {
    blockingEndpointSyncPromise = run
  }
  try {
    return await run
  } finally {
    if (endpointSyncPromise === run) {
      endpointSyncPromise = null
      endpointSyncKey = null
    }
    if (blockingEndpointSyncPromise === run) {
      blockingEndpointSyncPromise = null
    }
  }
}

registerWorkspaceTransportHooks({
  isHostControlPath,
  getPendingWorkspaceEndpointSync,
  resolveApiRequest,
  getActiveWorkspaceOrigin: () => (activeEndpoint.mode === 'cloud' ? activeEndpoint.origin : ''),
})
