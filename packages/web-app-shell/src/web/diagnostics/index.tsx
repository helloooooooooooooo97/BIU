import { useEffect, useState } from 'react'
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  CpuChipIcon,
  ExclamationTriangleIcon,
} from '@heroicons/react/16/solid'
import { readStorageString, writeStorageString } from '@biu/web-client/client-storage'
import {
  captureCpuProfile,
  exportDiagnosticsBundle,
  fetchDiagnosticsSnapshot,
  resetDiagnosticsMetrics,
} from './api.ts'
import { DiagnosticsCachesHeapTab } from './caches-heap-tab.tsx'
import { DiagnosticsOverviewTab } from './overview-tab.tsx'
import { DiagnosticsSlowSqlTab } from './slow-sql-tab.tsx'
import { DiagnosticsSlowTracesTab } from './slow-traces-tab.tsx'
import { DiagnosticsStallsTenantsTab } from './stalls-tenants-tab.tsx'
import { ensureDiagnosticsStyle } from './styles.ts'
import {
  formatClock,
  formatUptime,
  HEALTH_LABELS,
  type DiagnosticsRefreshInterval,
  type DiagnosticsSnapshot,
  type DiagnosticsTab,
  type DiagnosticsWindow,
} from './types.ts'

const STORAGE_WINDOW_KEY = 'biu.diagnostics.window'
const STORAGE_REFRESH_KEY = 'biu.diagnostics.refreshMs'

const WINDOW_OPTIONS: DiagnosticsWindow[] = ['5m', '15m', '60m']
const REFRESH_OPTIONS: Array<{ value: DiagnosticsRefreshInterval; label: string }> = [
  { value: 0, label: '关闭' },
  { value: 2000, label: '2s' },
  { value: 5000, label: '5s' },
]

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

export function ShellSettingsDiagnostics() {
  const [windowSize, setWindowSize] = useState<DiagnosticsWindow>(readInitialWindow)
  const [refreshMs, setRefreshMs] = useState<DiagnosticsRefreshInterval>(readInitialRefresh)
  const [activeTab, setActiveTab] = useState<DiagnosticsTab>('overview')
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
  }, [])

  useEffect(() => {
    let active = true
    const controller = new AbortController()
    setRefreshing(true)

    void fetchDiagnosticsSnapshot(windowSize, controller.signal).then((res) => {
      if (!active) return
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
      active = false
      controller.abort()
    }
  }, [windowSize, refreshTick])

  useEffect(() => {
    if (refreshMs <= 0 || forbidden) return
    const timer = setInterval(() => {
      setRefreshTick((n) => n + 1)
    }, refreshMs)
    return () => clearInterval(timer)
  }, [refreshMs, forbidden])

  const handleSelectWindow = (next: DiagnosticsWindow) => {
    setWindowSize(next)
    writeStorageString(STORAGE_WINDOW_KEY, next)
  }

  const handleSelectRefresh = (next: DiagnosticsRefreshInterval) => {
    setRefreshMs(next)
    writeStorageString(STORAGE_REFRESH_KEY, String(next))
  }

  const handleManualRefresh = () => {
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
      setNotice(`已导出脱敏诊断包：${res.data.filename}`)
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
      setNotice(`已完成 10s CPU Profile 采样并下载：${res.data.filename}`)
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
      setNotice('已重置统计计数与慢查询榜单')
      setRefreshTick((n) => n + 1)
    } else {
      setError(res.error)
      if (res.forbidden) setForbidden(true)
    }
    setBusyAction('')
  }

  const healthInfo = snapshot ? HEALTH_LABELS[snapshot.health] : null
  const isProfiling = busyAction === 'cpu' || Boolean(snapshot?.profiler.cpuProfiling)
  const tabs: Array<{ key: DiagnosticsTab; label: string; count?: number }> = [
    { key: 'overview', label: '总览' },
    { key: 'slow-sql', label: '慢 SQL', count: snapshot?.sqlite.topSlowSql.length },
    { key: 'slow-traces', label: '慢请求 & N+1', count: snapshot?.slowTraces.length },
    { key: 'stalls-tenants', label: '卡顿 & 租户', count: snapshot?.stallSnapshots.length },
    { key: 'caches-heap', label: '缓存 & 堆空间', count: snapshot?.caches.length },
  ]

  return (
    <div className="biu-diag-root" data-settings-diagnostics="">
      <div className="biu-diag-head">
        <div className="biu-diag-head-top">
          <div>
            <div className="biu-diag-title-row">
              <h3 className="settings-account-title">系统诊断</h3>
              {healthInfo ? (
                <span
                  className={`biu-diag-health is-${healthInfo.tone}`}
                  data-testid="diag-health-badge"
                  data-health={snapshot?.health}
                >
                  <span className="biu-diag-health-dot" aria-hidden />
                  {healthInfo.label}
                </span>
              ) : null}
              {snapshot ? (
                <span className="biu-diag-muted" data-testid="diag-updated-at">
                  更新于 {formatClock(snapshot.ts)}
                </span>
              ) : null}
            </div>
            <p className="settings-account-lead">
              实时观测主机 Event Loop、SQLite 锁与慢查询、慢请求瀑布、租户热点及 V8 堆内存。
            </p>
          </div>

          <div className="biu-diag-controls">
            <button
              type="button"
              className="biu-diag-btn"
              data-testid="diag-export-btn"
              disabled={Boolean(busyAction) || forbidden}
              onClick={() => void handleExport()}
            >
              <ArrowDownTrayIcon aria-hidden />
              {busyAction === 'export' ? '导出中…' : '导出诊断包'}
            </button>
            <button
              type="button"
              className="biu-diag-btn is-primary"
              data-testid="diag-cpu-profile-btn"
              disabled={Boolean(busyAction) || isProfiling || forbidden}
              onClick={() => void handleCaptureCpu()}
            >
              <CpuChipIcon aria-hidden />
              {isProfiling ? '采样中 (10s)…' : '抓取 10s CPU Profile'}
            </button>
            <button
              type="button"
              className="biu-diag-btn is-danger"
              data-testid="diag-reset-btn"
              disabled={Boolean(busyAction) || forbidden}
              onClick={() => void handleReset()}
            >
              {busyAction === 'reset' ? '重置中…' : '重置统计'}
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
            <span className="biu-diag-select-label">时间窗口</span>
            <div className="biu-diag-seg" role="group" aria-label="时间窗口">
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

            <span className="biu-diag-select-label">自动刷新</span>
            <div className="biu-diag-seg" role="group" aria-label="自动刷新间隔">
              {REFRESH_OPTIONS.map((opt) => (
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
            刷新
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
            <span>检测到 {snapshot.healthReasons.length} 项性能异常信号</span>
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
          <div className="biu-diag-banner-title">无权访问系统诊断（403）</div>
          <div>{error || '仅平台超级管理员可查看实时性能诊断数据。'}</div>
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
          正在采集系统实时诊断指标…
        </div>
      ) : null}

      {snapshot ? (
        <>
          <div className="biu-diag-tabs" role="tablist" aria-label="系统诊断视图">
            {tabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.key}
                data-testid={`diag-tab-btn-${tab.key}`}
                className={`biu-diag-tab${activeTab === tab.key ? ' is-active' : ''}`}
                onClick={() => setActiveTab(tab.key)}
              >
                <span>{tab.label}</span>
                {typeof tab.count === 'number' && tab.count > 0 ? (
                  <span className="biu-diag-tab-count">{tab.count}</span>
                ) : null}
              </button>
            ))}
          </div>

          {activeTab === 'overview' ? <DiagnosticsOverviewTab snapshot={snapshot} /> : null}
          {activeTab === 'slow-sql' ? <DiagnosticsSlowSqlTab snapshot={snapshot} /> : null}
          {activeTab === 'slow-traces' ? <DiagnosticsSlowTracesTab snapshot={snapshot} /> : null}
          {activeTab === 'stalls-tenants' ? <DiagnosticsStallsTenantsTab snapshot={snapshot} /> : null}
          {activeTab === 'caches-heap' ? <DiagnosticsCachesHeapTab snapshot={snapshot} /> : null}
        </>
      ) : null}
    </div>
  )
}
