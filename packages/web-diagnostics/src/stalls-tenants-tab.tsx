import { useT } from '@biu/public-i18n/react'
import { DIAGNOSTICS_I18N_NS, ensureDiagnosticsLocales } from './locales/index.ts'
import {
  formatClock,
  formatCount,
  formatMs,
  type DiagnosticsHotWorkspace,
  type DiagnosticsSnapshot,
} from './types.ts'

ensureDiagnosticsLocales()

function sortHotWorkspaces(list: DiagnosticsHotWorkspace[]): DiagnosticsHotWorkspace[] {
  return list
    .slice()
    .sort((a, b) => b.sqlTotalMs - a.sqlTotalMs || b.httpRequests - a.httpRequests || b.wsBroadcasts - a.wsBroadcasts)
}

export function DiagnosticsStallsTenantsTab({ snapshot }: { snapshot: DiagnosticsSnapshot }) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  const stalls = snapshot.stallSnapshots.slice().sort((a, b) => b.ts - a.ts)
  const workspaces = sortHotWorkspaces(snapshot.hotWorkspaces)
  const maxSqlMs = workspaces.reduce((acc, ws) => Math.max(acc, ws.sqlTotalMs), 0)

  return (
    <div className="biu-diag-section" data-testid="diag-tab-stalls-tenants">
      <div className="biu-diag-section">
        <div className="biu-diag-section-head">
          <h4 className="biu-diag-section-title">{t('stalls.title', { count: stalls.length })}</h4>
          <span className="biu-diag-muted">{t('stalls.subtitle')}</span>
        </div>

        {stalls.length === 0 ? (
          <div className="biu-diag-empty">{t('stalls.empty')}</div>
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
                        {t('stalls.lagBadge', { ms: formatMs(stall.lagMs) })}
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
                        {t('stalls.subprocess')} <strong>{stall.subprocessActive}</strong>
                      </span>
                    </div>
                  </div>

                  {stall.activeSql ? (
                    <div className="biu-diag-topsql-row">
                      <span className="biu-diag-tag is-warn">{t('stalls.activeSql')}</span>
                      <code className="biu-diag-code" style={{ flex: 1 }}>
                        {stall.activeSql}
                      </code>
                    </div>
                  ) : null}

                  {stall.inFlightRoutes.length > 0 ? (
                    <div className="biu-diag-chips">
                      <span className="biu-diag-muted">{t('stalls.inFlightRoutes')}</span>
                      {stall.inFlightRoutes.map((route, rIdx) => (
                        <span key={`${route}-${rIdx}`} className="biu-diag-chip">
                          {route}
                        </span>
                      ))}
                    </div>
                  ) : null}

                  {stall.activeTasks && stall.activeTasks.length > 0 ? (
                    <div className="biu-diag-chips" data-testid="diag-stall-active-tasks">
                      <span className="biu-diag-muted">{t('stalls.activeTasks')}</span>
                      {stall.activeTasks.map((task, tIdx) => (
                        <span key={`${task}-${tIdx}`} className="biu-diag-tag is-accent">
                          {task}
                        </span>
                      ))}
                    </div>
                  ) : null}

                  {stall.recentTopSql && stall.recentTopSql.length > 0 ? (
                    <div className="biu-diag-topsql-list" data-testid="diag-stall-recent-sql">
                      <div className="biu-diag-card-label">
                        {t('stalls.recentSqlTitle', {
                          count: formatCount(stall.recentSqlCount ?? stall.recentTopSql.length),
                        })}
                      </div>
                      {stall.recentTopSql.map((sql, sIdx) => (
                        <div key={`${stall.ts}-rsql-${sIdx}`} className="biu-diag-topsql-row">
                          <span className="biu-diag-sql-text">{sql.fingerprint}</span>
                          <div className="biu-diag-controls">
                            <span className="biu-diag-tag">x{formatCount(sql.count)}</span>
                            <strong>{formatMs(sql.totalMs)}</strong>
                          </div>
                        </div>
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
          <h4 className="biu-diag-section-title">{t('stalls.hotWorkspacesTitle', { count: workspaces.length })}</h4>
          <span className="biu-diag-muted">{t('stalls.hotWorkspacesSubtitle')}</span>
        </div>

        {workspaces.length === 0 ? (
          <div className="biu-diag-empty">{t('stalls.hotWorkspacesEmpty')}</div>
        ) : (
          <div className="biu-diag-table-wrap">
            <table className="biu-diag-table" data-testid="diag-hot-workspaces-table">
              <thead>
                <tr>
                  <th>{t('stalls.colWorkspaceId')}</th>
                  <th className="is-num">{t('stalls.colHttpRequests')}</th>
                  <th className="is-num">{t('stalls.colSqlCount')}</th>
                  <th className="is-num">{t('stalls.colSqlTotalMs')}</th>
                  <th className="is-num">{t('stalls.colWsBroadcasts')}</th>
                  <th className="is-num">{t('stalls.colActiveAgents')}</th>
                  <th style={{ width: 96 }}>{t('stalls.colShare')}</th>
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
                        <div className="biu-diag-progress" aria-label={t('stalls.sqlShareAria', { pct })}>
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
