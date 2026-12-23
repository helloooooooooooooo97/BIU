import { useCallback, useEffect, useState } from 'react'
import { useT } from '@biu/public-i18n/react'
import type { AutomationRuleView, AutomationRunView } from '@biu/type-file-system'
import { FS_NAMESPACE } from '../locales/index.ts'
import { fetchAutomationRuns, replayAutomationRun } from './api.ts'

function statusTone(status: string): 'is-ok' | 'is-warn' | 'is-err' | '' {
  if (status === 'succeeded') return 'is-ok'
  if (status === 'failed' || status === 'dead_letter' || status === 'partial_failed') return 'is-err'
  if (status === 'skipped_loop' || status === 'skipped_cooldown' || status === 'skipped_condition') return 'is-warn'
  return ''
}

function formatRunTime(ts: number): string {
  if (!ts) return ''
  try {
    return new Date(ts).toLocaleString()
  } catch {
    return String(ts)
  }
}

export function RunHistory({
  rule,
  onNavigatePath,
}: {
  rule: AutomationRuleView
  onNavigatePath?: (path: string) => void
}) {
  const t = useT(FS_NAMESPACE)
  const [statusFilter, setStatusFilter] = useState<'all' | 'failed' | 'dead_letter' | 'skipped_loop'>('all')
  const [runs, setRuns] = useState<AutomationRunView[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [replayingId, setReplayingId] = useState<string | null>(null)

  const loadRuns = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const list = await fetchAutomationRuns(rule.id, { limit: 30, status: statusFilter })
      setRuns(list)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [rule.id, statusFilter])

  useEffect(() => {
    void loadRuns()
  }, [loadRuns])

  const handleReplay = async (runId: string) => {
    setReplayingId(runId)
    setError('')
    try {
      await replayAutomationRun(rule.id, runId)
      await loadRuns()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setReplayingId(null)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="fsdb-auto-row" style={{ justifyContent: 'space-between' }}>
        <div className="fsdb-auto-tabs">
          {(
            [
              ['all', t('automation.runs.filterAll')],
              ['failed', t('automation.runs.filterFailed')],
              ['dead_letter', t('automation.runs.filterDeadLetter')],
              ['skipped_loop', t('automation.runs.filterLoop')],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`fsdb-auto-pill${statusFilter === key ? ' is-active' : ''}`}
              onClick={() => setStatusFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <button type="button" className="fsdb-auto-btn" onClick={() => void loadRuns()} disabled={loading}>
          {t('automation.runs.refresh')}
        </button>
      </div>

      {error ? <div className="fsdb-auto-banner is-err">{error}</div> : null}

      {loading && runs.length === 0 ? (
        <div className="fsdb-auto-empty">{t('automation.drawer.loading')}</div>
      ) : runs.length === 0 ? (
        <div className="fsdb-auto-empty">{t('automation.runs.empty')}</div>
      ) : (
        runs.map((run) => {
          const expanded = expandedId === run.id
          const canReplay =
            rule.canManage && (run.status === 'failed' || run.status === 'dead_letter' || run.status === 'partial_failed')
          const recordPath = run.triggerRecordId ? `${run.collectionPath}/${run.triggerRecordId}` : ''
          const loopChain = Array.isArray(run.triggerPayload?.chain)
            ? (run.triggerPayload.chain as string[]).join(' → ')
            : ''
          return (
            <div key={run.id} className="fsdb-auto-card" data-testid={`fsdb-auto-run-${run.id}`}>
              <div
                className="fsdb-auto-card-top"
                style={{ cursor: 'pointer' }}
                onClick={() => setExpandedId(expanded ? null : run.id)}
              >
                <div className="fsdb-auto-card-title">
                  <span className={`fsdb-auto-badge ${statusTone(run.status)}`}>
                    {t(`automation.runs.status.${run.status}`, { defaultValue: run.status })}
                  </span>
                  <span className="fsdb-auto-mono">{run.triggerType}</span>
                  {recordPath ? (
                    <button
                      type="button"
                      className="fsdb-auto-chip"
                      onClick={(e) => {
                        e.stopPropagation()
                        onNavigatePath?.(recordPath)
                      }}
                    >
                      {recordPath}
                    </button>
                  ) : null}
                </div>
                <div className="fsdb-auto-row">
                  <span style={{ fontSize: 11, color: 'var(--biu-color-text-muted)' }}>{run.durationMs}ms</span>
                  {canReplay ? (
                    <button
                      type="button"
                      className="fsdb-auto-btn"
                      disabled={replayingId === run.id}
                      data-testid={`fsdb-auto-replay-${run.id}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        void handleReplay(run.id)
                      }}
                    >
                      {replayingId === run.id ? t('automation.runs.replaying') : t('automation.runs.replay')}
                    </button>
                  ) : null}
                </div>
              </div>

              <div className="fsdb-auto-card-foot">
                <span>{formatRunTime(run.startedAt)}</span>
                <span>depth={run.causeDepth}</span>
              </div>

              {run.errorMessage ? <div className="fsdb-auto-banner is-err">{run.errorMessage}</div> : null}
              {loopChain ? (
                <div className="fsdb-auto-banner is-warn">
                  <span className="fsdb-auto-mono">{loopChain}</span>
                </div>
              ) : null}

              {expanded && run.steps && run.steps.length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
                  {run.steps.map((step) => {
                    const agentPath =
                      typeof step.output?.path === 'string' && step.output.path.startsWith('/agents/')
                        ? step.output.path
                        : typeof step.output?.agentId === 'string' && step.output.agentId
                          ? `/agents/${step.output.agentId}`
                          : ''
                    return (
                      <div
                        key={step.id}
                        className={`fsdb-auto-step ${step.status === 'succeeded' ? 'is-ok' : 'is-err'}`}
                      >
                        <div className="fsdb-auto-row" style={{ justifyContent: 'space-between' }}>
                          <strong>
                            #{step.stepIndex + 1} · {step.actionType}
                          </strong>
                          <span>
                            {step.status} · {step.attempt > 1 ? `×${step.attempt} · ` : ''}
                            {step.durationMs}ms
                          </span>
                        </div>
                        {agentPath ? (
                          <div>
                            <button
                              type="button"
                              className="fsdb-auto-chip"
                              onClick={() => onNavigatePath?.(agentPath)}
                            >
                              {agentPath}
                            </button>
                          </div>
                        ) : null}
                        {typeof step.output?.httpStatus === 'number' ? (
                          <div className="fsdb-auto-mono">HTTP {step.output.httpStatus}</div>
                        ) : null}
                        {step.errorMessage ? <div style={{ color: 'var(--biu-color-danger)' }}>{step.errorMessage}</div> : null}
                        {Object.keys(step.output ?? {}).length > 0 ? (
                          <pre className="fsdb-auto-pre">{JSON.stringify(step.output, null, 2)}</pre>
                        ) : null}
                      </div>
                    )
                  })}
                </div>
              ) : null}
            </div>
          )
        })
      )}
    </div>
  )
}
