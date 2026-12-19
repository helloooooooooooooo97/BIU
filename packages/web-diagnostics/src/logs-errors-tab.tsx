import { useState } from 'react'
import { ChevronDownIcon, ChevronRightIcon, MagnifyingGlassIcon } from '@heroicons/react/24/outline'
import { useT } from '@biu/public-i18n/react'
import { clientLogSnapshot, type ClientLogLevel } from '@biu/web-client/event-log'
import { DIAGNOSTICS_I18N_NS, ensureDiagnosticsLocales } from './locales/index.ts'
import {
  formatClock,
  formatCount,
  type DiagnosticsClientErrorItem,
  type DiagnosticsServerLogItem,
  type DiagnosticsSnapshot,
} from './types.ts'

ensureDiagnosticsLocales()

type LogLevelFilter = 'all' | 'error' | 'warn' | 'info'
type ClientOriginFilter = 'all' | 'reported' | 'local'

type UnifiedClientItem =
  | {
      id: string
      origin: 'reported'
      ts: number
      level: 'warn' | 'error'
      source: string
      message: string
      stack?: string
      route?: string
      traceId?: string
      navId?: string
    }
  | {
      id: string
      origin: 'local'
      ts: number
      level: ClientLogLevel
      source: string
      message: string
    }

const LEVEL_OPTIONS: LogLevelFilter[] = ['all', 'error', 'warn', 'info']

function levelTone(level: ClientLogLevel): 'danger' | 'warn' | 'ok' {
  if (level === 'error') return 'danger'
  if (level === 'warn') return 'warn'
  return 'ok'
}

function matchesServerLog(item: DiagnosticsServerLogItem, level: LogLevelFilter, needle: string): boolean {
  if (level !== 'all' && item.level !== level) return false
  if (!needle) return true
  return (
    item.message.toLowerCase().includes(needle) ||
    item.scope.toLowerCase().includes(needle) ||
    (item.traceId?.toLowerCase().includes(needle) ?? false) ||
    (item.workspaceId?.toLowerCase().includes(needle) ?? false)
  )
}

function matchesClientItem(
  item: UnifiedClientItem,
  level: LogLevelFilter,
  origin: ClientOriginFilter,
  needle: string,
): boolean {
  if (origin !== 'all' && item.origin !== origin) return false
  if (level !== 'all' && item.level !== level) return false
  if (!needle) return true
  if (item.message.toLowerCase().includes(needle) || item.source.toLowerCase().includes(needle)) {
    return true
  }
  if (item.origin === 'reported') {
    return (
      (item.route?.toLowerCase().includes(needle) ?? false) ||
      (item.traceId?.toLowerCase().includes(needle) ?? false) ||
      (item.navId?.toLowerCase().includes(needle) ?? false) ||
      (item.stack?.toLowerCase().includes(needle) ?? false)
    )
  }
  return false
}

function mergeClientItems(reported: DiagnosticsClientErrorItem[]): UnifiedClientItem[] {
  const local = clientLogSnapshot()
  const merged: UnifiedClientItem[] = []

  for (let i = 0; i < reported.length; i += 1) {
    const item = reported[i]!
    merged.push({
      id: `reported-${item.ts}-${item.source}-${i}`,
      origin: 'reported',
      ts: item.ts,
      level: item.level,
      source: item.source,
      message: item.message,
      stack: item.stack,
      route: item.route,
      traceId: item.traceId,
      navId: item.navId,
    })
  }

  for (let i = 0; i < local.length; i += 1) {
    const item = local[i]!
    merged.push({
      id: `local-${item.ts}-${item.scope}-${i}`,
      origin: 'local',
      ts: item.ts,
      level: item.level,
      source: item.scope,
      message: item.message,
    })
  }

  return merged.sort((a, b) => b.ts - a.ts)
}

export function DiagnosticsLogsErrorsTab({
  snapshot,
  onLookupTrace,
  onViewRouteE2e,
}: {
  snapshot: DiagnosticsSnapshot
  onLookupTrace?: (traceId: string) => void
  onViewRouteE2e?: (target: { navId?: string; traceId?: string }) => void
}) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  const [filterText, setFilterText] = useState('')
  const [levelFilter, setLevelFilter] = useState<LogLevelFilter>('all')
  const [originFilter, setOriginFilter] = useState<ClientOriginFilter>('all')
  const [expandedStacks, setExpandedStacks] = useState<Record<string, boolean>>({})

  const needle = filterText.trim().toLowerCase()
  const hasFilters = Boolean(needle) || levelFilter !== 'all' || originFilter !== 'all'

  const serverLogs = (snapshot.recentLogs ?? []).slice().sort((a, b) => b.ts - a.ts)
  const filteredServerLogs = serverLogs.filter((item) => matchesServerLog(item, levelFilter, needle))

  const reportedClientErrors = snapshot.clientErrors ?? []
  const allClientItems = mergeClientItems(reportedClientErrors)
  const reportedCount = reportedClientErrors.length
  const localCount = allClientItems.length - reportedCount
  const filteredClientItems = allClientItems.filter((item) =>
    matchesClientItem(item, levelFilter, originFilter, needle),
  )

  const levelLabelFor = (level: LogLevelFilter): string => {
    if (level === 'error') return t('logsErrors.levelError')
    if (level === 'warn') return t('logsErrors.levelWarn')
    if (level === 'info') return t('logsErrors.levelInfo')
    return t('logsErrors.levelAll')
  }

  const toggleStack = (id: string) => {
    setExpandedStacks((prev) => ({ ...prev, [id]: !prev[id] }))
  }

  const renderTraceBadge = (traceId: string, navId?: string) => {
    return (
      <span className="biu-diag-controls">
        {onLookupTrace ? (
          <button
            type="button"
            className="biu-diag-trace-link"
            data-testid={`diag-log-trace-${traceId}`}
            title={t('logsErrors.lookupTraceHint')}
            onClick={() => onLookupTrace(traceId)}
          >
            <MagnifyingGlassIcon width={11} height={11} aria-hidden />
            <span>{traceId}</span>
          </button>
        ) : (
          <span className="biu-diag-code">{traceId}</span>
        )}
        {onViewRouteE2e ? (
          <button
            type="button"
            className="biu-diag-copy-btn"
            data-testid={`diag-log-e2e-${traceId}`}
            title={t('logsErrors.viewRouteE2eHint')}
            onClick={() => onViewRouteE2e({ traceId, navId })}
          >
            {t('logsErrors.viewRouteE2e')}
          </button>
        ) : null}
      </span>
    )
  }

  const renderNavBadge = (navId: string, traceId?: string) => {
    if (!onViewRouteE2e) return <span className="biu-diag-code">nav:{navId}</span>
    return (
      <button
        type="button"
        className="biu-diag-trace-link"
        data-testid={`diag-log-nav-${navId}`}
        title={t('logsErrors.viewRouteE2eHint')}
        onClick={() => onViewRouteE2e({ navId, traceId })}
      >
        <span>nav:{navId}</span>
      </button>
    )
  }

  return (
    <div className="biu-diag-section" data-testid="diag-tab-logs-errors">
      <div className="biu-diag-toolbar">
        <div className="biu-diag-controls" style={{ flex: 1 }}>
          <input
            type="search"
            className="biu-diag-input"
            style={{ flex: 1, minWidth: 220 }}
            data-testid="diag-logs-filter"
            placeholder={t('logsErrors.filterPlaceholder')}
            value={filterText}
            onChange={(event) => setFilterText(event.target.value)}
          />
          {hasFilters ? (
            <button
              type="button"
              className="biu-diag-btn"
              data-testid="diag-logs-clear-filter"
              onClick={() => {
                setFilterText('')
                setLevelFilter('all')
                setOriginFilter('all')
              }}
            >
              {t('common.clear')}
            </button>
          ) : null}
        </div>

        <div className="biu-diag-controls">
          <span className="biu-diag-select-label">{t('logsErrors.levelLabel')}</span>
          <div className="biu-diag-seg" role="group" aria-label={t('logsErrors.levelAria')}>
            {LEVEL_OPTIONS.map((level) => (
              <button
                key={level}
                type="button"
                data-testid={`diag-logs-level-${level}`}
                className={`biu-diag-seg-btn${levelFilter === level ? ' is-active' : ''}`}
                onClick={() => setLevelFilter(level)}
              >
                {levelLabelFor(level)}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="biu-diag-section" data-testid="diag-server-logs-section">
        <div className="biu-diag-section-head">
          <h4 className="biu-diag-section-title">
            {t('logsErrors.serverTitle', { count: formatCount(filteredServerLogs.length) })}
          </h4>
          <span className="biu-diag-muted">{t('logsErrors.serverSubtitle')}</span>
        </div>

        {filteredServerLogs.length === 0 ? (
          <div className="biu-diag-empty" data-testid="diag-server-logs-empty">
            {serverLogs.length === 0 ? t('logsErrors.serverEmptyNone') : t('logsErrors.emptyFiltered')}
          </div>
        ) : (
          <div className="biu-diag-log-list" data-testid="diag-server-logs-list">
            {filteredServerLogs.map((item, idx) => (
              <div
                key={`${item.ts}-${item.scope}-${idx}`}
                className={`biu-diag-log-item is-${item.level}`}
                data-testid="diag-server-log-item"
                data-level={item.level}
              >
                <div className="biu-diag-log-head">
                  <div className="biu-diag-trace-meta">
                    <span className={`biu-diag-tag is-${levelTone(item.level)}`}>{item.level.toUpperCase()}</span>
                    <span className="biu-diag-chip">{item.scope}</span>
                    <span className="biu-diag-muted">{formatClock(item.ts)}</span>
                  </div>
                  <div className="biu-diag-trace-meta">
                    {item.workspaceId ? <span className="biu-diag-chip">{item.workspaceId}</span> : null}
                    {item.traceId ? renderTraceBadge(item.traceId) : null}
                  </div>
                </div>
                <div className="biu-diag-log-msg">{item.message}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="biu-diag-section" data-testid="diag-client-errors-section">
        <div className="biu-diag-section-head">
          <div className="biu-diag-controls">
            <h4 className="biu-diag-section-title">
              {t('logsErrors.clientTitle', { count: formatCount(filteredClientItems.length) })}
            </h4>
            <span className="biu-diag-muted">
              {t('logsErrors.clientSubtitle', {
                reported: formatCount(reportedCount),
                local: formatCount(localCount),
              })}
            </span>
          </div>

          <div className="biu-diag-seg" role="group" aria-label={t('logsErrors.originAria')}>
            <button
              type="button"
              data-testid="diag-client-origin-all"
              className={`biu-diag-seg-btn${originFilter === 'all' ? ' is-active' : ''}`}
              onClick={() => setOriginFilter('all')}
            >
              {t('logsErrors.originAll')}
            </button>
            <button
              type="button"
              data-testid="diag-client-origin-reported"
              className={`biu-diag-seg-btn${originFilter === 'reported' ? ' is-active' : ''}`}
              onClick={() => setOriginFilter('reported')}
            >
              {t('logsErrors.originReported', { count: formatCount(reportedCount) })}
            </button>
            <button
              type="button"
              data-testid="diag-client-origin-local"
              className={`biu-diag-seg-btn${originFilter === 'local' ? ' is-active' : ''}`}
              onClick={() => setOriginFilter('local')}
            >
              {t('logsErrors.originLocal', { count: formatCount(localCount) })}
            </button>
          </div>
        </div>

        {filteredClientItems.length === 0 ? (
          <div className="biu-diag-empty" data-testid="diag-client-errors-empty">
            {allClientItems.length === 0 ? t('logsErrors.clientEmptyNone') : t('logsErrors.emptyFiltered')}
          </div>
        ) : (
          <div className="biu-diag-log-list" data-testid="diag-client-errors-list">
            {filteredClientItems.map((item) => {
              const stackOpen = Boolean(expandedStacks[item.id])
              return (
                <div
                  key={item.id}
                  className={`biu-diag-log-item is-${item.level}`}
                  data-testid="diag-client-log-item"
                  data-origin={item.origin}
                  data-level={item.level}
                >
                  <div className="biu-diag-log-head">
                    <div className="biu-diag-trace-meta">
                      <span className={`biu-diag-tag is-${levelTone(item.level)}`}>{item.level.toUpperCase()}</span>
                      {item.origin === 'reported' ? (
                        <span className="biu-diag-tag is-accent" data-testid="diag-origin-badge-reported">
                          {t('logsErrors.badgeReported')}
                        </span>
                      ) : (
                        <span className="biu-diag-tag" data-testid="diag-origin-badge-local">
                          {t('logsErrors.badgeLocal')}
                        </span>
                      )}
                      <span className="biu-diag-chip">{item.source}</span>
                      <span className="biu-diag-muted">{formatClock(item.ts)}</span>
                    </div>

                    <div className="biu-diag-trace-meta">
                      {item.origin === 'reported' && item.route ? (
                        <span className="biu-diag-code">{item.route}</span>
                      ) : null}
                      {item.origin === 'reported' && item.navId ? renderNavBadge(item.navId, item.traceId) : null}
                      {item.origin === 'reported' && item.traceId ? renderTraceBadge(item.traceId, item.navId) : null}
                      {item.origin === 'reported' && item.stack ? (
                        <button
                          type="button"
                          className="biu-diag-copy-btn"
                          data-testid="diag-client-stack-toggle"
                          aria-expanded={stackOpen}
                          onClick={() => toggleStack(item.id)}
                        >
                          {stackOpen ? (
                            <ChevronDownIcon width={11} height={11} aria-hidden />
                          ) : (
                            <ChevronRightIcon width={11} height={11} aria-hidden />
                          )}
                          {stackOpen ? t('logsErrors.hideStack') : t('logsErrors.showStack')}
                        </button>
                      ) : null}
                    </div>
                  </div>

                  <div className="biu-diag-log-msg">{item.message}</div>

                  {item.origin === 'reported' && item.stack && stackOpen ? (
                    <pre className="biu-diag-stack" data-testid="diag-client-stack-body">
                      {item.stack}
                    </pre>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
