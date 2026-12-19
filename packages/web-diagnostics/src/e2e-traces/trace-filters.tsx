import {
  ArrowPathIcon,
  BoltIcon,
  NoSymbolIcon,
  PauseIcon,
  PlayIcon,
  RectangleGroupIcon,
  TableCellsIcon,
} from '@heroicons/react/24/outline'
import { useT } from '@biu/public-i18n/react'
import { DIAGNOSTICS_I18N_NS } from '../locales/index.ts'
import { formatCount, formatMs } from '../types.ts'
import { FILTER_MODES, SLOW_ROUTE_LATENCY_MS, type E2eFilterMode } from './types.ts'

export function E2eRecordingStrip({
  isPaused,
  pausedNewCount,
  hasClearWatermark,
  showCriticalPath,
  showRouteMatrix,
  onTogglePause,
  onClearSession,
  onRestoreSession,
  onToggleCriticalPath,
  onToggleRouteMatrix,
  onCompanionSplit,
}: {
  isPaused: boolean
  pausedNewCount: number
  hasClearWatermark: boolean
  showCriticalPath: boolean
  showRouteMatrix: boolean
  onTogglePause: () => void
  onClearSession: () => void
  onRestoreSession: () => void
  onToggleCriticalPath: () => void
  onToggleRouteMatrix: () => void
  onCompanionSplit: () => void
}) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  return (
    <div className="biu-e2e-rec-strip" data-testid="diag-e2e-recording-strip">
      <div className="biu-e2e-rec-group">
        <button
          type="button"
          data-testid="diag-e2e-record-toggle"
          aria-pressed={isPaused}
          title={isPaused ? t('e2ePro.resumeHint') : t('e2ePro.pauseHint')}
          className={`biu-diag-btn ${isPaused ? 'is-rec-paused' : 'is-rec-live'}`}
          onClick={onTogglePause}
        >
          <span className={`biu-e2e-rec-dot${isPaused ? ' is-paused' : ''}`} aria-hidden />
          {isPaused ? <PlayIcon aria-hidden /> : <PauseIcon aria-hidden />}
          <span>
            {isPaused
              ? pausedNewCount > 0
                ? t('e2ePro.pausedWithNew', { count: pausedNewCount })
                : t('e2ePro.pausedFrozen')
              : t('e2ePro.liveRecording')}
          </span>
        </button>

        <button
          type="button"
          className="biu-diag-btn"
          data-testid="diag-e2e-clear-session"
          title={t('e2ePro.clearSessionHint')}
          onClick={onClearSession}
        >
          <NoSymbolIcon aria-hidden />
          {t('e2ePro.clearSession')}
        </button>

        {hasClearWatermark ? (
          <button
            type="button"
            className="biu-diag-btn is-toggled"
            data-testid="diag-e2e-restore-session"
            onClick={onRestoreSession}
          >
            <ArrowPathIcon aria-hidden />
            {t('e2ePro.restoreAll')}
          </button>
        ) : null}

        <button
          type="button"
          className={`biu-diag-btn${showCriticalPath ? ' is-toggled' : ''}`}
          data-testid="diag-e2e-critical-path-toggle"
          aria-pressed={showCriticalPath}
          title={t('e2ePro.criticalPathHint')}
          onClick={onToggleCriticalPath}
        >
          <BoltIcon aria-hidden />
          {t('e2ePro.criticalPath')}
        </button>

        <button
          type="button"
          className={`biu-diag-btn${showRouteMatrix ? ' is-toggled' : ''}`}
          data-testid="diag-e2e-matrix-toggle"
          aria-pressed={showRouteMatrix}
          onClick={onToggleRouteMatrix}
        >
          <TableCellsIcon aria-hidden />
          {t('e2ePro.routeMatrix')}
        </button>
      </div>

      <div className="biu-e2e-rec-group">
        <span className="biu-diag-muted">{t('e2ePro.kbdHint')}</span>
        <button
          type="button"
          className="biu-diag-btn"
          data-testid="diag-e2e-split-right-btn"
          title={t('e2ePro.companionSplitHint')}
          onClick={onCompanionSplit}
        >
          <RectangleGroupIcon aria-hidden />
          {t('e2ePro.companionSplit')}
        </button>
      </div>
    </div>
  )
}

export function E2eKpiSummaryBar({
  routeCount,
  linkedBackendTraceCount,
  totalBackendCount,
  p95RouteMs,
  errorEntryCount,
}: {
  routeCount: number
  linkedBackendTraceCount: number
  totalBackendCount: number
  p95RouteMs: number | null
  errorEntryCount: number
}) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  return (
    <div className="biu-diag-grid-4" data-testid="diag-e2e-kpis">
      <div className="biu-diag-card is-flat" data-testid="diag-e2e-kpi-routes">
        <span className="biu-diag-card-label">{t('e2e.kpiRoutes')}</span>
        <div className="biu-diag-kpi-val">{formatCount(routeCount)}</div>
      </div>
      <div className="biu-diag-card is-flat" data-testid="diag-e2e-kpi-linked">
        <span className="biu-diag-card-label">{t('e2e.kpiLinkedTraces')}</span>
        <div className="biu-diag-kpi-val">
          {formatCount(linkedBackendTraceCount)} / {formatCount(totalBackendCount)}
        </div>
      </div>
      <div className="biu-diag-card is-flat" data-testid="diag-e2e-kpi-p95">
        <span className="biu-diag-card-label">{t('e2e.kpiP95Latency')}</span>
        <div
          className={`biu-diag-kpi-val${
            p95RouteMs != null && p95RouteMs >= 1000
              ? ' is-danger'
              : p95RouteMs != null && p95RouteMs >= SLOW_ROUTE_LATENCY_MS
                ? ' is-warn'
                : ''
          }`}
        >
          {formatMs(p95RouteMs)}
        </div>
      </div>
      <div className="biu-diag-card is-flat" data-testid="diag-e2e-kpi-errors">
        <span className="biu-diag-card-label">{t('e2e.kpiErrors')}</span>
        <div className={`biu-diag-kpi-val${errorEntryCount > 0 ? ' is-danger' : ' is-ok'}`}>
          {formatCount(errorEntryCount)}
        </div>
      </div>
    </div>
  )
}

export function E2eFilterToolbar({
  searchText,
  activeSqlFilter,
  filterMode,
  routeFilter,
  totalEntriesCount,
  routeOptions,
  onSearchChange,
  onClearSqlFilter,
  onRouteFilterChange,
  onFilterModeChange,
  onClearAllFilters,
}: {
  searchText: string
  activeSqlFilter: string
  filterMode: E2eFilterMode
  routeFilter: string
  totalEntriesCount: number
  routeOptions: readonly [string, number][]
  onSearchChange: (val: string) => void
  onClearSqlFilter: () => void
  onRouteFilterChange: (route: string) => void
  onFilterModeChange: (mode: E2eFilterMode) => void
  onClearAllFilters: () => void
}) {
  const t = useT(DIAGNOSTICS_I18N_NS)

  const filterLabel = (mode: E2eFilterMode): string => {
    if (mode === 'slow') return t('e2e.filterSlow')
    if (mode === 'errors') return t('e2e.filterErrors')
    if (mode === 'sql') return t('e2e.filterSql')
    if (mode === 'agent') return t('e2e.filterAgent')
    return t('e2e.filterAll')
  }

  return (
    <div className="biu-diag-toolbar">
      <div className="biu-diag-controls" style={{ flex: 1 }}>
        <input
          type="search"
          className="biu-diag-input"
          style={{ flex: 1, minWidth: 200 }}
          data-testid="diag-e2e-search"
          placeholder={t('e2e.searchPlaceholder')}
          value={searchText}
          onChange={(e) => onSearchChange(e.target.value)}
        />
        {activeSqlFilter ? (
          <span className="biu-e2e-sql-pill" data-testid="diag-e2e-sql-filter-pill">
            <span>{t('e2ePro.activeSqlFilter')}:</span>
            <span className="biu-e2e-sql-pill-text" title={activeSqlFilter}>
              {activeSqlFilter}
            </span>
            <button
              type="button"
              className="biu-e2e-sql-pill-clear"
              data-testid="diag-e2e-clear-sql-filter"
              aria-label={t('common.clear')}
              onClick={onClearSqlFilter}
            >
              ×
            </button>
          </span>
        ) : null}
        <select
          className="biu-diag-select"
          aria-label={t('e2e.routeSelectAria')}
          data-testid="diag-e2e-route-select"
          value={routeFilter}
          onChange={(e) => onRouteFilterChange(e.target.value)}
        >
          <option value="">{t('e2e.routeAll', { count: totalEntriesCount })}</option>
          {routeOptions.map(([route, cnt]) => (
            <option key={route} value={route}>
              {route} ({cnt})
            </option>
          ))}
        </select>
        {searchText || filterMode !== 'all' || routeFilter || activeSqlFilter ? (
          <button
            type="button"
            className="biu-diag-btn"
            data-testid="diag-e2e-clear-filters"
            onClick={onClearAllFilters}
          >
            {t('common.clear')}
          </button>
        ) : null}
      </div>

      <div className="biu-diag-seg" role="group" aria-label={t('e2e.filterAria')}>
        {FILTER_MODES.map((mode) => (
          <button
            key={mode}
            type="button"
            data-testid={`diag-e2e-filter-${mode}`}
            className={`biu-diag-seg-btn${filterMode === mode ? ' is-active' : ''}`}
            onClick={() => onFilterModeChange(mode)}
          >
            {filterLabel(mode)}
          </button>
        ))}
      </div>
    </div>
  )
}
