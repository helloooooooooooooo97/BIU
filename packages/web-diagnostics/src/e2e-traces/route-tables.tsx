import { useLocale, useT } from '@biu/public-i18n/react'
import { DIAGNOSTICS_I18N_NS } from '../locales/index.ts'
import type { RouteHealthMatrixRow, RouteMatrixSortKey } from '../span-utils.ts'
import { formatCount, formatMs } from '../types.ts'
import { clampNumber } from './helpers.ts'
import { SLOW_ROUTE_LATENCY_MS, type E2eRouteAggregationRow } from './types.ts'

export function E2eRouteHealthMatrix({
  rows,
  activeRouteFilter,
  sortBy,
  sortDir,
  onToggleSort,
  onSelectRoute,
}: {
  rows: readonly RouteHealthMatrixRow[]
  activeRouteFilter: string
  sortBy: RouteMatrixSortKey
  sortDir: 'asc' | 'desc'
  onToggleSort: (col: RouteMatrixSortKey) => void
  onSelectRoute: (route: string) => void
}) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  const maxP95 = Math.max(1, ...rows.map((r) => r.p95Ms))

  const sortArrow = (col: RouteMatrixSortKey) => (sortBy === col ? (sortDir === 'asc' ? ' ↑' : ' ↓') : '')

  return (
    <div className="biu-e2e-matrix-card" data-testid="diag-e2e-route-matrix">
      <div className="biu-diag-section-head">
        <div>
          <span className="biu-diag-card-label">{t('e2ePro.routeMatrixTitle', { count: rows.length })}</span>
          <span className="biu-diag-muted" style={{ marginLeft: 8 }}>
            {t('e2ePro.routeMatrixHint')}
          </span>
        </div>
      </div>

      <div className="biu-diag-table-wrap">
        <table className="biu-diag-table">
          <thead>
            <tr>
              <th>
                <button
                  type="button"
                  className={`biu-diag-th-btn${sortBy === 'route' ? ' is-active' : ''}`}
                  data-testid="diag-e2e-matrix-sort-route"
                  onClick={() => onToggleSort('route')}
                >
                  {t('e2ePro.matrixColRoute')}
                  {sortArrow('route')}
                </button>
              </th>
              <th className="is-num">
                <button
                  type="button"
                  className={`biu-diag-th-btn${sortBy === 'hits' ? ' is-active' : ''}`}
                  data-testid="diag-e2e-matrix-sort-hits"
                  onClick={() => onToggleSort('hits')}
                >
                  {t('e2ePro.matrixColHits')}
                  {sortArrow('hits')}
                </button>
              </th>
              <th className="is-num">
                <button
                  type="button"
                  className={`biu-diag-th-btn${sortBy === 'p50' ? ' is-active' : ''}`}
                  data-testid="diag-e2e-matrix-sort-p50"
                  onClick={() => onToggleSort('p50')}
                >
                  {t('e2ePro.matrixColP50')}
                  {sortArrow('p50')}
                </button>
              </th>
              <th className="is-num">
                <button
                  type="button"
                  className={`biu-diag-th-btn${sortBy === 'p95' ? ' is-active' : ''}`}
                  data-testid="diag-e2e-matrix-sort-p95"
                  onClick={() => onToggleSort('p95')}
                >
                  {t('e2ePro.matrixColP95')}
                  {sortArrow('p95')}
                </button>
              </th>
              <th className="is-num">
                <button
                  type="button"
                  className={`biu-diag-th-btn${sortBy === 'avgApis' ? ' is-active' : ''}`}
                  data-testid="diag-e2e-matrix-sort-avgApis"
                  onClick={() => onToggleSort('avgApis')}
                >
                  {t('e2ePro.matrixColAvgApis')}
                  {sortArrow('avgApis')}
                </button>
              </th>
              <th className="is-num">
                <button
                  type="button"
                  className={`biu-diag-th-btn${sortBy === 'avgSqls' ? ' is-active' : ''}`}
                  data-testid="diag-e2e-matrix-sort-avgSqls"
                  onClick={() => onToggleSort('avgSqls')}
                >
                  {t('e2ePro.matrixColAvgSqls')}
                  {sortArrow('avgSqls')}
                </button>
              </th>
              <th className="is-num">
                <button
                  type="button"
                  className={`biu-diag-th-btn${sortBy === 'errorRate' ? ' is-active' : ''}`}
                  data-testid="diag-e2e-matrix-sort-errorRate"
                  onClick={() => onToggleSort('errorRate')}
                >
                  {t('e2ePro.matrixColErrorRate')}
                  {sortArrow('errorRate')}
                </button>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const isActive = activeRouteFilter === row.route
              const heatPct = clampNumber((row.p95Ms / maxP95) * 100, 4, 100)
              const heatTone =
                row.p95Ms >= 1000 || row.errorRatePct >= 25
                  ? ' is-danger'
                  : row.p95Ms >= SLOW_ROUTE_LATENCY_MS || row.errorRatePct > 0
                    ? ' is-warn'
                    : ''
              return (
                <tr
                  key={row.route}
                  data-testid={`diag-e2e-matrix-row-${row.route}`}
                  className={`biu-e2e-matrix-row${isActive ? ' is-active' : ''}`}
                  onClick={() => onSelectRoute(row.route)}
                >
                  <td>
                    <span className="biu-diag-code">{row.route}</span>
                  </td>
                  <td className="is-num">{formatCount(row.hits)}</td>
                  <td className="is-num">{formatMs(row.p50Ms)}</td>
                  <td className="is-num">
                    <div className="biu-e2e-matrix-p95-cell">
                      <strong>{formatMs(row.p95Ms)}</strong>
                      <span className="biu-e2e-matrix-heat" aria-hidden>
                        <span
                          className={`biu-e2e-matrix-heat-fill${heatTone}`}
                          style={{ width: `${heatPct.toFixed(1)}%` }}
                        />
                      </span>
                    </div>
                  </td>
                  <td className="is-num">{row.avgApis.toFixed(1)}</td>
                  <td className="is-num">{row.avgSqls.toFixed(1)}</td>
                  <td className="is-num">
                    <span className={`biu-diag-tag ${row.errorRatePct > 0 ? 'is-danger' : 'is-ok'}`}>
                      {row.errorRatePct.toFixed(1)}%
                    </span>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

export function E2eRouteAggregationTable({
  rows,
  activeRouteFilter,
  onToggleRouteFilter,
}: {
  rows: readonly E2eRouteAggregationRow[]
  activeRouteFilter: string
  onToggleRouteFilter: (route: string) => void
}) {
  const locale = useLocale()
  const isEn = locale === 'en-US'

  return (
    <div className="biu-diag-section" data-testid="diag-e2e-route-summary">
      <div className="biu-diag-section-head">
        <h4 className="biu-diag-section-title">
          {isEn ? 'Route Aggregation (Per-Navigation SQL & Latency)' : '路由聚合统计（单次导航 SQL 与延迟）'}
        </h4>
        <span className="biu-diag-muted">
          {isEn
            ? `${rows.length} routes · click a row to filter`
            : `${rows.length} 条路由 · 点击行可按路由筛选`}
        </span>
      </div>
      <div className="biu-diag-table-wrap">
        <table className="biu-diag-table" data-testid="diag-e2e-route-summary-table">
          <thead>
            <tr>
              <th>{isEn ? 'Route' : '前端路由'}</th>
              <th className="is-num">{isEn ? 'Visits' : '访问次数'}</th>
              <th className="is-num">P50</th>
              <th className="is-num">P95</th>
              <th className="is-num">{isEn ? 'Avg API / Nav' : '均 API / 次'}</th>
              <th className="is-num">{isEn ? 'Avg SQL / Nav' : '均 SQL / 次'}</th>
              <th className="is-num">{isEn ? 'Max SQL / Nav' : '峰值 SQL / 次'}</th>
              <th className="is-num">{isEn ? 'Avg SQL Time (Total)' : '均 SQL 耗时（累计）'}</th>
              <th className="is-num">{isEn ? 'Errors' : '异常'}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const isFiltered = activeRouteFilter === row.route
              return (
                <tr
                  key={row.route}
                  data-testid={`diag-e2e-route-agg-${row.route}`}
                  style={{
                    cursor: 'pointer',
                    ...(isFiltered ? { background: 'var(--biu-color-bg-hover)' } : {}),
                  }}
                  onClick={() => onToggleRouteFilter(row.route)}
                >
                  <td>
                    <span className="biu-diag-code">{row.route}</span>
                  </td>
                  <td className="is-num">{formatCount(row.visits)}</td>
                  <td className="is-num">{formatMs(row.p50Ms)}</td>
                  <td className="is-num">
                    <strong>{formatMs(row.p95Ms)}</strong>
                  </td>
                  <td className="is-num">{row.avgApiPerNav}</td>
                  <td className="is-num" data-testid={`diag-e2e-route-avg-sql-${row.route}`}>
                    {row.avgSqlPerNav}
                  </td>
                  <td className="is-num" data-testid={`diag-e2e-route-max-sql-${row.route}`}>
                    {row.maxSqlPerNav >= 20 ? (
                      <span className={`biu-diag-tag is-${row.maxSqlPerNav >= 50 ? 'danger' : 'warn'}`}>
                        {formatCount(row.maxSqlPerNav)}
                      </span>
                    ) : (
                      formatCount(row.maxSqlPerNav)
                    )}
                  </td>
                  <td className="is-num" data-testid={`diag-e2e-route-total-sql-${row.route}`}>
                    {formatMs(row.avgSqlMsPerNav)}{' '}
                    <span className="biu-diag-muted">({formatCount(row.totalSqlCount)})</span>
                  </td>
                  <td className="is-num">
                    {row.errorVisits > 0 ? (
                      <span className="biu-diag-tag is-danger">{formatCount(row.errorVisits)}</span>
                    ) : (
                      '0'
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}
