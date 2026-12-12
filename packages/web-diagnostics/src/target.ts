export type DiagnosticsTab =
  | 'e2e-traces'
  | 'overview'
  | 'slow-sql'
  | 'slow-traces'
  | 'cpu-profiler'
  | 'stalls-tenants'
  | 'caches-heap'
  | 'logs-errors'

export interface OpenObservabilityTabDetail {
  tab?: DiagnosticsTab
  traceId?: string
  navId?: string
  sqlFilter?: string
  split?: 'right'
}

declare module '@biu/web-client/app-events' {
  interface BiuEventMap {
    'biu:open-observability-tab': OpenObservabilityTabDetail | undefined
  }
}

let pendingObservabilityTarget: {
  detail: OpenObservabilityTabDetail
  expiresAt: number
} | null = null

export function stashPendingObservabilityTarget(detail: OpenObservabilityTabDetail | undefined): void {
  if (!detail) return
  pendingObservabilityTarget = {
    detail,
    expiresAt: Date.now() + 10_000,
  }
}

export function consumePendingObservabilityTarget(): OpenObservabilityTabDetail | null {
  const cur = pendingObservabilityTarget
  pendingObservabilityTarget = null
  if (!cur || cur.expiresAt < Date.now()) return null
  return cur.detail
}
