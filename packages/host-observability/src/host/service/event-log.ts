import type { Counter } from 'prom-client'
import type { DiagnosticsClientErrorItem, DiagnosticsServerLogItem } from '@biu/host-runtime/ports'
import { RingBuffer } from '../metrics-registry.ts'
import { sanitizeTraceIdentifier } from '../trace-store.ts'
import {
  MAX_CLIENT_ERRORS,
  MAX_CLIENT_ERRORS_PER_BATCH,
  MAX_CLIENT_ERROR_MESSAGE_LEN,
  MAX_CLIENT_ERROR_STACK_LEN,
  MAX_LABEL_LEN,
  MAX_LOG_MESSAGE_LEN,
  MAX_RECENT_LOGS,
  boundPromLabel,
  boundedTrim,
} from './constants.ts'

export class EventLogStore {
  private readonly recentLogs = new RingBuffer<DiagnosticsServerLogItem>(MAX_RECENT_LOGS)
  private readonly clientErrors = new RingBuffer<DiagnosticsClientErrorItem>(MAX_CLIENT_ERRORS)
  private readonly trackedLogScopes = new Set<string>()
  private readonly trackedClientErrorSources = new Set<string>()

  constructor(
    private readonly serverErrorLogsCounter: Counter<string>,
    private readonly clientErrorsCounter: Counter<string>,
  ) {}

  recordLogEvent(entry: Omit<DiagnosticsServerLogItem, 'ts'> & { ts?: number }): void {
    if (!entry || typeof entry !== 'object') return
    if (entry.level !== 'warn' && entry.level !== 'error') return
    const message = boundedTrim(entry.message, MAX_LOG_MESSAGE_LEN)
    if (!message) return
    const scope = boundedTrim(entry.scope ?? 'app', MAX_LABEL_LEN) || 'app'
    const ts =
      typeof entry.ts === 'number' && Number.isFinite(entry.ts) && entry.ts > 0 ? Math.floor(entry.ts) : Date.now()
    const traceId = typeof entry.traceId === 'string' ? boundedTrim(entry.traceId, 64) || undefined : undefined
    const workspaceId =
      typeof entry.workspaceId === 'string' ? boundedTrim(entry.workspaceId, 64) || undefined : undefined

    this.recentLogs.push({
      ts,
      level: entry.level,
      scope,
      message,
      ...(traceId ? { traceId } : {}),
      ...(workspaceId ? { workspaceId } : {}),
    })
    const promScope = boundPromLabel(scope, this.trackedLogScopes)
    this.serverErrorLogsCounter.inc({ level: entry.level, scope: promScope })
  }

  recordClientErrors(
    errors: ReadonlyArray<Omit<DiagnosticsClientErrorItem, 'ts' | 'level'> & { ts?: number; level?: 'warn' | 'error' }>,
  ): number {
    if (!Array.isArray(errors)) return 0
    let accepted = 0
    const limit = Math.min(errors.length, MAX_CLIENT_ERRORS_PER_BATCH)
    for (let i = 0; i < limit; i++) {
      const item = errors[i]
      if (!item || typeof item !== 'object') continue
      const message = boundedTrim(item.message, MAX_CLIENT_ERROR_MESSAGE_LEN)
      if (!message) continue
      const level: 'warn' | 'error' = item.level === 'warn' ? 'warn' : 'error'
      const source = boundedTrim(item.source ?? 'unknown', MAX_LABEL_LEN) || 'unknown'
      const stack =
        typeof item.stack === 'string' ? boundedTrim(item.stack, MAX_CLIENT_ERROR_STACK_LEN) || undefined : undefined
      const rawRoute = typeof item.route === 'string' ? item.route.slice(0, 512).split('?')[0]?.trim() : ''
      const route = rawRoute ? rawRoute.slice(0, 200) : undefined
      const traceId = typeof item.traceId === 'string' ? sanitizeTraceIdentifier(item.traceId) || undefined : undefined
      const navId = typeof item.navId === 'string' ? sanitizeTraceIdentifier(item.navId) || undefined : undefined
      const ts =
        typeof item.ts === 'number' && Number.isFinite(item.ts) && item.ts > 0 ? Math.floor(item.ts) : Date.now()

      this.clientErrors.push({
        ts,
        level,
        source,
        message,
        ...(stack ? { stack } : {}),
        ...(route ? { route } : {}),
        ...(traceId ? { traceId } : {}),
        ...(navId ? { navId } : {}),
      })
      const promSource = boundPromLabel(source, this.trackedClientErrorSources)
      this.clientErrorsCounter.inc({ source: promSource })
      accepted += 1
    }
    return accepted
  }

  getRecentLogs(): DiagnosticsServerLogItem[] {
    return this.recentLogs.toArrayReverse()
  }

  getClientErrors(): DiagnosticsClientErrorItem[] {
    return this.clientErrors.toArrayReverse()
  }

  reset(): void {
    this.recentLogs.clear()
    this.clientErrors.clear()
    this.trackedLogScopes.clear()
    this.trackedClientErrorSources.clear()
  }
}
