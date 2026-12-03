import { useState } from 'react'
import { CheckIcon, ClipboardDocumentIcon } from '@heroicons/react/16/solid'
import { copyTextToClipboard } from '@biu/biu-ui/clipboard'
import {
  formatClock,
  formatCount,
  formatMs,
  type DiagnosticsSlowSqlItem,
  type DiagnosticsSnapshot,
} from './types.ts'

export type SlowSqlSortKey = 'totalMs' | 'maxMs' | 'count' | 'p95Ms'

const SORT_OPTIONS: Array<{ key: SlowSqlSortKey; label: string }> = [
  { key: 'totalMs', label: '总耗时' },
  { key: 'maxMs', label: '单次最大' },
  { key: 'p95Ms', label: 'P95' },
  { key: 'count', label: '执行次数' },
]

function filterAndSortSql(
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

export function DiagnosticsSlowSqlTab({ snapshot }: { snapshot: DiagnosticsSnapshot }) {
  const [filterText, setFilterText] = useState('')
  const [sortKey, setSortKey] = useState<SlowSqlSortKey>('totalMs')
  const [copiedFingerprint, setCopiedFingerprint] = useState('')

  const rows = filterAndSortSql(snapshot.sqlite.topSlowSql, filterText, sortKey)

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
          <div className="biu-diag-banner-title">当前正在执行的 SQL</div>
          <code className="biu-diag-code">{snapshot.sqlite.activeSql}</code>
        </div>
      ) : null}

      <div className="biu-diag-toolbar">
        <input
          type="search"
          className="biu-diag-input"
          data-testid="diag-sql-filter"
          placeholder="筛选 SQL 指纹或路由…"
          value={filterText}
          onChange={(event) => setFilterText(event.target.value)}
        />
        <div className="biu-diag-controls">
          <span className="biu-diag-select-label">排序</span>
          <div className="biu-diag-seg" role="group" aria-label="慢 SQL 排序方式">
            {SORT_OPTIONS.map((opt) => (
              <button
                key={opt.key}
                type="button"
                data-testid={`diag-sql-sort-${opt.key}`}
                className={`biu-diag-seg-btn${sortKey === opt.key ? ' is-active' : ''}`}
                onClick={() => setSortKey(opt.key)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="biu-diag-empty">
          {snapshot.sqlite.topSlowSql.length === 0
            ? '暂未捕获到慢 SQL（默认阈值 15ms）'
            : '没有匹配当前筛选条件的 SQL 指纹'}
        </div>
      ) : (
        <div className="biu-diag-table-wrap">
          <table className="biu-diag-table" data-testid="diag-slow-sql-table">
            <thead>
              <tr>
                <th>SQL 指纹</th>
                <th className="is-num">
                  <button
                    type="button"
                    className={`biu-diag-th-btn${sortKey === 'count' ? ' is-active' : ''}`}
                    onClick={() => setSortKey('count')}
                  >
                    次数{sortKey === 'count' ? ' ↓' : ''}
                  </button>
                </th>
                <th className="is-num">
                  <button
                    type="button"
                    className={`biu-diag-th-btn${sortKey === 'totalMs' ? ' is-active' : ''}`}
                    onClick={() => setSortKey('totalMs')}
                  >
                    总耗时{sortKey === 'totalMs' ? ' ↓' : ''}
                  </button>
                </th>
                <th className="is-num">均值</th>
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
                    最大{sortKey === 'maxMs' ? ' ↓' : ''}
                  </button>
                </th>
                <th className="is-num">BUSY</th>
                <th>最近路由</th>
                <th className="is-num">最近触发</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((item) => {
                const isCopied = copiedFingerprint === item.fingerprint
                return (
                  <tr key={item.fingerprint} data-sql-fingerprint={item.fingerprint}>
                    <td>
                      <div className="biu-diag-sql-cell">
                        <span className="biu-diag-sql-text">{item.fingerprint}</span>
                        <button
                          type="button"
                          className={`biu-diag-copy-btn${isCopied ? ' is-copied' : ''}`}
                          aria-label="复制 SQL 指纹"
                          onClick={() => void handleCopy(item.fingerprint)}
                        >
                          {isCopied ? (
                            <CheckIcon width={11} height={11} aria-hidden />
                          ) : (
                            <ClipboardDocumentIcon width={11} height={11} aria-hidden />
                          )}
                          {isCopied ? '已复制' : '复制'}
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
                      <span className="biu-diag-code">{item.lastRoute || '—'}</span>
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
