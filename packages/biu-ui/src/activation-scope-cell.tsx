import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { apiFetch } from './api-client.ts'
import { HeadlessPopover } from './headless-popover.tsx'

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
  canManageWorkspace: boolean
  isPrivate: boolean
  effective: {
    enabled: boolean
    targetMode: ActivationTargetMode
    agentIds: string[]
    source: 'workspace' | 'personal' | 'legacy' | 'agent-only' | 'off'
    summary: string
    workspaceDefault: ActivationRuleDto | null
    personalOverride: ActivationRuleDto | null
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
.biu-act-pop{width:244px;max-height:min(72vh,400px);overflow:auto;padding:8px 10px;border:var(--biu-stroke-width) solid var(--biu-color-border-popover,var(--biu-color-border));border-radius:var(--biu-radius-popover,10px);background:var(--biu-color-bg-popover,var(--biu-color-surface));box-shadow:var(--biu-shadow-popover);color:var(--biu-color-text);font-size:12px;display:flex;flex-direction:column;gap:8px}
.biu-act-section{display:flex;flex-direction:column;gap:6px}
.biu-act-label{font-size:11px;font-weight:600;color:var(--biu-color-text-subtle);display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:16px}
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
.biu-act-agents{max-height:148px;overflow:auto;display:flex;flex-direction:column;gap:2px}
.biu-act-agent-row{display:flex;align-items:center;gap:6px;padding:4px 6px;border-radius:6px;cursor:pointer;font-size:12px}
.biu-act-agent-row:hover{background:var(--biu-color-bg-hover)}
.biu-act-error{margin:0;font-size:11px;color:var(--biu-color-danger)}
`

function ensureStyle() {
  if (typeof document === 'undefined') return
  let style = document.getElementById(STYLE_ID) as HTMLStyleElement | null
  if (!style) {
    style = document.createElement('style')
    style.id = STYLE_ID
    document.head.appendChild(style)
  }
  if (style.textContent !== STYLE_CSS) style.textContent = STYLE_CSS
}

function ActionSpinner() {
  return <span className="biu-act-spinner" aria-hidden />
}

export function ActivationScopeCell({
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
  /** 自定义触发器；不传时按 variant 渲染胶囊或分体小箭头按钮。 */
  trigger?: ReactElement
  variant?: 'pill' | 'caret'
  /** 分体小箭头按钮的强调色（与主按钮 --biu-tag 保持一致）。 */
  tone?: string
  align?: 'start' | 'center' | 'end'
}) {
  ensureStyle()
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
    try {
      const res = await apiFetch(
        `/api/activations/resource?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(resourceId)}`,
      )
      const body = (await res.json().catch(() => ({}))) as ResourceActivationDetail & { error?: string }
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
      setDetail(body)
      setDisplaySummary(body.effective.summary)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (!silent) setLoading(false)
    }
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
    try {
      const res = await apiFetch('/api/activations/set', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resourceKind: kind, resourceId, ...payload }),
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; effective?: ResourceActivationDetail['effective'] }
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
      if (body.effective) {
        setDisplaySummary(body.effective.summary)
        setDetail((prev) => (prev ? { ...prev, effective: body.effective! } : prev))
      }
      const nextFeedback = opts?.feedbackLabel || '已更新'
      setFeedback(nextFeedback)
      if (kind === 'plugin' && body.effective?.enabled) {
        window.dispatchEvent(new CustomEvent('biu:enable-page-block-plugin', { detail: { plugin: resourceId } }))
      }
      window.dispatchEvent(new CustomEvent('fsdb:change'))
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
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingKey(null)
    }
  }

  const filteredAgents = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = detail?.agents ?? []
    if (!q) return list
    return list.filter((a) => a.title.toLowerCase().includes(q) || a.id.toLowerCase().includes(q))
  }, [detail?.agents, query])

  if (kind === 'mcp' && builtin) {
    if (trigger) return trigger
    if (variant === 'caret') return null
    return (
      <span className={`biu-act-pill is-readonly${displaySummary !== '停用' ? ' is-on' : ''}`}>
        {displaySummary || '内置'}
      </span>
    )
  }

  const eff = detail?.effective
  const summaryIsWorkspace = displaySummary.includes('空间默认') && !displaySummary.includes('已个人关闭')
  const summaryIsOff = !displaySummary || displaySummary === '停用' || displaySummary.includes('已个人关闭')
  const isWorkspaceActive = eff ? eff.source === 'workspace' && eff.enabled : summaryIsWorkspace
  const isPersonalActive = eff ? (eff.source === 'personal' || eff.source === 'legacy') && eff.enabled : !summaryIsOff && !summaryIsWorkspace
  const isOff = eff ? !eff.enabled : summaryIsOff
  const currentScopeKind: 'workspace' | 'account' = isWorkspaceActive && detail?.canManageWorkspace ? 'workspace' : 'account'
  const currentTargetMode: ActivationTargetMode = eff?.targetMode ?? 'all'
  const selectedIds = eff?.agentIds ?? []

  const isOnVisual = displaySummary !== '停用' && !displaySummary.includes('已个人关闭')

  const triggerEl =
    trigger ??
    (variant === 'caret' ? (
      <button
        type="button"
        className="fsdb-action-btn fsdb-action-split-caret"
        style={tone ? { ['--biu-tag' as string]: tone } : undefined}
        aria-label="配置启用范围"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={displaySummary ? `启用范围：${displaySummary}` : '配置启用范围'}
        data-testid={`activation-scope-caret-${kind}-${resourceId}`}
        disabled={disabled}
        onClick={(e) => e.stopPropagation()}
      >
        <svg aria-hidden viewBox="0 0 16 16" width="12" height="12" fill="currentColor">
          <path
            fillRule="evenodd"
            d="M4.22 6.22a.75.75 0 0 1 1.06 0L8 8.94l2.72-2.72a.75.75 0 1 1 1.06 1.06l-3.25 3.25a.75.75 0 0 1-1.06 0L4.22 7.28a.75.75 0 0 1 0-1.06Z"
            clipRule="evenodd"
          />
        </svg>
      </button>
    ) : (
      <button
        type="button"
        className={`biu-act-pill${isOnVisual ? ' is-on' : ''}`}
        data-testid={`activation-scope-${kind}-${resourceId}`}
        disabled={disabled}
        onClick={(e) => e.stopPropagation()}
      >
        {displaySummary || '停用'}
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
            <span>启用层级</span>
            {saving ? (
              <span className="biu-act-status is-saving" role="status">
                保存中…
              </span>
            ) : feedback ? (
              <span className="biu-act-status" role="status" data-testid="activation-scope-feedback">
                ✓ {feedback}
              </span>
            ) : eff?.personalOverride && eff.workspaceDefault ? (
              <button
                type="button"
                className="biu-act-link"
                disabled={saving}
                onClick={() =>
                  void mutate(
                    'reset',
                    { scopeKind: 'account', reset: true },
                    { feedbackLabel: '已恢复空间默认', autoClose: kind === 'plugin' },
                  )
                }
              >
                恢复继承空间默认
              </button>
            ) : null}
          </div>
          <div className="biu-act-seg">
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
                  { feedbackLabel: '已停用', autoClose: true },
                )
              }
            >
              {savingKey === 'off' ? <ActionSpinner /> : null}
              <span>停用</span>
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
                  { feedbackLabel: '已设为仅自己', autoClose: kind === 'plugin' },
                )
              }
            >
              {savingKey === 'personal' ? <ActionSpinner /> : null}
              <span>仅自己</span>
            </button>
            <button
              type="button"
              className={`biu-act-btn${isWorkspaceActive ? ' is-active' : ''}${savingKey === 'workspace' ? ' is-saving' : ''}`}
              aria-busy={savingKey === 'workspace' || undefined}
              disabled={saving || loading || !detail?.canManageWorkspace}
              title={
                detail?.isPrivate
                  ? '请先将分享范围改为「空间」'
                  : !detail?.canManageWorkspace
                    ? '仅空间管理员可设为空间默认'
                    : '空间内所有成员默认启用'
              }
              onClick={() =>
                void mutate(
                  'workspace',
                  {
                    scopeKind: 'workspace',
                    enabled: true,
                    targetMode: currentTargetMode,
                    agentIds: selectedIds,
                  },
                  { feedbackLabel: '已设为空间默认', autoClose: kind === 'plugin' },
                )
              }
            >
              {savingKey === 'workspace' ? <ActionSpinner /> : null}
              <span>空间默认</span>
            </button>
          </div>
          {detail?.isPrivate ? (
            <p className="biu-act-hint">当前记录为私人可见；分享给空间后，管理员可设为「空间默认」。</p>
          ) : eff?.workspaceDefault?.enabled && detail?.canManageWorkspace && !isWorkspaceActive ? (
            <button
              type="button"
              className="biu-act-link"
              style={{ alignSelf: 'flex-start' }}
              disabled={saving}
              onClick={() =>
                void mutate(
                  'workspace-off',
                  { scopeKind: 'workspace', enabled: false },
                  { feedbackLabel: '已关闭空间默认', autoClose: kind === 'plugin' },
                )
              }
            >
              关闭全空间默认
            </button>
          ) : kind !== 'plugin' && isOff ? (
            <p className="biu-act-hint">选择「仅自己」或「空间默认」启用后，可继续指定生效的代理范围。</p>
          ) : null}
        </div>

        {kind !== 'plugin' && eff?.enabled ? (
          <div className="biu-act-section">
            <div className="biu-act-label">
              <span>生效代理范围</span>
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
                      scopeKind: currentScopeKind,
                      enabled: true,
                      targetMode: 'all',
                    },
                    { feedbackLabel: '已设为全部代理' },
                  )
                }
              >
                {savingKey === 'mode:all' ? <ActionSpinner /> : null}
                <span>全部代理</span>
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
                      scopeKind: currentScopeKind,
                      enabled: true,
                      targetMode: 'selected',
                      agentIds: selectedIds,
                    },
                    { feedbackLabel: '已设为指定代理' },
                  )
                }
              >
                {savingKey === 'mode:selected' ? <ActionSpinner /> : null}
                <span>指定代理</span>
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
                      scopeKind: currentScopeKind,
                      enabled: true,
                      targetMode: 'manual',
                    },
                    { feedbackLabel: '已设为仅手动' },
                  )
                }
              >
                {savingKey === 'mode:manual' ? <ActionSpinner /> : null}
                <span>仅手动</span>
              </button>
            </div>
            {currentTargetMode === 'manual' ? (
              <p className="biu-act-hint">不自动注入代理上下文，仅在对话中点名或在单个代理浮窗里单独开启时生效。</p>
            ) : null}
            {currentTargetMode === 'selected' ? (
              <>
                <input
                  type="text"
                  className="biu-act-search"
                  placeholder="搜索代理…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <div className="biu-act-agents">
                  {filteredAgents.length === 0 ? (
                    <p className="biu-act-hint">暂无可选代理</p>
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
                                  scopeKind: currentScopeKind,
                                  enabled: true,
                                  targetMode: 'selected',
                                  agentIds: next,
                                },
                                { feedbackLabel: '已更新代理范围' },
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

        {kind !== 'plugin' && eff && (eff.agentOnIds.length > 0 || eff.agentOffIds.length > 0) ? (
          <p className="biu-act-hint">
            代理单独覆盖：
            {eff.agentOnIds.length > 0 ? `开启 ${eff.agentOnIds.length} 个` : ''}
            {eff.agentOnIds.length > 0 && eff.agentOffIds.length > 0 ? ' · ' : ''}
            {eff.agentOffIds.length > 0 ? `屏蔽 ${eff.agentOffIds.length} 个` : ''}
          </p>
        ) : null}

        {loading && !detail ? <p className="biu-act-hint">读取配置中…</p> : null}
        {error ? <p className="biu-act-error">{error}</p> : null}
      </div>
    </HeadlessPopover>
  )
}
