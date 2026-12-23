import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from 'react'

const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect
import { emitAppEvent } from '@biu/web-client/app-events'
import {
  ChatBubbleLeftRightIcon,
  ChevronDownIcon,
  ShieldCheckIcon,
  Squares2X2Icon,
  UsersIcon,
} from '@heroicons/react/16/solid'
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
  canManageWorkspace: boolean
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
.biu-act-batch-foot{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;padding-top:6px;border-top:var(--biu-stroke-width) solid var(--biu-color-border)}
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
  ensureStyleTag(STYLE_ID, STYLE_CSS)
}

function ActionSpinner() {
  return <span className="biu-act-spinner" aria-hidden />
}

function ShieldIcon() {
  return <ShieldCheckIcon aria-hidden width={12} height={12} />
}

function ChannelGlyph() {
  return <ChatBubbleLeftRightIcon aria-hidden width={13} height={13} />
}

function ViewGlyph() {
  return <Squares2X2Icon aria-hidden width={13} height={13} />
}

function UsersGlyph() {
  return <UsersIcon aria-hidden width={13} height={13} />
}

async function fetchBatchGrantTargets(
  kind: ActivationResourceKind,
  resourceId: string,
): Promise<
  | {
      ok: true
      channels?: BatchChannelOption[]
      memberViews?: BatchMemberViewOption[]
      canManageWorkspace?: boolean
      agents?: Array<{ id: string; title: string }>
      agentViews?: BatchAgentViewOption[]
    }
  | { ok: false; error: string }
> {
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
    let channels: BatchChannelOption[] | undefined
    let memberViews: BatchMemberViewOption[] | undefined
    let canManageWorkspace: boolean | undefined
    let agents: Array<{ id: string; title: string }> | undefined
    let agentViews: BatchAgentViewOption[] | undefined
    if (mvRes?.ok) {
      const mvBody = (await mvRes.json().catch(() => ({}))) as {
        views?: Array<{ id?: string; name?: string; memberCount?: number }>
        channels?: Array<{ id?: string; name?: string; memberCount?: number; accessMode?: 'private' | 'workspace' }>
      }
      channels = (mvBody.channels ?? [])
        .map((c) => ({
          id: String(c.id ?? ''),
          name: String(c.name || c.id || ''),
          memberCount: Number(c.memberCount ?? 0),
          accessMode: c.accessMode,
        }))
        .filter((c) => c.id)
      memberViews = (mvBody.views ?? [])
        .map((v) => ({
          id: String(v.id ?? ''),
          name: String(v.name || v.id || ''),
          memberCount: Number(v.memberCount ?? 0),
        }))
        .filter((v) => v.id)
    }
    if (actRes?.ok) {
      const actBody = (await actRes.json().catch(() => ({}))) as ResourceActivationDetail
      canManageWorkspace = Boolean(actBody.canManageWorkspace)
      agents = Array.isArray(actBody.agents) ? actBody.agents : []
    }
    if (avRes?.ok) {
      const avBody = (await avRes.json().catch(() => ({}))) as {
        views?: Array<{ id?: string; name?: string }>
      }
      agentViews = (avBody.views ?? [])
        .map((v) => ({
          id: String(v.id ?? ''),
          name: String(v.name || v.id || ''),
        }))
        .filter((v) => v.id)
    }
    return { ok: true, channels, memberViews, canManageWorkspace, agents, agentViews }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function postBatchActivation(params: {
  kind: ActivationResourceKind
  resourceId: string
  enabled: boolean
  pickedChannels: string[]
  pickedMemberViews: string[]
  pickedAgentViews: string[]
  pickedAgents: string[]
}): Promise<{ ok: true; updatedAccounts?: number; updatedAgents?: number } | { ok: false; error: string }> {
  try {
    const accountIds = new Set<string>()
    const agentIds = new Set<string>(params.pickedAgents)

    if (params.pickedMemberViews.length > 0) {
      const resolved = await Promise.all(
        params.pickedMemberViews.map(async (viewId) => {
          const res = await apiFetch(`/api/db/member-views/${encodeURIComponent(viewId)}/resolve`)
          if (!res.ok) return [] as string[]
          const body = (await res.json().catch(() => ({}))) as { members?: Array<{ id?: string }> }
          return (body.members ?? []).map((m) => String(m.id ?? '')).filter(Boolean)
        }),
      )
      for (const group of resolved) for (const id of group) accountIds.add(id)
    }

    if (params.kind !== 'plugin' && params.pickedAgentViews.length > 0) {
      const resolved = await Promise.all(
        params.pickedAgentViews.map(async (viewId) => {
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
        resourceKind: params.kind,
        resourceId: params.resourceId,
        enabled: params.enabled,
        channelIds: params.pickedChannels,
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
    if (!res.ok) return { ok: false, error: body.error || `HTTP ${res.status}` }
    return { ok: true, updatedAccounts: body.updatedAccounts, updatedAgents: body.updatedAgents }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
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

function localizeChannelName(raw: string, t: ReturnType<typeof useT>): string {
  const trimmed = String(raw ?? '').trim()
  if (trimmed === '空间群') return t('activation.workspaceChannel')
  return trimmed
}

function localizeMemberViewName(raw: string, t: ReturnType<typeof useT>, viewId?: string): string {
  const trimmed = String(raw ?? '').trim()
  if (trimmed === '空间成员' || (!trimmed && viewId === 'member')) return t('activation.memberView.member')
  if (trimmed === '外部成员' || (!trimmed && viewId === 'external')) return t('activation.memberView.external')
  if (trimmed === '临时访客' || (!trimmed && viewId === 'guest')) return t('activation.memberView.guest')
  return trimmed
}

function localizeAgentViewName(raw: string, t: ReturnType<typeof useT>, viewId?: string): string {
  const trimmed = String(raw ?? '').trim()
  if (trimmed === '全部代理' || trimmed === '全部会话' || (!trimmed && viewId === 'all')) {
    return t('activation.agentView.all')
  }
  return trimmed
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
  const t = useT(BIU_UI_I18N_NS)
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
    void fetchBatchGrantTargets(kind, resourceId).then((result) => {
      if (cancelled) return
      if (result.ok) {
        if (result.channels) setChannels(result.channels)
        if (result.memberViews) setMemberViews(result.memberViews)
        if (result.canManageWorkspace !== undefined) setCanManageWorkspace(result.canManageWorkspace)
        if (result.agents) setAgents(result.agents)
        if (result.agentViews) setAgentViews(result.agentViews)
      } else {
        setError(result.error)
      }
      setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [open, kind, resourceId])

  const q = query.trim().toLowerCase()
  const filteredChannels = useMemo(
    () =>
      q
        ? channels.filter((c) => c.name.toLowerCase().includes(q) || localizeChannelName(c.name, t).toLowerCase().includes(q))
        : channels,
    [channels, q, t],
  )
  const filteredAgentViews = useMemo(
    () =>
      kind === 'plugin'
        ? []
        : q
          ? agentViews.filter((v) => v.name.toLowerCase().includes(q) || localizeAgentViewName(v.name, t, v.id).toLowerCase().includes(q))
          : agentViews,
    [agentViews, kind, q, t],
  )
  const filteredMemberViews = useMemo(
    () =>
      !canManageWorkspace
        ? []
        : q
          ? memberViews.filter((v) => v.name.toLowerCase().includes(q) || localizeMemberViewName(v.name, t, v.id).toLowerCase().includes(q))
          : memberViews,
    [canManageWorkspace, memberViews, q, t],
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
    const result = await postBatchActivation({
      kind,
      resourceId,
      enabled,
      pickedChannels,
      pickedMemberViews,
      pickedAgentViews,
      pickedAgents,
    })
    if (result.ok) {
      const parts: string[] = []
      if (result.updatedAccounts) parts.push(t('activation.membersCount', { count: result.updatedAccounts }))
      if (result.updatedAgents) parts.push(t('activation.agentsCount', { count: result.updatedAgents }))
      const verb = enabled ? t('activation.verbOn') : t('activation.verbOff')
      setFeedback(
        parts.length
          ? t('activation.batchFeedbackTargets', { targets: parts.join(t('activation.listSeparator')), verb })
          : enabled
            ? t('activation.batchFeedbackOn')
            : t('activation.batchFeedbackOff'),
      )

      if (kind === 'plugin' && enabled) {
        emitAppEvent('biu:enable-page-block-plugin', { plugin: resourceId })
      }
      emitAppEvent('fsdb:change')
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null
        setOpen(false)
      }, 650)
    } else {
      setError(result.error)
    }
    setRunningMode(null)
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
          style={tone ? ({ '--biu-tag': tone } as CSSProperties) : undefined}
          aria-label={t('activation.batchGrant')}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={kind === 'plugin' ? t('activation.batchGrantTitlePlugin') : t('activation.batchGrantTitleDefault')}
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
            <span>{t('activation.batchGrant')}</span>
          </span>
          {runningMode ? (
            <span className="biu-act-status is-saving" role="status">
              {t('activation.running')}
            </span>
          ) : feedback ? (
            <span className="biu-act-status" role="status" data-testid="activation-batch-feedback">
              ✓ {feedback}
            </span>
          ) : (
            <span className="biu-act-hint">{t('activation.batchHint')}</span>
          )}
        </div>

        <input
          type="text"
          className="biu-act-search"
          placeholder={kind === 'plugin' ? t('activation.batchSearchPlugin') : t('activation.batchSearchDefault')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />

        <div className="biu-act-batch-list">
          {loading && !hasAnyOptions ? (
            <p className="biu-act-hint">{t('activation.loadingTargets')}</p>
          ) : !hasAnyOptions ? (
            <p className="biu-act-hint">{t('activation.emptyTargets')}</p>
          ) : (
            <>
              {filteredChannels.length > 0 ? (
                <>
                  <div className="biu-act-group-title">{t('activation.groupChannels')}</div>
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
                        <span className="biu-act-batch-name">{localizeChannelName(ch.name, t)}</span>
                        {ch.memberCount > 0 ? (
                          <span className="biu-act-batch-meta">{t('activation.memberCountShort', { count: ch.memberCount })}</span>
                        ) : null}
                      </label>
                    )
                  })}
                </>
              ) : null}

              {filteredAgentViews.length > 0 ? (
                <>
                  <div className="biu-act-group-title">{t('activation.groupAgentViews')}</div>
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
                        <span className="biu-act-batch-name">{localizeAgentViewName(v.name, t, v.id)}</span>
                      </label>
                    )
                  })}
                </>
              ) : null}

              {filteredMemberViews.length > 0 ? (
                <>
                  <div className="biu-act-group-title">{t('activation.groupMemberViews')}</div>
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
                        <span className="biu-act-batch-name">{localizeMemberViewName(v.name, t, v.id)}</span>
                        <span className="biu-act-batch-meta">{t('activation.memberCountShort', { count: v.memberCount })}</span>
                      </label>
                    )
                  })}
                </>
              ) : null}

              {filteredAgents.length > 0 ? (
                <>
                  <div className="biu-act-group-title">{t('activation.groupSingleAgents')}</div>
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
            <span>
              {runningMode === 'on'
                ? t('activation.enabling')
                : selectedCount
                  ? t('activation.batchEnableCount', { count: selectedCount })
                  : t('activation.batchEnable')}
            </span>
          </button>
          <button
            type="button"
            className={`biu-act-batch-action is-off${runningMode === 'off' ? ' is-saving' : ''}`}
            disabled={!selectedCount || Boolean(runningMode)}
            aria-busy={runningMode === 'off' || undefined}
            onClick={() => void applyBatch(false)}
          >
            {runningMode === 'off' ? <ActionSpinner /> : null}
            <span>
              {runningMode === 'off'
                ? t('activation.disabling')
                : selectedCount
                  ? t('activation.batchDisableCount', { count: selectedCount })
                  : t('activation.batchDisable')}
            </span>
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
  useIsomorphicLayoutEffect(() => {
    ensureStyle()
  }, [])
  if (props.variant === 'shield') {
    if ((props.kind === 'mcp' || props.kind === 'skill') && props.builtin) return null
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
    if (s === '空间默认') return t('activation.workspaceDefault')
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
