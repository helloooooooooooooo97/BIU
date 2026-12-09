import { useT } from '@biu/public-i18n/react'
import { TimeseriesChart } from './charts.tsx'
import { DIAGNOSTICS_I18N_NS, ensureDiagnosticsLocales } from './locales/index.ts'
import {
  formatBytes,
  formatCount,
  formatMs,
  formatRate,
  type DiagnosticsHttpRoute,
  type DiagnosticsSnapshot,
} from './types.ts'

ensureDiagnosticsLocales()

function sortHttpRoutes(routes: DiagnosticsHttpRoute[]): DiagnosticsHttpRoute[] {
  return routes.slice().sort((a, b) => b.p95Ms - a.p95Ms || b.count - a.count)
}

function lagTone(ms: number): 'ok' | 'warn' | 'danger' {
  if (ms >= 100) return 'danger'
  if (ms >= 35) return 'warn'
  return 'ok'
}

export function DiagnosticsOverviewTab({ snapshot }: { snapshot: DiagnosticsSnapshot }) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  const { runtime, timeseries, http, ws, sqlite, agentAndRuntime } = snapshot
  const latestPoint = timeseries.length > 0 ? timeseries[timeseries.length - 1] : null
  const timestamps = timeseries.map((pt) => pt.ts)
  const totalWalBytes = runtime.dbFiles.biuWalBytes + runtime.dbFiles.eventsWalBytes
  const elTone = lagTone(runtime.eventLoop.p95Ms)
  const sortedRoutes = sortHttpRoutes(http.routes)
  const gcKinds = Object.entries(runtime.gc.byKind)

  return (
    <div className="biu-diag-section" data-testid="diag-tab-overview">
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
          </div>
        </div>

        <div className="biu-diag-card">
          <div className="biu-diag-card-head">
            <span className="biu-diag-card-label">{t('overview.memCardTitle')}</span>
            <span className="biu-diag-tag">{t('overview.gcCountTag', { count: formatCount(runtime.gc.count) })}</span>
          </div>
          <div className="biu-diag-kpi-val">{formatBytes(runtime.memory.rssBytes)}</div>
          <div className="biu-diag-kpi-sub">
            <span>
              Heap <strong>{formatBytes(runtime.memory.heapUsedBytes)}</strong> /{' '}
              {formatBytes(runtime.memory.heapTotalBytes)}
            </span>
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

      <div className="biu-diag-grid-2">
        <TimeseriesChart
          testId="diag-chart-eventloop"
          title={t('overview.elChartTitle')}
          subtitle={t('overview.elChartSubtitle')}
          unit="ms"
          timestamps={timestamps}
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
            </div>
          </div>
        </div>
      </div>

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
