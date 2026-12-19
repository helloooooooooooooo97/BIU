import {
  ArrowTopRightOnSquareIcon,
  CheckIcon,
  ClipboardDocumentIcon,
  FunnelIcon,
  MagnifyingGlassIcon,
  XMarkIcon,
} from '@heroicons/react/24/outline'
import { useT } from '@biu/public-i18n/react'
import { DIAGNOSTICS_I18N_NS } from '../locales/index.ts'
import { resolveTraceSpans } from '../span-utils.ts'
import { SqlExplainPlanBox, SqlHighlightedCode } from '../sql-highlight.tsx'
import {
  formatClock,
  formatMs,
  type DiagnosticsTraceItem,
  type DiagnosticsTraceSpan,
} from '../types.ts'
import { formatSharePct } from './helpers.ts'
import type { E2eTimelineEntry, InspectedNode } from './types.ts'

function CopyableCode({
  value,
  copiedKey,
  activeCopied,
  onCopy,
  copyLabel,
  copiedLabel,
  testId,
}: {
  value: string
  copiedKey: string
  activeCopied: string
  onCopy: (key: string, text: string) => void
  copyLabel: string
  copiedLabel: string
  testId?: string
}) {
  const isCopied = activeCopied === copiedKey
  return (
    <span className="biu-diag-controls">
      <span className="biu-diag-code" data-testid={testId}>
        {value}
      </span>
      <button
        type="button"
        className={`biu-diag-copy-btn${isCopied ? ' is-copied' : ''}`}
        onClick={() => onCopy(copiedKey, value)}
      >
        {isCopied ? (
          <CheckIcon width={11} height={11} aria-hidden />
        ) : (
          <ClipboardDocumentIcon width={11} height={11} aria-hidden />
        )}
        {isCopied ? copiedLabel : copyLabel}
      </button>
    </span>
  )
}

function TimingShareMeter({
  durationMs,
  timelineMs,
  label,
}: {
  durationMs: number
  timelineMs: number
  label: string
}) {
  const pct = formatSharePct(durationMs, timelineMs)
  return (
    <div className="biu-diag-section" style={{ gap: 4 }}>
      <div className="biu-diag-kv">
        <span className="biu-diag-kv-key">{label}</span>
        <span className="biu-diag-kv-val" data-testid="diag-e2e-inspector-share">
          {pct.toFixed(1)}%
        </span>
      </div>
      <div className="biu-e2e-share-bar" aria-hidden>
        <div className="biu-e2e-share-fill" style={{ width: `${Math.max(2, pct)}%` }} />
      </div>
    </div>
  )
}

export function E2eInspectorDrawer({
  entry,
  inspectedNode,
  timelineMs,
  copiedKey,
  remoteLookupBusy,
  onCopy,
  onClose,
  onFilterBySql,
  onFetchRemoteTrace,
  onInspectSlowTrace,
}: {
  entry: E2eTimelineEntry
  inspectedNode: InspectedNode
  timelineMs: number
  copiedKey: string
  remoteLookupBusy: boolean
  onCopy: (key: string, text: string) => void
  onClose: () => void
  onFilterBySql: (sql: string) => void
  onFetchRemoteTrace: (traceId: string) => void
  onInspectSlowTrace?: (traceId: string) => void
}) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  const copyLabel = t('common.copy')
  const copiedLabel = t('common.copied')

  const closeButton = (
    <button
      type="button"
      className="biu-diag-chevron-btn"
      data-testid="diag-e2e-inspector-close"
      title={t('e2ePro.hideInspector')}
      aria-label={t('e2ePro.hideInspector')}
      onClick={onClose}
    >
      <XMarkIcon width={14} height={14} aria-hidden />
    </button>
  )

  if (inspectedNode.kind === 'span') {
    let targetSpan: DiagnosticsTraceSpan | undefined
    let parentTrace: DiagnosticsTraceItem | undefined
    let absOffsetMs = 0
    if (inspectedNode.isAgentSpan && inspectedNode.traceId) {
      parentTrace = entry.derivedAgentTraces.find((a) => a.traceId === inspectedNode.traceId)
      targetSpan = parentTrace
        ? resolveTraceSpans(parentTrace).spans.find((s) => s.spanId === inspectedNode.spanId)
        : undefined
      absOffsetMs = parentTrace
        ? Math.max(0, parentTrace.ts - entry.startedAt) + (targetSpan?.startOffsetMs ?? 0)
        : 0
    } else {
      const row = entry.fetchRows.find((r) => r.key === inspectedNode.fetchKey)
      parentTrace = row?.trace
      targetSpan = row?.spans.find((s) => s.spanId === inspectedNode.spanId)
      absOffsetMs = (row?.fetch.startOffsetMs ?? 0) + (targetSpan?.startOffsetMs ?? 0)
    }

    if (targetSpan) {
      const metaEntries = Object.entries(targetSpan.meta ?? {})
      const isSqlSpan = targetSpan.kind === 'sql'
      return (
        <aside className="biu-e2e-inspector-drawer" data-testid="diag-e2e-inspector">
          <div className="biu-diag-section-head">
            <div className="biu-diag-trace-meta">
              <span className="biu-diag-tag is-accent">{t('e2e.inspectorSpan')}</span>
              <span className={`biu-diag-tag ${targetSpan.status === 'error' ? 'is-danger' : 'is-ok'}`}>
                {t(`e2e.spanKind.${targetSpan.kind}`)} · {targetSpan.status.toUpperCase()}
              </span>
              <strong>{formatMs(targetSpan.durationMs)}</strong>
            </div>
            <div className="biu-diag-controls">
              {parentTrace && onInspectSlowTrace ? (
                <button
                  type="button"
                  className="biu-diag-btn"
                  data-testid="diag-e2e-open-slow-trace"
                  onClick={() => onInspectSlowTrace(parentTrace.traceId)}
                >
                  <ArrowTopRightOnSquareIcon aria-hidden />
                  {t('e2e.openInSlowTraces')}
                </button>
              ) : null}
              {closeButton}
            </div>
          </div>

          {isSqlSpan ? (
            <div className="biu-e2e-sql-card">
              <div className="biu-diag-topsql-row">
                <SqlHighlightedCode sql={targetSpan.name} testId="diag-e2e-inspector-span-name" />
                <button
                  type="button"
                  className={`biu-diag-copy-btn${copiedKey === `span:${targetSpan.spanId}` ? ' is-copied' : ''}`}
                  onClick={() => onCopy(`span:${targetSpan.spanId}`, targetSpan.name)}
                >
                  {copiedKey === `span:${targetSpan.spanId}` ? copiedLabel : copyLabel}
                </button>
              </div>
              <div className="biu-diag-controls">
                <button
                  type="button"
                  className="biu-diag-btn"
                  data-testid="diag-e2e-filter-this-sql"
                  onClick={() => onFilterBySql(targetSpan.name)}
                >
                  <FunnelIcon aria-hidden />
                  {t('e2ePro.filterTracesWithSql')}
                </button>
              </div>
              <SqlExplainPlanBox sql={targetSpan.name} workspaceId={parentTrace?.workspaceId} />
            </div>
          ) : (
            <div className="biu-diag-topsql-row">
              <span className="biu-diag-sql-text" data-testid="diag-e2e-inspector-span-name">
                {targetSpan.name}
              </span>
              <button
                type="button"
                className={`biu-diag-copy-btn${copiedKey === `span:${targetSpan.spanId}` ? ' is-copied' : ''}`}
                onClick={() => onCopy(`span:${targetSpan.spanId}`, targetSpan.name)}
              >
                {copiedKey === `span:${targetSpan.spanId}` ? copiedLabel : copyLabel}
              </button>
            </div>
          )}

          <TimingShareMeter
            durationMs={targetSpan.durationMs}
            timelineMs={timelineMs}
            label={t('e2ePro.shareOfRoute')}
          />

          <div className="biu-diag-inspector-grid">
            {entry.navId ? (
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('e2e.metaNavId')}</span>
                <CopyableCode
                  value={entry.navId}
                  copiedKey={`nav:${entry.navId}`}
                  activeCopied={copiedKey}
                  onCopy={onCopy}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                  testId="diag-e2e-inspector-nav-id"
                />
              </div>
            ) : null}
            {parentTrace ? (
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('e2e.metaTraceId')}</span>
                <CopyableCode
                  value={parentTrace.traceId}
                  copiedKey={`tr:${parentTrace.traceId}`}
                  activeCopied={copiedKey}
                  onCopy={onCopy}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                  testId="diag-e2e-inspector-trace-id"
                />
              </div>
            ) : null}
            <div className="biu-diag-kv">
              <span className="biu-diag-kv-key">{t('e2e.metaSpanId')}</span>
              <span className="biu-diag-kv-val">{targetSpan.spanId}</span>
            </div>
            <div className="biu-diag-kv">
              <span className="biu-diag-kv-key">{t('e2e.metaOffset')}</span>
              <span className="biu-diag-kv-val">+{formatMs(absOffsetMs)}</span>
            </div>
            <div className="biu-diag-kv">
              <span className="biu-diag-kv-key">{t('e2e.metaDuration')}</span>
              <span className="biu-diag-kv-val">{formatMs(targetSpan.durationMs)}</span>
            </div>
            {parentTrace?.workspaceId ? (
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('e2e.metaWorkspace')}</span>
                <span className="biu-diag-kv-val">{parentTrace.workspaceId}</span>
              </div>
            ) : null}
          </div>

          {metaEntries.length > 0 ? (
            <div className="biu-diag-section">
              <span className="biu-diag-card-label">{t('e2e.metaAttributes')}</span>
              <div className="biu-diag-chips" data-testid="diag-e2e-inspector-meta">
                {metaEntries.map(([k, v]) => (
                  <span key={k} className="biu-diag-chip">
                    {k}={String(v)}
                  </span>
                ))}
              </div>
            </div>
          ) : null}
        </aside>
      )
    }
  }

  if (inspectedNode.kind === 'fetch') {
    const row = entry.fetchRows.find((r) => r.key === inspectedNode.fetchKey)
    if (row) {
      const trace = row.trace
      const traceId = row.fetch.traceId || trace?.traceId
      const effectiveDur = Math.max(row.fetch.durationMs, trace?.totalMs ?? 0)
      return (
        <aside className="biu-e2e-inspector-drawer" data-testid="diag-e2e-inspector">
          <div className="biu-diag-section-head">
            <div className="biu-diag-trace-meta">
              <span className="biu-diag-tag is-accent">{t('e2e.inspectorFetch')}</span>
              <span className="biu-diag-tag">{row.fetch.method}</span>
              {row.fetch.status !== undefined ? (
                <span
                  className={`biu-diag-tag is-${row.fetch.status >= 500 ? 'danger' : row.fetch.status >= 400 ? 'warn' : 'ok'}`}
                >
                  {row.fetch.status}
                </span>
              ) : null}
              <span className="biu-diag-code">{row.fetch.path}</span>
            </div>
            <div className="biu-diag-controls">
              {!trace && traceId ? (
                <button
                  type="button"
                  className="biu-diag-btn"
                  disabled={remoteLookupBusy}
                  onClick={() => onFetchRemoteTrace(traceId)}
                >
                  <MagnifyingGlassIcon aria-hidden />
                  {t('e2e.lookupRemoteTrace')}
                </button>
              ) : null}
              {traceId && onInspectSlowTrace ? (
                <button
                  type="button"
                  className="biu-diag-btn"
                  data-testid="diag-e2e-open-slow-trace"
                  onClick={() => onInspectSlowTrace(traceId)}
                >
                  <ArrowTopRightOnSquareIcon aria-hidden />
                  {t('e2e.openInSlowTraces')}
                </button>
              ) : null}
              {closeButton}
            </div>
          </div>

          <TimingShareMeter
            durationMs={effectiveDur}
            timelineMs={timelineMs}
            label={t('e2ePro.shareOfRoute')}
          />

          <div className="biu-diag-inspector-grid">
            {entry.navId ? (
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('e2e.metaNavId')}</span>
                <CopyableCode
                  value={entry.navId}
                  copiedKey={`nav:${entry.navId}`}
                  activeCopied={copiedKey}
                  onCopy={onCopy}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                  testId="diag-e2e-inspector-nav-id"
                />
              </div>
            ) : null}
            {traceId ? (
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('e2e.metaTraceId')}</span>
                <CopyableCode
                  value={traceId}
                  copiedKey={`tr:${traceId}`}
                  activeCopied={copiedKey}
                  onCopy={onCopy}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                  testId="diag-e2e-inspector-trace-id"
                />
              </div>
            ) : null}
            <div className="biu-diag-kv">
              <span className="biu-diag-kv-key">{t('e2e.metaOffset')}</span>
              <span className="biu-diag-kv-val">+{formatMs(row.fetch.startOffsetMs)}</span>
            </div>
            <div className="biu-diag-kv">
              <span className="biu-diag-kv-key">{t('e2e.metaDuration')}</span>
              <span className="biu-diag-kv-val">
                {formatMs(row.fetch.durationMs)}
                {trace ? ` (Server ${formatMs(trace.totalMs)})` : ''}
              </span>
            </div>
            {trace ? (
              <>
                <div className="biu-diag-kv">
                  <span className="biu-diag-kv-key">SQL</span>
                  <span className="biu-diag-kv-val">
                    {trace.sqlCount} ({formatMs(trace.sqlMs)})
                  </span>
                </div>
                <div className="biu-diag-kv">
                  <span className="biu-diag-kv-key">{t('e2e.metaWorkspace')}</span>
                  <span className="biu-diag-kv-val">{trace.workspaceId || 'host'}</span>
                </div>
              </>
            ) : null}
          </div>

          {trace && trace.topSql.length > 0 ? (
            <div className="biu-diag-topsql-list">
              <span className="biu-diag-card-label">Top SQL ({trace.topSql.length})</span>
              {trace.topSql.slice(0, 3).map((sql, i) => (
                <div key={`${trace.traceId}-sql-${i}`} className="biu-e2e-sql-card">
                  <div className="biu-diag-topsql-row">
                    <SqlHighlightedCode sql={sql.fingerprint} />
                    <strong>{formatMs(sql.durationMs)}</strong>
                  </div>
                  <div className="biu-diag-controls">
                    <button
                      type="button"
                      className="biu-diag-btn"
                      data-testid={i === 0 ? 'diag-e2e-filter-this-sql' : `diag-e2e-filter-topsql-${i}`}
                      onClick={() => onFilterBySql(sql.fingerprint)}
                    >
                      <FunnelIcon aria-hidden />
                      {t('e2ePro.filterTracesWithSql')}
                    </button>
                  </div>
                  {i === 0 ? (
                    <SqlExplainPlanBox sql={sql.fingerprint} workspaceId={trace.workspaceId} />
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </aside>
      )
    }
  }

  if (inspectedNode.kind === 'agent') {
    const ag = entry.derivedAgentTraces.find((a) => a.traceId === inspectedNode.traceId)
    if (ag) {
      return (
        <aside className="biu-e2e-inspector-drawer" data-testid="diag-e2e-inspector">
          <div className="biu-diag-section-head">
            <div className="biu-diag-trace-meta">
              <span className="biu-diag-tag is-accent">{t('e2e.derivedAgentLabel')}</span>
              <span className="biu-diag-code">{ag.pattern}</span>
              <strong>{formatMs(ag.totalMs)}</strong>
            </div>
            {closeButton}
          </div>
          <TimingShareMeter
            durationMs={ag.totalMs}
            timelineMs={timelineMs}
            label={t('e2ePro.shareOfRoute')}
          />
          <div className="biu-diag-inspector-grid">
            <div className="biu-diag-kv">
              <span className="biu-diag-kv-key">{t('e2e.metaTraceId')}</span>
              <CopyableCode
                value={ag.traceId}
                copiedKey={`tr:${ag.traceId}`}
                activeCopied={copiedKey}
                onCopy={onCopy}
                copyLabel={copyLabel}
                copiedLabel={copiedLabel}
                testId="diag-e2e-inspector-trace-id"
              />
            </div>
            {ag.parentTraceId ? (
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('e2e.metaParentTraceId')}</span>
                <span className="biu-diag-kv-val">{ag.parentTraceId}</span>
              </div>
            ) : null}
            <div className="biu-diag-kv">
              <span className="biu-diag-kv-key">SQL</span>
              <span className="biu-diag-kv-val">
                {ag.sqlCount} ({formatMs(ag.sqlMs)})
              </span>
            </div>
          </div>
        </aside>
      )
    }
  }

  if (inspectedNode.kind === 'server-log') {
    const log = entry.serverLogs[inspectedNode.index]
    if (log) {
      return (
        <aside className="biu-e2e-inspector-drawer" data-testid="diag-e2e-inspector">
          <div className="biu-diag-section-head">
            <div className="biu-diag-trace-meta">
              <span className={`biu-diag-tag is-${log.level === 'error' ? 'danger' : 'warn'}`}>
                {t('e2e.serverLogLabel')} · {log.level.toUpperCase()}
              </span>
              <span className="biu-diag-chip">{log.scope}</span>
              <span className="biu-diag-muted">{formatClock(log.ts)}</span>
              {log.traceId ? (
                <CopyableCode
                  value={log.traceId}
                  copiedKey={`log-tr:${log.traceId}`}
                  activeCopied={copiedKey}
                  onCopy={onCopy}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                  testId="diag-e2e-inspector-trace-id"
                />
              ) : null}
            </div>
            {closeButton}
          </div>
          <div className="biu-diag-log-msg">{log.message}</div>
        </aside>
      )
    }
  }

  if (inspectedNode.kind === 'client-error') {
    const err = entry.clientErrors[inspectedNode.index]
    if (err) {
      return (
        <aside className="biu-e2e-inspector-drawer" data-testid="diag-e2e-inspector">
          <div className="biu-diag-section-head">
            <div className="biu-diag-trace-meta">
              <span className="biu-diag-tag is-danger">{t('e2e.clientErrorLabel')}</span>
              <span className="biu-diag-chip">{err.source}</span>
              <span className="biu-diag-muted">{formatClock(err.ts)}</span>
              {err.traceId ? (
                <CopyableCode
                  value={err.traceId}
                  copiedKey={`err-tr:${err.traceId}`}
                  activeCopied={copiedKey}
                  onCopy={onCopy}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                  testId="diag-e2e-inspector-trace-id"
                />
              ) : null}
            </div>
            {closeButton}
          </div>
          <div className="biu-diag-log-msg">{err.message}</div>
          {err.stack ? <pre className="biu-diag-stack">{err.stack}</pre> : null}
        </aside>
      )
    }
  }

  // Default: Route / Entry summary inspector
  const primaryTrace = entry.kind === 'unlinked' ? entry.linkedTraces[0] : undefined
  return (
    <aside className="biu-e2e-inspector-drawer" data-testid="diag-e2e-inspector">
      <div className="biu-diag-section-head">
        <div className="biu-diag-trace-meta">
          <span className="biu-diag-tag is-accent">
            {entry.kind === 'route' ? t('e2e.inspectorRoute') : t('e2e.inspectorTrace')}
          </span>
          <span className="biu-diag-code">{entry.route}</span>
          <strong>{formatMs(entry.durationMs)}</strong>
        </div>
        {closeButton}
      </div>

      <TimingShareMeter
        durationMs={entry.durationMs}
        timelineMs={timelineMs}
        label={t('e2ePro.shareOfRoute')}
      />

      <div className="biu-diag-inspector-grid">
        {entry.navId ? (
          <div className="biu-diag-kv">
            <span className="biu-diag-kv-key">{t('e2e.metaNavId')}</span>
            <CopyableCode
              value={entry.navId}
              copiedKey={`nav:${entry.navId}`}
              activeCopied={copiedKey}
              onCopy={onCopy}
              copyLabel={copyLabel}
              copiedLabel={copiedLabel}
              testId="diag-e2e-inspector-nav-id"
            />
          </div>
        ) : null}
        {primaryTrace ? (
          <div className="biu-diag-kv">
            <span className="biu-diag-kv-key">{t('e2e.metaTraceId')}</span>
            <CopyableCode
              value={primaryTrace.traceId}
              copiedKey={`tr:${primaryTrace.traceId}`}
              activeCopied={copiedKey}
              onCopy={onCopy}
              copyLabel={copyLabel}
              copiedLabel={copiedLabel}
              testId="diag-e2e-inspector-trace-id"
            />
          </div>
        ) : null}
        {entry.rawPath ? (
          <div className="biu-diag-kv">
            <span className="biu-diag-kv-key">{t('e2e.metaRawPath')}</span>
            <span className="biu-diag-kv-val">{entry.rawPath}</span>
          </div>
        ) : null}
        <div className="biu-diag-kv">
          <span className="biu-diag-kv-key">{t('e2e.metaTrigger')}</span>
          <span className="biu-diag-kv-val">{t(`e2e.trigger.${entry.trigger}`)}</span>
        </div>
        <div className="biu-diag-kv">
          <span className="biu-diag-kv-key">API / SQL</span>
          <span className="biu-diag-kv-val">
            {entry.totalApiCount} API · {entry.totalSqlCount} SQL ({formatMs(entry.totalSqlMs)})
          </span>
        </div>
      </div>

      {primaryTrace && primaryTrace.topSql.length > 0 ? (
        <div className="biu-diag-topsql-list">
          <span className="biu-diag-card-label">Top SQL ({primaryTrace.topSql.length})</span>
          {primaryTrace.topSql.slice(0, 2).map((sql, i) => (
            <div key={`${primaryTrace.traceId}-entry-sql-${i}`} className="biu-e2e-sql-card">
              <div className="biu-diag-topsql-row">
                <SqlHighlightedCode sql={sql.fingerprint} />
                <strong>{formatMs(sql.durationMs)}</strong>
              </div>
              <div className="biu-diag-controls">
                <button
                  type="button"
                  className="biu-diag-btn"
                  data-testid={i === 0 ? 'diag-e2e-filter-this-sql' : `diag-e2e-filter-entry-sql-${i}`}
                  onClick={() => onFilterBySql(sql.fingerprint)}
                >
                  <FunnelIcon aria-hidden />
                  {t('e2ePro.filterTracesWithSql')}
                </button>
              </div>
              {i === 0 ? (
                <SqlExplainPlanBox sql={sql.fingerprint} workspaceId={primaryTrace.workspaceId} />
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </aside>
  )
}
