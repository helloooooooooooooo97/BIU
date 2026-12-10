import { useEffect, useRef, useState } from 'react'
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClipboardDocumentIcon,
  MagnifyingGlassIcon,
} from '@heroicons/react/16/solid'
import { copyTextToClipboard } from '@biu/biu-ui/clipboard'
import { useT } from '@biu/public-i18n/react'
import { fetchTraceById } from './api.ts'
import { DIAGNOSTICS_I18N_NS, ensureDiagnosticsLocales } from './locales/index.ts'
import { formatClock, formatMs, type DiagnosticsSnapshot, type DiagnosticsTraceItem } from './types.ts'

ensureDiagnosticsLocales()

function computeWaterfallSegments(trace: DiagnosticsTraceItem) {
  const total = Math.max(trace.totalMs, 0.001)
  const authMs = Math.max(0, trace.authMs)
  const sqlMs = Math.max(0, trace.sqlMs)
  const outboundMs = Math.max(0, trace.outboundMs ?? 0)
  const compressMs = Math.max(0, trace.compressMs)
  const otherMs = Math.max(0, trace.totalMs - authMs - sqlMs - outboundMs - compressMs)
  const sum = Math.max(total, authMs + sqlMs + outboundMs + compressMs + otherMs, 0.001)
  return {
    authMs,
    sqlMs,
    outboundMs,
    compressMs,
    otherMs,
    authPct: (authMs / sum) * 100,
    sqlPct: (sqlMs / sum) * 100,
    outboundPct: (outboundMs / sum) * 100,
    compressPct: (compressMs / sum) * 100,
    otherPct: (otherMs / sum) * 100,
  }
}

function statusTone(status: number): 'ok' | 'warn' | 'danger' {
  if (status >= 500) return 'danger'
  if (status >= 400) return 'warn'
  return 'ok'
}

function TraceCard({
  trace,
  expanded,
  onToggle,
  testIdPrefix,
}: {
  trace: DiagnosticsTraceItem
  expanded: boolean
  onToggle: () => void
  testIdPrefix: string
}) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  const [copiedSql, setCopiedSql] = useState('')
  const wf = computeWaterfallSegments(trace)

  const handleCopySql = async (sql: string) => {
    const ok = await copyTextToClipboard(sql)
    if (ok) setCopiedSql(sql)
  }

  return (
    <div className="biu-diag-trace-card" data-testid={`${testIdPrefix}-${trace.traceId}`}>
      <button type="button" className="biu-diag-trace-head" onClick={onToggle} aria-expanded={expanded}>
        <div className="biu-diag-trace-meta">
          {expanded ? (
            <ChevronDownIcon width={14} height={14} aria-hidden />
          ) : (
            <ChevronRightIcon width={14} height={14} aria-hidden />
          )}
          <span className={`biu-diag-tag is-${statusTone(trace.status)}`}>{trace.status}</span>
          <span className="biu-diag-tag">{trace.method}</span>
          <span className="biu-diag-code">{trace.pattern}</span>
          {trace.nPlusOne ? (
            <span className="biu-diag-tag is-danger" data-testid="diag-n-plus-one-badge">
              N+1 ({trace.sqlCount} SQL)
            </span>
          ) : (
            <span className="biu-diag-tag">{trace.sqlCount} SQL</span>
          )}
          {(trace.outboundCount ?? 0) > 0 ? (
            <span className="biu-diag-tag is-accent" data-testid="diag-outbound-badge">
              {t('slowTraces.outboundBadge', {
                count: trace.outboundCount ?? 0,
                ms: formatMs(trace.outboundMs ?? 0),
              })}
            </span>
          ) : null}
        </div>
        <div className="biu-diag-trace-meta">
          <span className="biu-diag-muted">{trace.workspaceId || 'host'}</span>
          <span className="biu-diag-code">{trace.traceId}</span>
          <span className="biu-diag-muted">{formatClock(trace.ts)}</span>
          <strong>{formatMs(trace.totalMs)}</strong>
        </div>
      </button>

      {expanded ? (
        <div className="biu-diag-section" data-testid={`diag-trace-detail-${trace.traceId}`}>
          <div className="biu-diag-waterfall" aria-label={t('slowTraces.waterfallAria')}>
            {wf.authPct > 0 ? <div className="biu-diag-wf-auth" style={{ width: `${wf.authPct}%` }} /> : null}
            {wf.sqlPct > 0 ? <div className="biu-diag-wf-sql" style={{ width: `${wf.sqlPct}%` }} /> : null}
            {wf.outboundPct > 0 ? (
              <div className="biu-diag-wf-outbound" style={{ width: `${wf.outboundPct}%` }} />
            ) : null}
            {wf.compressPct > 0 ? (
              <div className="biu-diag-wf-compress" style={{ width: `${wf.compressPct}%` }} />
            ) : null}
            {wf.otherPct > 0 ? <div className="biu-diag-wf-other" style={{ width: `${wf.otherPct}%` }} /> : null}
          </div>

          <div className="biu-diag-wf-legend">
            <span className="biu-diag-chart-legend-item">
              <span className="biu-diag-swatch biu-diag-wf-auth" />
              {t('slowTraces.wfAuth', { ms: formatMs(wf.authMs) })}
            </span>
            <span className="biu-diag-chart-legend-item">
              <span className="biu-diag-swatch biu-diag-wf-sql" />
              {t('slowTraces.wfSql', { ms: formatMs(wf.sqlMs), count: trace.sqlCount })}
            </span>
            {(trace.outboundCount ?? 0) > 0 ? (
              <span className="biu-diag-chart-legend-item">
                <span className="biu-diag-swatch biu-diag-wf-outbound" />
                {t('slowTraces.wfOutbound', { ms: formatMs(wf.outboundMs), count: trace.outboundCount ?? 0 })}
              </span>
            ) : null}
            <span className="biu-diag-chart-legend-item">
              <span className="biu-diag-swatch biu-diag-wf-compress" />
              {t('slowTraces.wfCompress', { ms: formatMs(wf.compressMs) })}
            </span>
            <span className="biu-diag-chart-legend-item">
              <span className="biu-diag-swatch biu-diag-wf-other" />
              {t('slowTraces.wfOther', { ms: formatMs(wf.otherMs) })}
            </span>
          </div>

          {trace.topOutbound && trace.topOutbound.length > 0 ? (
            <div className="biu-diag-topsql-list" data-testid="diag-trace-top-outbound">
              <div className="biu-diag-card-label">
                {t('slowTraces.topOutboundTitle', { count: trace.topOutbound.length })}
              </div>
              {trace.topOutbound.map((call, idx) => (
                <div key={`${trace.traceId}-ob-${idx}`} className="biu-diag-topsql-row">
                  <div className="biu-diag-trace-meta">
                    <span className="biu-diag-tag">{call.method}</span>
                    <span
                      className={`biu-diag-tag is-${call.error || call.status >= 500 || call.status === 0 ? 'danger' : call.status >= 400 ? 'warn' : 'ok'}`}
                    >
                      {call.error ? call.error : call.status}
                    </span>
                    <span className="biu-diag-code">{call.target}</span>
                  </div>
                  <strong>{formatMs(call.durationMs)}</strong>
                </div>
              ))}
            </div>
          ) : null}

          {trace.topSql.length > 0 ? (
            <div className="biu-diag-topsql-list">
              <div className="biu-diag-card-label">Top SQL ({trace.topSql.length})</div>
              {trace.topSql.map((sql, idx) => {
                const isCopied = copiedSql === sql.fingerprint
                return (
                  <div key={`${trace.traceId}-sql-${idx}`} className="biu-diag-topsql-row">
                    <span className="biu-diag-sql-text">{sql.fingerprint}</span>
                    <div className="biu-diag-controls">
                      <strong>{formatMs(sql.durationMs)}</strong>
                      <button
                        type="button"
                        className={`biu-diag-copy-btn${isCopied ? ' is-copied' : ''}`}
                        onClick={() => void handleCopySql(sql.fingerprint)}
                      >
                        {isCopied ? (
                          <CheckIcon width={11} height={11} aria-hidden />
                        ) : (
                          <ClipboardDocumentIcon width={11} height={11} aria-hidden />
                        )}
                        {isCopied ? t('common.copied') : t('common.copy')}
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="biu-diag-muted">{t('slowTraces.noSlowSqlSamples')}</div>
          )}
        </div>
      ) : null}
    </div>
  )
}

export function DiagnosticsSlowTracesTab({
  snapshot,
  initialTraceId,
  onInitialTraceConsumed,
}: {
  snapshot: DiagnosticsSnapshot
  initialTraceId?: string
  onInitialTraceConsumed?: () => void
}) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  const [searchInput, setSearchInput] = useState('')
  const [searching, setSearching] = useState(false)
  const [lookupError, setLookupError] = useState('')
  const [lookupTrace, setLookupTrace] = useState<DiagnosticsTraceItem | null>(null)
  const [lookupExpanded, setLookupExpanded] = useState(true)
  const [expandedTraceId, setExpandedTraceId] = useState<string>('')
  const onConsumedRef = useRef(onInitialTraceConsumed)

  useEffect(() => {
    onConsumedRef.current = onInitialTraceConsumed
  }, [onInitialTraceConsumed])

  useEffect(() => {
    const clean = initialTraceId?.trim()
    if (!clean) return
    let active = true
    setSearchInput(clean)
    setSearching(true)
    setLookupError('')
    setLookupTrace(null)
    void fetchTraceById(clean).then((res) => {
      if (!active) return
      if (res.ok) {
        setLookupTrace(res.data)
        setLookupExpanded(true)
      } else {
        setLookupError(res.error)
      }
      setSearching(false)
      onConsumedRef.current?.()
    })
    return () => {
      active = false
    }
  }, [initialTraceId])

  const handleLookup = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const clean = searchInput.trim()
    if (!clean) return
    setSearching(true)
    setLookupError('')
    setLookupTrace(null)
    const res = await fetchTraceById(clean)
    if (res.ok) {
      setLookupTrace(res.data)
      setLookupExpanded(true)
    } else {
      setLookupError(res.error)
    }
    setSearching(false)
  }

  return (
    <div className="biu-diag-section" data-testid="diag-tab-slow-traces">
      <form className="biu-diag-toolbar" onSubmit={(event) => void handleLookup(event)}>
        <div className="biu-diag-controls" style={{ flex: 1 }}>
          <input
            type="text"
            className="biu-diag-input"
            style={{ flex: 1, minWidth: 200 }}
            data-testid="diag-trace-search-input"
            placeholder={t('slowTraces.searchPlaceholder')}
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
          />
          <button
            type="submit"
            className="biu-diag-btn is-primary"
            data-testid="diag-trace-search-submit"
            disabled={searching || !searchInput.trim()}
          >
            <MagnifyingGlassIcon aria-hidden />
            {searching ? t('slowTraces.searching') : t('slowTraces.searchBtn')}
          </button>
          {lookupTrace || lookupError ? (
            <button
              type="button"
              className="biu-diag-btn"
              onClick={() => {
                setLookupTrace(null)
                setLookupError('')
                setSearchInput('')
              }}
            >
              {t('common.clear')}
            </button>
          ) : null}
        </div>
      </form>

      {lookupError ? (
        <div className="biu-diag-banner is-danger" data-testid="diag-trace-lookup-error">
          {lookupError}
        </div>
      ) : null}

      {lookupTrace ? (
        <div className="biu-diag-section" data-testid="diag-trace-lookup-result">
          <div className="biu-diag-card-label">{t('slowTraces.lookupResult')}</div>
          <TraceCard
            trace={lookupTrace}
            expanded={lookupExpanded}
            onToggle={() => setLookupExpanded((v) => !v)}
            testIdPrefix="diag-lookup-trace"
          />
        </div>
      ) : null}

      <div className="biu-diag-section">
        <div className="biu-diag-section-head">
          <h4 className="biu-diag-section-title">{t('slowTraces.recentTitle', { count: snapshot.slowTraces.length })}</h4>
          <span className="biu-diag-muted">{t('slowTraces.recentHint')}</span>
        </div>

        {snapshot.slowTraces.length === 0 ? (
          <div className="biu-diag-empty">{t('slowTraces.empty')}</div>
        ) : (
          <div className="biu-diag-trace-list">
            {snapshot.slowTraces.map((trace) => {
              const isOpen = expandedTraceId === trace.traceId
              return (
                <TraceCard
                  key={trace.traceId}
                  trace={trace}
                  expanded={isOpen}
                  onToggle={() => setExpandedTraceId((cur) => (cur === trace.traceId ? '' : trace.traceId))}
                  testIdPrefix="diag-trace"
                />
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
