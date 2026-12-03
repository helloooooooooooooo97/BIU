import {
  formatClock,
  formatCount,
  formatMs,
  type DiagnosticsHotWorkspace,
  type DiagnosticsSnapshot,
} from './types.ts'

function sortHotWorkspaces(list: DiagnosticsHotWorkspace[]): DiagnosticsHotWorkspace[] {
  return list
    .slice()
    .sort((a, b) => b.sqlTotalMs - a.sqlTotalMs || b.httpRequests - a.httpRequests || b.wsBroadcasts - a.wsBroadcasts)
}

export function DiagnosticsStallsTenantsTab({ snapshot }: { snapshot: DiagnosticsSnapshot }) {
  const stalls = snapshot.stallSnapshots.slice().sort((a, b) => b.ts - a.ts)
  const workspaces = sortHotWorkspaces(snapshot.hotWorkspaces)
  const maxSqlMs = workspaces.reduce((acc, ws) => Math.max(acc, ws.sqlTotalMs), 0)

  return (
    <div className="biu-diag-section" data-testid="diag-tab-stalls-tenants">
      <div className="biu-diag-section">
        <div className="biu-diag-section-head">
          <h4 className="biu-diag-section-title">主线程卡顿快照 ({stalls.length})</h4>
          <span className="biu-diag-muted">Event Loop 阻塞超过阈值时自动抓拍现场</span>
        </div>

        {stalls.length === 0 ? (
          <div className="biu-diag-empty">当前未捕获到主线程卡顿快照</div>
        ) : (
          <div className="biu-diag-timeline" data-testid="diag-stall-timeline">
            {stalls.map((stall, idx) => {
              const critical = stall.lagMs >= 250
              return (
                <div
                  key={`${stall.ts}-${idx}`}
                  className={`biu-diag-stall-item${critical ? ' is-critical' : ''}`}
                  data-testid="diag-stall-item"
                >
                  <div className="biu-diag-card-head">
                    <div className="biu-diag-controls">
                      <span className={`biu-diag-tag ${critical ? 'is-danger' : 'is-warn'}`}>
                        阻塞 {formatMs(stall.lagMs)}
                      </span>
                      <span className="biu-diag-muted">{formatClock(stall.ts)}</span>
                    </div>
                    <div className="biu-diag-kpi-sub">
                      <span>
                        In-Flight <strong>{stall.inFlightCount}</strong>
                      </span>
                      <span>
                        Heap <strong>{stall.heapUsedMb.toFixed(1)} MB</strong>
                      </span>
                      <span>
                        Agent <strong>{stall.activeAgents}</strong>
                      </span>
                      <span>
                        子进程 <strong>{stall.subprocessActive}</strong>
                      </span>
                    </div>
                  </div>

                  {stall.activeSql ? (
                    <div className="biu-diag-topsql-row">
                      <span className="biu-diag-tag is-warn">活跃 SQL</span>
                      <code className="biu-diag-code" style={{ flex: 1 }}>
                        {stall.activeSql}
                      </code>
                    </div>
                  ) : null}

                  {stall.inFlightRoutes.length > 0 ? (
                    <div className="biu-diag-chips">
                      <span className="biu-diag-muted">在途路由：</span>
                      {stall.inFlightRoutes.map((route, rIdx) => (
                        <span key={`${route}-${rIdx}`} className="biu-diag-chip">
                          {route}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </div>

      <div className="biu-diag-section">
        <div className="biu-diag-section-head">
          <h4 className="biu-diag-section-title">租户热点空间 Top {workspaces.length}</h4>
          <span className="biu-diag-muted">按 SQL 累计耗时与请求活跃度排序</span>
        </div>

        {workspaces.length === 0 ? (
          <div className="biu-diag-empty">暂无租户空间活跃度统计</div>
        ) : (
          <div className="biu-diag-table-wrap">
            <table className="biu-diag-table" data-testid="diag-hot-workspaces-table">
              <thead>
                <tr>
                  <th>空间 ID</th>
                  <th className="is-num">HTTP 请求</th>
                  <th className="is-num">SQL 次数</th>
                  <th className="is-num">SQL 总耗时</th>
                  <th className="is-num">WS 广播</th>
                  <th className="is-num">活跃 Agent</th>
                  <th style={{ width: 96 }}>占比</th>
                </tr>
              </thead>
              <tbody>
                {workspaces.map((ws) => {
                  const pct = maxSqlMs > 0 ? Math.min(100, Math.round((ws.sqlTotalMs / maxSqlMs) * 100)) : 0
                  return (
                    <tr key={ws.workspaceId}>
                      <td>
                        <span className="biu-diag-code">{ws.workspaceId}</span>
                      </td>
                      <td className="is-num">{formatCount(ws.httpRequests)}</td>
                      <td className="is-num">{formatCount(ws.sqlCount)}</td>
                      <td className="is-num">
                        <strong>{formatMs(ws.sqlTotalMs)}</strong>
                      </td>
                      <td className="is-num">{formatCount(ws.wsBroadcasts)}</td>
                      <td className="is-num">{formatCount(ws.activeAgents)}</td>
                      <td>
                        <div className="biu-diag-progress" aria-label={`SQL 占比 ${pct}%`}>
                          <div
                            className={`biu-diag-progress-fill${pct >= 80 ? ' is-warn' : ''}`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
