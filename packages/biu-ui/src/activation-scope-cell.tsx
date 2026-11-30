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

interface BatchChannelOption {
  id: string
  name: string
  memberCount: number
  accessMode?: 'private' | 'workspace'
}

interface BatchMemberViewOption {
  id: string
  name: string
  memberCount: number
}

interface BatchAgentViewOption {
  id: string
  name: string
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
.biu-act-agents,.biu-act-batch-list{max-height:210px;overflow:auto;display:flex;flex-direction:column;gap:2px}
.biu-act-group-title{font-size:10.5px;font-weight:600;color:var(--biu-color-text-subtle);padding:4px 4px 2px}
.biu-act-agent-row,.biu-act-batch-row{display:flex;align-items:center;gap:6px;padding:5px 6px;border-radius:6px;cursor:pointer;font-size:12px;user-select:none}
.biu-act-agent-row:hover,.biu-act-batch-row:hover{background:var(--biu-color-bg-hover)}
.biu-act-batch-row.is-checked{background:color-mix(in srgb,var(--biu-color-emphasis) 10%,transparent)}
.biu-act-batch-row svg{width:13px;height:13px;flex:none;color:var(--biu-color-icon)}
.biu-act-batch-name{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.biu-act-batch-meta{flex:none;font-size:11px;color:var(--biu-color-text-subtle)}
.biu-act-batch-foot{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;padding-top:6px;border-top:var(--biu-stroke-width) solid var(--biu-color-border-subtle,var(--biu-color-border))}
.biu-act-batch-action{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:28px;padding:0 8px;border:0;border-radius:7px;font:inherit;font-size:12px;font-weight:600;cursor:pointer;transition:background .12s ease,transform .09s ease,opacity .12s ease}
.biu-act-batch-action.is-on{background:color-mix(in srgb,var(--biu-color-ink-green,#16a34a) 18%,transparent);color:var(--biu-color-ink-green,#15803d)}
.biu-act-batch-action.is-on:hover:not(:disabled){background:color-mix(in srgb,var(--biu-color-ink-green,#16a34a) 28%,transparent)}
.biu-act-batch-action.is-off{background:color-mix(in srgb,var(--biu-color-ink-orange,#ea580c) 18%,transparent);color:var(--biu-color-ink-orange,#c2410c)}
.biu-act-batch-action.is-off:hover:not(:disabled){background:color-mix(in srgb,var(--biu-color-ink-orange,#ea580c) 28%,transparent)}
.biu-act-batch-action:active:not(:disabled){transform:scale(.96)}
.biu-act-batch-action:disabled{opacity:.42;cursor:not-allowed}
.biu-act-batch-action.is-saving,.biu-act-batch-action.is-saving:disabled{opacity:.9;cursor:progress}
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

function ShieldIcon() {
  return (
    <svg aria-hidden viewBox="0 0 16 16" width="12" height="12" fill="currentColor">
      <path
        fillRule="evenodd"
        d="M7.605 2.112a.75.75 0 0 1 .79 0l5.25 3.25A.75.75 0 0 1 14 6v2.192c0 2.752-1.766 5.197-4.379 6.068l-1.384.462a.75.75 0 0 1-.474 0l-1.384-.462A6.39 6.39 0 0 1 2 8.192V6a.75.75 0 0 1 .355-.638l5.25-3.25Zm2.97 4.463a.75.75 0 1 0-1.15-.96l-2.16 2.592-.72-.72a.75.75 0 0 0-1.06 1.06l1.3 1.3a.75.75 0 0 0 1.106-.05l2.684-3.222Z"
        clipRule="evenodd"
      />
    </svg>
  )
}

function ChannelGlyph() {
  return (
    <svg aria-hidden viewBox="0 0 16 16" width="13" height="13" fill="currentColor">
      <path d="M1 8.849c0 1 .738 1.851 1.734 1.947L3 10.82v2.429a.75.75 0 0 0 1.28.53l1.82-1.82A3.484 3.484 0 0 1 5.5 10V9A3.5 3.5 0 0 1 9 5.5h4V4.151c0-1-.739-1.851-1.734-1.947a44.539 44.539 0 0 0-8.532 0C1.738 2.3 1 3.151 1 4.151V8.85Z" />
      <path d="M7 9a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v1a2 2 0 0 1-2 2h-.25v1.25a.75.75 0 0 1-1.28.53L9.69 12H9a2 2 0 0 1-2-2V9Z" />
    </svg>
  )
}

function ViewGlyph() {
  return (
    <svg aria-hidden viewBox="0 0 16 16" width="13" height="13" fill="currentColor">
      <path
        fillRule="evenodd"
        d="M2 4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V4Zm1.5 2.5v5.5a.5.5 0 0 0 .5.5h3.25v-6H3.5Zm5.25 0v6H12a.5.5 0 0 0 .5-.5V6.5H8.75Z"
        clipRule="evenodd"
      />
    </svg>
  )
}

function UsersGlyph() {
  return (
    <svg aria-hidden viewBox="0 0 16 16" width="13" height="13" fill="currentColor">
      <path d="M8.5 4.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM10.9 12.006c.11.542-.348.994-.9.994H2c-.553 0-1.01-.452-.902-.994a5.002 5.002 0 0 1 9.803 0ZM14.002 12h-1.59a2.556 2.556 0 0 0-.04-.29 6.476 6.476 0 0 0-1.167-2.603 3.002 3.002 0 0 1 3.633 1.911c.18.522-.283.982-.836.982ZM12 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z" />
    </svg>
  )
}

function BatchGrantPopover({
  kind,
  resourceId,
  disabled,
  tone,
  align,
}: {
  kind: ActivationResourceKind
  resourceId: string
  disabled?: boolean
  tone?: string
  align: 'start' | 'center' | 'end'
}) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [runningMode, setRunningMode] = useState<'on' | 'off' | null>(null)
  const [feedback, setFeedback] = useState('')
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [canManageWorkspace, setCanManageWorkspace] = useState(true)
  const [channels, setChannels] = useState<BatchChannelOption[]>([])
  const [memberViews, setMemberViews] = useState<BatchMemberViewOption[]>([])
  const [agentViews, setAgentViews] = useState<BatchAgentViewOption[]>([])
  const [agents, setAgents] = useState<Array<{ id: string; title: string }>>([])
  const [pickedChannels, setPickedChannels] = useState<string[]>([])
  const [pickedMemberViews, setPickedMemberViews] = useState<string[]>([])
  const [pickedAgentViews, setPickedAgentViews] = useState<string[]>([])
  const [pickedAgents, setPickedAgents] = useState<string[]>([])
  const closeTimerRef = useRef<number | null>(null)

  const clearTimer = () => {
    if (closeTimerRef.current != null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }

  useEffect(() => clearTimer, [])

  useEffect(() => {
    if (!open) {
      clearTimer()
      setFeedback('')
      setError('')
      setQuery('')
      setPickedChannels([])
      setPickedMemberViews([])
      setPickedAgentViews([])
      setPickedAgents([])
      return
    }
    let cancelled = false
    setLoading(true)
    setError('')
    void (async () => {
      try {
        const [mvRes, actRes, avRes] = await Promise.all([
          apiFetch('/api/db/member-views').catch(() => null),
          apiFetch(
            `/api/activations/resource?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(resourceId)}`,
          ).catch(() => null),
          kind !== 'plugin'
            ? apiFetch('/api/db/saved-views?path=%2Fagents').catch(() => null)
            : Promise.resolve(null),
        ])
        if (cancelled) return
        if (mvRes?.ok) {
          const mvBody = (await mvRes.json().catch(() => ({}))) as {
            views?: Array<{ id?: string; name?: string; memberCount?: number }>
            channels?: Array<{ id?: string; name?: string; memberCount?: number; accessMode?: 'private' | 'workspace' }>
          }
          setChannels(
            (mvBody.channels ?? [])
              .map((c) => ({
                id: String(c.id ?? ''),
                name: String(c.name || c.id || ''),
                memberCount: Number(c.memberCount ?? 0),
                accessMode: c.accessMode,
              }))
              .filter((c) => c.id),
          )
          setMemberViews(
            (mvBody.views ?? [])
              .map((v) => ({
                id: String(v.id ?? ''),
                name: String(v.name || v.id || ''),
                memberCount: Number(v.memberCount ?? 0),
              }))
              .filter((v) => v.id),
          )
        }
        if (actRes?.ok) {
          const actBody = (await actRes.json().catch(() => ({}))) as ResourceActivationDetail
          setCanManageWorkspace(Boolean(actBody.canManageWorkspace))
          setAgents(Array.isArray(actBody.agents) ? actBody.agents : [])
        }
        if (avRes?.ok) {
          const avBody = (await avRes.json().catch(() => ({}))) as {
            views?: Array<{ id?: string; name?: string }>
          }
          setAgentViews(
            (avBody.views ?? [])
              .map((v) => ({
                id: String(v.id ?? ''),
                name: String(v.name || v.id || ''),
              }))
              .filter((v) => v.id),
          )
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [open, kind, resourceId])

  const q = query.trim().toLowerCase()
  const filteredChannels = useMemo(
    () => (q ? channels.filter((c) => c.name.toLowerCase().includes(q)) : channels),
    [channels, q],
  )
  const filteredAgentViews = useMemo(
    () => (kind === 'plugin' ? [] : q ? agentViews.filter((v) => v.name.toLowerCase().includes(q)) : agentViews),
    [agentViews, kind, q],
  )
  const filteredMemberViews = useMemo(
    () => (!canManageWorkspace ? [] : q ? memberViews.filter((v) => v.name.toLowerCase().includes(q)) : memberViews),
    [canManageWorkspace, memberViews, q],
  )
  const filteredAgents = useMemo(
    () => (kind === 'plugin' ? [] : q ? agents.filter((a) => a.title.toLowerCase().includes(q) || a.id.toLowerCase().includes(q)) : agents),
    [agents, kind, q],
  )

  const toggleId = (list: string[], id: string) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id])
  const selectedCount = pickedChannels.length + pickedMemberViews.length + pickedAgentViews.length + pickedAgents.length

  const applyBatch = async (enabled: boolean) => {
    if (!selectedCount || runningMode) return
    clearTimer()
    setRunningMode(enabled ? 'on' : 'off')
    setFeedback('')
    setError('')
    try {
      const accountIds = new Set<string>()
      const agentIds = new Set<string>(pickedAgents)

      if (pickedMemberViews.length > 0) {
        const resolved = await Promise.all(
          pickedMemberViews.map(async (viewId) => {
            const res = await apiFetch(`/api/db/member-views/${encodeURIComponent(viewId)}/resolve`)
            if (!res.ok) return [] as string[]
            const body = (await res.json().catch(() => ({}))) as { members?: Array<{ id?: string }> }
            return (body.members ?? []).map((m) => String(m.id ?? '')).filter(Boolean)
          }),
        )
        for (const group of resolved) for (const id of group) accountIds.add(id)
      }

      if (kind !== 'plugin' && pickedAgentViews.length > 0) {
        const resolved = await Promise.all(
          pickedAgentViews.map(async (viewId) => {
            const res = await apiFetch(`/api/db/list?path=%2Fagents&view_id=${encodeURIComponent(viewId)}&limit=200`)
            if (!res.ok) return [] as string[]
            const body = (await res.json().catch(() => ({}))) as { items?: Array<{ id?: string }> }
            return (body.items ?? []).map((item) => String(item.id ?? '')).filter(Boolean)
          }),
        )
        for (const group of resolved) for (const id of group) agentIds.add(id)
      }

      const res = await apiFetch('/api/activations/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resourceKind: kind,
          resourceId,
          enabled,
          channelIds: pickedChannels,
          accountIds: [...accountIds],
          agentIds: [...agentIds],
        }),
      })
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        error?: string
        updatedAccounts?: number
        updatedAgents?: number
      }
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)

      const parts: string[] = []
      if (body.updatedAccounts) parts.push(`${body.updatedAccounts} 位成员`)
      if (body.updatedAgents) parts.push(`${body.updatedAgents} 个代理`)
      const verb = enabled ? '开启' : '关闭'
      setFeedback(parts.length ? `已为 ${parts.join('、')}${verb}` : `已批量${verb}`)

      if (kind === 'plugin' && enabled) {
        window.dispatchEvent(new CustomEvent('biu:enable-page-block-plugin', { detail: { plugin: resourceId } }))
      }
      window.dispatchEvent(new CustomEvent('fsdb:change'))
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null
        setOpen(false)
      }, 650)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setRunningMode(null)
    }
  }

  const hasAnyOptions =
    filteredChannels.length > 0 ||
    filteredAgentViews.length > 0 ||
    filteredMemberViews.length > 0 ||
    filteredAgents.length > 0

  return (
    <HeadlessPopover
      open={open && !disabled}
      onOpenChange={(next) => {
        if (disabled) return
        setOpen(next)
      }}
      side="bottom"
      align={align}
      trigger={
        <button
          type="button"
          className="fsdb-action-btn fsdb-action-split-shield"
          style={tone ? { ['--biu-tag' as string]: tone } : undefined}
          aria-label="批量授权"
          aria-haspopup="dialog"
          aria-expanded={open}
          title={kind === 'plugin' ? '批量授权：按群聊或成员视图一次性开启/关闭' : '批量授权：按群聊、代理视图或成员视图一次性开启/关闭'}
          data-testid={`activation-batch-shield-${kind}-${resourceId}`}
          disabled={disabled}
          onClick={(e) => e.stopPropagation()}
        >
          <ShieldIcon />
        </button>
      }
    >
      <div
        className="biu-act-pop"
        data-testid={`activation-batch-popover-${kind}-${resourceId}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="biu-act-label">
          <span className="biu-act-title">
            <ShieldIcon />
            <span>批量授权</span>
          </span>
          {runningMode ? (
            <span className="biu-act-status is-saving" role="status">
              执行中…
            </span>
          ) : feedback ? (
            <span className="biu-act-status" role="status" data-testid="activation-batch-feedback">
              ✓ {feedback}
            </span>
          ) : (
            <span className="biu-act-hint">一次性批量启停</span>
          )}
        </div>

        <input
          type="text"
          className="biu-act-search"
          placeholder={kind === 'plugin' ? '搜索群聊或成员视图…' : '搜索群聊、代理视图或成员视图…'}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />

        <div className="biu-act-batch-list">
          {loading && !hasAnyOptions ? (
            <p className="biu-act-hint">加载可选目标中…</p>
          ) : !hasAnyOptions ? (
            <p className="biu-act-hint">暂无可选的群聊或视图</p>
          ) : (
            <>
              {filteredChannels.length > 0 ? (
                <>
                  <div className="biu-act-group-title">群聊</div>
                  {filteredChannels.map((ch) => {
                    const checked = pickedChannels.includes(ch.id)
                    return (
                      <label key={`ch:${ch.id}`} className={`biu-act-batch-row${checked ? ' is-checked' : ''}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={Boolean(runningMode)}
                          onChange={() => setPickedChannels((prev) => toggleId(prev, ch.id))}
                        />
                        <ChannelGlyph />
                        <span className="biu-act-batch-name">{ch.name}</span>
                        {ch.memberCount > 0 ? <span className="biu-act-batch-meta">{ch.memberCount} 人</span> : null}
                      </label>
                    )
                  })}
                </>
              ) : null}

              {filteredAgentViews.length > 0 ? (
                <>
                  <div className="biu-act-group-title">Agent 视图</div>
                  {filteredAgentViews.map((v) => {
                    const checked = pickedAgentViews.includes(v.id)
                    return (
                      <label key={`av:${v.id}`} className={`biu-act-batch-row${checked ? ' is-checked' : ''}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={Boolean(runningMode)}
                          onChange={() => setPickedAgentViews((prev) => toggleId(prev, v.id))}
                        />
                        <ViewGlyph />
                        <span className="biu-act-batch-name">{v.name}</span>
                      </label>
                    )
                  })}
                </>
              ) : null}

              {filteredMemberViews.length > 0 ? (
                <>
                  <div className="biu-act-group-title">成员视图</div>
                  {filteredMemberViews.map((v) => {
                    const checked = pickedMemberViews.includes(v.id)
                    return (
                      <label key={`mv:${v.id}`} className={`biu-act-batch-row${checked ? ' is-checked' : ''}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={Boolean(runningMode)}
                          onChange={() => setPickedMemberViews((prev) => toggleId(prev, v.id))}
                        />
                        <UsersGlyph />
                        <span className="biu-act-batch-name">{v.name}</span>
                        <span className="biu-act-batch-meta">{v.memberCount} 人</span>
                      </label>
                    )
                  })}
                </>
              ) : null}

              {filteredAgents.length > 0 ? (
                <>
                  <div className="biu-act-group-title">单个代理</div>
                  {filteredAgents.map((agent) => {
                    const checked = pickedAgents.includes(agent.id)
                    return (
                      <label key={`ag:${agent.id}`} className={`biu-act-batch-row${checked ? ' is-checked' : ''}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={Boolean(runningMode)}
                          onChange={() => setPickedAgents((prev) => toggleId(prev, agent.id))}
                        />
                        <span className="biu-act-batch-name">{agent.title || agent.id}</span>
                      </label>
                    )
                  })}
                </>
              ) : null}
            </>
          )}
        </div>

        {error ? <p className="biu-act-error">{error}</p> : null}

        <div className="biu-act-batch-foot">
          <button
            type="button"
            className={`biu-act-batch-action is-on${runningMode === 'on' ? ' is-saving' : ''}`}
            disabled={!selectedCount || Boolean(runningMode)}
            aria-busy={runningMode === 'on' || undefined}
            onClick={() => void applyBatch(true)}
          >
            {runningMode === 'on' ? <ActionSpinner /> : null}
            <span>{runningMode === 'on' ? '开启中…' : selectedCount ? `批量开启 (${selectedCount})` : '批量开启'}</span>
          </button>
          <button
            type="button"
            className={`biu-act-batch-action is-off${runningMode === 'off' ? ' is-saving' : ''}`}
            disabled={!selectedCount || Boolean(runningMode)}
            aria-busy={runningMode === 'off' || undefined}
            onClick={() => void applyBatch(false)}
          >
            {runningMode === 'off' ? <ActionSpinner /> : null}
            <span>{runningMode === 'off' ? '关闭中…' : selectedCount ? `批量关闭 (${selectedCount})` : '批量关闭'}</span>
          </button>
        </div>
      </div>
    </HeadlessPopover>
  )
}

export function ActivationScopeCell(props: {
  kind: ActivationResourceKind
  resourceId: string
  summary: string
  builtin?: boolean
  disabled?: boolean
  /** 自定义触发器；不传时按 variant 渲染胶囊、分体盾牌（批量授权）或分体小箭头。 */
  trigger?: ReactElement
  variant?: 'pill' | 'caret' | 'shield'
  /** 分体右侧按钮的强调色（与主按钮 --biu-tag 保持一致）。 */
  tone?: string
  align?: 'start' | 'center' | 'end'
}) {
  ensureStyle()
  if (props.variant === 'shield') {
    if (props.kind === 'mcp' && props.builtin) return null
    return (
      <BatchGrantPopover
        kind={props.kind}
        resourceId={props.resourceId}
        disabled={props.disabled}
        tone={props.tone}
        align={props.align ?? 'start'}
      />
    )
  }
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
  variant?: 'pill' | 'caret' | 'shield'
  tone?: string
  align?: 'start' | 'center' | 'end'
}) {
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
