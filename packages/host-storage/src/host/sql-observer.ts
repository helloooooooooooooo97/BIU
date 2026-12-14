import type { SqlMetricEvent } from '@biu/host-runtime/ports'

export type SqlObserver = (ev: SqlMetricEvent) => void

let sqlObserver: SqlObserver | null = null

export function setSqlObserver(observer: SqlObserver | null): void {
  sqlObserver = observer
}

export function getSqlObserver(): SqlObserver | null {
  return sqlObserver
}
