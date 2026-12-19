import { useState } from 'react'
import { MagnifyingGlassIcon } from '@heroicons/react/24/outline'
import { useT } from '@biu/public-i18n/react'
import { TimeseriesChart, type ChartAnomalyMarker } from './charts.tsx'
import { DIAGNOSTICS_I18N_NS, ensureDiagnosticsLocales } from './locales/index.ts'
import { ensureProVizStyle } from './pro-viz-styles.ts'
import {
  formatBytes,
  formatClock,
  formatCls,
  formatCount,
  formatMs,
  formatPercent,
  formatRate,
  type DiagnosticsHttpRoute,
  type DiagnosticsInsight,
  type DiagnosticsSnapshot,
  type RumMetricName,
} from './types.ts'

ensureDiagnosticsLocales()

const RUM_METRIC_ORDER: readonly RumMetricName[] = ['LCP', 'INP', 'CLS', 'TTFB', 'FCP']

const RUM_THRESHOLDS: Record<RumMetricName, { good: number; poor: number }> = {
  LCP: { good: 2500, poor: 4000 },
  INP: { good: 200, poor: 500 },
  CLS: { good: 0.1, poor: 0.25 },
  TTFB: { good: 800, poor: 1800 },
  FCP: { good: 1800, poor: 3000 },
}

function rumMetricTone(name: RumMetricName, value: number | null | undefined): 'ok' | 'warn' | 'danger' | null {
  if (value == null || !Number.isFinite(value)) return null
  const { good, poor } = RUM_THRESHOLDS[name]
  if (value <= good) return 'ok'
  if (value <= poor) return 'warn'
  return 'danger'
}

function rumLongTasksTone(maxMs: number, totalBlockingMs: number): 'ok' | 'warn' | 'danger' {
  if (totalBlockingMs > 600 || maxMs > 250) return 'danger'
  if (totalBlockingMs > 200 || maxMs > 100) return 'warn'
  return 'ok'
}

function formatRumValue(name: RumMetricName, value: number | null | undefined): string {
  return name === 'CLS' ? formatCls(value) : formatMs(value)
}

function sortHttpRoutes(routes: DiagnosticsHttpRoute[]): DiagnosticsHttpRoute[] {
  return routes.slice().sort((a, b) => b.p95Ms - a.p95Ms || b.count - a.count)
}

function lagTone(ms: number): 'ok' | 'warn' | 'danger' {
  if (ms >= 100) return 'danger'
  if (ms >= 35) return 'warn'
  return 'ok'
}

function insightTone(severity: DiagnosticsInsight['severity']): 'danger' | 'warn' | 'accent' {
  if (severity === 'critical') return 'danger'
  if (severity === 'warn') return 'warn'
  return 'accent'
}

interface OverviewAnomalyMarker extends ChartAnomalyMarker {
  traceId?: string
  navId?: string
}

function buildOverviewAnomalyMarkers(snapshot: DiagnosticsSnapshot): OverviewAnomalyMarker[] {
  const markers: OverviewAnomalyMarker[] = []
  for (const stall of snapshot.stallSnapshots) {
    const routeHint = stall.inFlightRoutes[0] ? ` · ${stall.inFlightRoutes[0]}` : ''
    markers.push({
      ts: stall.ts,
      kind: 'stall',
      label: `EL Stall ${formatMs(stall.lagMs)}${routeHint}`,
    })
  }

  const seenTraceIds = new Set<string>()
  const allTraces = [...snapshot.slowTraces, ...(snapshot.recentTraces ?? [])]
  for (const trace of allTraces) {
    if (seenTraceIds.has(trace.traceId)) continue
    seenTraceIds.add(trace.traceId)
    if (trace.status >= 500) {
      markers.push({
        ts: trace.ts,
        kind: 'error',
        label: `${trace.status} ${trace.method} ${trace.pattern}`,
        traceId: trace.traceId,
        navId: trace.parentTraceId,
      })
    }
  }

  for (const log of snapshot.recentLogs ?? []) {
    if (log.level === 'error') {
      markers.push({
        ts: log.ts,
        kind: 'error',
        label: `[${log.scope}] ${log.message.slice(0, 64)}`,
        traceId: log.traceId,
      })
    }
  }

  for (const err of snapshot.clientErrors ?? []) {
    if (err.level === 'error') {
      markers.push({
        ts: err.ts,
        kind: 'error',
        label: `[${err.source}] ${err.message.slice(0, 64)}`,
        traceId: err.traceId,
        navId: err.navId,
      })
    }
  }

  return markers.sort((a, b) => a.ts - b.ts)
}

export function DiagnosticsOverviewTab({
  snapshot,
  onLookupTrace,
  onViewRouteE2e,
}: {
  snapshot: DiagnosticsSnapshot
  onLookupTrace?: (traceId: string) => void
  onViewRouteE2e?: (target: { navId?: string; traceId?: string }) => void
}) {
  ensureProVizStyle()
  const t = useT(DIAGNOSTICS_I18N_NS)
  const [syncedHoverIdx, setSyncedHoverIdx] = useState<number | null>(null)
  const { runtime, timeseries, http, ws, sqlite, agentAndRuntime, rum, outbound, diagnosticsInsights } = snapshot
  const latestPoint = timeseries.length > 0 ? timeseries[timeseries.length - 1] : null
  const timestamps = timeseries.map((pt) => pt.ts)
  const anomalyMarkers = buildOverviewAnomalyMarkers(snapshot)

  const handleMarkerClick = (marker: ChartAnomalyMarker) => {
    const rich = anomalyMarkers.find(
      (m) => m.ts === marker.ts && m.kind === marker.kind && m.label === marker.label,
    )
    if (!rich) return
    if ((rich.navId || rich.traceId) && onViewRouteE2e) {
      onViewRouteE2e({ navId: rich.navId, traceId: rich.traceId })
    } else if (rich.traceId && onLookupTrace) {
      onLookupTrace(rich.traceId)
    }
  }
  const totalWalBytes =
    runtime.dbFiles.biuWalBytes + runtime.dbFiles.eventsWalBytes + (runtime.dbFiles.workspaceWalBytes ?? 0)
  const elTone = lagTone(runtime.eventLoop.p95Ms)
  const elu = runtime.eventLoop.utilization
  const procHealth = runtime.processHealth
  const activeResources = runtime.activeResources
  const hasProcessAlerts = Boolean(
    procHealth &&
      (procHealth.unhandledRejections > 0 ||
        procHealth.uncaughtExceptions > 0 ||
        procHealth.warnings > 0 ||
        procHealth.maxListenersWarnings > 0),
  )
  const sortedRoutes = sortHttpRoutes(http.routes)
  const gcKinds = Object.entries(runtime.gc.byKind)
  const rumTotalSamples = rum?.totalSamples ?? 0
  const rumLongTasks = rum?.longTasks
  const rumTopLongTasks = rum?.topLongTasks ?? []
  const rumSlowFetches = rum?.slowFetches ?? []
  const hasLongTasks = Boolean(rumLongTasks && rumLongTasks.count > 0)
  const rumMarkEntries = rum?.marks
    ? Object.entries(rum.marks).sort((a, b) => b[1].p95Ms - a[1].p95Ms || b[1].count - a[1].count)
    : []
  const hasRumData =
    rumTotalSamples > 0 ||
    hasLongTasks ||
    rumMarkEntries.length > 0 ||
    rumTopLongTasks.length > 0 ||
    rumSlowFetches.length > 0
  const insights = diagnosticsInsights ?? []
  const hasOutbound = Boolean(outbound && outbound.totalRequests > 0)

  return (
    <div className="biu-diag-section" data-testid="diag-tab-overview">
      {insights.length > 0 ? (
        <div className="biu-diag-section" data-testid="diag-insights-section">
          <div className="biu-diag-section-head">
            <h4 className="biu-diag-section-title">
              {t('overview.insightsTitle', { count: formatCount(insights.length) })}
            </h4>
            <span className="biu-diag-muted">{t('overview.insightsSubtitle')}</span>
          </div>
          <div className="biu-diag-insights-list">
            {insights.map((item) => {
              const severityLabel =
                item.severity === 'critical'
                  ? t('overview.insightSeverityCritical')
                  : item.severity === 'warn'
                    ? t('overview.insightSeverityWarn')
                    : t('overview.insightSeverityInfo')
              return (
                <div
                  key={item.id}
                  className={`biu-diag-insight-item is-${item.severity}`}
                  data-testid={`diag-insight-${item.id}`}
                >
                  <div className="biu-diag-insight-head">
                    <span className={`biu-diag-tag is-${insightTone(item.severity)}`}>{severityLabel}</span>
                    <span>{item.title}</span>
                  </div>
                  <div className="biu-diag-insight-detail">{item.detail}</div>
                </div>
              )
            })}
          </div>
        </div>
      ) : null}
      <div className="biu-diag-grid-2">
        <div className="biu-diag-card">
          <div className="biu-diag-card-head">
            <span className="biu-diag-card-label">{t('overview.elCardTitle')}</span>
            <span className={`biu-diag-tag is-${elTone}`}>P95 {formatMs(runtime.eventLoop.p95Ms)}</span>
          </div>
          <div className={`biu-diag-kpi-val is-${elTone}`}>{formatMs(runtime.eventLoop.p95Ms)}</div>
          <div className="biu-diag-kpi-sub">
            <span>
              P50 <strong>{formatMs(runtime.eventLoop.p50Ms)}</strong>
            </span>
            <span>
              P99 <strong>{formatMs(runtime.eventLoop.p99Ms)}</strong>
            </span>
            <span>
              Max <strong>{formatMs(runtime.eventLoop.maxMs)}</strong>
            </span>
            <span>
              libuv <strong>{formatMs(runtime.libuvQueueMs.latest)}</strong> (P95{' '}
              {formatMs(runtime.libuvQueueMs.p95)} / Max {formatMs(runtime.libuvQueueMs.max)})
            </span>
            {typeof elu === 'number' && Number.isFinite(elu) ? (
              <span data-testid="diag-elu-stat">
                {t('overview.elUtilization')} <strong>{formatPercent(elu)}</strong>
              </span>
            ) : null}
            {activeResources ? (
              <span data-testid="diag-active-handles-stat">
                {t('overview.activeHandles')} <strong>{formatCount(activeResources.total)}</strong>
              </span>
            ) : null}
          </div>
        </div>

        <div className="biu-diag-card">
          <div className="biu-diag-card-head">
            <span className="biu-diag-card-label">{t('overview.memCardTitle')}</span>
            <div className="biu-diag-controls">
              {hasProcessAlerts && procHealth ? (
                <span className="biu-diag-tag is-danger" data-testid="diag-process-health-badge">
                  {t('overview.processHealthAlert')}: {formatCount(procHealth.unhandledRejections + procHealth.uncaughtExceptions)} / {formatCount(procHealth.warnings)}
                </span>
              ) : null}
              <span className="biu-diag-tag">{t('overview.gcCountTag', { count: formatCount(runtime.gc.count) })}</span>
            </div>
          </div>
          <div className="biu-diag-kpi-val">{formatBytes(runtime.memory.rssBytes)}</div>
          <div className="biu-diag-kpi-sub">
            <span>
              Heap <strong>{formatBytes(runtime.memory.heapUsedBytes)}</strong> /{' '}
              {formatBytes(runtime.memory.heapTotalBytes)}
            </span>
            {typeof runtime.memory.heapGrowthMbPerMin === 'number' ? (
              <span data-testid="diag-heap-slope-stat">
                {t('overview.heapSlope')}{' '}
                <strong>
                  {runtime.memory.heapGrowthMbPerMin >= 0 ? '+' : ''}
                  {runtime.memory.heapGrowthMbPerMin.toFixed(1)} MB/m
                </strong>
              </span>
            ) : null}
            <span>
              WAL <strong>{formatBytes(totalWalBytes)}</strong>
            </span>
            <span>
              {t('overview.gcTotalLabel')} <strong>{formatMs(runtime.gc.totalPauseMs)}</strong> (Max{' '}
              {formatMs(runtime.gc.maxPauseMs)})
            </span>
          </div>
        </div>
      </div>

      {syncedHoverIdx != null || anomalyMarkers.length > 0 ? (
        <div className="biu-viz-charts-syncbar" data-testid="diag-overview-charts-syncbar">
          <div className="biu-diag-controls">
            {syncedHoverIdx != null && timestamps[syncedHoverIdx] ? (
              <span className="biu-diag-tag is-accent" data-testid="diag-overview-synced-badge">
                {t('overview.syncedSampleBadge', {
                  index: syncedHoverIdx + 1,
                  time: formatClock(timestamps[syncedHoverIdx]),
                })}
              </span>
            ) : null}
            {anomalyMarkers.length > 0 ? (
              <span className="biu-diag-tag is-danger" data-testid="diag-overview-anomaly-badge">
                {t('overview.anomalyCountBadge', { count: anomalyMarkers.length })}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="biu-diag-grid-2">
        <TimeseriesChart
          testId="diag-chart-eventloop"
          title={t('overview.elChartTitle')}
          subtitle={t('overview.elChartSubtitle')}
          unit="ms"
          timestamps={timestamps}
          thresholdY={50}
          syncedHoverIdx={syncedHoverIdx}
          onHoverIdxChange={setSyncedHoverIdx}
          markers={anomalyMarkers}
          onMarkerClick={handleMarkerClick}
          series={[
            {
              id: 'el-p95',
              label: 'EL P95',
              color: 'var(--biu-color-emphasis)',
              values: timeseries.map((p) => p.elP95Ms),
              fill: true,
            },
            {
              id: 'el-max',
              label: 'EL Max',
              color: 'var(--biu-color-danger)',
              values: timeseries.map((p) => p.elMaxMs),
              dashed: true,
            },
            {
              id: 'libuv',
              label: 'libuv',
              color: 'var(--biu-color-warning)',
              values: timeseries.map((p) => p.libuvMs),
            },
          ]}
        />

        <TimeseriesChart
          testId="diag-chart-memory"
          title={t('overview.memChartTitle')}
          subtitle={t('overview.memChartSubtitle')}
          unit=" MB"
          timestamps={timestamps}
          syncedHoverIdx={syncedHoverIdx}
          onHoverIdxChange={setSyncedHoverIdx}
          markers={anomalyMarkers}
          onMarkerClick={handleMarkerClick}
          series={[
            {
              id: 'rss',
              label: 'RSS',
              color: 'var(--biu-color-ink-purple)',
              values: timeseries.map((p) => p.rssMb),
              fill: true,
            },
            {
              id: 'heap',
              label: 'Heap Used',
              color: 'var(--biu-color-ok)',
              values: timeseries.map((p) => p.heapUsedMb),
              fill: true,
            },
          ]}
        />

        <TimeseriesChart
          testId="diag-chart-http"
          title={t('overview.httpChartTitle')}
          subtitle={t('overview.httpChartSubtitle')}
          unit="ms"
          timestamps={timestamps}
          syncedHoverIdx={syncedHoverIdx}
          onHoverIdxChange={setSyncedHoverIdx}
          markers={anomalyMarkers}
          onMarkerClick={handleMarkerClick}
          series={[
            {
              id: 'http-rps',
              label: 'HTTP RPS',
              color: 'var(--biu-color-ink-blue,#0284c7)',
              unit: '/s',
              values: timeseries.map((p) => p.httpRps),
              fill: true,
            },
            {
              id: 'http-p95',
              label: 'HTTP P95',
              color: 'var(--biu-color-emphasis)',
              unit: 'ms',
              values: timeseries.map((p) => p.httpP95Ms),
              dashed: true,
            },
          ]}
        />

        <TimeseriesChart
          testId="diag-chart-sql-agents"
          title={t('overview.sqlAgentsChartTitle')}
          subtitle={t('overview.sqlAgentsChartSubtitle')}
          unit="/s"
          timestamps={timestamps}
          syncedHoverIdx={syncedHoverIdx}
          onHoverIdxChange={setSyncedHoverIdx}
          markers={anomalyMarkers}
          onMarkerClick={handleMarkerClick}
          series={[
            {
              id: 'sql-qps',
              label: 'SQL QPS',
              color: 'var(--biu-color-warning)',
              unit: '/s',
              values: timeseries.map((p) => p.sqlQps),
              fill: true,
            },
            {
              id: 'active-agents',
              label: 'Agents',
              color: 'var(--biu-color-ok)',
              unit: '',
              values: timeseries.map((p) => p.activeAgents),
            },
          ]}
        />
      </div>

      <div className="biu-diag-grid-4">
        <div className="biu-diag-card is-flat" data-testid="diag-kpi-http">
          <div className="biu-diag-card-head">
            <span className="biu-diag-card-label">{t('overview.httpThroughput')}</span>
            <span className="biu-diag-tag">{t('overview.httpInFlight', { count: http.inFlight })}</span>
          </div>
          <div className="biu-diag-kpi-val">{formatRate(latestPoint?.httpRps ?? 0, ' req/s')}</div>
          <div className="biu-diag-kpi-sub">
            <span>
              P95 <strong>{formatMs(http.p95Ms)}</strong>
            </span>
            <span>
              P99 <strong>{formatMs(http.p99Ms)}</strong>
            </span>
            <span>
              4xx <strong>{formatCount(http.error4xx)}</strong>
            </span>
            <span>
              5xx <strong>{formatCount(http.error5xx)}</strong>
            </span>
            <span>
              {t('overview.totalLabel')} <strong>{formatCount(http.totalRequests)}</strong>
            </span>
            {(http.sseConnections ?? 0) > 0 ? (
              <span data-testid="diag-http-sse-stat">
                {t('overview.httpSse')} <strong>{formatCount(http.sseConnections)}</strong>
              </span>
            ) : null}
            {(http.stuckInFlightCount ?? 0) > 0 ? (
              <span data-testid="diag-http-stuck-stat">
                {t('overview.httpStuck')} <strong>{formatCount(http.stuckInFlightCount)}</strong>
              </span>
            ) : null}
          </div>
        </div>

        <div className="biu-diag-card is-flat" data-testid="diag-kpi-ws">
          <div className="biu-diag-card-head">
            <span className="biu-diag-card-label">WebSocket</span>
            <span className={`biu-diag-tag${ws.droppedFrames > 0 || ws.kickedSlowClients > 0 ? ' is-warn' : ''}`}>
              {t('overview.wsSweep', { ms: formatMs(ws.lastSweepMs) })}
            </span>
          </div>
          <div className="biu-diag-kpi-val">{t('overview.wsConnections', { count: formatCount(ws.connections) })}</div>
          <div className="biu-diag-kpi-sub">
            <span>
              {t('overview.wsBroadcast')} <strong>{formatCount(ws.broadcastFrames)}</strong>
            </span>
            <span>
              {t('overview.wsDropped')} <strong>{formatCount(ws.droppedFrames)}</strong>
            </span>
            <span>
              {t('overview.wsKicked')} <strong>{formatCount(ws.kickedSlowClients)}</strong>
            </span>
            <span>
              {t('overview.wsMaxBuffer')} <strong>{formatBytes(ws.maxBufferedBytes)}</strong>
            </span>
          </div>
        </div>

        <div className="biu-diag-card is-flat" data-testid="diag-kpi-sqlite">
          <div className="biu-diag-card-head">
            <span className="biu-diag-card-label">SQLite</span>
            <span className={`biu-diag-tag${sqlite.busyCount > 0 ? ' is-danger' : ' is-ok'}`}>
              BUSY {formatCount(sqlite.busyCount)}
            </span>
          </div>
          <div className="biu-diag-kpi-val">{formatRate(latestPoint?.sqlQps ?? 0, ' qps')}</div>
          <div className="biu-diag-kpi-sub">
            <span>
              {t('overview.slowSqlLabel')} <strong>{formatCount(sqlite.slowQueryCount)}</strong>
            </span>
            <span>
              {t('overview.txP95')} <strong>{formatMs(sqlite.txP95Ms)}</strong>
            </span>
            <span>
              {t('overview.txMax')} <strong>{formatMs(sqlite.txMaxMs)}</strong>
            </span>
            <span>
              {t('overview.totalQueries')} <strong>{formatCount(sqlite.totalQueries)}</strong>
            </span>
          </div>
        </div>

        <div className="biu-diag-card is-flat" data-testid="diag-kpi-agent">
          <div className="biu-diag-card-head">
            <span className="biu-diag-card-label">{t('overview.agentRuntimeTitle')}</span>
            <span className="biu-diag-tag">{t('overview.queueTag', { count: formatCount(agentAndRuntime.queuedInbox) })}</span>
          </div>
          <div className="biu-diag-kpi-val">{t('overview.activeAgents', { count: formatCount(agentAndRuntime.activeAgents) })}</div>
          <div className="biu-diag-kpi-sub">
            <span>
              {t('overview.subagents')} <strong>{formatCount(agentAndRuntime.activeSubagents)}</strong>
            </span>
            <span>
              LLM TTFT P95 <strong>{formatMs(agentAndRuntime.llm.ttftP95Ms)}</strong>
            </span>
            <span>
              {t('overview.subprocess')}{' '}
              <strong>
                {agentAndRuntime.subprocess.active}/{agentAndRuntime.subprocess.limit}
              </strong>
            </span>
            <span>
              MCP <strong>{formatCount(agentAndRuntime.mcp.connections)}</strong>
            </span>
          </div>
        </div>
      </div>

      <div className="biu-diag-section">
        <div className="biu-diag-section-head">
          <h4 className="biu-diag-section-title">{t('overview.detailsTitle')}</h4>
          <span className="biu-diag-muted">
            CPU User {formatMs(runtime.cpu.userMs)} · Sys {formatMs(runtime.cpu.systemMs)}
          </span>
        </div>
        <div className="biu-diag-grid-3">
          <div className="biu-diag-card is-flat">
            <div className="biu-diag-card-label">{t('overview.llmTitle')}</div>
            <div className="biu-diag-kv-list">
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('overview.llmReqErrTimeout')}</span>
                <span className="biu-diag-kv-val">
                  {formatCount(agentAndRuntime.llm.requests)} / {formatCount(agentAndRuntime.llm.errors)} /{' '}
                  {formatCount(agentAndRuntime.llm.timeouts)}
                </span>
              </div>
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">TTFT P50 / P95</span>
                <span className="biu-diag-kv-val">
                  {formatMs(agentAndRuntime.llm.ttftP50Ms)} / {formatMs(agentAndRuntime.llm.ttftP95Ms)}
                </span>
              </div>
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('overview.sessionCache')}</span>
                <span className="biu-diag-kv-val">
                  {t('overview.sessionCacheVal', {
                    count: formatCount(agentAndRuntime.sessionCacheEntries),
                    size: formatBytes(agentAndRuntime.sessionCacheBytes),
                  })}
                </span>
              </div>
            </div>
          </div>

          <div className="biu-diag-card is-flat">
            <div className="biu-diag-card-label">{t('overview.subprocessTitle')}</div>
            <div className="biu-diag-kv-list">
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('overview.concurrencySlots')}</span>
                <span className="biu-diag-kv-val">
                  {agentAndRuntime.subprocess.active} / {agentAndRuntime.subprocess.limit}
                </span>
              </div>
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('overview.queuedWaitP95')}</span>
                <span className="biu-diag-kv-val">
                  {formatCount(agentAndRuntime.subprocess.queued)} / {formatMs(agentAndRuntime.subprocess.queueWaitP95Ms)}
                </span>
              </div>
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('overview.backgroundJobs')}</span>
                <span className="biu-diag-kv-val">
                  {formatCount(agentAndRuntime.jobs.active)} / {formatCount(agentAndRuntime.jobs.retained)}
                </span>
              </div>
            </div>
          </div>

          <div className="biu-diag-card is-flat">
            <div className="biu-diag-card-label">{t('overview.networkMcpGcTitle')}</div>
            <div className="biu-diag-kv-list">
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('overview.webCurlLabel')}</span>
                <span className="biu-diag-kv-val">
                  {agentAndRuntime.webCurl.active} / {agentAndRuntime.webCurl.queued} / {agentAndRuntime.webCurl.timeouts}
                </span>
              </div>
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('overview.mcpLabel')}</span>
                <span className="biu-diag-kv-val">
                  {agentAndRuntime.mcp.connections} / {formatCount(agentAndRuntime.mcp.calls)} /{' '}
                  {formatCount(agentAndRuntime.mcp.errors)}
                </span>
              </div>
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('overview.gcKinds')}</span>
                <span className="biu-diag-kv-val">
                  {gcKinds.length === 0
                    ? t('overview.noRecords')
                    : gcKinds
                        .slice(0, 3)
                        .map(([kind, stat]) => `${kind}:${stat.count}`)
                        .join(' · ')}
                </span>
              </div>
              {agentAndRuntime.lsp ? (
                <div className="biu-diag-kv" data-testid="diag-lsp-kv">
                  <span className="biu-diag-kv-key">{t('overview.lspLabel')}</span>
                  <span className="biu-diag-kv-val">
                    {formatCount(agentAndRuntime.lsp.activeProcesses)} / {formatCount(agentAndRuntime.lsp.sessions)} /{' '}
                    {formatCount(agentAndRuntime.lsp.pendingRpc)}
                  </span>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      <div className="biu-diag-section" data-testid="diag-rum-section">
        <div className="biu-diag-section-head">
          <div className="biu-diag-title-row">
            <h4 className="biu-diag-section-title">{t('overview.rumTitle')}</h4>
            <span className="biu-diag-tag" data-testid="diag-rum-total-samples">
              {t('overview.rumTotalSamples', { count: formatCount(rumTotalSamples) })}
            </span>
          </div>
          <span className="biu-diag-muted">{t('overview.rumSubtitle')}</span>
        </div>

        {!hasRumData ? (
          <div className="biu-diag-empty" data-testid="diag-rum-empty">
            {t('overview.rumEmpty')}
          </div>
        ) : (
          <>
            <div className="biu-diag-grid-5" data-testid="diag-rum-kpis">
              {RUM_METRIC_ORDER.map((name) => {
                const summary = rum?.metrics[name]
                const hasSamples = Boolean(summary && summary.count > 0)
                const tone = hasSamples ? rumMetricTone(name, summary?.p75) : null
                return (
                  <div
                    key={name}
                    className="biu-diag-card is-flat"
                    data-testid={`diag-rum-kpi-${name.toLowerCase()}`}
                    data-tone={tone ?? 'none'}
                  >
                    <div className="biu-diag-card-head">
                      <span className="biu-diag-card-label">{name} · P75</span>
                      <span className={tone ? `biu-diag-tag is-${tone}` : 'biu-diag-tag'}>
                        {hasSamples && summary
                          ? t('overview.rumGoodRate', { pct: formatPercent(summary.goodRate) })
                          : '—'}
                      </span>
                    </div>
                    <div className={tone ? `biu-diag-kpi-val is-${tone}` : 'biu-diag-kpi-val'}>
                      {hasSamples ? formatRumValue(name, summary?.p75) : '—'}
                    </div>
                    <div className="biu-diag-kpi-sub">
                      <span>
                        P95 <strong>{hasSamples ? formatRumValue(name, summary?.p95) : '—'}</strong>
                      </span>
                      <span>
                        Max <strong>{hasSamples ? formatRumValue(name, summary?.max) : '—'}</strong>
                      </span>
                      <span>
                        {t('overview.rumSamplesLabel')} <strong>{formatCount(summary?.count ?? 0)}</strong>
                      </span>
                    </div>
                  </div>
                )
              })}
            </div>

            {hasLongTasks && rumLongTasks ? (
              <div className="biu-diag-card is-flat" data-testid="diag-rum-long-tasks">
                <div className="biu-diag-card-head">
                  <span className="biu-diag-card-label">{t('overview.rumLongTasksTitle')}</span>
                  <div className="biu-diag-runtime-badges">
                    <span
                      className={`biu-diag-tag is-${rumLongTasksTone(rumLongTasks.maxMs, rumLongTasks.totalBlockingMs)}`}
                    >
                      {t('overview.rumLongTasksTbt', { ms: formatMs(rumLongTasks.totalBlockingMs) })}
                    </span>
                    <span className="biu-diag-tag">
                      {t('overview.rumLongTasksCount', { count: formatCount(rumLongTasks.count) })}
                    </span>
                    <span className="biu-diag-tag">
                      {t('overview.rumLongTasksMax', { ms: formatMs(rumLongTasks.maxMs) })}
                    </span>
                  </div>
                </div>
              </div>
            ) : null}

            {rumTopLongTasks.length > 0 ? (
              <div className="biu-diag-section" data-testid="diag-rum-top-long-tasks">
                <div className="biu-diag-section-head">
                  <span className="biu-diag-card-label">
                    {t('overview.rumTopLongTasksTitle', { count: formatCount(rumTopLongTasks.length) })}
                  </span>
                </div>
                <div className="biu-diag-table-wrap">
                  <table className="biu-diag-table">
                    <thead>
                      <tr>
                        <th>{t('overview.rumColRoute')}</th>
                        <th className="is-num">{t('overview.rumColDuration')}</th>
                        <th className="is-num">{t('overview.rumColBlocking')}</th>
                        <th>{t('overview.rumColAttribution')}</th>
                        <th className="is-num">{t('overview.rumColTime')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rumTopLongTasks.map((sample, idx) => (
                        <tr key={`${sample.route}-${sample.ts}-${idx}`}>
                          <td>
                            <span className="biu-diag-code">{sample.route}</span>
                          </td>
                          <td className="is-num">
                            <strong>{formatMs(sample.durationMs)}</strong>
                          </td>
                          <td className="is-num">
                            <span
                              className={`biu-diag-tag is-${sample.blockingMs > 200 ? 'danger' : sample.blockingMs > 80 ? 'warn' : 'ok'}`}
                            >
                              {formatMs(sample.blockingMs)}
                            </span>
                          </td>
                          <td>
                            <span className="biu-diag-code">{sample.script || sample.name || '—'}</span>
                          </td>
                          <td className="is-num">{formatClock(sample.ts)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}

            {rumSlowFetches.length > 0 ? (
              <div className="biu-diag-section" data-testid="diag-rum-slow-fetches">
                <div className="biu-diag-section-head">
                  <span className="biu-diag-card-label">
                    {t('overview.rumSlowFetchesTitle', { count: formatCount(rumSlowFetches.length) })}
                  </span>
                </div>
                <div className="biu-diag-table-wrap">
                  <table className="biu-diag-table">
                    <thead>
                      <tr>
                        <th>{t('overview.rumColApiPath')}</th>
                        <th>{t('overview.rumColRoute')}</th>
                        <th className="is-num">{t('overview.rumColStatus')}</th>
                        <th className="is-num">{t('overview.rumColDuration')}</th>
                        <th>{t('overview.rumColTrace')}</th>
                        <th className="is-num">{t('overview.rumColTime')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rumSlowFetches.map((sample, idx) => (
                        <tr key={`${sample.path}-${sample.ts}-${idx}`}>
                          <td>
                            <span className="biu-diag-code">{sample.path}</span>
                          </td>
                          <td>
                            <span className="biu-diag-code">{sample.route}</span>
                          </td>
                          <td className="is-num">
                            {sample.status !== undefined ? (
                              <span
                                className={`biu-diag-tag is-${sample.status >= 500 ? 'danger' : sample.status >= 400 ? 'warn' : 'ok'}`}
                              >
                                {sample.status}
                              </span>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td className="is-num">
                            <strong>{formatMs(sample.durationMs)}</strong>
                          </td>
                          <td>
                            <div className="biu-diag-controls">
                              {sample.traceId ? (
                                <button
                                  type="button"
                                  className="biu-diag-trace-link"
                                  data-testid={`diag-rum-fetch-trace-${sample.traceId}`}
                                  title={onViewRouteE2e ? t('overview.viewE2eHint') : t('overview.lookupTraceHint')}
                                  onClick={() => {
                                    if (onViewRouteE2e) {
                                      onViewRouteE2e({ navId: sample.navId, traceId: sample.traceId })
                                    } else {
                                      onLookupTrace?.(sample.traceId!)
                                    }
                                  }}
                                >
                                  <MagnifyingGlassIcon width={11} height={11} aria-hidden />
                                  <span>{sample.traceId}</span>
                                </button>
                              ) : null}
                              {sample.navId ? (
                                <button
                                  type="button"
                                  className="biu-diag-trace-link"
                                  data-testid={`diag-rum-fetch-nav-${sample.navId}`}
                                  title={t('overview.viewE2eHint')}
                                  onClick={() => onViewRouteE2e?.({ navId: sample.navId, traceId: sample.traceId })}
                                >
                                  <span>nav:{sample.navId}</span>
                                </button>
                              ) : null}
                              {!sample.traceId && !sample.navId ? '—' : null}
                            </div>
                          </td>
                          <td className="is-num">{formatClock(sample.ts)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}

            {rumMarkEntries.length > 0 ? (
              <div className="biu-diag-section" data-testid="diag-rum-marks">
                <div className="biu-diag-section-head">
                  <span className="biu-diag-card-label">{t('overview.rumMarksTitle')}</span>
                  <span className="biu-diag-tag">
                    {t('overview.rumMarksCount', { count: formatCount(rumMarkEntries.length) })}
                  </span>
                </div>
                <div className="biu-diag-table-wrap">
                  <table className="biu-diag-table">
                    <thead>
                      <tr>
                        <th>{t('overview.rumColMark')}</th>
                        <th className="is-num">{t('overview.rumColSamples')}</th>
                        <th className="is-num">P50</th>
                        <th className="is-num">P95</th>
                        <th className="is-num">Max</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rumMarkEntries.map(([markName, stat]) => (
                        <tr key={markName}>
                          <td>
                            <span className="biu-diag-code">{markName}</span>
                          </td>
                          <td className="is-num">{formatCount(stat.count)}</td>
                          <td className="is-num">{formatMs(stat.p50Ms)}</td>
                          <td className="is-num">
                            <strong>{formatMs(stat.p95Ms)}</strong>
                          </td>
                          <td className="is-num">{formatMs(stat.maxMs)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}

            {rum && rum.byRoute.length > 0 ? (
              <div className="biu-diag-table-wrap" data-testid="diag-rum-routes-table">
                <table className="biu-diag-table">
                  <thead>
                    <tr>
                      <th>{t('overview.rumColRoute')}</th>
                      <th className="is-num">{t('overview.rumColSamples')}</th>
                      <th className="is-num">LCP P75</th>
                      <th className="is-num">INP P75</th>
                      <th className="is-num">CLS P75</th>
                      <th className="is-num">TTFB P75</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rum.byRoute.map((row) => {
                      const lcpTone = rumMetricTone('LCP', row.lcpP75Ms)
                      const inpTone = rumMetricTone('INP', row.inpP75Ms)
                      const clsTone = rumMetricTone('CLS', row.clsP75)
                      const ttfbTone = rumMetricTone('TTFB', row.ttfbP75Ms)
                      return (
                        <tr key={row.route}>
                          <td>
                            <span className="biu-diag-code">{row.route}</span>
                          </td>
                          <td className="is-num">{formatCount(row.count)}</td>
                          <td className="is-num">
                            {lcpTone ? (
                              <span className={`biu-diag-tag is-${lcpTone}`}>{formatMs(row.lcpP75Ms)}</span>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td className="is-num">
                            {inpTone ? (
                              <span className={`biu-diag-tag is-${inpTone}`}>{formatMs(row.inpP75Ms)}</span>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td className="is-num">
                            {clsTone ? (
                              <span className={`biu-diag-tag is-${clsTone}`}>{formatCls(row.clsP75)}</span>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td className="is-num">
                            {ttfbTone ? (
                              <span className={`biu-diag-tag is-${ttfbTone}`}>{formatMs(row.ttfbP75Ms)}</span>
                            ) : (
                              '—'
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            ) : null}
          </>
        )}
      </div>

      {hasOutbound && outbound ? (
        <div className="biu-diag-section" data-testid="diag-outbound-section">
          <div className="biu-diag-section-head">
            <h4 className="biu-diag-section-title">{t('overview.outboundTitle')}</h4>
            <span className="biu-diag-muted">
              {t('overview.outboundMeta', {
                count: formatCount(outbound.totalRequests),
                errors: formatCount(outbound.errors),
                timeouts: formatCount(outbound.timeouts),
                p50: formatMs(outbound.p50Ms),
                p95: formatMs(outbound.p95Ms),
              })}
            </span>
          </div>
          {outbound.topTargets.length > 0 ? (
            <div className="biu-diag-table-wrap">
              <table className="biu-diag-table" data-testid="diag-outbound-targets-table">
                <thead>
                  <tr>
                    <th>{t('overview.outboundColTarget')}</th>
                    <th className="is-num">{t('overview.colRequests')}</th>
                    <th className="is-num">{t('overview.colErrors')}</th>
                    <th className="is-num">P95</th>
                    <th className="is-num">Max</th>
                  </tr>
                </thead>
                <tbody>
                  {outbound.topTargets.map((item) => (
                    <tr key={`${item.method}:${item.target}`}>
                      <td>
                        <span className="biu-diag-tag">{item.method}</span>{' '}
                        <span className="biu-diag-code">{item.target}</span>
                      </td>
                      <td className="is-num">{formatCount(item.count)}</td>
                      <td className="is-num">
                        {item.errors > 0 ? (
                          <span className="biu-diag-tag is-danger">{formatCount(item.errors)}</span>
                        ) : (
                          '0'
                        )}
                      </td>
                      <td className="is-num">
                        <strong>{formatMs(item.p95Ms)}</strong>
                      </td>
                      <td className="is-num">{formatMs(item.maxMs)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="biu-diag-section">
        <div className="biu-diag-section-head">
          <h4 className="biu-diag-section-title">{t('overview.httpRoutesTitle')}</h4>
          <span className="biu-diag-muted">{t('overview.httpRoutesMeta', { count: sortedRoutes.length })}</span>
        </div>
        {sortedRoutes.length === 0 ? (
          <div className="biu-diag-empty">{t('overview.httpRoutesEmpty')}</div>
        ) : (
          <div className="biu-diag-table-wrap">
            <table className="biu-diag-table">
              <thead>
                <tr>
                  <th>{t('overview.colRoute')}</th>
                  <th className="is-num">{t('overview.colRequests')}</th>
                  <th className="is-num">{t('overview.colErrors')}</th>
                  <th className="is-num">P50</th>
                  <th className="is-num">P95</th>
                  <th className="is-num">P99</th>
                  <th className="is-num">Max</th>
                </tr>
              </thead>
              <tbody>
                {sortedRoutes.map((route) => (
                  <tr key={`${route.method}:${route.pattern}`}>
                    <td>
                      <span className="biu-diag-tag">{route.method}</span>{' '}
                      <span className="biu-diag-code">{route.pattern}</span>
                    </td>
                    <td className="is-num">{formatCount(route.count)}</td>
                    <td className="is-num">
                      {route.errors > 0 ? (
                        <span className="biu-diag-tag is-danger">{formatCount(route.errors)}</span>
                      ) : (
                        '0'
                      )}
                    </td>
                    <td className="is-num">{formatMs(route.p50Ms)}</td>
                    <td className="is-num">
                      <strong>{formatMs(route.p95Ms)}</strong>
                    </td>
                    <td className="is-num">{formatMs(route.p99Ms)}</td>
                    <td className="is-num">{formatMs(route.maxMs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
