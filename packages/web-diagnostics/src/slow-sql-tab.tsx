import { useState } from 'react'
import { CheckIcon, ClipboardDocumentIcon } from '@heroicons/react/16/solid'
import { copyTextToClipboard } from '@biu/biu-ui/clipboard'
import { useT } from '@biu/public-i18n/react'
import { DIAGNOSTICS_I18N_NS, ensureDiagnosticsLocales } from './locales/index.ts'
import {
  formatClock,
  formatCount,
  formatMs,
  type DiagnosticsHotSqlItem,
  type DiagnosticsSlowSqlItem,
  type DiagnosticsSnapshot,
} from './types.ts'

ensureDiagnosticsLocales()

export type SlowSqlSortKey = 'totalMs' | 'maxMs' | 'count' | 'p95Ms'
type HotSqlSortKey = 'count' | 'totalMs' | 'maxMs'
type SqlViewMode = 'slow' | 'hot'

const SLOW_SORT_KEYS: SlowSqlSortKey[] = ['totalMs', 'maxMs', 'p95Ms', 'count']
const HOT_SORT_KEYS: HotSqlSortKey[] = ['count', 'totalMs', 'maxMs']

function filterAndSortSlowSql(
  rows: DiagnosticsSlowSqlItem[],
  query: string,
  sortKey: SlowSqlSortKey,
): DiagnosticsSlowSqlItem[] {
  const needle = query.trim().toLowerCase()
  const filtered = needle
    ? rows.filter(
        (item) =>
          item.fingerprint.toLowerCase().includes(needle) || item.lastRoute.toLowerCase().includes(needle),
      )
    : rows
  return filtered.slice().sort((a, b) => b[sortKey] - a[sortKey] || b.totalMs - a.totalMs)
}

function filterAndSortHotSql(
  rows: DiagnosticsHotSqlItem[],
  query: string,
  sortKey: HotSqlSortKey,
): DiagnosticsHotSqlItem[] {
  const needle = query.trim().toLowerCase()
  const filtered = needle
    ? rows.filter(
        (item) =>
          item.fingerprint.toLowerCase().includes(needle) || item.lastRoute.toLowerCase().includes(needle),
      )
    : rows
  return filtered.slice().sort((a, b) => b[sortKey] - a[sortKey] || b.count - a.count)
}

export function DiagnosticsSlowSqlTab({ snapshot }: { snapshot: DiagnosticsSnapshot }) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  const [viewMode, setViewMode] = useState<SqlViewMode>('slow')
  const [filterText, setFilterText] = useState('')
  const [sortKey, setSortKey] = useState<SlowSqlSortKey>('totalMs')
  const [copiedFingerprint, setCopiedFingerprint] = useState('')

  const hotSqlList = snapshot.sqlite.topHotSql
  const hasHotSql = Array.isArray(hotSqlList)
  const activeMode: SqlViewMode = hasHotSql ? viewMode : 'slow'
  const hotSortKey: HotSqlSortKey = sortKey === 'p95Ms' ? 'count' : sortKey
  const activeSortKeys: SlowSqlSortKey[] = activeMode === 'hot' ? HOT_SORT_KEYS : SLOW_SORT_KEYS
  const activeSortKey: SlowSqlSortKey = activeMode === 'hot' ? hotSortKey : sortKey

  const sortLabelFor = (key: SlowSqlSortKey): string => {
    if (key === 'totalMs') return t('slowSql.sortTotalMs')
    if (key === 'maxMs') return t('slowSql.sortMaxMs')
    if (key === 'count') return t('slowSql.sortCount')
    return 'P95'
  }

  const slowRows = filterAndSortSlowSql(snapshot.sqlite.topSlowSql, filterText, sortKey)
  const hotRows = hasHotSql ? filterAndSortHotSql(hotSqlList, filterText, hotSortKey) : []

  const handleCopy = async (fingerprint: string) => {
    const ok = await copyTextToClipboard(fingerprint)
    if (ok) {
      setCopiedFingerprint(fingerprint)
    }
  }

  return (
    <div className="biu-diag-section" data-testid="diag-tab-slow-sql">
      {snapshot.sqlite.activeSql ? (
        <div className="biu-diag-banner is-warn" data-testid="diag-active-sql">
          <div className="biu-diag-banner-title">{t('slowSql.activeSqlTitle')}</div>
          <code className="biu-diag-code">{snapshot.sqlite.activeSql}</code>
        </div>
      ) : null}

      <div className="biu-diag-toolbar">
        <div className="biu-diag-controls">
          {hasHotSql ? (
            <div className="biu-diag-seg" role="group" aria-label={t('slowSql.viewModeAria')}>
              <button
                type="button"
                data-testid="diag-sql-mode-slow"
                className={`biu-diag-seg-btn${activeMode === 'slow' ? ' is-active' : ''}`}
                onClick={() => setViewMode('slow')}
              >
                {t('slowSql.modeSlow', { count: formatCount(snapshot.sqlite.topSlowSql.length) })}
              </button>
              <button
                type="button"
                data-testid="diag-sql-mode-hot"
                className={`biu-diag-seg-btn${activeMode === 'hot' ? ' is-active' : ''}`}
                onClick={() => setViewMode('hot')}
              >
                {t('slowSql.modeHot', { count: formatCount(hotSqlList.length) })}
              </button>
            </div>
          ) : null}
          <input
            type="search"
            className="biu-diag-input"
            data-testid="diag-sql-filter"
            placeholder={t('slowSql.filterPlaceholder')}
            value={filterText}
            onChange={(event) => setFilterText(event.target.value)}
          />
        </div>
        <div className="biu-diag-controls">
          <span className="biu-diag-select-label">{t('slowSql.sortLabel')}</span>
          <div className="biu-diag-seg" role="group" aria-label={t('slowSql.sortAria')}>
            {activeSortKeys.map((key) => (
              <button
                key={key}
                type="button"
                data-testid={`diag-sql-sort-${key}`}
                className={`biu-diag-seg-btn${activeSortKey === key ? ' is-active' : ''}`}
                onClick={() => setSortKey(key)}
              >
                {sortLabelFor(key)}
              </button>
            ))}
          </div>
        </div>
      </div>

      {activeMode === 'hot' ? (
        hotRows.length === 0 ? (
          <div className="biu-diag-empty" data-testid="diag-hot-sql-empty">
            {hotSqlList && hotSqlList.length === 0 ? t('slowSql.hotEmptyNone') : t('slowSql.emptyFiltered')}
          </div>
        ) : (
          <div className="biu-diag-table-wrap">
            <table className="biu-diag-table" data-testid="diag-hot-sql-table">
              <thead>
                <tr>
                  <th>{t('slowSql.colFingerprint')}</th>
                  <th className="is-num">
                    <button
                      type="button"
                      className={`biu-diag-th-btn${hotSortKey === 'count' ? ' is-active' : ''}`}
                      onClick={() => setSortKey('count')}
                    >
                      {t('slowSql.colCount')}{hotSortKey === 'count' ? ' ↓' : ''}
                    </button>
                  </th>
                  <th className="is-num">
                    <button
                      type="button"
                      className={`biu-diag-th-btn${hotSortKey === 'totalMs' ? ' is-active' : ''}`}
                      onClick={() => setSortKey('totalMs')}
                    >
                      {t('slowSql.colTotal')}{hotSortKey === 'totalMs' ? ' ↓' : ''}
                    </button>
                  </th>
                  <th className="is-num">{t('slowSql.colAvg')}</th>
                  <th className="is-num">
                    <button
                      type="button"
                      className={`biu-diag-th-btn${hotSortKey === 'maxMs' ? ' is-active' : ''}`}
                      onClick={() => setSortKey('maxMs')}
                    >
                      {t('slowSql.colMax')}{hotSortKey === 'maxMs' ? ' ↓' : ''}
                    </button>
                  </th>
                  <th>{t('slowSql.colLastRoute')}</th>
                  <th className="is-num">{t('slowSql.colLastSeen')}</th>
                </tr>
              </thead>
              <tbody>
                {hotRows.map((item) => {
                  const isCopied = copiedFingerprint === item.fingerprint
                  return (
                    <tr key={item.fingerprint} data-sql-fingerprint={item.fingerprint}>
                      <td>
                        <div className="biu-diag-sql-cell">
                          <span className="biu-diag-sql-text">{item.fingerprint}</span>
                          <button
                            type="button"
                            className={`biu-diag-copy-btn${isCopied ? ' is-copied' : ''}`}
                            aria-label={t('slowSql.copyAria')}
                            onClick={() => void handleCopy(item.fingerprint)}
                          >
                            {isCopied ? (
                              <CheckIcon width={11} height={11} aria-hidden />
                            ) : (
                              <ClipboardDocumentIcon width={11} height={11} aria-hidden />
                            )}
                            {isCopied ? t('common.copied') : t('common.copy')}
                          </button>
                        </div>
                      </td>
                      <td className="is-num">
                        <strong>{formatCount(item.count)}</strong>
                      </td>
                      <td className="is-num">{formatMs(item.totalMs)}</td>
                      <td className="is-num">{formatMs(item.avgMs)}</td>
                      <td className="is-num">{formatMs(item.maxMs)}</td>
                      <td>
                        {item.lastRoute ? (
                          item.lastRoute.startsWith('task:') ? (
                            <span className="biu-diag-tag is-accent">{item.lastRoute}</span>
                          ) : (
                            <span className="biu-diag-code">{item.lastRoute}</span>
                          )
                        ) : (
                          <span className="biu-diag-code">—</span>
                        )}
                      </td>
                      <td className="is-num">{formatClock(item.lastSeenAt)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )
      ) : slowRows.length === 0 ? (
        <div className="biu-diag-empty">
          {snapshot.sqlite.topSlowSql.length === 0
            ? t('slowSql.emptyNone')
            : t('slowSql.emptyFiltered')}
        </div>
      ) : (
        <div className="biu-diag-table-wrap">
          <table className="biu-diag-table" data-testid="diag-slow-sql-table">
            <thead>
              <tr>
                <th>{t('slowSql.colFingerprint')}</th>
                <th className="is-num">
                  <button
                    type="button"
                    className={`biu-diag-th-btn${sortKey === 'count' ? ' is-active' : ''}`}
                    onClick={() => setSortKey('count')}
                  >
                    {t('slowSql.colCount')}{sortKey === 'count' ? ' ↓' : ''}
                  </button>
                </th>
                <th className="is-num">
                  <button
                    type="button"
                    className={`biu-diag-th-btn${sortKey === 'totalMs' ? ' is-active' : ''}`}
                    onClick={() => setSortKey('totalMs')}
                  >
                    {t('slowSql.colTotal')}{sortKey === 'totalMs' ? ' ↓' : ''}
                  </button>
                </th>
                <th className="is-num">{t('slowSql.colAvg')}</th>
                <th className="is-num">
                  <button
                    type="button"
                    className={`biu-diag-th-btn${sortKey === 'p95Ms' ? ' is-active' : ''}`}
                    onClick={() => setSortKey('p95Ms')}
                  >
                    P95{sortKey === 'p95Ms' ? ' ↓' : ''}
                  </button>
                </th>
                <th className="is-num">
                  <button
                    type="button"
                    className={`biu-diag-th-btn${sortKey === 'maxMs' ? ' is-active' : ''}`}
                    onClick={() => setSortKey('maxMs')}
                  >
                    {t('slowSql.colMax')}{sortKey === 'maxMs' ? ' ↓' : ''}
                  </button>
                </th>
                <th className="is-num">BUSY</th>
                <th>{t('slowSql.colLastRoute')}</th>
                <th className="is-num">{t('slowSql.colLastSeen')}</th>
              </tr>
            </thead>
            <tbody>
              {slowRows.map((item) => {
                const isCopied = copiedFingerprint === item.fingerprint
                return (
                  <tr key={item.fingerprint} data-sql-fingerprint={item.fingerprint}>
                    <td>
                      <div className="biu-diag-sql-cell">
                        <span className="biu-diag-sql-text">{item.fingerprint}</span>
                        <button
                          type="button"
                          className={`biu-diag-copy-btn${isCopied ? ' is-copied' : ''}`}
                          aria-label={t('slowSql.copyAria')}
                          onClick={() => void handleCopy(item.fingerprint)}
                        >
                          {isCopied ? (
                            <CheckIcon width={11} height={11} aria-hidden />
                          ) : (
                            <ClipboardDocumentIcon width={11} height={11} aria-hidden />
                          )}
                          {isCopied ? t('common.copied') : t('common.copy')}
                        </button>
                      </div>
                    </td>
                    <td className="is-num">{formatCount(item.count)}</td>
                    <td className="is-num">
                      <strong>{formatMs(item.totalMs)}</strong>
                    </td>
                    <td className="is-num">{formatMs(item.avgMs)}</td>
                    <td className="is-num">{formatMs(item.p95Ms)}</td>
                    <td className="is-num">{formatMs(item.maxMs)}</td>
                    <td className="is-num">
                      {item.busyCount > 0 ? (
                        <span className="biu-diag-tag is-danger">{formatCount(item.busyCount)}</span>
                      ) : (
                        '0'
                      )}
                    </td>
                    <td>
                      {item.lastRoute ? (
                        item.lastRoute.startsWith('task:') ? (
                          <span className="biu-diag-tag is-accent">{item.lastRoute}</span>
                        ) : (
                          <span className="biu-diag-code">{item.lastRoute}</span>
                        )
                      ) : (
                        <span className="biu-diag-code">—</span>
                      )}
                    </td>
                    <td className="is-num">{formatClock(item.lastSeenAt)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
