import { useEffect, useState } from 'react'
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  CpuChipIcon,
  ExclamationTriangleIcon,
} from '@heroicons/react/16/solid'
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
import { DiagnosticsE2eTracesTab } from './e2e-traces-tab.tsx'
import { DIAGNOSTICS_I18N_NS, ensureDiagnosticsLocales } from './locales/index.ts'
import { DiagnosticsLogsErrorsTab } from './logs-errors-tab.tsx'
import { DiagnosticsOverviewTab } from './overview-tab.tsx'
import { DiagnosticsSlowSqlTab } from './slow-sql-tab.tsx'
import { DiagnosticsSlowTracesTab } from './slow-traces-tab.tsx'
import { readLiveBrowserRouteTraces } from './span-utils.ts'
import { DiagnosticsStallsTenantsTab } from './stalls-tenants-tab.tsx'
import { ensureDiagnosticsStyle } from './styles.ts'
import {
  formatClock,
  formatUptime,
  HEALTH_TONES,
  type DiagnosticsRefreshInterval,
  type DiagnosticsSnapshot,
  type DiagnosticsTab,
  type DiagnosticsWindow,
  type OpenObservabilityTabDetail,
} from './types.ts'

export type {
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
  TraceSpanKind,
} from './types.ts'

ensureDiagnosticsLocales()

const STORAGE_WINDOW_KEY = 'biu.diagnostics.window'
const STORAGE_REFRESH_KEY = 'biu.diagnostics.refreshMs'

const WINDOW_OPTIONS: DiagnosticsWindow[] = ['5m', '15m', '60m']
const REFRESH_VALUES: DiagnosticsRefreshInterval[] = [0, 2000, 5000]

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

function consumePendingObservabilityTarget(): OpenObservabilityTabDetail | null {
  const cur = pendingObservabilityTarget
  pendingObservabilityTarget = null
  if (!cur || cur.expiresAt < Date.now()) return null
  return cur.detail
}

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

export interface ObservabilityWorkbenchTabProps {
  paneId?: string
  active?: boolean
  initialTab?: DiagnosticsTab
  initialTraceId?: string
  initialNavId?: string
  mode?: 'workbench' | 'settings'
  onOpenInWorkbench?: (target?: { tab?: DiagnosticsTab; traceId?: string; navId?: string }) => void
}

export function ObservabilityWorkbenchTab({
  paneId,
  active = true,
  initialTab,
  initialTraceId,
  initialNavId,
  mode = 'workbench',
  onOpenInWorkbench,
}: ObservabilityWorkbenchTabProps) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  const isWorkbench = mode === 'workbench'
  const isActive = isWorkbench ? active !== false : true

  const [windowSize, setWindowSize] = useState<DiagnosticsWindow>(readInitialWindow)
  const [refreshMs, setRefreshMs] = useState<DiagnosticsRefreshInterval>(readInitialRefresh)
  const [activeTab, setActiveTab] = useState<DiagnosticsTab>(() => initialTab ?? (isWorkbench ? 'e2e-traces' : 'overview'))
  const [pendingTraceId, setPendingTraceId] = useState(() => initialTraceId?.trim() ?? '')
  const [pendingNavId, setPendingNavId] = useState(() => initialNavId?.trim() ?? '')
  const [refreshTick, setRefreshTick] = useState(0)

  const [snapshot, setSnapshot] = useState<DiagnosticsSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [forbidden, setForbidden] = useState(false)
  const [notice, setNotice] = useState('')
  const [busyAction, setBusyAction] = useState<'' | 'export' | 'cpu' | 'reset'>('')

  useEffect(() => {
    ensureDiagnosticsStyle()
    flushRumSafely()
    if (!isWorkbench) return
    const stashed = consumePendingObservabilityTarget()
    if (stashed) {
      if (stashed.tab) setActiveTab(stashed.tab)
      else if (stashed.navId || stashed.traceId) setActiveTab('e2e-traces')
      if (stashed.traceId) setPendingTraceId(stashed.traceId.trim())
      if (stashed.navId) setPendingNavId(stashed.navId.trim())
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
    if (!isWorkbench) return
    return onAppEvent('biu:open-observability-tab', (detail) => {
      consumePendingObservabilityTarget()
      if (!detail) return
      if (detail.tab) {
        setActiveTab(detail.tab)
      } else if (detail.navId || detail.traceId) {
        setActiveTab('e2e-traces')
      }
      if (detail.traceId !== undefined) setPendingTraceId(detail.traceId.trim())
      if (detail.navId !== undefined) setPendingNavId(detail.navId.trim())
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

  const handleCaptureCpu = async () => {
    setBusyAction('cpu')
    setError('')
    setNotice('')
    const res = await captureCpuProfile(10)
    if (res.ok) {
      setNotice(t('notice.cpuProfiled', { filename: res.data.filename }))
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

  const handleOpenInWorkbench = () => {
    const target: OpenObservabilityTabDetail = {
      tab: activeTab,
      ...(pendingTraceId ? { traceId: pendingTraceId } : {}),
      ...(pendingNavId ? { navId: pendingNavId } : {}),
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
    { key: 'stalls-tenants', label: t('tab.stallsTenants'), count: snapshot?.stallSnapshots.length },
    { key: 'caches-heap', label: t('tab.cachesHeap'), count: snapshot?.caches.length },
    { key: 'logs-errors', label: t('tab.logsErrors'), count: logsErrorsCount },
  ]

  return (
    <div
      className={`biu-diag-root${isWorkbench ? ' is-workbench' : ''}`}
      data-settings-diagnostics={isWorkbench ? undefined : ''}
      data-observability-workbench={isWorkbench ? '' : undefined}
      data-pane-id={paneId}
      data-active={isWorkbench ? String(isActive) : undefined}
    >
      <div className="biu-diag-head">
        <div className="biu-diag-head-top">
          <div>
            <div className="biu-diag-title-row">
              <h3 className="settings-account-title">
                {isWorkbench ? t('header.workbenchTitle') : t('header.title')}
              </h3>
              {healthTone ? (
                <span
                  className={`biu-diag-health is-${healthTone}`}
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
            <p className="settings-account-lead">
              {isWorkbench ? t('header.workbenchLead') : t('header.lead')}
            </p>
          </div>

          <div className="biu-diag-controls">
            {!isWorkbench ? (
              <button
                type="button"
                className="biu-diag-btn is-primary"
                data-testid="diag-open-workbench-tab-btn"
                onClick={handleOpenInWorkbench}
              >
                <ArrowTopRightOnSquareIcon aria-hidden />
                {t('action.openInTab')}
              </button>
            ) : null}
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
              onClick={() => void handleCaptureCpu()}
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
                onClick={() => {
                  if (tab.key !== 'slow-traces' && tab.key !== 'e2e-traces') {
                    setPendingTraceId('')
                    setPendingNavId('')
                  }
                  setActiveTab(tab.key)
                }}
              >
                <span>{tab.label}</span>
                {typeof tab.count === 'number' && tab.count > 0 ? (
                  <span className="biu-diag-tab-count">{tab.count}</span>
                ) : null}
              </button>
            ))}
          </div>

          {activeTab === 'e2e-traces' ? (
            <DiagnosticsE2eTracesTab
              snapshot={snapshot}
              initialNavId={pendingNavId}
              initialTraceId={pendingTraceId}
              onInitialTargetConsumed={() => {
                setPendingNavId('')
                setPendingTraceId('')
              }}
              onInspectSlowTrace={handleLookupTrace}
            />
          ) : null}
          {activeTab === 'overview' ? (
            <DiagnosticsOverviewTab
              snapshot={snapshot}
              onLookupTrace={handleLookupTrace}
              onViewRouteE2e={handleViewRouteE2e}
            />
          ) : null}
          {activeTab === 'slow-sql' ? <DiagnosticsSlowSqlTab snapshot={snapshot} /> : null}
          {activeTab === 'slow-traces' ? (
            <DiagnosticsSlowTracesTab
              snapshot={snapshot}
              initialTraceId={pendingTraceId}
              onInitialTraceConsumed={() => setPendingTraceId('')}
              onViewRouteE2e={handleViewRouteE2e}
            />
          ) : null}
          {activeTab === 'stalls-tenants' ? <DiagnosticsStallsTenantsTab snapshot={snapshot} /> : null}
          {activeTab === 'caches-heap' ? <DiagnosticsCachesHeapTab snapshot={snapshot} /> : null}
          {activeTab === 'logs-errors' ? (
            <DiagnosticsLogsErrorsTab
              snapshot={snapshot}
              onLookupTrace={handleLookupTrace}
              onViewRouteE2e={handleViewRouteE2e}
            />
          ) : null}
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
