import { useEffect, useMemo, useState, type ReactElement } from 'react'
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

function ensureStyle() {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = `
.biu-act-pill{display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:2px 8px;border-radius:999px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:transparent;color:var(--biu-color-text-muted);font:inherit;font-size:11.5px;line-height:1.4;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;transition:background .12s ease,border-color .12s ease,color .12s ease}
.biu-act-pill:hover{background:var(--biu-color-bg-hover);color:var(--biu-color-text)}
.biu-act-pill.is-on{border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted);color:var(--biu-color-emphasis)}
.biu-act-pill.is-readonly{cursor:default;opacity:.85}
.biu-act-pop{width:280px;max-height:min(72vh,440px);overflow:auto;padding:10px;border:var(--biu-stroke-width) solid var(--biu-color-border-popover,var(--biu-color-border));border-radius:var(--biu-radius-popover,12px);background:var(--biu-color-bg-popover,var(--biu-color-surface));box-shadow:var(--biu-shadow-popover);color:var(--biu-color-text);font-size:12px;display:flex;flex-direction:column;gap:10px}
.biu-act-section{display:flex;flex-direction:column;gap:6px}
.biu-act-label{font-size:11px;font-weight:600;color:var(--biu-color-text-subtle);display:flex;align-items:center;justify-content:space-between;gap:8px}
.biu-act-seg{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px}
.biu-act-btn{padding:5px 6px;border-radius:7px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:transparent;color:var(--biu-color-text-muted);font:inherit;font-size:11.5px;cursor:pointer;text-align:center;white-space:nowrap}
.biu-act-btn:hover:not(:disabled){background:var(--biu-color-bg-hover);color:var(--biu-color-text)}
.biu-act-btn.is-active{border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted);color:var(--biu-color-emphasis);font-weight:600}
.biu-act-btn:disabled{opacity:.45;cursor:not-allowed}
.biu-act-hint{margin:0;font-size:11px;line-height:1.45;color:var(--biu-color-text-subtle)}
.biu-act-link{border:0;background:transparent;padding:0;color:var(--biu-color-emphasis);font:inherit;font-size:11px;cursor:pointer}
.biu-act-link:hover{text-decoration:underline}
.biu-act-search{width:100%;box-sizing:border-box;padding:5px 8px;border-radius:7px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-bg-input,transparent);color:var(--biu-color-text);font:inherit;font-size:12px;outline:none}
.biu-act-agents{max-height:148px;overflow:auto;display:flex;flex-direction:column;gap:2px}
.biu-act-agent-row{display:flex;align-items:center;gap:6px;padding:4px 6px;border-radius:6px;cursor:pointer;font-size:12px}
.biu-act-agent-row:hover{background:var(--biu-color-bg-hover)}
.biu-act-error{margin:0;font-size:11px;color:var(--biu-color-danger)}
`
  document.head.appendChild(style)
}

export function ActivationScopeCell({
  kind,
  resourceId,
  summary,
  builtin,
  disabled,
  trigger,
  align = 'start',
}: {
  kind: ActivationResourceKind
  resourceId: string
  summary: string
  builtin?: boolean
  disabled?: boolean
  /** 自定义触发器（例如表格「启用 / 停用」动作按钮）；不传则渲染默认胶囊按钮。 */
  trigger?: ReactElement
  align?: 'start' | 'center' | 'end'
}) {
  ensureStyle()
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [detail, setDetail] = useState<ResourceActivationDetail | null>(null)
  const [query, setQuery] = useState('')
  const [displaySummary, setDisplaySummary] = useState(summary)

  useEffect(() => {
    setDisplaySummary(summary)
  }, [summary])

  const loadDetail = async () => {
    if (!resourceId) return
    setLoading(true)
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
      setLoading(false)
    }
  }

  useEffect(() => {
    if (open) void loadDetail()
  }, [open, kind, resourceId])

  const mutate = async (payload: Record<string, unknown>) => {
    setSaving(true)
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
      }
      await loadDetail()
      window.dispatchEvent(new CustomEvent('fsdb:change'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const filteredAgents = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = detail?.agents ?? []
    if (!q) return list
    return list.filter((a) => a.title.toLowerCase().includes(q) || a.id.toLowerCase().includes(q))
  }, [detail?.agents, query])

  if ((kind === 'mcp' && builtin) || disabled) {
    if (trigger) return trigger
    return (
      <span className={`biu-act-pill is-readonly${displaySummary !== '停用' ? ' is-on' : ''}`}>
        {displaySummary || '内置'}
      </span>
    )
  }

  const eff = detail?.effective
  const isWorkspaceActive = eff?.source === 'workspace' && eff.enabled
  const isPersonalActive = (eff?.source === 'personal' || eff?.source === 'legacy') && eff.enabled
  const isOff = !eff?.enabled
  const currentScopeKind: 'workspace' | 'account' = isWorkspaceActive && detail?.canManageWorkspace ? 'workspace' : 'account'
  const currentTargetMode: ActivationTargetMode = eff?.targetMode ?? 'all'
  const selectedIds = eff?.agentIds ?? []

  const isOnVisual = displaySummary !== '停用' && !displaySummary.includes('已个人关闭')

  return (
    <HeadlessPopover
      open={open}
      onOpenChange={setOpen}
      side="bottom"
      align={align}
      trigger={
        trigger ?? (
          <button
            type="button"
            className={`biu-act-pill${isOnVisual ? ' is-on' : ''}`}
            data-testid={`activation-scope-${kind}-${resourceId}`}
            onClick={(e) => e.stopPropagation()}
          >
            {displaySummary || '停用'}
          </button>
        )
      }
    >
      <div
        className="biu-act-pop"
        data-testid={`activation-scope-popover-${kind}-${resourceId}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="biu-act-section">
          <div className="biu-act-label">
            <span>启用层级</span>
            {eff?.personalOverride && eff.workspaceDefault ? (
              <button
                type="button"
                className="biu-act-link"
                disabled={saving}
                onClick={() => void mutate({ scopeKind: 'account', reset: true })}
              >
                恢复继承空间默认
              </button>
            ) : null}
          </div>
          <div className="biu-act-seg">
            <button
              type="button"
              className={`biu-act-btn${isOff ? ' is-active' : ''}`}
              disabled={saving || loading}
              onClick={() =>
                void mutate({
                  scopeKind: 'account',
                  enabled: false,
                  targetMode: currentTargetMode,
                  agentIds: selectedIds,
                })
              }
            >
              停用
            </button>
            <button
              type="button"
              className={`biu-act-btn${isPersonalActive ? ' is-active' : ''}`}
              disabled={saving || loading}
              onClick={() =>
                void mutate({
                  scopeKind: 'account',
                  enabled: true,
                  targetMode: currentTargetMode,
                  agentIds: selectedIds,
                })
              }
            >
              仅自己
            </button>
            <button
              type="button"
              className={`biu-act-btn${isWorkspaceActive ? ' is-active' : ''}`}
              disabled={saving || loading || !detail?.canManageWorkspace}
              title={
                detail?.isPrivate
                  ? '请先将分享范围改为「空间」'
                  : !detail?.canManageWorkspace
                    ? '仅空间管理员可设为空间默认'
                    : '空间内所有成员默认启用'
              }
              onClick={() =>
                void mutate({
                  scopeKind: 'workspace',
                  enabled: true,
                  targetMode: currentTargetMode,
                  agentIds: selectedIds,
                })
              }
            >
              空间默认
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
              onClick={() => void mutate({ scopeKind: 'workspace', enabled: false })}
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
                className={`biu-act-btn${currentTargetMode === 'all' ? ' is-active' : ''}`}
                disabled={saving || loading}
                onClick={() =>
                  void mutate({
                    scopeKind: currentScopeKind,
                    enabled: true,
                    targetMode: 'all',
                  })
                }
              >
                全部代理
              </button>
              <button
                type="button"
                className={`biu-act-btn${currentTargetMode === 'selected' ? ' is-active' : ''}`}
                disabled={saving || loading}
                onClick={() =>
                  void mutate({
                    scopeKind: currentScopeKind,
                    enabled: true,
                    targetMode: 'selected',
                    agentIds: selectedIds,
                  })
                }
              >
                指定代理
              </button>
              <button
                type="button"
                className={`biu-act-btn${currentTargetMode === 'manual' ? ' is-active' : ''}`}
                disabled={saving || loading}
                onClick={() =>
                  void mutate({
                    scopeKind: currentScopeKind,
                    enabled: true,
                    targetMode: 'manual',
                  })
                }
              >
                仅手动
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
                              void mutate({
                                scopeKind: currentScopeKind,
                                enabled: true,
                                targetMode: 'selected',
                                agentIds: next,
                              })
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
