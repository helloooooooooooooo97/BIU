/**
 * Shared leaf hook registry decoupling `api-client.ts` and `workspace-transport.ts`
 * so `@biu/web-client` maintains a strictly acyclic runtime import graph.
 */

export type ApiRequestInterceptor = (
  path: string,
  init: RequestInit,
) => RequestInit | void

export interface WorkspaceTransportHooks {
  isHostControlPath: (pathname: string) => boolean
  getPendingWorkspaceEndpointSync: () => Promise<unknown> | null
  resolveApiRequest: (path: string, init?: RequestInit) => { url: string; init: RequestInit }
  getActiveWorkspaceOrigin?: () => string
}

const requestInterceptors = new Set<ApiRequestInterceptor>()

/**
 * Register a request interceptor (e.g. auth token / workspace header injection)
 * without monkey-patching global `window.fetch`.
 */
export function registerApiRequestInterceptor(fn: ApiRequestInterceptor): () => void {
  requestInterceptors.add(fn)
  return () => {
    requestInterceptors.delete(fn)
  }
}

export function applyApiRequestInterceptors(path: string, init: RequestInit): RequestInit {
  let next = init
  for (const fn of requestInterceptors) {
    const out = fn(path, next)
    if (out) next = out
  }
  return next
}

let abortApiScopeHandler: (reason?: string) => number = () => 0

export function registerApiScopeAborter(fn: (reason?: string) => number): void {
  abortApiScopeHandler = fn
}

export function triggerAbortApiScope(reason = 'workspace-scope-changed'): number {
  return abortApiScopeHandler(reason)
}

let workspaceTransportHooks: WorkspaceTransportHooks = {
  isHostControlPath: () => false,
  getPendingWorkspaceEndpointSync: () => null,
  resolveApiRequest: (path, init = {}) => ({ url: path, init }),
  getActiveWorkspaceOrigin: () => '',
}

export function registerWorkspaceTransportHooks(hooks: WorkspaceTransportHooks): void {
  workspaceTransportHooks = hooks
}

export function getWorkspaceTransportHooks(): WorkspaceTransportHooks {
  return workspaceTransportHooks
}
