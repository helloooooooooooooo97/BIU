import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from 'react'

const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect
import { emitAppEvent } from '@biu/web-client/app-events'
import { ChevronDownIcon } from '@heroicons/react/16/solid'
import { apiFetch } from '@biu/web-client/api-client'
import { useT } from '@biu/public-i18n/react'
import { HeadlessPopover } from './headless-popover.tsx'
import { BIU_UI_I18N_NS, ensureBiuUiLocales } from './locales/index.ts'
import { ensureStyleTag } from './style-tag.ts'

ensureBiuUiLocales()

export type ActivationResourceKind = 'plugin' | 'mcp' | 'skill'
type ActivationTargetMode = 'all' | 'selected' | 'manual'

interface ActivationRuleDto {
  enabled: boolean
  targetMode: ActivationTargetMode
  agentIds: string[]
}

interface ResourceActivationDetail {
  kind: ActivationResourceKind
  id: string
  isPrivate: boolean
  effective: {
    enabled: boolean
    targetMode: ActivationTargetMode
    agentIds: string[]
    source: 'personal' | 'legacy' | 'agent-only' | 'off'
    summary: string
    personalRule: ActivationRuleDto | null
    agentOnIds: string[]
    agentOffIds: string[]
  }
  agents: Array<{ id: string; title: string }>
}

const STYLE_ID = 'biu-activation-scope-style'

const STYLE_CSS = `
.biu-act-pill{display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:2px 8px;border-radius:999px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:transparent;color:var(--biu-color-text-muted);font:inherit;font-size:11.5px;line-height:1.4;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;transition:background .12s ease,border-color .12s ease,color .12s ease}
.biu-act-pill:hover{background:var(--biu-color-bg-hover);color:var(--biu-color-text)}
.biu-act-pill.is-on{border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted);color:var(--biu-color-emphasis)}
.biu-act-pill.is-readonly{cursor:default;opacity:.85}
.biu-act-pop{width:268px;max-height:min(72vh,420px);overflow:auto;padding:10px;border:var(--biu-stroke-width) solid var(--biu-color-border-popover,var(--biu-color-border));border-radius:var(--biu-radius-popover,10px);background:var(--biu-color-bg-popover,var(--biu-color-surface));box-shadow:var(--biu-shadow-popover);color:var(--biu-color-text);font-size:12px;display:flex;flex-direction:column;gap:8px}
.biu-act-section{display:flex;flex-direction:column;gap:6px}
.biu-act-label{font-size:11px;font-weight:600;color:var(--biu-color-text-subtle);display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:16px}
.biu-act-title{display:inline-flex;align-items:center;gap:5px;color:var(--biu-color-text);font-size:12px;font-weight:600}
.biu-act-title svg{width:13px;height:13px;flex:none;color:var(--biu-color-emphasis)}
.biu-act-status{display:inline-flex;align-items:center;gap:3px;font-size:11px;font-weight:500;color:var(--biu-color-emphasis);white-space:nowrap}
.biu-act-status.is-saving{color:var(--biu-color-text-subtle)}
.biu-act-seg{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:2px;padding:2px;border-radius:8px;background:var(--biu-color-bg-hover)}
.biu-act-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:26px;padding:0 6px;border-radius:6px;border:0;background:transparent;color:var(--biu-color-text-muted);font:inherit;font-size:12px;font-weight:500;cursor:pointer;text-align:center;white-space:nowrap;transition:background .12s ease,color .12s ease,box-shadow .12s ease,transform .09s ease,opacity .12s ease}
.biu-act-btn:hover:not(:disabled){background:color-mix(in srgb,var(--biu-color-text) 6%,transparent);color:var(--biu-color-text)}
.biu-act-btn:active:not(:disabled){transform:scale(.96)}
.biu-act-btn.is-active{background:var(--biu-color-emphasis-muted);color:var(--biu-color-emphasis);font-weight:600;box-shadow:inset 0 0 0 var(--biu-stroke-width) var(--biu-color-emphasis-border)}
.biu-act-btn:disabled{opacity:.42;cursor:not-allowed}
.biu-act-btn.is-saving,.biu-act-btn.is-saving:disabled{opacity:.92;cursor:progress}
.biu-act-spinner{width:11px;height:11px;flex:none;border-radius:999px;border:1.5px solid color-mix(in srgb,currentColor 28%,transparent);border-top-color:currentColor;box-sizing:border-box;animation:biu-act-spin .65s linear infinite}
@keyframes biu-act-spin{to{transform:rotate(360deg)}}
.biu-act-hint{margin:0;font-size:11px;line-height:1.45;color:var(--biu-color-text-subtle)}
.biu-act-link{border:0;background:transparent;padding:0;color:var(--biu-color-emphasis);font:inherit;font-size:11px;cursor:pointer}
.biu-act-link:hover{text-decoration:underline}
.biu-act-search{width:100%;box-sizing:border-box;padding:5px 8px;border-radius:7px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-bg-input,transparent);color:var(--biu-color-text);font:inherit;font-size:12px;outline:none}
.biu-act-agents{max-height:210px;overflow:auto;display:flex;flex-direction:column;gap:2px}
.biu-act-agent-row{display:flex;align-items:center;gap:6px;padding:5px 6px;border-radius:6px;cursor:pointer;font-size:12px;user-select:none}
.biu-act-agent-row:hover{background:var(--biu-color-bg-hover)}
.biu-act-error{margin:0;font-size:11px;color:var(--biu-color-danger)}
`

function ensureStyle() {
  ensureStyleTag(STYLE_ID, STYLE_CSS)
}

function ActionSpinner() {
  return <span className="biu-act-spinner" aria-hidden />
}

async function fetchResourceActivationDetail(
  kind: ActivationResourceKind,
  resourceId: string,
): Promise<{ ok: true; data: ResourceActivationDetail } | { ok: false; error: string }> {
  try {
    const res = await apiFetch(
      `/api/activations/resource?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(resourceId)}`,
    )
    const body = (await res.json().catch(() => ({}))) as ResourceActivationDetail & { error?: string }
    if (!res.ok) return { ok: false, error: body.error || `HTTP ${res.status}` }
    return { ok: true, data: body }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function postResourceActivation(
  kind: ActivationResourceKind,
  resourceId: string,
  payload: Record<string, unknown>,
): Promise<{ ok: true; effective?: ResourceActivationDetail['effective'] } | { ok: false; error: string }> {
  try {
    const res = await apiFetch('/api/activations/set', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resourceKind: kind, resourceId, ...payload }),
    })
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean
      error?: string
      effective?: ResourceActivationDetail['effective']
    }
    if (!res.ok) return { ok: false, error: body.error || `HTTP ${res.status}` }
    return { ok: true, effective: body.effective }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function ActivationScopeCell(props: {
  kind: ActivationResourceKind
  resourceId: string
  summary: string
  builtin?: boolean
  disabled?: boolean
  /** 自定义触发器；不传时按 variant 渲染胶囊或分体小箭头。 */
  trigger?: ReactElement
  variant?: 'pill' | 'caret'
  /** 分体右侧按钮的强调色（与主按钮 --biu-tag 保持一致）。 */
  tone?: string
  align?: 'start' | 'center' | 'end'
}) {
  useIsomorphicLayoutEffect(() => {
    ensureStyle()
  }, [])
  return <ActivationScopeCellInner {...props} />
}

function ActivationScopeCellInner({
  kind,
  resourceId,
  summary,
  builtin,
  disabled,
  trigger,
  variant = 'pill',
  tone,
  align = 'start',
}: {
  kind: ActivationResourceKind
  resourceId: string
  summary: string
  builtin?: boolean
  disabled?: boolean
  trigger?: ReactElement
  variant?: 'pill' | 'caret'
  tone?: string
  align?: 'start' | 'center' | 'end'
}) {
  const t = useT(BIU_UI_I18N_NS)
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [savingKey, setSavingKey] = useState<string | null>(null)
  const [feedback, setFeedback] = useState('')
  const [error, setError] = useState('')
  const [detail, setDetail] = useState<ResourceActivationDetail | null>(null)
  const [query, setQuery] = useState('')
  const [displaySummary, setDisplaySummary] = useState(summary)
  const closeTimerRef = useRef<number | null>(null)
  const feedbackTimerRef = useRef<number | null>(null)

  const saving = savingKey !== null

  const clearTimers = () => {
    if (closeTimerRef.current != null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
    if (feedbackTimerRef.current != null) {
      window.clearTimeout(feedbackTimerRef.current)
      feedbackTimerRef.current = null
    }
  }

  useEffect(() => clearTimers, [])

  useEffect(() => {
    setDisplaySummary(summary)
  }, [summary])

  useEffect(() => {
    if (!open) {
      clearTimers()
      setFeedback('')
      setError('')
    }
  }, [open])

  const loadDetail = async (silent = false) => {
    if (!resourceId) return
    if (!silent) setLoading(true)
    setError('')
    const result = await fetchResourceActivationDetail(kind, resourceId)
    if (result.ok) {
      setDetail(result.data)
      setDisplaySummary(result.data.effective.summary)
    } else {
      setError(result.error)
    }
    if (!silent) setLoading(false)
  }

  useEffect(() => {
    if (open) void loadDetail()
  }, [open, kind, resourceId])

  const mutate = async (
    key: string,
    payload: Record<string, unknown>,
    opts?: { feedbackLabel?: string; autoClose?: boolean },
  ) => {
    clearTimers()
    setSavingKey(key)
    setFeedback('')
    setError('')
    const result = await postResourceActivation(kind, resourceId, payload)
    if (result.ok) {
      if (result.effective) {
        const eff = result.effective
        setDisplaySummary(eff.summary)
        setDetail((prev) => (prev ? { ...prev, effective: eff } : prev))
      }
      const nextFeedback = opts?.feedbackLabel || t('activation.updated')
      setFeedback(nextFeedback)
      if (kind === 'plugin' && result.effective?.enabled) {
        emitAppEvent('biu:enable-page-block-plugin', { plugin: resourceId })
      }
      emitAppEvent('fsdb:change')
      if (opts?.autoClose) {
        closeTimerRef.current = window.setTimeout(() => {
          closeTimerRef.current = null
          setOpen(false)
        }, 360)
      } else {
        void loadDetail(true)
        feedbackTimerRef.current = window.setTimeout(() => {
          feedbackTimerRef.current = null
          setFeedback('')
        }, 1800)
      }
    } else {
      setError(result.error)
    }
    setSavingKey(null)
  }

  const filteredAgents = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = detail?.agents ?? []
    if (!q) return list
    return list.filter((a) => a.title.toLowerCase().includes(q) || a.id.toLowerCase().includes(q))
  }, [detail?.agents, query])

  const localizeSummarySegment = (segment: string): string => {
    const s = segment.trim()
    if (!s) return ''
    if (s === '停用') return t('activation.disabled')
    if (s === '内置') return t('activation.builtin')
    if (s === '已启用') return t('activation.enabled')
    if (s === '仅手动') return t('activation.manualOnly')
    if (s === '全部代理') return t('activation.allAgents')
    if (s === '仅自己') return t('activation.personalOnly')
    const enabledAgents = s.match(/^已开启\s*\((\d+)\s*个代理\)$/)
    if (enabledAgents) return t('activation.enabledAgentsCount', { count: enabledAgents[1]! })
    const agentsOnly = s.match(/^(\d+)\s*个代理$/)
    if (agentsOnly) return t('activation.agentsCount', { count: agentsOnly[1]! })
    return s
  }

  const localizeSummary = (raw: string): string => {
    const trimmed = String(raw ?? '').trim()
    if (!trimmed) return ''
    if (trimmed.includes('·')) {
      return trimmed
        .split('·')
        .map((part) => localizeSummarySegment(part))
        .filter(Boolean)
        .join(' · ')
    }
    return localizeSummarySegment(trimmed)
  }

  const isOffSummary = (s: string) => !s || s === '停用' || s === 'Off' || s === 'Disabled' || s === t('activation.disabled')
  const localizedSummary = localizeSummary(displaySummary)

  if ((kind === 'mcp' || kind === 'skill') && builtin) {
    if (trigger) return trigger
    if (variant === 'caret') return null
    return (
      <span className={`biu-act-pill is-readonly${!isOffSummary(displaySummary) ? ' is-on' : ''}`}>
        {localizedSummary || t('activation.builtin')}
      </span>
    )
  }

  const eff = detail?.effective
  const summaryIsOff = isOffSummary(displaySummary)
  const isPersonalActive = eff ? eff.enabled : !summaryIsOff
  const isOff = !isPersonalActive
  const currentTargetMode: ActivationTargetMode = eff?.targetMode ?? 'all'
  const selectedIds = eff?.agentIds ?? []

  const isOnVisual = !summaryIsOff

  const triggerEl =
    trigger ??
    (variant === 'caret' ? (
      <button
        type="button"
        className="fsdb-action-btn fsdb-action-split-caret"
        style={tone ? ({ '--biu-tag': tone } as CSSProperties) : undefined}
        aria-label={t('activation.configureScopeAria')}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={localizedSummary ? t('activation.scopeTitle', { summary: localizedSummary }) : t('activation.configureScopeAria')}
        data-testid={`activation-scope-caret-${kind}-${resourceId}`}
        disabled={disabled}
        onClick={(e) => e.stopPropagation()}
      >
        <ChevronDownIcon aria-hidden width={12} height={12} />
      </button>
    ) : (
      <button
        type="button"
        className={`biu-act-pill${isOnVisual ? ' is-on' : ''}`}
        data-testid={`activation-scope-${kind}-${resourceId}`}
        disabled={disabled}
        onClick={(e) => e.stopPropagation()}
      >
        {localizedSummary || t('activation.disabled')}
      </button>
    ))

  return (
    <HeadlessPopover
      open={open && !disabled}
      onOpenChange={(next) => {
        if (disabled) return
        setOpen(next)
      }}
      side="bottom"
      align={align}
      trigger={triggerEl}
    >
      <div
        className="biu-act-pop"
        data-testid={`activation-scope-popover-${kind}-${resourceId}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="biu-act-section">
          <div className="biu-act-label">
            <span>{t('activation.personalStatus')}</span>
            {saving ? (
              <span className="biu-act-status is-saving" role="status">
                {t('activation.saving')}
              </span>
            ) : feedback ? (
              <span className="biu-act-status" role="status" data-testid="activation-scope-feedback">
                ✓ {feedback}
              </span>
            ) : null}
          </div>
          <div className="biu-act-seg" style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}>
            <button
              type="button"
              className={`biu-act-btn${isOff ? ' is-active' : ''}${savingKey === 'off' ? ' is-saving' : ''}`}
              aria-busy={savingKey === 'off' || undefined}
              disabled={saving || loading}
              onClick={() =>
                void mutate(
                  'off',
                  {
                    scopeKind: 'account',
                    enabled: false,
                    targetMode: currentTargetMode,
                    agentIds: selectedIds,
                  },
                  { feedbackLabel: t('activation.feedbackDisabled'), autoClose: true },
                )
              }
            >
              {savingKey === 'off' ? <ActionSpinner /> : null}
              <span>{t('activation.disabled')}</span>
            </button>
            <button
              type="button"
              className={`biu-act-btn${isPersonalActive ? ' is-active' : ''}${savingKey === 'personal' ? ' is-saving' : ''}`}
              aria-busy={savingKey === 'personal' || undefined}
              disabled={saving || loading}
              onClick={() =>
                void mutate(
                  'personal',
                  {
                    scopeKind: 'account',
                    enabled: true,
                    targetMode: currentTargetMode,
                    agentIds: selectedIds,
                  },
                  { feedbackLabel: t('activation.feedbackEnabled'), autoClose: kind === 'plugin' },
                )
              }
            >
              {savingKey === 'personal' ? <ActionSpinner /> : null}
              <span>{t('activation.enabled')}</span>
            </button>
          </div>
          {kind !== 'plugin' && isOff ? (
            <p className="biu-act-hint">{t('activation.enableHint')}</p>
          ) : null}
        </div>

        {kind !== 'plugin' && eff?.enabled ? (
          <div className="biu-act-section">
            <div className="biu-act-label">
              <span>{t('activation.targetScopeLabel')}</span>
            </div>
            <div className="biu-act-seg">
              <button
                type="button"
                className={`biu-act-btn${currentTargetMode === 'all' ? ' is-active' : ''}${savingKey === 'mode:all' ? ' is-saving' : ''}`}
                aria-busy={savingKey === 'mode:all' || undefined}
                disabled={saving || loading}
                onClick={() =>
                  void mutate(
                    'mode:all',
                    {
                      scopeKind: 'account',
                      enabled: true,
                      targetMode: 'all',
                    },
                    { feedbackLabel: t('activation.feedbackAllAgents') },
                  )
                }
              >
                {savingKey === 'mode:all' ? <ActionSpinner /> : null}
                <span>{t('activation.allAgents')}</span>
              </button>
              <button
                type="button"
                className={`biu-act-btn${currentTargetMode === 'selected' ? ' is-active' : ''}${savingKey === 'mode:selected' ? ' is-saving' : ''}`}
                aria-busy={savingKey === 'mode:selected' || undefined}
                disabled={saving || loading}
                onClick={() =>
                  void mutate(
                    'mode:selected',
                    {
                      scopeKind: 'account',
                      enabled: true,
                      targetMode: 'selected',
                      agentIds: selectedIds,
                    },
                    { feedbackLabel: t('activation.feedbackSelectedAgents') },
                  )
                }
              >
                {savingKey === 'mode:selected' ? <ActionSpinner /> : null}
                <span>{t('activation.selectedAgents')}</span>
              </button>
              <button
                type="button"
                className={`biu-act-btn${currentTargetMode === 'manual' ? ' is-active' : ''}${savingKey === 'mode:manual' ? ' is-saving' : ''}`}
                aria-busy={savingKey === 'mode:manual' || undefined}
                disabled={saving || loading}
                onClick={() =>
                  void mutate(
                    'mode:manual',
                    {
                      scopeKind: 'account',
                      enabled: true,
                      targetMode: 'manual',
                    },
                    { feedbackLabel: t('activation.feedbackManualOnly') },
                  )
                }
              >
                {savingKey === 'mode:manual' ? <ActionSpinner /> : null}
                <span>{t('activation.manualOnly')}</span>
              </button>
            </div>
            {currentTargetMode === 'manual' ? (
              <p className="biu-act-hint">{t('activation.manualHint')}</p>
            ) : null}
            {currentTargetMode === 'selected' ? (
              <>
                <input
                  type="text"
                  className="biu-act-search"
                  placeholder={t('activation.searchAgents')}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <div className="biu-act-agents">
                  {filteredAgents.length === 0 ? (
                    <p className="biu-act-hint">{t('activation.emptyAgents')}</p>
                  ) : (
                    filteredAgents.map((agent) => {
                      const checked = selectedIds.includes(agent.id)
                      return (
                        <label key={agent.id} className="biu-act-agent-row">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={saving}
                            onChange={() => {
                              const next = checked
                                ? selectedIds.filter((id) => id !== agent.id)
                                : [...selectedIds, agent.id]
                              void mutate(
                                `agent:${agent.id}`,
                                {
                                  scopeKind: 'account',
                                  enabled: true,
                                  targetMode: 'selected',
                                  agentIds: next,
                                },
                                { feedbackLabel: t('activation.feedbackUpdatedAgents') },
                              )
                            }}
                          />
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {agent.title || agent.id}
                          </span>
                        </label>
                      )
                    })
                  )}
                </div>
              </>
            ) : null}
          </div>
        ) : null}

        {loading && !detail ? <p className="biu-act-hint">{t('activation.loadingConfig')}</p> : null}
        {error ? <p className="biu-act-error">{error}</p> : null}
      </div>
    </HeadlessPopover>
  )
}
