import { useT } from '@biu/public-i18n/react'
import { DIAGNOSTICS_I18N_NS } from '../locales/index.ts'
import { computeMiniPhaseBreakdown } from '../span-utils.ts'
import { formatClock, formatMs } from '../types.ts'
import type { E2eTimelineEntry } from './types.ts'

export function E2eEntryCard({
  entry,
  isSelected,
  onSelect,
}: {
  entry: E2eTimelineEntry
  isSelected: boolean
  onSelect: (entryId: string) => void
}) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  const testId =
    entry.kind === 'route'
      ? `diag-e2e-route-item-${entry.navId}`
      : `diag-e2e-unlinked-item-${entry.navId ?? entry.linkedTraces[0]?.traceId ?? entry.id}`

  const breakdown = computeMiniPhaseBreakdown(entry.durationMs, entry.linkedTraces)
  const breakdownTooltip = [
    breakdown.waitMs > 0.1 ? t('e2ePro.phaseWait', { ms: formatMs(breakdown.waitMs) }) : '',
    breakdown.authMs > 0.1 ? t('e2ePro.phaseAuth', { ms: formatMs(breakdown.authMs) }) : '',
    breakdown.sqlMs > 0.1 ? t('e2ePro.phaseSql', { ms: formatMs(breakdown.sqlMs) }) : '',
    breakdown.llmMcpMs > 0.1 ? t('e2ePro.phaseLlmMcp', { ms: formatMs(breakdown.llmMcpMs) }) : '',
    breakdown.outboundMs > 0.1 ? t('e2ePro.phaseOutbound', { ms: formatMs(breakdown.outboundMs) }) : '',
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <button
      type="button"
      data-testid={testId}
      className={`biu-diag-e2e-item${isSelected ? ' is-selected' : ''}${entry.errorCount > 0 ? ' is-error' : ''}`}
      onClick={() => onSelect(entry.id)}
    >
      <div className="biu-diag-e2e-item-top">
        <span className="biu-diag-e2e-route-name" title={entry.rawPath || entry.route}>
          {entry.route}
        </span>
        <strong>{formatMs(entry.durationMs)}</strong>
      </div>

      <div
        className="biu-e2e-mini-breakdown"
        data-testid="diag-e2e-mini-breakdown"
        title={breakdownTooltip}
      >
        {breakdown.segments.map((seg) => (
          <span
            key={seg.phase}
            className={`biu-e2e-mini-seg is-${seg.phase}`}
            data-phase={seg.phase}
            style={{ width: `${seg.pct.toFixed(1)}%` }}
          />
        ))}
      </div>

      <div className="biu-diag-e2e-item-meta">
        <span className={`biu-diag-tag${entry.kind === 'unlinked' ? '' : ' is-accent'}`}>
          {t(`e2e.trigger.${entry.trigger}`)}
        </span>
        <span>{formatClock(entry.startedAt)}</span>
        <span className="biu-diag-tag">{t('e2e.apiCount', { count: entry.totalApiCount })}</span>
        {entry.totalSqlCount > 0 ? (
          <span className="biu-diag-tag is-warn">
            {t('e2e.sqlSummary', { count: entry.totalSqlCount, ms: formatMs(entry.totalSqlMs) })}
          </span>
        ) : null}
        {entry.derivedAgentTraces.length > 0 ? (
          <span className="biu-diag-tag is-accent">
            {t('e2e.agentCount', { count: entry.derivedAgentTraces.length })}
          </span>
        ) : null}
        {entry.errorCount > 0 ? (
          <span className="biu-diag-tag is-danger">{t('e2e.errorBadge', { count: entry.errorCount })}</span>
        ) : null}
      </div>
    </button>
  )
}

export function E2eTraceListPane({
  leftPaneWidth,
  filteredRoutes,
  filteredUnlinked,
  unlinkedByGroup,
  activeEntryId,
  onSelectEntry,
}: {
  leftPaneWidth: number
  filteredRoutes: readonly E2eTimelineEntry[]
  filteredUnlinked: readonly E2eTimelineEntry[]
  unlinkedByGroup: ReadonlyMap<string, E2eTimelineEntry[]>
  activeEntryId?: string
  onSelectEntry: (entryId: string) => void
}) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  return (
    <div
      className="biu-diag-e2e-pane biu-e2e-left-pane"
      data-testid="diag-e2e-list"
      data-left-width={leftPaneWidth}
    >
      {filteredRoutes.length > 0 ? (
        <>
          <div className="biu-diag-e2e-group-label">
            <span>{t('e2e.groupRoutes', { count: filteredRoutes.length })}</span>
          </div>
          <div className="biu-diag-e2e-list">
            {filteredRoutes.map((entry) => (
              <E2eEntryCard
                key={entry.id}
                entry={entry}
                isSelected={activeEntryId === entry.id}
                onSelect={onSelectEntry}
              />
            ))}
          </div>
        </>
      ) : null}

      {filteredUnlinked.length > 0 ? (
        <>
          <div className="biu-diag-e2e-group-label" data-testid="diag-e2e-unlinked-group">
            <span>{t('e2e.groupUnlinked', { count: filteredUnlinked.length })}</span>
          </div>
          <div className="biu-diag-e2e-list">
            {[...unlinkedByGroup.entries()].map(([groupName, groupItems]) => (
              <div key={groupName} className="biu-diag-section" style={{ gap: 4 }}>
                <span className="biu-diag-muted" style={{ paddingLeft: 4 }}>
                  {groupName} ({groupItems.length})
                </span>
                {groupItems.map((entry) => (
                  <E2eEntryCard
                    key={entry.id}
                    entry={entry}
                    isSelected={activeEntryId === entry.id}
                    onSelect={onSelectEntry}
                  />
                ))}
              </div>
            ))}
          </div>
        </>
      ) : null}
    </div>
  )
}
