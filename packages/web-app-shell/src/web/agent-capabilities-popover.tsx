import { apiFetch } from '@biu/biu-ui/api-client'
import { HeadlessPopover } from '@biu/biu-ui/headless-popover'
import { Squares2X2Icon } from '@heroicons/react/24/outline'
import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'

type AgentOverrideState = 'inherit' | 'on' | 'off'

interface AgentMcpCapability {
  id: string
  name: string
  status: string
  builtin: boolean
  toolCount: number
  totalToolCount: number
  error: string
  agentOverride: AgentOverrideState
  active: boolean
  autoInject: boolean
  reason: string
  sourceLabel: string
  inheritedSourceLabel: string
}

interface AgentSkillCapability {
  id: string
  name: string
  description: string
  source: string
  agentOverride: AgentOverrideState
  active: boolean
  autoInject: boolean
  reason: string
  sourceLabel: string
  inheritedSourceLabel: string
}

interface AgentCapabilitiesPayload {
  agentId: string
  isOwner: boolean
  canEdit: boolean
  canManageWorkspace: boolean
  mcps: AgentMcpCapability[]
  skills: AgentSkillCapability[]
}

const STYLE_ID = 'biu-agent-cap-popover-style'

function ensureStyle() {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = `
.agent-cap-pop{width:344px;max-width:calc(100vw - 24px);max-height:min(74vh,520px);overflow:auto;padding:12px;border:var(--biu-stroke-width) solid var(--biu-color-border-popover,var(--biu-color-border));border-radius:var(--biu-radius-popover,12px);background:var(--biu-color-bg-popover,var(--biu-color-surface));box-shadow:var(--biu-shadow-popover);color:var(--biu-color-text);display:flex;flex-direction:column;gap:12px;font-size:12px}
.agent-cap-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.agent-cap-title{font-size:13px;font-weight:600;color:var(--biu-color-text)}
.agent-cap-summary{font-size:11px;color:var(--biu-color-text-subtle)}
.agent-cap-group{display:flex;flex-direction:column;gap:6px}
.agent-cap-group-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-bottom:2px;border-bottom:var(--biu-stroke-width) solid var(--biu-color-border)}
.agent-cap-group-label{font-size:11px;font-weight:600;color:var(--biu-color-text-subtle)}
.agent-cap-jump{border:0;background:transparent;padding:0;color:var(--biu-color-text-muted);font:inherit;font-size:11px;cursor:pointer}
.agent-cap-jump:hover{color:var(--biu-color-emphasis)}
.agent-cap-list{display:flex;flex-direction:column;gap:4px}
.agent-cap-row{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:7px 8px;border-radius:8px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:color-mix(in srgb,var(--biu-color-bg) 55%,transparent)}
.agent-cap-row.is-dim{opacity:.72}
.agent-cap-main{min-width:0;flex:1;display:flex;flex-direction:column;gap:3px}
.agent-cap-name-line{display:flex;align-items:center;gap:6px;min-width:0}
.agent-cap-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--biu-color-text-subtle)}
.agent-cap-dot.is-ready{background:var(--biu-color-ok)}
.agent-cap-dot.is-error{background:var(--biu-color-danger)}
.agent-cap-name{font-weight:600;color:var(--biu-color-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.agent-cap-meta{font-size:11px;color:var(--biu-color-text-subtle);white-space:nowrap}
.agent-cap-desc{font-size:11px;line-height:1.4;color:var(--biu-color-text-muted);overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.agent-cap-badges{display:flex;align-items:center;flex-wrap:wrap;gap:5px;margin-top:2px}
.agent-cap-badge{display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;font-size:10.5px;line-height:1.4;border:var(--biu-stroke-width) solid var(--biu-color-border);color:var(--biu-color-text-muted)}
.agent-cap-badge.is-override-on{border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted);color:var(--biu-color-emphasis);font-weight:600}
.agent-cap-badge.is-override-off{border-color:color-mix(in srgb,var(--biu-color-danger) 35%,transparent);background:color-mix(in srgb,var(--biu-color-danger) 10%,transparent);color:var(--biu-color-danger)}
.agent-cap-badge.is-inherited-on{border-color:color-mix(in srgb,var(--biu-color-ok) 35%,transparent);color:var(--biu-color-ok)}
.agent-cap-controls{display:flex;flex-direction:column;align-items:flex-end;gap:4px;flex:none}
.agent-cap-switch{position:relative;width:30px;height:17px;border-radius:999px;border:0;padding:0;background:var(--biu-color-bg-hover-strong,var(--biu-color-border));cursor:pointer;transition:background .15s ease}
.agent-cap-switch.is-on{background:var(--biu-color-emphasis)}
.agent-cap-switch:disabled{opacity:.45;cursor:not-allowed}
.agent-cap-switch::after{content:'';position:absolute;top:2px;left:2px;width:13px;height:13px;border-radius:50%;background:#fff;transition:transform .15s ease}
.agent-cap-switch.is-on::after{transform:translateX(13px)}
.agent-cap-reset{border:0;background:transparent;padding:0;font:inherit;font-size:10.5px;color:var(--biu-color-text-subtle);cursor:pointer}
.agent-cap-reset:hover{color:var(--biu-color-emphasis);text-decoration:underline}
.agent-cap-empty{margin:0;padding:6px 2px;font-size:11.5px;color:var(--biu-color-text-subtle)}
.agent-cap-error{margin:0;font-size:11px;color:var(--biu-color-danger)}
`
  document.head.appendChild(style)
}

export function AgentCapabilitiesPopover({
  useSessionView,
}: {
  useSessionView: <S>(sel: (state: { sessionId: string | null }) => S) => S
}) {
  ensureStyle()
  const sessionId = useSessionView((state) => state.sessionId)
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [busyKey, setBusyKey] = useState('')
  const [error, setError] = useState('')
  const [data, setData] = useState<AgentCapabilitiesPayload | null>(null)

  const load = useCallback(async () => {
    if (!sessionId) return
    setLoading(true)
    setError('')
    try {
      const res = await apiFetch(`/api/activations/agent/${encodeURIComponent(sessionId)}`)
      const body = (await res.json().catch(() => ({}))) as AgentCapabilitiesPayload & { error?: string }
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
      setData(body)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [sessionId])

  useEffect(() => {
    if (open && sessionId) void load()
  }, [open, sessionId, load])

  useEffect(() => {
    if (!open) return
    const onDbChange = () => void load()
    window.addEventListener('fsdb:change', onDbChange)
    return () => window.removeEventListener('fsdb:change', onDbChange)
  }, [open, load])

  if (!sessionId) return null

  const setOverride = async (
    resourceKind: 'mcp' | 'skill',
    resourceId: string,
    override: AgentOverrideState,
  ) => {
    const key = `${resourceKind}:${resourceId}`
    setBusyKey(key)
    setError('')
    try {
      const res = await apiFetch('/api/activations/set', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resourceKind,
          resourceId,
          scopeKind: 'agent',
          agentId: sessionId,
          override,
        }),
      })
      const body = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
      await load()
      window.dispatchEvent(new CustomEvent('fsdb:change'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey('')
    }
  }

  const activeMcpCount = (data?.mcps ?? []).filter((m) => m.active).length
  const totalMcpCount = (data?.mcps ?? []).length
  const activeSkillCount = (data?.skills ?? []).filter((s) => s.active).length
  const totalSkillCount = (data?.skills ?? []).length

  const badgeClass = (item: { agentOverride: AgentOverrideState; active: boolean }) => {
    if (item.agentOverride === 'on') return 'agent-cap-badge is-override-on'
    if (item.agentOverride === 'off') return 'agent-cap-badge is-override-off'
    if (item.active) return 'agent-cap-badge is-inherited-on'
    return 'agent-cap-badge'
  }

  return (
    <HeadlessPopover
      open={open}
      onOpenChange={setOpen}
      side="bottom"
      align="end"
      sideOffset={6}
      trigger={
        <button
          type="button"
          className={`chat-view-header-expand${open ? ' is-active' : ''}`}
          title="代理能力总览（MCP / 技能）"
          aria-label="代理能力总览"
          aria-expanded={open}
          data-testid="agent-capabilities-toggle"
        >
          <Squares2X2Icon className="size-4" strokeWidth={1.6} aria-hidden />
        </button>
      }
    >
      <div className="agent-cap-pop" data-testid="agent-capabilities-popover">
        <div className="agent-cap-head">
          <span className="agent-cap-title">代理能力总览</span>
          {data ? (
            <span className="agent-cap-summary">
              MCP {activeMcpCount}/{totalMcpCount} · 技能 {activeSkillCount}/{totalSkillCount}
            </span>
          ) : null}
        </div>

        {loading && !data ? <p className="agent-cap-empty">加载中…</p> : null}
        {error ? <p className="agent-cap-error">{error}</p> : null}

        {data ? (
          <>
            <div className="agent-cap-group">
              <div className="agent-cap-group-head">
                <span className="agent-cap-group-label">MCP 服务器</span>
                <button
                  type="button"
                  className="agent-cap-jump"
                  onClick={() => {
                    setOpen(false)
                    navigate('/mcp')
                  }}
                >
                  管理 /mcp →
                </button>
              </div>
              {data.mcps.length === 0 ? (
                <p className="agent-cap-empty">暂无可见 MCP 服务器</p>
              ) : (
                <div className="agent-cap-list">
                  {data.mcps.map((item) => {
                    const busy = busyKey === `mcp:${item.id}`
                    return (
                      <div
                        key={item.id}
                        className={`agent-cap-row${item.active ? '' : ' is-dim'}`}
                        data-testid={`agent-cap-mcp-${item.id}`}
                      >
                        <div className="agent-cap-main">
                          <div className="agent-cap-name-line">
                            <span
                              className={`agent-cap-dot${item.status === 'ready' ? ' is-ready' : item.status === 'error' ? ' is-error' : ''}`}
                              title={item.status}
                            />
                            <span className="agent-cap-name">{item.name}</span>
                            <span className="agent-cap-meta">{item.toolCount} 工具</span>
                          </div>
                          {item.error ? <span className="agent-cap-error">{item.error}</span> : null}
                          <div className="agent-cap-badges">
                            <span className={badgeClass(item)}>{item.sourceLabel}</span>
                          </div>
                        </div>
                        {!item.builtin ? (
                          <div className="agent-cap-controls">
                            <button
                              type="button"
                              role="switch"
                              aria-checked={item.active}
                              aria-label={`${item.name} 开关`}
                              className={`agent-cap-switch${item.active ? ' is-on' : ''}`}
                              disabled={!data.canEdit || busy}
                              data-testid={`agent-cap-mcp-toggle-${item.id}`}
                              title={item.active ? '为当前代理关闭' : '为当前代理单独开启（可覆盖全局关闭）'}
                              onClick={() => void setOverride('mcp', item.id, item.active ? 'off' : 'on')}
                            />
                            {item.agentOverride !== 'inherit' && data.canEdit ? (
                              <button
                                type="button"
                                className="agent-cap-reset"
                                disabled={busy}
                                data-testid={`agent-cap-mcp-reset-${item.id}`}
                                onClick={() => void setOverride('mcp', item.id, 'inherit')}
                              >
                                恢复继承
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            <div className="agent-cap-group">
              <div className="agent-cap-group-head">
                <span className="agent-cap-group-label">技能（Skills）</span>
                <button
                  type="button"
                  className="agent-cap-jump"
                  onClick={() => {
                    setOpen(false)
                    navigate('/skills')
                  }}
                >
                  管理 /skills →
                </button>
              </div>
              {data.skills.length === 0 ? (
                <p className="agent-cap-empty">暂无可见技能</p>
              ) : (
                <div className="agent-cap-list">
                  {data.skills.map((item) => {
                    const busy = busyKey === `skill:${item.id}`
                    return (
                      <div
                        key={item.id}
                        className={`agent-cap-row${item.active ? '' : ' is-dim'}`}
                        data-testid={`agent-cap-skill-${item.id}`}
                      >
                        <div className="agent-cap-main">
                          <div className="agent-cap-name-line">
                            <span className="agent-cap-name">{item.name}</span>
                          </div>
                          {item.description ? <span className="agent-cap-desc">{item.description}</span> : null}
                          <div className="agent-cap-badges">
                            <span className={badgeClass(item)}>{item.sourceLabel}</span>
                          </div>
                        </div>
                        <div className="agent-cap-controls">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={item.active}
                            aria-label={`${item.name} 开关`}
                            className={`agent-cap-switch${item.active ? ' is-on' : ''}`}
                            disabled={!data.canEdit || busy}
                            data-testid={`agent-cap-skill-toggle-${item.id}`}
                            title={item.active ? '为当前代理关闭' : '为当前代理单独开启（可覆盖全局关闭）'}
                            onClick={() => void setOverride('skill', item.id, item.active ? 'off' : 'on')}
                          />
                          {item.agentOverride !== 'inherit' && data.canEdit ? (
                            <button
                              type="button"
                              className="agent-cap-reset"
                              disabled={busy}
                              data-testid={`agent-cap-skill-reset-${item.id}`}
                              onClick={() => void setOverride('skill', item.id, 'inherit')}
                            >
                              恢复继承
                            </button>
                          ) : null}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </>
        ) : null}
      </div>
    </HeadlessPopover>
  )
}
