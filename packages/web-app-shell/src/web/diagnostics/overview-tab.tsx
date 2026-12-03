import { TimeseriesChart } from './charts.tsx'
import {
  formatBytes,
  formatCount,
  formatMs,
  formatRate,
  type DiagnosticsHttpRoute,
  type DiagnosticsSnapshot,
} from './types.ts'

function sortHttpRoutes(routes: DiagnosticsHttpRoute[]): DiagnosticsHttpRoute[] {
  return routes.slice().sort((a, b) => b.p95Ms - a.p95Ms || b.count - a.count)
}

function lagTone(ms: number): 'ok' | 'warn' | 'danger' {
  if (ms >= 100) return 'danger'
  if (ms >= 35) return 'warn'
  return 'ok'
}

export function DiagnosticsOverviewTab({ snapshot }: { snapshot: DiagnosticsSnapshot }) {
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
            <span className="biu-diag-card-label">Event Loop 延迟 &amp; libuv 队列</span>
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
            <span className="biu-diag-card-label">内存、WAL 与 GC 暂停</span>
            <span className="biu-diag-tag">GC {formatCount(runtime.gc.count)} 次</span>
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
              GC 累计 <strong>{formatMs(runtime.gc.totalPauseMs)}</strong> (Max{' '}
              {formatMs(runtime.gc.maxPauseMs)})
            </span>
          </div>
        </div>
      </div>

      <div className="biu-diag-grid-2">
        <TimeseriesChart
          testId="diag-chart-eventloop"
          title="Event Loop & libuv 趋势"
          subtitle="单位 ms · 越低越流畅"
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
          title="内存趋势 (RSS / Heap Used)"
          subtitle="单位 MB · 关注斜率是否持续攀升"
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
            <span className="biu-diag-card-label">HTTP 吞吐</span>
            <span className="biu-diag-tag">{http.inFlight} 处理中</span>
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
              总计 <strong>{formatCount(http.totalRequests)}</strong>
            </span>
          </div>
        </div>

        <div className="biu-diag-card is-flat" data-testid="diag-kpi-ws">
          <div className="biu-diag-card-head">
            <span className="biu-diag-card-label">WebSocket</span>
            <span className={`biu-diag-tag${ws.droppedFrames > 0 || ws.kickedSlowClients > 0 ? ' is-warn' : ''}`}>
              清扫 {formatMs(ws.lastSweepMs)}
            </span>
          </div>
          <div className="biu-diag-kpi-val">{formatCount(ws.connections)} 连接</div>
          <div className="biu-diag-kpi-sub">
            <span>
              广播 <strong>{formatCount(ws.broadcastFrames)}</strong>
            </span>
            <span>
              丢帧 <strong>{formatCount(ws.droppedFrames)}</strong>
            </span>
            <span>
              踢慢客户端 <strong>{formatCount(ws.kickedSlowClients)}</strong>
            </span>
            <span>
              最大缓冲 <strong>{formatBytes(ws.maxBufferedBytes)}</strong>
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
              慢 SQL <strong>{formatCount(sqlite.slowQueryCount)}</strong>
            </span>
            <span>
              事务 P95 <strong>{formatMs(sqlite.txP95Ms)}</strong>
            </span>
            <span>
              事务 Max <strong>{formatMs(sqlite.txMaxMs)}</strong>
            </span>
            <span>
              总查询 <strong>{formatCount(sqlite.totalQueries)}</strong>
            </span>
          </div>
        </div>

        <div className="biu-diag-card is-flat" data-testid="diag-kpi-agent">
          <div className="biu-diag-card-head">
            <span className="biu-diag-card-label">Agent &amp; 运行时</span>
            <span className="biu-diag-tag">队列 {formatCount(agentAndRuntime.queuedInbox)}</span>
          </div>
          <div className="biu-diag-kpi-val">{formatCount(agentAndRuntime.activeAgents)} 活跃</div>
          <div className="biu-diag-kpi-sub">
            <span>
              子 Agent <strong>{formatCount(agentAndRuntime.activeSubagents)}</strong>
            </span>
            <span>
              LLM TTFT P95 <strong>{formatMs(agentAndRuntime.llm.ttftP95Ms)}</strong>
            </span>
            <span>
              子进程{' '}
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
          <h4 className="biu-diag-section-title">Agent / LLM / 子进程 / 网络 / MCP 细项</h4>
          <span className="biu-diag-muted">
            CPU User {formatMs(runtime.cpu.userMs)} · Sys {formatMs(runtime.cpu.systemMs)}
          </span>
        </div>
        <div className="biu-diag-grid-3">
          <div className="biu-diag-card is-flat">
            <div className="biu-diag-card-label">LLM 推理</div>
            <div className="biu-diag-kv-list">
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">请求 / 错误 / 超时</span>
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
                <span className="biu-diag-kv-key">Session 缓存</span>
                <span className="biu-diag-kv-val">
                  {formatCount(agentAndRuntime.sessionCacheEntries)} 条 ({formatBytes(agentAndRuntime.sessionCacheBytes)})
                </span>
              </div>
            </div>
          </div>

          <div className="biu-diag-card is-flat">
            <div className="biu-diag-card-label">子进程与任务</div>
            <div className="biu-diag-kv-list">
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">并发槽位 (活跃 / 上限)</span>
                <span className="biu-diag-kv-val">
                  {agentAndRuntime.subprocess.active} / {agentAndRuntime.subprocess.limit}
                </span>
              </div>
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">排队 / 等待 P95</span>
                <span className="biu-diag-kv-val">
                  {formatCount(agentAndRuntime.subprocess.queued)} / {formatMs(agentAndRuntime.subprocess.queueWaitP95Ms)}
                </span>
              </div>
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">后台 Jobs (活跃 / 保留)</span>
                <span className="biu-diag-kv-val">
                  {formatCount(agentAndRuntime.jobs.active)} / {formatCount(agentAndRuntime.jobs.retained)}
                </span>
              </div>
            </div>
          </div>

          <div className="biu-diag-card is-flat">
            <div className="biu-diag-card-label">Web Fetch / MCP / GC 分布</div>
            <div className="biu-diag-kv-list">
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">Web Curl (活跃 / 排队 / 超时)</span>
                <span className="biu-diag-kv-val">
                  {agentAndRuntime.webCurl.active} / {agentAndRuntime.webCurl.queued} / {agentAndRuntime.webCurl.timeouts}
                </span>
              </div>
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">MCP (连接 / 调用 / 错误)</span>
                <span className="biu-diag-kv-val">
                  {agentAndRuntime.mcp.connections} / {formatCount(agentAndRuntime.mcp.calls)} /{' '}
                  {formatCount(agentAndRuntime.mcp.errors)}
                </span>
              </div>
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">GC 分类</span>
                <span className="biu-diag-kv-val">
                  {gcKinds.length === 0
                    ? '暂无记录'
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
          <h4 className="biu-diag-section-title">HTTP 路由延迟排行</h4>
          <span className="biu-diag-muted">共 {sortedRoutes.length} 条归一化路由 · 按 P95 降序</span>
        </div>
        {sortedRoutes.length === 0 ? (
          <div className="biu-diag-empty">当前时间窗口内暂无 HTTP 路由统计</div>
        ) : (
          <div className="biu-diag-table-wrap">
            <table className="biu-diag-table">
              <thead>
                <tr>
                  <th>路由</th>
                  <th className="is-num">请求数</th>
                  <th className="is-num">错误</th>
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
