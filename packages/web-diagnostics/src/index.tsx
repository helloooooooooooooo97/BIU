import { useEffect, useState, type ComponentType } from 'react'
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CpuChipIcon,
  ExclamationTriangleIcon,
} from '@heroicons/react/24/outline'
import { useT } from '@biu/public-i18n/react'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { readStorageString, writeStorageString } from '@biu/web-client/client-storage'
import { flushPerfRum } from '@biu/web-client/perf-rum'
import {
  captureCpuProfile,
  exportDiagnosticsBundle,
  fetchDiagnosticsSnapshot,
  resetDiagnosticsMetrics,
} from './api.ts'
import { DiagnosticsCachesHeapTab } from './caches-heap-tab.tsx'
import { DiagnosticsCpuFlamegraphTab } from './cpu-flamegraph.tsx'
import { DiagnosticsE2eTracesTab } from './e2e-traces-tab.tsx'
import { DIAGNOSTICS_I18N_NS, ensureDiagnosticsLocales } from './locales/index.ts'
import { DiagnosticsLogsErrorsTab } from './logs-errors-tab.tsx'
import { DiagnosticsOverviewTab } from './overview-tab.tsx'
import { DiagnosticsSlowSqlTab } from './slow-sql-tab.tsx'
import { DiagnosticsSlowTracesTab } from './slow-traces-tab.tsx'
import { readLiveBrowserRouteTraces } from './span-utils.ts'
import { DiagnosticsStallsTenantsTab } from './stalls-tenants-tab.tsx'
import { ensureDiagnosticsStyle } from './styles.ts'
import { consumePendingObservabilityTarget, stashPendingObservabilityTarget } from './target.ts'
import {
  formatBytes,
  formatClock,
  formatMs,
  formatUptime,
  HEALTH_TONES,
  type CapturedCpuProfileBundle,
  type DiagnosticsRefreshInterval,
  type DiagnosticsSnapshot,
  type DiagnosticsTab,
  type DiagnosticsWindow,
  type OpenObservabilityTabDetail,
} from './types.ts'

export type {
  CapturedCpuProfileBundle,
  ClientRouteFetchItem,
  ClientRouteTraceSample,
  DiagnosticsClientErrorItem,
  DiagnosticsHealth,
  DiagnosticsRefreshInterval,
  DiagnosticsServerLogItem,
  DiagnosticsSnapshot,
  DiagnosticsTab,
  DiagnosticsTraceItem,
  DiagnosticsTraceLookupPayload,
  DiagnosticsTraceSpan,
  DiagnosticsWindow,
  OpenObservabilityTabDetail,
  SqlExplainResult,
  SqlExplainStep,
  TraceSpanKind,
  V8CpuProfile,
  V8CpuProfileCallFrame,
  V8CpuProfileNode,
} from './types.ts'

export { consumePendingObservabilityTarget, stashPendingObservabilityTarget }

ensureDiagnosticsLocales()

const STORAGE_WINDOW_KEY = 'biu.diagnostics.window'
const STORAGE_REFRESH_KEY = 'biu.diagnostics.refreshMs'

const WINDOW_OPTIONS: DiagnosticsWindow[] = ['5m', '15m', '60m']
const REFRESH_VALUES: DiagnosticsRefreshInterval[] = [0, 2000, 5000]

interface E2eTracesTabCompatProps {
  snapshot: DiagnosticsSnapshot
  initialNavId?: string
  initialTraceId?: string
  initialSqlFilter?: string
  onInitialTargetConsumed?: () => void
  onClearInitialSqlFilter?: () => void
  onInspectSlowTrace?: (traceId: string) => void
}

interface SlowSqlTabCompatProps {
  snapshot: DiagnosticsSnapshot
  onFilterSqlInE2e?: (fingerprint: string) => void
}

const E2eTracesTabView = DiagnosticsE2eTracesTab as ComponentType<E2eTracesTabCompatProps>
const SlowSqlTabView = DiagnosticsSlowSqlTab as ComponentType<SlowSqlTabCompatProps>

function readInitialWindow(): DiagnosticsWindow {
  const saved = readStorageString(STORAGE_WINDOW_KEY)
  if (saved === '5m' || saved === '15m' || saved === '60m') return saved
  return '15m'
}

function readInitialRefresh(): DiagnosticsRefreshInterval {
  const saved = readStorageString(STORAGE_REFRESH_KEY)
  if (saved === '0') return 0
  if (saved === '2000') return 2000
  if (saved === '5000') return 5000
  return 5000
}

function flushRumSafely(): void {
  try {
    flushPerfRum()
  } catch {
    // ignore non-critical RUM flush errors
  }
}

function computeE2eTabCount(snapshot: DiagnosticsSnapshot | null, liveRoutesCount: number): number | undefined {
  if (!snapshot) return undefined
  let serverRouteCount = 0
  if (Array.isArray(snapshot.routeTraces)) {
    serverRouteCount = snapshot.routeTraces.length
  } else if (Array.isArray(snapshot.rum?.routeTraces)) {
    serverRouteCount = snapshot.rum.routeTraces.length
  }
  const routeTotal = serverRouteCount > 0 ? serverRouteCount : liveRoutesCount
  const recentTotal = Array.isArray(snapshot.recentTraces) ? snapshot.recentTraces.length : 0
  const maxTotal = Math.max(routeTotal, recentTotal)
  return maxTotal > 0 ? maxTotal : undefined
}

function resolveElP95ToneClass(p95Ms: number): string {
  if (p95Ms >= 100) return ' is-danger'
  if (p95Ms >= 40) return ' is-warn'
  return ''
}

export interface ObservabilityWorkbenchTabProps {
  paneId?: string
  active?: boolean
  initialTab?: DiagnosticsTab
  initialTraceId?: string
  initialNavId?: string
  initialSqlFilter?: string
  mode?: 'workbench' | 'settings'
  onOpenInWorkbench?: (target?: {
    tab?: DiagnosticsTab
    traceId?: string
    navId?: string
    sqlFilter?: string
  }) => void
}

export function ObservabilityWorkbenchTab({
  paneId,
  active = true,
  initialTab,
  initialTraceId,
  initialNavId,
  initialSqlFilter,
  mode = 'workbench',
  onOpenInWorkbench,
}: ObservabilityWorkbenchTabProps) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  const isWorkbench = mode === 'workbench'
  const isActive = isWorkbench ? active !== false : true

  const [windowSize, setWindowSize] = useState<DiagnosticsWindow>(readInitialWindow)
  const [refreshMs, setRefreshMs] = useState<DiagnosticsRefreshInterval>(readInitialRefresh)
  const [activeTab, setActiveTab] = useState<DiagnosticsTab>(
    () => initialTab ?? (isWorkbench ? 'e2e-traces' : 'overview'),
  )
  const [pendingTraceId, setPendingTraceId] = useState(() => initialTraceId?.trim() ?? '')
  const [pendingNavId, setPendingNavId] = useState(() => initialNavId?.trim() ?? '')
  const [pendingSqlFilter, setPendingSqlFilter] = useState<string>(() => initialSqlFilter?.trim() ?? '')
  const [activeSqlCorrelation, setActiveSqlCorrelation] = useState<string>(() => initialSqlFilter?.trim() ?? '')
  const [latestCpuProfile, setLatestCpuProfile] = useState<CapturedCpuProfileBundle | null>(null)
  const [reasonsExpanded, setReasonsExpanded] = useState(false)
  const [refreshTick, setRefreshTick] = useState(0)

  const [snapshot, setSnapshot] = useState<DiagnosticsSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [forbidden, setForbidden] = useState(false)
  const [notice, setNotice] = useState('')
  const [busyAction, setBusyAction] = useState<'' | 'export' | 'cpu' | 'reset'>('')

  const applyOpenTarget = (detail: OpenObservabilityTabDetail | null | undefined) => {
    if (!detail) return
    if (detail.tab) {
      setActiveTab(detail.tab)
    } else if (detail.navId || detail.traceId || detail.sqlFilter) {
      setActiveTab('e2e-traces')
    }
    if (detail.traceId !== undefined) setPendingTraceId(detail.traceId.trim())
    if (detail.navId !== undefined) setPendingNavId(detail.navId.trim())
    if (detail.sqlFilter !== undefined) {
      const cleanSql = detail.sqlFilter.trim()
      setPendingSqlFilter(cleanSql)
      setActiveSqlCorrelation(cleanSql)
    }
  }

  useEffect(() => {
    ensureDiagnosticsStyle()
    flushRumSafely()
    if (!isWorkbench) return
    const stashed = consumePendingObservabilityTarget()
    if (stashed) {
      if (stashed.tab) {
        setActiveTab(stashed.tab)
      } else if (stashed.navId || stashed.traceId || stashed.sqlFilter) {
        setActiveTab('e2e-traces')
      }
      if (stashed.traceId) setPendingTraceId(stashed.traceId.trim())
      if (stashed.navId) setPendingNavId(stashed.navId.trim())
      if (stashed.sqlFilter) {
        const cleanSql = stashed.sqlFilter.trim()
        setPendingSqlFilter(cleanSql)
        setActiveSqlCorrelation(cleanSql)
      }
    }
  }, [isWorkbench])

  useEffect(() => {
    if (initialTab) setActiveTab(initialTab)
  }, [initialTab])

  useEffect(() => {
    if (initialTraceId?.trim()) setPendingTraceId(initialTraceId.trim())
  }, [initialTraceId])

  useEffect(() => {
    if (initialNavId?.trim()) setPendingNavId(initialNavId.trim())
  }, [initialNavId])

  useEffect(() => {
    if (initialSqlFilter?.trim()) {
      const cleanSql = initialSqlFilter.trim()
      setPendingSqlFilter(cleanSql)
      setActiveSqlCorrelation(cleanSql)
    }
  }, [initialSqlFilter])

  useEffect(() => {
    if (!isWorkbench) return
    return onAppEvent('biu:open-observability-tab', (detail) => {
      consumePendingObservabilityTarget()
      applyOpenTarget(detail)
    })
  }, [isWorkbench])

  useEffect(() => {
    let live = true
    const controller = new AbortController()
    setRefreshing(true)

    void fetchDiagnosticsSnapshot(windowSize, controller.signal).then((res) => {
      if (!live) return
      if (res.ok) {
        setSnapshot(res.data)
        setError('')
        setForbidden(false)
      } else if (res.error) {
        setError(res.error)
        setForbidden(res.forbidden)
      }
      setLoading(false)
      setRefreshing(false)
    })

    return () => {
      live = false
      controller.abort()
    }
  }, [windowSize, refreshTick])

  useEffect(() => {
    if (!isActive || refreshMs <= 0 || forbidden) return
    const timer = setInterval(() => {
      setRefreshTick((n) => n + 1)
    }, refreshMs)
    return () => clearInterval(timer)
  }, [isActive, refreshMs, forbidden])

  const handleSelectWindow = (next: DiagnosticsWindow) => {
    setWindowSize(next)
    writeStorageString(STORAGE_WINDOW_KEY, next)
  }

  const handleSelectRefresh = (next: DiagnosticsRefreshInterval) => {
    setRefreshMs(next)
    writeStorageString(STORAGE_REFRESH_KEY, String(next))
  }

  const handleManualRefresh = () => {
    flushRumSafely()
    setError('')
    setNotice('')
    setRefreshTick((n) => n + 1)
  }

  const handleExport = async () => {
    setBusyAction('export')
    setError('')
    setNotice('')
    const res = await exportDiagnosticsBundle()
    if (res.ok) {
      setNotice(t('notice.exported', { filename: res.data.filename }))
    } else {
      setError(res.error)
      if (res.forbidden) setForbidden(true)
    }
    setBusyAction('')
  }

  const handleCaptureCpu = async (durationSec = 10) => {
    const sec = typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 10
    setBusyAction('cpu')
    setError('')
    setNotice('')
    const res = await captureCpuProfile(sec, { download: !isWorkbench })
    if (res.ok) {
      setLatestCpuProfile(res.data)
      if (isWorkbench) {
        setActiveTab('cpu-profiler')
        setNotice(t('notice.cpuProfiledInApp', { duration: sec, filename: res.data.filename }))
      } else {
        setNotice(t('notice.cpuProfiled', { filename: res.data.filename }))
      }
      setRefreshTick((n) => n + 1)
    } else {
      setError(res.error)
      if (res.forbidden) setForbidden(true)
    }
    setBusyAction('')
  }

  const handleReset = async () => {
    setBusyAction('reset')
    setError('')
    setNotice('')
    const res = await resetDiagnosticsMetrics()
    if (res.ok) {
      setNotice(t('notice.reset'))
      setRefreshTick((n) => n + 1)
    } else {
      setError(res.error)
      if (res.forbidden) setForbidden(true)
    }
    setBusyAction('')
  }

  const handleLookupTrace = (traceId: string) => {
    const clean = traceId.trim()
    if (!clean) return
    setPendingTraceId(clean)
    setActiveTab('slow-traces')
  }

  const handleViewRouteE2e = (target: { navId?: string; traceId?: string }) => {
    const nav = target.navId?.trim() ?? ''
    const tr = target.traceId?.trim() ?? ''
    if (!nav && !tr) return
    setPendingNavId(nav)
    setPendingTraceId(tr)
    setActiveTab('e2e-traces')
  }

  const handleFilterSqlInE2e = (fingerprint: string) => {
    const clean = fingerprint.trim()
    setPendingSqlFilter(clean)
    setActiveSqlCorrelation(clean)
    setActiveTab('e2e-traces')
  }

  const handleSelectTab = (tabKey: DiagnosticsTab) => {
    if (tabKey !== 'slow-traces' && tabKey !== 'e2e-traces') {
      setPendingTraceId('')
      setPendingNavId('')
    }
    if (tabKey !== 'e2e-traces') {
      setPendingSqlFilter('')
      setActiveSqlCorrelation('')
    }
    setActiveTab(tabKey)
  }

  const handleOpenInWorkbench = () => {
    const target: OpenObservabilityTabDetail = {
      tab: activeTab,
      ...(pendingTraceId ? { traceId: pendingTraceId } : {}),
      ...(pendingNavId ? { navId: pendingNavId } : {}),
      ...(pendingSqlFilter ? { sqlFilter: pendingSqlFilter } : {}),
    }
    stashPendingObservabilityTarget(target)
    emitAppEvent('biu:open-observability-tab', target)
    onOpenInWorkbench?.(target)
  }

  const healthTone = snapshot ? HEALTH_TONES[snapshot.health] : null
  const healthLabel = snapshot ? t(`health.${snapshot.health}`) : ''
  const isProfiling = busyAction === 'cpu' || Boolean(snapshot?.profiler.cpuProfiling)
  const refreshOptions: Array<{ value: DiagnosticsRefreshInterval; label: string }> = REFRESH_VALUES.map((value) => ({
    value,
    label: value === 0 ? t('refresh.off') : `${value / 1000}s`,
  }))
  const logsErrorsCount = snapshot
    ? (snapshot.recentLogs?.length ?? 0) + (snapshot.clientErrors?.length ?? 0)
    : undefined
  const liveRoutesCount = readLiveBrowserRouteTraces().length
  const e2eCount = computeE2eTabCount(snapshot, liveRoutesCount)

  const tabs: Array<{ key: DiagnosticsTab; label: string; count?: number }> = [
    { key: 'e2e-traces', label: t('tab.e2eTraces'), count: e2eCount },
    { key: 'overview', label: t('tab.overview') },
    { key: 'slow-sql', label: t('tab.slowSql'), count: snapshot?.sqlite.topSlowSql.length },
    { key: 'slow-traces', label: t('tab.slowTraces'), count: snapshot?.slowTraces.length },
    { key: 'cpu-profiler', label: t('tab.cpuProfiler'), count: latestCpuProfile ? 1 : undefined },
    { key: 'stalls-tenants', label: t('tab.stallsTenants'), count: snapshot?.stallSnapshots.length },
    { key: 'caches-heap', label: t('tab.cachesHeap'), count: snapshot?.caches.length },
    { key: 'logs-errors', label: t('tab.logsErrors'), count: logsErrorsCount },
  ]

  const renderActiveTabContent = (snap: DiagnosticsSnapshot) => (
    <>
      {activeTab === 'e2e-traces' ? (
        <E2eTracesTabView
          snapshot={snap}
          initialNavId={pendingNavId}
          initialTraceId={pendingTraceId}
          initialSqlFilter={pendingSqlFilter}
          onInitialTargetConsumed={() => {
            setPendingNavId('')
            setPendingTraceId('')
          }}
          onClearInitialSqlFilter={() => setPendingSqlFilter('')}
          onInspectSlowTrace={handleLookupTrace}
        />
      ) : null}
      {activeTab === 'overview' ? (
        <DiagnosticsOverviewTab
          snapshot={snap}
          onLookupTrace={handleLookupTrace}
          onViewRouteE2e={handleViewRouteE2e}
        />
      ) : null}
      {activeTab === 'slow-sql' ? (
        <SlowSqlTabView snapshot={snap} onFilterSqlInE2e={handleFilterSqlInE2e} />
      ) : null}
      {activeTab === 'slow-traces' ? (
        <DiagnosticsSlowTracesTab
          snapshot={snap}
          initialTraceId={pendingTraceId}
          onInitialTraceConsumed={() => setPendingTraceId('')}
          onViewRouteE2e={handleViewRouteE2e}
        />
      ) : null}
      {activeTab === 'cpu-profiler' ? (
        <DiagnosticsCpuFlamegraphTab
          snapshot={snap}
          latestBundle={latestCpuProfile}
          isProfiling={isProfiling}
          onCaptureProfile={handleCaptureCpu}
          onBundleLoaded={(bundle) => setLatestCpuProfile(bundle)}
        />
      ) : null}
      {activeTab === 'stalls-tenants' ? <DiagnosticsStallsTenantsTab snapshot={snap} /> : null}
      {activeTab === 'caches-heap' ? <DiagnosticsCachesHeapTab snapshot={snap} /> : null}
      {activeTab === 'logs-errors' ? (
        <DiagnosticsLogsErrorsTab
          snapshot={snap}
          onLookupTrace={handleLookupTrace}
          onViewRouteE2e={handleViewRouteE2e}
        />
      ) : null}
    </>
  )

  const renderStatusBanners = () => (
    <>
      {forbidden ? (
        <div className="biu-diag-banner is-danger" data-testid="diag-forbidden-banner">
          <div className="biu-diag-banner-title">{t('banner.forbiddenTitle')}</div>
          <div>{error || t('banner.forbiddenFallback')}</div>
        </div>
      ) : error ? (
        <div className="biu-diag-banner is-danger" data-testid="diag-error-banner">
          {error}
        </div>
      ) : null}

      {notice ? (
        <div className="biu-diag-banner is-info" data-testid="diag-notice-banner">
          {notice}
        </div>
      ) : null}

      {loading && !snapshot ? (
        <div className="biu-diag-empty" data-testid="diag-loading">
          {t('loading')}
        </div>
      ) : null}
    </>
  )

  if (isWorkbench) {
    return (
      <div
        className="biu-diag-root is-workbench"
        data-observability-workbench=""
        data-pane-id={paneId}
        data-active={String(isActive)}
        data-sql-correlation={activeSqlCorrelation || undefined}
      >
        <header className="biu-diag-ide-topbar" data-testid="diag-ide-topbar">
          <div className="biu-diag-ide-topbar-left">
            {healthTone ? (
              <span
                className={`biu-diag-health is-${healthTone}${refreshing ? ' is-pulsing' : ''}`}
                data-testid="diag-health-badge"
                data-health={snapshot?.health}
              >
                <span className="biu-diag-health-dot" aria-hidden />
                {healthLabel}
              </span>
            ) : (
              <span className="biu-diag-ide-brand">{t('header.workbenchTitle')}</span>
            )}

            {snapshot ? (
              <div className="biu-diag-ide-tabs" role="tablist" aria-label={t('tabsAria')}>
                {tabs.map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={activeTab === tab.key}
                    data-testid={`diag-tab-btn-${tab.key}`}
                    className={`biu-diag-ide-tab${activeTab === tab.key ? ' is-active' : ''}`}
                    onClick={() => handleSelectTab(tab.key)}
                  >
                    <span>{tab.label}</span>
                    {typeof tab.count === 'number' && tab.count > 0 ? (
                      <span className="biu-diag-tab-count">{tab.count}</span>
                    ) : null}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <div className="biu-diag-ide-topbar-right">
            <div className="biu-diag-seg" role="group" aria-label={t('toolbar.window')}>
              {WINDOW_OPTIONS.map((win) => (
                <button
                  key={win}
                  type="button"
                  data-testid={`diag-window-${win}`}
                  className={`biu-diag-seg-btn${windowSize === win ? ' is-active' : ''}`}
                  onClick={() => handleSelectWindow(win)}
                >
                  {win}
                </button>
              ))}
            </div>

            <div className="biu-diag-seg" role="group" aria-label={t('toolbar.autoRefreshAria')}>
              {refreshOptions.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  data-testid={`diag-refresh-${opt.value}`}
                  className={`biu-diag-seg-btn${refreshMs === opt.value ? ' is-active' : ''}`}
                  onClick={() => handleSelectRefresh(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              className="biu-diag-btn is-icon-only"
              data-testid="diag-manual-refresh-btn"
              title={t('action.refresh')}
              aria-label={t('action.refresh')}
              disabled={loading || refreshing}
              onClick={handleManualRefresh}
            >
              <ArrowPathIcon className={refreshing ? 'biu-diag-spin' : undefined} aria-hidden />
            </button>

            <span className="biu-diag-ide-divider" aria-hidden />

            <button
              type="button"
              className="biu-diag-btn is-primary"
              data-testid="diag-cpu-profile-btn"
              title={t('action.captureCpu')}
              disabled={Boolean(busyAction) || isProfiling || forbidden}
              onClick={() => void handleCaptureCpu(10)}
            >
              <CpuChipIcon aria-hidden />
              {isProfiling ? t('action.profiling') : t('action.captureCpuShort')}
            </button>

            <button
              type="button"
              className="biu-diag-btn"
              data-testid="diag-export-btn"
              title={t('action.export')}
              disabled={Boolean(busyAction) || forbidden}
              onClick={() => void handleExport()}
            >
              <ArrowDownTrayIcon aria-hidden />
              {busyAction === 'export' ? t('action.exporting') : t('action.exportShort')}
            </button>

            <button
              type="button"
              className="biu-diag-btn is-danger"
              data-testid="diag-reset-btn"
              title={t('action.reset')}
              disabled={Boolean(busyAction) || forbidden}
              onClick={() => void handleReset()}
            >
              {busyAction === 'reset' ? t('action.resetting') : t('action.resetShort')}
            </button>
          </div>
        </header>

        <div className="biu-diag-ide-body" data-testid="diag-ide-body">
          {snapshot && snapshot.healthReasons.length > 0 ? (
            <div
              className={`biu-diag-health-strip ${snapshot.health === 'critical' ? 'is-danger' : 'is-warn'}`}
              data-testid="diag-health-reasons"
            >
              <div className="biu-diag-health-strip-row">
                <div className="biu-diag-health-strip-main">
                  <span className="biu-diag-health-strip-title">
                    <ExclamationTriangleIcon width={13} height={13} aria-hidden />
                    <span>{t('banner.healthReasons', { count: snapshot.healthReasons.length })}</span>
                  </span>
                  {!reasonsExpanded ? (
                    <span className="biu-diag-health-strip-preview">
                      {snapshot.healthReasons.join(' · ')}
                    </span>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="biu-diag-health-strip-toggle"
                  data-testid="diag-health-reasons-toggle"
                  aria-expanded={reasonsExpanded}
                  onClick={() => setReasonsExpanded((prev) => !prev)}
                >
                  {reasonsExpanded ? (
                    <ChevronDownIcon width={12} height={12} aria-hidden />
                  ) : (
                    <ChevronRightIcon width={12} height={12} aria-hidden />
                  )}
                  {reasonsExpanded ? t('banner.collapseReasons') : t('banner.expandReasons')}
                </button>
              </div>
              {reasonsExpanded ? (
                <ul className="biu-diag-banner-list">
                  {snapshot.healthReasons.map((reason, idx) => (
                    <li key={`${idx}-${reason}`}>{reason}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          {renderStatusBanners()}

          {snapshot ? renderActiveTabContent(snapshot) : null}
        </div>

        {snapshot ? (
          <footer
            className="biu-diag-ide-statusbar"
            data-testid="diag-runtime-badges"
            aria-label={t('statusBar.runtimeInfo')}
          >
            <div className="biu-diag-statusbar-group">
              <span className="biu-diag-statusbar-item">
                <span className="biu-diag-statusbar-key">Profile</span>
                <span className="biu-diag-statusbar-val">{snapshot.runtime.profile}</span>
              </span>
              <span className="biu-diag-statusbar-sep" aria-hidden />
              <span className="biu-diag-statusbar-item">
                <span className="biu-diag-statusbar-key">Uptime</span>
                <span className="biu-diag-statusbar-val">{formatUptime(snapshot.runtime.uptimeSec)}</span>
              </span>
              <span className="biu-diag-statusbar-sep" aria-hidden />
              <span className="biu-diag-statusbar-item">
                <span className="biu-diag-statusbar-key">Node</span>
                <span className="biu-diag-statusbar-val">{snapshot.runtime.nodeVersion}</span>
              </span>
              <span className="biu-diag-statusbar-sep" aria-hidden />
              <span className="biu-diag-statusbar-item">
                <span className="biu-diag-statusbar-key">PID</span>
                <span className="biu-diag-statusbar-val">{snapshot.runtime.pid}</span>
              </span>
              <span className="biu-diag-statusbar-sep" aria-hidden />
              <span className="biu-diag-statusbar-item">
                <span className="biu-diag-statusbar-key">UV_THREADPOOL_SIZE</span>
                <span className="biu-diag-statusbar-val">{snapshot.runtime.uvThreadpoolSize}</span>
              </span>
            </div>

            <div className="biu-diag-statusbar-group">
              <span className="biu-diag-statusbar-item" data-testid="diag-statusbar-heap">
                <span className="biu-diag-statusbar-key">{t('statusBar.heap')}</span>
                <span className="biu-diag-statusbar-val">{formatBytes(snapshot.runtime.memory.heapUsedBytes)}</span>
              </span>
              <span className="biu-diag-statusbar-sep" aria-hidden />
              <span className="biu-diag-statusbar-item" data-testid="diag-statusbar-el">
                <span className="biu-diag-statusbar-key">{t('statusBar.elP95')}</span>
                <span
                  className={`biu-diag-statusbar-val${resolveElP95ToneClass(snapshot.runtime.eventLoop.p95Ms)}`}
                >
                  {formatMs(snapshot.runtime.eventLoop.p95Ms)}
                </span>
              </span>
              <span className="biu-diag-statusbar-sep" aria-hidden />
              <span className="biu-diag-statusbar-item" data-testid="diag-statusbar-inflight">
                <span className="biu-diag-statusbar-key">{t('statusBar.inFlight')}</span>
                <span className="biu-diag-statusbar-val">{snapshot.http.inFlight}</span>
              </span>
              <span className="biu-diag-statusbar-sep" aria-hidden />
              <span className="biu-diag-statusbar-item" data-testid="diag-statusbar-ws">
                <span className="biu-diag-statusbar-key">{t('statusBar.ws')}</span>
                <span className="biu-diag-statusbar-val">{snapshot.ws.connections}</span>
              </span>
              <span className="biu-diag-statusbar-sep" aria-hidden />
              <span className="biu-diag-statusbar-updated" data-testid="diag-updated-at">
                {refreshing ? <ArrowPathIcon className="biu-diag-spin" aria-hidden /> : null}
                {t('header.updatedAt', { time: formatClock(snapshot.ts) })}
              </span>
            </div>
          </footer>
        ) : null}
      </div>
    )
  }

  return (
    <div
      className="biu-diag-root"
      data-settings-diagnostics=""
      data-pane-id={paneId}
      data-sql-correlation={activeSqlCorrelation || undefined}
    >
      <div className="biu-diag-head">
        <div className="biu-diag-head-top">
          <div>
            <div className="biu-diag-title-row">
              <h3 className="settings-account-title">{t('header.title')}</h3>
              {healthTone ? (
                <span
                  className={`biu-diag-health is-${healthTone}${refreshing ? ' is-pulsing' : ''}`}
                  data-testid="diag-health-badge"
                  data-health={snapshot?.health}
                >
                  <span className="biu-diag-health-dot" aria-hidden />
                  {healthLabel}
                </span>
              ) : null}
              {snapshot ? (
                <span className="biu-diag-muted" data-testid="diag-updated-at">
                  {t('header.updatedAt', { time: formatClock(snapshot.ts) })}
                </span>
              ) : null}
            </div>
            <p className="settings-account-lead">{t('header.lead')}</p>
          </div>

          <div className="biu-diag-controls">
            <button
              type="button"
              className="biu-diag-btn is-primary"
              data-testid="diag-open-workbench-tab-btn"
              onClick={handleOpenInWorkbench}
            >
              <ArrowTopRightOnSquareIcon aria-hidden />
              {t('action.openInTab')}
            </button>
            <button
              type="button"
              className="biu-diag-btn"
              data-testid="diag-export-btn"
              disabled={Boolean(busyAction) || forbidden}
              onClick={() => void handleExport()}
            >
              <ArrowDownTrayIcon aria-hidden />
              {busyAction === 'export' ? t('action.exporting') : t('action.export')}
            </button>
            <button
              type="button"
              className="biu-diag-btn is-primary"
              data-testid="diag-cpu-profile-btn"
              disabled={Boolean(busyAction) || isProfiling || forbidden}
              onClick={() => void handleCaptureCpu(10)}
            >
              <CpuChipIcon aria-hidden />
              {isProfiling ? t('action.profiling') : t('action.captureCpu')}
            </button>
            <button
              type="button"
              className="biu-diag-btn is-danger"
              data-testid="diag-reset-btn"
              disabled={Boolean(busyAction) || forbidden}
              onClick={() => void handleReset()}
            >
              {busyAction === 'reset' ? t('action.resetting') : t('action.reset')}
            </button>
          </div>
        </div>

        {snapshot ? (
          <div className="biu-diag-runtime-badges" data-testid="diag-runtime-badges">
            <span className="biu-diag-pill">
              <span className="biu-diag-pill-label">Profile</span>
              <span className="biu-diag-pill-val">{snapshot.runtime.profile}</span>
            </span>
            <span className="biu-diag-pill">
              <span className="biu-diag-pill-label">Uptime</span>
              <span className="biu-diag-pill-val">{formatUptime(snapshot.runtime.uptimeSec)}</span>
            </span>
            <span className="biu-diag-pill">
              <span className="biu-diag-pill-label">Node</span>
              <span className="biu-diag-pill-val">{snapshot.runtime.nodeVersion}</span>
            </span>
            <span className="biu-diag-pill">
              <span className="biu-diag-pill-label">PID</span>
              <span className="biu-diag-pill-val">{snapshot.runtime.pid}</span>
            </span>
            <span className="biu-diag-pill">
              <span className="biu-diag-pill-label">UV_THREADPOOL_SIZE</span>
              <span className="biu-diag-pill-val">{snapshot.runtime.uvThreadpoolSize}</span>
            </span>
          </div>
        ) : null}

        <div className="biu-diag-toolbar">
          <div className="biu-diag-controls">
            <span className="biu-diag-select-label">{t('toolbar.window')}</span>
            <div className="biu-diag-seg" role="group" aria-label={t('toolbar.window')}>
              {WINDOW_OPTIONS.map((win) => (
                <button
                  key={win}
                  type="button"
                  data-testid={`diag-window-${win}`}
                  className={`biu-diag-seg-btn${windowSize === win ? ' is-active' : ''}`}
                  onClick={() => handleSelectWindow(win)}
                >
                  {win}
                </button>
              ))}
            </div>

            <span className="biu-diag-select-label">{t('toolbar.autoRefresh')}</span>
            <div className="biu-diag-seg" role="group" aria-label={t('toolbar.autoRefreshAria')}>
              {refreshOptions.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  data-testid={`diag-refresh-${opt.value}`}
                  className={`biu-diag-seg-btn${refreshMs === opt.value ? ' is-active' : ''}`}
                  onClick={() => handleSelectRefresh(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            className="biu-diag-btn"
            data-testid="diag-manual-refresh-btn"
            disabled={loading || refreshing}
            onClick={handleManualRefresh}
          >
            <ArrowPathIcon className={refreshing ? 'biu-diag-spin' : undefined} aria-hidden />
            {t('action.refresh')}
          </button>
        </div>
      </div>

      {snapshot && snapshot.healthReasons.length > 0 ? (
        <div
          className={`biu-diag-banner ${snapshot.health === 'critical' ? 'is-danger' : 'is-warn'}`}
          data-testid="diag-health-reasons"
        >
          <div className="biu-diag-banner-title">
            <ExclamationTriangleIcon width={14} height={14} aria-hidden />
            <span>{t('banner.healthReasons', { count: snapshot.healthReasons.length })}</span>
          </div>
          <ul className="biu-diag-banner-list">
            {snapshot.healthReasons.map((reason, idx) => (
              <li key={`${idx}-${reason}`}>{reason}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {renderStatusBanners()}

      {snapshot ? (
        <>
          <div className="biu-diag-tabs" role="tablist" aria-label={t('tabsAria')}>
            {tabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.key}
                data-testid={`diag-tab-btn-${tab.key}`}
                className={`biu-diag-tab${activeTab === tab.key ? ' is-active' : ''}`}
                onClick={() => handleSelectTab(tab.key)}
              >
                <span>{tab.label}</span>
                {typeof tab.count === 'number' && tab.count > 0 ? (
                  <span className="biu-diag-tab-count">{tab.count}</span>
                ) : null}
              </button>
            ))}
          </div>

          {renderActiveTabContent(snapshot)}
        </>
      ) : null}
    </div>
  )
}

export function ShellSettingsDiagnostics(
  props: Omit<ObservabilityWorkbenchTabProps, 'mode'> = {},
) {
  return <ObservabilityWorkbenchTab {...props} mode="settings" />
}
