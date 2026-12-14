import type { SqlMetricEvent } from '@biu/host-runtime/ports'

export type SqlObserver = (ev: SqlMetricEvent) => void

export interface SqlitePoolStatsSnapshot {
  connections: number
  totalRefs: number
}

export interface SqliteReadPoolStatsSnapshot {
  threads: number
  completed: number
  queueSize: number
  destroyed: boolean
}

export interface PgPoolStatsSnapshot {
  totalCount: number
  idleCount: number
  waitingCount: number
  max: number
}

let sqlObserver: SqlObserver | null = null
let sqlitePoolStatsProvider: (() => SqlitePoolStatsSnapshot) | null = null
let sqliteReadPoolStatsProvider: (() => SqliteReadPoolStatsSnapshot | null) | null = null
let pgPoolStatsProvider: (() => PgPoolStatsSnapshot | null) | null = null

export function setSqlObserver(observer: SqlObserver | null): void {
  sqlObserver = observer
}

export function getSqlObserver(): SqlObserver | null {
  return sqlObserver
}

export function registerSqlitePoolStatsProvider(fn: () => SqlitePoolStatsSnapshot): void {
  sqlitePoolStatsProvider = fn
}

export function getSharedSqlitePoolStatsSnapshot(): SqlitePoolStatsSnapshot {
  return sqlitePoolStatsProvider ? sqlitePoolStatsProvider() : { connections: 0, totalRefs: 0 }
}

export function registerSqliteReadPoolStatsProvider(fn: () => SqliteReadPoolStatsSnapshot | null): void {
  sqliteReadPoolStatsProvider = fn
}

export function getSharedSqliteReadPoolStatsSnapshot(): SqliteReadPoolStatsSnapshot | null {
  return sqliteReadPoolStatsProvider ? sqliteReadPoolStatsProvider() : null
}

export function registerPgPoolStatsProvider(fn: (() => PgPoolStatsSnapshot | null) | null): void {
  pgPoolStatsProvider = fn
}

export function getPgPoolStatsProvider(): (() => PgPoolStatsSnapshot | null) | null {
  return pgPoolStatsProvider
}

export function getPgPoolStatsSnapshot(): PgPoolStatsSnapshot | null {
  return pgPoolStatsProvider ? pgPoolStatsProvider() : null
}
